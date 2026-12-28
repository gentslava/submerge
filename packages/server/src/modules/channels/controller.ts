import {
  type ChannelPolicy,
  type DecisionEntry,
  type NodeItem,
  type NodeView,
  OPTIMAL_ACTIVE_FAILURE_THRESHOLD,
  OPTIMAL_EWMA_HALF_LIFE_SAMPLES,
  OPTIMAL_SLOW_FACTOR,
  OPTIMAL_SLOW_TICKS,
  OPTIMAL_SUCCESS_EPSILON,
  OPTIMAL_SWITCH_MARGIN_PCT,
  type ProxyChannel,
  PSEUDO_NODE_SET,
} from "@submerge/shared";
import { historyForUrl, type MihomoProxy, type ProxiesResponse } from "../../clients/mihomo.js";
import type { RuntimeHealthScore } from "../nodes/health.js";
import { policyProbe } from "./service.js";

// The real exit nodes a channel can pin, in view order.
export function selectableNames(view: NodeView): string[] {
  return view.all.map((n) => n.name).filter((n) => !PSEUDO_NODE_SET.has(n));
}

// Probe one candidate `samples` times; return { ok, latency } where ok is the
// number of successful probes and latency is the mean of successful probes
// (Infinity if none succeeded).
async function score(
  name: string,
  url: string,
  samples: number,
  probe: (name: string, url: string) => Promise<number | null>,
): Promise<{ ok: number; latency: number }> {
  let ok = 0;
  let sum = 0;
  for (let i = 0; i < samples; i++) {
    const d = await probe(name, url);
    if (d != null && d > 0) {
      ok++;
      sum += d;
    }
  }
  return { ok, latency: ok > 0 ? sum / ok : Number.POSITIVE_INFINITY };
}

const PICK_BEST_CONCURRENCY = 12;

// Pick the best candidate. `fastest` = one probe each, lowest latency. `lowest-loss`
// = `samples` probes each, ranked by success count then mean latency. Probes run
// with bounded concurrency so large dead fleets fail over in seconds rather than
// minutes, while tie-breaking deterministically by original `names` order.
export async function pickBest(
  names: string[],
  url: string,
  criterion: "fastest" | "lowest-loss",
  probe: (name: string, url: string) => Promise<number | null>,
  samples = 3,
): Promise<string | null> {
  if (names.length === 0) return null;
  const n = criterion === "lowest-loss" ? samples : 1;
  const results: Array<{ ok: number; latency: number }> = new Array(names.length);
  let cursor = 0;
  const workerCount = Math.min(PICK_BEST_CONCURRENCY, names.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < names.length) {
        const index = cursor++;
        results[index] = await score(names[index] as string, url, n, probe);
      }
    }),
  );
  let best: string | null = null;
  let bestOk = -1;
  let bestLatency = Number.POSITIVE_INFINITY;
  for (let i = 0; i < names.length; i++) {
    const s = results[i] as { ok: number; latency: number };
    if (s.ok > bestOk || (s.ok === bestOk && s.latency < bestLatency)) {
      best = names[i] as string;
      bestOk = s.ok;
      bestLatency = s.latency;
    }
  }
  // Every candidate failed (bestOk === 0) → keep the deterministic first choice.
  return best ?? (names[0] as string);
}

export interface ControllerDeps {
  readChannel: () => ProxyChannel;
  // The mihomo select-group this channel pins into (e.g. "AUTO" for the default
  // channel, "ch-<id>" for a routed channel with its own group).
  group: string;
  probe: (name: string, url: string) => Promise<number | null>; // null = timeout/unreachable
  select: (group: string, name: string) => Promise<void>;
  // Cached throughput (Mbps) for the `highest-bandwidth` sticky criterion, or null
  // for a node with no on-demand/passive measurement yet. Optional — absent in tests
  // and for policies that never rank by bandwidth.
  bandwidthOf?: (name: string) => number | null;
  // Real-time runtime dial reliability from Mihomo's log stream (NodeHealthTracker).
  // Optional — absent in isolated unit tests.
  runtimeHealthOf?: (name: string) => RuntimeHealthScore | null;
  // Whether a node is marked as backup-tier (manual or via backupNodePattern).
  // Backup nodes only enter auto-selection when no healthy primary exists.
  isBackup?: (name: string) => boolean;
  // Clear the group's manually-pinned ("fixed") member so a url-test group resumes
  // racing (DELETE /proxies/{group}). Only the speed policy needs this — see tickSpeed.
  clearFixed: (group: string) => Promise<void>;
  persistReason: (reason: string, at: number) => void;
  now: () => number;
  ringSize?: number;
}

// Normalize an arbitrary mihomo select group into a NodeView. The controller reads
// `autoNow` and per-member delay for optimal/sticky/manual decisions — collapsed
// url-test subgroups must mirror `toNodeView` (active member's latency), not the
// group's own history, which is often empty under select+optimal while leaves are
// kept fresh by the prober.
export function toGroupView(
  proxies: ProxiesResponse["proxies"],
  group: string,
  testUrl?: string,
): NodeView {
  const g = proxies[group];
  if (!g?.all) return { now: null, autoNow: null, all: [] };
  const delaysOf = (info: MihomoProxy | undefined) => historyForUrl(info, testUrl);
  const lastDelay = (ds: ReturnType<typeof delaysOf>): number | null => {
    const last = ds.at(-1);
    return last && last.delay > 0 ? last.delay : null;
  };
  const tierPrimary = `${group}-primary`;
  const tierBackup = `${group}-backup`;
  const isTieredFallback =
    g.all.length === 2 && g.all[0] === tierPrimary && g.all[1] === tierBackup;
  const memberNames = isTieredFallback
    ? [...(proxies[tierPrimary]?.all ?? []), ...(proxies[tierBackup]?.all ?? [])]
    : g.all;
  const resolvedNow = isTieredFallback
    ? ((g.now ? proxies[g.now]?.now : undefined) ?? g.now ?? null)
    : (g.now ?? null);
  const all: NodeItem[] = memberNames.map((name) => {
    const info = proxies[name];
    if (info?.all && !PSEUDO_NODE_SET.has(name)) {
      const active = info.now ? proxies[info.now] : undefined;
      const aDelays = delaysOf(active);
      return {
        name,
        type: info.type,
        delay: lastDelay(aDelays),
        history: aDelays.map((e) => e.delay),
        ...(aDelays.length > 0 ? { historyTimestamps: aDelays.map((e) => e.time) } : {}),
      };
    }
    const h = delaysOf(info);
    return {
      name,
      type: info?.type ?? "unknown",
      delay: lastDelay(h),
      history: h.map((e) => e.delay),
      ...(h.length > 0 ? { historyTimestamps: h.map((e) => e.time) } : {}),
    };
  });
  return { now: resolvedNow, autoNow: resolvedNow, all };
}

export class ChannelController {
  private failures = 0;
  private heldSince: number | null = null;
  // -Infinity (not 0) so the very first tick always runs the health check,
  // even when the injected clock also starts at 0 (as in tests).
  private lastCheck = Number.NEGATIVE_INFINITY;
  private lastDegradedEvacAttempt = Number.NEGATIVE_INFINITY;
  private lastSpeedNow: string | null = null;
  // The fixed pin the speed policy has already unpinned + logged, so a pin that
  // stubbornly persists (e.g. mihomo's store-selected cache re-reporting `fixed`
  // after a successful DELETE) doesn't re-clear + re-log every poll. Reset to null
  // once the group is racing freely again (or on reset()), so a genuinely new pin
  // later is still handled. Cleared only AFTER a successful clearFixed, so a
  // thrown DELETE (swallowed by the registry) is retried on the next tick.
  private lastClearedFixed: string | null = null;
  // Per-node EWMA state for the `optimal` policy: smoothed latency (ms, over
  // successful probes) and smoothed success rate (0..1). Combined into an
  // "effective latency" score in tickOptimal. Cleared by reset() on a policy change.
  private optimalLatency = new Map<string, number>();
  private optimalSuccess = new Map<string, number>();
  private optimalLastSampleTs = new Map<string, string>();
  private optimalActiveNullTicks = 0;
  // Consecutive missed probes of the optimal policy's ACTIVE node, for the liveness
  // failover (flee a node that just went unreachable rather than waiting for its slow
  // EWMA effective latency to climb). Reset to 0 whenever the active node answers.
  private optimalActiveMisses = 0;
  private optimalRetryAfter = new Map<string, number>();
  // Consecutive «slow but alive» ticks of the active node (raw latency far worse than the
  // best reachable node) — the proactive-degradation escape. Reset when it's not slow.
  private optimalSlowTicks = 0;
  private log: DecisionEntry[] = [];

  constructor(private deps: ControllerDeps) {}

  recent(): DecisionEntry[] {
    return [...this.log].reverse(); // newest first
  }

  // Clear only the transient control state — not the decision log. Call this when
  // the channel's policy changes at runtime (e.g. channels.setPolicy) so stale state
  // from the previous policy session doesn't leak into the new one: a leftover
  // `heldSince` could misfire `maxHoldHours`, a leftover `failures` count could
  // shorten the next failover, and a stale `lastCheck` could skip the first check.
  reset(): void {
    this.failures = 0;
    this.heldSince = null;
    this.lastCheck = Number.NEGATIVE_INFINITY;
    this.lastDegradedEvacAttempt = Number.NEGATIVE_INFINITY;
    this.lastSpeedNow = null;
    this.lastClearedFixed = null;
    this.optimalLatency.clear();
    this.optimalRetryAfter.clear();
    this.optimalSuccess.clear();
    this.optimalLastSampleTs.clear();
    this.optimalActiveNullTicks = 0;
    this.optimalActiveMisses = 0;
    this.optimalSlowTicks = 0;
  }

  // Pick the best node for a sticky (re)pick. `highest-bandwidth` ranks by the
  // cached throughput and falls back to `fastest` when NO candidate has a cached
  // value (never invents a number); the other criteria delegate to latency-based
  // pickBest. Kept here (not in pickBest) so the pure pickBest stays latency-only.
  //
  // Partial-cache semantics: among candidates WITH a FRESH cached value (deps.
  // bandwidthOf already drops readings older than BANDWIDTH_MAX_AGE_MS), the highest
  // Mbps wins; a candidate without a fresh value is only chosen when NO candidate is
  // cached (then → fastest). So a stale peak can't pin a slow node forever, and
  // freshly-added-but-unmeasured nodes fall back to latency rather than being hidden.
  private isBackupNode(name: string): boolean {
    return this.deps.isBackup?.(name) === true;
  }

  private isRuntimeDegraded(name: string): boolean {
    return this.deps.runtimeHealthOf?.(name)?.degraded === true;
  }

  private async pickByCriterion(
    names: string[],
    url: string,
    criterion: "fastest" | "lowest-loss" | "highest-bandwidth",
  ): Promise<string | null> {
    if (names.length === 0) return null;
    // Tiered preference: healthy primaries → healthy backups → remaining (degraded).
    const tiers = [
      names.filter((n) => !this.isBackupNode(n) && !this.isRuntimeDegraded(n)),
      names.filter((n) => this.isBackupNode(n) && !this.isRuntimeDegraded(n)),
      names.filter((n) => this.isRuntimeDegraded(n)),
    ].filter((tier) => tier.length > 0);

    for (const tier of tiers) {
      if (criterion === "highest-bandwidth") {
        const scored = tier
          .map((n) => ({ n, bw: this.deps.bandwidthOf?.(n) ?? null }))
          .filter((x): x is { n: string; bw: number } => x.bw != null)
          .sort((a, b) => b.bw - a.bw);
        for (const candidate of scored) {
          const d = await this.deps.probe(candidate.n, url);
          if (d != null && d > 0) return candidate.n;
        }
        const fastest = await pickBest(tier, url, "fastest", this.deps.probe);
        if (fastest) {
          const d = await this.deps.probe(fastest, url);
          if (d != null && d > 0) return fastest;
        }
        continue;
      }
      const picked = await pickBest(tier, url, criterion, this.deps.probe);
      if (picked) {
        // When multiple tiers exist, verify the winner is actually reachable before
        // accepting it so a dead primary tier cleanly falls through to backups.
        if (tiers.length === 1) return picked;
        const d = await this.deps.probe(picked, url);
        if (d != null && d > 0) return picked;
      }
    }
    return names[0] ?? null;
  }

  protected record(entry: DecisionEntry): void {
    this.log.push(entry);
    const cap = this.deps.ringSize ?? 20;
    if (this.log.length > cap) this.log.splice(0, this.log.length - cap);
    this.deps.persistReason(entry.reason, entry.at);
  }

  // Apply a decision: select the node in mihomo (only if it actually changes),
  // reset the hold window, and record the reason. The reason is always recorded
  // — even when `to` equals `from` — so callers can call this unconditionally
  // and still get a decision logged without issuing a redundant mihomo select.
  protected async apply(
    channelId: string,
    from: string | null,
    to: string,
    reason: string,
    at: number,
  ): Promise<void> {
    if (to !== from) await this.deps.select(this.deps.group, to);
    this.heldSince = at;
    this.lastDegradedEvacAttempt = Number.NEGATIVE_INFINITY;
    this.record({ at, channelId, from, to, reason });
  }

  // `fixed` is the group's manually-pinned member reported by mihomo (the
  // /proxies `fixed` field), or null when the group is racing freely. It only
  // matters to the speed policy — an accidental pin left over from a previous
  // manual/sticky session would otherwise silently freeze the latency race.
  async tick(view: NodeView, fixed: string | null = null): Promise<void> {
    const channel = this.deps.readChannel();
    const policy = channel.policy;
    if (policy.kind === "speed") {
      await this.tickSpeed(view, channel.id, fixed); // Task 4
      return;
    }
    // Active policies (sticky/manual) health-check on the channel's own cadence,
    // not every poll — throttle to intervalSec (1 s slack for poll jitter).
    const { url, intervalSec } = policyProbe(policy);
    const t = this.deps.now();
    const due = t - this.lastCheck >= intervalSec * 1000 - 1000;
    if (policy.kind === "optimal") {
      if (due) this.lastCheck = t;
      await this.tickOptimal(view, channel.id, policy, t, due);
      return;
    }
    // Sticky channels also evacuate immediately when the pinned node trips
    // runtime circuit-breaker cooldown (521/502/timeout burst), without waiting
    // for the full health-check interval — throttled to once per interval if no
    // healthy alternative exists so we never probe-storm the fleet every 5s.
    const stickyDegraded =
      policy.kind === "sticky" && Boolean(view.autoNow && this.isRuntimeDegraded(view.autoNow));
    const degradedEvacDue =
      stickyDegraded && t - this.lastDegradedEvacAttempt >= intervalSec * 1000 - 1000;
    if (!due && !degradedEvacDue) return;
    if (due) this.lastCheck = t;
    if (policy.kind === "manual") {
      await this.tickManual(view, channel.id, policy, url, t); // Task 4
      return;
    }
    if (stickyDegraded) this.lastDegradedEvacAttempt = t;
    await this.tickSticky(view, channel.id, policy, url, t, stickyDegraded, due);
  }

  // Active + statistics-driven: rank candidates by EWMA "effective latency" (smoothed
  // latency penalized by unreliability) and proactively move to a meaningfully-better node,
  // while a spike/degradation of the active node (or its death) triggers a faster escape.
  // Three switch paths: (1) liveness failover — dead active → flee immediately; (2) slow-
  // but-alive — active up but its RAW latency is far worse than the best for a short streak;
  // (3) proactive — best beats active by a RELATIVE margin on the smoothed score. Latency
  // samples come from the group view (kept fresh by the prober), so this adds no probe
  // traffic of its own. See docs/specs/2026-07-07-optimal-policy-design.md.
  private async tickOptimal(
    view: NodeView,
    channelId: string,
    policy: Extract<ChannelPolicy, { kind: "optimal" }>,
    at: number,
    due: boolean,
  ): Promise<void> {
    const candidates = selectableNames(view);
    if (candidates.length === 0) return;

    const active = view.autoNow;
    const initial = !active || !candidates.includes(active);
    const activeHealth = !initial && active ? (this.deps.runtimeHealthOf?.(active) ?? null) : null;
    const activeDegraded = activeHealth?.degraded === true;
    const activeIsBackup = !initial && Boolean(active && this.isBackupNode(active));
    // Between scoring ticks, a measured timeout OR active runtime degradation
    // warrants abandoning the current selection immediately. On `due` ticks,
    // always update EWMA and allow recovery if an active node stays unmeasured
    // or is sitting on a backup node while primaries are healthy.
    const current = view.all.find((n) => n.name === active);
    const timeout = current?.history.at(-1) === 0;
    if (!initial && !timeout && !activeDegraded && !due) return;

    // Sample once per configured interval, regardless of extra liveness checks.
    const alpha = 1 - 2 ** (-1 / OPTIMAL_EWMA_HALF_LIFE_SAMPLES);
    const itemByName = new Map(view.all.map((n) => [n.name, n]));
    const delayOf = (name: string): number | null => {
      const item = itemByName.get(name);
      return item?.delay != null && item.delay > 0 ? item.delay : null;
    };
    const ewma = (prev: number | undefined, sample: number): number =>
      prev === undefined ? sample : prev + alpha * (sample - prev);

    if (due) {
      const liveSet = new Set(candidates);
      for (const name of this.optimalLatency.keys()) {
        if (!liveSet.has(name)) {
          this.optimalLatency.delete(name);
          this.optimalSuccess.delete(name);
          this.optimalLastSampleTs.delete(name);
        }
      }
      for (const name of candidates) {
        const item = itemByName.get(name);
        const d = delayOf(name);
        if (d === null && item?.history.at(-1) !== 0) continue;
        const latestTs = item?.historyTimestamps?.at(-1);
        if (latestTs !== undefined) {
          if (this.optimalLastSampleTs.get(name) === latestTs) continue;
          this.optimalLastSampleTs.set(name, latestTs);
        }
        this.optimalSuccess.set(name, ewma(this.optimalSuccess.get(name), d != null ? 1 : 0));
        // Only successful measurements move the latency EWMA; a miss ages success only.
        if (d != null) this.optimalLatency.set(name, ewma(this.optimalLatency.get(name), d));
      }
    }

    // If the active node has no recorded delay and did not record a timeout:
    // on the first due tick after a reload, wait one interval for a probe to land;
    // after 2 consecutive unmeasured due ticks with a reachable alternative, treat
    // the active node as down so the channel can never freeze permanently.
    if (!initial && !timeout && current?.delay == null) {
      if (!due) return;
      this.optimalActiveNullTicks += 1;
      if (this.optimalActiveNullTicks < 2) return;
    } else {
      this.optimalActiveNullTicks = 0;
    }

    // Effective latency = smoothed latency inflated by BOTH synthetic probe loss
    // and live runtime dial unreliability (NodeHealthTracker).
    const eff = new Map<string, number>();
    for (const name of candidates) {
      const lat = this.optimalLatency.get(name) ?? delayOf(name);
      const probeSuccess = this.optimalSuccess.get(name) ?? 1;
      const runtimeFactor = this.deps.runtimeHealthOf?.(name)?.factor ?? 1;
      eff.set(
        name,
        lat === null
          ? Number.POSITIVE_INFINITY
          : lat / Math.max(probeSuccess * runtimeFactor, OPTIMAL_SUCCESS_EPSILON),
      );
    }
    const effOf = (name: string): number => eff.get(name) ?? Number.POSITIVE_INFINITY;
    // Round for the decision log; "∞" for a still-unmeasured node.
    const num = (v: number): string => (Number.isFinite(v) ? String(Math.round(v)) : "∞");

    // Require a positive latest result even on initial selection. Prefer healthy
    // primary nodes first, then healthy backup nodes, then cooled-down/degraded
    // nodes only as a last resort when the active node itself is down or degraded.
    for (const [name, until] of this.optimalRetryAfter) {
      if (at >= until) this.optimalRetryAfter.delete(name);
    }
    const reachable = candidates.filter((name) => name !== active && delayOf(name) !== null);
    const isCooledOrDegraded = (name: string) =>
      this.optimalRetryAfter.has(name) || this.isRuntimeDegraded(name);
    const primaryHealthy = reachable.filter(
      (name) => !this.isBackupNode(name) && !isCooledOrDegraded(name),
    );
    const backupHealthy = reachable.filter(
      (name) => this.isBackupNode(name) && !isCooledOrDegraded(name),
    );
    const activeRaw = initial ? null : delayOf(active);
    const activeHealthyPrimary =
      !initial && !activeIsBackup && activeRaw !== null && !activeDegraded;
    // A healthy primary never voluntarily switches to a backup node; backups only
    // enter the pool when no healthy primary alternative exists and active is not
    // a healthy primary.
    let pool: string[];
    if (primaryHealthy.length > 0) {
      pool = primaryHealthy;
    } else if (activeHealthyPrimary) {
      pool = [];
    } else if (backupHealthy.length > 0) {
      pool = backupHealthy;
    } else if (activeRaw === null || activeDegraded) {
      pool = reachable;
    } else {
      pool = [];
    }
    let target: string | null = null;
    for (const name of pool) {
      if (target === null || effOf(name) < effOf(target)) target = name;
    }
    if (initial) {
      if (target)
        await this.apply(
          channelId,
          active,
          target,
          `initial pick: ${target} (${num(effOf(target))} ms eff)`,
          at,
        );
      this.optimalActiveMisses = 0;
      this.optimalSlowTicks = 0;
      return;
    }

    const targetRaw = target === null ? null : delayOf(target);
    const targetEff = target === null ? Number.POSITIVE_INFINITY : effOf(target);
    const activeEff = effOf(active);
    // The proactive margin must see acute degradation too: a node with a good EWMA history
    // but a bad current ping would otherwise keep a low activeEff and block a switch even
    // when every other node is clearly faster right now (e.g. 358 ms raw vs 259 ms best).
    const activeScore = activeRaw != null ? Math.max(activeEff, activeRaw) : activeEff;

    // (0a) Runtime degradation evacuation — real traffic dial errors (521/502/timeout
    // burst) override a green generate_204 ping and evacuate immediately.
    if (activeDegraded && target && !this.isRuntimeDegraded(target)) {
      const kind = activeHealth?.lastErrorKind ? ` ${activeHealth.lastErrorKind}` : "";
      await this.apply(
        channelId,
        active,
        target,
        `optimal: ${active} degraded (${activeHealth?.errors15m ?? 0} err${kind}) → ${target} (${num(targetEff)} ms eff)`,
        at,
      );
      this.optimalActiveMisses = 0;
      this.optimalActiveNullTicks = 0;
      this.optimalSlowTicks = 0;
      return;
    }

    // (0b) Primary recovery — if currently running on a backup node and a healthy
    // primary is reachable, return to primary immediately.
    if (activeIsBackup && target && !this.isBackupNode(target)) {
      await this.apply(
        channelId,
        active,
        target,
        `optimal: primary recovered ${active} → ${target} (${num(targetEff)} ms eff)`,
        at,
      );
      this.optimalActiveMisses = 0;
      this.optimalActiveNullTicks = 0;
      this.optimalSlowTicks = 0;
      return;
    }

    // (1) Liveness failover — a dead active node is abandoned immediately (threshold 1);
    // its smoothed eff would climb too slowly to move it otherwise.
    this.optimalActiveMisses = activeRaw != null ? 0 : this.optimalActiveMisses + 1;
    if (this.optimalActiveMisses >= OPTIMAL_ACTIVE_FAILURE_THRESHOLD && target) {
      await this.apply(
        channelId,
        active,
        target,
        `optimal: ${active} down → ${target} (${num(targetEff)} ms eff)`,
        at,
      );
      if (!due) {
        const activeTs = current?.historyTimestamps?.at(-1);
        if (activeTs !== undefined) this.optimalLastSampleTs.set(active, activeTs);
        this.optimalSuccess.set(active, ewma(this.optimalSuccess.get(active), 0));
      }
      this.optimalRetryAfter.set(active, at + policy.intervalSec * 1000);
      this.optimalActiveMisses = 0;
      this.optimalActiveNullTicks = 0;
      this.optimalSlowTicks = 0;
      return;
    }

    // Off-cadence ticks only handle immediate degradation evacuation (0a) and
    // liveness failover (1) — never advance slow-streak or proactive switches
    // every 5s when all candidates are degraded.
    if (!due) return;

    // (2) Slow-but-alive escape — the active node is up but its RAW current latency is far
    // worse than the best reachable node's RAW latency (a gap the smoothed eff can hide when
    // the active node still has a good history). React after a short streak so a single blip
    // doesn't flap.
    const slow =
      activeRaw != null && targetRaw != null && activeRaw > targetRaw * (1 + OPTIMAL_SLOW_FACTOR);
    this.optimalSlowTicks = slow ? this.optimalSlowTicks + 1 : 0;
    if (this.optimalSlowTicks >= OPTIMAL_SLOW_TICKS && target) {
      await this.apply(
        channelId,
        active,
        target,
        `optimal: ${active} slow (${num(activeRaw ?? Number.POSITIVE_INFINITY)} ms) → ${target} (${num(targetEff)} ms eff)`,
        at,
      );
      this.optimalSlowTicks = 0;
      return;
    }

    // (3) Proactive switch — best reachable beats the active node by a RELATIVE margin on
    // the active score (max of smoothed eff and current raw), so it scales with fleet speed
    // and still reacts when EWMA lags behind a spike.
    if (target && targetEff <= activeScore * (1 - OPTIMAL_SWITCH_MARGIN_PCT)) {
      await this.apply(
        channelId,
        active,
        target,
        `optimal: ${active} → ${target} (${num(targetEff)} vs ${num(activeScore)} ms eff)`,
        at,
      );
      // Parity with the other exit paths — a big spike can satisfy both `slow` (0→1) and
      // this margin on the same tick; clear the streak so it doesn't carry to the new node.
      this.optimalSlowTicks = 0;
    }
  }

  private async tickSticky(
    view: NodeView,
    channelId: string,
    policy: Extract<ChannelPolicy, { kind: "sticky" }>,
    url: string,
    at: number,
    degraded = false,
    due = true,
  ): Promise<void> {
    const candidates = selectableNames(view);
    if (candidates.length === 0) return;
    const active = view.autoNow;

    // No valid pin yet → choose the best node and pin it.
    if (!active || !candidates.includes(active)) {
      const best = await this.pickByCriterion(candidates, url, policy.initialCriterion);
      if (best) await this.apply(channelId, active, best, `initial pick: ${best}`, at);
      this.failures = 0;
      return;
    }

    // Adopt a pre-existing valid pin without switching (start its hold window).
    if (this.heldSince === null) this.heldSince = at;

    // Runtime circuit-breaker evacuation: a node hitting live dial-error bursts
    // (521/502/timeout) switches immediately without waiting for generate_204 failure.
    if (degraded) {
      const health = this.deps.runtimeHealthOf?.(active);
      const others = candidates.filter((c) => c !== active);
      const best = await this.pickByCriterion(others, url, policy.initialCriterion);
      if (best && !this.isRuntimeDegraded(best)) {
        const kind = health?.lastErrorKind ? ` ${health.lastErrorKind}` : "";
        await this.apply(
          channelId,
          active,
          best,
          `${active} degraded (${health?.errors15m ?? 0} err${kind}) → ${best}`,
          at,
        );
        this.failures = 0;
        return;
      }
      // If we ran off-cadence solely to evacuate and no healthy alternative exists,
      // stop here without advancing the periodic failure counter or max-hold timer.
      if (!due) return;
    }

    // Primary recovery: when pinned on a backup node, return to a healthy primary
    // as soon as one passes its probe.
    if (this.isBackupNode(active)) {
      const healthyPrimaries = candidates.filter(
        (c) => !this.isBackupNode(c) && !this.isRuntimeDegraded(c),
      );
      if (healthyPrimaries.length > 0) {
        const bestPrimary = await this.pickByCriterion(
          healthyPrimaries,
          url,
          policy.initialCriterion,
        );
        if (bestPrimary) {
          const d = await this.deps.probe(bestPrimary, url);
          if (d != null && d > 0) {
            await this.apply(
              channelId,
              active,
              bestPrimary,
              `primary recovered: ${active} → ${bestPrimary}`,
              at,
            );
            this.failures = 0;
            return;
          }
        }
      }
    }

    // Forced refresh after max-hold, even while healthy.
    if (policy.maxHoldHours != null && at - this.heldSince >= policy.maxHoldHours * 3_600_000) {
      const best = await this.pickByCriterion(candidates, url, policy.initialCriterion);
      if (best && best !== active) {
        await this.apply(channelId, active, best, `max-hold ${policy.maxHoldHours}h reached`, at);
        this.failures = 0;
        return;
      }
      this.heldSince = at; // same node stayed best — reset the window, keep holding
    }

    // Health-check the pinned node; count consecutive failures.
    const d = await this.deps.probe(active, url);
    if (d == null || d <= 0) this.failures++;
    else this.failures = 0;

    if (this.failures >= policy.failureThreshold) {
      const others = candidates.filter((c) => c !== active);
      const best = (await this.pickByCriterion(others, url, policy.initialCriterion)) ?? active;
      await this.apply(channelId, active, best, `${active} failed ×${this.failures}`, at);
      this.failures = 0;
    }
  }

  // Passive: mihomo's url-test owns the switch; we only record WHY it moved.
  // The one active step: a speed channel must never stay pinned. Selecting a node
  // on a url-test group (as the manual/sticky policies do via select()) "fixes" it
  // in mihomo — it stops racing by latency until the pin is cleared or dies. So if
  // this group carries a leftover fixed pin (e.g. the channel was on `manual` and
  // then switched to `speed`), clear it here so the latency race resumes. Only
  // records once the clear actually succeeds (the registry swallows a throw), so a
  // transient mihomo error just retries next tick instead of spamming the log.
  private async tickSpeed(view: NodeView, channelId: string, fixed: string | null): Promise<void> {
    if (fixed) {
      // De-dupe: only clear + log the FIRST time we see a given pin. A throw from
      // clearFixed (swallowed upstream) leaves lastClearedFixed untouched → retried
      // next tick; a persistent pin that survives a successful DELETE is not re-logged.
      if (fixed !== this.lastClearedFixed) {
        await this.deps.clearFixed(this.deps.group);
        this.lastClearedFixed = fixed;
        this.record({
          at: this.deps.now(),
          channelId,
          from: fixed,
          to: fixed,
          reason: `unpinned ${fixed}; resuming latency race`,
        });
      }
      // Still pinned this tick → no meaningful latency-race delta to record below.
      return;
    }
    // Racing freely again: allow a future new pin to be handled.
    this.lastClearedFixed = null;
    const active = view.autoNow;
    if (this.lastSpeedNow && active && active !== this.lastSpeedNow) {
      const to = view.all.find((n) => n.name === active);
      const from = view.all.find((n) => n.name === this.lastSpeedNow);
      const delta =
        to?.delay != null && from?.delay != null ? ` (${to.delay} vs ${from.delay} ms)` : "";
      const at = this.deps.now();
      this.record({
        at,
        channelId,
        from: this.lastSpeedNow,
        to: active,
        reason: `faster: ${this.lastSpeedNow} → ${active}${delta}`,
      });
    }
    if (active) this.lastSpeedNow = active;
  }

  // Active: keep AUTO pinned to the chosen node; optionally fall back if it's down.
  private async tickManual(
    view: NodeView,
    channelId: string,
    policy: Extract<ChannelPolicy, { kind: "manual" }>,
    url: string,
    at: number,
  ): Promise<void> {
    const active = view.autoNow;
    const pin = policy.pinnedNode;
    const candidates = selectableNames(view);
    if (policy.onFailure === "fallback") {
      const d = await this.deps.probe(pin, url);
      if (d == null || d <= 0) {
        // Already running on a healthy non-degraded fallback node — keep it without
        // re-probing the entire fleet every cycle.
        if (
          active &&
          active !== pin &&
          candidates.includes(active) &&
          !this.isRuntimeDegraded(active)
        ) {
          const activeDelay = await this.deps.probe(active, url);
          if (activeDelay != null && activeDelay > 0) return;
        }
        const others = candidates.filter((c) => c !== pin);
        const best = await this.pickByCriterion(others, url, "fastest");
        if (best) {
          // apply() always records the fallback reason; it only re-issues the
          // mihomo select when `best` differs from the currently active node.
          await this.apply(channelId, active, best, `${pin} down; fell back to ${best}`, at);
          return;
        }
      }
    }
    if (active !== pin) await this.apply(channelId, active, pin, `pinned ${pin}`, at);
  }
}
