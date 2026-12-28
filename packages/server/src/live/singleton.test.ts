import { describe, expect, it, vi } from "vitest";

vi.mock("../db/client.js", () => ({ db: {} }));
vi.mock("../log.js", () => ({
  log: { warn: vi.fn() },
  operationalLog: vi.fn(),
}));
vi.mock("../clients/mihomo.js", () => ({
  getDelay: vi.fn(async () => ({ delay: 42 })),
  getGroupDelay: vi.fn(async () => ({ A: 42 })),
  getConnections: vi.fn(async () => []),
  getConnectionsSnapshot: vi.fn(async () => ({ connections: [], totals: { up: 0, down: 0 } })),
  getProxies: vi.fn(async () => ({
    proxies: { PROXY: { name: "PROXY", type: "Selector", all: ["A"], history: [] } },
  })),
  getTotals: vi.fn(),
  MihomoDelayError: class MihomoDelayError extends Error {},
  openLogStream: vi.fn(async function* () {}),
  prepareForcedRouteProof: vi.fn(),
  streamTraffic: vi.fn(),
}));
vi.mock("../modules/channels/instance.js", () => ({
  registry: { runOnce: vi.fn(async () => {}) },
}));
vi.mock("../modules/channels/service.js", () => ({
  listChannels: vi.fn(() => []),
  policyProbe: vi.fn(() => ({ url: "https://probe/check", intervalSec: 30 })),
  readDefaultPolicy: vi.fn(() => ({})),
}));
vi.mock("../modules/logs/singleton.js", () => ({
  domainIntelligenceRuntimeCoordinator: { recoverIfNeeded: vi.fn(async () => undefined) },
  recoverDomainRuleDeploymentIfNeeded: vi.fn(async () => undefined),
  reconcileDomainRuleDeployment: vi.fn(async () => ({
    nodes: 0,
    applied: true,
    activationVerified: true,
  })),
  startDomainRuleApplyWorker: vi.fn(async () => undefined),
  wakeDomainRuleApplyWorker: vi.fn(() => true),
}));
vi.mock("../modules/nodes/service.js", () => ({
  applyBackupFlags: vi.fn((view) => view),
  applyConfig: vi.fn(async () => ({ nodes: 0, applied: true })),
  collectActiveRoutingInputs: vi.fn(() => ({ inputs: [], inventory: [] })),
  collectProxies: vi.fn(() => []),
  getExcludedSet: vi.fn(() => new Set()),
  hasDomainValidationRoute: vi.fn(() => false),
  proxyMeta: vi.fn(),
  readDomainValidationProxyPassword: vi.fn(() => null),
  toNodeView: vi.fn(() => ({ now: null, autoNow: null, all: [] })),
  mergeDbInventory: vi.fn((view) => view),
}));

async function load() {
  vi.resetModules();
  vi.clearAllMocks();
  const channels = await import("../modules/channels/instance.js");
  const mihomo = await import("../clients/mihomo.js");
  const logger = await import("../log.js");
  const domainIntelligence = await import("../modules/logs/singleton.js");
  const singleton = await import("./singleton.js");
  return {
    ...singleton,
    getProxiesMock: vi.mocked(mihomo.getProxies),
    operationalLogMock: vi.mocked(logger.operationalLog),
    reconcileDomainRuleDeploymentMock: vi.mocked(domainIntelligence.reconcileDomainRuleDeployment),
    recoverDomainRuleDeploymentIfNeededMock: vi.mocked(
      domainIntelligence.recoverDomainRuleDeploymentIfNeeded,
    ),
    recoverIfNeededMock: vi.mocked(
      domainIntelligence.domainIntelligenceRuntimeCoordinator.recoverIfNeeded,
    ),
    startDomainRuleApplyWorkerMock: vi.mocked(domainIntelligence.startDomainRuleApplyWorker),
    wakeDomainRuleApplyWorkerMock: vi.mocked(domainIntelligence.wakeDomainRuleApplyWorker),
    registryRunOnce: vi.mocked(channels.registry.runOnce),
  };
}

describe("live singleton wiring", () => {
  it("fetchView feeds each raw snapshot into prober.observe", async () => {
    const { liveHub, prober } = await load();
    const observe = vi.spyOn(prober, "observe");
    await liveHub.pollOnce();
    expect(observe).toHaveBeenCalledTimes(1);
    expect(observe.mock.calls[0]?.[0]).toHaveProperty("proxies.PROXY");
  });

  it("afterView starts the sweep without waiting for slow fallback probes", async () => {
    const { liveHub, prober, registryRunOnce } = await load();
    const order: string[] = [];
    registryRunOnce.mockImplementation(async () => {
      order.push("controller");
    });
    const tick = vi.spyOn(prober, "tick").mockImplementation(async () => {
      order.push("prober");
    });
    await liveHub.pollOnce();
    expect(registryRunOnce).toHaveBeenCalledWith({
      backgroundProbes: true,
      proxies: expect.objectContaining({ proxies: expect.any(Object) }),
    });
    expect(order).toEqual(["controller", "prober"]);
    expect(tick).toHaveBeenCalledTimes(1);
  });

  it("does not block pollOnce on a slow prober sweep", async () => {
    const { liveHub, prober } = await load();
    let release!: () => void;
    const tick = vi.spyOn(prober, "tick").mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    await liveHub.pollOnce();
    expect(tick).toHaveBeenCalledTimes(1);
    release();
  });

  it("routes the first mihomo outage through the curated operational logger", async () => {
    const { getProxiesMock, liveHub, operationalLogMock } = await load();
    const err = new Error("engine down");
    getProxiesMock.mockRejectedValueOnce(err);

    await liveHub.pollOnce();

    expect(operationalLogMock).toHaveBeenCalledWith("mihomo-live-failed", { scope: "poll" }, err);
  });

  it("retries deployment before runtime activation on the first healthy engine poll", async () => {
    const {
      liveHub,
      recoverDomainRuleDeploymentIfNeededMock,
      recoverIfNeededMock,
      startDomainRuleApplyWorkerMock,
      wakeDomainRuleApplyWorkerMock,
    } = await load();
    const events: string[] = [];
    recoverDomainRuleDeploymentIfNeededMock.mockImplementationOnce(async () => {
      events.push("deployment");
    });
    startDomainRuleApplyWorkerMock.mockImplementationOnce(async () => {
      events.push("apply-worker");
    });
    wakeDomainRuleApplyWorkerMock.mockImplementationOnce(() => {
      events.push("apply-worker:wake");
      return true;
    });
    recoverIfNeededMock.mockImplementationOnce(async () => {
      events.push("runtime");
    });

    await liveHub.pollOnce();

    await vi.waitFor(() => expect(recoverIfNeededMock).toHaveBeenCalledOnce());
    expect(events).toEqual(["deployment", "apply-worker", "apply-worker:wake", "runtime"]);
  });

  it("runs full deployment reconciliation after a genuine engine reconnect", async () => {
    const {
      getProxiesMock,
      liveHub,
      reconcileDomainRuleDeploymentMock,
      wakeDomainRuleApplyWorkerMock,
    } = await load();
    await liveHub.pollOnce();
    getProxiesMock.mockRejectedValueOnce(new Error("engine restarting"));
    await liveHub.pollOnce();

    await liveHub.pollOnce();

    await vi.waitFor(() => expect(reconcileDomainRuleDeploymentMock).toHaveBeenCalledOnce());
    expect(wakeDomainRuleApplyWorkerMock).toHaveBeenCalledTimes(2);
  });
});
