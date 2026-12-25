import {
  DEFAULT_PROBE_TIMEOUT_MS,
  type NodeProbeError,
  type NodeView,
  PSEUDO_NODE_SET,
} from "@submerge/shared";
import { MihomoDelayError, type ProxiesResponse } from "../clients/mihomo.js";

export interface ExtraProbeTarget {
  url: string;
  intervalSec: number;
  nodes: string[];
}

export interface ProberDeps {
  // getDelay(name, url) — the result is ignored here; mihomo records it into
  // the node's history, which the normal view/SSE path already surfaces.
  probe: (name: string, url: string) => Promise<unknown>;
  // Optional group probe (GET /group/{group}/delay): when a collapsed subgroup's
  // active member fails, probing the group forces mihomo to test all members and
  // switch `now` to a healthy backup immediately.
  probeGroup?: (group: string, url: string) => Promise<unknown>;
  // The single user knob: «Интервал проверки» (+ its test URL) from the policy.
  getProbeConfig: () => { url: string; intervalSec: number };
  // Optional non-default channel probe targets so non-default `optimal` channels
  // using distinct test URLs also receive fresh measurements on their own URL.
  getExtraTargets?: () => ExtraProbeTarget[];
  pulseMs: number; // internal pulse length (how often tick() runs)
  concurrency?: number; // hard cap on parallel probes per tick (default 48)
  now?: () => number;
}

// Gap-filling measurement loop (spec §4.1): keeps every real node's latency
// measurement fresher than «Интервал проверки». Only probes nodes WITHOUT a
// fresh measurement — under the speed policy mihomo's url-test keeps most
// nodes fresh and the prober fills the gaps (post-reload, select-policy nodes).
// A vanished name is forgotten only after a sustained absence: a mihomo reload
// can briefly return a partial /proxies snapshot, and pruning memory on that
// transient blip wiped exactly the values the last-known overlay exists to keep.
const MEMORY_GRACE_MS = 10 * 60_000;
const PRIORITY_RESERVED_SLOTS = 2;

function classifyProbeError(err: unknown, elapsedMs: number): NodeProbeError {
  if (err instanceof MihomoDelayError) {
    // Fast HTTP 503 (<75% of timeout) is a protocol/TLS/REALITY/TCP reject,
    // not a network blackhole timeout.
    const fastReject = err.status === 503 && err.elapsedMs < DEFAULT_PROBE_TIMEOUT_MS * 0.75;
    return {
      kind: fastReject ? "error" : "timeout",
      elapsedMs: err.elapsedMs,
      ...(err.status ? { status: err.status } : {}),
      ...(err.detail ? { detail: err.detail } : {}),
    };
  }
  const fastError = elapsedMs < DEFAULT_PROBE_TIMEOUT_MS * 0.75;
  return {
    kind: fastError ? "error" : "timeout",
    elapsedMs,
    ...(err instanceof Error && err.message ? { detail: err.message } : {}),
  };
}

export class Prober {
  private names: string[] = []; // rotation order
  private probeUrl?: string;
  private cursor = 0;
  private lastSeen = new Map<string, number>(); // latest measurement time ON THE PROBER'S URL
  private lastDelay = new Map<string, number>(); // …and its value (survives reloads).
  private lastError = new Map<string, NodeProbeError>(); // latest classified failure per node
  private lastAttempt = new Map<string, number>(); // our latest probe attempt
  private lastInView = new Map<string, number>(); // when the name last appeared in a snapshot
  private leafToGroup = new Map<string, string>(); // active leaf name → collapsed group name
  private groupNames = new Set<string>(); // live collapsed subgroup names from PROXY
  private extraLastSeen = new Map<string, number>(); // `${url}\0${name}` → seen ms
  private extraLastAttempt = new Map<string, number>(); // `${url}\0${name}` → tried ms
  private inFlight = 0; // active probes across overlapping ticks (shared mihomo budget)

  constructor(private readonly deps: ProberDeps) {}

  isCollapsedGroup(name: string): boolean {
    return this.groupNames.has(name);
  }

  recordManualProbe(
    name: string,
    result: { delay: number; error?: unknown; elapsedMs?: number },
  ): void {
    const now = (this.deps.now ?? Date.now)();
    this.lastAttempt.set(name, now);
    if (result.delay > 0) {
      this.lastSeen.set(name, now);
      this.lastDelay.set(name, result.delay);
      this.lastError.delete(name);
      return;
    }
    this.lastDelay.set(name, 0);
    if (result.error !== undefined) {
      this.lastError.set(name, classifyProbeError(result.error, result.elapsedMs ?? 0));
    } else {
      this.lastError.delete(name);
    }
  }

  private useUrl(url: string): void {
    if (this.probeUrl === url) return;
    this.probeUrl = url;
    this.lastSeen.clear();
    this.lastDelay.clear();
    this.lastError.clear();
    this.lastAttempt.clear();
  }

  // Digest a /proxies snapshot: refresh the node set (rotation keeps its order,
  // new names append, vanished names drop) and each node's latest-measured time.
  observe(resp: ProxiesResponse): void {
    const now = (this.deps.now ?? Date.now)();
    const { url } = this.deps.getProbeConfig();
    this.useUrl(url);
    const current = (resp.proxies.PROXY?.all ?? []).filter((n) => !PSEUDO_NODE_SET.has(n));
    const currentSet = new Set(current);
    const allTrackedLeaves = new Set<string>();
    this.leafToGroup.clear();
    this.groupNames.clear();
    for (const name of current) {
      const group = resp.proxies[name];
      if (group?.all && !PSEUDO_NODE_SET.has(name)) {
        this.groupNames.add(name);
        currentSet.delete(name);
        for (const member of group.all) {
          if (!PSEUDO_NODE_SET.has(member)) allTrackedLeaves.add(member);
        }
        if (group.now && group.all.includes(group.now) && !PSEUDO_NODE_SET.has(group.now)) {
          currentSet.add(group.now);
          this.leafToGroup.set(group.now, name);
        }
      } else {
        allTrackedLeaves.add(name);
      }
    }
    this.names = this.names.filter((n) => currentSet.has(n));
    for (const n of currentSet) if (!this.names.includes(n)) this.names.push(n);
    if (this.cursor >= this.names.length) this.cursor = 0;
    for (const n of allTrackedLeaves) this.lastInView.set(n, now);
    for (const [k, seenAt] of [...this.lastInView]) {
      if (!allTrackedLeaves.has(k) && now - seenAt > MEMORY_GRACE_MS) {
        this.lastInView.delete(k);
        this.lastSeen.delete(k);
        this.lastDelay.delete(k);
        this.lastError.delete(k);
        this.lastAttempt.delete(k);
      }
    }
    for (const n of allTrackedLeaves) {
      const last = resp.proxies[n]?.extra?.[url]?.history.at(-1);
      if (!last) continue; // no measurement on OUR url yet (fresh/reloaded) — keep memory
      const ms = Date.parse(last.time);
      if (!Number.isFinite(ms)) continue;
      this.lastSeen.set(n, ms);
      const attempted = this.lastAttempt.get(n) ?? Number.NEGATIVE_INFINITY;
      if (last.delay > 0) {
        if (ms >= attempted) {
          this.lastDelay.set(n, last.delay);
          this.lastError.delete(n);
        }
      } else {
        this.lastDelay.set(n, last.delay);
      }
    }

    // Track freshness on any non-default channel testUrls as well, pruning removed targets.
    const extraTargets = this.deps.getExtraTargets?.() ?? [];
    const activeExtraKeys = new Set<string>();
    for (const target of extraTargets) {
      if (target.url === url) continue;
      for (const n of target.nodes) {
        const proxy = resp.proxies[n];
        const leaf = proxy?.all && proxy.now && proxy.all.includes(proxy.now) ? proxy.now : n;
        const key = `${target.url}\0${leaf}`;
        activeExtraKeys.add(key);
        const last = resp.proxies[leaf]?.extra?.[target.url]?.history.at(-1);
        if (!last) continue;
        const ms = Date.parse(last.time);
        if (Number.isFinite(ms)) this.extraLastSeen.set(key, ms);
      }
    }
    for (const key of [...this.extraLastSeen.keys()]) {
      if (!activeExtraKeys.has(key)) this.extraLastSeen.delete(key);
    }
    for (const key of [...this.extraLastAttempt.keys()]) {
      if (!activeExtraKeys.has(key)) this.extraLastAttempt.delete(key);
    }
  }

  // Fill carried-over last-known measurements after a reload (including collapsed
  // subgroups and their members) AND overlay classified probe errors onto failed
  // nodes so the UI can distinguish fast 503 handshake rejects from true timeouts.
  fillLastKnown(view: NodeView): NodeView {
    return {
      ...view,
      all: view.all.map((n) => {
        if (n.excluded) return n;
        if (n.members && n.members.length > 0) {
          let activeDelay: number | null = n.delay;
          let activeError: NodeProbeError | undefined;
          const members = n.members.map((m) => {
            const filledDelay =
              m.delay === null && m.history.length === 0
                ? (this.lastDelay.get(m.name) ?? null)
                : m.delay;
            const err =
              filledDelay === null || filledDelay <= 0 ? this.lastError.get(m.name) : undefined;
            if (m.active) {
              if (activeDelay === null && filledDelay !== null) activeDelay = filledDelay;
              activeError = err;
            }
            return {
              ...m,
              delay: filledDelay,
              ...(err ? { lastError: err } : {}),
            };
          });
          return {
            ...n,
            delay: activeDelay,
            members,
            ...(activeError && (activeDelay === null || activeDelay <= 0)
              ? { lastError: activeError }
              : {}),
          };
        }
        const filledDelay =
          n.delay === null && n.history.length === 0
            ? (this.lastDelay.get(n.name) ?? null)
            : n.delay;
        const err =
          filledDelay === null || filledDelay <= 0 ? this.lastError.get(n.name) : undefined;
        if (filledDelay === n.delay && !err) return n;
        return {
          ...n,
          delay: filledDelay,
          ...(err ? { lastError: err } : {}),
        };
      }),
    };
  }

  // Probe the next rolling batch of stale nodes. Reserves dedicated slots for
  // `priority` (the active node) so dead-fleet sweeps can never starve active
  // liveness monitoring, and triggers group-level probing when a collapsed
  // subgroup's active member fails.
  async tick(priority?: string): Promise<void> {
    if (this.names.length === 0) return;
    const { url, intervalSec } = this.deps.getProbeConfig();
    const now = (this.deps.now ?? Date.now)();
    this.useUrl(url);
    const staleMs = intervalSec * 1000;
    const isStale = (n: string) => {
      const seen = this.lastSeen.get(n) ?? Number.NEGATIVE_INFINITY;
      const tried = this.lastAttempt.get(n) ?? Number.NEGATIVE_INFINITY;
      if (
        seen >= tried &&
        Number.isFinite(tried) &&
        seen <= tried + DEFAULT_PROBE_TIMEOUT_MS &&
        this.lastDelay.get(n)
      ) {
        return tried <= now - staleMs + Math.min(500, this.deps.pulseMs / 10);
      }
      if (seen <= tried + DEFAULT_PROBE_TIMEOUT_MS) return tried <= now - staleMs;
      return Math.max(seen, tried) <= now - staleMs;
    };

    const maxConcurrency = this.deps.concurrency ?? 48;
    const picked: string[] = [];
    const priorityStale = Boolean(priority && this.names.includes(priority) && isStale(priority));
    if (priorityStale && priority && this.inFlight < maxConcurrency + PRIORITY_RESERVED_SLOTS) {
      picked.push(priority);
    }

    const budget = maxConcurrency - this.inFlight;
    let lastOffset = -1;
    if (budget > 0) {
      const batch = Math.min(
        budget,
        Math.max(1, Math.ceil((this.names.length * this.deps.pulseMs) / staleMs)),
      );
      for (let step = 0; step < this.names.length && picked.length < batch; step++) {
        const idx = (this.cursor + step) % this.names.length;
        const name = this.names[idx] as string;
        if (name !== priority && isStale(name)) {
          picked.push(name);
          lastOffset = step;
        }
      }
    }

    // Collect stale non-default channel probes using remaining budget.
    const extraPicks: Array<{ name: string; url: string; key: string }> = [];
    const extraBudget = Math.max(0, maxConcurrency - this.inFlight - picked.length);
    if (extraBudget > 0) {
      const seenKeys = new Set<string>();
      for (const target of this.deps.getExtraTargets?.() ?? []) {
        if (target.url === url) continue;
        const tStaleMs = target.intervalSec * 1000;
        for (const nodeName of target.nodes) {
          if (extraPicks.length >= extraBudget) break;
          const key = `${target.url}\0${nodeName}`;
          if (seenKeys.has(key)) continue;
          seenKeys.add(key);
          const seen = this.extraLastSeen.get(key) ?? Number.NEGATIVE_INFINITY;
          const tried = this.extraLastAttempt.get(key) ?? Number.NEGATIVE_INFINITY;
          if (Math.max(seen, tried) <= now - tStaleMs) {
            extraPicks.push({ name: nodeName, url: target.url, key });
          }
        }
      }
    }

    if (picked.length === 0 && extraPicks.length === 0) return;
    if (lastOffset >= 0) this.cursor = (this.cursor + lastOffset + 1) % this.names.length;
    for (const n of picked) this.lastAttempt.set(n, now);
    for (const e of extraPicks) this.extraLastAttempt.set(e.key, now);
    this.inFlight += picked.length + extraPicks.length;

    const tasks: Promise<unknown>[] = [
      ...picked.map((n) => {
        const startedAt = (this.deps.now ?? Date.now)();
        let task: Promise<unknown>;
        try {
          task = Promise.resolve(this.deps.probe(n, url));
        } catch (err) {
          task = Promise.reject(err);
        }
        return task
          .then(() => {
            this.lastError.delete(n);
          })
          .catch((err) => {
            const elapsed = Math.max(0, (this.deps.now ?? Date.now)() - startedAt);
            this.lastDelay.set(n, 0);
            this.lastError.set(n, classifyProbeError(err, elapsed));
            const groupName = this.leafToGroup.get(n);
            if (groupName && this.deps.probeGroup) {
              return Promise.resolve(this.deps.probeGroup(groupName, url)).catch(() => undefined);
            }
            return undefined;
          })
          .finally(() => {
            this.inFlight -= 1;
          });
      }),
      ...extraPicks.map((e) => {
        let task: Promise<unknown>;
        try {
          task = Promise.resolve(this.deps.probe(e.name, e.url));
        } catch (err) {
          task = Promise.reject(err);
        }
        return task.finally(() => {
          this.inFlight -= 1;
        });
      }),
    ];
    await Promise.allSettled(tasks);
  }
}
