import type { DsatProvider } from "../providers/dsat.js";
import { UpstreamError } from "../providers/dsat.js";
import type { Language, RouteData, StopSearchMatch, StopSearchResult } from "../types.js";
import { nowMacauIso } from "../utils/time.js";
import {
  normalizeLanguage,
  normalizeRoute,
  ValidationError,
} from "../utils/validate.js";
import { isCircularRoute } from "./arrivals.js";

function normalizeSearchKey(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[\s　\-_／/()（）]+/g, "");
}

export async function findStopsOnRoutes(
  dsat: DsatProvider,
  params: {
    query: string;
    routes: string[];
    language?: Language;
  },
  nowFn: () => Date = () => new Date(),
): Promise<StopSearchResult> {
  if (typeof params.query !== "string" || !params.query.trim()) {
    throw new ValidationError("query must be a non-empty stop name or stop code");
  }
  const rawQuery = params.query.trim();
  if (rawQuery.length > 40) {
    throw new ValidationError("query must be at most 40 characters");
  }
  if (!Array.isArray(params.routes) || params.routes.length < 1 || params.routes.length > 8) {
    throw new ValidationError("routes must contain 1 to 8 route numbers");
  }

  const language = normalizeLanguage(params.language ?? "zh-tw");
  const normalizedRoutes = Array.from(new Set(params.routes.map((r) => normalizeRoute(r))));
  const needle = normalizeSearchKey(rawQuery);
  const upperRaw = rawQuery.toUpperCase();

  const queryOneLanguage = async (lang: Language) => {
    const routePayloads = await Promise.all(
      normalizedRoutes.map(async (route) => {
        const [r0, r1] = await Promise.allSettled([
          dsat.fetchStaticRouteStops(route, 0, lang),
          dsat.fetchStaticRouteStops(route, 1, lang),
        ]);
        const directions: RouteData[] = [];
        if (r0.status === "fulfilled" && r0.value.stops.length > 0) {
          directions.push(r0.value);
        }
        if (r1.status === "fulfilled" && r1.value.stops.length > 0) {
          directions.push(r1.value);
        }
        if (directions.length === 0 && r0.status === "rejected") {
          const reason = r0.reason;
          if (reason instanceof UpstreamError) {
            return { ok: false as const, route, error: reason.message };
          }
          throw reason;
        }
        return { ok: true as const, route, directions };
      }),
    );

    const errors: Array<{ route: string; error: string }> = [];
    const matchesByCode = new Map<string, StopSearchMatch>();

    for (const item of routePayloads) {
      if (!item.ok) {
        errors.push({ route: item.route, error: item.error });
        continue;
      }

      for (const dirData of item.directions) {
        const circular = isCircularRoute(dirData.stops);
        for (const stop of dirData.stops) {
          const hayCode = stop.stop_code.toUpperCase();
          const hayName = normalizeSearchKey(stop.stop_name ?? "");
          const hayLane = normalizeSearchKey(stop.lane_name ?? "");

          const isMatch =
            hayCode.includes(upperRaw) ||
            (needle.length > 0 &&
              (hayName.includes(needle) ||
                hayLane.includes(needle) ||
                normalizeSearchKey(hayCode).includes(needle)));

          if (!isMatch) continue;

          let entry = matchesByCode.get(stop.stop_code);
          if (!entry) {
            entry = {
              stop_code: stop.stop_code,
              stop_name: stop.stop_name,
              lane_name: stop.lane_name,
              suspended: stop.suspended,
              served_by: [],
            };
            matchesByCode.set(stop.stop_code, entry);
          }

          const alreadyRecorded = entry.served_by.some(
            (s) =>
              s.route === dirData.route &&
              s.direction === dirData.direction &&
              s.sequence === stop.sequence,
          );
          if (!alreadyRecorded) {
            entry.served_by.push({
              route: dirData.route,
              direction: dirData.direction,
              sequence: stop.sequence,
              origin_stop_name: dirData.origin_stop_name,
              destination_stop_name: dirData.destination_stop_name,
              circular,
            });
          }
        }
      }
    }

    return { matches: Array.from(matchesByCode.values()), errors };
  };

  let outcome = await queryOneLanguage(language);
  // Auto-fallback between zh-tw and zh-cn when searching Chinese stop names (e.g. "关闸" vs "關閘")
  if (outcome.matches.length === 0 && /[\u4e00-\u9fff]/.test(rawQuery)) {
    const altLang: Language | null =
      language === "zh-tw" ? "zh-cn" : language === "zh-cn" ? "zh-tw" : null;
    if (altLang) {
      const altOutcome = await queryOneLanguage(altLang);
      if (altOutcome.matches.length > 0) {
        outcome = altOutcome;
      }
    }
  }

  return {
    query: rawQuery,
    routes_checked: normalizedRoutes,
    matches: outcome.matches,
    errors: outcome.errors,
    checked_at: nowMacauIso(nowFn()),
  };
}
