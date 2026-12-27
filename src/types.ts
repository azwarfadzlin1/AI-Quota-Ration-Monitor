export type TrayStatus = "green" | "amber" | "red";

export interface PacingEvaluation {
  status: TrayStatus;
  pace: number | null;
  pct_of_week_elapsed: number;
  reset_countdown: string;
  window_key: string;
  daily_budget_left: number;
  status_label: string;
  advice: string;
}

export interface QuotaSnapshot {
  id: number;
  timestamp: string;
  source: string;
  model_group: string;
  pct_used: number;
  reset_at: string | null;
  is_reset?: boolean;
}

export interface ModelUsageSummary {
  source: string;
  model: string;
  total_input_tokens: number;
  total_cached_tokens: number;
  total_output_tokens: number;
  turn_count: number;
  last_seen: string;
}

export interface SessionUsageRow {
  id: number;
  timestamp: string;
  source: string;
  session_id: string;
  model: string;
  project: string;
  input_tokens: number;
  cached_tokens: number;
  output_tokens: number;
  file_offset: number;
}

export interface AntigravityModelInfo {
  id: string;
  display_name: string;
  group: string;
}

export interface AntigravityStatus {
  ide_running: boolean;
  live_quota_available: boolean;
  status_note: string;
  models: AntigravityModelInfo[];
}

export interface AppSettings {
  polling_sec: number;
  reset_day: string;
  amber_pct: number;
  red_pct: number;
  context_bloat_k: number;
  theme: "dark" | "light";
  overlay_on_minimize: boolean;
  snooze_until: string | null;
}

export interface TimeBucketBurn {
  source: string;
  bucket: string;
  uncached_tokens: number;
  output_tokens: number;
  turns: number;
}

export interface DashboardPayload {
  db_path: string;
  primary_tool: string;
  pacing: PacingEvaluation;
  codex_pacing: PacingEvaluation;
  gemini_pacing: PacingEvaluation;
  snapshots: QuotaSnapshot[];
  quota_history: QuotaSnapshot[];
  daily_burn: TimeBucketBurn[];
  hourly_burn: TimeBucketBurn[];
  model_leaderboard: ModelUsageSummary[];
  recent_sessions: SessionUsageRow[];
  antigravity: AntigravityStatus;
  settings: AppSettings;
  last_updated: string;
}
