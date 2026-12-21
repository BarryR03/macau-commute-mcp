import type {
  CommuteRainPeriods,
  FetchLike,
  Language,
  PeriodRainSummary,
  RainLevel,
  WeatherForecastToday,
  WeatherSnapshot,
} from "../types.js";
import { BoundedTtlCache } from "../utils/cache.js";
import { nowMacauIso } from "../utils/time.js";
import { UpstreamError } from "./dsat.js";

const SMG_BASE_URL = "https://xml.smg.gov.mo";
const OPEN_METEO_MACAU_URL =
  "https://api.open-meteo.com/v1/forecast?latitude=22.1987&longitude=113.5439&hourly=precipitation,precipitation_probability&timezone=Asia%2FMacau&forecast_days=2";

const WEATHER_TTL_MS = 5 * 60 * 1000;
const WEATHER_STALE_FALLBACK_MS = 30 * 60 * 1000;
const FORECAST_TTL_MS = 20 * 60 * 1000;
const MAX_PAYLOAD_BYTES = 512 * 1024;
const TIMEOUT_MS = 10_000;

export const RAIN_LABELS_ZH: Record<RainLevel, string> = {
  none: "無雨",
  light: "微雨",
  moderate: "中雨",
  heavy: "大雨",
};

const RAIN_RANK: Record<RainLevel, number> = {
  none: 0,
  light: 1,
  moderate: 2,
  heavy: 3,
};

export function maxRainLevel(a: RainLevel, b: RainLevel): RainLevel {
  return RAIN_RANK[a] >= RAIN_RANK[b] ? a : b;
}

export function classifyRainMmAndProb(precipMmPerHour: number, probPct: number): RainLevel {
  if (precipMmPerHour >= 7.0) return "heavy";
  if (precipMmPerHour >= 1.5) return "moderate";
  if (precipMmPerHour >= 0.2 || (probPct >= 65 && precipMmPerHour >= 0.1) || probPct >= 80) {
    return "light";
  }
  return "none";
}

export function classifyRainFromDescription(desc: string | null): RainLevel {
  if (!desc) return "none";
  const d = desc.toLowerCase();
  if (
    ["暴雨", "大雨", "狂風雷暴", "雷雨", "heavy rain", "rainstorm", "downpour"].some((k) =>
      d.includes(k),
    )
  ) {
    return "heavy";
  }
  if (["中雨", "雷暴", "陣雨", "驟雨", "shower", "thunderstorm", "rain"].some((k) => d.includes(k))) {
    if (["幾陣", "微", "毛毛", "light", "drizzle", "patchy"].some((k) => d.includes(k))) {
      return "light";
    }
    return "moderate";
  }
  if (["微雨", "毛毛雨", "小雨", "有雨", "drizzle", "chuva"].some((k) => d.includes(k))) {
    return "light";
  }
  return "none";
}

function smgPrefix(language: Language): "c" | "e" | "p" {
  if (language === "en") return "e";
  if (language === "pt") return "p";
  return "c";
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .trim();
}

export function extractTag(xml: string, tag: string): string | null {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, "i");
  const match = re.exec(xml);
  return match?.[1] !== undefined ? decodeXmlEntities(match[1]) : null;
}

export function extractAllTags(xml: string, tag: string): string[] {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, "gi");
  const results: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = re.exec(xml)) !== null) {
    if (match[1] !== undefined) results.push(match[1]);
  }
  return results;
}

function parseNumber(text: string | null): number | null {
  if (!text) return null;
  const cleaned = text.replace(/[^\d.+-]/g, "");
  if (!cleaned) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

function parseNestedValue(block: string | null): number | null {
  if (!block) return null;
  return parseNumber(extractTag(block, "Value") ?? block);
}

interface OpenMeteoPayload {
  hourly?: {
    time?: string[];
    precipitation?: number[];
    precipitation_probability?: number[];
  };
}

function summarizeWindow(
  label: string,
  targetDate: string,
  startHour: number,
  endHourInclusive: number,
  payload: OpenMeteoPayload,
): PeriodRainSummary {
  const times = payload.hourly?.time ?? [];
  const precips = payload.hourly?.precipitation ?? [];
  const probs = payload.hourly?.precipitation_probability ?? [];

  let maxMm = 0;
  let maxProb = 0;
  let worst: RainLevel = "none";

  for (let i = 0; i < times.length; i++) {
    const t = times[i] ?? "";
    if (!t.startsWith(targetDate)) continue;
    const hourPart = Number(t.slice(11, 13));
    if (!Number.isFinite(hourPart) || hourPart < startHour || hourPart > endHourInclusive) {
      continue;
    }
    const mm = Number(precips[i] ?? 0);
    const prob = Number(probs[i] ?? 0);
    if (mm > maxMm) maxMm = mm;
    if (prob > maxProb) maxProb = prob;
    worst = maxRainLevel(worst, classifyRainMmAndProb(mm, prob));
  }

  return {
    window: label,
    rain_level: worst,
    rain_label_zh: RAIN_LABELS_ZH[worst],
    max_precip_mm: Math.round(maxMm * 10) / 10,
    max_prob_pct: Math.round(maxProb),
  };
}

export function evaluateUmbrellaForPeriods(
  periods: CommuteRainPeriods | null,
  currentRain: RainLevel = "none",
  forecastDesc: string | null = null,
  humidityPct: number | null = null,
): "yes" | "maybe" | "no" {
  const forecastRain = classifyRainFromDescription(forecastDesc);
  const periodMax = periods
    ? [
        periods.morning.rain_level,
        periods.midday.rain_level,
        periods.off_work.rain_level,
        periods.evening.rain_level,
      ].reduce(maxRainLevel, "none" as RainLevel)
    : "none";
  const overallMax = [currentRain, forecastRain, periodMax].reduce(
    maxRainLevel,
    "none" as RainLevel,
  );
  if (overallMax === "heavy" || overallMax === "moderate" || overallMax === "light") {
    return "yes";
  }
  if ((humidityPct ?? 0) >= 88) {
    return "maybe";
  }
  return "no";
}

export function evaluateCommuteWeatherAdvice(
  currentRain: RainLevel,
  periods: CommuteRainPeriods | null,
  forecastDesc: string | null,
  temperatureC: number | null,
  humidityPct: number | null,
  windSpeedKmh: number | null,
): { umbrella_needed: "yes" | "maybe" | "no"; advisories: string[] } {
  const advisories: string[] = [];
  const forecastRain = classifyRainFromDescription(forecastDesc);
  const periodMax = periods
    ? [
        periods.morning.rain_level,
        periods.midday.rain_level,
        periods.off_work.rain_level,
        periods.evening.rain_level,
      ].reduce(maxRainLevel, "none" as RainLevel)
    : "none";

  const overallMax = [currentRain, forecastRain, periodMax].reduce(maxRainLevel, "none" as RainLevel);

  let umbrella: "yes" | "maybe" | "no" = "no";
  if (overallMax === "heavy" || overallMax === "moderate") {
    umbrella = "yes";
    advisories.push(`預報或實況有${RAIN_LABELS_ZH[overallMax]}，出門務必攜帶雨傘。`);
  } else if (overallMax === "light") {
    umbrella = "yes";
    advisories.push("部分時段有微雨或陣雨機率高，建議攜帶雨傘。");
  } else if ((humidityPct ?? 0) >= 88) {
    umbrella = "maybe";
    advisories.push("濕度偏高，建議備一把輕便折疊傘。");
  }

  if (temperatureC !== null) {
    if (temperatureC >= 32) {
      advisories.push("氣溫炎熱，候車注意防曬與補充水分。");
    } else if (temperatureC <= 15) {
      advisories.push("氣溫偏涼，出門建議加穿外套。");
    }
  }

  if (windSpeedKmh !== null && windSpeedKmh >= 35) {
    advisories.push("風勢較大，過橋路段或空曠車站請注意防風。");
  }

  if (advisories.length === 0) {
    advisories.push("天氣大致穩定，無特別出行警示。");
  }

  return { umbrella_needed: umbrella, advisories };
}

export interface SmgWeatherProviderOptions {
  fetchFn?: FetchLike;
  cache?: BoundedTtlCache<string>;
  sleepFn?: (ms: number) => Promise<void>;
  nowFn?: () => Date;
}

export class SmgWeatherProvider {
  private readonly fetchFn: FetchLike;
  private readonly cache: BoundedTtlCache<string>;
  private readonly staleStore: BoundedTtlCache<{ text: string; fetchedAtIso: string }>;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly nowFn: () => Date;
  public lastSuccessAt: string | null = null;
  public lastError: string | null = null;

  constructor(options: SmgWeatherProviderOptions = {}) {
    this.nowFn = options.nowFn ?? (() => new Date());
    const nowMs = () => this.nowFn().getTime();
    this.fetchFn = options.fetchFn ?? ((input, init) => fetch(input, init));
    this.cache = options.cache ?? new BoundedTtlCache<string>(32, nowMs);
    this.staleStore = new BoundedTtlCache<{ text: string; fetchedAtIso: string }>(32, nowMs);
    this.sleepFn = options.sleepFn ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  private async fetchText(
    url: string,
    ttlMs: number,
    accept: string,
    allowStaleFallback = false,
  ): Promise<{ text: string; stale: boolean; lastUpdatedAt: string }> {
    try {
      const text = await this.cache.getOrLoad(url, ttlMs, async () => {
        let lastErr: unknown;
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
            let response: Response;
            try {
              response = await this.fetchFn(url, {
                method: "GET",
                headers: { Accept: accept },
                signal: controller.signal,
              });
            } finally {
              clearTimeout(timer);
            }

            if (!response.ok) {
              throw new UpstreamError(`Weather upstream HTTP ${response.status}`, {
                retryable: response.status >= 500 || response.status === 429,
                statusCode: response.status,
              });
            }

            const body = await response.text();
            if (new TextEncoder().encode(body).byteLength > MAX_PAYLOAD_BYTES) {
              throw new UpstreamError("Weather response exceeded size limit", { retryable: false });
            }

            this.staleStore.set(
              url,
              { text: body, fetchedAtIso: nowMacauIso(this.nowFn()) },
              WEATHER_STALE_FALLBACK_MS,
            );
            return body;
          } catch (err) {
            lastErr = err;
            const retryable = err instanceof UpstreamError ? err.retryable : true;
            if (attempt === 0 && retryable) {
              await this.sleepFn(350);
              continue;
            }
            break;
          }
        }
        throw lastErr instanceof Error ? lastErr : new UpstreamError(String(lastErr));
      });
      const snap = this.staleStore.get(url);
      return { text, stale: false, lastUpdatedAt: snap?.fetchedAtIso ?? nowMacauIso(this.nowFn()) };
    } catch (err) {
      if (allowStaleFallback) {
        const snap = this.staleStore.get(url);
        if (snap) {
          return { text: snap.text, stale: true, lastUpdatedAt: snap.fetchedAtIso };
        }
      }
      throw err;
    }
  }

  async getWeather(language: Language = "zh-tw"): Promise<WeatherSnapshot> {
    const prefix = smgPrefix(language);
    const briefUrl = `${SMG_BASE_URL}/${prefix}_actual_brief.xml`;
    const forecastUrl = `${SMG_BASE_URL}/${prefix}_7daysforecast.xml`;
    const now = this.nowFn();
    const macauIso = nowMacauIso(now);

    const warnings: string[] = [];
    let briefXml: string;
    try {
      const briefRes = await this.fetchText(
        briefUrl,
        WEATHER_TTL_MS,
        "application/xml, text/xml, */*",
        true,
      );
      briefXml = briefRes.text;
      if (briefRes.stale) {
        warnings.push(`SMG live weather refresh failed; showing cached reading from ${briefRes.lastUpdatedAt} (stale=true).`);
      } else {
        this.lastSuccessAt = macauIso;
        this.lastError = null;
      }
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      throw err;
    }

    const customBlock = extractTag(briefXml, "Custom") ?? briefXml;
    const validFor = extractTag(customBlock, "ValidFor") ?? extractTag(briefXml, "SysPubdate");
    const tempBlock = extractTag(customBlock, "Temperature");
    const humBlock = extractTag(customBlock, "Humidity");
    const windSpeedBlock = extractTag(customBlock, "WindSpeed");
    const windDirBlock = extractTag(customBlock, "WindDirection");
    const iconBlock = extractTag(customBlock, "Icon");

    const temperatureC = parseNestedValue(tempBlock);
    const humidityPct = parseNestedValue(humBlock);
    const windSpeedKmh = parseNestedValue(windSpeedBlock);
    const windSpeedDesc = windSpeedBlock ? extractTag(windSpeedBlock, "WindSpeedDescription") : null;
    const windDirection = windDirBlock ? extractTag(windDirBlock, "Value") : null;
    const windDirectionDesc = windDirBlock ? extractTag(windDirBlock, "WindDescription") : null;
    const weatherDescription =
      (iconBlock ? extractTag(iconBlock, "IconDescription") : null) ??
      extractTag(customBlock, "WeatherDescription");
    const weatherStatusCode = extractTag(customBlock, "WeatherStatus");
    const feelsLike = extractTag(customBlock, "FeelsLikeDescription");

    const currentRainLevel = classifyRainFromDescription(weatherDescription);
    let todayForecast: WeatherForecastToday | null = null;

    const [smgForecastRes, openMeteoRes] = await Promise.allSettled([
      this.fetchText(forecastUrl, FORECAST_TTL_MS, "application/xml, text/xml, */*", true),
      this.fetchText(OPEN_METEO_MACAU_URL, FORECAST_TTL_MS, "application/json", true),
    ]);

    if (smgForecastRes.status === "fulfilled") {
      const dayBlocks = extractAllTags(smgForecastRes.value.text, "WeatherForecast");
      const firstDay = dayBlocks[0];
      if (firstDay) {
        const temps = extractAllTags(firstDay, "Temperature");
        let minTemp: number | null = null;
        let maxTemp: number | null = null;
        for (const t of temps) {
          const type = extractTag(t, "Type");
          const val = parseNumber(extractTag(t, "Value"));
          if (type === "1") maxTemp = val;
          else if (type === "2") minTemp = val;
        }
        const hums = extractAllTags(firstDay, "Humidity");
        let minHum: number | null = null;
        let maxHum: number | null = null;
        for (const h of hums) {
          const type = extractTag(h, "Type");
          const val = parseNumber(extractTag(h, "Value"));
          if (type === "1") maxHum = val;
          else if (type === "2") minHum = val;
        }
        todayForecast = {
          date: extractTag(firstDay, "ValidFor"),
          min_temp_c: minTemp,
          max_temp_c: maxTemp,
          min_humidity_pct: minHum,
          max_humidity_pct: maxHum,
          description:
            extractTag(firstDay, "WeatherDescription") ??
            extractTag(firstDay, "Description"),
        };
      }
    } else {
      warnings.push(`7-day forecast unavailable: ${smgForecastRes.reason?.message ?? String(smgForecastRes.reason)}`);
    }

    let rainPeriods: CommuteRainPeriods | null = null;
    let tomorrowRainPeriods: CommuteRainPeriods | null = null;
    if (openMeteoRes.status === "fulfilled") {
      try {
        const parsed = JSON.parse(openMeteoRes.value.text) as OpenMeteoPayload;
        const currentHour = Number(macauIso.slice(11, 13));
        const todayDate = macauIso.slice(0, 10);
        const dates = Array.from(
          new Set((parsed.hourly?.time ?? []).map((t) => t.slice(0, 10)).filter(Boolean)),
        );
        const d0 = dates.find((d) => d === todayDate) ?? dates[0] ?? todayDate;
        const d1 = dates.find((d) => d > d0);

        const buildPeriods = (dateStr: string, applyLiveMorning: boolean): CommuteRainPeriods => {
          const morning = summarizeWindow("07:00-09:00", dateStr, 7, 9, parsed);
          if (applyLiveMorning && currentHour >= 6 && currentHour <= 9) {
            morning.rain_level = maxRainLevel(morning.rain_level, currentRainLevel);
            morning.rain_label_zh = RAIN_LABELS_ZH[morning.rain_level];
          }
          return {
            target_date: dateStr,
            source: "Open-Meteo hourly precipitation forecast for Macao (supplementing SMG live feed)",
            morning,
            midday: summarizeWindow("12:00-14:00", dateStr, 12, 14, parsed),
            off_work: summarizeWindow("17:00-19:00", dateStr, 17, 19, parsed),
            evening: summarizeWindow("19:00-22:00", dateStr, 19, 22, parsed),
          };
        };

        const todayPeriods = buildPeriods(d0, true);
        if (d1) {
          tomorrowRainPeriods = buildPeriods(d1, false);
        }
        rainPeriods = currentHour >= 21 && tomorrowRainPeriods ? tomorrowRainPeriods : todayPeriods;
      } catch {
        warnings.push("Hourly precipitation breakdown could not be parsed.");
      }
    }

    const { umbrella_needed, advisories } = evaluateCommuteWeatherAdvice(
      currentRainLevel,
      rainPeriods,
      todayForecast?.description ?? null,
      temperatureC,
      humidityPct,
      windSpeedKmh,
    );

    return {
      source: "Macao Meteorological and Geophysical Bureau (SMG) XML open data",
      language,
      checked_at: macauIso,
      valid_for: validFor,
      temperature_c: temperatureC,
      humidity_pct: humidityPct,
      wind_speed_kmh: windSpeedKmh,
      wind_speed_desc: windSpeedDesc,
      wind_direction: windDirection,
      wind_direction_desc: windDirectionDesc,
      weather_description: weatherDescription,
      weather_status_code: weatherStatusCode,
      feels_like: feelsLike,
      current_rain_level: currentRainLevel,
      current_rain_label_zh: RAIN_LABELS_ZH[currentRainLevel],
      today_forecast: todayForecast,
      rain_periods: rainPeriods,
      tomorrow_rain_periods: tomorrowRainPeriods,
      umbrella_needed,
      advisories,
      warnings,
    };
  }
}
