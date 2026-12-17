# AmneziaWG header ranges

An imported profile on the deployed v1.19.33 engine has four header ranges
and no corresponding saved headers. The [mihomo adapter](https://github.com/MetaCubeX/mihomo/blob/v1.19.33/adapter/outbound/wireguard.go)
accepts unsigned 32-bit ranges as strings. Preserve valid H1–H4 ranges through
INI and embedded vpn:// ingestion and retain numeric scalar output. Reject
malformed headers without exposing their values. On startup before config
regeneration, restore only missing ranges in matching legacy snapshots.
Skip unreadable and divergent rows. Repeat boot must do no additional writes.
Verify parser, SQLite recovery and generated config independently of live egress.
