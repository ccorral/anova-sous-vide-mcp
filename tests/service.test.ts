import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AnovaClient } from "../src/anova/client.js";
import { CookerService } from "../src/service.js";
import { startMockAnova, type MockAnova } from "./helpers/mock-anova.js";

const TOKEN = "anova-test-token-not-real";

describe("CookerService safety", () => {
  let mock: MockAnova | undefined;
  let client: AnovaClient | undefined;

  afterEach(async () => {
    await client?.disconnect();
    await mock?.close();
  });

  async function setup(device?: Parameters<typeof startMockAnova>[0]) {
    mock = await startMockAnova(device);
    const dataDir = await mkdtemp(join(tmpdir(), "anova-mcp-"));
    client = new AnovaClient({
      token: TOKEN,
      wsUrl: mock.url,
      commandTimeoutMs: 1000,
      discoveryTimeoutMs: 2000,
    });
    const spawn = vi.fn((options: { cookId: string; cookerId: string; dataDir: string }) => {
      const cookDir = join(options.dataDir, "cooks", options.cookId);
      mkdirSync(cookDir, { recursive: true });
      writeFileSync(join(cookDir, "recorder.pid"), `${process.pid}\n`);
      writeFileSync(
        join(options.dataDir, "active-recorders.json"),
        `${JSON.stringify({
          [options.cookerId]: { cookId: options.cookId, cookerId: options.cookerId, pid: process.pid },
        })}\n`,
      );
      return process.pid;
    });
    const stop = vi.fn(async () => "prior-cook");
    const service = new CookerService({
      config: {
        token: TOKEN,
        dataDir,
        wsUrl: mock.url,
        commandTimeoutMs: 1000,
        discoveryTimeoutMs: 2000,
      },
      client,
      spawnRecorderFn: spawn,
      stopRecorderFn: stop,
    });
    return { service, dataDir, spawn, stop };
  }

  it("refuses start_cook without a fresh get_status", async () => {
    const { service } = await setup();
    const result = await service.startCook({
      cookerId: "EXAMPLE_COOKER_ID",
      targetTemperature: 60,
      unit: "C",
      timerSeconds: 3600,
    });
    expect(result.outcome).toBe("rejected");
    expect(String(result.detail)).toMatch(/60 seconds/);
  });

  it("starts a cook after get_status and writes an audit record without the token", async () => {
    const { service, dataDir, spawn } = await setup();
    await service.getStatus("EXAMPLE_COOKER_ID");
    const result = await service.startCook({
      cookerId: "EXAMPLE_COOKER_ID",
      targetTemperature: 60,
      unit: "C",
      timerSeconds: 3600,
      reason: "chicken thighs",
    });
    expect(result.outcome).toBe("ok");
    expect(spawn).toHaveBeenCalledOnce();
    const audit = await readFile(join(dataDir, "audit.jsonl"), "utf8");
    expect(audit).toContain("CMD_APC_START");
    expect(audit).not.toContain(TOKEN);
  });

  it("refuses start_cook when the cached status is low water", async () => {
    const { service } = await setup({ device: { lowWater: true } });
    await service.getStatus("EXAMPLE_COOKER_ID");
    const result = await service.startCook({
      cookerId: "EXAMPLE_COOKER_ID",
      targetTemperature: 60,
      unit: "C",
      timerSeconds: 3600,
    });
    expect(result.outcome).toBe("rejected");
  });

  it("does not retry start_cook after an ambiguous timeout", async () => {
    mock = await startMockAnova({ reply: "silent" });
    const dataDir = await mkdtemp(join(tmpdir(), "anova-mcp-"));
    client = new AnovaClient({
      token: TOKEN,
      wsUrl: mock.url,
      commandTimeoutMs: 150,
      discoveryTimeoutMs: 2000,
    });
    const service = new CookerService({
      config: {
        token: TOKEN,
        dataDir,
        wsUrl: mock.url,
        commandTimeoutMs: 150,
        discoveryTimeoutMs: 2000,
      },
      client,
      spawnRecorderFn: vi.fn(),
    });
    await service.getStatus("EXAMPLE_COOKER_ID");
    const result = await service.startCook({
      cookerId: "EXAMPLE_COOKER_ID",
      targetTemperature: 60,
      unit: "C",
      timerSeconds: 1800,
    });
    expect(result.outcome).toBe("unknown");
    expect(String(result.detail)).toMatch(/unknown, check status/);
    const starts = mock.received.filter((item) => item.command === "CMD_APC_START");
    expect(starts).toHaveLength(1);
  });

  it("stops the prior recorder on stop_cook and on a new start_cook", async () => {
    const { service, stop } = await setup();
    await service.getStatus("EXAMPLE_COOKER_ID");
    await service.startCook({
      cookerId: "EXAMPLE_COOKER_ID",
      targetTemperature: 60,
      unit: "C",
      timerSeconds: 600,
    });
    expect(stop).toHaveBeenCalledWith(expect.any(String), "EXAMPLE_COOKER_ID", "superseded_by_new_cook");
    await service.stopCook({ cookerId: "EXAMPLE_COOKER_ID", reason: "dinner ready" });
    expect(stop).toHaveBeenCalledWith(expect.any(String), "EXAMPLE_COOKER_ID", "dinner ready");
  });

  it("defaults cookerId when the account has exactly one device", async () => {
    const { service } = await setup();
    const status = await service.getStatus();
    expect(status.cookerId).toBe("EXAMPLE_COOKER_ID");
    expect(status.timerDone).toBe(false);
  });

  it("treats a cooker that is holding after the timer as timer_done", async () => {
    const { service } = await setup({
      device: {
        cooking: true,
        timerRunning: true,
        sensorEnabled: true,
        currentC: 48.89,
        targetC: 48.89,
        timerSeconds: 180,
      },
    });
    const running = await service.getStatus("EXAMPLE_COOKER_ID");
    expect(running.timerDone).toBe(false);
    mock?.setDevice({ cooking: true, timerRunning: false, currentC: 48.9 });
    const held = await service.waitUntil({
      cookerId: "EXAMPLE_COOKER_ID",
      condition: "timer_done",
      timeoutSeconds: 3,
    });
    expect(held.reached).toBe(true);
    expect((held.status as { phase?: string; timerDone?: boolean }).timerDone).toBe(true);
    expect((held.status as { phase?: string }).phase).toBe("holding_after_timer");
  });

  it("includes recorder health on get_status and ensure_recorder is idempotent", async () => {
    const { service, spawn } = await setup();
    const before = await service.getStatus("EXAMPLE_COOKER_ID");
    expect(before.recorder).toEqual({ running: false, lastSampleAt: null, cookId: null });
    await service.startCook({
      cookerId: "EXAMPLE_COOKER_ID",
      targetTemperature: 60,
      unit: "C",
      timerSeconds: 600,
      reason: "preheat",
    });
    const after = await service.getStatus("EXAMPLE_COOKER_ID");
    expect(after.recorder).toMatchObject({ running: true });
    expect((after.recorder as { cookId: string }).cookId).toBeTruthy();
    const first = await service.ensureRecorder({ cookerId: "EXAMPLE_COOKER_ID" });
    const second = await service.ensureRecorder({ cookerId: "EXAMPLE_COOKER_ID" });
    expect(first.restarted).toBe(false);
    expect(second.restarted).toBe(false);
    expect(spawn).toHaveBeenCalledOnce();
  });

  it("restarts the bath on food_in with the same cookId and a food_in marker", async () => {
    const { service, dataDir } = await setup({
      device: { cooking: true, timerRunning: false, currentC: 68.3, targetC: 68.33, timerSeconds: 9900 },
    });
    await service.getStatus("EXAMPLE_COOKER_ID");
    const started = await service.startCook({
      cookerId: "EXAMPLE_COOKER_ID",
      targetTemperature: 155,
      unit: "F",
      timerSeconds: 9900,
      reason: "preheat",
    });
    await service.getStatus("EXAMPLE_COOKER_ID");
    const result = await service.foodIn({
      cookerId: "EXAMPLE_COOKER_ID",
      timerSeconds: 5400,
      reason: "chicken in",
    });
    expect(result.outcome).toBe("ok");
    expect(result.cookId).toBe(started.cookId);
    expect(result.timerSeconds).toBe(5400);
    const events = await readFile(join(dataDir, "cooks", String(started.cookId), "events.jsonl"), "utf8");
    expect(events).toContain("food_in");
    const starts = mock?.received.filter((item) => item.command === "CMD_APC_START") ?? [];
    const stops = mock?.received.filter((item) => item.command === "CMD_APC_STOP") ?? [];
    expect(starts).toHaveLength(2);
    expect(stops).toHaveLength(1);
  });

  it("refuses food_in without a fresh get_status", async () => {
    const { service, dataDir } = await setup();
    await service.getStatus("EXAMPLE_COOKER_ID");
    await service.startCook({
      cookerId: "EXAMPLE_COOKER_ID",
      targetTemperature: 60,
      unit: "C",
      timerSeconds: 600,
    });
    const stale = new CookerService({
      config: {
        token: TOKEN,
        dataDir,
        wsUrl: mock!.url,
        commandTimeoutMs: 1000,
        discoveryTimeoutMs: 2000,
      },
      client,
      spawnRecorderFn: vi.fn(),
    });
    const result = await stale.foodIn({
      cookerId: "EXAMPLE_COOKER_ID",
      timerSeconds: 600,
    });
    expect(result.outcome).toBe("rejected");
    expect(String(result.detail)).toMatch(/60 seconds/);
  });

  it("surfaces experimental telemetry export errors and rejects oversized ranges", async () => {
    mock = await startMockAnova({ exportReply: "error" });
    const dataDir = await mkdtemp(join(tmpdir(), "anova-mcp-"));
    client = new AnovaClient({
      token: TOKEN,
      wsUrl: mock.url,
      commandTimeoutMs: 1000,
      discoveryTimeoutMs: 2000,
    });
    const service = new CookerService({
      config: {
        token: TOKEN,
        dataDir,
        wsUrl: mock.url,
        commandTimeoutMs: 1000,
        discoveryTimeoutMs: 2000,
      },
      client,
      spawnRecorderFn: vi.fn(),
    });
    const failed = await service.exportTelemetry({
      cookerId: "EXAMPLE_COOKER_ID",
      startDate: "2026-12-30",
      endDate: "2027-01-01",
    });
    expect(failed.experimental).toBe(true);
    expect(failed.outcome).toBe("rejected");
    expect(String(failed.detail)).toMatch(/status code 500/);

    const oversized = await service.exportTelemetry({
      cookerId: "EXAMPLE_COOKER_ID",
      startDate: "2026-12-01",
      endDate: "2026-12-30",
    });
    expect(oversized.outcome).toBe("rejected");
    expect(String(oversized.detail)).toMatch(/14 days/);
  });
});
