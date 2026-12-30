import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { CookerStatus } from "../anova/types.js";

export type CookPhase =
  | "idle"
  | "heating"
  | "cooking_timer"
  | "holding_after_timer"
  | "unknown";

export interface TimerPhaseState {
  sawTimerRunning: boolean;
  timerDone: boolean;
  phase: CookPhase;
}

export interface StatusWithPhase extends CookerStatus {
  timerDone: boolean;
  phase: CookPhase;
}

const EMPTY: TimerPhaseState = {
  sawTimerRunning: false,
  timerDone: false,
  phase: "idle",
};

/**
 * Precision Cooker 3.0 keeps holding temperature after the timer ends:
 * cooking stays true, remaining hits 0, then remaining resets to the full
 * timer with timerRunning false. A single snapshot cannot tell preheat
 * (timer never started) from that post-timer hold, so completion is the
 * transition after the timer has been seen running.
 */
export function nextTimerPhase(
  previous: TimerPhaseState,
  status: CookerStatus,
): TimerPhaseState {
  if (!status.cooking) {
    return { sawTimerRunning: false, timerDone: false, phase: "idle" };
  }

  const remaining = status.timerRemainingSeconds;
  if (status.timerRunning) {
    return {
      sawTimerRunning: true,
      timerDone: remaining === 0,
      phase: remaining === 0 ? "holding_after_timer" : "cooking_timer",
    };
  }

  if (previous.sawTimerRunning || previous.timerDone) {
    return {
      sawTimerRunning: true,
      timerDone: true,
      phase: "holding_after_timer",
    };
  }

  return {
    sawTimerRunning: false,
    timerDone: false,
    phase: status.mode === "preheating" ? "heating" : "heating",
  };
}

export class TimerPhaseStore {
  constructor(private readonly dataDir: string) {}

  private filePath(): string {
    return join(this.dataDir, "timer-phase.json");
  }

  async read(cookerId: string): Promise<TimerPhaseState> {
    const all = await this.readAll();
    return all[cookerId] ?? { ...EMPTY };
  }

  async observe(status: CookerStatus): Promise<StatusWithPhase> {
    const previous = await this.read(status.cookerId);
    const next = nextTimerPhase(previous, status);
    const all = await this.readAll();
    all[status.cookerId] = next;
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    await writeFile(this.filePath(), `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 });
    return { ...status, timerDone: next.timerDone, phase: next.phase };
  }

  private async readAll(): Promise<Record<string, TimerPhaseState>> {
    try {
      return JSON.parse(await readFile(this.filePath(), "utf8")) as Record<
        string,
        TimerPhaseState
      >;
    } catch {
      return {};
    }
  }
}
