import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseCookerState } from "../src/anova/parse-state.js";
import { nextTimerPhase, type TimerPhaseState } from "../src/telemetry/timer-phase.js";

const sequence = JSON.parse(
  readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "fixtures/timer-complete-sequence.json"),
    "utf8",
  ),
) as Array<{ payload: unknown }>;

describe("timer completion on Precision Cooker 3.0", () => {
  it("detects holding_after_timer from the observed remaining-reset transition", () => {
    let phase: TimerPhaseState = {
      sawTimerRunning: false,
      timerDone: false,
      phase: "idle",
    };
    const stamps = [
      "2026-12-30T20:10:00Z",
      "2026-12-30T20:10:05Z",
      "2026-12-30T20:10:06Z",
    ];
    const parsed = sequence.map((message, index) => {
      const status = parseCookerState(message.payload, new Date(stamps[index] ?? stamps[0]!));
      expect(status).not.toBeNull();
      phase = nextTimerPhase(phase, status!);
      return { status: status!, phase };
    });

    expect(parsed[0]?.status.cooking).toBe(true);
    expect(parsed[0]?.status.timerRunning).toBe(true);
    expect(parsed[0]?.phase.timerDone).toBe(false);
    expect(parsed[0]?.phase.phase).toBe("cooking_timer");

    expect(parsed[1]?.status.timerRemainingSeconds).toBe(0);
    expect(parsed[1]?.status.cooking).toBe(true);
    expect(parsed[1]?.phase.timerDone).toBe(true);

    expect(parsed[2]?.status.cooking).toBe(true);
    expect(parsed[2]?.status.timerRunning).toBe(false);
    expect(parsed[2]?.status.timerRemainingSeconds).toBe(180);
    expect(parsed[2]?.phase.timerDone).toBe(true);
    expect(parsed[2]?.phase.phase).toBe("holding_after_timer");
  });

  it("does not treat preheat as timer done", () => {
    const status = parseCookerState({
      cookerId: "EXAMPLE_COOKER_ID",
      type: "a7",
      state: {
        systemInfo: { online: true, triacsFailed: false },
        state: { mode: "cook", temperatureUnit: "F" },
        nodes: {
          lowWater: { empty: false, warning: false },
          waterTemperatureSensor: {
            current: { celsius: 40 },
            setpoint: { celsius: 48.89 },
            enabled: true,
          },
          timer: { mode: "idle", initial: 180 },
        },
        cook: { activeStageMode: "entering" },
      },
    });
    const phase = nextTimerPhase(
      { sawTimerRunning: false, timerDone: false, phase: "idle" },
      status!,
    );
    expect(phase.timerDone).toBe(false);
    expect(phase.phase).toBe("heating");
  });
});
