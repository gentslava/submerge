interface LatencyChartProps {
  // Latency series (ms; 0 = timeout), oldest → newest — one bar per mihomo check.
  // Timeouts are kept and rendered as failure spikes.
  history: readonly number[];
  timestamps?: readonly string[] | undefined;
}

const MIN_BAR = 4; // px, so a tiny value still shows a sliver
const RECENT = 4; // most-recent successful bars rendered in accent
const CAP = 40; // most recent N samples shown

// Bare duration label (seconds → с / мин / ч), e.g. "3 мин" — used for the window span.
function durationLabel(seconds: number): string {
  if (seconds < 90) return `${Math.round(seconds)} с`;
  if (seconds < 5400) return `${Math.round(seconds / 60)} мин`;
  const hours = seconds / 3600;
  return `${Number.isInteger(hours) ? hours : hours.toFixed(1)} ч`;
}

// "Time ago" for the chart's left edge — the same duration, prefixed with a minus.
function agoLabel(seconds: number): string {
  return seconds <= 0 ? "сейчас" : `−${durationLabel(seconds)}`;
}

// Time is metadata only. Two results in one second are two distinct checks.
export function LatencyChart({ history, timestamps }: LatencyChartProps) {
  const bars = history.slice(-CAP);
  const times = timestamps?.length === history.length ? timestamps.slice(-CAP) : [];
  const oldest = Date.parse(times[0] ?? "");
  const latest = Date.parse(times.at(-1) ?? "");
  const peak = Math.max(0, ...bars);
  const max = peak || 1;
  const firstAccent = Math.max(0, bars.length - RECENT);
  const spanLabel =
    bars.length > 1 && Number.isFinite(oldest) ? agoLabel((Date.now() - oldest) / 1000) : "";
  const lastLabel = Number.isFinite(latest) ? new Date(latest).toLocaleTimeString("ru-RU") : "";

  return (
    <div data-testid="latency-chart" className="latency-chart flex w-full flex-col gap-2.5">
      <div className="latency-chart-peak hidden items-center justify-end">
        <span className="font-mono text-fine text-text-tertiary">
          {peak > 0 ? `пик ${peak} ms` : bars.length ? "таймауты" : "нет данных"}
        </span>
      </div>

      {bars.length === 0 ? (
        <div
          role="img"
          aria-label="Нет данных о задержке"
          className="latency-chart-track w-full rounded-sm bg-chart-track"
        />
      ) : (
        // Always CAP fixed-width columns: data is right-anchored (newest at the
        // right) and fills leftward as history grows — bar width never changes.
        <div className="latency-chart-track flex items-stretch gap-[3px]">
          {Array.from({ length: CAP }, (_, slot) => {
            const idx = slot - (CAP - bars.length);
            const v = idx >= 0 ? bars[idx] : undefined;
            // Empty (not-yet-filled) slot — a faint baseline tick so all CAP slots
            // are visible and the chart reads as "filling up" right-to-left.
            if (v === undefined) {
              return (
                // biome-ignore lint/suspicious/noArrayIndexKey: fixed CAP-length window — the column position IS the identity
                <div key={slot} className="flex flex-1 items-end">
                  <div className="w-full rounded-sm bg-border-subtle" style={{ height: 3 }} />
                </div>
              );
            }
            const timeout = v <= 0;
            const height = timeout ? "100%" : `max(${MIN_BAR}px, ${(v / max) * 100}%)`;
            const color = timeout
              ? "bg-timeout"
              : idx >= firstAccent
                ? "bg-accent"
                : "bg-chart-track";
            return (
              <div
                // biome-ignore lint/suspicious/noArrayIndexKey: each column has a fixed position
                key={slot}
                className="group relative flex flex-1 items-end"
                data-checked-at={times[idx]}
              >
                <div className={`w-full rounded-sm ${color}`} style={{ height }} />
                <span className="pointer-events-none absolute -top-5 left-1/2 z-10 -translate-x-1/2 whitespace-nowrap rounded bg-elevated px-1.5 py-0.5 font-mono text-micro text-text-primary opacity-0 shadow transition-opacity group-hover:opacity-100">
                  {timeout ? "таймаут" : `${v} ms`}
                </span>
              </div>
            );
          })}
        </div>
      )}

      <div className="latency-chart-axis hidden items-center justify-between">
        <span className="font-mono text-micro text-text-tertiary">{spanLabel}</span>
        <span className="font-mono text-micro text-text-tertiary">{lastLabel}</span>
      </div>
    </div>
  );
}
