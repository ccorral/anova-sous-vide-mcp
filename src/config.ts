import { homedir } from "node:os";
import { join } from "node:path";

export const DEFAULT_WS_URL = "wss://devices.anovaculinary.io";
export const STATUS_FRESHNESS_MS = 60_000;
export const COMMAND_TIMEOUT_MS = 15_000;
export const DISCOVERY_TIMEOUT_MS = 8_000;
export const MAX_WAIT_SECONDS = 25 * 60;
export const DEFAULT_WAIT_SECONDS = 10 * 60;

export interface AppConfig {
  token: string;
  dataDir: string;
  wsUrl: string;
  commandTimeoutMs: number;
  discoveryTimeoutMs: number;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const token = env.ANOVA_TOKEN?.trim() ?? "";
  if (!token) {
    throw new ConfigError(
      "ANOVA_TOKEN is not set. Create a personal access token in the Anova Oven app under More → Developer → Personal Access Tokens.",
    );
  }
  if (!token.startsWith("anova-")) {
    throw new ConfigError(
      "ANOVA_TOKEN must be an Anova personal access token (it starts with anova-).",
    );
  }

  return {
    token,
    dataDir: env.ANOVA_MCP_DATA_DIR?.trim() || join(homedir(), ".anova-mcp"),
    wsUrl: env.ANOVA_WS_URL?.trim() || DEFAULT_WS_URL,
    commandTimeoutMs: parsePositiveInt(env.ANOVA_COMMAND_TIMEOUT_MS, COMMAND_TIMEOUT_MS),
    discoveryTimeoutMs: parsePositiveInt(
      env.ANOVA_DISCOVERY_TIMEOUT_MS,
      DISCOVERY_TIMEOUT_MS,
    ),
  };
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) {
    return fallback;
  }
  const value = Number.parseInt(raw, 10);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}
