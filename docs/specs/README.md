# Specifications

What we build and why. Each spec carries a `Status` line in its header; this index is the
quick map. Update both when a spec ships.

| Spec | Status |
|---|---|
| [2026-12-28 runtime node reliability, backup tiers & honest bandwidth](2026-12-28-node-reliability-and-backup-tiers-design.md) | in progress |
| [2026-12-25 VPN stack hardening (Phases 1–3)](2026-12-25-vpn-stack-hardening-design.md) | implemented |
| [2026-11-01 engine network activation](2026-11-01-network-activation-design.md) | implemented and verified locally; not merged or deployed |
| [2026-10-30 default route selection](2026-10-30-default-route-design.md) | implemented and verified locally; not merged or deployed |
| [2026-10-30 manual Mihomo credentials](2026-10-30-manual-mihomo-secret.md) | implemented and verified locally; not merged or deployed |
| [2026-10-11 TUN engine and deployment](2026-10-11-gateway-design.md) | implemented and verified locally; not deployed |
| [2026-10-11 native Proxy / TUN settings](2026-10-11-tun-settings-design.md) | implemented and verified locally; not deployed |
| [2026-10-07 single-node JSON/YAML import](2026-10-07-single-node-import-design.md) | implemented and verified locally; prepared for PR |
| [2026-06-29 v2 stack design](2026-06-29-submerge-v2-stack-design.md) | implemented (v2 shipped, phases 1–6) |
| [2026-07-01 node collapse](2026-07-01-node-collapse-design.md) | implemented |
| [2026-07-01 channel routing](2026-07-01-channel-routing-design.md) | implemented (phases 1–2; multi-channel 3a/3b — routing UI + domain presets) |
| [2026-07-02 protocol parsers (Phase A)](2026-07-02-protocol-parsers-design.md) | implemented |
| [2026-07-02 AmneziaWG / WireGuard (Phase B)](2026-07-02-amneziawg-phaseb-design.md) | implemented (B1); hosted `vpn://` v2 — future B2 |
| [2026-07-03 background node prober](2026-07-03-background-prober-design.md) | implemented |
| [2026-07-06 connections screen](2026-07-06-connections-design.md) | implemented |
| [2026-07-06 node exclusion + pool inventory fix](2026-07-06-node-exclusion-design.md) | implemented (A/A2/B) |
| [2026-07-07 «Оптимальный» policy (historical-winner selection)](2026-07-07-optimal-policy-design.md) | implemented |
| [2026-07-07 routing Phase 4 (rule-providers · keyword/geo · speed test)](2026-07-07-routing-phase4-design.md) | implemented (4a–4c) |
| [2026-07-13 system Direct channel](2026-07-13-direct-channel-design.md) | implemented |
| [2026-07-15 Traffic screen](2026-07-15-traffic-screen-design.md) | proposed |
| [2026-07-15 Logs screen](2026-07-15-logs-screen-design.md) | proposed |
| [2026-07-15 Diagnostics screen](2026-07-15-diagnostics-screen-design.md) | proposed |
| [2026-07-19 exact proxy identity routing fix](2026-07-19-proxy-identity-routing-fix.md) | implemented |
| [2026-07-21 subscription refresh, multi-target health, and failover](2026-07-21-refresh-health-failover-design.md) | auto-refresh implemented; health/failover deferred |
| [2026-08-03 domain intelligence and guarded custom-rule automation](2026-08-03-domain-intelligence-design.md) | report/review, CLI, and guarded apply approved; production enablement separate; first install requires an explicit scope |
