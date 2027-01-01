import { appendFile, writeFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { AnovaClient } from "../anova/client.js";
import type { CookerStatus } from "../anova/types.js";
import type { AppConfig } from "../config.js";
import { safeErrorMessage } from "../redact.js";
import { foodInRestart, stopRequested } from "./recorder-control.js";
import { CookStore } from "./store.js";
import { nextTimerPhase, type TimerPhaseState } from "./timer-phase.js";

export function cookerIsActive(status: CookerStatus): boolean {
  if (!status.cooking && status.mode === "idle") {
    return false;
  }
  return (
    status.cooking ||
    status.timerRunning ||
    status.mode === "cooking" ||
    status.mode === "preheating" ||
    status.mode === "keeping_warm"
  );
}

export interface RecorderOptions {
  cookId: string;
  cookerId: string;
  config: AppConfig;
  idleStopMs?: number;
}

export async function runRecorder(options: RecorderOptions): Promise<void> {
  const store = new CookStore(options.config.dataDir);
  const pidPath = join(store.cookDir(options.cookId), "recorder.pid");
  const logPath = join(store.cookDir(options.cookId), "recorder.log");
  await writeFile(pidPath, `${process.pid}\n`, { mode: 0o600 });

  const logLine = async (message: string) => {
    const line = `${new Date().toISOString()} ${message}\n`;
    try {
      await appendFile(logPath, line, { mode: 0o600 });
    } catch {
      // Logging must not stop the recorder.
    }
  };

  const idleStopMs = options.idleStopMs ?? 90_000;
  let lastCookingAt = Date.now();
  let idleSince: number | null = null;
  let sawCooking = false;
  let loggedStop = false;
  let loggedTimerDone = false;
  let loggedTimerStarted = false;
  let loggedTargetReached = false;
  let targetC: number | null = null;
  try {
    targetC = (await store.readMeta(options.cookId)).targetTemperatureC;
  } catch {
    targetC = null;
  }
  let stopped = false;
  let lastSampleAt = 0;
  let connectCount = 0;
  let timerPhase: TimerPhaseState = {
    sawTimerRunning: false,
    timerDone: false,
    phase: "idle",
  };

  const shutdown = async (reason: string) => {
    if (stopped) return;
    stopped = true;
    await store.appendEvent(options.cookId, {
      t: new Date().toISOString(),
      type: "recorder_stopped",
      detail: reason,
    });
    await store.updateMeta(options.cookId, { endedAt: new Date().toISOString() });
    await logLine(`recorder_stopped ${reason}`);
    try {
      await unlink(pidPath);
    } catch {
      // pid file already gone
    }
  };

  process.on("SIGTERM", () => {
    void shutdown("sigterm");
  });
  process.on("SIGINT", () => {
    void shutdown("sigint");
  });

  await store.appendEvent(options.cookId, {
    t: new Date().toISOString(),
    type: "recorder_started",
  });

  const handleStatus = async (status: CookerStatus) => {
    if (stopped || status.cookerId !== options.cookerId) {
      return;
    }
    lastSampleAt = Date.now();
    timerPhase = nextTimerPhase(timerPhase, status);
    await store.appendSample(options.cookId, store.sampleFromStatus(status));
    if (status.timerRunning && !loggedTimerStarted) {
      loggedTimerStarted = true;
      await store.appendEvent(options.cookId, {
        t: new Date().toISOString(),
        type: "timer_started",
      });
    }
    if (timerPhase.timerDone && !loggedTimerDone) {
      loggedTimerDone = true;
      await store.appendEvent(options.cookId, {
        t: new Date().toISOString(),
        type: "timer_done",
        detail: "holding_after_timer",
      });
    }
    const goal = targetC ?? status.targetTemperatureC;
    if (
      !loggedTargetReached &&
      goal !== null &&
      status.currentTemperatureC !== null &&
      status.currentTemperatureC + 0.6 >= goal
    ) {
      loggedTargetReached = true;
      await store.appendEvent(options.cookId, {
        t: new Date().toISOString(),
        type: "target_reached",
        detail: `${status.currentTemperatureC.toFixed(2)}C`,
      });
    }
    if (cookerIsActive(status)) {
      sawCooking = true;
      loggedStop = false;
      idleSince = null;
      lastCookingAt = Date.now();
    } else if (sawCooking) {
      const restarting = await foodInRestart(options.config.dataDir, options.cookId);
      if (restarting) {
        idleSince = null;
        loggedStop = false;
      } else {
        idleSince ??= Date.now();
        if (!loggedStop) {
          loggedStop = true;
          const requested = await stopRequested(options.config.dataDir, options.cookId);
          if (!requested) {
            await store.appendEvent(options.cookId, {
              t: new Date().toISOString(),
              type: "unexpected_stop",
              detail: status.mode,
            });
          }
        }
      }
    }
    if (status.lowWater) {
      await store.appendEvent(options.cookId, {
        t: new Date().toISOString(),
        type: "low_water",
      });
    }
  };

  while (!stopped) {
    if (await stopRequested(options.config.dataDir, options.cookId)) {
      await shutdown("requested_stop");
      return;
    }

    const client = new AnovaClient({
      token: options.config.token,
      wsUrl: options.config.wsUrl,
      commandTimeoutMs: options.config.commandTimeoutMs,
      discoveryTimeoutMs: options.config.discoveryTimeoutMs,
    });

    try {
      const unsubscribe = client.onStatus((status) => {
        void handleStatus(status);
      });

      await client.connect();
      connectCount += 1;
      lastSampleAt = Date.now();
      await store.appendEvent(options.cookId, {
        t: new Date().toISOString(),
        type: connectCount === 1 ? "recorder_connected" : "reconnect",
      });
      await logLine(connectCount === 1 ? "recorder_connected" : "reconnect");

      try {
        await handleStatus(await client.waitForStatus(options.cookerId, 10_000));
      } catch {
        // The watch loop below will reconnect if no status arrives.
      }

      await new Promise<void>((resolve) => {
        const watch = setInterval(() => {
          if (stopped) {
            cleanup();
            resolve();
            return;
          }
          void stopRequested(options.config.dataDir, options.cookId).then((requested) => {
            if (requested && !stopped) {
              void shutdown("requested_stop").finally(() => {
                cleanup();
                resolve();
              });
            }
          });
          if (!client.isOpen()) {
            cleanup();
            resolve();
            return;
          }
          const silentFor = Date.now() - (lastSampleAt || lastCookingAt);
          if (silentFor > 45_000) {
            cleanup();
            resolve();
            return;
          }
          if (idleSince !== null && Date.now() - idleSince > idleStopMs) {
            void store
              .appendEvent(options.cookId, {
                t: new Date().toISOString(),
                type: "cook_finished",
              })
              .then(() => shutdown("cook_finished"))
              .finally(() => {
                cleanup();
                resolve();
              });
          } else if (!sawCooking && Date.now() - lastCookingAt > 5 * 60_000) {
            void shutdown("never_started_cooking").finally(() => {
              cleanup();
              resolve();
            });
          }
        }, 250);

        const cleanup = () => {
          clearInterval(watch);
          unsubscribe();
        };
      });
    } catch (error) {
      const detail = safeErrorMessage(error, options.config.token);
      await store.appendEvent(options.cookId, {
        t: new Date().toISOString(),
        type: "recorder_error",
        detail,
      });
      await logLine(`recorder_error ${detail}`);
      await sleep(3_000);
    } finally {
      await client.disconnect();
    }

    if (!stopped) {
      await sleep(1_000);
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
