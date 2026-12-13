import { tradeHistory } from "./trade-history.js";
import { mixedEventsMatch } from "./mixed-event-integrity.js";
import type { UsdPoolRecord } from "./usd-pool.js";

export function verifyMixedHistory(records: readonly UsdPoolRecord[]): boolean {
  try {
    tradeHistory.reset();
    const history = tradeHistory.read();
    return history !== null && mixedEventsMatch(records, history);
  } catch {
    return false;
  }
}
