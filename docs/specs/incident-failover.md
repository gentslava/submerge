# Optimal channel liveness

Amends the optimal policy cadence. On every controller snapshot, react to an
explicit timeout (latest delay 0) or a missing selection. A positive latest
measurement is mandatory for a replacement, including initial selection.
An empty history alone does not signal a timeout between scoring intervals.
If no replacement answers, retry on the next snapshot. Preserve the configured
cadence for EWMA, proactive decisions and slow streaks. After a successful
failover, suppress discretionary returns to the failed member for one policy
interval. A second outage may still use a recovered member as a last resort.

This controls new connections. No existing session is closed. Detection still
requires a measurement and a controller snapshot. Other policies are unchanged.

The hub measures its pulse from the start of each poll. Slow probe batches
consume that budget instead of adding a full interval after completion.
Only one scheduled poll runs at a time, including startup. Stop invalidates
pending continuations so they cannot schedule a second loop on restart.

On Default optimal, prioritize the selected physical member within the batch.
Measure its interval from our probe start if its result arrived within the
three-second timeout. Respect newer outside measurements and the batch cap.
Clear per-URL memory on URL changes, including attempts and the UI overlay.
