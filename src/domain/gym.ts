import type { Env, GymGearLocation, GymGearState } from "../types.js";
import { KvMirrorCache } from "../utils/kvMirror.js";
import { nowMacauIso } from "../utils/time.js";
import { ValidationError } from "../utils/validate.js";

export const KV_GYM_GEAR_KEY = "gym_gear_state_v1";
const STALE_HOURS_THRESHOLD = 24;

const LOCATION_LABELS: Record<GymGearLocation, string> = {
  home: "存放於家中",
  carried: "已攜帶出門",
  office: "存放於公司",
  unknown: "尚未記錄（待確認）",
};

interface StoredGymGear {
  location: GymGearLocation;
  updated_at: string;
  updated_epoch_ms: number;
  notes?: string;
}

const gymMirror = new KvMirrorCache(60_000);

export function normalizeGymLocation(value: unknown): GymGearLocation {
  if (typeof value !== "string") {
    throw new ValidationError("location must be one of: home, carried, office, unknown");
  }
  const v = value.trim().toLowerCase();
  if (v === "home" || v === "carried" || v === "office" || v === "unknown") {
    return v;
  }
  throw new ValidationError("location must be one of: home, carried, office, unknown");
}

export async function getGymGearState(
  env: Env,
  nowFn: () => Date = () => new Date(),
): Promise<GymGearState> {
  const kv = env.COMMUTE_KV;
  if (!kv) {
    return {
      location: "unknown",
      label_zh: LOCATION_LABELS.unknown,
      updated_at: null,
      age_hours: null,
      is_stale: true,
    };
  }

  try {
    const nowMs = nowFn().getTime();
    const cached = gymMirror.get(kv, nowMs);
    const raw = cached.hit ? cached.value : await kv.get(KV_GYM_GEAR_KEY);
    if (!raw) {
      return {
        location: "unknown",
        label_zh: LOCATION_LABELS.unknown,
        updated_at: null,
        age_hours: null,
        is_stale: true,
      };
    }

    const parsed = JSON.parse(raw) as StoredGymGear;
    const loc = normalizeGymLocation(parsed.location);
    const ageHours =
      typeof parsed.updated_epoch_ms === "number"
        ? Math.max(0, Math.round(((nowMs - parsed.updated_epoch_ms) / 3_600_000) * 10) / 10)
        : null;
    const isStale = loc === "unknown" || ageHours === null || ageHours > STALE_HOURS_THRESHOLD;

    return {
      location: loc,
      label_zh: LOCATION_LABELS[loc],
      updated_at: parsed.updated_at || null,
      age_hours: ageHours,
      is_stale: isStale,
      ...(parsed.notes ? { notes: parsed.notes } : {}),
    };
  } catch {
    return {
      location: "unknown",
      label_zh: LOCATION_LABELS.unknown,
      updated_at: null,
      age_hours: null,
      is_stale: true,
    };
  }
}

export async function setGymGearState(
  env: Env,
  input: {
    location: GymGearLocation;
    notes?: string;
  },
  nowFn: () => Date = () => new Date(),
): Promise<GymGearState> {
  if (!env.COMMUTE_KV) {
    throw new ValidationError("Cloud KV (COMMUTE_KV) is not configured on this Worker.");
  }
  const location = normalizeGymLocation(input.location);
  const now = nowFn();
  const notes =
    typeof input.notes === "string" && input.notes.trim()
      ? input.notes.trim().slice(0, 160)
      : undefined;

  const record: StoredGymGear = {
    location,
    updated_at: nowMacauIso(now),
    updated_epoch_ms: now.getTime(),
    ...(notes ? { notes } : {}),
  };

  const serialized = JSON.stringify(record);
  await env.COMMUTE_KV.put(KV_GYM_GEAR_KEY, serialized);
  gymMirror.set(env.COMMUTE_KV, serialized, now.getTime());

  return {
    location,
    label_zh: LOCATION_LABELS[location],
    updated_at: record.updated_at,
    age_hours: 0,
    is_stale: location === "unknown",
    ...(notes ? { notes } : {}),
  };
}
