import {
  type ChannelPolicy,
  DEFAULT_SPEED_POLICY,
  type Proxy as ProxyConfig,
} from "@submerge/shared";
import * as yaml from "js-yaml";
import { describe, expect, it } from "vitest";
import { networkProfileSchema } from "../gateway/engine-settings.js";
import { buildDefaultConfig } from "./config.test-support.js";
import {
  buildMultiConfig,
  type ChannelConfigInput,
  type DirectChannelConfigInput,
} from "./multiConfig.js";

const px = (name: string, server = "ex.com", port = 443): ProxyConfig => ({
  name,
  type: "vless",
  server,
  port,
  uuid: "u",
});

const sticky: ChannelPolicy = {
  kind: "sticky",
  testUrl: "https://x/generate_204",
  intervalSec: 60,
  failureThreshold: 3,
  maxHoldHours: null,
  initialCriterion: "fastest",
};

const channel = (over: Partial<ChannelConfigInput>): ChannelConfigInput => ({
  target: "proxy",
  id: "default",
  groupName: "AUTO",
  isDefault: true,
  policy: DEFAULT_SPEED_POLICY,
  domains: [],
  cidrs: [],
  proxies: [],
  ...over,
});

const direct = (over: Partial<DirectChannelConfigInput> = {}): DirectChannelConfigInput => ({
  target: "direct",
  id: "direct",
  isDefault: false,
  domains: [],
  keywords: [],
  ruleProviders: [],
  geosite: [],
  geoip: [],
  cidrs: [],
  directPresets: { privateNetworks: true, localDomains: true },
  ...over,
});

// biome-ignore lint/suspicious/noExplicitAny: parsed yaml is untyped
const parse = (raw: string): Record<string, any> => yaml.load(raw) as Record<string, any>;

// The hidden speed-test rule prepended to every non-empty config (Phase 4c).
const PROBE_RULE = "DOMAIN,speed.cloudflare.com,PROBE";

describe("buildMultiConfig — single Default channel (byte-identity)", () => {
  it("reproduces the single-default output exactly", () => {
    const proxies = [px("A"), px("B")];
    const legacy = buildDefaultConfig(proxies, DEFAULT_SPEED_POLICY);
    const multi = buildMultiConfig([channel({ proxies })]);
    // The invariant: delegation makes these byte-for-byte identical.
    expect(multi).toBe(legacy);

    const cfg = parse(multi);
    const groups = cfg["proxy-groups"];
    expect(groups[0]).toMatchObject({ name: "PROXY", proxies: ["AUTO", "A", "B", "DIRECT"] });
    expect(groups[1]).toMatchObject({ name: "AUTO", type: "url-test", proxies: ["A", "B"] });
    expect(cfg.rules).toEqual([PROBE_RULE, "MATCH,PROXY"]);
  });
});

describe("buildMultiConfig — optimal policy", () => {
  it("emits the group as type select (controller-driven), not url-test", () => {
    const optimal: ChannelPolicy = {
      kind: "optimal",
      testUrl: "https://x/generate_204",
      intervalSec: 60,
    };
    const cfg = parse(
      buildMultiConfig([channel({ proxies: [px("A"), px("B")], policy: optimal })]),
    );
    // biome-ignore lint/suspicious/noExplicitAny: parsed yaml is untyped
    const groups = cfg["proxy-groups"] as any[];
    const auto = groups.find((g) => g.name === "AUTO");
    // The controller owns the pick for optimal, so AUTO must be a plain selector.
    expect(auto.type).toBe("select");
    expect(auto.proxies).toEqual(["A", "B"]);
  });

  it("collapsed url-test subgroups inherit the policy's interval + url (not the 300s default)", () => {
    const optimal: ChannelPolicy = {
      kind: "optimal",
      testUrl: "https://probe.example/gen_204",
      intervalSec: 10,
    };
    // Two same-named endpoints collapse into a url-test subgroup "A".
    const A1 = px("A", "a1.com");
    const A2 = px("A", "a2.com");
    const cfg = parse(buildMultiConfig([channel({ proxies: [A1, A2], policy: optimal })]));
    // biome-ignore lint/suspicious/noExplicitAny: parsed yaml is untyped
    const groups = cfg["proxy-groups"] as any[];
    const sub = groups.find((g) => g.name === "A");
    expect(sub.type).toBe("url-test");
    // The bug: non-speed policies used to pin subgroups to the 300 s default url/interval,
    // so members were measured far too rarely for the optimal ranking to be meaningful.
    expect(sub.interval).toBe(10);
    expect(sub.url).toBe("https://probe.example/gen_204");
    // optimal has no toleranceMs → the subgroup gets the default tolerance; always re-tests.
    expect(sub.tolerance).toBe(50);
    expect(sub.lazy).toBe(false);
  });
});

describe("buildMultiConfig — url-test subgroup tuning per policy kind", () => {
  const A1 = px("A", "a1.com");
  const A2 = px("A", "a2.com");
  const subOf = (policy: ChannelPolicy) => {
    const cfg = parse(buildMultiConfig([channel({ proxies: [A1, A2], policy })]));
    // biome-ignore lint/suspicious/noExplicitAny: parsed yaml is untyped
    return (cfg["proxy-groups"] as any[]).find((g) => g.name === "A");
  };

  it("sticky: subgroup inherits url+interval but gets the DEFAULT tolerance (no toleranceMs field)", () => {
    const sub = subOf({
      kind: "sticky",
      testUrl: "https://sticky.example/gen",
      intervalSec: 15,
      failureThreshold: 3,
      maxHoldHours: null,
      initialCriterion: "fastest",
    });
    expect(sub.type).toBe("url-test");
    expect(sub.url).toBe("https://sticky.example/gen");
    expect(sub.interval).toBe(15);
    expect(sub.tolerance).toBe(50); // sticky has no toleranceMs → default
    expect(sub.lazy).toBe(false);
  });

  it("manual: subgroup gets built-in defaults with lazy=true to avoid unpinned probe storms", () => {
    const sub = subOf({ kind: "manual", pinnedNode: "A", onFailure: "hold" });
    expect(sub.type).toBe("url-test");
    expect(sub.url).toBe("https://www.gstatic.com/generate_204");
    expect(sub.interval).toBe(300);
    expect(sub.tolerance).toBe(50);
    expect(sub.lazy).toBe(true);
  });

  it("deduplicates identical collapsed url-test subgroups across channels", () => {
    const x1 = px("Germany", "de1.com");
    const x2 = px("Germany", "de2.com");
    const cfg = parse(
      buildMultiConfig([
        channel({ policy: sticky, proxies: [x1, x2] }),
        channel({
          id: "media",
          groupName: "ch-media",
          isDefault: false,
          policy: sticky,
          domains: ["media.example"],
          proxies: [x1, x2],
        }),
      ]),
    );
    const groups = cfg["proxy-groups"] as Array<{ name: string; proxies: string[] }>;
    const germanyGroups = groups.filter((g) => g.name.includes("Germany"));
    expect(germanyGroups).toHaveLength(1);
    expect(germanyGroups[0]?.name).toBe("Germany");
    const media = groups.find((g) => g.name === "ch-media");
    expect(media?.proxies).toEqual(["Germany"]);
  });

  it("does not overwrite Default subgroup member names when another channel uses different tuning", () => {
    const x1 = px("DE", "de1.com");
    const x2 = px("DE", "de2.com");
    const cfg = parse(
      buildMultiConfig([
        channel({ policy: sticky, proxies: [x1, x2] }),
        channel({
          id: "work",
          groupName: "ch-work",
          isDefault: false,
          policy: { ...sticky, intervalSec: 15 },
          domains: ["work.example"],
          proxies: [x1, x2],
        }),
      ]),
    );
    expect((cfg.proxies as Array<{ name: string }>).map((p) => p.name)).toEqual(["DE #1", "DE #2"]);
    const groups = cfg["proxy-groups"] as Array<{ name: string; proxies: string[] }>;
    expect(groups.find((g) => g.name === "DE")?.proxies).toEqual(["DE #1", "DE #2"]);
    expect(groups.find((g) => g.name === "ch-work::DE")?.proxies).toEqual(["DE #1", "DE #2"]);
  });
});

describe("buildMultiConfig — default channel with a race subset (pool)", () => {
  it("defines + lists the whole inventory in PROXY while AUTO races only the pool", () => {
    const A = px("A", "a.com");
    const B = px("B", "b.com");
    const C = px("C", "c.com");
    // The Default DEFINES all three (the inventory) but RACES only [A, B] (the pool),
    // so C stays defined + pinged + manually selectable but isn't in the auto race.
    const cfg = parse(buildMultiConfig([channel({ proxies: [A, B, C], race: [A, B] })]));
    // biome-ignore lint/suspicious/noExplicitAny: parsed yaml is untyped
    const groups = cfg["proxy-groups"] as any[];
    const proxy = groups.find((g) => g.name === "PROXY");
    const auto = groups.find((g) => g.name === "AUTO");
    // biome-ignore lint/suspicious/noExplicitAny: parsed yaml is untyped
    expect(cfg.proxies.map((p: any) => p.name)).toEqual(["A", "B", "C"]);
    expect(proxy.proxies).toEqual(["AUTO", "A", "B", "C", "DIRECT"]);
    expect(auto.proxies).toEqual(["A", "B"]);
  });

  it("an empty race (empty pool → all) still races everything — byte-identity", () => {
    const A = px("A", "a.com");
    const B = px("B", "b.com");
    // race === proxies is the empty-pool case; AUTO must list every node.
    const cfg = parse(buildMultiConfig([channel({ proxies: [A, B], race: [A, B] })]));
    // biome-ignore lint/suspicious/noExplicitAny: parsed yaml is untyped
    const auto = (cfg["proxy-groups"] as any[]).find((g) => g.name === "AUTO");
    expect(auto.proxies).toEqual(["A", "B"]);
  });

  it("races by node name, not endpoint — a same-server:port twin isn't raced", () => {
    const A = px("A", "x.com");
    const A2 = px("A2", "x.com"); // distinct name, SAME server:port as A
    // Both are defined + selectable, but the pool selects only A.
    const cfg = parse(buildMultiConfig([channel({ proxies: [A, A2], race: [A] })]));
    // biome-ignore lint/suspicious/noExplicitAny: parsed yaml is untyped
    const groups = cfg["proxy-groups"] as any[];
    const proxy = groups.find((g) => g.name === "PROXY");
    const auto = groups.find((g) => g.name === "AUTO");
    expect(proxy.proxies).toEqual(["AUTO", "A", "A2", "DIRECT"]);
    expect(auto.proxies).toEqual(["A"]); // endpoint-keyed matching would leak A2 here
  });
});

describe("buildMultiConfig — multiple channels", () => {
  it("shares a node across channels and routes non-default domains", () => {
    const A = px("A", "a.com");
    const B = px("B", "b.com");
    const C = px("C", "c.com");
    const raw = buildMultiConfig([
      channel({ proxies: [A, B] }),
      channel({
        id: "media",
        groupName: "ch-media",
        isDefault: false,
        policy: sticky,
        domains: ["youtube.com"],
        proxies: [B, C],
      }),
    ]);
    const cfg = parse(raw);

    // A, B, C each defined once; B is shared between the two channels.
    // biome-ignore lint/suspicious/noExplicitAny: parsed yaml is untyped
    expect(cfg.proxies.map((p: any) => p.name)).toEqual(["A", "B", "C"]);

    const groups = cfg["proxy-groups"];
    // biome-ignore lint/suspicious/noExplicitAny: parsed yaml is untyped
    const proxy = groups.find((g: any) => g.name === "PROXY");
    // biome-ignore lint/suspicious/noExplicitAny: parsed yaml is untyped
    const auto = groups.find((g: any) => g.name === "AUTO");
    // biome-ignore lint/suspicious/noExplicitAny: parsed yaml is untyped
    const media = groups.find((g: any) => g.name === "ch-media");
    expect(auto.type).toBe("url-test");
    expect(auto.proxies).toEqual(["A", "B"]);
    expect(media.type).toBe("select");
    expect(media.proxies).toEqual(["B", "C"]);

    // PROXY is the manual-override selector surfaced on the web Nodes screen —
    // it must reflect only the Default channel's own options, never a routing
    // group like ch-media (that's reached via the DOMAIN-SUFFIX rule below, not
    // through PROXY, and must not appear as a selectable "node").
    expect(proxy.proxies).toEqual(["AUTO", "A", "B", "DIRECT"]);
    expect(proxy.proxies).not.toContain("ch-media");

    expect(cfg.rules).toEqual([PROBE_RULE, "DOMAIN-SUFFIX,youtube.com,ch-media", "MATCH,PROXY"]);
    // The routing group itself must still exist — only its listing inside
    // PROXY is removed, not the group or the rule that targets it.
    expect(media).toBeDefined();
  });

  it("does not replace a routed profile with an earlier same-address profile", () => {
    const first = { ...px("First", "shared.example"), uuid: "first" };
    const routed = { ...px("Routed", "shared.example"), uuid: "routed" };
    const other = px("Other", "other.example");
    const cfg = parse(
      buildMultiConfig([
        channel({ proxies: [first, routed, other] }),
        channel({
          id: "media",
          groupName: "ch-media",
          isDefault: false,
          policy: sticky,
          domains: ["youtube.com"],
          proxies: [routed, other],
        }),
      ]),
    );
    // biome-ignore lint/suspicious/noExplicitAny: parsed yaml is untyped
    const media = (cfg["proxy-groups"] as any[]).find((group) => group.name === "ch-media");

    expect(media.proxies).toEqual(["Routed", "Other"]);
  });

  it("keeps same-name collapse per channel while still sharing endpoints", () => {
    const x1 = px("X", "x1.com");
    const x2 = px("X", "x2.com");
    const raw = buildMultiConfig([
      channel({ proxies: [x1, x2] }),
      channel({
        id: "media",
        groupName: "ch-media",
        isDefault: false,
        policy: sticky,
        domains: [],
        proxies: [x1],
      }),
    ]);
    const cfg = parse(raw);
    const groups = cfg["proxy-groups"];

    // Default collapses the two same-named endpoints into a subgroup.
    // biome-ignore lint/suspicious/noExplicitAny: parsed yaml is untyped
    const auto = groups.find((g: any) => g.name === "AUTO");
    expect(auto.proxies).toEqual(["X"]);
    // biome-ignore lint/suspicious/noExplicitAny: parsed yaml is untyped
    const sub = groups.find((g: any) => g.name === "X");
    expect(sub.type).toBe("url-test");
    expect(sub.proxies).toEqual(["X #1", "X #2"]);

    // media references only the shared x1 endpoint — the collapse doesn't leak in.
    // biome-ignore lint/suspicious/noExplicitAny: parsed yaml is untyped
    const media = groups.find((g: any) => g.name === "ch-media");
    expect(media.proxies).toEqual(["X #1"]);
    // Endpoints defined once, shared by index.
    // biome-ignore lint/suspicious/noExplicitAny: parsed yaml is untyped
    expect(cfg.proxies.map((p: any) => p.name)).toEqual(["X #1", "X #2"]);
  });

  it("falls back to MATCH,DIRECT when no channel has any proxies", () => {
    const raw = buildMultiConfig([
      channel({ proxies: [] }),
      channel({
        id: "media",
        groupName: "ch-media",
        isDefault: false,
        policy: sticky,
        domains: ["youtube.com"],
        proxies: [],
      }),
    ]);
    const cfg = parse(raw);
    expect(cfg.proxies).toEqual([]);
    expect(cfg.rules).toEqual(["MATCH,DIRECT"]);
  });

  it("emits DOMAIN-KEYWORD rules for a channel's keywords", () => {
    const A = px("A", "a.com");
    const B = px("B", "b.com");
    const cfg = parse(
      buildMultiConfig([
        channel({ proxies: [A] }),
        channel({
          id: "ads",
          groupName: "ch-ads",
          isDefault: false,
          policy: sticky,
          keywords: ["doubleclick", "adservice"],
          proxies: [B],
        }),
      ]),
    );
    expect(cfg.rules).toEqual([
      PROBE_RULE,
      "DOMAIN-KEYWORD,doubleclick,ch-ads",
      "DOMAIN-KEYWORD,adservice,ch-ads",
      "MATCH,PROXY",
    ]);
  });

  it("emits a rule-providers entry + a RULE-SET rule for an external provider", () => {
    const A = px("A", "a.com");
    const B = px("B", "b.com");
    const cfg = parse(
      buildMultiConfig([
        channel({ proxies: [A] }),
        channel({
          id: "ads",
          groupName: "ch-ads",
          isDefault: false,
          policy: sticky,
          ruleProviders: [{ url: "https://example.com/ads.yaml", behavior: "classical" }],
          proxies: [B],
        }),
      ]),
    );
    const providers = cfg["rule-providers"] as Record<string, Record<string, unknown>>;
    const names = Object.keys(providers);
    expect(names).toHaveLength(1);
    const name = names[0] as string;
    expect(name.startsWith("rp-")).toBe(true);
    expect(providers[name]).toMatchObject({
      type: "http",
      url: "https://example.com/ads.yaml",
      behavior: "classical",
      format: "yaml",
      proxy: "DIRECT",
    });
    expect(providers[name]?.path).toBe(`./providers/${name}.yaml`);
    expect(cfg.rules).toEqual([PROBE_RULE, `RULE-SET,${name},ch-ads`, "MATCH,PROXY"]);
  });

  it("dedupes an identical provider across channels into one def with two RULE-SET rules", () => {
    const A = px("A", "a.com");
    const B = px("B", "b.com");
    const ref = { url: "https://example.com/list.mrs", behavior: "domain" } as const;
    const cfg = parse(
      buildMultiConfig([
        channel({ proxies: [A] }),
        channel({
          id: "c1",
          groupName: "ch-c1",
          isDefault: false,
          policy: sticky,
          ruleProviders: [ref],
          proxies: [B],
        }),
        channel({
          id: "c2",
          groupName: "ch-c2",
          isDefault: false,
          policy: sticky,
          ruleProviders: [ref],
          proxies: [B],
        }),
      ]),
    );
    const providers = cfg["rule-providers"] as Record<string, unknown>;
    expect(Object.keys(providers)).toHaveLength(1);
    const name = Object.keys(providers)[0] as string;
    // One shared def, but each channel gets its own RULE-SET line to its own group.
    expect(cfg.rules).toEqual([
      PROBE_RULE,
      `RULE-SET,${name},ch-c1`,
      `RULE-SET,${name},ch-c2`,
      "MATCH,PROXY",
    ]);
  });

  it("omits the rule-providers key entirely when no channel has a provider", () => {
    const cfg = parse(buildMultiConfig([channel({ proxies: [px("A")] })]));
    expect(cfg["rule-providers"]).toBeUndefined();
  });

  it("emits GEOSITE/GEOIP rules and turns on geodata when a channel uses geo", () => {
    const cfg = parse(
      buildMultiConfig([
        channel({ proxies: [px("A")] }),
        channel({
          id: "geo",
          groupName: "ch-geo",
          isDefault: false,
          policy: sticky,
          geosite: ["youtube"],
          geoip: ["RU"],
          proxies: [px("B", "b.com")],
        }),
      ]),
    );
    expect(cfg.rules).toEqual([
      PROBE_RULE,
      "GEOSITE,youtube,ch-geo",
      "GEOIP,RU,ch-geo,no-resolve",
      "MATCH,PROXY",
    ]);
    expect(cfg["geodata-mode"]).toBe(true);
    expect(cfg["geox-url"].geosite).toContain("geosite.dat");
  });

  it("emits valid IPv4/IPv6 CIDRs at channel priority without no-resolve", () => {
    const cfg = parse(
      buildMultiConfig([
        channel({ proxies: [px("A")] }),
        channel({
          id: "local",
          groupName: "ch-local",
          isDefault: false,
          policy: sticky,
          domains: ["local"],
          cidrs: ["10.0.0.0/8", "not-a-cidr", "2001:db8::/32"],
          proxies: [px("B", "b.com")],
        }),
        channel({
          id: "later",
          groupName: "ch-later",
          isDefault: false,
          policy: sticky,
          domains: ["later.example"],
          cidrs: ["192.168.0.0/16"],
          proxies: [px("C", "c.com")],
        }),
      ]),
    );

    expect(cfg.rules).toEqual([
      PROBE_RULE,
      "DOMAIN-SUFFIX,local,ch-local",
      "IP-CIDR,10.0.0.0/8,ch-local",
      "IP-CIDR6,2001:db8::/32,ch-local",
      "DOMAIN-SUFFIX,later.example,ch-later",
      "IP-CIDR,192.168.0.0/16,ch-later",
      "MATCH,PROXY",
    ]);
    expect(
      cfg.rules.every(
        (rule: string) => !rule.startsWith("IP-CIDR") || !rule.includes("no-resolve"),
      ),
    ).toBe(true);
  });

  it("keeps a geo-free config free of any geodata keys", () => {
    const cfg = parse(buildMultiConfig([channel({ proxies: [px("A")] })]));
    expect(cfg["geodata-mode"]).toBeUndefined();
    expect(cfg["geox-url"]).toBeUndefined();
  });

  it("keeps a collapsed subgroup name distinct from a same-name proxy contributed by another channel", () => {
    // Default's restricted pool has two distinct endpoints sharing the name "X" —
    // groupProxies collapses them, and the Default channel keeps the bare base
    // name, so the subgroup is named "X" (see allocateSubGroupName).
    const x1 = px("X", "x1.com");
    const x2 = px("X", "x2.com");
    // A later channel independently contributes a THIRD, distinct "X" endpoint
    // that doesn't collapse (it's the only "X" in its own pool) — so it stays a
    // bare proxy literally named "X". Without the joint-namespace guard this
    // proxy and the "X" subgroup would share a name, which mihomo rejects.
    const x3 = px("X", "x3.com");
    const raw = buildMultiConfig([
      channel({ proxies: [x1, x2] }),
      channel({
        id: "media",
        groupName: "ch-media",
        isDefault: false,
        policy: sticky,
        domains: [],
        proxies: [x3],
      }),
    ]);
    const cfg = parse(raw);
    // biome-ignore lint/suspicious/noExplicitAny: parsed yaml is untyped
    const proxyNames: string[] = cfg.proxies.map((p: any) => p.name);
    // biome-ignore lint/suspicious/noExplicitAny: parsed yaml is untyped
    const groupNames: string[] = cfg["proxy-groups"].map((g: any) => g.name);

    // The two namespaces must be jointly unique — no name may appear in both.
    const overlap = proxyNames.filter((n) => groupNames.includes(n));
    expect(overlap).toEqual([]);

    // Each namespace stays internally unique too (structurally valid config).
    expect(new Set(proxyNames).size).toBe(proxyNames.length);
    expect(new Set(groupNames).size).toBe(groupNames.length);

    // The collapsed subgroup still exists (renamed out of the way of "X"),
    // and the media channel's bare proxy still resolves to "X".
    // biome-ignore lint/suspicious/noExplicitAny: parsed yaml is untyped
    const media = cfg["proxy-groups"].find((g: any) => g.name === "ch-media");
    expect(media.proxies).toEqual(["X"]);
  });
});

describe("buildMultiConfig — domain validation listener", () => {
  const listener = {
    listen: "0.0.0.0",
    port: 7891,
    password: "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG",
    targetGroupName: "ch-media",
  };

  it("forces an authenticated private HTTP listener directly into the selected group", () => {
    const cfg = parse(
      buildMultiConfig(
        [
          channel({ proxies: [px("A", "a.example")] }),
          channel({
            id: "media",
            groupName: "ch-media",
            isDefault: false,
            policy: sticky,
            domains: [],
            proxies: [px("B", "b.example")],
          }),
        ],
        "panel-secret",
        listener,
      ),
    );

    expect(cfg.listeners).toEqual([
      {
        name: "submerge-domain-validation",
        type: "http",
        listen: "0.0.0.0",
        port: 7891,
        users: [
          {
            username: "submerge-domain-validation",
            password: listener.password,
          },
        ],
        proxy: "ch-media",
      },
    ]);
  });

  it("rejects missing and DIRECT-fallback target groups", () => {
    expect(() =>
      buildMultiConfig([channel({ proxies: [px("A")] })], "panel-secret", listener),
    ).toThrow("validation target group is unavailable");

    expect(() =>
      buildMultiConfig(
        [
          channel({ proxies: [px("A")] }),
          channel({
            id: "media",
            groupName: "ch-media",
            isDefault: false,
            policy: sticky,
            domains: [],
            proxies: [],
          }),
        ],
        "panel-secret",
        listener,
      ),
    ).toThrow("validation target group is unavailable");
  });
});

describe("buildMultiConfig — managed local domain rules", () => {
  const managedRules = { targetGroupName: "ch-media" };

  it("emits the code-owned file provider before user routing rules", () => {
    const cfg = parse(
      buildMultiConfig(
        [
          channel({ proxies: [px("A", "a.example")] }),
          channel({
            id: "media",
            groupName: "ch-media",
            isDefault: false,
            policy: sticky,
            domains: ["existing.example"],
            proxies: [px("B", "b.example")],
          }),
        ],
        "panel-secret",
        undefined,
        managedRules,
      ),
    );

    expect(cfg["rule-providers"]).toEqual({
      "submerge-custom": {
        type: "file",
        behavior: "domain",
        format: "text",
        path: "./domain-rules/custom.txt",
      },
    });
    expect(cfg.rules).toEqual([
      PROBE_RULE,
      "RULE-SET,submerge-custom,ch-media",
      "DOMAIN-SUFFIX,existing.example,ch-media",
      "MATCH,PROXY",
    ]);
  });

  it("keeps external providers alongside the managed provider", () => {
    const cfg = parse(
      buildMultiConfig(
        [
          channel({ proxies: [px("A", "a.example")] }),
          channel({
            id: "media",
            groupName: "ch-media",
            isDefault: false,
            policy: sticky,
            ruleProviders: [{ url: "https://example.com/existing.txt", behavior: "domain" }],
            proxies: [px("B", "b.example")],
          }),
        ],
        "panel-secret",
        undefined,
        managedRules,
      ),
    );

    const providerNames = Object.keys(cfg["rule-providers"]);
    expect(providerNames).toHaveLength(2);
    expect(cfg["rule-providers"]["submerge-custom"]).toMatchObject({
      type: "file",
      path: "./domain-rules/custom.txt",
    });
    const externalProviderName = providerNames.find((name) => name.startsWith("rp-"));
    expect(externalProviderName).toBeDefined();
    expect(cfg.rules).toEqual([
      PROBE_RULE,
      "RULE-SET,submerge-custom,ch-media",
      `RULE-SET,${externalProviderName},ch-media`,
      "MATCH,PROXY",
    ]);
  });

  it("rejects a missing or DIRECT-fallback target group", () => {
    expect(() =>
      buildMultiConfig([channel({ proxies: [px("A")] })], "panel-secret", undefined, managedRules),
    ).toThrow("managed domain rules target group is unavailable");

    expect(() =>
      buildMultiConfig(
        [
          channel({ proxies: [px("A")] }),
          channel({
            id: "media",
            groupName: "ch-media",
            isDefault: false,
            policy: sticky,
            domains: [],
            proxies: [],
          }),
        ],
        "panel-secret",
        undefined,
        managedRules,
      ),
    ).toThrow("managed domain rules target group is unavailable");
  });
});

describe("buildMultiConfig — native Direct channel", () => {
  it("protects every config shape from an upstream fake-IP resolver", () => {
    const expectedDns = {
      enable: true,
      ipv6: false,
      "enhanced-mode": "redir-host",
      nameserver: ["system"],
      fallback: ["https://1.1.1.1/dns-query", "https://8.8.8.8/dns-query"],
      "fallback-lazy-query": true,
      "fallback-filter": {
        geoip: false,
        ipcidr: ["198.18.0.0/15"],
      },
    };

    const configs = [
      buildMultiConfig([channel({ proxies: [px("A")] }), direct()]),
      buildMultiConfig([channel({ proxies: [px("A")] })]),
      buildMultiConfig([channel({ proxies: [] })]),
    ];

    for (const raw of configs) expect(parse(raw).dns).toEqual(expectedDns);
  });

  it("emits both built-in presets in exact order without creating a group", () => {
    const cfg = parse(buildMultiConfig([channel({ proxies: [px("A")] }), direct()]));

    expect(cfg.rules).toEqual([
      PROBE_RULE,
      "DOMAIN-SUFFIX,localhost,DIRECT",
      "DOMAIN-SUFFIX,local,DIRECT",
      "DOMAIN-SUFFIX,lan,DIRECT",
      "DOMAIN-SUFFIX,home.arpa,DIRECT",
      "IP-CIDR,10.0.0.0/8,DIRECT",
      "IP-CIDR,100.64.0.0/10,DIRECT",
      "IP-CIDR,127.0.0.0/8,DIRECT",
      "IP-CIDR,169.254.0.0/16,DIRECT",
      "IP-CIDR,172.16.0.0/12,DIRECT",
      "IP-CIDR,192.168.0.0/16,DIRECT",
      "IP-CIDR6,::1/128,DIRECT",
      "IP-CIDR6,fc00::/7,DIRECT",
      "IP-CIDR6,fe80::/10,DIRECT",
      "MATCH,PROXY",
    ]);
    expect(cfg.rules.every((rule: string) => !rule.includes("no-resolve"))).toBe(true);
    expect(cfg["proxy-groups"].some((group: { name: string }) => group.name === "direct")).toBe(
      false,
    );
    const proxyGroup = cfg["proxy-groups"].find(
      (group: { name: string }) => group.name === "PROXY",
    );
    expect(proxyGroup.proxies.filter((name: string) => name === "DIRECT")).toHaveLength(1);
  });

  it("targets every custom matcher family at DIRECT and skips invalid tolerant CIDRs", () => {
    const cfg = parse(
      buildMultiConfig([
        channel({ proxies: [px("A")] }),
        direct({
          directPresets: { privateNetworks: false, localDomains: false },
          keywords: ["internal"],
          domains: ["dev.example"],
          ruleProviders: [{ url: "https://example.com/direct.yaml", behavior: "classical" }],
          geosite: ["private"],
          geoip: ["LAN"],
          cidrs: ["10.20.0.0/16", "broken", "2001:db8::/32"],
        }),
      ]),
    );
    const providerName = Object.keys(cfg["rule-providers"])[0] as string;
    expect(cfg.rules).toEqual([
      PROBE_RULE,
      "DOMAIN-KEYWORD,internal,DIRECT",
      "DOMAIN-SUFFIX,dev.example,DIRECT",
      `RULE-SET,${providerName},DIRECT`,
      "GEOSITE,private,DIRECT",
      "GEOIP,LAN,DIRECT,no-resolve",
      "IP-CIDR,10.20.0.0/16,DIRECT",
      "IP-CIDR6,2001:db8::/32,DIRECT",
      "MATCH,PROXY",
    ]);
    expect(cfg["rule-providers"][providerName]).toMatchObject({ proxy: "DIRECT" });
    expect(cfg["geodata-mode"]).toBe(true);
  });

  it("keeps proxy exceptions ahead of broad Direct rules and bases MATCH on proxy channels only", () => {
    const cfg = parse(
      buildMultiConfig([
        channel({ proxies: [px("A")] }),
        direct({
          directPresets: { privateNetworks: false, localDomains: false },
          domains: ["first.example"],
        }),
        channel({
          target: "proxy",
          id: "later",
          groupName: "ch-later",
          isDefault: false,
          policy: sticky,
          domains: ["later.example"],
          proxies: [px("B", "b.example")],
        }),
      ]),
    );
    expect(cfg.rules).toEqual([
      PROBE_RULE,
      "DOMAIN-SUFFIX,later.example,ch-later",
      "DOMAIN-SUFFIX,first.example,DIRECT",
      "MATCH,PROXY",
    ]);

    const directOnly = parse(
      buildMultiConfig([
        channel({ proxies: [px("A")] }),
        direct({
          directPresets: { privateNetworks: false, localDomains: false },
          domains: ["direct.example"],
        }),
      ]),
    );
    expect(directOnly.rules.at(-1)).toBe("MATCH,PROXY");
  });

  it("treats an enabled empty Direct as a no-op and built-ins alone as geo-free", () => {
    const cfg = parse(
      buildMultiConfig([
        channel({ proxies: [px("A")] }),
        direct({ directPresets: { privateNetworks: false, localDomains: false } }),
      ]),
    );
    expect(cfg.rules).toEqual([PROBE_RULE, "MATCH,PROXY"]);
    expect(cfg["rule-providers"]).toBeUndefined();
    expect(cfg["geodata-mode"]).toBeUndefined();

    const builtins = parse(buildMultiConfig([channel({ proxies: [px("A")] }), direct()]));
    expect(builtins["geodata-mode"]).toBeUndefined();
    expect(builtins["geox-url"]).toBeUndefined();
  });

  it("keeps the zero-exit safety config minimal regardless of Direct settings", () => {
    const cfg = parse(
      buildMultiConfig([
        channel({ proxies: [] }),
        direct({
          domains: ["ignored.example"],
          ruleProviders: [{ url: "https://example.com/direct.yaml", behavior: "classical" }],
          geosite: ["private"],
        }),
      ]),
    );
    expect(cfg.rules).toEqual(["MATCH,DIRECT"]);
    expect(cfg["rule-providers"]).toBeUndefined();
    expect(cfg["geodata-mode"]).toBeUndefined();
  });
});

describe("buildMultiConfig — REALITY defaults", () => {
  it("enables support-x25519mlkem768 by default on REALITY proxies while respecting explicit values", () => {
    const realityDefault: ProxyConfig = {
      ...px("RealityDefault", "1.1.1.1"),
      tls: true,
      "reality-opts": { "public-key": "pk-a", "short-id": "aa" },
    };
    const realityOptOut: ProxyConfig = {
      ...px("RealityOptOut", "1.1.1.2"),
      tls: true,
      "reality-opts": {
        "public-key": "pk-b",
        "short-id": "bb",
        "support-x25519mlkem768": false,
      },
    };
    const realitySubA: ProxyConfig = {
      ...px("DupReality", "1.1.1.3"),
      tls: true,
      "reality-opts": { "public-key": "pk-c", "short-id": "cc" },
    };
    const realitySubB: ProxyConfig = {
      ...px("DupReality", "1.1.1.4"),
      tls: true,
      "reality-opts": { "public-key": "pk-d", "short-id": "dd", "support-x25519mlkem768": true },
    };
    const realityNullFlag: ProxyConfig = {
      ...px("RealityNull", "1.1.1.5"),
      tls: true,
      "reality-opts": {
        "public-key": "pk-e",
        "short-id": "ee",
        "support-x25519mlkem768": null,
      },
    };
    const emptyRealityPlaceholder: ProxyConfig = {
      ...px("EmptyReality", "1.1.1.6"),
      tls: true,
      "reality-opts": {},
    };
    const plainTls: ProxyConfig = {
      ...px("PlainTls", "1.1.1.7"),
      tls: true,
    };

    const cfg = parse(
      buildMultiConfig([
        channel({
          proxies: [
            realityDefault,
            realityOptOut,
            realitySubA,
            realitySubB,
            realityNullFlag,
            emptyRealityPlaceholder,
            plainTls,
          ],
        }),
      ]),
    );
    const byName = new Map(
      (cfg.proxies as Array<Record<string, unknown>>).map((proxy) => [String(proxy.name), proxy]),
    );

    expect(byName.get("RealityDefault")?.["reality-opts"]).toEqual({
      "public-key": "pk-a",
      "short-id": "aa",
      "support-x25519mlkem768": true,
    });
    expect(byName.get("RealityOptOut")?.["reality-opts"]).toEqual({
      "public-key": "pk-b",
      "short-id": "bb",
      "support-x25519mlkem768": false,
    });
    expect(byName.get("DupReality #1")?.["reality-opts"]).toEqual({
      "public-key": "pk-c",
      "short-id": "cc",
      "support-x25519mlkem768": true,
    });
    expect(byName.get("DupReality #2")?.["reality-opts"]).toEqual({
      "public-key": "pk-d",
      "short-id": "dd",
      "support-x25519mlkem768": true,
    });
    expect(byName.get("RealityNull")?.["reality-opts"]).toEqual({
      "public-key": "pk-e",
      "short-id": "ee",
      "support-x25519mlkem768": true,
    });
    expect(byName.get("EmptyReality")?.["reality-opts"]).toEqual({});
    expect(byName.get("PlainTls")?.["reality-opts"]).toBeUndefined();
    // Must not mutate caller-owned proxy snapshots.
    expect(realityDefault["reality-opts"]).toEqual({ "public-key": "pk-a", "short-id": "aa" });

    // Gateway mode preserves both outbound interface binding and defaulted REALITY opts.
    const gatewayCfg = parse(
      buildMultiConfig(
        [channel({ proxies: [realityDefault] })],
        "secret",
        undefined,
        undefined,
        networkProfileSchema.parse({ profile: "gateway" }),
      ),
    );
    expect(gatewayCfg.proxies[0]).toMatchObject({
      name: "RealityDefault",
      "interface-name": "eth0",
      "client-fingerprint": "chrome",
      "reality-opts": {
        "public-key": "pk-a",
        "short-id": "aa",
        "support-x25519mlkem768": true,
      },
    });
  });

  it("emits mihomo best-practice engine defaults, sniffer, expected-status, and per-proxy client-fingerprint", () => {
    const tlsNoFp: ProxyConfig = { ...px("TlsDefault", "2.2.2.1"), tls: true };
    const tlsRandomized: ProxyConfig = {
      ...px("TlsRand", "2.2.2.2"),
      tls: true,
      "client-fingerprint": "randomized",
    };
    const tlsQq: ProxyConfig = {
      ...px("TlsQq", "2.2.2.3"),
      tls: true,
      "client-fingerprint": "qq",
    };
    const trojanNoTlsFlag: ProxyConfig = {
      name: "TrojanImplicit",
      type: "trojan",
      server: "2.2.2.4",
      port: 443,
      password: "pw",
    };
    const plainSs: ProxyConfig = {
      name: "PlainSs",
      type: "ss",
      server: "2.2.2.5",
      port: 8388,
      cipher: "aes-128-gcm",
      password: "pw",
    };

    const cfg = parse(
      buildMultiConfig([
        channel({
          proxies: [tlsNoFp, tlsRandomized, tlsQq, trojanNoTlsFlag, plainSs],
          policy: {
            kind: "speed",
            testUrl: "https://www.gstatic.com/generate_204",
            intervalSec: 120,
            toleranceMs: 50,
            reevaluateWhileHealthy: true,
          },
        }),
      ]),
    );

    expect(cfg["unified-delay"]).toBe(true);
    expect(cfg["tcp-concurrent"]).toBe(true);
    expect(cfg["find-process-mode"]).toBe("off");
    expect(cfg["keep-alive-idle"]).toBe(15);
    expect(cfg["keep-alive-interval"]).toBe(15);
    expect(cfg["geodata-loader"]).toBe("memconservative");
    expect(cfg["global-client-fingerprint"]).toBeUndefined();
    expect(cfg.profile).toEqual({ "store-selected": true });
    expect(cfg.sniffer).toMatchObject({
      enable: true,
      "force-dns-mapping": true,
      "parse-pure-ip": true,
      "override-destination": true,
    });

    const auto = (cfg["proxy-groups"] as Array<Record<string, unknown>>).find(
      (g) => g.name === "AUTO",
    );
    expect(auto?.["expected-status"]).toBe("204");

    const byName = new Map(
      (cfg.proxies as Array<Record<string, unknown>>).map((proxy) => [String(proxy.name), proxy]),
    );
    expect(byName.get("TlsDefault")?.["client-fingerprint"]).toBe("chrome");
    expect(byName.get("TlsRand")?.["client-fingerprint"]).toBe("random");
    expect(byName.get("TlsQq")?.["client-fingerprint"]).toBe("qq");
    expect(byName.get("TrojanImplicit")?.["client-fingerprint"]).toBe("chrome");
    expect(byName.get("PlainSs")?.["client-fingerprint"]).toBeUndefined();
  });

  it("emits fallback over primary/backup url-test tiers for speed channels and orders primaries first for select", () => {
    const primaryA = px("NL ⚡", "1.1.1.1");
    const backupA = px("NL · запас", "2.2.2.2");
    const backupNames = new Set(["NL · запас"]);

    const speedCfg = parse(
      buildMultiConfig([
        channel({
          proxies: [backupA, primaryA],
          backupNames,
        }),
      ]),
    );
    const speedGroups = speedCfg["proxy-groups"] as Array<{
      name: string;
      type: string;
      lazy?: boolean;
      proxies: string[];
    }>;
    expect(speedGroups.find((g) => g.name === "AUTO")).toMatchObject({
      type: "fallback",
      proxies: ["AUTO-primary", "AUTO-backup"],
    });
    expect(speedGroups.find((g) => g.name === "AUTO-primary")).toMatchObject({
      type: "url-test",
      proxies: ["NL ⚡"],
    });
    expect(speedGroups.find((g) => g.name === "AUTO-backup")).toMatchObject({
      type: "url-test",
      lazy: true,
      proxies: ["NL · запас"],
    });

    const selectCfg = parse(
      buildMultiConfig([
        channel({
          policy: sticky,
          proxies: [backupA, primaryA],
          backupNames,
        }),
      ]),
    );
    const selectGroups = selectCfg["proxy-groups"] as Array<{
      name: string;
      type: string;
      proxies: string[];
    }>;
    expect(selectGroups.find((g) => g.name === "AUTO")).toMatchObject({
      type: "select",
      proxies: ["NL ⚡", "NL · запас"],
    });
  });
});
