import { writeFile, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { AnovaClient } from "../anova/client.js";
import type { CookerStatus } from "../anova/types.js";
import type { AppConfig } from "../config.js";
import { safeErrorMessage } from "../redact.js";
import { CookStore } from "./store.js";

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
  let stopped = false;
  let lastSampleAt = 0;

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
    await store.appendSample(options.cookId, store.sampleFromStatus(status));
    if (status.cooking) {
      sawCooking = true;
      loggedStop = false;
      lastCookingAt = Date.now();
    } else if (sawCooking && !loggedStop) {
      loggedStop = true;
      await store.appendEvent(options.cookId, {
        t: new Date().toISOString(),
        type: "unexpected_stop",
        detail: status.mode,
      });
    }
    if (status.lowWater) {
      await store.appendEvent(options.cookId, {
        t: new Date().toISOString(),
        type: "low_water",
      });
    }
  };

  while (!stopped) {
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
      await store.appendEvent(options.cookId, {
        t: new Date().toISOString(),
        type: "reconnect",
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

export async function recorderPid(dataDir: string, cookId: string): Promise<number | null> {
  try {
    const raw = await readFile(join(dataDir, "cooks", cookId, "recorder.pid"), "utf8");
    const pid = Number.parseInt(raw.trim(), 10);
    return Number.isFinite(pid) ? pid : null;
  } catch {
    return null;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
