import { mkdir, open } from "node:fs/promises";
import { join } from "node:path";
import { redactUnknown } from "../redact.js";

export interface AuditEntry {
  timestamp: string;
  requestId: string;
  command: string;
  args: Record<string, unknown>;
  reason?: string;
  result: unknown;
}

export class AuditLog {
  readonly filePath: string;

  constructor(
    dataDir: string,
    private readonly token?: string,
  ) {
    this.filePath = join(dataDir, "audit.jsonl");
    this.dataDir = dataDir;
  }

  private readonly dataDir: string;

  async append(entry: AuditEntry): Promise<void> {
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    const safe = redactUnknown(
      {
        timestamp: entry.timestamp,
        requestId: entry.requestId,
        command: entry.command,
        args: entry.args,
        ...(entry.reason ? { reason: entry.reason } : {}),
        result: entry.result,
      },
      this.token,
    );
    const handle = await open(this.filePath, "a", 0o600);
    try {
      await handle.appendFile(`${JSON.stringify(safe)}\n`, "utf8");
    } finally {
      await handle.close();
    }
  }
}
