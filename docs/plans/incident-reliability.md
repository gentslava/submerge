# Submerge reliability incident

Local changes against fea4fde. Scope and decisions are recorded in
[failover](../specs/incident-failover.md), [latency](../specs/incident-history.md)
and [AWG](../specs/incident-awg.md).

- Reproduce a timeout between scoring ticks, a missing measurement after
  reload, delayed batches and a policy URL change. Test controller and poll
  scheduling without changing manual pins or terminating sessions.
- Exercise overlapping engine snapshots, repeated latency values, a switch,
  failed storage, HTTP refetch, empty and timed-out samples.
- Round-trip AWG ranges and repair only exact legacy records before apply.
- Check the dark Nodes frame I4hmn at 1440×1024. The Playwright case
  “active latency keeps timed gaps, repeated checks and timeouts after reload”
  generates nodes-dark.png in its test output. Local visual inspection by
  Codex confirmed a fixed track with two equal values, gaps, a red timeout
  and a recent success. Existing layout tests check 320/390/425/768/1024/1440
  and 983/984 chart placement. All twelve selected cases passed without retry.
- Independent review and production validation tracked separately. No live
  configuration changes. After an authorized deployment confirm the selection
  on a real timeout, reload chart history, and verify AWG egress independently.

Incremental reviewer Gemini 4 Neon identified three issues. Regression tests
reproduced all three. The sweep now substitutes the selected physical member
for the collapsed group, the first successful delay uses a neutral reliability
weight before scheduled scoring, and an empty URL series clears the chart even
when the current delay comes from shared history. All 217 focused tests passed.

Final independent Gemini 4 Neon review found no remaining blockers. Static verification passed with 1,944 tests passing and four skipped. Production verification remains pending.
