import { useEffect, useState } from "react";

interface LiveCountdownProps {
  iso: string | null | undefined;
  prefix?: string;
  fallback?: string;
  isReset?: boolean;
}

export function formatCountdownMs(diffMs: number): string {
  if (Number.isNaN(diffMs) || diffMs <= 0) return "Resetting soon";
  const totalSecs = Math.floor(diffMs / 1000);
  const days = Math.floor(totalSecs / 86_400);
  const hours = Math.floor((totalSecs % 86_400) / 3600);
  const mins = Math.floor((totalSecs % 3600) / 60);
  const secs = totalSecs % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  if (days > 0) return `${days}d ${pad(hours)}h ${pad(mins)}m ${pad(secs)}s`;
  if (hours > 0) return `${hours}h ${pad(mins)}m ${pad(secs)}s`;
  return `${mins}m ${pad(secs)}s`;
}

export default function LiveCountdown({
  iso,
  prefix = "",
  fallback = "—",
  isReset = false,
}: LiveCountdownProps) {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!iso || isReset) return;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [iso, isReset]);

  if (isReset) return <>Reset (Ready)</>;
  if (!iso) return <>{fallback}</>;

  const text = formatCountdownMs(new Date(iso).getTime() - now);
  if (text === "Resetting soon") return <>{text}</>;
  return (
    <>
      {prefix}
      {text}
    </>
  );
}
