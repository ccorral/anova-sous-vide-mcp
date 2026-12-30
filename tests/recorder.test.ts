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
      idleStopMs: 200,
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
    await Promise.race([
      running,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("recorder did not stop")), 5_000),
      ),
    ]);

    const samples = await store.readSamples("cook-rec");
    expect(samples.length).toBeGreaterThan(0);
    expect(samples[0]?.currentC).toBe(55);
  });
});
