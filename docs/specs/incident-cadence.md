# Latency sampling cadence

Amsterdam had 40 successes over 574 seconds at a ten-second setting. The
five-second sweep compared the next deadline to response completion for
standby nodes. Even a fast response therefore cost an extra pulse. A switch
exposed that sparse history. Serial channel fallback also stalled the hub.

Count panel probes start-to-start across the fleet. Allow at most 500 ms
of pulse jitter for successful checks. Preserve external measurements, URL
isolation, the batch cap and failed-attempt guard. Keep the active node first.
Isolate long sticky/manual work from live polls, allow only one tick per
channel at a time, and invalidate obsolete work on reset or removal. Keep
the automatic selection path responsive and the existing scoring rules.
Align the existing 40 chart bins to the latest measurement to avoid splitting
regular checks at moving clock boundaries. Retain real gaps and zeroes.
Never backfill a missing check with a previous value.

## Check sequence (supersedes time bins)

The active card displays up to 40 recorded checks in server order, one column
per result, including repeats and timeouts. No interval filtering, rounding,
bucketing, interpolation or implicit successes. Fewer checks leave leading
space only. Derive the left label from the oldest displayed timestamp and
identify the last check by its local time. Omit unknown times. The configured
interval only affects scheduling and the header. The existing storage limit
of seven days and per-node, per-URL identity remain unchanged.
