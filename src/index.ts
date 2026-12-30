#!/usr/bin/env node
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { loadConfig } from "./config.js";
import { safeErrorMessage } from "./redact.js";
import { runRecorder } from "./telemetry/recorder.js";
import { createServer } from "./server.js";
import { CookerService } from "./service.js";

async function main(): Promise<void> {
  const [, , command, ...rest] = process.argv;
  if (command === "record") {
    await runRecordCommand(rest);
    return;
  }
  if (command === "help" || command === "--help" || command === "-h") {
    printHelp();
    return;
  }

  const config = loadConfig();
  const service = new CookerService({ config });
  await serveStdio(() => createServer(service));
}

async function runRecordCommand(args: string[]): Promise<void> {
  const cookId = flag(args, "--cook-id");
  const cookerId = flag(args, "--cooker-id");
  if (!cookId || !cookerId) {
    throw new Error("record requires --cook-id and --cooker-id");
  }
  const config = loadConfig();
  await runRecorder({ cookId, cookerId, config });
}

function flag(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) {
    return undefined;
  }
  return args[index + 1];
}

function printHelp(): void {
  process.stderr.write(`anova-sous-vide-mcp

Usage:
  anova-sous-vide-mcp              Start the MCP server on stdio
  anova-sous-vide-mcp record --cook-id ID --cooker-id ID
                                   Hold the Anova websocket and write cook telemetry

Environment:
  ANOVA_TOKEN           Personal access token (required, starts with anova-)
  ANOVA_MCP_DATA_DIR    Data directory (default: ~/.anova-mcp)
`);
}

main().catch((error: unknown) => {
  const token = process.env.ANOVA_TOKEN;
  process.stderr.write(`${safeErrorMessage(error, token)}\n`);
  process.exitCode = 1;
});
