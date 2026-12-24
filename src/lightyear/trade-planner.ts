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
  type TradesProjection,
} from "./trade-projection.js";
import { classifyTradeIntrinsicReadiness, extractTrades, fxReviewWarning } from "./trade-extraction.js";
import { BookingGuard } from "../booking-guard.js";
import { extractPoolConversions, valuePoolTrades } from "./trade-valuation.js";
import { checkExistingReferences, findOwnRefDateMismatches, indexJournalsByDay, resolveExistingRefs } from "./journal-matching.js";
import { fxReason, normalizedCurrency, type FxReviewCode, type FxReviewReason } from "./fx.js";
import { USD_POOL_OPENING_WAITING_MESSAGE, usdPoolOpeningDecision } from "./pool-barrier.js";
import { toPoolStatementRows, withPoolSource } from "./statement-events.js";
import { poolHoldsForOrdinaryRows } from "./pool-records.js";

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
  fundingTickers: ReadonlySet<string>;
  poolKey: PoolKey | null;
  period: { from: string; to: string } | null;
  /** Execute: the plan's frozen ECB outcomes (never refetched). */
  frozen?: FrozenFxOutcomes;
  ecb?: EcbRateDeps;
  inLock: boolean;
  /** Read-only cost comparison only: EUR→USD conversions already in the simulated pool. */
  conversionsIn?: ReadonlySet<string>;
  accounts: {
    investment_account: number; investment_dimension_id?: number; broker_account: number; broker_dimension_id?: number;
    gainAccount: number; lossAccount: number; feeAccount: number; fxAccount: number;
  };
}

/** The trades projection of one run: existing-journal checks, FIFO match, USD-pool valuation, journals. */
export async function planLightyearTrades(input: LightyearTradesPlanInput): Promise<{ projection: TradesProjection; fxOutcomes: FrozenFxOutcomes; guard: BookingGuard }> {
  const { api, rows, skipSet, fundingTickers, gainsRows, frozen } = input;
  if (input.cost_basis !== undefined && (!input.reporting_method || gainsRows !== null)) {
    throw new CostBasisError("Select the reporting method and supply reconciled opening lots without a broker gains file.");
  }
  const ledger = input.cost_basis === undefined ? undefined : new CostBasisLedger(input.cost_basis, input.period, rows, skipSet);
  const extraction = extractTrades(rows, { fundingTickers });
  const trades = extraction.trades.filter(t => !skipSet.has(t.ticker));
  const gainsWarnings: string[] = [];
  const guard = await BookingGuard.load(api);
  // USD→EUR conversions no trade or distribution claims relieve the pool (plan Q4).
  const statementConversions = extractPoolConversions(rows, extraction, fundingTickers);
  const existing = resolveExistingRefs(guard.journals, [
    ...trades.map(t => ({ reference: t.reference, date: t.date })),
    ...statementConversions.map(c => ({ reference: c.reference, date: c.date })),
  ]);
  const existingRefs = existing.refs;
  if (ledger && trades.some(t => existingRefs.has(t.reference))) {
    throw new CostBasisError("The statement contains earlier bookings. Reconcile them and restart with the following period's opening positions.");
  }
  const micro = input.reporting_method === "efs_micro_abridged_cost";
  // Pool events have their own journal evidence. Ordinary statement cash
  // can be checked even when an old sale's FIFO report is unavailable.
  const distinct = new Map(trades.filter(t => existingRefs.has(t.reference))
    .map(t => [JSON.stringify([t.reference, tradeContent(t)]), t]));
  const issues = await checkExistingReferences(api, guard.journals, existing, [
    ...[...distinct.values()].map(t => {
      const readiness = classifyTradeIntrinsicReadiness(t);
      const cash = t.pool || readiness.kind !== "ready" ? null : t.type === "Buy"
        ? -(t.eur_amount + t.fx_fee_eur)
        : t.eur_amount - (normalizedCurrency(t.ccy) === "EUR" ? readiness.converted_trade_fee_eur : 0);
      return { reference: t.reference, date: t.date, cash };
    }),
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
  await valuePoolTrades({
    verifyMixedHistory: input.verifyMixedHistory,
    api, store: input.store, key: input.poolKey, rows, extraction, pool: poolTrades, fundingTickers, fxOutcomes, inLock: input.inLock, held: readiness.held,
    period: input.period, conversions, heldConversions, conversionsIn: input.conversionsIn,
  });
  // Rows waiting for the pool opening get one aggregated decision; their per-row text points to it (code kept).
  const isWaiting = (reason: FxReviewReason | null) => reason?.code === "usd_pool_checkpoint_missing";
  const waitingTrades = poolTrades.filter(t => isWaiting(t.fx_review_reason) && readiness.held.get(t.reference) !== "reference_conflict" && readiness.held.get(t.reference) !== "reference_journal_date_mismatch");
  const waitingConversions = conversions.filter(c => isWaiting(c.review_reason) && !ownRefCandidates.has(c.reference));
  const waitingDates = [...waitingTrades.map(t => t.date), ...waitingConversions.map(c => c.date)];
  const usdPoolOpening = waitingDates.length > 0
    ? usdPoolOpeningDecision(rows, guard.journals, waitingDates, { account: input.accounts.broker_account, dimensionId: input.accounts.broker_dimension_id })
    : undefined;
  if (usdPoolOpening) {
    const waiting: FxReviewReason = { code: "usd_pool_checkpoint_missing", message: USD_POOL_OPENING_WAITING_MESSAGE };
    for (const trade of waitingTrades) trade.fx_review_reason = waiting;
    for (const conversion of waitingConversions) conversion.review_reason = waiting;
  }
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
    return !poolRefs.has(warning.reference);
  });
  for (const trade of poolTrades) {
    // A held conflict / date-mismatch row gets its warning from the projection itself.
    const heldCode = readiness.held.get(trade.reference);
    if (trade.fx_review_reason !== null && heldCode !== "reference_conflict" && heldCode !== "reference_journal_date_mismatch") relevantFxWarnings.push({ reference: trade.reference, ticker: trade.ticker, text: fxReviewWarning(trade.reference, trade.fx_review_reason, trade.conversion_ref ?? undefined) });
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
  const projection = computeTradesProjection({
    trades, gainsMap, existingRefs, ownRefCandidates, loggedIds, reporting_method: input.reporting_method, gains_method: input.gains_method, ledger,
    seedWarnings: [...relevantFxWarnings.map(warning => warning.text), ...gainsWarnings],
    gainsRows,
    ...input.accounts, poolKey: input.poolKey, conversions,
  });
  projection.suppressedWarnings = suppressedWarnings;
  if (usdPoolOpening) projection.usdPoolOpening = usdPoolOpening;
  const poolRows = toPoolStatementRows(rows);
  for (const command of projection.commands) if (command.poolEvent) command.poolEvent = withPoolSource(command.poolEvent, poolRows);
  return { projection, fxOutcomes, guard };
}
