import type { NodeView, Proxy as ProxyConfig } from "@submerge/shared";
import { describe, expect, it } from "vitest";
import type { ProxiesResponse } from "../../clients/mihomo.js";
import { classifyDialError, NodeHealthTracker } from "./health.js";

const cfProxy: ProxyConfig = {
  name: "🇳🇱 Амстердам · запас",
  type: "vless",
  server: "nl.drive-dk.com",
  port: 443,
  uuid: "u1",
};

const fastProxy: ProxyConfig = {
  name: "🇳🇱 Амстердам ⚡",
  type: "vless",
  server: "1.2.3.4",
  port: 443,
  uuid: "u2",
};

const proxiesResp: ProxiesResponse = {
  proxies: {
    PROXY: {
      name: "PROXY",
      type: "Selector",
      now: "AUTO",
      all: ["AUTO", cfProxy.name, fastProxy.name],
      history: [],
    },
    AUTO: {
      name: "AUTO",
      type: "Selector",
      now: cfProxy.name,
      all: [cfProxy.name, fastProxy.name],
      history: [],
    },
    "ch-ch5": {
      name: "ch-ch5",
      type: "Selector",
      now: cfProxy.name,
      all: [cfProxy.name, fastProxy.name],
      history: [],
    },
    [cfProxy.name]: { name: cfProxy.name, type: "VLESS", history: [] },
    [fastProxy.name]: { name: fastProxy.name, type: "VLESS", history: [] },
  },
};

describe("classifyDialError", () => {
  it("classifies Cloudflare 521/502, timeouts, deadlines, and TLS errors", () => {
    expect(classifyDialError("nl.drive-dk.com:443 unexpected status: 521")).toBe("http-521");
    expect(classifyDialError("nl.drive-dk.com:443 502 Bad Gateway")).toBe("http-502");
    expect(classifyDialError("dial tcp 104.21.82.149:443: i/o timeout")).toBe("timeout");
    expect(classifyDialError("pl.drive-dk.com:443 context deadline exceeded")).toBe("deadline");
    expect(classifyDialError("dial tcp 1.2.3.4:443: connection refused")).toBe("connect");
    expect(classifyDialError("dial tcp 1.2.3.4:521: i/o timeout")).toBe("timeout");
    expect(classifyDialError("dial tcp 1.2.3.4:502: connection refused")).toBe("connect");
  });
});

describe("NodeHealthTracker", () => {
  it("attributes dial warnings to the active node via group chain + endpoint and trips burst cooldown", () => {
    let now = 1_000_000;
    const tracker = new NodeHealthTracker(() => now);
    tracker.updateTopology(proxiesResp, [cfProxy, fastProxy]);

    const warn = (err: string) => ({
      level: "warning" as const,
      message: `[TCP] dial ch-ch5 (match DomainSuffix/rutracker.org) 172.19.96.1:55324 --> rutracker.org:443 error: ${err}`,
    });

    tracker.observeLogFrame(warn("nl.drive-dk.com:443 unexpected status: 521"), now);
    tracker.observeLogFrame(
      warn("nl.drive-dk.com:443 connect error: dial tcp 104.21.82.149:443: i/o timeout"),
      now + 5_000,
    );
    expect(tracker.score(cfProxy.name, now + 5_000)?.degraded).toBe(false);

    // 3rd failure within 60 s triggers immediate 5 min circuit-breaker cooldown.
    tracker.observeLogFrame(warn("nl.drive-dk.com:443 502 Bad Gateway"), now + 10_000);
    const s = tracker.score(cfProxy.name, now + 10_000);
    expect(s).toMatchObject({
      errors15m: 3,
      degraded: true,
      lastErrorKind: "http-502",
    });
    expect(s?.factor).toBeLessThanOrEqual(0.1);
    expect(s?.cooldownUntil).toBe(now + 10_000 + 5 * 60_000);

    // Clean primary node has no penalty.
    tracker.observeLogFrame(
      {
        level: "info",
        message: `[TCP] 172.19.96.1:44380 --> api.github.com:443 match DomainSuffix(github.com) using ch-ch6[${fastProxy.name}]`,
      },
      now + 10_000,
    );
    expect(tracker.score(fastProxy.name, now + 10_000)).toBeNull();

    // After 5 min cooldown expires, another burst escalates cooldown to 15 min.
    now += 6 * 60_000;
    tracker.observeLogFrame(warn("nl.drive-dk.com:443 unexpected status: 521"), now);
    tracker.observeLogFrame(warn("nl.drive-dk.com:443 unexpected status: 521"), now + 1_000);
    tracker.observeLogFrame(warn("nl.drive-dk.com:443 unexpected status: 521"), now + 2_000);
    expect(tracker.score(cfProxy.name, now + 2_000)?.cooldownUntil).toBe(now + 2_000 + 15 * 60_000);
  });

  it("ignores DIRECT and REJECT dial warnings", () => {
    const tracker = new NodeHealthTracker(() => 1_000);
    tracker.updateTopology(proxiesResp, [cfProxy]);
    tracker.observeLogFrame({
      level: "warning",
      message:
        "[TCP] dial DIRECT (match DomainSuffix/mtalk.google.com) 172.19.96.1:39560 --> mtalk.google.com:5228 error: dial tcp 173.194.220.188:5228: i/o timeout",
    });
    expect(tracker.score("DIRECT", 1_000)).toBeNull();
    expect(tracker.score(cfProxy.name, 1_000)).toBeNull();
  });

  it("triggers ratio-based cooldown when error rate >= 15% over >= 10 attempts", () => {
    const now = 2_000_000;
    const tracker = new NodeHealthTracker(() => now);
    tracker.updateTopology(proxiesResp, [cfProxy]);
    for (let i = 0; i < 7; i++) {
      tracker.observeLogFrame(
        {
          level: "info",
          message: `[TCP] 172.19.96.1:${1000 + i} --> a.com:443 match Match using PROXY[${cfProxy.name}]`,
        },
        now + i * 30_000,
      );
    }
    // Spread 3 errors >60s apart (so burst threshold doesn't trip, ratio threshold does: 3/10 = 30%).
    for (let i = 0; i < 3; i++) {
      tracker.observeLogFrame(
        {
          level: "warning",
          message:
            "[TCP] dial PROXY (match Match/) 172.19.96.1:2000 --> b.com:443 error: nl.drive-dk.com:443 unexpected status: 521",
        },
        now + (i + 1) * 90_000,
      );
    }
    const s = tracker.score(cfProxy.name, now + 280_000);
    expect(s?.degraded).toBe(true);
    expect(s?.errors15m).toBe(3);
    expect(s?.successes15m).toBe(7);
  });

  it("propagates leaf failures to enclosing collapsed subgroups and overlays NodeView", () => {
    const now = 5_000_000;
    const tracker = new NodeHealthTracker(() => now);
    tracker.updateTopology({
      proxies: {
        PROXY: { name: "PROXY", type: "Selector", now: "AUTO", all: ["AUTO", "DE"], history: [] },
        AUTO: { name: "AUTO", type: "Selector", now: "DE", all: ["DE"], history: [] },
        DE: { name: "DE", type: "URLTest", now: "DE #1", all: ["DE #1", "DE #2"], history: [] },
        "DE #1": { name: "DE #1", type: "VLESS", history: [] },
        "DE #2": { name: "DE #2", type: "VLESS", history: [] },
      },
    });
    for (let i = 0; i < 3; i++) {
      tracker.observeLogFrame(
        {
          level: "warning",
          message:
            "[TCP] dial PROXY (match Match/) 172.19.96.1:3000 --> x.com:443 error: dial tcp 10.0.0.1:443: i/o timeout",
        },
        now + i * 1_000,
      );
    }
    const view: NodeView = {
      now: "AUTO",
      autoNow: "DE",
      all: [
        {
          name: "DE",
          type: "URLTest",
          delay: 90,
          history: [90],
          members: [
            { name: "DE #1", delay: 90, history: [90], active: true },
            { name: "DE #2", delay: 110, history: [110], active: false },
          ],
        },
      ],
    };
    const overlaid = tracker.overlayView(view, now + 3_000);
    expect(overlaid.all[0]?.runtimeHealth).toEqual({
      errors15m: 3,
      degraded: true,
      lastErrorKind: "timeout",
    });
    expect(overlaid.all[0]?.members?.[0]?.runtimeHealth?.degraded).toBe(true);
    expect(overlaid.all[0]?.members?.[1]?.runtimeHealth).toBeUndefined();
  });

  it("extracts leaf nodes from multi-hop chains, bracketed names, IPv6 endpoints, and ignores internal tier groups", () => {
    const now = 9_000_000;
    const tracker = new NodeHealthTracker(() => now);
    const v6Proxy: ProxyConfig = {
      name: "[NL] Amsterdam",
      type: "vless",
      server: "2001:db8::1",
      port: 443,
      uuid: "u-v6",
    };
    tracker.updateTopology(
      {
        proxies: {
          PROXY: { name: "PROXY", type: "Selector", now: "AUTO", all: ["AUTO"], history: [] },
          AUTO: {
            name: "AUTO",
            type: "Fallback",
            now: "AUTO-primary",
            all: ["AUTO-primary", "AUTO-backup"],
            history: [],
          },
          "AUTO-primary": {
            name: "AUTO-primary",
            type: "URLTest",
            now: "[NL] Amsterdam",
            all: ["[NL] Amsterdam", fastProxy.name],
            history: [],
          },
          "AUTO-backup": {
            name: "AUTO-backup",
            type: "URLTest",
            now: cfProxy.name,
            all: [cfProxy.name],
            history: [],
          },
          "[NL] Amsterdam": { name: "[NL] Amsterdam", type: "VLESS", history: [] },
          [fastProxy.name]: { name: fastProxy.name, type: "VLESS", history: [] },
          [cfProxy.name]: { name: cfProxy.name, type: "VLESS", history: [] },
        },
      },
      [v6Proxy, fastProxy, cfProxy],
    );

    // Multi-hop info logs: PROXY[AUTO][AUTO-primary][[NL] Amsterdam] and PROXY[AUTO][fastProxy]
    for (let i = 0; i < 8; i++) {
      tracker.observeLogFrame(
        {
          level: "info",
          message: `[TCP] 172.19.96.1:${4000 + i} --> a.com:443 match Match using PROXY[AUTO][AUTO-primary][[NL] Amsterdam]`,
        },
        now + i * 1_000,
      );
    }
    // Single dial error on IPv6 endpoint without parentheses (rule-less) + nested-paren rule
    tracker.observeLogFrame(
      {
        level: "warning",
        message:
          "[TCP] dial PROXY 172.19.96.1:5000 --> a.com:443 error: dial tcp [2001:db8::1]:443: i/o timeout",
      },
      now + 10_000,
    );
    tracker.observeLogFrame(
      {
        level: "warning",
        message:
          "[TCP] dial PROXY (match AND((DOMAIN-SUFFIX,a.com),(DST-PORT,443))) 172.19.96.1:5001 --> a.com:443 error: dial tcp [2001:db8::1]:443: i/o timeout",
      },
      now + 80_000,
    );

    const score = tracker.score("[NL] Amsterdam", now + 80_000);
    expect(score?.successes15m).toBe(8);
    expect(score?.errors15m).toBe(2);
    expect(score?.degraded).toBe(false);
    // Internal tier group must never be tracked as a node.
    expect(tracker.score("AUTO-primary", now + 80_000)).toBeNull();
    expect(tracker.score("AUTO-backup", now + 80_000)).toBeNull();
  });
});
