import { describe, expect, it } from "vitest";
import { computePkceS256 } from "../src/auth/crypto.js";
import { KV_TOKEN_REVOKED_BEFORE_KEY } from "../src/auth/oauth.js";
import { KV_NETWORK_INDEX_KEY } from "../src/domain/network.js";
import { parseProfilesJson } from "../src/domain/profiles.js";
import { createWorkerHandler } from "../src/index.js";
import { DsatProvider } from "../src/providers/dsat.js";
import type { Env, FetchLike, KvStoreLike } from "../src/types.js";

const ORIGIN = "https://macau-commute-mcp.example.workers.dev";
const API_KEY = "v2-test-api-key";

function createMockKv(): KvStoreLike {
  const map = new Map<string, string>();
  return {
    async get(k) {
      return map.get(k) ?? null;
    },
    async put(k, v) {
      map.set(k, v);
    },
    async delete(k) {
      map.delete(k);
    },
  };
}

const V2_DOC_JSON = JSON.stringify({
  version: 2,
  profiles: [
    {
      id: "to_work",
      label: "出門上班",
      target_arrival_time: "09:00",
      walk_minutes_to_stop: 5,
      rainy_departure_time: "08:10",
      dry_departure_time: "08:30",
      options: [
        {
          route: "25",
          board_stop: "C690/2",
          alight_stop: "M134",
          transfer: "轉乘一站",
          preferred: true,
        },
        {
          route: "50",
          board_stop: "C690/2",
          alight_stop: "M172/3",
          walk_after_minutes: 5,
        },
      ],
    },
    {
      id: "to_gym",
      label: "下班前往 市區健身房",
      requires_gym_gear: true,
      options: [
        { route: "5X", board_stop: "M172/2", alight_stop: "M239/1", preferred: true },
        { route: "32", board_stop: "M172/2", alight_stop: "M239/2" },
      ],
    },
    {
      id: "to_home",
      label: "下班回家",
      options: [{ route: "H3", board_stop: "M172/6", alight_stop: "C690/4" }],
    },
  ],
});

function buildWeatherAndBusFetch(opts: {
  morningPrecipMm: number;
  offWorkPrecipMm: number;
  briefDesc?: string;
}): FetchLike {
  return async (input) => {
    const url = String(input);
    if (url.includes("c_actual_brief.xml")) {
      return new Response(
        `<ActualWeatherBrief><Custom><ValidFor>2026-12-14 07:55</ValidFor><Temperature><Value>19</Value></Temperature><Humidity><Value>84</Value></Humidity><WindSpeed><Value>14</Value></WindSpeed><Icon><IconDescription>${opts.briefDesc ?? "多雲"}</IconDescription></Icon></Custom></ActualWeatherBrief>`,
      );
    }
    if (url.includes("c_7daysforecast.xml")) {
      return new Response(
        `<SevenDaysForecast><Custom><WeatherForecast><ValidFor>2026-12-14</ValidFor><Temperature><Type>1</Type><Value>22</Value></Temperature><Temperature><Type>2</Type><Value>17</Value></Temperature><WeatherDescription>多雲</WeatherDescription></WeatherForecast></Custom></SevenDaysForecast>`,
      );
    }
    if (url.includes("api.open-meteo.com")) {
      const times: string[] = [];
      const precips: number[] = [];
      const probs: number[] = [];
      for (let h = 0; h < 24; h++) {
        const hh = String(h).padStart(2, "0");
        times.push(`2026-12-14T${hh}:00`);
        if (h >= 7 && h <= 9) {
          precips.push(opts.morningPrecipMm);
          probs.push(opts.morningPrecipMm > 0 ? 85 : 10);
        } else if (h >= 17 && h <= 19) {
          precips.push(opts.offWorkPrecipMm);
          probs.push(opts.offWorkPrecipMm > 0 ? 85 : 10);
        } else {
          precips.push(0);
          probs.push(10);
        }
      }
      return new Response(
        JSON.stringify({
          hourly: {
            time: times,
            precipitation: precips,
            precipitation_probability: probs,
          },
        }),
      );
    }
    if (url.includes("getRouteData.html")) {
      return new Response(
        JSON.stringify({
          header: "000",
          data: {
            routeInfo: [
              { staCode: "C654/3", staName: "和諧圓形地" },
              { staCode: "C690/2", staName: "蝴蝶谷大馬路總站" },
              { staCode: "M172/2", staName: "亞馬喇前地" },
              { staCode: "M172/6", staName: "亞馬喇轉乘站" },
            ],
          },
        }),
      );
    }
    // Live bus 2 stops away for all routes
    return new Response(
      JSON.stringify({
        header: "000",
        data: {
          routeInfo: [
            { staCode: "C654/3", busInfo: [{ busPlate: "AB1234", speed: "20", status: "1" }] },
            { staCode: "C690/2", busInfo: [] },
            { staCode: "M172/2", busInfo: [] },
            { staCode: "M172/6", busInfo: [] },
          ],
        },
      }),
    );
  };
}

async function callTool(
  worker: ReturnType<typeof createWorkerHandler>,
  env: Env,
  name: string,
  args: Record<string, unknown>,
  token = API_KEY,
) {
  const res = await worker.fetch(
    new Request(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    }),
    env,
  );
  return (await res.json()) as Record<string, any>;
}

describe("Profile v2, Rain Tiers, Gym State, Trip Calibration & Security", () => {
  it("parses Profile v2 { version: 2, profiles: [...] } wrapper cleanly", () => {
    const parsed = parseProfilesJson(V2_DOC_JSON);
    expect(Object.keys(parsed)).toEqual(["to_work", "to_gym", "to_home"]);
    expect(parsed.to_work?.options[0]?.transfer).toBe("轉乘一站");
    expect(parsed.to_work?.preferred_route).toBe("25");
    expect(parsed.to_gym?.requires_gym_gear).toBe(true);
  });

  it("recommends earlier departure on rainy mornings and sets needs_user_decision on grey-zone weather", async () => {
    const kv = createMockKv();
    const env: Env = {
      PERSONAL_API_KEY: API_KEY,
      COMMUTE_KV: kv,
      COMMUTE_PROFILES_JSON: V2_DOC_JSON,
    };
    const nowFn = () => new Date("2026-12-14T00:00:00Z"); // 08:00 Asia/Macau

    // Put fresh gym gear at home
    const dryWorker = createWorkerHandler({
      fetchFn: buildWeatherAndBusFetch({ morningPrecipMm: 0, offWorkPrecipMm: 0 }),
      nowFn,
      sleepFn: async () => {},
    });
    await callTool(dryWorker, env, "set_gym_gear_state", { location: "home" });

    const dryBrief = await callTool(dryWorker, env, "commute_briefing", { profile: "to_work" });
    const drySc = dryBrief.result.structuredContent;
    expect(drySc.departure_plan.recommended_departure_time).toBe("08:30");
    expect(drySc.needs_user_decision).toBe(false);
    expect(drySc.buses.recommendation.route).toBe("25"); // Tied at 1 stop away -> prefers 25!

    // Heavy morning rain (8.5 mm/h) + dry off-work (0 mm/h) -> grey zone!
    const greyWorker = createWorkerHandler({
      fetchFn: buildWeatherAndBusFetch({
        morningPrecipMm: 8.5,
        offWorkPrecipMm: 0,
        briefDesc: "大雨",
      }),
      nowFn,
      sleepFn: async () => {},
    });
    const rainyBrief = await callTool(greyWorker, env, "commute_briefing", { profile: "to_work" });
    const rainySc = rainyBrief.result.structuredContent;
    expect(rainySc.departure_plan.recommended_departure_time).toBe("08:10");
    expect(rainySc.needs_user_decision).toBe(true);
    expect(rainySc.decision_prompts[0]).toContain("健身用品");
  });

  it("marks gym gear stale after >24h and fetches fallback H3 home buses when rain blocks gym", async () => {
    const kv = createMockKv();
    const env: Env = {
      PERSONAL_API_KEY: API_KEY,
      COMMUTE_KV: kv,
      COMMUTE_PROFILES_JSON: V2_DOC_JSON,
    };

    let currentTime = new Date("2026-12-14T00:00:00Z");
    const worker = createWorkerHandler({
      fetchFn: buildWeatherAndBusFetch({ morningPrecipMm: 0, offWorkPrecipMm: 4.2 }),
      nowFn: () => currentTime,
      sleepFn: async () => {},
    });

    await callTool(worker, env, "set_gym_gear_state", { location: "office" });
    // Advance 30 hours -> gear status becomes stale
    currentTime = new Date("2026-12-15T06:00:00Z");
    const gearCheck = await callTool(worker, env, "get_gym_gear_state", {});
    expect(gearCheck.result.structuredContent.is_stale).toBe(true);

    // Off-work moderate rain -> recommends skip_gym_go_home AND includes fallback_home_buses (H3)
    const gymBrief = await callTool(worker, env, "commute_briefing", { profile: "to_gym" });
    const sc = gymBrief.result.structuredContent;
    expect(sc.gym_advice.recommended_action).toBe("skip_gym_go_home");
    expect(sc.fallback_home_buses?.results?.[0]?.route).toBe("H3");
  });

  it("calibrates dry vs rainy trips separately and switches from median to P80 at 8 samples", async () => {
    const kv = createMockKv();
    const env: Env = {
      PERSONAL_API_KEY: API_KEY,
      COMMUTE_KV: kv,
      COMMUTE_PROFILES_JSON: V2_DOC_JSON,
    };
    const worker = createWorkerHandler({
      fetchFn: buildWeatherAndBusFetch({ morningPrecipMm: 0, offWorkPrecipMm: 0 }),
      nowFn: () => new Date("2026-12-24T01:00:00Z"),
      sleepFn: async () => {},
    });

    // Log 3 rainy trips (small sample -> uses small_sample_median, never P80)
    const rainyMins = [38, 40, 44];
    for (let i = 0; i < rainyMins.length; i++) {
      await callTool(worker, env, "log_commute_trip", {
        date: `2026-12-1${i + 4}`,
        route: "25",
        rain_level: "moderate",
        boarded_at: "08:10",
        arrived_at: `08:${10 + rainyMins[i]!}`,
      });
    }

    // Log 8 dry trips (reaches >=8 threshold -> switches to p80_calibrated)
    const dryMins = [26, 27, 28, 28, 29, 30, 31, 35];
    for (let i = 0; i < dryMins.length; i++) {
      const day = String(17 + i).padStart(2, "0");
      await callTool(worker, env, "log_commute_trip", {
        date: `2026-12-${day}`,
        route: "25",
        rain_level: "none",
        boarded_at: "08:15",
        arrived_at: `08:${15 + dryMins[i]!}`,
      });
    }

    const cal = await callTool(worker, env, "get_commute_calibration_summary", {
      profile_id: "to_work",
    });
    const stats = cal.result.structuredContent;
    expect(stats.rainy_stats.sample_count).toBe(3);
    expect(stats.rainy_stats.basis).toBe("small_sample_median");
    expect(stats.rainy_stats.p80_ride_minutes).toBeNull();

    expect(stats.dry_stats.sample_count).toBe(8);
    expect(stats.dry_stats.basis).toBe("p80_calibrated");
    expect(stats.dry_stats.p80_ride_minutes).toBeGreaterThanOrEqual(30);
  });

  it("marks DSAT responses stale=true when falling back to recent snapshot during upstream outage", async () => {
    let shouldFail = false;
    let clockMs = Date.parse("2026-12-14T00:00:00Z");
    const dsat = new DsatProvider({
      nowFn: () => new Date(clockMs),
      sleepFn: async () => {},
      fetchFn: async () => {
        if (shouldFail) {
          return new Response("Upstream 503", { status: 503 });
        }
        return new Response(
          JSON.stringify({
            header: "000",
            data: { routeInfo: [{ staCode: "C690/2", staName: "蝴蝶谷總站", busInfo: [] }] },
          }),
        );
      },
    });

    const fresh = await dsat.fetchRoute("25", 0, "zh-tw");
    expect(fresh.stale).toBe(false);

    // Advance 30s (past 10s TTL, within 3-minute stale fallback window) and fail upstream
    clockMs += 30_000;
    shouldFail = true;
    const fallback = await dsat.fetchRoute("25", 0, "zh-tw");
    expect(fallback.stale).toBe(true);
    expect(fallback.warnings.some((w) => w.includes("stale=true"))).toBe(true);
  });

  it("enforces read_only OAuth scope and honors KV token revocation", async () => {
    const kv = createMockKv();
    const oauthEnv: Env = {
      OWNER_PASSCODE: "macau-pass-2026",
      TOKEN_SECRET: "0123456789abcdef0123456789abcdef",
      COMMUTE_KV: kv,
    };
    const nowDate = new Date("2026-12-14T00:00:00Z");
    const worker = createWorkerHandler({
      fetchFn: buildWeatherAndBusFetch({ morningPrecipMm: 0, offWorkPrecipMm: 0 }),
      nowFn: () => nowDate,
      sleepFn: async () => {},
    });

    // Register & authorize with access_mode=read_only
    const reg = await (
      await worker.fetch(
        new Request(`${ORIGIN}/oauth/register`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            client_name: "ReadOnlyViewer",
            redirect_uris: ["https://agent.meta.ai/api/hatch/oauth/callback"],
          }),
        }),
        oauthEnv,
      )
    ).json();

    const verifier = "read-only-pkce-verifier-with-43-plus-characters-1234567890";
    const challenge = await computePkceS256(verifier);
    const authUrl = new URL(`${ORIGIN}/oauth/authorize`);
    authUrl.searchParams.set("client_id", (reg as any).client_id);
    authUrl.searchParams.set("redirect_uri", "https://agent.meta.ai/api/hatch/oauth/callback");
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("code_challenge", challenge);
    authUrl.searchParams.set("code_challenge_method", "S256");

    const consentHtml = await (await worker.fetch(new Request(authUrl.toString()), oauthEnv)).text();
    const csrf = /name="csrf_token" value="([^"]+)"/.exec(consentHtml)![1]!;

    const approve = await worker.fetch(
      new Request(`${ORIGIN}/oauth/authorize`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          csrf_token: csrf,
          passcode: oauthEnv.OWNER_PASSCODE!,
          access_mode: "read_only",
          action: "approve",
        }),
      }),
      oauthEnv,
    );
    const code = new URL(approve.headers.get("Location")!).searchParams.get("code")!;

    const tokenJson = (await (
      await worker.fetch(
        new Request(`${ORIGIN}/oauth/token`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            grant_type: "authorization_code",
            code,
            client_id: (reg as any).client_id,
            redirect_uri: "https://agent.meta.ai/api/hatch/oauth/callback",
            code_verifier: verifier,
          }),
        }),
        oauthEnv,
      )
    ).json()) as { access_token: string; scope: string };
    expect(tokenJson.scope).toBe("mcp:read");

    // Read tool succeeds
    const readRes = await callTool(worker, oauthEnv, "get_gym_gear_state", {}, tokenJson.access_token);
    expect(readRes.result.isError).toBe(false);

    // Write tool is rejected due to missing mcp:write scope!
    const writeRes = await callTool(
      worker,
      oauthEnv,
      "set_gym_gear_state",
      { location: "office" },
      tokenJson.access_token,
    );
    expect(writeRes.result.isError).toBe(true);
    expect(writeRes.result.content[0].text).toContain("Insufficient OAuth scope");

    // Revoke all tokens issued before now + 10s
    await kv.put(KV_TOKEN_REVOKED_BEFORE_KEY, String(Math.floor(nowDate.getTime() / 1000) + 10));
    const revokedProbe = await worker.fetch(
      new Request(`${ORIGIN}/mcp`, {
        method: "POST",
        headers: { Authorization: `Bearer ${tokenJson.access_token}` },
      }),
      oauthEnv,
    );
    expect(revokedProbe.status).toBe(401);
  });

  it("excludes school_holiday logs from normal workday calibration, supports delete_commute_trip, and computes departure countdown", async () => {
    const kv = createMockKv();
    const env: Env = {
      PERSONAL_API_KEY: API_KEY,
      COMMUTE_KV: kv,
      COMMUTE_PROFILES_JSON: V2_DOC_JSON,
    };
    const worker = createWorkerHandler({
      fetchFn: buildWeatherAndBusFetch({ morningPrecipMm: 0, offWorkPrecipMm: 0 }),
      nowFn: () => new Date("2026-12-14T00:21:00Z"), // 08:21 Asia/Macau
      sleepFn: async () => {},
    });

    // Normal workday log: 30 min ride
    await callTool(worker, env, "log_commute_trip", {
      date: "2026-12-14",
      route: "25",
      rain_level: "none",
      day_type: "normal",
      boarded_at: "08:30",
      arrived_at: "09:00",
    });

    // School holiday log: fast 18 min ride should be excluded from normal workday stats
    await callTool(worker, env, "log_commute_trip", {
      date: "2026-12-23",
      route: "25",
      rain_level: "none",
      day_type: "school_holiday",
      boarded_at: "08:30",
      arrived_at: "08:38",
    });

    // Reject impossible calendar date
    const badDate = await callTool(worker, env, "log_commute_trip", {
      date: "2026-02-31",
      route: "25",
      rain_level: "none",
      boarded_at: "08:30",
      arrived_at: "09:00",
    });
    expect(badDate.result.isError).toBe(true);

    const summary = await callTool(worker, env, "get_commute_calibration_summary", {
      profile_id: "to_work",
    });
    expect(summary.result.structuredContent.dry_stats.sample_count).toBe(1);
    expect(summary.result.structuredContent.dry_stats.excluded_holiday_samples).toBe(1);
    expect(summary.result.structuredContent.dry_stats.median_ride_minutes).toBe(30);

    // At 08:21 with recommended departure 08:13 (09:00 - 30 - 5 walk - 2 buffer), countdown is +2 min
    const brief = await callTool(worker, env, "commute_briefing", { profile: "to_work" });
    expect(brief.result.structuredContent.departure_plan.minutes_until_departure).toBe(2);

    // Delete the holiday log cleanly
    const del = await callTool(worker, env, "delete_commute_trip", {
      date: "2026-12-23",
      profile_id: "to_work",
    });
    expect(del.result.isError).toBe(false);
    expect(del.result.structuredContent.deleted_count).toBe(1);
  });

  it("does not reflect untrusted CORS origins on /mcp and queries static-only stops in find_stop_on_routes", async () => {
    const requestedUrls: string[] = [];
    const worker = createWorkerHandler({
      fetchFn: async (input) => {
        const url = String(input);
        requestedUrls.push(url);
        if (url.includes("getRouteData.html")) {
          return new Response(
            JSON.stringify({
              header: "000",
              data: { routeInfo: [{ staCode: "C690/2", staName: "蝴蝶谷大馬路總站" }] },
            }),
          );
        }
        return new Response("Should not hit realtime endpoint", { status: 500 });
      },
      sleepFn: async () => {},
    });

    const env: Env = { PERSONAL_API_KEY: API_KEY };
    const untrustedRes = await worker.fetch(
      new Request(`${ORIGIN}/mcp`, {
        method: "OPTIONS",
        headers: { Origin: "https://evil-phish.example" },
      }),
      env,
    );
    expect(untrustedRes.headers.get("Access-Control-Allow-Origin")).toBeNull();

    const museRes = await worker.fetch(
      new Request(`${ORIGIN}/mcp`, {
        method: "OPTIONS",
        headers: { Origin: "https://agent.meta.ai" },
      }),
      env,
    );
    expect(museRes.headers.get("Access-Control-Allow-Origin")).toBe("https://agent.meta.ai");

    // find_stop_on_routes should only call getRouteData.html, never routestation/bus
    const search = await callTool(worker, env, "find_stop_on_routes", {
      query: "蝴蝶谷總站",
      routes: ["25"],
    });
    expect(search.result.isError).toBe(false);
    expect(requestedUrls.every((u) => u.includes("getRouteData.html"))).toBe(true);
  });

  it("annotates catchability hints and computes catchable_recommendation when walk_minutes_to_stop >= 4", async () => {
    const kv = createMockKv();
    const env: Env = {
      PERSONAL_API_KEY: API_KEY,
      COMMUTE_KV: kv,
      COMMUTE_PROFILES_JSON: V2_DOC_JSON,
    };
    const fetchFn: FetchLike = async (input) => {
      const url = String(input);
      if (url.includes("c_actual_brief.xml") || url.includes("c_7daysforecast.xml") || url.includes("open-meteo")) {
        return buildWeatherAndBusFetch({ morningPrecipMm: 0, offWorkPrecipMm: 0 })(input);
      }
      if (url.includes("getRouteData.html")) {
        return new Response(
          JSON.stringify({
            header: "000",
            data: {
              routeInfo: [
                { staCode: "S1", staName: "站1" },
                { staCode: "S2", staName: "站2" },
                { staCode: "S3", staName: "站3" },
                { staCode: "S4", staName: "站4" },
                { staCode: "C690/2", staName: "蝴蝶谷大馬路總站" },
              ],
            },
          }),
        );
      }
      if (url.includes("routeName=50")) {
        // Route 50 has a bus AT the stop (0 stops away -> likely missed!) and another 3 stops away
        return new Response(
          JSON.stringify({
            header: "000",
            data: {
              routeInfo: [
                { staCode: "S1", busInfo: [] },
                { staCode: "S2", busInfo: [{ busPlate: "BUS50B", speed: "20" }] },
                { staCode: "S3", busInfo: [] },
                { staCode: "S4", busInfo: [] },
                { staCode: "C690/2", busInfo: [{ busPlate: "BUS50A", speed: "0" }] },
              ],
            },
          }),
        );
      }
      // Route 25 has a bus 1 stop away (tight) and another 3 stops away (preferred tie-breaker!)
      return new Response(
        JSON.stringify({
          header: "000",
          data: {
            routeInfo: [
              { staCode: "S1", busInfo: [] },
              { staCode: "S2", busInfo: [{ busPlate: "BUS25B", speed: "25" }] },
              { staCode: "S3", busInfo: [] },
              { staCode: "S4", busInfo: [{ busPlate: "BUS25A", speed: "18" }] },
              { staCode: "C690/2", busInfo: [] },
            ],
          },
        }),
      );
    };

    const worker = createWorkerHandler({
      fetchFn,
      nowFn: () => new Date("2026-12-14T00:05:00Z"), // 08:10 Asia/Macau
      sleepFn: async () => {},
    });

    const res = await callTool(worker, env, "commute_briefing", { profile: "to_work" });
    const sc = res.result.structuredContent;
    expect(sc.buses.recommendation.route).toBe("50");
    expect(sc.buses.recommendation.stops_away).toBe(0);
    // Catchable recommendation skips 0-stop and 1-stop buses and breaks the 3-stop tie in favor of preferred route 25!
    expect(sc.buses.catchable_recommendation.route).toBe("25");
    expect(sc.buses.catchable_recommendation.stops_away).toBe(3);
    expect(sc.buses.catchable_recommendation.preferred_route_applied).toBe(true);
    const route50Arrivals = sc.buses.results.find((r: any) => r.route === "50").arrivals;
    expect(route50Arrivals[0].catchable_hint).toBe("likely_missed_from_home");
    expect(route50Arrivals[1].catchable_hint).toBe("catchable");
    expect(sc.summary).toContain("恐趕不及");
    expect(sc.summary).toContain("建議改趕 25 號");
  });

  it("switches to_work to tomorrow preview at >=09:30 or once today's trip is logged and arrived", async () => {
    const kv = createMockKv();
    const env: Env = {
      PERSONAL_API_KEY: API_KEY,
      COMMUTE_KV: kv,
      COMMUTE_PROFILES_JSON: V2_DOC_JSON,
    };

    // Case 1: 09:35 Asia/Macau with NO trip log -> automatically switches to tomorrow preview (no negative countdown)
    const lateMorningWorker = createWorkerHandler({
      fetchFn: buildWeatherAndBusFetch({ morningPrecipMm: 0, offWorkPrecipMm: 0 }),
      nowFn: () => new Date("2026-12-14T01:35:00Z"), // 09:35 Asia/Macau
      sleepFn: async () => {},
    });
    const lateBrief = await callTool(lateMorningWorker, env, "commute_briefing", { profile: "to_work" });
    expect(lateBrief.result.structuredContent.departure_plan.minutes_until_departure).toBeNull();
    expect(lateBrief.result.structuredContent.summary).toContain("明日建議");

    // Case 2: 09:05 Asia/Macau WITH today's to_work trip already logged (arrived 09:00) -> switches to tomorrow preview
    const doneEarlyWorker = createWorkerHandler({
      fetchFn: buildWeatherAndBusFetch({ morningPrecipMm: 0, offWorkPrecipMm: 0 }),
      nowFn: () => new Date("2026-12-14T01:05:00Z"), // 09:05 Asia/Macau
      sleepFn: async () => {},
    });
    await callTool(doneEarlyWorker, env, "log_commute_trip", {
      date: "2026-12-14",
      route: "25",
      rain_level: "none",
      boarded_at: "08:30",
      arrived_at: "09:00",
    });
    const doneBrief = await callTool(doneEarlyWorker, env, "commute_briefing", { profile: "to_work" });
    expect(doneBrief.result.structuredContent.departure_plan.minutes_until_departure).toBeNull();
    expect(doneBrief.result.structuredContent.departure_plan.reasoning).toContain("今日上班通勤已記錄完成");
  });

  it("provides per-route dry/rainy calibration breakdown (by_route) excluding holidays", async () => {
    const kv = createMockKv();
    const env: Env = {
      PERSONAL_API_KEY: API_KEY,
      COMMUTE_KV: kv,
      COMMUTE_PROFILES_JSON: V2_DOC_JSON,
    };
    const worker = createWorkerHandler({
      fetchFn: buildWeatherAndBusFetch({ morningPrecipMm: 0, offWorkPrecipMm: 0 }),
      nowFn: () => new Date("2026-12-20T02:00:00Z"),
      sleepFn: async () => {},
    });

    await callTool(worker, env, "log_commute_trip", {
      date: "2026-12-14",
      route: "25",
      rain_level: "none",
      boarded_at: "08:15",
      arrived_at: "08:45", // 30m
    });
    await callTool(worker, env, "log_commute_trip", {
      date: "2026-12-15",
      route: "50",
      rain_level: "none",
      boarded_at: "08:15",
      arrived_at: "08:41", // 26m
    });
    await callTool(worker, env, "log_commute_trip", {
      date: "2026-12-16",
      route: "25",
      rain_level: "moderate",
      boarded_at: "08:10",
      arrived_at: "08:52", // 42m
    });
    await callTool(worker, env, "log_commute_trip", {
      date: "2026-12-17",
      route: "50",
      rain_level: "none",
      day_type: "school_holiday",
      boarded_at: "08:30",
      arrived_at: "08:38", // 18m holiday (excluded)
    });

    const cal = await callTool(worker, env, "get_commute_calibration_summary", {
      profile_id: "to_work",
    });
    const byRoute = cal.result.structuredContent.by_route;
    expect(byRoute["25"].dry_samples).toBe(1);
    expect(byRoute["25"].dry_median_ride_minutes).toBe(30);
    expect(byRoute["25"].rainy_samples).toBe(1);
    expect(byRoute["25"].rainy_median_ride_minutes).toBe(42);
    expect(byRoute["50"].dry_samples).toBe(1);
    expect(byRoute["50"].dry_median_ride_minutes).toBe(26);
    expect(byRoute["50"].excluded_holiday_samples).toBe(1);
  });

  it("supports all-Macau search_macau_stops and find_direct_routes with SC/EN/alias and circular wraparound", async () => {
    const kv = createMockKv();
    await kv.put(
      KV_NETWORK_INDEX_KEY,
      JSON.stringify({
        version: 1,
        generated_at: "2026-12-14T00:00:00.000Z",
        source: "DSAT",
        route_count: 2,
        route_dir_count: 2,
        stop_count: 5,
        stops: {
          T320: { tc: "氹仔官也街", sc: "氹仔官也街", en: "RUA DO CUNHA" },
          M134: { tc: "新馬路/華僑", sc: "新马路/华侨", en: "ALMEIDA RIBEIRO" },
          "M1/8": { tc: "關閘總站", sc: "关闸总站", en: "BORDER GATE" },
          "T356/1": { tc: "澳門機場", sc: "澳门机场", en: "MACAU AIRPORT" },
          M172: { tc: "亞馬喇前地", sc: "亚马喇前地", en: "PRACA FERREIRA AMARAL" },
        },
        routes: [
          {
            route: "30",
            dir: 0,
            circular: true,
            origin: "關閘總站",
            dest: "關閘總站",
            stops: ["M1/8", "M172", "T320", "M1/8"],
          },
          {
            route: "26",
            dir: 0,
            circular: false,
            origin: "新馬路/華僑",
            dest: "澳門機場",
            stops: ["M134", "M172", "T320", "T356/1"],
          },
        ],
      }),
    );

    const env: Env = { PERSONAL_API_KEY: API_KEY, COMMUTE_KV: kv };
    const worker = createWorkerHandler({ fetchFn: buildWeatherAndBusFetch({ morningPrecipMm: 0, offWorkPrecipMm: 0 }) });

    // Simplified Chinese search
    const scSearch = await callTool(worker, env, "search_macau_stops", { query: "澳门机场" });
    expect(scSearch.result.isError).toBe(false);
    expect(scSearch.result.structuredContent.matches[0].stop_code).toBe("T356/1");
    expect(scSearch.result.structuredContent.matches[0].served_by[0].route).toBe("26");

    // Landmark alias search ("大三巴" -> 新馬路)
    const aliasSearch = await callTool(worker, env, "search_macau_stops", { query: "大三巴" });
    expect(aliasSearch.result.isError).toBe(false);
    expect(aliasSearch.result.structuredContent.matches[0].stop_code).toBe("M134");
    expect(aliasSearch.result.structuredContent.notes[0]).toContain("大三巴");

    // Direct route from 大三巴 (alias -> M134) to 澳门机场 (SC -> T356/1)
    const direct1 = await callTool(worker, env, "find_direct_routes", {
      origin_query: "大三巴",
      destination_query: "澳门机场",
    });
    expect(direct1.result.isError).toBe(false);
    expect(direct1.result.structuredContent.direct_routes[0]).toMatchObject({
      route: "26",
      board_stop: "M134",
      alight_stop: "T356/1",
      stops_between: 3,
    });

    // Circular wraparound: T320 -> M172 wraps around terminal M1/8 (2 stops: T320 -> M1/8 -> M172)
    const circularWrap = await callTool(worker, env, "find_direct_routes", {
      origin_query: "官也街",
      destination_query: "亚马喇",
    });
    expect(circularWrap.result.isError).toBe(false);
    expect(circularWrap.result.structuredContent.direct_routes[0]).toMatchObject({
      route: "30",
      board_stop: "T320",
      alight_stop: "M172",
      stops_between: 2,
      wrapped_circular: true,
    });
  });

  it("generalizes gym/home wording after moving home, isolates inactive-route logs, and supports clear_all_for_profile", async () => {
    const kv = createMockKv();
    const movedHomeProfiles = JSON.stringify({
      version: 2,
      profiles: [
        {
          id: "to_work",
          label: "新家出門上班",
          target_arrival_time: "09:00",
          walk_minutes_to_stop: 4,
          dry_departure_time: "08:25",
          options: [{ route: "101X", board_stop: "M800/4", preferred: true }],
        },
        {
          id: "to_gym",
          label: "下班去新健身房",
          requires_gym_gear: true,
          options: [{ route: "10", board_stop: "M172/2", preferred: true }],
        },
        {
          id: "to_home",
          label: "回新家",
          options: [{ route: "MT4", board_stop: "M172/14", board_stop_name: "亞馬喇前地" }],
        },
      ],
    });
    const env: Env = {
      PERSONAL_API_KEY: API_KEY,
      COMMUTE_KV: kv,
      COMMUTE_PROFILES_JSON: movedHomeProfiles,
    };
    const worker = createWorkerHandler({
      fetchFn: buildWeatherAndBusFetch({ morningPrecipMm: 0, offWorkPrecipMm: 5.0 }),
      nowFn: () => new Date("2026-12-14T09:30:00Z"), // 17:30 Asia/Macau
      sleepFn: async () => {},
    });

    // Old home route 25 log should be excluded from to_work calibration since to_work now uses 101X
    await callTool(worker, env, "log_commute_trip", {
      date: "2026-12-10",
      route: "25",
      rain_level: "none",
      boarded_at: "08:30",
      arrived_at: "09:00",
    });
    const cal = await callTool(worker, env, "get_commute_calibration_summary", {
      profile_id: "to_work",
    });
    expect(cal.result.structuredContent.dry_stats.sample_count).toBe(0);
    expect(cal.result.structuredContent.dry_stats.excluded_inactive_route_samples).toBe(1);

    // One-shot clear_all_for_profile wipes old logs cleanly
    const cleared = await callTool(worker, env, "delete_commute_trip", {
      profile_id: "to_work",
      clear_all_for_profile: true,
    });
    expect(cleared.result.isError).toBe(false);
    expect(cleared.result.structuredContent.cleared_all).toBe(true);
    expect(cleared.result.structuredContent.deleted_count).toBe(1);

    // Rainy gym briefing dynamically names MT4 / M172/14 from the active to_home profile
    await callTool(worker, env, "set_gym_gear_state", { location: "office" });
    const gymBrief = await callTool(worker, env, "commute_briefing", { profile: "to_gym" });
    const reasoning: string = gymBrief.result.structuredContent.gym_advice.reasoning;
    expect(reasoning).toContain("MT4");
    expect(reasoning).toContain("M172/14");
    expect(reasoning).not.toContain("H3");
    expect(reasoning).not.toContain("M172/6");
  });

  it("plans 1-transfer free-transfer routes across same-hub bays with pruned parallel live DSAT checks", async () => {
    const kv = createMockKv();
    await kv.put(
      KV_NETWORK_INDEX_KEY,
      JSON.stringify({
        version: 1,
        generated_at: "2026-12-14T00:00:00.000Z",
        source: "DSAT",
        route_count: 3,
        route_dir_count: 3,
        stop_count: 6,
        stops: {
          M134: { tc: "新馬路/華僑", sc: "新马路/华侨" },
          "M172/5": { tc: "亞馬喇前地", sc: "亚马喇前地", lane: "A車道" },
          "M172/14": { tc: "亞馬喇前地", sc: "亚马喇前地", lane: "G車道" },
          T301: { tc: "氹仔電訊" },
          "T356/1": { tc: "澳門機場", sc: "澳门机场" },
          M100: { tc: "中轉前站" },
        },
        routes: [
          {
            route: "3",
            dir: 0,
            circular: false,
            origin: "關閘",
            dest: "外港碼頭",
            stops: ["M100", "M134", "M172/5"],
          },
          {
            route: "MT1",
            dir: 0,
            circular: false,
            origin: "城市日前地",
            dest: "澳門機場",
            stops: ["M172/14", "T301", "T356/1"],
          },
          {
            route: "N2",
            dir: 0,
            circular: false,
            origin: "新馬路",
            dest: "澳門機場",
            stops: ["M134", "M172/5", "T356/1"],
          },
        ],
      }),
    );

    const mockFetch: FetchLike = async (input) => {
      const url = String(input);
      if (url.includes("routeName=3")) {
        if (url.includes("getRouteData.html")) {
          return new Response(
            JSON.stringify({
              header: "000",
              data: {
                routeInfo: [
                  { staCode: "M100", staName: "中轉前站" },
                  { staCode: "M134", staName: "新馬路/華僑" },
                  { staCode: "M172/5", staName: "亞馬喇前地" },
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
                { staCode: "M100", busInfo: [{ busPlate: "BUS03", speed: "22" }] },
                { staCode: "M134", busInfo: [] },
                { staCode: "M172/5", busInfo: [] },
              ],
            },
          }),
        );
      }
      if (url.includes("routeName=MT1")) {
        if (url.includes("getRouteData.html")) {
          return new Response(
            JSON.stringify({
              header: "000",
              data: {
                routeInfo: [
                  { staCode: "M172/14", staName: "亞馬喇前地" },
                  { staCode: "T301", staName: "氹仔電訊" },
                  { staCode: "T356/1", staName: "澳門機場" },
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
                { staCode: "M172/14", busInfo: [{ busPlate: "MT1A", speed: "20" }] },
                { staCode: "T301", busInfo: [{ busPlate: "MT1B", speed: "30" }] },
                { staCode: "T356/1", busInfo: [] },
              ],
            },
          }),
        );
      }
      // Night route N2 has 0 live buses during daytime
      return new Response(
        JSON.stringify({
          header: "000",
          data: {
            routeInfo: [
              { staCode: "M134", staName: "新馬路/華僑", busInfo: [] },
              { staCode: "M172/5", staName: "亞馬喇前地", busInfo: [] },
              { staCode: "T356/1", staName: "澳門機場", busInfo: [] },
            ],
          },
        }),
      );
    };

    const env: Env = { PERSONAL_API_KEY: API_KEY, COMMUTE_KV: kv };
    const worker = createWorkerHandler({
      fetchFn: mockFetch,
      nowFn: () => new Date("2026-12-14T03:00:00Z"), // 11:00 Asia/Macau (daytime!)
      sleepFn: async () => {},
    });

    const res = await callTool(worker, env, "find_direct_routes", {
      origin_query: "新马路",
      destination_query: "澳门机场",
    });
    expect(res.result.isError).toBe(false);
    const sc = res.result.structuredContent;
    expect(sc.live_checked_routes).toBeLessThanOrEqual(6);
    expect(sc.transfer_routes).toHaveLength(1);
    expect(sc.transfer_routes[0]).toMatchObject({
      transfer_hub_base: "M172",
      same_stop_platform: false,
      total_stops: 3,
      free_transfer_eligible: true,
    });
    expect(sc.transfer_routes[0].leg1).toMatchObject({
      route: "3",
      board_stop: "M134",
      alight_stop: "M172/5",
      live_next_stops_away: 1,
    });
    // Leg 2 reports live_bus_count & live_active ONLY (never misleading stops_away)
    expect(sc.transfer_routes[0].leg2.live_bus_count).toBe(2);
    expect(sc.transfer_routes[0].leg2.live_active).toBe(true);
    expect(sc.transfer_routes[0].leg2.live_next_stops_away).toBeUndefined();
    expect(sc.live_summary).toContain("免費轉乘");
    expect(sc.notes.some((n: string) => n.includes("45 分鐘"))).toBe(true);
  });

  it("uses GPS coordinates to find walkable direct stops (51A->T406), prune absurd loops & V-detours, and suggest Macau LRT", async () => {
    const kv = createMockKv();
    // Build realistic 25-stop circular route 26 (where wrapping takes 21 stops -> MUST be rejected!)
    const dummyLoopStops: Record<string, any> = {
      "C690/1": { tc: "蝴蝶谷大馬路總站", lat: 22.12984, lng: 113.56282 },
      "T406": { tc: "機場圓形地/偉龍", lat: 22.15498, lng: 113.56781 },
      "T356/1": { tc: "澳門機場", lat: 22.15766, lng: 113.57388 },
      "M1/17": { tc: "關閘總站", lat: 22.2155, lng: 113.5490 }, // Far north V-detour!
      "M172/3": { tc: "亞馬喇前地", lat: 22.19177, lng: 113.54751 },
      "T394": { tc: "新城大馬路/威尼斯人", lat: 22.1482, lng: 113.5608 },
    };
    const r26Stops = ["M1/17", "T356/1", "C690/1"];
    for (let i = 1; i <= 20; i++) {
      const code = `X${i}`;
      dummyLoopStops[code] = { tc: `中段${i}`, lat: 22.18, lng: 113.55 };
      r26Stops.push(code);
    }
    r26Stops.push("M1/17"); // C690/1 (idx 2) -> T356/1 (idx 1) wraps 22 stops -> rejected!

    await kv.put(
      KV_NETWORK_INDEX_KEY,
      JSON.stringify({
        version: 2,
        generated_at: "2026-12-14T00:00:00.000Z",
        source: "DSAT+GPS",
        route_count: 4,
        route_dir_count: 4,
        stop_count: Object.keys(dummyLoopStops).length,
        stops: dummyLoopStops,
        routes: [
          {
            route: "51A",
            dir: 1,
            circular: false,
            origin: "蝴蝶谷",
            dest: "海擎天",
            stops: ["C690/1", "T406", "M1/17"],
          },
          {
            route: "26",
            dir: 0,
            circular: true,
            origin: "關閘總站",
            dest: "關閘總站",
            stops: r26Stops,
          },
          {
            route: "10",
            dir: 0,
            circular: false,
            origin: "亞馬喇前地",
            dest: "關閘總站",
            stops: ["M172/3", "M1/17"],
          },
          {
            route: "51A",
            dir: 0,
            circular: false,
            origin: "海擎天",
            dest: "蝴蝶谷",
            stops: ["M1/17", "T394"],
          },
        ],
      }),
    );

    const env: Env = { PERSONAL_API_KEY: API_KEY, COMMUTE_KV: kv };
    const worker = createWorkerHandler({
      fetchFn: buildWeatherAndBusFetch({ morningPrecipMm: 0, offWorkPrecipMm: 0 }),
      nowFn: () => new Date("2026-12-14T03:00:00Z"),
      sleepFn: async () => {},
    });

    // 1. 蝴蝶谷 -> 澳門機場: finds 51A to walkable T406 (693m), rejects 22-stop wrapped 26, AND includes Macau LRT!
    const airport = await callTool(worker, env, "find_direct_routes", {
      origin_query: "蝴蝶谷",
      destination_query: "澳門機場",
      include_live: false,
    });
    expect(airport.result.isError).toBe(false);
    const sc = airport.result.structuredContent;
    expect(sc.direct_routes.map((r: any) => r.route)).toContain("51A");
    expect(sc.direct_routes.map((r: any) => r.route)).not.toContain("26");
    const r51a = sc.direct_routes.find((r: any) => r.route === "51A");
    expect(r51a.alight_stop).toBe("T406");
    expect(r51a.dest_walk_m).toBeGreaterThan(600);
    expect(r51a.walk_note).toContain("步行");
    expect(sc.lrt_option).toMatchObject({
      board_station: "石排灣站",
      alight_station: "機場站",
      stops_count: 5,
      transfer_stations: ["協和醫院站"],
    });

    // 2. 亞馬喇前地 -> 威尼斯人: V-shaped backtracking detour via 關閘總站 (M1/17) is pruned!
    const venetian = await callTool(worker, env, "find_direct_routes", {
      origin_query: "亞馬喇前地",
      destination_query: "威尼斯人",
      include_live: false,
    });
    expect(venetian.result.isError).toBe(false);
    expect(
      venetian.result.structuredContent.transfer_routes.some(
        (t: any) => t.transfer_hub_base === "M1",
      ),
    ).toBe(false);
  });

  it("validates unknown routes like 25A -> 25AX and scans multiple nearby stops concurrently in quick_depart_from", async () => {
    const kv = createMockKv();
    const routesList = [
      { route: "50", dir: 0, circular: true, origin: "亞馬喇", dest: "亞馬喇", stops: ["T300", "T372", "C690/5", "C690/2"] },
      { route: "25", dir: 0, circular: true, origin: "關閘", dest: "關閘", stops: ["T300", "T355/1", "C690/5", "C690/2"] },
      { route: "26A", dir: 1, circular: false, origin: "筷子基", dest: "黑沙", stops: ["T300", "T355/1", "C690/5"] },
      { route: "25AX", dir: 0, circular: true, origin: "關閘", dest: "關閘", stops: ["T300", "C690/2"] },
      { route: "25B", dir: 0, circular: true, origin: "關閘", dest: "關閘", stops: ["T300", "C690/2"] },
    ];
    // Add dummy routes so index size >= 20 triggers strict route-existence check
    for (let i = 1; i <= 20; i++) {
      routesList.push({
        route: String(i),
        dir: 0,
        circular: false,
        origin: "A",
        dest: "B",
        stops: ["T300", "T372"],
      });
    }

    await kv.put(
      KV_NETWORK_INDEX_KEY,
      JSON.stringify({
        version: 2,
        generated_at: "2026-12-16T00:00:00.000Z",
        source: "DSAT+GPS",
        route_count: routesList.length,
        route_dir_count: routesList.length,
        stop_count: 5,
        stops: {
          T300: { tc: "前一站", lat: 22.145, lng: 113.560 },
          T372: { tc: "蓮花路/新濠影匯", lat: 22.1412, lng: 113.5604 },
          "T355/1": { tc: "蓮花路停車場", lat: 22.1404, lng: 113.5608 },
          "C690/5": { tc: "蝴蝶谷總站南區", lat: 22.1297, lng: 113.5629 },
          "C690/2": { tc: "蝴蝶谷大馬路總站", lat: 22.1298, lng: 113.5628 },
        },
        routes: routesList,
      }),
    );

    const requestedUrls: string[] = [];
    const mockFetch: FetchLike = async (input) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.includes("routeName=26A")) {
        return new Response(
          JSON.stringify({
            header: "000",
            data: {
              routeInfo: [
                { staCode: "T300", busInfo: [{ busPlate: "BUS26A", speed: "25" }] },
                { staCode: "T355/1", busInfo: [] },
                { staCode: "C690/5", busInfo: [] },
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
                { staCode: "T300", busInfo: [] },
                { staCode: "T372", busInfo: [{ busPlate: "BUS50", speed: "15" }] },
                { staCode: "C690/5", busInfo: [] },
                { staCode: "C690/2", busInfo: [] },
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
              { staCode: "T300", busInfo: [{ busPlate: "BUS25", speed: "18" }] },
              { staCode: "T355/1", busInfo: [] },
              { staCode: "C690/5", busInfo: [] },
              { staCode: "C690/2", busInfo: [] },
            ],
          },
        }),
      );
    };

    const env: Env = {
      PERSONAL_API_KEY: API_KEY,
      COMMUTE_KV: kv,
      COMMUTE_PROFILES_JSON: V2_DOC_JSON,
    };
    const worker = createWorkerHandler({
      fetchFn: mockFetch,
      nowFn: () => new Date("2026-12-16T02:00:00Z"), // 10:00 Asia/Macau
      sleepFn: async () => {},
    });

    // 1. Unknown route "25A" is rejected immediately with "25AX" suggestion!
    const badRoute = await callTool(worker, env, "get_bus_arrivals", {
      route: "25A",
      stop_code: "C690/2",
    });
    expect(badRoute.result.isError).toBe(true);
    expect(badRoute.result.content[0].text).toContain("25AX");
    expect(badRoute.result.content[0].text).toContain("無路線「25A」");

    // 2. quick_depart_from("新濠影匯", "home") scans BOTH T372 (0m) and T355/1 (100m) using realtime-only fast path!
    const quick = await callTool(worker, env, "quick_depart_from", {
      origin_query: "新濠影匯",
      destination: "home",
    });
    expect(quick.result.isError).toBe(false);
    const sc = quick.result.structuredContent;
    expect(sc.fastest_buses.map((b: any) => b.route)).toEqual(expect.arrayContaining(["50", "26A", "25"]));
    expect(sc.by_stop.map((g: any) => g.stop_code)).toEqual(["T372", "T355/1"]);
    expect(sc.lrt_option?.board_station).toBe("蓮花站");
    expect(sc.lrt_option?.alight_station).toBe("石排灣站");
    // Fast path MUST NOT hit static getRouteData.html!
    expect(requestedUrls.some((u) => u.includes("getRouteData.html"))).toBe(false);

    // 3. Symmetrical origin resolution: quick_depart_from("家", "新濠影匯") and find_direct_routes multi-exit by_stop!
    const fromHome = await callTool(worker, env, "quick_depart_from", {
      origin_query: "家",
      destination: "新濠影匯",
    });
    expect(fromHome.result.isError).toBe(false);
    expect(fromHome.result.structuredContent.quick_summary).toContain("家（");

    // 4. find_direct_routes (already whitelisted in Muse!) returns multi-exit by_stop with ZERO extra DSAT fetches!
    const multiExit = await callTool(worker, env, "find_direct_routes", {
      origin_query: "新濠影匯",
      destination_query: "home",
    });
    expect(multiExit.result.isError).toBe(false);
    expect(multiExit.result.structuredContent.by_stop.map((g: any) => g.stop_code)).toEqual([
      "T372",
      "T355/1",
    ]);
    expect(multiExit.result.structuredContent.live_summary).toContain("by_stop");
  });
});
