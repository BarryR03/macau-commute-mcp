import type { DsatProvider } from "../providers/dsat.js";
import {
  evaluateUmbrellaForPeriods,
  RAIN_LABELS_ZH,
  maxRainLevel,
  type SmgWeatherProvider,
} from "../providers/smg.js";
import type {
  CommuteBriefingResult,
  CommuteProfile,
  CommuteTripLog,
  CompareResult,
  DepartureRecommendation,
  Env,
  GymDecisionAdvice,
  GymGearState,
  Language,
  RainLevel,
  WeatherSnapshot,
} from "../types.js";
import { nowMacauIso } from "../utils/time.js";
import { normalizeLanguage } from "../utils/validate.js";
import { compareProfileOptions } from "./arrivals.js";
import { computeBucketStats, loadTripLogs, parseHhMmToMinutes } from "./calibration.js";
import { getGymGearState } from "./gym.js";
import { resolveCommuteProfileAsync } from "./profiles.js";

function selectRelevantRainPeriods(
  profile: CommuteProfile,
  weather: WeatherSnapshot | null,
  macauIso: string,
  tripLogs: CommuteTripLog[] = [],
) {
  const todayDate = macauIso.slice(0, 10);
  const hour = Number(macauIso.slice(11, 13));
  const minute = Number(macauIso.slice(14, 16));
  const nowMinutes = hour * 60 + minute;
  const pastMorningCommute = nowMinutes >= 9 * 60 + 30;

  const hasCompletedTodayTrip =
    profile.id === "to_work" &&
    tripLogs.some((l) => {
      if (l.profile_id !== profile.id || l.date !== todayDate) return false;
      try {
        return nowMinutes >= parseHhMmToMinutes(l.arrived_at);
      } catch {
        return true;
      }
    });

  const isMorningDone = profile.id === "to_work" && (pastMorningCommute || hasCompletedTodayTrip);

  if (!weather) {
    return {
      periods: null,
      isNextDayPreview: isMorningDone,
      morningDoneByTripLog: hasCompletedTodayTrip,
    };
  }

  if (isMorningDone) {
    return {
      periods: weather.tomorrow_rain_periods ?? null,
      isNextDayPreview: true,
      morningDoneByTripLog: hasCompletedTodayTrip,
    };
  }

  return {
    periods: weather.rain_periods,
    isNextDayPreview: Boolean(
      weather.rain_periods && weather.rain_periods.target_date > todayDate,
    ),
    morningDoneByTripLog: false,
  };
}

function computeMorningDeparturePlan(
  profile: CommuteProfile,
  weather: WeatherSnapshot | null,
  macauIso: string,
  tripLogs: Awaited<ReturnType<typeof loadTripLogs>>,
): DepartureRecommendation | null {
  if (!profile.target_arrival_time && !profile.rainy_departure_time && !profile.dry_departure_time) {
    return null;
  }

  const { periods, isNextDayPreview, morningDoneByTripLog } = selectRelevantRainPeriods(
    profile,
    weather,
    macauIso,
    tripLogs,
  );
  const morningRain: RainLevel = periods
    ? isNextDayPreview
      ? periods.morning.rain_level
      : maxRainLevel(weather?.current_rain_level ?? "none", periods.morning.rain_level)
    : isNextDayPreview
      ? "none"
      : (weather?.current_rain_level ?? "none");
  const isRainy = morningRain !== "none";
  const doneNote = morningDoneByTripLog ? "今日上班通勤已記錄完成；" : "";
  const dayPrefix = isNextDayPreview
    ? periods
      ? `${doneNote}明日（${periods.target_date}）`
      : `${doneNote}明日`
    : "";

  const profileLogs = tripLogs.filter((l) => l.profile_id === profile.id);
  const bucketLogs = profileLogs.filter((l) =>
    isRainy ? l.rain_level !== "none" : l.rain_level === "none",
  );
  const stats = computeBucketStats(bucketLogs, profile, isRainy);

  const recommended =
    stats.recommended_departure_time ??
    (isRainy ? (profile.rainy_departure_time ?? "08:10") : (profile.dry_departure_time ?? "08:20"));
  const target = profile.target_arrival_time ?? "09:00";
  const rainLabel = RAIN_LABELS_ZH[morningRain];

  let confidence: DepartureRecommendation["confidence"] = "medium";
  let windowStr = `約 ${target} 前到達`;
  let reasoning: string;

  if (stats.basis === "p80_calibrated" && stats.p80_ride_minutes !== null) {
    confidence = "high";
    windowStr = `約八成機會於 ${target} 前到達（車程中位數 ${stats.median_ride_minutes} 分鐘，P80 ${stats.p80_ride_minutes} 分鐘）`;
    reasoning = `${dayPrefix}早高峰天氣為${rainLabel}；依已累積 ${stats.sample_count} 次同類天氣通勤紀錄（第 80 百分位車程 ${stats.p80_ride_minutes} 分鐘 + 步行候車緩衝），建議 ${recommended} 出門。`;
  } else if (stats.basis === "small_sample_median" && stats.median_ride_minutes !== null) {
    confidence = "medium";
    const rangeText =
      stats.min_ride_minutes === stats.max_ride_minutes
        ? `實測車程 ${stats.median_ride_minutes} 分鐘`
        : `車程範圍 ${stats.min_ride_minutes}–${stats.max_ride_minutes} 分鐘`;
    windowStr = `預計 ${target} 左右到達（${rangeText}）`;
    reasoning = `${dayPrefix}早高峰天氣為${rainLabel}；目前同類天氣樣本 ${stats.sample_count} 筆（未滿 8 筆不硬算百分位，車程中位數 ${stats.median_ride_minutes} 分鐘），結合經驗基準建議 ${recommended} 出門。`;
  } else {
    confidence = weather ? "medium" : "low";
    reasoning = isRainy
      ? `${dayPrefix}早上預報或實況有雨（${rainLabel}），路況與車流較慢，依通勤經驗建議提早於 ${recommended} 出門（目標 ${target} 前到達）。`
      : `${dayPrefix}早上預報無雨，依通勤經驗建議 ${recommended} 出門（目標 ${target} 前到達）。`;
  }

  let minutesUntilDeparture: number | null = null;
  if (!isNextDayPreview && recommended) {
    try {
      const nowMin = parseHhMmToMinutes(macauIso.slice(11, 16));
      const recMin = parseHhMmToMinutes(recommended);
      minutesUntilDeparture = recMin - nowMin;
    } catch {
      minutesUntilDeparture = null;
    }
  }

  return {
    recommended_departure_time: recommended,
    minutes_until_departure: minutesUntilDeparture,
    target_arrival_time: target,
    expected_arrival_window: windowStr,
    confidence,
    basis: stats.basis,
    rain_level_used: morningRain,
    reasoning,
  };
}

function formatHomeFallbackPhrase(homeProfile: CommuteProfile | null): {
  full: string;
  short: string;
} {
  if (!homeProfile) {
    return { full: "直接回家", short: "改為直接回家" };
  }
  const stopLabel = homeProfile.stop_name
    ? `${homeProfile.stop_name}（${homeProfile.stop_code}）`
    : homeProfile.stop_code;
  const routesText = homeProfile.routes.length > 0 ? homeProfile.routes.join("/") : "回家路線";
  return {
    full: `到 ${stopLabel} 搭 ${routesText} 直接回家`,
    short: `改搭 ${routesText} 直接回家`,
  };
}

function evaluateGymDecision(
  profile: CommuteProfile,
  hasGymProfileConfigured: boolean,
  homeProfile: CommuteProfile | null,
  gymGear: GymGearState,
  weather: WeatherSnapshot | null,
  macauIso: string,
  tripLogs: CommuteTripLog[],
): GymDecisionAdvice | null {
  const isMorningWorkCommute = profile.id === "to_work";
  const isGymCommute = Boolean(profile.requires_gym_gear || profile.id === "to_gym");

  if (!isMorningWorkCommute && !isGymCommute) {
    return null;
  }

  const { periods, isNextDayPreview } = selectRelevantRainPeriods(
    profile,
    weather,
    macauIso,
    tripLogs,
  );
  const morningRain: RainLevel = periods?.morning.rain_level ?? weather?.current_rain_level ?? "none";
  const offWorkRain: RainLevel = periods
    ? maxRainLevel(periods.off_work.rain_level, periods.evening.rain_level)
    : (weather?.current_rain_level ?? "none");
  const dayWord = isNextDayPreview ? "明日" : "今天";

  const staleWarning = gymGear.is_stale
    ? "（註：健身用品位置超過 24 小時未更新或尚未記錄，出門前請順手確認）"
    : "";

  // Case A: Morning commute to work — help decide whether to carry gym gear to office!
  if (isMorningWorkCommute) {
    if (!hasGymProfileConfigured) return null;

    if (gymGear.location === "office" && !gymGear.is_stale) {
      return {
        gym_gear: gymGear,
        recommended_action: "gear_already_at_office",
        needs_user_decision: false,
        reasoning: `健身用品已存放於公司；下班時段預報為${RAIN_LABELS_ZH[offWorkRain]}，早上無需額外攜帶健身袋。`,
      };
    }

    // Grey zone 1: Morning heavy/moderate rain, but off-work dry or light rain
    if ((morningRain === "heavy" || morningRain === "moderate") && (offWorkRain === "none" || offWorkRain === "light")) {
      const q = `${dayWord}早上雨勢較大（${RAIN_LABELS_ZH[morningRain]}），但下班時段預報為${RAIN_LABELS_ZH[offWorkRain]}；${dayWord}是否仍要帶健身用品回公司？${staleWarning}`;
      return {
        gym_gear: gymGear,
        recommended_action: "ask_user",
        needs_user_decision: true,
        decision_question: q,
        reasoning: q,
      };
    }

    // Grey zone 2: Morning dry, but afternoon/evening rain expected — user may still bring gear to store at office
    if (morningRain === "none" && (offWorkRain === "moderate" || offWorkRain === "heavy")) {
      const q = `${dayWord}早上無雨，但下班及晚間預報有${RAIN_LABELS_ZH[offWorkRain]}（多數不適合去健身）；是否仍想趁早上無雨先把健身用品帶回公司存放？${staleWarning}`;
      return {
        gym_gear: gymGear,
        recommended_action: "ask_user",
        needs_user_decision: true,
        decision_question: q,
        reasoning: q,
      };
    }

    if (offWorkRain === "moderate" || offWorkRain === "heavy") {
      return {
        gym_gear: gymGear,
        recommended_action: "not_applicable",
        needs_user_decision: false,
        reasoning: `早晚皆有明顯降雨（下班預報${RAIN_LABELS_ZH[offWorkRain]}），一般不便前往健身，早上可不必帶健身袋。`,
      };
    }

    return {
      gym_gear: gymGear,
      recommended_action: "bring_gear_to_office",
      needs_user_decision: gymGear.is_stale,
      ...(gymGear.is_stale
        ? { decision_question: `下班預報${RAIN_LABELS_ZH[offWorkRain]}適合健身，請確認今天是否攜帶健身用品出門（或其實已放在公司）？` }
        : {}),
      reasoning: `下班時段預報${RAIN_LABELS_ZH[offWorkRain]}適合前往健身房，目前健身用品狀態為「${gymGear.label_zh}」，記得攜帶健身用品出門${staleWarning}。`,
    };
  }

  // Case B: Off-work commute to gym (fully dynamic from saved profile & homeProfile)
  const homePhrase = formatHomeFallbackPhrase(homeProfile);
  const gymLabel = profile.label || "健身房";
  const gymRoutesText = profile.routes.length > 0 ? profile.routes.join("/") : "原定路線";
  const gymPreferredNote = profile.preferred_route ? `（優先搭 ${profile.preferred_route}）` : "";

  if (gymGear.location === "home" && !gymGear.is_stale) {
    const q = `紀錄顯示健身用品仍在「家中」（未帶到公司）；是否改為${homePhrase.full}，或其實你今天有帶健身用品？`;
    return {
      gym_gear: gymGear,
      recommended_action: "skip_gym_go_home",
      needs_user_decision: true,
      decision_question: q,
      reasoning: q,
    };
  }

  if (offWorkRain === "moderate" || offWorkRain === "heavy") {
    return {
      gym_gear: gymGear,
      recommended_action: "skip_gym_go_home",
      needs_user_decision: false,
      reasoning: `下班及晚間有明顯降雨（${RAIN_LABELS_ZH[offWorkRain]}），依你的習慣建議不去健身房，改為${homePhrase.full}。`,
    };
  }

  if (offWorkRain === "light" || morningRain === "heavy" || gymGear.is_stale) {
    const reasons: string[] = [];
    if (morningRain === "heavy") reasons.push("早上曾有大雨");
    if (offWorkRain === "light") reasons.push("下班時段有微雨");
    if (gymGear.is_stale) reasons.push(`健身用品狀態待確認（${gymGear.label_zh}）`);
    const q = `${reasons.join("、")}（目前下班雨勢：${RAIN_LABELS_ZH[offWorkRain]}）；今晚要照常搭 ${gymRoutesText} 前往「${gymLabel}」，還是${homePhrase.short}？`;
    return {
      gym_gear: gymGear,
      recommended_action: "ask_user",
      needs_user_decision: true,
      decision_question: q,
      reasoning: q,
    };
  }

  return {
    gym_gear: gymGear,
    recommended_action: "go_to_gym",
    needs_user_decision: false,
    reasoning: `下班時段無雨，且健身用品狀態為「${gymGear.label_zh}」，適合前往「${gymLabel}」${gymPreferredNote}。`,
  };
}

export async function buildCommuteBriefing(
  dsat: DsatProvider,
  smg: SmgWeatherProvider,
  env: Env,
  params: {
    profile?: string;
    language?: Language;
  } = {},
  nowFn: () => Date = () => new Date(),
): Promise<CommuteBriefingResult> {
  const defaultLang = normalizeLanguage(env.DEFAULT_LANGUAGE ?? "zh-tw");
  const language = normalizeLanguage(params.language ?? defaultLang);
  const profileId = params.profile?.trim() || "to_work";
  const { profile, allProfiles, usingDefaults, configError } = await resolveCommuteProfileAsync(
    env,
    profileId,
  );

  const [buses, weatherOutcome, gymGear, tripLogs] = await Promise.all([
    compareProfileOptions(
      dsat,
      profile.options,
      profile.preferred_route ?? null,
      language,
      nowFn,
      profile.walk_minutes_to_stop,
    ),
    smg
      .getWeather(language)
      .then((data) => ({ ok: true as const, data }))
      .catch((err) => ({
        ok: false as const,
        error: err instanceof Error ? err.message : String(err),
      })),
    getGymGearState(env, nowFn),
    loadTripLogs(env, nowFn),
  ]);

  const weather = weatherOutcome.ok ? weatherOutcome.data : null;
  const weatherError = weatherOutcome.ok ? undefined : weatherOutcome.error;

  const checkedAtIso = nowMacauIso(nowFn());
  const departurePlan = computeMorningDeparturePlan(profile, weather, checkedAtIso, tripLogs);
  const gymAdvice = evaluateGymDecision(
    profile,
    Boolean(allProfiles.to_gym),
    allProfiles.to_home ?? null,
    gymGear,
    weather,
    checkedAtIso,
    tripLogs,
  );

  // If checking `to_gym` and rain / missing gear suggests going home (or asking the user),
  // also fetch `to_home` concurrently so the assistant has both live options!
  let fallbackHomeBuses: CompareResult | undefined;
  if (
    (profile.id === "to_gym" || profile.requires_gym_gear) &&
    allProfiles.to_home &&
    gymAdvice &&
    (gymAdvice.recommended_action === "skip_gym_go_home" || gymAdvice.needs_user_decision)
  ) {
    try {
      fallbackHomeBuses = await compareProfileOptions(
        dsat,
        allProfiles.to_home.options,
        allProfiles.to_home.preferred_route ?? null,
        language,
        nowFn,
      );
    } catch {
      // Keep primary briefing intact if fallback query fails
    }
  }

  const decisionPrompts: string[] = [];
  if (gymAdvice?.needs_user_decision && gymAdvice.decision_question) {
    decisionPrompts.push(gymAdvice.decision_question);
  }
  const needsUserDecision = decisionPrompts.length > 0;

  const stopDisplay = profile.stop_name
    ? `${profile.stop_code}（${profile.stop_name}）`
    : profile.stop_code;
  const summaryParts: string[] = [`【${profile.label}】上車站 ${stopDisplay}`];

  const { periods: summaryPeriods, isNextDayPreview: summaryNextDay } = selectRelevantRainPeriods(
    profile,
    weather,
    checkedAtIso,
    tripLogs,
  );

  if (departurePlan?.recommended_departure_time) {
    const depPrefix = summaryNextDay ? "明日建議" : "建議";
    summaryParts.push(
      `${depPrefix} ${departurePlan.recommended_departure_time} 出門（目標 ${departurePlan.target_arrival_time ?? "09:00"} 到達）`,
    );
  }

  const formatOptionExtra = (route: string) => {
    const chosenOpt = profile.options.find((o) => o.route === route);
    return chosenOpt?.transfer
      ? `，${chosenOpt.transfer}`
      : chosenOpt?.walk_after_minutes
        ? `，落車步行約 ${chosenOpt.walk_after_minutes} 分鐘`
        : "";
  };

  if (buses.recommendation) {
    const walkMins = profile.walk_minutes_to_stop;
    if (typeof walkMins === "number" && walkMins >= 4 && buses.recommendation.stops_away <= 1) {
      const tightLabel =
        buses.recommendation.stops_away === 0
          ? `從家步行 ${walkMins} 分鐘恐趕不及`
          : `從家步行 ${walkMins} 分鐘非常趕`;
      const nearestPart = `即時最接近 ${buses.recommendation.route} 號（距離 ${buses.recommendation.stops_away} 站，${tightLabel}）`;
      if (buses.catchable_recommendation) {
        const catchExtra = formatOptionExtra(buses.catchable_recommendation.route);
        summaryParts.push(
          `${nearestPart}；從家出發建議改趕 ${buses.catchable_recommendation.route} 號（距離 ${buses.catchable_recommendation.stops_away} 站${catchExtra}）`,
        );
      } else {
        summaryParts.push(`${nearestPart}；暫未見下一班可穩趕車輛（>=2 站）`);
      }
    } else {
      const extraInfo = formatOptionExtra(buses.recommendation.route);
      summaryParts.push(
        `即時建議搭 ${buses.recommendation.route} 號（距離 ${buses.recommendation.stops_away} 站${extraInfo}）`,
      );
    }
  } else {
    summaryParts.push("目前候選路線暫無即將到站車輛");
  }

  if (weather) {
    const tempText = weather.temperature_c !== null ? `${weather.temperature_c}°C` : "氣溫未知";
    const descText = weather.weather_description ?? weather.current_rain_label_zh;
    const periodLabelPrefix = summaryNextDay ? "明日" : "";
    const periodText = summaryPeriods
      ? `，${periodLabelPrefix}早:${summaryPeriods.morning.rain_label_zh}/下班:${summaryPeriods.off_work.rain_label_zh}`
      : "";
    // When previewing tomorrow's morning commute, compute umbrella advice strictly from tomorrow's periods
    const effectiveUmbrella = summaryNextDay
      ? evaluateUmbrellaForPeriods(summaryPeriods, "none", null, null)
      : weather.umbrella_needed;
    const umbrellaText =
      effectiveUmbrella === "yes"
        ? "請帶傘"
        : effectiveUmbrella === "maybe"
          ? "建議備傘"
          : "暫無降雨警示";
    summaryParts.push(`澳門現時 ${tempText} ${descText}${periodText}（${umbrellaText}）`);
  } else {
    summaryParts.push("澳門天氣暫時無法取得");
  }

  if (gymAdvice && gymAdvice.recommended_action !== "not_applicable") {
    summaryParts.push(gymAdvice.reasoning);
  }
  if (fallbackHomeBuses?.recommendation) {
    summaryParts.push(
      `備案直接回家：${fallbackHomeBuses.recommendation.route} 號（${fallbackHomeBuses.stop_code}，距離 ${fallbackHomeBuses.recommendation.stops_away} 站）`,
    );
  }

  const notes: string[] = [];
  if (usingDefaults) {
    notes.push(
      "Currently using example commute profiles. Save your real profiles via save_commute_profile.",
    );
  }
  if (buses.stale) {
    notes.push("Warning: One or more DSAT bus results came from stale cache due to upstream error.");
  }
  if (configError) {
    notes.push(configError);
  }
  if (profile.notes) {
    notes.push(profile.notes);
  }

  return {
    profile,
    checked_at: nowMacauIso(nowFn()),
    summary: summaryParts.join("；"),
    needs_user_decision: needsUserDecision,
    decision_prompts: decisionPrompts,
    departure_plan: departurePlan,
    gym_advice: gymAdvice,
    buses,
    ...(fallbackHomeBuses ? { fallback_home_buses: fallbackHomeBuses } : {}),
    weather,
    ...(weatherError ? { weather_error: weatherError } : {}),
    notes,
  };
}
