// UTC calendar-day arithmetic shared across modules. Pure, no ambient time
// zone: every helper works on UTC so offsets never drift across DST. These are
// arithmetic helpers, not validators — see strict-date.ts for input checking.

/**
 * Convert a date string (`YYYY-MM-DD` or any ISO prefix) to a UTC day
 * timestamp. Slicing to the first 10 chars drops any time / timezone
 * suffix, so arithmetic stays DST-free.
 */
export function toUtcDay(s: string): number {
  const [y, m, d] = s.slice(0, 10).split("-").map(Number);
  // setUTCFullYear, not Date.UTC: see getMonthLastDay (years 0-99).
  return new Date(0).setUTCFullYear(y!, (m ?? 1) - 1, d ?? 1);
}

/** `YYYY-MM-DD` shifted by whole UTC days (negative: earlier). */
export function addUtcDays(date: string, days: number): string {
  const shifted = new Date(toUtcDay(date) + days * 86_400_000);
  const pad = (value: number, width: number) => String(value).padStart(width, "0");
  return `${pad(shifted.getUTCFullYear(), 4)}-${pad(shifted.getUTCMonth() + 1, 2)}-${pad(shifted.getUTCDate(), 2)}`;
}

/**
 * Legs of one own transfer this many business days apart, or fewer, are one
 * transfer even beyond a pairing `max_date_gap` (a transfer sent before a
 * weekend). The one transfer-leg window shared by reconcile, the CAMT/LHV
 * import's journal coverage and the Wise import (Lane B `transferLegWindow`).
 */
export { WIDE_PAIR_MAX_BUSINESS_DAYS } from "./ledger-evidence/windows.js";

/**
 * Business days (Monday to Friday) after the earlier date up to and including
 * the later one: Friday → Monday is 1, Friday → Wednesday 3. Weekends only;
 * public holidays are not counted as closed days (no holiday calendar exists here).
 */
export function businessDaysApart(a: string, b: string): number {
  const DAY_MS = 86_400_000;
  const [from, to] = [toUtcDay(a), toUtcDay(b)].sort((x, y) => x - y) as [number, number];
  let count = 0;
  for (let ms = from + DAY_MS; ms <= to; ms += DAY_MS) {
    const weekday = new Date(ms).getUTCDay();
    if (weekday !== 0 && weekday !== 6) count++;
  }
  return count;
}

/** Number of days (28-31) in a `YYYY-MM` month. */
export function getMonthLastDay(month: string): number {
  const [year, monthNumber] = month.split("-").map(Number);
  // setUTCFullYear, not Date.UTC: Date.UTC remaps years 0-99 to 1900-1999,
  // which gets 0000-02 wrong (1900 is not a leap year, year 0 is).
  const date = new Date(0);
  date.setUTCFullYear(year!, monthNumber!, 0);
  return date.getUTCDate();
}

/** Whole days from `dueDate` to `asOf` (both YYYY-MM-DD); positive when past due. */
export function daysPastDue(dueDate: string, asOf: string): number {
  return Math.round((Date.parse(asOf + "T12:00:00Z") - Date.parse(dueDate + "T12:00:00Z")) / 86_400_000);
}
