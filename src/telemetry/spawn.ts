import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { writeActiveRecorder } from "./recorder-control.js";

export function spawnRecorder(options: {
  cookId: string;
  cookerId: string;
  dataDir: string;
}): number | undefined {
  const entry = process.argv[1] ?? fileURLToPath(import.meta.url);
  const script = entry.endsWith("index.js") || entry.endsWith("index.ts")
    ? entry
    : join(dirname(fileURLToPath(import.meta.url)), "..", "index.js");

  const cookDir = join(options.dataDir, "cooks", options.cookId);
  mkdirSync(cookDir, { recursive: true, mode: 0o700 });
  const logFd = openSync(join(cookDir, "recorder.log"), "a", 0o600);

  const child = spawn(
    process.execPath,
    [script, "record", "--cook-id", options.cookId, "--cooker-id", options.cookerId],
    {
      detached: true,
      stdio: ["ignore", logFd, logFd],
      env: {
        ...process.env,
        ANOVA_MCP_DATA_DIR: options.dataDir,
      },
    },
  );
  child.unref();
  closeSync(logFd);
  if (child.pid) {
    writeFileSync(join(cookDir, "recorder.pid"), `${child.pid}\n`, { mode: 0o600 });
    void writeActiveRecorder(options.dataDir, {
      cookId: options.cookId,
      cookerId: options.cookerId,
      pid: child.pid,
    });
  }
  return child.pid;
}
