import type { ValidateUsdPoolParams } from "./usd-pool.js";
import type { MonthlySummary } from "./monthly-buys.js";
import { CostBasisLedger, CostBasisError, type CostBasisInput, type CostMethod } from "./cost-basis.js";
import type { ApiContext } from "../tools/crud-tools.js";
import { conflictsWithLoggedEvent, eventJournalGuidance, poolKeyId, statementReferences, usdCentsToEurCents, USD_POOL_REVIEW_MESSAGES, type PoolKey, type UsdPoolStore } from "./usd-pool.js";
import type { AccountStatementRow, CapitalGainsRow } from "./csv.js";
import { fxOutcomeKey, replayFrozenFx, resolveFrozenFxOutcomes, type EcbRateDeps, type FrozenFxOutcomes } from "../fx/ecb-rates.js";
import {
  computeTradesProjection,
  tradeContent,
  IDENTITY_PROCEEDS_RELATIVE_BOUND,
  withinProceedsTolerance,
  matchSellsToCapitalGains,
  poolCommandReadiness,
  type TradeResultRow,
  type TradesProjection,
} from "./trade-projection.js";
import { extractTrades, tradeCashEur, tradeReservedConversionRefs, fxReviewWarning, type InvestmentTrade } from "./trade-extraction.js";
import { BookingGuard } from "../booking-guard.js";
import { extractPoolConversions, valuePoolTrades } from "./trade-valuation.js";
import { checkExistingReferences, findOwnRefDateMismatches, indexJournalsByDay, resolveExistingRefs } from "./journal-matching.js";
import { fxReason, normalizedCurrency, type FxReviewCode, type FxReviewReason } from "./fx.js";
import { openingLines, openingRecords, openingWaits, usdPoolOpeningDecision, type PoolOpeningPlan } from "./pool-opening.js";
import { statementPool, toPoolStatementRows, withPoolSource } from "./statement-events.js";
import { extractDistributions } from "./distribution-extraction.js";
import { statementDay } from "./conversion-reservations.js";
import { poolHoldsForOrdinaryRows } from "./pool-records.js";
import { closedDays as closedAmong, type ClosedDay, type DayRule } from "./cross-source.js";
import { wrapUntrustedOcr } from "../mcp-json.js";
import type { Journal } from "../types/api.js";

/** Inputs of one trades run after its files are read (shared by book_lightyear_trades and the Q5 rebuild). */
export interface LightyearTradesPlanInput {
  verifyMixedHistory?: ValidateUsdPoolParams["verifyMixedHistory"];
  cost_basis?: CostBasisInput;
  reporting_method?: MonthlySummary["reporting_method"];
  api: ApiContext;
  store: UsdPoolStore;
  rows: AccountStatementRow[];
  /** Parsed capital-gains rows; null without a gains file. */
  gainsRows: CapitalGainsRow[] | null;
  gains_method?: CostMethod;
  skipSet: ReadonlySet<string>;
  poolKey: PoolKey | null;
  period: { from: string; to: string } | null;
  /** Execute: the plan's frozen ECB outcomes (never refetched). */
  frozen?: FrozenFxOutcomes;
  ecb?: EcbRateDeps;
  inLock: boolean;
  /** Everything that was read, when it is more than the rows to book. */
  reading?: { rows: readonly AccountStatementRow[]; period: { from: string; to: string } };
  /** Where the USD pool starts, when it has to start anew. */
  poolOpening?: (journals: readonly Journal[]) => Promise<PoolOpeningPlan | undefined>;
  /** Conversions that earlier versions booked together with a trade or an income. */
  bookedRefs?: (journals: readonly Journal[]) => ReadonlySet<string>;
  /** Which days this source may book (day-source.ts). What is not booked on the others is listed, never booked. */
  days?: (journals: readonly Journal[]) => DayRule;
  accounts: {
    investment_account: number; investment_dimension_id?: number; broker_account: number; broker_dimension_id?: number;
    gainAccount: number; lossAccount: number; feeAccount: number; fxAccount: number;
  };
}

/** Rows of days that this source may not book, in order of date: those the other source clearly booked as duplicates, the rest with the way out. */
function closedDayRows(rows: ReadonlyArray<InvestmentTrade | { reference: string; date: string }>, closed: (row: { reference: string; date: string }) => ClosedDay, booked: ReadonlyMap<string, number>): TradeResultRow[] {
  const isTrade = (row: InvestmentTrade | { reference: string; date: string }): row is InvestmentTrade => "ticker" in row;
  return rows.map((row): TradeResultRow => {
    const id = booked.get(row.reference), { message, ids } = closed(row);
    return { reference: row.reference, ticker: isTrade(row) ? row.ticker : "", type: isTrade(row) ? row.type : "Conversion", date: row.date, eur_amount: 0,
      ...(id !== undefined ? { status: "duplicate", journal_id: id, skip_reason: `Journal ${id} of the other Lightyear source has the same day, security, side, quantity and amount.` }
        : { status: "skipped", skip_reason: message, candidate_journal_ids: ids }) };
  }).sort((a, b) => a.date.localeCompare(b.date));
}

/** The trades projection of one run: existing-journal checks, FIFO match, USD-pool valuation, journals. */
export async function planLightyearTrades(input: LightyearTradesPlanInput): Promise<{ projection: TradesProjection; fxOutcomes: FrozenFxOutcomes; guard: BookingGuard }> {
  const { api, rows, skipSet, gainsRows, frozen } = input;
  if (input.cost_basis !== undefined && (!input.reporting_method || gainsRows !== null)) {
    throw new CostBasisError("Select the reporting method and supply reconciled opening lots without a broker gains file.");
  }
  const ledger = input.cost_basis === undefined ? undefined : new CostBasisLedger(input.cost_basis, input.period, rows, skipSet);
  const extraction = extractTrades(rows);
  // A USD cash fund is part of the kept USD, whatever skip_tickers says.
  const skipped = (t: InvestmentTrade) => skipSet.has(t.ticker) || (t.cash_equivalent && normalizedCurrency(t.ccy) === "USD");
  let trades = extraction.trades.filter(t => !skipped(t));
  const gainsWarnings: string[] = [];
  const guard = await BookingGuard.load(api);
  const together = input.bookedRefs?.(guard.journals);
  let statementConversions = extractPoolConversions(rows).filter(conversion => !together?.has(conversion.reference));
  const existing = resolveExistingRefs(guard.journals, [
    ...trades.map(t => ({ reference: t.reference, date: t.date })),
    ...statementConversions.map(c => ({ reference: c.reference, date: c.date })),
  ]);
  const existingRefs = existing.refs;
  const recorded = new Set((input.store.read() ?? []).flatMap(record => record.record === "event" ? [record.ref] : []));
  const unbooked = [...trades, ...statementConversions].filter(row => !existingRefs.has(row.reference) && !recorded.has(row.reference));
  const days = input.days?.(guard.journals);
  const closedDays = days && await closedAmong(days, unbooked.map(row => row.date));
  const closed = (row: { reference: string; date: string }) => existingRefs.has(row.reference) || recorded.has(row.reference) ? undefined : closedDays?.get(row.date);
  const onClosed = [...trades, ...statementConversions].filter(closed);
  const listed = days && onClosed.length ? closedDayRows(onClosed, row => closed(row)!, await days.booked()) : [];
  if (ledger && listed.length) {
    const last = listed.at(-1)!;
    throw new CostBasisError(`${last.skip_reason} Positions cannot be carried past an order that is not booked here. Start the period after ${last.date}, with opening lots as of that day.`);
  }
  trades = trades.filter(trade => !closed(trade));
  statementConversions = statementConversions.filter(conversion => !closed(conversion));
  if (ledger && trades.some(t => existingRefs.has(t.reference))) {
    throw new CostBasisError("The statement contains earlier bookings. Reconcile them and restart with the following period's opening positions.");
  }
  const micro = input.reporting_method === "efs_micro_abridged_cost";
  // Pool events have their own journal evidence. Ordinary statement cash
  // can be checked even when an old sale's FIFO report is unavailable.
  const distinct = new Map(trades.filter(t => existingRefs.has(t.reference))
    .map(t => [JSON.stringify([t.reference, tradeContent(t)]), t]));
  const issues = await checkExistingReferences(api, guard.journals, existing, [
    ...[...distinct.values()].map(t => ({ reference: t.reference, date: t.date, cash: tradeCashEur(t) })),
    ...statementConversions.map(c => ({ reference: c.reference, date: c.date, cash: null })),
  ], input.accounts);
  for (const [ref, issue] of issues) {
    gainsWarnings.push(fxReviewWarning(ref, fxReason("reference_journal_conflict",
      `${issue} Candidate journal id(s): ${existing.idsByRef.get(ref)!.join(", ")}.`)));
  }
  if (micro && guard.journals.some(j => !j.is_deleted && /^(?:LY:)?OR-/i.test(j.document_number?.trim() ?? "") &&
      !j.title?.endsWith("[efs_micro_abridged_cost]"))) {
    gainsWarnings.push("Earlier Lightyear orders do not show the micro cost method. Reconcile their purchase fees and carrying values before approving these entries. Earlier journals are not adjusted automatically.");
  }
  const gainsMap = micro || gainsRows === null ? new Map<string, CapitalGainsRow>() : matchSellsToCapitalGains(trades.filter(t => t.type === "Sell"), gainsRows, gainsWarnings, existingRefs);
  const journalsByDay = indexJournalsByDay(guard.journals);
  const ownRefCandidates = findOwnRefDateMismatches(
    journalsByDay, trades, t => t.reference, t => !existingRefs.has(t.reference), existing.journalIds,
  );
  const conversions = statementConversions.filter(c => !existingRefs.has(c.reference));
  const conversionDateMismatches = findOwnRefDateMismatches(
    journalsByDay, conversions, c => c.reference, () => true, existing.journalIds,
  );
  for (const [reference, ids] of conversionDateMismatches) ownRefCandidates.set(reference, ids);
  const heldConversions = new Map<string, FxReviewCode>([...conversionDateMismatches.keys()].map(reference => [reference, "reference_journal_date_mismatch"]));
  // FX warnings matter only for rows this run can still book: drop the
  // ones for skipped tickers and already-booked references, and count them.
  const suppressedWarnings = { already_booked: 0, skipped_ticker: 0 };
  // Value the USD-pool trades still to book (ECB rates frozen at the dry run, pool projection).
  // Pool valuation needs settlement amounts only. For a ledger-backed sale
  // the entire plan fails if its investment carrying amount cannot be proved.
  const readiness = poolCommandReadiness(trades, existingRefs, ownRefCandidates, gainsMap, ledger !== undefined);
  const poolTrades = readiness.pool;
  // A held USD sale must never fund a later purchase in the simulated pool.
  if (micro) for (const trade of poolTrades) {
    if (readiness.held.get(trade.reference) === "pool_sell_gains_unmatched") {
      readiness.held.set(trade.reference, "micro_sale_carrying_value");
    }
  }
  const fxOutcomes = frozen ?? (poolTrades.length > 0
    ? await resolveFrozenFxOutcomes(new Set(poolTrades.map(t => fxOutcomeKey("USD", t.date))), input.ecb)
    : {});
  // The timestamp identifies a candidate, but only the frozen ECB valuation
  // lets us corroborate its EUR proceeds. A rejected inflow cannot fund a buy.
  for (const trade of poolTrades) {
    if (trade.pool?.kind !== "sell_in" || readiness.held.has(trade.reference) || ledger) continue;
    const outcome = replayFrozenFx(fxOutcomes, "USD", trade.date);
    if (!outcome.ok) continue; // valuation will report the specific rate error
    const gross = usdCentsToEurCents(trade.pool.gross_usd_cents, outcome.rate.rate);
    const gain = gainsMap.get(trade.reference);
    if (!gain || gross === null || gain.proceeds_eur <= 0 ||
        !withinProceedsTolerance(gross / 100, gain.proceeds_eur, 0.02, IDENTITY_PROCEEDS_RELATIVE_BOUND)) {
      readiness.held.set(trade.reference, "pool_sell_proceeds_conflict");
    }
  }
  // USD rows this run does not book. They hold every later one, because its average cost depends on them.
  const leftOut = new Map<string, FxReviewReason>([
    ...listed.map(row => [row.reference, { ...fxReason("usd_pool_prerequisite_unbooked"), message: row.skip_reason! }] as const),
    ...extraction.trades.filter(t => t.pool && skipSet.has(t.ticker)).map(t => [t.reference, { ...fxReason("usd_pool_prerequisite_unbooked"), message: `skip_tickers leaves out ${wrapUntrustedOcr(t.ticker)}, which was traded for USD. Book it as well: take it out of skip_tickers.` }] as const),
  ]);
  const opening = input.poolKey && (poolTrades.length || conversions.length) ? await input.poolOpening?.(guard.journals) : undefined;
  await valuePoolTrades({
    verifyMixedHistory: input.verifyMixedHistory,
    api, store: input.store, key: input.poolKey, rows: input.reading?.rows ?? rows, pool: poolTrades, fxOutcomes, inLock: input.inLock, held: readiness.held,
    period: input.reading?.period ?? input.period, conversions, heldConversions, leftOut, opening,
  });
  // Rows waiting for the pool opening get one aggregated decision; their per-row text points to it (code kept).
  const isWaiting = (reason: FxReviewReason | null) => reason?.code === "usd_pool_checkpoint_missing";
  const waitingTrades = poolTrades.filter(t => isWaiting(t.fx_review_reason) && readiness.held.get(t.reference) !== "reference_conflict" && readiness.held.get(t.reference) !== "reference_journal_date_mismatch");
  const waitingConversions = conversions.filter(c => isWaiting(c.review_reason) && !ownRefCandidates.has(c.reference));
  const waitingDates = [...waitingTrades.map(t => t.date), ...waitingConversions.map(c => c.date)];
  const usdPoolOpening = waitingDates.length > 0 && openingWaits(opening)
    ? usdPoolOpeningDecision(opening, waitingDates, { account: input.accounts.broker_account, dimensionId: input.accounts.broker_dimension_id })
    : undefined;
  // With opening positions a held row ends the run, and its text is all that the answer has.
  if (usdPoolOpening && !ledger) {
    const wait: FxReviewReason = { ...fxReason("usd_pool_checkpoint_missing"), message: "Waits for the USD pool starting balance (one-time setup); see needs_decision." };
    for (const trade of waitingTrades) trade.fx_review_reason = wait;
    for (const conversion of waitingConversions) conversion.review_reason = wait;
  }
  // The start of the pool holds the USD of an earlier conversion, whether the books show it or not. It keeps nothing waiting.
  const earlier = conversions.filter(c => c.review_reason?.code === "usd_pool_before_opening" && !ownRefCandidates.has(c.reference));
  if (earlier.length) gainsWarnings.push(`${earlier.length} conversion(s) between EUR and USD up to the start of the USD pool have no entry of their own: ${earlier.slice(0, 10).map(c => `${wrapUntrustedOcr(c.reference)} (${c.date})`).join(", ")}. ` +
    "Earlier versions booked most conversions together with a trade or income. Check that the fees and EUR are in the books. Book a missing one by hand (create_journal, document_number LY: followed by its reference).");
  const poolRefs = new Set(poolTrades.map(t => t.reference));
  const ordinaryHolds = poolHoldsForOrdinaryRows(input.store, new Set(trades
    .filter(t => !existingRefs.has(t.reference) && !poolRefs.has(t.reference) && t.fx_review_reason === null)
    .map(t => t.reference)));
  for (const trade of trades) {
    const hold = ordinaryHolds.get(trade.reference);
    if (!hold) continue;
    trade.fx_review_reason = hold;
    gainsWarnings.push(fxReviewWarning(trade.reference, hold));
  }
  const relevantFxWarnings = extraction.warnings.filter(warning => {
    if (skipSet.has(warning.ticker)) { suppressedWarnings.skipped_ticker += 1; return false; }
    if (existingRefs.has(warning.reference)) { suppressedWarnings.already_booked += 1; return false; }
    if (listed.some(row => row.reference === warning.reference)) return false;
    return !poolRefs.has(warning.reference);
  });
  for (const trade of poolTrades) {
    // A held conflict / date-mismatch row gets its warning from the projection itself.
    const heldCode = readiness.held.get(trade.reference);
    if (trade.fx_review_reason !== null && heldCode !== "reference_conflict" && heldCode !== "reference_journal_date_mismatch") relevantFxWarnings.push({ reference: trade.reference, ticker: trade.ticker, text: fxReviewWarning(trade.reference, trade.fx_review_reason) });
  }
  // Prefixed duplicates bypass valuation, and bare-reference date conflicts
  // override its warning. Keep the original journal visible in either case.
  const loggedIds = new Map<string, number>();
  const key = input.poolKey;
  if (ownRefCandidates.size || existingRefs.size) {
    const journals = new Map(guard.journals.map(j => [j.id, j]));
    const records = input.store.read();
    if (records === null) gainsWarnings.push(USD_POOL_REVIEW_MESSAGES.usd_pool_unavailable);
    for (const event of statementReferences(records ?? []).values()) {
      if (event.journal_id === null) continue;
      if (ownRefCandidates.has(event.ref)) loggedIds.set(event.ref, event.journal_id);
      if (!existingRefs.has(event.ref)) continue;
      const current = journals.get(event.journal_id);
      if (!key || poolKeyId(key) !== poolKeyId(event.pool_key) || !current || conflictsWithLoggedEvent(event, current, "list")) {
        gainsWarnings.push(eventJournalGuidance(event.journal_id));
      }
    }
  }
  // What is neither a trade, income nor a conversion between EUR and USD.
  const converted = new Set([...statementConversions.map(c => c.reference), ...extraction.consumedConversionRefs,
    ...extractDistributions(rows, tradeReservedConversionRefs(rows, extraction)).consumedConversionRefs]);
  const unsupported = new Set(statementPool(rows).events.filter(event => event.role === "unsupported").map(event => event.ref));
  const other = [...new Map(rows.filter(row => unsupported.has(row.reference) || (row.type === "Conversion" && !converted.has(row.reference) && !closed({ reference: row.reference, date: statementDay(row.date) ?? "" }))).map(row => [row.reference, row])).values()];
  const otherBooked = resolveExistingRefs(guard.journals, other.map(row => ({ reference: row.reference, date: statementDay(row.date) ?? "" }))).refs;
  const byHand = other.filter(row => !otherBooked.has(row.reference));
  if (byHand.length) gainsWarnings.push(`${byHand.length} movement(s) that these tools cannot book: ${byHand.slice(0, 10).map(row => `${wrapUntrustedOcr(row.reference)} (${row.type}, ${row.date.slice(0, 10)})`).join(", ")}. Check them with the owner and book them by hand (create_journal, document_number LY: followed by the reference).`);
  const projection = computeTradesProjection({
    trades, gainsMap, existingRefs, ownRefCandidates, loggedIds, reporting_method: input.reporting_method, gains_method: input.gains_method, ledger,
    seedWarnings: [...relevantFxWarnings.map(warning => warning.text), ...gainsWarnings],
    gainsRows,
    ...input.accounts, poolKey: input.poolKey, conversions: conversions.filter(c => !earlier.includes(c)),
  });
  projection.suppressedWarnings = suppressedWarnings;
  if (listed.length) {
    const date = (entry: TradesProjection["planned"][number]) => entry.kind === "command" ? entry.command.date : entry.row.date;
    projection.planned = [...listed.map(row => ({ kind: "result" as const, row })), ...projection.planned].sort((a, b) => date(a).localeCompare(date(b)));
    projection.totalTrades += listed.filter(row => row.type !== "Conversion").length;
    const open = listed.filter(row => row.status !== "duplicate");
    if (open.length) projection.warnings.push(`${open.length} movement(s) on days that this source may not book were not recognised as booked: ${[...new Set(open.map(row => row.skip_reason))].slice(0, 5).join(" ")}`);
  }
  if (usdPoolOpening) projection.usdPoolOpening = usdPoolOpening;
  if (opening && openingRecords(opening).length && !openingWaits(opening) && projection.commands.some(command => command.poolEvent)) {
    projection.poolOpening = openingRecords(opening);
    projection.warnings.unshift(...openingLines(opening));
  }
  const poolRows = toPoolStatementRows(rows);
  for (const command of projection.commands) if (command.poolEvent) command.poolEvent = withPoolSource(command.poolEvent, poolRows);
  return { projection, fxOutcomes, guard };
}
