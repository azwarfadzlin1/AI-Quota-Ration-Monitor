import { useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  disable as disableAutostart,
  enable as enableAutostart,
  isEnabled as isAutostartEnabled,
} from "@tauri-apps/plugin-autostart";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import {
  AlertTriangle,
  Bell,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  Gauge,
  LayoutGrid,
  Moon,
  RefreshCw,
  Sun,
  Table2,
} from "lucide-react";
import SpeedometerGauge from "./components/SpeedometerGauge";
import QuotaCharts from "./components/QuotaCharts";
import LiveCountdown from "./components/LiveCountdown";
import type { AppSettings, DashboardPayload, TrayStatus } from "./types";

type Tab = "overview" | "models" | "sessions" | "settings";
type ToolFilter = "all" | "gemini" | "codex";

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function formatTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatAgo(iso: string | null | undefined, nowMs: number): string {
  if (!iso) return "—";
  const diffSec = Math.max(0, Math.floor((nowMs - new Date(iso).getTime()) / 1000));
  if (Number.isNaN(diffSec)) return "—";
  if (diffSec < 60) return `${diffSec}s ago`;
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ${mins % 60}m ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

function formatWindowLabel(source: string, modelGroup: string): string {
  if (source === "codex") {
    if (modelGroup === "codex-5h") return "Codex • 5-Hour Limit";
    if (modelGroup === "codex-weekly") return "Codex • Weekly Limit";
    return `Codex • ${modelGroup}`;
  }
  if (source === "antigravity") {
    if (modelGroup === "gemini-5h") return "Antigravity Gemini • 5-Hour Limit";
    if (modelGroup === "gemini-weekly") return "Antigravity Gemini • Weekly Limit";
    return `Antigravity • ${modelGroup}`;
  }
  return `${source} • ${modelGroup}`;
}

function normalizeTokens(source: string, input: number, cached: number) {
  if (source === "codex") {
    const uncached = Math.max(0, input - cached);
    const totalPrompt = Math.max(input, cached);
    const cachePct = totalPrompt > 0 ? (cached / totalPrompt) * 100 : 0;
    return { uncached, cached, cachePct };
  }
  const totalPrompt = input + cached;
  const cachePct = totalPrompt > 0 ? (cached / totalPrompt) * 100 : 0;
  return { uncached: input, cached, cachePct };
}

export default function App() {
  const [tab, setTab] = useState<Tab>("overview");
  const [toolFilter, setToolFilter] = useState<ToolFilter>("all");
  const [data, setData] = useState<DashboardPayload | null>(null);
  const [draftSettings, setDraftSettings] = useState<AppSettings | null>(null);
  const [autostart, setAutostart] = useState(false);
  const [theme, setTheme] = useState<"dark" | "light">("dark");
  const [chartSource, setChartSource] = useState<string>("codex");
  const [modelsView, setModelsView] = useState<"grid" | "table">("grid");
  const [gaugeMetric, setGaugeMetric] = useState<"share" | "cache">("share");
  const [showUnusedModels, setShowUnusedModels] = useState(false);
  const [modelFilter, setModelFilter] = useState<string>("all");
  const [flaggedOnly, setFlaggedOnly] = useState(false);
  const [simActive, setSimActive] = useState<string | null>(null);
  const [copiedPath, setCopiedPath] = useState(false);
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [nowTick, setNowTick] = useState(Date.now());
  const [availableUpdate, setAvailableUpdate] = useState<Update | null>(null);
  const [updateChecking, setUpdateChecking] = useState(false);
  const [updateInstalling, setUpdateInstalling] = useState(false);
  const [updateProgress, setUpdateProgress] = useState<number | null>(null);
  const [updateStatusMsg, setUpdateStatusMsg] = useState<string | null>(null);

  const loadData = async () => {
    try {
      const payload = await invoke<DashboardPayload>("get_dashboard_state");
      setData(payload);
      setDraftSettings((prev) => prev ?? payload.settings);
      if (payload.settings.theme === "light" || payload.settings.theme === "dark") {
        setTheme(payload.settings.theme);
      }
    } catch (e) {
      setToastMsg(`Failed to load dashboard: ${String(e)}`);
    }
  };

  useEffect(() => {
    loadData();
    isAutostartEnabled()
      .then(setAutostart)
      .catch(() => {});

    const unlistenPromise = listen<DashboardPayload>("quota-updated", (event) => {
      setData(event.payload);
      setToastMsg((prev) => (prev?.startsWith("Failed to load dashboard") ? null : prev));
      if (event.payload.settings.theme === "light" || event.payload.settings.theme === "dark") {
        setTheme(event.payload.settings.theme);
      }
    });

    // Silent background update check on startup
    check()
      .then((update) => {
        if (update?.available) {
          setAvailableUpdate(update);
        }
      })
      .catch(() => {
        // Ignore when offline or before first GitHub Release is published
      });

    // Silent 15s DB state refresh so expired windows auto-reset (1s countdowns tick inside LiveCountdown)
    const syncTimer = window.setInterval(() => {
      setNowTick(Date.now());
      invoke<DashboardPayload>("get_dashboard_state")
        .then((payload) => setData(payload))
        .catch(() => {});
    }, 15_000);

    return () => {
      window.clearInterval(syncTimer);
      unlistenPromise.then((u) => u());
    };
  }, []);

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      const payload = await invoke<DashboardPayload>("refresh_now");
      setData(payload);
    } finally {
      setRefreshing(false);
    }
  };

  const handleToggleTheme = async () => {
    const next = theme === "dark" ? "light" : "dark";
    setTheme(next);
    if (draftSettings) {
      const updated = { ...draftSettings, theme: next } as AppSettings;
      setDraftSettings(updated);
      try {
        const payload = await invoke<DashboardPayload>("save_app_settings", { settings: updated });
        setData(payload);
      } catch {}
    }
  };

  const handleSaveSettings = async () => {
    if (!draftSettings) return;
    try {
      const payload = await invoke<DashboardPayload>("save_app_settings", {
        settings: { ...draftSettings, theme },
      });
      setData(payload);
      setDraftSettings(payload.settings);
      setToastMsg("Settings saved.");
    } catch (e) {
      setToastMsg(`Error saving settings: ${String(e)}`);
    }
  };

  const handleToggleAutostart = async () => {
    try {
      if (autostart) {
        await disableAutostart();
        setAutostart(false);
      } else {
        await enableAutostart();
        setAutostart(true);
      }
    } catch (e) {
      setToastMsg(`Autostart error: ${String(e)}`);
    }
  };

  const handleSimulateBreach = async (level: "green" | "amber" | "red") => {
    try {
      const payload = await invoke<DashboardPayload>("simulate_threshold_breach", { level });
      setData(payload);
      setSimActive(level);
      setToastMsg(`Simulating ${level.toUpperCase()} state across dashboard, tray, and toast.`);
    } catch (e) {
      setToastMsg(`Simulation error: ${String(e)}`);
    }
  };

  const handleClearSimulation = async () => {
    try {
      const payload = await invoke<DashboardPayload>("clear_simulation");
      setData(payload);
      setSimActive(null);
      setToastMsg("Restored live quota data.");
    } catch (e) {
      setToastMsg(`Error resetting simulation: ${String(e)}`);
    }
  };

  const handleCheckUpdates = async () => {
    setUpdateChecking(true);
    setUpdateStatusMsg(null);
    try {
      const update = await check();
      if (update?.available) {
        setAvailableUpdate(update);
        setUpdateStatusMsg(`Update v${update.version} is ready to install.`);
      } else {
        setAvailableUpdate(null);
        setUpdateStatusMsg("You are on the latest version.");
      }
    } catch (e) {
      setUpdateStatusMsg(`Could not check for updates: ${String(e)}`);
    } finally {
      setUpdateChecking(false);
    }
  };

  const handleInstallUpdate = async () => {
    if (!availableUpdate) return;
    setUpdateInstalling(true);
    setUpdateProgress(0);
    let downloaded = 0;
    let total = 0;
    try {
      await availableUpdate.downloadAndInstall((event) => {
        if (event.event === "Started") {
          total = event.data.contentLength ?? 0;
        } else if (event.event === "Progress") {
          downloaded += event.data.chunkLength;
          if (total > 0) {
            setUpdateProgress(Math.min(100, Math.round((downloaded / total) * 100)));
          }
        } else if (event.event === "Finished") {
          setUpdateProgress(100);
        }
      });
      await relaunch();
    } catch (e) {
      setToastMsg(`Update failed: ${String(e)}`);
      setUpdateInstalling(false);
      setUpdateProgress(null);
    }
  };

  const handleCopyDbPath = async () => {
    if (!data) return;
    try {
      await navigator.clipboard.writeText(data.db_path);
      setCopiedPath(true);
      setTimeout(() => setCopiedPath(false), 1800);
    } catch {}
  };

  const isDark = theme === "dark";

  // Palette classes for Dark Mode (Glassmorphism) and Warm Light Mode (unchanged)
  const ui = isDark
    ? {
        bg: "dark-glass-canvas text-zinc-100",
        header: "dark-glass-header border-white/[0.09] sticky top-0 z-20",
        card: "dark-glass-card border-white/[0.11]",
        subcard: "dark-glass-subcard border-white/[0.09]",
        navWrap: "bg-white/[0.05] border-white/[0.10] backdrop-blur-md",
        navActive:
          "bg-white/[0.15] text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.2)]",
        navIdle: "text-zinc-400 hover:text-zinc-100",
        muted: "text-zinc-400",
        input: "bg-white/[0.05] border-white/[0.12] text-zinc-100 backdrop-blur-md",
        btn: "bg-white/[0.06] hover:bg-white/[0.12] border-white/[0.12] text-zinc-100 backdrop-blur-md",
        tableHead: "bg-white/[0.04] text-zinc-400 border-white/[0.09]",
        rowHover: "hover:bg-white/[0.045]",
        divider: "divide-white/[0.08]",
        gridLine: "rgba(255,255,255,0.08)",
        axisText: "#94a3b8",
      }
    : {
        bg: "bg-[#faf8f3] text-[#292524]",
        header: "bg-[#fdfcf8] border-[#e7e2d5]",
        card: "bg-[#ffffff] border-[#e7e2d5] shadow-[0_1px_2px_rgba(41,37,36,0.04)]",
        subcard: "bg-[#faf8f3] border-[#e7e2d5]",
        navWrap: "bg-[#f3efe4] border-[#e7e2d5]",
        navActive: "bg-[#f6e6be] text-[#292524] shadow-sm",
        navIdle: "text-[#78716c] hover:text-[#292524]",
        muted: "text-[#78716c]",
        input: "bg-[#faf8f3] border-[#d6d0c2] text-[#292524]",
        btn: "bg-[#f5f2ea] hover:bg-[#ebe6d8] border-[#d6d0c2] text-[#292524]",
        tableHead: "bg-[#f7f4ec] text-[#78716c] border-[#e7e2d5]",
        rowHover: "hover:bg-[#faf7ef]",
        divider: "divide-[#eee9dc]",
        gridLine: "#e7e2d5",
        axisText: "#78716c",
      };

  const statusMeta: Record<TrayStatus, { pill: string; dot: string; text: string; stroke: string }> = {
    green: {
      pill: isDark
        ? "bg-emerald-500/15 text-emerald-300 border-emerald-500/30"
        : "bg-emerald-100 text-emerald-800 border-emerald-300",
      dot: "bg-emerald-500",
      text: "On pace",
      stroke: "#10b981",
    },
    amber: {
      pill: isDark
        ? "bg-amber-500/15 text-amber-300 border-amber-500/30"
        : "bg-amber-100 text-amber-800 border-amber-300",
      dot: "bg-amber-500",
      text: "Watch",
      stroke: "#f59e0b",
    },
    red: {
      pill: isDark
        ? "bg-rose-500/15 text-rose-300 border-rose-500/30"
        : "bg-rose-100 text-rose-800 border-rose-300",
      dot: "bg-rose-500",
      text: "Over pace",
      stroke: "#e11d48",
    },
  };

  const headerToolLabel =
    toolFilter === "gemini"
      ? "Gemini"
      : toolFilter === "codex"
      ? "Codex"
      : data?.primary_tool ?? "Codex";

  // Unified models list (Codex + Antigravity) with normalized Uncached / Cache % / Output
  const unifiedModels = useMemo(() => {
    if (!data) return [];
    const rows: Array<{
      key: string;
      source: string;
      model: string;
      statusText: string;
      uncached: number;
      cachePct: number | null;
      output: number;
      turns: number;
      lastSeen: string | null;
    }> = [];

    for (const m of data.model_leaderboard) {
      const norm = normalizeTokens(m.source, m.total_input_tokens, m.total_cached_tokens);
      rows.push({
        key: `${m.source}:${m.model}`,
        source: m.source,
        model: m.model,
        statusText: "Active",
        uncached: norm.uncached,
        cachePct: norm.cachePct,
        output: m.total_output_tokens,
        turns: m.turn_count,
        lastSeen: m.last_seen,
      });
    }

    for (const ag of data.antigravity.models) {
      const exists = rows.some(
        (r) => r.source === "antigravity" && (r.model === ag.display_name || r.model === ag.id)
      );
      if (!exists) {
        const snap = data.snapshots.find(
          (s) => s.source === "antigravity" && s.model_group.startsWith(ag.group)
        );
        rows.push({
          key: `antigravity:${ag.id}`,
          source: "antigravity",
          model: ag.display_name,
          statusText: snap
            ? `${snap.pct_used.toFixed(0)}% used`
            : data.antigravity.live_quota_available
            ? "Available"
            : "No usage yet",
          uncached: 0,
          cachePct: null,
          output: 0,
          turns: 0,
          lastSeen: snap ? snap.timestamp : null,
        });
      }
    }

    return rows;
  }, [data]);

  const visibleModels = useMemo(() => {
    return unifiedModels.filter((m) => {
      if (toolFilter === "codex") return m.source === "codex";
      if (toolFilter === "gemini") return m.source === "antigravity";
      return true;
    });
  }, [unifiedModels, toolFilter]);

  const maxModelTokens = useMemo(() => {
    const active = visibleModels.filter((m) => m.uncached + m.output > 0);
    return Math.max(1, ...active.map((m) => m.uncached + m.output));
  }, [visibleModels]);

  const bloatThreshold = (data?.settings.context_bloat_k ?? 120) * 1000;

  const filteredSessions = useMemo(() => {
    if (!data) return [];
    return data.recent_sessions.filter((s) => {
      if (toolFilter === "codex" && s.source !== "codex") return false;
      if (toolFilter === "gemini" && s.source !== "antigravity") return false;
      if (modelFilter !== "all" && s.model !== modelFilter) return false;
      const norm = normalizeTokens(s.source, s.input_tokens, s.cached_tokens);
      const isBloat = norm.cached >= bloatThreshold || s.output_tokens > 5000;
      if (flaggedOnly && !isBloat) return false;
      return true;
    });
  }, [data, toolFilter, modelFilter, flaggedOnly, bloatThreshold]);

  const sessionModels = useMemo(() => {
    if (!data) return [];
    const scoped = data.recent_sessions.filter((s) => {
      if (toolFilter === "codex") return s.source === "codex";
      if (toolFilter === "gemini") return s.source === "antigravity";
      return true;
    });
    return Array.from(new Set(scoped.map((s) => s.model)));
  }, [data, toolFilter]);

  // Daily token burn summary for Sessions vertical bar chart
  const dailySessionBurn = useMemo(() => {
    const map = new Map<string, { label: string; tokens: number; turns: number }>();
    for (const s of filteredSessions) {
      const d = new Date(s.timestamp);
      const key = Number.isNaN(d.getTime())
        ? s.timestamp.slice(0, 10)
        : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
      const label = Number.isNaN(d.getTime())
        ? key
        : d.toLocaleDateString(undefined, { day: "numeric", month: "short" });
      const norm = normalizeTokens(s.source, s.input_tokens, s.cached_tokens);
      const prev = map.get(key) ?? { label, tokens: 0, turns: 0 };
      prev.tokens += norm.uncached + s.output_tokens;
      prev.turns += 1;
      map.set(key, prev);
    }
    return Array.from(map.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .slice(-10)
      .map(([, v]) => v);
  }, [filteredSessions]);

  const fiveHourStatus = (pct: number): TrayStatus => {
    if (!data) return "green";
    if (pct >= data.settings.red_pct) return "red";
    if (pct >= data.settings.amber_pct) return "amber";
    return "green";
  };

  const renderStatusBeacon = (
    status: TrayStatus,
    pctUsed: number,
    tooltip: string,
    labelPrefix?: string
  ) => {
    const st = statusMeta[status];
    const pctLeft = Math.max(0, Math.min(100, 100 - pctUsed));
    const litBars =
      pctLeft <= 1 ? 0 : Math.min(5, Math.max(1, Math.round(pctLeft / 20)));
    const barColor =
      status === "red"
        ? "bg-rose-500"
        : status === "amber"
        ? "bg-amber-500"
        : "bg-emerald-500";
    const pingColor =
      status === "red"
        ? "bg-rose-400"
        : status === "amber"
        ? "bg-amber-400"
        : "bg-emerald-400";

    return (
      <span
        className={`inline-flex items-center gap-2 px-2.5 py-1 rounded-full text-xs font-medium border ${st.pill}`}
        title={tooltip}
      >
        <span className="relative flex h-2.5 w-2.5 shrink-0">
          <span
            className={`animate-ping absolute inline-flex h-full w-full rounded-full opacity-70 ${pingColor}`}
          />
          <span className={`relative inline-flex rounded-full h-2.5 w-2.5 ${st.dot}`} />
        </span>
        {labelPrefix && <span className="font-semibold">{labelPrefix}</span>}
        <span className="inline-flex items-center gap-0.5" aria-hidden="true">
          {[1, 2, 3, 4, 5].map((seg) => (
            <span
              key={seg}
              className={`h-2.5 w-1.5 rounded-[2px] transition-colors ${
                seg <= litBars
                  ? barColor
                  : isDark
                  ? "bg-zinc-700/70"
                  : "bg-black/10"
              }`}
            />
          ))}
        </span>
      </span>
    );
  };

  return (
    <div className={`min-h-screen flex flex-col transition-colors duration-200 ${ui.bg}`}>
      {/* Top Bar */}
      <header className={`border-b px-5 py-3 flex items-center justify-between gap-4 ${ui.header}`}>
        <div className="flex items-center gap-2.5">
          <Gauge className={`h-5 w-5 ${isDark ? "text-zinc-300" : "text-amber-700"}`} />
          <span className="text-sm font-semibold tracking-tight">Quota Monitor</span>
        </div>

        {/* Centered Pill Tabs */}
        <nav className={`inline-flex items-center p-1 rounded-xl border ${ui.navWrap}`}>
          {(["overview", "models", "sessions", "settings"] as const).map((t) => (
            <button
              key={t}
              onClick={() => setTab(t)}
              className={`px-3.5 py-1 rounded-lg text-xs font-medium capitalize transition cursor-pointer ${
                tab === t ? ui.navActive : ui.navIdle
              }`}
            >
              {t}
            </button>
          ))}
        </nav>

        {/* Right Controls */}
        <div className="flex items-center gap-2">
          {data && toolFilter === "all" ? (
            <div className="flex items-center gap-1.5">
              {(() => {
                const c5h = data.snapshots.find((s) => s.source === "codex" && s.model_group.includes("5h"))?.pct_used ?? 0;
                const g5h = data.snapshots.find((s) => s.source === "antigravity" && s.model_group.includes("5h"))?.pct_used ?? 0;
                return (
                  <>
                    {renderStatusBeacon(
                      fiveHourStatus(c5h),
                      c5h,
                      `Codex 5-Hour Window: ${(100 - c5h).toFixed(0)}% left (${c5h.toFixed(1)}% used)`,
                      "Codex 5h"
                    )}
                    {renderStatusBeacon(
                      fiveHourStatus(g5h),
                      g5h,
                      `Gemini 5-Hour Window: ${(100 - g5h).toFixed(0)}% left (${g5h.toFixed(1)}% used)`,
                      "Gemini 5h"
                    )}
                  </>
                );
              })()}
            </div>
          ) : (
            data && (() => {
              const p5h =
                toolFilter === "gemini"
                  ? data.snapshots.find((s) => s.source === "antigravity" && s.model_group.includes("5h"))?.pct_used ?? 0
                  : data.snapshots.find((s) => s.source === "codex" && s.model_group.includes("5h"))?.pct_used ?? 0;
              return renderStatusBeacon(
                fiveHourStatus(p5h),
                p5h,
                `${headerToolLabel} 5-Hour Window: ${(100 - p5h).toFixed(0)}% left (${p5h.toFixed(1)}% used)`,
                `${headerToolLabel} 5h`
              );
            })()
          )}
          <button
            onClick={handleToggleTheme}
            title={isDark ? "Switch to Light Mode" : "Switch to Dark Mode"}
            className={`p-1.5 rounded-lg border transition cursor-pointer ${ui.btn}`}
          >
            {isDark ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
          </button>
          <button
            onClick={handleRefresh}
            disabled={refreshing}
            title="Refresh Now"
            className={`p-1.5 rounded-lg border transition cursor-pointer disabled:opacity-50 ${ui.btn}`}
          >
            <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? "animate-spin" : ""}`} />
          </button>
        </div>
      </header>

      {/* Auto-Update Banner */}
      {availableUpdate && (
        <div
          className={`mx-5 mt-3 px-4 py-2.5 rounded-xl border text-xs flex items-center justify-between gap-3 ${
            isDark
              ? "bg-emerald-500/15 border-emerald-400/30 text-emerald-200 backdrop-blur-md"
              : "bg-emerald-50 border-emerald-300 text-emerald-900"
          }`}
        >
          <div className="flex items-center gap-2">
            <Download className="h-4 w-4 shrink-0" />
            <span>
              <strong>Update v{availableUpdate.version}</strong> is available.
              {updateInstalling && updateProgress !== null
                ? ` Downloading (${updateProgress}%)…`
                : ""}
            </span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              onClick={handleInstallUpdate}
              disabled={updateInstalling}
              className={`px-3 py-1 rounded-lg font-semibold cursor-pointer disabled:opacity-60 ${
                isDark
                  ? "bg-emerald-500 hover:bg-emerald-400 text-slate-950"
                  : "bg-emerald-600 hover:bg-emerald-700 text-white"
              }`}
            >
              {updateInstalling ? "Installing…" : "Install & Restart"}
            </button>
            {!updateInstalling && (
              <button
                onClick={() => setAvailableUpdate(null)}
                className="px-2 py-1 opacity-75 hover:opacity-100 cursor-pointer"
              >
                Later
              </button>
            )}
          </div>
        </div>
      )}

      {/* Toast Feedback */}
      {toastMsg && (
        <div
          className={`mx-5 mt-3 px-4 py-2 rounded-lg border text-xs flex items-center justify-between ${
            isDark
              ? "bg-indigo-500/15 border-indigo-500/30 text-indigo-200"
              : "bg-amber-50 border-amber-300 text-amber-900"
          }`}
        >
          <span>{toastMsg}</span>
          <button onClick={() => setToastMsg(null)} className="ml-4 font-medium cursor-pointer">
            Dismiss
          </button>
        </div>
      )}

      {/* Main Content */}
      <main className="flex-1 p-5 max-w-6xl w-full mx-auto space-y-4">
        {!data ? (
          <div className={`text-xs ${ui.muted}`}>Loading local telemetry from monitor.db...</div>
        ) : (
          <>
            {tab !== "settings" && (
              <div className="flex items-center justify-between gap-3">
                <div className={`inline-flex items-center p-1 rounded-xl border text-xs ${ui.navWrap}`}>
                  {(
                    [
                      { id: "all", label: "All Tools" },
                      { id: "gemini", label: "Antigravity (Gemini)" },
                      { id: "codex", label: "OpenAI Codex" },
                    ] as const
                  ).map((opt) => (
                    <button
                      key={opt.id}
                      onClick={() => {
                        setToolFilter(opt.id);
                        setModelFilter("all");
                        if (opt.id === "gemini") setChartSource("gemini");
                        if (opt.id === "codex") setChartSource("codex");
                      }}
                      className={`px-3 py-1 rounded-lg font-medium transition cursor-pointer ${
                        toolFilter === opt.id ? ui.navActive : ui.navIdle
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
                <span className={`text-xs ${ui.muted}`}>
                  Updated {formatTime(data.last_updated)}
                </span>
              </div>
            )}

            {tab === "overview" && (() => {
              const codexSnaps = data.snapshots.filter((s) => s.source === "codex");
              const geminiSnaps = data.snapshots.filter((s) => s.source === "antigravity");
              const codexWin = codexSnaps.find((s) => s.model_group.includes("weekly"));
              const geminiWin = geminiSnaps.find((s) => s.model_group.includes("weekly"));

              const renderToolPanel = (
                sourceKey: "codex" | "antigravity",
                title: string,
                subtitle: string,
                pacingEval: typeof data.codex_pacing,
                weeklySnap: typeof codexWin,
                snaps: typeof codexSnaps
              ) => {
                const st = statusMeta[pacingEval.status];
                const fiveHourSnap = snaps.find((s) => s.model_group.includes("5h"));
                const renderResetFooter = (snap: typeof weeklySnap) => {
                  if (!snap) return "No data";
                  return (
                    <LiveCountdown
                      iso={snap.reset_at}
                      isReset={snap.is_reset}
                      prefix="Resets "
                      fallback="—"
                    />
                  );
                };

                // 1. Live Burn Velocity (% / hour) & Time-to-Cap from recent 5h snapshots
                const fhHistory = data.quota_history
                  .filter((q) => {
                    if (q.source !== sourceKey || !q.model_group.includes("5h")) return false;
                    if (fiveHourSnap?.reset_at && q.reset_at) return q.reset_at === fiveHourSnap.reset_at;
                    return true;
                  })
                  .map((q) => ({ ts: new Date(q.timestamp).getTime(), pct: q.pct_used }))
                  .filter((q) => !Number.isNaN(q.ts))
                  .sort((a, b) => a.ts - b.ts);

                let burnVelocityPctHr = 0;
                if (!fiveHourSnap?.is_reset && fhHistory.length >= 2) {
                  const latest = fhHistory[fhHistory.length - 1];
                  const cutoff = latest.ts - 30 * 60_000;
                  const baseline =
                    fhHistory.find((p) => p.ts >= cutoff) ?? fhHistory[fhHistory.length - 2];
                  const dtHrs = Math.max(0.05, (latest.ts - baseline.ts) / 3_600_000);
                  const dp = Math.max(0, latest.pct - baseline.pct);
                  // Only count as active velocity if last tick was within 45 minutes
                  if (nowTick - latest.ts <= 45 * 60_000) {
                    burnVelocityPctHr = dp / dtHrs;
                  }
                }
                const cur5h = fiveHourSnap?.pct_used ?? 0;
                const minsToCap =
                  burnVelocityPctHr >= 10 && cur5h < 100
                    ? Math.round(((100 - cur5h) / burnVelocityPctHr) * 60)
                    : null;

                // Active chats: only show sessions from the CURRENT weekly window that were active recently
                // (within 2h for #1, or within 15m for additional parallel chats, max 3).
                // Prevents stale chats from a previous reset cycle from showing up as active!
                const activeWindowMs = 15 * 60_000;
                const recentIdleCutoffMs = 2 * 3_600_000;
                const weekStartMs =
                  weeklySnap?.reset_at && !weeklySnap.is_reset
                    ? new Date(weeklySnap.reset_at).getTime() - 7 * 86_400_000
                    : 0;
                const seenSessionIds = new Set<string>();
                const activeChats: Array<{
                  sessionId: string;
                  model: string;
                  location: string;
                  timestamp: string;
                  isLive: boolean;
                  cachedTokens: number;
                  isBloated: boolean;
                }> = [];

                let lastAnyLocalTurn: { model: string; location: string; timestamp: string } | null = null;

                for (const s of data.recent_sessions) {
                  if (s.source !== sourceKey) continue;
                  const normId =
                    s.session_id.startsWith("rollout-") && s.session_id.length > 36
                      ? s.session_id.slice(-36)
                      : s.session_id;
                  if (seenSessionIds.has(normId)) continue;

                  const tsMs = new Date(s.timestamp).getTime();
                  if (!lastAnyLocalTurn) {
                    lastAnyLocalTurn = {
                      model: s.model,
                      location: s.project || `Chat #${normId.slice(0, 8)}`,
                      timestamp: s.timestamp,
                    };
                  }

                  // Skip sessions from before the current weekly reset window
                  if (weekStartMs > 0 && !Number.isNaN(tsMs) && tsMs < weekStartMs) continue;

                  const ageMs = Math.max(0, nowTick - tsMs);
                  const qualifies =
                    (activeChats.length === 0 && ageMs <= recentIdleCutoffMs) ||
                    ageMs <= activeWindowMs;

                  if (qualifies) {
                    seenSessionIds.add(normId);
                    const norm = normalizeTokens(s.source, s.input_tokens, s.cached_tokens);
                    activeChats.push({
                      sessionId: normId,
                      model: s.model,
                      location: s.project || `Chat #${normId.slice(0, 8)}`,
                      timestamp: s.timestamp,
                      isLive: ageMs < 5 * 60_000,
                      cachedTokens: norm.cached,
                      isBloated: norm.cached >= bloatThreshold,
                    });
                    if (activeChats.length >= 3) break;
                  }
                }

                return (
                  <div className={`rounded-xl border p-4 space-y-3 ${ui.card}`}>
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <div className="text-sm font-semibold">{title}</div>
                        <div className={`text-xs ${ui.muted}`}>{subtitle}</div>
                      </div>
                      <div className="flex items-center gap-2">
                        <span className={`text-xs font-medium ${ui.muted}`}>
                          <strong className={isDark ? "text-zinc-100" : "text-stone-900"}>
                            {pacingEval.daily_budget_left.toFixed(1)}%/day
                          </strong>{" "}
                          left
                        </span>
                        {renderStatusBeacon(
                          fiveHourStatus(fiveHourSnap?.pct_used ?? 0),
                          fiveHourSnap?.pct_used ?? 0,
                          `5-Hour Window: ${(100 - (fiveHourSnap?.pct_used ?? 0)).toFixed(0)}% left (${(fiveHourSnap?.pct_used ?? 0).toFixed(1)}% used)`,
                          "5h"
                        )}
                      </div>
                    </div>

                    {/* Actionable 1-Line Ration Advisor */}
                    <div
                      className={`rounded-lg border px-3 py-2 text-xs leading-snug ${st.pill}`}
                    >
                      {pacingEval.advice}
                    </div>

                    {/* Active Chats (current window only; hides stale chats from previous reset cycles) */}
                    <div className="space-y-1.5">
                      {activeChats.length === 0 ? (
                        <div className={`rounded-lg border px-3 py-2 flex items-center justify-between gap-2 text-xs ${ui.subcard} ${ui.muted}`}>
                          <span className="inline-flex items-center gap-1.5 truncate">
                            <span className="h-2 w-2 rounded-full bg-zinc-400 shrink-0" />
                            <span>No active local chat in current window</span>
                          </span>
                          {lastAnyLocalTurn && (
                            <span className="text-[11px] shrink-0">
                              Last: {formatAgo(lastAnyLocalTurn.timestamp, nowTick)}
                            </span>
                          )}
                        </div>
                      ) : (
                        activeChats.map((chat, idx) => (
                          <div
                            key={chat.sessionId}
                            className={`rounded-lg border px-3 py-2 flex items-center justify-between gap-2 text-xs ${ui.subcard}`}
                          >
                            <div className="flex items-center gap-1.5 min-w-0">
                              <span
                                className={`h-2 w-2 rounded-full shrink-0 ${
                                  chat.isLive ? "bg-emerald-500 animate-pulse" : "bg-zinc-400"
                                }`}
                              />
                              <span className="truncate">
                                <strong className="font-medium">{chat.model}</strong>
                                <span className={ui.muted}> · {chat.location}</span>
                                <span className={ui.muted}> · {formatAgo(chat.timestamp, nowTick)}</span>
                              </span>
                            </div>

                            <div className="flex items-center gap-1.5 shrink-0">
                              {idx === 0 && burnVelocityPctHr >= 35 && cur5h < 95 && (
                                <span className="px-2 py-0.5 rounded-full bg-rose-500/15 text-rose-500 font-medium text-[10px]">
                                  ~{burnVelocityPctHr.toFixed(0)}%/hr{minsToCap !== null ? ` · ${minsToCap}m` : ""}
                                </span>
                              )}
                              {chat.isBloated && (
                                <span
                                  className={`px-2 py-0.5 rounded-full font-medium text-[10px] border ${
                                    isDark
                                      ? "bg-amber-500/15 text-amber-300 border-amber-500/30"
                                      : "bg-amber-100 text-amber-800 border-amber-300"
                                  }`}
                                  title="Context size is above your bloat threshold — consider starting a fresh chat."
                                >
                                  Long chat ({formatTokens(chat.cachedTokens)})
                                </span>
                              )}
                            </div>
                          </div>
                        ))
                      )}
                    </div>

                    {/* Live Reset Countdown Boxes (5-Hour Reset + Weekly Reset) */}
                    <div className="grid grid-cols-2 gap-3">
                      <div className={`rounded-lg border p-3 ${ui.subcard}`}>
                        <div className={`text-[11px] ${ui.muted}`}>5-Hour reset</div>
                        <div className="mt-0.5 text-lg font-semibold font-mono">
                          {fiveHourSnap && (fiveHourSnap.is_reset || fiveHourSnap.pct_used <= 0.01) ? (
                            "Ready (5h window)"
                          ) : (
                            <LiveCountdown
                              iso={fiveHourSnap?.reset_at}
                              isReset={fiveHourSnap?.is_reset}
                              fallback="—"
                            />
                          )}
                        </div>
                        <div className={`text-[11px] truncate ${ui.muted}`}>
                          {fiveHourSnap?.reset_at && !fiveHourSnap.is_reset && fiveHourSnap.pct_used > 0.01
                            ? formatTime(fiveHourSnap.reset_at)
                            : "100% credit ready"}
                        </div>
                      </div>
                      <div className={`rounded-lg border p-3 ${ui.subcard}`}>
                        <div className={`text-[11px] ${ui.muted}`}>Weekly reset</div>
                        <div className="mt-0.5 text-lg font-semibold font-mono">
                          <LiveCountdown
                            iso={weeklySnap?.reset_at}
                            isReset={weeklySnap?.is_reset}
                            fallback={pacingEval.reset_countdown}
                          />
                        </div>
                        <div className={`text-[11px] truncate ${ui.muted}`}>
                          {weeklySnap?.reset_at ? formatTime(weeklySnap.reset_at) : `Window: ${pacingEval.window_key}`}
                        </div>
                      </div>
                    </div>

                    {/* Clean Gradient Progress Bars */}
                    <div className="space-y-2.5 pt-1">
                      {snaps.length === 0 ? (
                        <div className={`text-xs ${ui.muted}`}>No quota windows yet.</div>
                      ) : (
                        snaps.map((snap) => {
                          const barGradient =
                            snap.pct_used >= data.settings.red_pct
                              ? "bg-gradient-to-r from-rose-500 to-red-500"
                              : snap.pct_used >= data.settings.amber_pct
                              ? "bg-gradient-to-r from-amber-500 to-orange-400"
                              : "bg-gradient-to-r from-emerald-500 to-teal-400";

                          return (
                            <div
                              key={snap.id}
                              className="space-y-1 text-xs"
                              title={`Last snapshot: ${formatTime(snap.timestamp)}`}
                            >
                              <div className="flex items-center justify-between gap-2">
                                <span className="font-medium">
                                  {formatWindowLabel(snap.source, snap.model_group)}
                                </span>
                                <span className={ui.muted}>
                                  <strong className={isDark ? "text-zinc-100" : "text-stone-900"}>
                                    {snap.pct_used.toFixed(1)}%
                                  </strong>
                                  <span> ({(100 - snap.pct_used).toFixed(0)}% left)</span>
                                  {snap.is_reset ? (
                                    " • Ready"
                                  ) : snap.reset_at && snap.pct_used > 0.01 ? (
                                    <>
                                      {" • "}
                                      <LiveCountdown iso={snap.reset_at} />
                                    </>
                                  ) : (
                                    " • Ready"
                                  )}
                                </span>
                              </div>

                              <div
                                className={`h-2.5 rounded-full overflow-hidden ${
                                  isDark ? "bg-zinc-800/90" : "bg-[#eae4d6]"
                                }`}
                              >
                                <div
                                  className={`h-full rounded-full transition-all duration-300 ${barGradient}`}
                                  style={{ width: `${Math.min(100, Math.max(snap.pct_used > 0 ? 1.5 : 0, snap.pct_used))}%` }}
                                />
                              </div>
                            </div>
                          );
                        })
                      )}
                    </div>

                    {/* Twin Semicircle Speedometer Gauges: Weekly + 5-Hour */}
                    <div className="grid grid-cols-2 gap-3">
                      <SpeedometerGauge
                        title="Weekly Limit"
                        pct={weeklySnap?.pct_used ?? 0}
                        centerValue={`${(weeklySnap?.pct_used ?? 0).toFixed(1)}%`}
                        centerSub={`${(100 - (weeklySnap?.pct_used ?? 0)).toFixed(0)}% left`}
                        footerLeft={`${pacingEval.pct_of_week_elapsed.toFixed(0)}% elapsed`}
                        footerRight={renderResetFooter(weeklySnap)}
                        amberPct={data.settings.amber_pct}
                        redPct={data.settings.red_pct}
                        isDark={isDark}
                      />
                      <SpeedometerGauge
                        title="5-Hour Rolling"
                        pct={fiveHourSnap?.pct_used ?? 0}
                        centerValue={`${(fiveHourSnap?.pct_used ?? 0).toFixed(1)}%`}
                        centerSub={`${(100 - (fiveHourSnap?.pct_used ?? 0)).toFixed(0)}% left`}
                        footerLeft={fiveHourSnap ? formatTime(fiveHourSnap.timestamp).split(",")[1]?.trim() ?? "Live" : "—"}
                        footerRight={renderResetFooter(fiveHourSnap)}
                        amberPct={data.settings.amber_pct}
                        redPct={data.settings.red_pct}
                        isDark={isDark}
                      />
                    </div>
                  </div>
                );
              };

              return (
              <div className="space-y-4">
                {toolFilter === "all" ? (
                  <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                    {renderToolPanel(
                      "codex",
                      "OpenAI Codex",
                      "Codex App & CLI (.codex/sessions)",
                      data.codex_pacing,
                      codexWin,
                      codexSnaps
                    )}
                    {renderToolPanel(
                      "antigravity",
                      "Antigravity (Gemini)",
                      data.antigravity.ide_running
                        ? `IDE Running • ${data.antigravity.status_note}`
                        : `IDE Offline • ${data.antigravity.status_note}`,
                      data.gemini_pacing,
                      geminiWin,
                      geminiSnaps
                    )}
                  </div>
                ) : toolFilter === "codex" ? (
                  renderToolPanel(
                    "codex",
                    "OpenAI Codex",
                    "Codex App & CLI (.codex/sessions)",
                    data.codex_pacing,
                    codexWin,
                    codexSnaps
                  )
                ) : (
                  renderToolPanel(
                    "antigravity",
                    "Antigravity (Gemini)",
                    data.antigravity.ide_running
                      ? `IDE Running • ${data.antigravity.status_note}`
                      : `IDE Offline • ${data.antigravity.status_note}`,
                    data.gemini_pacing,
                    geminiWin,
                    geminiSnaps
                  )
                )}

                <QuotaCharts
                  data={data}
                  chartSource={chartSource}
                  onChangeChartSource={setChartSource}
                  isDark={isDark}
                  ui={ui}
                />
              </div>
            );
            })()}

            {tab === "models" && (() => {
              const activeModels = visibleModels.filter((m) => m.turns > 0);
              const unusedModels = visibleModels.filter((m) => m.turns === 0);
              const burnBySource = {
                codex: Math.max(
                  1,
                  unifiedModels
                    .filter((m) => m.source === "codex")
                    .reduce((acc, m) => acc + m.uncached + m.output, 0)
                ),
                antigravity: Math.max(
                  1,
                  unifiedModels
                    .filter((m) => m.source === "antigravity")
                    .reduce((acc, m) => acc + m.uncached + m.output, 0)
                ),
              };
              const poolPctBySource = {
                codex:
                  data.snapshots.find((s) => s.source === "codex" && s.model_group.includes("weekly"))
                    ?.pct_used ?? 0,
                antigravity:
                  data.snapshots.find(
                    (s) => s.source === "antigravity" && s.model_group.includes("gemini-weekly")
                  )?.pct_used ?? 0,
              };
              const estModelQuotaPct = (source: string, burn: number) => {
                const key = source === "codex" ? "codex" : "antigravity";
                return poolPctBySource[key] * (burn / burnBySource[key]);
              };
              const totalBurn = Math.max(
                1,
                activeModels.reduce((acc, m) => acc + m.uncached + m.output, 0)
              );

              return (
              <div className="space-y-4">
                {/* Models Header Controls */}
                <div className={`rounded-xl border px-4 py-3 flex flex-wrap items-center justify-between gap-3 ${ui.card}`}>
                  <div className="flex items-center gap-3">
                    <h2 className="text-sm font-semibold">
                      Active Models ({activeModels.length})
                    </h2>
                    {modelsView === "grid" && (
                      <div className={`inline-flex p-0.5 rounded-lg border text-[11px] ${ui.navWrap}`}>
                        <button
                          onClick={() => setGaugeMetric("share")}
                          className={`px-2.5 py-0.5 rounded-md cursor-pointer transition ${
                            gaugeMetric === "share" ? ui.navActive : ui.navIdle
                          }`}
                        >
                          Est. Quota %
                        </button>
                        <button
                          onClick={() => setGaugeMetric("cache")}
                          className={`px-2.5 py-0.5 rounded-md cursor-pointer transition ${
                            gaugeMetric === "cache" ? ui.navActive : ui.navIdle
                          }`}
                        >
                          Cache Hit %
                        </button>
                      </div>
                    )}
                  </div>

                  <div className={`inline-flex p-0.5 rounded-lg border text-xs ${ui.navWrap}`}>
                    <button
                      onClick={() => setModelsView("grid")}
                      className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md cursor-pointer transition ${
                        modelsView === "grid" ? ui.navActive : ui.navIdle
                      }`}
                    >
                      <LayoutGrid className="h-3.5 w-3.5" />
                      Gauges
                    </button>
                    <button
                      onClick={() => setModelsView("table")}
                      className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md cursor-pointer transition ${
                        modelsView === "table" ? ui.navActive : ui.navIdle
                      }`}
                    >
                      <Table2 className="h-3.5 w-3.5" />
                      Table
                    </button>
                  </div>
                </div>

                {modelsView === "grid" ? (
                  <>
                    {activeModels.length === 0 ? (
                      <div className={`rounded-xl border p-6 text-xs ${ui.card} ${ui.muted}`}>
                        No active model usage recorded yet for this filter.
                      </div>
                    ) : (
                      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5">
                        {activeModels.map((m) => {
                          const modelBurn = m.uncached + m.output;
                          const sharePct = (modelBurn / totalBurn) * 100;
                          const estQuota = estModelQuotaPct(m.source, modelBurn);
                          const cachePct = m.cachePct ?? 0;
                          const isCacheMode = gaugeMetric === "cache";
                          return (
                            <SpeedometerGauge
                              key={m.key}
                              title={m.model}
                              pct={isCacheMode ? cachePct : estQuota}
                              centerValue={
                                isCacheMode
                                  ? `${cachePct.toFixed(1)}%`
                                  : `~${estQuota.toFixed(1)}%`
                              }
                              centerSub={
                                isCacheMode
                                  ? `${formatTokens(modelBurn)} burn`
                                  : `${formatTokens(modelBurn)} · ${sharePct.toFixed(0)}% share`
                              }
                              footerLeft={`${m.turns} turns · ${m.source}`}
                              footerRight={
                                isCacheMode
                                  ? `~${estQuota.toFixed(1)}% quota`
                                  : `${cachePct.toFixed(0)}% cache`
                              }
                              amberPct={data.settings.amber_pct}
                              redPct={data.settings.red_pct}
                              invertColors={isCacheMode}
                              isDark={isDark}
                              compact
                            />
                          );
                        })}
                      </div>
                    )}

                    {/* Collapsible Unused Models */}
                    {unusedModels.length > 0 && (
                      <section className={`rounded-xl border overflow-hidden ${ui.card}`}>
                        <button
                          onClick={() => setShowUnusedModels((v) => !v)}
                          className={`w-full px-4 py-3 flex items-center justify-between text-xs font-medium cursor-pointer ${ui.rowHover}`}
                        >
                          <span className="inline-flex items-center gap-2">
                            {showUnusedModels ? (
                              <ChevronDown className="h-3.5 w-3.5" />
                            ) : (
                              <ChevronRight className="h-3.5 w-3.5" />
                            )}
                            Unused Available Models ({unusedModels.length})
                          </span>
                          <span className={ui.muted}>0 turns recorded</span>
                        </button>
                        {showUnusedModels && (
                          <div className={`px-4 pb-3.5 pt-1 flex flex-wrap gap-2 border-t ${isDark ? "border-zinc-800" : "border-[#e7e2d5]"}`}>
                            {unusedModels.map((m) => (
                              <span
                                key={m.key}
                                className={`px-2.5 py-1 rounded-lg border text-[11px] font-mono ${ui.subcard}`}
                              >
                                {m.model}
                              </span>
                            ))}
                          </div>
                        )}
                      </section>
                    )}
                  </>
                ) : (
                  <>
                    {/* Token consumption by model horizontal bar chart */}
                    <section className={`rounded-xl border p-5 ${ui.card}`}>
                      <div className="flex items-center justify-between mb-3">
                        <h2 className="text-sm font-semibold">Token consumption by model</h2>
                        <div className={`flex items-center gap-4 text-xs ${ui.muted}`}>
                          <span className="inline-flex items-center gap-1.5">
                            <span className={`w-2.5 h-2.5 rounded-sm ${isDark ? "bg-amber-400/80" : "bg-[#c8b996]"}`} />
                            Uncached
                          </span>
                          <span className="inline-flex items-center gap-1.5">
                            <span className={`w-2.5 h-2.5 rounded-sm ${isDark ? "bg-indigo-400/80" : "bg-[#e3dac3]"}`} />
                            Output
                          </span>
                        </div>
                      </div>
                      <div className="space-y-2.5">
                        {visibleModels
                          .filter((m) => m.uncached + m.output > 0)
                          .slice(0, 8)
                          .map((m) => {
                            const uncachedW = (m.uncached / maxModelTokens) * 100;
                            const outputW = (m.output / maxModelTokens) * 100;
                            return (
                              <div key={m.key} className="grid grid-cols-12 items-center gap-3 text-xs">
                                <div className="col-span-4 font-mono truncate">{m.model}</div>
                                <div className={`col-span-7 h-3.5 rounded overflow-hidden flex ${isDark ? "bg-zinc-800/70" : "bg-[#f3efe4]"}`}>
                                  <div
                                    className={isDark ? "bg-amber-400/80" : "bg-[#c8b996]"}
                                    style={{ width: `${uncachedW}%` }}
                                  />
                                  <div
                                    className={isDark ? "bg-indigo-400/80" : "bg-[#e3dac3]"}
                                    style={{ width: `${outputW}%` }}
                                  />
                                </div>
                                <div className={`col-span-1 text-right font-mono ${ui.muted}`}>
                                  {formatTokens(m.uncached + m.output)}
                                </div>
                              </div>
                            );
                          })}
                      </div>
                    </section>

                    {/* All Available Models Table */}
                    <section className={`rounded-xl border overflow-hidden ${ui.card}`}>
                      <div className={`px-5 py-3 border-b flex items-center justify-between ${isDark ? "border-zinc-800" : "border-[#e7e2d5]"}`}>
                        <h2 className="text-sm font-semibold">All Available Models ({visibleModels.length})</h2>
                        <span className={`text-xs ${ui.muted}`}>Normalized across Codex & Antigravity</span>
                      </div>
                      <div className="overflow-x-auto">
                        <table className="w-full text-left text-xs">
                          <thead className={`border-b ${ui.tableHead}`}>
                            <tr>
                              <th className="px-4 py-2.5 font-medium">Source</th>
                              <th className="px-4 py-2.5 font-medium">Model</th>
                              <th className="px-4 py-2.5 font-medium">Status</th>
                              <th className="px-4 py-2.5 font-medium text-right">Est. Quota</th>
                          <th className="px-4 py-2.5 font-medium text-right">Uncached</th>
                              <th className="px-4 py-2.5 font-medium text-right">Cache %</th>
                              <th className="px-4 py-2.5 font-medium text-right">Output</th>
                              <th className="px-4 py-2.5 font-medium text-right">Turns</th>
                              <th className="px-4 py-2.5 font-medium">Last Seen</th>
                            </tr>
                          </thead>
                          <tbody className={`divide-y ${ui.divider}`}>
                            {visibleModels.map((row) => (
                              <tr key={row.key} className={ui.rowHover}>
                                <td className="px-4 py-2.5 capitalize font-medium">{row.source}</td>
                                <td className="px-4 py-2.5 font-mono">{row.model}</td>
                                <td className="px-4 py-2.5">
                                  <span className={`px-2 py-0.5 rounded text-[11px] border ${ui.subcard}`}>
                                    {row.statusText}
                                  </span>
                                </td>
                                <td className="px-4 py-2.5 text-right font-mono font-medium">
                              {row.turns > 0
                                ? `~${estModelQuotaPct(row.source, row.uncached + row.output).toFixed(1)}%`
                                : "—"}
                            </td>
                            <td className="px-4 py-2.5 text-right font-mono">{formatTokens(row.uncached)}</td>
                                <td className={`px-4 py-2.5 text-right font-mono ${ui.muted}`}>
                                  {row.cachePct !== null ? `${row.cachePct.toFixed(1)}%` : "—"}
                                </td>
                                <td className="px-4 py-2.5 text-right font-mono">{formatTokens(row.output)}</td>
                                <td className="px-4 py-2.5 text-right font-mono">{row.turns}</td>
                                <td className={`px-4 py-2.5 ${ui.muted}`}>{formatTime(row.lastSeen)}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </section>
                  </>
                )}
              </div>
              );
            })()}

            {tab === "sessions" && (
              <div className="space-y-4">
                {/* Daily Token Burn Vertical Bar Chart */}
                {dailySessionBurn.length > 0 && (() => {
                  const maxDayTok = Math.max(1, ...dailySessionBurn.map((d) => d.tokens));
                  return (
                    <section className={`rounded-xl border p-4 ${ui.card}`}>
                      <div className="flex items-center justify-between mb-3">
                        <h2 className="text-sm font-semibold">Daily token burn (Uncached + Output)</h2>
                        <span className={`text-xs ${ui.muted}`}>Last {dailySessionBurn.length} active days</span>
                      </div>
                      <div className="h-32 flex items-end gap-2.5 pt-4">
                        {dailySessionBurn.map((d) => {
                          const hPct = Math.max(8, (d.tokens / maxDayTok) * 100);
                          return (
                            <div key={d.label} className="flex-1 flex flex-col items-center gap-1.5 h-full justify-end">
                              <span className={`text-[10px] font-mono ${ui.muted}`}>{formatTokens(d.tokens)}</span>
                              <div
                                className={`w-full max-w-[34px] rounded-t-md transition-all ${
                                  isDark
                                    ? "bg-gradient-to-t from-indigo-600/80 to-cyan-400/90"
                                    : "bg-gradient-to-t from-[#c8a964] to-[#e4cb8c]"
                                }`}
                                style={{ height: `${hPct}%` }}
                                title={`${d.label}: ${formatTokens(d.tokens)} tokens (${d.turns} turns)`}
                              />
                              <span className={`text-[10px] ${ui.muted}`}>{d.label}</span>
                            </div>
                          );
                        })}
                      </div>
                    </section>
                  );
                })()}
                <section className={`rounded-xl border p-4 flex flex-wrap items-center justify-between gap-3 ${ui.card}`}>
                  <div className="flex items-center gap-3">
                    <select
                      value={modelFilter}
                      onChange={(e) => setModelFilter(e.target.value)}
                      className={`rounded-lg border px-2.5 py-1.5 text-xs ${ui.input}`}
                    >
                      <option value="all">All Models</option>
                      {sessionModels.map((m) => (
                        <option key={m} value={m}>
                          {m}
                        </option>
                      ))}
                    </select>
                    <label className="inline-flex items-center gap-2 text-xs cursor-pointer">
                      <input
                        type="checkbox"
                        checked={flaggedOnly}
                        onChange={(e) => setFlaggedOnly(e.target.checked)}
                      />
                      Flagged only
                    </label>
                  </div>
                  <span className={`text-xs ${ui.muted}`}>
                    Flags turns &gt; {data.settings.context_bloat_k}k cached or &gt; 5k output
                  </span>
                </section>

                <section className={`rounded-xl border overflow-hidden ${ui.card}`}>
                  <div className={`px-5 py-3 border-b ${isDark ? "border-zinc-800" : "border-[#e7e2d5]"}`}>
                    <h2 className="text-sm font-semibold">Deduplicated Sessions</h2>
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead className={`border-b ${ui.tableHead}`}>
                        <tr>
                          <th className="px-4 py-2.5 font-medium">Time</th>
                          <th className="px-4 py-2.5 font-medium">Source</th>
                          <th className="px-4 py-2.5 font-medium">Session</th>
                          <th className="px-4 py-2.5 font-medium">Model</th>
                          <th className="px-4 py-2.5 font-medium text-right">Est. Quota</th>
                          <th className="px-4 py-2.5 font-medium text-right">Uncached</th>
                          <th className="px-4 py-2.5 font-medium text-right">Cached</th>
                          <th className="px-4 py-2.5 font-medium text-right">Output</th>
                          <th className="px-4 py-2.5 font-medium">Flag</th>
                        </tr>
                      </thead>
                      <tbody className={`divide-y ${ui.divider}`}>
                        {filteredSessions.map((s) => {
                          const norm = normalizeTokens(s.source, s.input_tokens, s.cached_tokens);
                          const isBloat = norm.cached >= bloatThreshold || s.output_tokens > 5000;
                          return (
                            <tr key={s.id} className={ui.rowHover}>
                              <td className={`px-4 py-2.5 ${ui.muted}`}>{formatTime(s.timestamp)}</td>
                              <td className="px-4 py-2.5 capitalize">{s.source}</td>
                              <td className="px-4 py-2.5 font-mono">
                                {s.project || `Chat #${s.session_id.slice(0, 8)}`}
                              </td>
                              <td className="px-4 py-2.5 font-mono">{s.model}</td>
                              <td className="px-4 py-2.5 text-right font-mono">{formatTokens(norm.uncached)}</td>
                              <td className={`px-4 py-2.5 text-right font-mono ${ui.muted}`}>
                                {formatTokens(norm.cached)}
                              </td>
                              <td className="px-4 py-2.5 text-right font-mono">{formatTokens(s.output_tokens)}</td>
                              <td className="px-4 py-2.5">
                                {isBloat ? (
                                  <span
                                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] border ${
                                      isDark
                                        ? "bg-amber-500/15 text-amber-300 border-amber-500/30"
                                        : "bg-amber-100 text-amber-800 border-amber-300"
                                    }`}
                                  >
                                    <AlertTriangle className="h-3 w-3" />
                                    Bloat ({formatTokens(norm.cached)})
                                  </span>
                                ) : (
                                  <span className={ui.muted}>—</span>
                                )}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </section>
              </div>
            )}

            {tab === "settings" && draftSettings && (
              <div className="space-y-4">
                <section className={`rounded-xl border p-5 space-y-4 ${ui.card}`}>
                  <h2 className="text-sm font-semibold">Pacing & Threshold Settings</h2>

                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <div className="flex items-center justify-between gap-3">
                      <label className="text-xs">Polling Interval (seconds)</label>
                      <input
                        type="number"
                        min={10}
                        max={600}
                        value={draftSettings.polling_sec}
                        onChange={(e) =>
                          setDraftSettings({
                            ...draftSettings,
                            polling_sec: Number(e.target.value) || 60,
                          })
                        }
                        className={`w-36 rounded-lg border px-3 py-1.5 text-xs ${ui.input}`}
                      />
                    </div>

                    <div className="flex items-center justify-between gap-3">
                      <label className="text-xs">Weekly Reset Day</label>
                      <select
                        value={draftSettings.reset_day}
                        onChange={(e) =>
                          setDraftSettings({ ...draftSettings, reset_day: e.target.value })
                        }
                        className={`w-36 rounded-lg border px-3 py-1.5 text-xs ${ui.input}`}
                      >
                        {["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"].map(
                          (day) => (
                            <option key={day} value={day}>
                              {day}
                            </option>
                          )
                        )}
                      </select>
                    </div>

                    <div className="flex items-center justify-between gap-3">
                      <label className="text-xs">Amber Threshold (%)</label>
                      <input
                        type="number"
                        min={10}
                        max={95}
                        value={draftSettings.amber_pct}
                        onChange={(e) =>
                          setDraftSettings({
                            ...draftSettings,
                            amber_pct: Number(e.target.value) || 70,
                          })
                        }
                        className={`w-36 rounded-lg border px-3 py-1.5 text-xs ${ui.input}`}
                      />
                    </div>

                    <div className="flex items-center justify-between gap-3">
                      <label className="text-xs">Red Threshold (%)</label>
                      <input
                        type="number"
                        min={20}
                        max={100}
                        value={draftSettings.red_pct}
                        onChange={(e) =>
                          setDraftSettings({
                            ...draftSettings,
                            red_pct: Number(e.target.value) || 85,
                          })
                        }
                        className={`w-36 rounded-lg border px-3 py-1.5 text-xs ${ui.input}`}
                      />
                    </div>

                    <div className="flex items-center justify-between gap-3">
                      <label className="text-xs">Context Bloat Threshold (k tokens)</label>
                      <input
                        type="number"
                        min={10}
                        max={500}
                        value={draftSettings.context_bloat_k}
                        onChange={(e) =>
                          setDraftSettings({
                            ...draftSettings,
                            context_bloat_k: Number(e.target.value) || 120,
                          })
                        }
                        className={`w-36 rounded-lg border px-3 py-1.5 text-xs ${ui.input}`}
                      />
                    </div>

                    <div className="flex items-center justify-between gap-3">
                      <label className="text-xs">Autostart on Windows Login</label>
                      <button
                        onClick={handleToggleAutostart}
                        className={`w-36 px-3 py-1.5 rounded-lg border text-xs font-medium cursor-pointer ${ui.btn}`}
                      >
                        {autostart ? "Enabled" : "Disabled"}
                      </button>
                    </div>

                    <div className="flex items-center justify-between gap-3">
                      <label className="text-xs">Glass Overlay on Minimize</label>
                      <button
                        onClick={() =>
                          setDraftSettings({
                            ...draftSettings,
                            overlay_on_minimize: !draftSettings.overlay_on_minimize,
                          })
                        }
                        className={`w-36 px-3 py-1.5 rounded-lg border text-xs font-medium cursor-pointer ${ui.btn}`}
                      >
                        {draftSettings.overlay_on_minimize ? "Enabled" : "Disabled"}
                      </button>
                    </div>
                  </div>

                  <div className="flex justify-end pt-2">
                    <button
                      onClick={handleSaveSettings}
                      className={`px-4 py-2 rounded-lg text-xs font-medium cursor-pointer ${
                        isDark
                          ? "bg-indigo-600 hover:bg-indigo-500 text-white"
                          : "bg-[#c8a964] hover:bg-[#b8974f] text-white"
                      }`}
                    >
                      Save Settings
                    </button>
                  </div>
                </section>

                <section className={`rounded-xl border p-5 space-y-4 ${ui.card}`}>
                  <h2 className="text-sm font-semibold">Notifications & Storage</h2>

                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      onClick={() => handleSimulateBreach("green")}
                      className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs cursor-pointer ${ui.btn}`}
                    >
                      <Bell className="h-3.5 w-3.5 text-emerald-500" />
                      Simulate Green
                    </button>
                    <button
                      onClick={() => handleSimulateBreach("amber")}
                      className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs cursor-pointer ${ui.btn}`}
                    >
                      <Bell className="h-3.5 w-3.5 text-amber-500" />
                      Simulate Amber Toast
                    </button>
                    <button
                      onClick={() => handleSimulateBreach("red")}
                      className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs cursor-pointer ${ui.btn}`}
                    >
                      <Bell className="h-3.5 w-3.5 text-rose-500" />
                      Simulate Red Toast
                    </button>
                    {simActive && (
                      <button
                        onClick={handleClearSimulation}
                        className={`px-3 py-1.5 rounded-lg border text-xs cursor-pointer ${ui.btn}`}
                      >
                        Reset to Live
                      </button>
                    )}
                  </div>

                  <div>
                    <div className={`text-xs mb-1.5 ${ui.muted}`}>
                      SQLite Database Path (Outside Workspace)
                    </div>
                    <div className="flex items-center gap-2">
                      <code className={`flex-1 text-[11px] border rounded-lg px-3 py-2 break-all ${ui.input}`}>
                        {data.db_path}
                      </code>
                      <button
                        onClick={handleCopyDbPath}
                        className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border text-xs cursor-pointer ${ui.btn}`}
                      >
                        {copiedPath ? <Check className="h-3.5 w-3.5 text-emerald-500" /> : <Copy className="h-3.5 w-3.5" />}
                        {copiedPath ? "Copied" : "Copy Path"}
                      </button>
                    </div>
                  </div>
                </section>

                <section className={`rounded-xl border p-5 space-y-3 ${ui.card}`}>
                  <div className="flex items-center justify-between gap-3">
                    <div>
                      <h2 className="text-sm font-semibold">App Updates</h2>
                      <p className={`text-xs mt-0.5 ${ui.muted}`}>
                        Automatically checks GitHub Releases for new signed Windows builds.
                      </p>
                    </div>
                    <button
                      onClick={handleCheckUpdates}
                      disabled={updateChecking || updateInstalling}
                      className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs font-medium cursor-pointer disabled:opacity-50 ${ui.btn}`}
                    >
                      <RefreshCw className={`h-3.5 w-3.5 ${updateChecking ? "animate-spin" : ""}`} />
                      {updateChecking ? "Checking…" : "Check for Updates"}
                    </button>
                  </div>
                  {updateStatusMsg && (
                    <div className={`text-xs ${ui.muted}`}>{updateStatusMsg}</div>
                  )}
                </section>
              </div>
            )}
          </>
        )}
      </main>
    </div>
  );
}
