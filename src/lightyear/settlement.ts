import { statSync } from "node:fs";
import { addUtcDays } from "../date-utils.js";
import { LIGHTYEAR_SETTLEMENT_WINDOW_DAYS as SETTLES_WITHIN } from "../ledger-evidence/windows.js";

/**
 * Lightyear shows a movement only when it has settled, up to seven full days later. So a reading is complete only up to the
 * eighth day before it, and nothing after that day is booked, valued or confirmed yet.
 */
export { SETTLES_WITHIN };
/** The last complete day (UTC) of a reading made on `readOn`. */
export const completeThroughOf = (readOn: string) => addUtcDays(readOn, -SETTLES_WITHIN - 1);
/** The first day on which a reading shows everything of `day`. */
export const completeFrom = (day: string) => addUtcDays(day, SETTLES_WITHIN + 1);

/** The last complete day of a statement file, by the time it was saved. */
export function completeThrough(file: string | undefined): string {
  let read = Date.now();
  try { if (file !== undefined) read = Math.min(read, statSync(file).mtimeMs); }
  catch { /* Passed inline: no file on this disk. */ }
  return completeThroughOf(new Date(read).toISOString().slice(0, 10));
}
