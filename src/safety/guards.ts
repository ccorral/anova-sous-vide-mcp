import {
  ABSOLUTE_MAX_C,
  ABSOLUTE_MIN_C,
  LONG_COOK_MAX_SECONDS,
  LONG_COOK_MIN_C,
  MAX_TIMER_SECONDS,
  type TemperatureUnit,
  toCelsius,
} from "../temperature.js";
import type { CookerStatus } from "../anova/types.js";

export interface CookRequest {
  targetTemperature: number;
  unit: TemperatureUnit;
  timerSeconds: number | null | undefined;
  force?: boolean;
  reason?: string;
}

export interface GuardViolation {
  code: string;
  message: string;
}

export interface GuardResult {
  ok: boolean;
  targetC: number;
  timerSeconds: number;
  violations: GuardViolation[];
  forced: boolean;
}

export function evaluateCookGuards(request: CookRequest): GuardResult {
  const violations: GuardViolation[] = [];
  const targetC = toCelsius(request.targetTemperature, request.unit);
  const timerSeconds = request.timerSeconds ?? 0;
  const force = request.force === true;

  if (!Number.isFinite(request.targetTemperature)) {
    violations.push({
      code: "invalid_temperature",
      message: "targetTemperature must be a finite number.",
    });
  }

  if (request.timerSeconds === null || request.timerSeconds === undefined) {
    violations.push({
      code: "timer_required",
      message: "A cook timer is required. Pass timerSeconds greater than 0.",
    });
  } else if (!Number.isFinite(request.timerSeconds) || request.timerSeconds <= 0) {
    violations.push({
      code: "timer_required",
      message: "timerSeconds must be a positive number of seconds.",
    });
  }

  if (Number.isFinite(targetC) && (targetC < ABSOLUTE_MIN_C || targetC > ABSOLUTE_MAX_C)) {
    violations.push({
      code: "temperature_out_of_range",
      message: `Target ${targetC.toFixed(2)}°C is outside the supported range ${ABSOLUTE_MIN_C}–${ABSOLUTE_MAX_C}°C.`,
    });
  }

  if (timerSeconds > MAX_TIMER_SECONDS) {
    violations.push({
      code: "timer_too_long",
      message: `Timer ${timerSeconds}s exceeds the 72 hour maximum.`,
    });
  }

  if (
    Number.isFinite(targetC) &&
    targetC < LONG_COOK_MIN_C &&
    timerSeconds > LONG_COOK_MAX_SECONDS
  ) {
    violations.push({
      code: "unsafe_low_temp_long_cook",
      message:
        "Cooks below 130°F / 54.4°C may not run longer than 2.5 hours without an explicit force override.",
    });
  }

  if (force && !request.reason?.trim()) {
    violations.push({
      code: "force_reason_required",
      message: "force: true requires a non-empty reason that will be written to the audit log.",
    });
  }

  const blocking = force
    ? violations.filter((item) => item.code === "force_reason_required")
    : violations;

  return {
    ok: blocking.length === 0,
    targetC,
    timerSeconds,
    violations: blocking,
    forced: force && violations.some((item) => item.code !== "force_reason_required"),
  };
}

export function evaluateStartReadiness(status: CookerStatus): GuardViolation[] {
  const violations: GuardViolation[] = [];
  if (!status.online) {
    violations.push({
      code: "device_offline",
      message: "The cooker is offline. start_cook requires a clean online status.",
    });
  }
  if (status.lowWater || status.error === "low_water") {
    violations.push({
      code: "low_water",
      message: "The cooker reports low or empty water. Refill the bath before starting.",
    });
  }
  if (status.error && status.error !== "low_water") {
    violations.push({
      code: "device_error",
      message: `The cooker is in an error state (${status.error}).`,
    });
  }
  if (status.currentTemperatureC === null) {
    violations.push({
      code: "incomplete_status",
      message: "Latest status did not include a current water temperature.",
    });
  }
  return violations;
}
