import { isDeepStrictEqual } from "node:util";
import { lightyearTimestampSeconds } from "./csv.js";
import { mixedTitle } from "./monthly-mixed.js";
import type { TradeHistoryRow } from "./trade-history.js";
import { isStartLine, type UsdPoolEvent, type UsdPoolRecord } from "./usd-pool.js";

/** Match both ways. A month-end journal proves aggregate postings only.
 * The title commits to each original time, source and individual delta. */
export function mixedEventsMatch(records: readonly UsdPoolRecord[], history: readonly TradeHistoryRow[]): boolean {
  const events = new Map<string, UsdPoolEvent>();
  const otherRefs = new Set<string>();
  for (const e of records) {
    if (e.record !== "event") continue;
    if (e.mixed_title === undefined && e.mixed_zero_evidence === undefined && !/^LY:MONTH:/i.test(e.document_number)) {
      otherRefs.add(e.ref);
      continue;
    }
    if (events.has(e.ref)) return false;
    events.set(e.ref, e);
  }
  // The records begin at the start line of the account, and months before it are history.
  const start = new Map(records.filter(isStartLine).map(record => [record.pool_key.lightyear_account, record.as_of]));
  for (const h of history) {
    const summary = h.mixed_summary;
    if (!summary || h.date <= (start.get(summary.lightyear_account) ?? "")) continue;
    const title = mixedTitle(summary);
    for (const row of summary.rows) {
      if (!row.pool) continue;
      const event = events.get(row.reference);
      const ts = lightyearTimestampSeconds(row.date.split("-").reverse().join("/") + " " + row.time);
      const kind = row.tradeType === "Buy" ? "buy_relief" : row.tradeType === "Sell" ? "sell_in" : row.pool.usd_cents > 0 ? "conversion_in" : "conversion_out";
      if (!event || otherRefs.has(row.reference) || event.kind !== kind || event.ts !== ts ||
          !h.journal_id || event.journal_id !== h.journal_id || event.state !== "committed" ||
          event.pool_key.lightyear_account !== summary.lightyear_account || event.effective_date !== h.date ||
          event.document_number !== summary.document_number || event.mixed_title !== title ||
          event.usd_cents !== row.pool.usd_cents || event.eur_cents !== row.pool.eur_cents ||
          event.source_digest !== row.pool.source_digest || !isDeepStrictEqual(event.postings, h.postings)) return false;
      events.delete(row.reference);
    }
  }
  return events.size === 0;
}
