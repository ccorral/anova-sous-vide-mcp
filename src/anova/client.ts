import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import { safeErrorMessage } from "../redact.js";
import { parseCookerState, parseDeviceList, processedCommandIds } from "./parse-state.js";
import type {
  CommandResult,
  CookerStatus,
  DeviceInfo,
  SetUnitPayload,
  StartCookPayload,
  StopCookPayload,
} from "./types.js";

export interface AnovaClientOptions {
  token: string;
  wsUrl: string;
  commandTimeoutMs: number;
  discoveryTimeoutMs: number;
}

interface PendingCommand {
  resolve: (result: CommandResult) => void;
  timer: NodeJS.Timeout;
}

export class AnovaClient {
  private socket: WebSocket | null = null;
  private readonly devices = new Map<string, DeviceInfo>();
  private readonly statuses = new Map<string, CookerStatus>();
  private readonly pending = new Map<string, PendingCommand>();
  private readonly processedIds = new Set<string>();
  private readonly statusListeners = new Set<(status: CookerStatus) => void>();
  private connectPromise: Promise<void> | null = null;
  private closed = false;

  constructor(private readonly options: AnovaClientOptions) {}

  getDeviceList(): DeviceInfo[] {
    return [...this.devices.values()];
  }

  getStatusSnapshot(cookerId: string): CookerStatus | undefined {
    return this.statuses.get(cookerId);
  }

  onStatus(listener: (status: CookerStatus) => void): () => void {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  async connect(): Promise<void> {
    if (this.socket && this.socket.readyState === WebSocket.OPEN) {
      return;
    }
    if (this.connectPromise) {
      return this.connectPromise;
    }
    this.closed = false;
    this.connectPromise = this.openSocket();
    try {
      await this.connectPromise;
    } finally {
      this.connectPromise = null;
    }
  }

  async disconnect(): Promise<void> {
    this.closed = true;
    const socket = this.socket;
    this.socket = null;
    if (!socket) {
      return;
    }
    await new Promise<void>((resolve) => {
      socket.once("close", () => resolve());
      socket.close();
      setTimeout(resolve, 500);
    });
  }

  async waitForDiscovery(): Promise<DeviceInfo[]> {
    await this.connect();
    if (this.devices.size > 0) {
      return this.getDeviceList();
    }
    await this.waitUntil(
      () => this.devices.size > 0,
      this.options.discoveryTimeoutMs,
    );
    return this.getDeviceList();
  }

  async waitForStatus(cookerId: string, timeoutMs = this.options.discoveryTimeoutMs): Promise<CookerStatus> {
    await this.connect();
    const existing = this.statuses.get(cookerId);
    if (existing) {
      return existing;
    }
    await this.waitUntil(() => this.statuses.has(cookerId), timeoutMs);
    const status = this.statuses.get(cookerId);
    if (!status) {
      throw new Error(`No status received for cooker ${cookerId}.`);
    }
    return status;
  }

  async refreshStatus(cookerId: string, timeoutMs = this.options.discoveryTimeoutMs): Promise<CookerStatus> {
    this.statuses.delete(cookerId);
    await this.disconnect();
    await this.connect();
    return this.waitForStatus(cookerId, timeoutMs);
  }

  async startCook(payload: StartCookPayload, requestId = randomUUID()): Promise<CommandResult> {
    return this.sendCommand("CMD_APC_START", payload, requestId);
  }

  async stopCook(payload: StopCookPayload, requestId = randomUUID()): Promise<CommandResult> {
    return this.sendCommand("CMD_APC_STOP", payload, requestId);
  }

  async setUnit(payload: SetUnitPayload, requestId = randomUUID()): Promise<CommandResult> {
    return this.sendCommand("CMD_APC_SET_TEMPERATURE_UNIT", payload, requestId);
  }

  private async sendCommand(
    command: string,
    payload: object,
    requestId: string,
  ): Promise<CommandResult> {
    await this.connect();
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      return {
        outcome: "unknown",
        requestId,
        detail: "unknown, check status: websocket is not connected",
      };
    }

    const resultPromise = new Promise<CommandResult>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        if (this.processedIds.has(requestId)) {
          resolve({ outcome: "ok", requestId, status: "ok" });
          return;
        }
        resolve({
          outcome: "unknown",
          requestId,
          detail: "unknown, check status: timed out waiting for a matching RESPONSE",
        });
      }, this.options.commandTimeoutMs);
      this.pending.set(requestId, { resolve, timer });
    });

    try {
      socket.send(JSON.stringify({ command, requestId, payload }));
    } catch (error) {
      const pending = this.pending.get(requestId);
      if (pending) {
        clearTimeout(pending.timer);
        this.pending.delete(requestId);
      }
      return {
        outcome: "unknown",
        requestId,
        detail: `unknown, check status: ${safeErrorMessage(error, this.options.token)}`,
      };
    }

    return resultPromise;
  }

  private async openSocket(): Promise<void> {
    const url = new URL(this.options.wsUrl);
    url.searchParams.set("token", this.options.token);
    url.searchParams.set("supportedAccessories", "APC");

    await new Promise<void>((resolve, reject) => {
      const socket = new WebSocket(url);
      this.socket = socket;

      const onError = (error: Error) => {
        cleanup();
        reject(new Error(safeErrorMessage(error, this.options.token)));
      };
      const onOpen = () => {
        cleanup();
        resolve();
      };
      const cleanup = () => {
        socket.off("error", onError);
        socket.off("open", onOpen);
      };

      socket.on("error", onError);
      socket.on("open", onOpen);
      socket.on("message", (data) => this.onMessage(data.toString()));
      socket.on("close", () => {
        if (this.socket === socket) {
          this.socket = null;
        }
        for (const [requestId, pending] of this.pending) {
          clearTimeout(pending.timer);
          pending.resolve({
            outcome: "unknown",
            requestId,
            detail: "unknown, check status: websocket closed before a matching RESPONSE",
          });
        }
        this.pending.clear();
      });
    });
  }

  private onMessage(raw: string): void {
    let message: unknown;
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    if (!message || typeof message !== "object") {
      return;
    }
    const record = message as Record<string, unknown>;
    const command = typeof record.command === "string" ? record.command : "";

    if (command === "EVENT_USER_STATE") {
      return;
    }

    if (command === "EVENT_APC_WIFI_LIST") {
      for (const device of parseDeviceList(record.payload)) {
        this.devices.set(device.cookerId, device);
      }
      return;
    }

    if (command === "EVENT_APC_STATE") {
      const status = parseCookerState(record.payload);
      if (status) {
        this.statuses.set(status.cookerId, status);
        if (!this.devices.has(status.cookerId)) {
          this.devices.set(status.cookerId, {
            cookerId: status.cookerId,
            name: "Anova Precision Cooker",
            type: status.type,
          });
        }
        for (const listener of this.statusListeners) {
          listener(status);
        }
      }
      for (const id of processedCommandIds(record.payload)) {
        this.processedIds.add(id);
        const pending = this.pending.get(id);
        if (pending) {
          clearTimeout(pending.timer);
          this.pending.delete(id);
          pending.resolve({ outcome: "ok", requestId: id, status: "ok" });
        }
      }
      return;
    }

    if (command === "RESPONSE") {
      const requestId = typeof record.requestId === "string" ? record.requestId : "";
      const pending = this.pending.get(requestId);
      if (!pending) {
        return;
      }
      clearTimeout(pending.timer);
      this.pending.delete(requestId);
      const payload =
        record.payload && typeof record.payload === "object"
          ? (record.payload as Record<string, unknown>)
          : {};
      const status = typeof payload.status === "string" ? payload.status : "unknown";
      if (status === "ok") {
        pending.resolve({ outcome: "ok", requestId, status });
      } else {
        pending.resolve({
          outcome: "rejected",
          requestId,
          status,
          detail: `Command rejected with status ${status}`,
        });
      }
    }
  }

  private async waitUntil(predicate: () => boolean, timeoutMs: number): Promise<void> {
    const start = Date.now();
    while (!predicate()) {
      if (this.closed) {
        throw new Error("Connection closed while waiting for device data.");
      }
      if (Date.now() - start > timeoutMs) {
        throw new Error("Timed out waiting for device data from Anova.");
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
}
