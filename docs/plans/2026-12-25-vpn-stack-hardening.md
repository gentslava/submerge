# VPN Stack Hardening — Implementation Plan (Phases 1–3)

- **Spec:** [../specs/2026-12-25-vpn-stack-hardening-design.md](../specs/2026-12-25-vpn-stack-hardening-design.md)
- **Status:** done

## Phase 1 — Full Happ / Xray / XHTTP Subscriptions

- [x] **1.1** Xray JSON & URI parser fixes (`parse.ts`, `parse.test.ts`): fix `tlsSettings || realitySettings`, `raw`/`splithttp`/`httpupgrade`/`websocket` normalization, full flattened `xhttp-opts` (stripping `"0-0"` padding + `parseVless` `?extra`), `alpn`, `allowInsecure`, `wsSettings.host`, `realitySettings.password`, VLESS `encryption`, flat Xray v25 `settings`, Trojan/VMess `grpc`/`h2`, `randomized → random`.
- [x] **1.2** `happ-decoder` hardening (`mitm_capture.py`, `server.py`, `happDecoder.ts`, `ingest.ts`, tests): 5 MB cap + binary filter, expanded sniffer schemes, atomic result write + response header capture, direct `hwidValue` in `/decode`, header-first metadata in `ingestHapp`.
- [x] **1.3** Per-source `clientProfile` (`"clash" | "happ"`): schema + Drizzle migration `0015_source_client_profile.sql`, `shared` schemas, `fetchSubscription` UA & companion HWID headers, `sources.setClientProfile` tRPC mutation + refresh, UI controls in `SourceForm.tsx` and `SourceRow.tsx` + tests.

## Phase 2 — Scale, Collapsed Subgroups & Failover Hardening

- [x] **2.1** Subgroup deduplication & `manual` `lazy: true` (`multiConfig.ts`, `config.ts`, tests) + `proxyFingerprint` O(N) dedup (`proxy-identity.ts`).
- [x] **2.2** Group delay probing (`getGroupDelay` in `mihomo.ts`), `Prober` subgroup failover + `fillLastKnown` fix + priority slot reservation + multi-channel `testUrl` targets (`prober.ts`, `singleton.ts`, `nodes/service.ts`, tests).
- [x] **2.3** Controller & failover fixes (`controller.ts`, `registry.ts`, `channels/service.ts`, tests): `tickOptimal` `delay == null` failover + timestamp dedup + map pruning, bounded parallel `pickBest`, `highest-bandwidth` liveness check, `tickManual` 30s fallback + targeted recovery probe.
- [x] **2.4** Poll loop optimization (`hub.ts`, `singleton.ts`, `registry.ts`, `latency-history.ts`, `nodes/service.ts`, tests): eliminate duplicate `/proxies` & `/connections` fetches; in-memory `WeakMap`-cached dirty-tracked `latency_history`.

## Phase 3 — Mihomo Engine, Routing & Failure Diagnostics

- [x] **3.1** Fix orphaned `PROXY` selector in multi-channel & gateway rules (`multiConfig.ts`, `multiConfig.test.ts`, `gateway-config.test.ts`).
- [x] **3.2** Mihomo engine best-practice defaults (`multiConfig.ts`, tests): `unified-delay`, `tcp-concurrent`, `find-process-mode: off`, keep-alive, `geodata-loader: memconservative`, `profile.store-selected`, `sniffer`, `expected-status`, expanded gateway `fake-ip-filter`, per-proxy TLS `client-fingerprint` fallback.
- [x] **3.3** Structured probe error diagnostics (`mihomo.ts`, `prober.ts`, `schemas.ts`, `nodes/service.ts`, `NodeRow.tsx`, `nodeView.ts`, tests): `+2s` fetch headroom, `expected` query param, fast 503 handshake error vs timeout classification & UI badge.
- [x] **3.4** Collapsed subgroup observability (`nodes/service.ts`, `passiveBandwidth.ts`, `NodeRow.tsx`, tests): `NodeMember` transport/security badges, `proxyMeta` TLS-by-default fix, `mergeDbInventory` unique member names, subgroup `passiveBandwidth` attribution.

## Gates

- Each phase passes `verify:static` (Biome CI, design tokens check, `tsc -b`, `web tsc --noEmit`, all unit tests, production build) and an independent adversarial code review before advancing.
- Final wide-scope adversarial review across all phases completed via two independent reviewers (Server & Protocol Reviewer + Web UI & Contract Reviewer). All P1/P2 findings resolved:
  - `multiConfig.ts`: guarded subgroup member renames by `beforeFlatLen` so non-default channels never overwrite Default subgroup member names.
  - `ingest.ts` + `mitm_capture.py`: replaced `new Headers(decoded.headers)` with UTF-8-safe `HeaderLookup`, removed `application/octet-stream` from `BINARY_CT_PREFIXES`, filtered sensitive headers, and checked leading `proxies:` in base64 YAML.
  - `sources/service.ts` + `refresh.ts` + `SourceForm.tsx` + `SourceRow.tsx`: restricted `clientProfile` to HTTP `sub` sources on both server and UI, replaced nonexistent `bg-accent-soft`/`text-[11px]`/hand-rolled `<fieldset>` with canonical `Segmented` + `bg-accent-bg`/`text-accent-text`/`text-fine`, gated `onSubmit` with `supportsClientProfile`, added `forceNew` refresh option to prevent profile-switch coalescing onto stale in-flight refreshes, and prevented `clientProfile` rollback on post-DB `config-write` errors.
  - `prober.ts` + `nodes/service.ts` + `nodes/router.ts` + `NodesScreen.tsx` + `NodeRow.tsx`: guarded `observe()` `lastError` deletion with timestamp check, synced manual pings into `prober`, avoided double-timeout fallback on 503 group delay errors, attached `member.type` unconditionally, fixed `passiveBandwidth.ts` for `ch-<id>::<base>` subgroups, and added regression tests (`SourceRow.test.tsx`, `SourceForm.test.tsx`, `multiConfig.test.ts`, `ingest.test.ts`, `service.test.ts`).
