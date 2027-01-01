import type { TemperatureUnit } from "../temperature.js";

export const APC_DEVICE_TYPES = ["a3", "a4", "a5", "a6", "a7", "a8", "pro"] as const;
export type ApcDeviceType = (typeof APC_DEVICE_TYPES)[number];

export interface DeviceInfo {
  cookerId: string;
  name: string;
  type: string;
  pairedAt?: string;
}

export type CookerMode =
  | "idle"
  | "cooking"
  | "preheating"
  | "keeping_warm"
  | "unknown";

export interface CookerStatus {
  cookerId: string;
  type: string;
  online: boolean;
  mode: CookerMode;
  cooking: boolean;
  currentTemperatureC: number | null;
  targetTemperatureC: number | null;
  unit: TemperatureUnit;
  timerSeconds: number | null;
  timerRemainingSeconds: number | null;
  timerRunning: boolean;
  lowWater: boolean;
  lowWaterWarning: boolean;
  error: string | null;
  firmwareVersion: string | null;
  sensorEnabled: boolean | null;
  updatedAt: string;
  rawType: string;
}

/** Live Precision Cooker 3.0 (`a7`) state nested under EVENT_APC_STATE.payload.state. */
export interface A7StatePayload {
  version?: number;
  updatedTimestamp?: string;
  systemInfo?: {
    deviceId?: string;
    online?: boolean;
    firmwareVersion?: string;
    releaseTrack?: string;
    firmwareUpdatedTimestamp?: string;
    lastConnectedTimestamp?: string;
    lastDisconnectedTimestamp?: string;
    hardwareVersion?: string;
    triacsFailed?: boolean;
  };
  state?: {
    mode?: string;
    temperatureUnit?: string;
    processedCommandIds?: string[];
    resumeAfterPowerInterruption?: boolean;
  };
  nodes?: {
    lowWater?: { warning?: boolean; empty?: boolean };
    waterTemperatureSensor?: {
      current?: { celsius?: number };
      setpoint?: { celsius?: number };
      enabled?: boolean;
    };
    timer?: {
      mode?: string;
      initial?: number;
      startedAtTimestamp?: string;
    };
  };
  cook?: {
    activeStageMode?: string;
    cookId?: string;
  };
  metadata?: Record<string, unknown>;
}

export interface CommandSuccess {
  outcome: "ok";
  requestId: string;
  status: string;
}

export interface CommandRejected {
  outcome: "rejected";
  requestId: string;
  status: string;
  detail: string;
}

export interface CommandUnknown {
  outcome: "unknown";
  requestId: string;
  detail: string;
}

export type CommandResult = CommandSuccess | CommandRejected | CommandUnknown;

export interface StartCookPayload {
  cookerId: string;
  type: string;
  targetTemperature: number;
  unit: TemperatureUnit;
  timer: number;
}

export interface StopCookPayload {
  cookerId: string;
  type: string;
}

export interface SetUnitPayload {
  cookerId: string;
  type: string;
  unit: TemperatureUnit;
}

export interface ExportTelemetryPayload {
  deviceId: string;
  startTime: string;
  endTime: string;
}

export interface ExportTelemetryResult {
  outcome: "ok" | "rejected" | "unknown";
  requestId: string;
  status?: string;
  detail?: string;
  downloadUrls?: string[];
  deviceId?: string;
  startTime?: string;
  endTime?: string;
}
