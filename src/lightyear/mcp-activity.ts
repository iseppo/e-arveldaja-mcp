import { createHash } from "node:crypto";
import { z } from "zod";
import { canonicalPlanJson, stripUndefinedDeep } from "../plan-canonicalization.js";

import { addUtcDays } from "../date-utils.js";
import { isStrictDate, parseStrictMonth } from "../strict-date.js";
import { monthEnd } from "./monthly-buys.js";
import { KNOWN_CASH_EQUIVALENT_TICKERS, matchesOrderPrice, moneyToSafeCents } from "./fx.js";
import { classifyLightyearStatementPool } from "./statement-events.js";
import { extractDistributions } from "./distribution-extraction.js";
import { extractTrades, FUNDING_WINDOW_SECONDS, tradeReservedConversionRefsWithFunding } from "./trade-extraction.js";
import { conversionInOrder } from "./conversion-reservations.js";
import { withDealtRates } from "./dealt-rates.js";
import { lightyearTimestampSeconds, parseLightyearDate, type AccountStatementRow } from "./csv.js";
import { CostBasisError } from "./cost-basis.js";
import { getStatementRowCashDelta } from "./statement-cash.js";

const MAX_PAGES = 200;
const PAGE_SIZE = 50;
/** Days in which a currency conversion can still settle and only then appear in listActivity. */
const SETTLEMENT_DAYS = 7;
/** Before Lightyear took its first customers: a reading from here leaves nothing out at the beginning. */
export const HISTORY_FROM = "2020-01-01";
const ACTIVITY_REF = /^LYA-[0-9a-f]{32}$/;

// The host has access to the user's Lightyear connection. This server cannot
// authenticate a peer's output. Bind both passes to the same reviewed month.
const fullActivitySchema = z.object({
  account_id: z.string().trim().regex(/^[A-Za-z0-9_-]{3,96}$/).describe("Selected listAccounts id, distinct from the LY statement code."),
  month: z.string().regex(/^\d{4}-\d{2}$/).optional().describe("Closed calendar month (YYYY-MM). Omit with from/through."),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Per-trade or income window start (UTC day, inclusive). Use with through instead of month."),
  through: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Window end (UTC day, inclusive), at most yesterday UTC. booked_through must then be today UTC."),
  read_from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("listActivity from day when the pages start before the month or window. With USD start 10 days earlier, for the whole history " + HISTORY_FROM + "."),
  booked_through: z.string().describe("Inclusive listActivity to day, UTC. Include later settlements."),
  pages: z.array(z.object({ page: z.number().int().nonnegative(), response: z.unknown() }).strict()).min(1).max(MAX_PAGES)
    .describe("All unfiltered listActivity pages, size 50, zero-based. response is the original object with instruments, items, hasMore."),
  short_pages: z.array(z.number().int().nonnegative()).max(MAX_PAGES).optional()
    .describe("Only after activity_page_size: numbers of the pages that you read again and that again have fewer than 50 items although more follow."),
  reconciled: z.literal(true).optional().describe("For drafts only. Owner checked account mapping, complete executions, cash and positions, FX links and prior bookings."),
}).strict();
export const activitySchema = fullActivitySchema.partial({ account_id: true, booked_through: true, pages: true }).extend({
  page_files: z.array(z.object({ page: z.number().int().nonnegative(), path: z.string().min(1).max(4096) }).strict()).min(1).max(MAX_PAGES).optional()
    .describe("Instead of pages: the page number asked for and the absolute path of a .json file with that unchanged listActivity response. Preferred when the host can save a response to a file."),
  activity_ref: z.string().regex(ACTIVITY_REF).optional()
    .describe("From an earlier answer today: reuses the pages already passed. Omit account_id and booked_through. Add only the next pages, if any. from/through or month may name a later part of the same reading."),
}).strict();
export type ActivityInput = z.infer<typeof fullActivitySchema>;
const money = z.object({ amount: z.number().finite(), currency: z.enum(["EUR", "USD"]) });
const itemSchema = z.object({
  type: z.string(), state: z.string(), time: z.string(), bookedTime: z.string(),
  amount: money.optional(), instrumentId: z.string().optional(), details: z.unknown(),
});
const instrument = z.object({ symbol: z.string().regex(/^[A-Z0-9][A-Z0-9._+:/-]{0,31}$/),
  isin: z.string().regex(/^[A-Z]{2}[A-Z0-9]{9}[0-9]$/), currency: z.string(), type: z.string() });
const pageSchema = z.object({ items: z.array(itemSchema).max(PAGE_SIZE), hasMore: z.boolean(),
  instruments: z.record(z.string(), z.unknown()) });
const order = z.object({
  taxAmount: z.never().optional(),
  side: z.enum(["BUY","SELL"]), filledQuantity: z.number().positive(), fillTime: z.string(),
  averagePrice: money, valueExcludingFees: money, totalCostOrProceeds: money,
  fees: z.record(z.string(), money), conversions: z.array(z.unknown()).length(0),
});
// Failure to parse a positive quantity is not evidence that an order was
// unfilled. Check for partial executions and fees even on older orders.
const zeroMoney = money.extend({ amount: z.literal(0) });
const unfilledOrder = z.object({
  taxAmount: z.never().optional(), filledQuantity: z.literal(0).optional(), fillTime: z.never().optional(),
  fees: z.record(z.string(), zeroMoney).optional(), conversions: z.array(z.unknown()).length(0).optional(),
  valueExcludingFees: zeroMoney.optional(), totalCostOrProceeds: zeroMoney.optional(),
});
/** Anything else that was cancelled before it moved cash (e.g. a stock transfer). */
const cancelledOther = z.object({ fee: zeroMoney.optional(), taxAmount: z.never().optional() });
const conversion = z.object({ taxAmount: z.never().optional(), fromAmount: money, toAmount: money, rate: z.number().positive(), fee: money, waivedFee: money.optional() });
const income = z.object({ grossAmount: money, netAmount: money, taxAmount: money.optional(), fee: money.optional(),
  originalCurrency: z.string(), payoutCurrency: z.string(), isSavingsInstrument: z.boolean().optional(), conversion: z.never().optional() });
/** Orders executed together: the outer amount already covers them, so they are read one by one and must add up to it. */
const grouped = z.object({ taxAmount: z.never().optional(), orders: z.array(z.object({ instrumentId: z.string(), state: z.string(), details: z.unknown() })).min(1) });
const groupedPart = z.object({ side: z.enum(["BUY", "SELL"]), totalCostOrProceeds: money, fillTime: z.string() });
type ActivityItem = z.infer<typeof itemSchema>;
function singleOrders(item: ActivityItem): ActivityItem[] {
  if (!["INVESTMENT_PLAN_ORDER", "ORDER_DRAFT"].includes(item.type) || item.state !== "COMPLETE" || !item.amount) return [item];
  const parts = grouped.safeParse(item.details);
  if (!parts.success) return [item];
  const orders = parts.data.orders.map(({ instrumentId, state, details }): ActivityItem => {
    const part = groupedPart.safeParse(details);
    if (!part.success) return { type: "ORDER", state, time: item.time, bookedTime: item.bookedTime, instrumentId, details };
    const { side, totalCostOrProceeds, fillTime } = part.data;
    return { type: "ORDER", state, time: fillTime, bookedTime: item.bookedTime, instrumentId, details,
      amount: { ...totalCostOrProceeds, amount: side === "BUY" ? -totalCostOrProceeds.amount : totalCostOrProceeds.amount } };
  });
  const { currency } = item.amount;
  const total = orders.reduce((sum, { amount }) => sum + (amount ? amount.currency === currency ? Math.round(amount.amount * 100) : NaN : 0), 0);
  // Left as it is, the item is refused by name below.
  return total === Math.round(item.amount.amount * 100) ? orders : [item];
}
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
function requireEvidence(ok: unknown): asserts ok {
  if (!ok) throw new Error("Unverified Lightyear activity");
}
/** A failed check that can be named to the caller (code plus one-sentence reason). */
class ActivityCheckError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}
function utc(s: string) {
  requireEvidence(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/.test(s) &&
    isStrictDate(s.slice(0,10)) && new Date(s).toISOString().slice(0,19) === s.slice(0,19));
  return s.slice(0,10);
}
function cents(m: z.infer<typeof money>, currency: string) {
  const c = moneyToSafeCents(m.amount);
  requireEvidence(currency === m.currency && c !== null && c / 100 === m.amount && Math.abs(c) < 1e14);
  return c;
}
const utcToday = () => new Date().toISOString().slice(0, 10);
const firstDay = (data: Pick<ActivityInput, "month" | "from" | "read_from">) => data.read_from ?? (data.month !== undefined ? data.month + "-01" : data.from);
/** Pages in order, none left out, none cut short. */
function readPages(data: ActivityInput, from: string | undefined) {
  const missing = (page: number) => new ActivityCheckError("activity_page_missing",
    `Page ${page} of the activity is missing. Call listActivity with from ${from}, to ${data.booked_through}, size ${PAGE_SIZE}, page ${page} and no types filter, and pass its answer too.`);
  return data.pages.map((entry, index) => {
    if (entry.page !== index) throw missing(index);
    const page = pageSchema.parse(entry.response);
    const last = index === data.pages.length - 1;
    // Lightyear counts entries it does not show, so a full page can have 49 items. It looks the same as an answer cut short.
    if (page.hasMore && page.items.length !== PAGE_SIZE && !data.short_pages?.includes(index)) {
      throw new ActivityCheckError("activity_page_size", `Page ${index} has ${page.items.length} items although more follow. Read page ${index} again with size ${PAGE_SIZE} and pass the answer whole. ` +
        `If Lightyear again gives ${page.items.length}, it leaves out an entry that it does not show: pass that page with short_pages [${index}].`);
    }
    if (page.hasMore && last) throw missing(index + 1);
    if (!page.hasMore && !last) throw new ActivityCheckError("activity_pages_inconsistent", `Page ${index} says it is the last one, but more pages were passed. Read all pages again in one go.`);
    requireEvidence(!index || page.items.length);
    return page;
  });
}
function readActivity(input: unknown) {
  const data = fullActivitySchema.parse(input);
  const todayUtc = utcToday();
  requireEvidence(isStrictDate(data.booked_through));
  let from: string, to: string;
  if (data.month !== undefined) {
    requireEvidence(data.from === undefined && data.through === undefined && parseStrictMonth(data.month));
    from = data.month + "-01"; to = monthEnd(data.month);
    if (data.booked_through < to) {
      throw new ActivityCheckError("month_not_closed",
        `booked_through ${data.booked_through} is before the month end ${to}. A month can be read only once it has ended: readable from ${to}, bookable from ${addUtcDays(to, 1)} UTC (booking needs the month end before today). For a part of a month use from/through instead of month.`);
    }
  } else {
    // A window replaces the closed-month rule with an equivalent guarantee:
    // it ends before today UTC (fills can still arrive today) and the pages
    // reach today UTC, so every execution filled in the window that has
    // booked by now is present (bookedTime is never before the fill).
    if (data.from === undefined || data.through === undefined || !isStrictDate(data.from) || !isStrictDate(data.through) || data.from > data.through) {
      throw new ActivityCheckError("activity_window_invalid", "Pass either month or both from and through (YYYY-MM-DD, from on or before through).");
    }
    from = data.from; to = data.through;
    if (to >= todayUtc) {
      throw new ActivityCheckError("window_not_closed",
        `through ${to} is not before today's UTC date ${todayUtc}. Lightyear dates are UTC and today's executions can still arrive: the latest allowed through is yesterday UTC.`);
    }
    if (data.booked_through !== todayUtc) {
      throw new ActivityCheckError("window_settlements_incomplete",
        `booked_through ${data.booked_through} must be today's UTC date ${todayUtc} for a window, so late settlements of the window are included.`);
    }
  }
  if (data.booked_through > todayUtc) {
    throw new ActivityCheckError("booked_through_after_today_utc",
      `booked_through ${data.booked_through} is after today's UTC date ${todayUtc}; Lightyear dates are UTC.`);
  }
  const currentCoverage = data.booked_through === todayUtc && to < todayUtc;
  const account_digest = digest(data.account_id);
  const rows: AccountStatementRow[] = [];
  const seen = new Set<string>();
  const instruments = new Map<string,string>();
  let ignored = 0, later = 0, before = 0, last = Infinity;
  /** Month form: orders filled before the month but booked in it (not in this draft; see earlyOrders). */
  const earlyOrders: Array<{ reference: string; date: string; ts: number; isin: string; side: "Buy" | "Sell"; quantity: number; ticker: string; ccy: string; cents: number }> = [];
  /** Month form: income dated before the month but booked in it (not in this month's income; see book_lightyear_distributions). */
  const earlyIncome: Array<{ reference: string; date: string; type: string; ccy: string; cents: number; ticker: string; isin: string }> = [];
  /** Movements in another currency dated before the period: context for pairing, never booked from this period. */
  const earlyRows: AccountStatementRow[] = [];
  /** Those of them that settled inside the period. */
  const settledInside = new Set<string>();
  const readFrom = data.read_from ?? from;
  requireEvidence(isStrictDate(readFrom));
  if (readFrom > from) {
    throw new ActivityCheckError("activity_not_read_from", `The pages were read from ${readFrom}, but the period starts on ${from}. Read listActivity again with from ${from}.`);
  }
  for (const page of readPages(data, readFrom)) {
    for (const i of page.items.flatMap(singleOrders)) try {
      const booked = utc(i.bookedTime);
      if (booked < readFrom || booked > data.booked_through) {
        throw new ActivityCheckError("activity_outside_period", `The activity has an item booked on ${booked}, outside ${readFrom} to ${data.booked_through}. Pass the pages of one reading with exactly these dates.`);
      }
      const day = utc(i.time);
      if (i.state === "COMPLETE") {
        requireEvidence(Date.parse(i.bookedTime) <= last);
        last = Date.parse(i.bookedTime);
      }
      const isOrder = ["ORDER", "SAVINGS_DEPOSIT", "SAVINGS_WITHDRAWAL"].includes(i.type);
      if (["CANCELLED","REJECTED","EXPIRED"].includes(i.state)) {
        requireEvidence(!i.amount && (isOrder ? unfilledOrder : cancelledOther).safeParse(i.details).success);
        ignored++;
        continue;
      }
      requireEvidence(i.state === "COMPLETE" && day <= booked);
      const execution = isOrder ? order.parse(i.details) : undefined;
      const filled = execution?.fillTime ?? i.time;
      const effective = utc(filled);
      if (execution) requireEvidence(day <= effective && effective <= booked);
      // The identity hashes the fill instant in one canonical form, so the same
      // execution keeps its reference however the timestamp is written. This
      // normalisation changed `-MCP-` references only for pre-release per-trade
      // and income journals; v0.51.0 never created such journals.
      const instant = new Date(filled).toISOString().replace(/\.000Z$/, "Z");
      const identity = (ccy: string, amount: number) => digest(JSON.stringify([account_digest,i.type,instant,i.instrumentId,ccy,amount]));
      const early = effective < from && (i.type === "CONVERSION" || (!!i.amount && i.amount.currency !== "EUR"));
      // A later part of a longer reading: what listActivity would not have listed for the period alone.
      if (booked < from && !early) continue;
      if (booked >= from && (effective > to || (effective < from && data.month !== undefined))) {
        later++;
        if (effective < from && execution && i.amount) {
          const amount = cents(i.amount, i.amount.currency);
          const security = i.instrumentId ? instrument.safeParse(page.instruments[i.instrumentId]) : undefined;
          earlyOrders.push({ reference: "OR-MCP-" + identity(i.amount.currency, amount).slice(0,32).toUpperCase(), date: effective, ts: Math.floor(Date.parse(filled) / 1000), isin: security?.success ? security.data.isin : "",
            side: execution.side === "BUY" ? "Buy" : "Sell", quantity: execution.filledQuantity,
            ticker: security?.success ? security.data.symbol : "", ccy: i.amount.currency, cents: amount });
        } else if (effective < from && i.amount && ["DIVIDEND", "INTEREST", "REWARD"].includes(i.type)) {
          const amount = cents(i.amount, i.amount.currency);
          const security = i.instrumentId ? instrument.safeParse(page.instruments[i.instrumentId]) : undefined;
          earlyIncome.push({ reference: (i.type === "REWARD" ? "RW" : "IN") + "-MCP-" + identity(i.amount.currency, amount).slice(0,32).toUpperCase(),
            date: effective, type: i.type, ccy: i.amount.currency, cents: amount,
            ticker: security?.success ? security.data.symbol : "", isin: security?.success ? security.data.isin : "" });
        }
        if (!early) continue;
      }
      // Window form: a fill before `from` that booked only after the previous
      // window was read is in scope; the duplicate checks decide whether it
      // is already booked.
      if (effective < from && booked >= from && data.month === undefined) before++;
      requireEvidence(i.amount);
      const ccy = i.amount.currency, amount = cents(i.amount,ccy);
      const security = i.instrumentId ? instrument.parse(page.instruments[i.instrumentId]) : undefined;
      if (i.instrumentId && security) {
        const signature = JSON.stringify(security);
        requireEvidence(!instruments.has(i.instrumentId) || instruments.get(i.instrumentId) === signature);
        instruments.set(i.instrumentId,signature);
      }
      const id = identity(ccy, amount);
      if (seen.has(id)) {
        throw new ActivityCheckError("activity_identical_items",
          `Two ${i.type} items with the same instrument, currency and amount have the same time (${instant}). If new activity arrived while the pages were being read, one item is listed on two pages: read all pages again. ` +
          "If they are still there twice, they cannot be told apart without a broker reference, so this activity is not booked. Use the Account Statement CSV for this period.");
      }
      seen.add(id);
      const date = effective.split("-").reverse().join("/") + " " + filled.slice(11,19);
      const add = (prefix: string, type: AccountStatementRow["type"], gross: number, net: number, fee: number,
        fields: Partial<AccountStatementRow> = {}) => {
        const reference = prefix + "-MCP-" + id.slice(0,32).toUpperCase();
        if (early && booked >= from) settledInside.add(reference);
        const target = early ? earlyRows : rows;
        target.push({ row_index: target.length, date, type, reference, ticker: security?.symbol ?? "", isin: security?.isin ?? "",
        quantity: 0, price_per_share: 0, gross_amount: gross/100, net_amount: net/100, ccy,
        fee: fee/100, tax_amount: 0, fx_rate: 0, ...fields });
      };
      if (execution) {
        const d = execution, buy = d.side === "BUY", sweep = i.type !== "ORDER";
        requireEvidence(security && security.currency === ccy && sweep === KNOWN_CASH_EQUIVALENT_TICKERS.has(security.symbol));
        requireEvidence(sweep ? (buy === (i.type === "SAVINGS_DEPOSIT") && d.averagePrice.amount === 1)
          : ["COMMON_STOCK","ETF","ADR"].includes(security.type));
        const value = cents(d.valueExcludingFees,ccy);
        let fees = 0;
        for (const fee of Object.values(d.fees)) { const f = cents(fee,ccy); requireEvidence(f >= 0); fees += f; }
        requireEvidence(value > 0 && amount === (buy ? -value : value) - fees && (buy ? amount < 0 : amount > 0) &&
          cents(d.totalCostOrProceeds,ccy) === Math.abs(amount) && d.averagePrice.currency === ccy &&
          matchesOrderPrice(d.filledQuantity, d.averagePrice.amount, value / 100));
        const q = d.filledQuantity.toFixed(9);
        requireEvidence(Number(q) === d.filledQuantity);
        add("OR",buy ? "Buy":"Sell",buy ? -amount : value,buy ? value : amount,fees,
          { quantity: d.filledQuantity, quantity_text: q, price_per_share: d.averagePrice.amount });
      } else if (i.type === "CONVERSION") {
        const d = conversion.parse(i.details), src = d.fromAmount.currency;
        const debit = cents(d.fromAmount,src), fee = cents(d.fee,src);
        requireEvidence(!security && !d.waivedFee && src !== ccy && debit > fee && fee >= 0 &&
          cents(d.toAmount,ccy) === amount && amount > 0 && Math.abs((debit-fee)*d.rate-amount) <= 0.51 * (1 + d.rate) + debit*0.0000051);
        add("CN","Conversion",-debit,fee-debit,fee,{ccy:src,ticker:src,fx_rate:d.rate});
        // As the CSV prints it: 1 / rate cut off after five decimals.
        add("CN","Conversion",amount,amount,0,{ticker:ccy,fx_rate:Math.floor(1e5 / d.rate + 1e-6) / 1e5});
      } else if (i.type === "INTEREST" || i.type === "DIVIDEND") {
        const d = income.parse(i.details), gross = cents(d.grossAmount,ccy);
        const tax = d.taxAmount ? cents(d.taxAmount,ccy) : 0, fee = d.fee ? cents(d.fee,ccy) : 0;
        requireEvidence(ccy === d.originalCurrency && ccy === d.payoutCurrency && tax >= 0 && fee >= 0 &&
          gross > 0 && amount >= 0 && gross === amount + tax + fee && amount === cents(d.netAmount,ccy));
        if (d.isSavingsInstrument) requireEvidence(security && KNOWN_CASH_EQUIVALENT_TICKERS.has(security.symbol));
        add("IN",i.type === "DIVIDEND" ? "Dividend" : d.isSavingsInstrument ? "Distribution" : "Interest",gross,amount,fee,{tax_amount:tax/100});
      } else if (i.type === "REWARD") {
        requireEvidence(ccy === "EUR" && amount > 0 && z.object({type:z.enum(["CASH","STOCK_RANDOM_CASH","STOCK_CASH"])}).safeParse(i.details).success);
        add("RW","Reward",amount,amount,0);
      } else {
        const d = z.object({amount:money,fee:money.optional()}).parse(i.details);
        const deposit = i.type === "DEPOSIT";
        requireEvidence((deposit || i.type === "WITHDRAWAL") && ccy === "EUR" && (deposit ? amount > 0 : amount < 0) &&
          cents(d.amount,ccy) === Math.abs(amount) && (!d.fee || cents(d.fee,ccy) === 0));
        add(deposit?"DT":"WL",deposit?"Deposit":"Withdrawal",amount,amount,0);
      }
    } catch (error) {
      if (error instanceof ActivityCheckError) throw error;
      throw new ActivityCheckError("activity_item_unsupported", `The item ${/^[A-Z_]{1,40}$/.test(i.type) ? i.type : "of unknown type"} of ${/^[\dT:.Z-]{10,32}$/.test(i.time) ? i.time : "an unreadable time"} ` +
        "cannot be read as a finished movement (unsupported kind, still pending, or amounts that do not add up). Nothing is left out silently, so this activity is not used.");
    }
  }
  // Before anything pairs or values: every use of the activity sees the same rates.
  for (const list of [rows, earlyRows]) list.splice(0, list.length, ...withDealtRates(list).rows);
  const trades = extractTrades(rows,{fundingTickers:KNOWN_CASH_EQUIVALENT_TICKERS}).trades.filter(t=>!t.cash_equivalent);
  const context = renumbered([...earlyRows, ...rows]);
  const { events } = classifyLightyearStatementPool(context, KNOWN_CASH_EQUIVALENT_TICKERS);
  const passing = new Set(events.filter(e => e.role === "pass_through").map(e => e.ref));
  // A conversion and its trade settle on different days. One that settled in this period without its trade in
  // the pages would look like a conversion of its own.
  const alone = earlyRows.filter(r => r.type === "Conversion" && settledInside.has(r.reference) && !passing.has(r.reference)).map(r => parseLightyearDate(r.date)).sort()[0];
  if (alone !== undefined && alone < readFrom) {
    throw new ActivityCheckError("activity_read_earlier", `A currency conversion of ${alone} settled after ${readFrom}, and the pages do not show what it belongs to. ` +
      `Read all pages again: listActivity with from ${addUtcDays(alone, -3)}, to ${data.booked_through}, size ${PAGE_SIZE}, and pass read_from ${addUtcDays(alone, -3)} with the same period.`);
  }
  const isOrderRow = (r: AccountStatementRow) => r.type === "Buy" || r.type === "Sell";
  const isFund = (r: AccountStatementRow) => isOrderRow(r) && KNOWN_CASH_EQUIVALENT_TICKERS.has(r.ticker);
  const once = (list: AccountStatementRow[]) => list.filter((r, i) => list.findIndex(o => o.reference === r.reference) === i);
  /** Dated before the period, settled in it and not shown to be booked with something else. They need a period of their own. */
  const earlyForeign = earlyRows.filter(r => settledInside.has(r.reference) && !isFund(r) &&
    (r.type === "Conversion" ? !passing.has(r.reference) : data.month === undefined));
  /** EUR cash of an early trade with a conversion of its own, to recognise its journal from the other source. */
  const earlyCash = new Map(extractTrades(context, { fundingTickers: KNOWN_CASH_EQUIVALENT_TICKERS }).trades
    .filter(t => t.ccy !== "EUR" && !t.pool && !t.fx_review_reason)
    .map(t => [t.reference, Math.round((t.type === "Buy" ? -(t.eur_amount + t.fx_fee_eur) : t.eur_amount) * 100)]));
  // USD without a conversion of its own counts as kept at Lightyear. For a recent movement that is not known yet.
  const settled = addUtcDays(data.booked_through, -SETTLEMENT_DAYS);
  const paired = extractDistributions(rows, tradeReservedConversionRefsWithFunding(rows, KNOWN_CASH_EQUIVALENT_TICKERS)).distributions
    .filter(d => d.fx_provenance?.source === "statement_conversion");
  // Farther apart a pair holds only while nothing nearer appears, so a recent one waits too.
  const time = (index: number) => lightyearTimestampSeconds(rows[index]!.date)!;
  // In the wrong order it may belong to a later movement that is not in the pages yet.
  const near = ([index, ...conversion]: number[]) => conversion.every(leg => Math.abs(time(leg) - time(index!)) <= FUNDING_WINDOW_SECONDS &&
    conversionInOrder(rows[index!]!.type, time(index!), time(leg)));
  const converted = new Set([
    ...trades.filter(t => t.ccy !== "EUR" && !t.pool && !t.fx_review_reason).map(t => [t.row_index, ...t.conversion_row_indexes]),
    ...paired.map(d => [d.row_index, ...(d.fx_provenance?.source === "statement_conversion" ? d.fx_provenance.conversion_row_indexes : [])]),
  ].filter(near).flat().map(index => rows[index]!.reference));
  const held = new Set(rows.filter(r => (r.ccy !== "EUR" || r.type === "Conversion") && !isFund(r) &&
    parseLightyearDate(r.date) > settled && !converted.has(r.reference)).map(r => r.reference));
  // Held rows last, so that the bookable part keeps its row numbers.
  const kept = rows.filter(r => !held.has(r.reference));
  const all = renumbered([...kept, ...rows.filter(r => held.has(r.reference))]);
  const perTradeRows = all.slice(0, kept.length);
  const perTradeHeld = once(all.slice(kept.length)).map(r => ({ reference: r.reference, type: r.type, date: r.date, ticker: r.ticker, ccy: r.ccy, amount: r.gross_amount,
    reason: `A currency conversion can take up to ${SETTLEMENT_DAYS} days to appear, so it is not known yet whether this amount stayed in USD. Book it from ${addUtcDays(parseLightyearDate(r.date), SETTLEMENT_DAYS)} on, with a period that includes its day.` }));
  const soldUsd = new Set(events.filter(e => e.role === "conversion_out").map(e => e.ref));
  // Trades and USD movements pair and book by the statement rules. What cannot be proved is held there.
  const eligible = data.month !== undefined && currentCoverage && (trades.length > 0 || rows.some(r => soldUsd.has(r.reference))) && !held.size;
  return { rows: all, perTradeRows, perTradeHeld, earlyOrders, earlyIncome, earlyRows, earlyForeign, earlyCash, readFrom, window: data.month === undefined, reconciled: data.reconciled === true, period:{from,to,account_digest},
    evidence:{ source:"lightyear_mcp" as const, ...(data.month !== undefined ? { month:data.month } : { from, through: to }),
      booked_through:data.booked_through, current_coverage: currentCoverage, pages:data.pages.length,
      account_digest, activity_sha256:digest(canonicalPlanJson({from,to,account_digest,rows})), ignored_unfilled:ignored, ...(data.short_pages ? { short_pages: data.short_pages } : {}),
      [data.month !== undefined ? "outside_month" : "outside_window"]:later, ...(data.month === undefined ? { before_window: before } : {}), trade_count:trades.length, per_trade_held: perTradeHeld.length, eligible_for_mixed_draft:eligible,
      note: [
        "Local references. Check the account, cash, positions and late settlements.",
        data.month === undefined ? "Window for per-trade entries or income. A monthly draft needs a closed month." +
          (before ? ` ${before} item(s) filled before the window booked inside it; they are checked against existing entries like the others.` : "")
          : eligible ? "For the monthly trade draft verify opening holdings and each FX link."
          : !currentCoverage ? "After month end refresh all activity through today UTC to include late settlements."
          : held.size ? `${perTradeHeld.length} USD movement(s) of the last ${SETTLEMENT_DAYS} days may still get a currency conversion. Book this month from ${perTradeHeld.map(r => addUtcDays(parseLightyearDate(r.date), SETTLEMENT_DAYS)).sort().at(-1)} on.`
          : "No securities trades and no separate conversions for a monthly draft.",
        ...(rows.some(r => ["Interest", "Dividend", "Distribution", "Reward"].includes(r.type))
          ? ["Book income separately with book_lightyear_distributions, before the trades."] : []),
      ].join(" ") } };
}

const renumbered = (rows: readonly AccountStatementRow[]) => rows.map((row, row_index) => ({ ...row, row_index }));

export function parseActivity(input: unknown) {
  try { return readActivity(input); } catch { return undefined; }
}
/** The named failing check of an mcp_activity input, when one is known. */
export function activityFailure(input: unknown): { code: string; reason: string } | undefined {
  try { readActivity(input); } catch (error) {
    if (error instanceof ActivityCheckError) return { code: error.code, reason: error.message };
  }
  return undefined;
}
export const activityHelp = "Use complete unfiltered listActivity pages from the selected account. Include all settlements through today UTC for a draft. Check page order, timestamps, instruments, cash and fees.";

/** Pages passed today, per company, so that later calls need not carry them again. In memory only. */
const readings = new Map<string, { scope: string; data: ActivityInput; read_from: string; open: boolean }>();
const MAX_READINGS = 8;
type LoadedActivity = { input: ActivityInput; activity_ref: string } | { failure: { code: string; reason: string } };

const fail = (code: string, reason: string) => ({ failure: { code, reason } });
/** Turn the tool argument into a complete input: read page files, take up an earlier reading, add pages to it. */
async function loadActivity(raw: unknown, scope: string, readFile: (path: string) => Promise<string>): Promise<LoadedActivity> {
  const parsed = activitySchema.safeParse(raw);
  if (!parsed.success) return fail("activity_input_invalid", "The activity input is not in the expected form.");
  const { activity_ref, page_files, pages = [], ...given } = parsed.data;
  if (page_files && pages.length) return fail("activity_input_invalid", "Pass either pages or page_files.");
  const earlier = activity_ref === undefined ? undefined : readings.get(activity_ref);
  if (activity_ref !== undefined && (!earlier || earlier.scope !== scope || earlier.data.booked_through !== utcToday())) {
    return fail("activity_ref_expired", "This activity_ref is not available any more (it lasts until the end of the UTC day it was read, while the server runs). Read listActivity again.");
  }
  if (earlier && ((given.account_id ?? earlier.data.account_id) !== earlier.data.account_id || (given.read_from ?? earlier.read_from) !== earlier.read_from ||
      (given.booked_through ?? earlier.data.booked_through) !== earlier.data.booked_through)) {
    return fail("activity_input_invalid", "account_id, read_from and booked_through belong to the reading of activity_ref. Omit them.");
  }
  const known = earlier?.data.pages ?? [];
  let added: Array<{ page: number; response?: unknown }> = pages;
  if (page_files) {
    try {
      added = [];
      for (const { page, path } of page_files) added.push({ page, response: JSON.parse(await readFile(path)) as unknown });
    } catch {
      return fail("activity_file_unreadable", "A page file could not be read. Use absolute paths of .json files in an allowed folder, each holding one unchanged listActivity response.");
    }
  }
  const { month, from, through, reconciled, short_pages = [] } = given;
  const short = [...new Set([...(earlier?.data.short_pages ?? []), ...short_pages])];
  const period = month !== undefined || from !== undefined || through !== undefined ? { month, from, through }
    : { month: earlier?.data.month, from: earlier?.data.from, through: earlier?.data.through };
  const complete = fullActivitySchema.safeParse(stripUndefinedDeep({ ...period, reconciled, read_from: earlier?.read_from ?? given.read_from,
    account_id: earlier?.data.account_id ?? given.account_id, booked_through: earlier?.data.booked_through ?? given.booked_through,
    pages: [...known, ...added], short_pages: short.length ? short : undefined }));
  if (!complete.success) return fail("activity_input_invalid", "Pass account_id, month (or from and through), booked_through and pages, or an activity_ref.");
  const input = complete.data;
  const readFrom = firstDay(input);
  if (readFrom === undefined) return fail("activity_window_invalid", "Pass either month or both from and through (YYYY-MM-DD, from on or before through).");
  const ref = "LYA-" + digest(canonicalPlanJson([scope, input.account_id, input.booked_through, readFrom, input.month ?? [input.from, input.through], input.pages.map(p => digest(JSON.stringify(p.response)))])).slice(0, 32);
  const open = pageSchema.safeParse(input.pages.at(-1)!.response);
  let missing: ActivityCheckError | undefined;
  try {
    readPages(input, readFrom);
  } catch (error) {
    // Only a missing last page leaves a reading open.
    if (!(error instanceof ActivityCheckError) || error.code !== "activity_page_missing" || !open.success || !open.data.hasMore ||
        input.pages.some((entry, index) => entry.page !== index)) {
      return error instanceof ActivityCheckError ? fail(error.code, error.message) : fail("activity_page_unreadable", "A page is not an unchanged listActivity response.");
    }
    missing = error;
  }
  if (activity_ref) {
    readings.delete(activity_ref);
    // Another period of a complete reading has a reference of its own, and the earlier one stays.
    if (!earlier!.open) readings.set(activity_ref, earlier!);
  }
  readings.delete(ref);
  readings.set(ref, { scope, data: input, read_from: readFrom, open: missing !== undefined });
  while (readings.size > MAX_READINGS) readings.delete(readings.keys().next().value!);
  if (missing) return fail(missing.code, `${missing.message} Repeat this call with activity_ref ${ref} and only the new pages (page numbers go on). The ${input.pages.length} page(s) passed so far are kept.`);
  return { activity_ref: ref, input: { ...input, read_from: readFrom } };
}

/**
 * Whether rows read from an account's start can be its whole history: from an empty account no currency may
 * ever be below zero at the end of a day. Interest is the exception: Lightyear can date it days after the money was there. A sale beyond the holding is the split guard's question (cost-comparison.ts).
 */
function historyGap(rows: readonly AccountStatementRow[]): string | undefined {
  const days = new Map<string, AccountStatementRow[]>();
  for (const row of rows) {
    const day = parseLightyearDate(row.date);
    days.set(day, [...(days.get(day) ?? []), row]);
  }
  const cash = new Map<string, number>();
  for (const day of [...days.keys()].sort()) {
    for (const row of days.get(day)!) {
      const delta = getStatementRowCashDelta(row);
      if (delta) cash.set(row.ccy, (cash.get(row.ccy) ?? 0) + Math.round(delta.amount * 100));
    }
    const latest = addUtcDays(day, 31);
    const lateIncome = (ccy: string) => rows.filter(row => row.ccy === ccy && ["Interest", "Distribution"].includes(row.type) && parseLightyearDate(row.date) > day && parseLightyearDate(row.date) <= latest)
      .reduce((sum, row) => sum + Math.round(row.net_amount * 100), 0);
    const what = [...cash].find(([ccy, cents]) => cents < 0 && cents + lateIncome(ccy) < 0)?.[0];
    if (what) return `By the end of ${day} more ${what} has left the account than ever arrived, so something before that day is missing. Read listActivity from ${HISTORY_FROM}, all pages, without a types filter.`;
  }
  return undefined;
}

export type LightyearActivity = ReturnType<typeof readActivity>;
/** What a tool needs from its mcp_activity argument: the checked activity, or the named reason there is none. */
export async function openActivity(raw: unknown, scope: string, readFile: (path: string) => Promise<string>): Promise<
  { activity: LightyearActivity; input: ActivityInput; activity_ref: string; failure?: undefined } |
  { activity?: undefined; input?: undefined; activity_ref?: undefined; failure?: { code: string; reason: string } }> {
  if (raw === undefined) return {};
  const loaded = await loadActivity(raw, scope, readFile);
  if ("failure" in loaded) return loaded;
  const activity = parseActivity(loaded.input);
  if (activity) return { ...loaded, activity };
  const failure = activityFailure(loaded.input);
  return failure ? { failure } : fail("activity_unreadable", "The activity cannot be read.");
}

/** The whole history through a day, for opening holdings and comparisons. Throws the reason when it cannot be complete. */
export function wholeHistory(activity: LightyearActivity, input: ActivityInput, through: string): { rows: AccountStatementRow[]; period: { from: string; to: string } } {
  if (activity.readFrom > HISTORY_FROM) {
    throw new CostBasisError(`This needs the whole history, but the activity was read from ${activity.readFrom}. Read listActivity from ${HISTORY_FROM} to ${input.booked_through}, all pages, and pass read_from ${HISTORY_FROM}.`);
  }
  let history: LightyearActivity;
  try {
    history = readActivity({ ...input, month: undefined, from: HISTORY_FROM, through });
  } catch (error) {
    throw error instanceof ActivityCheckError ? new CostBasisError(error.message) : error;
  }
  if (history.perTradeHeld.length) throw new CostBasisError(`${history.perTradeHeld[0]!.date} ${history.perTradeHeld[0]!.type}: ${history.perTradeHeld[0]!.reason}`);
  const gap = historyGap(history.rows);
  if (gap) throw new CostBasisError(gap);
  return { rows: history.rows, period: { from: HISTORY_FROM, to: through } };
}
