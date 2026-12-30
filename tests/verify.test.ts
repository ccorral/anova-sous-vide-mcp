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
