import { isPosting } from "./journal-evidence.js";
import { z } from "zod";
import { dayAfter, dayBefore } from "../financial-period.js";
import { wrapUntrustedOcr } from "../mcp-json.js";
import { exactDecimal } from "../money-cents.js";
import { isStrictDate } from "../strict-date.js";
import { fxOutcomeKey, replayApplicableFx, resolveFrozenFxRange, type EcbRateDeps, type FrozenFxOutcomes } from "../fx/ecb-rates.js";
import { isRateDayFor } from "../fx/target-days.js";
import { lightyearTimestampSeconds, parseLightyearDate, type AccountStatementRow } from "./csv.js";
import { CostBasisError, COST_METHOD_NAMES, costBasisSchema, decimal, holdingsFromLots, lotsDigest, requireKnownMovements, splitShape, units, validStatementOrder, type CostBasisSummary, type CostMethod } from "./cost-basis.js";
import { withDealtRates } from "./dealt-rates.js";
import { extractDistributions } from "./distribution-extraction.js";
import { dollarExchanges } from "./exchange-fees.js";
import type { FeePolicy } from "./fee-method.js";
import { KNOWN_CASH_EQUIVALENT_TICKERS, normalizedCurrency } from "./fx.js";
import { isMovementKey } from "./movement-key.js";
import { LOGGED_POOL_ROLES, type StatementPoolEvent } from "./pool-statement.js";
import type { Opening } from "./positions.js";
import { simulateLightyearBookings, type RebuildAccounts } from "./rebuild.js";
import { incomeRates } from "./run.js";
import { openingReplayRows } from "./statement-cash.js";
import { statementPool } from "./statement-events.js";
import { extractTrades, tradeReservedConversionRefs, type InvestmentTrade } from "./trade-extraction.js";
import { entriesOfPurchases, unclearEntries, type Books } from "./trade-planner.js";
import type { TradeCommand } from "./trade-projection.js";
import { extractPoolConversions } from "./trade-valuation.js";
import { replayUsdOpening } from "./usd-pool.js";

export const costComparisonSchema = z.object({
  to: costBasisSchema.shape.method.describe("The method considered instead of the current one."),
  through: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe("Compare holdings at the end of this day, normally the last day of a financial year."),
  reporting_method: z.enum(["efs_micro_abridged_cost", "efs_fair_value"]).describe("efs_micro_abridged_cost: purchase fee into the share's cost. efs_fair_value: purchase fee into expenses. Use the choice saved by book_lightyear_trades, or ask the owner."),
  complete_history_confirmed: z.literal(true).describe("The statement starts before the account's first purchase and nothing is missing."),
  no_valuation_adjustments_confirmed: z.literal(true).describe("Apart from the splits listed here, no split, transfer of securities, impairment, revaluation or other carrying amount change is missing from this statement."),
  ...splitShape,
}).strict();
type Options = z.infer<typeof costComparisonSchema>;
type Year = { from: string; to: string };
type FinancialYear = Year & { source: string };

const skip = KNOWN_CASH_EQUIVALENT_TICKERS;
/** Any distinct numbers: the simulated postings are discarded. Only carrying amounts and results are read. */
const accounts: RebuildAccounts = {
  investment_account: 1, broker_account: 2, gain_account: 3, loss_account: 4, trade_fee_account: 5, fx_account: 6,
  income_account: 7, interest_account: 7, fund_distribution_account: 7, reward_account: 7, tax_account: 8, distribution_fee_account: 9,
};
const REMEDY = " The comparison is not available for this statement. Ask the accountant about the effect of a change.";

function checkSplits(splits: NonNullable<Options["splits"]>, through: string): void {
  const seen = new Set<string>();
  for (const { isin, first_day } of splits) {
    if (!isStrictDate(first_day)) throw new CostBasisError(`${first_day} is not a calendar date. Check the split of ${isin}.`);
    if (first_day > through) throw new CostBasisError(`The split of ${isin} on ${first_day} is after ${through}, so it does not belong in this comparison. Leave it out.`);
    if (seen.has(isin + first_day)) throw new CostBasisError(`The split of ${isin} on ${first_day} is listed twice. List it once.`);
    seen.add(isin + first_day);
  }
}

const byTime = (a: AccountStatementRow, b: AccountStatementRow) => lightyearTimestampSeconds(a.date)! - lightyearTimestampSeconds(b.date)!;
const signedShares = (row: AccountStatementRow) => units(row.quantity_text ?? String(row.quantity)) * (row.type === "Buy" ? 1n : -1n);

/** A split changes share units, never the EUR amount of an order or lot. */
export function splitQuantity(quantity: string, { isin, first_day, new_shares, old_shares }: NonNullable<Options["splits"]>[number]): string {
  const scaled = units(quantity) * BigInt(new_shares);
  if (scaled % BigInt(old_shares)) throw new CostBasisError(`The split of ${isin} on ${first_day} leaves a fraction of a share. Check the ratio.` + REMEDY);
  return decimal(scaled / BigInt(old_shares));
}

/** Only restate the open position. An earlier round trip has no shares left to split. */
export function withSplits(rows: AccountStatementRow[], splits: Options["splits"] = []): AccountStatementRow[] {
  return [...splits].sort((a, b) => a.first_day.localeCompare(b.first_day)).reduce((current, split) => {
    const { isin, first_day, new_shares, old_shares } = split;
    const earlier = current.filter(row => row.isin === isin && (row.type === "Buy" || row.type === "Sell") && parseLightyearDate(row.date) < first_day).sort(byTime);
    if (!earlier.length) throw new CostBasisError(`The statement has no trades in ${isin} before ${first_day}. Check the split.`);
    const open = new Set<AccountStatementRow>();
    let held = 0n;
    for (const row of earlier) {
      held += signedShares(row);
      open.add(row);
      if (held === 0n) open.clear();
    }
    if (!open.size) return current;
    // Only the shares held at the split have to divide exactly. An order that does not takes the change of the
    // exact holding in billionths of a share, so the earlier sales and the holding still add up.
    if (held < 0n) throw new CostBasisError(`The statement sells more ${isin} than it buys before ${first_day}. Check missing orders and earlier splits.`);
    splitQuantity(decimal(held), split);
    const quantities = new Map<AccountStatementRow, bigint>(), restated = (shares: bigint) => (shares * BigInt(new_shares) * 2n + BigInt(old_shares)) / (BigInt(old_shares) * 2n);
    held = 0n;
    for (const row of open) {
      const before = restated(held);
      held += signedShares(row);
      const change = restated(held) - before;
      quantities.set(row, change < 0n ? -change : change);
    }
    return current.map(row => {
      if (!open.has(row)) return row;
      const quantity_text = decimal(quantities.get(row)!);
      return { ...row, quantity_text, quantity: Number(quantity_text), price_per_share: row.price_per_share * old_shares / new_shares };
    });
  }, rows);
}

/** The printed price in exact units, in shares after all listed splits: `price / divisor`. */
function exactPrice(row: AccountStatementRow, splits: NonNullable<Options["splits"]>) {
  const later = splits.filter(split => split.isin === row.isin && parseLightyearDate(row.date) < split.first_day);
  const price = exactDecimal(row.price_per_share);
  if (!price || price.units <= 0n) throw new CostBasisError("Check the original share price.");
  return { price: price.units * later.reduce((product, split) => product * BigInt(split.old_shares), 1n),
    divisor: later.reduce((product, split) => product * BigInt(split.new_shares), 10n ** BigInt(price.scale)) };
}

function priceJump(previous: AccountStatementRow, current: AccountStatementRow, splits: NonNullable<Options["splits"]> = []) {
  const a = exactPrice(previous, splits), b = exactPrice(current, splits);
  const old = a.price * b.divisor, now = b.price * a.divisor;
  return old * 10n >= now * 18n || now * 10n >= old * 18n;
}
const quote = (order: AccountStatementRow) => `${order.price_per_share} ${normalizedCurrency(order.ccy)} on ${parseLightyearDate(order.date)}`;

/** A saved reconciliation does not confirm later corporate actions. Remember
 * a jump on a purchase too, but only interrupt a sale from that position. */
export function savedSaleSplitReview(rows: readonly AccountStatementRow[], opening: Opening, commands: readonly TradeCommand[], isReviewed: boolean): string | undefined {
  const sales = commands.filter(command => command.tradeType === "Sell" && command.cost_basis);
  if (!sales.length) return;
  const references = new Set(sales.map(command => command.reference)), securities = new Set(sales.map(command => command.isin));
  const balances = new Map<string, bigint>(), last = new Map<string, AccountStatementRow>(), questions = new Map<string, string>();
  const originals = new Map(opening.lots.map(lot => [lot.reference, lot]));
  const isIntact = (lot: Opening["lots"][number], row: AccountStatementRow) => row.type === "Buy" && lot.isin === row.isin &&
    lot.acquired_on === parseLightyearDate(row.date) && units(lot.quantity) === signedShares(row);
  for (const lot of opening.lots) balances.set(lot.isin, (balances.get(lot.isin) ?? 0n) + units(lot.quantity));
  const trades = rows.filter(row => securities.has(row.isin) && !skip.has(row.ticker) && validStatementOrder(row)).sort(byTime);
  for (const row of trades) {
    const { isin } = row, before = last.get(isin), held = balances.get(isin) ?? 0n;
    if (parseLightyearDate(row.date) <= opening.as_of) {
      // Only carry the last historical quote across reconciliation when the
      // purchase survives intact. Adjusted and partial lots give no price.
      // A lot of a reviewed close can carry the printed order number, which Lightyear MCP does not show.
      const lot = originals.get(row.reference) ?? (isReviewed ? opening.lots : []).find(other => !isMovementKey(other.reference) && isIntact(other, row));
      if (lot && isIntact(lot, row)) last.set(isin, row);
      else last.delete(isin);
      continue;
    }
    if (held > 0n && before && normalizedCurrency(before.ccy) === normalizedCurrency(row.ccy) && priceJump(before, row)) {
      questions.set(isin, `${row.ticker} (${isin}) traded at ${quote(before)} and then at ${quote(row)}.`);
    }
    const question = questions.get(isin);
    if (question && references.has(row.reference)) return question + " Ask the owner whether there was a split.";
    const remaining = held + signedShares(row);
    if (remaining === 0n) questions.delete(isin);
    balances.set(isin, remaining);
    last.set(isin, row);
  }
}

/** Lightyear shows splits nowhere. A sale beyond the holding or a price jump while shares are held is a question for the owner, never an answer. */
export function refuseUnexplainedSplit(rows: AccountStatementRow[], printed: ReadonlyMap<number, AccountStatementRow>, options: Pick<Options, "splits" | "no_split_isins">): void {
  const last = new Map<string, { row: AccountStatementRow; held: bigint }>();
  const orders = rows.filter(row => (row.type === "Buy" || row.type === "Sell") && !skip.has(row.ticker) && validStatementOrder(row) && !options.no_split_isins?.includes(row.isin))
    .sort(byTime);
  for (const row of orders) {
    const before = last.get(row.isin);
    const held = (before?.held ?? 0n) + signedShares(row);
    if (before && before.held > 0n) {
      if (held < 0n || priceJump(printed.get(before.row.row_index)!, printed.get(row.row_index)!, options.splits)) {
        throw new CostBasisError(`${row.ticker} (${row.isin}) traded at ${quote(before.row)} and then at ${quote(row)}` + (held < 0n ? ", and more was sold than was held" : "") +
          ". Lightyear's statement does not show share splits. Ask the owner whether there was one. List it in splits, or the security in no_split_isins if there was none.");
      }
    }
    last.set(row.isin, { row, held });
  }
}

/** The ECB rates and the closing balance of the kept USD, or the earliest reason it cannot be valued. */
async function preparePool(rows: AccountStatementRow[], trades: InvestmentTrade[], ecb: EcbRateDeps | undefined, frozen?: FrozenFxOutcomes) {
  const { events } = statementPool(rows);
  const byIndex = new Map(rows.map(row => [row.row_index, row]));
  const day = (event: StatementPoolEvent) => parseLightyearDate(byIndex.get(event.row_index)!.date);
  const problems = [
    ...trades.flatMap(trade => trade.fx_review_reason && trade.fx_review_reason.code !== "usd_pool_funded"
      ? [{ date: trade.date, message: `The statement alone does not give the EUR amount of the ${trade.type === "Buy" ? "purchase" : "sale"} on ${trade.date}. ${trade.fx_review_reason.message}` }] : []),
    ...extractPoolConversions(rows).flatMap(({ date, review_reason }) => review_reason ? [{ date, message: `The currency conversion on ${date} cannot be valued. ${review_reason.message}` }] : []),
    ...events.flatMap(event => event.role === "unsupported" || event.role === "unplaceable"
      ? [{ date: day(event), message: `The USD movement on ${day(event)} (${byIndex.get(event.row_index)!.type}) cannot be valued: ${event.role === "unsupported" ? "the statement does not show its EUR amount." : "it has no valid date and time."}` }] : []),
  ];
  if (problems.length) throw new CostBasisError(problems.sort((a, b) => a.date.localeCompare(b.date))[0]!.message + REMEDY);

  const closing = replayUsdOpening(openingReplayRows(rows), Number.MAX_SAFE_INTEGER, skip);
  if (!closing.ok) {
    throw new CostBasisError(closing.code === "usd_pool_fund_price_not_stable" ? "A USD cash fund row is not priced at exactly 1.00." + REMEDY
      : "The statement takes out more USD than it shows arriving, so it does not start with an empty USD balance. Use a statement from the first purchase.");
  }
  // Rate days: every movement booking values at the ECB rate.
  const dates = events.filter(event => ["distribution_in", "sell_in", "buy_relief"].includes(event.role)).map(day);
  const rates: FrozenFxOutcomes = frozen ? {} : await resolveFrozenFxRange("USD", dates, ecb);
  if (frozen) for (const date of dates) {
    const outcome = replayApplicableFx(frozen, "USD", date);
    if (!outcome.ok) throw new CostBasisError("The opening needs a USD rate outside the approved history. Preview again.");
    rates[fxOutcomeKey("USD", date)] = outcome;
  }
  Object.assign(rates, await incomeRates(rows, frozen, ecb));
  // Like the booking tools, the comparison waits when a scheduled ECB publication is missing.
  const missing = Object.entries(rates).find(([key, outcome]) => !outcome.ok || !isRateDayFor(outcome.rate.rate_date, key.slice(4)));
  if (missing) {
    const [key, outcome] = missing;
    throw new CostBasisError(`The ECB rate for ${key.slice(4)} is not available${!outcome.ok && outcome.code === "ecb_rate_not_final" ? " yet. Choose an earlier day or try again later." : ". Try again later."}`);
  }
  const income = extractDistributions(rows, tradeReservedConversionRefs(rows), { fxOutcomes: rates })
    .distributions.filter(row => row.currency === "USD");
  const unvalued = income.find(row => row.fx_review_reason);
  if (unvalued) throw new CostBasisError(`The USD income on ${unvalued.date} cannot be valued. ${unvalued.fx_review_reason!.message}` + REMEDY);
  return { rates, closingUsdCents: closing.value.usd_cents, used: events.some(event => LOGGED_POOL_ROLES.has(event.role)) };
}

/** Integer cents per method, and new minus current. */
function compared(cents: Record<CostMethod, number>, to: CostMethod) {
  const difference = to === "fifo" ? cents.fifo - cents.weighted_average : cents.weighted_average - cents.fifo;
  return { fifo_eur: cents.fifo / 100, weighted_average_eur: cents.weighted_average / 100, difference_eur: difference / 100 };
}

/** The entries of the company, and the accounts that can hold its shares. */
/** The booking engine over a whole history from an empty account. Undefined without securities trades. */
async function simulatedHistory(rows: AccountStatementRow[], period: Year, reporting_method: FeePolicy, ecb: EcbRateDeps | undefined, frozen?: FrozenFxOutcomes, books?: () => Promise<Books>) {
  requireKnownMovements(rows);
  const trades = extractTrades(rows).trades.filter(t => !skip.has(t.ticker));
  if (!trades.length) return undefined;
  const first = [...trades].sort((a, b) => a.date.localeCompare(b.date) || a.datetime.localeCompare(b.datetime))[0]!;
  if (first.type === "Sell") throw new CostBasisError(`The history starts with a sale (${first.date}), so earlier purchases are missing. Use a statement from the first purchase.`);
  const pool = await preparePool(rows, trades, ecb, frozen);
  const exchanges = dollarExchanges(trades, extractPoolConversions(rows));
  const known = books && (exchanges.possible.length || trades.some(trade => trade.type === "Buy" && trade.fx_fee_eur > 0)) ? await books() : undefined;
  const booked = known && { isInvestment: known.isInvestment, entries: entriesOfPurchases(known, trades, exchanges, pool.rates) };
  const unclear = booked ? unclearEntries(known, booked.entries, trades, exchanges, reporting_method) : "";
  const as_of = dayBefore(period.from);
  const run = async (method: CostMethod) => {
    const simulated = await simulateLightyearBookings({
      rows, gainsRows: null, lightyearAccount: "COMPARISON", opening: { as_of, usd_cents: 0, eur_cents: 0, rate: "1" },
      accounts, period, frozen: pool.rates, reporting_method, ...(booked ? { booked } : {}),
      opening_lots: { method, as_of, reconciliation_id: "COMPARISON", lots: [] },
    });
    // Whatever booking would hold leaves the figures incomplete.
    const [held] = simulated.reviews;
    if (held || !simulated.trades.cost_basis) throw new CostBasisError(`The history cannot be calculated. ${wrapUntrustedOcr(held?.reference ?? "") ?? ""}: ${held?.reason ?? "The closing positions are not known."}`);
    const exchange = simulated.journals.flatMap(journal => journal.postings).filter(posting => isPosting(posting, accounts.fx_account))
      .reduce((sum, posting) => sum + (posting.type === "D" ? -posting.amount_cents : posting.amount_cents), 0);
    const kept = simulated.replay.at(period.to);
    return { ...simulated.trades, pool: { usd: kept.usd_cents, eur: kept.eur_cents, exchange } };
  };
  return { pool, run, unclear };
}

/**
 * Opening lots at the end of `history.period.to`, computed as if every earlier trade had been booked with this method. Only the fee of a
 * currency exchange is where `books` hold it, when they hold the purchase.
 * `later` are the rows read for the period to book: a price jump there is a split question too. Those dated before it are in `history`.
 */
export async function openingFromHistory(history: { rows: AccountStatementRow[]; period: Year }, later: readonly AccountStatementRow[],
  options: Pick<Options, "splits" | "no_split_isins"> & { method: CostMethod; reporting_method: FeePolicy }, ecb?: EcbRateDeps, frozen?: FrozenFxOutcomes, books?: () => Promise<Books>) {
  const { splits = [], method, reporting_method } = options;
  const inside = splits.find(split => split.first_day > dayAfter(history.period.to));
  if (inside) {
    throw new CostBasisError(`The split of ${inside.isin} falls inside the period to book. End that period on the day before ${inside.first_day}, and start the next one on ${inside.first_day} with its opening computed again.`);
  }
  checkSplits(splits, dayAfter(history.period.to));
  const all = [...history.rows, ...later.filter(row => parseLightyearDate(row.date) > history.period.to)].map((row, row_index) => ({ ...row, row_index }));
  refuseUnexplainedSplit(withSplits(all, splits), new Map(all.map(row => [row.row_index, row])), options);
  const { rows } = withDealtRates(withSplits(history.rows, splits));
  const simulated = await simulatedHistory(rows, history.period, reporting_method, ecb, frozen, books);
  const result = await simulated?.run(method);
  if (result && result.pool.usd !== simulated!.pool.closingUsdCents) {
    throw new CostBasisError("The USD left at Lightyear does not match the history's own movements, so the opening holdings cannot be computed from it.");
  }
  const lots = result?.cost_basis!.closing_lots ?? [];
  // What each entry of an order, or of the exchange before it, moves on the two accounts. The broker leg can differ from the
  // consideration (fees or USD carried at cost), and the lot of a purchase can include the fee that the exchange holds.
  const investmentEntries = new Map<string, { broker: number; investment: number }>();
  for (const order of result?.commands ?? []) {
    const [broker, investment] = [accounts.broker_account, accounts.investment_account].map(id => order.postings.filter(p => isPosting(p, id))
      .reduce((sum, p) => sum + Math.round(p.amount * 100) * (p.type === "D" ? 1 : -1), 0)) as [number, number];
    if (order.cost_basis || investment) investmentEntries.set(order.reference, { broker, investment });
  }
  return {
    /** Entries that do not show where an exchange fee went. */
    unclear: simulated?.unclear ?? "",
    lots, opening_sha256: lotsDigest(lots), fxOutcomes: simulated?.pool.rates ?? {}, investmentEntries,
    orderCosts: result?.commands.flatMap(command => command.cost_basis
      ? [{ reference: command.reference, cents: command.cost_basis.carrying_cents }] : []) ?? [],
    holdings: holdingsFromLots(lots).map(({ isin, quantity, carrying_cents }) => ({
      isin, ticker: history.rows.find(row => row.isin === isin)!.ticker, quantity, carrying_eur: carrying_cents / 100,
    })),
    total_carrying_eur: lots.reduce((sum, entry) => sum + entry.carrying_cents, 0) / 100,
  };
}

/** Run the booking engine over the whole statement with both methods. Anything it would hold refuses the comparison. */
export async function compareCostMethods(
  rows: AccountStatementRow[], period: Year | null, options: Options,
  financialYear: (date: string) => Promise<FinancialYear | undefined>, ecb?: EcbRateDeps, books?: () => Promise<Books>,
) {
  const { to, through, reporting_method } = options;
  if (!period) throw new CostBasisError("Use the original account statement with its dates in the file name.");
  if (!isStrictDate(through) || through < period.from || through > period.to) {
    throw new CostBasisError(`The statement covers ${period.from} to ${period.to}. Choose a day within it.`);
  }
  // A row without a readable date stays in, so the ledger refuses it.
  checkSplits(options.splits ?? [], through);
  const { rows: selected, count: roundedRates } = withDealtRates(withSplits(rows.filter(row =>
    !(isStrictDate(parseLightyearDate(row.date)) && parseLightyearDate(row.date) > through)), options.splits));
  refuseUnexplainedSplit(selected, new Map(rows.map(row => [row.row_index, row])), options);
  const history = await simulatedHistory(selected, { from: period.from, to: through }, reporting_method, ecb, undefined, books);
  if (!history) throw new CostBasisError("The statement has no securities trades through this day.");
  const { pool, run, unclear } = history;

  const result = { fifo: await run("fifo"), weighted_average: await run("weighted_average") };
  const kept = result.fifo.pool;
  if (kept.usd !== pool.closingUsdCents) {
    throw new CostBasisError(`The USD left at Lightyear on ${through} does not match the statement's own movements. Use a complete original statement.`);
  }
  if (JSON.stringify(kept) !== JSON.stringify(result.weighted_average.pool)) {
    throw new CostBasisError("The value of the USD kept at Lightyear differs between the methods, so the comparison is not reliable.");
  }
  const methods = ["fifo", "weighted_average"] as const;

  const carrying = new Map<string, Record<CostMethod, number>>();
  const total = { fifo: 0, weighted_average: 0 };
  const lots = {} as Record<CostMethod, CostBasisSummary["closing_lots"]>;
  const years: Array<FinancialYear & { gains: Record<CostMethod, number> }> = [];
  for (const method of methods) {
    lots[method] = result[method].cost_basis!.closing_lots;
    for (const lot of lots[method]) {
      const row = carrying.get(lot.isin) ?? { fifo: 0, weighted_average: 0 };
      row[method] += lot.carrying_cents;
      total[method] += lot.carrying_cents;
      carrying.set(lot.isin, row);
    }
    for (const command of result[method].commands) {
      if (command.tradeType !== "Sell") continue;
      let year = years.find(y => y.from <= command.date && command.date <= y.to);
      if (!year) {
        const found = await financialYear(command.date);
        if (!found) throw new CostBasisError(`The books do not show which financial year ${command.date} belongs to. Close that year with e-arveldaja's annual report first.`);
        years.push(year = { ...found, gains: { fifo: 0, weighted_average: 0 } });
      }
      year.gains[method] += Math.round(command.resultRow.gain_loss! * 100);
    }
  }
  years.sort((a, b) => a.from.localeCompare(b.from));

  const from: CostMethod = to === "fifo" ? "weighted_average" : "fifo";
  const difference = total[to] - total[from];
  const last = await financialYear(through);
  const atYearEnd = last?.to === through;
  const lastYear = years.find(y => y.to === through)?.gains;
  const comparatives = lastYear ? lastYear[to] - lastYear[from] : 0;
  const fairValue = reporting_method === "efs_fair_value";
  return {
    from, to, through, reporting_method,
    difference_direction: `${COST_METHOD_NAMES[to]} minus ${COST_METHOD_NAMES[from]}`,
    carrying_amounts: [...carrying].sort(([a], [b]) => a.localeCompare(b)).map(([isin, cents]) => ({ isin, ...compared(cents, to) })),
    total_carrying_amount: compared(total, to),
    realised_gain_by_financial_year: years.map(({ from, to: end, gains }) => ({ from, to: end, ...compared(gains, to) })),
    closing_lots: lots,
    ...(pool.used ? { usd_kept_at_lightyear: { closing_usd: pool.closingUsdCents / 100, closing_carrying_eur: kept.eur / 100, exchange_result_eur: kept.exchange / 100,
      note: "Valued with ECB rates and the average carrying amount. The same under both methods and not part of the securities gain. The figures may differ from the books if the past was booked differently." } } : {}),
    ...(options.splits?.length ? { splits_applied: options.splits } : {}),
    ...(options.no_split_isins?.length ? { no_split_isins: options.no_split_isins } : {}),
    ...(roundedRates ? { conversions_with_rounded_rate: roundedRates } : {}),
    /** The financial year containing `through`, null when the books do not show it. */
    financial_year: last ?? null,
    ...(atYearEnd && !fairValue && difference ? { suggested_adjusting_entry: {
      information_only: true as const,
      lines: [
        { side: difference > 0 ? "D" as const : "C" as const, account: "investment account", amount_eur: Math.abs(difference) / 100 },
        { side: difference > 0 ? "C" as const : "D" as const, account: "retained earnings (opening balance of the new financial year)", amount_eur: Math.abs(difference) / 100 },
      ],
      of_which_comparative_year_result_eur: comparatives / 100,
      of_which_earlier_years_eur: (difference - comparatives) / 100,
    } } : {}),
    note: (unclear && unclear + " ") + "Read-only comparison. Nothing was created and booked sales stay as they are. For equities measured at fair value the total carrying amount at year end does not depend on the method: only the split between realised gains and value changes differs. " +
      (!last ? `The books do not show which financial year ${through} belongs to, so no adjusting entry is suggested. Close the previous financial year with e-arveldaja's annual report first. `
        : atYearEnd ? "" : `${through} is not the last day of a financial year in the books, so no adjusting entry is suggested. The method can change only at the start of a financial year. `) +
      ([last, ...years].some(y => y?.source === "calendar") ? "The books name no other financial year, so the calendar year is assumed. Confirm it with the owner. " : "") +
      "Any correction, the comparative figures and the notes are for the owner and the accountant to decide (RTJ 1 p 69-73).",
  };
}
