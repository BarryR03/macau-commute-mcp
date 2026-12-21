import { describe, expect, it } from "vitest";
import { getRouteStops } from "../src/domain/arrivals.js";
import { DsatProvider, UpstreamError } from "../src/providers/dsat.js";
import { BoundedTtlCache } from "../src/utils/cache.js";

describe("BoundedTtlCache", () => {
  it("enforces maxEntries LRU eviction and singleflight deduplication", async () => {
    let now = 1_000;
    const cache = new BoundedTtlCache<{ v: number }>(2, () => now);
    cache.set("a", { v: 1 }, 10_000);
    cache.set("b", { v: 2 }, 10_000);
    // Access "a" so "b" becomes LRU
    expect(cache.get("a")).toEqual({ v: 1 });
    cache.set("c", { v: 3 }, 10_000);
    expect(cache.get("b")).toBeUndefined();
    expect(cache.get("a")).toEqual({ v: 1 });
    expect(cache.get("c")).toEqual({ v: 3 });

    // Defensive clone prevents mutation pollution
    const got = cache.get("a")!;
    got.v = 999;
    expect(cache.get("a")).toEqual({ v: 1 });

    // Singleflight merges concurrent identical loads
    let loadCalls = 0;
    const [r1, r2, r3] = await Promise.all([
      cache.getOrLoad("sf", 5_000, async () => {
        loadCalls += 1;
        await new Promise((r) => setTimeout(r, 15));
        return { v: 42 };
      }),
      cache.getOrLoad("sf", 5_000, async () => {
        loadCalls += 1;
        return { v: 99 };
      }),
      cache.getOrLoad("sf", 5_000, async () => {
        loadCalls += 1;
        return { v: 100 };
      }),
    ]);
    expect(loadCalls).toBe(1);
    expect([r1.v, r2.v, r3.v]).toEqual([42, 42, 42]);
  });
});

describe("DsatProvider reliability", () => {
  it("does not retry HTTP 404 or non-000 DSAT headers, but retries HTTP 503 once", async () => {
    let calls404 = 0;
    const p404 = new DsatProvider({
      fetchFn: async () => {
        calls404 += 1;
        return new Response("Not Found", { status: 404 });
      },
      sleepFn: async () => {},
    });
    await expect(p404.fetchJson("https://example.test/404", 10_000)).rejects.toThrow(UpstreamError);
    expect(calls404).toBe(1);

    let callsBadHeader = 0;
    const pBadHeader = new DsatProvider({
      fetchFn: async () => {
        callsBadHeader += 1;
        return new Response(JSON.stringify({ header: "999", data: {} }));
      },
      sleepFn: async () => {},
    });
    await expect(pBadHeader.fetchJson("https://example.test/bad", 10_000)).rejects.toThrow(
      UpstreamError,
    );
    expect(callsBadHeader).toBe(1);

    let calls503 = 0;
    const p503 = new DsatProvider({
      fetchFn: async () => {
        calls503 += 1;
        if (calls503 === 1) return new Response("Busy", { status: 503 });
        return new Response(JSON.stringify({ header: "000", data: { routeInfo: [] } }));
      },
      sleepFn: async () => {},
    });
    const ok = await p503.fetchJson("https://example.test/503", 10_000);
    expect(calls503).toBe(2);
    expect(ok.header).toBe("000");
  });

  it("rejects oversized upstream responses", async () => {
    const provider = new DsatProvider({
      fetchFn: async () => new Response("x".repeat(200)),
      maxResponseBytes: 100,
      sleepFn: async () => {},
    });
    await expect(provider.fetchJson("https://example.test/big", 10_000)).rejects.toThrow(
      /size limit/,
    );
  });

  it("consumes exact-index static stops so duplicate circular terminal metadata never collides", async () => {
    const provider = new DsatProvider({
      fetchFn: async (input) => {
        const url = String(input);
        if (url.includes("getRouteData.html")) {
          return new Response(
            JSON.stringify({
              header: "000",
              data: {
                routeInfo: [
                  { staCode: "M1/13", staName: "關閘總站", laneName: "A車道", suspendState: "0" },
                  { staCode: "C690/2", staName: "蝴蝶谷總站", laneName: null, suspendState: "0" },
                  { staCode: "M1/13", staName: "關閘總站(落客)", laneName: "落客區", suspendState: "1" },
                ],
              },
            }),
          );
        }
        // Realtime has an extra temporary stop inserted before the final terminal (shifting index)
        return new Response(
          JSON.stringify({
            header: "000",
            data: {
              routeInfo: [
                { staCode: "M1/13", busInfo: [] },
                { staCode: "C690/2", busInfo: [] },
                { staCode: "TEMP1", busInfo: [] },
                { staCode: "M1/13", busInfo: [] },
              ],
            },
          }),
        );
      },
      sleepFn: async () => {},
    });

    const route = await provider.fetchRoute("25", 0, "zh-tw");
    expect(route.stops[0]?.lane_name).toBe("A車道");
    expect(route.stops[0]?.suspended).toBe(false);
    // Final stop should get the SECOND static M1/13 metadata, not the already-consumed first one
    expect(route.stops[3]?.lane_name).toBe("落客區");
    expect(route.stops[3]?.suspended).toBe(true);
  });

  it("supports direction 1 -> 0 fallback consistently in getRouteStops", async () => {
    const provider = new DsatProvider({
      fetchFn: async (input) => {
        const url = String(input);
        if (url.includes("dir=1")) {
          return new Response(JSON.stringify({ header: "000", data: { routeInfo: [] } }));
        }
        return new Response(
          JSON.stringify({
            header: "000",
            data: {
              routeInfo: [
                { staCode: "M1/13", staName: "關閘總站", busInfo: [] },
                { staCode: "C690/2", staName: "蝴蝶谷總站", busInfo: [] },
                { staCode: "M1/13", staName: "關閘總站", busInfo: [] },
              ],
            },
          }),
        );
      },
      sleepFn: async () => {},
    });

    const stops = await getRouteStops(provider, { route: "25", direction: 1 });
    expect(stops.direction_requested).toBe(1);
    expect(stops.direction_used).toBe(0);
    expect(stops.stop_count).toBe(3);
    expect(stops.circular).toBe(true);
  });
});
