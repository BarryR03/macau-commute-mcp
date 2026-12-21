import type { DsatProvider } from "../providers/dsat.js";
import { UpstreamError } from "../providers/dsat.js";
import type {
  ArrivalItem,
  ArrivalsResult,
  ArrivalsStatus,
  CommuteRouteOption,
  CompareRecommendation,
  CompareResult,
  Language,
  MergedStop,
  RouteData,
  TargetStopInfo,
} from "../types.js";
import { nowMacauIso } from "../utils/time.js";
import {
  baseStopCode,
  normalizeDirection,
  normalizeLanguage,
  normalizeLimit,
  normalizeRoute,
  normalizeStopCode,
  parseOptionalInt,
  ValidationError,
} from "../utils/validate.js";

export function findTargetIndices(stops: MergedStop[], stopCode: string): number[] {
  const exact: number[] = [];
  for (let i = 0; i < stops.length; i++) {
    if (stops[i]?.stop_code === stopCode) {
      exact.push(i);
    }
  }
  if (exact.length > 0) return exact;

  const base = baseStopCode(stopCode);
  const byBase: number[] = [];
  for (let i = 0; i < stops.length; i++) {
    const code = stops[i]?.stop_code ?? "";
    if (code && baseStopCode(code) === base) {
      byBase.push(i);
    }
  }
  return byBase;
}

export function isCircularRoute(stops: MergedStop[]): boolean {
  if (stops.length <= 2) return false;
  const firstCode = stops[0]?.stop_code ?? "";
  const lastCode = stops[stops.length - 1]?.stop_code ?? "";
  if (!firstCode || !lastCode) return false;
  return baseStopCode(firstCode) === baseStopCode(lastCode);
}

export function arrivalsFromRouteData(
  routeData: RouteData,
  stopCodeInput: string,
  limitInput = 3,
): ArrivalsResult {
  const stopCode = normalizeStopCode(stopCodeInput);
  const limit = normalizeLimit(limitInput);
  const stops = routeData.stops;
  const targets = findTargetIndices(stops, stopCode);
  const circular = isCircularRoute(stops);
  const stale = Boolean(routeData.stale);
  const lastUpdatedAt = routeData.last_updated_at ?? routeData.checked_at;

  const liveBusIds = new Set<string>();
  let anonymousBusSeq = 0;
  for (const stop of stops) {
    for (const bus of stop.buses) {
      const id = String(bus.busPlate || bus.busCode || `anon-${++anonymousBusSeq}`);
      liveBusIds.add(id);
    }
  }
  const liveBusCount = liveBusIds.size;

  let status: ArrivalsStatus;
  if (stops.length === 0) {
    status = "no_route_data";
  } else if (targets.length === 0) {
    status = "stop_not_on_route";
  } else {
    status = "ok";
  }

  const matchedCodes = new Set(targets.map((i) => stops[i]?.stop_code ?? ""));
  if (status === "ok" && matchedCodes.size > 1) {
    return {
      route: routeData.route,
      direction: routeData.direction,
      direction_requested: routeData.direction_requested,
      direction_used: routeData.direction_used,
      destination_stop_name: routeData.destination_stop_name,
      circular,
      target_stop: null,
      candidate_stops: targets.map((i) => {
        const s = stops[i]!;
        return {
          sequence: s.sequence,
          stop_code: s.stop_code,
          stop_name: s.stop_name,
          lane_name: s.lane_name,
          suspended: s.suspended,
        };
      }),
      status: "ambiguous_stop_code",
      stale,
      last_updated_at: lastUpdatedAt,
      live_bus_count: liveBusCount,
      arrivals: [],
      checked_at: routeData.checked_at,
      source: routeData.source,
      warnings: [...routeData.warnings],
      notes: [
        `Multiple platform stops match ${stopCode} on route ${routeData.route}. Specify the exact stop_code with platform suffix to avoid mixing opposite travel directions.`,
      ],
    };
  }

  let targetStop: TargetStopInfo | null = null;
  if (targets.length > 0) {
    const first = stops[targets[0]!]!;
    targetStop = {
      stop_code: first.stop_code,
      requested_stop_code: stopCode,
      stop_name: first.stop_name,
      lane_name: first.lane_name,
      sequence: first.sequence,
      suspended: first.suspended,
      occurrences: targets.map((i) => stops[i]!.sequence),
    };
  }

  const cycleIntervals = circular ? stops.length - 1 : stops.length;
  const rawArrivals: ArrivalItem[] = [];

  for (let index = 0; index < stops.length; index++) {
    const stop = stops[index]!;
    for (const bus of stop.buses) {
      if (targets.length === 0) continue;

      let bestDistance: number | null = null;
      let bestTargetSeq = 0;

      for (const targetIndex of targets) {
        let dist: number | null = null;
        if (targetIndex >= index) {
          dist = targetIndex - index;
        } else if (circular && cycleIntervals > 0) {
          dist = (cycleIntervals - index + targetIndex) % cycleIntervals;
        }
        if (dist !== null && (bestDistance === null || dist < bestDistance)) {
          bestDistance = dist;
          bestTargetSeq = stops[targetIndex]!.sequence;
        }
      }

      if (bestDistance === null) continue;
      const speedKmh = parseOptionalInt(bus.speed);

      rawArrivals.push({
        stops_away: bestDistance,
        matched_target_sequence: bestTargetSeq,
        reported_stop_code: stop.stop_code,
        reported_stop_name: stop.stop_name,
        reported_sequence: stop.sequence,
        plate: bus.busPlate ? String(bus.busPlate) : null,
        vehicle_code: bus.busCode ? String(bus.busCode) : null,
        speed_kmh: speedKmh,
        status_raw: bus.status ?? null,
        passenger_flow_raw: bus.passengerFlow ?? null,
        accessible_facilities: String(bus.isFacilities ?? "0") === "1",
        at_origin_terminal: stop.sequence === 1 && (speedKmh === 0 || speedKmh === null),
      });
    }
  }

  rawArrivals.sort((a, b) => {
    if (a.stops_away !== b.stops_away) return a.stops_away - b.stops_away;
    return b.reported_sequence - a.reported_sequence;
  });

  const deduped: ArrivalItem[] = [];
  const seen = new Set<string>();
  let fallbackId = 0;
  for (const item of rawArrivals) {
    const identity = item.plate || item.vehicle_code || `row-${++fallbackId}`;
    if (seen.has(identity)) continue;
    seen.add(identity);
    deduped.push(item);
  }

  if (status === "ok" && liveBusCount === 0) {
    status = "no_live_buses_reported";
  } else if (status === "ok" && deduped.length === 0) {
    status = "no_approaching_buses";
  }

  const notes: string[] = [
    "stops_away is counted from the stop DSAT currently attaches each bus to.",
    "DSAT does not provide a minute ETA in this feed, so no minute ETA is invented.",
  ];
  if (stale) {
    notes.push(`Data is marked stale=true (last successful DSAT update at ${lastUpdatedAt}).`);
  }
  if (status === "no_live_buses_reported") {
    notes.push("This can mean outside service hours, a service gap, or a DSAT feed gap.");
  }
  if (targetStop?.suspended) {
    notes.push("DSAT marks the target stop as suspended for this route.");
  }
  if (deduped.some((a) => a.at_origin_terminal)) {
    notes.push(
      "One or more buses are currently reported stationary at the origin terminal and may not have departed yet.",
    );
  }

  return {
    route: routeData.route,
    direction: routeData.direction,
    direction_requested: routeData.direction_requested,
    direction_used: routeData.direction_used,
    destination_stop_name: routeData.destination_stop_name,
    circular,
    target_stop: targetStop,
    status,
    stale,
    last_updated_at: lastUpdatedAt,
    live_bus_count: liveBusCount,
    arrivals: deduped.slice(0, limit),
    checked_at: routeData.checked_at,
    source: routeData.source,
    warnings: [...routeData.warnings],
    notes,
  };
}

export async function getBusArrivals(
  dsat: DsatProvider,
  params: {
    route: string;
    stop_code: string;
    direction?: 0 | 1;
    limit?: number;
    language?: Language;
  },
): Promise<ArrivalsResult> {
  const route = normalizeRoute(params.route);
  const stopCode = normalizeStopCode(params.stop_code);
  const direction = normalizeDirection(params.direction ?? 0);
  const limit = normalizeLimit(params.limit ?? 3);
  const language = normalizeLanguage(params.language ?? "zh-tw");

  const routeData = await dsat.fetchRouteWithFallback(route, direction, language);
  const primaryResult = arrivalsFromRouteData(routeData, stopCode, limit);

  if (primaryResult.status === "stop_not_on_route") {
    const altDirection: 0 | 1 = routeData.direction_used === 0 ? 1 : 0;
    const altData = await dsat.fetchRoute(route, altDirection, language);
    if (altData.stops.length > 0) {
      const altResult = arrivalsFromRouteData(altData, stopCode, limit);
      if (altResult.status !== "stop_not_on_route" && altResult.status !== "no_route_data") {
        return {
          ...altResult,
          direction_requested: direction,
          direction_used: altDirection,
          notes: [
            ...altResult.notes,
            `Stop ${stopCode} is served by direction ${altDirection}${altData.destination_stop_name ? ` (towards ${altData.destination_stop_name})` : ""}, so direction ${altDirection} was used automatically.`,
          ],
        };
      }
    }
  }

  return primaryResult;
}

export async function getRouteStops(
  dsat: DsatProvider,
  params: {
    route: string;
    direction?: 0 | 1;
    language?: Language;
  },
) {
  const route = normalizeRoute(params.route);
  const direction = normalizeDirection(params.direction ?? 0);
  const language = normalizeLanguage(params.language ?? "zh-tw");

  const routeData = await dsat.fetchRouteWithFallback(route, direction, language);
  return {
    route: routeData.route,
    direction: routeData.direction,
    direction_requested: routeData.direction_requested,
    direction_used: routeData.direction_used,
    origin_stop_name: routeData.origin_stop_name,
    destination_stop_name: routeData.destination_stop_name,
    circular: isCircularRoute(routeData.stops),
    stale: routeData.stale,
    last_updated_at: routeData.last_updated_at,
    stop_count: routeData.stops.length,
    stops: routeData.stops.map((stop) => ({
      sequence: stop.sequence,
      stop_code: stop.stop_code,
      stop_name: stop.stop_name,
      lane_name: stop.lane_name,
      suspended: stop.suspended,
      live_buses: stop.buses.map((bus) => ({
        plate: bus.busPlate ? String(bus.busPlate) : null,
        vehicle_code: bus.busCode ? String(bus.busCode) : null,
        speed_kmh: parseOptionalInt(bus.speed),
        status_raw: bus.status ?? null,
      })),
    })),
    checked_at: routeData.checked_at,
    source: routeData.source,
    warnings: routeData.warnings,
  };
}

export async function compareProfileOptions(
  dsat: DsatProvider,
  options: CommuteRouteOption[],
  preferredRouteOverride: string | null,
  languageInput: Language = "zh-tw",
  nowFn: () => Date = () => new Date(),
  walkMinutesToStop?: number,
): Promise<CompareResult> {
  if (!Array.isArray(options) || options.length < 1 || options.length > 8) {
    throw new ValidationError("options must contain 1 to 8 route entries");
  }
  const language = normalizeLanguage(languageInput);
  const dedupedOptions: CommuteRouteOption[] = [];
  const seenKey = new Set<string>();
  for (const opt of options) {
    const r = normalizeRoute(opt.route);
    const s = normalizeStopCode(opt.board_stop);
    const key = `${r}@${s}`;
    if (seenKey.has(key)) continue;
    seenKey.add(key);
    dedupedOptions.push({ ...opt, route: r, board_stop: s });
  }

  const preferredSet = new Set<string>(
    dedupedOptions.filter((o) => o.preferred).map((o) => o.route),
  );
  if (preferredRouteOverride) {
    preferredSet.add(normalizeRoute(preferredRouteOverride));
  }

  const settled = await Promise.all(
    dedupedOptions.map(async (opt) => {
      try {
        const result = await getBusArrivals(dsat, {
          route: opt.route,
          stop_code: opt.board_stop,
          direction: opt.direction ?? 0,
          limit: 3,
          language,
        });
        return { ok: true as const, opt, result };
      } catch (err) {
        if (err instanceof UpstreamError) {
          return { ok: false as const, opt, error: err.message };
        }
        throw err;
      }
    }),
  );

  const results: ArrivalsResult[] = [];
  const errors: Array<{ route: string; error: string }> = [];
  for (const entry of settled) {
    if (entry.ok) results.push(entry.result);
    else errors.push({ route: entry.opt.route, error: entry.error });
  }

  const applyCatchability = typeof walkMinutesToStop === "number" && walkMinutesToStop >= 4;
  if (applyCatchability) {
    for (const res of results) {
      for (const arr of res.arrivals) {
        arr.catchable_hint =
          arr.stops_away === 0
            ? "likely_missed_from_home"
            : arr.stops_away === 1
              ? "tight_from_home"
              : "catchable";
      }
    }
  }

  const candidates = results.filter((r) => r.arrivals.length > 0);
  let recommendation: CompareRecommendation | null = null;
  if (candidates.length > 0) {
    const bestStops = Math.min(...candidates.map((r) => r.arrivals[0]!.stops_away));
    const tied = candidates.filter((r) => r.arrivals[0]!.stops_away === bestStops);
    const preferredMatch = tied.find((r) => preferredSet.has(r.route));
    const chosen = preferredMatch ?? tied[0]!;
    recommendation = {
      route: chosen.route,
      board_stop: chosen.target_stop?.stop_code ?? dedupedOptions[0]?.board_stop,
      stops_away: bestStops,
      basis: "fewest reported stops away",
      tie: tied.length > 1,
      preferred_route_applied: Boolean(preferredMatch && tied.length > 1),
    };
  }

  let catchableRecommendation: CompareRecommendation | null | undefined;
  if (applyCatchability) {
    if (recommendation && recommendation.stops_away >= 2) {
      catchableRecommendation = recommendation;
    } else {
      const catchableCandidates = results
        .map((r) => ({
          result: r,
          firstCatchable: r.arrivals.find((a) => a.stops_away >= 2) ?? null,
        }))
        .filter((x) => x.firstCatchable !== null);

      if (catchableCandidates.length > 0) {
        const bestCatchStops = Math.min(
          ...catchableCandidates.map((x) => x.firstCatchable!.stops_away),
        );
        const tiedCatch = catchableCandidates.filter(
          (x) => x.firstCatchable!.stops_away === bestCatchStops,
        );
        const preferredCatch = tiedCatch.find((x) => preferredSet.has(x.result.route));
        const chosenCatch = preferredCatch ?? tiedCatch[0]!;
        catchableRecommendation = {
          route: chosenCatch.result.route,
          board_stop: chosenCatch.result.target_stop?.stop_code ?? dedupedOptions[0]?.board_stop,
          stops_away: bestCatchStops,
          basis: "fewest reported stops away (>=2 stops, catchable given walk time)",
          tie: tiedCatch.length > 1,
          preferred_route_applied: Boolean(preferredCatch && tiedCatch.length > 1),
        };
      } else {
        catchableRecommendation = null;
      }
    }
  }

  const primaryStop = dedupedOptions[0]!.board_stop;
  const primaryDir = normalizeDirection(dedupedOptions[0]!.direction ?? 0);
  const compareNotes = [
    "Recommendation uses reported stops away only. Different routes can cover the same number of stops at different speeds.",
  ];
  if (applyCatchability && recommendation && recommendation.stops_away <= 1) {
    compareNotes.push(
      `walk_minutes_to_stop=${walkMinutesToStop}: buses <=1 stop away may be missed if leaving from home now; check catchable_recommendation for the next catchable bus (>=2 stops away).`,
    );
  }

  return {
    stop_code: primaryStop,
    direction: primaryDir,
    stale: results.some((r) => r.stale),
    results,
    errors,
    recommendation,
    ...(applyCatchability ? { catchable_recommendation: catchableRecommendation } : {}),
    checked_at: nowMacauIso(nowFn()),
    notes: compareNotes,
  };
}

export async function compareBusArrivals(
  dsat: DsatProvider,
  params: {
    routes: string[];
    stop_code: string;
    direction?: 0 | 1;
    preferred_route?: string | null;
    language?: Language;
  },
  nowFn: () => Date = () => new Date(),
): Promise<CompareResult> {
  if (!Array.isArray(params.routes) || params.routes.length < 1 || params.routes.length > 8) {
    throw new ValidationError("routes must contain 1 to 8 route numbers");
  }
  const stopCode = normalizeStopCode(params.stop_code);
  const direction = normalizeDirection(params.direction ?? 0);
  const language = normalizeLanguage(params.language ?? "zh-tw");
  const normalizedRoutes = Array.from(new Set(params.routes.map((r) => normalizeRoute(r))));
  const preferred =
    params.preferred_route !== undefined && params.preferred_route !== null
      ? normalizeRoute(params.preferred_route)
      : null;

  const options: CommuteRouteOption[] = normalizedRoutes.map((route) => ({
    route,
    board_stop: stopCode,
    direction,
    preferred: preferred === route,
  }));

  return compareProfileOptions(dsat, options, preferred, language, nowFn);
}
