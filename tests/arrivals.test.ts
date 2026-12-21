import { describe, expect, it } from "vitest";
import {
  arrivalsFromRouteData,
  compareBusArrivals,
  isCircularRoute,
} from "../src/domain/arrivals.js";
import { DsatProvider } from "../src/providers/dsat.js";
import type { MergedStop, RawDsatBus, RouteData } from "../src/types.js";
import {
  normalizeDirection,
  normalizeLanguage,
  normalizeLimit,
  ValidationError,
} from "../src/utils/validate.js";

function makeStop(
  sequence: number,
  stop_code: string,
  stop_name: string | null,
  buses: RawDsatBus[] = [],
  lane_name: string | null = null,
): MergedStop {
  return {
    sequence,
    stop_code,
    stop_name,
    lane_name,
    suspended: false,
    buses,
  };
}

function makeBus(plate: string, speed = "18"): RawDsatBus {
  return {
    busPlate: plate,
    busCode: `CODE-${plate}`,
    speed,
    status: "1",
    passengerFlow: "-1",
    isFacilities: "0",
  };
}

function makeRouteData(stops: MergedStop[], route = "25"): RouteData {
  return {
    route,
    direction: 0,
    direction_requested: 0,
    direction_used: 0,
    language: "zh-tw",
    origin_stop_name: stops[0]?.stop_name ?? null,
    destination_stop_name: stops[stops.length - 1]?.stop_name ?? null,
    checked_at: "2026-12-12T22:30:00+08:00",
    last_updated_at: "2026-12-12T22:30:00+08:00",
    stale: false,
    stops,
    warnings: [],
    source: "test",
  };
}

describe("input validators", () => {
  it("rejects booleans and floats for direction and limit", () => {
    expect(() => normalizeDirection(true)).toThrow(ValidationError);
    expect(() => normalizeDirection(false)).toThrow(ValidationError);
    expect(() => normalizeDirection(1.5)).toThrow(ValidationError);
    expect(normalizeDirection(0)).toBe(0);
    expect(normalizeDirection("1")).toBe(1);

    expect(() => normalizeLimit(true)).toThrow(ValidationError);
    expect(() => normalizeLimit(3.9)).toThrow(ValidationError);
    expect(() => normalizeLimit(0)).toThrow(ValidationError);
    expect(() => normalizeLimit(11)).toThrow(ValidationError);
    expect(normalizeLimit(3)).toBe(3);
  });

  it("rejects empty string or non-string language instead of silently defaulting", () => {
    expect(() => normalizeLanguage("")).toThrow(ValidationError);
    expect(() => normalizeLanguage(false)).toThrow(ValidationError);
    expect(() => normalizeLanguage(["en"])).toThrow(ValidationError);
    expect(normalizeLanguage("  ZH-TW ")).toBe("zh-tw");
    expect(normalizeLanguage(undefined)).toBe("zh-tw");
  });
});

describe("arrivals calculation & edge cases", () => {
  it("wraps around cleanly for circular routes", () => {
    const stops = [
      makeStop(1, "M1/13", "關閘總站"),
      makeStop(2, "M7/3", "關閘馬路", [makeBus("AA1000")]),
      makeStop(3, "C690/2", "蝴蝶谷大馬路總站"),
      makeStop(4, "C690/3", "蝴蝶谷大馬路總站", [makeBus("AA2000")]),
      makeStop(5, "M1/13", "關閘總站"),
    ];
    const result = arrivalsFromRouteData(makeRouteData(stops), "C690/2");
    expect(result.circular).toBe(true);
    expect(result.status).toBe("ok");
    expect(result.arrivals.map((a) => a.stops_away)).toEqual([1, 3]);
    expect(result.arrivals.map((a) => a.plate)).toEqual(["AA1000", "AA2000"]);
  });

  it("prevents mixing opposite-direction platforms when base stop code matches multiple bays", () => {
    const stops = [
      makeStop(1, "M1/13", "關閘總站"),
      makeStop(2, "M172/5", "亞馬喇前地", [], "往路環"),
      makeStop(3, "C690/2", "蝴蝶谷總站"),
      makeStop(4, "T300", "氹仔", [makeBus("INBOUND1")]),
      makeStop(5, "M172/14", "亞馬喇前地", [], "往關閘"),
      makeStop(6, "M1/13", "關閘總站"),
    ];
    const result = arrivalsFromRouteData(makeRouteData(stops), "M172");
    expect(result.status).toBe("ambiguous_stop_code");
    expect(result.target_stop).toBeNull();
    expect(result.arrivals).toEqual([]);
    expect(result.candidate_stops?.map((c) => c.stop_code)).toEqual(["M172/5", "M172/14"]);

    // Exact platform code works without ambiguity
    const exact = arrivalsFromRouteData(makeRouteData(stops), "M172/14");
    expect(exact.status).toBe("ok");
    expect(exact.target_stop?.stop_code).toBe("M172/14");
    expect(exact.arrivals[0]?.stops_away).toBe(1);
    expect(exact.arrivals[0]?.plate).toBe("INBOUND1");
  });

  it("matches single platform stop via base code when unambiguous", () => {
    const stops = [
      makeStop(1, "M1", "A", [makeBus("AA1000")]),
      makeStop(2, "M172/14", "亞馬喇前地"),
    ];
    const result = arrivalsFromRouteData(makeRouteData(stops, "3"), "M172");
    expect(result.status).toBe("ok");
    expect(result.target_stop?.stop_code).toBe("M172/14");
    expect(result.arrivals[0]?.stops_away).toBe(1);
  });

  it("does not misclassify empty staCode endpoints as circular", () => {
    const stops = [
      makeStop(1, "", "Unknown"),
      makeStop(2, "C690/2", "蝴蝶谷總站"),
      makeStop(3, "", "Unknown"),
    ];
    expect(isCircularRoute(stops)).toBe(false);
  });

  it("deduplicates live_bus_count consistently with arrivals and marks stationary origin terminal buses", () => {
    const stops = [
      makeStop(1, "M1/13", "關閘總站", [makeBus("AA1000", "0")]),
      makeStop(2, "M7/3", "關閘馬路", [makeBus("AA1000", "15")]),
      makeStop(3, "C690/2", "蝴蝶谷總站"),
    ];
    const result = arrivalsFromRouteData(makeRouteData(stops, "3"), "C690/2");
    expect(result.live_bus_count).toBe(1);
    expect(result.arrivals).toHaveLength(1);
    expect(result.arrivals[0]?.stops_away).toBe(1);

    const terminalOnly = arrivalsFromRouteData(
      makeRouteData([
        makeStop(1, "M1/13", "關閘總站", [makeBus("AA9999", "0")]),
        makeStop(2, "C690/2", "蝴蝶谷總站"),
      ], "3"),
      "C690/2",
    );
    expect(terminalOnly.arrivals[0]?.at_origin_terminal).toBe(true);
  });
});

describe("compareBusArrivals", () => {
  it("deduplicates duplicate routes so a route never false-ties with itself", async () => {
    const dsat = new DsatProvider({
      fetchFn: async (input) => {
        const url = String(input);
        if (url.includes("getRouteData.html")) {
          return new Response(
            JSON.stringify({
              header: "000",
              data: {
                routeInfo: [
                  { staCode: "C653", staName: "金峰南岸" },
                  { staCode: "C690/2", staName: "蝴蝶谷總站" },
                ],
              },
            }),
          );
        }
        return new Response(
          JSON.stringify({
            header: "000",
            data: {
              routeInfo: [
                { staCode: "C653", busInfo: [makeBus("AB4969")] },
                { staCode: "C690/2", busInfo: [] },
              ],
            },
          }),
        );
      },
      sleepFn: async () => {},
    });

    const result = await compareBusArrivals(dsat, {
      routes: ["25", "25", " 25 "],
      stop_code: "C690/2",
      preferred_route: "25",
    });

    expect(result.results).toHaveLength(1);
    expect(result.recommendation?.tie).toBe(false);
    expect(result.recommendation?.preferred_route_applied).toBe(false);
  });

  it("validates language and stop_code upfront instead of swallowing errors", async () => {
    const dsat = new DsatProvider({
      fetchFn: async () => {
        throw new Error("should not call network");
      },
    });

    await expect(
      compareBusArrivals(dsat, {
        routes: ["25"],
        stop_code: "C690/2",
        language: "fr" as never,
      }),
    ).rejects.toThrow(ValidationError);

    await expect(
      compareBusArrivals(dsat, {
        routes: ["25"],
        stop_code: "INVALID",
      }),
    ).rejects.toThrow(ValidationError);
  });
});
