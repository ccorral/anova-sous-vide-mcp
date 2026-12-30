/**
 * Pasteurization hold times from Douglas Baldwin, "A Practical Guide to
 * Sous Vide Cooking" (https://douglasbaldwin.com/sous-vide.html):
 *   - Table 4.1 poultry (Listeria 1e6, Salmonella 1e7), 57–65°C
 *   - Table 5.1 beef/pork/lamb (Listeria 1e6, Salmonella 3e6, E. coli 1e5), 55–66°C
 *
 * Times assume food starts at 41°F / 5°C and include come-up time in the bath.
 * Thickness is the shortest dimension. Values are minutes.
 *
 * USDA FSIS Appendix A is the regulatory reference for cooked meat lethality;
 * Baldwin's tables are the widely used sous-vide application of those D/z values.
 * FDA Food Code §3-401.11 is the legal minimum for food service; home cooks
 * should still treat this check as advisory.
 */

export type FoodKind = "poultry" | "beef" | "pork";

const THICKNESS_MM = [5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55, 60, 65, 70] as const;

/** Poultry Table 4.1, °C columns 57..65 */
const POULTRY_C = [57, 58, 59, 60, 61, 62, 63, 64, 65] as const;
const POULTRY_MINUTES: number[][] = [
  [135, 105, 75, 45, 35, 25, 18, 15, 13],
  [135, 105, 75, 55, 40, 35, 30, 25, 20],
  [150, 105, 90, 75, 50, 45, 40, 35, 30],
  [165, 120, 105, 75, 75, 55, 50, 45, 40],
  [180, 135, 120, 90, 90, 75, 75, 60, 55],
  [195, 165, 135, 120, 105, 90, 90, 75, 75],
  [225, 180, 150, 135, 120, 105, 105, 90, 90],
  [240, 195, 165, 150, 135, 120, 120, 105, 105],
  [270, 225, 195, 180, 165, 150, 135, 120, 120],
  [285, 255, 225, 195, 180, 165, 150, 150, 135],
  [315, 270, 240, 225, 210, 195, 180, 165, 165],
  [345, 300, 270, 255, 225, 210, 195, 195, 180],
  [375, 330, 300, 270, 255, 240, 225, 210, 195],
  [420, 360, 330, 300, 285, 270, 255, 240, 225],
];

/** Meat Table 5.1, °C columns 55..66. Pork uses the same table as beef. */
const MEAT_C = [55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66] as const;
const MEAT_MINUTES: number[][] = [
  [120, 75, 60, 45, 40, 30, 25, 25, 18, 16, 14, 13],
  [120, 90, 75, 55, 45, 40, 35, 30, 30, 25, 25, 25],
  [135, 105, 90, 75, 60, 55, 50, 45, 40, 40, 35, 35],
  [150, 120, 105, 90, 75, 75, 60, 55, 55, 50, 45, 45],
  [165, 135, 120, 105, 90, 90, 75, 75, 75, 60, 55, 55],
  [180, 150, 120, 120, 105, 90, 90, 90, 75, 75, 75, 75],
  [195, 165, 135, 120, 120, 105, 105, 90, 90, 90, 75, 75],
  [210, 180, 150, 135, 135, 120, 105, 105, 105, 90, 90, 90],
  [240, 195, 180, 165, 150, 135, 135, 120, 120, 105, 105, 105],
  [270, 225, 195, 180, 165, 150, 150, 135, 135, 120, 120, 120],
  [300, 255, 225, 210, 180, 180, 165, 165, 150, 150, 135, 135],
  [315, 285, 255, 225, 210, 195, 180, 180, 165, 165, 150, 150],
  [360, 315, 285, 255, 240, 225, 210, 195, 195, 180, 180, 165],
  [390, 345, 315, 285, 255, 240, 225, 225, 210, 195, 195, 195],
];

export interface PasteurizationCheck {
  food: FoodKind;
  thicknessMm: number;
  bathC: number;
  requiredMinutes: number | null;
  heldMinutes: number;
  pasteurized: boolean | null;
  note: string;
  source: string;
}

export function lookupPasteurizationMinutes(
  food: FoodKind,
  thicknessMm: number,
  bathC: number,
): number | null {
  const thicknessIndex = nearestIndex(THICKNESS_MM, thicknessMm);
  if (food === "poultry") {
    const tempIndex = floorIndex(POULTRY_C, bathC);
    if (tempIndex < 0) {
      return null;
    }
    return POULTRY_MINUTES[thicknessIndex]?.[tempIndex] ?? null;
  }
  const tempIndex = floorIndex(MEAT_C, bathC);
  if (tempIndex < 0) {
    return null;
  }
  return MEAT_MINUTES[thicknessIndex]?.[tempIndex] ?? null;
}

export function checkPasteurization(options: {
  food: FoodKind;
  thicknessMm: number;
  bathC: number;
  heldMinutes: number;
}): PasteurizationCheck {
  const required = lookupPasteurizationMinutes(options.food, options.thicknessMm, options.bathC);
  const source =
    options.food === "poultry"
      ? "Douglas Baldwin, A Practical Guide to Sous Vide Cooking, Table 4.1"
      : "Douglas Baldwin, A Practical Guide to Sous Vide Cooking, Table 5.1";

  if (required === null) {
    return {
      ...options,
      requiredMinutes: null,
      pasteurized: null,
      note: "Bath temperature is outside the published pasteurization table for this food.",
      source,
    };
  }

  return {
    ...options,
    requiredMinutes: required,
    pasteurized: options.heldMinutes + 1e-6 >= required,
    note:
      options.heldMinutes + 1e-6 >= required
        ? `Held ${options.heldMinutes.toFixed(1)} min at temperature; table requires ${required} min for ${options.thicknessMm} mm.`
        : `Held ${options.heldMinutes.toFixed(1)} min at temperature; table requires ${required} min for ${options.thicknessMm} mm.`,
    source,
  };
}

function nearestIndex(values: readonly number[], target: number): number {
  let best = 0;
  let bestDelta = Number.POSITIVE_INFINITY;
  for (let i = 0; i < values.length; i += 1) {
    const value = values[i];
    if (value === undefined) continue;
    const delta = Math.abs(value - target);
    if (delta < bestDelta) {
      best = i;
      bestDelta = delta;
    }
  }
  // Prefer the next thicker row when between sizes so the check stays conservative.
  const chosen = values[best] ?? values[0] ?? 0;
  if (target > chosen && best < values.length - 1) {
    return best + 1;
  }
  return best;
}

function floorIndex(values: readonly number[], target: number): number {
  let index = -1;
  for (let i = 0; i < values.length; i += 1) {
    const value = values[i];
    if (value !== undefined && target + 1e-6 >= value) {
      index = i;
    }
  }
  return index;
}
