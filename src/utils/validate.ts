import type { Language } from "../types.js";

const ROUTE_RE = /^[A-Za-z0-9]{1,6}$/;
const STOP_RE = /^[A-Za-z][0-9]+(?:\/[0-9]+)?$/;
const LANGUAGES: ReadonlySet<Language> = new Set(["zh-tw", "zh-cn", "en", "pt"]);

export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ValidationError";
  }
}

export function normalizeRoute(route: unknown): string {
  if (typeof route !== "string") {
    throw new ValidationError("route must be a Macau bus route such as 25, 50, 25B or MT4");
  }
  const trimmed = route.trim().toUpperCase();
  if (!ROUTE_RE.test(trimmed)) {
    throw new ValidationError("route must be a Macau bus route such as 25, 50, 25B or MT4");
  }
  return trimmed;
}

export function normalizeStopCode(stopCode: unknown): string {
  if (typeof stopCode !== "string") {
    throw new ValidationError("stop_code must be a DSAT stop code such as M1/13 or M172/14");
  }
  const trimmed = stopCode.trim().toUpperCase();
  if (!STOP_RE.test(trimmed)) {
    throw new ValidationError("stop_code must be a DSAT stop code such as M1/13 or M172/14");
  }
  return trimmed;
}

export function normalizeDirection(direction: unknown): 0 | 1 {
  if (direction === 0 || direction === 1) {
    return direction;
  }
  if (direction === "0") return 0;
  if (direction === "1") return 1;
  throw new ValidationError("direction must be 0 or 1");
}

export function normalizeLanguage(language: unknown, fallback: Language = "zh-tw"): Language {
  if (language === undefined || language === null) {
    return fallback;
  }
  if (typeof language !== "string") {
    throw new ValidationError("language must be one of en, pt, zh-cn, zh-tw");
  }
  const normalized = language.trim().toLowerCase() as Language;
  if (!LANGUAGES.has(normalized)) {
    throw new ValidationError("language must be one of en, pt, zh-cn, zh-tw");
  }
  return normalized;
}

export function normalizeLimit(limit: unknown, fallback = 3): number {
  if (limit === undefined || limit === null) {
    return fallback;
  }
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 10) {
    throw new ValidationError("limit must be an integer from 1 to 10");
  }
  return limit;
}

export function baseStopCode(stopCode: string): string {
  const idx = stopCode.indexOf("/");
  return idx === -1 ? stopCode : stopCode.slice(0, idx);
}

export function parseOptionalInt(value: unknown): number | null {
  if (value === undefined || value === null || value === "") {
    return null;
  }
  const num = Number(String(value).trim());
  if (!Number.isFinite(num)) {
    return null;
  }
  return Math.trunc(num);
}
