import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CookStore } from "./store.js";

export interface ActiveRecorder {
  cookId: string;
  cookerId: string;
  pid: number;
}

export async function writeActiveRecorder(
  dataDir: string,
  record: ActiveRecorder,
): Promise<void> {
  const all = await readActiveRecorders(dataDir);
  all[record.cookerId] = record;
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  await writeFile(join(dataDir, "active-recorders.json"), `${JSON.stringify(all, null, 2)}\n`, {
    mode: 0o600,
  });
}

export async function readActiveRecorders(
  dataDir: string,
): Promise<Record<string, ActiveRecorder>> {
  try {
    return JSON.parse(await readFile(join(dataDir, "active-recorders.json"), "utf8")) as Record<
      string,
      ActiveRecorder
    >;
  } catch {
    return {};
  }
}

export async function markStopRequested(
  dataDir: string,
  cookId: string,
  reason?: string,
): Promise<void> {
  const store = new CookStore(dataDir);
  await store.appendEvent(cookId, {
    t: new Date().toISOString(),
    type: "stop_requested",
    detail: reason?.trim() || "stop_cook",
  });
  await writeFile(join(store.cookDir(cookId), "stop-requested"), `${reason ?? "stop_cook"}\n`, {
    mode: 0o600,
  });
}

export async function markFoodInRestart(dataDir: string, cookId: string): Promise<void> {
  const store = new CookStore(dataDir);
  await writeFile(join(store.cookDir(cookId), "food-in-restart"), "1\n", { mode: 0o600 });
}

export async function clearFoodInRestart(dataDir: string, cookId: string): Promise<void> {
  try {
    await writeFile(join(dataDir, "cooks", cookId, "food-in-restart"), "", { mode: 0o600 });
    const { unlink } = await import("node:fs/promises");
    await unlink(join(dataDir, "cooks", cookId, "food-in-restart"));
  } catch {
    // already cleared
  }
}

export async function foodInRestart(dataDir: string, cookId: string): Promise<boolean> {
  try {
    await readFile(join(dataDir, "cooks", cookId, "food-in-restart"), "utf8");
    return true;
  } catch {
    return false;
  }
}

export async function stopRequested(dataDir: string, cookId: string): Promise<boolean> {
  try {
    await readFile(join(dataDir, "cooks", cookId, "stop-requested"), "utf8");
    return true;
  } catch {
    const events = await new CookStore(dataDir).readEvents(cookId);
    return events.some(
      (event) => event.type === "stop_requested" || event.type === "requested_stop",
    );
  }
}

export async function stopRecorderForCooker(
  dataDir: string,
  cookerId: string,
  reason = "superseded",
): Promise<string | null> {
  const active = (await readActiveRecorders(dataDir))[cookerId];
  const store = new CookStore(dataDir);
  const cookId = active?.cookId ?? (await latestCookIdForCooker(store, cookerId));
  if (!cookId) {
    return null;
  }
  await markStopRequested(dataDir, cookId, reason);
  const pid = active?.pid ?? (await recorderPid(dataDir, cookId));
  if (pid) {
    killPid(pid);
  }
  const remaining = await readActiveRecorders(dataDir);
  delete remaining[cookerId];
  await writeFile(join(dataDir, "active-recorders.json"), `${JSON.stringify(remaining, null, 2)}\n`, {
    mode: 0o600,
  });
  return cookId;
}

async function latestCookIdForCooker(store: CookStore, cookerId: string): Promise<string | null> {
  const ids = await store.listCookIds();
  for (const id of [...ids].reverse()) {
    try {
      const meta = await store.readMeta(id);
      if (meta.cookerId === cookerId && !meta.endedAt) {
        return id;
      }
    } catch {
      // skip incomplete cook dirs
    }
  }
  return null;
}

function killPid(pid: number): void {
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    // already exited
  }
}

export function pidIsRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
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
