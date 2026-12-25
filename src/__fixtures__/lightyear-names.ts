import type { StartFact } from "../lightyear/account-facts.js";
import type { AnyScope } from "../lightyear/start.js";

/** How the tests of this file name Lightyear movements (vitest-lightyear-names.ts). */
export const movementNames = { real: false, early: false, noStart: false, days: new Map<string, string>() };
/** Name the movements by their real keys, as the server does. Call it at the top of a test file. */
export const useMovementKeys = () => { movementNames.real = true; };
/** Refuse a reading that starts too late, as the server does, until the end of the test. */
export const needEarlyReading = () => { movementNames.early = true; };
/** Without a confirmed start nothing is booked, as in the server, until the end of the test. */
export const needStart = () => { movementNames.noStart = true; };
export const anyStart = ({ lightyear_account = "UNKNOWN", broker_account, broker_dimension_id }: AnyScope): StartFact => ({
  kind: "start", lightyear_account, broker_account, broker_dimension_id, as_of: "1999-12-31", usd_cents: 0, eur_cents: 0, basis: "owner", rate: "1", rate_date: "1999-12-31", last_journal_id: 0, seen_from: "2000-01-01", before: [],
});
