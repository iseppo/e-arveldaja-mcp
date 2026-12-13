import type { PlanData } from "./plan-store.js";

/**
 * Recursively drop `undefined` values and sort object keys so a value's JSON
 * form is stable and undefined-insensitive. Used for the drift fingerprint and
 * to make records safe to hand to the execution-plan store (which rejects
 * `undefined`).
 */
export function stripUndefinedDeep(value: unknown): PlanData {
  if (value === null) return null;
  if (Array.isArray(value)) return value.map(item => stripUndefinedDeep(item));
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const result: Record<string, PlanData> = {};
    for (const key of Object.keys(record).sort()) {
      const child = record[key];
      if (child === undefined) continue;
      result[key] = stripUndefinedDeep(child);
    }
    return result;
  }
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  if (typeof value === "string" || typeof value === "boolean") return value;
  // Fall back to a stable placeholder for anything non-plan-data.
  return null;
}

/** Canonical JSON with sorted keys and no `undefined`, for drift comparison. */
export function canonicalPlanJson(value: unknown): string {
  return JSON.stringify(stripUndefinedDeep(value));
}
