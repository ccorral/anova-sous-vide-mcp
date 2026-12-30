import { describe, expect, it } from "vitest";
import { lookupPasteurizationMinutes } from "../src/telemetry/pasteurization.js";
import { downsampleSamples, type CookSample } from "../src/telemetry/store.js";
import { verifyCook } from "../src/telemetry/verify.js";
import { samplesToCsv } from "../src/telemetry/csv.js";

function sample(t: string, currentC: number, extras: Partial<CookSample> = {}): CookSample {
  return {
    t,
    currentC,
    targetC: 60,
    timerRemainingSeconds: 1000,
    timerRunning: true,
    mode: "cooking",
    cooking: true,
    lowWater: false,
    error: null,
    ...extras,
  };
}

describe("verifyCook", () => {
  it("passes a clean cook that reaches and holds target", () => {
    const samples: CookSample[] = [];
    const start = Date.parse("2026-01-01T00:00:00.000Z");
    for (let i = 0; i <= 184; i += 1) {
      const t = new Date(start + i * 30_000).toISOString();
      const currentC = i < 3 ? 20 + i * 15 : 60;
      samples.push(sample(t, currentC));
    }
    const result = verifyCook({
      meta: {
        cookId: "cook-1",
        cookerId: "c1",
        deviceType: "a7",
        targetTemperatureC: 60,
        unit: "C",
        timerSeconds: 5400,
        startedAt: samples[0]!.t,
        requestId: "r1",
        forced: false,
      },
      samples,
      events: [],
      food: "beef",
      thicknessMm: 25,
    });
    expect(result.timeToTargetSeconds).toBe(90);
    expect(result.pasteurization?.heldMinutes).toBeGreaterThanOrEqual(90);
    expect(result.pasteurization?.pasteurized).toBe(true);
    expect(result.verdict).toBe("pass");
    expect(result.chart.points).toHaveLength(samples.length);
  });

  it("fails when the bath never reaches target or telemetry has a long gap", () => {
    const result = verifyCook({
      meta: {
        cookId: "cook-2",
        cookerId: "c1",
        deviceType: "a7",
        targetTemperatureC: 60,
        unit: "C",
        timerSeconds: 3600,
        startedAt: "2026-01-01T00:00:00.000Z",
        requestId: "r2",
        forced: false,
      },
      samples: [
        sample("2026-01-01T00:00:00.000Z", 20),
        sample("2026-01-01T00:20:00.000Z", 40),
      ],
      events: [{ t: "2026-01-01T00:21:00.000Z", type: "unexpected_stop" }],
    });
    expect(result.verdict).toBe("fail");
    expect(result.dataGaps[0]?.gapSeconds).toBe(1200);
  });

  it("reports danger-zone minutes and separates overshoot from undershoot", () => {
    const samples = [
      sample("2026-01-01T00:00:00.000Z", 38.89, { targetC: 48.89 }),
      sample("2026-01-01T00:03:00.000Z", 44, { targetC: 48.89 }),
      sample("2026-01-01T00:06:02.000Z", 48.89, { targetC: 48.89 }),
      sample("2026-01-01T00:06:32.000Z", 51.05, { targetC: 48.89 }),
      sample("2026-01-01T00:07:02.000Z", 48.7, { targetC: 48.89 }),
    ];
    const result = verifyCook({
      meta: {
        cookId: "cook-live",
        cookerId: "EXAMPLE_COOKER_ID",
        deviceType: "a7",
        targetTemperatureC: 48.89,
        unit: "F",
        timerSeconds: 390,
        startedAt: samples[0]!.t,
        requestId: "r-live",
        forced: false,
      },
      samples,
      events: [{ t: "2026-01-01T00:00:01.000Z", type: "recorder_connected" }],
    });
    expect(result.dangerZoneMinutesAfterFoodIn).toBeGreaterThan(0);
    expect(result.reasons.some((reason) => reason.includes("danger zone"))).toBe(true);
    expect(result.maxOvershootC).toBeGreaterThan(2);
    expect(result.maxUndershootC).toBeGreaterThan(0);
    expect(result.reasons.some((reason) => reason.includes("overshot"))).toBe(true);
    expect(result.restarts).toEqual([]);
  });

  it("does not fail a legacy idle unexpected_stop that follows timer completion", () => {
    const samples = [
      sample("2026-12-30T19:41:44.000Z", 48.89, { timerRemainingSeconds: 300 }),
      sample("2026-12-30T19:46:44.000Z", 49.0, {
        timerRemainingSeconds: 0,
        timerRunning: false,
      }),
      sample("2026-12-30T19:47:10.000Z", 48.95, {
        timerRemainingSeconds: 300,
        timerRunning: false,
        mode: "idle",
        cooking: false,
      }),
    ];
    const result = verifyCook({
      meta: {
        cookId: "cook-legacy-stop",
        cookerId: "EXAMPLE_COOKER_ID",
        deviceType: "a7",
        targetTemperatureC: 48.89,
        unit: "F",
        timerSeconds: 300,
        startedAt: samples[0]!.t,
        requestId: "r-legacy-stop",
        forced: false,
      },
      samples,
      events: [{ t: "2026-12-30T19:47:10.000Z", type: "unexpected_stop", detail: "idle" }],
    });
    expect(result.unexpectedStops).toEqual([]);
    expect(result.verdict).not.toBe("fail");
    expect(result.reasons.some((reason) => reason.includes("unexpected"))).toBe(false);
  });
});

describe("pasteurization tables", () => {
  it("looks up Baldwin poultry and meat times", () => {
    expect(lookupPasteurizationMinutes("poultry", 25, 60)).toBe(90);
    expect(lookupPasteurizationMinutes("beef", 25, 55)).toBe(165);
    expect(lookupPasteurizationMinutes("pork", 10, 60)).toBe(40);
  });
});

describe("telemetry export", () => {
  it("downsamples and writes chartable CSV", () => {
    const samples = [
      sample("2026-01-01T00:00:00.000Z", 20),
      sample("2026-01-01T00:01:00.000Z", 30),
      sample("2026-01-01T00:02:00.000Z", 40),
      sample("2026-01-01T00:03:00.000Z", 50),
      sample("2026-01-01T00:04:00.000Z", 60),
    ];
    expect(downsampleSamples(samples, 3)).toHaveLength(3);
    const csv = samplesToCsv(samples);
    expect(csv.split("\n")[0]).toBe(
      "timestamp,currentC,targetC,timerRemainingSeconds,mode,cooking,lowWater,error",
    );
  });
});
