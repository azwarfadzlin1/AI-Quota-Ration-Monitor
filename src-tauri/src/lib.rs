mod antigravity_collector;
mod codex_collector;
mod db;
mod pacing;

use antigravity_collector::AntigravityStatus;
use chrono::{Duration, Utc};
use db::{AppSettings, ModelUsageSummary, QuotaSnapshot, SessionUsageRow, TimeBucketBurn};
use notify::{RecommendedWatcher, RecursiveMode, Watcher};
use pacing::{PacingEvaluation, TrayStatus};
use serde::Serialize;
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::image::Image;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, WindowEvent};
use tauri_plugin_autostart::MacosLauncher;
use tauri_plugin_notification::NotificationExt;

pub struct AppState {
    pub db_path: PathBuf,
    pub ag_status: Mutex<AntigravityStatus>,
    pub sim_override: Mutex<Option<f64>>,
    pub last_agy_poll: Mutex<Option<std::time::Instant>>,
    pub last_agy_ok: Mutex<bool>,
}

#[derive(Debug, Clone, Serialize)]
pub struct DashboardPayload {
    pub db_path: String,
    pub primary_tool: String,
    pub pacing: PacingEvaluation,
    pub codex_pacing: PacingEvaluation,
    pub gemini_pacing: PacingEvaluation,
    pub snapshots: Vec<QuotaSnapshot>,
    pub quota_history: Vec<QuotaSnapshot>,
    pub daily_burn: Vec<TimeBucketBurn>,
    pub hourly_burn: Vec<TimeBucketBurn>,
    pub model_leaderboard: Vec<ModelUsageSummary>,
    pub recent_sessions: Vec<SessionUsageRow>,
    pub antigravity: AntigravityStatus,
    pub settings: AppSettings,
    pub last_updated: String,
}

fn make_tray_circle_icon(status: TrayStatus) -> Image<'static> {
    let size: u32 = 32;
    let (r, g, b) = match status {
        TrayStatus::Green => (34u8, 197u8, 94u8),   // #22c55e
        TrayStatus::Amber => (245u8, 158u8, 11u8), // #f59e0b
        TrayStatus::Red => (239u8, 68u8, 68u8),    // #ef4444
    };
    let mut rgba = Vec::with_capacity((size * size * 4) as usize);
    let center = (size as f32) / 2.0 - 0.5;
    let radius = 12.5_f32;
    let border = 14.5_f32;

    for y in 0..size {
        for x in 0..size {
            let dx = x as f32 - center;
            let dy = y as f32 - center;
            let dist = (dx * dx + dy * dy).sqrt();
            if dist <= radius {
                rgba.extend_from_slice(&[r, g, b, 255]);
            } else if dist <= border {
                rgba.extend_from_slice(&[15, 23, 42, 230]); // dark ring
            } else {
                rgba.extend_from_slice(&[0, 0, 0, 0]);
            }
        }
    }
    Image::new_owned(rgba, size, size)
}

fn build_dashboard_payload(state: &AppState) -> Result<DashboardPayload, String> {
    let conn = db::open_and_init(&state.db_path).map_err(|e| e.to_string())?;
    let settings = db::load_settings(&conn).map_err(|e| e.to_string())?;
    let now = Utc::now();
    let mut snapshots = db::latest_quota_snapshots(&conn).map_err(|e| e.to_string())?;
    // Auto-expire windows whose reset_at timestamp has already passed -> 0% used (100% full credit)
    for snap in &mut snapshots {
        if let Some(raw_reset) = snap.reset_at.as_deref() {
            if let Ok(reset_dt) = chrono::DateTime::parse_from_rfc3339(raw_reset) {
                if now >= reset_dt.with_timezone(&Utc) {
                    snap.pct_used = 0.0;
                    snap.is_reset = true;
                }
            }
        }
    }
    let quota_history = db::quota_history(&conn, 120).map_err(|e| e.to_string())?;
    let daily_burn = db::aggregated_burn(&conn, 10, 60).map_err(|e| e.to_string())?;
    let hourly_burn = db::aggregated_burn(&conn, 13, 80).map_err(|e| e.to_string())?;
    let model_leaderboard = db::model_usage_leaderboard(&conn).map_err(|e| e.to_string())?;
    let recent_sessions = db::recent_session_usage(&conn, 150).map_err(|e| e.to_string())?;

    let codex_weekly = snapshots
        .iter()
        .find(|s| s.source == "codex" && s.model_group.contains("weekly"))
        .or_else(|| snapshots.iter().find(|s| s.source == "codex"));
    let codex_5h = snapshots
        .iter()
        .find(|s| s.source == "codex" && s.model_group.contains("5h"));

    let gemini_weekly = snapshots
        .iter()
        .find(|s| s.source == "antigravity" && s.model_group.contains("gemini-weekly"))
        .or_else(|| snapshots.iter().find(|s| s.source == "antigravity"));
    let gemini_5h = snapshots
        .iter()
        .find(|s| s.source == "antigravity" && s.model_group.contains("5h"));

    let live_codex_pct = codex_weekly.map(|s| s.pct_used).unwrap_or(0.0);
    let sim_pct = state.sim_override.lock().ok().and_then(|g| *g);
    let codex_pct = sim_pct.unwrap_or(live_codex_pct);
    let gemini_pct = sim_pct.unwrap_or_else(|| gemini_weekly.map(|s| s.pct_used).unwrap_or(0.0));

    let gemini_alt_hint = format!(
        "Antigravity Gemini ({:.0}% weekly / {:.0}% 5h left)",
        (100.0 - gemini_pct).max(0.0),
        (100.0 - gemini_5h.map(|s| s.pct_used).unwrap_or(0.0)).max(0.0)
    );
    let codex_alt_hint = format!(
        "OpenAI Codex ({:.0}% weekly / {:.0}% 5h left)",
        (100.0 - codex_pct).max(0.0),
        (100.0 - codex_5h.map(|s| s.pct_used).unwrap_or(0.0)).max(0.0)
    );

    let codex_pacing = pacing::evaluate_pacing_detailed(
        codex_pct,
        codex_weekly
            .filter(|s| !s.is_reset)
            .and_then(|s| s.reset_at.as_deref()),
        codex_5h.map(|s| s.pct_used),
        codex_5h
            .filter(|s| !s.is_reset)
            .and_then(|s| s.reset_at.as_deref()),
        &settings.reset_day,
        settings.amber_pct,
        settings.red_pct,
        now,
        "Codex",
        Some(&gemini_alt_hint),
    );

    let gemini_pacing = pacing::evaluate_pacing_detailed(
        gemini_pct,
        gemini_weekly
            .filter(|s| !s.is_reset)
            .and_then(|s| s.reset_at.as_deref()),
        gemini_5h.map(|s| s.pct_used),
        gemini_5h
            .filter(|s| !s.is_reset)
            .and_then(|s| s.reset_at.as_deref()),
        &settings.reset_day,
        settings.amber_pct,
        settings.red_pct,
        now,
        "Gemini",
        Some(&codex_alt_hint),
    );

    // Overall pacing picks whichever weekly pool is currently more critical (Red > Amber > Green)
    let (primary_tool, pacing_eval) = match (codex_pacing.status, gemini_pacing.status) {
        (TrayStatus::Red, _) => ("Codex".to_string(), codex_pacing.clone()),
        (_, TrayStatus::Red) => ("Gemini".to_string(), gemini_pacing.clone()),
        (TrayStatus::Amber, _) => ("Codex".to_string(), codex_pacing.clone()),
        (_, TrayStatus::Amber) => ("Gemini".to_string(), gemini_pacing.clone()),
        _ => ("Codex".to_string(), codex_pacing.clone()),
    };

    let ag_ok = state.last_agy_ok.lock().map(|g| *g).unwrap_or(false);
    let ag_status = state
        .ag_status
        .lock()
        .map(|g| g.clone())
        .unwrap_or_else(|_| antigravity_collector::check_antigravity_status(ag_ok));

    Ok(DashboardPayload {
        db_path: state.db_path.to_string_lossy().to_string(),
        primary_tool,
        pacing: pacing_eval,
        codex_pacing,
        gemini_pacing,
        snapshots,
        quota_history,
        daily_burn,
        hourly_burn,
        model_leaderboard,
        recent_sessions,
        antigravity: ag_status,
        settings,
        last_updated: Utc::now().to_rfc3339(),
    })
}

fn run_collection_cycle(app: &AppHandle, force_agy: bool) {
    let state = app.state::<AppState>();
    let mut ag_ok = state.last_agy_ok.lock().map(|g| *g).unwrap_or(false);
    let mut any_new_data = force_agy;

    if let Ok(conn) = db::open_and_init(&state.db_path) {
        if let Some(codex_dir) = codex_collector::default_codex_sessions_dir() {
            let cstats = codex_collector::collect_codex_sessions(&conn, &codex_dir);
            if cstats.session_rows_inserted > 0 || cstats.quota_rows_inserted > 0 {
                any_new_data = true;
            }
        }
        if codex_collector::collect_codex_catalog_threads(&conn) > 0 {
            any_new_data = true;
        }
        let ag_inserted = antigravity_collector::collect_antigravity_conversations(&conn);
        if ag_inserted > 0 {
            any_new_data = true;
        }

        let should_poll_agy = force_agy
            || state
                .last_agy_poll
                .lock()
                .ok()
                .and_then(|g| *g)
                .map(|t| t.elapsed().as_secs() >= 300)
                .unwrap_or(true);

        if should_poll_agy {
            ag_ok = antigravity_collector::collect_antigravity_quotas(&conn);
            let _ = codex_collector::collect_codex_live_quotas(&conn);
            if let Ok(mut guard) = state.last_agy_poll.lock() {
                *guard = Some(std::time::Instant::now());
            }
            if let Ok(mut guard) = state.last_agy_ok.lock() {
                *guard = ag_ok;
            }
            any_new_data = true;
        }
    }

    if any_new_data {
        let ag = antigravity_collector::check_antigravity_status(ag_ok);
        if let Ok(mut guard) = state.ag_status.lock() {
            *guard = ag;
        }

        if let Ok(payload) = build_dashboard_payload(&state) {
            update_tray_visuals(app, &payload);
            maybe_send_threshold_toast(app, &state, &payload);
            let _ = app.emit("quota-updated", &payload);
        }
    }
}

fn update_tray_visuals(app: &AppHandle, payload: &DashboardPayload) {
    if let Some(tray) = app.tray_by_id("main-tray") {
        let _ = tray.set_icon(Some(make_tray_circle_icon(payload.pacing.status)));
        let max_pct = payload
            .snapshots
            .iter()
            .map(|s| s.pct_used)
            .fold(0.0_f64, f64::max);
        let pace_str = payload
            .pacing
            .pace
            .map(|p| format!("{:.2}x", p))
            .unwrap_or_else(|| "early week".to_string());
        let tooltip = format!(
            "AI Quota Monitor — {} ({:.0}% used, pace {}, reset {})",
            payload.pacing.status.label(),
            max_pct,
            pace_str,
            payload.pacing.reset_countdown
        );
        let _ = tray.set_tooltip(Some(tooltip));
    }
}

fn maybe_send_threshold_toast(app: &AppHandle, state: &AppState, payload: &DashboardPayload) {
    let status = payload.pacing.status;
    if status == TrayStatus::Green {
        return;
    }
    let level = status.as_str();
    let window_key = &payload.pacing.window_key;

    let Ok(conn) = db::open_and_init(&state.db_path) else {
        return;
    };
    if !db::can_send_notification(&conn, window_key, level).unwrap_or(false) {
        return;
    }

    let top_model = payload
        .model_leaderboard
        .first()
        .map(|m| m.model.as_str())
        .unwrap_or("active models");

    let (title, body) = match status {
        TrayStatus::Amber => (
            "AI Quota Watch (Amber)",
            format!(
                "Burn pace is elevated ({} until reset). Consider stepping routine edits down from {} to a lighter model.",
                payload.pacing.reset_countdown, top_model
            ),
        ),
        TrayStatus::Red => (
            "AI Quota Ration Alert (Red)",
            format!(
                "High burn rate! Top model: {}. Reset in {}. Throttle heavy sessions.",
                top_model, payload.pacing.reset_countdown
            ),
        ),
        TrayStatus::Green => return,
    };

    if app
        .notification()
        .builder()
        .title(title)
        .body(body)
        .show()
        .is_ok()
    {
        let _ = db::record_notification_sent(&conn, window_key, level);
    }
}

#[tauri::command]
fn get_dashboard_state(state: tauri::State<AppState>) -> Result<DashboardPayload, String> {
    build_dashboard_payload(&state)
}

#[tauri::command]
fn refresh_now(app: AppHandle, state: tauri::State<AppState>) -> Result<DashboardPayload, String> {
    run_collection_cycle(&app, true);
    build_dashboard_payload(&state)
}

#[tauri::command]
fn save_app_settings(
    app: AppHandle,
    state: tauri::State<AppState>,
    settings: AppSettings,
) -> Result<DashboardPayload, String> {
    let conn = db::open_and_init(&state.db_path).map_err(|e| e.to_string())?;
    db::save_settings(&conn, &settings).map_err(|e| e.to_string())?;
    let payload = build_dashboard_payload(&state)?;
    update_tray_visuals(&app, &payload);
    let _ = app.emit("quota-updated", &payload);
    Ok(payload)
}

#[tauri::command]
fn simulate_threshold_breach(
    app: AppHandle,
    state: tauri::State<AppState>,
    level: String,
) -> Result<DashboardPayload, String> {
    let conn = db::open_and_init(&state.db_path).map_err(|e| e.to_string())?;
    let settings = db::load_settings(&conn).map_err(|e| e.to_string())?;
    let (lvl, sim_pct) = if level == "red" {
        ("red", (settings.red_pct + 5.0).min(100.0))
    } else if level == "green" {
        ("green", 25.0)
    } else {
        ("amber", (settings.amber_pct + 5.0).min(settings.red_pct - 1.0))
    };

    if let Ok(mut guard) = state.sim_override.lock() {
        *guard = Some(sim_pct);
    }

    let payload = build_dashboard_payload(&state)?;
    update_tray_visuals(&app, &payload);

    if lvl != "green" {
        let sim_window = format!("sim-{}", Utc::now().format("%Y%m%d"));
        if db::can_send_notification(&conn, &sim_window, lvl).map_err(|e| e.to_string())? {
            let (title, body) = if lvl == "red" {
                (
                    "AI Quota Ration Alert (Simulated Red)",
                    "Simulated breach: 90%+ weekly quota used. Consider throttling heavy threads.",
                )
            } else {
                (
                    "AI Quota Watch (Simulated Amber)",
                    "Simulated breach: 75% weekly quota used. Consider switching routine edits to a lighter model.",
                )
            };
            if app.notification().builder().title(title).body(body).show().is_ok() {
                let _ = db::record_notification_sent(&conn, &sim_window, lvl);
            }
        }
    }

    Ok(payload)
}

#[tauri::command]
fn clear_simulation(
    app: AppHandle,
    state: tauri::State<AppState>,
) -> Result<DashboardPayload, String> {
    if let Ok(mut guard) = state.sim_override.lock() {
        *guard = None;
    }
    let payload = build_dashboard_payload(&state)?;
    update_tray_visuals(&app, &payload);
    Ok(payload)
}

#[tauri::command]
fn restore_main_window(app: AppHandle) {
    if let Some(overlay) = app.get_webview_window("overlay") {
        let _ = overlay.hide();
    }
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.show();
        let _ = main.unminimize();
        let _ = main.set_focus();
    }
}

#[tauri::command]
fn hide_overlay(app: AppHandle) {
    if let Some(overlay) = app.get_webview_window("overlay") {
        let _ = overlay.hide();
    }
}

fn position_and_show_overlay(app: &AppHandle) {
    let state = app.state::<AppState>();
    let enabled = db::open_and_init(&state.db_path)
        .and_then(|c| db::load_settings(&c))
        .map(|s| s.overlay_on_minimize)
        .unwrap_or(true);
    if !enabled {
        return;
    }

    if let Some(overlay) = app.get_webview_window("overlay") {
        if let Ok(Some(monitor)) = overlay.current_monitor() {
            let scale = monitor.scale_factor();
            let size = monitor.size();
            let pos = monitor.position();
            let w_px = (348.0 * scale) as i32;
            let h_px = (286.0 * scale) as i32;
            let margin = (20.0 * scale) as i32;
            let taskbar_margin = (68.0 * scale) as i32;
            let x = pos.x + size.width as i32 - w_px - margin;
            let y = pos.y + size.height as i32 - h_px - taskbar_margin;
            let _ = overlay.set_position(tauri::Position::Physical(tauri::PhysicalPosition { x, y }));
        }
        let _ = overlay.show();
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_autostart::init(
            MacosLauncher::LaunchAgent,
            Some(vec!["--minimized"]),
        ))
        .setup(|app| {
            let app_data_dir = app
                .path()
                .app_data_dir()
                .unwrap_or_else(|_| std::env::temp_dir().join("ai-quota-ration-monitor"));
            let db_path = app_data_dir.join("monitor.db");
            let _ = db::open_and_init(&db_path);

            let ag_init = AntigravityStatus {
                ide_running: false,
                live_quota_available: false,
                status_note: "Checking...".to_string(),
                models: Vec::new(),
            };
            app.manage(AppState {
                db_path,
                ag_status: Mutex::new(ag_init),
                sim_override: Mutex::new(None),
                last_agy_poll: Mutex::new(None),
                last_agy_ok: Mutex::new(false),
            });

            // Build system tray menu
            let open_item = MenuItem::with_id(app, "open", "Open Dashboard", true, None::<&str>)?;
            let refresh_item = MenuItem::with_id(app, "refresh", "Refresh Now", true, None::<&str>)?;
            let snooze_item =
                MenuItem::with_id(app, "snooze", "Snooze Alerts (1h)", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open_item, &refresh_item, &snooze_item, &quit_item])?;

            let _tray = TrayIconBuilder::with_id("main-tray")
                .icon(make_tray_circle_icon(TrayStatus::Green))
                .tooltip("AI Quota & Ration Monitor")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        let app = tray.app_handle();
                        if let Some(overlay) = app.get_webview_window("overlay") {
                            let _ = overlay.hide();
                        }
                        if let Some(win) = app.get_webview_window("main") {
                            let _ = win.show();
                            let _ = win.unminimize();
                            let _ = win.set_focus();
                        }
                    }
                })
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "open" => {
                        if let Some(overlay) = app.get_webview_window("overlay") {
                            let _ = overlay.hide();
                        }
                        if let Some(win) = app.get_webview_window("main") {
                            let _ = win.show();
                            let _ = win.unminimize();
                            let _ = win.set_focus();
                        }
                    }
                    "refresh" => {
                        let handle = app.clone();
                        tauri::async_runtime::spawn(async move {
                            run_collection_cycle(&handle, true);
                        });
                    }
                    "snooze" => {
                        let state = app.state::<AppState>();
                        if let Ok(conn) = db::open_and_init(&state.db_path) {
                            if let Ok(mut s) = db::load_settings(&conn) {
                                s.snooze_until = Some((Utc::now() + Duration::hours(1)).to_rfc3339());
                                let _ = db::save_settings(&conn, &s);
                            }
                        }
                    }
                    "quit" => {
                        app.exit(0);
                    }
                    _ => {}
                })
                .build(app)?;

            // Show and focus the main window on normal launch (unless started with --minimized)
            if !std::env::args().any(|a| a == "--minimized") {
                if let Some(win) = app.get_webview_window("main") {
                    let _ = win.show();
                    let _ = win.unminimize();
                    let _ = win.set_focus();
                }
            }

            // Initial collection + periodic background polling
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                run_collection_cycle(&handle, true);

                // Optional native Windows file watcher for Codex sessions & Antigravity conversations
                let (tx, mut rx) = tokio_sync_mpsc_channel();
                let _watcher = start_log_watchers(tx);

                loop {
                    // Fast 5-second local file rescan (Codex .jsonl + Antigravity .db/-wal)
                    // so new chats/turns are picked up automatically even if Windows notify misses a WAL write.
                    // Heavy `agy -p "/usage"` CLI poll stays rate-limited to every 5 minutes inside run_collection_cycle.
                    tokio_sleep_or_watch(&mut rx, 5).await;
                    run_collection_cycle(&handle, false);
                }
            });

            Ok(())
        })
        .on_window_event(|window, event| match event {
            WindowEvent::CloseRequested { api, .. } => {
                let _ = window.hide();
                if window.label() == "main" {
                    if let Some(overlay) = window.app_handle().get_webview_window("overlay") {
                        let _ = overlay.hide();
                    }
                }
                api.prevent_close();
            }
            WindowEvent::Resized(_) | WindowEvent::Moved(_) => {
                if window.label() == "main" {
                    if window.is_minimized().unwrap_or(false) {
                        position_and_show_overlay(window.app_handle());
                    } else if window.is_visible().unwrap_or(false) {
                        if let Some(overlay) = window.app_handle().get_webview_window("overlay") {
                            let _ = overlay.hide();
                        }
                    }
                }
            }
            _ => {}
        })
        .invoke_handler(tauri::generate_handler![
            get_dashboard_state,
            refresh_now,
            save_app_settings,
            simulate_threshold_breach,
            clear_simulation,
            restore_main_window,
            hide_overlay
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

fn tokio_sync_mpsc_channel() -> (
    std::sync::mpsc::Sender<()>,
    std::sync::mpsc::Receiver<()>,
) {
    std::sync::mpsc::channel()
}

fn start_log_watchers(tx: std::sync::mpsc::Sender<()>) -> Option<RecommendedWatcher> {
    let mut watcher = notify::recommended_watcher(move |res: Result<notify::Event, _>| {
        if res.is_ok() {
            let _ = tx.send(());
        }
    })
    .ok()?;

    let mut watched_any = false;
    if let Some(codex_dir) = codex_collector::default_codex_sessions_dir() {
        if codex_dir.exists() && watcher.watch(&codex_dir, RecursiveMode::Recursive).is_ok() {
            watched_any = true;
        }
    }
    if let Some(home) = std::env::var_os("USERPROFILE")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(PathBuf::from))
    {
        let codex_sqlite = home.join(".codex").join("sqlite");
        if codex_sqlite.exists() && watcher.watch(&codex_sqlite, RecursiveMode::NonRecursive).is_ok() {
            watched_any = true;
        }
        for sub in ["antigravity", "antigravity-ide", "antigravity-cli"] {
            let conv_dir = home.join(".gemini").join(sub).join("conversations");
            if conv_dir.exists() && watcher.watch(&conv_dir, RecursiveMode::NonRecursive).is_ok() {
                watched_any = true;
            }
        }
    }

    if watched_any {
        Some(watcher)
    } else {
        None
    }
}

async fn tokio_sleep_or_watch(rx: &mut std::sync::mpsc::Receiver<()>, secs: u64) {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(secs.max(3));
    while std::time::Instant::now() < deadline {
        if rx.try_recv().is_ok() {
            // Drain any burst of file events quickly for near real-time UI updates
            while rx.try_recv().is_ok() {}
            std::thread::sleep(std::time::Duration::from_millis(150));
            return;
        }
        tauri::async_runtime::spawn_blocking(|| {
            std::thread::sleep(std::time::Duration::from_millis(200));
        })
        .await
        .ok();
    }
}
