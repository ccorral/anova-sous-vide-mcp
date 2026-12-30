import { describe, expect, it } from "vitest";
import { redactSecrets, safeErrorMessage } from "../src/redact.js";
import { loadConfig } from "../src/config.js";

describe("secret redaction", () => {
  it("never leaves a token in error text or websocket URLs", () => {
    const token = "anova-test-token-not-real";
    const leaked = `failed wss://devices.anovaculinary.io?token=${token}&supportedAccessories=APC`;
    expect(redactSecrets(leaked, token)).not.toContain(token);
    expect(safeErrorMessage(new Error(leaked), token)).not.toContain(token);
  });

  it("rejects missing or malformed tokens without echoing a value", () => {
    expect(() => loadConfig({})).toThrow(/ANOVA_TOKEN is not set/);
    expect(() => loadConfig({ ANOVA_TOKEN: "not-a-token" })).toThrow(/starts with anova-/);
  });
});
