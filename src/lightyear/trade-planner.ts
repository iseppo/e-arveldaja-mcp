import { isRateDayFor } from "../fx/target-days.js";
import { wrapUntrustedOcr } from "../mcp-json.js";
import type { AccountFact, SaleCostFact } from "./account-facts.js";
import { CostBasisError, lotsDigest, MAX_LOTS, requireKnownMovements, type CostBasisSummary, type CostMethod, type OrderCostBasis } from "./cost-basis.js";
import type { State } from "./coverage.js";
import { parseLightyearDate, type CapitalGainsRow } from "./csv.js";
import { feeMethodOn, type FeePolicy } from "./fee-method.js";
import { fxReason, KNOWN_CASH_EQUIVALENT_TICKERS, moneyToSafeCents, normalizedCurrency, type FxReviewReason } from "./fx.js";
import { replayPositions, type Opening, type Positions } from "./positions.js";
import type { Replay } from "./replay.js";
import type { Run } from "./run.js";
import { selected, type BookingPeriod } from "./settlement.js";
import { classifyTradeIntrinsicReadiness, extractTrades, fxReviewWarning, type InvestmentTrade } from "./trade-extraction.js";
import { computeTradesProjection, IDENTITY_PROCEEDS_RELATIVE_BOUND, matchSellsToCapitalGains, withinProceedsTolerance, type TradeResultRow, type TradesProjection } from "./trade-projection.js";
import { ecbValue, extractPoolConversions, valueConversion, valueTrade, type PoolConversion } from "./trade-valuation.js";
import { usdCentsToEurCents } from "./usd-pool.js";

/** Inputs of one trades run after its files are read (shared by book_lightyear_trades and the rebuild). */
export interface LightyearTradesPlanInput {
  run: Run;
  /** The days to book. */
  period: BookingPeriod;
  /** Confirmed positions, for a calculated cost. */
  opening?: Opening;
  /** Where purchase fees go. Without it the caller must not book a purchase with a fee. */
  reporting_method?: FeePolicy;
  /** Parsed capital-gains rows; null without a gains file. */
  gainsRows: CapitalGainsRow[] | null;
  gains_method?: CostMethod;
  skipSet: ReadonlySet<string>;
  /** Why something of a day must not be booked by this plan, with the entries that it is about. */
  hold?: (date: string, isTrade: boolean) => { message: string; ids: number[] } | undefined;
  accounts: {
    investment_account: number; investment_dimension_id?: number; broker_account: number; broker_dimension_id?: number;
    gainAccount: number; lossAccount: number; feeAccount: number; fxAccount: number;
  };
}

type Row = InvestmentTrade | PoolConversion;
const wrap = (text: string) => wrapUntrustedOcr(text) ?? "", isTrade = (row: Row): row is InvestmentTrade => "ticker" in row;

/** Movements that something books already, or that wait for the owner. */
function listedRow(row: Row, state: State): TradeResultRow {
  const base = { reference: row.reference, ticker: isTrade(row) ? row.ticker : "", type: isTrade(row) ? row.type : "Conversion", date: row.date, eur_amount: 0 };
  if (state.state === "disputed") return { ...base, status: "skipped", skip_reason: state.message, ...(state.ids.length ? { candidate_journal_ids: state.ids } : {}) };
  const ids = state.state === "booked" ? state.ids : [];
  return { ...base, status: "duplicate", ...(ids.length === 1 ? { journal_id: ids[0]! } : {}), skip_reason: `Entry ${ids.join(" and ")}${state.state === "booked" && state.by === "owner" ? ", made by hand, books it (the owner's answer)" : " books it"}.` };
}

export function investmentDebit(trade: InvestmentTrade, rates: Run["rates"], isMicro = false): number | undefined {
  if (trade.pool) { const value = ecbValue(trade, rates); return "code" in value ? undefined : isMicro ? value.total : value.total - value.fee; }
  const ready = classifyTradeIntrinsicReadiness(trade);
  return ready.kind === "ready" ? Math.round(trade.eur_amount * 100) - (isMicro ? 0 : Math.round(ready.converted_trade_fee_eur * 100)) : undefined;
}

/** What each open movement is worth, which of them can be booked now, and their journals. */
export function planLightyearTrades(input: LightyearTradesPlanInput): TradesProjection & { replay: Replay } {
  const { run, period, opening, reporting_method, gainsRows, skipSet, accounts } = input;
  if (opening && (!reporting_method || gainsRows !== null)) throw new CostBasisError("Select the reporting method and supply reconciled opening lots without a broker gains file.");
  const { of } = run.coverage, warnings: string[] = [], isMicro = (date: string) => feeMethodOn(reporting_method, date) === "efs_micro_abridged_cost";
  const inPeriod = (row: Pick<Row, "date" | "reference">) => selected(period, run.since, row);
  // A row without a name or a day is shown each time, whatever its period.
  const rows = [...run.rows, ...run.odd.map((row, index) => ({ ...row, row_index: run.rows.length + index }))], odd = new Set(run.odd.map(row => row.reference));
  if (opening) requireKnownMovements(rows.filter(row => parseLightyearDate(row.date) > run.since));
  const extraction = extractTrades(rows), isOdd = (row: Row) => row.reference.trim() === "" || odd.has(row.reference);
  // A USD cash fund is part of the kept USD, whatever skip_tickers says.
  const isFund = (trade: InvestmentTrade) => trade.cash_equivalent && normalizedCurrency(trade.ccy) === "USD", isLeftOut = (trade: InvestmentTrade) => skipSet.has(trade.ticker) && !isFund(trade);
  const all = extraction.trades.filter(trade => !isFund(trade)), trades = all.filter(trade => !isLeftOut(trade) && (isOdd(trade) || inPeriod(trade))), allConversions = extractPoolConversions(run.rows), conversions = allConversions.filter(inPeriod);
  const funds = all.filter(trade => isLeftOut(trade) && inPeriod(trade) && of(trade.reference).state === "open" && !KNOWN_CASH_EQUIVALENT_TICKERS.has(trade.ticker));
  if (funds.length) warnings.push(`${funds.length} trade(s) are left out because of skip_tickers and are not booked: ${funds.slice(0, 10).map(trade => `${wrap(trade.reference)} (${trade.date} ${trade.type} ${wrap(trade.ticker)})`).join(", ")}${funds.length > 10 ? `, and ${funds.length - 10} more` : ""}.`);
  if (run.coverage.journals.some(journal => isMicro(journal.effective_date?.slice(0, 10) ?? "") && /^(?:LY:)?OR-/i.test(journal.document_number?.trim() ?? "") && !journal.title?.endsWith("[efs_micro_abridged_cost]"))) {
    warnings.push("Earlier Lightyear orders do not show the micro cost method. Reconcile their purchase fees and carrying values before approving these entries. Earlier journals are not adjusted automatically.");
  }

  const isOpen = (row: Row) => isOdd(row) || of(row.reference).state === "open";
  const open = trades.filter(isOpen), openConversions = conversions.filter(isOpen);
  const booked = new Set(all.filter(trade => of(trade.reference).state === "booked").map(trade => trade.reference));
  const reported = trades.filter(trade => trade.type === "Sell" && !isMicro(trade.date));
  const gains = gainsRows === null || (!reported.length && isMicro(period.to)) ? new Map<string, CapitalGainsRow>() : matchSellsToCapitalGains(reported, gainsRows, warnings, booked);

  // 1. Why a movement cannot be booked, whatever is before it.
  const held = new Map<string, FxReviewReason>(), values = new Map<string, Exclude<ReturnType<typeof ecbValue>, FxReviewReason>>();
  const stopped = new Map([...trades, ...conversions].flatMap(row => { const hold = isOpen(row) ? input.hold?.(row.date, isTrade(row)) : undefined; return hold ? [[row.reference, hold] as const] : []; }));
  const why = (trade: InvestmentTrade): FxReviewReason | undefined => {
    const stop = stopped.get(trade.reference);
    if (stop) return { ...fxReason("reference_journal_conflict"), message: stop.message };
    if (isLeftOut(trade)) return trade.pool ? { ...fxReason("usd_pool_prerequisite_unbooked"), message: `skip_tickers leaves out ${wrap(trade.ticker)}, which was traded for USD. Book it as well: take it out of skip_tickers.` } : undefined;
    if (opening && !trade.cash_equivalent && trade.date <= opening.as_of) return { ...fxReason("cost_basis_unresolved"), message: `The confirmed positions are those of ${opening.as_of}, so an order up to that day changes nothing any more. Confirm a new start (book_lightyear_fx_revaluation, mode "opening") with positions that fit the books.` };
    if (!trade.pool) {
      const ready = classifyTradeIntrinsicReadiness(trade);
      return ready.kind === "ready" ? undefined : ready.reason;
    }
    const value = ecbValue(trade, run.rates);
    if ("code" in value) return value;
    if (!isRateDayFor(value.ecb.rate_date, trade.date)) return fxReason("ecb_rate_day_missing");
    values.set(trade.reference, value);
    if (trade.pool.kind === "buy_relief" || opening) return undefined;
    const gain = gains.get(trade.reference);
    if (gain && moneyToSafeCents(gain.cost_basis_eur) === null) return fxReason("trade_amount_conflict");
    if (!gain) return fxReason(isMicro(trade.date) ? "micro_sale_carrying_value" : "pool_sell_gains_unmatched");
    const gross = usdCentsToEurCents(trade.pool.gross_usd_cents, value.ecb.rate);
    return gross === null || gain.proceeds_eur <= 0 || !withinProceedsTolerance(gross / 100, gain.proceeds_eur, 0.02, IDENTITY_PROCEEDS_RELATIVE_BOUND) ? fxReason("pool_sell_proceeds_conflict") : undefined;
  };
  // An open order of another period says only that it is not booked.
  for (const trade of all) if (isOpen(trade) && (isLeftOut(trade) || trades.includes(trade))) { const reason = why(trade); if (reason) held.set(trade.reference, reason); }
  for (const conversion of allConversions) {
    const stop = stopped.get(conversion.reference), reason = stop ? { ...fxReason("reference_journal_conflict"), message: stop.message } : conversion.review_reason;
    if (reason) held.set(conversion.reference, reason);
  }

  // 2. What depends on what is before it: the average cost of the USD, and the cost of the sold securities.
  const rowOf = new Map(rows.map(row => [row.reference, row]));
  const debitOf = (trade: InvestmentTrade) => investmentDebit(trade, run.rates, isMicro(trade.date));
  const orders = all.filter(trade => !isOdd(trade)).map(trade => ({ trade, row: rows[trade.row_index]! }));
  let replay: Replay, positions: Positions | undefined;
  for (;;) {
    const planned = new Set([...open, ...openConversions].filter(row => {
      if (held.has(row.reference)) return false;
      if (opening || !isTrade(row) || row.type !== "Sell" || row.cash_equivalent) return true;
      const gain = gains.get(row.reference);
      return gain && moneyToSafeCents(gain.cost_basis_eur) !== null;
    }).map(row => row.reference)), before = held.size;
    replay = run.replay(planned, held);
    for (const reference of planned) { const valued = replay.of(reference); if (valued?.ok === false) held.set(reference, valued.reason); }
    {
      positions = replayPositions({ opening, since: run.since, orders, debitOf, coverage: run.coverage, failed: replay.failed, planned, held: new Map([...held].map(([key, reason]) => [key, reason.message])),
        ...accounts, through: period.to });
      for (const reference of planned) { const cost = positions.of(reference); if (cost?.ok === false && !held.has(reference)) held.set(reference, { ...fxReason("cost_basis_unresolved"), message: cost.message }); }
    }
    if (held.size === before) break;
  }

  // 3. The amounts of what can be booked.
  const costs = new Map<string, OrderCostBasis>();
  for (const trade of open) {
    const reason = held.get(trade.reference), valued = replay.of(trade.reference), value = values.get(trade.reference), cost = positions?.of(trade.reference);
    if (reason) trade.fx_review_reason = reason; else if (value && valued?.ok) valueTrade(trade, value, valued.eur);
    if (cost?.ok) costs.set(trade.reference, cost.basis);
    if (trade.fx_review_reason) warnings.push(fxReviewWarning(trade.reference, trade.fx_review_reason));
  }
  // A dispute prevents valuation, but the statement's own arithmetic can
  // already be wrong. Keep that warning alongside the reason for the hold.
  for (const trade of trades) {
    if (trade.fx_review_reason?.code === "trade_amount_conflict" && !isOdd(trade) && of(trade.reference).state === "disputed")
      warnings.push(fxReviewWarning(trade.reference, trade.fx_review_reason));
  }
  for (const conversion of openConversions) { const valued = replay.of(conversion.reference); conversion.review_reason = held.get(conversion.reference) ?? null; if (valued?.ok && !conversion.review_reason) valueConversion(conversion, valued.eur); }
  warnings.push(...replay.notes, ...positions?.notes ?? [], ...run.coverage.notes);
  const unbookable = [...run.coverage.movements.values()].filter(row => row.kind === "other" && inPeriod(row) && of(row.reference).state === "open" && !allConversions.some(conversion => conversion.reference === row.reference));
  if (unbookable.length) warnings.push(`${unbookable.length} movement(s) that these tools cannot book: ${unbookable.slice(0, 10).map(row => `${wrap(row.reference)} (${rowOf.get(row.reference)?.type ?? ""}, ${row.date})`).join(", ")}. Check them with the owner and book them by hand (create_journal), then answer own_entries.`);

  const projection = computeTradesProjection({
    trades: open, gainsMap: gains, reporting_method, gains_method: input.gains_method, ...(opening ? { costs } : {}),
    seedWarnings: warnings, gainsRows, ...accounts, conversions: openConversions,
  });
  for (const entry of projection.planned) if (entry.kind === "result") { const ids = stopped.get(entry.row.reference)?.ids; if (ids?.length) entry.row.candidate_journal_ids = ids; }
  projection.suppressedWarnings = { already_booked: extraction.trades.filter(trade => replay.state(trade.reference).state === "booked" && inPeriod(trade)).length, skipped_ticker: extraction.trades.filter(trade => skipSet.has(trade.ticker) && inPeriod(trade) && !booked.has(trade.reference)).length };
  const listed = [...trades, ...conversions].filter(row => !isOpen(row)).map(row => listedRow(row, replay.state(row.reference)));
  projection.duplicates = listed.filter(row => row.status === "duplicate").map(({ reference, ticker, date }) => ({ reference, ticker, date }));
  if (listed.length) {
    const dateOf = (entry: TradesProjection["planned"][number]) => entry.kind === "command" ? entry.command.date : entry.row.date;
    projection.planned = [...listed.map(row => ({ kind: "result" as const, row })), ...projection.planned].sort((a, b) => dateOf(a).localeCompare(dateOf(b)));
    projection.totalTrades += listed.filter(row => row.type !== "Conversion").length;
    const waiting = listed.filter(row => row.status !== "duplicate"), isAsked = (row: TradeResultRow) => { const state = of(row.reference); return state.state === "disputed" && state.asked === true; };
    const asked = waiting.filter(isAsked), closed = waiting.filter(row => !isAsked(row));
    if (asked.length) projection.warnings.push(`${asked.length} movement(s) wait for the owner's answer about entries made by hand. See needs_decision.`);
    if (closed.length) projection.warnings.push(`${closed.length} movement(s) are held: ${[...new Set(closed.map(row => row.skip_reason))].slice(0, 5).join(" ")}`);
  }
  if (run.coverage.questions.length) projection.ownEntries = run.coverage.questions;
  if (opening && positions) {
    if (positions.lots.length > MAX_LOTS) throw new CostBasisError(`More than ${MAX_LOTS} lots are left at the end of the period, which cannot be carried on. Review the portfolio separately.`);
    if (positions.open) projection.warnings.push(`The closing positions are not known yet. ${positions.open}`);
    else projection.cost_basis = { method: opening.method, as_of: opening.as_of, reconciliation_id: opening.reconciliation_id, through: period.to, closing_lots: positions.lots, closing_sha256: lotsDigest(positions.lots) } satisfies CostBasisSummary;
  }
  const saleCosts = projection.commands.flatMap((command): SaleCostFact[] => command.tradeType === "Sell" && !command.at_par && !command.cost_basis && command.resultRow.cost_basis !== undefined
    ? [{ ...run.scope, kind: "sale_cost", key: command.reference, day: command.date, method: input.gains_method ?? "fifo", cost_cents: Math.round(command.resultRow.cost_basis * 100) }] : []);
  projection.facts = [...saleCosts satisfies AccountFact[], ...(opening ? [{ ...run.scope, kind: "lots" as const, ...opening }] : [])];
  return { ...projection, replay };
}
