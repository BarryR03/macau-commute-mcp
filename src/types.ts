export type Language = "zh-tw" | "zh-cn" | "en" | "pt";

export type RainLevel = "none" | "light" | "moderate" | "heavy";

export type CommuteDayType = "normal" | "school_holiday" | "public_holiday_eve";

export type GymGearLocation = "home" | "carried" | "office" | "unknown";

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface KvStoreLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface Env {
  /** Cloudflare Workers KV binding for cloud-persisted personal commute profiles & state. */
  COMMUTE_KV?: KvStoreLike;
  /** Passcode required on the OAuth 2.1 consent page. */
  OWNER_PASSCODE?: string;
  /** HMAC signing secret for OAuth tokens and client registrations (at least 16 chars). */
  TOKEN_SECRET?: string;
  /** Optional static Bearer token for direct personal clients (Cursor / Claude Code / curl). */
  PERSONAL_API_KEY?: string;
  /** Optional JSON map/array of personal commute profiles (seed fallback if KV is empty). */
  COMMUTE_PROFILES_JSON?: string;
  /** Default language for DSAT stop names and weather descriptions. */
  DEFAULT_LANGUAGE?: string;
  /** Optional flag for local development only ("true" disables auth when no secrets are set). */
  ALLOW_UNAUTHENTICATED_DEV?: string;
}

export interface RawDsatBus {
  busPlate?: string | null;
  busCode?: string | null;
  speed?: string | number | null;
  status?: string | number | null;
  passengerFlow?: string | number | null;
  isFacilities?: string | number | null;
}

export interface MergedStop {
  sequence: number;
  stop_code: string;
  stop_name: string | null;
  lane_name: string | null;
  suspended: boolean;
  buses: RawDsatBus[];
}

export interface RouteData {
  route: string;
  direction: 0 | 1;
  direction_requested: 0 | 1;
  direction_used: 0 | 1;
  language: Language;
  origin_stop_name: string | null;
  destination_stop_name: string | null;
  checked_at: string;
  last_updated_at: string;
  stale: boolean;
  stops: MergedStop[];
  warnings: string[];
  source: string;
}

export interface ArrivalItem {
  stops_away: number;
  matched_target_sequence: number;
  reported_stop_code: string;
  reported_stop_name: string | null;
  reported_sequence: number;
  plate: string | null;
  vehicle_code: string | null;
  speed_kmh: number | null;
  status_raw: string | number | null;
  passenger_flow_raw: string | number | null;
  accessible_facilities: boolean;
  at_origin_terminal: boolean;
  catchable_hint?: "likely_missed_from_home" | "tight_from_home" | "catchable";
}

export interface CandidateStop {
  sequence: number;
  stop_code: string;
  stop_name: string | null;
  lane_name: string | null;
  suspended: boolean;
}

export interface TargetStopInfo {
  stop_code: string;
  requested_stop_code: string;
  stop_name: string | null;
  lane_name: string | null;
  sequence: number;
  suspended: boolean;
  occurrences: number[];
}

export type ArrivalsStatus =
  | "ok"
  | "no_route_data"
  | "stop_not_on_route"
  | "ambiguous_stop_code"
  | "no_live_buses_reported"
  | "no_approaching_buses";

export interface ArrivalsResult {
  route: string;
  direction: 0 | 1;
  direction_requested: 0 | 1;
  direction_used: 0 | 1;
  destination_stop_name: string | null;
  circular: boolean;
  target_stop: TargetStopInfo | null;
  candidate_stops?: CandidateStop[];
  status: ArrivalsStatus;
  stale: boolean;
  last_updated_at: string;
  live_bus_count: number;
  arrivals: ArrivalItem[];
  checked_at: string;
  source: string;
  warnings: string[];
  notes: string[];
}

export interface CompareRecommendation {
  route: string;
  board_stop?: string;
  stops_away: number;
  basis: string;
  tie: boolean;
  preferred_route_applied: boolean;
}

export interface CompareResult {
  stop_code: string;
  direction: 0 | 1;
  stale: boolean;
  results: ArrivalsResult[];
  errors: Array<{ route: string; error: string }>;
  recommendation: CompareRecommendation | null;
  catchable_recommendation?: CompareRecommendation | null;
  checked_at: string;
  notes: string[];
}

export interface WeatherForecastToday {
  date: string | null;
  min_temp_c: number | null;
  max_temp_c: number | null;
  min_humidity_pct: number | null;
  max_humidity_pct: number | null;
  description: string | null;
}

export interface PeriodRainSummary {
  window: string;
  rain_level: RainLevel;
  rain_label_zh: string;
  max_precip_mm: number;
  max_prob_pct: number;
}

export interface CommuteRainPeriods {
  target_date: string;
  source: string;
  morning: PeriodRainSummary;
  midday: PeriodRainSummary;
  off_work: PeriodRainSummary;
  evening: PeriodRainSummary;
}

export interface WeatherSnapshot {
  source: string;
  language: Language;
  checked_at: string;
  valid_for: string | null;
  temperature_c: number | null;
  humidity_pct: number | null;
  wind_speed_kmh: number | null;
  wind_speed_desc: string | null;
  wind_direction: string | null;
  wind_direction_desc: string | null;
  weather_description: string | null;
  weather_status_code: string | null;
  feels_like: string | null;
  current_rain_level: RainLevel;
  current_rain_label_zh: string;
  today_forecast: WeatherForecastToday | null;
  rain_periods: CommuteRainPeriods | null;
  tomorrow_rain_periods?: CommuteRainPeriods | null;
  umbrella_needed: "yes" | "maybe" | "no";
  advisories: string[];
  warnings: string[];
}

export interface CommuteRouteOption {
  route: string;
  board_stop: string;
  board_stop_name?: string;
  alight_stop?: string;
  alight_stop_name?: string;
  direction?: 0 | 1;
  walk_after_minutes?: number;
  transfer?: string;
  preferred?: boolean;
}

export interface CommuteProfile {
  version: 2;
  id: string;
  label: string;
  /** Legacy v1 compatibility fields (auto-populated from options) */
  stop_code: string;
  stop_name?: string;
  routes: string[];
  direction: 0 | 1;
  preferred_route?: string;
  /** Profile v2 full journey fields */
  target_arrival_time?: string;
  walk_minutes_to_stop?: number;
  rainy_departure_time?: string;
  dry_departure_time?: string;
  requires_gym_gear?: boolean;
  options: CommuteRouteOption[];
  notes?: string;
  updated_at?: string;
}

export interface GymGearState {
  location: GymGearLocation;
  label_zh: string;
  updated_at: string | null;
  age_hours: number | null;
  is_stale: boolean;
  notes?: string;
}

export interface CommuteTripLog {
  id: string;
  date: string;
  profile_id: string;
  route: string;
  rain_level: RainLevel;
  day_type?: CommuteDayType;
  departed_home_at?: string;
  boarded_at: string;
  arrived_at: string;
  ride_minutes: number;
  door_to_door_minutes?: number;
  notes?: string;
  recorded_at: string;
}

export interface BucketStats {
  sample_count: number;
  excluded_holiday_samples?: number;
  excluded_inactive_route_samples?: number;
  median_ride_minutes: number | null;
  min_ride_minutes: number | null;
  max_ride_minutes: number | null;
  p80_ride_minutes: number | null;
  recommended_departure_time: string | null;
  basis: "experience_baseline" | "small_sample_median" | "p80_calibrated";
}

export interface RouteCalibrationStats {
  route: string;
  total_samples: number;
  excluded_holiday_samples?: number;
  dry_samples: number;
  dry_median_ride_minutes: number | null;
  dry_min_ride_minutes: number | null;
  dry_max_ride_minutes: number | null;
  rainy_samples: number;
  rainy_median_ride_minutes: number | null;
  rainy_min_ride_minutes: number | null;
  rainy_max_ride_minutes: number | null;
}

export interface DepartureRecommendation {
  recommended_departure_time: string | null;
  minutes_until_departure: number | null;
  target_arrival_time: string | null;
  expected_arrival_window: string | null;
  confidence: "low" | "medium" | "high";
  basis: "experience_baseline" | "small_sample_median" | "p80_calibrated" | "realtime_only";
  rain_level_used: RainLevel;
  reasoning: string;
}

export interface GymDecisionAdvice {
  gym_gear: GymGearState;
  recommended_action:
    | "bring_gear_to_office"
    | "gear_already_at_office"
    | "go_to_gym"
    | "skip_gym_go_home"
    | "ask_user"
    | "not_applicable";
  needs_user_decision: boolean;
  decision_question?: string;
  reasoning: string;
}

export interface CommuteBriefingResult {
  profile: CommuteProfile;
  checked_at: string;
  summary: string;
  needs_user_decision: boolean;
  decision_prompts: string[];
  departure_plan: DepartureRecommendation | null;
  gym_advice: GymDecisionAdvice | null;
  buses: CompareResult;
  fallback_home_buses?: CompareResult;
  weather: WeatherSnapshot | null;
  weather_error?: string;
  notes: string[];
}

export interface StopRouteMatch {
  route: string;
  direction: 0 | 1;
  sequence: number;
  origin_stop_name: string | null;
  destination_stop_name: string | null;
  circular: boolean;
}

export interface StopSearchMatch {
  stop_code: string;
  stop_name: string | null;
  lane_name: string | null;
  suspended: boolean;
  served_by: StopRouteMatch[];
}

export interface StopSearchResult {
  query: string;
  routes_checked: string[];
  matches: StopSearchMatch[];
  errors: Array<{ route: string; error: string }>;
  checked_at: string;
}

export interface NetworkStopEntry {
  tc: string;
  sc?: string;
  en?: string;
  lane?: string;
  lat?: number;
  lng?: number;
}

export interface NetworkRouteEntry {
  route: string;
  dir: 0 | 1;
  circular: boolean;
  origin: string;
  dest: string;
  stops: string[];
}

export interface MacauNetworkIndex {
  version: number;
  generated_at: string;
  source: string;
  route_count: number;
  route_dir_count: number;
  stop_count: number;
  stops: Record<string, NetworkStopEntry>;
  routes: NetworkRouteEntry[];
}

export interface NetworkStopRouteInfo {
  route: string;
  direction: 0 | 1;
  circular: boolean;
  origin: string;
  destination: string;
  sequence: number;
}

export interface NetworkStopSearchMatch {
  stop_code: string;
  stop_name: string;
  stop_name_sc?: string;
  stop_name_en?: string;
  lane_name?: string;
  served_by: NetworkStopRouteInfo[];
}

export interface NetworkStopSearchResult {
  query: string;
  total_matches: number;
  matches: NetworkStopSearchMatch[];
  index_generated_at: string;
  index_route_count: number;
  index_stop_count: number;
}

export interface DirectRouteMatch {
  route: string;
  direction: 0 | 1;
  circular: boolean;
  towards: string;
  board_stop: string;
  board_stop_name: string;
  alight_stop: string;
  alight_stop_name: string;
  stops_between: number;
  wrapped_circular?: boolean;
  origin_walk_m?: number;
  dest_walk_m?: number;
  walk_note?: string;
  live_next_stops_away?: number | null;
  live_bus_count?: number;
  live_status?: ArrivalsStatus;
  live_stale?: boolean;
}

export interface TransferRouteLeg {
  route: string;
  direction: 0 | 1;
  circular: boolean;
  towards: string;
  board_stop: string;
  board_stop_name: string;
  alight_stop: string;
  alight_stop_name: string;
  stops_between: number;
  live_next_stops_away?: number | null;
  live_bus_count?: number;
  live_active?: boolean;
  live_stale?: boolean;
}

export interface TransferRouteOption {
  leg1: TransferRouteLeg;
  leg2: TransferRouteLeg;
  transfer_hub_base: string;
  transfer_hub_name: string;
  same_stop_platform: boolean;
  transfer_walk_m?: number;
  origin_walk_m?: number;
  dest_walk_m?: number;
  detour_ratio?: number;
  total_stops: number;
  free_transfer_eligible: boolean;
}

export interface LrtRouteSuggestion {
  board_station: string;
  board_walk_m: number;
  alight_station: string;
  alight_walk_m: number;
  lines: string[];
  transfer_stations: string[];
  stops_count: number;
  summary: string;
}

export interface QuickDepartBusOption {
  route: string;
  direction: 0 | 1;
  board_stop: string;
  board_stop_name: string;
  walk_m: number;
  walk_min: number;
  alight_stop: string;
  alight_stop_name: string;
  ride_stops: number;
  dest_walk_m?: number;
  live_stops_away: number | null;
  live_bus_count?: number;
  live_stale?: boolean;
}

export interface QuickDepartStopGroup {
  stop_code: string;
  stop_name: string;
  walk_m: number;
  walk_min: number;
  buses: Array<{
    route: string;
    live_stops_away: number | null;
    ride_stops: number;
    alight_stop_name: string;
  }>;
}

export interface QuickDepartResult {
  origin_query: string;
  destination: string;
  destination_resolved_label: string;
  quick_summary: string;
  fastest_buses: QuickDepartBusOption[];
  by_stop: QuickDepartStopGroup[];
  lrt_option?: LrtRouteSuggestion;
  transfer_routes?: TransferRouteOption[];
  live_checked_routes: number;
  elapsed_ms: number;
  notes?: string[];
}

export interface DirectRouteSearchResult {
  origin_query: string;
  destination_query: string;
  matched_origin_stops?: Array<{ stop_code: string; stop_name: string }>;
  matched_destination_stops?: Array<{ stop_code: string; stop_name: string }>;
  direct_routes: DirectRouteMatch[];
  by_stop?: QuickDepartStopGroup[];
  transfer_routes: TransferRouteOption[];
  lrt_option?: LrtRouteSuggestion;
  live_checked_routes?: number;
  live_summary?: string;
  elapsed_ms?: number;
  index_generated_at: string;
  notes: string[];
}
