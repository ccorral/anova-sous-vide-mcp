import type { TemperatureUnit } from "../temperature.js";
import { toCelsius } from "../temperature.js";
import type { CookerMode, CookerStatus, DeviceInfo } from "./types.js";

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function asBoolean(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function normalizeUnit(value: unknown): TemperatureUnit {
  if (typeof value !== "string") {
    return "C";
  }
  return value.toUpperCase() === "F" ? "F" : "C";
}

export function parseDeviceList(payload: unknown): DeviceInfo[] {
  if (!Array.isArray(payload)) {
    return [];
  }
  const devices: DeviceInfo[] = [];
  for (const item of payload) {
    const record = asRecord(item);
    const cookerId = record ? asString(record.cookerId) : null;
    if (!record || !cookerId) {
      continue;
    }
    const device: DeviceInfo = {
      cookerId,
      name: asString(record.name) ?? "Anova Precision Cooker",
      type: asString(record.type) ?? "unknown",
    };
    const pairedAt = asString(record.pairedAt);
    if (pairedAt) {
      device.pairedAt = pairedAt;
    }
    devices.push(device);
  }
  return devices;
}

export function parseCookerState(
  payload: unknown,
  receivedAt = new Date(),
): CookerStatus | null {
  const root = asRecord(payload);
  if (!root) {
    return null;
  }
  const cookerId = asString(root.cookerId);
  const type = asString(root.type) ?? "unknown";
  const state = asRecord(root.state);
  if (!cookerId || !state) {
    return null;
  }

  if (asRecord(state.nodes)) {
    return parseA6A7(cookerId, type, state, receivedAt);
  }
  if (asRecord(state.job) || asRecord(state["temperature-info"])) {
    return parseA4A5(cookerId, type, state, receivedAt);
  }
  return parseA3(cookerId, type, state, receivedAt);
}

function parseA3(
  cookerId: string,
  type: string,
  state: Record<string, unknown>,
  receivedAt: Date,
): CookerStatus {
  const unit = normalizeUnit(state.unit);
  const current = asNumber(state.currentTemperature);
  const target = asNumber(state.targetTemperature);
  const cooking = asBoolean(state.isCooking) ?? false;
  const timerRemaining = asNumber(state.timerInSeconds);
  const job = asRecord(state.currentJob);
  const timerSeconds = job ? asNumber(job.timerLength) : timerRemaining;
  const connected = asBoolean(state.isConnected);
  const alarm = asBoolean(state.isAlarmActive) ?? false;

  return {
    cookerId,
    type,
    online: connected ?? true,
    mode: cooking ? "cooking" : "idle",
    cooking,
    currentTemperatureC: current === null ? null : toCelsius(current, unit),
    targetTemperatureC: target === null ? null : toCelsius(target, unit),
    unit,
    timerSeconds,
    timerRemainingSeconds: timerRemaining,
    timerRunning: asBoolean(state.isTimerRunning) ?? false,
    lowWater: false,
    lowWaterWarning: false,
    error: alarm ? "alarm_active" : null,
    firmwareVersion: asString(state.firmwareVersion),
    sensorEnabled: null,
    updatedAt: receivedAt.toISOString(),
    rawType: type,
  };
}

function parseA4A5(
  cookerId: string,
  type: string,
  state: Record<string, unknown>,
  receivedAt: Date,
): CookerStatus {
  const job = asRecord(state.job) ?? {};
  const jobStatus = asRecord(state["job-status"]) ?? {};
  const temps = asRecord(state["temperature-info"]) ?? {};
  const pins = asRecord(state["pin-info"]) ?? {};
  const network = asRecord(state["network-info"]) ?? {};
  const unit = normalizeUnit(job["temperature-unit"]);
  const water = asNumber(temps["water-temperature"]);
  const target = asNumber(job["target-temperature"]);
  const jobState = (asString(jobStatus.state) ?? asString(job.mode) ?? "").toUpperCase();
  const cooking = jobState.includes("COOK") || jobState === "PREHEATING";
  const waterLeak = asNumber(pins["water-leak"]) ?? 0;
  const waterCritical = asNumber(pins["water-level-critical"]) ?? 0;
  const tempTooHigh = asNumber(pins["water-temp-too-high"]) ?? 0;
  const deviceSafe = asNumber(pins["device-safe"]);
  const errors: string[] = [];
  if (waterLeak) errors.push("water_leak");
  if (waterCritical) errors.push("low_water");
  if (tempTooHigh) errors.push("water_temp_too_high");
  if (deviceSafe === 0) errors.push("device_unsafe");

  return {
    cookerId,
    type,
    online: asString(network["connection-status"]) !== "disconnected",
    mode: mapMode(jobState.toLowerCase(), cooking),
    cooking,
    currentTemperatureC: water === null ? null : toCelsius(water, unit),
    targetTemperatureC: target === null ? null : toCelsius(target, unit),
    unit,
    timerSeconds: asNumber(job["cook-time-seconds"]),
    timerRemainingSeconds: asNumber(jobStatus["cook-time-remaining"]),
    timerRunning: cooking && (asNumber(jobStatus["cook-time-remaining"]) ?? 0) > 0,
    lowWater: Boolean(waterCritical),
    lowWaterWarning: Boolean(waterCritical),
    error: errors[0] ?? null,
    firmwareVersion:
      asString(asRecord(state["system-info-3220"])?.["firmware-version"]) ?? null,
    sensorEnabled: null,
    updatedAt: receivedAt.toISOString(),
    rawType: type,
  };
}

function parseA6A7(
  cookerId: string,
  type: string,
  state: Record<string, unknown>,
  receivedAt: Date,
): CookerStatus {
  const nodes = asRecord(state.nodes) ?? {};
  const water = asRecord(nodes.waterTemperatureSensor) ?? {};
  const current = asRecord(water.current);
  const setpoint = asRecord(water.setpoint);
  const timer = asRecord(nodes.timer) ?? {};
  const lowWater = asRecord(nodes.lowWater) ?? {};
  const inner = asRecord(state.state) ?? {};
  const system = asRecord(state.systemInfo) ?? {};
  const cook = asRecord(state.cook);
  const unit = normalizeUnit(inner.temperatureUnit);
  const modeRaw = (asString(inner.mode) ?? "unknown").toLowerCase();
  const cooking = modeRaw === "cook" || modeRaw === "cooking";
  const timerMode = (asString(timer.mode) ?? "idle").toLowerCase();
  const initial = asNumber(timer.initial);
  const startedAt = asString(timer.startedAtTimestamp);
  const remaining = remainingFromTimer(timerMode, initial, startedAt, receivedAt);
  const empty = asBoolean(lowWater.empty) ?? false;
  const warning = asBoolean(lowWater.warning) ?? false;
  const triacsFailed = asBoolean(system.triacsFailed) ?? false;
  const online = asBoolean(system.online) ?? true;
  const stage = cook ? asString(cook.activeStageMode) : null;

  let error: string | null = null;
  if (!online) error = "offline";
  else if (triacsFailed) error = "triacs_failed";
  else if (empty) error = "low_water";

  return {
    cookerId,
    type,
    online,
    mode: mapMode(stage ?? modeRaw, cooking),
    cooking,
    currentTemperatureC: current ? asNumber(current.celsius) : null,
    targetTemperatureC: setpoint ? asNumber(setpoint.celsius) : null,
    unit,
    timerSeconds: initial,
    timerRemainingSeconds: remaining,
    timerRunning: timerMode === "running",
    lowWater: empty,
    lowWaterWarning: warning,
    error,
    firmwareVersion: asString(system.firmwareVersion),
    sensorEnabled: asBoolean(water.enabled),
    updatedAt: asString(state.updatedTimestamp) ?? receivedAt.toISOString(),
    rawType: type,
  };
}

function remainingFromTimer(
  mode: string,
  initial: number | null,
  startedAt: string | null,
  now: Date,
): number | null {
  if (initial === null) {
    return null;
  }
  if (mode !== "running" || !startedAt) {
    return mode === "idle" ? initial : initial;
  }
  const started = Date.parse(startedAt);
  if (!Number.isFinite(started)) {
    return initial;
  }
  const elapsed = Math.max(0, Math.floor((now.getTime() - started) / 1000));
  return Math.max(0, initial - elapsed);
}

function mapMode(raw: string, cooking: boolean): CookerMode {
  const value = raw.toLowerCase();
  if (value.includes("preheat") || value === "entering") {
    return "preheating";
  }
  if (value.includes("warm")) {
    return "keeping_warm";
  }
  if (cooking || value.includes("cook") || value === "running") {
    return "cooking";
  }
  if (value === "idle" || value === "") {
    return "idle";
  }
  return "unknown";
}

export function processedCommandIds(payload: unknown): string[] {
  const root = asRecord(payload);
  const state = root ? asRecord(root.state) : null;
  const inner = state ? asRecord(state.state) : null;
  const ids = inner?.processedCommandIds;
  if (!Array.isArray(ids)) {
    return [];
  }
  return ids.filter((id): id is string => typeof id === "string");
}
