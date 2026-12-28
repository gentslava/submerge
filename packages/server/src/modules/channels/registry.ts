import type { Channel, DecisionEntry, ProxyChannel } from "@submerge/shared";
import type { ProxiesResponse } from "../../clients/mihomo.js";
import type { RuntimeHealthScore } from "../nodes/health.js";
import { ChannelController, toGroupView } from "./controller.js";
import { groupNameFor } from "./pool.js";
import { policyProbe } from "./service.js";

export interface RegistryDeps {
  listChannels: () => Channel[];
  fetchProxies: () => Promise<ProxiesResponse>;
  probe: (name: string, url: string) => Promise<number | null>;
  select: (group: string, name: string) => Promise<void>;
  clearFixed: (group: string) => Promise<void>;
  bandwidthOf?: (name: string) => number | null;
  runtimeHealthOf?: (name: string) => RuntimeHealthScore | null;
  isBackup?: (name: string) => boolean;
  /** Optional per-tick factory to avoid repeated DB queries inside a poll tick. */
  createBackupMatcher?: () => (name: string) => boolean;
  persistReason: (channelId: string, reason: string, at: number) => void;
  now: () => number;
}

// Mutable holder so a cached ChannelController's `readChannel` always resolves to
// the latest row (e.g. after channels.setPolicy) without recreating the controller
// — recreating would drop its transient state (failures/heldSince/lastCheck) and
// break throttling/hold-window behavior across polls.
interface ChannelBox {
  current: ProxyChannel;
  busy?: boolean;
  cancelled?: boolean;
}

// Ticks one ChannelController per channel, every poll. Each channel gets its own
// controller instance (created lazily, cached by id) so its transient state never
// leaks across channels — the same reason ChannelController itself keeps that
// state as private fields rather than parameters.
export class ControllerRegistry {
  private controllers = new Map<string, ChannelController>();
  private boxes = new Map<string, ChannelBox>();
  private currentBackupMatcher: ((name: string) => boolean) | null = null;

  constructor(private deps: RegistryDeps) {}

  private controllerFor(channel: ProxyChannel): ChannelController {
    const box = this.boxes.get(channel.id) ?? { current: channel };
    box.current = channel;
    this.boxes.set(channel.id, box);
    const existing = this.controllers.get(channel.id);
    if (existing) return existing;

    const checkCurrent = () => {
      if (box.cancelled || this.boxes.get(channel.id) !== box) {
        throw new Error("Channel tick superseded");
      }
    };
    const readChannel = () => box.current;
    const ctrl = new ChannelController({
      readChannel,
      group: groupNameFor(channel),
      probe: async (name, url) => {
        checkCurrent();
        const result = await this.deps.probe(name, url);
        checkCurrent();
        return result;
      },
      select: async (group, name) => {
        checkCurrent();
        await this.deps.select(group, name);
        checkCurrent();
      },
      clearFixed: async (group) => {
        checkCurrent();
        await this.deps.clearFixed(group);
        checkCurrent();
      },
      ...(this.deps.bandwidthOf ? { bandwidthOf: this.deps.bandwidthOf } : {}),
      ...(this.deps.runtimeHealthOf ? { runtimeHealthOf: this.deps.runtimeHealthOf } : {}),
      ...(this.deps.createBackupMatcher || this.deps.isBackup
        ? {
            isBackup: (name: string) =>
              this.currentBackupMatcher?.(name) ?? this.deps.isBackup?.(name) ?? false,
          }
        : {}),
      persistReason: (reason, at) => {
        checkCurrent();
        this.deps.persistReason(channel.id, reason, at);
      },
      now: this.deps.now,
    });
    this.controllers.set(channel.id, ctrl);
    return ctrl;
  }

  async runOnce({
    backgroundProbes = false,
    proxies,
  }: {
    backgroundProbes?: boolean;
    proxies?: ProxiesResponse;
  } = {}): Promise<void> {
    const chs = this.deps.listChannels();
    // A disabled non-default channel is excluded from control entirely — it must
    // not be ticked/pinned. The Default always runs regardless of its own
    // `enabled` flag (it's the permanent catch-all).
    const active = chs
      .filter((ch): ch is ProxyChannel => ch.target === "proxy")
      .filter((ch) => ch.isDefault || ch.enabled);
    // Drop cached controllers (and their boxes) for channels that are no longer
    // live — removed OR disabled — so a re-created/re-enabled channel with the
    // same id starts from a fresh controller rather than resurrecting stale
    // transient state.
    const liveIds = new Set(active.map((ch) => ch.id));
    for (const id of this.controllers.keys()) {
      if (!liveIds.has(id)) {
        this.controllers.delete(id);
        this.boxes.delete(id);
      }
    }
    if (!active.length) return;
    this.currentBackupMatcher = this.deps.createBackupMatcher?.() ?? this.deps.isBackup ?? null;
    const px = (proxies ?? (await this.deps.fetchProxies())).proxies;
    for (const ch of active) {
      const pending = this.boxes.get(ch.id);
      if (pending?.busy) {
        if (JSON.stringify(pending.current.policy) !== JSON.stringify(ch.policy))
          pending.cancelled = true;
        continue;
      }
      const ctrl = this.controllerFor(ch);
      const box = this.boxes.get(ch.id);
      if (!box) continue;
      const group = groupNameFor(ch);
      // Measure each node on the URL this channel's policy decides on, so the
      // decision-log delta agrees with the node cards (nodes/service.toNodeView).
      const view = toGroupView(px, group, policyProbe(ch.policy).url);
      // The group's leftover manual pin (mihomo's `fixed`), if any — the speed
      // controller clears it so an accidental pin can't freeze the latency race.
      const fixed = px[group]?.fixed ?? null;
      // A sticky/manual fallback can take dozens of network round trips.
      // Skip overlapping pulses instead of queuing stale snapshots.
      box.busy = true;
      const tick = ctrl
        .tick(view, fixed)
        .catch(() => {
          // Isolate failures and obsolete ticks from other channels.
        })
        .finally(() => {
          box.busy = false;
          if (box.cancelled) {
            ctrl.reset();
            box.cancelled = false;
          }
        });
      if (!backgroundProbes || (ch.policy.kind !== "sticky" && ch.policy.kind !== "manual"))
        await tick;
    }
  }

  recent(): DecisionEntry[] {
    const all: DecisionEntry[] = [];
    for (const ctrl of this.controllers.values()) all.push(...ctrl.recent());
    return all.sort((a, b) => b.at - a.at);
  }

  reset(channelId: string): void {
    const box = this.boxes.get(channelId);
    if (box?.busy) box.cancelled = true;
    this.controllers.get(channelId)?.reset();
  }
}
