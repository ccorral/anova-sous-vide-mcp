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
    expect(report.stats.overshoot.c).toBeCloseTo(2.16, 2);
    expect(report.stats.overshoot.f).toBeCloseTo(3.89, 2);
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

describe("get_cook_report temperature deltas", () => {
  it("converts overshoot, undershoot, and max deviation as deltas, not absolute temperatures", () => {
    const samples = [
      sample("2026-01-01T00:00:00.000Z", 38.89, { timerRunning: false, timerRemainingSeconds: 360 }),
      sample("2026-01-01T00:00:25.000Z", 48.89, { timerRemainingSeconds: 335 }),
      sample("2026-01-01T00:00:40.000Z", 51.05, { timerRemainingSeconds: 320 }),
      sample("2026-01-01T00:01:10.000Z", 48.39, { timerRemainingSeconds: 290 }),
    ];
    const report = buildCookReport({
      meta: {
        cookId: "cook-delta",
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
        { t: "2026-01-01T00:00:25.000Z", type: "timer_started" },
      ],
    });

    expect(report.stats.startTemp.f).toBeCloseTo(102, 0);
    expect(report.stats.target.f).toBeCloseTo(120, 0);
    expect(report.stats.peak.f).toBeCloseTo(123.89, 1);
    expect(report.stats.overshoot.c).toBeCloseTo(2.16, 2);
    expect(report.stats.overshoot.f).toBeCloseTo(3.89, 2);
    expect(report.stats.overshoot.f).not.toBeCloseTo(35.89, 1);
    expect(report.stats.undershoot.c).toBeCloseTo(0.5, 2);
    expect(report.stats.undershoot.f).toBeCloseTo(0.9, 2);
    expect(report.stats.maxDeviation.c).toBeCloseTo(2.16, 2);
    expect(report.stats.maxDeviation.f).toBeCloseTo(3.89, 2);
  });
});

function legacySample(
  t: string,
  currentC: number,
  extras: {
    timerRemainingSeconds: number;
    mode?: string;
    cooking?: boolean;
  },
): CookSample {
  return {
    t,
    currentC,
    targetC: 48.89,
    timerRemainingSeconds: extras.timerRemainingSeconds,
    mode: extras.mode ?? "cooking",
    cooking: extras.cooking ?? true,
    lowWater: false,
    error: null,
  } as CookSample;
}

describe("get_cook_report legacy marker backfill", () => {
  it("derives timer_started and timer_done from pre-#2 samples that lack timerRunning", () => {
    const samples = [
      legacySample("2026-12-30T19:41:20.000Z", 38.89, { timerRemainingSeconds: 300 }),
      legacySample("2026-12-30T19:41:44.000Z", 48.5, { timerRemainingSeconds: 300 }),
      legacySample("2026-12-30T19:41:45.000Z", 48.7, { timerRemainingSeconds: 299 }),
      legacySample("2026-12-30T19:42:10.000Z", 48.89, { timerRemainingSeconds: 274 }),
      legacySample("2026-12-30T19:46:44.000Z", 49.1, { timerRemainingSeconds: 0 }),
      legacySample("2026-12-30T19:46:45.000Z", 49.05, { timerRemainingSeconds: 300 }),
      legacySample("2026-12-30T19:47:10.000Z", 48.95, {
        timerRemainingSeconds: 300,
        mode: "idle",
        cooking: false,
      }),
    ];
    const report = buildCookReport({
      meta: {
        cookId: "d51ba154-legacy",
        cookerId: "EXAMPLE_COOKER_ID",
        deviceType: "a7",
        targetTemperatureC: 48.89,
        unit: "F",
        timerSeconds: 300,
        startedAt: samples[0]!.t,
        requestId: "r-legacy",
        forced: false,
      },
      samples,
      events: [
        { t: "2026-12-30T19:42:10.000Z", type: "target_reached" },
        { t: "2026-12-30T19:47:10.000Z", type: "unexpected_stop", detail: "idle" },
      ],
    });

    expect(report.events.map((event) => event.type)).toEqual([
      "timer_started",
      "target_reached",
      "timer_done",
      "legacy_ambiguous_stop",
    ]);
    expect(report.events.find((event) => event.type === "timer_started")?.t).toBe(
      "2026-12-30T19:41:44.000Z",
    );
    expect(report.events.find((event) => event.type === "timer_done")?.t).toBe(
      "2026-12-30T19:46:44.000Z",
    );
    expect(report.verdict).not.toBe("fail");
    expect(report.reasons.some((reason) => reason.includes("unexpected"))).toBe(false);
  });

  it("still fails a cook when an idle unexpected_stop happens before the timer finishes", () => {
    const samples = [
      sample("2026-01-01T00:00:00.000Z", 48.89, { timerRemainingSeconds: 300 }),
      sample("2026-01-01T00:01:00.000Z", 48.9, { timerRemainingSeconds: 240 }),
      sample("2026-01-01T00:01:05.000Z", 47.0, {
        timerRemainingSeconds: 235,
        timerRunning: false,
        mode: "idle",
        cooking: false,
      }),
    ];
    const report = buildCookReport({
      meta: {
        cookId: "cook-early-stop",
        cookerId: "EXAMPLE_COOKER_ID",
        deviceType: "a7",
        targetTemperatureC: 48.89,
        unit: "F",
        timerSeconds: 300,
        startedAt: samples[0]!.t,
        requestId: "r-early",
        forced: false,
      },
      samples,
      events: [{ t: "2026-01-01T00:01:05.000Z", type: "unexpected_stop", detail: "idle" }],
    });

    expect(report.events.some((event) => event.type === "unexpected_stop")).toBe(true);
    expect(report.events.some((event) => event.type === "legacy_ambiguous_stop")).toBe(false);
    expect(report.verdict).toBe("fail");
  });
});
