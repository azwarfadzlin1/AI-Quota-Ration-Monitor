use chrono::{DateTime, Utc};
use rusqlite::{params, Connection, Result as SqlResult};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::Path;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QuotaSnapshot {
    pub id: i64,
    pub timestamp: String,
    pub source: String,
    pub model_group: String,
    pub pct_used: f64,
    pub reset_at: Option<String>,
    #[serde(default)]
    pub is_reset: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionUsageRow {
    pub id: i64,
    pub timestamp: String,
    pub source: String,
    pub session_id: String,
    pub model: String,
    pub project: String,
    pub input_tokens: i64,
    pub cached_tokens: i64,
    pub output_tokens: i64,
    pub file_offset: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AppSettings {
    pub polling_sec: u64,
    pub reset_day: String,
    pub amber_pct: f64,
    pub red_pct: f64,
    pub context_bloat_k: i64,
    pub theme: String,
    pub overlay_on_minimize: bool,
    pub snooze_until: Option<String>,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            polling_sec: 60,
            reset_day: "Sunday".to_string(),
            amber_pct: 70.0,
            red_pct: 85.0,
            context_bloat_k: 120,
            theme: "dark".to_string(),
            overlay_on_minimize: true,
            snooze_until: None,
        }
    }
}

pub fn open_and_init(db_path: &Path) -> SqlResult<Connection> {
    if let Some(parent) = db_path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let conn = Connection::open(db_path)?;
    conn.execute_batch(
        "
        PRAGMA journal_mode = WAL;
        PRAGMA busy_timeout = 5000;

        CREATE TABLE IF NOT EXISTS quota_snapshots (
          id           INTEGER PRIMARY KEY AUTOINCREMENT,
          timestamp    TEXT NOT NULL,
          source       TEXT NOT NULL,
          model_group  TEXT NOT NULL,
          pct_used     REAL NOT NULL,
          reset_at     TEXT
        );

        CREATE TABLE IF NOT EXISTS session_usage (
          id             INTEGER PRIMARY KEY AUTOINCREMENT,
          timestamp      TEXT NOT NULL,
          source         TEXT NOT NULL,
          session_id     TEXT NOT NULL,
          model          TEXT NOT NULL,
          project        TEXT DEFAULT '',
          input_tokens   INTEGER DEFAULT 0,
          cached_tokens  INTEGER DEFAULT 0,
          output_tokens  INTEGER DEFAULT 0,
          file_offset    INTEGER NOT NULL,
          UNIQUE(source, session_id, file_offset)
        );

        CREATE TABLE IF NOT EXISTS settings (
          key   TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS file_offsets (
          file_path    TEXT PRIMARY KEY,
          offset       INTEGER NOT NULL,
          last_model   TEXT,
          last_project TEXT
        );

        CREATE TABLE IF NOT EXISTS notification_cooldowns (
          window_key TEXT NOT NULL,
          level      TEXT NOT NULL,
          sent_at    TEXT NOT NULL,
          PRIMARY KEY (window_key, level)
        );
        ",
    )?;

    seed_default_settings(&conn)?;
    // Safe additive migrations for existing monitor.db files
    let _ = conn.execute("ALTER TABLE session_usage ADD COLUMN project TEXT DEFAULT ''", []);
    let _ = conn.execute("ALTER TABLE file_offsets ADD COLUMN last_project TEXT", []);
    // Remove deprecated 3p (Claude/GPT on Antigravity) rows per v1 scope update
    let _ = conn.execute(
        "DELETE FROM quota_snapshots WHERE source = 'antigravity' AND model_group LIKE '3p%'",
        [],
    );
    let _ = conn.execute(
        "DELETE FROM session_usage WHERE source = 'antigravity' AND lower(model) LIKE '%claude%'",
        [],
    );
    Ok(conn)
}

fn seed_default_settings(conn: &Connection) -> SqlResult<()> {
    let defaults = [
        ("polling_sec", "60"),
        ("reset_day", "Sunday"),
        ("amber_pct", "70"),
        ("red_pct", "85"),
        ("context_bloat_k", "120"),
        ("theme", "dark"),
        ("overlay_on_minimize", "true"),
        ("snooze_until", ""),
    ];
    for (k, v) in defaults {
        conn.execute(
            "INSERT OR IGNORE INTO settings (key, value) VALUES (?1, ?2)",
            params![k, v],
        )?;
    }
    Ok(())
}

pub fn load_settings(conn: &Connection) -> SqlResult<AppSettings> {
    let mut stmt = conn.prepare("SELECT key, value FROM settings")?;
    let rows = stmt.query_map([], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;
    let mut map = HashMap::new();
    for r in rows {
        let (k, v) = r?;
        map.insert(k, v);
    }
    let mut s = AppSettings::default();
    if let Some(v) = map.get("polling_sec").and_then(|v| v.parse::<u64>().ok()) {
        s.polling_sec = v.max(10);
    }
    if let Some(v) = map.get("reset_day") {
        if !v.is_empty() {
            s.reset_day = v.clone();
        }
    }
    if let Some(v) = map.get("amber_pct").and_then(|v| v.parse::<f64>().ok()) {
        s.amber_pct = v;
    }
    if let Some(v) = map.get("red_pct").and_then(|v| v.parse::<f64>().ok()) {
        s.red_pct = v;
    }
    if let Some(v) = map.get("context_bloat_k").and_then(|v| v.parse::<i64>().ok()) {
        s.context_bloat_k = v.max(10);
    }
    if let Some(v) = map.get("theme") {
        if v == "light" || v == "dark" {
            s.theme = v.clone();
        }
    }
    if let Some(v) = map.get("overlay_on_minimize") {
        s.overlay_on_minimize = v != "false";
    }
    if let Some(v) = map.get("snooze_until") {
        if !v.is_empty() {
            s.snooze_until = Some(v.clone());
        }
    }
    Ok(s)
}

pub fn save_settings(conn: &Connection, s: &AppSettings) -> SqlResult<()> {
    let pairs = [
        ("polling_sec", s.polling_sec.max(10).to_string()),
        ("reset_day", s.reset_day.clone()),
        ("amber_pct", format!("{:.1}", s.amber_pct)),
        ("red_pct", format!("{:.1}", s.red_pct)),
        ("context_bloat_k", s.context_bloat_k.max(10).to_string()),
        ("theme", s.theme.clone()),
        ("overlay_on_minimize", s.overlay_on_minimize.to_string()),
        ("snooze_until", s.snooze_until.clone().unwrap_or_default()),
    ];
    for (k, v) in pairs {
        conn.execute(
            "INSERT INTO settings (key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![k, v],
        )?;
    }
    Ok(())
}

pub fn get_file_offset(conn: &Connection, file_path: &str) -> SqlResult<(i64, Option<String>, Option<String>)> {
    let mut stmt = conn.prepare("SELECT offset, last_model, last_project FROM file_offsets WHERE file_path = ?1")?;
    let mut rows = stmt.query(params![file_path])?;
    if let Some(row) = rows.next()? {
        Ok((row.get(0)?, row.get(1)?, row.get(2)?))
    } else {
        Ok((0, None, None))
    }
}

pub fn get_conv_last_idx(conn: &Connection, file_path: &str) -> SqlResult<i64> {
    let mut stmt = conn.prepare("SELECT offset FROM file_offsets WHERE file_path = ?1")?;
    let mut rows = stmt.query(params![file_path])?;
    if let Some(row) = rows.next()? {
        Ok(row.get(0)?)
    } else {
        Ok(-1)
    }
}

pub fn set_file_offset(
    conn: &Connection,
    file_path: &str,
    offset: i64,
    last_model: Option<&str>,
    last_project: Option<&str>,
) -> SqlResult<()> {
    conn.execute(
        "INSERT INTO file_offsets (file_path, offset, last_model, last_project) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(file_path) DO UPDATE SET
           offset = excluded.offset,
           last_model = COALESCE(excluded.last_model, file_offsets.last_model),
           last_project = COALESCE(excluded.last_project, file_offsets.last_project)",
        params![file_path, offset, last_model, last_project],
    )?;
    Ok(())
}

pub fn backfill_session_project(
    conn: &Connection,
    source: &str,
    session_id: &str,
    project: &str,
) -> SqlResult<()> {
    if project.is_empty() {
        return Ok(());
    }
    conn.execute(
        "UPDATE session_usage
         SET project = ?1
         WHERE source = ?2
           AND (session_id = ?3 OR session_id LIKE '%' || ?3)
           AND (project IS NULL OR project = '' OR project LIKE 'Chat #%')",
        params![project, source, session_id],
    )?;
    Ok(())
}

pub fn insert_session_usage(
    conn: &Connection,
    timestamp: &str,
    source: &str,
    session_id: &str,
    model: &str,
    project: &str,
    input_tokens: i64,
    cached_tokens: i64,
    output_tokens: i64,
    file_offset: i64,
) -> SqlResult<bool> {
    let changed = conn.execute(
        "INSERT OR IGNORE INTO session_usage
         (timestamp, source, session_id, model, project, input_tokens, cached_tokens, output_tokens, file_offset)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        params![
            timestamp,
            source,
            session_id,
            model,
            project,
            input_tokens,
            cached_tokens,
            output_tokens,
            file_offset
        ],
    )?;
    Ok(changed > 0)
}

pub fn insert_quota_snapshot_if_changed(
    conn: &Connection,
    timestamp: &str,
    source: &str,
    model_group: &str,
    pct_used: f64,
    reset_at: Option<&str>,
) -> SqlResult<bool> {
    let mut stmt = conn.prepare(
        "SELECT pct_used, reset_at FROM quota_snapshots
         WHERE source = ?1 AND model_group = ?2
         ORDER BY id DESC LIMIT 1",
    )?;
    let mut rows = stmt.query(params![source, model_group])?;
    if let Some(row) = rows.next()? {
        let prev_pct: f64 = row.get(0)?;
        let prev_reset: Option<String> = row.get(1)?;
        if (prev_pct - pct_used).abs() < 0.05 && prev_reset.as_deref() == reset_at {
            return Ok(false);
        }
    }
    conn.execute(
        "INSERT INTO quota_snapshots (timestamp, source, model_group, pct_used, reset_at)
         VALUES (?1, ?2, ?3, ?4, ?5)",
        params![timestamp, source, model_group, pct_used, reset_at],
    )?;
    Ok(true)
}

pub fn latest_quota_snapshots(conn: &Connection) -> SqlResult<Vec<QuotaSnapshot>> {
    let mut stmt = conn.prepare(
        "SELECT q.id, q.timestamp, q.source, q.model_group, q.pct_used, q.reset_at
         FROM quota_snapshots q
         INNER JOIN (
             SELECT source, model_group, MAX(id) AS max_id
             FROM quota_snapshots
             GROUP BY source, model_group
         ) latest ON q.id = latest.max_id
         ORDER BY q.source, q.model_group",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok(QuotaSnapshot {
            id: row.get(0)?,
            timestamp: row.get(1)?,
            source: row.get(2)?,
            model_group: row.get(3)?,
            pct_used: row.get(4)?,
            reset_at: row.get(5)?,
            is_reset: false,
        })
    })?;
    rows.collect()
}

pub fn quota_history(conn: &Connection, limit: i64) -> SqlResult<Vec<QuotaSnapshot>> {
    let mut stmt = conn.prepare(
        "SELECT id, timestamp, source, model_group, pct_used, reset_at
         FROM quota_snapshots
         ORDER BY id DESC
         LIMIT ?1",
    )?;
    let rows = stmt.query_map(params![limit], |row| {
        Ok(QuotaSnapshot {
            id: row.get(0)?,
            timestamp: row.get(1)?,
            source: row.get(2)?,
            model_group: row.get(3)?,
            pct_used: row.get(4)?,
            reset_at: row.get(5)?,
            is_reset: false,
        })
    })?;
    let mut out: Vec<QuotaSnapshot> = rows.collect::<SqlResult<Vec<_>>>()?;
    out.reverse();
    Ok(out)
}

pub fn recent_session_usage(conn: &Connection, limit: i64) -> SqlResult<Vec<SessionUsageRow>> {
    let mut stmt = conn.prepare(
        "SELECT id, timestamp, source, session_id, model, COALESCE(project, ''), input_tokens, cached_tokens, output_tokens, file_offset
         FROM session_usage
         ORDER BY timestamp DESC, id DESC
         LIMIT ?1",
    )?;
    let rows = stmt.query_map(params![limit], |row| {
        Ok(SessionUsageRow {
            id: row.get(0)?,
            timestamp: row.get(1)?,
            source: row.get(2)?,
            session_id: row.get(3)?,
            model: row.get(4)?,
            project: row.get(5)?,
            input_tokens: row.get(6)?,
            cached_tokens: row.get(7)?,
            output_tokens: row.get(8)?,
            file_offset: row.get(9)?,
        })
    })?;
    rows.collect()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ModelUsageSummary {
    pub source: String,
    pub model: String,
    pub total_input_tokens: i64,
    pub total_cached_tokens: i64,
    pub total_output_tokens: i64,
    pub turn_count: i64,
    pub last_seen: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TimeBucketBurn {
    pub source: String,
    pub bucket: String,
    pub uncached_tokens: i64,
    pub output_tokens: i64,
    pub turns: i64,
}

pub fn aggregated_burn(conn: &Connection, prefix_len: i64, limit: i64) -> SqlResult<Vec<TimeBucketBurn>> {
    let mut stmt = conn.prepare(
        "SELECT source,
                substr(timestamp, 1, ?1) AS bucket,
                SUM(CASE WHEN source = 'codex' THEN MAX(0, input_tokens - cached_tokens) ELSE input_tokens END) AS uncached,
                SUM(output_tokens) AS out_tok,
                COUNT(*) AS turns
         FROM session_usage
         GROUP BY source, bucket
         ORDER BY bucket DESC
         LIMIT ?2",
    )?;
    let rows = stmt.query_map(params![prefix_len, limit], |row| {
        Ok(TimeBucketBurn {
            source: row.get(0)?,
            bucket: row.get(1)?,
            uncached_tokens: row.get(2)?,
            output_tokens: row.get(3)?,
            turns: row.get(4)?,
        })
    })?;
    let mut out: Vec<TimeBucketBurn> = rows.collect::<SqlResult<Vec<_>>>()?;
    out.reverse();
    Ok(out)
}

pub fn model_usage_leaderboard(conn: &Connection) -> SqlResult<Vec<ModelUsageSummary>> {
    let mut stmt = conn.prepare(
        "SELECT source, model,
                SUM(input_tokens) AS in_tok,
                SUM(cached_tokens) AS cache_tok,
                SUM(output_tokens) AS out_tok,
                COUNT(*) AS turns,
                MAX(timestamp) AS last_seen
         FROM session_usage
         WHERE input_tokens > 0 OR output_tokens > 0
         GROUP BY source, model
         ORDER BY (SUM(input_tokens) + SUM(output_tokens)) DESC",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok(ModelUsageSummary {
            source: row.get(0)?,
            model: row.get(1)?,
            total_input_tokens: row.get(2)?,
            total_cached_tokens: row.get(3)?,
            total_output_tokens: row.get(4)?,
            turn_count: row.get(5)?,
            last_seen: row.get(6)?,
        })
    })?;
    rows.collect()
}

pub fn can_send_notification(conn: &Connection, window_key: &str, level: &str) -> SqlResult<bool> {
    let settings = load_settings(conn)?;
    if let Some(snooze) = settings.snooze_until {
        if let Ok(until) = DateTime::parse_from_rfc3339(&snooze) {
            if Utc::now() < until.with_timezone(&Utc) {
                return Ok(false);
            }
        }
    }
    let mut stmt = conn.prepare(
        "SELECT 1 FROM notification_cooldowns WHERE window_key = ?1 AND level = ?2",
    )?;
    let exists = stmt.exists(params![window_key, level])?;
    Ok(!exists)
}

pub fn record_notification_sent(conn: &Connection, window_key: &str, level: &str) -> SqlResult<()> {
    conn.execute(
        "INSERT OR IGNORE INTO notification_cooldowns (window_key, level, sent_at)
         VALUES (?1, ?2, ?3)",
        params![window_key, level, Utc::now().to_rfc3339()],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_schema_and_dedup() {
        let dir = std::env::temp_dir().join(format!("aqrm_test_{}", std::process::id()));
        let db_path = dir.join("monitor.db");
        let _ = std::fs::remove_dir_all(&dir);

        let conn = open_and_init(&db_path).expect("init db");
        let inserted1 = insert_session_usage(
            &conn,
            "2026-12-25T10:00:00Z",
            "codex",
            "sess-1",
            "gpt-6.2-astra",
            "my-portfolio",
            1000,
            500,
            200,
            4096,
        )
        .unwrap();
        let inserted2 = insert_session_usage(
            &conn,
            "2026-12-25T10:00:00Z",
            "codex",
            "sess-1",
            "gpt-6.2-astra",
            "my-portfolio",
            1000,
            500,
            200,
            4096,
        )
        .unwrap();

        assert!(inserted1);
        assert!(!inserted2);

        let s1 = insert_quota_snapshot_if_changed(
            &conn,
            "2026-12-25T10:00:00Z",
            "codex",
            "codex-weekly",
            42.5,
            Some("2026-12-27T00:00:00Z"),
        )
        .unwrap();
        let s2 = insert_quota_snapshot_if_changed(
            &conn,
            "2026-12-25T10:05:00Z",
            "codex",
            "codex-weekly",
            42.5,
            Some("2026-12-27T00:00:00Z"),
        )
        .unwrap();
        assert!(s1);
        assert!(!s2);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
