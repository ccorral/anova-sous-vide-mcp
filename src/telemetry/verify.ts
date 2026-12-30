import {
  DANGER_ZONE_MAX_C,
  DANGER_ZONE_MIN_C,
} from "../temperature.js";
import { scoredEvents } from "./markers.js";
import type { CookEvent, CookMeta, CookSample } from "./store.js";
import {
  checkPasteurization,
  type FoodKind,
  type PasteurizationCheck,
} from "./pasteurization.js";

export type Verdict = "pass" | "warn" | "fail";

export interface DataGap {
  start: string;
  end: string;
  gapSeconds: number;
}

export interface VerifyCookResult {
  cookId: string;
  verdict: Verdict;
  reasons: string[];
  timeToTargetSeconds: number | null;
  maxDeviationC: number | null;
  maxOvershootC: number | null;
  maxUndershootC: number | null;
  dangerZoneMinutesAfterFoodIn: number;
  dataGaps: DataGap[];
  unexpectedStops: CookEvent[];
  restarts: CookEvent[];
  sampleCount: number;
  holdMinutesAtTarget: number;
  pasteurization: PasteurizationCheck | null;
  chart: {
    x: "t";
    y: ["currentC", "targetC"];
    points: Array<{ t: string; currentC: number | null; targetC: number | null }>;
  };
}

const TARGET_TOLERANCE_C = 0.6;
const GAP_WARN_SECONDS = 90;
const GAP_FAIL_SECONDS = 10 * 60;

export function verifyCook(options: {
  meta: CookMeta;
  samples: CookSample[];
  events: CookEvent[];
  food?: FoodKind;
  thicknessMm?: number;
}): VerifyCookResult {
  const { meta, samples } = options;
  const events = scoredEvents(meta, samples, options.events);
  const reasons: string[] = [];
  const targetC = meta.targetTemperatureC;

  const timeToTargetSeconds = timeToTarget(samples, targetC);
  const reachedAt = timeToTargetSeconds === null ? null : samples.find((sample) => isAtTarget(sample, targetC))?.t ?? null;
  const afterTarget = reachedAt
    ? samples.filter((sample) => sample.t >= reachedAt)
    : [];
  const maxDeviationC = maxDeviation(afterTarget, targetC);
  const maxOvershootC = maxOvershoot(afterTarget, targetC);
  const maxUndershootC = maxUndershoot(afterTarget, targetC);
  const dangerZoneMinutesAfterFoodIn = dangerZoneMinutes(samples);
  const dataGaps = findGaps(samples);
  const unexpectedStops = events.filter((event) => event.type === "unexpected_stop");
  const restarts = events.filter((event) => event.type === "restart" || event.type === "reconnect");
  const holdMinutesAtTarget = holdMinutes(samples, targetC);

  if (samples.length === 0) {
    reasons.push("No temperature samples were recorded for this cook.");
  }
  if (timeToTargetSeconds === null) {
    reasons.push("The bath never reached the target temperature in the recorded samples.");
  }
  if (maxOvershootC !== null && maxOvershootC > TARGET_TOLERANCE_C) {
    reasons.push(`After reaching target, water overshot by ${maxOvershootC.toFixed(2)}°C.`);
  }
  if (maxUndershootC !== null && maxUndershootC > TARGET_TOLERANCE_C) {
    reasons.push(`After reaching target, water undershot by ${maxUndershootC.toFixed(2)}°C.`);
  }
  if (dangerZoneMinutesAfterFoodIn > 0) {
    reasons.push(
      `Bath spent ${dangerZoneMinutesAfterFoodIn.toFixed(2)} minutes in the 40–130°F danger zone after the cook started.`,
    );
  }
  const worstGap = dataGaps.reduce((max, gap) => Math.max(max, gap.gapSeconds), 0);
  if (worstGap >= GAP_FAIL_SECONDS) {
    reasons.push(`Telemetry gap of ${worstGap}s; cook history is incomplete.`);
  } else if (worstGap >= GAP_WARN_SECONDS) {
    reasons.push(`Telemetry gap of ${worstGap}s.`);
  }
  if (unexpectedStops.length > 0) {
    reasons.push(`Cook stopped unexpectedly ${unexpectedStops.length} time(s).`);
  }
  if (samples.some((sample) => sample.lowWater || sample.error === "low_water")) {
    reasons.push("Low-water condition appeared in the cook log.");
  }

  let pasteurization: PasteurizationCheck | null = null;
  if (options.food && options.thicknessMm) {
    pasteurization = checkPasteurization({
      food: options.food,
      thicknessMm: options.thicknessMm,
      bathC: targetC,
      heldMinutes: holdMinutesAtTarget,
    });
    if (pasteurization.pasteurized === false) {
      reasons.push(pasteurization.note);
    } else if (pasteurization.pasteurized === null) {
      reasons.push(pasteurization.note);
    }
  }

  const verdict = scoreVerdict({
    samples: samples.length,
    timeToTargetSeconds,
    maxDeviationC,
    dangerZoneMinutesAfterFoodIn,
    worstGap,
    unexpectedStops: unexpectedStops.length,
    lowWater: samples.some((sample) => sample.lowWater),
    pasteurization,
  });

  if (verdict === "pass" && reasons.length === 0) {
    reasons.push("Cook reached target, stayed in range, and telemetry is continuous.");
  }

  return {
    cookId: meta.cookId,
    verdict,
    reasons,
    timeToTargetSeconds,
    maxDeviationC,
    maxOvershootC,
    maxUndershootC,
    dangerZoneMinutesAfterFoodIn,
    dataGaps,
    unexpectedStops,
    restarts,
    sampleCount: samples.length,
    holdMinutesAtTarget,
    pasteurization,
    chart: {
      x: "t",
      y: ["currentC", "targetC"],
      points: samples.map((sample) => ({
        t: sample.t,
        currentC: sample.currentC,
        targetC: sample.targetC,
      })),
    },
  };
}

function isAtTarget(sample: CookSample, targetC: number): boolean {
  return sample.currentC !== null && sample.currentC + TARGET_TOLERANCE_C >= targetC;
}

function timeToTarget(samples: CookSample[], targetC: number): number | null {
  const first = samples[0];
  const hit = samples.find((sample) => isAtTarget(sample, targetC));
  if (!first || !hit) {
    return null;
  }
  return Math.max(0, Math.round((Date.parse(hit.t) - Date.parse(first.t)) / 1000));
}

function maxDeviation(samples: CookSample[], targetC: number): number | null {
  let max: number | null = null;
  for (const sample of samples) {
    if (sample.currentC === null) continue;
    const deviation = Math.abs(sample.currentC - targetC);
    max = max === null ? deviation : Math.max(max, deviation);
  }
  return max;
}

function maxOvershoot(samples: CookSample[], targetC: number): number | null {
  let max: number | null = null;
  for (const sample of samples) {
    if (sample.currentC === null) continue;
    const overshoot = sample.currentC - targetC;
    if (overshoot > 0) {
      max = max === null ? overshoot : Math.max(max, overshoot);
    }
  }
  return max;
}

function maxUndershoot(samples: CookSample[], targetC: number): number | null {
  let max: number | null = null;
  for (const sample of samples) {
    if (sample.currentC === null) continue;
    const undershoot = targetC - sample.currentC;
    if (undershoot > 0) {
      max = max === null ? undershoot : Math.max(max, undershoot);
    }
  }
  return max;
}

function dangerZoneMinutes(samples: CookSample[]): number {
  let ms = 0;
  for (let i = 1; i < samples.length; i += 1) {
    const prev = samples[i - 1];
    const current = samples[i];
    if (!prev || !current || prev.currentC === null) continue;
    if (prev.currentC >= DANGER_ZONE_MIN_C && prev.currentC < DANGER_ZONE_MAX_C) {
      ms += Math.max(0, Date.parse(current.t) - Date.parse(prev.t));
    }
  }
  return ms / 60_000;
}

function holdMinutes(samples: CookSample[], targetC: number): number {
  let ms = 0;
  for (let i = 1; i < samples.length; i += 1) {
    const prev = samples[i - 1];
    const current = samples[i];
    if (!prev || !current || !isAtTarget(prev, targetC)) continue;
    ms += Math.max(0, Date.parse(current.t) - Date.parse(prev.t));
  }
  return ms / 60_000;
}

function findGaps(samples: CookSample[]): DataGap[] {
  const gaps: DataGap[] = [];
  for (let i = 1; i < samples.length; i += 1) {
    const prev = samples[i - 1];
    const current = samples[i];
    if (!prev || !current) continue;
    const gapSeconds = Math.round((Date.parse(current.t) - Date.parse(prev.t)) / 1000);
    if (gapSeconds >= GAP_WARN_SECONDS) {
      gaps.push({ start: prev.t, end: current.t, gapSeconds });
    }
  }
  return gaps;
}

function scoreVerdict(input: {
  samples: number;
  timeToTargetSeconds: number | null;
  maxDeviationC: number | null;
  dangerZoneMinutesAfterFoodIn: number;
  worstGap: number;
  unexpectedStops: number;
  lowWater: boolean;
  pasteurization: PasteurizationCheck | null;
}): Verdict {
  if (
    input.samples === 0 ||
    input.timeToTargetSeconds === null ||
    input.unexpectedStops > 0 ||
    input.lowWater ||
    input.worstGap >= GAP_FAIL_SECONDS ||
    (input.maxDeviationC !== null && input.maxDeviationC > 2.5) ||
    input.pasteurization?.pasteurized === false
  ) {
    return "fail";
  }
  if (
    input.worstGap >= GAP_WARN_SECONDS ||
    (input.maxDeviationC !== null && input.maxDeviationC > TARGET_TOLERANCE_C) ||
    input.dangerZoneMinutesAfterFoodIn > 60 ||
    input.pasteurization?.pasteurized === null
  ) {
    return "warn";
  }
  return "pass";
}
