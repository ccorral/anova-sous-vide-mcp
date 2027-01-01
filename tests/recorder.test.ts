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
    mock.setDevice({ cooking: false, timerRunning: false, currentC: 58 });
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
    const { readFile } = await import("node:fs/promises");
    const log = await readFile(join(dataDir, "cooks", "cook-rec", "recorder.log"), "utf8");
    expect(log).toMatch(/recorder_connected|recorder_stopped/);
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
    mock.setDevice({ cooking: false, timerRunning: false, currentC: 58 });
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

  it("keeps recording through the live preheat-to-cook transition and a later reconnect", async () => {
    mock = await startMockAnova({
      device: {
        cooking: true,
        timerRunning: false,
        sensorEnabled: true,
        currentC: 40,
        targetC: 68.33333333333333,
        timerSeconds: 9900,
        unit: "F",
      },
    });
    const dataDir = await mkdtemp(join(tmpdir(), "anova-rec-live-"));
    const store = new CookStore(dataDir);
    await store.createCook({
      cookId: "1821da03-0af3-4c28-950b-958855676204",
      cookerId: "EXAMPLE_COOKER_ID",
      deviceType: "a7",
      targetTemperatureC: 68.33333333333333,
      unit: "F",
      timerSeconds: 9900,
      startedAt: "2027-01-01T16:04:36.401Z",
      requestId: "ae7c9acd-7171-4320-aac8-8dd4eee5f4e8",
      forced: false,
    });

    const running = runRecorder({
      cookId: "1821da03-0af3-4c28-950b-958855676204",
      cookerId: "EXAMPLE_COOKER_ID",
      idleStopMs: 400,
      config: {
        token: "anova-test-token-not-real",
        dataDir,
        wsUrl: mock.url,
        commandTimeoutMs: 1000,
        discoveryTimeoutMs: 2000,
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 250));
    mock.setDevice({
      cooking: true,
      timerRunning: true,
      currentC: 67.76,
      targetC: 68.33333333333333,
    });
    await new Promise((resolve) => setTimeout(resolve, 700));
    mock.dropConnections();
    await new Promise((resolve) => setTimeout(resolve, 1500));
    mock.setDevice({ cooking: true, timerRunning: false, currentC: 68.36 });
    await new Promise((resolve) => setTimeout(resolve, 700));

    const events = await store.readEvents("1821da03-0af3-4c28-950b-958855676204");
    expect(events.some((event) => event.type === "target_reached")).toBe(true);
    expect(events.some((event) => event.type === "timer_started")).toBe(true);
    expect(events.some((event) => event.type === "reconnect")).toBe(true);
    expect(events.some((event) => event.type === "timer_done")).toBe(true);
    expect(events.some((event) => event.type === "cook_finished")).toBe(false);
    expect(events.some((event) => event.type === "recorder_stopped")).toBe(false);

    mock.setDevice({ cooking: false, timerRunning: false, currentC: 60 });
    await Promise.race([
      running,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("recorder did not stop after idle")), 5_000),
      ),
    ]);
    const stopped = await store.readEvents("1821da03-0af3-4c28-950b-958855676204");
    expect(stopped.some((event) => event.type === "cook_finished")).toBe(true);
  });

  it("does not treat a pause in state updates as cook_finished while the cooker is still cooking", async () => {
    mock = await startMockAnova({
      device: {
        cooking: true,
        timerRunning: true,
        sensorEnabled: true,
        currentC: 68.36,
        targetC: 68.33333333333333,
        timerSeconds: 9900,
      },
    });
    const dataDir = await mkdtemp(join(tmpdir(), "anova-rec-hold-"));
    const store = new CookStore(dataDir);
    await store.createCook({
      cookId: "cook-hold",
      cookerId: "EXAMPLE_COOKER_ID",
      deviceType: "a7",
      targetTemperatureC: 68.33333333333333,
      unit: "F",
      timerSeconds: 9900,
      startedAt: new Date().toISOString(),
      requestId: "req-hold",
      forced: false,
    });
    const running = runRecorder({
      cookId: "cook-hold",
      cookerId: "EXAMPLE_COOKER_ID",
      idleStopMs: 400,
      config: {
        token: "anova-test-token-not-real",
        dataDir,
        wsUrl: mock.url,
        commandTimeoutMs: 1000,
        discoveryTimeoutMs: 2000,
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 1200));
    const events = await store.readEvents("cook-hold");
    expect(events.some((event) => event.type === "cook_finished")).toBe(false);
    mock.setDevice({ cooking: false, timerRunning: false });
    await Promise.race([
      running,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("recorder did not stop after idle")), 5_000),
      ),
    ]);
  });
});
