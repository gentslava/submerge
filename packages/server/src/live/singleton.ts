import { DEFAULT_POLL_INTERVAL } from "@submerge/shared";
import { getDelay, getProxies, getTotals, streamTraffic } from "../clients/mihomo.js";
import { db } from "../db/client.js";
import { operationalLog } from "../log.js";
import { registry } from "../modules/channels/instance.js";
import { policyProbe, readDefaultPolicy } from "../modules/channels/service.js";
import {
  domainIntelligenceRuntimeCoordinator,
  reconcileDomainRuleDeployment,
  recoverDomainRuleDeploymentIfNeeded,
  startDomainRuleApplyWorker,
  wakeDomainRuleApplyWorker,
} from "../modules/logs/singleton.js";
import { recordPassiveBandwidth } from "../modules/nodes/passiveBandwidth.js";
import {
  collectProxies,
  getExcludedSet,
  mergeDbInventory,
  proxyMeta,
  toNodeView,
} from "../modules/nodes/service.js";
import { LiveHub } from "./hub.js";
import { withLatencyHistory } from "./latency-history.js";
import { Prober } from "./prober.js";

// The internal pulse. Reading mihomo state must stay fast regardless of the
// user's check interval, so this is a constant, not a setting (spec §4.2).
const PULSE_MS = DEFAULT_POLL_INTERVAL * 1000;

// Keeps every node's measurement fresher than «Интервал проверки» (spec §4.1).
// Probes go through getDelay → mihomo records them → the normal view path
// (fetchView below) surfaces them; observe() feeds freshness back in.
export const prober = new Prober({
  probe: (name, url) => getDelay(name, url),
  getProbeConfig: () => policyProbe(readDefaultPolicy(db)),
  pulseMs: PULSE_MS,
});

export const liveHub = new LiveHub({
  fetchView: async () => {
    const raw = await getProxies();
    prober.observe(raw);
    const dbProxies = collectProxies(db);
    const meta = proxyMeta(dbProxies);
    // Overlay the panel's own last-known measurements: a reload wipes mihomo's
    // history, and without this every settings change blanked the list to «— ms».
    // Then union the full DB inventory so pooled-out nodes stay visible (they'd
    // otherwise vanish from the live view on the next poll and clobber the merged
    // nodes.list). Merge last: idle DB-only nodes have no measurement to fill.
    // Report latency for the URL the active (Default) policy decides on, not the
    // last probe by any URL — same as the tRPC list path (nodes/service.listNodes).
    const { url: testUrl } = policyProbe(readDefaultPolicy(db));
    const view = prober.fillLastKnown(toNodeView(raw, meta, testUrl));
    const enriched = withLatencyHistory(db, view, raw, testUrl);
    return mergeDbInventory(enriched, dbProxies, meta, getExcludedSet(db));
  },
  streamTraffic,
  getInterval: () => PULSE_MS,
  fetchTotals: getTotals,
  afterView: async (view) => {
    // Keep the measurement sweep independent of channel discovery and fallback,
    // and don't let slow/timed-out probes (8 s) stall the 5 s live poll loop.
    // Prober caps total in-flight probes across overlapping ticks.
    const active = view.all.find((node) => node.name === view.autoNow);
    const priority =
      readDefaultPolicy(db).kind === "optimal" && view.now === "AUTO"
        ? (active?.members?.find((member) => member.active)?.name ?? active?.name)
        : undefined;
    const controller = registry.runOnce({ backgroundProbes: true }).catch(() => {
      /* controller errors must not skip passive bandwidth sampling */
    });
    const sweep = prober.tick(priority).catch(() => {
      /* background sweep errors must not escape the poll loop */
    });
    await controller;
    void sweep;
    // Passive per-node throughput sampling (Phase 4c b) — best-effort, own errors.
    await recordPassiveBandwidth(db, Date.now());
  },
  // The hub reports once per outage streak, so this can't flood the log.
  onError: (scope, err) => operationalLog("mihomo-live-failed", { scope }, err),
  // If the boot-time forced apply ran before mihomo was available, retry it
  // exactly once on first availability. No-op when boot already succeeded.
  onFirstConnect: async () => {
    await recoverDomainRuleDeploymentIfNeeded();
    await startDomainRuleApplyWorker();
    wakeDomainRuleApplyWorker();
    await domainIntelligenceRuntimeCoordinator.recoverIfNeeded();
  },
  // mihomo restarting under submerge (image update, crash) loses its config —
  // the boot-time apply only covers a submerge restart, so a genuine engine
  // reconnect also needs one. Best-effort: the hub already guards this call.
  onReconnect: async () => {
    await reconcileDomainRuleDeployment();
    wakeDomainRuleApplyWorker();
  },
});
