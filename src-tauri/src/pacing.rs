use chrono::{DateTime, Datelike, Duration, Local, TimeZone, Utc, Weekday};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TrayStatus {
    Green,
    Amber,
    Red,
}

impl TrayStatus {
    pub fn as_str(&self) -> &'static str {
        match self {
            TrayStatus::Green => "green",
            TrayStatus::Amber => "amber",
            TrayStatus::Red => "red",
        }
    }

    pub fn label(&self) -> &'static str {
        match self {
            TrayStatus::Green => "On Pace",
            TrayStatus::Amber => "Watch",
            TrayStatus::Red => "Ration",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PacingEvaluation {
    pub status: TrayStatus,
    pub pace: Option<f64>,
    pub pct_of_week_elapsed: f64,
    pub reset_countdown: String,
    pub window_key: String,
    pub daily_budget_left: f64,
    pub status_label: String,
    pub advice: String,
}

pub fn parse_weekday(name: &str) -> Weekday {
    match name.trim().to_lowercase().as_str() {
        "monday" | "mon" => Weekday::Mon,
        "tuesday" | "tue" => Weekday::Tue,
        "wednesday" | "wed" => Weekday::Wed,
        "thursday" | "thu" => Weekday::Thu,
        "friday" | "fri" => Weekday::Fri,
        "saturday" | "sat" => Weekday::Sat,
        _ => Weekday::Sun,
    }
}

/// Computes elapsed fraction of the weekly window (0.0..=1.0) and a human countdown.
pub fn compute_week_progress(reset_at: Option<&str>, reset_day: &str, now: DateTime<Utc>) -> (f64, String, String) {
    let week_secs = 7.0 * 86_400.0;

    if let Some(raw) = reset_at {
        if let Ok(reset_dt) = DateTime::parse_from_rfc3339(raw) {
            let reset_utc = reset_dt.with_timezone(&Utc);
            let remaining = (reset_utc - now).num_seconds().max(0) as f64;
            let elapsed = (week_secs - remaining).clamp(0.0, week_secs);
            let pct_elapsed = (elapsed / week_secs) * 100.0;
            return (
                pct_elapsed,
                format_countdown(remaining as i64),
                reset_utc.format("%Y-%m-%d").to_string(),
            );
        }
    }

    // Fallback: calculate next occurrence of `reset_day` at 00:00 local time.
    let target_wd = parse_weekday(reset_day);
    let local_now = now.with_timezone(&Local);
    let current_wd = local_now.weekday();
    let days_until = ((target_wd.num_days_from_monday() as i64
        - current_wd.num_days_from_monday() as i64)
        + 7)
        % 7;
    let mut next_reset_date = local_now.date_naive() + Duration::days(days_until);
    if days_until == 0 {
        next_reset_date = local_now.date_naive() + Duration::days(7);
    }
    let next_reset_local = Local
        .from_local_datetime(&next_reset_date.and_hms_opt(0, 0, 0).unwrap())
        .single()
        .unwrap_or(local_now + Duration::days(7));
    let remaining = (next_reset_local.with_timezone(&Utc) - now).num_seconds().max(0) as f64;
    let elapsed = (week_secs - remaining).clamp(0.0, week_secs);
    let pct_elapsed = (elapsed / week_secs) * 100.0;

    (
        pct_elapsed,
        format_countdown(remaining as i64),
        next_reset_date.format("%Y-%m-%d").to_string(),
    )
}

pub fn format_countdown(total_secs: i64) -> String {
    if total_secs <= 0 {
        return "Resetting soon".to_string();
    }
    let days = total_secs / 86_400;
    let hours = (total_secs % 86_400) / 3600;
    let mins = (total_secs % 3600) / 60;
    if days > 0 {
        format!("{}d {}h", days, hours)
    } else if hours > 0 {
        format!("{}h {}m", hours, mins)
    } else {
        format!("{}m", mins)
    }
}

#[cfg(test)]
pub fn evaluate_pacing(
    pct_used: f64,
    reset_at: Option<&str>,
    reset_day: &str,
    amber_pct: f64,
    red_pct: f64,
    now: DateTime<Utc>,
) -> PacingEvaluation {
    evaluate_pacing_detailed(
        pct_used,
        reset_at,
        None,
        None,
        reset_day,
        amber_pct,
        red_pct,
        now,
        "this tool",
        None,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn evaluate_pacing_detailed(
    pct_used: f64,
    reset_at: Option<&str>,
    five_hour_pct: Option<f64>,
    five_hour_reset: Option<&str>,
    reset_day: &str,
    amber_pct: f64,
    red_pct: f64,
    now: DateTime<Utc>,
    tool_name: &str,
    alt_tool_hint: Option<&str>,
) -> PacingEvaluation {
    let (pct_of_week_elapsed, reset_countdown, window_key) =
        compute_week_progress(reset_at, reset_day, now);

    // Remaining safe daily budget (% left / days left)
    let pct_left = (100.0 - pct_used).clamp(0.0, 100.0);
    let days_left = ((100.0 - pct_of_week_elapsed) / 100.0 * 7.0).max(0.25);
    let daily_budget_left = (pct_left / days_left).min(100.0);

    // Evaluate pace ratio only once >= 5% of the weekly window has elapsed.
    let pace = if pct_of_week_elapsed >= 5.0 {
        Some(pct_used / pct_of_week_elapsed)
    } else {
        None
    };

    let fh_pct = five_hour_pct.unwrap_or(0.0);
    let fh_countdown = five_hour_reset
        .and_then(|raw| DateTime::parse_from_rfc3339(raw).ok())
        .map(|dt| format_countdown((dt.with_timezone(&Utc) - now).num_seconds().max(0)))
        .unwrap_or_else(|| "soon".to_string());

    let fast_day1 = pct_of_week_elapsed < 5.0 && pct_used > 14.3;

    let (status, status_label, advice) = if fh_pct >= 95.0 {
        let alt = alt_tool_hint
            .map(|h| format!(" Switch to {}.", h))
            .unwrap_or_default();
        (
            TrayStatus::Red,
            "5h Capped".to_string(),
            format!(
                "5-hour limit hit (resets in {}). Pause {} for now.{}",
                fh_countdown, tool_name, alt
            ),
        )
    } else if pct_used >= red_pct || (pct_used >= 30.0 && pace.map(|p| p > 1.15).unwrap_or(false)) {
        let alt = alt_tool_hint
            .map(|h| format!(" Consider using {}.", h))
            .unwrap_or_default();
        (
            TrayStatus::Red,
            "Ration".to_string(),
            format!(
                "Weekly budget tight ({:.0}% left for {}, ~{:.1}%/day). Save for critical tasks.{}",
                pct_left, reset_countdown, daily_budget_left, alt
            ),
        )
    } else if fh_pct >= amber_pct {
        (
            TrayStatus::Amber,
            "5h Watch".to_string(),
            format!(
                "5-hour window at {:.0}% (resets in {}). Pace prompts or step down to a lighter model.",
                fh_pct, fh_countdown
            ),
        )
    } else if fast_day1 || (pct_used < 30.0 && pace.map(|p| p > 1.15).unwrap_or(false)) {
        (
            TrayStatus::Amber,
            "Fast Pace".to_string(),
            format!(
                "Burned {:.1}% early ({:.0}% left). Pace to ~{:.1}%/day for the rest of the week.",
                pct_used, pct_left, daily_budget_left
            ),
        )
    } else if pct_used >= amber_pct || pace.map(|p| (0.90..=1.15).contains(&p)).unwrap_or(false) {
        (
            TrayStatus::Amber,
            "Slow Down".to_string(),
            format!(
                "Tracking near weekly cap (~{:.1}%/day left). Step routine edits down to Medium/Low models.",
                daily_budget_left
            ),
        )
    } else if daily_budget_left >= 20.0 {
        (
            TrayStatus::Green,
            "Full Speed".to_string(),
            format!(
                "Safe to use heavy models (~{:.1}%/day budget left until {}).",
                daily_budget_left, reset_countdown
            ),
        )
    } else {
        (
            TrayStatus::Green,
            "Safe Pace".to_string(),
            format!(
                "Comfortably within weekly limit (~{:.1}%/day budget left for {}).",
                daily_budget_left, reset_countdown
            ),
        )
    };

    PacingEvaluation {
        status,
        pace,
        pct_of_week_elapsed,
        reset_countdown,
        window_key,
        daily_budget_left,
        status_label,
        advice,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_pacing_thresholds() {
        let now = DateTime::parse_from_rfc3339("2026-12-25T12:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        // Reset in 3.5 days -> 50% of week elapsed
        let reset = "2026-12-29T00:00:00Z";

        let green = evaluate_pacing(30.0, Some(reset), "Sunday", 70.0, 85.0, now);
        assert_eq!(green.status, TrayStatus::Green);

        let amber = evaluate_pacing(50.0, Some(reset), "Sunday", 70.0, 85.0, now);
        assert_eq!(amber.status, TrayStatus::Amber);

        let red_by_pace = evaluate_pacing(65.0, Some(reset), "Sunday", 70.0, 85.0, now);
        assert_eq!(red_by_pace.status, TrayStatus::Red);

        let red_by_pct = evaluate_pacing(88.0, Some(reset), "Sunday", 70.0, 85.0, now);
        assert_eq!(red_by_pct.status, TrayStatus::Red);
    }

    #[test]
    fn test_early_week_guard() {
        let now = DateTime::parse_from_rfc3339("2026-12-25T01:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        // Reset in 6 days 23 hours -> ~0.6% elapsed (< 5%)
        let reset = "2027-01-01T00:00:00Z";
        let eval = evaluate_pacing(10.0, Some(reset), "Sunday", 70.0, 85.0, now);
        assert!(eval.pace.is_none());
        assert_eq!(eval.status, TrayStatus::Green);
    }
}
