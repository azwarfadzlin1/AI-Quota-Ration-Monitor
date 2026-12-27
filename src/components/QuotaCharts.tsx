import { useMemo, useState } from "react";
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  ComposedChart,
  Line,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import type { DashboardPayload } from "../types";

type ChartMode = "weekly" | "5h" | "daily" | "hourly";

interface QuotaChartsProps {
  data: DashboardPayload;
  chartSource: string;
  onChangeChartSource: (src: string) => void;
  isDark: boolean;
  ui: {
    card: string;
    navWrap: string;
    navActive: string;
    navIdle: string;
    muted: string;
    input: string;
    gridLine: string;
    axisText: string;
  };
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

export default function QuotaCharts({
  data,
  chartSource,
  onChangeChartSource,
  isDark,
  ui,
}: QuotaChartsProps) {
  const [mode, setMode] = useState<ChartMode>("weekly");
  const [scale, setScale] = useState<"auto" | "full">("auto");

  const matchSnap = (q: { source: string; model_group: string }) => {
    if (chartSource === "codex") return q.source === "codex" && q.model_group.includes("weekly");
    return q.source === "antigravity" && q.model_group.includes("gemini-weekly");
  };

  const latestSnap = data.snapshots.find(matchSnap);
  const currentPct = latestSnap?.pct_used ?? 0;

  const match5hSnap = (q: { source: string; model_group: string }) => {
    if (chartSource === "codex") return q.source === "codex" && q.model_group.includes("5h");
    return q.source === "antigravity" && q.model_group.includes("gemini-5h");
  };

  const latest5hSnap = data.snapshots.find(match5hSnap);
  const current5hPct = latest5hSnap?.pct_used ?? 0;

  const activePctForColor = mode === "5h" ? current5hPct : currentPct;
  const accentColor =
    activePctForColor >= data.settings.red_pct
      ? "#e11d48"
      : activePctForColor >= data.settings.amber_pct
      ? "#f59e0b"
      : "#10b981";

  // 1. Weekly Pace Dataset (8 daily buckets from reset_at - 7d -> reset_at)
  const { weeklySeries, yMax, weeklySummary } = useMemo(() => {
    const weekMs = 7 * 86_400_000;
    const nowMs = Date.now();
    let resetMs = nowMs + weekMs;
    if (latestSnap?.reset_at && !latestSnap.is_reset) {
      const parsed = new Date(latestSnap.reset_at).getTime();
      if (!Number.isNaN(parsed)) resetMs = parsed;
    }
    const windowStartMs = resetMs - weekMs;
    const elapsedPct = Math.min(100, Math.max(0, ((nowMs - windowStartMs) / weekMs) * 100));

    // Filter history strictly to the current weekly reset window
    const currentHistory = data.quota_history
      .filter((q) => {
        if (!matchSnap(q)) return false;
        if (latestSnap?.reset_at && q.reset_at) return q.reset_at === latestSnap.reset_at;
        const tsMs = new Date(q.timestamp).getTime();
        return !Number.isNaN(tsMs) && tsMs >= windowStartMs;
      })
      .map((q) => ({
        tsMs: new Date(q.timestamp).getTime(),
        pct: q.pct_used,
      }))
      .filter((q) => !Number.isNaN(q.tsMs))
      .sort((a, b) => a.tsMs - b.tsMs);

    const projectedEnd =
      elapsedPct >= 0.5 && currentPct > 0 ? Math.min(100, (currentPct / elapsedPct) * 100) : null;

    // Align 8 daily points to local calendar midnights from (resetDate - 7 days) -> resetDate
    // so "27 Dec (Today)" always matches your actual local calendar day even at 02:00 AM.
    const rows: Array<{
      label: string;
      ideal: number;
      actual: number | null;
      projected: number | null;
    }> = [];

    const startOfLocalDay = (ms: number) => {
      const d = new Date(ms);
      return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    };
    const todayMidnight = startOfLocalDay(nowMs);
    const resetMidnight = startOfLocalDay(resetMs);
    const firstMidnight = resetMidnight - 7 * 86_400_000;
    const todayIdx = Math.min(7, Math.max(0, Math.round((todayMidnight - firstMidnight) / 86_400_000)));

    let lastKnownPct = 0;
    if (todayIdx === 0) {
      rows.push({ label: "Start", ideal: 0, actual: 0, projected: null });
    }

    for (let d = 0; d <= 7; d++) {
      const dayStart = firstMidnight + d * 86_400_000;
      const dayEnd = dayStart + 86_400_000;
      const dt = new Date(dayStart);
      const baseLbl = dt.toLocaleDateString(undefined, { day: "numeric", month: "short" });
      const label = d === 7 ? `${baseLbl} (Reset)` : d === todayIdx ? `${baseLbl} (Today)` : baseLbl;
      const ideal = Number(((d / 7) * 100).toFixed(1));

      if (d <= todayIdx) {
        const inDay = currentHistory.filter((h) => h.tsMs >= dayStart && h.tsMs < dayEnd);
        if (inDay.length > 0) {
          lastKnownPct = inDay[inDay.length - 1].pct;
        }
        const val = d === todayIdx ? currentPct : d === 0 && inDay.length === 0 ? 0 : lastKnownPct;
        lastKnownPct = val;
        rows.push({
          label,
          ideal,
          actual: Number(val.toFixed(1)),
          projected: d === todayIdx && projectedEnd !== null ? Number(val.toFixed(1)) : null,
        });
      } else {
        let proj: number | null = null;
        if (projectedEnd !== null && todayIdx < 7) {
          const frac = (d - todayIdx) / (7 - todayIdx);
          proj = Number((currentPct + frac * (projectedEnd - currentPct)).toFixed(1));
        }
        rows.push({
          label,
          ideal,
          actual: null,
          projected: proj,
        });
      }
    }

    const maxActual = Math.max(
      currentPct,
      ...rows.map((r) => Math.max(r.actual ?? 0, r.projected ?? 0))
    );
    const computedYMax =
      scale === "auto" ? Math.min(100, Math.max(15, Math.ceil((maxActual + 5) / 5) * 5)) : 100;

    return {
      weeklySeries: rows,
      yMax: computedYMax,
      weeklySummary: {
        used: currentPct,
        idealNow: elapsedPct,
        projected: projectedEnd,
        delta: currentPct - elapsedPct,
      },
    };
  }, [data, chartSource, latestSnap, currentPct, scale]);

  // 1b. 5-Hour Rolling Window Dataset (shows rapid bursts like 0% -> 100%!)
  const fiveHourSeries = useMemo(() => {
    const winMs = 5 * 3_600_000;
    const nowMs = Date.now();
    let resetMs = nowMs + winMs;
    if (latest5hSnap?.reset_at && !latest5hSnap.is_reset) {
      const parsed = new Date(latest5hSnap.reset_at).getTime();
      if (!Number.isNaN(parsed)) resetMs = parsed;
    }
    const startMs = resetMs - winMs;

    const history5h = data.quota_history
      .filter((q) => {
        if (!match5hSnap(q)) return false;
        if (latest5hSnap?.reset_at && q.reset_at) return q.reset_at === latest5hSnap.reset_at;
        const tsMs = new Date(q.timestamp).getTime();
        return !Number.isNaN(tsMs) && tsMs >= startMs;
      })
      .map((q) => ({
        tsMs: new Date(q.timestamp).getTime(),
        pct: q.pct_used,
      }))
      .filter((q) => !Number.isNaN(q.tsMs))
      .sort((a, b) => a.tsMs - b.tsMs);

    const fmtTime = (ms: number) =>
      new Date(ms).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });

    const pts: Array<{ label: string; actual: number; ideal: number }> = [
      { label: fmtTime(startMs), actual: 0, ideal: 0 },
    ];

    for (const h of history5h) {
      const frac = Math.min(100, Math.max(0, ((h.tsMs - startMs) / winMs) * 100));
      pts.push({
        label: fmtTime(h.tsMs),
        actual: Number(h.pct.toFixed(1)),
        ideal: Number(frac.toFixed(1)),
      });
    }

    // Ensure current live value is plotted
    const nowFrac = Math.min(100, Math.max(0, ((nowMs - startMs) / winMs) * 100));
    if (pts.length === 1 || Math.abs(pts[pts.length - 1].actual - current5hPct) > 0.1) {
      pts.push({
        label: "Now",
        actual: Number(current5hPct.toFixed(1)),
        ideal: Number(nowFrac.toFixed(1)),
      });
    }

    return pts;
  }, [data.quota_history, chartSource, latest5hSnap, current5hPct]);

  // 2. Daily Token Burn Dataset (aggregated directly from full SQLite session_usage history)
  const dailySeries = useMemo(() => {
    const srcKey = chartSource === "codex" ? "codex" : "antigravity";
    return (data.daily_burn ?? [])
      .filter((b) => b.source === srcKey)
      .slice(-14)
      .map((b) => {
        const d = new Date(`${b.bucket}T00:00:00Z`);
        const label = Number.isNaN(d.getTime())
          ? b.bucket
          : d.toLocaleDateString(undefined, { day: "numeric", month: "short" });
        return {
          label,
          uncached: b.uncached_tokens,
          output: b.output_tokens,
          total: b.uncached_tokens + b.output_tokens,
          turns: b.turns,
        };
      });
  }, [data.daily_burn, chartSource]);

  // 3. Hourly Activity Dataset (aggregated directly from full SQLite session_usage history)
  const hourlySeries = useMemo(() => {
    const srcKey = chartSource === "codex" ? "codex" : "antigravity";
    return (data.hourly_burn ?? [])
      .filter((b) => b.source === srcKey)
      .slice(-24)
      .map((b) => {
        const d = new Date(`${b.bucket}:00:00Z`);
        const label = Number.isNaN(d.getTime())
          ? b.bucket
          : `${d.toLocaleDateString(undefined, { day: "numeric", month: "short" })} ${String(d.getHours()).padStart(2, "0")}:00`;
        return {
          label,
          tokens: b.uncached_tokens + b.output_tokens,
          turns: b.turns,
        };
      });
  }, [data.hourly_burn, chartSource]);

  const tooltipStyle = {
    backgroundColor: isDark ? "#181a22" : "#ffffff",
    border: `1px solid ${isDark ? "#2e3140" : "#e7e2d5"}`,
    borderRadius: "10px",
    fontSize: "11px",
    color: isDark ? "#f4f4f5" : "#292524",
    boxShadow: "0 8px 24px rgba(0,0,0,0.18)",
  };

  return (
    <div className={`rounded-xl border p-5 ${ui.card}`}>
      {/* Header Row */}
      <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
        <div className="flex flex-wrap items-center gap-3">
          <h2 className="text-sm font-semibold">
            {mode === "weekly"
              ? "Weekly quota vs. ideal pace"
              : mode === "5h"
              ? "5-Hour rolling burst (live)"
              : mode === "daily"
              ? "Daily token burn"
              : "Hourly coding activity"}
          </h2>

          {/* Mode Switcher */}
          <div className={`inline-flex p-0.5 rounded-lg border text-[11px] ${ui.navWrap}`}>
            {(
              [
                { id: "weekly", label: "Weekly Pace" },
                { id: "5h", label: "5-Hour Burst" },
                { id: "daily", label: "Daily Burn" },
                { id: "hourly", label: "Hourly" },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                onClick={() => setMode(opt.id)}
                className={`px-2.5 py-0.5 rounded-md cursor-pointer transition ${
                  mode === opt.id ? ui.navActive : ui.navIdle
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs">
          {mode === "weekly" && (
            <div className={`inline-flex p-0.5 rounded-lg border text-[11px] ${ui.navWrap}`}>
              <button
                onClick={() => setScale("auto")}
                className={`px-2 py-0.5 rounded-md cursor-pointer transition ${
                  scale === "auto" ? ui.navActive : ui.navIdle
                }`}
              >
                Auto Zoom
              </button>
              <button
                onClick={() => setScale("full")}
                className={`px-2 py-0.5 rounded-md cursor-pointer transition ${
                  scale === "full" ? ui.navActive : ui.navIdle
                }`}
              >
                0–100%
              </button>
            </div>
          )}

          <select
            value={chartSource}
            onChange={(e) => onChangeChartSource(e.target.value)}
            className={`rounded-lg border px-2.5 py-1 text-xs ${ui.input}`}
          >
            <option value="codex">Codex (Main)</option>
            <option value="gemini">Antigravity (All Gemini Models)</option>
          </select>
        </div>
      </div>

      {/* Weekly Pace Compact KPI Summary Strip */}
      {mode === "weekly" && (
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 mb-3 text-xs">
          <div className={`rounded-lg border px-3 py-2 ${isDark ? "bg-[#111318] border-zinc-800/80" : "bg-[#faf8f3] border-[#e7e2d5]"}`}>
            <div className={`text-[10px] ${ui.muted}`}>Used this week</div>
            <div className="font-semibold text-sm">{weeklySummary.used.toFixed(1)}%</div>
          </div>
          <div className={`rounded-lg border px-3 py-2 ${isDark ? "bg-[#111318] border-zinc-800/80" : "bg-[#faf8f3] border-[#e7e2d5]"}`}>
            <div className={`text-[10px] ${ui.muted}`}>Ideal by today</div>
            <div className="font-semibold text-sm">{weeklySummary.idealNow.toFixed(1)}%</div>
          </div>
          <div className={`rounded-lg border px-3 py-2 ${isDark ? "bg-[#111318] border-zinc-800/80" : "bg-[#faf8f3] border-[#e7e2d5]"}`}>
            <div className={`text-[10px] ${ui.muted}`}>Projected at reset</div>
            <div className="font-semibold text-sm">
              {weeklySummary.projected !== null ? `${weeklySummary.projected.toFixed(0)}%` : "—"}
            </div>
          </div>
          <div className={`rounded-lg border px-3 py-2 ${isDark ? "bg-[#111318] border-zinc-800/80" : "bg-[#faf8f3] border-[#e7e2d5]"}`}>
            <div className={`text-[10px] ${ui.muted}`}>vs. Ideal pace</div>
            <div className={`font-semibold text-sm ${weeklySummary.delta > 0 ? "text-rose-500" : "text-emerald-500"}`}>
              {weeklySummary.delta >= 0 ? "+" : ""}
              {weeklySummary.delta.toFixed(1)}% {weeklySummary.delta > 0 ? "ahead" : "under"}
            </div>
          </div>
        </div>
      )}

      {/* Chart Area */}
      <div className="w-full h-64">
        {mode === "weekly" && (
          <ResponsiveContainer width="100%" height="100%">
            <ComposedChart data={weeklySeries} margin={{ top: 10, right: 16, left: -12, bottom: 0 }}>
              <defs>
                <linearGradient id="rechartsQuotaFill" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="5%" stopColor={accentColor} stopOpacity={0.32} />
                  <stop offset="95%" stopColor={accentColor} stopOpacity={0.02} />
                </linearGradient>
              </defs>
              <CartesianGrid strokeDasharray="3 3" stroke={ui.gridLine} opacity={0.6} />
              <XAxis
                dataKey="label"
                tick={{ fontSize: 10.5, fill: ui.axisText }}
                axisLine={{ stroke: ui.gridLine }}
                tickLine={false}
              />
              <YAxis
                domain={[0, yMax]}
                allowDataOverflow={true}
                tickFormatter={(v) => `${v}%`}
                tick={{ fontSize: 10.5, fill: ui.axisText }}
                axisLine={false}
                tickLine={false}
              />
              <Tooltip
                contentStyle={tooltipStyle}
                formatter={(val, name) => [
                  val !== null && val !== undefined ? `${Number(val).toFixed(1)}%` : "—",
                  name === "actual"
                    ? "Actual Used"
                    : name === "projected"
                    ? "Projected"
                    : "Ideal Linear",
                ]}
              />
              {data.settings.amber_pct <= yMax && (
                <ReferenceLine
                  y={data.settings.amber_pct}
                  stroke="#d97706"
                  strokeDasharray="4 4"
                  label={{
                    value: `Amber ${data.settings.amber_pct}%`,
                    position: "insideTopRight",
                    fill: "#d97706",
                    fontSize: 10,
                  }}
                />
              )}
              {data.settings.red_pct <= yMax && (
                <ReferenceLine
                  y={data.settings.red_pct}
                  stroke="#e11d48"
                  strokeDasharray="4 4"
                  label={{
                    value: `Red ${data.settings.red_pct}%`,
                    position: "insideTopRight",
                    fill: "#e11d48",
                    fontSize: 10,
                  }}
                />
              )}
              <Line
                type="linear"
                dataKey="ideal"
                stroke={ui.axisText}
                strokeDasharray="5 5"
                strokeWidth={1.5}
                dot={false}
                isAnimationActive={false}
              />
              <Area
                type="monotone"
                dataKey="actual"
                stroke={accentColor}
                strokeWidth={2.5}
                fill="url(#rechartsQuotaFill)"
                dot={{ r: 3.5, fill: accentColor, strokeWidth: 0 }}
                activeDot={{ r: 5.5, fill: accentColor }}
                connectNulls={false}
                isAnimationActive={false}
              />
              <Line
                type="monotone"
                dataKey="projected"
                stroke={accentColor}
                strokeDasharray="3 4"
                strokeWidth={1.8}
                dot={false}
                connectNulls={true}
                isAnimationActive={false}
              />
            </ComposedChart>
          </ResponsiveContainer>
        )}

        {mode === "5h" && (
          <ResponsiveContainer width="100%" height="100%">
            <ComposedChart data={fiveHourSeries} margin={{ top: 10, right: 16, left: -12, bottom: 0 }}>
              <defs>
                <linearGradient id="recharts5hFill" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="5%" stopColor={accentColor} stopOpacity={0.35} />
                  <stop offset="95%" stopColor={accentColor} stopOpacity={0.03} />
                </linearGradient>
              </defs>
              <CartesianGrid strokeDasharray="3 3" stroke={ui.gridLine} opacity={0.6} />
              <XAxis
                dataKey="label"
                tick={{ fontSize: 10.5, fill: ui.axisText }}
                axisLine={{ stroke: ui.gridLine }}
                tickLine={false}
              />
              <YAxis
                domain={[0, 100]}
                tickFormatter={(v) => `${v}%`}
                tick={{ fontSize: 10.5, fill: ui.axisText }}
                axisLine={false}
                tickLine={false}
              />
              <Tooltip
                contentStyle={tooltipStyle}
                formatter={(val, name) => [
                  `${Number(val).toFixed(1)}%`,
                  name === "actual" ? "5-Hour Used" : "Linear Pace",
                ]}
              />
              <ReferenceLine y={data.settings.amber_pct} stroke="#d97706" strokeDasharray="4 4" />
              <ReferenceLine y={data.settings.red_pct} stroke="#e11d48" strokeDasharray="4 4" />
              <Line
                type="linear"
                dataKey="ideal"
                stroke={ui.axisText}
                strokeDasharray="5 5"
                strokeWidth={1.5}
                dot={false}
                isAnimationActive={false}
              />
              <Area
                type="monotone"
                dataKey="actual"
                stroke={accentColor}
                strokeWidth={2.5}
                fill="url(#recharts5hFill)"
                dot={{ r: 3.5, fill: accentColor, strokeWidth: 0 }}
                activeDot={{ r: 5.5, fill: accentColor }}
                isAnimationActive={false}
              />
            </ComposedChart>
          </ResponsiveContainer>
        )}

        {mode === "daily" &&
          (dailySeries.length === 0 ? (
            <div className={`h-full flex items-center justify-center text-xs ${ui.muted}`}>
              No session token data recorded yet for this tool.
            </div>
          ) : (
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={dailySeries} margin={{ top: 10, right: 16, left: 0, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke={ui.gridLine} opacity={0.5} vertical={false} />
                <XAxis
                  dataKey="label"
                  tick={{ fontSize: 10.5, fill: ui.axisText }}
                  axisLine={{ stroke: ui.gridLine }}
                  tickLine={false}
                />
                <YAxis
                  tickFormatter={(v) => formatTokens(Number(v))}
                  tick={{ fontSize: 10.5, fill: ui.axisText }}
                  axisLine={false}
                  tickLine={false}
                />
                <Tooltip
                  contentStyle={tooltipStyle}
                  formatter={(val, name) => [
                    formatTokens(Number(val)),
                    name === "uncached" ? "Uncached Input" : "Output",
                  ]}
                />
                <Bar
                  dataKey="uncached"
                  stackId="a"
                  fill={isDark ? "#6366f1" : "#c8a964"}
                  radius={[0, 0, 4, 4]}
                  maxBarSize={38}
                  isAnimationActive={false}
                />
                <Bar
                  dataKey="output"
                  stackId="a"
                  fill={isDark ? "#22d3ee" : "#e3cb8f"}
                  radius={[4, 4, 0, 0]}
                  maxBarSize={38}
                  isAnimationActive={false}
                />
              </BarChart>
            </ResponsiveContainer>
          ))}

        {mode === "hourly" &&
          (hourlySeries.length === 0 ? (
            <div className={`h-full flex items-center justify-center text-xs ${ui.muted}`}>
              No recent hourly activity recorded yet for this tool.
            </div>
          ) : (
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={hourlySeries} margin={{ top: 10, right: 16, left: 0, bottom: 0 }}>
                <defs>
                  <linearGradient id="hourlyFill" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor={isDark ? "#22d3ee" : "#c8a964"} stopOpacity={0.35} />
                    <stop offset="95%" stopColor={isDark ? "#22d3ee" : "#c8a964"} stopOpacity={0.02} />
                  </linearGradient>
                </defs>
                <CartesianGrid strokeDasharray="3 3" stroke={ui.gridLine} opacity={0.5} />
                <XAxis
                  dataKey="label"
                  tick={{ fontSize: 10, fill: ui.axisText }}
                  axisLine={{ stroke: ui.gridLine }}
                  tickLine={false}
                />
                <YAxis
                  tickFormatter={(v) => formatTokens(Number(v))}
                  tick={{ fontSize: 10.5, fill: ui.axisText }}
                  axisLine={false}
                  tickLine={false}
                />
                <Tooltip
                  contentStyle={tooltipStyle}
                  formatter={(val) => [formatTokens(Number(val)), "Tokens (Uncached + Output)"]}
                />
                <Area
                  type="monotone"
                  dataKey="tokens"
                  stroke={isDark ? "#22d3ee" : "#b8923f"}
                  strokeWidth={2.5}
                  fill="url(#hourlyFill)"
                  dot={{ r: 3, fill: isDark ? "#22d3ee" : "#b8923f" }}
                  activeDot={{ r: 5 }}
                  isAnimationActive={false}
                />
              </AreaChart>
            </ResponsiveContainer>
          ))}
      </div>
    </div>
  );
}
