export type TemperatureUnit = "C" | "F";

export function fahrenheitToCelsius(fahrenheit: number): number {
  return ((fahrenheit - 32) * 5) / 9;
}

export function celsiusToFahrenheit(celsius: number): number {
  return (celsius * 9) / 5 + 32;
}

export function toCelsius(value: number, unit: TemperatureUnit): number {
  return unit === "C" ? value : fahrenheitToCelsius(value);
}

export function fromCelsius(celsius: number, unit: TemperatureUnit): number {
  return unit === "C" ? celsius : celsiusToFahrenheit(celsius);
}

/** Convert a Celsius temperature delta to Fahrenheit. Deltas scale by 9/5 and do not add 32. */
export function celsiusDeltaToFahrenheit(deltaC: number): number {
  return (deltaC * 9) / 5;
}

export function fromCelsiusDelta(deltaC: number, unit: TemperatureUnit): number {
  return unit === "C" ? deltaC : celsiusDeltaToFahrenheit(deltaC);
}

export function roundTemp(value: number, digits = 2): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/** 130°F, the usual sous-vide floor used by this server's long-cook guard. */
export const LONG_COOK_MIN_C = 54.4;
export const ABSOLUTE_MIN_C = 25;
export const ABSOLUTE_MAX_C = 92;
export const MAX_TIMER_SECONDS = 72 * 60 * 60;
export const LONG_COOK_MAX_SECONDS = 2.5 * 60 * 60;
export const DANGER_ZONE_MIN_C = fahrenheitToCelsius(40);
export const DANGER_ZONE_MAX_C = fahrenheitToCelsius(130);
