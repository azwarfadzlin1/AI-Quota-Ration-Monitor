use crate::db;
use chrono::{DateTime, Utc};
use rusqlite::{Connection, OpenFlags};
use serde_json::Value;
use std::collections::HashMap;
use std::fs::File;
use std::io::{BufRead, BufReader, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use walkdir::WalkDir;

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

pub fn resolve_codex_exe() -> PathBuf {
    if let Some(local_app_data) = std::env::var_os("LOCALAPPDATA") {
        let candidate = PathBuf::from(local_app_data)
            .join("Programs")
            .join("OpenAI")
            .join("Codex")
            .join("bin")
            .join("codex.exe");
        if candidate.exists() {
            return candidate;
        }
    }
    PathBuf::from("codex")
}

/// Queries official `codex app-server` JSON-RPC (`account/rateLimits/read`) over stdio
/// with zero quota deducted to fetch live 5-hour and weekly percentages & reset timestamps
/// even when OpenAI issues global/banked resets between prompts.
pub fn collect_codex_live_quotas(conn: &Connection) -> bool {
    let exe = resolve_codex_exe();
    let mut cmd = Command::new(exe);
    cmd.arg("app-server")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(target_os = "windows")]
    {
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let Ok(mut child) = cmd.spawn() else {
        return false;
    };

    // Keep `stdin` open until we receive the response for id=2; dropping it early sends EOF
    // and causes `codex app-server` to exit before replying.
    let mut stdin_guard = child.stdin.take();
    if let Some(ref mut stdin) = stdin_guard {
        let _ = writeln!(
            stdin,
            "{}",
            r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"clientInfo":{"name":"quota-monitor","version":"0.1.0"}}}"#
        );
        let _ = writeln!(
            stdin,
            "{}",
            r#"{"jsonrpc":"2.0","method":"initialized","params":{}}"#
        );
        let _ = writeln!(
            stdin,
            "{}",
            r#"{"jsonrpc":"2.0","id":2,"method":"account/rateLimits/read","params":{}}"#
        );
        let _ = stdin.flush();
    }

    let mut stored_any = false;
    if let Some(stdout) = child.stdout.take() {
        let (tx, rx) = std::sync::mpsc::channel::<String>();
        std::thread::spawn(move || {
            let reader = BufReader::new(stdout);
            for line in reader.lines().map_while(Result::ok) {
                let is_target = line.contains("\"id\":2") || line.contains("\"id\": 2");
                if tx.send(line).is_err() || is_target {
                    break;
                }
            }
        });

        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(8);
        while std::time::Instant::now() < deadline {
            let rem = deadline.saturating_duration_since(std::time::Instant::now());
            match rx.recv_timeout(rem) {
                Ok(line) => {
                    if let Ok(val) = serde_json::from_str::<Value>(&line) {
                        if val.get("id").and_then(|v| v.as_i64()) == Some(2) {
                            stored_any = parse_and_store_codex_rpc(conn, &val);
                            break;
                        }
                    }
                }
                Err(_) => break,
            }
        }
    }

    drop(stdin_guard);
    let _ = child.kill();
    let _ = child.wait();
    stored_any
}

pub fn parse_and_store_codex_rpc(conn: &Connection, val: &Value) -> bool {
    let Some(rl) = val.get("result").and_then(|r| r.get("rateLimits")) else {
        return false;
    };
    let limit_id = rl
        .get("limitId")
        .and_then(|v| v.as_str())
        .unwrap_or("codex");
    let ts = Utc::now().to_rfc3339();
    let mut stored_any = false;

    for (suffix, key) in [("5h", "primary"), ("weekly", "secondary")] {
        if let Some(window) = rl.get(key) {
            if let Some(pct) = window.get("usedPercent").and_then(|v| v.as_f64()) {
                let reset_iso = window
                    .get("resetsAt")
                    .and_then(|v| v.as_i64())
                    .and_then(|secs| DateTime::from_timestamp(secs, 0))
                    .map(|dt| dt.to_rfc3339());
                let group = format!("{}-{}", limit_id, suffix);
                let _ = db::insert_quota_snapshot_if_changed(
                    conn,
                    &ts,
                    "codex",
                    &group,
                    pct.clamp(0.0, 100.0),
                    reset_iso.as_deref(),
                );
                stored_any = true;
            }
        }
    }

    stored_any
}

#[derive(Debug, Default)]
pub struct CodexCollectStats {
    pub files_scanned: usize,
    pub session_rows_inserted: usize,
    pub quota_rows_inserted: usize,
}

pub fn default_codex_sessions_dir() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(PathBuf::from))
        .map(|h| h.join(".codex").join("sessions"))
}

/// Reads `%USERPROFILE%\.codex\session_index.jsonl` to map session UUID -> human chat title.
pub fn load_codex_chat_titles() -> HashMap<String, String> {
    let mut map = HashMap::new();
    let Some(home) = std::env::var_os("USERPROFILE")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(PathBuf::from))
    else {
        return map;
    };
    let idx_path = home.join(".codex").join("session_index.jsonl");
    let Ok(file) = File::open(idx_path) else {
        return map;
    };
    let reader = BufReader::new(file);
    for line in reader.lines().map_while(Result::ok) {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
            if let (Some(id), Some(name)) = (
                val.get("id").and_then(|v| v.as_str()),
                val.get("thread_name").and_then(|v| v.as_str()),
            ) {
                if !name.trim().is_empty() {
                    map.insert(id.to_string(), name.trim().to_string());
                }
            }
        }
    }
    map
}

/// Reads active/recent threads from Codex Desktop's `%USERPROFILE%\.codex\sqlite\codex.db`
/// (`local_thread_catalog`), catching cloud/ChatGPT-synced chats that do not create local `.jsonl` files.
pub fn collect_codex_catalog_threads(conn: &Connection) -> usize {
    let Some(home) = std::env::var_os("USERPROFILE")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(PathBuf::from))
    else {
        return 0;
    };
    let catalog_db = home.join(".codex").join("sqlite").join("codex.db");
    if !catalog_db.exists() {
        return 0;
    }

    let Ok(src_conn) = Connection::open_with_flags(
        &catalog_db,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    ) else {
        return 0;
    };

    let Ok(mut stmt) = src_conn.prepare(
        "SELECT thread_id, COALESCE(display_title, ''), COALESCE(source_recency_at, source_updated_at, 0) AS ts
         FROM local_thread_catalog
         WHERE COALESCE(source_recency_at, source_updated_at, 0) > 0
         ORDER BY ts DESC
         LIMIT 10",
    ) else {
        return 0;
    };

    let cutoff_secs = Utc::now().timestamp() - 7 * 86_400;
    let Ok(rows) = stmt.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, f64>(2)?,
        ))
    }) else {
        return 0;
    };

    let mut inserted = 0usize;
    for row in rows.flatten() {
        let (thread_id, title, ts_f64) = row;
        let ts_secs = ts_f64 as i64;
        if ts_secs < cutoff_secs || thread_id.is_empty() {
            continue;
        }
        let Some(dt) = DateTime::from_timestamp(ts_secs, 0) else {
            continue;
        };
        let ts_iso = dt.to_rfc3339();
        let label = if title.trim().is_empty() {
            format!("Chat #{}", &thread_id[..thread_id.len().min(8)])
        } else {
            title.trim().to_string()
        };

        // Backfill real title onto any existing rows for this thread
        let _ = db::backfill_session_project(conn, "codex", &thread_id, &label);

        // Insert a lightweight activity marker (offset = -ts_secs so it never collides with byte offsets)
        if db::insert_session_usage(
            conn,
            &ts_iso,
            "codex",
            &thread_id,
            "Codex Chat",
            &label,
            0,
            0,
            0,
            -ts_secs,
        )
        .unwrap_or(false)
        {
            inserted += 1;
        }
    }

    inserted
}

pub fn collect_codex_sessions(conn: &Connection, sessions_dir: &Path) -> CodexCollectStats {
    let mut stats = CodexCollectStats::default();
    if !sessions_dir.exists() {
        return stats;
    }

    let titles = load_codex_chat_titles();
    // Backfill real chat titles onto any previously ingested Codex sessions
    for (sid, title) in &titles {
        let _ = db::backfill_session_project(conn, "codex", sid, title);
    }

    for entry in WalkDir::new(sessions_dir).into_iter().filter_map(|e| e.ok()) {
        let path = entry.path();
        if !path.is_file() || path.extension().and_then(|s| s.to_str()) != Some("jsonl") {
            continue;
        }
        stats.files_scanned += 1;
        if let Ok((s_ins, q_ins)) = ingest_jsonl_file_with_titles(conn, path, &titles) {
            stats.session_rows_inserted += s_ins;
            stats.quota_rows_inserted += q_ins;
        }
    }

    stats
}

fn folder_name_from_cwd(cwd: &str) -> String {
    Path::new(cwd)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(cwd)
        .to_string()
}

#[cfg(test)]
pub fn ingest_jsonl_file(conn: &Connection, path: &Path) -> Result<(usize, usize), String> {
    let empty = HashMap::new();
    ingest_jsonl_file_with_titles(conn, path, &empty)
}

fn ingest_jsonl_file_with_titles(
    conn: &Connection,
    path: &Path,
    titles: &HashMap<String, String>,
) -> Result<(usize, usize), String> {
    let path_str = path.to_string_lossy().to_string();
    let (mut offset, stored_model, stored_project) =
        db::get_file_offset(conn, &path_str).map_err(|e| e.to_string())?;

    let file = File::open(path).map_err(|e| e.to_string())?;
    let file_len = file.metadata().map(|m| m.len() as i64).unwrap_or(0);
    if offset > file_len {
        offset = 0; // File was truncated/rotated
    }
    if offset == file_len {
        return Ok((0, 0));
    }

    let mut reader = BufReader::new(file);
    reader
        .seek(SeekFrom::Start(offset as u64))
        .map_err(|e| e.to_string())?;

    let raw_stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("codex-session");
    // Rollout filenames end with the 36-char session UUID: rollout-YYYY-MM-DDTHH-MM-SS-<uuid>
    let fallback_session_id = if raw_stem.starts_with("rollout-") && raw_stem.len() > 36 {
        raw_stem[raw_stem.len() - 36..].to_string()
    } else {
        raw_stem.to_string()
    };

    let mut current_session_id = fallback_session_id;
    let mut current_model = stored_model.unwrap_or_else(|| "codex".to_string());
    let mut current_project = stored_project.unwrap_or_default();
    let mut last_total_tokens: Option<i64> = None;
    let mut current_offset = offset;
    let mut session_rows = 0usize;
    let mut quota_rows = 0usize;
    let mut line = String::new();

    loop {
        line.clear();
        let bytes_read = reader.read_line(&mut line).map_err(|e| e.to_string())?;
        if bytes_read == 0 {
            break;
        }
        // Only process complete newline-terminated lines so partial writes are retried next poll.
        if !line.ends_with('\n') {
            break;
        }
        current_offset += bytes_read as i64;

        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };

        let timestamp = val
            .get("timestamp")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let entry_type = val.get("type").and_then(|v| v.as_str()).unwrap_or("");
        let payload = val.get("payload").unwrap_or(&Value::Null);

        match entry_type {
            "session_meta" => {
                if let Some(sid) = payload
                    .get("session_id")
                    .or_else(|| payload.get("id"))
                    .and_then(|v| v.as_str())
                {
                    current_session_id = sid.to_string();
                }
                if let Some(cwd) = payload.get("cwd").and_then(|v| v.as_str()) {
                    current_project = folder_name_from_cwd(cwd);
                }
            }
            "turn_context" => {
                if let Some(m) = payload.get("model").and_then(|v| v.as_str()) {
                    current_model = m.to_string();
                }
                if let Some(cwd) = payload.get("cwd").and_then(|v| v.as_str()) {
                    current_project = folder_name_from_cwd(cwd);
                }
            }
            "event_msg" => {
                if payload.get("type").and_then(|v| v.as_str()) == Some("token_count") {
                    let cur_total = payload
                        .get("info")
                        .and_then(|i| i.get("total_token_usage"))
                        .and_then(|t| t.get("total_tokens"))
                        .and_then(|v| v.as_i64());
                    let is_dup_turn = cur_total.is_some() && cur_total == last_total_tokens;
                    if cur_total.is_some() {
                        last_total_tokens = cur_total;
                    }

                    if !is_dup_turn {
                        if let Some(last_usage) = payload
                            .get("info")
                            .and_then(|i| i.get("last_token_usage"))
                        {
                            let input_tok = last_usage
                                .get("input_tokens")
                                .and_then(|v| v.as_i64())
                                .unwrap_or(0);
                            let cached_tok = last_usage
                                .get("cached_input_tokens")
                                .and_then(|v| v.as_i64())
                                .unwrap_or(0);
                            let output_tok = last_usage
                                .get("output_tokens")
                                .and_then(|v| v.as_i64())
                                .unwrap_or(0);

                            if input_tok > 0 || output_tok > 0 {
                                let ts = if timestamp.is_empty() {
                                    Utc::now().to_rfc3339()
                                } else {
                                    timestamp.clone()
                                };
                                let display_label = titles
                                    .get(&current_session_id)
                                    .cloned()
                                    .unwrap_or_else(|| current_project.clone());
                                if db::insert_session_usage(
                                    conn,
                                    &ts,
                                    "codex",
                                    &current_session_id,
                                    &current_model,
                                    &display_label,
                                    input_tok,
                                    cached_tok,
                                    output_tok,
                                    current_offset,
                                )
                                .unwrap_or(false)
                                {
                                    session_rows += 1;
                                }
                            }
                        }
                    }

                    if let Some(rl) = payload.get("rate_limits") {
                        let limit_id = rl
                            .get("limit_id")
                            .and_then(|v| v.as_str())
                            .unwrap_or("codex");
                        let ts = if timestamp.is_empty() {
                            Utc::now().to_rfc3339()
                        } else {
                            timestamp.clone()
                        };

                        for (suffix, key) in [("5h", "primary"), ("weekly", "secondary")] {
                            if let Some(window) = rl.get(key) {
                                if let Some(pct) =
                                    window.get("used_percent").and_then(|v| v.as_f64())
                                {
                                    let reset_iso = window
                                        .get("resets_at")
                                        .and_then(|v| v.as_i64())
                                        .and_then(|secs| DateTime::from_timestamp(secs, 0))
                                        .map(|dt| dt.to_rfc3339());
                                    let group = format!("{}-{}", limit_id, suffix);
                                    if db::insert_quota_snapshot_if_changed(
                                        conn,
                                        &ts,
                                        "codex",
                                        &group,
                                        pct,
                                        reset_iso.as_deref(),
                                    )
                                    .unwrap_or(false)
                                    {
                                        quota_rows += 1;
                                    }
                                }
                            }
                        }
                    }
                }
            }
            _ => {}
        }
    }

    if current_offset != offset {
        let proj_opt = if current_project.is_empty() {
            None
        } else {
            Some(current_project.as_str())
        };
        db::set_file_offset(conn, &path_str, current_offset, Some(&current_model), proj_opt)
            .map_err(|e| e.to_string())?;
    }

    Ok((session_rows, quota_rows))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn test_codex_incremental_ingestion_no_duplicates() {
        let dir = std::env::temp_dir().join(format!("aqrm_codex_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let db_path = dir.join("monitor.db");
        let conn = db::open_and_init(&db_path).unwrap();

        let jsonl_path = dir.join("session.jsonl");
        {
            let mut f = File::create(&jsonl_path).unwrap();
            writeln!(
                f,
                "{}",
                r#"{"timestamp":"2026-12-25T10:00:00Z","type":"turn_context","payload":{"model":"gpt-6.2-astra"}}"#
            )
            .unwrap();
            writeln!(
                f,
                "{}",
                r#"{"timestamp":"2026-12-25T10:01:00Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":1500},"last_token_usage":{"input_tokens":1200,"cached_input_tokens":800,"output_tokens":300}},"rate_limits":{"limit_id":"codex","primary":{"used_percent":45.0,"window_minutes":300,"resets_at":1798219465},"secondary":{"used_percent":62.0,"window_minutes":10080,"resets_at":1798361104}}}}"#
            )
            .unwrap();
            // Duplicate token_count event for premium rate_limit bucket must not double-count session_usage
            writeln!(
                f,
                "{}",
                r#"{"timestamp":"2026-12-25T10:01:01Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":1500},"last_token_usage":{"input_tokens":1200,"cached_input_tokens":800,"output_tokens":300}},"rate_limits":{"limit_id":"premium","primary":null,"secondary":null}}}"#
            )
            .unwrap();
        }

        let (s1, q1) = ingest_jsonl_file(&conn, &jsonl_path).unwrap();
        assert_eq!(s1, 1);
        assert_eq!(q1, 2);

        // Second run with no new activity must insert zero rows
        let (s2, q2) = ingest_jsonl_file(&conn, &jsonl_path).unwrap();
        assert_eq!(s2, 0);
        assert_eq!(q2, 0);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_parse_codex_live_rpc() {
        let dir = std::env::temp_dir().join(format!("aqrm_codex_rpc_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let conn = db::open_and_init(&dir.join("monitor.db")).unwrap();

        let sample: Value = serde_json::from_str(
            r#"{"id":2,"result":{"rateLimits":{"limitId":"codex","primary":{"usedPercent":0,"windowDurationMins":300,"resetsAt":1798392694},"secondary":{"usedPercent":2,"windowDurationMins":10080,"resetsAt":1798958870}}}}"#,
        )
        .unwrap();

        assert!(parse_and_store_codex_rpc(&conn, &sample));
        let snaps = db::latest_quota_snapshots(&conn).unwrap();
        assert_eq!(snaps.len(), 2);
        let weekly = snaps.iter().find(|s| s.model_group == "codex-weekly").unwrap();
        assert!((weekly.pct_used - 2.0).abs() < 0.01);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
