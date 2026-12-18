# Latency cadence verification

Base 2256c90. See [sampling cadence](../specs/incident-cadence.md).

1. Reproduce the standby sweep slip, cross-channel blocking, and chart bin collision.
   All three tests failed before the fix. Test cancellation after a policy reset
   while selection is pending. Suppress obsolete results and prune removed
   controllers before fetching engine data.
2. Verify the unchanged Nodes chart (Pencil I4hmn) at 1440×1024 dark and light.
   The Playwright case “regular latency checks stay contiguous across clock
   boundaries” saves cadence-dark.png and cadence-light.png. It uses optimal
   with ten-second checks, 40 successes and alternating timestamp jitter.
   Codex visually checked the fixed track, peak and seven-minute axis.
   The sparse fixture retains repeated values, timeouts and missing checks.
   Check all three overflow owners at 320/390/425/768/1024/1440 and the
   existing layout boundaries. Correct the 320px policy value overflow by
   sharing available row space and wrapping long values.
3. Verification passed locally with 1,948 tests and four skips, production
   build and 24 zero-retry browser cases. Gemini 4 Neon reviewed the change.
   Both cancellation findings were addressed. A 90-pulse simulation with
   32 nodes, 13 failures and one active-node switch produced 45 probes each
   for the two selected nodes. The batch cap and failed-attempt backoff
   still allow occasional longer intervals. No manufactured history.
4. After rollout, verify actual timestamp deltas on the active and standby
   series once a full 400-second window of fresh samples has accumulated.

## Follow-up verification of check order

The sequence requirement supersedes empty time bins. Verify all 40 checks
remain visible when spaced 1 and 29 seconds apart at a nominal ten-second
interval. Verify adjacent repeated values and timeouts across reloads,
an all-timeout series, and a rolling cap without timestamps. The end labels
use actual times. Compare the deployed chart columns with the active API
series, then check the same series after the initial window has rolled.
