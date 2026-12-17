import { expect, it } from "vitest";
import { latencyBars } from "./LatencyChart";

it("keeps empty intervals and repeated values and ignores expired checks", () => {
  const now = Date.now();
  const timestamps = [401, 31, 21, 1].map((age) => new Date(now - age * 1000).toISOString());
  const bars = latencyBars([99, 42, 42, 0], timestamps, 10, now);
  expect(bars.slice(-4)).toEqual([42, 42, undefined, 0]);
  expect(bars).not.toContain(99);
});
