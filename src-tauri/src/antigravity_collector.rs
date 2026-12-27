use crate::db;
use chrono::Utc;
use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::process::Command;

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AntigravityModelInfo {
    pub id: String,
    pub display_name: String,
    pub group: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AntigravityStatus {
    pub ide_running: bool,
    pub live_quota_available: bool,
    pub status_note: String,
    pub models: Vec<AntigravityModelInfo>,
}

pub fn resolve_agy_exe() -> PathBuf {
    if let Some(local_app_data) = std::env::var_os("LOCALAPPDATA") {
        let candidate = PathBuf::from(local_app_data).join("agy").join("bin").join("agy.exe");
        if candidate.exists() {
            return candidate;
        }
    }
    PathBuf::from("agy")
}

fn run_agy_hidden(args: &[&str]) -> Option<std::process::Output> {
    let exe = resolve_agy_exe();
    let mut cmd = Command::new(exe);
    cmd.args(args);
    #[cfg(target_os = "windows")]
    {
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd.output().ok()
}

/// Lists all available Antigravity models via `agy models` (with silent fallback if CLI is absent).
pub fn discover_antigravity_models() -> Vec<AntigravityModelInfo> {
    if let Some(output) = run_agy_hidden(&["models"]) {
        if output.status.success() {
            let stdout = String::from_utf8_lossy(&output.stdout);
            let mut parsed = Vec::new();
            for line in stdout.lines() {
                let trimmed = line.trim();
                if trimmed.is_empty() || trimmed.starts_with("Fetching") {
                    continue;
                }
                let mut parts = trimmed.splitn(2, '\t');
                let id = parts.next().unwrap_or("").trim().to_string();
                let display = parts.next().unwrap_or(&id).trim().to_string();
                if !id.is_empty() && !id.to_lowercase().contains("claude") {
                    parsed.push(AntigravityModelInfo {
                        group: infer_model_group(&id),
                        id,
                        display_name: if display.is_empty() {
                            "Unknown".to_string()
                        } else {
                            display
                        },
                    });
                }
            }
            if !parsed.is_empty() {
                return parsed;
            }
        }
    }

    vec![
        AntigravityModelInfo {
            id: "gemini-pro".to_string(),
            display_name: "Gemini Pro".to_string(),
            group: "gemini".to_string(),
        },
    ]
}

fn infer_model_group(model_id: &str) -> String {
    let lower = model_id.to_lowercase();
    if lower.contains("claude") || lower.contains("sonnet") || lower.contains("opus") || lower.contains("gpt") {
        "3p".to_string()
    } else {
        "gemini".to_string()
    }
}

/// Part 1: Polls `agy -p "/usage" --output-format json` (or `agy usage --json`) and persists
/// Antigravity quota buckets into `quota_snapshots`.
pub fn collect_antigravity_quotas(conn: &Connection) -> bool {
    let out = run_agy_hidden(&["-p", "/usage", "--output-format", "json"])
        .filter(|o| o.status.success())
        .or_else(|| run_agy_hidden(&["usage", "--json"]).filter(|o| o.status.success()));

    let Some(output) = out else {
        return false;
    };

    let Ok(val) = serde_json::from_slice::<Value>(&output.stdout) else {
        return false;
    };

    parse_and_store_agy_usage(conn, &val)
}

pub fn parse_and_store_agy_usage(conn: &Connection, val: &Value) -> bool {
    let groups = val
        .get("command")
        .and_then(|c| c.get("data"))
        .and_then(|d| d.get("groups"))
        .or_else(|| val.get("groups"))
        .and_then(|g| g.as_array());

    let Some(groups) = groups else {
        return false;
    };

    let ts = Utc::now().to_rfc3339();
    let mut stored_any = false;

    for group in groups {
        let Some(buckets) = group.get("buckets").and_then(|b| b.as_array()) else {
            continue;
        };
        for bucket in buckets {
            let Some(bucket_id) = bucket.get("id").and_then(|v| v.as_str()) else {
                continue;
            };
            if bucket_id.starts_with("3p") {
                continue;
            }
            let pct_used = if let Some(rem) = bucket.get("remaining_fraction").and_then(|v| v.as_f64()) {
                let frac = if rem > 1.0 { rem / 100.0 } else { rem };
                ((1.0 - frac) * 100.0).clamp(0.0, 100.0)
            } else if let Some(used) = bucket.get("pct_used").and_then(|v| v.as_f64()) {
                used.clamp(0.0, 100.0)
            } else {
                continue;
            };

            let reset_at = bucket
                .get("reset_time")
                .or_else(|| bucket.get("reset_at"))
                .and_then(|v| v.as_str())
                .filter(|s| !s.starts_with("1970-01-01"));

            let _ = db::insert_quota_snapshot_if_changed(
                conn,
                &ts,
                "antigravity",
                bucket_id,
                pct_used,
                reset_at,
            );
            stored_any = true;
        }
    }

    stored_any
}

/// Part 2: Scans Antigravity conversation SQLite files read-only and parses `gen_metadata`
/// protobuf BLOBs into `session_usage` with deduplication.
pub fn collect_antigravity_conversations(conn: &Connection) -> usize {
    let Some(home) = std::env::var_os("USERPROFILE")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(PathBuf::from))
    else {
        return 0;
    };

    let dirs = [
        home.join(".gemini").join("antigravity-ide").join("conversations"),
        home.join(".gemini").join("antigravity").join("conversations"),
        home.join(".gemini").join("antigravity-cli").join("conversations"),
    ];

    let mut seen_conv_ids = HashSet::new();
    let mut inserted_total = 0usize;

    for dir in dirs {
        if !dir.exists() {
            continue;
        }
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_file() || path.extension().and_then(|s| s.to_str()) != Some("db") {
                continue;
            }
            let conv_id = path
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("")
                .to_string();
            if conv_id.is_empty() || !seen_conv_ids.insert(conv_id.clone()) {
                continue;
            }
            inserted_total += ingest_conversation_db(conn, &path, &conv_id);
        }
    }

    inserted_total
}

fn extract_workspace_name_from_db(src_conn: &Connection) -> Option<String> {
    let mut stmt = src_conn
        .prepare("SELECT value FROM trajectory_metadata_blob LIMIT 1")
        .or_else(|_| src_conn.prepare("SELECT * FROM trajectory_metadata_blob LIMIT 1"))
        .ok()?;
    let blob: Vec<u8> = stmt
        .query_row([], |row| {
            // Try column 1 first (key, value), else column 0
            row.get::<_, Vec<u8>>(1).or_else(|_| row.get::<_, Vec<u8>>(0))
        })
        .ok()?;
    let text = String::from_utf8_lossy(&blob);
    let idx = text.find("file:///")?;
    let rest = &text[idx + 8..];
    let end = rest
        .find(|c: char| (c as u32) < 32 || c == '"' || c == '\'' || c == '$' || c == '\x7f')
        .unwrap_or(rest.len());
    let raw_path = &rest[..end];
    let decoded = raw_path
        .replace("%20", " ")
        .replace("%26", "&")
        .replace("%3A", ":")
        .replace("%3a", ":");
    let trimmed = decoded.trim_end_matches(['/', '\\']);
    let folder = trimmed
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("")
        .trim()
        .to_string();
    if folder.is_empty() {
        None
    } else {
        Some(folder)
    }
}

fn ingest_conversation_db(conn: &Connection, db_path: &Path, conv_id: &str) -> usize {
    let path_str = format!("ag-conv:{}", conv_id);
    let last_idx = db::get_conv_last_idx(conn, &path_str).unwrap_or(-1);

    let Ok(src_conn) = Connection::open_with_flags(
        db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    ) else {
        return 0;
    };

    let display_label = extract_workspace_name_from_db(&src_conn)
        .unwrap_or_else(|| format!("Chat #{}", &conv_id[..conv_id.len().min(8)]));
    let _ = db::backfill_session_project(conn, "antigravity", conv_id, &display_label);

    // For live incremental rows (last_idx >= 0), use current UTC time because SQLite WAL writes
    // update the .db-wal file without always updating the main .db file's mtime.
    // For initial historical backfill (last_idx < 0), use the newest mtime of .db and .db-wal.
    let file_ts = if last_idx >= 0 {
        Utc::now().to_rfc3339()
    } else {
        let db_mtime = std::fs::metadata(db_path).and_then(|m| m.modified()).ok();
        let wal_path = PathBuf::from(format!("{}-wal", db_path.to_string_lossy()));
        let wal_mtime = std::fs::metadata(&wal_path).and_then(|m| m.modified()).ok();
        let newest = match (db_mtime, wal_mtime) {
            (Some(a), Some(b)) => Some(if b > a { b } else { a }),
            (a, b) => a.or(b),
        };
        newest
            .map(|t| chrono::DateTime::<Utc>::from(t).to_rfc3339())
            .unwrap_or_else(| | Utc::now().to_rfc3339())
    };

    let Ok(mut stmt) = src_conn.prepare(
        "SELECT idx, data FROM gen_metadata WHERE idx > ?1 ORDER BY idx ASC",
    ) else {
        return 0;
    };

    let Ok(rows) = stmt.query_map([last_idx], |row| {
        Ok((row.get::<_, i64>(0)?, row.get::<_, Vec<u8>>(1)?))
    }) else {
        return 0;
    };

    let mut max_idx = last_idx;
    let mut inserted = 0usize;

    for row in rows.flatten() {
        let (idx, blob) = row;
        if idx > max_idx {
            max_idx = idx;
        }
        if let Some(parsed) = decode_gen_metadata_pb(&blob) {
            if parsed.model.to_lowercase().contains("claude") {
                continue;
            }
            if parsed.input_tokens > 0 || parsed.output_tokens > 0 || parsed.cached_tokens > 0 {
                // Store idx as file_offset for fast integer deduplication per conversation
                if db::insert_session_usage(
                    conn,
                    &file_ts,
                    "antigravity",
                    conv_id,
                    &parsed.model,
                    &display_label,
                    parsed.input_tokens,
                    parsed.cached_tokens,
                    parsed.output_tokens,
                    idx,
                )
                .unwrap_or(false)
                {
                    inserted += 1;
                }
            }
        }
    }

    if max_idx > last_idx {
        let _ = db::set_file_offset(conn, &path_str, max_idx, None, None);
    }

    inserted
}

#[derive(Debug, Default)]
struct GenMetadataParsed {
    model: String,
    input_tokens: i64,
    cached_tokens: i64,
    output_tokens: i64,
}

fn read_varint(buf: &[u8], i: &mut usize) -> Option<u64> {
    let mut val = 0u64;
    let mut shift = 0u32;
    while *i < buf.len() {
        let b = buf[*i];
        *i += 1;
        val |= ((b & 0x7f) as u64) << shift;
        if b & 0x80 == 0 {
            return Some(val);
        }
        shift += 7;
        if shift >= 64 {
            return None;
        }
    }
    None
}

fn next_pb_field<'a>(buf: &'a [u8], i: &mut usize) -> Option<(u64, u64, PbVal<'a>)> {
    let tag = read_varint(buf, i)?;
    let fno = tag >> 3;
    let wt = tag & 7;
    match wt {
        0 => Some((fno, wt, PbVal::Varint(read_varint(buf, i)?))),
        1 => {
            if *i + 8 > buf.len() {
                return None;
            }
            *i += 8;
            Some((fno, wt, PbVal::Skip))
        }
        2 => {
            let len = read_varint(buf, i)? as usize;
            if *i + len > buf.len() {
                return None;
            }
            let slice = &buf[*i..*i + len];
            *i += len;
            Some((fno, wt, PbVal::Bytes(slice)))
        }
        5 => {
            if *i + 4 > buf.len() {
                return None;
            }
            *i += 4;
            Some((fno, wt, PbVal::Skip))
        }
        _ => None,
    }
}

enum PbVal<'a> {
    Varint(u64),
    Bytes(&'a [u8]),
    Skip,
}

fn decode_gen_metadata_pb(blob: &[u8]) -> Option<GenMetadataParsed> {
    let mut i = 0;
    let mut f1_bytes: Option<&[u8]> = None;

    while i < blob.len() {
        let (fno, _, val) = next_pb_field(blob, &mut i)?;
        if fno == 1 {
            if let PbVal::Bytes(b) = val {
                f1_bytes = Some(b);
                break;
            }
        }
    }

    let f1 = f1_bytes?;
    let mut j = 0;
    let mut out = GenMetadataParsed::default();
    let mut cfg_model: Option<String> = None;
    let mut display_model: Option<String> = None;

    while j < f1.len() {
        let (fno, _, val) = next_pb_field(f1, &mut j)?;
        match (fno, val) {
            (4, PbVal::Bytes(usage_buf)) => {
                let mut k = 0;
                let mut out_tok = 0i64;
                let mut think_tok = 0i64;
                while k < usage_buf.len() {
                    let (uf, _, uval) = next_pb_field(usage_buf, &mut k)?;
                    if let PbVal::Varint(v) = uval {
                        match uf {
                            1 => out.input_tokens = v as i64,       // uncached input
                            2 => out_tok = v as i64,                // output
                            3 => think_tok = v as i64,              // thinking
                            5 => out.cached_tokens = v as i64,      // cache_read
                            _ => {}
                        }
                    }
                }
                out.output_tokens = out_tok + think_tok;
            }
            (19, PbVal::Bytes(b)) => {
                cfg_model = Some(String::from_utf8_lossy(b).to_string());
            }
            (21, PbVal::Bytes(b)) => {
                display_model = Some(String::from_utf8_lossy(b).to_string());
            }
            _ => {}
        }
    }

    out.model = display_model
        .or(cfg_model)
        .unwrap_or_else(|| "antigravity".to_string());

    Some(out)
}

/// Checks whether Antigravity IDE / language_server is running locally.
pub fn check_antigravity_status(live_quota_available: bool) -> AntigravityStatus {
    let models = discover_antigravity_models();

    let mut ide_running = false;
    #[cfg(target_os = "windows")]
    {
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        if let Ok(out) = Command::new("tasklist")
            .args(["/FI", "IMAGENAME eq language_server.exe", "/NH"])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
        {
            let text = String::from_utf8_lossy(&out.stdout);
            ide_running = text.contains("language_server.exe");
        }
    }

    let status_note = if live_quota_available {
        "Live CLI quota".to_string()
    } else if ide_running {
        "Cached view only".to_string()
    } else {
        "IDE closed (offline)".to_string()
    };

    AntigravityStatus {
        ide_running,
        live_quota_available,
        status_note,
        models,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_agy_usage_json() {
        let dir = std::env::temp_dir().join(format!("aqrm_agy_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let db_path = dir.join("monitor.db");
        let conn = db::open_and_init(&db_path).unwrap();

        let sample: Value = serde_json::from_str(
            r#"{
                "command": {
                    "name": "usage",
                    "data": {
                        "groups": [
                            {
                                "name": "Gemini Models",
                                "buckets": [
                                    { "id": "gemini-weekly", "remaining_fraction": 0.98, "reset_time": "2026-12-30T02:45:58Z" },
                                    { "id": "gemini-5h", "remaining_fraction": 0.95, "reset_time": "2026-12-25T19:42:32Z" }
                                ]
                            }
                        ]
                    }
                }
            }"#,
        )
        .unwrap();

        assert!(parse_and_store_agy_usage(&conn, &sample));
        let snaps = db::latest_quota_snapshots(&conn).unwrap();
        assert_eq!(snaps.len(), 2);
        assert!((snaps[0].pct_used - 5.0).abs() < 0.1 || (snaps[1].pct_used - 5.0).abs() < 0.1);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
