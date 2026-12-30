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
    const spawn = vi.fn();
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
    });
    return { service, dataDir, spawn };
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
});
