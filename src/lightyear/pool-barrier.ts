import type { FxReviewCode } from "./fx.js";
import { parseLightyearDate, type AccountStatementRow, type CapitalGainsRow } from "./csv.js";
import { statementPeriodFromFileName } from "./usd-pool.js";
import { isStrictDate } from "../strict-date.js";
import { compareOrder, statementDayOf, type PoolOrder } from "./pool-order.js";
import { extractTrades } from "./trade-extraction.js";
import { statementPool } from "./statement-events.js";
import { matchSellsToCapitalGains } from "./trade-projection.js";
import { LOGGED_POOL_ROLES, poolSourceDigest, statementOrder } from "./pool-statement.js";
import type { Journal } from "../types/api.js";

// ---- USD pool FX revaluation (C5) --------------------------------------------------

/** A statement row that refuses every later pool command (Fable M2): the only reason a pool opening may be replaced. */
export interface PoolBarrier {
  code: FxReviewCode;
  ref: string;
  ts: number;
  source_digest: string | null;
}

/** The days a capital-gains file covers: its file-name period, else the span of its row dates; null when neither. */
export function capitalGainsCoverage(rows: readonly CapitalGainsRow[], fileName: string | undefined): { from: string; to: string } | null {
  const period = statementPeriodFromFileName(fileName);
  if (period) return period;
  const days = rows.map(row => parseLightyearDate(row.date).slice(0, 10)).filter(isStrictDate).sort();
  return days.length > 0 ? { from: days[0]!, to: days[days.length - 1]! } : null;
}

/**
 * The earliest permanent barrier ordered after `after` and before `until` (owner decision 2026-11-07):
 * an unsupported row, an unlogged pool row
 * without an exact source digest or already booked by hand outside the pool log, a sweep booked as a journal,
 * or an unlogged USD sale kept in USD that the supplied capital-gains file covers but does not match.
 * Without a gains file, or with one that does not cover the sale's day, such a sale is not proven
 * unmatched (`unproven` says why when nothing else blocks).
 */
export function firstPoolBarrier(
  rows: AccountStatementRow[],
  gains: { rows: CapitalGainsRow[]; coverage: { from: string; to: string } | null } | null,
  committedRefs: ReadonlySet<string>,
  bookedRefs: ReadonlySet<string>,
  after: PoolOrder,
  until: PoolOrder,
): { barrier: PoolBarrier | null; unproven: string | null } {
  const statement = statementPool(rows);
  const gainsMap = gains === null ? null : matchSellsToCapitalGains(extractTrades(rows).trades.filter(t => t.type === "Sell"), gains.rows);
  const inInterval = (order: PoolOrder) => compareOrder(order, after) > 0 && compareOrder(order, until) < 0;
  const found: Array<PoolBarrier & { order: PoolOrder }> = [];
  let unproven: string | null = null;
  for (const event of statement.events) {
    const order = statementOrder(event);
    if (event.ts === null || order === null || !inInterval(order)) continue;
    const digest = poolSourceDigest(statement.rows, event.ref);
    let code: FxReviewCode | undefined = event.role === "unsupported" ? "usd_pool_unsupported_event" : undefined;
    if (code === undefined && event.role === "sweep" && bookedRefs.has(event.ref)) code = "usd_pool_sweep_booked";
    if (code === undefined && LOGGED_POOL_ROLES.has(event.role) && !committedRefs.has(event.ref)) {
      if (digest === null) code = "usd_pool_source_unbound";
      else if (bookedRefs.has(event.ref)) code = "usd_pool_prerequisite_unbooked";
      else if (event.role === "sell_in" && !gainsMap?.has(event.ref)) {
        const day = statementDayOf(event.ts);
        if (gains === null) unproven ??= "a USD sale kept in USD counts only with capital_gains_file";
        else if (gains.coverage === null || day < gains.coverage.from || day > gains.coverage.to) unproven ??= `capital_gains_file does not cover the sale of ${day}`;
        else code = "pool_sell_gains_unmatched";
      }
    }
    if (code !== undefined) found.push({ code, ref: event.ref, ts: event.ts, source_digest: digest, order });
  }
  found.sort((a, b) => compareOrder(a.order, b.order));
  if (!found[0]) return { barrier: null, unproven };
  const { order: _order, ...barrier } = found[0];
  return { barrier, unproven };
}

/** Statement references that already have a live `LY:<ref>` or bare-reference journal. */
export function bookedStatementRefs(rows: readonly AccountStatementRow[], journals: readonly Journal[]): Set<string> {
  const liveNumbers = new Set(journals.filter(j => j.is_deleted !== true).map(j => j.document_number));
  return new Set(rows.map(row => row.reference).filter(ref => liveNumbers.has(`LY:${ref}`) || liveNumbers.has(ref)));
}
