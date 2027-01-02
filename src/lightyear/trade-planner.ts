import { isRateDayFor } from "../fx/target-days.js";
import { wrapUntrustedOcr } from "../mcp-json.js";
import { roundMoney } from "../money.js";
import type { Journal } from "../types/api.js";
import type { AccountFact, SaleCostFact } from "./account-facts.js";
import { CostBasisError, lotsDigest, MAX_LOTS, requireKnownMovements, type CostBasisSummary, type CostMethod, type OrderCostBasis } from "./cost-basis.js";
import type { BookedGroup, State } from "./coverage.js";
import { parseLightyearDate, type CapitalGainsRow } from "./csv.js";
import { dollarExchanges, usdShortfalls, type DollarExchange, type DollarFee } from "./exchange-fees.js";
import { feeMethodOn, type FeePolicy } from "./fee-method.js";
import { fxReason, KNOWN_CASH_EQUIVALENT_TICKERS, moneyToSafeCents, normalizedCurrency, type FxReviewReason } from "./fx.js";
import { canonicalPoolPostings, isEurJournal } from "./journal-evidence.js";
import { memberHash, MONTH_NUMBER } from "./movement-key.js";
import { baseNumber, claimOf } from "./numbers.js";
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
  /** The entries that hold purchases and their exchanges, when it is not this run that knows them. */
  booked?: BookedEntries;
  /** Hold a purchase at cost whose exchange is missing from the reading. Only for booking: a calculation shows what the rows give. */
  needs_exchanges?: true;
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

/** What the entry of a purchase adds to the investment account. `exchangeFeeExpensed`: see ExchangeFees. */
export function investmentDebit(trade: InvestmentTrade, rates: Run["rates"], isMicro = false, exchangeFeeExpensed = false): number | undefined {
  if (trade.pool) { const value = ecbValue(trade, rates); return "code" in value ? undefined : isMicro ? value.total : value.total - value.fee; }
  const ready = classifyTradeIntrinsicReadiness(trade);
  if (ready.kind !== "ready") return undefined;
  if (isMicro) return Math.round(roundMoney(trade.eur_amount + (exchangeFeeExpensed ? 0 : trade.fx_fee_eur)) * 100);
  return Math.round(trade.eur_amount * 100) - Math.round(ready.converted_trade_fee_eur * 100);
}

export type BookedEntry = Pick<BookedGroup, "keys" | "journals">;
/** What the books hold of these movements. `isInvestment` tells the accounts that carry the shares. */
export interface BookedEntries { entries: readonly BookedEntry[]; isInvestment(account: number): boolean }
export interface ExchangeFees {
  /**
   * Purchases at cost whose entry left the fee of their own currency exchange in expenses, as these tools did through 0.82. An entry
   * keeps what it holds, so everything that works out a cost from the statement has to know them.
   */
  expensed: Set<string>;
  /** By purchase. */
  dollars: Map<string, DollarFee>;
  /** What the entry of a purchase adds to the investment account. */
  debitOf(trade: InvestmentTrade): number | undefined;
  /** What the entry of the exchange before it adds to the same cost, or why that is not known. */
  exchangeFeeOf(trade: InvestmentTrade): number | string;
}

/** Each fee as its entry holds it, and otherwise as the treatment of its day says. A purchase that is booked already takes no more. */
export function exchangeFees({ entries, isInvestment }: BookedEntries, trades: readonly InvestmentTrade[], { linked }: { linked: readonly DollarExchange[] }, rates: Run["rates"], policy: FeePolicy | undefined): ExchangeFees {
  const isMicro = ({ date }: { date: string }) => feeMethodOn(policy, date) === "efs_micro_abridged_cost";
  const buys = new Map(trades.filter(trade => trade.type === "Buy").map(trade => [trade.reference, trade])), expensed = new Set<string>();
  const isPaired = (trade: InvestmentTrade) => trade.fx_fee_eur > 0 && isMicro(trade);
  const dollars = new Map<string, DollarFee>(), fees: ExchangeFees = {
    expensed, dollars,
    debitOf: trade => { const debit = investmentDebit(trade, rates, isMicro(trade), expensed.has(trade.reference)), fee = dollars.get(trade.reference); return debit === undefined || !fee?.is_inside ? debit : debit + fee.in_cost; },
    exchangeFeeOf: trade => { const fee = dollars.get(trade.reference); return !fee || fee.is_inside ? 0 : fee.unknown ?? fee.in_cost; },
  };
  if (!linked.length && ![...buys.values()].some(isPaired)) return fees;
  const entryOf = new Map(entries.flatMap(entry => entry.keys.map(key => [key, entry] as const)));
  const debitsOf = ({ journals }: BookedEntry) => journals.flatMap(journal => isEurJournal(journal) ? canonicalPoolPostings(journal.postings ?? [], journal).filter(posting => posting.type === "D" && isInvestment(posting.accounts_id)) : []).map(posting => posting.amount_cents);
  // Through 0.64 a monthly number did not name its members, and the fee of an exchange was always an expense.
  const isOldMonth = ({ journals }: BookedEntry) => journals.some(({ document_number }) => { const number = baseNumber(document_number ?? ""); return MONTH_NUMBER.test(number) && !claimOf(number); });
  // An entry of several purchases shows one debit: with all the fees, or without them.
  const leavesOut = (entry: BookedEntry) => {
    if (isOldMonth(entry)) return true;
    const members = entry.keys.flatMap(key => buys.get(key) ?? []), debits = new Set(debitsOf(entry));
    const exchanged = linked.reduce((sum, { conversion, purchase, cents }) => sum + (isMicro(purchase) && entryOf.get(conversion.reference) === entry && entryOf.get(purchase.reference) === entry ? cents : 0), 0);
    const sum = (isExpensed: boolean) => members.reduce((total, trade) => total + (investmentDebit(trade, rates, isMicro(trade), isExpensed) ?? Number.NaN), isExpensed ? 0 : exchanged);
    return debits.has(sum(true)) && !debits.has(sum(false));
  };
  for (const entry of new Set(entryOf.values())) {
    const paired = entry.journals.length === 1 ? entry.keys.flatMap(key => buys.get(key) ?? []).filter(isPaired) : [];
    if (paired.length && leavesOut(entry)) for (const { reference } of paired) expensed.add(reference);
  }
  const valued = (link: DollarExchange): DollarFee => {
    const entry = entryOf.get(link.conversion.reference), purchase = entryOf.get(link.purchase.reference);
    if (!entry) return { ...link, in_cost: purchase || !isMicro(link.purchase) ? 0 : link.cents, is_inside: false };
    if (entry === purchase) return { ...link, in_cost: isMicro(link.purchase) && !leavesOut(entry) ? link.cents : 0, is_inside: true };
    if (isOldMonth(entry)) return { ...link, in_cost: 0, is_inside: false };
    const in_cost = debitsOf(entry).reduce((sum, cents) => sum + cents, 0);
    return { ...link, in_cost, is_inside: false, ...(in_cost > link.conversion.fee_eur_cents
      ? { unknown: `Entry ${entry.journals.map(journal => journal.id).join(" and ")} of the exchange before this purchase moves more than its fee on the investment account. Check it first.` } : {}) };
  };
  for (const link of linked) dollars.set(link.purchase.reference, valued(link));
  return fees;
}

/** The entries of purchases in another currency and of their exchanges, for a calculation that has no coverage of the books. */
export function entriesOfPurchases(journals: readonly Journal[], trades: readonly InvestmentTrade[], { linked }: { linked: readonly DollarExchange[] }, rates: Run["rates"]): BookedEntry[] {
  const buys = trades.filter(trade => trade.type === "Buy" && trade.fx_fee_eur > 0), dollars = linked.map(link => link.purchase), exchanges = linked.map(link => link.conversion);
  if (!buys.length && !linked.length) return [];
  const all = [...trades, ...exchanges], byHash = new Map(all.map(row => [memberHash(row.reference), row.reference]));
  return journals.flatMap((journal): BookedEntry[] => {
    if (journal.is_deleted || !journal.effective_date || !journal.postings?.length || !isEurJournal(journal)) return [];
    const number = baseNumber(journal.document_number ?? ""), claim = claimOf(number), one = (row: Row) => ({ keys: [row.reference], journals: [journal] });
    if (claim?.kind === "month") return [{ keys: claim.members.flatMap(hash => byHash.get(hash) ?? []), journals: [journal] }];
    // Through 0.64 a monthly number did not name its members.
    const month = MONTH_NUMBER.exec(number)?.[2];
    if (month) return [{ keys: all.filter(row => row.date.startsWith(month)).map(row => row.reference), journals: [journal] }];
    const printed = number.replace(/^LY:/i, ""), named = [...buys, ...dollars, ...exchanges].filter(row => claim?.kind === "movement" ? claim.key === row.reference : !!printed && printed === row.broker_reference);
    if (named.length || claim) return named.map(one);
    const day = journal.effective_date.slice(0, 10), postings = canonicalPoolPostings(journal.postings, journal), has = (type: "D" | "C", cents: number | undefined) => postings.some(posting => posting.type === type && posting.amount_cents === cents);
    return [...buys.filter(trade => trade.date === day && has("C", Math.round(roundMoney(trade.eur_amount + trade.fx_fee_eur) * 100))),
      ...dollars.filter(trade => trade.date === day && [true, false].some(isMicro => has("D", investmentDebit(trade, rates, isMicro))))].map(one);
  });
}

/** Entries on the day of a purchase that may hold it at another value, so that they do not show where its exchange fee went. */
export function unclearEntries(journals: readonly Journal[], isInvestment: (account: number) => boolean, found: readonly BookedEntry[], trades: readonly InvestmentTrade[], { linked }: { linked: readonly DollarExchange[] }, policy: FeePolicy): string {
  const keys = new Set(found.flatMap(entry => entry.keys)), known = new Set(found.flatMap(entry => entry.journals));
  const fees = [...trades.filter(trade => trade.type === "Buy" && trade.fx_fee_eur > 0).map(trade => ({ trade, fee: trade.fx_fee_eur })), ...linked.map(link => ({ trade: link.purchase, fee: link.cents / 100 }))]
    .filter(({ trade }) => !keys.has(trade.reference) && feeMethodOn(policy, trade.date) === "efs_micro_abridged_cost");
  const notes = fees.flatMap(({ trade, fee }) => {
    const ids = journals.filter(journal => !journal.is_deleted && !known.has(journal) && journal.effective_date?.slice(0, 10) === trade.date &&
      journal.postings?.some(posting => !posting.is_deleted && posting.type === "D" && isInvestment(posting.accounts_id))).map(journal => journal.id);
    return ids.length ? [`Entry ${ids.join(" and ")} of ${trade.date} may be purchase ${wrap(trade.reference)}, but its amount does not show where the exchange fee of ${fee.toFixed(2)} EUR went. Here it is in the cost. If the books have it in expenses, the cost there is that much lower.`] : [];
  });
  return [...notes.slice(0, 10), ...(notes.length > 10 ? [`${notes.length - 10} more purchases are as unclear.`] : [])].join(" ");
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
  const exchanges = dollarExchanges(extraction.trades, allConversions);
  const fees = exchangeFees(input.booked ?? { entries: run.coverage.groups, isInvestment: account => account === accounts.investment_account }, all, exchanges, run.rates, reporting_method), { expensed, dollars: dollarFees, debitOf, exchangeFeeOf } = fees;
  for (const fee of dollarFees.values()) {
    // A calculation from the start makes an entry of each movement, whatever the books have.
    if (input.booked) fee.is_inside = false;
    const state = of(fee.conversion.reference), journals = state.state === "disputed" ? run.coverage.journals.filter(journal => state.ids.includes(journal.id!)) : [];
    const isInCost = journals.some(journal => !journal.is_deleted && journal.postings?.some(posting => !posting.is_deleted && posting.accounts_id === accounts.investment_account));
    if (isInCost) fee.unknown = `Entry ${journals.map(journal => journal.id).join(" and ")} may hold the exchange fee of this purchase. Settle it first.`;
  }
  // A fee-bearing exchange that arrives after its purchase is booked could no longer reach the cost.
  const canBeInCost = (trade: InvestmentTrade) => feeMethodOn(reporting_method, trade.date) !== "efs_fair_value";
  const shortfalls = input.needs_exchanges && open.some(trade => trade.pool?.kind === "buy_relief" && canBeInCost(trade))
    ? usdShortfalls([...run.rows, ...run.later].filter(row => parseLightyearDate(row.date) > run.since), run.start) : new Map<string, number>();
  for (const trade of open) {
    const missing = shortfalls.get(trade.reference);
    if (missing && canBeInCost(trade) && !dollarFees.has(trade.reference) && !held.has(trade.reference)) held.set(trade.reference, { ...fxReason("usd_pool_insufficient"), message:
      `The USD cash before this purchase was ${(missing / 100).toFixed(2)} USD too small, so the exchange that paid for it, or a sale of the cash fund, is missing from what was read. Dollars in the fund do not count until they are sold. ` +
      "Read all activity again, or export the statement through today: the fee of that exchange belongs to the cost of this share. If Lightyear shows no such movement either, the same reading will not help. " +
      'Then book the purchase by hand and answer own_entries, or confirm a new start (book_lightyear_fx_revaluation, mode "opening") on or after its day.' });
  }
  // The exchange of a purchase booked at cost has no entry: it was never booked, or its entry is gone.
  const loose = new Set(input.booked || !opening ? [] : [...dollarFees.values()].filter(fee => !fee.is_inside && !fee.in_cost && isMicro(fee.purchase.date) &&
    of(fee.purchase.reference).state === "booked" && of(fee.conversion.reference).state === "open"));
  const orders = all.filter(trade => !isOdd(trade)).map(trade => ({ trade, row: rows[trade.row_index]! }));
  let replay: Replay, positions: Positions | undefined;
  for (;;) {
    const planned = new Set([...open, ...openConversions].filter(row => {
      if (held.has(row.reference)) return false;
      if (opening || !isTrade(row) || row.type !== "Sell" || row.cash_equivalent) return true;
      const gain = gains.get(row.reference);
      return gain && moneyToSafeCents(gain.cost_basis_eur) !== null;
    }).map(row => row.reference)), before = held.size;
    // The fee must not reach the investment account without its share.
    for (const { conversion, purchase, in_cost } of dollarFees.values()) if (in_cost && planned.has(conversion.reference) && !planned.has(purchase.reference)) {
      planned.delete(conversion.reference);
      held.set(conversion.reference, { ...fxReason("usd_pool_prerequisite_unbooked"), message: `Its fee belongs to the cost of ${wrap(purchase.reference)}, which cannot be booked yet. Book it together with its purchase.` });
    }
    replay = run.replay(planned, held);
    for (const reference of planned) { const valued = replay.of(reference); if (valued?.ok === false) held.set(reference, valued.reason); }
    {
      const params = { opening, since: run.since, orders, debitOf, exchangeFeeOf, coverage: run.coverage, failed: replay.failed, planned, held: new Map([...held].map(([key, reason]) => [key, reason.message])),
        ...accounts, through: period.to };
      positions = replayPositions(params);
      for (const fee of loose) if (planned.has(fee.conversion.reference)) {
        // Reconciled lots hold the fee unless the lot of this purchase shows its own value only.
        const { purchase, conversion, cents } = fee, lot = opening!.lots.find(({ reference }) => reference === purchase.reference);
        const isInLots = purchase.date <= opening!.as_of && !(lot && Number(lot.quantity) === purchase.quantity && lot.carrying_cents === fees.debitOf(purchase));
        if (!isInLots && replayPositions({ ...params, exchangeFeeOf: trade => trade === purchase ? cents : fees.exchangeFeeOf(trade) }).gap >= positions.gap) continue;
        fee.unknown = `The cost of ${wrap(purchase.reference)} has already counted the fee of exchange ${wrap(conversion.reference)} (${(cents / 100).toFixed(2)} EUR), but the entry of that exchange is not there. ` +
          "Restore the original entry. If it cannot be restored, book the same entry by hand, with the fee on the investment account, and answer own_entries.";
        held.set(conversion.reference, { ...fxReason("usd_pool_prerequisite_unbooked"), message: fee.unknown });
      }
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
  const spent = [...exchanges.unclear, ...[...dollarFees.values()].filter(fee => !fee.in_cost && of(fee.purchase.reference).state === "booked").map(({ conversion }) => ({ conversion, why: "the purchase is already booked" }))]
    .filter(({ conversion }) => isMicro(conversion.date) && openConversions.includes(conversion) && !conversion.review_reason);
  if (spent.length) warnings.push(`The exchange fee of ${spent.length} exchange(s) into USD goes into expenses, not into the cost of a share: ${spent.slice(0, 10).map(({ conversion, why }) => `${wrap(conversion.reference)} (${conversion.date}, ${(conversion.fee_eur_cents / 100).toFixed(2)} EUR), because ${why}`).join("; ")}${spent.length > 10 ? `; and ${spent.length - 10} more` : ""}.`);
  const unbookable = [...run.coverage.movements.values()].filter(row => row.kind === "other" && inPeriod(row) && of(row.reference).state === "open" && !allConversions.some(conversion => conversion.reference === row.reference));
  if (unbookable.length) warnings.push(`${unbookable.length} movement(s) that these tools cannot book: ${unbookable.slice(0, 10).map(row => `${wrap(row.reference)} (${rowOf.get(row.reference)?.type ?? ""}, ${row.date})`).join(", ")}. Check them with the owner and book them by hand (create_journal), then answer own_entries.`);

  const projection = computeTradesProjection({
    trades: open, gainsMap: gains, reporting_method, expensed, dollarFees, gains_method: input.gains_method, ...(opening ? { costs } : {}),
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
