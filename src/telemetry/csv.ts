import type { CookSample } from "./store.js";

export function samplesToCsv(samples: CookSample[]): string {
  const header = [
    "timestamp",
    "currentC",
    "targetC",
    "timerRemainingSeconds",
    "mode",
    "cooking",
    "lowWater",
    "error",
  ];
  const rows = samples.map((sample) =>
    [
      sample.t,
      sample.currentC ?? "",
      sample.targetC ?? "",
      sample.timerRemainingSeconds ?? "",
      sample.mode,
      sample.cooking,
      sample.lowWater,
      sample.error ?? "",
    ]
      .map(csvEscape)
      .join(","),
  );
  return [header.join(","), ...rows].join("\n") + "\n";
}

function csvEscape(value: string | number | boolean): string {
  const text = String(value);
  if (/[",\n]/.test(text)) {
    return `"${text.replaceAll('"', '""')}"`;
  }
  return text;
}
