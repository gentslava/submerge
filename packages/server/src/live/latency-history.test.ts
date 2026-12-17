import { fileURLToPath } from "node:url";
import type { NodeView } from "@submerge/shared";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { expect, it } from "vitest";
import { createDb } from "../db/client.js";
import { recordLatency, withLatencyHistory } from "./latency-history.js";

it("collects inactive checks, retains repeated values, survives empty engine snapshots and expires", () => {
  const db = createDb(":memory:");
  migrate(db, { migrationsFolder: fileURLToPath(new URL("../../drizzle", import.meta.url)) });
  const now = Date.now();
  const url = "https://probe/";
  const view: NodeView = {
    now: "AUTO",
    autoNow: "B",
    all: [{ name: "A", type: "vless", history: [], delay: null }],
  };
  const series = Array.from({ length: 45 }, (_, i) => ({
    time: new Date(now - (45 - i) * 10000).toISOString(),
    delay: i % 3 === 0 ? 0 : 42,
  }));
  const poll = (start: number, at = now, probe = url) =>
    recordLatency(
      db,
      view,
      {
        proxies: {
          A: {
            name: "A",
            type: "vless",
            history: series,
            extra: { [url]: { history: series.slice(start, start + 10) } },
          },
        },
      },
      probe,
      at,
    );
  for (let i = 0; i < 45; i += 5) poll(i);
  view.autoNow = "A";
  expect(poll(40).all[0]).toMatchObject({
    delay: null,
    history: series.slice(-40).map((s) => s.delay),
    historyTimestamps: series.slice(-40).map((s) => s.time),
  });
  expect(poll(45).all[0]?.history).toHaveLength(40);
  view.all[0]?.history.push(123);
  expect(poll(45, now, "https://different/").all[0]?.history).toEqual([]);
  expect(poll(40, now + 8 * 86400000).all[0]?.history).toEqual([]);
  db.$client.close();
});

it("returns the engine view when history storage is unavailable", () => {
  const db = createDb(":memory:");
  const view: NodeView = {
    now: "A",
    autoNow: null,
    all: [{ name: "A", type: "vless", history: [42], delay: 42 }],
  };
  expect(withLatencyHistory(db, view, { proxies: {} }, "https://probe/")).toBe(view);
  db.$client.close();
});
