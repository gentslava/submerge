import {
  type NodeBandwidthSource,
  type NodeItem,
  type NodeProbeError,
  type NodeRuntimeHealth,
  PSEUDO_NODE_SET,
  type Source,
} from "@submerge/shared";
import { pluralRu } from "@/lib/plural";

export type LatencyClass = "online" | "slow" | "timeout" | "idle";

export function latencyClass(delay: number | null): LatencyClass {
  if (delay === null) return "idle";
  if (delay <= 0) return "timeout";
  if (delay < 500) return "online";
  return "slow";
}

export function isPseudo(name: string): boolean {
  return PSEUDO_NODE_SET.has(name);
}

export function realNodes(all: NodeItem[]): NodeItem[] {
  return all.filter((node) => !PSEUDO_NODE_SET.has(node.name));
}

export function latencyLabel(delay: number | null, lastError?: NodeProbeError): string {
  if (delay === null) return "— ms";
  if (delay <= 0) return lastError?.kind === "error" ? "ошибка" : "timeout";
  return `${delay} ms`;
}

export function probeErrorTitle(
  delay: number | null,
  lastError?: NodeProbeError,
): string | undefined {
  if (delay === null || delay > 0 || !lastError) return undefined;
  const parts: string[] = [lastError.kind === "error" ? "Ошибка подключения" : "Таймаут"];
  if (lastError.status !== undefined) parts.push(`HTTP ${lastError.status}`);
  if (lastError.elapsedMs !== undefined) parts.push(`${lastError.elapsedMs} ms`);
  if (lastError.detail) parts.push(lastError.detail);
  return parts.join(" · ");
}

export function formatBandwidthBadge(
  bw: { mbps: number; source: NodeBandwidthSource } | null,
): { text: string; title: string } | null {
  if (!bw || !Number.isFinite(bw.mbps)) return null;
  if (bw.source === "passive") {
    if (bw.mbps < 1) return null;
    return {
      text: `пик ${Math.round(bw.mbps)} Мбит/с`,
      title: "Пик реального трафика (не спидтест)",
    };
  }
  if (bw.mbps < 0.1) return null;
  const formatted = bw.mbps < 9.95 ? bw.mbps.toFixed(1) : String(Math.round(bw.mbps));
  return {
    text: `${formatted} Мбит/с`,
    title: "Результат активного теста скорости",
  };
}

export function runtimeHealthBadge(
  health?: NodeRuntimeHealth,
): { label: string; title: string; degraded: boolean } | null {
  // Only surface a badge when the node is actually benched by the runtime
  // circuit breaker — 1-2 isolated errors over 15 minutes are visual noise.
  if (!health?.degraded) return null;
  const parts = ["Частые сбои подключений"];
  if (health.errors15m > 0) parts.push(`${health.errors15m} за 15 мин`);
  if (health.lastErrorKind) parts.push(health.lastErrorKind);
  parts.push("временно отстранён из автовыбора");
  return {
    label: "нестабилен",
    title: parts.join(" · "),
    degraded: true,
  };
}

// Tailwind classes per latency class — kept here so every node component stays in sync.
export const dotColors: Record<LatencyClass, string> = {
  online: "bg-online",
  slow: "bg-slow",
  timeout: "bg-timeout",
  idle: "bg-idle",
};

export const latencyTextColors: Record<LatencyClass, string> = {
  online: "text-online",
  slow: "text-slow",
  timeout: "text-timeout",
  idle: "text-text-tertiary",
};

// QUIC-family proxy types have no tcp/tls transport — their transport is QUIC.
const QUIC_TYPES = new Set(["hysteria", "hysteria2", "tuic"]);

export interface BadgeableNode {
  type?: string | undefined;
  network?: string | undefined;
  security?: NodeItem["security"];
}

// Transport badge for a real node (uppercased: TCP/WS/GRPC/…). `node.network` wins;
// otherwise QUIC for QUIC-family types, TCP for the tcp family. null when neither
// transport nor a real-node signal is known (e.g. a group).
export function transportBadge(node: BadgeableNode): string | null {
  if (node.network) return node.network.toUpperCase();
  if (node.type?.toLowerCase() === "wireguard") return "UDP"; // WireGuard / AmneziaWG are UDP
  if (node.type && QUIC_TYPES.has(node.type.toLowerCase())) return "QUIC";
  if (node.security) return "TCP";
  return null;
}

// Security badge: Reality/TLS/AmneziaWG surfaced, "none" and unknown omitted.
export function securityBadge(node: BadgeableNode): string | null {
  if (node.security === "reality") return "Reality";
  if (node.security === "tls") return "TLS";
  if (node.security === "amneziawg") return "AmneziaWG";
  return null;
}

// Type badges derived from a node: protocol · transport · security — the real
// connection metadata ("VLESS · TCP · Reality" / "· WS · TLS"), matching Happ's
// tags minus the non-node "JSON" format field. security is dropped when it's none.
export function typeBadges(node: BadgeableNode): string[] {
  const badges: string[] = [];
  if (node.type) badges.push(node.type.toUpperCase());
  const transport = transportBadge(node);
  if (transport) badges.push(transport);
  const security = securityBadge(node);
  if (security) badges.push(security);
  return badges;
}

// Russian-pluralized server count for a collapsed group's sub-line ("5 серверов").
// A group is a url-test bundle of same-named servers, so its protocol badge would
// read "URLTEST" — the count is the honest, meaningful thing to show instead.
export function serverCountLabel(n: number): string {
  return `${n} ${pluralRu(n, ["сервер", "сервера", "серверов"])}`;
}

// A subscription group: an enabled source's label + its unclaimed real nodes. Source
// order assigns a same-named node to its first matching source, then orphans trail.
export interface NodeGroup {
  key: string;
  label: string;
  kind: Source["kind"] | "other";
  hwid: boolean;
  source?: Source;
  nodes: NodeItem[];
}

// Build display groups by matching each node's name to a source's proxies[].
// Pseudo modes (AUTO/DIRECT/…) are excluded — they render in their own section.
export function groupNodes(nodes: NodeItem[], sources: Source[]): NodeGroup[] {
  const claimed = new Set<string>();
  const ownedByAnySource = new Set(sources.flatMap((source) => source.proxies.map((p) => p.name)));
  const ordered = sources
    .filter((source) => source.enabled)
    .sort((a, b) => a.sortOrder - b.sortOrder);
  const groups: NodeGroup[] = [];

  for (const src of ordered) {
    const owned = new Set(src.proxies.map((p) => p.name));
    const members = nodes.filter((n) => owned.has(n.name) && !claimed.has(n.name));
    for (const m of members) claimed.add(m.name);
    if (members.length > 0) {
      groups.push({
        key: `src-${src.id}`,
        label: src.label,
        kind: src.kind,
        hwid: src.hwid,
        source: src,
        nodes: members,
      });
    }
  }

  const orphans = nodes.filter(
    (node) => !claimed.has(node.name) && !ownedByAnySource.has(node.name),
  );
  if (orphans.length > 0) {
    groups.push({ key: "other", label: "Прочие", kind: "other", hwid: false, nodes: orphans });
  }

  return groups;
}

// Format a mihomo /traffic rate (bytes per second) honestly as a throughput value.
export function formatRate(bytesPerSec: number): string {
  if (bytesPerSec <= 0) return "0 Б/с";
  const units = ["Б", "КБ", "МБ", "ГБ"];
  let v = bytesPerSec;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  const digits = v >= 100 || i === 0 ? 0 : 1;
  return `${v.toFixed(digits)} ${units[i]}/с`;
}

// Format a cumulative byte total (e.g. 8.4 ГБ) — no per-second suffix.
export function formatBytes(bytes: number): string {
  if (bytes <= 0) return "0 Б";
  const units = ["Б", "КБ", "МБ", "ГБ", "ТБ"];
  let v = bytes;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  const digits = v >= 100 || i === 0 ? 0 : 1;
  return `${v.toFixed(digits)} ${units[i]}`;
}
