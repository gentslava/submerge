import { DEFAULT_PROBE_TIMEOUT_MS, type NodeView, PSEUDO_NODE_SET } from "@submerge/shared";
import type { ProxiesResponse } from "../clients/mihomo.js";

export interface ProberDeps {
  // getDelay(name, url) — the result is ignored here; mihomo records it into
  // the node's history, which the normal view/SSE path already surfaces.
  probe: (name: string, url: string) => Promise<unknown>;
  // The single user knob: «Интервал проверки» (+ its test URL) from the policy.
  getProbeConfig: () => { url: string; intervalSec: number };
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

export class Prober {
  private names: string[] = []; // rotation order
  private probeUrl?: string;
  private cursor = 0;
  private lastSeen = new Map<string, number>(); // latest measurement time ON THE PROBER'S URL
  private lastDelay = new Map<string, number>(); // …and its value (survives reloads). Per-URL:
  // a node measured only on ANOTHER channel's URL isn't remembered here, so after a reload it
  // reads «— ms» until re-probed on the active URL (intended — don't paint a foreign-URL latency).
  private lastAttempt = new Map<string, number>(); // our latest probe attempt
  private lastInView = new Map<string, number>(); // when the name last appeared in a snapshot
  private inFlight = 0; // active probes across overlapping ticks (shared mihomo budget)

  constructor(private readonly deps: ProberDeps) {}

  private useUrl(url: string): void {
    if (this.probeUrl === url) return;
    this.probeUrl = url;
    this.lastSeen.clear();
    this.lastDelay.clear();
    this.lastAttempt.clear();
  }

  // Digest a /proxies snapshot: refresh the node set (rotation keeps its order,
  // new names append, vanished names drop) and each node's latest-measured time.
  observe(resp: ProxiesResponse): void {
    const now = (this.deps.now ?? Date.now)();
    // Freshness is tracked PER the URL the prober measures on. A node kept fresh by
    // ANOTHER channel's url-test (a different URL) — or by mihomo's shared last-probe —
    // must NOT count as fresh here, otherwise the prober skips it and the active policy's
    // URL never gets a measurement (so optimal/sticky can't judge that node). Read the
    // per-URL series directly (no fallback to the shared history, unlike historyForUrl).
    const { url } = this.deps.getProbeConfig();
    this.useUrl(url);
    const current = (resp.proxies.PROXY?.all ?? []).filter((n) => !PSEUDO_NODE_SET.has(n));
    const currentSet = new Set(current);
    for (const name of current) {
      const group = resp.proxies[name];
      if (group?.now && group.all?.includes(group.now) && !PSEUDO_NODE_SET.has(group.now)) {
        currentSet.delete(name);
        currentSet.add(group.now);
      }
    }
    // Rotation follows the snapshot instantly (self-heals on the next observe);
    // measurement memory is pruned lazily below, with the grace period.
    this.names = this.names.filter((n) => currentSet.has(n));
    for (const n of currentSet) if (!this.names.includes(n)) this.names.push(n);
    if (this.cursor >= this.names.length) this.cursor = 0;
    for (const n of currentSet) this.lastInView.set(n, now);
    for (const [k, seenAt] of [...this.lastInView]) {
      if (!currentSet.has(k) && now - seenAt > MEMORY_GRACE_MS) {
        this.lastInView.delete(k);
        this.lastSeen.delete(k);
        this.lastDelay.delete(k);
        this.lastAttempt.delete(k);
      }
    }
    for (const n of currentSet) {
      const last = resp.proxies[n]?.extra?.[url]?.history.at(-1);
      if (!last) continue; // no measurement on OUR url yet (fresh/reloaded) — keep memory
      const ms = Date.parse(last.time);
      if (!Number.isFinite(ms)) continue; // unparseable timestamp — don't record either field
      this.lastSeen.set(n, ms);
      this.lastDelay.set(n, last.delay);
    }
  }

  // A mihomo reload wipes the engine's delay history, which used to blank every
  // node to «— ms» after any settings change. The panel remembers the last real
  // measurement itself: fill it into nodes the engine has no record for. Only
  // truly never-measured nodes stay null; fresh engine data always wins, and the
  // rolling sweep replaces these carried-over values within one check interval.
  fillLastKnown(view: NodeView): NodeView {
    return {
      ...view,
      all: view.all.map((n) => {
        // Excluded nodes are out of the engine — never paint a stale last-known delay
        // onto them (they must read idle «— ms», matching the `excluded` flag).
        if (n.excluded || n.delay !== null || n.history.length > 0) return n;
        const known = this.lastDelay.get(n.name);
        return known === undefined ? n : { ...n, delay: known };
      }),
    };
  }

  // Probe the next rolling batch of stale nodes. Batch size spreads a full
  // sweep across the check interval: ceil(total × pulse / interval), min 1,
  // capped by `concurrency` so a tiny interval can't burst 90 parallel probes.
  async tick(priority?: string): Promise<void> {
    if (this.names.length === 0) return;
    const { url, intervalSec } = this.deps.getProbeConfig();
    const now = (this.deps.now ?? Date.now)();
    this.useUrl(url);
    const staleMs = intervalSec * 1000;
    const isStale = (n: string) => {
      const seen = this.lastSeen.get(n) ?? Number.NEGATIVE_INFINITY;
      const tried = this.lastAttempt.get(n) ?? Number.NEGATIVE_INFINITY;
      // Count our own completed probes start-to-start across the fleet
      // so a 300 ms response doesn't cost another entire five-second pulse.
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
    // Dynamic term = nodes-per-pulse needed to sweep the whole fleet within staleMs;
    // capped by a safety ceiling so a very large fleet can't burst hundreds of parallel
    // probes at mihomo. The default ceiling (48) is high enough that typical fleets
    // (dozens–~100 nodes) are fully covered every interval — the old cap of 10 throttled
    // even ~40 nodes to a ~2× slower sweep. Huge fleets degrade gracefully (sweep slower
    // than the interval) rather than flooding the engine.
    const budget = (this.deps.concurrency ?? 48) - this.inFlight;
    if (budget <= 0) return;
    const batch = Math.min(
      budget,
      Math.max(1, Math.ceil((this.names.length * this.deps.pulseMs) / staleMs)),
    );
    const picked: string[] = [];
    if (priority && this.names.includes(priority) && isStale(priority)) picked.push(priority);
    let lastOffset = -1;
    for (let step = 0; step < this.names.length && picked.length < batch; step++) {
      const idx = (this.cursor + step) % this.names.length;
      const name = this.names[idx] as string;
      if (name !== priority && isStale(name)) {
        picked.push(name);
        lastOffset = step;
      }
    }
    if (picked.length === 0) return;
    this.cursor = (this.cursor + lastOffset + 1) % this.names.length;
    // lastAttempt guards against hot-looping on dead nodes: a failed probe may
    // record nothing in mihomo, so without it the node would be re-probed every
    // pulse forever.
    for (const n of picked) this.lastAttempt.set(n, now);
    this.inFlight += picked.length;
    await Promise.allSettled(
      picked.map((n) => {
        let task: Promise<unknown>;
        try {
          task = Promise.resolve(this.deps.probe(n, url));
        } catch (err) {
          task = Promise.reject(err);
        }
        return task.finally(() => {
          this.inFlight -= 1;
        });
      }),
    );
  }
}
