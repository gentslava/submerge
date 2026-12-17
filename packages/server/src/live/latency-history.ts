import { createHash } from "node:crypto";
import { type NodeView, PSEUDO_NODE_SET } from "@submerge/shared";
import { lt } from "drizzle-orm";
import type { HistoryEntry, ProxiesResponse } from "../clients/mihomo.js";
import type { Db } from "../db/client.js";
import { latencyHistory } from "../db/schema.js";

import { log } from "../log.js";

const RETENTION_MS = 7 * 86400000;
const CAP = 40;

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
  const stored = new Map(
    db
      .select()
      .from(latencyHistory)
      .all()
      .map((row) => [row.series, row]),
  );
  const changed: (typeof latencyHistory.$inferInsert)[] = [];
  const active = view.now === "AUTO" ? view.autoNow : view.now;
  let timeline: HistoryEntry[] | undefined;
  for (const node of view.all) {
    if (node.excluded || PSEUDO_NODE_SET.has(node.name)) continue;
    const names = node.members?.map((m) => m.name) ?? [node.name];
    for (const name of names) {
      const series = createHash("sha256")
        .update(JSON.stringify([url, name]))
        .digest("hex");
      const previous = stored.get(series);
      const checks = raw.proxies[name]?.extra?.[url]?.history ?? [];
      const unique = new Map<string, HistoryEntry>();
      for (const check of [...(previous?.samples ?? []), ...checks]) {
        const at = Date.parse(check.time);
        if (at >= cutoff && at <= now + 5000) unique.set(check.time, check);
      }
      const samples = [...unique.values()]
        .sort((a, b) => Date.parse(a.time) - Date.parse(b.time))
        .slice(-CAP);
      const last = samples.at(-1);
      if (
        last &&
        (previous?.samples.at(-1)?.time !== last.time || previous.samples.length !== samples.length)
      ) {
        changed.push({ series, samples, latest: Date.parse(last.time) });
      }
      if (node.name === active && name === (node.members?.find((m) => m.active)?.name ?? node.name))
        timeline = samples;
    }
  }
  const expired = [...stored.values()].some((row) => row.latest < cutoff);
  if (changed.length || expired)
    db.transaction((tx) => {
      if (expired) tx.delete(latencyHistory).where(lt(latencyHistory.latest, cutoff)).run();
      for (const row of changed)
        tx.insert(latencyHistory)
          .values(row)
          .onConflictDoUpdate({
            target: latencyHistory.series,
            set: { samples: row.samples, latest: row.latest },
          })
          .run();
    });
  const samples = timeline;
  if (!samples) return view;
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

let historyFailed = false;

// Use the same enrichment on HTTP refetches and live snapshots. Cache errors
// must never mark the engine down or prevent the controller from running.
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
    if (!historyFailed) log.warn("Latency history unavailable");
    historyFailed = true;
    return view;
  }
}
