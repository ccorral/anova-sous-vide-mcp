import { describe, expect, it } from "vitest";
import { evaluateCookGuards, evaluateStartReadiness } from "../src/safety/guards.js";
import type { CookerStatus } from "../src/anova/types.js";

describe("evaluateCookGuards", () => {
  it("requires a timer", () => {
    const result = evaluateCookGuards({
      targetTemperature: 60,
      unit: "C",
      timerSeconds: undefined,
    });
    expect(result.ok).toBe(false);
    expect(result.violations.map((item) => item.code)).toContain("timer_required");
  });

  it("rejects cooks below 54.4C longer than 2.5 hours", () => {
    const result = evaluateCookGuards({
      targetTemperature: 130,
      unit: "F",
      timerSeconds: 2.5 * 3600 + 1,
    });
    // 130F is exactly 54.444C, which is not below 54.4
    expect(result.ok).toBe(true);

    const cold = evaluateCookGuards({
      targetTemperature: 54,
      unit: "C",
      timerSeconds: 3 * 3600,
    });
    expect(cold.ok).toBe(false);
    expect(cold.violations.map((item) => item.code)).toContain("unsafe_low_temp_long_cook");
  });

  it("rejects timers longer than 72 hours and temperatures outside 25-92C", () => {
    expect(
      evaluateCookGuards({ targetTemperature: 60, unit: "C", timerSeconds: 73 * 3600 }).ok,
    ).toBe(false);
    expect(
      evaluateCookGuards({ targetTemperature: 20, unit: "C", timerSeconds: 600 }).ok,
    ).toBe(false);
    expect(
      evaluateCookGuards({ targetTemperature: 95, unit: "C", timerSeconds: 600 }).ok,
    ).toBe(false);
  });

  it("allows a forced override only with a reason", () => {
    const missingReason = evaluateCookGuards({
      targetTemperature: 50,
      unit: "C",
      timerSeconds: 4 * 3600,
      force: true,
    });
    expect(missingReason.ok).toBe(false);

    const forced = evaluateCookGuards({
      targetTemperature: 50,
      unit: "C",
      timerSeconds: 4 * 3600,
      force: true,
      reason: "yogurt culture, user accepted risk",
    });
    expect(forced.ok).toBe(true);
    expect(forced.forced).toBe(true);
  });
});

describe("evaluateStartReadiness", () => {
  const base: CookerStatus = {
    cookerId: "c1",
    type: "a7",
    online: true,
    mode: "idle",
    cooking: false,
    currentTemperatureC: 22,
    targetTemperatureC: 54,
    unit: "C",
    timerSeconds: 0,
    timerRemainingSeconds: 0,
    timerRunning: false,
    lowWater: false,
    lowWaterWarning: false,
    error: null,
    firmwareVersion: "1",
    sensorEnabled: true,
    updatedAt: new Date().toISOString(),
    rawType: "a7",
  };

  it("rejects offline, error, and low-water states", () => {
    expect(evaluateStartReadiness({ ...base, online: false }).length).toBeGreaterThan(0);
    expect(evaluateStartReadiness({ ...base, lowWater: true, error: "low_water" }).length).toBeGreaterThan(0);
    expect(evaluateStartReadiness({ ...base, error: "triacs_failed" }).length).toBeGreaterThan(0);
    expect(evaluateStartReadiness(base)).toEqual([]);
  });
});
