import { isRateDayFor } from "../fx/target-days.js";
import { wrapUntrustedOcr } from "../mcp-json.js";
import { roundMoney } from "../money.js";
import type { Journal } from "../types/api.js";
import { factsOf, type AccountFact, type SaleCostFact } from "./account-facts.js";
import { CostBasisError, lotsDigest, MAX_LOTS, requireKnownMovements, type CostBasisSummary, type CostMethod, type OrderCostBasis } from "./cost-basis.js";
import type { BookedGroup, State } from "./coverage.js";
import { isCashFundTitle, parseLightyearDate, type CapitalGainsRow } from "./csv.js";
import { dollarExchanges, feeOfPurchase, purchaseInTitle, usdShortfalls, type DollarExchange, type DollarExchanges, type DollarFee } from "./exchange-fees.js";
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
export type OnAccount = (account: number, dimension?: number | null) => boolean;
/** What the books hold of these movements. `isInvestment` tells the accounts that carry the shares, `isElsewhere` others that may have carried them. */
export interface BookedEntries { entries: readonly BookedEntry[]; isInvestment: OnAccount; isElsewhere?: OnAccount }
export const onAccount = (account: number, dimension: number | null = null): OnAccount => (id, its = null) => id === account && its === dimension;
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
export function exchangeFees({ entries, isInvestment, isElsewhere }: BookedEntries, trades: readonly InvestmentTrade[], { linked, possible }: DollarExchanges, rates: Run["rates"], policy: FeePolicy | undefined): ExchangeFees {
  const isMicro = ({ date }: { date: string }) => feeMethodOn(policy, date) === "efs_micro_abridged_cost";
  const buys = new Map(trades.filter(trade => trade.type === "Buy").map(trade => [trade.reference, trade])), expensed = new Set<string>();
  const isPaired = (trade: InvestmentTrade) => trade.fx_fee_eur > 0 && !trade.cash_equivalent && isMicro(trade);
  const dollars = new Map<string, DollarFee>(), fees: ExchangeFees = {
    expensed, dollars,
    debitOf: trade => { const debit = investmentDebit(trade, rates, isMicro(trade), expensed.has(trade.reference)), fee = dollars.get(trade.reference); return debit === undefined || !fee?.is_inside ? debit : debit + fee.in_cost; },
    exchangeFeeOf: trade => { const fee = dollars.get(trade.reference); return !fee || fee.is_inside ? 0 : fee.unknown ?? fee.in_cost; },
  };
  if (!possible.length && ![...buys.values()].some(isPaired)) return fees;
  const entryOf = new Map(entries.flatMap(entry => entry.keys.map(key => [key, entry] as const)));
  const debits = ({ journals }: BookedEntry, is: OnAccount) => journals.flatMap(journal => isEurJournal(journal) ? canonicalPoolPostings(journal.postings ?? [], journal).filter(posting => posting.type === "D" && is(posting.accounts_id, posting.accounts_dimensions_id)) : []);
  const debitsOf = (entry: BookedEntry) => debits(entry, isInvestment).map(posting => posting.amount_cents);
  // Through 0.64 a monthly number did not name its members, and the fee of an exchange was always an expense.
  const isOldMonth = ({ journals }: BookedEntry) => journals.some(({ document_number }) => { const number = baseNumber(document_number ?? ""); return MONTH_NUMBER.test(number) && !claimOf(number); });
  const elsewhere = (entry: BookedEntry) => isElsewhere ? debits(entry, (account, dimension) => isElsewhere(account) && !isInvestment(account, dimension)) : [];
  const links: DollarExchange[] = [], unsettled = new Map<BookedEntry, DollarExchange[]>(), idsOf = ({ journals }: BookedEntry) => journals.map(journal => journal.id).join(" and ");
  for (const { conversion, near, day } of possible) {
    const own = linked.find(link => link.conversion === conversion), entry = entryOf.get(conversion.reference);
    const linkTo = (purchase: InvestmentTrade): DollarExchange => purchase === own?.purchase ? own : { conversion, purchase, cents: feeOfPurchase(conversion.fee_eur_cents, conversion.usd_cents, purchase.pool?.pool_usd_cents ?? 0) };
    const inside = near.filter(purchase => entry && entryOf.get(purchase.reference) === entry), isAlone = entry && !isOldMonth(entry) && !entry.keys.some(key => buys.has(key));
    if (!isAlone || !(debitsOf(entry).length || (entry.keys.length === 1 && elsewhere(entry).length))) {
      if (own) links.push(own);
      else if (entry && inside.length === 1) unsettled.set(entry, [...unsettled.get(entry) ?? [], linkTo(inside[0]!)]);
      continue;
    }
    // The entry put the fee into the cost of a share, whatever this reading shows next to the exchange.
    const named = purchaseInTitle(entry.journals[0]?.title), among = near.length ? near : day;
    const purchase = named === undefined ? own?.purchase ?? (among.length === 1 ? among[0] : undefined) : [...buys.values()].find(trade => memberHash(trade.reference) === named);
    if (purchase) { links.push(linkTo(purchase)); continue; }
    const unknown = `Entry ${idsOf(entry)} has an exchange fee on the investment account, but it cannot be told which purchase of ${conversion.date} it belongs to. Settle it with the owner, then confirm reconciled lots after that day in cost_basis.`;
    for (const purchase of among) if (!dollars.has(purchase.reference)) dollars.set(purchase.reference, { conversion, purchase, cents: 0, in_cost: 0, is_inside: false, unknown });
  }
  /** What the purchases of an entry add to the investment account: without any exchange fee, or with those of `links` and the given others. */
  const sumOf = (entry: BookedEntry, isExpensed: boolean, others: readonly DollarExchange[] = []) => entry.keys.flatMap(key => buys.get(key) ?? [])
    .reduce((total, trade) => total + (investmentDebit(trade, rates, isMicro(trade), isExpensed) ?? Number.NaN), isExpensed ? 0 : [...links, ...others].reduce((sum, { conversion, purchase, cents }) =>
      sum + (isMicro(purchase) && entryOf.get(conversion.reference) === entry && entryOf.get(purchase.reference) === entry ? cents : 0), 0));
  // This reading does not tie these exchanges. Either it never did and their fees are expenses, or a later movement hides the link. The debit tells.
  for (const [entry, lost] of unsettled) {
    const shown = new Set(debitsOf(entry)), fits = (others: readonly DollarExchange[]) => shown.has(sumOf(entry, false, others));
    if (isOldMonth(entry) || shown.has(sumOf(entry, true)) || fits([])) continue;
    const ones = lost.filter(link => fits([link]));
    if (fits(lost)) links.push(...lost); else if (ones.length === 1) links.push(ones[0]!);
  }
  // An entry of several purchases shows one debit: with all the fees, or without them.
  const leavesOut = (entry: BookedEntry) => {
    if (isOldMonth(entry)) return true;
    const shown = new Set(debitsOf(entry)), sum = (isExpensed: boolean) => sumOf(entry, isExpensed);
    return shown.has(sum(true)) && !shown.has(sum(false));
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
    const in_cost = debitsOf(entry).reduce((sum, cents) => sum + cents, 0), [other] = entry.keys.length === 1 ? elsewhere(entry).filter(posting => posting.amount_cents <= link.conversion.fee_eur_cents) : [];
    if (other) return { ...link, in_cost, is_inside: false, is_elsewhere: true, unknown: `Entry ${idsOf(entry)} has the fee of the exchange before this purchase on another investment account or dimension (${[other.accounts_id, other.accounts_dimensions_id].filter(Boolean).join("/")}). Use the same one for the purchase, or correct that entry first.` };
    return { ...link, in_cost, is_inside: false, ...(in_cost > link.conversion.fee_eur_cents
      ? { unknown: `Entry ${idsOf(entry)} of the exchange before this purchase moves more than its fee on the investment account. Check it first.` } : {}) };
  };
  // What is booked comes first. A purchase can have the fees of two entries, but takes no more once it has one.
  const isBooked = (link: DollarExchange) => entryOf.has(link.conversion.reference);
  for (const link of [...links.filter(isBooked), ...links.filter(link => !isBooked(link))]) {
    const { reference } = link.purchase, held = dollars.get(reference), fee = valued(link);
    if (!held || (!held.in_cost && !held.unknown)) dollars.set(reference, fee);
    else if (isBooked(link) && (fee.in_cost || fee.unknown)) {
      const unknown = held.unknown ?? fee.unknown ?? (held.is_inside || fee.is_inside ? `Entries ${idsOf(entryOf.get(held.conversion.reference)!)} and ${idsOf(entryOf.get(link.conversion.reference)!)} both have an exchange fee for this purchase. Check them first.` : undefined);
      dollars.set(reference, { ...held, in_cost: held.in_cost + fee.in_cost, ...(unknown ? { unknown } : {}) });
    }
  }
  return fees;
}

/** The journals of the company, and which accounts of them are of this Lightyear account. */
export interface Books { journals: readonly Journal[]; isInvestment: OnAccount; isBroker: OnAccount; lightyear_account?: string }
/** The entries of purchases in another currency and of their exchanges, for a calculation that has no coverage of the books. */
export function entriesOfPurchases({ journals, isInvestment, isBroker, lightyear_account }: Books, trades: readonly InvestmentTrade[], { possible }: DollarExchanges, rates: Run["rates"]): BookedEntry[] {
  const buys = trades.filter(trade => trade.type === "Buy" && trade.fx_fee_eur > 0), dollars = [...new Set(possible.flatMap(({ near, day }) => near.length ? near : day))], exchanges = possible.map(({ conversion }) => conversion);
  if (!buys.length && !possible.length) return [];
  const all = [...trades, ...exchanges], byHash = new Map(all.map(row => [memberHash(row.reference), row.reference]));
  return journals.flatMap((journal): BookedEntry[] => {
    if (journal.is_deleted || !journal.effective_date || !journal.postings?.length || !isEurJournal(journal)) return [];
    const number = baseNumber(journal.document_number ?? ""), claim = claimOf(number), one = (row: Row) => ({ keys: [row.reference], journals: [journal] });
    if (claim?.kind === "month") return [{ keys: claim.members.flatMap(hash => byHash.get(hash) ?? []), journals: [journal] }];
    // Through 0.64 a monthly number did not name its members.
    const [, holder, month] = MONTH_NUMBER.exec(number) ?? [];
    if (month && lightyear_account && holder !== lightyear_account) return [];
    if (month) return [{ keys: all.filter(row => row.date.startsWith(month)).map(row => row.reference), journals: [journal] }];
    const printed = number.replace(/^LY:/i, ""), named = [...buys, ...dollars, ...exchanges].filter(row => claim?.kind === "movement" ? claim.key === row.reference : !!printed && printed === row.broker_reference);
    if (named.length || claim) return named.map(one);
    const day = journal.effective_date.slice(0, 10), postings = canonicalPoolPostings(journal.postings, journal), has = (type: "D" | "C", cents: number | undefined) => postings.some(posting => posting.type === type && posting.amount_cents === cents && (type === "D" ? isInvestment : isBroker)(posting.accounts_id, posting.accounts_dimensions_id));
    // An amount alone proves nothing: the entry has to move money from Lightyear's account to the shares.
    if (![["D", isInvestment], ["C", isBroker]].every(([type, is]) => postings.some(posting => posting.type === type && (is as OnAccount)(posting.accounts_id, posting.accounts_dimensions_id)))) return [];
    return [...buys.filter(trade => trade.date === day && has("C", Math.round(roundMoney(trade.eur_amount + trade.fx_fee_eur) * 100))),
      ...dollars.filter(trade => trade.date === day && [true, false].some(isMicro => has("D", investmentDebit(trade, rates, isMicro))))].map(one);
  });
}

/** Entries on the day of a purchase that may hold it at another value, so that they do not show where its exchange fee went. */
export function unclearEntries({ journals, isInvestment }: Books, found: readonly BookedEntry[], trades: readonly InvestmentTrade[], { linked }: { linked: readonly DollarExchange[] }, policy: FeePolicy): string {
  const keys = new Set(found.flatMap(entry => entry.keys)), known = new Set(found.flatMap(entry => entry.journals));
  const fees = [...trades.filter(trade => trade.type === "Buy" && trade.fx_fee_eur > 0).map(trade => ({ trade, fee: trade.fx_fee_eur })), ...linked.map(link => ({ trade: link.purchase, fee: link.cents / 100 }))]
    .filter(({ trade }) => !keys.has(trade.reference) && feeMethodOn(policy, trade.date) === "efs_micro_abridged_cost");
  const notes = fees.flatMap(({ trade, fee }) => {
    const ids = journals.filter(journal => !journal.is_deleted && !known.has(journal) && journal.effective_date?.slice(0, 10) === trade.date &&
      journal.postings?.some(posting => !posting.is_deleted && posting.type === "D" && isInvestment(posting.accounts_id, posting.accounts_dimensions_id))).map(journal => journal.id);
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
  if (run.coverage.journals.some(journal => isMicro(journal.effective_date?.slice(0, 10) ?? "") && /^(?:LY:)?OR-/i.test(journal.document_number?.trim() ?? "") && !isCashFundTitle(journal.title) && !journal.title?.endsWith("[efs_micro_abridged_cost]"))) {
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
  const notShares = [accounts.broker_account, accounts.feeAccount, accounts.fxAccount, accounts.gainAccount, accounts.lossAccount];
  const fees = exchangeFees(input.booked ?? { entries: run.coverage.groups, isInvestment: onAccount(accounts.investment_account, accounts.investment_dimension_id), isElsewhere: account => run.isCovered(account) && !notShares.includes(account) },
    all, exchanges, run.rates, reporting_method), { expensed, dollars: dollarFees, debitOf, exchangeFeeOf } = fees;
  for (const fee of dollarFees.values()) {
    // A calculation from the start makes an entry of each movement, whatever the books have.
    if (input.booked) fee.is_inside = false;
    const state = of(fee.conversion.reference), journals = state.state === "disputed" ? run.coverage.journals.filter(journal => state.ids.includes(journal.id!)) : [];
    const isInCost = journals.some(journal => !journal.is_deleted && journal.postings?.some(posting => !posting.is_deleted && posting.accounts_id === accounts.investment_account));
    if (isInCost) fee.unknown = `Entry ${journals.map(journal => journal.id).join(" and ")} may hold the exchange fee of this purchase. Settle it first.`;
    if (fee.unknown && fee.is_elsewhere && isOpen(fee.purchase) && !held.has(fee.purchase.reference)) held.set(fee.purchase.reference, { ...fxReason("usd_pool_prerequisite_unbooked"), message: fee.unknown });
  }
  // A fee-bearing exchange that arrives after its purchase is booked could no longer reach the cost.
  const canBeInCost = (trade: InvestmentTrade) => feeMethodOn(reporting_method, trade.date) !== "efs_fair_value";
  const shortfalls = input.needs_exchanges && open.some(trade => trade.pool?.kind === "buy_relief" && canBeInCost(trade))
    ? usdShortfalls([...run.rows, ...run.later].filter(row => parseLightyearDate(row.date) > run.since), run.start) : new Map<string, number>();
  for (const trade of open) {
    const missing = shortfalls.get(trade.reference);
    if (missing && canBeInCost(trade) && !dollarFees.has(trade.reference) && !held.has(trade.reference)) held.set(trade.reference, { ...fxReason("usd_pool_insufficient"), message:
      `The USD cash before this purchase was ${(missing / 100).toFixed(2)} USD too small, so the exchange that paid for it, or a sale of the cash fund, is missing from what was read. Dollars in the fund do not count until they are sold, and income counts from its own day. ` +
      "Read all activity again, or export the statement through today: the fee of that exchange belongs to the cost of this share. If Lightyear shows no such movement either, the same reading will not help. " +
      'Then book the purchase by hand and answer own_entries, or confirm a new start (book_lightyear_fx_revaluation, mode "opening") on or after its day.' });
  }
  // The exchange of a purchase booked at cost has no entry: it was never booked, or its entry is gone.
  const isBooked = (trade: InvestmentTrade) => of(trade.reference).state === "booked";
  const lost = input.booked ? [] : exchanges.possible.filter(({ conversion }) => of(conversion.reference).state === "open").flatMap(({ conversion, near }) => near.filter(purchase => isMicro(purchase.date) && isBooked(purchase) && !dollarFees.get(purchase.reference)?.in_cost)
    .map(purchase => ({ conversion, purchase, cents: feeOfPurchase(conversion.fee_eur_cents, conversion.usd_cents, purchase.pool?.pool_usd_cents ?? 0) }))).filter(fee => fee.cents > 0);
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
      // Booking a fee again that a sale or the confirmed lots have counted would leave it in the account twice. All are judged on the same
      // positions, before a hold changes them.
      const judged = lost.splice(0).filter(fee => planned.has(fee.conversion.reference)), counted: typeof judged = [], lotsDay = opening?.as_of ?? (judged.length ? factsOf("lots", run.scope)[0]?.as_of : undefined) ?? "";
      const inLots = judged.filter(({ purchase }) => purchase.date <= lotsDay), lotOf = ({ reference }: InvestmentTrade) => opening?.lots.find(lot => lot.reference === reference);
      let best = positions;
      if (opening) for (const fee of judged) if (!inLots.includes(fee)) {
        const all = [...counted, fee], next = replayPositions({ ...params, exchangeFeeOf: trade => { const known = fees.exchangeFeeOf(trade); return typeof known === "string" ? known : all.reduce((sum, { purchase, cents }) => sum + (purchase === trade ? cents : 0), known); } });
        const { isin } = fee.purchase, isProven = !next.unproven.has(isin);
        if (best.unproven.has(isin) ? isProven : isProven && next.gap < best.gap) { counted.push(fee); best = next; }
      }
      for (const fee of judged) {
        const { purchase, conversion, cents } = fee, lot = lotOf(purchase), isCounted = counted.includes(fee);
        // Without an opening no cost is worked out here, so a booked sale may have taken the fee.
        const isUnknown = inLots.includes(fee) ? !(lot && Number(lot.quantity) === purchase.quantity && lot.carrying_cents === fees.debitOf(purchase))
          : (!opening || best.unproven.has(purchase.isin)) && all.some(trade => trade.type === "Sell" && trade.isin === purchase.isin && trade.date >= purchase.date && isBooked(trade));
        if (!isCounted && !isUnknown) continue;
        const unknown = `The cost of ${wrap(purchase.reference)} ${isCounted ? "has already" : "may have"} counted the fee of exchange ${wrap(conversion.reference)} (${(cents / 100).toFixed(2)} EUR), but the entry of that exchange is not there. ` +
          "Restore the original entry. If it cannot be restored, book the same entry by hand, with the fee on the investment account, and answer own_entries." +
          (isCounted ? "" : " If the confirmed lots or the booked sales do not include this fee, book it by hand as an expense instead.");
        dollarFees.set(purchase.reference, { ...fee, in_cost: 0, is_inside: false, ...dollarFees.get(purchase.reference), unknown });
        held.set(conversion.reference, { ...fxReason("usd_pool_prerequisite_unbooked"), message: unknown });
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
