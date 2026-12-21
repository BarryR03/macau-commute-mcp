import { describe, expect, it } from "vitest";
import { loadCommuteProfiles } from "../src/domain/profiles.js";
import { createWorkerHandler } from "../src/index.js";
import type { Env, FetchLike, KvStoreLike } from "../src/types.js";

const ORIGIN = "https://macau-commute-mcp.example.workers.dev";
const API_KEY = "test-static-personal-api-key";

function createMockKv(): KvStoreLike {
  const map = new Map<string, string>();
  return {
    async get(key: string) {
      return map.get(key) ?? null;
    },
    async put(key: string, value: string) {
      map.set(key, value);
    },
    async delete(key: string) {
      map.delete(key);
    },
  };
}

const ENV: Env = {
  PERSONAL_API_KEY: API_KEY,
  COMMUTE_PROFILES_JSON: JSON.stringify({
    to_work: {
      label: "出門上班",
      stop_code: "C690/2",
      routes: ["25", "50"],
      direction: 0,
      preferred_route: "25",
    },
  }),
};

const MOCK_FETCH: FetchLike = async (input) => {
  const url = String(input);
  if (url.includes("c_actual_brief.xml")) {
    return new Response(
      `<ActualWeatherBrief><Custom><ValidFor>2026-12-12 08:30</ValidFor><Temperature><Value>22</Value></Temperature><Humidity><Value>82</Value></Humidity><WindSpeed><Value>12</Value></WindSpeed><Icon><IconDescription>天晴</IconDescription></Icon></Custom></ActualWeatherBrief>`,
    );
  }
  if (url.includes("c_7daysforecast.xml")) {
    return new Response(
      `<SevenDaysForecast><Custom><WeatherForecast><ValidFor>2026-12-12</ValidFor><Temperature><Type>1</Type><Value>25</Value></Temperature><Temperature><Type>2</Type><Value>19</Value></Temperature><WeatherDescription>大致天晴</WeatherDescription></WeatherForecast></Custom></SevenDaysForecast>`,
    );
  }

  // Two-way route 3: dir=0 goes 關閘 -> 外港碼頭 (M134), dir=1 goes 外港碼頭 -> 關閘 (M135/2)
  if (url.includes("routeName=3&dir=0") || url.includes("routeName=3&dir=0&")) {
    if (url.includes("getRouteData.html")) {
      return new Response(
        JSON.stringify({
          header: "000",
          data: {
            routeInfo: [
              { staCode: "M1/9", staName: "關閘總站" },
              { staCode: "M134", staName: "新馬路/華僑" },
              { staCode: "M239/1", staName: "外港碼頭" },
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
            { staCode: "M1/9", busInfo: [] },
            { staCode: "M134", busInfo: [] },
            { staCode: "M239/1", busInfo: [] },
          ],
        },
      }),
    );
  }
  if (url.includes("routeName=3&dir=1") || url.includes("routeName=3&dir=1&")) {
    if (url.includes("getRouteData.html")) {
      return new Response(
        JSON.stringify({
          header: "000",
          data: {
            routeInfo: [
              { staCode: "M239/1", staName: "外港碼頭" },
              { staCode: "M135/2", staName: "新馬路/大豐" },
              { staCode: "M1/9", staName: "關閘總站" },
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
            { staCode: "M239/1", busInfo: [{ busPlate: "MX3333", speed: "25", status: "1" }] },
            { staCode: "M135/2", busInfo: [] },
            { staCode: "M1/9", busInfo: [] },
          ],
        },
      }),
    );
  }

  // Route 25 with multi-platform M172/5 and M172/14
  if (url.includes("dir=1") && (url.includes("routeName=25") || url.includes("routeName=50"))) {
    return new Response(JSON.stringify({ header: "000", data: { routeInfo: [] } }));
  }
  if (url.includes("getRouteData.html")) {
    return new Response(
      JSON.stringify({
        header: "000",
        data: {
          routeInfo: [
            { staCode: "C653", staName: "金峰南岸" },
            { staCode: "C654/3", staName: "和諧圓形地" },
            { staCode: "C690/2", staName: "蝴蝶谷大馬路總站" },
            { staCode: "M172/5", staName: "亞馬喇前地", laneName: "A車道" },
            { staCode: "M172/14", staName: "亞馬喇前地", laneName: "G車道" },
          ],
        },
      }),
    );
  }
  if (url.includes("routeName=25")) {
    return new Response(
      JSON.stringify({
        header: "000",
        data: {
          routeInfo: [
            { staCode: "C653", busInfo: [] },
            { staCode: "C654/3", busInfo: [{ busPlate: "AB4969", speed: "22", status: "1" }] },
            { staCode: "C690/2", busInfo: [] },
            { staCode: "M172/5", busInfo: [] },
            { staCode: "M172/14", busInfo: [] },
          ],
        },
      }),
    );
  }
  if (url.includes("routeName=50")) {
    return new Response(
      JSON.stringify({
        header: "000",
        data: {
          routeInfo: [
            { staCode: "C653", busInfo: [{ busPlate: "CD8888", speed: "18", status: "1" }] },
            { staCode: "C654/3", busInfo: [] },
            { staCode: "C690/2", busInfo: [] },
            { staCode: "M172/5", busInfo: [] },
            { staCode: "M172/14", busInfo: [] },
          ],
        },
      }),
    );
  }
  return new Response("Not Found", { status: 404 });
};

async function callMcp(
  worker: ReturnType<typeof createWorkerHandler>,
  payload: Record<string, unknown>,
  envOverride: Env = ENV,
) {
  const res = await worker.fetch(
    new Request(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${API_KEY}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify(payload),
    }),
    envOverride,
  );
  return { status: res.status, json: (await res.json()) as Record<string, any> };
}

describe("MCP Streamable HTTP end-to-end", () => {
  it("lists all 17 tools with accurate readOnlyHint annotations", async () => {
    const worker = createWorkerHandler({ fetchFn: MOCK_FETCH, sleepFn: async () => {} });
    const { status, json } = await callMcp(worker, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {},
    });
    expect(status).toBe(200);
    const tools = json.result.tools as Array<{ name: string; annotations: { readOnlyHint: boolean } }>;
    expect(tools.map((t) => t.name)).toEqual([
      "commute_briefing",
      "list_commute_profiles",
      "save_commute_profile",
      "delete_commute_profile",
      "get_gym_gear_state",
      "set_gym_gear_state",
      "log_commute_trip",
      "delete_commute_trip",
      "get_commute_calibration_summary",
      "quick_depart_from",
      "search_macau_stops",
      "find_direct_routes",
      "find_stop_on_routes",
      "get_bus_arrivals",
      "compare_bus_arrivals",
      "get_route_stops",
      "get_macau_weather",
    ]);
    const writeTools = tools.filter((t) => !t.annotations.readOnlyHint).map((t) => t.name);
    expect(writeTools).toEqual([
      "save_commute_profile",
      "delete_commute_profile",
      "set_gym_gear_state",
      "log_commute_trip",
      "delete_commute_trip",
    ]);
  });

  it("finds Chinese stop names across both directions and resolves opposite-direction physical poles automatically", async () => {
    const worker = createWorkerHandler({ fetchFn: MOCK_FETCH, sleepFn: async () => {} });

    const search = await callMcp(worker, {
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: {
        name: "find_stop_on_routes",
        arguments: { query: "新馬路", routes: ["3"] },
      },
    });
    expect(search.json.result.isError).toBe(false);
    const matches = search.json.result.structuredContent.matches;
    expect(matches.map((m: any) => m.stop_code)).toEqual(["M134", "M135/2"]);
    expect(matches[1].served_by[0].destination_stop_name).toBe("關閘總站");

    // Passing direction=0 for M135/2 automatically resolves to direction=1 (towards 關閘總站)!
    const arrivals = await callMcp(worker, {
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: {
        name: "get_bus_arrivals",
        arguments: { route: "3", stop_code: "M135/2", direction: 0 },
      },
    });
    expect(arrivals.json.result.isError).toBe(false);
    const sc = arrivals.json.result.structuredContent;
    expect(sc.direction_requested).toBe(0);
    expect(sc.direction_used).toBe(1);
    expect(sc.arrivals[0].plate).toBe("MX3333");
    expect(sc.arrivals[0].stops_away).toBe(1);
  });

  it("saves, verifies, reads, and deletes personal commute profiles in Cloud KV via chat tools", async () => {
    const worker = createWorkerHandler({ fetchFn: MOCK_FETCH, sleepFn: async () => {} });
    const kvEnv: Env = {
      PERSONAL_API_KEY: API_KEY,
      COMMUTE_KV: createMockKv(),
    };

    // 1. Initially uses defaults
    const initialList = await callMcp(
      worker,
      { jsonrpc: "2.0", id: 20, method: "tools/list", params: {} },
      kvEnv,
    );
    expect(initialList.status).toBe(200);

    // 2. Ambiguous base stop M172 is rejected before corrupting KV
    const badSave = await callMcp(
      worker,
      {
        jsonrpc: "2.0",
        id: 21,
        method: "tools/call",
        params: {
          name: "save_commute_profile",
          arguments: {
            id: "to_home",
            label: "下班回家",
            stop_code: "M172",
            routes: ["25"],
          },
        },
      },
      kvEnv,
    );
    expect(badSave.json.result.isError).toBe(true);
    expect(badSave.json.result.content[0].text).toContain("multiple platforms");

    // 3. Valid stop saves cleanly to KV, enriches stop_name, and clears dummy defaults
    const goodSave = await callMcp(
      worker,
      {
        jsonrpc: "2.0",
        id: 22,
        method: "tools/call",
        params: {
          name: "save_commute_profile",
          arguments: {
            id: "to_border",
            label: "去關閘",
            stop_code: "M135/2",
            routes: ["3"],
          },
        },
      },
      kvEnv,
    );
    expect(goodSave.json.result.isError).toBe(false);
    expect(goodSave.json.result.structuredContent.saved.stop_name).toBe("新馬路/大豐");
    expect(goodSave.json.result.structuredContent.saved.direction).toBe(1);
    expect(goodSave.json.result.structuredContent.profiles).toHaveLength(1);

    // 4. list_commute_profiles now reports using_defaults: false and storage: "kv"
    const afterList = await callMcp(
      worker,
      {
        jsonrpc: "2.0",
        id: 23,
        method: "tools/call",
        params: { name: "list_commute_profiles", arguments: {} },
      },
      kvEnv,
    );
    expect(afterList.json.result.structuredContent.using_defaults).toBe(false);
    expect(afterList.json.result.structuredContent.storage).toBe("kv");

    // 5. commute_briefing immediately reads the newly saved KV profile
    const briefing = await callMcp(
      worker,
      {
        jsonrpc: "2.0",
        id: 24,
        method: "tools/call",
        params: { name: "commute_briefing", arguments: { profile: "to_border" } },
      },
      kvEnv,
    );
    expect(briefing.json.result.isError).toBe(false);
    expect(briefing.json.result.structuredContent.summary).toContain("去關閘");
    expect(briefing.json.result.structuredContent.summary).toContain("新馬路/大豐");
    expect(briefing.json.result.structuredContent.buses.recommendation.route).toBe("3");

    // 6. delete_commute_profile removes it
    const del = await callMcp(
      worker,
      {
        jsonrpc: "2.0",
        id: 25,
        method: "tools/call",
        params: { name: "delete_commute_profile", arguments: { id: "to_border" } },
      },
      kvEnv,
    );
    expect(del.json.result.isError).toBe(false);
    expect(del.json.result.structuredContent.using_defaults).toBe(true);
  });

  it("executes commute_briefing combining live DSAT buses and SMG weather", async () => {
    const worker = createWorkerHandler({
      fetchFn: MOCK_FETCH,
      sleepFn: async () => {},
      nowFn: () => new Date("2026-12-12T00:15:00Z"),
    });

    const { status, json } = await callMcp(worker, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "commute_briefing",
        arguments: { profile: "to_work" },
      },
    });

    expect(status).toBe(200);
    expect(json.result.isError).toBe(false);
    const sc = json.result.structuredContent;
    expect(sc.profile.label).toBe("出門上班");
    expect(sc.buses.recommendation.route).toBe("25");
    expect(sc.buses.recommendation.stops_away).toBe(1);
    expect(sc.weather.temperature_c).toBe(22);
    expect(sc.weather.umbrella_needed).toBe("no");
  });

  it("returns bus results even when SMG weather feed is down", async () => {
    const failingWeatherFetch: FetchLike = async (input, init) => {
      if (String(input).includes("smg.gov.mo")) {
        return new Response("SMG Down", { status: 503 });
      }
      return MOCK_FETCH(input, init);
    };
    const worker = createWorkerHandler({ fetchFn: failingWeatherFetch, sleepFn: async () => {} });
    const { status, json } = await callMcp(worker, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "commute_briefing", arguments: { profile: "to_work" } },
    });
    expect(status).toBe(200);
    expect(json.result.isError).toBe(false);
    expect(json.result.structuredContent.buses.recommendation.route).toBe("25");
    expect(json.result.structuredContent.weather).toBeNull();
    expect(json.result.structuredContent.weather_error).toContain("503");
  });

  it("reports unknown tools cleanly as tool errors and unknown JSON-RPC methods as -32601", async () => {
    const worker = createWorkerHandler({ fetchFn: MOCK_FETCH, sleepFn: async () => {} });
    const unknownTool = await callMcp(worker, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "does_not_exist", arguments: {} },
    });
    expect(unknownTool.status).toBe(200);
    expect(unknownTool.json.result?.isError).toBe(true);
    expect(unknownTool.json.result?.content?.[0]?.text).toContain("does_not_exist");

    const invalidArgs = await callMcp(worker, {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "get_bus_arrivals", arguments: { route: "25", stop_code: "C690/2", limit: 99 } },
    });
    expect(invalidArgs.status).toBe(200);
    expect(invalidArgs.json.result?.isError).toBe(true);

    const unknownMethod = await callMcp(worker, {
      jsonrpc: "2.0",
      id: 6,
      method: "nonexistent/method",
      params: {},
    });
    expect(unknownMethod.status).toBe(200);
    expect(unknownMethod.json.error?.code).toBe(-32601);
  });

  it("serves unauthenticated /healthz without leaking secrets", async () => {
    const worker = createWorkerHandler();
    const res = await worker.fetch(new Request(`${ORIGIN}/healthz`), ENV);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(body.auth_configured).toBe(true);
    expect(JSON.stringify(body)).not.toContain(API_KEY);
  });

  it("accepts COMMUTE_PROFILES_JSON in both object-map and Muse array formats", () => {
    const fromArray = loadCommuteProfiles({
      COMMUTE_PROFILES_JSON: JSON.stringify([
        {
          id: "to_work",
          label: "出門上班",
          stop_code: "C690/2",
          routes: ["25", "50"],
          direction: 0,
          preferred_route: "25",
        },
      ]),
    });
    expect(fromArray.usingDefaults).toBe(false);
    expect(fromArray.configError).toBeUndefined();
    expect(fromArray.profiles.to_work?.stop_code).toBe("C690/2");
  });
});
