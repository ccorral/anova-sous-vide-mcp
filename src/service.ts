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
import {
  clearFoodInRestart,
  markFoodInRestart,
  pidIsRunning,
  readActiveRecorders,
  recorderPid,
  stopRecorderForCooker,
} from "./telemetry/recorder-control.js";
import { spawnRecorder } from "./telemetry/spawn.js";
import { CookStore, downsampleSamples } from "./telemetry/store.js";
import { TimerPhaseStore, type StatusWithPhase } from "./telemetry/timer-phase.js";
import { buildCookReport } from "./telemetry/report.js";
import { verifyCook } from "./telemetry/verify.js";
import { fromCelsius, roundTemp, type TemperatureUnit } from "./temperature.js";

export interface ServiceDeps {
  config: AppConfig;
  client?: AnovaClient;
  cache?: StatusCache;
  audit?: AuditLog;
  store?: CookStore;
  spawnRecorderFn?: typeof spawnRecorder;
  stopRecorderFn?: typeof stopRecorderForCooker;
  now?: () => number;
}

export class CookerService {
  readonly client: AnovaClient;
  readonly cache: StatusCache;
  readonly audit: AuditLog;
  readonly store: CookStore;
  private readonly spawnRecorderFn: typeof spawnRecorder;
  private readonly stopRecorderFn: typeof stopRecorderForCooker;
  private readonly timerPhase: TimerPhaseStore;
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
    this.stopRecorderFn = deps.stopRecorderFn ?? stopRecorderForCooker;
    this.timerPhase = new TimerPhaseStore(deps.config.dataDir);
    this.now = deps.now ?? Date.now;
  }

  async resolveCookerId(cookerId?: string): Promise<string> {
    if (cookerId) {
      return cookerId;
    }
    const devices = await this.client.waitForDiscovery();
    if (devices.length === 1 && devices[0]) {
      return devices[0].cookerId;
    }
    throw new Error(
      devices.length === 0
        ? "No cookers found. Call list_devices after the cooker is online."
        : "cookerId is required when more than one cooker is paired.",
    );
  }

  async listDevices(): Promise<{ devices: DeviceInfo[] }> {
    const devices = await this.client.waitForDiscovery();
    return { devices };
  }

  async getStatus(cookerId?: string): Promise<Record<string, unknown>> {
    const id = await this.resolveCookerId(cookerId);
    const devices = await this.client.waitForDiscovery();
    const device = devices.find((item) => item.cookerId === id);
    if (!device && devices.length > 0) {
      throw new Error(`Unknown cookerId ${id}. Call list_devices first.`);
    }
    const status = await this.timerPhase.observe(await this.client.waitForStatus(id));
    this.cache.record(status, this.now());
    return {
      ...presentStatus(status, device),
      recorder: await this.recorderHealth(id),
    };
  }

  async startCook(args: {
    cookerId?: string;
    targetTemperature: number;
    unit: TemperatureUnit;
    timerSeconds: number;
    force?: boolean;
    reason?: string;
  }): Promise<Record<string, unknown>> {
    const cookerId = await this.resolveCookerId(args.cookerId);
    args = { ...args, cookerId };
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

    if (!this.cache.isFresh(cookerId, this.now())) {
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

    const cached = this.cache.get(cookerId);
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
    const device = devices.find((item) => item.cookerId === cookerId);
    const type = device?.type ?? cached.status.type;

    await this.stopRecorderFn(this.deps.config.dataDir, cookerId, "superseded_by_new_cook");

    // Send Celsius. Community reports show Fahrenheit CMD_APC_START can be ignored
    // unless the unit was primed first; converting avoids that silent failure.
    const commandResult = await this.client.startCook(
      {
        cookerId,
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
        cookerId,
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
        cookerId,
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

  async stopCook(args: { cookerId?: string; reason?: string }): Promise<Record<string, unknown>> {
    const cookerId = await this.resolveCookerId(args.cookerId);
    const requestId = randomUUID();
    const devices = await this.client.waitForDiscovery();
    const device = devices.find((item) => item.cookerId === cookerId);
    const type = device?.type ?? this.cache.get(cookerId)?.status.type ?? "a7";
    await this.stopRecorderFn(
      this.deps.config.dataDir,
      cookerId,
      args.reason?.trim() || "stop_cook",
    );
    const commandResult = await this.client.stopCook(
      { cookerId, type },
      requestId,
    );
    await this.audit.append({
      timestamp: new Date(this.now()).toISOString(),
      requestId,
      command: "CMD_APC_STOP",
      args: { ...args, cookerId },
      reason: args.reason,
      result: commandResult,
    });
    return { ...commandResult };
  }

  async setUnit(args: {
    cookerId?: string;
    unit: TemperatureUnit;
    reason?: string;
  }): Promise<Record<string, unknown>> {
    const cookerId = await this.resolveCookerId(args.cookerId);
    const requestId = randomUUID();
    const devices = await this.client.waitForDiscovery();
    const device = devices.find((item) => item.cookerId === cookerId);
    const type = device?.type ?? "a7";
    const commandResult = await this.client.setUnit(
      { cookerId, type, unit: args.unit },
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
    cookerId?: string;
    condition: "bath_at_target" | "timer_done";
    timeoutSeconds?: number;
    toleranceC?: number;
  }): Promise<Record<string, unknown>> {
    const cookerId = await this.resolveCookerId(args.cookerId);
    const timeoutSeconds = Math.min(
      Math.max(1, args.timeoutSeconds ?? DEFAULT_WAIT_SECONDS),
      MAX_WAIT_SECONDS,
    );
    const deadline = this.now() + timeoutSeconds * 1000;
    const tolerance = args.toleranceC ?? 0.5;
    let last: StatusWithPhase | undefined;

    while (this.now() <= deadline) {
      last = await this.timerPhase.observe(await this.client.refreshStatus(cookerId));
      if (args.condition === "bath_at_target") {
        if (
          last.currentTemperatureC !== null &&
          last.targetTemperatureC !== null &&
          last.currentTemperatureC + tolerance >= last.targetTemperatureC
        ) {
          return { reached: true, condition: args.condition, status: presentStatus(last) };
        }
      } else if (last.timerDone || last.cooking === false) {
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

  async getCookReport(args: {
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
    return buildCookReport({
      meta,
      samples,
      events,
      food: args.food,
      thicknessMm: args.thicknessMm,
    }) as unknown as Record<string, unknown>;
  }

  async ensureRecorder(args: { cookerId?: string; cookId?: string } = {}): Promise<Record<string, unknown>> {
    const cookerId = await this.resolveCookerId(args.cookerId);
    const cookId = args.cookId ?? (await this.activeCookId(cookerId));
    if (!cookId) {
      throw new Error("No active cook found to record.");
    }
    const meta = await this.store.readMeta(cookId);
    if (meta.cookerId !== cookerId) {
      throw new Error(`Cook ${cookId} does not belong to cooker ${cookerId}.`);
    }
    const health = await this.recorderHealth(cookerId, cookId);
    if (health.running) {
      return { outcome: "ok", restarted: false, recorder: health };
    }
    if (meta.endedAt) {
      await this.store.updateMeta(cookId, { endedAt: undefined });
    }
    this.spawnRecorderFn({
      cookId,
      cookerId,
      dataDir: this.deps.config.dataDir,
    });
    return {
      outcome: "ok",
      restarted: true,
      recorder: await this.recorderHealth(cookerId, cookId),
    };
  }

  async foodIn(args: {
    cookerId?: string;
    timerSeconds: number;
    force?: boolean;
    reason?: string;
  }): Promise<Record<string, unknown>> {
    const cookerId = await this.resolveCookerId(args.cookerId);
    const requestId = randomUUID();
    const cookId = await this.activeCookId(cookerId);
    if (!cookId) {
      const result = {
        outcome: "rejected",
        requestId,
        detail: "food_in requires an active cook. Start the bath with start_cook first.",
      };
      await this.audit.append({
        timestamp: new Date(this.now()).toISOString(),
        requestId,
        command: "food_in",
        args: { ...args, cookerId },
        reason: args.reason,
        result,
      });
      return result;
    }

    const meta = await this.store.readMeta(cookId);
    const guards = evaluateCookGuards({
      targetTemperature: meta.targetTemperatureC,
      unit: "C",
      timerSeconds: args.timerSeconds,
      force: args.force,
      reason: args.reason,
    });
    if (!guards.ok) {
      const result = { outcome: "rejected", requestId, violations: guards.violations };
      await this.audit.append({
        timestamp: new Date(this.now()).toISOString(),
        requestId,
        command: "food_in",
        args: { ...args, cookerId, cookId },
        reason: args.reason,
        result,
      });
      return result;
    }

    if (!this.cache.isFresh(cookerId, this.now())) {
      const result = {
        outcome: "rejected",
        requestId,
        detail: "food_in requires a clean get_status for this cooker within the last 60 seconds.",
      };
      await this.audit.append({
        timestamp: new Date(this.now()).toISOString(),
        requestId,
        command: "food_in",
        args: { ...args, cookerId, cookId },
        reason: args.reason,
        result,
      });
      return result;
    }

    const cached = this.cache.get(cookerId);
    if (!cached) {
      throw new Error("Status cache missed after freshness check.");
    }
    const readiness = evaluateStartReadiness(cached.status);
    if (readiness.length > 0) {
      const result = { outcome: "rejected", requestId, violations: readiness };
      await this.audit.append({
        timestamp: new Date(this.now()).toISOString(),
        requestId,
        command: "food_in",
        args: { ...args, cookerId, cookId },
        reason: args.reason,
        result,
      });
      return result;
    }

    const devices = await this.client.waitForDiscovery();
    const device = devices.find((item) => item.cookerId === cookerId);
    const type = device?.type ?? meta.deviceType;

    await markFoodInRestart(this.deps.config.dataDir, cookId);
    const stopResult = await this.client.stopCook({ cookerId, type }, randomUUID());
    const startResult = await this.client.startCook(
      {
        cookerId,
        type,
        targetTemperature: roundTemp(meta.targetTemperatureC, 2),
        unit: "C",
        timer: Math.round(args.timerSeconds),
      },
      requestId,
    );
    await this.store.appendEvent(cookId, {
      t: new Date(this.now()).toISOString(),
      type: "food_in",
      detail: `timer ${Math.round(args.timerSeconds)}s`,
    });
    await this.store.updateMeta(cookId, {
      timerSeconds: Math.round(args.timerSeconds),
      endedAt: undefined,
    });
    await clearFoodInRestart(this.deps.config.dataDir, cookId);
    await this.ensureRecorder({ cookerId, cookId });

    const result = {
      ...startResult,
      cookId,
      stopOutcome: stopResult.outcome,
      targetTemperatureC: roundTemp(meta.targetTemperatureC, 2),
      timerSeconds: Math.round(args.timerSeconds),
      forced: guards.forced,
    };
    await this.audit.append({
      timestamp: new Date(this.now()).toISOString(),
      requestId,
      command: "food_in",
      args: { ...args, cookerId, cookId, forced: guards.forced },
      reason: args.reason,
      result,
    });
    return result;
  }

  async exportTelemetry(args: {
    cookerId?: string;
    startDate: string;
    endDate: string;
  }): Promise<Record<string, unknown>> {
    const cookerId = await this.resolveCookerId(args.cookerId);
    const requestId = randomUUID();
    const rangeError = validateExportRange(args.startDate, args.endDate, new Date(this.now()));
    if (rangeError) {
      return {
        outcome: "rejected",
        experimental: true,
        requestId,
        detail: rangeError,
      };
    }
    const result = await this.client.exportTelemetry(
      {
        deviceId: cookerId,
        startTime: args.startDate,
        endTime: args.endDate,
      },
      requestId,
    );
    await this.audit.append({
      timestamp: new Date(this.now()).toISOString(),
      requestId,
      command: "CMD_EXPORT_TELEMETRY",
      args: { ...args, cookerId },
      result,
    });
    return {
      ...result,
      experimental: true,
      cookerId,
    };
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

  private async recorderHealth(
    cookerId: string,
    cookId?: string,
  ): Promise<{ running: boolean; lastSampleAt: string | null; cookId: string | null }> {
    return recorderHealthFor(this.deps.config.dataDir, this.store, cookerId, cookId);
  }

  private async activeCookId(cookerId: string): Promise<string | null> {
    const ids = await this.store.listCookIds();
    for (const id of [...ids].reverse()) {
      try {
        const meta = await this.store.readMeta(id);
        if (meta.cookerId !== cookerId) {
          continue;
        }
        const events = await this.store.readEvents(id);
        const stopped = events.some(
          (event) => event.type === "stop_requested" || event.type === "requested_stop",
        );
        if (!stopped) {
          return id;
        }
      } catch {
        // skip incomplete cook dirs
      }
    }
    return null;
  }
}

async function recorderHealthFor(
  dataDir: string,
  store: CookStore,
  cookerId: string,
  cookId?: string,
): Promise<{ running: boolean; lastSampleAt: string | null; cookId: string | null }> {
  const active = (await readActiveRecorders(dataDir))[cookerId];
  const resolvedCookId = cookId ?? active?.cookId ?? (await latestCookIdForCooker(store, cookerId));
  if (!resolvedCookId) {
    return { running: false, lastSampleAt: null, cookId: null };
  }
  const pid = active?.pid ?? (await recorderPid(dataDir, resolvedCookId));
  const samples = await store.readSamples(resolvedCookId);
  return {
    running: pid !== null && pidIsRunning(pid),
    lastSampleAt: samples.at(-1)?.t ?? null,
    cookId: resolvedCookId,
  };
}

async function latestCookIdForCooker(store: CookStore, cookerId: string): Promise<string | null> {
  const ids = await store.listCookIds();
  for (const id of [...ids].reverse()) {
    try {
      const meta = await store.readMeta(id);
      if (meta.cookerId === cookerId) {
        return id;
      }
    } catch {
      // skip incomplete cook dirs
    }
  }
  return null;
}

function validateExportRange(startDate: string, endDate: string, now: Date): string | null {
  const dateRe = /^\d{4}-\d{2}-\d{2}$/;
  if (!dateRe.test(startDate) || !dateRe.test(endDate)) {
    return "startDate and endDate must be YYYY-MM-DD.";
  }
  const start = Date.parse(`${startDate}T00:00:00Z`);
  const end = Date.parse(`${endDate}T00:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end)) {
    return "startDate and endDate must be valid calendar dates.";
  }
  if (end < start) {
    return "endDate must be on or after startDate.";
  }
  const dayMs = 24 * 60 * 60 * 1000;
  if ((end - start) / dayMs > 14) {
    return "Telemetry export range cannot exceed 14 days.";
  }
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  if (end > today) {
    return "endDate cannot be in the future.";
  }
  if ((today - start) / dayMs > 90) {
    return "startDate cannot be more than 90 days in the past.";
  }
  return null;
}

function presentStatus(
  status: CookerStatus | StatusWithPhase,
  device?: DeviceInfo,
): Record<string, unknown> {
  const timerDone = "timerDone" in status ? status.timerDone : false;
  const phase = "phase" in status ? status.phase : status.cooking ? "cooking_timer" : "idle";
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
    timerDone,
    phase,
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
