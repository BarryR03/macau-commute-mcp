import type { FetchLike, Language, MergedStop, RawDsatBus, RouteData } from "../types.js";
import { BoundedTtlCache } from "../utils/cache.js";
import { nowMacauIso } from "../utils/time.js";
import {
  normalizeDirection,
  normalizeLanguage,
  normalizeRoute,
} from "../utils/validate.js";

export const DSAT_REALTIME_URL = "https://bis.dsat.gov.mo/macauweb/routestation/bus";
export const DSAT_STATIC_URL = "https://bis.dsat.gov.mo/macauweb/getRouteData.html";

export const REALTIME_TTL_MS = 10_000;
export const STALE_FALLBACK_MAX_MS = 3 * 60 * 1000;
export const STATIC_TTL_MS = 6 * 60 * 60 * 1000;
export const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
export const FETCH_TIMEOUT_MS = 12_000;

const DSAT_HEADERS: Record<string, string> = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
  Referer: "https://bis.dsat.gov.mo/macauweb/",
  Accept: "application/json, text/plain, */*",
  "Accept-Language": "zh-HK,zh;q=0.9,en;q=0.8",
};

export class UpstreamError extends Error {
  readonly retryable: boolean;
  readonly statusCode?: number;

  constructor(message: string, opts: { retryable?: boolean; statusCode?: number } = {}) {
    super(message);
    this.name = "UpstreamError";
    this.retryable = opts.retryable ?? false;
    this.statusCode = opts.statusCode;
  }
}

export interface DsatPayload {
  header?: string;
  data?: {
    routeInfo?: unknown;
  };
}

interface TimestampedPayload {
  payload: DsatPayload;
  fetchedAtMs: number;
  fetchedAtIso: string;
}

interface RawStaticStop {
  staCode?: string;
  staName?: string;
  laneName?: string;
  suspendState?: string | number;
}

interface RawRealtimeStop {
  staCode?: string;
  busInfo?: unknown;
}

async function readTextWithLimit(response: Response, maxBytes: number): Promise<string> {
  const contentLength = response.headers.get("content-length");
  if (contentLength && Number(contentLength) > maxBytes) {
    throw new UpstreamError("DSAT response exceeded size limit", { retryable: false });
  }

  if (!response.body) {
    const text = await response.text();
    if (new TextEncoder().encode(text).byteLength > maxBytes) {
      throw new UpstreamError("DSAT response exceeded size limit", { retryable: false });
    }
    return text;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new UpstreamError("DSAT response exceeded size limit", { retryable: false });
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8").decode(combined);
}

export interface DsatProviderOptions {
  fetchFn?: FetchLike;
  cache?: BoundedTtlCache<DsatPayload>;
  sleepFn?: (ms: number) => Promise<void>;
  nowFn?: () => Date;
  maxResponseBytes?: number;
  staleFallbackMaxMs?: number;
}

export class DsatProvider {
  private readonly fetchFn: FetchLike;
  private readonly cache: BoundedTtlCache<DsatPayload>;
  private readonly staleStore: BoundedTtlCache<TimestampedPayload>;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly nowFn: () => Date;
  private readonly maxResponseBytes: number;
  private readonly staleFallbackMaxMs: number;

  public lastSuccessAt: string | null = null;
  public lastError: string | null = null;

  constructor(options: DsatProviderOptions = {}) {
    this.nowFn = options.nowFn ?? (() => new Date());
    const nowMs = () => this.nowFn().getTime();
    this.fetchFn = options.fetchFn ?? ((input, init) => fetch(input, init));
    this.cache = options.cache ?? new BoundedTtlCache<DsatPayload>(256, nowMs);
    this.staleStore = new BoundedTtlCache<TimestampedPayload>(128, nowMs);
    this.sleepFn = options.sleepFn ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.maxResponseBytes = options.maxResponseBytes ?? MAX_RESPONSE_BYTES;
    this.staleFallbackMaxMs = options.staleFallbackMaxMs ?? STALE_FALLBACK_MAX_MS;
  }

  async fetchJson(url: string, ttlMs: number): Promise<DsatPayload> {
    const res = await this.fetchJsonWithMeta(url, ttlMs, false);
    return res.payload;
  }

  async fetchJsonWithMeta(
    url: string,
    ttlMs: number,
    allowStaleFallback: boolean,
  ): Promise<{ payload: DsatPayload; stale: boolean; lastUpdatedAt: string }> {
    try {
      const payload = await this.cache.getOrLoad(url, ttlMs, async () => {
        let lastError: unknown;
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
            let response: Response;
            try {
              response = await this.fetchFn(url, {
                method: "GET",
                headers: DSAT_HEADERS,
                signal: controller.signal,
              });
            } finally {
              clearTimeout(timer);
            }

            if (!response.ok) {
              throw new UpstreamError(`DSAT HTTP ${response.status}`, {
                retryable: response.status >= 500 || response.status === 429,
                statusCode: response.status,
              });
            }

            const rawText = await readTextWithLimit(response, this.maxResponseBytes);
            let parsed: unknown;
            try {
              parsed = JSON.parse(rawText);
            } catch {
              throw new UpstreamError("DSAT returned invalid JSON", { retryable: false });
            }

            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
              throw new UpstreamError("DSAT returned a non-object JSON payload", {
                retryable: false,
              });
            }

            const obj = parsed as DsatPayload;
            if (obj.header !== "000") {
              throw new UpstreamError(`DSAT returned header ${JSON.stringify(obj.header)}`, {
                retryable: false,
              });
            }
            if (!obj.data || typeof obj.data !== "object" || Array.isArray(obj.data)) {
              throw new UpstreamError("DSAT payload has no data object", { retryable: false });
            }

            const now = this.nowFn();
            const iso = nowMacauIso(now);
            this.lastSuccessAt = iso;
            this.lastError = null;
            if (this.staleFallbackMaxMs > 0) {
              this.staleStore.set(
                url,
                { payload: obj, fetchedAtMs: now.getTime(), fetchedAtIso: iso },
                this.staleFallbackMaxMs,
              );
            }
            return obj;
          } catch (err) {
            lastError = err;
            const retryable = err instanceof UpstreamError ? err.retryable : true;
            if (attempt === 0 && retryable) {
              await this.sleepFn(400);
              continue;
            }
            break;
          }
        }
        const message = lastError instanceof Error ? lastError.message : String(lastError);
        this.lastError = message;
        throw new UpstreamError(`Could not read DSAT bus data: ${message}`, { retryable: false });
      });

      const snapshot = this.staleStore.get(url);
      return {
        payload,
        stale: false,
        lastUpdatedAt: snapshot?.fetchedAtIso ?? nowMacauIso(this.nowFn()),
      };
    } catch (err) {
      if (allowStaleFallback) {
        const snapshot = this.staleStore.get(url);
        if (snapshot) {
          return {
            payload: snapshot.payload,
            stale: true,
            lastUpdatedAt: snapshot.fetchedAtIso,
          };
        }
      }
      throw err;
    }
  }

  async fetchRoute(
    routeInput: string,
    directionInput: 0 | 1,
    languageInput: Language = "zh-tw",
  ): Promise<RouteData> {
    const route = normalizeRoute(routeInput);
    const direction = normalizeDirection(directionInput);
    const language = normalizeLanguage(languageInput);

    const realtimeParams = new URLSearchParams({
      routeName: route,
      dir: String(direction),
    });
    const staticParams = new URLSearchParams({
      routeName: route,
      dir: String(direction),
      lang: language,
    });

    // Fetch realtime bus positions and static stop names concurrently to halve cold-cache latency.
    const [realtimeMeta, staticOutcome] = await Promise.all([
      this.fetchJsonWithMeta(
        `${DSAT_REALTIME_URL}?${realtimeParams.toString()}`,
        REALTIME_TTL_MS,
        true,
      ),
      this.fetchJsonWithMeta(
        `${DSAT_STATIC_URL}?${staticParams.toString()}`,
        STATIC_TTL_MS,
        true,
      )
        .then((meta) => ({ ok: true as const, meta }))
        .catch((err) => ({
          ok: false as const,
          error: err instanceof Error ? err.message : String(err),
        })),
    ]);

    const rawRealtimeStops = realtimeMeta.payload.data?.routeInfo ?? [];
    if (!Array.isArray(rawRealtimeStops)) {
      throw new UpstreamError("DSAT realtime routeInfo is not a list", { retryable: false });
    }

    const warnings: string[] = [];
    if (realtimeMeta.stale) {
      warnings.push(
        `DSAT live refresh failed; showing cached snapshot from ${realtimeMeta.lastUpdatedAt} (stale=true).`,
      );
    }

    let staticStops: RawStaticStop[] = [];
    if (staticOutcome.ok) {
      const candidate = staticOutcome.meta.payload.data?.routeInfo ?? [];
      if (Array.isArray(candidate)) {
        staticStops = candidate.filter(
          (item): item is RawStaticStop => Boolean(item && typeof item === "object"),
        );
      }
    } else {
      warnings.push(`Stop names unavailable: ${staticOutcome.error}`);
    }

    const usedStatic = new Set<number>();
    const staticIndexByCode = new Map<string, number[]>();
    staticStops.forEach((s, idx) => {
      const code = String(s.staCode ?? "").trim().toUpperCase();
      if (!code) return;
      const list = staticIndexByCode.get(code) ?? [];
      list.push(idx);
      staticIndexByCode.set(code, list);
    });

    const merged: MergedStop[] = [];
    let seq = 0;
    for (let i = 0; i < rawRealtimeStops.length; i++) {
      const item = rawRealtimeStops[i];
      if (!item || typeof item !== "object") continue;
      const rtStop = item as RawRealtimeStop;
      const code = String(rtStop.staCode ?? "").trim().toUpperCase();

      let matchedStatic: RawStaticStop | undefined;
      const sameIdxStop = staticStops[i];
      if (
        sameIdxStop &&
        !usedStatic.has(i) &&
        String(sameIdxStop.staCode ?? "").trim().toUpperCase() === code
      ) {
        usedStatic.add(i);
        matchedStatic = sameIdxStop;
      } else {
        const candidates = staticIndexByCode.get(code);
        if (candidates) {
          const nextIdx = candidates.find((idx) => !usedStatic.has(idx));
          if (nextIdx !== undefined) {
            usedStatic.add(nextIdx);
            matchedStatic = staticStops[nextIdx];
          }
        }
      }

      const rawBuses = Array.isArray(rtStop.busInfo) ? rtStop.busInfo : [];
      const buses = rawBuses.filter(
        (b): b is RawDsatBus => Boolean(b && typeof b === "object"),
      );

      seq += 1;
      merged.push({
        sequence: seq,
        stop_code: code,
        stop_name: matchedStatic?.staName ? String(matchedStatic.staName) : null,
        lane_name: matchedStatic?.laneName ? String(matchedStatic.laneName) : null,
        suspended: String(matchedStatic?.suspendState ?? "0") !== "0",
        buses,
      });
    }

    const originStopName = merged[0]?.stop_name ?? null;
    const destinationStopName =
      merged.length > 0 ? (merged[merged.length - 1]?.stop_name ?? null) : null;
    const checkedAt = nowMacauIso(this.nowFn());

    return {
      route,
      direction,
      direction_requested: direction,
      direction_used: direction,
      language,
      origin_stop_name: originStopName,
      destination_stop_name: destinationStopName,
      checked_at: checkedAt,
      last_updated_at: realtimeMeta.lastUpdatedAt,
      stale: realtimeMeta.stale,
      stops: merged,
      warnings,
      source: "DSAT Bus Travelling System web endpoints",
    };
  }

  /**
   * Fetch static route stop list only (6-hour cache) without hitting DSAT's
   * realtime vehicle endpoint. Ideal for stop-name search (`find_stop_on_routes`).
   */
  async fetchStaticRouteStops(
    routeInput: string,
    directionInput: 0 | 1,
    languageInput: Language = "zh-tw",
  ): Promise<RouteData> {
    const route = normalizeRoute(routeInput);
    const direction = normalizeDirection(directionInput);
    const language = normalizeLanguage(languageInput);

    const staticParams = new URLSearchParams({
      routeName: route,
      dir: String(direction),
      lang: language,
    });
    const staticMeta = await this.fetchJsonWithMeta(
      `${DSAT_STATIC_URL}?${staticParams.toString()}`,
      STATIC_TTL_MS,
      true,
    );
    const rawStops = staticMeta.payload.data?.routeInfo ?? [];
    if (!Array.isArray(rawStops)) {
      throw new UpstreamError("DSAT static routeInfo is not a list", { retryable: false });
    }

    const merged: MergedStop[] = [];
    let seq = 0;
    for (const item of rawStops) {
      if (!item || typeof item !== "object") continue;
      const s = item as RawStaticStop;
      const code = String(s.staCode ?? "").trim().toUpperCase();
      seq += 1;
      merged.push({
        sequence: seq,
        stop_code: code,
        stop_name: s.staName ? String(s.staName) : null,
        lane_name: s.laneName ? String(s.laneName) : null,
        suspended: String(s.suspendState ?? "0") !== "0",
        buses: [],
      });
    }

    return {
      route,
      direction,
      direction_requested: direction,
      direction_used: direction,
      language,
      origin_stop_name: merged[0]?.stop_name ?? null,
      destination_stop_name: merged.length > 0 ? (merged[merged.length - 1]?.stop_name ?? null) : null,
      checked_at: nowMacauIso(this.nowFn()),
      last_updated_at: staticMeta.lastUpdatedAt,
      stale: staticMeta.stale,
      stops: merged,
      warnings: staticMeta.stale
        ? [`DSAT static route refresh failed; showing cached stops from ${staticMeta.lastUpdatedAt} (stale=true).`]
        : [],
      source: "DSAT Bus Travelling System static route endpoint",
    };
  }

  /**
   * Fast realtime-only fetch (skips getRouteData.html static HTTP request) for multi-route
   * concurrent scanning when stop names are already loaded from the KV network index.
   */
  async fetchRouteRealtimeFast(
    routeInput: string,
    directionInput: 0 | 1,
    stopNameLookup?: (stopCode: string) => string | null,
  ): Promise<RouteData> {
    const route = normalizeRoute(routeInput);
    const direction = normalizeDirection(directionInput);
    const realtimeParams = new URLSearchParams({
      routeName: route,
      dir: String(direction),
    });
    const realtimeMeta = await this.fetchJsonWithMeta(
      `${DSAT_REALTIME_URL}?${realtimeParams.toString()}`,
      REALTIME_TTL_MS,
      true,
    );
    const rawRealtimeStops = realtimeMeta.payload.data?.routeInfo ?? [];
    if (!Array.isArray(rawRealtimeStops)) {
      throw new UpstreamError("DSAT realtime routeInfo is not a list", { retryable: false });
    }

    const merged: MergedStop[] = [];
    let seq = 0;
    for (const item of rawRealtimeStops) {
      if (!item || typeof item !== "object") continue;
      const rtStop = item as RawRealtimeStop;
      const code = String(rtStop.staCode ?? "").trim().toUpperCase();
      const rawBuses = Array.isArray(rtStop.busInfo) ? rtStop.busInfo : [];
      const buses = rawBuses.filter(
        (b): b is RawDsatBus => Boolean(b && typeof b === "object"),
      );
      seq += 1;
      merged.push({
        sequence: seq,
        stop_code: code,
        stop_name: stopNameLookup ? stopNameLookup(code) : null,
        lane_name: null,
        suspended: false,
        buses,
      });
    }

    const checkedAt = nowMacauIso(this.nowFn());
    return {
      route,
      direction,
      direction_requested: direction,
      direction_used: direction,
      language: "zh-tw",
      origin_stop_name: merged[0]?.stop_name ?? null,
      destination_stop_name: merged.length > 0 ? (merged[merged.length - 1]?.stop_name ?? null) : null,
      checked_at: checkedAt,
      last_updated_at: realtimeMeta.lastUpdatedAt,
      stale: realtimeMeta.stale,
      stops: merged,
      warnings: realtimeMeta.stale
        ? [`DSAT live refresh failed; showing cached snapshot from ${realtimeMeta.lastUpdatedAt} (stale=true).`]
        : [],
      source: "DSAT Bus Travelling System realtime endpoint (fast path)",
    };
  }

  async fetchRouteWithFallback(
    routeInput: string,
    directionInput: 0 | 1,
    languageInput: Language = "zh-tw",
  ): Promise<RouteData> {
    const direction = normalizeDirection(directionInput);
    const primary = await this.fetchRoute(routeInput, direction, languageInput);
    if (primary.stops.length > 0 || direction !== 1) {
      return primary;
    }

    const fallback = await this.fetchRoute(routeInput, 0, languageInput);
    if (fallback.stops.length === 0) {
      return primary;
    }

    return {
      ...fallback,
      direction_requested: 1,
      direction_used: 0,
      warnings: [
        ...fallback.warnings,
        "DSAT returned no direction 1 stops, so direction 0 was used (common for circular routes). Please confirm travel direction.",
      ],
    };
  }
}
