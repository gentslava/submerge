import { EventEmitter } from "node:events";
import type { LiveEvent, NodeView, TrafficSample } from "@submerge/shared";

// Event name on the emitter — shared with the SSE router (Task 5) so a typo
// can't silently break the fan-out.
export const LIVE_EVENT = "event";

export interface HubDeps {
  fetchView: () => Promise<NodeView>;
  streamTraffic: (signal: AbortSignal) => AsyncGenerator<TrafficSample>;
  getInterval: () => number; // ms between /proxies polls (settings-driven)
  // Cumulative received/sent byte totals (from /connections). Optional — when set,
  // the hub emits a `totals` event each poll for the active-node "принято/отдано".
  fetchTotals?: () => Promise<{ up: number; down: number }>;
  // Runs once per successful poll AFTER the nodeUpdate emit, with the fresh view.
  // Best-effort: the hub swallows its errors so an active controller can never
  // break live polling. Used by the channel controller to pin/switch nodes.
  afterView?: (view: NodeView) => Promise<void>;
  // Observability for the otherwise-swallowed failure paths. Called once per
  // outage streak (first poll failure / first traffic-stream failure), not per
  // retry — safe to wire straight to a logger without flooding it.
  onError?: (scope: "poll" | "traffic", err: unknown) => void;
  // Called when mihomo transitions from unreachable back to reachable — a
  // genuine reconnect, not the first connect — so callers can re-apply config
  // a restarted engine may have lost.
  onReconnect?: () => void | Promise<void>;
  // Called exactly once on the first successful poll. Boot-time config apply
  // can fail while mihomo is still starting; this hook lets callers retry that
  // failed reconciliation without treating the initial availability as a
  // genuine reconnect.
  onFirstConnect?: () => void | Promise<void>;
}

export class LiveHub {
  readonly emitter = new EventEmitter();
  private deps: HubDeps;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private runAbort: AbortController | null = null;
  private lastView: NodeView | null = null;
  private lastHealth = false;
  private lastTotals: { up: number; down: number } | null = null;
  // Whether we've EVER seen a successful poll. Distinguishes the first-ever
  // connect (already covered by the boot-time config apply) from a genuine
  // reconnect after an outage (which is not).
  private everHealthy = false;
  // NOT derivable from lastHealth: that starts false, so a cold boot against a
  // down engine would never report its first (and only logged) poll failure.
  private pollErrorReported = false;

  constructor(deps: HubDeps) {
    this.deps = deps;
    this.emitter.setMaxListeners(0); // many subscribers; cleanup is via signals
  }

  // Current state for a freshly-connected subscriber (no waiting for next poll).
  snapshot(): LiveEvent[] {
    const out: LiveEvent[] = [{ type: "health", mihomo: this.lastHealth }];
    if (this.lastView) out.push({ type: "nodeUpdate", view: this.lastView });
    if (this.lastTotals) {
      out.push({ type: "totals", up: this.lastTotals.up, down: this.lastTotals.down });
    }
    return out;
  }

  private emit(e: LiveEvent): void {
    this.emitter.emit(LIVE_EVENT, e);
  }

  async pollOnce(): Promise<void> {
    try {
      const view = await this.deps.fetchView();
      this.pollErrorReported = false;
      this.lastView = view;
      this.setHealth(true);
      this.emit({ type: "nodeUpdate", view });
      // Cumulative byte totals — best-effort, must not affect health or abort the poll.
      // Runs before afterView so passive bandwidth sampling can reuse the same /connections snapshot.
      if (this.deps.fetchTotals) {
        try {
          const totals = await this.deps.fetchTotals();
          this.lastTotals = totals;
          this.emit({ type: "totals", up: totals.up, down: totals.down });
        } catch {
          /* /connections unavailable — keep last known totals */
        }
      }
      if (this.deps.afterView) {
        try {
          await this.deps.afterView(view);
        } catch {
          /* controller error — must not affect health or abort the poll */
        }
      }
    } catch (err) {
      if (!this.pollErrorReported) {
        this.pollErrorReported = true;
        this.deps.onError?.("poll", err);
      }
      this.setHealth(false);
    }
  }

  private setHealth(ok: boolean): void {
    const wasHealthy = this.lastHealth;
    this.lastHealth = ok;
    this.emit({ type: "health", mihomo: ok });
    // First availability and a genuine reconnect are separate lifecycle events:
    // boot recovery may need the former, while engine drift recovery needs the
    // latter after at least one prior healthy poll.
    if (ok && !this.everHealthy) {
      this.runHealthHandler(this.deps.onFirstConnect);
    } else if (ok && !wasHealthy) {
      // Best-effort: a throwing/rejecting handler must not break the poll loop.
      // The call itself is deferred inside .then() (not passed directly to
      // Promise.resolve) so a SYNCHRONOUS throw from onReconnect is also
      // caught here instead of escaping into this setHealth call — a sync
      // throw escaping would corrupt lastHealth via pollOnce's outer catch
      // and re-fire onReconnect on every subsequent successful poll.
      this.runHealthHandler(this.deps.onReconnect);
    }
    if (ok) this.everHealthy = true;
  }

  private runHealthHandler(handler: (() => void | Promise<void>) | undefined): void {
    // Defer the call so both synchronous throws and rejected promises are
    // contained and cannot corrupt the poll's health transition.
    void Promise.resolve()
      .then(() => handler?.())
      .catch((err) => {
        this.deps.onError?.("poll", err);
      });
  }

  private async pollLoop(signal: AbortSignal): Promise<void> {
    const started = performance.now();
    await this.pollOnce();
    if (signal.aborted) return;
    const remaining = this.deps.getInterval() - (performance.now() - started);
    this.timer = setTimeout(() => void this.pollLoop(signal), Math.max(0, remaining));
  }

  private async pumpTraffic(): Promise<void> {
    // Snapshot the controller for this pump's lifetime: a stop()→start() during
    // the retry sleep installs a NEW controller, and this generation must exit
    // rather than re-enter on it (avoids two concurrent pumps / duplicate events).
    const ctrl = this.runAbort;
    // A stream must LIVE this long to count as healthy. Resetting the backoff on
    // the first sample instead would let a flapping stream (one frame, then drop)
    // re-arm both the error report and the 1 s retry every cycle.
    const STABLE_STREAM_MS = 30_000;
    let failures = 0;
    while (this.runAbort === ctrl && ctrl !== null) {
      const startedAt = Date.now();
      try {
        for await (const s of this.deps.streamTraffic(ctrl.signal)) {
          this.emit({ type: "traffic", up: s.up, down: s.down });
        }
      } catch (err) {
        // stop() aborts the in-flight stream — a clean shutdown, not a failure.
        if (!ctrl.signal.aborted && failures === 0) this.deps.onError?.("traffic", err);
      }
      failures = Date.now() - startedAt >= STABLE_STREAM_MS ? 0 : failures + 1;
      // Retry with capped exponential backoff (1 s → 30 s) so a persistent
      // failure (wrong secret, engine gone) doesn't hot-loop every second.
      const delayMs = failures === 0 ? 1000 : Math.min(1000 * 2 ** (failures - 1), 30_000);
      if (this.runAbort === ctrl) await new Promise((r) => setTimeout(r, delayMs));
    }
  }

  start(): void {
    if (this.runAbort) return; // already running
    this.runAbort = new AbortController();
    void this.pollLoop(this.runAbort.signal);
    void this.pumpTraffic();
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.runAbort?.abort();
    this.runAbort = null;
  }
}
