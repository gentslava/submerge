import { render } from "@testing-library/react";
import { expect, it } from "vitest";
import { LatencyChart } from "./LatencyChart";

it("renders one column per result across long pauses and near-simultaneous checks", () => {
  const timestamps = [1800, 50, 49, 48, 1].map((age) =>
    new Date(Date.now() - age * 1000).toISOString(),
  );
  const { container } = render(
    <LatencyChart history={[42, 0, 42, 42, 0]} timestamps={timestamps} />,
  );
  expect([...container.querySelectorAll(".group")].map((el) => el.textContent)).toEqual([
    "42 ms",
    "таймаут",
    "42 ms",
    "42 ms",
    "таймаут",
  ]);
  expect(container.querySelector(".latency-chart-axis")?.textContent).toContain("−30 мин");
});
it("limits the chart to the last 40 results even without timestamps", () => {
  const { container } = render(<LatencyChart history={[999, ...Array(40).fill(0)]} />);
  expect(container.querySelectorAll(".bg-timeout")).toHaveLength(40);
  expect(container.textContent).not.toContain("999");
  expect(container.textContent).not.toContain("нет данных");
});
