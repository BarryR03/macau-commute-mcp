import type {
  BucketStats,
  CommuteDayType,
  CommuteProfile,
  CommuteTripLog,
  Env,
  RainLevel,
  RouteCalibrationStats,
} from "../types.js";
import { KvMirrorCache } from "../utils/kvMirror.js";
import { nowMacauIso } from "../utils/time.js";
import { normalizeRoute, ValidationError } from "../utils/validate.js";

export const KV_TRIP_LOGS_KEY = "commute_trip_logs_v1";
const RETENTION_DAYS = 90;
const MAX_LOGS = 180;
const P80_MIN_SAMPLES = 8;

const TIME_HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DATE_YYYYMMDD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

const logsMirror = new KvMirrorCache(60_000);

export function parseHhMmToMinutes(hhmm: string, fieldName = "time"): number {
  const m = TIME_HHMM_RE.exec(hhmm.trim());
  if (!m) {
    throw new ValidationError(`${fieldName} must be in HH:MM 24-hour format (e.g. 08:15)`);
  }
  return Number(m[1]) * 60 + Number(m[2]);
}

export function formatMinutesToHhMm(totalMinutes: number): string {
  const wrapped = ((Math.round(totalMinutes) % 1440) + 1440) % 1440;
  const hh = String(Math.floor(wrapped / 60)).padStart(2, "0");
  const mm = String(wrapped % 60).padStart(2, "0");
  return `${hh}:${mm}`;
}

export function validateCalendarDate(dateStr: string): string {
  const trimmed = dateStr.trim();
  const m = DATE_YYYYMMDD_RE.exec(trimmed);
  if (!m) {
    throw new ValidationError("date must be YYYY-MM-DD");
  }
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const probe = new Date(Date.UTC(y, mo - 1, d));
  if (
    probe.getUTCFullYear() !== y ||
    probe.getUTCMonth() !== mo - 1 ||
    probe.getUTCDate() !== d
  ) {
    throw new ValidationError(`Invalid calendar date: ${trimmed}`);
  }
  return trimmed;
}

export function normalizeRainLevel(value: unknown): RainLevel {
  if (typeof value !== "string") {
    throw new ValidationError("rain_level must be one of: none, light, moderate, heavy");
  }
  const v = value.trim().toLowerCase();
  if (v === "none" || v === "light" || v === "moderate" || v === "heavy") {
    return v;
  }
  throw new ValidationError("rain_level must be one of: none, light, moderate, heavy");
}

export function normalizeDayType(value: unknown): CommuteDayType {
  if (value === undefined || value === null || value === "") return "normal";
  if (typeof value !== "string") {
    throw new ValidationError("day_type must be one of: normal, school_holiday, public_holiday_eve");
  }
  const v = value.trim().toLowerCase();
  if (v === "normal" || v === "school_holiday" || v === "public_holiday_eve") {
    return v;
  }
  throw new ValidationError("day_type must be one of: normal, school_holiday, public_holiday_eve");
}

function macauDateString(date: Date): string {
  return nowMacauIso(date).slice(0, 10);
}

function pruneOldLogs(logs: CommuteTripLog[], now: Date): CommuteTripLog[] {
  const cutoffMs = now.getTime() - RETENTION_DAYS * 24 * 3_600_000;
  const kept = logs.filter((entry) => {
    const ts = Date.parse(`${entry.date}T00:00:00+08:00`);
    return Number.isNaN(ts) || ts >= cutoffMs;
  });
  return kept.slice(-MAX_LOGS);
}

export async function loadTripLogs(
  env: Env,
  nowFn: () => Date = () => new Date(),
): Promise<CommuteTripLog[]> {
  const kv = env.COMMUTE_KV;
  if (!kv) return [];
  try {
    const now = nowFn();
    const cached = logsMirror.get(kv, now.getTime());
    const raw = cached.hit ? cached.value : await kv.get(KV_TRIP_LOGS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return pruneOldLogs(parsed as CommuteTripLog[], now);
  } catch {
    return [];
  }
}

export async function logCommuteTrip(
  env: Env,
  input: {
    profile_id?: string;
    date?: string;
    route: string;
    rain_level: RainLevel;
    day_type?: CommuteDayType;
    departed_home_at?: string;
    boarded_at: string;
    arrived_at: string;
    notes?: string;
  },
  nowFn: () => Date = () => new Date(),
): Promise<{
  logged: CommuteTripLog;
  total_logs_for_profile: number;
}> {
  if (!env.COMMUTE_KV) {
    throw new ValidationError("Cloud KV (COMMUTE_KV) is not configured on this Worker.");
  }

  const now = nowFn();
  const profileId = (input.profile_id?.trim() || "to_work").slice(0, 32);
  const dateStr = validateCalendarDate(input.date?.trim() || macauDateString(now));
  const route = normalizeRoute(input.route);
  const rainLevel = normalizeRainLevel(input.rain_level);
  const dayType = normalizeDayType(input.day_type);

  const boardMin = parseHhMmToMinutes(input.boarded_at, "boarded_at");
  const arriveMin = parseHhMmToMinutes(input.arrived_at, "arrived_at");
  let rideMinutes = arriveMin - boardMin;
  if (rideMinutes < 0) rideMinutes += 1440;
  if (rideMinutes === 0 || rideMinutes > 180) {
    throw new ValidationError(
      `Computed ride duration (${rideMinutes} min) looks unrealistic; check boarded_at and arrived_at.`,
    );
  }

  let doorToDoor: number | undefined;
  let departedClean: string | undefined;
  if (input.departed_home_at && input.departed_home_at.trim()) {
    const departMin = parseHhMmToMinutes(input.departed_home_at, "departed_home_at");
    departedClean = formatMinutesToHhMm(departMin);
    let total = arriveMin - departMin;
    if (total < 0) total += 1440;
    if (total > 0 && total <= 210) {
      doorToDoor = total;
    }
  }

  const entry: CommuteTripLog = {
    id: `${dateStr}-${profileId}-${Math.random().toString(36).slice(2, 7)}`,
    date: dateStr,
    profile_id: profileId,
    route,
    rain_level: rainLevel,
    day_type: dayType,
    ...(departedClean ? { departed_home_at: departedClean } : {}),
    boarded_at: formatMinutesToHhMm(boardMin),
    arrived_at: formatMinutesToHhMm(arriveMin),
    ride_minutes: rideMinutes,
    ...(doorToDoor !== undefined ? { door_to_door_minutes: doorToDoor } : {}),
    ...(input.notes?.trim() ? { notes: input.notes.trim().slice(0, 200) } : {}),
    recorded_at: nowMacauIso(now),
  };

  const existing = await loadTripLogs(env, nowFn);
  const filtered = existing.filter(
    (item) => !(item.date === entry.date && item.profile_id === entry.profile_id),
  );
  const next = pruneOldLogs([...filtered, entry], now);
  const serialized = JSON.stringify(next);
  await env.COMMUTE_KV.put(KV_TRIP_LOGS_KEY, serialized);
  logsMirror.set(env.COMMUTE_KV, serialized, now.getTime());

  return {
    logged: entry,
    total_logs_for_profile: next.filter((l) => l.profile_id === profileId).length,
  };
}

export async function deleteCommuteTrip(
  env: Env,
  input: {
    date?: string;
    profile_id?: string;
    clear_all_for_profile?: boolean;
  },
  nowFn: () => Date = () => new Date(),
): Promise<{
  deleted_count: number;
  date: string | null;
  profile_id: string;
  cleared_all: boolean;
  remaining_total: number;
}> {
  if (!env.COMMUTE_KV) {
    throw new ValidationError("Cloud KV (COMMUTE_KV) is not configured on this Worker.");
  }
  const profileId = (input.profile_id?.trim() || "to_work").slice(0, 32);
  const existing = await loadTripLogs(env, nowFn);

  if (input.clear_all_for_profile) {
    const remaining = existing.filter((item) => item.profile_id !== profileId);
    const deletedCount = existing.length - remaining.length;
    const serialized = JSON.stringify(remaining);
    await env.COMMUTE_KV.put(KV_TRIP_LOGS_KEY, serialized);
    logsMirror.set(env.COMMUTE_KV, serialized, nowFn().getTime());
    return {
      deleted_count: deletedCount,
      date: null,
      profile_id: profileId,
      cleared_all: true,
      remaining_total: remaining.length,
    };
  }

  if (!input.date || !input.date.trim()) {
    throw new ValidationError("date (YYYY-MM-DD) is required unless clear_all_for_profile=true.");
  }
  const dateStr = validateCalendarDate(input.date);

  const remaining = existing.filter(
    (item) => !(item.date === dateStr && item.profile_id === profileId),
  );
  const deletedCount = existing.length - remaining.length;
  if (deletedCount === 0) {
    throw new ValidationError(`No trip log found for ${dateStr} (${profileId}).`);
  }

  const serialized = JSON.stringify(remaining);
  await env.COMMUTE_KV.put(KV_TRIP_LOGS_KEY, serialized);
  logsMirror.set(env.COMMUTE_KV, serialized, nowFn().getTime());

  return {
    deleted_count: deletedCount,
    date: dateStr,
    profile_id: profileId,
    cleared_all: false,
    remaining_total: remaining.length,
  };
}

function quantileSorted(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0;
  if (sorted.length === 1) return sorted[0]!;
  const pos = (sorted.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  const lower = sorted[base]!;
  const upper = sorted[Math.min(sorted.length - 1, base + 1)]!;
  return Math.round(lower + rest * (upper - lower));
}

export function computeBucketStats(
  logs: CommuteTripLog[],
  profile: CommuteProfile | null,
  isRainyBucket: boolean,
): BucketStats {
  // Exclude logs from routes no longer configured on the active profile (e.g., after moving home)
  const activeRouteSet =
    profile && profile.routes.length > 0
      ? new Set(profile.routes.map((r) => r.trim().toUpperCase()))
      : null;
  const activeRouteLogs = activeRouteSet
    ? logs.filter((l) => activeRouteSet.has(l.route.trim().toUpperCase()))
    : logs;
  const excludedInactiveRoutes = logs.length - activeRouteLogs.length;

  // Exclude school holidays and public holiday eves from normal workday calibration
  // so unusually fast holiday bridge traffic does not skew regular workday departure times.
  const normalLogs = activeRouteLogs.filter((l) => !l.day_type || l.day_type === "normal");
  const excludedHolidays = activeRouteLogs.length - normalLogs.length;

  const rideDurations = normalLogs
    .map((l) => l.ride_minutes)
    .filter((n) => Number.isFinite(n) && n > 0)
    .sort((a, b) => a - b);

  const walkToStop = profile?.walk_minutes_to_stop ?? 5;
  // Prefer actual measured door-to-door minutes when recorded; otherwise add walk + 2m live-tracking buffer
  const doorDurations = normalLogs
    .map((l) =>
      typeof l.door_to_door_minutes === "number" && l.door_to_door_minutes > 0
        ? l.door_to_door_minutes
        : l.ride_minutes + walkToStop + 2,
    )
    .filter((n) => Number.isFinite(n) && n > 0)
    .sort((a, b) => a - b);

  const count = rideDurations.length;
  const targetMin = profile?.target_arrival_time
    ? parseHhMmToMinutes(profile.target_arrival_time)
    : null;
  const baselineDepart = isRainyBucket
    ? (profile?.rainy_departure_time ?? null)
    : (profile?.dry_departure_time ?? null);

  if (count === 0) {
    return {
      sample_count: 0,
      ...(excludedHolidays > 0 ? { excluded_holiday_samples: excludedHolidays } : {}),
      ...(excludedInactiveRoutes > 0
        ? { excluded_inactive_route_samples: excludedInactiveRoutes }
        : {}),
      median_ride_minutes: null,
      min_ride_minutes: null,
      max_ride_minutes: null,
      p80_ride_minutes: null,
      recommended_departure_time: baselineDepart,
      basis: "experience_baseline",
    };
  }

  const medianRide = quantileSorted(rideDurations, 0.5);
  const minRide = rideDurations[0]!;
  const maxRide = rideDurations[rideDurations.length - 1]!;
  const p80Ride = count >= P80_MIN_SAMPLES ? quantileSorted(rideDurations, 0.8) : null;

  const medianDoor = quantileSorted(doorDurations, 0.5);
  const p80Door = count >= P80_MIN_SAMPLES ? quantileSorted(doorDurations, 0.8) : null;

  let recommendedDeparture: string | null = baselineDepart;
  let basis: BucketStats["basis"] = "experience_baseline";

  if (targetMin !== null) {
    if (p80Door !== null) {
      recommendedDeparture = formatMinutesToHhMm(targetMin - p80Door);
      basis = "p80_calibrated";
    } else {
      const medianBased = targetMin - medianDoor;
      if (baselineDepart) {
        const baseMin = parseHhMmToMinutes(baselineDepart);
        recommendedDeparture = formatMinutesToHhMm(Math.min(baseMin, medianBased));
      } else {
        recommendedDeparture = formatMinutesToHhMm(medianBased);
      }
      basis = "small_sample_median";
    }
  }

  return {
    sample_count: count,
    ...(excludedHolidays > 0 ? { excluded_holiday_samples: excludedHolidays } : {}),
    ...(excludedInactiveRoutes > 0
      ? { excluded_inactive_route_samples: excludedInactiveRoutes }
      : {}),
    median_ride_minutes: medianRide,
    min_ride_minutes: minRide,
    max_ride_minutes: maxRide,
    p80_ride_minutes: p80Ride,
    recommended_departure_time: recommendedDeparture,
    basis,
  };
}

function computeByRouteStats(profileLogs: CommuteTripLog[]): Record<string, RouteCalibrationStats> {
  const grouped = new Map<string, CommuteTripLog[]>();
  for (const log of profileLogs) {
    const list = grouped.get(log.route) ?? [];
    list.push(log);
    grouped.set(log.route, list);
  }

  const result: Record<string, RouteCalibrationStats> = {};
  const sortedRoutes = Array.from(grouped.keys()).sort((a, b) =>
    a.localeCompare(b, undefined, { numeric: true }),
  );

  for (const route of sortedRoutes) {
    const logs = grouped.get(route)!;
    const normalLogs = logs.filter((l) => !l.day_type || l.day_type === "normal");
    const excludedHolidays = logs.length - normalLogs.length;

    const dryRides = normalLogs
      .filter((l) => l.rain_level === "none")
      .map((l) => l.ride_minutes)
      .filter((n) => Number.isFinite(n) && n > 0)
      .sort((a, b) => a - b);

    const rainyRides = normalLogs
      .filter((l) => l.rain_level !== "none")
      .map((l) => l.ride_minutes)
      .filter((n) => Number.isFinite(n) && n > 0)
      .sort((a, b) => a - b);

    result[route] = {
      route,
      total_samples: normalLogs.length,
      ...(excludedHolidays > 0 ? { excluded_holiday_samples: excludedHolidays } : {}),
      dry_samples: dryRides.length,
      dry_median_ride_minutes: dryRides.length > 0 ? quantileSorted(dryRides, 0.5) : null,
      dry_min_ride_minutes: dryRides.length > 0 ? dryRides[0]! : null,
      dry_max_ride_minutes: dryRides.length > 0 ? dryRides[dryRides.length - 1]! : null,
      rainy_samples: rainyRides.length,
      rainy_median_ride_minutes: rainyRides.length > 0 ? quantileSorted(rainyRides, 0.5) : null,
      rainy_min_ride_minutes: rainyRides.length > 0 ? rainyRides[0]! : null,
      rainy_max_ride_minutes: rainyRides.length > 0 ? rainyRides[rainyRides.length - 1]! : null,
    };
  }
  return result;
}

export async function getCalibrationSummary(
  env: Env,
  profile: CommuteProfile | null,
  profileId = "to_work",
  nowFn: () => Date = () => new Date(),
) {
  const allLogs = await loadTripLogs(env, nowFn);
  const profileLogs = allLogs.filter((l) => l.profile_id === profileId);
  const dryLogs = profileLogs.filter((l) => l.rain_level === "none");
  const rainyLogs = profileLogs.filter((l) => l.rain_level !== "none");

  return {
    profile_id: profileId,
    retention_days: RETENTION_DAYS,
    p80_min_samples_required: P80_MIN_SAMPLES,
    total_samples: profileLogs.length,
    dry_stats: computeBucketStats(dryLogs, profile, false),
    rainy_stats: computeBucketStats(rainyLogs, profile, true),
    by_route: computeByRouteStats(profileLogs),
    recent_logs: profileLogs.slice(-10),
  };
}
