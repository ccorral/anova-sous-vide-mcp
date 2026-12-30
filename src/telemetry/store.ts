import { mkdir, readFile, readdir, writeFile, appendFile } from "node:fs/promises";
import { join } from "node:path";
import type { CookerStatus } from "../anova/types.js";

export interface CookMeta {
  cookId: string;
  cookerId: string;
  deviceType: string;
  targetTemperatureC: number;
  unit: "C" | "F";
  timerSeconds: number;
  startedAt: string;
  endedAt?: string;
  requestId: string;
  forced: boolean;
  reason?: string;
}

export interface CookSample {
  t: string;
  currentC: number | null;
  targetC: number | null;
  timerRemainingSeconds: number | null;
  /** Absent on cooks recorded before timerRunning was stored on each sample. */
  timerRunning?: boolean;
  mode: string;
  cooking: boolean;
  lowWater: boolean;
  error: string | null;
}

export interface CookEvent {
  t: string;
  type: string;
  detail?: string;
}

export class CookStore {
  constructor(private readonly dataDir: string) {}

  cooksDir(): string {
    return join(this.dataDir, "cooks");
  }

  cookDir(cookId: string): string {
    return join(this.cooksDir(), cookId);
  }

  async createCook(meta: CookMeta): Promise<void> {
    await mkdir(this.cookDir(meta.cookId), { recursive: true, mode: 0o700 });
    await writeFile(join(this.cookDir(meta.cookId), "meta.json"), `${JSON.stringify(meta, null, 2)}\n`, {
      mode: 0o600,
    });
    await this.appendEvent(meta.cookId, {
      t: meta.startedAt,
      type: "cook_started",
      detail: `target ${meta.targetTemperatureC}C for ${meta.timerSeconds}s`,
    });
    await writeFile(join(this.dataDir, "latest-cook"), `${meta.cookId}\n`, { mode: 0o600 });
  }

  async readMeta(cookId: string): Promise<CookMeta> {
    const raw = await readFile(join(this.cookDir(cookId), "meta.json"), "utf8");
    return JSON.parse(raw) as CookMeta;
  }

  async updateMeta(cookId: string, patch: Partial<CookMeta>): Promise<CookMeta> {
    const meta = { ...(await this.readMeta(cookId)), ...patch };
    await writeFile(join(this.cookDir(cookId), "meta.json"), `${JSON.stringify(meta, null, 2)}\n`, {
      mode: 0o600,
    });
    return meta;
  }

  async appendSample(cookId: string, sample: CookSample): Promise<void> {
    await mkdir(this.cookDir(cookId), { recursive: true, mode: 0o700 });
    await appendFile(join(this.cookDir(cookId), "samples.jsonl"), `${JSON.stringify(sample)}\n`, {
      mode: 0o600,
    });
  }

  async appendEvent(cookId: string, event: CookEvent): Promise<void> {
    await mkdir(this.cookDir(cookId), { recursive: true, mode: 0o700 });
    await appendFile(join(this.cookDir(cookId), "events.jsonl"), `${JSON.stringify(event)}\n`, {
      mode: 0o600,
    });
  }

  async readSamples(cookId: string): Promise<CookSample[]> {
    return readJsonl<CookSample>(join(this.cookDir(cookId), "samples.jsonl"));
  }

  async readEvents(cookId: string): Promise<CookEvent[]> {
    return readJsonl<CookEvent>(join(this.cookDir(cookId), "events.jsonl"));
  }

  async latestCookId(): Promise<string | null> {
    try {
      const raw = await readFile(join(this.dataDir, "latest-cook"), "utf8");
      const id = raw.trim();
      return id || null;
    } catch {
      const ids = await this.listCookIds();
      return ids.at(-1) ?? null;
    }
  }

  async listCookIds(): Promise<string[]> {
    try {
      const entries = await readdir(this.cooksDir(), { withFileTypes: true });
      return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
    } catch {
      return [];
    }
  }

  sampleFromStatus(status: CookerStatus, at = new Date()): CookSample {
    return {
      t: at.toISOString(),
      currentC: status.currentTemperatureC,
      targetC: status.targetTemperatureC,
      timerRemainingSeconds: status.timerRemainingSeconds,
      timerRunning: status.timerRunning,
      mode: status.mode,
      cooking: status.cooking,
      lowWater: status.lowWater,
      error: status.error,
    };
  }
}

async function readJsonl<T>(path: string): Promise<T[]> {
  try {
    const raw = await readFile(path, "utf8");
    return raw
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => JSON.parse(line) as T);
  } catch {
    return [];
  }
}

export function downsampleSamples(samples: CookSample[], maxPoints: number): CookSample[] {
  if (maxPoints <= 0 || samples.length <= maxPoints) {
    return samples;
  }
  if (maxPoints === 1) {
    return samples[0] ? [samples[0]] : [];
  }
  const result: CookSample[] = [];
  const lastIndex = samples.length - 1;
  for (let i = 0; i < maxPoints; i += 1) {
    const index = Math.round((i * lastIndex) / (maxPoints - 1));
    const sample = samples[index];
    if (sample && result.at(-1) !== sample) {
      result.push(sample);
    }
  }
  return result;
}
