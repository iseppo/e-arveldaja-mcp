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
