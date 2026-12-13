import { KNOWN_CASH_EQUIVALENT_TICKERS, type FxReviewCode } from "./fx.js";
import { parseLightyearDate, type AccountStatementRow, type CapitalGainsRow } from "./csv.js";
import { statementPeriodFromFileName } from "./usd-pool.js";
import { isStrictDate } from "../strict-date.js";
import { checkpointOrder, compareOrder, eventOrder, type PoolOrder } from "./pool-order.js";
import { extractTrades, tradeReservedConversionRefsWithFunding } from "./trade-extraction.js";
import { classifyLightyearStatementPool, statementPoolEvents } from "./statement-events.js";
import { extractDistributions } from "./distribution-extraction.js";
import { matchSellsToCapitalGains } from "./trade-projection.js";
import { checkMixedSeconds, poolSourceDigest } from "./pool-statement.js";
import type { Journal } from "../types/api.js";

// ---- USD pool FX revaluation (C5) --------------------------------------------------

/** A statement row that refuses every later pool command (Fable M2): the only reason a pool opening may be replaced. */
export interface PoolBarrier {
  code: FxReviewCode;
  ref: string;
  ts: number;
  source_digest: string | null;
}

const PERMANENT_BARRIER_ROLES: ReadonlyMap<string, FxReviewCode> = new Map([
  ["unsupported", "usd_pool_unsupported_event"],
  ["pairing_ambiguous", "usd_pool_pairing_ambiguous"],
]);
const LOGGED_POOL_ROLES: ReadonlySet<string> = new Set(["distribution_in", "sell_in", "buy_relief", "conversion_out"]);

/** The days a capital-gains file covers: its file-name period, else the span of its row dates; null when neither. */
export function capitalGainsCoverage(rows: readonly CapitalGainsRow[], fileName: string | undefined): { from: string; to: string } | null {
  const period = statementPeriodFromFileName(fileName);
  if (period) return period;
  const days = rows.map(row => parseLightyearDate(row.date).slice(0, 10)).filter(isStrictDate).sort();
  return days.length > 0 ? { from: days[0]!, to: days[days.length - 1]! } : null;
}

/**
 * The earliest permanent barrier ordered after `after` and before `until` (owner decision 2026-11-07):
 * an unsupported or ambiguously paired row, a second holding pool inflow and outflow, an unlogged pool row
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
  const fundingTickers = KNOWN_CASH_EQUIVALENT_TICKERS;
  const trades = extractTrades(rows, { fundingTickers });
  const statement = statementPoolEvents(rows, trades, extractDistributions(rows, tradeReservedConversionRefsWithFunding(rows, fundingTickers)), fundingTickers);
  const gainsMap = gains === null ? null : matchSellsToCapitalGains(trades.trades.filter(t => t.type === "Sell"), gains.rows);
  const inInterval = (order: PoolOrder) => compareOrder(order, after) > 0 && compareOrder(order, until) < 0;
  const found: PoolBarrier[] = [];
  let unproven: string | null = null;
  for (const event of statement.events) {
    if (event.ts === null || !inInterval(eventOrder(event.ref, event.ts))) continue;
    const digest = poolSourceDigest(statement.rows, event.ref);
    let code = PERMANENT_BARRIER_ROLES.get(event.role);
    if (code === undefined && event.role === "sweep" && bookedRefs.has(event.ref)) code = "usd_pool_sweep_booked";
    if (code === undefined && LOGGED_POOL_ROLES.has(event.role) && !committedRefs.has(event.ref)) {
      if (digest === null) code = "usd_pool_source_unbound";
      else if (bookedRefs.has(event.ref)) code = "usd_pool_prerequisite_unbooked";
      else if (event.role === "sell_in" && !gainsMap?.has(event.ref)) {
        const day = new Date(event.ts * 1000).toISOString().slice(0, 10);
        if (gains === null) unproven ??= "a USD sale kept in USD counts only with capital_gains_file";
        else if (gains.coverage === null || day < gains.coverage.from || day > gains.coverage.to) unproven ??= `capital_gains_file does not cover the sale of ${day}`;
        else code = "pool_sell_gains_unmatched";
      }
    }
    if (code !== undefined) found.push({ code, ref: event.ref, ts: event.ts, source_digest: digest });
  }
  const mixed = checkMixedSeconds(statement.events, after);
  if (mixed !== null && inInterval(eventOrder("", mixed))) found.push({ code: "usd_pool_ambiguous_order", ref: String(mixed), ts: mixed, source_digest: null });
  found.sort((a, b) => compareOrder(eventOrder(a.ref, a.ts), eventOrder(b.ref, b.ts)));
  return { barrier: found[0] ?? null, unproven };
}

/** Statement references that already have a live `LY:<ref>` or bare-reference journal. */
export function bookedStatementRefs(rows: readonly AccountStatementRow[], journals: readonly Journal[]): Set<string> {
  const liveNumbers = new Set(journals.filter(j => j.is_deleted !== true).map(j => j.document_number));
  return new Set(rows.map(row => row.reference).filter(ref => liveNumbers.has(`LY:${ref}`) || liveNumbers.has(ref)));
}

/** Per-row text of a row waiting for the pool opening when the run carries the aggregated decision. */
export const USD_POOL_OPENING_WAITING_MESSAGE = "Waits for the USD pool starting balance (one-time setup); see needs_decision.";

const USD_POOL_OPENING_AS_OF_RULE = "The day before the earliest USD pool row of this statement (a retained USD distribution, a USD sale kept in USD, a buy paid from USD held at Lightyear, or a USD→EUR conversion with no trade) that has no LY:<reference> or bare-reference journal yet. The opening stands at 23:59:59 of as_of, so that row and every later one are booked by these tools, and the pool rows already in the books are all before it. Rows outside this statement are not seen.";

/** The aggregated owner decision of a trades run whose USD pool rows wait for an approved opening. */
export interface UsdPoolOpeningDecision {
  code: "usd_pool_checkpoint_missing";
  title: "USD pool starting balance (one-time setup)";
  rows_waiting: number;
  earliest_waiting_date: string;
  /** {@link USD_POOL_OPENING_AS_OF_RULE}; null when the statement shows no unbooked pool row with a valid time. */
  suggested_as_of: string | null;
  suggested_as_of_rule: string;
  /** A statement row after suggested_as_of that refuses pool bookings even with the opening (its review code and day). */
  blocked_after_suggested_as_of?: { code: FxReviewCode; date: string };
  file_requirement: string;
  meaning: string;
  next_action: { tool: "book_lightyear_fx_revaluation"; args: { mode: "opening"; as_of?: string; broker_account: number; broker_dimension_id?: number; dry_run: true } };
}

export function usdPoolOpeningDecision(
  rows: AccountStatementRow[],
  journals: readonly Journal[],
  waitingDates: readonly string[],
  broker: { account: number; dimensionId?: number },
): UsdPoolOpeningDecision {
  const booked = bookedStatementRefs(rows, journals);
  const pool = classifyLightyearStatementPool(rows, KNOWN_CASH_EQUIVALENT_TICKERS);
  let earliest: PoolOrder | null = null;
  for (const event of pool.events) {
    if (event.ts === null || !LOGGED_POOL_ROLES.has(event.role) || booked.has(event.ref)) continue;
    const order = eventOrder(event.ref, event.ts);
    if (earliest === null || compareOrder(order, earliest) < 0) earliest = order;
  }
  const dayOf = (ts: number) => new Date(ts * 1000).toISOString().slice(0, 10);
  const suggested = earliest === null ? null : dayOf(earliest.ts - 86400);
  const barrier = suggested === null
    ? null
    : firstPoolBarrier(rows, null, new Set(), booked, checkpointOrder("opening", suggested), { ts: Number.MAX_SAFE_INTEGER, rank: 1, ref: "" }).barrier;
  const count = waitingDates.length;
  return {
    code: "usd_pool_checkpoint_missing",
    title: "USD pool starting balance (one-time setup)",
    rows_waiting: count,
    earliest_waiting_date: [...waitingDates].sort()[0]!,
    suggested_as_of: suggested,
    suggested_as_of_rule: USD_POOL_OPENING_AS_OF_RULE,
    ...(barrier !== null ? { blocked_after_suggested_as_of: { code: barrier.code, date: dayOf(barrier.ts) } } : {}),
    file_requirement: "A Lightyear AccountStatement CSV from the account's first day through at least as_of (the replay starts from an empty USD position); afterwards book_lightyear_trades needs a statement that starts no later than the day after as_of and covers these rows.",
    meaning: `${count} USD row(s) are skipped because the USD held at Lightyear (cash + ICSUSSDP) has no approved starting balance. Setting it is a one-time step that books nothing: book_lightyear_fx_revaluation mode "opening" replays the statement to as_of, values that USD at the ECB rate and, after the owner approves it, stores it as the pool's start. Without it these rows stay skipped. Do not book them by hand: a pool row booked outside the pool cannot be logged later and blocks every later USD pool booking. After storing the opening, book retained USD distributions (fx_source "ecb"), then re-run this dry run.`,
    next_action: {
      tool: "book_lightyear_fx_revaluation",
      args: { mode: "opening", ...(suggested !== null ? { as_of: suggested } : {}), broker_account: broker.account, ...(broker.dimensionId !== undefined ? { broker_dimension_id: broker.dimensionId } : {}), dry_run: true },
    },
  };
}
