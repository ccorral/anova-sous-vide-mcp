import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runRecorder } from "../src/telemetry/recorder.js";
import { CookStore } from "../src/telemetry/store.js";
import { startMockAnova, type MockAnova } from "./helpers/mock-anova.js";

describe("cook recorder", () => {
  let mock: MockAnova | undefined;

  afterEach(async () => {
    await mock?.close();
  });

  it("writes JSONL samples while the cooker is streaming state", async () => {
    mock = await startMockAnova({
      device: {
        cooking: true,
        timerRunning: true,
        sensorEnabled: true,
        currentC: 55,
        targetC: 60,
        timerSeconds: 1200,
      },
    });
    const dataDir = await mkdtemp(join(tmpdir(), "anova-rec-"));
    const store = new CookStore(dataDir);
    await store.createCook({
      cookId: "cook-rec",
      cookerId: "EXAMPLE_COOKER_ID",
      deviceType: "a7",
      targetTemperatureC: 60,
      unit: "C",
      timerSeconds: 1200,
      startedAt: new Date().toISOString(),
      requestId: "req",
      forced: false,
    });

    const running = runRecorder({
      cookId: "cook-rec",
      cookerId: "EXAMPLE_COOKER_ID",
      idleStopMs: 800,
      config: {
        token: "anova-test-token-not-real",
        dataDir,
        wsUrl: mock.url,
        commandTimeoutMs: 1000,
        discoveryTimeoutMs: 2000,
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 400));
    mock.setDevice({ cooking: false, currentC: 58 });
    await new Promise((resolve) => setTimeout(resolve, 200));
    await Promise.race([
      running,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("recorder did not stop")), 5_000),
      ),
    ]);

    const samples = await store.readSamples("cook-rec");
    const events = await store.readEvents("cook-rec");
    expect(samples.length).toBeGreaterThan(0);
    expect(samples[0]?.currentC).toBe(55);
    expect(events.some((event) => event.type === "recorder_connected")).toBe(true);
    expect(events.some((event) => event.type === "reconnect")).toBe(false);
    expect(events.some((event) => event.type === "unexpected_stop")).toBe(true);
    expect(events.some((event) => event.type === "timer_started")).toBe(true);
  });

  it("writes target_reached and timer_done markers", async () => {
    mock = await startMockAnova({
      device: {
        cooking: true,
        timerRunning: true,
        sensorEnabled: true,
        currentC: 55,
        targetC: 60,
        timerSeconds: 1200,
      },
    });
    const dataDir = await mkdtemp(join(tmpdir(), "anova-rec-"));
    const store = new CookStore(dataDir);
    await store.createCook({
      cookId: "cook-markers",
      cookerId: "EXAMPLE_COOKER_ID",
      deviceType: "a7",
      targetTemperatureC: 60,
      unit: "C",
      timerSeconds: 1200,
      startedAt: new Date().toISOString(),
      requestId: "req",
      forced: false,
    });
    const running = runRecorder({
      cookId: "cook-markers",
      cookerId: "EXAMPLE_COOKER_ID",
      idleStopMs: 800,
      config: {
        token: "anova-test-token-not-real",
        dataDir,
        wsUrl: mock.url,
        commandTimeoutMs: 1000,
        discoveryTimeoutMs: 2000,
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    mock.setDevice({ currentC: 60.1, cooking: true, timerRunning: true });
    await new Promise((resolve) => setTimeout(resolve, 200));
    mock.setDevice({ currentC: 60.0, cooking: true, timerRunning: false });
    await new Promise((resolve) => setTimeout(resolve, 200));
    mock.setDevice({ cooking: false, timerRunning: false, currentC: 59 });
    await Promise.race([
      running,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("recorder did not stop")), 5_000),
      ),
    ]);
    const events = await store.readEvents("cook-markers");
    expect(events.some((event) => event.type === "target_reached")).toBe(true);
    expect(events.some((event) => event.type === "timer_done")).toBe(true);
  });

  it("records a requested stop instead of unexpected_stop", async () => {
    mock = await startMockAnova({
      device: {
        cooking: true,
        timerRunning: true,
        sensorEnabled: true,
        currentC: 55,
        targetC: 60,
        timerSeconds: 1200,
      },
    });
    const dataDir = await mkdtemp(join(tmpdir(), "anova-rec-"));
    const store = new CookStore(dataDir);
    await store.createCook({
      cookId: "cook-stop",
      cookerId: "EXAMPLE_COOKER_ID",
      deviceType: "a7",
      targetTemperatureC: 60,
      unit: "C",
      timerSeconds: 1200,
      startedAt: new Date().toISOString(),
      requestId: "req",
      forced: false,
    });
    const { markStopRequested } = await import("../src/telemetry/recorder-control.js");
    const running = runRecorder({
      cookId: "cook-stop",
      cookerId: "EXAMPLE_COOKER_ID",
      idleStopMs: 200,
      config: {
        token: "anova-test-token-not-real",
        dataDir,
        wsUrl: mock.url,
        commandTimeoutMs: 1000,
        discoveryTimeoutMs: 2000,
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    await markStopRequested(dataDir, "cook-stop", "dinner ready");
    mock.setDevice({ cooking: false, currentC: 58 });
    await Promise.race([
      running,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("recorder did not stop")), 5_000),
      ),
    ]);
    const events = await store.readEvents("cook-stop");
    expect(events.some((event) => event.type === "stop_requested")).toBe(true);
    expect(events.some((event) => event.type === "unexpected_stop")).toBe(false);
  });
});
