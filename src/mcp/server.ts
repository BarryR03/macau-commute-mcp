import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import { compareBusArrivals, getBusArrivals, getRouteStops } from "../domain/arrivals.js";
import { buildCommuteBriefing } from "../domain/briefing.js";
import { deleteCommuteTrip, getCalibrationSummary, logCommuteTrip } from "../domain/calibration.js";
import { getGymGearState, setGymGearState } from "../domain/gym.js";
import {
  findDirectRoutes,
  quickDepartFrom,
  searchMacauStops,
  validateRouteAgainstIndex,
} from "../domain/network.js";
import {
  deleteCommuteProfile,
  loadCommuteProfilesAsync,
  resolveCommuteProfileAsync,
  saveCommuteProfile,
} from "../domain/profiles.js";
import { findStopsOnRoutes } from "../domain/search.js";
import type { DsatProvider } from "../providers/dsat.js";
import type { SmgWeatherProvider } from "../providers/smg.js";
import type { CommuteRouteOption, Env } from "../types.js";
import { normalizeLanguage } from "../utils/validate.js";

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;

const LANGUAGE_SCHEMA = z.enum(["zh-tw", "zh-cn", "en", "pt"]).optional();
const DIRECTION_SCHEMA = z.union([z.literal(0), z.literal(1)]).optional();

const ROUTE_OPTION_SCHEMA = z.object({
  route: z.string().describe("Macau bus route number, e.g. 25, 3, 26A, 33, MT4."),
  board_stop: z.string().describe("Exact boarding DSAT stop code, e.g. M1/13 or M172/5."),
  alight_stop: z.string().optional().describe("Optional alighting DSAT stop code, e.g. M134."),
  direction: DIRECTION_SCHEMA.describe("Optional route direction (0 or 1)."),
  walk_after_minutes: z.number().int().min(0).max(60).optional().describe("Walk minutes after alighting."),
  transfer: z.string().max(80).optional().describe("Optional transfer note, e.g. 轉乘一站."),
  preferred: z.boolean().optional().describe("True if preferred when stops_away is tied."),
});

function toToolSuccess<T extends Record<string, unknown>>(data: T) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(data),
      },
    ],
    structuredContent: data,
    isError: false,
  };
}

function toToolError(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    content: [
      {
        type: "text" as const,
        text: message,
      },
    ],
    isError: true,
  };
}

export interface McpDependencies {
  dsat: DsatProvider;
  smg: SmgWeatherProvider;
  env: Env;
  grantedScopes?: ReadonlySet<string>;
  nowFn?: () => Date;
}

function assertWriteScope(scopes?: ReadonlySet<string>): void {
  if (!scopes) return;
  if (!scopes.has("mcp:write") && !scopes.has("mcp")) {
    throw new Error(
      "Insufficient OAuth scope: this connection was authorized as read-only (mcp:read). Re-authorize with read_write scope to modify state.",
    );
  }
}

export function createMacauCommuteMcpServer(deps: McpDependencies): McpServer {
  const { dsat, smg, env, grantedScopes, nowFn } = deps;
  const defaultLanguage = normalizeLanguage(env.DEFAULT_LANGUAGE ?? "zh-tw");

  const server = new McpServer(
    {
      name: "macau-commute-mcp",
      version: "2.6.1",
    },
    {
      instructions:
        "Personal Macau commute assistant v2.6. CRITICAL RULES: (1) For ANY point-to-point trip right now — e.g. '官也街回家', '我在家想去大三巴', '官也街去關閘' — ALWAYS call `find_direct_routes` FIRST in ONE single call! BOTH `origin_query` AND `destination_query` accept 'home'/'家', 'work'/'公司', 'gym'/'健身房', or any Macau place. In ONE parallel wave (up to 12 routes), it scans ALL nearby walkable exits (<=350m) and returns `by_stop` (showing every nearby stop/exit with live buses), `direct_routes`, 1-transfer free-transfer options if needed, and Macau LRT (`lrt_option`). NEVER manually guess 1-2 routes via get_bus_arrivals when `find_direct_routes` can answer all exits in one call! (2) Present ALL approaching routes grouped cleanly by exit/stop from `by_stop` (and mention `lrt_option` if present) in ONE concise reply — never cherry-pick only 1 stop or 1-2 routes. (3) NEVER alter Macau route suffixes (keep 25AX, 25B, 51A, 5X, H3, MT4 exact; 25A does NOT exist). (4) Use `commute_briefing` for daily saved-profile briefings (ask the user if `needs_user_decision` is true). Never invent minute ETAs.",
    },
  );

  server.registerTool(
    "commute_briefing",
    {
      title: "Get full personal Macau commute briefing",
      description:
        "Decision-aware commute briefing combining live approaching buses across all route options in a saved profile (e.g. to_work, to_gym, to_home), morning/off-work rain levels, recommended departure time, and gym gear advice. If needs_user_decision is true, present decision_prompts to the user and ask for their choice.",
      inputSchema: {
        profile: z
          .string()
          .min(1)
          .max(32)
          .default("to_work")
          .describe("Saved commute profile ID, e.g. to_work, to_gym, to_home."),
        language: LANGUAGE_SCHEMA.describe("Language for stop names and weather (default zh-tw)."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ profile, language }) => {
      try {
        const result = await buildCommuteBriefing(
          dsat,
          smg,
          env,
          { profile, language: language ?? defaultLanguage },
          nowFn,
        );
        return toToolSuccess(result as unknown as Record<string, unknown>);
      } catch (err) {
        return toToolError(err);
      }
    },
  );

  server.registerTool(
    "list_commute_profiles",
    {
      title: "List personal commute profiles",
      description:
        "List saved Profile v2 commute journeys from Cloud KV (including options, boarding/alighting stops, target arrival times, and using_defaults flag).",
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const loaded = await loadCommuteProfilesAsync(env);
      return toToolSuccess({
        using_defaults: loaded.usingDefaults,
        storage: loaded.storage,
        kv_available: loaded.kvAvailable,
        profiles: Object.values(loaded.profiles),
        ...(loaded.configError ? { config_warning: loaded.configError } : {}),
      });
    },
  );

  server.registerTool(
    "save_commute_profile",
    {
      title: "Save or update a personal commute profile (v1 or v2)",
      description:
        "Create or update a personal commute profile in Cloud KV. Supports full Profile v2 `options` (per-route board_stop, alight_stop, walk_after_minutes, transfer, preferred) as well as simple `stop_code` + `routes`. Requires mcp:write scope.",
      inputSchema: {
        id: z
          .string()
          .min(1)
          .max(32)
          .describe("Profile ID, e.g. to_work, to_gym, to_home, to_border."),
        label: z.string().min(1).max(60).describe("Display label, e.g. 出門上班."),
        target_arrival_time: z
          .string()
          .optional()
          .describe("Optional target arrival time in HH:MM, e.g. 09:00."),
        walk_minutes_to_stop: z
          .number()
          .int()
          .min(0)
          .max(60)
          .optional()
          .describe("Walk minutes to boarding stop, e.g. 5."),
        rainy_departure_time: z
          .string()
          .optional()
          .describe("Baseline departure time on rainy days in HH:MM, e.g. 08:10."),
        dry_departure_time: z
          .string()
          .optional()
          .describe("Baseline departure time on dry days in HH:MM, e.g. 08:20."),
        requires_gym_gear: z
          .boolean()
          .optional()
          .describe("True if this journey requires gym gear (e.g. to_gym)."),
        options: z
          .array(ROUTE_OPTION_SCHEMA)
          .min(1)
          .max(8)
          .optional()
          .describe("Profile v2 route options array (preferred over legacy stop_code + routes)."),
        stop_code: z
          .string()
          .optional()
          .describe("Legacy v1 single boarding DSAT stop code (if options is omitted)."),
        routes: z
          .array(z.string())
          .min(1)
          .max(8)
          .optional()
          .describe("Legacy v1 route numbers (if options is omitted)."),
        direction: DIRECTION_SCHEMA.describe("Default route direction (0 or 1)."),
        preferred_route: z.string().optional().describe("Optional preferred route on tie."),
        notes: z.string().max(200).optional().describe("Optional short note."),
        language: LANGUAGE_SCHEMA,
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        assertWriteScope(grantedScopes);
        const result = await saveCommuteProfile(
          env,
          dsat,
          {
            ...args,
            options: args.options as CommuteRouteOption[] | undefined,
            language: args.language ?? defaultLanguage,
          },
          nowFn,
        );
        return toToolSuccess(result as unknown as Record<string, unknown>);
      } catch (err) {
        return toToolError(err);
      }
    },
  );

  server.registerTool(
    "delete_commute_profile",
    {
      title: "Delete a saved personal commute profile",
      description: "Delete a saved personal commute profile from Cloud KV. Requires mcp:write scope.",
      inputSchema: {
        id: z.string().min(1).max(32).describe("Profile ID to delete."),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      try {
        assertWriteScope(grantedScopes);
        const result = await deleteCommuteProfile(env, id);
        return toToolSuccess(result as unknown as Record<string, unknown>);
      } catch (err) {
        return toToolError(err);
      }
    },
  );

  server.registerTool(
    "get_gym_gear_state",
    {
      title: "Get current gym gear location state",
      description:
        "Read where gym clothes/gear are currently stored (home, carried, office, or unknown) and whether the status is stale (>24h old).",
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const state = await getGymGearState(env, nowFn);
      return toToolSuccess(state as unknown as Record<string, unknown>);
    },
  );

  server.registerTool(
    "set_gym_gear_state",
    {
      title: "Update gym gear location state",
      description:
        "Record where the user's gym gear currently is: home (存放於家中), carried (已攜帶出門), or office (存放於公司). Requires mcp:write scope.",
      inputSchema: {
        location: z
          .enum(["home", "carried", "office", "unknown"])
          .describe("Current gym gear location: home, carried, office, or unknown."),
        notes: z.string().max(160).optional().describe("Optional short note."),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ location, notes }) => {
      try {
        assertWriteScope(grantedScopes);
        const state = await setGymGearState(env, { location, notes }, nowFn);
        return toToolSuccess(state as unknown as Record<string, unknown>);
      } catch (err) {
        return toToolError(err);
      }
    },
  );

  server.registerTool(
    "log_commute_trip",
    {
      title: "Log an actual commute trip for departure time calibration",
      description:
        "Record an actual commute trip (date, route taken, rain level, boarding time HH:MM, arrival time HH:MM) in Cloud KV (90-day retention) to calibrate rainy vs dry departure times. Requires mcp:write scope.",
      inputSchema: {
        profile_id: z.string().default("to_work").describe("Profile ID, default to_work."),
        date: z.string().optional().describe("Date in YYYY-MM-DD (defaults to today in Asia/Macau)."),
        route: z.string().describe("Bus route taken, e.g. 25 or 50."),
        rain_level: z
          .enum(["none", "light", "moderate", "heavy"])
          .describe("Observed rain level during commute: none, light, moderate, or heavy."),
        day_type: z
          .enum(["normal", "school_holiday", "public_holiday_eve"])
          .optional()
          .describe(
            "Optional special day marker (default normal). Holiday samples are stored but excluded from normal workday P80 calibration.",
          ),
        departed_home_at: z
          .string()
          .optional()
          .describe("Optional home departure time in HH:MM, e.g. 08:12."),
        boarded_at: z.string().describe("Actual bus boarding time in HH:MM, e.g. 08:18."),
        arrived_at: z.string().describe("Actual destination arrival time in HH:MM, e.g. 08:49."),
        notes: z.string().max(200).optional().describe("Optional traffic or weather note."),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        assertWriteScope(grantedScopes);
        const logged = await logCommuteTrip(env, args, nowFn);
        return toToolSuccess(logged as unknown as Record<string, unknown>);
      } catch (err) {
        return toToolError(err);
      }
    },
  );

  server.registerTool(
    "delete_commute_trip",
    {
      title: "Delete recorded commute trip log(s)",
      description:
        "Delete one erroneous commute trip log by date (YYYY-MM-DD) and profile_id, or clear all logs for a profile (clear_all_for_profile=true, useful when moving home). Requires mcp:write scope.",
      inputSchema: {
        date: z
          .string()
          .optional()
          .describe("Date of the trip log to delete in YYYY-MM-DD (required unless clear_all_for_profile=true)."),
        profile_id: z.string().default("to_work").describe("Profile ID, default to_work."),
        clear_all_for_profile: z
          .boolean()
          .default(false)
          .describe("Set true to reset all trip logs for this profile_id (e.g. after moving home)."),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        assertWriteScope(grantedScopes);
        const deleted = await deleteCommuteTrip(env, args, nowFn);
        return toToolSuccess(deleted as unknown as Record<string, unknown>);
      } catch (err) {
        return toToolError(err);
      }
    },
  );

  server.registerTool(
    "get_commute_calibration_summary",
    {
      title: "Get commute duration statistics and calibrated departure times",
      description:
        "Summarize recorded commute trips split strictly into dry vs rainy buckets (median, min-max range, and 80th percentile P80 once >=8 samples are collected).",
      inputSchema: {
        profile_id: z.string().default("to_work").describe("Profile ID to summarize, default to_work."),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ profile_id }) => {
      try {
        let profile = null;
        try {
          const resolved = await resolveCommuteProfileAsync(env, profile_id);
          profile = resolved.profile;
        } catch {
          // Summarize logs even if profile ID is custom
        }
        const summary = await getCalibrationSummary(env, profile, profile_id, nowFn);
        return toToolSuccess(summary as unknown as Record<string, unknown>);
      } catch (err) {
        return toToolError(err);
      }
    },
  );

  server.registerTool(
    "quick_depart_from",
    {
      title: "Multi-stop concurrent live scan for ANY A->B trip (supports home/家/work/公司 on both ends)",
      description:
        "BEST tool for ANY live departure query — e.g. '我在家想去大三巴' (origin_query='home', destination='大三巴') OR '官也街回家' (origin_query='官也街', destination='home'). Dynamically resolves 'home'/'家'/'work'/'公司'/'gym'/'健身房' on BOTH origin and destination from saved KV profiles, scans ALL walkable nearby stops (<=350m), probes up to 12 direct routes concurrently in ONE call, and returns ALL approaching buses grouped by nearby stop + Macau LRT.",
      inputSchema: {
        origin_query: z
          .string()
          .min(1)
          .max(60)
          .describe("Origin: 'home'/'家', 'work'/'公司', 'gym'/'健身房', or any Macau place/stop name (e.g. 官也街, 大三巴, 亞馬喇前地)."),
        destination: z
          .string()
          .min(1)
          .max(60)
          .default("home")
          .describe("Destination: 'home'/'家' (default), 'work'/'公司', 'gym'/'健身房', or any Macau place/stop name."),
        max_walk_m: z
          .number()
          .int()
          .min(100)
          .max(600)
          .default(350)
          .describe("Max walking radius in meters around origin to scan nearby bus stops (default 350m)."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ origin_query, destination, max_walk_m }) => {
      try {
        const result = await quickDepartFrom(
          env,
          dsat,
          { origin_query, destination, max_walk_m },
          nowFn,
        );
        return toToolSuccess(result as unknown as Record<string, unknown>);
      } catch (err) {
        return toToolError(err);
      }
    },
  );

  server.registerTool(
    "search_macau_stops",
    {
      title: "Search all Macau bus stops without needing route numbers",
      description:
        "Search across ALL ~600 DSAT bus stops in Macau by Traditional Chinese, Simplified Chinese, English, landmark alias (e.g. 大三巴, 拱北, 官也街, 關閘, 澳門機場), or stop code without needing to guess route numbers. Returns exact stop codes and all routes serving each stop.",
      inputSchema: {
        query: z
          .string()
          .min(1)
          .max(60)
          .describe("Stop name, landmark, or stop code (TC/SC/EN), e.g. 官也街, 大三巴, 关闸, Airport, M172."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(25)
          .default(10)
          .describe("Max matching stops to return (default 10, max 25)."),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ query, limit }) => {
      try {
        const result = await searchMacauStops(env, { query, limit }, nowFn);
        return toToolSuccess(result as unknown as Record<string, unknown>);
      } catch (err) {
        return toToolError(err);
      }
    },
  );

  server.registerTool(
    "find_direct_routes",
    {
      title: "Multi-exit parallel live bus & Macau LRT router (PRIMARY tool for ALL A->B & go-home trips)",
      description:
        "PRIMARY ALL-IN-ONE tool for ANY trip or departure in Macau (e.g. '官也街回家', '在家去大三巴', '官也街去關閘'). Accepts 'home'/'家', 'work'/'公司', 'gym'/'健身房', or any Macau landmark/stop on BOTH ends. In ONE fast parallel call (<=12 realtime probes), scans ALL walkable exits within 350m, returns `by_stop` grouped by exit, `direct_routes`, 1-transfer Macau Pass/MPay FREE transfer options, and Macau LRT (`lrt_option`).",
      inputSchema: {
        origin_query: z
          .string()
          .min(1)
          .max(60)
          .describe("Origin: 'home'/'家', 'work'/'公司', 'gym'/'健身房', or any Macau place/stop (e.g. 官也街, 大三巴, 亞馬喇前地, M1/13)."),
        destination_query: z
          .string()
          .min(1)
          .max(60)
          .default("home")
          .describe("Destination: 'home'/'家' (default), 'work'/'公司', 'gym'/'健身房', or any Macau place/stop (e.g. 關閘, 澳門機場, 威尼斯人)."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(20)
          .default(10)
          .describe("Max direct routes to return (default 10, max 20)."),
        include_transfers: z
          .boolean()
          .default(true)
          .describe("Include top 1-transfer free-transfer options when direct options are sparse (default true)."),
        include_live: z
          .boolean()
          .default(true)
          .describe("Include fast parallel live DSAT bus positions across all nearby exits (default true)."),
        language: LANGUAGE_SCHEMA,
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ origin_query, destination_query, limit, include_transfers, include_live, language }) => {
      try {
        const result = await findDirectRoutes(
          env,
          {
            origin_query,
            destination_query,
            limit,
            include_transfers,
            include_live,
            language: language ?? defaultLanguage,
          },
          nowFn,
          dsat,
        );
        return toToolSuccess(result as unknown as Record<string, unknown>);
      } catch (err) {
        return toToolError(err);
      }
    },
  );

  server.registerTool(
    "find_stop_on_routes",
    {
      title: "Find DSAT stop codes by stop name across routes",
      description:
        "Search 1 to 8 Macau bus routes (both directions) by Chinese/English/Portuguese stop name or partial code to find exact DSAT stop codes, platform suffixes, suspension status, and travel directions.",
      inputSchema: {
        query: z.string().min(1).max(40).describe("Stop name keyword or partial code, e.g. 新馬路, 亞馬喇前地."),
        routes: z.array(z.string()).min(1).max(8).describe('1 to 8 Macau bus routes, e.g. ["25", "3"].'),
        language: LANGUAGE_SCHEMA,
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ query, routes, language }) => {
      try {
        for (const r of routes) {
          const check = await validateRouteAgainstIndex(env, r, nowFn);
          if (!check.valid) return toToolError(new Error(check.message));
        }
        const result = await findStopsOnRoutes(
          dsat,
          { query, routes, language: language ?? defaultLanguage },
          nowFn,
        );
        return toToolSuccess(result as unknown as Record<string, unknown>);
      } catch (err) {
        return toToolError(err);
      }
    },
  );

  server.registerTool(
    "get_bus_arrivals",
    {
      title: "Get Macau bus arrivals",
      description:
        "Get live Macau buses approaching one DSAT stop code on one route. Reports stops_away and marks stale=true if served from fallback cache during an upstream outage. Keep route suffixes exact (e.g. 25AX, not 25A).",
      inputSchema: {
        route: z.string().describe("Exact Macau bus route number, e.g. 25, 25AX, 3, 33, MT4."),
        stop_code: z.string().describe("DSAT stop code, e.g. M1/13 or M172/5."),
        direction: DIRECTION_SCHEMA,
        limit: z.number().int().min(1).max(10).default(3),
        language: LANGUAGE_SCHEMA,
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ route, stop_code, direction, limit, language }) => {
      try {
        const check = await validateRouteAgainstIndex(env, route, nowFn);
        if (!check.valid) return toToolError(new Error(check.message));
        const result = await getBusArrivals(dsat, {
          route,
          stop_code,
          direction: direction ?? 0,
          limit,
          language: language ?? defaultLanguage,
        });
        return toToolSuccess(result as unknown as Record<string, unknown>);
      } catch (err) {
        return toToolError(err);
      }
    },
  );

  server.registerTool(
    "compare_bus_arrivals",
    {
      title: "Compare Macau bus routes at one stop",
      description:
        "Concurrently compare live approaching buses for 1 to 8 Macau routes at the same DSAT stop. Recommends based on fewest stops_away, breaking ties with preferred_route.",
      inputSchema: {
        routes: z.array(z.string()).min(1).max(8),
        stop_code: z.string(),
        direction: DIRECTION_SCHEMA,
        preferred_route: z.string().optional(),
        language: LANGUAGE_SCHEMA,
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ routes, stop_code, direction, preferred_route, language }) => {
      try {
        for (const r of routes) {
          const check = await validateRouteAgainstIndex(env, r, nowFn);
          if (!check.valid) return toToolError(new Error(check.message));
        }
        const result = await compareBusArrivals(
          dsat,
          {
            routes,
            stop_code,
            direction: direction ?? 0,
            preferred_route,
            language: language ?? defaultLanguage,
          },
          nowFn,
        );
        return toToolSuccess(result as unknown as Record<string, unknown>);
      } catch (err) {
        return toToolError(err);
      }
    },
  );

  server.registerTool(
    "get_route_stops",
    {
      title: "Get Macau bus route stops",
      description:
        "List ordered stops, direction metadata, suspension flags, and live buses for a Macau bus route.",
      inputSchema: {
        route: z.string(),
        direction: DIRECTION_SCHEMA,
        language: LANGUAGE_SCHEMA,
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ route, direction, language }) => {
      try {
        const check = await validateRouteAgainstIndex(env, route, nowFn);
        if (!check.valid) return toToolError(new Error(check.message));
        const result = await getRouteStops(dsat, {
          route,
          direction: direction ?? 0,
          language: language ?? defaultLanguage,
        });
        return toToolSuccess(result as unknown as Record<string, unknown>);
      } catch (err) {
        return toToolError(err);
      }
    },
  );

  server.registerTool(
    "get_macau_weather",
    {
      title: "Get Macao weather, rain tiers by commute period, and umbrella advice",
      description:
        "Get live Macao SMG weather plus morning/midday/off-work/evening rain levels (無雨/微雨/中雨/大雨) and umbrella advice.",
      inputSchema: {
        language: LANGUAGE_SCHEMA,
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ language }) => {
      try {
        const result = await smg.getWeather(language ?? defaultLanguage);
        return toToolSuccess(result as unknown as Record<string, unknown>);
      } catch (err) {
        return toToolError(err);
      }
    },
  );

  return server;
}

export async function handleMcpHttpRequest(
  request: Request,
  deps: McpDependencies,
): Promise<Response> {
  const server = createMacauCommuteMcpServer(deps);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
    maxRequestBodySize: 256 * 1024,
  });

  await server.connect(transport);
  try {
    return await transport.handleRequest(request);
  } finally {
    await transport.close().catch(() => {});
    await server.close().catch(() => {});
  }
}
