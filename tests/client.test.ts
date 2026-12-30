import { afterEach, describe, expect, it } from "vitest";
import { AnovaClient } from "../src/anova/client.js";
import { startMockAnova, type MockAnova } from "./helpers/mock-anova.js";

const TOKEN = "anova-test-token-not-real";

describe("AnovaClient", () => {
  let mock: MockAnova | undefined;
  let client: AnovaClient | undefined;

  afterEach(async () => {
    await client?.disconnect();
    await mock?.close();
    mock = undefined;
    client = undefined;
  });

  it("discovers devices and reads A7 status from the websocket stream", async () => {
    mock = await startMockAnova();
    client = new AnovaClient({
      token: TOKEN,
      wsUrl: mock.url,
      commandTimeoutMs: 1000,
      discoveryTimeoutMs: 2000,
    });
    const devices = await client.waitForDiscovery();
    expect(devices[0]?.cookerId).toBe("EXAMPLE_COOKER_ID");
    expect(devices[0]?.type).toBe("a7");
    const status = await client.waitForStatus("EXAMPLE_COOKER_ID");
    expect(status.currentTemperatureC).toBe(0.28);
    expect(status.unit).toBe("F");
    expect(status.firmwareVersion).toBe("01.02.05");
    expect(status.online).toBe(true);
  });

  it("matches command replies by requestId", async () => {
    mock = await startMockAnova();
    client = new AnovaClient({
      token: TOKEN,
      wsUrl: mock.url,
      commandTimeoutMs: 1000,
      discoveryTimeoutMs: 2000,
    });
    await client.waitForDiscovery();
    const result = await client.startCook(
      {
        cookerId: "EXAMPLE_COOKER_ID",
        type: "a7",
        targetTemperature: 60,
        unit: "C",
        timer: 3600,
      },
      "11111111-1111-4111-8111-111111111111",
    );
    expect(result).toEqual({
      outcome: "ok",
      requestId: "11111111-1111-4111-8111-111111111111",
      status: "ok",
    });
    expect(mock.received[0]?.requestId).toBe("11111111-1111-4111-8111-111111111111");
  });

  it("returns unknown when the reply never arrives", async () => {
    mock = await startMockAnova({ reply: "silent" });
    client = new AnovaClient({
      token: TOKEN,
      wsUrl: mock.url,
      commandTimeoutMs: 200,
      discoveryTimeoutMs: 2000,
    });
    await client.waitForDiscovery();
    const result = await client.stopCook({ cookerId: "EXAMPLE_COOKER_ID", type: "a7" });
    expect(result.outcome).toBe("unknown");
    if (result.outcome === "unknown") {
      expect(result.detail).toMatch(/unknown, check status/);
    }
  });

  it("does not include the token in connection errors", async () => {
    client = new AnovaClient({
      token: TOKEN,
      wsUrl: "ws://127.0.0.1:1",
      commandTimeoutMs: 200,
      discoveryTimeoutMs: 200,
    });
    await expect(client.connect()).rejects.toThrow();
    try {
      await client.connect();
    } catch (error) {
      expect(String(error)).not.toContain(TOKEN);
    }
  });
});
