// Generate a multi-channel mihomo config.yaml. The default channel owns the
// canonical, unprefixed proxy and group names.
import { createHash } from "node:crypto";
import { isIP } from "node:net";
import {
  type ChannelPolicy,
  cidrVersion,
  type DefaultRoute,
  type DirectPresetSettings,
  PROBE_GROUP,
  type Proxy as ProxyConfig,
  PSEUDO_NODE_SET,
  publishedRuleFile,
  type RuleProviderFormat,
  type RuleProviderRef,
  ruleProviderFormat,
  SPEED_TEST_HOST,
} from "@submerge/shared";
import * as yaml from "js-yaml";
import { env } from "../../config/env.js";
import { proxyFingerprint } from "../../lib/proxy-identity.js";
import type { GatewayProfile, NetworkProfile } from "../gateway/engine-settings.js";
import { dedupeNames, groupProxies, type UrlTestTuning, urlTestTuning } from "./config.js";

interface MatcherConfigInput {
  id: string;
  isDefault: boolean;
  domains: string[];
  keywords?: string[];
  ruleProviders?: RuleProviderRef[];
  geosite?: string[];
  geoip?: string[];
  cidrs: string[];
}

export interface ProxyChannelConfigInput extends MatcherConfigInput {
  target: "proxy";
  defaultRoute?: DefaultRoute;
  groupName: string; // "AUTO" for the default channel, "ch-<id>" otherwise (groupNameFor)
  policy: ChannelPolicy;
  // The proxies this channel DEFINES + contributes to PROXY. The default channel is
  // fed the full inventory here so every node is defined + pinged + manually
  // selectable; other channels get their pool.
  proxies: ProxyConfig[];
  // The subset this channel's group actually RACES (empty pool = all). When omitted,
  // the group races everything in `proxies` (back-compat / byte-identity). Lets the
  // default define the whole inventory in `proxies` while AUTO races only the pool.
  race?: ProxyConfig[];
  // Optional set of node/collapsed-group names marked as backup tier. When a
  // channel has both primary and backup members: speed emits a `fallback` group
  // over `<group>-primary` and `<group>-backup`; select policies list primaries first.
  backupNames?: ReadonlySet<string>;
}

export interface DirectChannelConfigInput extends MatcherConfigInput {
  target: "direct";
  id: "direct";
  isDefault: false;
  directPresets: DirectPresetSettings;
}

export type ChannelConfigInput = ProxyChannelConfigInput | DirectChannelConfigInput;

export const DOMAIN_VALIDATION_LISTENER_NAME = "submerge-domain-validation";
export const DOMAIN_VALIDATION_USERNAME = "submerge-domain-validation";

export interface DomainValidationListenerInput {
  listen: string;
  port: number;
  password: string;
  targetGroupName: string;
}

export const MANAGED_DOMAIN_RULE_PROVIDER_NAME = "submerge-custom";
export const MANAGED_DOMAIN_RULE_PROVIDER_PATH = "./domain-rules/custom.txt";

export interface ManagedDomainRulesProviderInput {
  targetGroupName: string;
}

// A channel's top-level member is either a shared proxy (referenced by its index
// into the global proxy list, so the final post-dedupe name resolves) or a
// channel-scoped collapsed subgroup (referenced by its unique group name). Each
// carries `raceName` — the ORIGINAL node name (a single's `name`, a subgroup's
// collapsed base) — so a channel's `race` subset (resolved by name in the pool,
// see resolveChannelProxies) matches back by the same key, not by endpoint (two
// distinct nodes can share a server:port).
type TopLevelRef =
  | { kind: "proxy"; flatIndex: number; raceName: string }
  | { kind: "subgroup"; name: string; raceName: string };

interface SubGroupSpec {
  name: string;
  memberFlatIndices: number[];
  tuning: UrlTestTuning;
}

interface ChannelBuild {
  channel: ProxyChannelConfigInput;
  topLevel: TopLevelRef[];
}

// A collapsed subgroup name must be globally unique. The default channel keeps
// the bare base name (byte-identity); every other channel is namespaced by its
// group name so two channels collapsing the same base can't collide.
function allocateSubGroupName(
  used: Set<string>,
  channel: ProxyChannelConfigInput,
  base: string,
): string {
  const candidate = channel.isDefault ? base : `${channel.groupName}::${base}`;
  let name = candidate;
  if (used.has(name)) {
    let n = 2;
    while (used.has(`${candidate}-${n}`)) n++;
    name = `${candidate}-${n}`;
  }
  used.add(name);
  return name;
}

// Raw proxy names that will land in the flat proxy list untouched by subgroup
// collapsing — a channel's own "single" entry, UNLESS its exact proxy was already
// claimed by an earlier channel (then it's a shared reference that keeps
// whichever name the earlier claim gave it, contributing no new flat entry —
// see `claim()` below). Mirrors the real proxy-claiming order (`channels`
// here must already be in the same Default-first order as the main loop) so
// this precomputation agrees with what the main loop will actually produce.
// A collapsed group never contributes its base name to `flat` either way —
// only its `${name} #n` member names do.
//
// Seeding the subgroup-name allocator with this set keeps proxy names and
// group/subgroup names in one joint namespace: mihomo rejects a proxy sharing
// a name with a proxy-group, so a collapsed subgroup must never claim a name
// some channel's bare proxy will use.
function collectSingleProxyNames(orderedChannels: ProxyChannelConfigInput[]): Set<string> {
  const names = new Set<string>();
  const claimed = new Set<string>();
  for (const channel of orderedChannels) {
    for (const entry of groupProxies(channel.proxies)) {
      if (entry.kind === "single") {
        const fp = proxyFingerprint(entry.proxy);
        if (!claimed.has(fp)) {
          names.add(entry.proxy.name);
          claimed.add(fp);
        }
        continue;
      }
      for (const member of entry.members) claimed.add(proxyFingerprint(member));
    }
  }
  return names;
}

// File extension mihomo expects for a rule-provider's local cache, by format.
const PROVIDER_EXT: Record<RuleProviderFormat, string> = {
  yaml: "yaml",
  text: "list",
  mrs: "mrs",
};

// A rule-provider's stable internal name, derived from its identity (url +
// behavior; the format is a function of the url). Two channels referencing the
// same list collapse to one definition and one name. The `rp-` prefix + hex
// digest keeps it out of the (separate) proxy/proxy-group namespace by construction.
export function ruleProviderName(ref: RuleProviderRef): string {
  const key = `${ref.url}|${ref.behavior}`;
  return `rp-${createHash("sha1").update(key).digest("hex").slice(0, 8)}`;
}

export function ruleProviderRelativePath(ref: RuleProviderRef): string {
  const published = publishedRuleFile(ref.url);
  if (published) return `private-lists/${published}`;
  const format = ruleProviderFormat(ref.url);
  return `providers/${ruleProviderName(ref)}.${PROVIDER_EXT[format]}`;
}

// Collect every distinct rule-provider referenced by the non-default channels
// into the top-level `rule-providers:` map. The `format` is derived from the URL
// extension (mihomo trusts the declared format). mihomo (not submerge) fetches
// each list — `proxy: DIRECT` so the fetch never loops through the tunnel it
// configures — and caches it under the mihomo Home Dir (`./providers/...`, gitignored).
export const RULE_PROVIDER_REFRESH_INTERVAL_SECONDS = 86_400;

function buildRuleProviders(
  nonDefault: ChannelConfigInput[],
  managedDomainRules?: ManagedDomainRulesProviderInput,
  gateway?: GatewayProfile,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const channel of nonDefault) {
    for (const ref of channel.ruleProviders ?? []) {
      const name = ruleProviderName(ref);
      if (out[name]) continue; // identical (url,behavior) → one def
      const format = ruleProviderFormat(ref.url);
      if (publishedRuleFile(ref.url)) {
        out[name] = {
          type: "file",
          behavior: ref.behavior,
          format: "text",
          path: `./${ruleProviderRelativePath(ref)}`,
        };
        continue;
      }
      out[name] = {
        type: "http",
        url: ref.url,
        behavior: ref.behavior,
        format,
        interval: RULE_PROVIDER_REFRESH_INTERVAL_SECONDS, // daily auto-update
        proxy: "DIRECT",
        path: `./${ruleProviderRelativePath(ref)}`,
        "size-limit": 0,
      };
    }
  }
  if (managedDomainRules) {
    out[MANAGED_DOMAIN_RULE_PROVIDER_NAME] = {
      type: "file",
      behavior: "domain",
      format: "text",
      path: MANAGED_DOMAIN_RULE_PROVIDER_PATH,
    };
  }
  if (gateway) {
    out["gateway-capture"] = { type: "inline", behavior: "ipcidr", payload: ["0.0.0.0/0"] };
  }
  return out;
}

// The top-level geodata block, emitted only when some channel actually uses a
// GEOSITE/GEOIP rule — a geo-free config stays free of the (multi-MB) geo DB
// download. mihomo (the container) fetches geoip.dat/geosite.dat from these URLs
// on first geo use; needs egress + a writable Home Dir (see deploy notes).
const GEODATA_HOST = "fastly.jsdelivr.net";
function geoTopLevel(nonDefault: ChannelConfigInput[]): Record<string, unknown> | null {
  const used = nonDefault.some((c) => (c.geosite?.length ?? 0) > 0 || (c.geoip?.length ?? 0) > 0);
  if (!used) return null;
  const base = `https://${GEODATA_HOST}/gh/MetaCubeX/meta-rules-dat@release`;
  // geodata-mode makes mihomo use the .dat GEOIP data, so no mmdb URL is needed.
  return {
    "geodata-mode": true,
    "geo-auto-update": true,
    "geo-update-interval": 168, // hours (weekly)
    "geox-url": {
      geoip: `${base}/geoip.dat`,
      geosite: `${base}/geosite.dat`,
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const TLS_FINGERPRINT_PROXY_TYPES = new Set(["vless", "vmess", "trojan", "anytls"]);
const IMPLICIT_TLS_PROXY_TYPES = new Set(["trojan", "anytls"]);

// Normalize per-proxy TLS/REALITY fields for modern mihomo & Xray servers:
// 1. Modern Xray-core REALITY servers (v26.9.8+) require X25519MLKEM768 while
//    mihomo defaults `support-x25519mlkem768` to false. Enable it whenever a
//    REALITY proxy (non-empty `public-key`) omits the flag (preserving explicit
//    `false` opt-outs while treating absent or YAML `null` values as unset).
// 2. Per-proxy `client-fingerprint` (mihomo deprecated `global-client-fingerprint`):
//    map Xray's `"randomized"` → `"random"`, and default `"chrome"` on TLS/REALITY
//    TCP-family proxies that omit `client-fingerprint`.
function normalizeProxyForEngine(proxy: ProxyConfig): ProxyConfig {
  let out = proxy;
  const realityOpts = out["reality-opts"];
  if (
    isRecord(realityOpts) &&
    typeof realityOpts["public-key"] === "string" &&
    realityOpts["public-key"].trim() !== "" &&
    realityOpts["support-x25519mlkem768"] == null
  ) {
    out = {
      ...out,
      "reality-opts": {
        ...realityOpts,
        "support-x25519mlkem768": true,
      },
    };
  }
  const fp = out["client-fingerprint"];
  if (typeof fp === "string" && fp.trim() !== "") {
    if (fp.trim().toLowerCase() === "randomized") {
      out = { ...out, "client-fingerprint": "random" };
    }
  } else {
    const type = out.type.toLowerCase();
    const usesTls =
      IMPLICIT_TLS_PROXY_TYPES.has(type) || out.tls === true || isRecord(out["reality-opts"]);
    if (TLS_FINGERPRINT_PROXY_TYPES.has(type) && usesTls) {
      out = { ...out, "client-fingerprint": "chrome" };
    }
  }
  return out;
}

function expectedStatusForUrl(url: string): string {
  return url.includes("generate_204") ? "204" : "200-399";
}

// The single rule that routes the speed-test host through the hidden PROBE group,
// placed above all channel rules. None when there are no nodes to test.
function probeRules(noProxies: boolean): string[] {
  return noProxies ? [] : [`DOMAIN,${SPEED_TEST_HOST},${PROBE_GROUP}`];
}

const DIRECT_LOCAL_DOMAINS = ["localhost", "local", "lan", "home.arpa"] as const;
const REAL_IP_DNS_SERVERS = ["https://1.1.1.1/dns-query", "https://8.8.8.8/dns-query"] as const;
const DIRECT_PRIVATE_CIDRS = [
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.168.0.0/16",
  "::1/128",
  "fc00::/7",
  "fe80::/10",
] as const;

function appendCidrRule(rules: string[], rawCidr: string, target: string): void {
  const cidr = rawCidr.trim();
  const version = cidrVersion(cidr);
  if (version === null) return;
  // Intentionally no no-resolve: resolved hostnames must be eligible to match.
  rules.push(`${version === 4 ? "IP-CIDR" : "IP-CIDR6"},${cidr},${target}`);
}

function buildRules(
  nonDefault: ChannelConfigInput[],
  noProxies: boolean,
  defaultGroupName: string,
  managedDomainRules?: ManagedDomainRulesProviderInput,
  defaultProviders: RuleProviderRef[] = [],
  directDefault = false,
): string[] {
  // Preserve legacy empty-inventory behavior. Direct-default mode must retain
  // explicit VPN rules even with no exit nodes: their empty groups reject traffic.
  if (noProxies && !directDefault) return ["MATCH,DIRECT"];
  const rules: string[] = [];
  for (const channel of nonDefault) {
    if (channel.target === "direct") {
      if (channel.directPresets.localDomains) {
        for (const domain of DIRECT_LOCAL_DOMAINS) {
          rules.push(`DOMAIN-SUFFIX,${domain},DIRECT`);
        }
      }
      if (channel.directPresets.privateNetworks) {
        for (const cidr of DIRECT_PRIVATE_CIDRS) appendCidrRule(rules, cidr, "DIRECT");
      }
    }
  }
  rules.push(
    ...defaultProviders.map((ref) => `RULE-SET,${ruleProviderName(ref)},${defaultGroupName}`),
  );
  if (managedDomainRules) {
    rules.push(
      `RULE-SET,${MANAGED_DOMAIN_RULE_PROVIDER_NAME},${managedDomainRules.targetGroupName}`,
    );
  }
  // Per channel, in priority order: keyword, domain-suffix, then rule-set — all
  // point at the channel's own group, so intra-channel order is irrelevant;
  // cross-channel precedence is the channel order (= priority).
  for (const channel of [
    ...nonDefault.filter((c) => c.target === "proxy"),
    ...nonDefault.filter((c) => c.target === "direct"),
  ]) {
    const target = channel.target === "direct" ? "DIRECT" : channel.groupName;
    for (const keyword of channel.keywords ?? []) {
      rules.push(`DOMAIN-KEYWORD,${keyword},${target}`);
    }
    for (const domain of channel.domains) {
      rules.push(`DOMAIN-SUFFIX,${domain},${target}`);
    }
    for (const ref of channel.ruleProviders ?? []) {
      rules.push(`RULE-SET,${ruleProviderName(ref)},${target}`);
    }
    for (const category of channel.geosite ?? []) {
      rules.push(`GEOSITE,${category},${target}`);
    }
    for (const code of channel.geoip ?? []) {
      // no-resolve: match on the connection's destination IP without a DNS lookup.
      rules.push(`GEOIP,${code},${target},no-resolve`);
    }
    for (const rawCidr of channel.cidrs) {
      appendCidrRule(rules, rawCidr, target);
    }
  }
  // Catch-all targets PROXY (which defaults to AUTO, its first member) so manual
  // node selection on the Nodes screen actually overrides default traffic even
  // when non-default channels exist.
  rules.push(directDefault ? "MATCH,DIRECT" : "MATCH,PROXY");
  return rules;
}

function buildGatewayRules(
  gateway: GatewayProfile,
  nonDefault: ChannelConfigInput[],
  proxies: ProxyConfig[],
  defaultGroupName: string,
  defaultProviders: RuleProviderRef[],
  managedDomainRules?: ManagedDomainRulesProviderInput,
  directDefault = false,
): string[] {
  const direct = nonDefault.filter((channel) => channel.target === "direct");
  const rules: string[] = [];
  if (direct.some((channel) => channel.target === "direct" && channel.directPresets.localDomains)) {
    rules.push(...gateway.localDomains.map((domain) => `DOMAIN-SUFFIX,${domain},DIRECT`));
  }
  // The core downloads/updates geodata through its rule matcher, including when
  // the default VPN pool is REJECT. This exact service host must bootstrap first.
  if (geoTopLevel(nonDefault)) rules.push(`DOMAIN,${GEODATA_HOST},DIRECT`);
  // Avoid resolving every public domain before the higher-priority domain rules.
  if (
    direct.some((channel) => channel.target === "direct" && channel.directPresets.privateNetworks)
  ) {
    for (const cidr of DIRECT_PRIVATE_CIDRS)
      rules.push(`${cidrVersion(cidr) === 6 ? "IP-CIDR6" : "IP-CIDR"},${cidr},DIRECT,no-resolve`);
  }
  for (const cidr of direct.flatMap((channel) => channel.cidrs))
    appendCidrRule(rules, cidr, "DIRECT");
  for (const endpoint of new Set(proxies.map((proxy) => proxy.server))) {
    rules.push(
      isIP(endpoint)
        ? `${isIP(endpoint) === 6 ? "IP-CIDR6" : "IP-CIDR"},${endpoint}/${isIP(endpoint) === 6 ? 128 : 32},DIRECT,no-resolve`
        : `DOMAIN,${endpoint},DIRECT`,
    );
  }
  const notblocked = direct
    .flatMap((channel) => channel.ruleProviders ?? [])
    .filter((ref) => publishedRuleFile(ref.url) === "notblocked.txt");
  rules.push(...notblocked.map((ref) => `RULE-SET,${ruleProviderName(ref)},DIRECT`));
  rules.push(
    ...defaultProviders.map((ref) => `RULE-SET,${ruleProviderName(ref)},${defaultGroupName}`),
  );
  const matcherRules = (
    channels: ChannelConfigInput[],
    managed?: ManagedDomainRulesProviderInput,
  ) =>
    buildRules(channels, false, defaultGroupName, managed)
      .slice(0, -1)
      .map((rule) => (rule.startsWith("GEOIP,") ? rule.replace(/,no-resolve$/u, "") : rule));
  rules.push(
    ...matcherRules(
      nonDefault.filter((channel) => channel.target === "proxy"),
      managedDomainRules,
    ),
  );
  rules.push(
    ...matcherRules(
      direct.map((channel) => ({
        ...channel,
        cidrs: [],
        directPresets: { localDomains: false, privateNetworks: false },
        ruleProviders: (channel.ruleProviders ?? []).filter(
          (ref) => publishedRuleFile(ref.url) !== "notblocked.txt",
        ),
      })),
    ),
  );
  rules.push(`MATCH,${directDefault ? "DIRECT" : "PROXY"}`);
  return [...new Set(rules)];
}

const GATEWAY_FAKE_IP_FILTER_DEFAULTS = [
  "+.ntp.org",
  "time.*.com",
  "+.stun.*",
  "connectivitycheck.gstatic.com",
  "+.msftconnecttest.com",
] as const;

function gatewayNetworkConfig(
  gateway: GatewayProfile,
  tunEnabled: boolean,
): Record<string, unknown> {
  return {
    profile: { "store-selected": true, "store-fake-ip": true },
    dns: {
      enable: true,
      ipv6: false,
      listen: `${gateway.dnsListen}:${gateway.dnsPort}`,
      "enhanced-mode": "fake-ip",
      "fake-ip-range": gateway.fakeIpRange,
      "fake-ip-filter-mode": "blacklist",
      "fake-ip-filter": [
        ...new Set([
          ...gateway.localDomains.map((domain) => `+.${domain}`),
          ...GATEWAY_FAKE_IP_FILTER_DEFAULTS,
        ]),
      ],
      "use-system-hosts": false,
      "respect-rules": false,
      nameserver: gateway.nameservers,
      "default-nameserver": gateway.bootstrapResolvers,
      "proxy-server-nameserver": gateway.nameservers,
      "direct-nameserver": gateway.nameservers,
      "direct-nameserver-follow-policy": true,
      "nameserver-policy": Object.fromEntries(
        gateway.localResolvers.length > 0
          ? gateway.localDomains.map((domain) => [`+.${domain}`, gateway.localResolvers])
          : [],
      ),
    },
    tun: {
      enable: tunEnabled,
      device: gateway.tunDevice,
      stack: gateway.tunStack,
      "auto-route": true,
      "auto-redirect": true,
      "strict-route": true,
      "auto-detect-interface": true,
      "include-interface": [gateway.lanInterface],
      // The Dockerfile pins Submerge's service user to 999. Subscription/decoder
      // control traffic must remain reachable while every VPN pool is empty.
      "exclude-uid": [999],
      "route-address": ["0.0.0.0/0"],
      // A route-address-set activates Mihomo's marked auto-redirect mode:
      // forwarded LAN packets enter TUN; the core's own output is exempt.
      "route-address-set": ["gateway-capture"],
      "dns-hijack": ["any:53", "tcp://any:53"],
      "iproute2-table-index": gateway.routeTable,
      "iproute2-rule-index": gateway.routeRule,
      mtu: gateway.mtu,
    },
  };
}

export function buildMultiConfig(
  channels: ChannelConfigInput[],
  secret: string = env.MIHOMO_SECRET,
  domainValidation?: DomainValidationListenerInput,
  managedDomainRules?: ManagedDomainRulesProviderInput,
  networkProfile: NetworkProfile = { profile: "proxy" },
  savedGateway?: GatewayProfile,
): string {
  return buildMultiConfigDocument(
    channels,
    secret,
    domainValidation,
    managedDomainRules,
    networkProfile,
    savedGateway,
  ).yaml;
}

// Expose the same post-allocation pool names used in the emitted channel groups.
// Callers returning names to the UI must never return this internal YAML/config.
export function buildMultiConfigDocument(
  channels: ChannelConfigInput[],
  secret: string = env.MIHOMO_SECRET,
  domainValidation?: DomainValidationListenerInput,
  managedDomainRules?: ManagedDomainRulesProviderInput,
  networkProfile: NetworkProfile = { profile: "proxy" },
  savedGateway?: GatewayProfile,
): { yaml: string; nodeNamesByChannel: Map<string, string[]> } {
  const gateway = networkProfile.profile === "gateway" ? networkProfile : savedGateway;
  if (gateway && !secret) throw new Error("gateway requires a Mihomo secret");
  const proxyChannels = channels.filter(
    (channel): channel is ProxyChannelConfigInput => channel.target === "proxy",
  );
  const defaultChannel = proxyChannels.find((c) => c.isDefault);
  const directDefault = defaultChannel?.defaultRoute === "direct";
  const nonDefault = channels.filter((c) => !c.isDefault);
  const nonDefaultProxy = proxyChannels.filter((c) => !c.isDefault);
  // Default first: it claims its endpoints and names before anyone else.
  const ordered = defaultChannel ? [defaultChannel, ...nonDefaultProxy] : [...nonDefaultProxy];

  const flat: ProxyConfig[] = []; // global proxy definitions, pre-dedupe
  const claimed = new Map<string, number>();
  // One namespace for all group names (mihomo requires them unique). Seed with
  // the reserved names, every channel's own group name, and every channel's
  // bare proxy names — the joint-uniqueness guard (see collectSingleProxyNames).
  const usedSubGroupNames = new Set<string>(PSEUDO_NODE_SET);
  for (const c of proxyChannels) {
    usedSubGroupNames.add(c.groupName);
    if (c.policy.kind === "speed" && c.backupNames && c.backupNames.size > 0) {
      usedSubGroupNames.add(`${c.groupName}-primary`);
      usedSubGroupNames.add(`${c.groupName}-backup`);
    }
  }
  for (const name of collectSingleProxyNames(ordered)) usedSubGroupNames.add(name);

  const builds = new Map<string, ChannelBuild>();
  const allSubGroups: SubGroupSpec[] = [];
  // Deduplicate identical collapsed url-test subgroups across channels so 20+
  // multi-outbound profiles shared across 4 channels don't multiply probe load.
  const subGroupByKey = new Map<string, string>();

  for (const channel of ordered) {
    const tuning = urlTestTuning(channel.policy);
    const topLevel: TopLevelRef[] = [];

    const claim = (proxy: ProxyConfig, name: string): number => {
      const fp = proxyFingerprint(proxy);
      const existing = claimed.get(fp);
      if (existing !== undefined) return existing;
      const index = flat.length;
      flat.push({ ...proxy, name });
      claimed.set(fp, index);
      return index;
    };

    for (const entry of groupProxies(channel.proxies)) {
      if (entry.kind === "single") {
        topLevel.push({
          kind: "proxy",
          flatIndex: claim(entry.proxy, entry.proxy.name),
          raceName: entry.proxy.name,
        });
        continue;
      }
      const beforeFlatLen = flat.length;
      const memberFlatIndices = entry.members.map((m, i) => claim(m, `${entry.base} #${i + 1}`));
      const subKey = JSON.stringify({
        members: memberFlatIndices,
        url: tuning.url,
        interval: tuning.interval,
        tolerance: tuning.tolerance,
        lazy: tuning.lazy,
      });
      const reused = subGroupByKey.get(subKey);
      if (reused) {
        topLevel.push({ kind: "subgroup", name: reused, raceName: entry.base });
        continue;
      }
      const name = allocateSubGroupName(usedSubGroupNames, channel, entry.base);
      // Rename ONLY newly-claimed flat members if the allocated subgroup name was
      // suffixed — never overwrite proxy names already claimed by an earlier channel.
      if (name !== entry.base) {
        for (let i = 0; i < memberFlatIndices.length; i++) {
          const idx = memberFlatIndices[i] as number;
          const member = flat[idx];
          if (idx >= beforeFlatLen && member && member.name === `${entry.base} #${i + 1}`) {
            flat[idx] = { ...member, name: `${name} #${i + 1}` };
          }
        }
      }
      subGroupByKey.set(subKey, name);
      allSubGroups.push({ name, memberFlatIndices, tuning });
      topLevel.push({ kind: "subgroup", name, raceName: entry.base });
    }

    builds.set(channel.id, { channel, topLevel });
  }

  // Reverse direction of the same guard: a proxy must never be assigned a name
  // already claimed by a proxy-group. Reserve PSEUDO + channel group names +
  // every allocated subgroup name (now final) before deduping proxy names.
  const reservedGroupNames = new Set<string>(PSEUDO_NODE_SET);
  for (const c of proxyChannels) {
    reservedGroupNames.add(c.groupName);
    if (c.policy.kind === "speed" && c.backupNames && c.backupNames.size > 0) {
      reservedGroupNames.add(`${c.groupName}-primary`);
      reservedGroupNames.add(`${c.groupName}-backup`);
    }
  }
  for (const spec of allSubGroups) reservedGroupNames.add(spec.name);

  // Bind only VPN sockets to WAN. DIRECT and LAN DNS must select their connected
  // interface through TUN's destination-aware interface finder.
  const unique = dedupeNames(flat, reservedGroupNames).map((proxy) => {
    const normalized = normalizeProxyForEngine(proxy);
    return gateway ? { ...normalized, "interface-name": gateway.outboundInterface } : normalized;
  });
  const nameAt = (index: number): string => (unique[index] as ProxyConfig).name;
  // All of a channel's top-level names — used for PROXY (the manual selector lists
  // every node the default channel DEFINES, i.e. the whole inventory).
  const memberNames = (build: ChannelBuild): string[] =>
    build.topLevel.map((ref) => (ref.kind === "proxy" ? nameAt(ref.flatIndex) : ref.name));

  // The entries the channel's group RACES: its `race` subset, or all of `proxies` when
  // `race` is absent (byte-identity). Matched back to top-level entries by original
  // node name — the same key the pool used (resolveChannelProxies) — so two nodes on
  // one server:port stay independently poolable. Returning both final allocated `name`
  // and original `raceName` lets backup-tier classification match channel-scoped
  // subgroups (`ch-<id>::<base>`), single-pooled collapsed members (`<base> #1`), and
  // deduped proxy names against the user's base-name backup set.
  const raceEntries = (build: ChannelBuild): Array<{ name: string; raceName: string }> => {
    const race = build.channel.race;
    const raceSet = race ? new Set(race.map((p) => p.name)) : null;
    return build.topLevel
      .filter((ref) => !raceSet || raceSet.has(ref.raceName))
      .map((ref) => ({
        name: ref.kind === "proxy" ? nameAt(ref.flatIndex) : ref.name,
        raceName: ref.raceName,
      }));
  };
  const raceNames = (build: ChannelBuild): string[] => raceEntries(build).map((e) => e.name);

  const groupsFor = (build: ChannelBuild): Record<string, unknown>[] => {
    const entries = raceEntries(build);
    const names = entries.map((e) => e.name);
    const backup = build.channel.backupNames;
    const isBackupEntry = (entry: { name: string; raceName: string }) =>
      backup ? backup.has(entry.name) || backup.has(entry.raceName) : false;
    const primaryNames = backup
      ? entries.filter((e) => !isBackupEntry(e)).map((e) => e.name)
      : names;
    const backupMembers = backup ? entries.filter((e) => isBackupEntry(e)).map((e) => e.name) : [];
    const orderedNames =
      primaryNames.length > 0 && backupMembers.length > 0
        ? [...primaryNames, ...backupMembers]
        : names;
    const members = orderedNames.length
      ? orderedNames
      : [gateway || directDefault ? "REJECT" : "DIRECT"];

    if (build.channel.policy.kind === "speed") {
      const t = urlTestTuning(build.channel.policy);
      const expected = expectedStatusForUrl(t.url);
      if (primaryNames.length > 0 && backupMembers.length > 0) {
        const primaryGroup = `${build.channel.groupName}-primary`;
        const backupGroup = `${build.channel.groupName}-backup`;
        return [
          {
            name: build.channel.groupName,
            type: "fallback",
            url: t.url,
            "expected-status": expected,
            interval: t.interval,
            lazy: false,
            proxies: [primaryGroup, backupGroup],
          },
          {
            name: primaryGroup,
            type: "url-test",
            url: t.url,
            "expected-status": expected,
            interval: t.interval,
            tolerance: t.tolerance,
            lazy: t.lazy,
            proxies: primaryNames,
          },
          {
            name: backupGroup,
            type: "url-test",
            url: t.url,
            "expected-status": expected,
            interval: t.interval,
            tolerance: t.tolerance,
            lazy: true,
            proxies: backupMembers,
          },
        ];
      }
      return [
        {
          name: build.channel.groupName,
          type: "url-test",
          url: t.url,
          "expected-status": expected,
          interval: t.interval,
          tolerance: t.tolerance,
          lazy: t.lazy,
          proxies: members,
        },
      ];
    }
    // sticky / manual / optimal: a dumb selector the server controller pins (primaries first).
    return [{ name: build.channel.groupName, type: "select", proxies: members }];
  };

  const defaultBuild = defaultChannel ? (builds.get(defaultChannel.id) as ChannelBuild) : undefined;
  const defaultTopLevelNames = defaultBuild ? memberNames(defaultBuild) : [];
  const defaultGroupName = defaultChannel?.groupName ?? "PROXY";

  // PROXY is mihomo's manual-override selector, surfaced on the web Nodes
  // screen as the list of selectable exit nodes. Non-default channel groups
  // (ch-<id>) are routing groups reached via their own DOMAIN-SUFFIX rules,
  // not through PROXY — they must never be listed here as if they were nodes.
  const proxyMembers = [
    ...(defaultChannel ? [defaultChannel.groupName] : []),
    ...defaultTopLevelNames,
    gateway || directDefault ? "REJECT" : "DIRECT",
  ];

  const channelGroups: Record<string, unknown>[] = [];
  if (defaultBuild) channelGroups.push(...groupsFor(defaultBuild));
  for (const c of nonDefaultProxy)
    channelGroups.push(...groupsFor(builds.get(c.id) as ChannelBuild));

  // Hidden speed-test group (Phase 4c): all inventory + REJECT, defaulting to REJECT
  // (first member). The test host is thus unreachable during normal use — NOT routed
  // direct (which would leak the real IP for that host) — and the server flips PROBE
  // to a node only for the duration of a measurement, restoring REJECT after. Present
  // only when there are nodes to test. (defaultTopLevelNames = the Default channel's
  // top-level names; the UI only offers the test on singleton nodes, which are in it.)
  const probeGroup: Record<string, unknown>[] =
    unique.length === 0
      ? []
      : [{ name: PROBE_GROUP, type: "select", proxies: ["REJECT", ...defaultTopLevelNames] }];

  const subGroupObjects = allSubGroups.map((spec) => ({
    name: spec.name,
    type: "url-test",
    url: spec.tuning.url,
    "expected-status": expectedStatusForUrl(spec.tuning.url),
    interval: spec.tuning.interval,
    tolerance: spec.tuning.tolerance,
    lazy: spec.tuning.lazy,
    proxies: spec.memberFlatIndices.map(nameAt),
  }));

  // Legacy Proxy with no exits is all-DIRECT. Direct-default and prepared modes
  // retain explicit VPN rules/providers even when their targets have no exits.
  const noProxies = unique.length === 0;
  // Offline preparation may retain an accepted managed provider at REJECT until
  // the coordinated owner attests its current store and VPN target.
  const offlineManagedRejection =
    gateway !== undefined && managedDomainRules?.targetGroupName === "REJECT";
  if (managedDomainRules && !offlineManagedRejection) {
    const target = [...builds.values()].find(
      (build) => build.channel.groupName === managedDomainRules.targetGroupName,
    );
    if (!target || raceNames(target).length === 0) {
      throw new Error("managed domain rules target group is unavailable");
    }
  }
  const ruleProviders =
    noProxies && !gateway && !directDefault
      ? {}
      : buildRuleProviders(channels, managedDomainRules, gateway);
  const hasProviders = Object.keys(ruleProviders).length > 0;
  const geo = noProxies && !gateway && !directDefault ? null : geoTopLevel(nonDefault);

  let validationListeners: Record<string, unknown>[] = [];
  if (domainValidation) {
    const target = [...builds.values()].find(
      (build) => build.channel.groupName === domainValidation.targetGroupName,
    );
    if (!target || raceNames(target).length === 0) {
      throw new Error("validation target group is unavailable");
    }
    if (
      isIP(domainValidation.listen) === 0 ||
      !Number.isInteger(domainValidation.port) ||
      domainValidation.port < 1 ||
      domainValidation.port > 65_535 ||
      domainValidation.port === 7890 ||
      domainValidation.port === 9090 ||
      !/^[A-Za-z0-9_-]{32,128}$/u.test(domainValidation.password)
    ) {
      throw new Error("invalid domain validation listener configuration");
    }
    validationListeners = [
      {
        name: DOMAIN_VALIDATION_LISTENER_NAME,
        type: "http",
        listen: domainValidation.listen,
        port: domainValidation.port,
        users: [{ username: DOMAIN_VALIDATION_USERNAME, password: domainValidation.password }],
        proxy: domainValidation.targetGroupName,
      },
    ];
  }

  const cfg = {
    "mixed-port": 7890,
    "allow-lan": true,
    "bind-address": "*",
    mode: "rule",
    "log-level": "info",
    ipv6: false,
    "unified-delay": true,
    "tcp-concurrent": true,
    "find-process-mode": "off",
    "keep-alive-idle": 15,
    "keep-alive-interval": 15,
    "geodata-loader": "memconservative",
    "external-controller": "0.0.0.0:9090",
    secret,
    profile: { "store-selected": true },
    sniffer: {
      enable: true,
      "force-dns-mapping": true,
      "parse-pure-ip": true,
      "override-destination": true,
      sniff: {
        HTTP: { ports: [80, "8080-8880"], "override-destination": true },
        TLS: { ports: [443, 8443] },
        QUIC: { ports: [443, 8443] },
      },
      "skip-domain": ["Mijia Cloud", "+.push.apple.com"],
    },
    ...(validationListeners.length > 0 ? { listeners: validationListeners } : {}),
    // Keep the host resolver for LAN/split DNS, but reject fake IPs owned by
    // another mihomo instance. Native DIRECT needs a real destination or a
    // router → fake-IP → submerge loop is possible.
    dns: {
      enable: true,
      ipv6: false,
      "enhanced-mode": "redir-host",
      nameserver: ["system"],
      fallback: [...REAL_IP_DNS_SERVERS],
      "fallback-lazy-query": true,
      "fallback-filter": {
        geoip: false,
        ipcidr: ["198.18.0.0/15"],
      },
    },
    ...(gateway ? gatewayNetworkConfig(gateway, networkProfile.profile === "gateway") : {}),
    // Geodata keys (only present when a channel uses a GEOSITE/GEOIP rule).
    ...(geo ?? {}),
    proxies: unique,
    // Only present when a channel actually references an external list — a
    // A provider-free config stays free of this key.
    ...(hasProviders ? { "rule-providers": ruleProviders } : {}),
    "proxy-groups": [
      { name: "PROXY", type: "select", proxies: proxyMembers },
      ...channelGroups,
      ...subGroupObjects,
      ...probeGroup,
    ],
    rules: probeRules(noProxies).concat(
      gateway
        ? buildGatewayRules(
            gateway,
            nonDefault,
            unique,
            defaultGroupName,
            defaultChannel?.ruleProviders ?? [],
            managedDomainRules,
            directDefault,
          )
        : buildRules(
            nonDefault,
            noProxies,
            defaultGroupName,
            managedDomainRules,
            defaultChannel?.ruleProviders ?? [],
            directDefault,
          ),
    ),
  };
  return {
    yaml: yaml.dump(cfg, { lineWidth: -1 }),
    nodeNamesByChannel: new Map(Array.from(builds, ([id, build]) => [id, raceNames(build)])),
  };
}
