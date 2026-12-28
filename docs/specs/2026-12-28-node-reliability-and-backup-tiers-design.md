# Runtime Node Reliability, Backup Tiers & Honest Bandwidth

- **Status:** in progress
- **Date:** 2026-12-28
- **Plan:** [../plans/2026-12-28-node-reliability-and-backup-tiers.md](../plans/2026-12-28-node-reliability-and-backup-tiers.md)

## Problem

Production telemetry from `home.server` exposed four compounding failure modes in node selection and observability:

1. **Runtime-blind selection:** Emergency Cloudflare WebSocket nodes (`· запас`) return slightly lower one-shot `generate_204` probe delays (`81–93 ms`) than direct XHTTP+XMUX nodes (`⚡`, `110–120 ms`) because the Cloudflare edge sits closer geographically. Under real traffic, however, those Cloudflare nodes drop ~40% of TCP SYNs on one anycast IP and trigger `521` / `502` / `i/o timeout` / `context deadline exceeded` (~916 dial errors/24h vs 0 on `⚡`) with 1.4–2× worse real TTFB. Submerge already streams Mihomo's `/logs` (`LogHub.onMihomoFrame`), yet `ChannelController` never feeds runtime dial errors into node scoring or failover.
2. **Flat channel pools (no Primary vs Backup tier):** `channel_pool` treats emergency backup nodes as equal peers in the same latency race as primary nodes. There is no way to mark a node (or an auto-matching pattern such as `запас, backup, fallback`) as backup-only so it stays idle while any primary node is healthy and activates only when all primaries fail.
3. **Conflated speed telemetry (`0 Мбит/с` vs `367 Мбит/с`):** `node_bandwidth` stores both on-demand 25 MB speed tests and passive `/connections` traffic peaks in one table without provenance (`source`), and sub-0.5 Mbps background traffic on unused nodes rounds via `toFixed(0)` to a misleading `0 Мбит/с` while actively-used Cloudflare nodes display `367 Мбит/с`.
4. **Opaque `DomainValidationSchedulerError` (`category: "coverage-failure"`):** The scheduler logs repeated `coverage-failure` warnings every 15 minutes without surfacing which `incompleteSourceIds` caused `readProductionDomainCoverage` to return `incomplete` (e.g. stale provider cache `mtime > 48h`, unsupported provider syntax, or `geosite.dat` permission bit check).

## Design

### 1. Runtime Node Health (`NodeHealthTracker`)

- **Ingestion:** `packages/server/src/modules/nodes/health.ts` subscribes to `LogHub.onMihomoFrame` alongside `domainIntelligenceObserver`:
  - **Successes:** `level === "info"` frames matching `^\[(TCP|UDP)\]\s+.*?\s+using\s+([^[\s]+)\[([^\]]+)\]` credit the leaf node inside `[...]` (and its enclosing collapsed subgroup when mapped).
  - **Dial failures:** `level === "warning" | "error"` frames matching `^\[(TCP|UDP)\]\s+dial\s+([^\s(]+)\s+\(.*?\).*?\berror:\s*(.+)$` (skipping `DIRECT`/`REJECT`) attribute the failure to the active exit node(s): first matching `<host>:<port>` in the error text against the active group's resolved node (or unique endpoint), falling back to the group's current `now` chain (`PROXY → AUTO → node`, `ch-* → node`, `subgroup → leaf`). Error kinds are classified into `http-521`, `http-502`, `timeout`, `deadline`, `connect`, `other`.
- **Scoring & circuit breaker:**
  - Sliding window: 15 minutes (`RUNTIME_WINDOW_MS = 15 * 60_000`) + 60-second burst counter (`RUNTIME_BURST_MS = 60_000`).
  - **Cooldown trigger (degraded):** either `>= 3` dial errors within 60 s, OR `>= 10` total attempts in 15 min with error rate `>= 15%` (and `>= 3` errors). Cooldown escalates per strike (`5 min → 15 min → 30 min`) and resets after 30 min clean.
  - **Health factor:** `factor = Math.max(0.05, 1 - errorRate * 2)` (1.0 when `< 2` errors), applied to `optimal` effective latency (`eff = lat / (probeSuccess * runtimeFactor)`).
- **Controller integration (`ChannelController`):**
  - `optimal`: evacuates a degraded active node immediately (even between `due` ticks!), penalizes `eff` by `runtimeFactor`, and demotes cooled-down nodes to last-resort fallback.
  - `sticky`: evacuates a degraded pinned node immediately without waiting for `generate_204` to fail, and skips cooled-down candidates in `pickByCriterion` unless no healthy candidate remains.
- **UI observability:** `nodeItemSchema` / `nodeMemberSchema` carry optional `runtimeHealth?: { errors15m: number; lastErrorKind?: string; degraded: boolean }`. `NodeRow` surfaces a compact warning indicator + tooltip when `errors15m > 0`.

### 2. Global Backup Tier (`Primary` vs `Резерв`) + Auto-Backup Pattern

- **Persistence:**
  - `backup_nodes` table (`name TEXT PRIMARY KEY`) in `schema.ts` + migration `0016_backup_nodes_and_bandwidth_source.sql` (symmetric with `excluded_nodes`).
  - Optional `backupNodePattern` setting (comma-separated case-insensitive keywords, e.g. `"запас, backup, fallback, резерв"` — safe substring matching with zero ReDoS risk).
  - `resolveBackupSet(db, proxies)` unions explicit `backup_nodes` with any proxy/collapsed base name matching `backupNodePattern`.
- **Engine & Controller behavior:**
  - **`speed` channels (`multiConfig.ts`):** When a `speed` channel has both primary and backup candidates, emit `<group>-primary` (`type: url-test`, racing primaries) + `<group>-backup` (`type: url-test`, `lazy: true`, backups) under `<group>` (`type: fallback`, `proxies: ["<group>-primary", "<group>-backup"]`). When a channel has only primaries or only backups, emit the standard single `url-test` group unchanged.
  - **`optimal` / `sticky` channels (`multiConfig.ts` + `ChannelController`):** Emit primary members before backup members in the `select` group. `ChannelController` partitions reachable candidates into `primary` and `backup`: whenever any healthy non-cooldown primary exists, backup nodes are excluded from selection and a channel currently on a backup node proactively returns to the best primary. Backup nodes are used automatically if and only if all primaries are unreachable or cooled down.
  - **`PROXY` manual override:** Backup nodes stay manually selectable in `PROXY` (unlike `excluded_nodes`).
- **API & UI:**
  - `nodes.setBackup` tRPC mutation (`{ name, backup }`) toggles manual backup status and runs `applyConfig(db)` (like `nodes.setExcluded`).
  - `settings.set` for `backupNodePattern` triggers `applyConfig(db)` so Mihomo groups re-tier immediately.
  - `NodeItem` carries `backup?: boolean` and `backupAuto?: boolean` (whether matched by `backupNodePattern`). `NodeRow` displays a subtle `резерв` badge and a 1-click toggle button (desktop action cell + mobile context menu); `SettingsScreen` provides the auto-backup keywords control with a 1-click preset button (`запас, backup, fallback, резерв`).

### 3. Honest Speed / Bandwidth Attribution

- **Persistence:** Add `source TEXT NOT NULL DEFAULT 'passive'` (`"speedtest" | "passive"`) to `node_bandwidth` (migration `0016_backup_nodes_and_bandwidth_source.sql`).
- **Collection:**
  - `passiveBandwidth.ts` ignores samples `< 1` Mbps (`MIN_PASSIVE_BANDWIDTH_MBPS = 1`) and never overwrites a fresh `"speedtest"` row with a `"passive"` peak.
  - `speedtest.ts` writes with `source: "speedtest"`, always replacing passive estimates with real measured throughput.
- **UI (`SpeedTestContext`, `NodeRow`):**
  - Active speed test renders `${Math.round(mbps)} Мбит/с` (tooltip: `Тест скорости`).
  - Passive peak (`>= 1 Mbps`) renders `пик ${Math.round(mbps)} Мбит/с` (tooltip: `Пик реального трафика (не спидтест)`).
  - Values `< 1 Mbps` are never displayed as `0 Мбит/с`.

### 4. `DomainValidationSchedulerError` (`coverage-failure`) Diagnostics & Fix

- Carry sanitized `incompleteSourceIds` (provider IDs / `geosite` / `channel:*` — never FQDNs or user URLs) on `DomainValidationSchedulerError` and log them via `operationalLog("domain-validation-scheduler-failed", { category, incompleteSourceIds })`.
- Inspect and resolve the live `incompleteSourceIds` condition on `home.server` (handling stale/group-writable provider/geosite files cleanly without weakening security checks).
