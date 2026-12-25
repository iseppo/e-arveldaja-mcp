import { z } from "zod";
import { dayAfter, dayBefore } from "../financial-period.js";
import { isStrictDate } from "../strict-date.js";
import { resolveFrozenFxRange, type EcbRateDeps } from "../fx/ecb-rates.js";
import { isRateDayFor } from "../fx/target-days.js";
import { lightyearTimestampSeconds, parseLightyearDate, type AccountStatementRow } from "./csv.js";
import { CostBasisError, COST_METHOD_NAMES, costBasisSchema, decimal, lotsDigest, splitShape, units, validStatementOrder, type CostBasisSummary, type CostMethod } from "./cost-basis.js";
import { conversionRowsByReference } from "./conversion-reservations.js";
import { extractDistributions } from "./distribution-extraction.js";
import { KNOWN_CASH_EQUIVALENT_TICKERS, moneyToSafeCents, normalizedCurrency, resolveFxPair, validateConversionAmounts } from "./fx.js";
import { checkpointOrder, compareOrder, eventOrder } from "./pool-order.js";
import { checkMixedSeconds, type StatementPoolEvent } from "./pool-statement.js";
import { simulateLightyearBookings, type RebuildAccounts, type SimulateBookingsParams } from "./rebuild.js";
import { getStatementRowCashDelta, openingReplayRows } from "./statement-cash.js";
import { classifyLightyearStatementPool } from "./statement-events.js";
import { extractTrades, lightyearFundingTickers, tradeReservedConversionRefsWithFunding, type InvestmentTrade } from "./trade-extraction.js";
import { relieveCents, replayUsdOpening } from "./usd-pool.js";

export const costComparisonSchema = z.object({
  to: costBasisSchema.shape.method.describe("The method considered instead of the current one."),
  through: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe("Compare holdings at the end of this day, normally the last day of a financial year."),
  reporting_method: z.enum(["efs_micro_abridged_cost", "efs_fair_value"]).describe("The company's purchase fee treatment, as in book_lightyear_trades."),
  complete_history_confirmed: z.literal(true).describe("The statement starts before the account's first purchase and nothing is missing."),
  no_valuation_adjustments_confirmed: z.literal(true).describe("Apart from the splits listed here, no split, transfer of securities, impairment, revaluation or other carrying amount change is missing from this statement."),
  ...splitShape,
}).strict();
type Options = z.infer<typeof costComparisonSchema>;
type Year = { from: string; to: string };
type FinancialYear = Year & { source: string };

const skip = KNOWN_CASH_EQUIVALENT_TICKERS;
const fundingTickers = lightyearFundingTickers(skip);
/** Any distinct numbers: the simulated postings are discarded. Only carrying amounts and results are read. */
const accounts: RebuildAccounts = {
  investment_account: 1, broker_account: 2, gain_account: 3, loss_account: 4, trade_fee_account: 5, fx_account: 6,
  income_account: 7, interest_account: 7, fund_distribution_account: 7, reward_account: 7, tax_account: 8, distribution_fee_account: 9,
};
const REMEDY = " The comparison is not available for this statement. Ask the accountant about the effect of a change.";

/** The EUR and the foreign leg of a two-row conversion. */
function conversionLegs(rows: readonly AccountStatementRow[]): { eur: AccountStatementRow; foreign: AccountStatementRow } | undefined {
  const eur = rows.find(row => normalizedCurrency(row.ccy) === "EUR");
  const foreign = rows.find(row => normalizedCurrency(row.ccy) !== "EUR");
  return rows.length === 2 && eur && foreign && rows.every(row => row.type === "Conversion") && validateConversionAmounts(eur, foreign) === null &&
    lightyearTimestampSeconds(eur.date) !== null && lightyearTimestampSeconds(eur.date) === lightyearTimestampSeconds(foreign.date) ? { eur, foreign } : undefined;
}

/**
 * The printed rate has five decimals and the amounts two, so on a large conversion they disagree by more than
 * the cent booking allows. The comparison needs only the dealt amounts: within that printed precision the rate
 * is taken from them. A larger difference stays and is refused.
 */
function withDealtRates(rows: AccountStatementRow[]): { rows: AccountStatementRow[]; count: number } {
  const dealt = new Map<AccountStatementRow, number>();
  let count = 0;
  for (const group of conversionRowsByReference(rows).values()) {
    const legs = conversionLegs(group);
    if (!legs) continue;
    const eur = Math.abs(legs.eur.net_amount);
    const foreign = Math.abs(legs.foreign.net_amount);
    const printed = group.map(row => row.fx_rate).filter(rate => rate > 0);
    const resolved = resolveFxPair(eur, foreign, printed);
    if (resolved.ok || resolved.reason.code !== "contradictory_rate") continue;
    const near = (from: number, to: number, rate: number) => Math.abs(from * rate - to) <= 0.01 + 0.01 * rate + 0.000005 * from;
    if (!printed.every(rate => near(foreign, eur, rate) || near(eur, foreign, rate))) continue;
    for (const row of group) dealt.set(row, eur / foreign);
    count++;
  }
  return { rows: rows.map(row => dealt.has(row) ? { ...row, fx_rate: dealt.get(row)! } : row), count };
}

function checkSplits(splits: NonNullable<Options["splits"]>, through: string): void {
  const seen = new Set<string>();
  for (const { isin, first_day } of splits) {
    if (!isStrictDate(first_day)) throw new CostBasisError(`${first_day} is not a calendar date. Check the split of ${isin}.`);
    if (first_day > through) throw new CostBasisError(`The split of ${isin} on ${first_day} is after ${through}, so it does not belong in this comparison. Leave it out.`);
    if (seen.has(isin + first_day)) throw new CostBasisError(`The split of ${isin} on ${first_day} is listed twice. List it once.`);
    seen.add(isin + first_day);
  }
}

/** A split changes the share count, not the cost: earlier orders are restated in new shares. */
function withSplits(rows: AccountStatementRow[], splits: Options["splits"] = []): AccountStatementRow[] {
  return splits.reduce((current, { isin, first_day, new_shares, old_shares }) => {
    let restated = false;
    const next = current.map(row => {
      if (row.isin !== isin || (row.type !== "Buy" && row.type !== "Sell") || !(parseLightyearDate(row.date) < first_day)) return row;
      const scaled = units(row.quantity_text ?? String(row.quantity)) * BigInt(new_shares);
      if (scaled % BigInt(old_shares)) throw new CostBasisError(`The split of ${isin} on ${first_day} leaves a fraction of a share. Check the ratio.` + REMEDY);
      restated = true;
      const quantity_text = decimal(scaled / BigInt(old_shares));
      return { ...row, quantity_text, quantity: Number(quantity_text), price_per_share: row.price_per_share * old_shares / new_shares };
    });
    if (!restated) throw new CostBasisError(`The statement has no trades in ${isin} before ${first_day}. Check the split.`);
    return next;
  }, rows);
}

/** The printed price in exact units, in shares after all listed splits: `price / divisor`. */
function exactPrice(row: AccountStatementRow, splits: NonNullable<Options["splits"]>) {
  const later = splits.filter(split => split.isin === row.isin && parseLightyearDate(row.date) < split.first_day);
  return { price: units(String(row.price_per_share)) * later.reduce((product, split) => product * BigInt(split.old_shares), 1n),
    divisor: later.reduce((product, split) => product * BigInt(split.new_shares), 1n) };
}

/** Lightyear shows splits nowhere. A sale beyond the holding or a price jump while shares are held is a question for the owner, never an answer. */
function refuseUnexplainedSplit(rows: AccountStatementRow[], printed: ReadonlyMap<number, AccountStatementRow>, options: Pick<Options, "splits" | "no_split_isins">): void {
  const last = new Map<string, { row: AccountStatementRow; held: bigint }>();
  const orders = rows.filter(row => (row.type === "Buy" || row.type === "Sell") && !skip.has(row.ticker) && validStatementOrder(row) && !options.no_split_isins?.includes(row.isin))
    .sort((a, b) => lightyearTimestampSeconds(a.date)! - lightyearTimestampSeconds(b.date)!);
  for (const row of orders) {
    const before = last.get(row.isin);
    const quantity = units(row.quantity_text ?? String(row.quantity));
    const held = (before?.held ?? 0n) + (row.type === "Buy" ? quantity : -quantity);
    if (before && before.held > 0n) {
      const [a, b] = [before.row, row].map(order => exactPrice(printed.get(order.row_index)!, options.splits ?? []));
      const [old, now] = [a!.price * b!.divisor, b!.price * a!.divisor];
      if (held < 0n || old * 10n >= now * 18n || now * 10n >= old * 18n) {
        const at = (order: AccountStatementRow) => `${order.price_per_share} ${normalizedCurrency(order.ccy)} on ${parseLightyearDate(order.date)}`;
        throw new CostBasisError(`${row.ticker} (${row.isin}) traded at ${at(before.row)} and then at ${at(row)}` + (held < 0n ? ", and more was sold than was held" : "") +
          ". Lightyear's statement does not show share splits. Ask the owner whether there was one. List it in splits, or the security in no_split_isins if there was none.");
      }
    }
    last.set(row.isin, { row, held });
  }
}

/** Everything the simulated USD pool needs from outside the statement, or the earliest reason it cannot be valued. */
async function preparePool(rows: AccountStatementRow[], trades: InvestmentTrade[], ecb: EcbRateDeps | undefined) {
  const { events } = classifyLightyearStatementPool(rows, fundingTickers);
  const byIndex = new Map(rows.map(row => [row.row_index, row]));
  const day = (event: StatementPoolEvent) => parseLightyearDate(byIndex.get(event.row_index)!.date);
  const cents = (row: AccountStatementRow) => moneyToSafeCents(getStatementRowCashDelta(row)!.amount) ?? Number.NaN;
  const problems: Array<{ date: string; message: string }> = [];
  /** The cent by which a trade and its own conversion may differ, as booking allows: it enters or leaves the kept USD with the trade. */
  const fundingCents: PoolMovement[] = [];
  for (const trade of trades) {
    const what = `The statement alone does not give the EUR amount of the ${trade.type === "Buy" ? "purchase" : "sale"} on ${trade.date}. `;
    if (trade.fx_review_reason && trade.fx_review_reason.code !== "usd_pool_funded") problems.push({ date: trade.date, message: what + trade.fx_review_reason.message });
    else if (!trade.pool && normalizedCurrency(trade.ccy) !== "EUR") {
      // The extractor pairs a purchase with the conversion's gross amount. Here the conversion must settle the trade, to the cent booking allows.
      const order = byIndex.get(trade.row_index)!;
      const conversion = rows.filter(row => trade.conversion_row_indexes.includes(row.row_index) && normalizedCurrency(row.ccy) !== "EUR");
      const difference = cents(order) + conversion.reduce((sum, row) => sum + cents(row), 0);
      if (!(Math.abs(difference) <= 1)) problems.push({ date: trade.date, message: what + "Its currency conversion after the fee does not equal the amount of the trade." });
      else if (difference && normalizedCurrency(trade.ccy) === "USD") {
        const eur = rows.find(row => trade.conversion_row_indexes.includes(row.row_index) && normalizedCurrency(row.ccy) === "EUR")!;
        fundingCents.push({ ref: trade.reference, ts: lightyearTimestampSeconds(order.date)!, usd_cents: difference, eur_cents: Math.round(difference * Math.abs(cents(eur) / cents(conversion[0]!))) });
      }
      // The statement would show too little USD in between, or the USD held before could have paid instead.
      const [at, exchanged] = [lightyearTimestampSeconds(order.date)!, lightyearTimestampSeconds(conversion[0]?.date ?? order.date)!];
      if (trade.type === "Buy" ? exchanged > at : exchanged < at) {
        problems.push({ date: trade.date, message: what + `The currency conversion of the same amount is dated ${trade.type === "Buy" ? "after the purchase" : "before the sale"}, so the statement does not prove that they belong together.` });
      }
    }
  }
  const conversionsIn: NonNullable<SimulateBookingsParams["conversionsIn"]> = [];
  for (const event of events) {
    const row = byIndex.get(event.row_index)!;
    const legs = row.type === "Conversion" ? conversionLegs(rows.filter(other => other.reference === row.reference)) : undefined;
    // The source leg converts what is left after its fee. A fee on the receiving leg is taken afterwards.
    const dealt = (leg: AccountStatementRow) => Math.abs(leg.net_amount < 0 ? leg.net_amount : leg.gross_amount);
    const rateFits = !!legs && resolveFxPair(dealt(legs.eur), dealt(legs.foreign), [legs.eur.fx_rate, legs.foreign.fx_rate].filter(rate => rate > 0)).ok;
    const usd_cents = legs ? moneyToSafeCents(legs.foreign.net_amount) : null;
    const eur_cents = legs ? moneyToSafeCents(-legs.eur.net_amount) : null;
    if (event.role === "unsupported" && legs && rateFits && legs.foreign.fee === 0 && usd_cents !== null && usd_cents > 0 && eur_cents !== null && eur_cents > 0 && event.ts !== null) {
      conversionsIn.push({ reference: row.reference, date: day(event), ts: event.ts, usd_cents, eur_cents });
    } else if (event.role === "unsupported" || (event.role === "conversion_out" && !rateFits) || event.role === "pairing_ambiguous" || event.role === "unplaceable") {
      problems.push({ date: day(event), message: `The USD movement on ${day(event)} (${row.type}) cannot be valued: ` + (event.role === "unsupported" || event.role === "conversion_out"
        ? "the statement does not show its EUR amount reliably." : event.role === "unplaceable" ? "it has no valid date and time." : "it matches more than one trade or conversion.") });
    }
  }
  const cash = openingReplayRows(rows);
  const replay = (until: number) => replayUsdOpening(cash, until, skip);
  const second = (ts: number) => events.filter(event => event.ts === ts);
  const usdOut = (event: StatementPoolEvent) => event.role === "buy_relief" || event.role === "conversion_out" ? Math.abs(moneyToSafeCents(byIndex.get(event.row_index)!.gross_amount)!) : 0;
  // One purchase in the same second as one conversion is in order only when the USD held before could not have paid it.
  const mixed = checkMixedSeconds(events, checkpointOrder("opening", "1970-01-01"));
  const unordered = [...(mixed === null ? [] : [mixed]), ...conversionsIn.map(conversion => conversion.ts).filter(ts => {
    const together = second(ts).filter(event => event.role !== "pass_through" && event.role !== "sweep");
    const out = together.reduce((sum, event) => sum + usdOut(event), 0);
    const before = replay(ts - 1);
    return out > 0 && !(together.length === 2 && before.ok && before.value.usd_cents < out);
  })];
  for (const ts of unordered) {
    const date = day(second(ts)[0]!);
    problems.push({ date, message: `USD both arrives and leaves in the same second on ${date}, and the statement does not show in which order.` });
  }
  if (problems.length) throw new CostBasisError(problems.sort((a, b) => a.date.localeCompare(b.date))[0]!.message + REMEDY);

  const closing = replay(Number.MAX_SAFE_INTEGER);
  if (!closing.ok) {
    throw new CostBasisError(closing.code === "usd_pool_fund_price_not_stable" ? "A USD cash fund row is not priced at exactly 1.00." + REMEDY
      : "The statement takes out more USD than it shows arriving, so it does not start with an empty USD balance. Use a statement from the first purchase.");
  }
  // Rate days: every movement booking values at the ECB rate.
  const rates = await resolveFrozenFxRange("USD", events.filter(event => ["distribution_in", "sell_in", "buy_relief"].includes(event.role)).map(day), ecb);
  // Booking may take an earlier rate when the ECB data lacks a publication day. The comparison does not.
  const missing = Object.entries(rates).find(([key, outcome]) => !outcome.ok || !isRateDayFor(outcome.rate.rate_date, key.slice(4)));
  if (missing) {
    const [key, outcome] = missing;
    throw new CostBasisError(`The ECB rate for ${key.slice(4)} is not available${!outcome.ok && outcome.code === "ecb_rate_not_final" ? " yet. Choose an earlier day or try again later." : ". Try again later."}`);
  }
  const income = extractDistributions(rows, tradeReservedConversionRefsWithFunding(rows, fundingTickers), { fxSource: "ecb", fxOutcomes: rates })
    .distributions.filter(row => row.currency === "USD");
  const unvalued = income.find(row => row.fx_review_reason);
  if (unvalued) throw new CostBasisError(`The USD income on ${unvalued.date} cannot be valued. ${unvalued.fx_review_reason!.message}` + REMEDY);
  return { rates, conversionsIn, closingUsdCents: closing.value.usd_cents, fundingCents, used: Object.keys(rates).length > 0 || conversionsIn.length > 0 || fundingCents.length > 0 };
}

interface PoolMovement { ref: string; ts: number; usd_cents: number; eur_cents: number }

/** The kept USD after the simulated movements and the funding cents, in order. USD leaves at the average carrying amount of its moment. */
function keptUsd(events: readonly PoolMovement[], fundingCents: readonly PoolMovement[], exchange: number) {
  const kept = { usd: 0, eur: 0, exchange };
  const order = (movement: PoolMovement) => eventOrder(movement.ref, movement.ts);
  for (const movement of [...events, ...fundingCents].sort((a, b) => compareOrder(order(a), order(b)))) {
    const relief = movement.usd_cents < 0 ? relieveCents({ usd_cents: kept.usd, eur_cents: kept.eur }, -movement.usd_cents) : undefined;
    if (relief && !relief.ok) throw new CostBasisError("The kept USD does not cover a payment to the cent." + REMEDY);
    const eur = relief ? -relief.value : movement.eur_cents;
    kept.usd += movement.usd_cents;
    kept.eur += eur;
    // The simulation knows only its own movements, so what the cents change is an exchange difference.
    kept.exchange += fundingCents.includes(movement) ? eur : eur - movement.eur_cents;
  }
  return kept;
}

/** Integer cents per method, and new minus current. */
function compared(cents: Record<CostMethod, number>, to: CostMethod) {
  const difference = to === "fifo" ? cents.fifo - cents.weighted_average : cents.weighted_average - cents.fifo;
  return { fifo_eur: cents.fifo / 100, weighted_average_eur: cents.weighted_average / 100, difference_eur: difference / 100 };
}

/** The booking engine over a whole history from an empty account. Undefined without securities trades. */
async function simulatedHistory(rows: AccountStatementRow[], period: Year, reporting_method: Options["reporting_method"], ecb: EcbRateDeps | undefined) {
  const trades = extractTrades(rows, { fundingTickers }).trades.filter(t => !skip.has(t.ticker));
  if (!trades.length) return undefined;
  const first = [...trades].sort((a, b) => a.date.localeCompare(b.date) || a.datetime.localeCompare(b.datetime))[0]!;
  if (first.type === "Sell") throw new CostBasisError(`The history starts with a sale (${first.date}), so earlier purchases are missing. Use a statement from the first purchase.`);
  const pool = await preparePool(rows, trades, ecb);
  const as_of = dayBefore(period.from);
  const run = async (method: CostMethod) => {
    const simulated = await simulateLightyearBookings({
      rows, gainsRows: null, lightyearAccount: "COMPARISON", opening: { as_of, usd_cents: 0, eur_cents: 0, rate: "1" },
      accounts, period, frozen: pool.rates, conversionsIn: pool.conversionsIn, reporting_method,
      cost_basis: { method, as_of, reconciliation_id: "COMPARISON", lots: [], complete_statement_confirmed: true, balances_and_fees_reconciled: true },
    });
    const exchange = simulated.journals.flatMap(journal => journal.postings).filter(posting => posting.accounts_id === accounts.fx_account)
      .reduce((sum, posting) => sum + (posting.type === "D" ? -posting.amount_cents : posting.amount_cents), 0);
    return { ...simulated.trades, pool: keptUsd(simulated.events, pool.fundingCents, exchange) };
  };
  return { pool, run };
}

/**
 * Opening lots at the end of `history.period.to`, computed as if every earlier trade had been booked with this method.
 * `later` are the rows read for the period to book: a price jump there is a split question too. Those dated before it are in `history`.
 */
export async function openingFromHistory(history: { rows: AccountStatementRow[]; period: Year }, later: readonly AccountStatementRow[],
  options: Pick<Options, "splits" | "no_split_isins"> & { method: CostMethod; reporting_method: Options["reporting_method"] }, ecb?: EcbRateDeps) {
  const { splits = [], method, reporting_method } = options;
  const inside = splits.find(split => split.first_day > dayAfter(history.period.to));
  if (inside) {
    throw new CostBasisError(`The split of ${inside.isin} falls inside the period to book. End that period on the day before ${inside.first_day}, and start the next one on ${inside.first_day} with its opening computed again.`);
  }
  checkSplits(splits, dayAfter(history.period.to));
  const all = [...history.rows, ...later.filter(row => parseLightyearDate(row.date) > history.period.to)].map((row, row_index) => ({ ...row, row_index }));
  refuseUnexplainedSplit(withSplits(all, splits), new Map(all.map(row => [row.row_index, row])), options);
  const { rows } = withDealtRates(withSplits(history.rows, splits));
  const simulated = await simulatedHistory(rows, history.period, reporting_method, ecb);
  const result = await simulated?.run(method);
  if (result && result.pool.usd !== simulated!.pool.closingUsdCents) {
    throw new CostBasisError("The USD left at Lightyear does not match the history's own movements, so the opening holdings cannot be computed from it.");
  }
  const lots = result?.cost_basis!.closing_lots ?? [];
  const positions = new Map<string, { quantity: bigint; cents: number }>();
  for (const entry of lots) {
    const position = positions.get(entry.isin) ?? { quantity: 0n, cents: 0 };
    positions.set(entry.isin, { quantity: position.quantity + units(entry.quantity), cents: position.cents + entry.carrying_cents });
  }
  return {
    lots, opening_sha256: lotsDigest(lots),
    holdings: [...positions].map(([isin, { quantity, cents }]) => ({ isin, ticker: history.rows.find(row => row.isin === isin)!.ticker, quantity: decimal(quantity), carrying_eur: cents / 100 })),
    total_carrying_eur: lots.reduce((sum, entry) => sum + entry.carrying_cents, 0) / 100,
  };
}

/** Run the booking engine over the whole statement with both methods. Anything it would hold refuses the comparison. */
export async function compareCostMethods(
  rows: AccountStatementRow[], period: Year | null, options: Options,
  financialYear: (date: string) => Promise<FinancialYear | undefined>, ecb?: EcbRateDeps,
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
  const history = await simulatedHistory(selected, { from: period.from, to: through }, reporting_method, ecb);
  if (!history) throw new CostBasisError("The statement has no securities trades through this day.");
  const { pool, run } = history;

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
    note: "Read-only comparison. Nothing was created and booked sales stay as they are. For equities measured at fair value the total carrying amount at year end does not depend on the method: only the split between realised gains and value changes differs. " +
      (!last ? `The books do not show which financial year ${through} belongs to, so no adjusting entry is suggested. Close the previous financial year with e-arveldaja's annual report first. `
        : atYearEnd ? "" : `${through} is not the last day of a financial year in the books, so no adjusting entry is suggested. The method can change only at the start of a financial year. `) +
      ([last, ...years].some(y => y?.source === "calendar") ? "The books name no other financial year, so the calendar year is assumed. Confirm it with the owner. " : "") +
      "Any correction, the comparative figures and the notes are for the owner and the accountant to decide (RTJ 1 p 69-73).",
  };
}
