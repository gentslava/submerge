import {
  type NodeRuntimeHealth,
  type NodeView,
  type Proxy as ProxyConfig,
  PSEUDO_NODE_SET,
} from "@submerge/shared";
import type { MihomoLogFrame, ProxiesResponse } from "../../clients/mihomo.js";
import { groupProxies } from "./config.js";

const RUNTIME_WINDOW_MS = 15 * 60_000;
const RUNTIME_BURST_MS = 60_000;
const BURST_ERROR_THRESHOLD = 3;
const RATIO_MIN_ATTEMPTS = 10;
const RATIO_MIN_ERRORS = 3;
const RATIO_ERROR_THRESHOLD = 0.15;
const COOLDOWN_STEPS_MS = [5 * 60_000, 15 * 60_000, 30 * 60_000] as const;
const STRIKE_RESET_CLEAN_MS = 30 * 60_000;
const MAX_EVENTS_PER_NODE = 400;

// Mihomo routing info log: `[TCP] 172.19.96.1:51800 --> host:443 match ... using PROXY[AUTO][🇳🇱 Амстердам ⚡]`
// or `using ch-ch5[🇳🇱 Амстердам ⚡]` or `using PROXY[AUTO][AUTO-primary][🇳🇱 Амстердам ⚡]`
const ROUTED_USING_RE = /^\[(?:TCP|UDP)\]\s+.+?\s+using\s+([^[\s]+)\[(.+)\]\s*$/u;
// Mihomo dial error warning: `[TCP] dial ch-ch5 (match ...) 172.19.96.1:55324 --> host:443 error: nl.drive-dk.com:443 connect error: ...`
// Match clause is optional and may contain nested parentheses (e.g. `AND((...))`).
const DIAL_ERROR_RE = /^\[(?:TCP|UDP)\]\s+dial\s+([^\s(]+)(?:\s+\(.+?\))?\s+.+?\berror:\s*(.+)$/su;
// Upstream server:port inside mihomo dial errors (e.g. `nl.drive-dk.com:443 connect error:` or `dial tcp 104.21.82.149:443:` or `[2001:db8::1]:443`).
const ERROR_ENDPOINT_RE =
  /(?:^|[\s:])([a-z0-9.-]+\.[a-z]{2,}|(?:\d{1,3}\.){3}\d{1,3}|\[[0-9a-f:]+\]):(\d{1,5})\b/giu;
const INTERNAL_TIER_GROUP_RE = /^(?:AUTO|ch-[^:]+)-(?:primary|backup)$/u;

function normalizeHost(host: string): string {
  return host.replace(/^\[|\]$/g, "").toLowerCase();
}

export interface RuntimeHealthScore {
  errors15m: number;
  successes15m: number;
  errorRate: number;
  /** Multiplicative health factor in [0.05, 1.0]; lower inflates effective latency. */
  factor: number;
  /** True while the node is in active runtime circuit-breaker cooldown. */
  degraded: boolean;
  cooldownUntil: number;
  lastErrorKind?: string;
}

interface NodeCounters {
  successes: number[];
  failures: Array<{ at: number; kind: string }>;
  lastErrorKind?: string;
  lastFailureAt: number;
  cooldownUntil: number;
  strikes: number;
}

export function classifyDialError(errorText: string): string {
  const lower = errorText.toLowerCase();
  // Strip `:port` suffixes so port numbers (e.g. `:521`, `:502`) are never misread as HTTP status codes.
  const withoutPorts = lower.replace(/:\d{1,5}\b/g, "");
  if (/\b521\b/.test(withoutPorts)) return "http-521";
  if (/\b502\b/.test(withoutPorts)) return "http-502";
  if (/\b503\b/.test(withoutPorts)) return "http-503";
  if (/\b504\b/.test(withoutPorts)) return "http-504";
  if (/\b52\d\b/.test(withoutPorts)) return "cf-52x";
  if (lower.includes("context deadline exceeded") || lower.includes("deadline exceeded"))
    return "deadline";
  if (lower.includes("i/o timeout") || lower.includes("timeout")) return "timeout";
  if (lower.includes("connection refused") || lower.includes("reset by peer")) return "connect";
  if (lower.includes("tls") || lower.includes("reality") || lower.includes("handshake"))
    return "tls";
  return "dial-error";
}

function isTrackableNode(name: string): boolean {
  return (
    name.length > 0 &&
    !PSEUDO_NODE_SET.has(name) &&
    !INTERNAL_TIER_GROUP_RE.test(name) &&
    (!name.startsWith("ch-") || name.includes("::"))
  );
}

function pruneTimestamps(list: number[], cutoff: number): void {
  let drop = 0;
  while (drop < list.length && (list[drop] as number) < cutoff) drop++;
  if (drop > 0) list.splice(0, drop);
  if (list.length > MAX_EVENTS_PER_NODE) list.splice(0, list.length - MAX_EVENTS_PER_NODE);
}

function pruneFailures(list: Array<{ at: number; kind: string }>, cutoff: number): void {
  let drop = 0;
  while (drop < list.length && (list[drop]?.at ?? 0) < cutoff) drop++;
  if (drop > 0) list.splice(0, drop);
  if (list.length > MAX_EVENTS_PER_NODE) list.splice(0, list.length - MAX_EVENTS_PER_NODE);
}

/**
 * Tracks real-time per-node connection successes and dial errors from Mihomo's
 * `/logs` stream (`LogHub`). Feeds runtime reliability penalties and circuit-breaker
 * cooldowns into `ChannelController` so nodes that pass synthetic `generate_204`
 * probes while failing real traffic (e.g. Cloudflare 521/502/SYN-loss) are
 * automatically evacuated and demoted.
 */
export class NodeHealthTracker {
  private readonly nodes = new Map<string, NodeCounters>();
  private readonly groupNow = new Map<string, string>();
  private readonly leafToSubgroups = new Map<string, Set<string>>();
  private readonly endpointToNodes = new Map<string, Set<string>>();

  constructor(private readonly now: () => number = Date.now) {}

  /**
   * Refresh live group→now pointers and proxy server:port mappings from the latest
   * `/proxies` snapshot + DB proxy configs so dial warnings can be attributed accurately.
   */
  updateTopology(raw: ProxiesResponse, dbProxies: readonly ProxyConfig[] = []): void {
    this.groupNow.clear();
    this.leafToSubgroups.clear();
    this.endpointToNodes.clear();

    for (const [name, info] of Object.entries(raw.proxies)) {
      if (info.now) this.groupNow.set(name, info.now);
      if (info.all && isTrackableNode(name)) {
        for (const member of info.all) {
          if (!isTrackableNode(member)) continue;
          let parents = this.leafToSubgroups.get(member);
          if (!parents) {
            parents = new Set();
            this.leafToSubgroups.set(member, parents);
          }
          parents.add(name);
        }
      }
    }

    const addEndpoint = (proxy: ProxyConfig, nodeName: string) => {
      if (!proxy.server || !proxy.port) return;
      const key = `${normalizeHost(proxy.server)}:${proxy.port}`;
      let names = this.endpointToNodes.get(key);
      if (!names) {
        names = new Set();
        this.endpointToNodes.set(key, names);
      }
      names.add(nodeName);
    };

    for (const entry of groupProxies([...dbProxies])) {
      if (entry.kind === "single") {
        addEndpoint(entry.proxy, entry.proxy.name);
      } else {
        for (let i = 0; i < entry.members.length; i++) {
          const member = entry.members[i] as ProxyConfig;
          addEndpoint(member, `${entry.base} #${i + 1}`);
          addEndpoint(member, entry.base);
        }
      }
    }

    // Sweep stale counters for removed/renamed nodes so `this.nodes` stays bounded.
    const now = this.now();
    const cutoff = now - RUNTIME_WINDOW_MS;
    for (const [name, entry] of this.nodes) {
      if (Object.hasOwn(raw.proxies, name)) continue;
      pruneTimestamps(entry.successes, cutoff);
      pruneFailures(entry.failures, cutoff);
      if (
        entry.successes.length === 0 &&
        entry.failures.length === 0 &&
        now >= entry.cooldownUntil &&
        (entry.lastFailureAt === 0 || now - entry.lastFailureAt >= STRIKE_RESET_CLEAN_MS)
      ) {
        this.nodes.delete(name);
      }
    }
  }

  /** Ingest a single Mihomo log frame from `LogHub.onMihomoFrame`. */
  observeLogFrame(frame: MihomoLogFrame, observedAt: number = this.now()): void {
    if (!Number.isFinite(observedAt)) return;

    if (frame.level === "info") {
      const routed = ROUTED_USING_RE.exec(frame.message);
      if (!routed?.[2]) return;
      // Multi-hop chains look like `using PROXY[AUTO][AUTO-primary][🇳🇱 Амстердам ⚡]`
      // or `using ch-ch5[DE][DE #1]`. Splitting on `][` extracts the final leaf even
      // when node names contain brackets like `[NL] Amsterdam`.
      const leaf = routed[2].split("][").at(-1)?.trim() ?? "";
      if (!isTrackableNode(leaf)) return;
      this.recordSuccess(leaf, observedAt);
      const parents = this.leafToSubgroups.get(leaf);
      if (parents) {
        for (const parent of parents) this.recordSuccess(parent, observedAt);
      }
      return;
    }

    if (frame.level === "warning" || frame.level === "error") {
      const dial = DIAL_ERROR_RE.exec(frame.message);
      if (!dial?.[1] || !dial[2]) return;
      const group = dial[1].trim();
      if (group === "DIRECT" || group === "REJECT" || group === "PROBE") return;
      const errorText = dial[2];
      const kind = classifyDialError(errorText);
      const targets = this.resolveDialErrorTargets(group, errorText);
      for (const target of targets) {
        this.recordFailure(target, kind, observedAt);
      }
    }
  }

  private resolveDialErrorTargets(group: string, errorText: string): Set<string> {
    const targets = new Set<string>();
    const chain = this.resolveGroupChain(group);

    // First try matching an endpoint (<host>:<port>) from the dial error text.
    const endpointMatches = new Set<string>();
    for (const match of errorText.matchAll(ERROR_ENDPOINT_RE)) {
      const rawHost = match[1];
      const port = match[2];
      if (!rawHost || !port) continue;
      const candidates = this.endpointToNodes.get(`${normalizeHost(rawHost)}:${port}`);
      if (!candidates) continue;
      for (const name of candidates) endpointMatches.add(name);
    }

    // Prefer intersection between endpoint matches and the active group's resolved chain.
    for (const name of endpointMatches) {
      if (chain.has(name)) targets.add(name);
    }

    // If endpoint matched a unique real proxy (e.g. group already moved away mid-dial), credit it.
    if (targets.size === 0 && endpointMatches.size > 0 && endpointMatches.size <= 2) {
      for (const name of endpointMatches) {
        if (isTrackableNode(name)) targets.add(name);
      }
    }

    // Fall back to the group's currently active resolved nodes (leaf + collapsed subgroup).
    if (targets.size === 0) {
      for (const name of chain) targets.add(name);
    }

    // Propagate leaf failures to enclosing collapsed subgroups so subgroup-level selectors see them.
    for (const name of [...targets]) {
      const parents = this.leafToSubgroups.get(name);
      if (parents) {
        for (const parent of parents) targets.add(parent);
      }
    }

    return targets;
  }

  private resolveGroupChain(start: string): Set<string> {
    const resolved = new Set<string>();
    let current: string | undefined = start;
    const visited = new Set<string>();
    while (current && !visited.has(current)) {
      visited.add(current);
      if (isTrackableNode(current)) resolved.add(current);
      current = this.groupNow.get(current);
    }
    return resolved;
  }

  private getOrCreate(name: string): NodeCounters {
    let entry = this.nodes.get(name);
    if (!entry) {
      entry = { successes: [], failures: [], lastFailureAt: 0, cooldownUntil: 0, strikes: 0 };
      this.nodes.set(name, entry);
    }
    return entry;
  }

  private recordSuccess(name: string, at: number): void {
    const entry = this.getOrCreate(name);
    entry.successes.push(at);
    pruneTimestamps(entry.successes, at - RUNTIME_WINDOW_MS);
    if (entry.strikes > 0 && at - entry.lastFailureAt >= STRIKE_RESET_CLEAN_MS) {
      entry.strikes = 0;
    }
  }

  private recordFailure(name: string, kind: string, at: number): void {
    const entry = this.getOrCreate(name);
    if (
      entry.strikes > 0 &&
      entry.lastFailureAt > 0 &&
      at - entry.lastFailureAt >= STRIKE_RESET_CLEAN_MS
    ) {
      entry.strikes = 0;
    }
    entry.failures.push({ at, kind });
    entry.lastErrorKind = kind;
    entry.lastFailureAt = at;
    const cutoff = at - RUNTIME_WINDOW_MS;
    pruneTimestamps(entry.successes, cutoff);
    pruneFailures(entry.failures, cutoff);

    const burstCutoff = at - RUNTIME_BURST_MS;
    let burstCount = 0;
    for (let i = entry.failures.length - 1; i >= 0; i--) {
      if ((entry.failures[i]?.at ?? 0) >= burstCutoff) burstCount++;
      else break;
    }

    const total = entry.successes.length + entry.failures.length;
    const errorRate = total > 0 ? entry.failures.length / total : 0;
    const tripped =
      burstCount >= BURST_ERROR_THRESHOLD ||
      (total >= RATIO_MIN_ATTEMPTS &&
        entry.failures.length >= RATIO_MIN_ERRORS &&
        errorRate >= RATIO_ERROR_THRESHOLD);

    if (tripped && at >= entry.cooldownUntil) {
      const duration =
        COOLDOWN_STEPS_MS[Math.min(entry.strikes, COOLDOWN_STEPS_MS.length - 1)] ?? 30 * 60_000;
      entry.cooldownUntil = at + duration;
      entry.strikes = Math.min(entry.strikes + 1, COOLDOWN_STEPS_MS.length);
    }
  }

  /** Return the current runtime reliability score for a node or collapsed subgroup. */
  score(name: string, at: number = this.now()): RuntimeHealthScore | null {
    const entry = this.nodes.get(name);
    if (!entry) return null;
    const cutoff = at - RUNTIME_WINDOW_MS;
    pruneTimestamps(entry.successes, cutoff);
    pruneFailures(entry.failures, cutoff);
    if (entry.strikes > 0 && at - entry.lastFailureAt >= STRIKE_RESET_CLEAN_MS) {
      entry.strikes = 0;
    }
    const errors15m = entry.failures.length;
    const successes15m = entry.successes.length;
    const degraded = at < entry.cooldownUntil;
    if (errors15m === 0 && !degraded) {
      if (successes15m === 0 && entry.strikes === 0) this.nodes.delete(name);
      return null;
    }
    const total = errors15m + successes15m;
    const errorRate = total > 0 ? errors15m / total : 1;
    let factor = errors15m < 2 ? 1 : Math.max(0.05, 1 - errorRate * 2);
    if (degraded) factor = Math.min(factor, 0.1);
    return {
      errors15m,
      successes15m,
      errorRate,
      factor,
      degraded,
      cooldownUntil: entry.cooldownUntil,
      ...(entry.lastErrorKind ? { lastErrorKind: entry.lastErrorKind } : {}),
    };
  }

  private toPublicHealth(name: string, at: number): NodeRuntimeHealth | undefined {
    const s = this.score(name, at);
    if (!s || (s.errors15m === 0 && !s.degraded)) return undefined;
    return {
      errors15m: s.errors15m,
      degraded: s.degraded,
      ...(s.lastErrorKind ? { lastErrorKind: s.lastErrorKind } : {}),
    };
  }

  /** Overlay live runtime error summaries onto a UI `NodeView`. */
  overlayView(view: NodeView, at: number = this.now()): NodeView {
    return {
      ...view,
      all: view.all.map((node) => {
        if (node.excluded || PSEUDO_NODE_SET.has(node.name)) return node;
        const health = this.toPublicHealth(node.name, at);
        const members = node.members?.map((m) => {
          const mHealth = this.toPublicHealth(m.name, at);
          return mHealth ? { ...m, runtimeHealth: mHealth } : m;
        });
        if (!health && !members) return node;
        return {
          ...node,
          ...(members ? { members } : {}),
          ...(health ? { runtimeHealth: health } : {}),
        };
      }),
    };
  }

  reset(): void {
    this.nodes.clear();
    this.groupNow.clear();
    this.leafToSubgroups.clear();
    this.endpointToNodes.clear();
  }
}

export const nodeHealthTracker = new NodeHealthTracker();
