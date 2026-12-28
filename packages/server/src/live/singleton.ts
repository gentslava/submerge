import { DEFAULT_POLL_INTERVAL, type ProxyChannel, PSEUDO_NODE_SET } from "@submerge/shared";
import {
  getConnectionsSnapshot,
  getDelay,
  getGroupDelay,
  getProxies,
  type MihomoConnection,
  type ProxiesResponse,
  streamTraffic,
} from "../clients/mihomo.js";
import { db } from "../db/client.js";
import { operationalLog } from "../log.js";
import { registry } from "../modules/channels/instance.js";
import { groupNameFor } from "../modules/channels/pool.js";
import { listChannels, policyProbe, readDefaultPolicy } from "../modules/channels/service.js";
import {
  domainIntelligenceRuntimeCoordinator,
  reconcileDomainRuleDeployment,
  recoverDomainRuleDeploymentIfNeeded,
  startDomainRuleApplyWorker,
  wakeDomainRuleApplyWorker,
} from "../modules/logs/singleton.js";
import { nodeHealthTracker } from "../modules/nodes/health.js";
import { recordPassiveBandwidth } from "../modules/nodes/passiveBandwidth.js";
import {
  applyBackupFlags,
  collectProxies,
  getExcludedSet,
  mergeDbInventory,
  proxyMeta,
  toNodeView,
} from "../modules/nodes/service.js";
import { LiveHub } from "./hub.js";
import { withLatencyHistory } from "./latency-history.js";
import { type ExtraProbeTarget, Prober } from "./prober.js";

// The internal pulse. Reading mihomo state must stay fast regardless of the
// user's check interval, so this is a constant, not a setting (spec §4.2).
const PULSE_MS = DEFAULT_POLL_INTERVAL * 1000;

let latestRawProxies: ProxiesResponse | undefined;
let latestConnections: MihomoConnection[] | undefined;

function buildExtraChannelTargets(): ExtraProbeTarget[] {
  const raw = latestRawProxies;
  if (!raw) return [];
  const defaultUrl = policyProbe(readDefaultPolicy(db)).url;
  const byUrl = new Map<string, { intervalSec: number; nodes: Set<string> }>();
  for (const ch of listChannels(db)) {
    if (ch.target !== "proxy" || ch.isDefault || !ch.enabled) continue;
    const proxyCh: ProxyChannel = ch;
    if (proxyCh.policy.kind !== "optimal") continue;
    const { url, intervalSec } = policyProbe(proxyCh.policy);
    if (url === defaultUrl) continue;
    const group = raw.proxies[groupNameFor(proxyCh)];
    if (!group?.all?.length) continue;
    const entry = byUrl.get(url) ?? { intervalSec, nodes: new Set<string>() };
    entry.intervalSec = Math.min(entry.intervalSec, intervalSec);
    for (const member of group.all) {
      if (PSEUDO_NODE_SET.has(member)) continue;
      const info = raw.proxies[member];
      const leaf = info?.all && info.now && info.all.includes(info.now) ? info.now : member;
      if (!PSEUDO_NODE_SET.has(leaf)) entry.nodes.add(leaf);
    }
    byUrl.set(url, entry);
  }
  return Array.from(byUrl, ([url, { intervalSec, nodes }]) => ({
    url,
    intervalSec,
    nodes: [...nodes],
  }));
}

// Keeps every node's measurement fresher than «Интервал проверки» (spec §4.1).
// Probes go through getDelay → mihomo records them → the normal view path
// (fetchView below) surfaces them; observe() feeds freshness back in.
export const prober = new Prober({
  probe: (name, url) => getDelay(name, url),
  probeGroup: (group, url) => getGroupDelay(group, url),
  getProbeConfig: () => policyProbe(readDefaultPolicy(db)),
  getExtraTargets: buildExtraChannelTargets,
  pulseMs: PULSE_MS,
});

export const liveHub = new LiveHub({
  fetchView: async () => {
    const raw = await getProxies();
    latestRawProxies = raw;
    prober.observe(raw);
    const dbProxies = collectProxies(db);
    const excluded = getExcludedSet(db);
    nodeHealthTracker.updateTopology(
      raw,
      dbProxies.filter((p) => !excluded.has(p.name)),
    );
    const meta = proxyMeta(dbProxies);
    const { url: testUrl } = policyProbe(readDefaultPolicy(db));
    const view = prober.fillLastKnown(toNodeView(raw, meta, testUrl));
    const enriched = withLatencyHistory(db, view, raw, testUrl);
    const merged = mergeDbInventory(enriched, dbProxies, meta, excluded);
    return nodeHealthTracker.overlayView(applyBackupFlags(merged, db, dbProxies));
  },
  streamTraffic,
  getInterval: () => PULSE_MS,
  // Share a single /connections fetch per poll between cumulative totals and
  // passive per-node bandwidth sampling.
  fetchTotals: async () => {
    const snapshot = await getConnectionsSnapshot();
    latestConnections = snapshot.connections;
    return snapshot.totals;
  },
  afterView: async (view) => {
    const active = view.all.find((node) => node.name === view.autoNow);
    const priority =
      readDefaultPolicy(db).kind === "optimal" && view.now === "AUTO"
        ? (active?.members?.find((member) => member.active)?.name ?? active?.name)
        : undefined;
    const controller = registry
      .runOnce({
        backgroundProbes: true,
        ...(latestRawProxies ? { proxies: latestRawProxies } : {}),
      })
      .catch(() => {
        /* controller errors must not skip passive bandwidth sampling */
      });
    const sweep = prober.tick(priority).catch(() => {
      /* background sweep errors must not escape the poll loop */
    });
    await controller;
    void sweep;
    // Passive per-node throughput sampling (Phase 4c b) — reuses the connections
    // snapshot fetched for totals when available.
    const conns = latestConnections;
    latestConnections = undefined;
    await recordPassiveBandwidth(db, Date.now(), conns);
  },
  // The hub reports once per outage streak, so this can't flood the log.
  onError: (scope, err) => operationalLog("mihomo-live-failed", { scope }, err),
  onFirstConnect: async () => {
    await recoverDomainRuleDeploymentIfNeeded();
    await startDomainRuleApplyWorker();
    wakeDomainRuleApplyWorker();
    await domainIntelligenceRuntimeCoordinator.recoverIfNeeded();
  },
  onReconnect: async () => {
    await reconcileDomainRuleDeployment();
    wakeDomainRuleApplyWorker();
  },
});
