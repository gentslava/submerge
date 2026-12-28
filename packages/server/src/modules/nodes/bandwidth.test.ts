import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { beforeEach, describe, expect, it } from "vitest";
import { createDb } from "../../db/client.js";
import { getNodeBandwidthEntry, setNodeBandwidth } from "./bandwidth.js";
import {
  MIN_PASSIVE_BANDWIDTH_MBPS,
  recordPassiveBandwidth,
  resetPassiveBandwidthState,
} from "./passiveBandwidth.js";

function freshDb() {
  const db = createDb(":memory:");
  migrate(db, { migrationsFolder: new URL("../../../drizzle", import.meta.url).pathname });
  return db;
}

beforeEach(() => {
  resetPassiveBandwidthState();
});

describe("bandwidth provenance & passive filtering", () => {
  it("ignores sub-1 Mbps passive traffic noise and preserves fresh active speedtest results", async () => {
    const db = freshDb();
    const t0 = 1_700_000_000_000;

    // Seed an active speedtest on FastNode.
    setNodeBandwidth(db, "FastNode", 74.2, t0, "speedtest");

    // Poll 1: baseline connection counters.
    await recordPassiveBandwidth(db, t0, [
      { id: "c1", download: 0, upload: 0, chains: ["IdleNode", "PROXY"] },
      { id: "c2", download: 0, upload: 0, chains: ["FastNode", "PROXY"] },
      {
        id: "c3",
        download: 0,
        upload: 0,
        chains: ["BusyNode", "AUTO-primary", "AUTO", "PROXY"],
      },
      { id: "c4", download: 0, upload: 0, chains: ["ProbeNode", "PROBE"] },
    ]);

    // Poll 2 (+5s):
    // - IdleNode transferred 50 KB in 5s = 0.08 Mbps (< MIN_PASSIVE_BANDWIDTH_MBPS) → ignored!
    // - FastNode transferred 100 MB in 5s = 160 Mbps → must NOT overwrite active speedtest!
    // - BusyNode transferred 25 MB in 5s = 40 Mbps → recorded as source: "passive"; AUTO-primary ignored!
    // - ProbeNode via PROBE group → ignored!
    await recordPassiveBandwidth(db, t0 + 5_000, [
      { id: "c1", download: 50_000, upload: 0, chains: ["IdleNode", "PROXY"] },
      { id: "c2", download: 100_000_000, upload: 0, chains: ["FastNode", "PROXY"] },
      {
        id: "c3",
        download: 25_000_000,
        upload: 0,
        chains: ["BusyNode", "AUTO-primary", "AUTO", "PROXY"],
      },
      { id: "c4", download: 25_000_000, upload: 0, chains: ["ProbeNode", "PROBE"] },
    ]);

    expect(MIN_PASSIVE_BANDWIDTH_MBPS).toBe(1);
    expect(getNodeBandwidthEntry(db, "IdleNode", t0 + 5_000)).toBeNull();
    expect(getNodeBandwidthEntry(db, "AUTO-primary", t0 + 5_000)).toBeNull();
    expect(getNodeBandwidthEntry(db, "ProbeNode", t0 + 5_000)).toBeNull();
    expect(getNodeBandwidthEntry(db, "FastNode", t0 + 5_000)).toMatchObject({
      mbps: 74.2,
      source: "speedtest",
    });
    const busy = getNodeBandwidthEntry(db, "BusyNode", t0 + 5_000);
    expect(busy?.source).toBe("passive");
    expect(busy?.mbps).toBeCloseTo(40, 1);
  });
});
