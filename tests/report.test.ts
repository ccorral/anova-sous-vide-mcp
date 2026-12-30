import { describe, expect, it } from "vitest";
import { buildCookReport, downsampleForChart } from "../src/telemetry/report.js";
import type { CookSample } from "../src/telemetry/store.js";

function sample(t: string, currentC: number, extras: Partial<CookSample> = {}): CookSample {
  return {
    t,
    currentC,
    targetC: 48.89,
    timerRemainingSeconds: 100,
    timerRunning: true,
    mode: "cooking",
    cooking: true,
    lowWater: false,
    error: null,
    ...extras,
  };
}

describe("get_cook_report shape", () => {
  it("returns dual-unit stats, marker events, and a unit-native chart", () => {
    const samples = [
      sample("2026-01-01T00:00:00.000Z", 38.89, { timerRunning: false }),
      sample("2026-01-01T00:00:25.000Z", 48.89),
      sample("2026-01-01T00:00:40.000Z", 51.05),
      sample("2026-01-01T00:06:30.000Z", 48.9, { timerRunning: false }),
    ];
    const report = buildCookReport({
      meta: {
        cookId: "cook-report",
        cookerId: "EXAMPLE_COOKER_ID",
        deviceType: "a7",
        targetTemperatureC: 48.89,
        unit: "F",
        timerSeconds: 360,
        startedAt: samples[0]!.t,
        requestId: "r",
        forced: false,
      },
      samples,
      events: [
        { t: "2026-01-01T00:00:25.000Z", type: "target_reached" },
        { t: "2026-01-01T00:00:26.000Z", type: "timer_started" },
        { t: "2026-01-01T00:06:30.000Z", type: "timer_done", detail: "holding_after_timer" },
        { t: "2026-01-01T00:06:40.000Z", type: "stop_requested", detail: "dinner ready" },
      ],
    });

    expect(report.verdict).toBeDefined();
    expect(report.stats.startTemp.f).toBeCloseTo(102, 0);
    expect(report.stats.target.f).toBeCloseTo(120, 0);
    expect(report.stats.peak.f).toBeCloseTo(123.89, 1);
    expect(report.stats.timeToTargetSeconds).toBe(25);
    expect(report.events.map((event) => event.type)).toEqual([
      "target_reached",
      "timer_started",
      "timer_done",
      "stop_requested",
    ]);
    expect(report.chart.unit).toBe("F");
    expect(report.chart.points[0]?.current).toBeCloseTo(102, 0);
    expect(report.chart.y).toEqual(["current", "target"]);
  });

  it("downsamples to 60 points while keeping the peak and marker samples", () => {
    const samples: CookSample[] = [];
    const start = Date.parse("2026-01-01T00:00:00.000Z");
    for (let i = 0; i < 200; i += 1) {
      samples.push(
        sample(new Date(start + i * 1000).toISOString(), i === 137 ? 51.05 : 48.89),
      );
    }
    const markerT = samples[40]!.t;
    const plotted = downsampleForChart(samples, [{ t: markerT }], 60);
    expect(plotted.length).toBeLessThanOrEqual(60);
    expect(plotted.some((item) => item.currentC === 51.05)).toBe(true);
    expect(plotted.some((item) => item.t === markerT)).toBe(true);
    expect(plotted[0]?.t).toBe(samples[0]?.t);
    expect(plotted.at(-1)?.t).toBe(samples.at(-1)?.t);
  });
});
