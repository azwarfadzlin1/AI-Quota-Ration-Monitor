import { useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { ArrowRight, ExternalLink, RefreshCw, X } from "lucide-react";
import type { DashboardPayload, QuotaSnapshot } from "./types";

function formatShortReset(iso: string | null | undefined, nowMs: number, isReset?: boolean, pctUsed?: number): string {
  if (isReset || (pctUsed !== undefined && pctUsed <= 0.01)) return "Ready";
  if (!iso) return "—";
  const diffMs = new Date(iso).getTime() - nowMs;
  if (Number.isNaN(diffMs) || diffMs <= 0) return "Resetting soon";
  const totalMins = Math.floor(diffMs / 60_000);
  const days = Math.floor(totalMins / 1440);
  const hours = Math.floor((totalMins % 1440) / 60);
  const mins = totalMins % 60;
  if (days > 0) return `Resets in ${days}d ${hours}h`;
  if (hours > 0) return `Resets in ${hours}h ${mins}m`;
  return `Resets in ${mins}m`;
}

export default function Overlay() {
  const [data, setData] = useState<DashboardPayload | null>(null);
  const [theme, setTheme] = useState<"dark" | "light">("dark");
  const [refreshing, setRefreshing] = useState(false);
  const [nowTick, setNowTick] = useState(() => Date.now());

  useEffect(() => {
    document.documentElement.classList.add("overlay-mode");
    document.body.classList.add("overlay-mode");

    invoke<DashboardPayload>("get_dashboard_state")
      .then((payload) => {
        setData(payload);
        if (payload.settings.theme === "light" || payload.settings.theme === "dark") {
          setTheme(payload.settings.theme);
        }
      })
      .catch(() => {});

    const unlisten = listen<DashboardPayload>("quota-updated", (event) => {
      setData(event.payload);
      if (event.payload.settings.theme === "light" || event.payload.settings.theme === "dark") {
        setTheme(event.payload.settings.theme);
      }
    });

    const timer = window.setInterval(() => {
      setNowTick(Date.now());
      invoke<DashboardPayload>("get_dashboard_state")
        .then((payload) => {
          setData(payload);
          if (payload.settings.theme === "light" || payload.settings.theme === "dark") {
            setTheme(payload.settings.theme);
          }
        })
        .catch(() => {});
    }, 15_000);

    return () => {
      window.clearInterval(timer);
      unlisten.then((u) => u());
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

  const startDrag = () => {
    getCurrentWindow().startDragging().catch(() => {});
  };

  const isDark = theme === "dark";

  const codex5h: QuotaSnapshot | undefined = data?.snapshots.find(
    (s) => s.source === "codex" && s.model_group.includes("5h")
  );
  const codexWeekly: QuotaSnapshot | undefined = data?.snapshots.find(
    (s) => s.source === "codex" && s.model_group.includes("weekly")
  );
  const gemini5h: QuotaSnapshot | undefined = data?.snapshots.find(
    (s) => s.source === "antigravity" && s.model_group.includes("5h")
  );
  const geminiWeekly: QuotaSnapshot | undefined = data?.snapshots.find(
    (s) => s.source === "antigravity" && s.model_group.includes("weekly")
  );

  const c5Left = Math.max(0, Math.round(100 - (codex5h?.pct_used ?? 0)));
  const cWLeft = Math.max(0, Math.round(100 - (codexWeekly?.pct_used ?? 0)));
  const g5Left = Math.max(0, Math.round(100 - (gemini5h?.pct_used ?? 0)));
  const gWLeft = Math.max(0, Math.round(100 - (geminiWeekly?.pct_used ?? 0)));

  // Smart cross-tool recommendation banner matching the reference card
  const banner = useMemo(() => {
    if (!data) {
      return {
        tone: "emerald" as const,
        title: "Loading quotas…",
        subtitle: "Reading local Codex & Gemini status.",
      };
    }

    const amberLeft = 100 - data.settings.amber_pct; // e.g., 30% left
    const redLeft = 100 - data.settings.red_pct; // e.g., 15% left

    if (c5Left <= redLeft && g5Left > redLeft) {
      return {
        tone: "amber" as const,
        title: "Switch to Gemini",
        subtitle: `Codex has ${c5Left}% left in its 5-hour window.`,
      };
    }
    if (g5Left <= redLeft && c5Left > redLeft) {
      return {
        tone: "amber" as const,
        title: "Switch to Codex",
        subtitle: `Gemini has ${g5Left}% left in its 5-hour window.`,
      };
    }
    if (cWLeft <= amberLeft && gWLeft > cWLeft + 10) {
      return {
        tone: "amber" as const,
        title: "Prefer Gemini",
        subtitle: "Codex's weekly usage is ahead of pace.",
      };
    }
    if (gWLeft <= amberLeft && cWLeft > gWLeft + 10) {
      return {
        tone: "emerald" as const,
        title: "Prefer Codex",
        subtitle: "Gemini's weekly usage is ahead of pace.",
      };
    }
    if (gWLeft > cWLeft + 15) {
      return {
        tone: "emerald" as const,
        title: "Prefer Gemini",
        subtitle: `Gemini has ${gWLeft}% weekly headroom left.`,
      };
    }
    if (cWLeft > gWLeft + 15) {
      return {
        tone: "emerald" as const,
        title: "Prefer Codex",
        subtitle: `Codex has ${cWLeft}% weekly headroom left.`,
      };
    }
    return {
      tone: "emerald" as const,
      title: "Both Ready",
      subtitle: "Codex and Gemini both have plenty of room.",
    };
  }, [data, c5Left, cWLeft, g5Left, gWLeft]);

  const pctColorClass = (leftPct: number) => {
    const redLeft = 100 - (data?.settings.red_pct ?? 85);
    const amberLeft = 100 - (data?.settings.amber_pct ?? 70);
    if (leftPct <= redLeft) return isDark ? "text-amber-400" : "text-rose-600";
    if (leftPct <= amberLeft) return isDark ? "text-amber-300" : "text-amber-600";
    return isDark ? "text-zinc-100" : "text-zinc-900";
  };

  const barFillClass = (leftPct: number, tool: "codex" | "gemini") => {
    const redLeft = 100 - (data?.settings.red_pct ?? 85);
    const amberLeft = 100 - (data?.settings.amber_pct ?? 70);
    if (leftPct <= redLeft) return "bg-rose-500";
    if (leftPct <= amberLeft) return "bg-amber-400";
    if (tool === "gemini") return isDark ? "bg-indigo-400" : "bg-indigo-500";
    return isDark ? "bg-emerald-400" : "bg-emerald-500";
  };

  return (
    <div className="h-screen w-screen p-1.5 select-none bg-transparent">
      <div
        className={`relative h-full w-full rounded-2xl border flex flex-col overflow-hidden transition-colors duration-200 ${
          isDark
            ? "dark-glass-overlay border-white/[0.16] text-zinc-100"
            : "bg-[#f8fafc]/96 backdrop-blur-2xl border-slate-200/90 text-zinc-900 shadow-[0_14px_34px_rgba(15,23,42,0.16)]"
        }`}
      >
        {/* Subtle ambient frosted glow behind Dark Glassmorphism */}
        {isDark && (
          <div className="pointer-events-none absolute inset-0 overflow-hidden rounded-2xl">
            <div className="absolute -top-10 -left-10 h-36 w-36 rounded-full bg-sky-400/20 blur-3xl" />
            <div className="absolute top-12 -right-8 h-36 w-36 rounded-full bg-indigo-500/20 blur-3xl" />
            <div className="absolute -bottom-10 left-1/3 h-32 w-36 rounded-full bg-emerald-400/15 blur-3xl" />
          </div>
        )}

        {/* Top Draggable Header */}
        <div
          onMouseDown={startDrag}
          className={`relative z-10 px-4 py-2.5 border-b flex items-center justify-between cursor-grab active:cursor-grabbing ${
            isDark
              ? "bg-white/[0.04] border-white/[0.11]"
              : "bg-slate-100/80 border-slate-200/80"
          }`}
        >
          <span className="text-[14px] font-semibold tracking-tight">Quota Monitor</span>
          <div className="flex items-center gap-1" onMouseDown={(e) => e.stopPropagation()}>
            <button
              onClick={handleRefresh}
              title="Refresh"
              className={`p-1.5 rounded-lg transition cursor-pointer ${
                isDark
                  ? "hover:bg-white/[0.12] text-zinc-200"
                  : "hover:bg-black/6 text-zinc-700"
              }`}
            >
              <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? "animate-spin" : ""}`} />
            </button>
            <button
              onClick={() => invoke("restore_main_window")}
              title="Open Dashboard"
              className={`p-1.5 rounded-lg transition cursor-pointer ${
                isDark
                  ? "hover:bg-white/[0.12] text-zinc-200"
                  : "hover:bg-black/6 text-zinc-700"
              }`}
            >
              <ExternalLink className="h-3.5 w-3.5" />
            </button>
            <button
              onClick={() => invoke("hide_overlay")}
              title="Hide Overlay"
              className={`p-1.5 rounded-lg transition cursor-pointer ${
                isDark
                  ? "hover:bg-white/[0.12] text-zinc-300"
                  : "hover:bg-black/6 text-zinc-600"
              }`}
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="relative z-10 flex-1 px-4 py-3 flex flex-col justify-between">
          {/* Actionable Banner */}
          <div
            className={`rounded-xl px-3.5 py-2.5 border flex items-start gap-2.5 backdrop-blur-md ${
              banner.tone === "amber"
                ? isDark
                  ? "bg-amber-400/[0.13] border-amber-300/[0.26] shadow-[inset_0_1px_0_rgba(255,255,255,0.08)]"
                  : "bg-amber-50 border-amber-200"
                : isDark
                ? "bg-emerald-400/[0.12] border-emerald-300/[0.24] shadow-[inset_0_1px_0_rgba(255,255,255,0.08)]"
                : "bg-emerald-50/90 border-emerald-200/80"
            }`}
          >
            <ArrowRight
              className={`h-4 w-4 mt-0.5 shrink-0 ${
                banner.tone === "amber"
                  ? isDark
                    ? "text-amber-300"
                    : "text-amber-600"
                  : isDark
                  ? "text-emerald-300"
                  : "text-emerald-700"
              }`}
            />
            <div className="min-w-0">
              <div
                className={`text-[13px] font-semibold leading-tight ${
                  banner.tone === "amber"
                    ? isDark
                      ? "text-amber-200"
                      : "text-amber-800"
                    : isDark
                    ? "text-emerald-200"
                    : "text-emerald-800"
                }`}
              >
                {banner.title}
              </div>
              <div
                className={`text-[11px] mt-0.5 leading-snug ${
                  isDark ? "text-zinc-200/90" : "text-zinc-700"
                }`}
              >
                {banner.subtitle}
              </div>
            </div>
          </div>

          {/* 2x2 Quota Grid (5-hour | Weekly × Codex | Gemini) */}
          <div className="mt-2.5">
            {/* Column Headers */}
            <div className="grid grid-cols-12 gap-x-2 text-[11px] font-semibold mb-1">
              <div className="col-span-3" />
              <div className={`col-span-4 ${isDark ? "text-zinc-200" : "text-zinc-800"}`}>
                5-hour
              </div>
              <div className={`col-span-5 ${isDark ? "text-zinc-200" : "text-zinc-800"}`}>
                Weekly
              </div>
            </div>

            {/* Codex Row */}
            <div className="grid grid-cols-12 items-center gap-x-2 py-2">
              <div className="col-span-3 text-[13px] font-semibold">Codex</div>
              <div className="col-span-4">
                <div className={`text-[13px] font-bold leading-tight ${pctColorClass(c5Left)}`}>
                  {c5Left}% left
                </div>
                <div className={`text-[10.5px] mt-0.5 ${isDark ? "text-zinc-400" : "text-zinc-500"}`}>
                  {formatShortReset(codex5h?.reset_at, nowTick, codex5h?.is_reset, codex5h?.pct_used)}
                </div>
                <div
                  className={`mt-1.5 h-1.5 w-full rounded-full overflow-hidden ${
                    isDark ? "bg-white/[0.10]" : "bg-slate-200/90"
                  }`}
                >
                  <div
                    className={`h-full rounded-full transition-all duration-300 ${barFillClass(c5Left, "codex")}`}
                    style={{ width: `${Math.max(0, Math.min(100, c5Left))}%` }}
                  />
                </div>
              </div>
              <div className="col-span-5">
                <div className={`text-[13px] font-bold leading-tight ${pctColorClass(cWLeft)}`}>
                  {cWLeft}% left
                </div>
                <div className={`text-[10.5px] mt-0.5 ${isDark ? "text-zinc-400" : "text-zinc-500"}`}>
                  {formatShortReset(codexWeekly?.reset_at, nowTick, codexWeekly?.is_reset, codexWeekly?.pct_used)}
                </div>
                <div
                  className={`mt-1.5 h-1.5 w-full rounded-full overflow-hidden ${
                    isDark ? "bg-white/[0.10]" : "bg-slate-200/90"
                  }`}
                >
                  <div
                    className={`h-full rounded-full transition-all duration-300 ${barFillClass(cWLeft, "codex")}`}
                    style={{ width: `${Math.max(0, Math.min(100, cWLeft))}%` }}
                  />
                </div>
              </div>
            </div>

            {/* Divider */}
            <div className={`border-t ${isDark ? "border-white/[0.11]" : "border-slate-200"}`} />

            {/* Gemini Row */}
            <div className="grid grid-cols-12 items-center gap-x-2 py-2">
              <div className="col-span-3 text-[13px] font-semibold">Gemini</div>
              <div className="col-span-4">
                <div className={`text-[13px] font-bold leading-tight ${pctColorClass(g5Left)}`}>
                  {g5Left}% left
                </div>
                <div className={`text-[10.5px] mt-0.5 ${isDark ? "text-zinc-400" : "text-zinc-500"}`}>
                  {formatShortReset(gemini5h?.reset_at, nowTick, gemini5h?.is_reset, gemini5h?.pct_used)}
                </div>
                <div
                  className={`mt-1.5 h-1.5 w-full rounded-full overflow-hidden ${
                    isDark ? "bg-white/[0.10]" : "bg-slate-200/90"
                  }`}
                >
                  <div
                    className={`h-full rounded-full transition-all duration-300 ${barFillClass(g5Left, "gemini")}`}
                    style={{ width: `${Math.max(0, Math.min(100, g5Left))}%` }}
                  />
                </div>
              </div>
              <div className="col-span-5">
                <div className={`text-[13px] font-bold leading-tight ${pctColorClass(gWLeft)}`}>
                  {gWLeft}% left
                </div>
                <div className={`text-[10.5px] mt-0.5 ${isDark ? "text-zinc-400" : "text-zinc-500"}`}>
                  {formatShortReset(geminiWeekly?.reset_at, nowTick, geminiWeekly?.is_reset, geminiWeekly?.pct_used)}
                </div>
                <div
                  className={`mt-1.5 h-1.5 w-full rounded-full overflow-hidden ${
                    isDark ? "bg-white/[0.10]" : "bg-slate-200/90"
                  }`}
                >
                  <div
                    className={`h-full rounded-full transition-all duration-300 ${barFillClass(gWLeft, "gemini")}`}
                    style={{ width: `${Math.max(0, Math.min(100, gWLeft))}%` }}
                  />
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
