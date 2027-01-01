import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import type { CookerService } from "./service.js";

function jsonResult(data: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
  };
}

function errorResult(message: string) {
  return {
    content: [{ type: "text" as const, text: message }],
    isError: true as const,
  };
}

export function createServer(service: CookerService): McpServer {
  const server = new McpServer({
    name: "anova-sous-vide-mcp",
    version: "1.0.0",
  });

  const cookerId = z
    .string()
    .min(1)
    .optional()
    .describe("Anova cookerId from list_devices. Optional when the account has exactly one cooker.");

  server.registerTool(
    "list_devices",
    {
      description: "List Anova Precision Cookers paired to this account.",
      inputSchema: z.object({}),
    },
    async () => {
      try {
        return jsonResult(await service.listDevices());
      } catch (error) {
        return errorResult(service.wrapError(error));
      }
    },
  );

  server.registerTool(
    "get_status",
    {
      description:
        "Read current temperature, target, timer remaining, and state. A clean result is required within 60 seconds before start_cook.",
      inputSchema: z.object({ cookerId }),
    },
    async ({ cookerId: id }) => {
      try {
        return jsonResult(await service.getStatus(id));
      } catch (error) {
        return errorResult(service.wrapError(error));
      }
    },
  );

  server.registerTool(
    "start_cook",
    {
      description:
        "Start a sous-vide cook. Enforces food-safety guards, requires a fresh get_status, never retries automatically, and starts a detached telemetry recorder.",
      inputSchema: z.object({
        cookerId,
        targetTemperature: z.number().describe("Target bath temperature"),
        unit: z.enum(["C", "F"]),
        timerSeconds: z.number().positive().describe("Cook timer in seconds; required"),
        force: z
          .boolean()
          .optional()
          .describe("Override food-safety guards. Requires reason. Recorded in the audit log."),
        reason: z.string().optional().describe("Why this cook or override is requested"),
      }),
    },
    async (args) => {
      try {
        return jsonResult(await service.startCook(args));
      } catch (error) {
        return errorResult(service.wrapError(error));
      }
    },
  );

  server.registerTool(
    "food_in",
    {
      description:
        "Mark food going into a preheated bath. Stops and immediately restarts the active cook at the same target with a fresh timerSeconds. Same safety guards and fresh get_status rule as start_cook. Keeps the same cookId and writes a food_in marker.",
      inputSchema: z.object({
        cookerId,
        timerSeconds: z.number().positive().describe("Fresh cook timer in seconds, starting when food goes in"),
        force: z.boolean().optional(),
        reason: z.string().optional(),
      }),
    },
    async (args) => {
      try {
        return jsonResult(await service.foodIn(args));
      } catch (error) {
        return errorResult(service.wrapError(error));
      }
    },
  );

  server.registerTool(
    "ensure_recorder",
    {
      description:
        "Restart telemetry recording for the active cook if the recorder is not running. Idempotent: does not start a second recorder when one is already alive.",
      inputSchema: z.object({
        cookerId,
        cookId: z.string().optional(),
      }),
    },
    async (args) => {
      try {
        return jsonResult(await service.ensureRecorder(args));
      } catch (error) {
        return errorResult(service.wrapError(error));
      }
    },
  );

  server.registerTool(
    "stop_cook",
    {
      description: "Stop the current cook on a cooker.",
      inputSchema: z.object({
        cookerId,
        reason: z.string().optional(),
      }),
    },
    async (args) => {
      try {
        return jsonResult(await service.stopCook(args));
      } catch (error) {
        return errorResult(service.wrapError(error));
      }
    },
  );

  server.registerTool(
    "set_unit",
    {
      description: "Set the cooker display unit to Celsius or Fahrenheit.",
      inputSchema: z.object({
        cookerId,
        unit: z.enum(["C", "F"]),
        reason: z.string().optional(),
      }),
    },
    async (args) => {
      try {
        return jsonResult(await service.setUnit(args));
      } catch (error) {
        return errorResult(service.wrapError(error));
      }
    },
  );

  server.registerTool(
    "wait_until",
    {
      description:
        "Wait until the bath reaches target or the timer finishes. Bounded; default 10 minutes, max 25 minutes.",
      inputSchema: z.object({
        cookerId,
        condition: z.enum(["bath_at_target", "timer_done"]),
        timeoutSeconds: z.number().positive().max(1500).optional(),
        toleranceC: z.number().positive().optional(),
      }),
    },
    async (args) => {
      try {
        return jsonResult(await service.waitUntil(args));
      } catch (error) {
        return errorResult(service.wrapError(error));
      }
    },
  );

  server.registerTool(
    "get_cook_log",
    {
      description:
        "Return samples and events for a cook id or the latest cook. Includes a chart-ready points array. Optional maxPoints downsamples.",
      inputSchema: z.object({
        cookId: z.string().optional(),
        maxPoints: z.number().int().positive().optional(),
      }),
    },
    async (args) => {
      try {
        return jsonResult(await service.getCookLog(args));
      } catch (error) {
        return errorResult(service.wrapError(error));
      }
    },
  );

  server.registerTool(
    "verify_cook",
    {
      description:
        "Score a cook from telemetry: time to target, deviation, danger-zone time, data gaps, unexpected stops, and optional pasteurization vs Baldwin tables.",
      inputSchema: z.object({
        cookId: z.string().optional(),
        food: z.enum(["poultry", "beef", "pork"]).optional(),
        thicknessMm: z.number().positive().optional(),
      }),
    },
    async (args) => {
      try {
        return jsonResult(await service.verifyCook(args));
      } catch (error) {
        return errorResult(service.wrapError(error));
      }
    },
  );

  server.registerTool(
    "get_cook_report",
    {
      description:
        "Return one compact cook report: verdict, reasons, dual-unit stats, marker events, and a chart series of at most 60 points in the cook's unit.",
      inputSchema: z.object({
        cookId: z.string().optional(),
        food: z.enum(["poultry", "beef", "pork"]).optional(),
        thicknessMm: z.number().positive().optional(),
      }),
    },
    async (args) => {
      try {
        return jsonResult(await service.getCookReport(args));
      } catch (error) {
        return errorResult(service.wrapError(error));
      }
    },
  );

  server.registerTool(
    "export_telemetry",
    {
      description:
        "Experimental wrapper for Anova CMD_EXPORT_TELEMETRY. Requests historical device telemetry for a YYYY-MM-DD range of at most 14 days, starting no more than 90 days back. Live Precision Cooker 3.0 calls have returned HTTP 500 from Anova; errors are returned as-is.",
      inputSchema: z.object({
        cookerId,
        startDate: z.string().describe("Start date YYYY-MM-DD"),
        endDate: z.string().describe("End date YYYY-MM-DD"),
      }),
    },
    async (args) => {
      try {
        return jsonResult(await service.exportTelemetry(args));
      } catch (error) {
        return errorResult(service.wrapError(error));
      }
    },
  );

  server.registerTool(
    "export_cook_csv",
    {
      description: "Export cook samples as CSV for charting in any tool.",
      inputSchema: z.object({
        cookId: z.string().optional(),
      }),
    },
    async (args) => {
      try {
        return jsonResult(await service.exportCookCsv(args));
      } catch (error) {
        return errorResult(service.wrapError(error));
      }
    },
  );

  return server;
}
