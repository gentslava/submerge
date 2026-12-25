import { createHash } from "node:crypto";
import { type NodeView, PSEUDO_NODE_SET } from "@submerge/shared";
import { lt } from "drizzle-orm";
import type { HistoryEntry, ProxiesResponse } from "../clients/mihomo.js";
import type { Db } from "../db/client.js";
import { latencyHistory } from "../db/schema.js";

import { log } from "../log.js";

const RETENTION_MS = 7 * 86400000;
const CAP = 40;

interface CachedSeries {
  samples: HistoryEntry[];
  latest: number;
}

// Per-Db in-memory mirror of `latency_history`: seeded once per database handle
// so 5s live polls don't full-table scan and JSON-parse every row on every tick.
const dbCaches = new WeakMap<Db, Map<string, CachedSeries>>();

function loadCache(db: Db): Map<string, CachedSeries> {
  const existing = dbCaches.get(db);
  if (existing) return existing;
  const map = new Map<string, CachedSeries>();
  for (const row of db.select().from(latencyHistory).all()) {
    map.set(row.series, { samples: row.samples, latest: row.latest });
  }
  dbCaches.set(db, map);
  return map;
}

function seriesKey(url: string, name: string): string {
  return createHash("sha256")
    .update(JSON.stringify([url, name]))
    .digest("hex");
}

function mergeSamples(
  previous: HistoryEntry[] | undefined,
  checks: HistoryEntry[],
  cutoff: number,
  now: number,
): HistoryEntry[] {
  const unique = new Map<string, HistoryEntry>();
  for (const check of [...(previous ?? []), ...checks]) {
    const at = Date.parse(check.time);
    if (at >= cutoff && at <= now + 5000) unique.set(check.time, check);
  }
  return [...unique.values()].sort((a, b) => Date.parse(a.time) - Date.parse(b.time)).slice(-CAP);
}

function attachTimeline(
  view: NodeView,
  active: string | null,
  samples: HistoryEntry[] | undefined,
): NodeView {
  if (!samples || !active) return view;
  return {
    ...view,
    all: view.all.map((node) =>
      node.name === active
        ? {
            ...node,
            history: samples.map((s) => s.delay),
            historyTimestamps: samples.map((s) => s.time),
          }
        : node,
    ),
  };
}

// Keep all physical nodes warm, but send the extended series only for the
// active one. The controller and current delay still use the engine snapshot.
export function recordLatency(
  db: Db,
  view: NodeView,
  raw: ProxiesResponse,
  url: string,
  now = Date.now(),
): NodeView {
  if (!view.all.length) return view;
  const cutoff = now - RETENTION_MS;
  const stored = loadCache(db);
  const changed: (typeof latencyHistory.$inferInsert)[] = [];
  const active = view.now === "AUTO" ? view.autoNow : view.now;
  let timeline: HistoryEntry[] | undefined;
  for (const node of view.all) {
    if (node.excluded || PSEUDO_NODE_SET.has(node.name)) continue;
    const names = node.members?.map((m) => m.name) ?? [node.name];
    for (const name of names) {
      const series = seriesKey(url, name);
      const previous = stored.get(series);
      const checks = raw.proxies[name]?.extra?.[url]?.history ?? [];
      const samples = mergeSamples(previous?.samples, checks, cutoff, now);
      const last = samples.at(-1);
      if (
        last &&
        (previous?.samples.at(-1)?.time !== last.time || previous.samples.length !== samples.length)
      ) {
        const latest = Date.parse(last.time);
        const entry = { series, samples, latest };
        changed.push(entry);
      }
      if (node.name === active && name === (node.members?.find((m) => m.active)?.name ?? node.name))
        timeline = samples;
    }
  }
  const expiredKeys: string[] = [];
  for (const [key, row] of stored) {
    if (row.latest < cutoff) expiredKeys.push(key);
  }
  if (changed.length || expiredKeys.length) {
    db.transaction((tx) => {
      if (expiredKeys.length)
        tx.delete(latencyHistory).where(lt(latencyHistory.latest, cutoff)).run();
      for (const row of changed)
        tx.insert(latencyHistory)
          .values(row)
          .onConflictDoUpdate({
            target: latencyHistory.series,
            set: { samples: row.samples, latest: row.latest },
          })
          .run();
    });
    for (const row of changed) stored.set(row.series, { samples: row.samples, latest: row.latest });
    for (const key of expiredKeys) stored.delete(key);
  }
  return attachTimeline(view, active, timeline);
}

let historyFailed = false;

// Use the same enrichment on live snapshots. Cache errors must never mark the
// engine down or prevent the controller from running.
export function withLatencyHistory(
  db: Db,
  view: NodeView,
  raw: ProxiesResponse,
  url: string,
): NodeView {
  try {
    const enriched = recordLatency(db, view, raw, url);
    historyFailed = false;
    return enriched;
  } catch {
    dbCaches.delete(db);
    if (!historyFailed) log.warn("Latency history unavailable");
    historyFailed = true;
    return view;
  }
}
