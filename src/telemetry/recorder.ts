import { writeFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { AnovaClient } from "../anova/client.js";
import type { CookerStatus } from "../anova/types.js";
import type { AppConfig } from "../config.js";
import { safeErrorMessage } from "../redact.js";
import { stopRequested } from "./recorder-control.js";
import { CookStore } from "./store.js";
import { nextTimerPhase, type TimerPhaseState } from "./timer-phase.js";

export interface RecorderOptions {
  cookId: string;
  cookerId: string;
  config: AppConfig;
  idleStopMs?: number;
}

export async function runRecorder(options: RecorderOptions): Promise<void> {
  const store = new CookStore(options.config.dataDir);
  const pidPath = join(store.cookDir(options.cookId), "recorder.pid");
  await writeFile(pidPath, `${process.pid}\n`, { mode: 0o600 });

  const idleStopMs = options.idleStopMs ?? 90_000;
  let lastCookingAt = Date.now();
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
    if (status.cooking) {
      sawCooking = true;
      loggedStop = false;
      lastCookingAt = Date.now();
    } else if (sawCooking && !loggedStop) {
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
      await store.appendEvent(options.cookId, {
        t: new Date().toISOString(),
        type: connectCount === 1 ? "recorder_connected" : "reconnect",
      });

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
          const silentFor = Date.now() - (lastSampleAt || lastCookingAt);
          if (silentFor > 45_000) {
            cleanup();
            resolve();
            return;
          }
          if (sawCooking && Date.now() - lastCookingAt > idleStopMs) {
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
      await store.appendEvent(options.cookId, {
        t: new Date().toISOString(),
        type: "recorder_error",
        detail: safeErrorMessage(error, options.config.token),
      });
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
