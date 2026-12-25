import { isDeepStrictEqual } from "node:util";
import type { Proxy as ProxyConfig } from "@submerge/shared";

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) out[key] = canonicalize(entry);
    }
    return out;
  }
  return value;
}

// Deterministic canonical JSON key for O(1) Map/Set deduplication across
// hundreds of proxies while preserving exact full-config identity.
export function proxyFingerprint(proxy: ProxyConfig): string {
  return JSON.stringify(canonicalize(proxy));
}

// A socket address is not a proxy identity: providers may emit several profiles
// on one server:port with different credentials, TLS/Reality, or transport fields.
// Compare the complete validated config so only truly identical outbounds collapse.
export function sameProxy(left: ProxyConfig, right: ProxyConfig): boolean {
  return isDeepStrictEqual(left, right);
}
