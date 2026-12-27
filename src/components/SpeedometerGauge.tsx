import type { ReactNode } from "react";

interface SpeedometerGaugeProps {
  title: string;
  pct: number; // 0..=100
  centerValue: string;
  centerSub?: string;
  footerLeft?: ReactNode;
  footerRight?: ReactNode;
  amberPct?: number;
  redPct?: number;
  invertColors?: boolean; // true for Cache Hit % (high = green, low = red)
  isDark: boolean;
  compact?: boolean;
}

function polarToCartesian(cx: number, cy: number, r: number, angleDeg: number) {
  const rad = ((angleDeg - 180) * Math.PI) / 180;
  return {
    x: cx + r * Math.cos(rad),
    y: cy + r * Math.sin(rad),
  };
}

function describeArc(cx: number, cy: number, r: number, startPct: number, endPct: number) {
  const s = Math.max(0, Math.min(100, startPct));
  const e = Math.max(0, Math.min(100, endPct));
  if (e <= s) return "";
  const startAngle = (s / 100) * 180;
  const endAngle = (e / 100) * 180;
  const start = polarToCartesian(cx, cy, r, startAngle);
  const end = polarToCartesian(cx, cy, r, endAngle);
  const largeArc = endAngle - startAngle > 180 ? 1 : 0;
  return `M ${start.x.toFixed(2)} ${start.y.toFixed(2)} A ${r} ${r} 0 ${largeArc} 1 ${end.x.toFixed(2)} ${end.y.toFixed(2)}`;
}

export default function SpeedometerGauge({
  title,
  pct,
  centerValue,
  centerSub,
  footerLeft,
  footerRight,
  amberPct = 70,
  redPct = 85,
  invertColors = false,
  isDark,
  compact = false,
}: SpeedometerGaugeProps) {
  const clamped = Math.max(0, Math.min(100, pct));
  const cx = 100;
  const cy = 96;
  const r = 72;
  const strokeW = compact ? 13 : 15;

  const greenCol = isDark ? "#10b981" : "#0d9488";
  const amberCol = isDark ? "#f59e0b" : "#f59e0b";
  const redCol = isDark ? "#f43f5e" : "#ef4444";

  const z1Color = invertColors ? redCol : greenCol;
  const z2Color = amberCol;
  const z3Color = invertColors ? greenCol : redCol;

  const z1End = invertColors ? 40 : amberPct;
  const z2End = invertColors ? 75 : redPct;

  // Needle tip coordinates
  const needleAngle = (clamped / 100) * 180;
  const tip = polarToCartesian(cx, cy, r - 8, needleAngle);
  const baseL = polarToCartesian(cx, cy, 5, needleAngle - 90);
  const baseR = polarToCartesian(cx, cy, 5, needleAngle + 90);

  return (
    <div
      className={`rounded-xl border flex flex-col justify-between transition-colors ${
        compact ? "p-3" : "p-3.5"
      } ${
        isDark
          ? "bg-[#111318] border-zinc-800/80 text-zinc-100"
          : "bg-[#faf8f3] border-[#e7e2d5] text-[#292524]"
      }`}
    >
      <div
        className={`text-center font-semibold truncate ${
          compact ? "text-[11px]" : "text-xs"
        }`}
        title={title}
      >
        {title}
      </div>

      <div className="relative flex flex-col items-center my-0.5">
        <svg viewBox="0 0 200 116" className={compact ? "w-full max-w-[165px]" : "w-full max-w-[195px]"}>
          {/* Background track */}
          <path
            d={describeArc(cx, cy, r, 0, 100)}
            fill="none"
            stroke={isDark ? "#27272a" : "#e7e2d5"}
            strokeWidth={strokeW}
            strokeLinecap="butt"
          />

          {/* Zone 1 */}
          <path
            d={describeArc(cx, cy, r, 0, z1End)}
            fill="none"
            stroke={z1Color}
            strokeWidth={strokeW}
            opacity={isDark ? 0.85 : 0.85}
          />
          {/* Zone 2 */}
          <path
            d={describeArc(cx, cy, r, z1End, z2End)}
            fill="none"
            stroke={z2Color}
            strokeWidth={strokeW}
            opacity={isDark ? 0.85 : 0.85}
          />
          {/* Zone 3 */}
          <path
            d={describeArc(cx, cy, r, z2End, 100)}
            fill="none"
            stroke={z3Color}
            strokeWidth={strokeW}
            opacity={isDark ? 0.85 : 0.85}
          />

          {/* Scale ticks: 0, 50, 100 */}
          {[
            { p: 0, label: "0" },
            { p: 50, label: "50" },
            { p: 100, label: "100" },
          ].map(({ p, label }) => {
            const pt = polarToCartesian(cx, cy, r - 20, (p / 100) * 180);
            return (
              <text
                key={p}
                x={pt.x}
                y={pt.y + 3}
                textAnchor="middle"
                fontSize="8.5"
                fill={isDark ? "#71717a" : "#78716c"}
              >
                {label}
              </text>
            );
          })}

          {/* Needle */}
          <polygon
            points={`${tip.x.toFixed(1)},${tip.y.toFixed(1)} ${baseL.x.toFixed(1)},${baseL.y.toFixed(1)} ${baseR.x.toFixed(1)},${baseR.y.toFixed(1)}`}
            fill={isDark ? "#f4f4f5" : "#1c1917"}
          />
          {/* Center pivot */}
          <circle
            cx={cx}
            cy={cy}
            r="7.5"
            fill={isDark ? "#3f3f46" : "#a8a29e"}
            stroke={isDark ? "#e4e4e7" : "#292524"}
            strokeWidth="1.5"
          />
        </svg>

        <div className="-mt-1 text-center">
          <div className={compact ? "text-sm font-bold leading-tight" : "text-base font-bold leading-tight"}>
            {centerValue}
          </div>
          {centerSub && (
            <div className={`text-[10px] ${isDark ? "text-zinc-400" : "text-[#78716c]"}`}>
              {centerSub}
            </div>
          )}
        </div>
      </div>

      {(footerLeft || footerRight) && (
        <div
          className={`mt-1.5 pt-1.5 border-t flex items-center justify-between text-[10px] ${
            isDark
              ? "border-zinc-800 text-zinc-400"
              : "border-[#e7e2d5] text-[#78716c]"
          }`}
        >
          <span className="truncate">{footerLeft ?? ""}</span>
          <span className="shrink-0 font-medium">{footerRight ?? ""}</span>
        </div>
      )}
    </div>
  );
}
