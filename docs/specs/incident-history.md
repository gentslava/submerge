# Active node latency history

The Nodes card currently seeds its forty bars from mihomo's short rolling
history, resets on each switch and drops consecutive equal delays. The server
must collect the last forty timestamped checks for each physical proxy on the
Default policy URL even with no browser connected. Keep zero (timeout), repeated
values at different times, and all new samples between polls. Deduplicate by
probe time. Persist only hashed series identities and measurements in SQLite.
Expire samples after seven days. Do not copy shared probes into a URL's history.

Return the active series in the existing live view history fields. Switching back,
reloading the engine or restarting Submerge must recover prior samples without
changing the live delay or influencing routing. Keep the forty-column design,
show actual times for timed checks and preserve gaps for missing checks. Storage
failure must leave polling and routing operational. No backfill beyond observed
measurements, long-term analytics or traffic-counter changes.
