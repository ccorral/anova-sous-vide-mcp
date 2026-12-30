import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

export function spawnRecorder(options: {
  cookId: string;
  cookerId: string;
  dataDir: string;
}): number | undefined {
  const entry = process.argv[1] ?? fileURLToPath(import.meta.url);
  const script = entry.endsWith("index.js") || entry.endsWith("index.ts")
    ? entry
    : join(dirname(fileURLToPath(import.meta.url)), "..", "index.js");

  const child = spawn(
    process.execPath,
    [script, "record", "--cook-id", options.cookId, "--cooker-id", options.cookerId],
    {
      detached: true,
      stdio: "ignore",
      env: {
        ...process.env,
        ANOVA_MCP_DATA_DIR: options.dataDir,
      },
    },
  );
  child.unref();
  return child.pid;
}
