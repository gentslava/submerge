interface LatencyChartProps {
  // Latency series (ms; 0 = timeout), oldest → newest — one bar per mihomo check.
  // Timeouts are kept and rendered as failure spikes.
  history: readonly number[];
  timestamps?: readonly string[] | undefined;
  // Seconds between checks (the AUTO group's url-test interval) — drives the time axis,
  // since each bar is one check.
  checkInterval: number;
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

// A latency bar chart for the active node, fed by mihomo's recorded history.
// Successful round-trips scale by delay; timeouts show as full-height red spikes so
// node stability is legible at a glance.
export function latencyBars(
  history: readonly number[],
  timestamps: readonly string[] | undefined,
  interval: number,
  now: number,
) {
  if (!timestamps || timestamps.length !== history.length) return history.slice(-CAP);
  const slots = Array<number | undefined>(CAP).fill(undefined);
  // Keep the phase of the latest valid check as the window moves. A few
  // milliseconds of jitter must not merge two adjacent scheduled checks.
  const step = interval * 1000;
  const latest = Math.max(...timestamps.map(Date.parse).filter((t) => t <= now + 5000));
  if (!Number.isFinite(latest)) return [];
  const offset = Math.floor(Math.max(0, now - latest) / step);
  // A timeout takes precedence over successes in the same interval.
  timestamps.forEach((time, index) => {
    const age = now - Date.parse(time);
    if (!Number.isFinite(age) || age < -5000) return;
    if (age >= CAP * step) return;
    const slot = CAP - 1 - offset - Math.round((latest - Date.parse(time)) / step);
    if (slot >= 0 && slots[slot] !== 0) slots[slot] = history[index];
  });
  return slots.some((v) => v !== undefined) ? slots : [];
}

export function LatencyChart({ history, timestamps, checkInterval }: LatencyChartProps) {
  const bars = latencyBars(history, timestamps, checkInterval, Date.now());
  const positives = bars.filter((v): v is number => v !== undefined && v > 0);
  const peak = positives.length > 0 ? Math.max(...positives) : 0;
  const max = peak > 0 ? peak : 1;
  const firstAccent = Math.max(0, bars.length - RECENT);
  // The chart is a fixed time window: all CAP slots × the check interval, back from now.
  // The labels reflect the whole frame, NOT how many bars are filled yet (e.g. 40 slots ×
  // 300 s ≈ 3.3 ч; halve the check interval → halve the window).
  const windowSeconds = CAP * checkInterval;
  const spanLabel = agoLabel(windowSeconds);

  return (
    <div data-testid="latency-chart" className="latency-chart flex w-full flex-col gap-2.5">
      <div className="latency-chart-peak hidden items-center justify-end">
        <span className="font-mono text-fine text-text-tertiary">
          {peak > 0 ? `пик ${peak} ms` : "нет данных"}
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
              // biome-ignore lint/suspicious/noArrayIndexKey: fixed CAP-length window — the column position IS the identity
              <div key={slot} className="group relative flex flex-1 items-end">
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
        <span className="font-mono text-micro text-text-tertiary">сейчас</span>
      </div>
    </div>
  );
}
