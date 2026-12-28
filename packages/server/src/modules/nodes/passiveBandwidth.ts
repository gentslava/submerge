import { PSEUDO_NODE_SET } from "@submerge/shared";
import { getConnections, type MihomoConnection } from "../../clients/mihomo.js";
import type { Db } from "../../db/client.js";
import { getNodeBandwidthEntry, setNodeBandwidth } from "./bandwidth.js";

// Minimum observed download rate (Mbps) to count as a meaningful passive traffic
// peak. Below 1 Mbps (idle heartbeats, DNS/TLS handshakes) is background noise
// that previously rounded to a misleading "0 Мбит/с" badge in the UI.
export const MIN_PASSIVE_BANDWIDTH_MBPS = 1;

// Previous /connections snapshot: connection id → cumulative download bytes, and
// the poll timestamp. Module-level (the live hub is a singleton) so successive
// polls can diff. Reset implicitly when mihomo restarts (ids/counters reset →
// negative deltas are dropped below).
let prevBytes = new Map<string, number>();
let prevAt = 0;

const INTERNAL_TIER_GROUP_RE = /^(?:AUTO|ch-[^:]+)-(?:primary|backup)$/u;

// Skip anything that isn't a real exit node or collapsed subgroup: mihomo's
// built-in policies/groups (DIRECT/REJECT/AUTO/PROXY/PROBE…), internal tier
// groups (`AUTO-primary`, `ch-1-backup`), and top-level channel groups (`ch-<id>`),
// while preserving channel-scoped subgroups (`ch-<id>::<base>`).
function isRealNode(name: string): boolean {
  return (
    name.length > 0 &&
    !PSEUDO_NODE_SET.has(name) &&
    !INTERNAL_TIER_GROUP_RE.test(name) &&
    (!name.startsWith("ch-") || name.includes("::"))
  );
}

/** Reset module-level poll state (for isolated unit tests). */
export function resetPassiveBandwidthState(): void {
  prevBytes = new Map();
  prevAt = 0;
}

// Passive throughput (Phase 4c, variant b): diff /connections against the previous
// poll to get each exit node's (and enclosing collapsed subgroup's) current download
// rate, and cache the PEAK observed per node. Best-effort: any mihomo error skips.
export async function recordPassiveBandwidth(
  db: Db,
  now: number,
  prefetchedConnections?: MihomoConnection[],
): Promise<void> {
  let conns: MihomoConnection[];
  if (prefetchedConnections) {
    conns = prefetchedConnections;
  } else {
    try {
      conns = await getConnections();
    } catch {
      return;
    }
  }

  const curBytes = new Map<string, number>();
  const perNodeDelta = new Map<string, number>();
  const elapsedSec = prevAt > 0 ? (now - prevAt) / 1000 : 0;

  for (const c of conns) {
    curBytes.set(c.id, c.download);
    // Do not attribute active PROBE speedtest/diagnostic connections as passive traffic.
    if (c.chains.includes("PROBE")) continue;
    const targets = new Set<string>();
    for (const chain of c.chains) {
      if (isRealNode(chain)) targets.add(chain);
    }
    if (targets.size === 0) continue;
    const before = prevBytes.get(c.id);
    // Only diff connections seen last poll; a brand-new or reset connection
    // contributes nothing this round (avoids counting its full cumulative total).
    if (before === undefined) continue;
    const delta = c.download - before;
    if (delta > 0) {
      for (const target of targets) {
        perNodeDelta.set(target, (perNodeDelta.get(target) ?? 0) + delta);
      }
    }
  }

  if (elapsedSec > 0) {
    for (const [node, bytes] of perNodeDelta) {
      const mbps = (bytes * 8) / 1e6 / elapsedSec;
      if (mbps < MIN_PASSIVE_BANDWIDTH_MBPS) continue;
      // Preserve a fresh active speed-test measurement — passive traffic bursts
      // (or low usage) must not overwrite an explicit speed test.
      const existing = getNodeBandwidthEntry(db, node, now);
      if (existing?.source === "speedtest") continue;
      if (mbps > (existing?.mbps ?? 0)) setNodeBandwidth(db, node, mbps, now, "passive");
    }
  }

  prevBytes = curBytes;
  prevAt = now;
}
