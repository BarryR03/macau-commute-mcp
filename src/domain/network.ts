import type { DsatProvider } from "../providers/dsat.js";
import type {
  ArrivalsResult,
  DirectRouteMatch,
  DirectRouteSearchResult,
  Env,
  KvStoreLike,
  Language,
  MacauNetworkIndex,
  NetworkStopEntry,
  NetworkStopRouteInfo,
  NetworkStopSearchMatch,
  NetworkStopSearchResult,
  QuickDepartBusOption,
  QuickDepartResult,
  QuickDepartStopGroup,
  RouteData,
  TransferRouteOption,
} from "../types.js";
import { nowMacauIso } from "../utils/time.js";
import { baseStopCode, normalizeLanguage, normalizeRoute, ValidationError } from "../utils/validate.js";
import { arrivalsFromRouteData } from "./arrivals.js";
import {
  estimateWalkMinutes,
  findMacauLrtOption,
  haversineMeters,
  type GeoPoint,
} from "./lrt.js";
import { loadCommuteProfilesAsync } from "./profiles.js";

export const KV_NETWORK_INDEX_KEY = "macau_network_index_v1";
const INDEX_CACHE_TTL_MS = 3_600_000; // 1 hour in-isolate cache
const MAX_LIVE_PROBES_TRANSFER_MODE = 6;
const MAX_LIVE_PROBES_DIRECT_MODE = 12; // Realtime-only fast probes (1 HTTP call each in parallel = ~0.4s!)
const STANDARD_WALK_M = 350; // ~4-5 min walk to nearby stops
const EXTENDED_DEST_WALK_M = 750; // ~8-9 min walk fallback for direct alighting (e.g., T406 -> Airport)
const TRANSFER_WALK_M = 150; // ~2 min walk across street / same hub bay for transfers
const MAX_WRAPPED_CIRCULAR_STOPS = 18; // Reject absurd city-wide circular wraparounds (e.g., 58-stop loops)

/** Major Macau bus transfer interchanges (preferred hubs for 1-transfer free transfers). */
const MAJOR_MACAU_HUB_BASES = new Set([
  "M172", // 亞馬喇前地
  "M1", // 關閘總站
  "T408", // 湖畔大廈
  "M3", // 媽閣交通樞紐
  "M239", // 外港碼頭
  "T345", // 氹仔客運碼頭
  "T560", // 橫琴澳方口岸
  "M134", // 新馬路/華僑
  "M135", // 新馬路/大豐
  "M20", // 青洲坊總站
  "M26", // 筷子基總站
  "T369", // 基馬拉斯/氹仔中央公園
  "T370", // 基馬拉斯/濠珀
  "T309", // 泉亮花園
]);

interface CachedIndex {
  index: MacauNetworkIndex;
  routeNameSet: Set<string>;
  stopToRoutes: Map<string, NetworkStopRouteInfo[]>;
  /** For each stopCode, nearby stopCodes within TRANSFER_WALK_M (including same baseStopCode) */
  transferNeighbors: Map<string, Array<{ code: string; walkM: number }>>;
  expiresAt: number;
}

const indexCache = new WeakMap<KvStoreLike, CachedIndex>();

const MACAU_LANDMARK_ALIASES: Array<{
  triggers: string[];
  targets: string[];
  note: string;
}> = [
  {
    triggers: ["大三巴", "議事亭前地", "议事亭前地", "噴水池", "喷水池", "ruins of st paul", "senado"],
    targets: ["新馬路", "白鴿巢"],
    note: "已自動將地標對應至鄰近巴士站（新馬路／白鴿巢，下車步行約 5–8 分鐘可達大三巴／議事亭前地）。",
  },
  {
    triggers: ["拱北", "拱北口岸", "gongbei"],
    targets: ["關閘"],
    note: "已自動將「拱北」對應至澳門側「關閘」巴士站。",
  },
  {
    triggers: ["港澳碼頭", "港澳码头", "outer harbour"],
    targets: ["外港碼頭"],
    note: "已自動將「港澳碼頭」對應至 DSAT 官方站名「外港碼頭」。",
  },
  {
    triggers: ["北安碼頭", "北安码头", "pac on"],
    targets: ["氹仔客運碼頭"],
    note: "已自動將「北安碼頭」對應至 DSAT 官方站名「氹仔客運碼頭」。",
  },
];

function hasCoords(stop: NetworkStopEntry | undefined): stop is NetworkStopEntry & GeoPoint {
  return Boolean(stop && typeof stop.lat === "number" && typeof stop.lng === "number");
}

function isNightOnlyRoute(route: string): boolean {
  return /^N\d/i.test(route.trim());
}

function isPeakOrExpressRoute(route: string): boolean {
  return /(?:AX|BX|CX|S|B)$/i.test(route) || /^(?:5X|10X|30X|AP1X)$/i.test(route);
}

function isMacauDaytime(now: Date): boolean {
  const hour = Number(nowMacauIso(now).slice(11, 13));
  return hour >= 6 && hour < 23;
}

function isMacauPeakHour(now: Date): boolean {
  const iso = nowMacauIso(now);
  const mins = Number(iso.slice(11, 13)) * 60 + Number(iso.slice(14, 16));
  return (mins >= 7 * 60 && mins <= 9 * 60 + 30) || (mins >= 16 * 60 + 30 && mins <= 19 * 60 + 30);
}

function buildStopToRoutesMap(index: MacauNetworkIndex): Map<string, NetworkStopRouteInfo[]> {
  const map = new Map<string, NetworkStopRouteInfo[]>();
  for (const r of index.routes) {
    const seenOnRoute = new Set<string>();
    for (let i = 0; i < r.stops.length; i++) {
      const code = r.stops[i]!;
      if (seenOnRoute.has(code)) continue;
      seenOnRoute.add(code);
      const list = map.get(code) ?? [];
      list.push({
        route: r.route,
        direction: r.dir,
        circular: r.circular,
        origin: r.origin,
        destination: r.dest,
        sequence: i + 1,
      });
      map.set(code, list);
    }
  }
  return map;
}

function buildTransferNeighbors(
  index: MacauNetworkIndex,
): Map<string, Array<{ code: string; walkM: number }>> {
  const map = new Map<string, Array<{ code: string; walkM: number }>>();
  const entries = Object.entries(index.stops);
  const byBase = new Map<string, string[]>();

  for (const [code] of entries) {
    const base = baseStopCode(code);
    const list = byBase.get(base) ?? [];
    list.push(code);
    byBase.set(base, list);
  }

  for (let i = 0; i < entries.length; i++) {
    const [codeA, stopA] = entries[i]!;
    const neighborMap = new Map<string, number>();
    neighborMap.set(codeA, 0);

    for (const sib of byBase.get(baseStopCode(codeA)) ?? []) {
      if (sib === codeA) continue;
      const stopB = index.stops[sib];
      const dist = hasCoords(stopA) && hasCoords(stopB) ? haversineMeters(stopA, stopB) : 40;
      neighborMap.set(sib, dist);
    }

    if (hasCoords(stopA)) {
      for (let j = 0; j < entries.length; j++) {
        if (i === j) continue;
        const [codeB, stopB] = entries[j]!;
        if (!hasCoords(stopB)) continue;
        if (Math.abs(stopA.lat - stopB.lat) > 0.0016 || Math.abs(stopA.lng - stopB.lng) > 0.0016) {
          continue;
        }
        const m = haversineMeters(stopA, stopB);
        if (m <= TRANSFER_WALK_M) {
          const prev = neighborMap.get(codeB);
          if (prev === undefined || m < prev) neighborMap.set(codeB, m);
        }
      }
    }

    const sorted = Array.from(neighborMap.entries())
      .map(([code, walkM]) => ({ code, walkM }))
      .sort((a, b) => a.walkM - b.walkM);
    map.set(codeA, sorted);
  }
  return map;
}

export async function loadMacauNetworkIndex(
  env: Env,
  nowFn: () => Date = () => new Date(),
): Promise<CachedIndex> {
  const kv = env.COMMUTE_KV;
  if (!kv) {
    throw new ValidationError(
      "Macau network index requires Cloud KV (COMMUTE_KV), which is not configured on this Worker.",
    );
  }
  const nowMs = nowFn().getTime();
  const cached = indexCache.get(kv);
  if (cached && cached.expiresAt > nowMs) {
    return cached;
  }

  const raw = await kv.get(KV_NETWORK_INDEX_KEY);
  if (!raw) {
    throw new ValidationError(
      "All-Macau bus network index is not uploaded to KV yet (key: macau_network_index_v1). Use find_stop_on_routes with candidate route numbers as a fallback.",
    );
  }

  let parsed: MacauNetworkIndex;
  try {
    parsed = JSON.parse(raw) as MacauNetworkIndex;
  } catch {
    throw new ValidationError("Stored Macau network index JSON in KV is corrupted.");
  }
  if (!parsed || typeof parsed !== "object" || !parsed.stops || !Array.isArray(parsed.routes)) {
    throw new ValidationError("Stored Macau network index has an invalid schema.");
  }

  const routeNameSet = new Set(parsed.routes.map((r) => r.route.trim().toUpperCase()));
  const entry: CachedIndex = {
    index: parsed,
    routeNameSet,
    stopToRoutes: buildStopToRoutesMap(parsed),
    transferNeighbors: buildTransferNeighbors(parsed),
    expiresAt: nowMs + INDEX_CACHE_TTL_MS,
  };
  indexCache.set(kv, entry);
  return entry;
}

/**
 * Checks whether a route number exists in the official 90-route Macau DSAT index.
 * If not (e.g., an LLM hallucinated "25A" instead of "25AX"), returns ranked suggestions
 * immediately so the assistant self-corrects on the first call.
 */
export async function validateRouteAgainstIndex(
  env: Env,
  routeInput: string,
  nowFn: () => Date = () => new Date(),
): Promise<{ valid: true } | { valid: false; route: string; suggestions: string[]; message: string }> {
  const route = normalizeRoute(routeInput);
  let cached: CachedIndex;
  try {
    cached = await loadMacauNetworkIndex(env, nowFn);
  } catch {
    // Gracefully skip check if KV index is not present (e.g. unit tests without index)
    return { valid: true };
  }
  // Only enforce strict route-existence check against full production indexes (>= 20 routes)
  if (cached.routeNameSet.size < 20) {
    return { valid: true };
  }
  if (cached.routeNameSet.has(route)) {
    return { valid: true };
  }

  const baseMatch = /^([A-Z]*\d+)/.exec(route);
  const baseNum = baseMatch ? baseMatch[1]! : route;
  const scored: Array<{ candidate: string; score: number }> = [];

  for (const candidate of cached.routeNameSet) {
    let score = 0;
    if (candidate.startsWith(route)) score = 100; // e.g., "25A" -> "25AX"
    else if (route.startsWith(candidate) && candidate.length >= 2) score = 85; // e.g., "25A" -> "25"
    else {
      const cMatch = /^([A-Z]*\d+)/.exec(candidate);
      if (cMatch && cMatch[1] === baseNum) score = 80; // e.g., "25B", "25BS"
    }
    if (score > 0) scored.push({ candidate, score });
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.candidate.localeCompare(b.candidate, undefined, { numeric: true });
  });
  const suggestions = scored.slice(0, 5).map((s) => s.candidate);
  const sugText =
    suggestions.length > 0
      ? `澳門 DSAT 並無路線「${route}」。你是否指：${suggestions.join("、")}？請直接改用正確的官方路線號重查（例如切勿將 25AX 縮寫為 25A）。`
      : `澳門 DSAT 並無路線「${route}」，請先用 search_macau_stops 確認途經該站的正確路線號。`;

  return { valid: false, route, suggestions, message: sugText };
}

function normalizeQuery(raw: string, fieldName = "query"): string {
  const q = raw.trim();
  if (!q) {
    throw new ValidationError(`${fieldName} cannot be empty`);
  }
  if (q.length > 60) {
    throw new ValidationError(`${fieldName} is too long (max 60 characters)`);
  }
  return q;
}

function scoreStopMatch(
  code: string,
  stop: { tc: string; sc?: string; en?: string; lane?: string },
  terms: string[],
): number {
  const codeLower = code.toLowerCase();
  const baseLower = baseStopCode(code).toLowerCase();
  const tcLower = stop.tc.toLowerCase();
  const scLower = (stop.sc ?? "").toLowerCase();
  const enLower = (stop.en ?? "").toLowerCase();
  const laneLower = (stop.lane ?? "").toLowerCase();

  let bestScore = 0;
  for (const term of terms) {
    const t = term.toLowerCase();
    if (!t) continue;
    let score = 0;
    if (codeLower === t) score = 100;
    else if (baseLower === t) score = 95;
    else if (tcLower === t || scLower === t || enLower === t) score = 90;
    else if (tcLower.endsWith(`/${t}`) || scLower.endsWith(`/${t}`)) score = 85;
    else if (tcLower.startsWith(t) || scLower.startsWith(t) || enLower.startsWith(t)) score = 75;
    else if (tcLower.includes(t) || scLower.includes(t) || enLower.includes(t)) score = 60;
    else if (codeLower.startsWith(t) || laneLower.includes(t)) score = 45;

    if (score > bestScore) bestScore = score;
  }
  return bestScore;
}

const VENUE_SUFFIX_RE =
  /(?:電影院|电影院|戲院|戏院|影院|商場|商场|購物中心|购物中心|大酒店|酒店|飯店|饭店|門口|门口|附近|裡面|里面|站)$/i;

function findMatchingStopsWithAliases(
  index: MacauNetworkIndex,
  rawQuery: string,
): {
  scoredCodes: Array<{ code: string; score: number }>;
  aliasNote?: string;
} {
  const query = rawQuery.trim();
  const directHits: Array<{ code: string; score: number }> = [];

  for (const [code, stop] of Object.entries(index.stops)) {
    const score = scoreStopMatch(code, stop, [query]);
    if (score > 0) {
      directHits.push({ code, score });
    }
  }

  if (directHits.length > 0) {
    directHits.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      const lenA = index.stops[a.code]!.tc.length;
      const lenB = index.stops[b.code]!.tc.length;
      if (lenA !== lenB) return lenA - lenB;
      return a.code.localeCompare(b.code, undefined, { numeric: true });
    });
    return { scoredCodes: directHits };
  }

  // Fallback 1: Strip common trailing venue words (e.g. "葡京人電影院" -> "葡京人", "銀河商場" -> "銀河")
  const stripped = query.replace(VENUE_SUFFIX_RE, "").trim();
  if (stripped.length >= 2 && stripped !== query) {
    const strippedHits: Array<{ code: string; score: number }> = [];
    for (const [code, stop] of Object.entries(index.stops)) {
      const score = scoreStopMatch(code, stop, [stripped]);
      if (score > 0) strippedHits.push({ code, score });
    }
    if (strippedHits.length > 0) {
      strippedHits.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return a.code.localeCompare(b.code, undefined, { numeric: true });
      });
      return {
        scoredCodes: strippedHits,
        aliasNote: `已自動由「${query}」對應至站點關鍵字「${stripped}」。`,
      };
    }
  }

  // Fallback 2: Landmark aliases (e.g. 大三巴 -> 新馬路/白鴿巢, 拱北 -> 關閘)
  const qLower = query.toLowerCase();
  const alias = MACAU_LANDMARK_ALIASES.find((a) =>
    a.triggers.some((trig) => qLower.includes(trig.toLowerCase())),
  );
  if (alias) {
    const aliasHits: Array<{ code: string; score: number }> = [];
    for (const [code, stop] of Object.entries(index.stops)) {
      const score = scoreStopMatch(code, stop, alias.targets);
      if (score > 0) aliasHits.push({ code, score });
    }
    aliasHits.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return a.code.localeCompare(b.code, undefined, { numeric: true });
    });
    return { scoredCodes: aliasHits, aliasNote: alias.note };
  }

  // Fallback 3: Reverse core-name match (e.g. "新濠天地水舞間" contains stop core name "新濠天地")
  if (query.length >= 4) {
    const reverseHits: Array<{ code: string; score: number }> = [];
    for (const [code, stop] of Object.entries(index.stops)) {
      const segments = [
        ...stop.tc.split("/"),
        ...(stop.sc ? stop.sc.split("/") : []),
      ]
        .map((seg) => seg.trim())
        .filter((seg) => seg.length >= 3);
      let bestSegLen = 0;
      for (const seg of segments) {
        if (qLower.includes(seg.toLowerCase()) && seg.length > bestSegLen) {
          bestSegLen = seg.length;
        }
      }
      if (bestSegLen >= 3) {
        reverseHits.push({ code, score: 50 + bestSegLen * 5 });
      }
    }
    if (reverseHits.length > 0) {
      reverseHits.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return a.code.localeCompare(b.code, undefined, { numeric: true });
      });
      return { scoredCodes: reverseHits };
    }
  }

  return { scoredCodes: [] };
}

function expandWalkableStopMap(
  index: MacauNetworkIndex,
  exactCodes: string[],
  maxWalkMeters: number,
): Map<string, number> {
  const walkMap = new Map<string, number>();
  const anchorPoints: GeoPoint[] = [];

  for (const code of exactCodes) {
    walkMap.set(code, 0);
    const s = index.stops[code];
    if (hasCoords(s)) {
      anchorPoints.push({ lat: s.lat, lng: s.lng });
    }
  }

  if (anchorPoints.length === 0 || maxWalkMeters <= 0) {
    return walkMap;
  }

  const degMargin = (maxWalkMeters + 100) / 110_000;
  for (const [code, stop] of Object.entries(index.stops)) {
    if (walkMap.has(code) || !hasCoords(stop)) continue;
    let bestM = Infinity;
    for (const anchor of anchorPoints) {
      if (
        Math.abs(stop.lat - anchor.lat) > degMargin ||
        Math.abs(stop.lng - anchor.lng) > degMargin
      ) {
        continue;
      }
      const m = haversineMeters(anchor, stop);
      if (m < bestM) bestM = m;
    }
    if (bestM <= maxWalkMeters) {
      walkMap.set(code, bestM);
    }
  }

  return walkMap;
}

/**
 * Fast realtime-only route fetch (1 HTTP call per route, zero static getRouteData.html call).
 * Returning the full RouteData lets us evaluate arrivals at MULTIPLE nearby exit stops
 * along the same route purely in-memory with ZERO extra network calls!
 */
async function fetchRealtimeRouteFastWithFallback(
  dsat: DsatProvider,
  index: MacauNetworkIndex,
  route: string,
  stopCode: string,
  direction: 0 | 1,
): Promise<{ arrivals: ArrivalsResult; routeData: RouteData }> {
  const nameLookup = (code: string) => index.stops[code]?.tc ?? null;
  let routeData = await dsat.fetchRouteRealtimeFast(route, direction, nameLookup);
  if (routeData.stops.length === 0 && direction === 1) {
    routeData = await dsat.fetchRouteRealtimeFast(route, 0, nameLookup);
  }
  const primary = arrivalsFromRouteData(routeData, stopCode, 2);
  if (primary.status === "stop_not_on_route") {
    const altDir: 0 | 1 = routeData.direction_used === 0 ? 1 : 0;
    const altData = await dsat.fetchRouteRealtimeFast(route, altDir, nameLookup);
    if (altData.stops.length > 0) {
      const altRes = arrivalsFromRouteData(altData, stopCode, 2);
      if (altRes.status !== "stop_not_on_route" && altRes.status !== "no_route_data") {
        return { arrivals: altRes, routeData: altData };
      }
    }
  }
  return { arrivals: primary, routeData };
}

/**
 * Multi-exit stop grouper: given already-fetched live RouteData for each probed direct route,
 * computes exact live `stops_away` at EVERY walkable nearby stop (<=350m) that the route serves
 * before reaching the destination — e.g. showing 51A at BOTH T359 (蓮花圓形地) AND T377 (路氹城馬路/巴黎人)
 * with ZERO extra DSAT HTTP requests!
 */
function buildMultiExitStopGroups(
  index: MacauNetworkIndex,
  directRoutes: DirectRouteMatch[],
  originWalkMap: Map<string, number>,
  destWalkMap: Map<string, number>,
  routeDataByRouteDir: Map<string, RouteData>,
): QuickDepartStopGroup[] {
  const indexRouteByKey = new Map(index.routes.map((r) => [`${r.route}|${r.dir}`, r]));
  const groupMap = new Map<string, QuickDepartStopGroup>();
  const seenStopRoute = new Set<string>();

  for (const d of directRoutes) {
    // Skip dead routes (0 live buses) when live data confirmed they are out of service
    if (d.live_bus_count === 0) continue;
    const rdKey = `${d.route}|${d.direction}`;
    const routeData = routeDataByRouteDir.get(rdKey);
    const idxRoute = indexRouteByKey.get(rdKey);
    if (!routeData || !idxRoute) continue;

    // Find all walkable origin stops on this route that precede a valid destination stop
    const destIndices: number[] = [];
    for (let i = 0; i < idxRoute.stops.length; i++) {
      if (destWalkMap.has(idxRoute.stops[i]!)) destIndices.push(i);
    }
    if (destIndices.length === 0) continue;

    const candidateOriginIndices: number[] = [];
    for (let i = 0; i < idxRoute.stops.length; i++) {
      const code = idxRoute.stops[i]!;
      if (!originWalkMap.has(code)) continue;
      // Keep this stop if there is a downstream destination stop (non-wrapped)
      const bestDestIdx = destIndices.find((di) => di > i && idxRoute.stops[di] !== code);
      if (bestDestIdx !== undefined) {
        candidateOriginIndices.push(i);
      }
    }

    // Always include the route's primary board_stop as fallback if wrapped circular
    const boardStopCodes =
      candidateOriginIndices.length > 0
        ? candidateOriginIndices.map((i) => ({
            code: idxRoute.stops[i]!,
            destIdx: destIndices.find((di) => di > i && idxRoute.stops[di] !== idxRoute.stops[i])!,
            origIdx: i,
          }))
        : [{ code: d.board_stop, destIdx: -1, origIdx: -1 }];

    for (const entry of boardStopCodes) {
      const pairKey = `${entry.code}|${d.route}`;
      if (seenStopRoute.has(pairKey)) continue;
      seenStopRoute.add(pairKey);

      const walkM = originWalkMap.get(entry.code) ?? d.origin_walk_m ?? 0;
      const arr = arrivalsFromRouteData(routeData, entry.code, 1);
      const liveStops = arr.arrivals[0]?.stops_away ?? null;
      const rideStops =
        entry.destIdx > entry.origIdx && entry.origIdx >= 0
          ? entry.destIdx - entry.origIdx
          : d.stops_between;
      // Exclude opposite-side-of-street stops on circular routes that add >3 extra stops (e.g. 22 stops vs 2 stops!)
      if (rideStops > d.stops_between + 3) continue;
      const alightName =
        entry.destIdx >= 0
          ? (index.stops[idxRoute.stops[entry.destIdx]!]?.tc ?? d.alight_stop_name)
          : d.alight_stop_name;

      const busRow = {
        route: d.route,
        live_stops_away: liveStops,
        ride_stops: rideStops,
        alight_stop_name: alightName,
      };
      const existing = groupMap.get(entry.code);
      if (!existing) {
        groupMap.set(entry.code, {
          stop_code: entry.code,
          stop_name: index.stops[entry.code]?.tc ?? entry.code,
          walk_m: walkM,
          walk_min: walkM > 0 ? estimateWalkMinutes(walkM) : 0,
          buses: [busRow],
        });
      } else {
        existing.buses.push(busRow);
      }
    }
  }

  const groups = Array.from(groupMap.values()).sort((a, b) => a.walk_m - b.walk_m);
  for (const g of groups) {
    g.buses.sort((a, b) => (a.live_stops_away ?? 999) - (b.live_stops_away ?? 999));
  }
  return groups;
}

export async function searchMacauStops(
  env: Env,
  params: { query: string; limit?: number },
  nowFn: () => Date = () => new Date(),
): Promise<NetworkStopSearchResult & { notes?: string[] }> {
  const query = normalizeQuery(params.query, "query");
  const limit = Math.max(1, Math.min(25, Math.floor(params.limit ?? 10)));
  const { index, stopToRoutes } = await loadMacauNetworkIndex(env, nowFn);

  const { scoredCodes, aliasNote } = findMatchingStopsWithAliases(index, query);
  const matches: NetworkStopSearchMatch[] = scoredCodes.slice(0, limit).map(({ code }) => {
    const s = index.stops[code]!;
    return {
      stop_code: code,
      stop_name: s.tc,
      ...(s.sc ? { stop_name_sc: s.sc } : {}),
      ...(s.en ? { stop_name_en: s.en } : {}),
      ...(s.lane ? { lane_name: s.lane } : {}),
      served_by: stopToRoutes.get(code) ?? [],
    };
  });

  return {
    query,
    total_matches: scoredCodes.length,
    matches,
    index_generated_at: index.generated_at,
    index_route_count: index.route_count,
    index_stop_count: index.stop_count,
    ...(aliasNote ? { notes: [aliasNote] } : {}),
  };
}

interface LegCandidate {
  route: string;
  dir: 0 | 1;
  circular: boolean;
  towards: string;
  boardStop: string;
  alightStop: string;
  hubStop: string;
  stopsBetween: number;
  endWalkM: number;
}

function computeOneTransferRoutes(
  cached: CachedIndex,
  originWalkMap: Map<string, number>,
  destWalkMap: Map<string, number>,
  directNonWrappedMinStops: number | null,
  daytime: boolean,
  peakHour: boolean,
  maxTransfers = 3,
): TransferRouteOption[] {
  const { index, transferNeighbors } = cached;
  if (originWalkMap.size === 0 || destWalkMap.size === 0) return [];

  const originBaseSet = new Set(Array.from(originWalkMap.keys()).map(baseStopCode));
  const destBaseSet = new Set(Array.from(destWalkMap.keys()).map(baseStopCode));

  const leg1Best = new Map<string, LegCandidate>();
  const leg2Best = new Map<string, LegCandidate>();

  for (const r of index.routes) {
    const oIndices: number[] = [];
    const dIndices: number[] = [];
    for (let i = 0; i < r.stops.length; i++) {
      const code = r.stops[i]!;
      if (originWalkMap.has(code)) oIndices.push(i);
      if (destWalkMap.has(code)) dIndices.push(i);
    }

    if (oIndices.length > 0) {
      for (const oi of oIndices) {
        const boardStop = r.stops[oi]!;
        const oWalk = originWalkMap.get(boardStop) ?? 0;
        const maxHi = Math.min(r.stops.length - 1, oi + 22);
        for (let hi = oi + 1; hi <= maxHi; hi++) {
          const hubStop = r.stops[hi]!;
          const hubBase = baseStopCode(hubStop);
          if (originBaseSet.has(hubBase) || destBaseSet.has(hubBase)) continue;
          const stopsBetween = hi - oi;
          const key = `${r.route}|${r.dir}|${hubStop}`;
          const prev = leg1Best.get(key);
          const cost = stopsBetween + oWalk / 120;
          const prevCost = prev ? prev.stopsBetween + prev.endWalkM / 120 : Infinity;
          if (cost < prevCost) {
            leg1Best.set(key, {
              route: r.route,
              dir: r.dir,
              circular: r.circular,
              towards: r.dest,
              boardStop,
              alightStop: hubStop,
              hubStop,
              stopsBetween,
              endWalkM: oWalk,
            });
          }
        }
      }
    }

    if (dIndices.length > 0) {
      for (const di of dIndices) {
        const alightStop = r.stops[di]!;
        const dWalk = destWalkMap.get(alightStop) ?? 0;
        const minHi = Math.max(0, di - 22);
        for (let hi = minHi; hi < di; hi++) {
          const hubStop = r.stops[hi]!;
          const hubBase = baseStopCode(hubStop);
          if (originBaseSet.has(hubBase) || destBaseSet.has(hubBase)) continue;
          const stopsBetween = di - hi;
          const key = `${r.route}|${r.dir}|${hubStop}`;
          const prev = leg2Best.get(key);
          const cost = stopsBetween + dWalk / 120;
          const prevCost = prev ? prev.stopsBetween + prev.endWalkM / 120 : Infinity;
          if (cost < prevCost) {
            leg2Best.set(key, {
              route: r.route,
              dir: r.dir,
              circular: r.circular,
              towards: r.dest,
              boardStop: hubStop,
              alightStop,
              hubStop,
              stopsBetween,
              endWalkM: dWalk,
            });
          }
        }
      }
    }
  }

  const leg2ByBoardStop = new Map<string, LegCandidate[]>();
  for (const c of leg2Best.values()) {
    const arr = leg2ByBoardStop.get(c.boardStop) ?? [];
    arr.push(c);
    leg2ByBoardStop.set(c.boardStop, arr);
  }

  const maxAllowedTotalStops =
    directNonWrappedMinStops !== null ? Math.max(directNonWrappedMinStops + 7, 20) : 32;

  const bestByRoutePair = new Map<string, { score: number; option: TransferRouteOption }>();

  for (const l1 of leg1Best.values()) {
    const neighbors = transferNeighbors.get(l1.alightStop) ?? [{ code: l1.alightStop, walkM: 0 }];
    const origStopObj = index.stops[l1.boardStop];
    const hub1StopObj = index.stops[l1.alightStop];

    for (const nb of neighbors) {
      const l2List = leg2ByBoardStop.get(nb.code);
      if (!l2List || l2List.length === 0) continue;

      const hubBase = baseStopCode(l1.alightStop);
      const samePlatform = l1.alightStop === nb.code;
      const sameBaseHub = hubBase === baseStopCode(nb.code);
      const isMajorHub =
        MAJOR_MACAU_HUB_BASES.has(hubBase) || MAJOR_MACAU_HUB_BASES.has(baseStopCode(nb.code));

      for (const l2 of l2List) {
        if (l1.route === l2.route) continue;
        const totalStops = l1.stopsBetween + l2.stopsBetween;
        if (totalStops > maxAllowedTotalStops) continue;

        let detourRatio: number | undefined;
        let detourPenalty = 0;
        const destStopObj = index.stops[l2.alightStop];
        if (hasCoords(origStopObj) && hasCoords(hub1StopObj) && hasCoords(destStopObj)) {
          const directM = haversineMeters(origStopObj, destStopObj);
          const leg1M = haversineMeters(origStopObj, hub1StopObj);
          const leg2M = haversineMeters(hub1StopObj, destStopObj);
          const viaM = leg1M + leg2M;
          if (directM >= 400) {
            detourRatio = Math.round((viaM / directM) * 100) / 100;
            if (directM >= 1000 && (detourRatio > 1.75 || viaM - directM > 2800)) {
              continue;
            }
            detourPenalty = Math.max(0, (detourRatio - 1.15) * 12);
          }
        }

        const walkPenalty = (l1.endWalkM + l2.endWalkM + nb.walkM) / 100;
        const nightPenalty =
          daytime && (isNightOnlyRoute(l1.route) || isNightOnlyRoute(l2.route)) ? 40 : 0;
        const offPeakExpressPenalty =
          !peakHour && (isPeakOrExpressRoute(l1.route) || isPeakOrExpressRoute(l2.route)) ? 4 : 0;
        const transferPenalty = samePlatform ? 2 : sameBaseHub ? 3 : 4;
        const score =
          totalStops +
          transferPenalty +
          walkPenalty +
          detourPenalty -
          (isMajorHub ? 1.5 : 0) +
          nightPenalty +
          offPeakExpressPenalty;

        const pairKey = `${l1.route}->${l2.route}`;
        const prev = bestByRoutePair.get(pairKey);
        if (!prev || score < prev.score) {
          const hubName =
            index.stops[l1.alightStop]?.tc ?? index.stops[l2.boardStop]?.tc ?? hubBase;
          bestByRoutePair.set(pairKey, {
            score,
            option: {
              leg1: {
                route: l1.route,
                direction: l1.dir,
                circular: l1.circular,
                towards: l1.towards,
                board_stop: l1.boardStop,
                board_stop_name: index.stops[l1.boardStop]?.tc ?? l1.boardStop,
                alight_stop: l1.alightStop,
                alight_stop_name: index.stops[l1.alightStop]?.tc ?? l1.alightStop,
                stops_between: l1.stopsBetween,
              },
              leg2: {
                route: l2.route,
                direction: l2.dir,
                circular: l2.circular,
                towards: l2.towards,
                board_stop: l2.boardStop,
                board_stop_name: index.stops[l2.boardStop]?.tc ?? l2.boardStop,
                alight_stop: l2.alightStop,
                alight_stop_name: index.stops[l2.alightStop]?.tc ?? l2.alightStop,
                stops_between: l2.stopsBetween,
              },
              transfer_hub_base: hubBase,
              transfer_hub_name: hubName,
              same_stop_platform: samePlatform,
              ...(nb.walkM > 0 ? { transfer_walk_m: nb.walkM } : {}),
              ...(l1.endWalkM > 0 ? { origin_walk_m: l1.endWalkM } : {}),
              ...(l2.endWalkM > 0 ? { dest_walk_m: l2.endWalkM } : {}),
              ...(detourRatio !== undefined ? { detour_ratio: detourRatio } : {}),
              total_stops: totalStops,
              free_transfer_eligible: l1.route !== l2.route,
            },
          });
        }
      }
    }
  }

  let ranked = Array.from(bestByRoutePair.values()).sort((a, b) => {
    if (a.score !== b.score) return a.score - b.score;
    return a.option.total_stops - b.option.total_stops;
  });

  if (daytime) {
    const daytimeOnly = ranked.filter(
      (item) =>
        !isNightOnlyRoute(item.option.leg1.route) && !isNightOnlyRoute(item.option.leg2.route),
    );
    if (daytimeOnly.length > 0) {
      ranked = daytimeOnly;
    }
  }

  const picked: TransferRouteOption[] = [];
  const leg1Count = new Map<string, number>();
  const leg2Count = new Map<string, number>();
  let expressCount = 0;

  for (const item of ranked) {
    if (picked.length >= maxTransfers) break;
    const c1 = leg1Count.get(item.option.leg1.route) ?? 0;
    const c2 = leg2Count.get(item.option.leg2.route) ?? 0;
    const isExp =
      isPeakOrExpressRoute(item.option.leg1.route) || isPeakOrExpressRoute(item.option.leg2.route);
    if (ranked.length > maxTransfers) {
      if (c1 >= 1 && picked.length < maxTransfers - 1) continue;
      if (c2 >= 2) continue;
      if (!peakHour && isExp && expressCount >= 1) continue;
    }
    leg1Count.set(item.option.leg1.route, c1 + 1);
    leg2Count.set(item.option.leg2.route, c2 + 1);
    if (isExp) expressCount++;
    picked.push(item.option);
  }
  if (picked.length < maxTransfers) {
    const chosenKeys = new Set(picked.map((p) => `${p.leg1.route}->${p.leg2.route}`));
    for (const item of ranked) {
      if (picked.length >= maxTransfers) break;
      const k = `${item.option.leg1.route}->${item.option.leg2.route}`;
      if (chosenKeys.has(k)) continue;
      chosenKeys.add(k);
      picked.push(item.option);
    }
  }
  return picked;
}

function buildWalkNote(
  boardStopName: string,
  boardStopCode: string,
  originWalkM: number,
  alightStopName: string,
  destQuery: string,
  destWalkM: number,
): string | undefined {
  const parts: string[] = [];
  if (originWalkM >= 80) {
    parts.push(
      `步行約 ${estimateWalkMinutes(originWalkM)} 分鐘（${originWalkM}m）至 ${boardStopName}（${boardStopCode}）上車`,
    );
  }
  if (destWalkM >= 80) {
    parts.push(
      `於 ${alightStopName} 下車步行約 ${estimateWalkMinutes(destWalkM)} 分鐘（${destWalkM}m）至 ${destQuery}`,
    );
  }
  return parts.length > 0 ? parts.join("；") : undefined;
}

function computeDirectRoutesCore(
  index: MacauNetworkIndex,
  originWalkMap: Map<string, number>,
  destWalkMap: Map<string, number>,
  destLabel: string,
  daytime: boolean,
  peakHour: boolean,
): DirectRouteMatch[] {
  const scoredDirects: Array<{ score: number; match: DirectRouteMatch }> = [];

  if (originWalkMap.size === 0 || destWalkMap.size === 0) return [];

  for (const r of index.routes) {
    const originIndices: number[] = [];
    const destIndices: number[] = [];
    for (let i = 0; i < r.stops.length; i++) {
      const code = r.stops[i]!;
      if (originWalkMap.has(code)) originIndices.push(i);
      if (destWalkMap.has(code)) destIndices.push(i);
    }
    if (originIndices.length === 0 || destIndices.length === 0) continue;

    const cycleIntervals = r.circular ? r.stops.length - 1 : r.stops.length;
    let best: {
      originIdx: number;
      destIdx: number;
      stopsBetween: number;
      wrapped: boolean;
      originWalkM: number;
      destWalkM: number;
      cost: number;
    } | null = null;

    for (const oi of originIndices) {
      const boardCode = r.stops[oi]!;
      const oWalk = originWalkMap.get(boardCode) ?? 0;
      for (const di of destIndices) {
        const alightCode = r.stops[di]!;
        if (boardCode === alightCode) continue;
        const dWalk = destWalkMap.get(alightCode) ?? 0;

        let stopsBetween: number | null = null;
        let wrapped = false;

        if (di > oi) {
          stopsBetween = di - oi;
        } else if (r.circular && cycleIntervals > 0 && oi < cycleIntervals && di < cycleIntervals) {
          const candidateStops = cycleIntervals - oi + di;
          if (
            candidateStops <= MAX_WRAPPED_CIRCULAR_STOPS &&
            (cycleIntervals < 15 || candidateStops <= Math.floor(cycleIntervals * 0.55))
          ) {
            stopsBetween = candidateStops;
            wrapped = true;
          }
        }

        if (stopsBetween === null || stopsBetween <= 0) continue;

        const cost = stopsBetween + oWalk / 110 + dWalk / 110 + (wrapped ? 5 : 0);
        if (!best || cost < best.cost) {
          best = {
            originIdx: oi,
            destIdx: di,
            stopsBetween,
            wrapped,
            originWalkM: oWalk,
            destWalkM: dWalk,
            cost,
          };
        }
      }
    }

    if (best) {
      const boardCode = r.stops[best.originIdx]!;
      const alightCode = r.stops[best.destIdx]!;
      const boardName = index.stops[boardCode]?.tc ?? boardCode;
      const alightName = index.stops[alightCode]?.tc ?? alightCode;
      const walkNote = buildWalkNote(
        boardName,
        boardCode,
        best.originWalkM,
        alightName,
        destLabel,
        best.destWalkM,
      );

      const nightPenalty = daytime && isNightOnlyRoute(r.route) ? 100 : 0;
      const offPeakExpPenalty = !peakHour && isPeakOrExpressRoute(r.route) ? 5 : 0;

      scoredDirects.push({
        score: best.cost + nightPenalty + offPeakExpPenalty,
        match: {
          route: r.route,
          direction: r.dir,
          circular: r.circular,
          towards: r.dest,
          board_stop: boardCode,
          board_stop_name: boardName,
          alight_stop: alightCode,
          alight_stop_name: alightName,
          stops_between: best.stopsBetween,
          ...(best.wrapped ? { wrapped_circular: true } : {}),
          ...(best.originWalkM > 0 ? { origin_walk_m: best.originWalkM } : {}),
          ...(best.destWalkM > 0 ? { dest_walk_m: best.destWalkM } : {}),
          ...(walkNote ? { walk_note: walkNote } : {}),
        },
      });
    }
  }

  scoredDirects.sort((a, b) => {
    if (a.score !== b.score) return a.score - b.score;
    return a.match.route.localeCompare(b.match.route, undefined, { numeric: true });
  });

  const closeDaytimeDirects = scoredDirects.filter(
    (s) =>
      (s.match.dest_walk_m ?? 0) <= STANDARD_WALK_M &&
      !s.match.wrapped_circular &&
      !(daytime && isNightOnlyRoute(s.match.route)) &&
      !(!peakHour && isPeakOrExpressRoute(s.match.route)),
  );
  const bestCloseStops =
    closeDaytimeDirects.length > 0 ? closeDaytimeDirects[0]!.match.stops_between : null;

  return scoredDirects
    .filter((s) => {
      const dWalk = s.match.dest_walk_m ?? 0;
      if (dWalk > STANDARD_WALK_M && bestCloseStops !== null) {
        return s.match.stops_between <= bestCloseStops - 5;
      }
      return true;
    })
    .map((s) => s.match);
}

const HOME_ALIAS_RE = /^(home|家|在家|我家|屋企|喺屋企|回家|返屋企|住處|住处|to_home)$/i;
const WORK_ALIAS_RE = /^(work|office|公司|在公司|喺公司|上班|返工|to_work)$/i;
const GYM_ALIAS_RE = /^(gym|健身|健身房|在健身房|to_gym)$/i;

async function resolvePlaceQueryStops(
  env: Env,
  index: MacauNetworkIndex,
  rawQuery: string,
  role: "origin" | "destination",
): Promise<{
  exactCodes: string[];
  label: string;
  aliasNote?: string;
  isPersonalAlias: boolean;
}> {
  const q = rawQuery.trim();
  const isHome = HOME_ALIAS_RE.test(q);
  const isWork = WORK_ALIAS_RE.test(q);
  const isGym = GYM_ALIAS_RE.test(q);

  if (isHome || isWork || isGym) {
    const { profiles } = await loadCommuteProfilesAsync(env);
    const codeSet = new Set<string>();

    if (isHome) {
      const toWork = profiles.to_work;
      const toHome = profiles.to_home;
      if (toWork?.stop_code) codeSet.add(toWork.stop_code);
      for (const opt of toWork?.options ?? []) {
        if (opt.board_stop) codeSet.add(opt.board_stop);
      }
      for (const opt of toHome?.options ?? []) {
        if (opt.alight_stop) codeSet.add(opt.alight_stop);
      }
      const exactCodes = Array.from(codeSet).filter((c) => Boolean(index.stops[c]));
      const firstName = exactCodes.map((c) => index.stops[c]?.tc).find(Boolean) ?? "住處附近";
      return {
        exactCodes,
        label: role === "destination" ? `回家（${firstName}一帶）` : `家（${firstName}一帶）`,
        isPersonalAlias: true,
      };
    }

    if (isWork) {
      for (const opt of profiles.to_work?.options ?? []) {
        if (opt.alight_stop) codeSet.add(opt.alight_stop);
      }
      if (profiles.to_home?.stop_code) codeSet.add(profiles.to_home.stop_code);
      const exactCodes = Array.from(codeSet).filter((c) => Boolean(index.stops[c]));
      const firstName = exactCodes.map((c) => index.stops[c]?.tc).find(Boolean) ?? "公司附近";
      return {
        exactCodes,
        label: role === "destination" ? `去公司（${firstName}一帶）` : `公司（${firstName}一帶）`,
        isPersonalAlias: true,
      };
    }

    for (const opt of profiles.to_gym?.options ?? []) {
      if (opt.alight_stop) codeSet.add(opt.alight_stop);
    }
    const exactCodes = Array.from(codeSet).filter((c) => Boolean(index.stops[c]));
    const firstName = exactCodes.map((c) => index.stops[c]?.tc).find(Boolean) ?? "健身房附近";
    return {
      exactCodes,
      label: role === "destination" ? `去健身房（${firstName}一帶）` : `健身房（${firstName}一帶）`,
      isPersonalAlias: true,
    };
  }

  const search = findMatchingStopsWithAliases(index, q);
  return {
    exactCodes: search.scoredCodes.map((x) => x.code),
    label: q,
    aliasNote: search.aliasNote,
    isPersonalAlias: false,
  };
}

export async function findDirectRoutes(
  env: Env,
  params: {
    origin_query: string;
    destination_query: string;
    limit?: number;
    include_transfers?: boolean;
    include_live?: boolean;
    language?: Language;
  },
  nowFn: () => Date = () => new Date(),
  dsat?: DsatProvider,
): Promise<DirectRouteSearchResult> {
  const startedMs = Date.now();
  const originQuery = normalizeQuery(params.origin_query, "origin_query");
  const destQuery = normalizeQuery(params.destination_query, "destination_query");
  const limit = Math.max(1, Math.min(20, Math.floor(params.limit ?? 10)));
  const includeTransfers = params.include_transfers ?? true;
  const includeLive = params.include_live ?? true;
  normalizeLanguage(params.language ?? "zh-tw");

  const cached = await loadMacauNetworkIndex(env, nowFn);
  const { index } = cached;
  const nowDate = nowFn();
  const daytime = isMacauDaytime(nowDate);
  const peakHour = isMacauPeakHour(nowDate);

  const [originResolved, destResolved] = await Promise.all([
    resolvePlaceQueryStops(env, index, originQuery, "origin"),
    resolvePlaceQueryStops(env, index, destQuery, "destination"),
  ]);

  const exactOriginCodes = originResolved.exactCodes;
  const exactDestCodes = destResolved.exactCodes;

  const originWalkStandard = expandWalkableStopMap(index, exactOriginCodes, STANDARD_WALK_M);
  const destWalkStandard = expandWalkableStopMap(index, exactDestCodes, STANDARD_WALK_M);
  const destWalkExtended = expandWalkableStopMap(index, exactDestCodes, EXTENDED_DEST_WALK_M);

  const notes: string[] = [];
  if (originResolved.aliasNote) notes.push(`起點：${originResolved.aliasNote}`);
  if (destResolved.aliasNote) notes.push(`終點：${destResolved.aliasNote}`);

  const exactOriginPoints: GeoPoint[] = exactOriginCodes
    .map((c) => index.stops[c])
    .filter(hasCoords)
    .map((s) => ({ lat: s.lat, lng: s.lng }));
  const exactDestPoints: GeoPoint[] = exactDestCodes
    .map((c) => index.stops[c])
    .filter(hasCoords)
    .map((s) => ({ lat: s.lat, lng: s.lng }));
  const lrtOption = findMacauLrtOption(exactOriginPoints, exactDestPoints, 750);

  const filteredDirects = computeDirectRoutesCore(
    index,
    originWalkStandard,
    destWalkExtended,
    destQuery,
    daytime,
    peakHour,
  );

  const directMinStops = filteredDirects.length > 0 ? filteredDirects[0]!.stops_between : null;

  // Smart transfer suppression: if >=3 strong daytime direct routes exist (<=12 stops), skip noisy transfer computation
  const strongDaytimeDirects = filteredDirects.filter(
    (r) =>
      !r.wrapped_circular &&
      !(daytime && isNightOnlyRoute(r.route)) &&
      !(!peakHour && isPeakOrExpressRoute(r.route)),
  );
  const abundantDirectMode = strongDaytimeDirects.length >= 3 && (directMinStops ?? 99) <= 12;

  let transferRoutes =
    includeTransfers && !abundantDirectMode
      ? computeOneTransferRoutes(
          cached,
          originWalkStandard,
          destWalkStandard,
          directMinStops,
          daytime,
          peakHour,
          3,
        )
      : [];

  const slicedDirect = filteredDirects.slice(0, limit);

  // Pruned parallel fast realtime-only DSAT check (1 HTTP request per route, zero static fetches!)
  let liveCheckedRoutes = 0;
  let liveSummary: string | undefined;
  let byStopGroups: QuickDepartStopGroup[] | undefined;

  if (includeLive && dsat && (slicedDirect.length > 0 || transferRoutes.length > 0)) {
    type ProbeSpec = {
      key: string;
      route: string;
      stopCode: string;
      direction: 0 | 1;
    };
    const probeMap = new Map<string, ProbeSpec>();
    const maxBudget =
      transferRoutes.length === 0 ? MAX_LIVE_PROBES_DIRECT_MODE : MAX_LIVE_PROBES_TRANSFER_MODE;
    const addProbe = (spec: ProbeSpec) => {
      if (probeMap.has(spec.key) || probeMap.size >= maxBudget) return;
      probeMap.set(spec.key, spec);
    };

    const directProbeOrder = [...slicedDirect].sort((a, b) => {
      const aNight = daytime && isNightOnlyRoute(a.route) ? 1 : 0;
      const bNight = daytime && isNightOnlyRoute(b.route) ? 1 : 0;
      return aNight - bNight;
    });

    const directQuota =
      transferRoutes.length === 0
        ? Math.min(MAX_LIVE_PROBES_DIRECT_MODE, directProbeOrder.length)
        : Math.min(3, directProbeOrder.length);
    for (let i = 0; i < directQuota; i++) {
      const d = directProbeOrder[i]!;
      addProbe({
        key: `${d.route}|${d.board_stop}|${d.direction}`,
        route: d.route,
        stopCode: d.board_stop,
        direction: d.direction,
      });
    }

    if (transferRoutes.length > 0) {
      const leg1Quota = slicedDirect.length >= 2 ? 2 : 3;
      for (let i = 0; i < Math.min(leg1Quota, transferRoutes.length); i++) {
        const tx = transferRoutes[i]!;
        addProbe({
          key: `${tx.leg1.route}|${tx.leg1.board_stop}|${tx.leg1.direction}`,
          route: tx.leg1.route,
          stopCode: tx.leg1.board_stop,
          direction: tx.leg1.direction,
        });
      }
      for (const tx of transferRoutes) {
        if (probeMap.size >= maxBudget) break;
        addProbe({
          key: `${tx.leg2.route}|${tx.leg2.board_stop}|${tx.leg2.direction}`,
          route: tx.leg2.route,
          stopCode: tx.leg2.board_stop,
          direction: tx.leg2.direction,
        });
      }
    }

    const probes = Array.from(probeMap.values());
    liveCheckedRoutes = probes.length;

    const settled = await Promise.allSettled(
      probes.map(async (p) => {
        const { arrivals, routeData } = await fetchRealtimeRouteFastWithFallback(
          dsat,
          index,
          p.route,
          p.stopCode,
          p.direction,
        );
        return { key: p.key, routeDirKey: `${p.route}|${p.direction}`, res: arrivals, routeData };
      }),
    );

    const liveByKey = new Map<string, ArrivalsResult>();
    const routeDataByRouteDir = new Map<string, RouteData>();
    for (const item of settled) {
      if (item.status === "fulfilled") {
        liveByKey.set(item.value.key, item.value.res);
        routeDataByRouteDir.set(item.value.routeDirKey, item.value.routeData);
      }
    }

    for (const d of slicedDirect) {
      const hit = liveByKey.get(`${d.route}|${d.board_stop}|${d.direction}`);
      if (hit) {
        d.live_next_stops_away = hit.arrivals[0]?.stops_away ?? null;
        d.live_bus_count = hit.live_bus_count;
        d.live_status = hit.status;
        if (hit.stale) d.live_stale = true;
      }
    }

    for (const tx of transferRoutes) {
      const l1Hit = liveByKey.get(`${tx.leg1.route}|${tx.leg1.board_stop}|${tx.leg1.direction}`);
      if (l1Hit) {
        tx.leg1.live_next_stops_away = l1Hit.arrivals[0]?.stops_away ?? null;
        tx.leg1.live_bus_count = l1Hit.live_bus_count;
        tx.leg1.live_active = l1Hit.live_bus_count > 0;
        if (l1Hit.stale) tx.leg1.live_stale = true;
      }
      const l2Hit = liveByKey.get(`${tx.leg2.route}|${tx.leg2.board_stop}|${tx.leg2.direction}`);
      if (l2Hit) {
        tx.leg2.live_bus_count = l2Hit.live_bus_count;
        tx.leg2.live_active = l2Hit.live_bus_count > 0;
        if (l2Hit.stale) tx.leg2.live_stale = true;
      }
    }

    slicedDirect.sort((a, b) => {
      const aDead = a.live_bus_count === 0 ? 1 : 0;
      const bDead = b.live_bus_count === 0 ? 1 : 0;
      if (aDead !== bDead) return aDead - bDead;
      const aHasLive = typeof a.live_next_stops_away === "number" ? 0 : 1;
      const bHasLive = typeof b.live_next_stops_away === "number" ? 0 : 1;
      if (abundantDirectMode && aHasLive !== bHasLive) return aHasLive - bHasLive;
      if (abundantDirectMode && aHasLive === 0 && bHasLive === 0) {
        const scoreA = a.live_next_stops_away! + (a.origin_walk_m ?? 0) / 150;
        const scoreB = b.live_next_stops_away! + (b.origin_walk_m ?? 0) / 150;
        return scoreA - scoreB;
      }
      return 0;
    });

    // Build zero-extra-latency multi-exit stop groups (covers ALL exits within 350m, e.g. 蓮花路 + 蓮花路停車場 + 巴黎人!)
    if (slicedDirect.length > 0 && routeDataByRouteDir.size > 0) {
      const groups = buildMultiExitStopGroups(
        index,
        slicedDirect,
        originWalkStandard,
        destWalkExtended,
        routeDataByRouteDir,
      );
      if (groups.length > 0) byStopGroups = groups;
    }

    transferRoutes.sort((a, b) => {
      const aInactive = a.leg1.live_active === false || a.leg2.live_active === false ? 1 : 0;
      const bInactive = b.leg1.live_active === false || b.leg2.live_active === false ? 1 : 0;
      if (aInactive !== bInactive) return aInactive - bInactive;
      return a.total_stops - b.total_stops;
    });

    const approachingDirects = slicedDirect
      .filter((d) => typeof d.live_next_stops_away === "number")
      .sort((a, b) => {
        const scoreA = a.live_next_stops_away! + ((a.origin_walk_m ?? 0) + (a.dest_walk_m ?? 0)) / 250;
        const scoreB = b.live_next_stops_away! + ((b.origin_walk_m ?? 0) + (b.dest_walk_m ?? 0)) / 250;
        return scoreA - scoreB;
      });
    const bestDirect = approachingDirects[0] ?? null;

    const viableTransfers = transferRoutes
      .filter(
        (t) =>
          typeof t.leg1.live_next_stops_away === "number" &&
          t.leg1.live_active !== false &&
          t.leg2.live_active !== false,
      )
      .sort((a, b) => a.leg1.live_next_stops_away! - b.leg1.live_next_stops_away!);
    const bestTx =
      viableTransfers[0] ??
      transferRoutes.find((t) => t.leg1.live_active !== false && t.leg2.live_active !== false) ??
      null;

    const lrtTail = lrtOption
      ? ` 另可搭澳門輕軌（${lrtOption.board_station} → ${lrtOption.alight_station}，共 ${lrtOption.stops_count} 站${lrtOption.transfer_stations.length > 0 ? `、${lrtOption.transfer_stations.join("、")}轉乘` : "直達"}，免塞車）。`
      : "";

    if (approachingDirects.length >= 2 && bestDirect && !bestDirect.wrapped_circular) {
      // Multi-route headline summary listing ALL top approaching direct routes at once!
      const topList = approachingDirects
        .slice(0, 6)
        .map((d) => {
          const walkTag = d.origin_walk_m && d.origin_walk_m >= 80 ? `走${estimateWalkMinutes(d.origin_walk_m)}分` : "";
          return `${d.route}號（${d.board_stop_name}${walkTag}，剩${d.live_next_stops_away}站，坐${d.stops_between}站）`;
        })
        .join("；");
      const stopCountNote = byStopGroups && byStopGroups.length > 1 ? `（共覆蓋附近 ${byStopGroups.length} 個出口站點，詳見 by_stop）` : "";
      liveSummary = `直達多車可選${stopCountNote}：${topList}。${lrtTail}`;
    } else if (bestDirect && bestDirect.live_next_stops_away! <= 6 && !bestDirect.wrapped_circular) {
      const walkTail = bestDirect.walk_note ? `（${bestDirect.walk_note}）` : "";
      liveSummary = `直達優先：${bestDirect.route} 號（${bestDirect.board_stop} ${bestDirect.board_stop_name}上車，距離 ${bestDirect.live_next_stops_away} 站，坐 ${bestDirect.stops_between} 站至 ${bestDirect.alight_stop_name}）${walkTail}。${lrtTail}`;
    } else if (
      bestDirect &&
      bestTx &&
      typeof bestTx.leg1.live_next_stops_away === "number" &&
      (bestDirect.live_next_stops_away! >= 8 || bestDirect.wrapped_circular) &&
      bestTx.leg1.live_next_stops_away <= 4
    ) {
      const l2Health =
        typeof bestTx.leg2.live_bus_count === "number"
          ? `，目前 ${bestTx.leg2.live_bus_count} 輛車營運中`
          : "";
      liveSummary = `直達 ${bestDirect.route} 號較遠（距離 ${bestDirect.live_next_stops_away} 站），可考慮免費轉乘：先搭 ${bestTx.leg1.route} 號（${bestTx.leg1.board_stop} 上車，距離 ${bestTx.leg1.live_next_stops_away} 站）至 ${bestTx.transfer_hub_name} 免費轉 ${bestTx.leg2.route} 號（全程 ${bestTx.total_stops} 站${l2Health}）。${lrtTail}`;
    } else if (!bestDirect && bestTx) {
      const l1Text =
        typeof bestTx.leg1.live_next_stops_away === "number"
          ? `距離 ${bestTx.leg1.live_next_stops_away} 站`
          : "暫無即將進站車";
      const l2Health =
        typeof bestTx.leg2.live_bus_count === "number"
          ? `，目前 ${bestTx.leg2.live_bus_count} 輛車營運中`
          : "";
      liveSummary = `無直達巴士，建議免費轉乘：先搭 ${bestTx.leg1.route} 號（${bestTx.leg1.board_stop} 上車，${l1Text}）至 ${bestTx.transfer_hub_name} 免費轉 ${bestTx.leg2.route} 號（全程 ${bestTx.total_stops} 站${l2Health}）。${lrtTail}`;
    } else if (bestDirect) {
      const walkTail = bestDirect.walk_note ? `（${bestDirect.walk_note}）` : "";
      liveSummary = `直達建議：${bestDirect.route} 號（${bestDirect.board_stop} 上車，距離 ${bestDirect.live_next_stops_away} 站，坐 ${bestDirect.stops_between} 站至 ${bestDirect.alight_stop_name}）${walkTail}。${lrtTail}`;
    } else if (lrtOption) {
      liveSummary = lrtOption.summary;
    }

    if (approachingDirects.length >= 2) {
      transferRoutes = [];
    }
  } else if (lrtOption) {
    liveSummary = lrtOption.summary;
  }

  if (slicedDirect.some((r) => r.wrapped_circular)) {
    notes.push("標示 wrapped_circular=true 的循環線需途經總站折返，實際可能需於總站稍候發車。");
  }
  if (transferRoutes.length > 0) {
    notes.push(
      "澳門通／MPay（聚易用）轉乘優惠：一般 45 分鐘內轉乘免費（跨區往返路環等指定路線 60 分鐘內免費；同路線同方向不適用）。已依站點經緯度自動過濾大幅繞遠路的轉乘方案。",
    );
  }
  if (lrtOption) {
    notes.push("起終點皆鄰近澳門輕軌站，已自動附上輕軌方案供對比（輕軌與巴士票價分開計費）。");
  }
  if (slicedDirect.length === 0 && transferRoutes.length === 0 && !lrtOption) {
    if (exactOriginCodes.length === 0) {
      notes.push(`找不到符合起點「${originQuery}」的澳門巴士站，請改用更簡短的站名關鍵字。`);
    } else if (exactDestCodes.length === 0) {
      notes.push(`找不到符合終點「${destQuery}」的澳門巴士站，請改用更簡短的站名關鍵字。`);
    } else {
      notes.push("暫無直達或單次轉乘路線。");
    }
  }

  const noRoutesFound = slicedDirect.length === 0 && transferRoutes.length === 0;
  return {
    origin_query: originQuery,
    destination_query: destQuery,
    ...(noRoutesFound
      ? {
          matched_origin_stops: exactOriginCodes.slice(0, 6).map((code) => ({
            stop_code: code,
            stop_name: index.stops[code]?.tc ?? code,
          })),
          matched_destination_stops: exactDestCodes.slice(0, 6).map((code) => ({
            stop_code: code,
            stop_name: index.stops[code]?.tc ?? code,
          })),
        }
      : {}),
    direct_routes: slicedDirect,
    ...(byStopGroups ? { by_stop: byStopGroups } : {}),
    transfer_routes: transferRoutes,
    ...(lrtOption ? { lrt_option: lrtOption } : {}),
    ...(liveCheckedRoutes > 0 ? { live_checked_routes: liveCheckedRoutes } : {}),
    ...(liveSummary ? { live_summary: liveSummary } : {}),
    elapsed_ms: Math.max(0, Date.now() - startedMs),
    index_generated_at: index.generated_at,
    notes,
  };
}

/**
 * Multi-stop concurrent "quick depart" scanner for short lazy prompts like "新濠影匯回家".
 * Dynamically resolves "home" / "work" / "gym" from the user's Cloud KV commute profiles,
 * scans ALL walkable nearby stops (<=350m) and probes up to 10 direct routes in ONE fast
 * realtime-only parallel wave, returning a compact grouped summary (< 2 KB).
 */
export async function quickDepartFrom(
  env: Env,
  dsat: DsatProvider,
  params: {
    origin_query: string;
    destination?: string;
    max_walk_m?: number;
  },
  nowFn: () => Date = () => new Date(),
): Promise<QuickDepartResult> {
  const startedMs = Date.now();
  const originQuery = normalizeQuery(params.origin_query, "origin_query");
  const rawDest = (params.destination?.trim() || "home").slice(0, 60);
  const maxWalkM = Math.max(100, Math.min(600, Math.floor(params.max_walk_m ?? STANDARD_WALK_M)));

  const cached = await loadMacauNetworkIndex(env, nowFn);
  const { index } = cached;
  const nowDate = nowFn();
  const daytime = isMacauDaytime(nowDate);
  const peakHour = isMacauPeakHour(nowDate);

  // 1. Symmetrically resolve BOTH origin and destination (supports home/家/work/公司/gym/健身房 on EITHER side!)
  const [originResolved, destResolved] = await Promise.all([
    resolvePlaceQueryStops(env, index, originQuery, "origin"),
    resolvePlaceQueryStops(env, index, rawDest, "destination"),
  ]);

  const exactOriginCodes = originResolved.exactCodes;
  const exactDestCodes = destResolved.exactCodes;
  const destLabel = destResolved.label;
  const originLabel = originResolved.isPersonalAlias ? originResolved.label : originQuery;
  const notes: string[] = [];
  if (originResolved.aliasNote) notes.push(`起點：${originResolved.aliasNote}`);
  if (destResolved.aliasNote) notes.push(`終點：${destResolved.aliasNote}`);

  const originWalkMap = expandWalkableStopMap(index, exactOriginCodes, maxWalkM);
  const destWalkStandard = expandWalkableStopMap(index, exactDestCodes, 300);
  const destWalkExtended = expandWalkableStopMap(index, exactDestCodes, EXTENDED_DEST_WALK_M);

  const exactOriginPoints: GeoPoint[] = exactOriginCodes
    .map((c) => index.stops[c])
    .filter(hasCoords)
    .map((s) => ({ lat: s.lat, lng: s.lng }));
  const exactDestPoints: GeoPoint[] = exactDestCodes
    .map((c) => index.stops[c])
    .filter(hasCoords)
    .map((s) => ({ lat: s.lat, lng: s.lng }));
  const lrtOption = findMacauLrtOption(exactOriginPoints, exactDestPoints, 750);

  // 2. Find ALL direct routes from ANY walkable stop near origin to destination
  const allDirects = computeDirectRoutesCore(
    index,
    originWalkMap,
    destWalkExtended,
    destLabel,
    daytime,
    peakHour,
  );

  // Filter out night-only routes during daytime if daytime routes exist
  const daytimeDirects = daytime
    ? allDirects.filter((r) => !isNightOnlyRoute(r.route))
    : allDirects;
  const candidateDirects = daytimeDirects.length > 0 ? daytimeDirects : allDirects;

  // Pick up to 10 best direct candidates across nearby stops to probe concurrently!
  const toProbeDirect = candidateDirects.slice(0, MAX_LIVE_PROBES_DIRECT_MODE);

  // Also compute transfers only if fewer than 2 direct routes exist
  let transferRoutes: TransferRouteOption[] = [];
  if (candidateDirects.length < 2) {
    transferRoutes = computeOneTransferRoutes(
      cached,
      originWalkMap,
      destWalkStandard,
      candidateDirects[0]?.stops_between ?? null,
      daytime,
      peakHour,
      3,
    );
  }

  // 3. ONE parallel realtime-only DSAT wave (zero static getRouteData calls!)
  const probeMap = new Map<string, { route: string; stopCode: string; direction: 0 | 1 }>();
  for (const d of toProbeDirect) {
    const k = `${d.route}|${d.board_stop}|${d.direction}`;
    if (!probeMap.has(k) && probeMap.size < MAX_LIVE_PROBES_DIRECT_MODE) {
      probeMap.set(k, { route: d.route, stopCode: d.board_stop, direction: d.direction });
    }
  }
  for (const tx of transferRoutes) {
    const k1 = `${tx.leg1.route}|${tx.leg1.board_stop}|${tx.leg1.direction}`;
    if (!probeMap.has(k1) && probeMap.size < MAX_LIVE_PROBES_DIRECT_MODE) {
      probeMap.set(k1, { route: tx.leg1.route, stopCode: tx.leg1.board_stop, direction: tx.leg1.direction });
    }
    const k2 = `${tx.leg2.route}|${tx.leg2.board_stop}|${tx.leg2.direction}`;
    if (!probeMap.has(k2) && probeMap.size < MAX_LIVE_PROBES_DIRECT_MODE) {
      probeMap.set(k2, { route: tx.leg2.route, stopCode: tx.leg2.board_stop, direction: tx.leg2.direction });
    }
  }

  const probes = Array.from(probeMap.entries());
  const settled = await Promise.allSettled(
    probes.map(async ([key, p]) => {
      const { arrivals, routeData } = await fetchRealtimeRouteFastWithFallback(
        dsat,
        index,
        p.route,
        p.stopCode,
        p.direction,
      );
      return { key, routeDirKey: `${p.route}|${p.direction}`, res: arrivals, routeData };
    }),
  );

  const liveByKey = new Map<string, ArrivalsResult>();
  const routeDataByRouteDir = new Map<string, RouteData>();
  for (const item of settled) {
    if (item.status === "fulfilled") {
      liveByKey.set(item.value.key, item.value.res);
      routeDataByRouteDir.set(item.value.routeDirKey, item.value.routeData);
    }
  }

  // 4. Assemble fastest_buses and by_stop groups
  const busOptions: QuickDepartBusOption[] = [];
  for (const d of toProbeDirect) {
    const hit = liveByKey.get(`${d.route}|${d.board_stop}|${d.direction}`);
    const liveStops = hit?.arrivals[0]?.stops_away ?? null;
    const liveCount = hit?.live_bus_count;
    // Skip dead off-peak routes (0 live buses) when other active routes exist
    const walkM = d.origin_walk_m ?? 0;
    busOptions.push({
      route: d.route,
      direction: d.direction,
      board_stop: d.board_stop,
      board_stop_name: d.board_stop_name,
      walk_m: walkM,
      walk_min: walkM > 0 ? estimateWalkMinutes(walkM) : 0,
      alight_stop: d.alight_stop,
      alight_stop_name: d.alight_stop_name,
      ride_stops: d.stops_between,
      ...(d.dest_walk_m ? { dest_walk_m: d.dest_walk_m } : {}),
      live_stops_away: liveStops,
      ...(liveCount !== undefined ? { live_bus_count: liveCount } : {}),
      ...(hit?.stale ? { live_stale: true } : {}),
    });
  }

  // Keep active buses first, sorted by fastest arrival adjusted gently for walking time
  const activeBusOptions = busOptions.filter((b) => b.live_bus_count !== 0);
  const rankedBuses = (activeBusOptions.length > 0 ? activeBusOptions : busOptions).sort((a, b) => {
    const aHas = a.live_stops_away !== null ? 0 : 1;
    const bHas = b.live_stops_away !== null ? 0 : 1;
    if (aHas !== bHas) return aHas - bHas;
    if (aHas === 0 && bHas === 0) {
      const scoreA = a.live_stops_away! + a.walk_min * 0.6 + (a.dest_walk_m ?? 0) / 300;
      const scoreB = b.live_stops_away! + b.walk_min * 0.6 + (b.dest_walk_m ?? 0) / 300;
      if (scoreA !== scoreB) return scoreA - scoreB;
    }
    return a.ride_stops - b.ride_stops;
  });

  // Populate transfers if computed
  for (const tx of transferRoutes) {
    const l1 = liveByKey.get(`${tx.leg1.route}|${tx.leg1.board_stop}|${tx.leg1.direction}`);
    if (l1) {
      tx.leg1.live_next_stops_away = l1.arrivals[0]?.stops_away ?? null;
      tx.leg1.live_bus_count = l1.live_bus_count;
      tx.leg1.live_active = l1.live_bus_count > 0;
    }
    const l2 = liveByKey.get(`${tx.leg2.route}|${tx.leg2.board_stop}|${tx.leg2.direction}`);
    if (l2) {
      tx.leg2.live_bus_count = l2.live_bus_count;
      tx.leg2.live_active = l2.live_bus_count > 0;
    }
  }
  transferRoutes.sort((a, b) => {
    const aDead = a.leg1.live_active === false || a.leg2.live_active === false ? 1 : 0;
    const bDead = b.leg1.live_active === false || b.leg2.live_active === false ? 1 : 0;
    if (aDead !== bDead) return aDead - bDead;
    return a.total_stops - b.total_stops;
  });

  // Group active buses across ALL nearby walkable exit stops (<=350m) using already-fetched RouteData!
  const probedDirectWithLive: DirectRouteMatch[] = toProbeDirect.map((d) => {
    const hit = liveByKey.get(`${d.route}|${d.board_stop}|${d.direction}`);
    return {
      ...d,
      live_next_stops_away: hit?.arrivals[0]?.stops_away ?? null,
      live_bus_count: hit?.live_bus_count,
    };
  });
  const byStop = buildMultiExitStopGroups(
    index,
    probedDirectWithLive,
    originWalkMap,
    destWalkExtended,
    routeDataByRouteDir,
  );

  // Build crisp, complete summary showing ALL approaching direct routes (up to 8) so Muse never omits valid options!
  const summaryLines: string[] = [];
  const topApproaching = rankedBuses.filter((b) => b.live_stops_away !== null).slice(0, 8);
  if (topApproaching.length > 0) {
    const topStr = topApproaching
      .map(
        (b) =>
          `${b.route}號（${b.board_stop_name}${b.walk_m > 0 ? `走${b.walk_min}分` : ""}，剩${b.live_stops_away}站，坐${b.ride_stops}站）`,
      )
      .join("；");
    summaryLines.push(
      `【${originLabel} → ${destLabel}】共掃描附近 ${byStop.length} 個站，目前進站直達車（共 ${topApproaching.length} 條）：${topStr}`,
    );
  } else if (transferRoutes.length > 0) {
    const tx = transferRoutes[0]!;
    summaryLines.push(
      `【${originLabel} → ${destLabel}】無直達進站車，免費轉乘：先搭 ${tx.leg1.route}號（${tx.leg1.board_stop_name}，剩${tx.leg1.live_next_stops_away ?? "-"}站）至 ${tx.transfer_hub_name} 轉 ${tx.leg2.route}號（共${tx.total_stops}站）。`,
    );
  } else {
    summaryLines.push(`【${originLabel} → ${destLabel}】附近暫無即將進站的直達巴士。`);
  }

  if (lrtOption) {
    summaryLines.push(
      `輕軌備選：${lrtOption.board_station}（走${estimateWalkMinutes(lrtOption.board_walk_m)}分）→ ${lrtOption.alight_station}（${lrtOption.stops_count}站${lrtOption.transfer_stations.length > 0 ? `，${lrtOption.transfer_stations.join("、")}轉乘` : ""}，免塞車）。`,
    );
  }

  return {
    origin_query: originQuery,
    destination: rawDest,
    destination_resolved_label: destLabel,
    quick_summary: summaryLines.join(" "),
    fastest_buses: rankedBuses.slice(0, 10),
    by_stop: byStop,
    ...(lrtOption ? { lrt_option: lrtOption } : {}),
    ...(transferRoutes.length > 0 ? { transfer_routes: transferRoutes } : {}),
    live_checked_routes: probes.length,
    elapsed_ms: Math.max(0, Date.now() - startedMs),
    ...(notes.length > 0 ? { notes } : {}),
  };
}
