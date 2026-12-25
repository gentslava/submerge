# VPN Stack Hardening (Phases 1–3)

- **Status:** implemented
- **Date:** 2026-12-25
- **Plan:** [../plans/2026-12-25-vpn-stack-hardening.md](../plans/2026-12-25-vpn-stack-hardening.md)

## Problem

A full audit across live production subscriptions, source ingestion/parsing, mihomo config generation, probing, and failover revealed three compounding issues:

1. **Client negotiation & Xray/XHTTP parsing gaps (Phase 1):**
   - `fetchSubscription` hardcodes `User-Agent: clash.meta`. Providers like Opengate return a stripped 13-node TCP+REALITY Clash YAML to `clash.meta` while serving 23 rich multi-outbound profiles (245 outbounds across XHTTP/LTE, gRPC, WS, REALITY) to `Happ/*`. Conversely, Remnawave serves richer Clash YAML to `clash.meta` than to `Happ/*`. Client profile selection therefore must be **per-source**.
   - `v2rayOutboundToMihomo` has a `tlsSettings || realitySettings` precedence bug that breaks REALITY whenever empty `tlsSettings: {}` is present, omits `xhttp-opts` (flattening Xray `extra` and stripping `"0-0"` padding), fails to normalize `raw`/`splithttp`/`httpupgrade`/`websocket`, and drops `alpn`, `allowInsecure`, `wsSettings.host`, `realitySettings.password`, `user.encryption`, flat Xray v25 `settings`, and Trojan/VMess gRPC/H2 options.
   - `happ-decoder` drops subscriptions >200 KB (Opengate is already 189 KB), misses `hy2://`/`tuic://`/`anytls://`/`wireguard://` in its sniffer, drops HTTP response headers (forcing a fragile second `clash.meta` fetch), writes its result file non-atomically, and relies on an indirect `/mihomo/hwid.txt` file mirror.

2. **Scaling & failover bottlenecks at 200+ outbounds / 23 collapsed profiles (Phase 2):**
   - Collapsed `url-test` subgroups are duplicated per channel with `lazy: false`, causing probe storms (hundreds of concurrent probes per interval).
   - `Prober` only probes `group.now` via `/proxies/{leaf}/delay`, which never triggers mihomo subgroup failover when `#1` dies; `fillLastKnown` misses collapsed subgroups by key mismatch; `Prober` only probes Default's `testUrl` (ignoring non-default `optimal` channels) and can starve priority active-node probes under heavy sweeps.
   - `tickOptimal` permanently freezes when an active node has `delay == null`; `pickBest` probes sequentially (multi-minute failover outages); `highest-bandwidth` selects dead cached nodes; `tickManual` waits 300s and re-probes the whole fleet while on healthy fallback.
   - The 5s poll loop double-fetches `/proxies` and `/connections`, runs O(N²) `sameProxy` deep-equal scans, and rewrites SQLite `latency_history` every 5s (plus on every `nodes.list` read).

3. **Mihomo engine config, routing & failure diagnostics (Phase 3):**
   - In multi-channel and gateway modes, `MATCH` targets `AUTO` directly instead of `PROXY`, making manual node selection («Выбрать») on the Nodes screen a no-op for live traffic.
   - `multiConfig.ts` omits `unified-delay`, `tcp-concurrent`, `find-process-mode: off`, TCP keep-alive tuning, `geodata-loader: memconservative`, `profile.store-selected` in proxy mode, `sniffer` (breaking domain rules for LAN DoH/DoT clients in gateway/TUN mode), `expected-status` on `url-test` groups, and NTP/STUN/connectivity entries in gateway `fake-ip-filter`.
   - `getDelay` has a timeout race (`timeoutMs` vs mihomo `?timeout=`) and collapses instant HTTP 503 handshake failures (e.g. `REALITY Authentication: false` in 100ms) into generic `timeout` (`0`).
   - Collapsed subgroup members lack transport/security metadata in `NodeMember`, TLS-by-default protocols show security `"none"`, `mergeDbInventory` generates duplicate keys for excluded groups, and `passiveBandwidth` drops subgroup throughput attribution.

## Design

### Phase 1 — Per-Source Client Profile, Xray/XHTTP Parser & `happ-decoder`

- **Data model:** Add `client_profile TEXT NOT NULL DEFAULT 'clash'` (`"clash" | "happ"`) to `sources` (migration `0015_source_client_profile.sql`), `sourceSchema`, and `addSourceInput`. Add `sources.setClientProfile` tRPC mutation (`{ id, clientProfile }`) that persists the profile and immediately refreshes the source through `SourceRefreshCoordinator`.
- **Fetch negotiation:** `fetchSubscription` uses `"clash.meta"` for `"clash"` and `"Happ/3.0.0"` for `"happ"`. When `useHwid && hwid` is set, include companion device headers (`X-Device-Os: Android`, `X-Ver-Os: 14`, `X-Device-Model: Android`).
- **Xray & URI parser (`parse.ts`):**
  - Select `sec === "reality" ? ss.realitySettings : ss.tlsSettings`.
  - Normalize transport names: `raw → tcp`, `websocket → ws`, `splithttp → xhttp`, `httpupgrade → ws` + `ws-opts["v2ray-http-upgrade"]: true`.
  - Map Xray `xhttpSettings` / `splithttpSettings` (and `parseVless` `?extra=...`) to flattened kebab-case mihomo `xhttp-opts`, omitting `x-padding-bytes` when `"0"` or `"0-0"`.
  - Support `alpn`, `allowInsecure → skip-cert-verify`, `wsSettings.host`, `realitySettings.password`, `user.encryption` (non-`"none"`), flat Xray v25 `settings`, `grpc-opts`/`h2-opts` across VLESS/Trojan/VMess, and map `randomized → random` for `client-fingerprint`.
- **`happ-decoder`:** Increase body cap to 5 MB (filtering binary content types), expand sniffer schemes (`hysteria2://`, `hy2://`, `tuic://`, `anytls://`, `wireguard://`, base64url), capture response headers atomically (`tmp` + `os.replace`), accept direct `hwidValue` in `POST /decode`, and parse `SubscriptionMeta` directly from captured headers in `ingestHapp` before falling back to a secondary fetch.
- **Web UI (`SourceForm`, `SourceRow`):** Compact segmented profile selector (`Clash` / `Happ`) on subscription forms and an inline profile toggle on `sub`/`happ` source rows (matching Indigo Console tokens).

### Phase 2 — Scale, Collapsed Subgroups & Failover

- **Subgroup dedup & tuning (`multiConfig.ts`, `config.ts`):** Deduplicate collapsed `url-test` subgroups across channels when `(memberFlatIndices, tuning)` match; set `lazy: true` for `manual`-policy subgroups.
- **Group probing & Prober (`mihomo.ts`, `prober.ts`, `nodes/service.ts`):**
  - Add `getGroupDelay(group, url, options)` calling `GET /group/{group}/delay`.
  - When a collapsed group is pinged manually or its `now` member fails in `Prober`, probe the group via `/group/{group}/delay` so mihomo switches to a healthy member immediately.
  - Fix `Prober.fillLastKnown` for collapsed groups (populate members and derive group delay from active member).
  - Reserve 2 concurrency slots for `priority` active-node probes in `Prober.tick()`.
  - Generalize `Prober` to cover `(nodeName, testUrl)` targets across all enabled proxy channels (deduped by minimum `intervalSec`).
- **Controller & failover (`controller.ts`, `service.ts`):**
  - Fix `tickOptimal`: run EWMA/failover on `due` ticks even when `current.delay == null` (fail over after 2 consecutive unmeasured `due` ticks if reachable candidates exist); track `lastSampledTimestamp` per node to prevent stale-sample double-counting; prune vanished nodes from EWMA maps.
  - Parallelize `pickBest` with bounded concurrency (`12`).
  - Require liveness check in `pickByCriterion("highest-bandwidth")`.
  - Use a 30s health interval for `manual` + `onFailure: "fallback"`, and while on a healthy fallback node, only probe `pin` and `active`.
- **Poll loop performance (`singleton.ts`, `registry.ts`, `hub.ts`, `latency-history.ts`, `proxy-identity.ts`):**
  - Pass the single `/proxies` snapshot into `registry.runOnce` and share `/connections` between `totals` and `recordPassiveBandwidth`.
  - Replace O(N²) `sameProxy` scans with deterministic canonical proxy fingerprints (`proxyFingerprint`).
  - Maintain an in-memory `latency_history` cache (dirty-only SQLite upserts) and keep `nodes.list` read-only.

### Phase 3 — Mihomo Engine, Routing & Failure Diagnostics

- **Fix `PROXY` manual override routing (`multiConfig.ts`):** Route default proxy `MATCH` through `PROXY` (whose default selection is `AUTO`) in multi-channel and gateway modes when `!directDefault`, keeping non-default channels (`ch-*`) independent.
- **Engine defaults (`multiConfig.ts`):** Add `unified-delay: true`, `tcp-concurrent: true`, `find-process-mode: "off"`, `keep-alive-idle: 15`, `keep-alive-interval: 15`, `geodata-loader: "memconservative"`, `profile: { "store-selected": true }`, `sniffer` (HTTP/TLS/QUIC with safe `skip-domain`), `expected-status` on `url-test` groups (`"204"` for `generate_204`, else `"200-399"`), expanded gateway `fake-ip-filter`, and per-proxy default `client-fingerprint: "chrome"` on TLS proxies lacking one (mapping `randomized → random`).
- **Probe error diagnostics (`mihomo.ts`, `prober.ts`, `schemas.ts`, `nodes/service.ts`, Web UI):**
  - Give `getDelay`/`getGroupDelay` HTTP client `timeoutMs + 2000` headroom and pass `expected`.
  - Classify failures (`"timeout"` vs `"error"` with `elapsedMs` and optional sanitized `detail` for fast 503 handshake rejects) in `Prober` and expose optional `lastError` on `NodeItem` / `NodeMember`.
  - Surface distinct `ошибка` vs `timeout` badges in `NodeRow` / `nodeView`.
- **Collapsed subgroup observability (`nodes/service.ts`, `passiveBandwidth.ts`, `NodeRow.tsx`):**
  - Add optional `type`, `network`, `security` to `NodeMember` (joined from stored `ProxyConfig`).
  - Treat TLS-by-default protocols (`trojan`, `hysteria2`, `tuic`) as `security: "tls"` in `proxyMeta`.
  - Fix `mergeDbInventory` excluded subgroup member names (`${name} #${i + 1}`).
  - Attribute `passiveBandwidth` to enclosing collapsed subgroups in `chains` as well as leaf nodes.
