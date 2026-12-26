import { addUtcDays } from "../date-utils.js";
import { LIGHTYEAR_SETTLEMENT_WINDOW_DAYS as SETTLES_WITHIN } from "../ledger-evidence/windows.js";

/** Lightyear shows a movement only when it has settled, up to seven days later. */
export { SETTLES_WITHIN };
/** The last complete day (UTC) of a reading made on `readOn`. */
export const completeThroughOf = (readOn: string) => addUtcDays(readOn, -SETTLES_WITHIN);
/** The first day on which a reading shows everything of `day`. */
export const completeFrom = (day: string) => addUtcDays(day, SETTLES_WITHIN);
