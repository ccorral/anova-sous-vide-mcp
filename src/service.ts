import { randomUUID } from "node:crypto";
import { AnovaClient } from "./anova/client.js";
import type { CookerStatus, DeviceInfo } from "./anova/types.js";
import { AuditLog } from "./audit/log.js";
import {
  DEFAULT_WAIT_SECONDS,
  MAX_WAIT_SECONDS,
  type AppConfig,
} from "./config.js";
import { safeErrorMessage } from "./redact.js";
import { evaluateCookGuards, evaluateStartReadiness } from "./safety/guards.js";
import { StatusCache } from "./safety/status-cache.js";
import { samplesToCsv } from "./telemetry/csv.js";
import type { FoodKind } from "./telemetry/pasteurization.js";
import { spawnRecorder } from "./telemetry/spawn.js";
import { CookStore, downsampleSamples } from "./telemetry/store.js";
import { verifyCook } from "./telemetry/verify.js";
import { fromCelsius, roundTemp, type TemperatureUnit } from "./temperature.js";

export interface ServiceDeps {
  config: AppConfig;
  client?: AnovaClient;
  cache?: StatusCache;
  audit?: AuditLog;
  store?: CookStore;
  spawnRecorderFn?: typeof spawnRecorder;
  now?: () => number;
}

export class CookerService {
  readonly client: AnovaClient;
  readonly cache: StatusCache;
  readonly audit: AuditLog;
  readonly store: CookStore;
  private readonly spawnRecorderFn: typeof spawnRecorder;
  private readonly now: () => number;

  constructor(private readonly deps: ServiceDeps) {
    this.client =
      deps.client ??
      new AnovaClient({
        token: deps.config.token,
        wsUrl: deps.config.wsUrl,
        commandTimeoutMs: deps.config.commandTimeoutMs,
        discoveryTimeoutMs: deps.config.discoveryTimeoutMs,
      });
    this.cache = deps.cache ?? new StatusCache();
    this.audit = deps.audit ?? new AuditLog(deps.config.dataDir, deps.config.token);
    this.store = deps.store ?? new CookStore(deps.config.dataDir);
    this.spawnRecorderFn = deps.spawnRecorderFn ?? spawnRecorder;
    this.now = deps.now ?? Date.now;
  }

  async listDevices(): Promise<{ devices: DeviceInfo[] }> {
    const devices = await this.client.waitForDiscovery();
    return { devices };
  }

  async getStatus(cookerId: string): Promise<Record<string, unknown>> {
    const devices = await this.client.waitForDiscovery();
    const device = devices.find((item) => item.cookerId === cookerId);
    if (!device && devices.length > 0) {
      throw new Error(`Unknown cookerId ${cookerId}. Call list_devices first.`);
    }
    const status = await this.client.waitForStatus(cookerId);
    this.cache.record(status, this.now());
    return presentStatus(status, device);
  }

  async startCook(args: {
    cookerId: string;
    targetTemperature: number;
    unit: TemperatureUnit;
    timerSeconds: number;
    force?: boolean;
    reason?: string;
  }): Promise<Record<string, unknown>> {
    const requestId = randomUUID();
    const guards = evaluateCookGuards({
      targetTemperature: args.targetTemperature,
      unit: args.unit,
      timerSeconds: args.timerSeconds,
      force: args.force,
      reason: args.reason,
    });

    if (!guards.ok) {
      const result = { outcome: "rejected", requestId, violations: guards.violations };
      await this.audit.append({
        timestamp: new Date(this.now()).toISOString(),
        requestId,
        command: "CMD_APC_START",
        args,
        reason: args.reason,
        result,
      });
      return result;
    }

    if (!this.cache.isFresh(args.cookerId, this.now())) {
      const result = {
        outcome: "rejected",
        requestId,
        detail:
          "start_cook requires a clean get_status for this cooker within the last 60 seconds.",
      };
      await this.audit.append({
        timestamp: new Date(this.now()).toISOString(),
        requestId,
        command: "CMD_APC_START",
        args,
        reason: args.reason,
        result,
      });
      return result;
    }

    const cached = this.cache.get(args.cookerId);
    if (!cached) {
      throw new Error("Status cache missed after freshness check.");
    }
    const readiness = evaluateStartReadiness(cached.status);
    if (readiness.length > 0) {
      const result = { outcome: "rejected", requestId, violations: readiness };
      await this.audit.append({
        timestamp: new Date(this.now()).toISOString(),
        requestId,
        command: "CMD_APC_START",
        args,
        reason: args.reason,
        result,
      });
      return result;
    }

    const devices = await this.client.waitForDiscovery();
    const device = devices.find((item) => item.cookerId === args.cookerId);
    const type = device?.type ?? cached.status.type;

    // Send Celsius. Community reports show Fahrenheit CMD_APC_START can be ignored
    // unless the unit was primed first; converting avoids that silent failure.
    const commandResult = await this.client.startCook(
      {
        cookerId: args.cookerId,
        type,
        targetTemperature: roundTemp(guards.targetC, 2),
        unit: "C",
        timer: Math.round(args.timerSeconds),
      },
      requestId,
    );

    const cookId = randomUUID();
    if (commandResult.outcome === "ok" || commandResult.outcome === "unknown") {
      await this.store.createCook({
        cookId,
        cookerId: args.cookerId,
        deviceType: type,
        targetTemperatureC: guards.targetC,
        unit: args.unit,
        timerSeconds: Math.round(args.timerSeconds),
        startedAt: new Date(this.now()).toISOString(),
        requestId,
        forced: guards.forced,
        reason: args.reason,
      });
      this.spawnRecorderFn({
        cookId,
        cookerId: args.cookerId,
        dataDir: this.deps.config.dataDir,
      });
    }

    const result = {
      ...commandResult,
      cookId: commandResult.outcome === "rejected" ? undefined : cookId,
      forced: guards.forced,
      targetTemperatureC: roundTemp(guards.targetC, 2),
      timerSeconds: Math.round(args.timerSeconds),
    };
    await this.audit.append({
      timestamp: new Date(this.now()).toISOString(),
      requestId,
      command: "CMD_APC_START",
      args: { ...args, forced: guards.forced },
      reason: args.reason,
      result,
    });
    return result;
  }

  async stopCook(args: { cookerId: string; reason?: string }): Promise<Record<string, unknown>> {
    const requestId = randomUUID();
    const devices = await this.client.waitForDiscovery();
    const device = devices.find((item) => item.cookerId === args.cookerId);
    const type = device?.type ?? this.cache.get(args.cookerId)?.status.type ?? "a7";
    const commandResult = await this.client.stopCook(
      { cookerId: args.cookerId, type },
      requestId,
    );
    await this.audit.append({
      timestamp: new Date(this.now()).toISOString(),
      requestId,
      command: "CMD_APC_STOP",
      args,
      reason: args.reason,
      result: commandResult,
    });
    return { ...commandResult };
  }

  async setUnit(args: {
    cookerId: string;
    unit: TemperatureUnit;
    reason?: string;
  }): Promise<Record<string, unknown>> {
    const requestId = randomUUID();
    const devices = await this.client.waitForDiscovery();
    const device = devices.find((item) => item.cookerId === args.cookerId);
    const type = device?.type ?? "a7";
    const commandResult = await this.client.setUnit(
      { cookerId: args.cookerId, type, unit: args.unit },
      requestId,
    );
    await this.audit.append({
      timestamp: new Date(this.now()).toISOString(),
      requestId,
      command: "CMD_APC_SET_TEMPERATURE_UNIT",
      args,
      reason: args.reason,
      result: commandResult,
    });
    return { ...commandResult };
  }

  async waitUntil(args: {
    cookerId: string;
    condition: "bath_at_target" | "timer_done";
    timeoutSeconds?: number;
    toleranceC?: number;
  }): Promise<Record<string, unknown>> {
    const timeoutSeconds = Math.min(
      Math.max(1, args.timeoutSeconds ?? DEFAULT_WAIT_SECONDS),
      MAX_WAIT_SECONDS,
    );
    const deadline = this.now() + timeoutSeconds * 1000;
    const tolerance = args.toleranceC ?? 0.5;
    let last: CookerStatus | undefined;

    while (this.now() <= deadline) {
      last = await this.client.refreshStatus(args.cookerId);
      if (args.condition === "bath_at_target") {
        if (
          last.currentTemperatureC !== null &&
          last.targetTemperatureC !== null &&
          last.currentTemperatureC + tolerance >= last.targetTemperatureC
        ) {
          return { reached: true, condition: args.condition, status: presentStatus(last) };
        }
      } else if (
        last.timerRunning === false &&
        (last.timerRemainingSeconds === 0 || last.cooking === false)
      ) {
        return { reached: true, condition: args.condition, status: presentStatus(last) };
      }
      await sleep(1000);
    }

    return {
      reached: false,
      condition: args.condition,
      detail: `Timed out after ${timeoutSeconds}s. Check status; the cook may still be running.`,
      status: last ? presentStatus(last) : null,
    };
  }

  async getCookLog(args: {
    cookId?: string;
    maxPoints?: number;
  }): Promise<Record<string, unknown>> {
    const cookId = args.cookId ?? (await this.store.latestCookId());
    if (!cookId) {
      throw new Error("No cook logs found.");
    }
    const meta = await this.store.readMeta(cookId);
    const samples = await this.store.readSamples(cookId);
    const events = await this.store.readEvents(cookId);
    const plotted = downsampleSamples(samples, args.maxPoints ?? samples.length);
    return {
      cookId,
      meta,
      samples: plotted,
      events,
      chart: {
        x: "t",
        y: ["currentC", "targetC"],
        points: plotted.map((sample) => ({
          t: sample.t,
          currentC: sample.currentC,
          targetC: sample.targetC,
        })),
      },
    };
  }

  async verifyCook(args: {
    cookId?: string;
    food?: FoodKind;
    thicknessMm?: number;
  }): Promise<Record<string, unknown>> {
    const cookId = args.cookId ?? (await this.store.latestCookId());
    if (!cookId) {
      throw new Error("No cook logs found.");
    }
    const meta = await this.store.readMeta(cookId);
    const samples = await this.store.readSamples(cookId);
    const events = await this.store.readEvents(cookId);
    return verifyCook({
      meta,
      samples,
      events,
      food: args.food,
      thicknessMm: args.thicknessMm,
    }) as unknown as Record<string, unknown>;
  }

  async exportCookCsv(args: { cookId?: string }): Promise<Record<string, unknown>> {
    const cookId = args.cookId ?? (await this.store.latestCookId());
    if (!cookId) {
      throw new Error("No cook logs found.");
    }
    const samples = await this.store.readSamples(cookId);
    return {
      cookId,
      contentType: "text/csv",
      csv: samplesToCsv(samples),
    };
  }

  wrapError(error: unknown): string {
    return safeErrorMessage(error, this.deps.config.token);
  }
}

function presentStatus(status: CookerStatus, device?: DeviceInfo): Record<string, unknown> {
  return {
    cookerId: status.cookerId,
    name: device?.name ?? null,
    type: status.type,
    online: status.online,
    mode: status.mode,
    cooking: status.cooking,
    unit: status.unit,
    currentTemperatureC: status.currentTemperatureC,
    targetTemperatureC: status.targetTemperatureC,
    currentTemperature:
      status.currentTemperatureC === null
        ? null
        : roundTemp(fromCelsius(status.currentTemperatureC, status.unit), 2),
    targetTemperature:
      status.targetTemperatureC === null
        ? null
        : roundTemp(fromCelsius(status.targetTemperatureC, status.unit), 2),
    timerSeconds: status.timerSeconds,
    timerRemainingSeconds: status.timerRemainingSeconds,
    timerRunning: status.timerRunning,
    lowWater: status.lowWater,
    lowWaterWarning: status.lowWaterWarning,
    error: status.error,
    firmwareVersion: status.firmwareVersion,
    sensorEnabled: status.sensorEnabled,
    updatedAt: status.updatedAt,
    readyToStart: evaluateStartReadiness(status).length === 0,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
