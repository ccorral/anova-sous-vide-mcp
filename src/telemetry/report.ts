import { fromCelsius, roundTemp, type TemperatureUnit } from "../temperature.js";
import type { CookEvent, CookMeta, CookSample } from "./store.js";
import { verifyCook, type VerifyCookResult } from "./verify.js";
import type { FoodKind } from "./pasteurization.js";

const MARKER_TYPES = [
  "target_reached",
  "timer_started",
  "timer_done",
  "stop_requested",
  "requested_stop",
  "unexpected_stop",
] as const;

const MAX_CHART_POINTS = 60;
const TARGET_TOLERANCE_C = 0.6;

export interface DualTemp {
  c: number | null;
  f: number | null;
}

export interface CookReport {
  cookId: string;
  unit: TemperatureUnit;
  verdict: VerifyCookResult["verdict"];
  reasons: string[];
  stats: {
    startTemp: DualTemp;
    target: DualTemp;
    peak: DualTemp;
    overshoot: DualTemp;
    timeToTargetSeconds: number | null;
    holdMinutesAtTarget: number;
    totalDurationSeconds: number | null;
  };
  events: Array<{ t: string; type: string; detail?: string }>;
  chart: {
    unit: TemperatureUnit;
    x: "t";
    y: ["current", "target"];
    points: Array<{ t: string; current: number | null; target: number | null }>;
  };
}

export function buildCookReport(options: {
  meta: CookMeta;
  samples: CookSample[];
  events: CookEvent[];
  food?: FoodKind;
  thicknessMm?: number;
}): CookReport {
  const verified = verifyCook(options);
  const unit = options.meta.unit;
  const markers = markerEvents(options.meta, options.samples, options.events);
  const peakC = peakTemperature(options.samples);
  const startC = options.samples.find((sample) => sample.currentC !== null)?.currentC ?? null;
  const overshootC = verified.maxOvershootC;
  const first = options.samples[0];
  const last = options.samples.at(-1);
  const duration =
    first && last
      ? Math.max(0, Math.round((Date.parse(last.t) - Date.parse(first.t)) / 1000))
      : null;

  return {
    cookId: options.meta.cookId,
    unit,
    verdict: verified.verdict,
    reasons: verified.reasons,
    stats: {
      startTemp: dual(startC),
      target: dual(options.meta.targetTemperatureC),
      peak: dual(peakC),
      overshoot: dual(overshootC),
      timeToTargetSeconds: verified.timeToTargetSeconds,
      holdMinutesAtTarget: roundTemp(verified.holdMinutesAtTarget, 2),
      totalDurationSeconds: duration,
    },
    events: markers,
    chart: {
      unit,
      x: "t",
      y: ["current", "target"],
      points: downsampleForChart(options.samples, markers, MAX_CHART_POINTS).map((sample) => ({
        t: sample.t,
        current: sample.currentC === null ? null : roundTemp(fromCelsius(sample.currentC, unit), 2),
        target: sample.targetC === null ? null : roundTemp(fromCelsius(sample.targetC, unit), 2),
      })),
    },
  };
}

function dual(celsius: number | null): DualTemp {
  if (celsius === null) {
    return { c: null, f: null };
  }
  return {
    c: roundTemp(celsius, 2),
    f: roundTemp(fromCelsius(celsius, "F"), 2),
  };
}

function peakTemperature(samples: CookSample[]): number | null {
  let peak: number | null = null;
  for (const sample of samples) {
    if (sample.currentC === null) continue;
    peak = peak === null ? sample.currentC : Math.max(peak, sample.currentC);
  }
  return peak;
}

function markerEvents(
  meta: CookMeta,
  samples: CookSample[],
  events: CookEvent[],
): Array<{ t: string; type: string; detail?: string }> {
  const recorded = events
    .filter((event) => (MARKER_TYPES as readonly string[]).includes(event.type))
    .map((event) => ({
      t: event.t,
      type: event.type === "requested_stop" ? "stop_requested" : event.type,
      ...(event.detail ? { detail: event.detail } : {}),
    }));

  const have = new Set(recorded.map((event) => event.type));
  const derived: Array<{ t: string; type: string; detail?: string }> = [];

  if (!have.has("target_reached")) {
    const hit = samples.find(
      (sample) =>
        sample.currentC !== null && sample.currentC + TARGET_TOLERANCE_C >= meta.targetTemperatureC,
    );
    if (hit) {
      derived.push({ t: hit.t, type: "target_reached" });
    }
  }
  if (!have.has("timer_started")) {
    const started = samples.find((sample) => sample.timerRunning);
    if (started) {
      derived.push({ t: started.t, type: "timer_started" });
    }
  }
  if (!have.has("timer_done")) {
    let sawRunning = false;
    for (const sample of samples) {
      if (sample.timerRunning) {
        sawRunning = true;
      } else if (sawRunning && sample.cooking) {
        derived.push({ t: sample.t, type: "timer_done", detail: "holding_after_timer" });
        break;
      }
    }
  }

  return [...recorded, ...derived].sort((a, b) => a.t.localeCompare(b.t));
}

export function downsampleForChart(
  samples: CookSample[],
  markers: Array<{ t: string }>,
  maxPoints: number,
): CookSample[] {
  if (samples.length <= maxPoints) {
    return samples;
  }

  const keep = new Set<number>([0, samples.length - 1]);
  let peakIndex = 0;
  let peak = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < samples.length; i += 1) {
    const value = samples[i]?.currentC;
    if (value !== null && value !== undefined && value > peak) {
      peak = value;
      peakIndex = i;
    }
  }
  keep.add(peakIndex);

  for (const marker of markers) {
    keep.add(nearestIndex(samples, marker.t));
  }

  const remaining = maxPoints - keep.size;
  if (remaining > 0) {
    for (let i = 0; i < remaining; i += 1) {
      const index = Math.round((i * (samples.length - 1)) / Math.max(1, remaining - 1));
      keep.add(index);
    }
  }

  return [...keep]
    .sort((a, b) => a - b)
    .slice(0, maxPoints)
    .map((index) => samples[index])
    .filter((sample): sample is CookSample => sample !== undefined);
}

function nearestIndex(samples: CookSample[], timestamp: string): number {
  const target = Date.parse(timestamp);
  let best = 0;
  let bestDelta = Number.POSITIVE_INFINITY;
  for (let i = 0; i < samples.length; i += 1) {
    const sample = samples[i];
    if (!sample) continue;
    const delta = Math.abs(Date.parse(sample.t) - target);
    if (delta < bestDelta) {
      best = i;
      bestDelta = delta;
    }
  }
  return best;
}
