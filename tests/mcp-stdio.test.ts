import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";

describe("MCP stdio server", () => {
  it("initializes and lists the v1 tools", async () => {
    const child = spawn(process.execPath, ["dist/index.js"], {
      env: { ...process.env, ANOVA_TOKEN: "anova-test-token-not-real" },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const messages: unknown[] = [];
    let buffer = "";
    child.stdout.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (line.trim()) {
          messages.push(JSON.parse(line));
        }
      }
    });

    const send = (payload: unknown) => {
      child.stdin.write(`${JSON.stringify(payload)}\n`);
    };

    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "test", version: "0" },
      },
    });

    await waitFor(() => messages.some((message) => isRpc(message, 1)));
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    await waitFor(() => messages.some((message) => isRpc(message, 2)));

    const listed = messages.find((message) => isRpc(message, 2)) as {
      result: { tools: Array<{ name: string }> };
    };
    expect(listed.result.tools.map((tool) => tool.name)).toEqual([
      "list_devices",
      "get_status",
      "start_cook",
      "food_in",
      "ensure_recorder",
      "stop_cook",
      "set_unit",
      "wait_until",
      "get_cook_log",
      "verify_cook",
      "get_cook_report",
      "export_telemetry",
      "export_cook_csv",
    ]);

    child.kill();
  });
});

function isRpc(message: unknown, id: number): boolean {
  return Boolean(message && typeof message === "object" && (message as { id?: number }).id === id);
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error("Timed out waiting for MCP response");
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
