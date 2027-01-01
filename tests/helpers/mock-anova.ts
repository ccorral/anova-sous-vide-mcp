import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer, type WebSocket } from "ws";
import type { AddressInfo } from "node:net";

const FIXTURES = JSON.parse(
  readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "../fixtures/sample-messages.json"),
    "utf8",
  ),
) as Array<Record<string, unknown>>;

export interface MockDevice {
  cookerId: string;
  name: string;
  type: string;
  currentC: number;
  targetC: number;
  cooking: boolean;
  timerRunning: boolean;
  timerSeconds: number;
  unit: "C" | "F";
  online: boolean;
  lowWater: boolean;
  sensorEnabled: boolean;
}

export interface MockAnova {
  url: string;
  received: Array<Record<string, unknown>>;
  close: () => Promise<void>;
  setDevice: (patch: Partial<MockDevice>) => void;
  dropConnections: () => void;
}

export async function startMockAnova(options?: {
  device?: Partial<MockDevice>;
  reply?: "ok" | "silent" | "reject";
  delayMs?: number;
  exportReply?: "ok" | "error";
}): Promise<MockAnova> {
  const device: MockDevice = {
    cookerId: "EXAMPLE_COOKER_ID",
    name: "Anova Precision Cooker 3.0",
    type: "a7",
    currentC: 0.28,
    targetC: 54.47,
    cooking: false,
    timerRunning: false,
    timerSeconds: 0,
    unit: "F",
    online: true,
    lowWater: false,
    sensorEnabled: false,
    ...options?.device,
  };
  const received: Array<Record<string, unknown>> = [];
  const sockets = new Set<WebSocket>();
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });

  server.on("connection", (socket, request) => {
    sockets.add(socket);
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (!url.searchParams.get("token")?.startsWith("anova-")) {
      socket.close();
      return;
    }
    for (const message of connectMessages(device)) {
      socket.send(JSON.stringify(message));
    }

    socket.on("message", (raw) => {
      const message = JSON.parse(raw.toString()) as Record<string, unknown>;
      received.push(message);
      const command = message.command;
      const requestId = message.requestId;
      const payload = (message.payload ?? {}) as Record<string, unknown>;
      if (command === "CMD_APC_START") {
        device.cooking = true;
        device.timerRunning = true;
        device.sensorEnabled = true;
        device.targetC = Number(payload.targetTemperature);
        device.timerSeconds = Number(payload.timer);
      }
      if (command === "CMD_APC_STOP") {
        device.cooking = false;
        device.timerRunning = false;
        device.sensorEnabled = false;
      }
      if (command === "CMD_APC_SET_TEMPERATURE_UNIT") {
        device.unit = payload.unit === "F" ? "F" : "C";
      }
      const sendReply = () => {
        if (command !== "CMD_EXPORT_TELEMETRY") {
          socket.send(JSON.stringify(stateMessage(device)));
        }
        if (options?.reply === "silent") {
          return;
        }
        if (command === "CMD_EXPORT_TELEMETRY") {
          if (options?.exportReply === "error") {
            socket.send(
              JSON.stringify({
                command: "RESPONSE",
                requestId,
                payload: {
                  status: "error",
                  error: "Failed to execute CMD_EXPORT_TELEMETRY: Request failed with status code 500",
                },
              }),
            );
            return;
          }
          const nested = (payload.payload ?? {}) as Record<string, unknown>;
          socket.send(
            JSON.stringify({
              command: "RESPONSE",
              requestId,
              payload: {
                status: "ok",
                data: {
                  message: "Success! Check downloadUrls for results",
                  downloadUrls: ["https://example.test/telemetry.csv.gz"],
                  deviceId: nested.deviceId,
                  startTime: nested.startTime,
                  endTime: nested.endTime,
                },
              },
            }),
          );
          socket.send(
            JSON.stringify({
              command: "EVENT_EXPORT_READY",
              requestId,
              payload: {
                downloadUrls: ["https://example.test/telemetry.csv.gz"],
              },
            }),
          );
          return;
        }
        socket.send(
          JSON.stringify({
            command: "RESPONSE",
            requestId,
            payload: { status: options?.reply === "reject" ? "error" : "ok" },
          }),
        );
      };
      if (options?.delayMs) {
        setTimeout(sendReply, options.delayMs);
      } else {
        sendReply();
      }
    });
    socket.on("close", () => sockets.delete(socket));
  });

  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  const address = server.address() as AddressInfo;

  return {
    url: `ws://127.0.0.1:${address.port}`,
    received,
    setDevice(patch) {
      Object.assign(device, patch);
      for (const socket of sockets) {
        socket.send(JSON.stringify(stateMessage(device)));
      }
    },
    dropConnections() {
      for (const socket of sockets) {
        socket.close();
      }
    },
    async close() {
      for (const socket of sockets) {
        socket.close();
      }
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}

function connectMessages(device: MockDevice): Array<Record<string, unknown>> {
  return FIXTURES.map((message) => {
    if (message.command === "EVENT_APC_WIFI_LIST") {
      return {
        command: "EVENT_APC_WIFI_LIST",
        payload: [
          {
            cookerId: device.cookerId,
            type: device.type,
            pairedAt: "2026-12-30T19:13:08.846Z",
            name: device.name,
          },
        ],
      };
    }
    if (message.command === "EVENT_APC_STATE") {
      return stateMessage(device);
    }
    return message;
  });
}

function stateMessage(device: MockDevice) {
  const live = FIXTURES.find((message) => message.command === "EVENT_APC_STATE");
  const payload = structuredClone(live?.payload) as {
    cookerId: string;
    type: string;
    state: {
      updatedTimestamp: string;
      systemInfo: { deviceId: string; online: boolean; firmwareVersion: string; triacsFailed: boolean };
      state: { mode: string; temperatureUnit: string; processedCommandIds: string[] };
      nodes: {
        lowWater: { warning: boolean; empty: boolean };
        waterTemperatureSensor: {
          current: { celsius: number };
          setpoint: { celsius: number };
          enabled: boolean;
        };
        timer: { mode: string; initial: number; startedAtTimestamp?: string };
      };
    };
  };
  payload.cookerId = device.cookerId;
  payload.type = device.type;
  payload.state.updatedTimestamp = new Date().toISOString();
  payload.state.systemInfo.deviceId = device.cookerId;
  payload.state.systemInfo.online = device.online;
  payload.state.state.mode = device.cooking ? "cook" : "idle";
  payload.state.state.temperatureUnit = device.unit;
  payload.state.nodes.lowWater = { warning: device.lowWater, empty: device.lowWater };
  payload.state.nodes.waterTemperatureSensor = {
    current: { celsius: device.currentC },
    setpoint: { celsius: device.targetC },
    enabled: device.sensorEnabled || device.cooking,
  };
  const timerRunning = device.timerRunning;
  payload.state.nodes.timer = {
    mode: timerRunning ? "running" : "idle",
    initial: device.timerSeconds,
    ...(timerRunning ? { startedAtTimestamp: new Date(Date.now() - 5_000).toISOString() } : {}),
  };
  return { command: "EVENT_APC_STATE", payload };
}
