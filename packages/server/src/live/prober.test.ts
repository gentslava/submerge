import { describe, expect, it, vi } from "vitest";
import type { ProxiesResponse } from "../clients/mihomo.js";
import { Prober } from "./prober.js";

// PROXY.all lists AUTO (pseudo, must be ignored) + the real node names.
// `times[name]` = ISO timestamp of the node's latest measurement (absent = never).
// The measurement is recorded under the prober's URL (`extra[PROBE_URL]`) — freshness is
// tracked per-URL, so that's where a "fresh" reading must live.
const PROBE_URL = "https://t/check";
function resp(
  names: string[],
  times: Record<string, string> = {},
  url = PROBE_URL,
): ProxiesResponse {
  const proxies: Record<string, unknown> = {
    PROXY: { name: "PROXY", type: "Selector", all: ["AUTO", ...names], history: [] },
    AUTO: { name: "AUTO", type: "URLTest", history: [] },
  };
  for (const n of names) {
    const entry = times[n] ? [{ time: times[n], delay: 50 }] : [];
    proxies[n] = {
      name: n,
      type: "vless",
      history: entry,
      ...(times[n] ? { extra: { [url]: { history: entry } } } : {}),
    };
  }
  return { proxies } as ProxiesResponse;
}

const T0 = 1_000_000_000_000; // fixed "now" for deterministic staleness math

function makeProber(over: { intervalSec?: number; nowMs?: () => number } = {}) {
  const probe = vi.fn(async (_name: string) => ({}));
  const prober = new Prober({
    probe,
    getProbeConfig: () => ({ url: "https://t/check", intervalSec: over.intervalSec ?? 60 }),
    pulseMs: 5000,
    now: over.nowMs ?? (() => T0),
  });
  return { prober, probe };
}

describe("Prober last-known overlay", () => {
  // Like resp(), but with per-node delay values, recorded under the prober's URL.
  function respWith(
    entries: Record<string, { time: string; delay: number } | null>,
    url = PROBE_URL,
  ): ProxiesResponse {
    const names = Object.keys(entries);
    const proxies: Record<string, unknown> = {
      PROXY: { name: "PROXY", type: "Selector", all: ["AUTO", ...names], history: [] },
      AUTO: { name: "AUTO", type: "URLTest", history: [] },
    };
    for (const n of names) {
      const e = entries[n];
      proxies[n] = {
        name: n,
        type: "vless",
        history: e ? [e] : [],
        ...(e ? { extra: { [url]: { history: [e] } } } : {}),
      };
    }
    return { proxies } as ProxiesResponse;
  }

  const view = (all: Array<{ name: string; delay: number | null; history: number[] }>) => ({
    now: null,
    autoNow: null,
    all: all.map((n) => ({ ...n, type: "vless" })),
  });

  it("restores last-known delays for nodes whose history was wiped by a reload", () => {
    const { prober } = makeProber();
    prober.observe(
      respWith({
        alive: { time: new Date(T0 - 10_000).toISOString(), delay: 321 },
        dead: { time: new Date(T0 - 10_000).toISOString(), delay: 0 },
        virgin: null, // never measured
      }),
    );
    // Reload: mihomo returns the same nodes with EMPTY history.
    prober.observe(respWith({ alive: null, dead: null, virgin: null }));
    const filled = prober.fillLastKnown(
      view([
        { name: "alive", delay: null, history: [] },
        { name: "dead", delay: null, history: [] },
        { name: "virgin", delay: null, history: [] },
      ]),
    );
    expect(filled.all.map((n) => [n.name, n.delay])).toEqual([
      ["alive", 321], // last real measurement survives the reload
      ["dead", 0], // an honest timeout survives too
      ["virgin", null], // never measured stays «— ms»
    ]);
  });

  it("does not remember a delay measured only on ANOTHER url (per-url overlay)", () => {
    const { prober } = makeProber();
    // Node measured on a different url only → no entry under the prober's url.
    prober.observe({
      proxies: {
        PROXY: { name: "PROXY", type: "Selector", all: ["AUTO", "x"], history: [] },
        AUTO: { name: "AUTO", type: "URLTest", history: [] },
        x: {
          name: "x",
          type: "vless",
          history: [{ time: new Date(T0 - 5_000).toISOString(), delay: 111 }],
          extra: {
            "https://other/check": { history: [{ time: new Date(T0).toISOString(), delay: 111 }] },
          },
        },
      },
    } as unknown as ProxiesResponse);
    // Reload wipes everything; the overlay must NOT paint the foreign-url 111 ms.
    const filled = prober.fillLastKnown(view([{ name: "x", delay: null, history: [] }]));
    expect(filled.all[0]?.delay).toBeNull();
  });

  it("never overrides a real current measurement", () => {
    const { prober } = makeProber();
    prober.observe(respWith({ a: { time: new Date(T0 - 60_000).toISOString(), delay: 999 } }));
    const filled = prober.fillLastKnown(view([{ name: "a", delay: 42, history: [42] }]));
    expect(filled.all[0]?.delay).toBe(42); // fresh engine data wins
  });

  it("keeps memory across a transient partial snapshot (mid-reload), prunes after a sustained absence", () => {
    let nowMs = T0;
    const probe = vi.fn(async () => ({}));
    const prober = new Prober({
      probe,
      getProbeConfig: () => ({ url: "u", intervalSec: 60 }),
      pulseMs: 5000,
      now: () => nowMs,
    });
    prober.observe(
      respWith({ gone: { time: new Date(T0 - 1_000).toISOString(), delay: 100 } }, "u"),
    );
    // Mid-reload mihomo briefly returns a partial set WITHOUT `gone` — the memory
    // must survive (this transient wipe is exactly what blanked the UI).
    prober.observe(respWith({ other: null }));
    let filled = prober.fillLastKnown(view([{ name: "gone", delay: null, history: [] }]));
    expect(filled.all[0]?.delay).toBe(100);
    // …but a SUSTAINED absence (rename/removal) does prune the memory.
    nowMs = T0 + 11 * 60_000; // beyond the grace period
    prober.observe(respWith({ other: null }));
    filled = prober.fillLastKnown(view([{ name: "gone", delay: null, history: [] }]));
    expect(filled.all[0]?.delay).toBeNull();
  });
});

describe("Prober staleness", () => {
  it("probes only nodes without a fresh measurement, sweeping across ticks", async () => {
    const { prober, probe } = makeProber();
    prober.observe(
      resp(["fresh", "stale", "never"], {
        fresh: new Date(T0 - 1_000).toISOString(), // 1 s ago — fresh
        stale: new Date(T0 - 120_000).toISOString(), // 2 min ago — older than N=60 s
      }),
    );
    await prober.tick();
    expect(probe).toHaveBeenCalledTimes(1); // batch = max(1, ceil(3×5000/60000)) = 1
    await prober.tick();
    expect(probe).toHaveBeenCalledTimes(2); // rotation reaches the second stale node
    const probed = probe.mock.calls.map((c) => c[0]).sort();
    expect(probed).toEqual(["never", "stale"]); // fresh is never probed
    expect(probe).toHaveBeenCalledWith("stale", "https://t/check");
  });

  it("probes a node fresh on ANOTHER url but never measured on the prober's url", async () => {
    // Regression: a node kept fresh by a different channel's url-test (t.me / shared
    // history) used to count as fresh here, so the active policy's URL never got a
    // measurement. Freshness is now per-URL: this node must still be probed.
    const { prober, probe } = makeProber({ intervalSec: 60 });
    const fresh = new Date(T0 - 1_000).toISOString();
    prober.observe({
      proxies: {
        PROXY: { name: "PROXY", type: "Selector", all: ["AUTO", "x"], history: [] },
        AUTO: { name: "AUTO", type: "URLTest", history: [] },
        x: {
          name: "x",
          type: "vless",
          history: [{ time: fresh, delay: 50 }], // shared history is fresh…
          extra: { "https://other/check": { history: [{ time: fresh, delay: 50 }] } }, // …on a DIFFERENT url
        },
      },
    } as unknown as ProxiesResponse);
    await prober.tick();
    expect(probe).toHaveBeenCalledWith("x", PROBE_URL);
  });

  it("ignores pseudo names and probes nothing when everything is fresh", async () => {
    const { prober, probe } = makeProber();
    prober.observe(resp(["a"], { a: new Date(T0 - 1_000).toISOString() }));
    await prober.tick();
    expect(probe).not.toHaveBeenCalled();
  });

  it("drops vanished nodes from rotation and state on the next observe", async () => {
    const { prober, probe } = makeProber({ intervalSec: 10 }); // after pruning, names=2 → batch = ceil(2×5/10) = 1
    prober.observe(resp(["a", "b", "c"])); // all stale (never measured)
    prober.observe(resp(["a", "c"])); // b vanished (reload/rename)
    await prober.tick();
    await prober.tick();
    const probed = probe.mock.calls.map((c) => c[0]);
    expect(probed).toContain("a");
    expect(probed).toContain("c");
    expect(probed).not.toContain("b"); // pruned from names/rotation — never probed
  });
});

describe("Prober batching", () => {
  it("sweeps ceil(total × pulse / interval) per tick and rotates round-robin", async () => {
    // 12 nodes, pulse 5 s, N=30 s → batch = ceil(12×5/30) = 2 per tick
    const { prober, probe } = makeProber({ intervalSec: 30 });
    const names = Array.from({ length: 12 }, (_, i) => `n${i}`);
    prober.observe(resp(names));
    await prober.tick();
    expect(probe).toHaveBeenCalledTimes(2);
    const first = probe.mock.calls.map((c) => c[0]);
    await prober.tick();
    expect(probe).toHaveBeenCalledTimes(4);
    const second = probe.mock.calls.slice(2).map((c) => c[0]);
    // rotation: the second tick probes DIFFERENT nodes
    expect(second.some((n) => first.includes(n))).toBe(false);
  });

  it("caps a burst at the concurrency ceiling", async () => {
    // 90 nodes, N=5 s → raw batch 90, capped at the 48 ceiling
    const { prober, probe } = makeProber({ intervalSec: 5 });
    prober.observe(resp(Array.from({ length: 90 }, (_, i) => `n${i}`)));
    await prober.tick();
    expect(probe).toHaveBeenCalledTimes(48);
  });

  it("never re-attempts a failing node within the interval", async () => {
    let nowMs = T0;
    const probe = vi.fn(async () => {
      throw new Error("unreachable");
    });
    const prober = new Prober({
      probe,
      getProbeConfig: () => ({ url: "u", intervalSec: 60 }),
      pulseMs: 5000,
      now: () => nowMs,
    });
    prober.observe(resp(["dead"]));
    await prober.tick();
    expect(probe).toHaveBeenCalledTimes(1);
    nowMs += 5000; // next pulse — still within N
    await prober.tick();
    expect(probe).toHaveBeenCalledTimes(1); // guarded by lastAttempt
    nowMs += 60_000; // interval elapsed
    await prober.tick();
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it("probes at least one node even when the batch formula rounds to <1", async () => {
    // 1 node, pulse 5 s, N=300 s → ceil(1×5/300) < 1 → floor to 1
    const { prober, probe } = makeProber({ intervalSec: 300 });
    prober.observe(resp(["only"]));
    await prober.tick();
    expect(probe).toHaveBeenCalledTimes(1);
  });
});

it("prioritizes the active node without waiting an extra pulse for probe completion", async () => {
  let now = T0;
  const { prober, probe } = makeProber({ intervalSec: 10, nowMs: () => now });
  prober.observe(resp(["A", "B", "C", "D"]));
  await prober.tick("D");
  expect(probe.mock.calls[0]).toEqual(["D", PROBE_URL]);
  expect(probe).toHaveBeenCalledTimes(2);
  now += 10000;
  prober.observe(resp(["A", "B", "C", "D"], { D: new Date(T0 + 2900).toISOString() }));
  probe.mockClear();
  await prober.tick("D");
  expect(probe.mock.calls[0]).toEqual(["D", PROBE_URL]);
});

it("counts slow probes within 8000 ms start-to-start and preserves later external ones", async () => {
  let now = T0;
  const { prober, probe } = makeProber({ intervalSec: 10, nowMs: () => now });
  prober.observe(resp(["D"]));
  await prober.tick("D");
  expect(probe).toHaveBeenCalledWith("D", PROBE_URL);

  now += 10_000;
  prober.observe(resp(["D"], { D: new Date(T0 + 4500).toISOString() }));
  probe.mockClear();
  await prober.tick("D");
  expect(probe).toHaveBeenCalledWith("D", PROBE_URL);

  now += 10_000;
  prober.observe(resp(["D"], { D: new Date(T0 + 18_100).toISOString() }));
  probe.mockClear();
  await prober.tick("D");
  expect(probe).not.toHaveBeenCalled();
});

it("caps total in-flight probes across overlapping ticks", async () => {
  const release: Array<() => void> = [];
  const probe = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        release.push(resolve);
      }),
  );
  const prober = new Prober({
    probe,
    getProbeConfig: () => ({ url: PROBE_URL, intervalSec: 5 }),
    pulseMs: 5000,
    concurrency: 2,
    now: () => T0,
  });
  prober.observe(resp(["A", "B", "C", "D"]));

  const first = prober.tick();
  const second = prober.tick();
  await Promise.resolve();
  expect(probe).toHaveBeenCalledTimes(2);

  for (const done of release.splice(0)) done();
  await Promise.all([first, second]);

  const third = prober.tick();
  await Promise.resolve();
  expect(probe).toHaveBeenCalledTimes(4);
  for (const done of release.splice(0)) done();
  await third;
});

it("starts a fresh sweep after a policy URL change", async () => {
  let url = PROBE_URL;
  const probe = vi.fn(async () => ({}));
  const prober = new Prober({
    probe,
    getProbeConfig: () => ({ url, intervalSec: 60 }),
    pulseMs: 5000,
    now: () => T0,
  });
  const snapshot = resp(["A"], { A: new Date(T0).toISOString() });
  prober.observe(snapshot);
  url = "https://different.test/";
  prober.observe(snapshot);
  await prober.tick();
  expect(probe).toHaveBeenCalledWith("A", url);
});

it("prioritizes the selected physical member inside a group", async () => {
  const { prober, probe } = makeProber();
  const snapshot = resp(["A", "G"]);
  snapshot.proxies.G = { name: "G", type: "URLTest", all: ["X", "Y"], now: "Y" };
  snapshot.proxies.Y = { name: "Y", type: "vless" };
  prober.observe(snapshot);
  await prober.tick("Y");
  expect(probe.mock.calls[0]).toEqual(["Y", PROBE_URL]);
});

it("sweeps standby nodes start-to-start despite response time and pulse jitter", async () => {
  let now = T0;
  const { prober, probe } = makeProber({ intervalSec: 10, nowMs: () => now });
  const names = ["A", "B", "C", "D"];
  const times: Record<string, string> = {};
  for (const offset of [0, 5000, 9980, 14990, 20010, 25000]) {
    now = T0 + offset;
    prober.observe(resp(names, times));
    probe.mockClear();
    await prober.tick("A");
    expect(probe).toHaveBeenCalledTimes(2);
    for (const [name] of probe.mock.calls) {
      times[name] = new Date(now + 260).toISOString();
    }
  }
});

it("triggers probeGroup when a collapsed subgroup's active member fails and fills subgroup lastKnown", async () => {
  const probe = vi.fn(async () => {
    throw new Error("handshake failed");
  });
  const probeGroup = vi.fn(async () => ({ "G #1": 0, "G #2": 120 }));
  const prober = new Prober({
    probe,
    probeGroup,
    getProbeConfig: () => ({ url: PROBE_URL, intervalSec: 30 }),
    pulseMs: 5000,
    now: () => T0,
  });
  const snapshot = resp(["G"]);
  snapshot.proxies.G = { name: "G", type: "URLTest", all: ["G #1", "G #2"], now: "G #1" };
  snapshot.proxies["G #1"] = {
    name: "G #1",
    type: "vless",
    extra: { [PROBE_URL]: { history: [{ time: new Date(T0 - 60_000).toISOString(), delay: 95 }] } },
  };
  snapshot.proxies["G #2"] = {
    name: "G #2",
    type: "vless",
    extra: {
      [PROBE_URL]: { history: [{ time: new Date(T0 - 60_000).toISOString(), delay: 140 }] },
    },
  };
  prober.observe(snapshot);

  // Post-reload blank view restores member + group delays from lastKnown.
  const filled = prober.fillLastKnown({
    now: "AUTO",
    autoNow: "G",
    all: [
      {
        name: "G",
        type: "URLTest",
        delay: null,
        history: [],
        members: [
          { name: "G #1", delay: null, history: [], active: true },
          { name: "G #2", delay: null, history: [], active: false },
        ],
      },
    ],
  });
  expect(filled.all[0]?.delay).toBe(95);
  expect(filled.all[0]?.members?.map((m) => m.delay)).toEqual([95, 140]);

  await prober.tick("G #1");
  expect(probeGroup).toHaveBeenCalledWith("G", PROBE_URL);
});
