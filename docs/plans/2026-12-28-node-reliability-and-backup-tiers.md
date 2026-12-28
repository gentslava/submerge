# Runtime Node Reliability, Backup Tiers & Honest Bandwidth — Implementation Plan

- **Spec:** [../specs/2026-12-28-node-reliability-and-backup-tiers-design.md](../specs/2026-12-28-node-reliability-and-backup-tiers-design.md)
- **Status:** in progress

## Slice 1 — Runtime Node Health (`NodeHealthTracker`)
- [x] **1.1** Add `nodeRuntimeHealthSchema` to `packages/shared/src/schemas.ts` (`runtimeHealth` on `nodeItemSchema` & `nodeMemberSchema`).
- [x] **1.2** Implement `NodeHealthTracker` in `packages/server/src/modules/nodes/health.ts` + unit tests (`health.test.ts`): parse Mihomo `info` routing successes (including multi-hop `PROXY[AUTO][AUTO-primary][node]` & bracketed node names) + `warning`/`error` dial failures (`521`/`502`/`timeout`/`deadline`/`connect`), resolve leaf/subgroup via group `now` + IPv4/IPv6 `server:port`, compute sliding 15m reliability factor and escalating burst/ratio cooldown.
- [x] **1.3** Wire `nodeHealthTracker` into `LogHub.onMihomoFrame` (`modules/logs/singleton.ts`), `live/singleton.ts` (non-excluded topology updates + view overlay), and `ChannelController` / `ControllerRegistry` / `channels/instance.ts` (throttled immediate degraded evacuation + `eff` penalty + cooldown demotion + tests).

## Slice 2 — Global Backup Tier (`Primary` vs `Резерв`) + Auto-Backup Pattern
- [x] **2.1** Schema + migration `0016_backup_nodes_and_bandwidth_source.sql` (`backup_nodes` table + `node_bandwidth.source` column + journal/snapshot + migration upgrade test in `client.test.ts`).
- [x] **2.2** Implement `getManualBackupSet`, `setBackup`, `parseBackupKeywords`, `createBackupMatcher`, `resolveBackupSets` (`nodes/service.ts`), `nodes.setBackup` tRPC mutation (`nodes/router.ts`), and bounded `backupNodePattern` config re-apply in `settings/router.ts`.
- [x] **2.3** Support `backupNames` in `multiConfig.ts` (`fallback` over `<group>-primary` + `<group>-backup` for `speed`, matching namespaced/collapsed entries; primary-first ordering for `select`) and per-tick `createBackupMatcher` tier preference + primary recovery in `ChannelController` (`optimal`, `sticky`, `manual` fallback) + unit tests.
- [x] **2.4** Web UI: `backup`/`backupAuto` & `runtimeHealth` indicators and 1-click «В резерв» toggle in `NodeRow.tsx`, `NodeGroup.tsx`, `NodeList.tsx`, `NodesScreen.tsx`; auto-backup keywords control + preset button in `SettingsScreen.tsx` + tests.

## Slice 3 — Honest Speed / Bandwidth Attribution
- [x] **3.1** Update `bandwidth.ts`, `passiveBandwidth.ts` (`MIN_PASSIVE_BANDWIDTH_MBPS = 1`, skip `PROBE` & internal tier groups, preserve fresh speedtest rows), `speedtest.ts` (`source: "speedtest"`), and unit tests.
- [x] **3.2** Update `SpeedTestContext.tsx` & `NodeRow.tsx` to distinguish active speedtest (`74 Мбит/с`) from passive traffic peak (`пик 367 Мбит/с`) with honest tooltips and zero `0 Мбит/с` noise + tests.

## Slice 4 — `DomainValidationSchedulerError` (`coverage-failure`) Diagnostics & Fix
- [x] **4.1** Surface sanitized `incompleteSourceIds` on `DomainValidationSchedulerError` and in `operationalLog` (`scheduler.ts`, `executor.ts`, `logs/events.ts`, `logs/singleton.ts`, tests).
- [ ] **4.2** Inspect live `home.server` `sources` field after deploy to confirm exact `coverage-failure` source.

## Stage-3 Adversarial Review (Resolved Findings)
- **Reviewers:** Independent Server & Engine Adversarial Reviewer (`890d5050`), Independent Web UI & Contract Adversarial Reviewer (`4cffda1c`).
- **Resolved:**
  - `health.ts`: multi-hop `ROUTED_USING_RE` (`PROXY[AUTO][AUTO-primary][node]` + bracketed names), IPv6 bracket normalization, optional/nested-paren `DIAL_ERROR_RE`, `:port` stripping in `classifyDialError`, strike reset before `lastFailureAt` overwrite, stale node sweeping, internal tier group exclusion (`AUTO-primary`/`AUTO-backup`), and non-excluded proxy filtering in `live/singleton.ts`.
  - `events.ts`: bounded itemized regex for up to 8×64-char safe source IDs matching `scheduler.ts`.
  - `controller.ts` & `registry.ts`: throttled `sticky` degraded evacuation (no 5s probe storm), `!due` guard before `optimal` slow/proactive paths, `manual` fallback tier+health awareness, and per-tick `createBackupMatcher` snapshot.
  - `multiConfig.ts` & `service.ts`: match `backupNames` against both final and original `raceName` (covers `ch-*::*` and `* #1`), always mark `backupAuto` on pattern match, and bound `backupNodePattern` to 512 chars / 32 keywords.
  - `passiveBandwidth.ts`: skip `AUTO-primary`/`AUTO-backup` and `PROBE` chains, add `resetPassiveBandwidthState`.
  - Web UI (`SettingsScreen.tsx`, `NodeRow.tsx`, `NodeList.tsx`, `nodeView.ts`, `fixtures.ts`): fixed `BackupPatternControl` blur-vs-click race + Enter submit + explicit clear save + `nodes.list` invalidation + removed duplicate dividers; moved disabled backup tooltip onto wrapper `div`; moved mobile status badges into dedicated non-wrapping row; fixed honest passive bandwidth tooltip and `9.96` rounding; added `backupPending` double-click guard and `nodes.setBackup` E2E fixture.

## Gates
- Full static verification (`Biome CI`, design tokens check, `tsc -b`, `web tsc --noEmit`, all `shared`/`server`/`web` unit tests + `vite build`).
- Mandatory independent adversarial code review (Server + Web UI) with all valid findings resolved before committing/pushing.
- Deploy via GHCR + Dokploy, verify live prod (`home.server`) and reply to handoff `msg_6a1cd6abb2b4`.
