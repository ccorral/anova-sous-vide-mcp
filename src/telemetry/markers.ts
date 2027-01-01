import type { CookEvent, CookMeta, CookSample } from "./store.js";

const TARGET_TOLERANCE_C = 0.6;

export const MARKER_TYPES = [
  "target_reached",
  "timer_started",
  "timer_done",
  "stop_requested",
  "requested_stop",
  "unexpected_stop",
  "legacy_ambiguous_stop",
  "food_in",
] as const;

export interface MarkerEvent {
  t: string;
  type: string;
  detail?: string;
}

export function markerEvents(
  meta: CookMeta,
  samples: CookSample[],
  events: CookEvent[],
): MarkerEvent[] {
  const recorded = events
    .filter((event) => (MARKER_TYPES as readonly string[]).includes(event.type))
    .map((event) => ({
      t: event.t,
      type: event.type === "requested_stop" ? "stop_requested" : event.type,
      ...(event.detail ? { detail: event.detail } : {}),
    }));

  const have = new Set(recorded.map((event) => event.type));
  const derived: MarkerEvent[] = [];

  if (!have.has("target_reached")) {
    const hit = samples.find(
      (sample) =>
        sample.currentC !== null && sample.currentC + TARGET_TOLERANCE_C >= meta.targetTemperatureC,
    );
    if (hit) {
      derived.push({ t: hit.t, type: "target_reached" });
    }
  }

  const startedAt = have.has("timer_started")
    ? recorded.find((event) => event.type === "timer_started")?.t
    : findTimerStarted(meta, samples)?.t;
  if (!have.has("timer_started") && startedAt) {
    derived.push({ t: startedAt, type: "timer_started" });
  }

  const doneAt = have.has("timer_done")
    ? recorded.find((event) => event.type === "timer_done")?.t
    : findTimerDone(meta, samples)?.t;
  if (!have.has("timer_done") && doneAt) {
    derived.push({ t: doneAt, type: "timer_done", detail: "holding_after_timer" });
  }

  return reclassifyLegacyStops([...recorded, ...derived], doneAt ?? null).sort((a, b) =>
    a.t.localeCompare(b.t),
  );
}

export function findTimerStarted(meta: CookMeta, samples: CookSample[]): CookSample | undefined {
  for (let i = 0; i < samples.length; i += 1) {
    const sample = samples[i];
    if (!sample || !isCookingSample(sample)) {
      continue;
    }
    if (sample.timerRunning === true) {
      return sample;
    }
    if (sample.timerRunning === false) {
      continue;
    }
    if (legacyTimerStarted(meta, samples, i)) {
      return sample;
    }
  }
  return undefined;
}

export function findTimerDone(meta: CookMeta, samples: CookSample[]): CookSample | undefined {
  let sawRunning = false;
  let previousRemaining: number | null = null;

  for (const sample of samples) {
    const remaining = sample.timerRemainingSeconds;
    if (sample.timerRunning === true || remainingIndicatesRunning(meta, remaining, previousRemaining)) {
      sawRunning = true;
    }

    if (sawRunning && remaining === 0) {
      return sample;
    }

    if (
      sawRunning &&
      sample.cooking &&
      sample.timerRunning !== true &&
      remainingResetToFull(meta, remaining, previousRemaining)
    ) {
      return sample;
    }

    if (sawRunning && sample.timerRunning === false && sample.cooking) {
      return sample;
    }

    if (remaining !== null) {
      previousRemaining = remaining;
    }
  }
  return undefined;
}

export function isLegacyAmbiguousStop(event: CookEvent | MarkerEvent, timerDoneAt: string | null): boolean {
  return (
    event.type === "unexpected_stop" &&
    event.detail === "idle" &&
    timerDoneAt !== null &&
    event.t >= timerDoneAt
  );
}

export function reclassifyLegacyStops(
  events: MarkerEvent[],
  timerDoneAt: string | null,
): MarkerEvent[] {
  return events.map((event) =>
    isLegacyAmbiguousStop(event, timerDoneAt)
      ? { ...event, type: "legacy_ambiguous_stop" }
      : event,
  );
}

export function scoredEvents(
  meta: CookMeta,
  samples: CookSample[],
  events: CookEvent[],
): CookEvent[] {
  const timerDoneAt =
    events.find((event) => event.type === "timer_done")?.t ?? findTimerDone(meta, samples)?.t ?? null;
  return events.map((event) =>
    isLegacyAmbiguousStop(event, timerDoneAt)
      ? { ...event, type: "legacy_ambiguous_stop" }
      : event,
  );
}

function isCookingSample(sample: CookSample): boolean {
  return sample.cooking || sample.mode === "cooking";
}

function legacyTimerStarted(meta: CookMeta, samples: CookSample[], index: number): boolean {
  const sample = samples[index];
  if (!sample) {
    return false;
  }
  const remaining = sample.timerRemainingSeconds;
  if (remaining === null) {
    return false;
  }
  if (remaining === 0 || remaining < meta.timerSeconds) {
    return true;
  }
  const next = samples[index + 1];
  return (
    next?.timerRemainingSeconds !== null &&
    next?.timerRemainingSeconds !== undefined &&
    next.timerRemainingSeconds < remaining
  );
}

function remainingIndicatesRunning(
  meta: CookMeta,
  remaining: number | null,
  previousRemaining: number | null,
): boolean {
  if (remaining === null) {
    return false;
  }
  if (remaining === 0) {
    return previousRemaining !== null && previousRemaining > 0;
  }
  if (remaining < meta.timerSeconds) {
    return true;
  }
  return previousRemaining !== null && remaining < previousRemaining;
}

function remainingResetToFull(
  meta: CookMeta,
  remaining: number | null,
  previousRemaining: number | null,
): boolean {
  if (remaining === null || previousRemaining === null) {
    return false;
  }
  return remaining >= meta.timerSeconds && remaining > previousRemaining;
}
