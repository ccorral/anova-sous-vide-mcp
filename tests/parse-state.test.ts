import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  parseCookerState,
  parseDeviceList,
  processedCommandIds,
} from "../src/anova/parse-state.js";

const liveMessages = JSON.parse(
  readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "fixtures/sample-messages.json"),
    "utf8",
  ),
) as Array<{ command: string; payload: unknown }>;

describe("parseDeviceList", () => {
  it("reads cookerId, name, and type from EVENT_APC_WIFI_LIST payloads", () => {
    expect(
      parseDeviceList([
        {
          cookerId: "abc",
          name: "Anova Precision Cooker 3.0",
          type: "a7",
          pairedAt: "2024-09-22T15:47:47.350Z",
        },
      ]),
    ).toEqual([
      {
        cookerId: "abc",
        name: "Anova Precision Cooker 3.0",
        type: "a7",
        pairedAt: "2024-09-22T15:47:47.350Z",
      },
    ]);
  });
});

describe("live Precision Cooker 3.0 fixtures", () => {
  it("parses the captured WIFI_LIST and nested a7 state", () => {
    const list = liveMessages.find((message) => message.command === "EVENT_APC_WIFI_LIST");
    const state = liveMessages.find((message) => message.command === "EVENT_APC_STATE");
    expect(parseDeviceList(list?.payload)).toEqual([
      {
        cookerId: "EXAMPLE_COOKER_ID",
        name: "Anova Precision Cooker 3.0",
        type: "a7",
        pairedAt: "2026-12-30T19:13:08.846Z",
      },
    ]);
    const status = parseCookerState(state?.payload);
    expect(status).toMatchObject({
      cookerId: "EXAMPLE_COOKER_ID",
      type: "a7",
      online: true,
      mode: "idle",
      cooking: false,
      unit: "F",
      currentTemperatureC: 0.28,
      targetTemperatureC: 54.47,
      timerSeconds: 0,
      timerRemainingSeconds: 0,
      timerRunning: false,
      lowWater: false,
      error: null,
      firmwareVersion: "01.02.05",
      sensorEnabled: false,
    });
    expect(processedCommandIds(state?.payload)).toContain(
      "be4096e7-35c9-47ab-8059-130ecfc800ce",
    );
  });
});

describe("parseCookerState", () => {
  it("parses A7 / Precision Cooker 3.0 node payloads", () => {
    const status = parseCookerState({
      cookerId: "a7_device",
      type: "a7",
      state: {
        systemInfo: { online: true, firmwareVersion: "01.01.12", triacsFailed: false },
        state: { mode: "cook", temperatureUnit: "C" },
        nodes: {
          lowWater: { warning: false, empty: false },
          waterTemperatureSensor: {
            current: { celsius: 49.27 },
            setpoint: { celsius: 54 },
          },
          timer: {
            mode: "running",
            startedAtTimestamp: "2026-06-11T22:46:35Z",
            initial: 1200,
          },
        },
        cook: { activeStageMode: "entering" },
        updatedTimestamp: "2026-06-11T22:46:35Z",
      },
    }, new Date("2026-06-11T22:56:35Z"));

    expect(status?.currentTemperatureC).toBe(49.27);
    expect(status?.targetTemperatureC).toBe(54);
    expect(status?.timerRemainingSeconds).toBe(600);
    expect(status?.cooking).toBe(true);
    expect(status?.mode).toBe("preheating");
  });

  it("parses A3 payloads and converts Fahrenheit to Celsius", () => {
    const status = parseCookerState({
      cookerId: "anova f56",
      type: "a3",
      state: {
        firmwareVersion: "ver 5.5.1",
        isCooking: true,
        currentTemperature: 96.1,
        targetTemperature: 97.5,
        timerInSeconds: 840,
        unit: "f",
        isTimerRunning: true,
        isAlarmActive: false,
        isConnected: true,
        currentJob: { timerLength: 900 },
      },
    });
    expect(status?.unit).toBe("F");
    expect(status?.currentTemperatureC).toBeCloseTo(35.61, 1);
    expect(status?.timerRemainingSeconds).toBe(840);
  });

  it("flags A7 low water as not ready", () => {
    const status = parseCookerState({
      cookerId: "a7_device",
      type: "a7",
      state: {
        systemInfo: { online: true, triacsFailed: false },
        state: { mode: "idle", temperatureUnit: "C" },
        nodes: {
          lowWater: { warning: true, empty: true },
          waterTemperatureSensor: {
            current: { celsius: 24 },
            setpoint: { celsius: 54 },
          },
          timer: { mode: "idle", initial: 0 },
        },
      },
    });
    expect(status?.lowWater).toBe(true);
    expect(status?.error).toBe("low_water");
  });
});
