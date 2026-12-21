import type { DsatProvider } from "../providers/dsat.js";
import type {
  CommuteProfile,
  CommuteRouteOption,
  Env,
  Language,
} from "../types.js";
import { KvMirrorCache } from "../utils/kvMirror.js";
import { nowMacauIso } from "../utils/time.js";
import {
  normalizeDirection,
  normalizeLanguage,
  normalizeRoute,
  normalizeStopCode,
  ValidationError,
} from "../utils/validate.js";
import { parseHhMmToMinutes } from "./calibration.js";
import { findTargetIndices } from "./arrivals.js";

export const KV_PROFILES_KEY = "commute_profiles_v1";
const MAX_SAVED_PROFILES = 25;

/** Built-in generic fallback (neutral Macau landmarks only; never embeds personal addresses). */
const DEFAULT_PROFILES: Record<string, CommuteProfile> = {
  to_work: {
    version: 2,
    id: "to_work",
    label: "出門上班（預設範例）",
    stop_code: "M1/13",
    stop_name: "關閘總站",
    routes: ["25", "3"],
    direction: 0,
    preferred_route: "25",
    target_arrival_time: "09:00",
    walk_minutes_to_stop: 5,
    rainy_departure_time: "08:10",
    dry_departure_time: "08:20",
    options: [
      {
        route: "25",
        board_stop: "M1/13",
        board_stop_name: "關閘總站",
        direction: 0,
        preferred: true,
      },
      {
        route: "3",
        board_stop: "M1/13",
        board_stop_name: "關閘總站",
        direction: 0,
      },
    ],
    notes: "預設範例站點；使用 save_commute_profile 儲存你的真實通勤路線。",
  },
  to_home: {
    version: 2,
    id: "to_home",
    label: "下班回家（預設範例）",
    stop_code: "M172/14",
    stop_name: "亞馬喇前地",
    routes: ["25"],
    direction: 0,
    options: [
      {
        route: "25",
        board_stop: "M172/14",
        board_stop_name: "亞馬喇前地",
        direction: 0,
        preferred: true,
      },
    ],
    notes: "預設範例站點；使用 save_commute_profile 儲存你的真實通勤路線。",
  },
};

interface RawOptionInput {
  route?: unknown;
  board_stop?: unknown;
  board_stop_name?: unknown;
  alight_stop?: unknown;
  alight_stop_name?: unknown;
  direction?: unknown;
  walk_after_minutes?: unknown;
  transfer?: unknown;
  preferred?: unknown;
}

interface RawProfileInput {
  id?: unknown;
  label?: unknown;
  stop_code?: unknown;
  stop_name?: unknown;
  routes?: unknown;
  direction?: unknown;
  preferred_route?: unknown;
  target_arrival_time?: unknown;
  walk_minutes_to_stop?: unknown;
  rainy_departure_time?: unknown;
  dry_departure_time?: unknown;
  requires_gym_gear?: unknown;
  options?: unknown;
  notes?: unknown;
  updated_at?: unknown;
}

const kvMirror = new KvMirrorCache(60_000);

function buildDefaults(): Record<string, CommuteProfile> {
  return structuredClone(DEFAULT_PROFILES);
}

function normalizeOptionalTime(value: unknown, fieldName: string): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") {
    throw new ValidationError(`${fieldName} must be HH:MM string`);
  }
  parseHhMmToMinutes(value, fieldName);
  return value.trim();
}

function normalizeOptionalMinutes(value: unknown, fieldName: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 60) {
    throw new ValidationError(`${fieldName} must be an integer from 0 to 60`);
  }
  return value;
}

function validateRouteOption(raw: RawOptionInput): CommuteRouteOption {
  const route = normalizeRoute(raw.route);
  const boardStop = normalizeStopCode(raw.board_stop);
  const alightStop =
    raw.alight_stop !== undefined && raw.alight_stop !== null && raw.alight_stop !== ""
      ? normalizeStopCode(raw.alight_stop)
      : undefined;
  const direction =
    raw.direction !== undefined && raw.direction !== null
      ? normalizeDirection(raw.direction)
      : 0;
  const walkAfter = normalizeOptionalMinutes(raw.walk_after_minutes, "walk_after_minutes");
  const transfer =
    typeof raw.transfer === "string" && raw.transfer.trim()
      ? raw.transfer.trim().slice(0, 80)
      : undefined;
  const boardStopName =
    typeof raw.board_stop_name === "string" && raw.board_stop_name.trim()
      ? raw.board_stop_name.trim().slice(0, 80)
      : undefined;
  const alightStopName =
    typeof raw.alight_stop_name === "string" && raw.alight_stop_name.trim()
      ? raw.alight_stop_name.trim().slice(0, 80)
      : undefined;

  return {
    route,
    board_stop: boardStop,
    ...(boardStopName ? { board_stop_name: boardStopName } : {}),
    ...(alightStop ? { alight_stop: alightStop } : {}),
    ...(alightStopName ? { alight_stop_name: alightStopName } : {}),
    direction,
    ...(walkAfter !== undefined ? { walk_after_minutes: walkAfter } : {}),
    ...(transfer ? { transfer } : {}),
    ...(raw.preferred === true ? { preferred: true } : {}),
  };
}

/**
 * Supports BOTH Profile v2 (`options: [...]`) AND legacy Profile v1 (`stop_code` + `routes`).
 */
export function validateProfileObject(id: string, raw: RawProfileInput): CommuteProfile {
  const trimmedId = id.trim();
  if (!trimmedId || !/^[a-zA-Z0-9_-]{1,32}$/.test(trimmedId)) {
    throw new ValidationError(
      `Invalid profile id "${id}". Use 1-32 letters, numbers, underscores or hyphens (e.g. to_work, to_gym, to_home).`,
    );
  }

  const legacyPreferred =
    raw.preferred_route !== undefined &&
    raw.preferred_route !== null &&
    raw.preferred_route !== ""
      ? normalizeRoute(raw.preferred_route)
      : undefined;

  let options: CommuteRouteOption[];
  if (Array.isArray(raw.options) && raw.options.length > 0) {
    if (raw.options.length > 8) {
      throw new ValidationError(`Profile ${trimmedId} options cannot exceed 8 entries`);
    }
    options = raw.options.map((item) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        throw new ValidationError("Each option in profile.options must be an object");
      }
      const opt = validateRouteOption(item as RawOptionInput);
      if (!opt.preferred && legacyPreferred && opt.route === legacyPreferred) {
        opt.preferred = true;
      }
      return opt;
    });
  } else {
    // Legacy v1 normalization
    const stopCode = normalizeStopCode(raw.stop_code);
    const stopName =
      typeof raw.stop_name === "string" && raw.stop_name.trim()
        ? raw.stop_name.trim().slice(0, 80)
        : undefined;
    if (!Array.isArray(raw.routes) || raw.routes.length < 1 || raw.routes.length > 8) {
      throw new ValidationError(
        `Profile ${trimmedId} must specify either options (1-8) or stop_code + routes (1-8)`,
      );
    }
    const direction = normalizeDirection(raw.direction ?? 0);
    const uniqueRoutes = Array.from(new Set(raw.routes.map((r) => normalizeRoute(r))));
    options = uniqueRoutes.map((route) => ({
      route,
      board_stop: stopCode,
      ...(stopName ? { board_stop_name: stopName } : {}),
      direction,
      ...(legacyPreferred === route ? { preferred: true } : {}),
    }));
  }

  const firstOption = options[0]!;
  const preferredRoute =
    options.find((o) => o.preferred)?.route ?? legacyPreferred ?? undefined;
  const routes = Array.from(new Set(options.map((o) => o.route)));

  const label =
    typeof raw.label === "string" && raw.label.trim()
      ? raw.label.trim().slice(0, 60)
      : trimmedId;
  const targetArrivalTime = normalizeOptionalTime(
    raw.target_arrival_time,
    "target_arrival_time",
  );
  const rainyDepart = normalizeOptionalTime(raw.rainy_departure_time, "rainy_departure_time");
  const dryDepart = normalizeOptionalTime(raw.dry_departure_time, "dry_departure_time");
  const walkToStop = normalizeOptionalMinutes(raw.walk_minutes_to_stop, "walk_minutes_to_stop");
  const requiresGymGear =
    typeof raw.requires_gym_gear === "boolean"
      ? raw.requires_gym_gear
      : trimmedId.includes("gym");
  const notes =
    typeof raw.notes === "string" && raw.notes.trim()
      ? raw.notes.trim().slice(0, 200)
      : undefined;
  const updatedAt =
    typeof raw.updated_at === "string" && raw.updated_at.trim()
      ? raw.updated_at.trim()
      : undefined;

  return {
    version: 2,
    id: trimmedId,
    label,
    stop_code: firstOption.board_stop,
    ...(firstOption.board_stop_name ? { stop_name: firstOption.board_stop_name } : {}),
    routes,
    direction: firstOption.direction ?? 0,
    ...(preferredRoute ? { preferred_route: preferredRoute } : {}),
    ...(targetArrivalTime ? { target_arrival_time: targetArrivalTime } : {}),
    ...(walkToStop !== undefined ? { walk_minutes_to_stop: walkToStop } : {}),
    ...(rainyDepart ? { rainy_departure_time: rainyDepart } : {}),
    ...(dryDepart ? { dry_departure_time: dryDepart } : {}),
    ...(requiresGymGear ? { requires_gym_gear: true } : {}),
    options,
    ...(notes ? { notes } : {}),
    ...(updatedAt ? { updated_at: updatedAt } : {}),
  };
}

/**
 * Parses all 3 profile JSON shapes:
 * 1) `{ "version": 2, "profiles": [ ... ] }`
 * 2) `[ { "id": "to_work", ... } ]`
 * 3) `{ "to_work": { ... } }`
 */
export function parseProfilesJson(jsonText: string): Record<string, CommuteProfile> {
  const parsed = JSON.parse(jsonText) as unknown;
  if (!parsed || typeof parsed !== "object") {
    throw new ValidationError("Profiles JSON must be an object or array");
  }

  let source: unknown = parsed;
  if (
    !Array.isArray(parsed) &&
    "profiles" in (parsed as Record<string, unknown>) &&
    Array.isArray((parsed as { profiles?: unknown }).profiles)
  ) {
    source = (parsed as { profiles: unknown[] }).profiles;
  }

  const result: Record<string, CommuteProfile> = {};
  if (Array.isArray(source)) {
    for (const item of source) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        throw new ValidationError("Each profile entry in array must be an object");
      }
      const rawItem = item as RawProfileInput;
      const id = typeof rawItem.id === "string" ? rawItem.id : "";
      const validated = validateProfileObject(id, rawItem);
      result[validated.id] = validated;
    }
  } else {
    for (const [id, raw] of Object.entries(source as Record<string, unknown>)) {
      if (id === "version") continue;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw new ValidationError(`Profile ${id} must be an object`);
      }
      const validated = validateProfileObject(id, raw as RawProfileInput);
      result[validated.id] = validated;
    }
  }
  return result;
}

export function loadCommuteProfiles(env: Env): {
  profiles: Record<string, CommuteProfile>;
  usingDefaults: boolean;
  storage: "env" | "defaults";
  configError?: string;
} {
  if (!env.COMMUTE_PROFILES_JSON || !env.COMMUTE_PROFILES_JSON.trim()) {
    return { profiles: buildDefaults(), usingDefaults: true, storage: "defaults" };
  }
  try {
    const parsed = parseProfilesJson(env.COMMUTE_PROFILES_JSON);
    if (Object.keys(parsed).length === 0) {
      throw new ValidationError("COMMUTE_PROFILES_JSON cannot be empty");
    }
    return { profiles: parsed, usingDefaults: false, storage: "env" };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      profiles: buildDefaults(),
      usingDefaults: true,
      storage: "defaults",
      configError: `Failed to parse COMMUTE_PROFILES_JSON (${msg}); using defaults.`,
    };
  }
}

export async function loadCommuteProfilesAsync(
  env: Env,
  nowFn: () => Date = () => new Date(),
): Promise<{
  profiles: Record<string, CommuteProfile>;
  usingDefaults: boolean;
  storage: "kv" | "env" | "defaults";
  kvAvailable: boolean;
  configError?: string;
}> {
  const kv = env.COMMUTE_KV;
  if (kv) {
    try {
      const cached = kvMirror.get(kv, nowFn().getTime());
      const mirrored = cached.hit ? cached.value : await kv.get(KV_PROFILES_KEY);
      if (mirrored !== null && mirrored.trim() !== "") {
        const parsed = parseProfilesJson(mirrored);
        if (Object.keys(parsed).length > 0) {
          return {
            profiles: parsed,
            usingDefaults: false,
            storage: "kv",
            kvAvailable: true,
          };
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const fallback = loadCommuteProfiles(env);
      return {
        ...fallback,
        kvAvailable: true,
        configError: `Failed to read COMMUTE_KV (${msg}); fell back to ${fallback.storage}.`,
      };
    }
  }

  const fallback = loadCommuteProfiles(env);
  return {
    ...fallback,
    kvAvailable: Boolean(kv),
  };
}

export async function resolveCommuteProfileAsync(
  env: Env,
  profileId: string,
): Promise<{
  profile: CommuteProfile;
  allProfiles: Record<string, CommuteProfile>;
  usingDefaults: boolean;
  storage: "kv" | "env" | "defaults";
  configError?: string;
}> {
  const loaded = await loadCommuteProfilesAsync(env);
  const key = profileId.trim();
  const profile = loaded.profiles[key];
  if (!profile) {
    const available = Object.keys(loaded.profiles).join(", ");
    throw new ValidationError(
      `Unknown commute profile "${profileId}". Available profiles: ${available}`,
    );
  }
  return {
    profile,
    allProfiles: loaded.profiles,
    usingDefaults: loaded.usingDefaults,
    storage: loaded.storage,
    configError: loaded.configError,
  };
}

async function verifyAndEnrichOption(
  dsat: DsatProvider,
  opt: CommuteRouteOption,
  language: Language,
): Promise<{ option: CommuteRouteOption; notes: string[]; matched: boolean }> {
  const notes: string[] = [];
  const primary = await dsat.fetchRouteWithFallback(opt.route, opt.direction ?? 0, language);
  let indices = findTargetIndices(primary.stops, opt.board_stop);
  let activeRouteData = primary;

  if (indices.length === 0) {
    const altDir: 0 | 1 = primary.direction_used === 0 ? 1 : 0;
    const alt = await dsat.fetchRoute(opt.route, altDir, language);
    const altIndices = findTargetIndices(alt.stops, opt.board_stop);
    if (altIndices.length > 0) {
      indices = altIndices;
      activeRouteData = alt;
      notes.push(
        `Route ${opt.route} serves ${opt.board_stop} on direction ${altDir}${alt.destination_stop_name ? ` (towards ${alt.destination_stop_name})` : ""}.`,
      );
    }
  }

  if (indices.length === 0) {
    notes.push(`Warning: Stop ${opt.board_stop} was not found on route ${opt.route}.`);
    return { option: opt, notes, matched: false };
  }

  const distinctCodes = Array.from(
    new Set(indices.map((idx) => activeRouteData.stops[idx]!.stop_code)),
  );
  if (distinctCodes.length > 1) {
    const details = indices
      .map((idx) => {
        const s = activeRouteData.stops[idx]!;
        return `${s.stop_code} (${s.stop_name ?? ""}${s.lane_name ? ` / ${s.lane_name}` : ""}, seq ${s.sequence})`;
      })
      .join("; ");
    throw new ValidationError(
      `Stop code "${opt.board_stop}" matches multiple platforms on route ${opt.route}: ${details}. Please specify the exact stop_code with platform suffix.`,
    );
  }

  const boardStopObj = activeRouteData.stops[indices[0]!]!;
  let alightName = opt.alight_stop_name;
  let alightCode = opt.alight_stop;
  if (alightCode) {
    const alightIndices = findTargetIndices(activeRouteData.stops, alightCode);
    if (alightIndices.length > 0) {
      const aStop = activeRouteData.stops[alightIndices[0]!]!;
      alightCode = aStop.stop_code;
      if (!alightName && aStop.stop_name) {
        alightName = aStop.stop_name;
      }
    }
  }

  return {
    matched: true,
    notes,
    option: {
      ...opt,
      board_stop: boardStopObj.stop_code,
      ...(boardStopObj.stop_name ? { board_stop_name: boardStopObj.stop_name } : {}),
      direction: activeRouteData.direction_used,
      ...(alightCode ? { alight_stop: alightCode } : {}),
      ...(alightName ? { alight_stop_name: alightName } : {}),
    },
  };
}

export async function saveCommuteProfile(
  env: Env,
  dsat: DsatProvider,
  input: {
    id: string;
    label: string;
    stop_code?: string;
    routes?: string[];
    direction?: 0 | 1;
    preferred_route?: string;
    target_arrival_time?: string;
    walk_minutes_to_stop?: number;
    rainy_departure_time?: string;
    dry_departure_time?: string;
    requires_gym_gear?: boolean;
    options?: CommuteRouteOption[];
    notes?: string;
    language?: Language;
  },
  nowFn: () => Date = () => new Date(),
): Promise<{
  saved: CommuteProfile;
  profiles: CommuteProfile[];
  verification_notes: string[];
}> {
  if (!env.COMMUTE_KV) {
    throw new ValidationError("Cloud KV (COMMUTE_KV) is not configured on this Worker.");
  }

  const language = normalizeLanguage(input.language ?? env.DEFAULT_LANGUAGE ?? "zh-tw");
  const candidate = validateProfileObject(input.id, {
    label: input.label,
    stop_code: input.stop_code,
    routes: input.routes,
    direction: input.direction ?? 0,
    preferred_route: input.preferred_route,
    target_arrival_time: input.target_arrival_time,
    walk_minutes_to_stop: input.walk_minutes_to_stop,
    rainy_departure_time: input.rainy_departure_time,
    dry_departure_time: input.dry_departure_time,
    requires_gym_gear: input.requires_gym_gear,
    options: input.options,
    notes: input.notes,
    updated_at: nowMacauIso(nowFn()),
  });

  const verifiedResults = await Promise.all(
    candidate.options.map((opt) => verifyAndEnrichOption(dsat, opt, language)),
  );
  const verificationNotes = verifiedResults.flatMap((r) => r.notes);
  if (!verifiedResults.some((r) => r.matched)) {
    throw new ValidationError(
      `None of the specified routes (${candidate.routes.join(", ")}) serve the requested boarding stop(s). Use find_stop_on_routes first to confirm the exact stop_code.`,
    );
  }

  const enrichedOptions = verifiedResults.map((r) => r.option);
  const firstOpt = enrichedOptions[0]!;
  const finalProfile: CommuteProfile = {
    ...candidate,
    stop_code: firstOpt.board_stop,
    ...(firstOpt.board_stop_name ? { stop_name: firstOpt.board_stop_name } : {}),
    direction: firstOpt.direction ?? 0,
    options: enrichedOptions,
  };

  const current = await loadCommuteProfilesAsync(env);
  const baseMap: Record<string, CommuteProfile> = current.usingDefaults
    ? {}
    : { ...current.profiles };

  if (!baseMap[finalProfile.id] && Object.keys(baseMap).length >= MAX_SAVED_PROFILES) {
    throw new ValidationError(`Maximum of ${MAX_SAVED_PROFILES} commute profiles reached.`);
  }

  baseMap[finalProfile.id] = finalProfile;
  const serialized = JSON.stringify(baseMap);
  await env.COMMUTE_KV.put(KV_PROFILES_KEY, serialized);
  kvMirror.set(env.COMMUTE_KV, serialized, nowFn().getTime());

  return {
    saved: finalProfile,
    profiles: Object.values(baseMap),
    verification_notes: verificationNotes,
  };
}

export async function deleteCommuteProfile(
  env: Env,
  profileId: string,
): Promise<{
  deleted_id: string;
  remaining_profiles: CommuteProfile[];
  using_defaults: boolean;
}> {
  if (!env.COMMUTE_KV) {
    throw new ValidationError("Cloud KV (COMMUTE_KV) is not configured on this Worker.");
  }
  const key = profileId.trim();
  const current = await loadCommuteProfilesAsync(env);
  if (current.usingDefaults || !current.profiles[key]) {
    throw new ValidationError(`Saved profile "${key}" does not exist.`);
  }

  const updated = { ...current.profiles };
  delete updated[key];

  if (Object.keys(updated).length === 0) {
    await env.COMMUTE_KV.delete(KV_PROFILES_KEY);
    kvMirror.set(env.COMMUTE_KV, null, Date.now());
    const fallback = await loadCommuteProfilesAsync(env);
    return {
      deleted_id: key,
      remaining_profiles: Object.values(fallback.profiles),
      using_defaults: fallback.usingDefaults,
    };
  }

  const serialized = JSON.stringify(updated);
  await env.COMMUTE_KV.put(KV_PROFILES_KEY, serialized);
  kvMirror.set(env.COMMUTE_KV, serialized, Date.now());

  return {
    deleted_id: key,
    remaining_profiles: Object.values(updated),
    using_defaults: false,
  };
}
