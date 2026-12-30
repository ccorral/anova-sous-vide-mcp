import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AuditLog } from "../src/audit/log.js";

describe("AuditLog", () => {
  it("appends JSONL records and redacts tokens", async () => {
    const dir = await mkdtemp(join(tmpdir(), "anova-audit-"));
    const log = new AuditLog(dir, "anova-test-token-not-real");
    await log.append({
      timestamp: "2026-01-01T00:00:00.000Z",
      requestId: "abc",
      command: "CMD_APC_STOP",
      args: { cookerId: "c1", note: "anova-test-token-not-real" },
      result: { outcome: "ok" },
    });
    await log.append({
      timestamp: "2026-01-01T00:01:00.000Z",
      requestId: "def",
      command: "CMD_APC_START",
      args: { cookerId: "c1" },
      reason: "force yogurt",
      result: { outcome: "ok", forced: true },
    });
    const raw = await readFile(join(dir, "audit.jsonl"), "utf8");
    const lines = raw.trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(raw).not.toContain("anova-test-token-not-real");
    expect(raw).toContain("force yogurt");
  });
});
