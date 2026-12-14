import { createHash } from "node:crypto";
import { z } from "zod";
import { canonicalPlanJson } from "../plan-canonicalization.js";

import { isStrictDate, parseStrictMonth } from "../strict-date.js";
import { monthEnd } from "./monthly-buys.js";
import { KNOWN_CASH_EQUIVALENT_TICKERS, moneyToSafeCents, tradeConversionAmountCcy } from "./fx.js";
import { extractTrades, FUNDING_WINDOW_SECONDS } from "./trade-extraction.js";
import { lightyearTimestampSeconds, type AccountStatementRow } from "./csv.js";

// The host has access to the user's Lightyear connection. This server cannot
// authenticate a peer's output. Bind both passes to the same reviewed month.
export const activitySchema = z.object({
  account_id: z.string().regex(/^[A-Za-z0-9_-]{3,96}$/).describe("Selected listAccounts id, distinct from the LY statement code."),
  month: z.string().regex(/^\d{4}-\d{2}$/),
  booked_through: z.string().describe("Inclusive listActivity to day, UTC. Start on day 1, include later settlements."),
  pages: z.array(z.object({ page: z.number().int().nonnegative(), response: z.unknown() }).strict()).min(1).max(64)
    .describe("All unfiltered listActivity pages, size 50, zero-based. response is the original object with instruments, items, hasMore."),
  reconciled: z.literal(true).optional().describe("For drafts only. Owner checked account mapping, complete executions, cash and positions, FX links and prior bookings."),
}).strict();
const money = z.object({ amount: z.number().finite(), currency: z.enum(["EUR", "USD"]) });
const itemSchema = z.object({
  type: z.string(), state: z.string(), time: z.string(), bookedTime: z.string(),
  amount: money.optional(), instrumentId: z.string().optional(), details: z.unknown(),
});
const instrument = z.object({ symbol: z.string().regex(/^[A-Z0-9][A-Z0-9._+:/-]{0,31}$/),
  isin: z.string().regex(/^[A-Z]{2}[A-Z0-9]{9}[0-9]$/), currency: z.string(), type: z.string() });
const pageSchema = z.object({ items: z.array(itemSchema).max(50), hasMore: z.boolean(),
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
const conversion = z.object({ taxAmount: z.never().optional(), fromAmount: money, toAmount: money, rate: z.number().positive(), fee: money, waivedFee: money.optional() });
const income = z.object({ grossAmount: money, netAmount: money, taxAmount: money.optional(), fee: money.optional(),
  originalCurrency: z.string(), payoutCurrency: z.string(), isSavingsInstrument: z.boolean().optional(), conversion: z.never().optional() });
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
function readActivity(input: unknown) {
  const data = activitySchema.parse(input);
  requireEvidence(parseStrictMonth(data.month) && isStrictDate(data.booked_through));
  const from = data.month + "-01", to = monthEnd(data.month);
  const todayUtc = new Date().toISOString().slice(0, 10);
  if (data.booked_through < to) {
    throw new ActivityCheckError("month_not_closed",
      `booked_through ${data.booked_through} is before the month end ${to}. A month can be read only once it has ended: the first allowed booked_through is ${to}, on or after that UTC date.`);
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
  let ignored = 0, later = 0, last = Infinity;
  for (const [index,p] of data.pages.entries()) {
    const page = pageSchema.parse(p.response);
    requireEvidence(index === p.page && page.hasMore === (index < data.pages.length - 1) &&
      (!page.hasMore || page.items.length === 50) && (!index || page.items.length));
    for (const i of page.items) {
      const booked = utc(i.bookedTime);
      requireEvidence(booked >= from && booked <= data.booked_through);
      const day = utc(i.time);
      if (i.state === "COMPLETE") {
        requireEvidence(Date.parse(i.bookedTime) <= last);
        last = Date.parse(i.bookedTime);
      }
      const isOrder = ["ORDER", "SAVINGS_DEPOSIT", "SAVINGS_WITHDRAWAL"].includes(i.type);
      if (["CANCELLED","REJECTED","EXPIRED"].includes(i.state)) {
        requireEvidence(isOrder && !i.amount && unfilledOrder.safeParse(i.details).success);
        ignored++;
        continue;
      }
      requireEvidence(i.state === "COMPLETE" && day <= booked);
      const execution = isOrder ? order.parse(i.details) : undefined;
      const filled = execution?.fillTime ?? i.time;
      const effective = utc(filled);
      if (execution) requireEvidence(day <= effective && effective <= booked);
      if (effective < from || effective > to) { later++; continue; }
      requireEvidence(i.amount);
      const ccy = i.amount.currency, amount = cents(i.amount,ccy);
      const security = i.instrumentId ? instrument.parse(page.instruments[i.instrumentId]) : undefined;
      if (i.instrumentId && security) {
        const signature = JSON.stringify(security);
        requireEvidence(!instruments.has(i.instrumentId) || instruments.get(i.instrumentId) === signature);
        instruments.set(i.instrumentId,signature);
      }
      const id = digest(JSON.stringify([account_digest,i.type,filled,i.instrumentId,ccy,amount]));
      requireEvidence(!seen.has(id));
      seen.add(id);
      const date = effective.split("-").reverse().join("/") + " " + filled.slice(11,19);
      const add = (prefix: string, type: AccountStatementRow["type"], gross: number, net: number, fee: number,
        fields: Partial<AccountStatementRow> = {}) => rows.push({ row_index: rows.length, date, type,
        reference: prefix + "-MCP-" + id.slice(0,32).toUpperCase(), ticker: security?.symbol ?? "", isin: security?.isin ?? "",
        quantity: 0, price_per_share: 0, gross_amount: gross/100, net_amount: net/100, ccy,
        fee: fee/100, tax_amount: 0, fx_rate: 0, ...fields });
      if (execution) {
        const d = execution, buy = d.side === "BUY", sweep = i.type !== "ORDER";
        requireEvidence(security && security.currency === ccy && sweep === KNOWN_CASH_EQUIVALENT_TICKERS.has(security.symbol));
        requireEvidence(sweep ? (buy === (i.type === "SAVINGS_DEPOSIT") && d.averagePrice.amount === 1)
          : ["COMMON_STOCK","ETF"].includes(security.type));
        const value = cents(d.valueExcludingFees,ccy);
        let fees = 0;
        for (const fee of Object.values(d.fees)) { const f = cents(fee,ccy); requireEvidence(f >= 0); fees += f; }
        requireEvidence(value > 0 && amount === (buy ? -value : value) - fees && (buy ? amount < 0 : amount > 0) &&
          cents(d.totalCostOrProceeds,ccy) === Math.abs(amount) && d.averagePrice.currency === ccy &&
          moneyToSafeCents(d.averagePrice.amount * d.filledQuantity) === value);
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
        add("CN","Conversion",amount,amount,0,{ticker:ccy,fx_rate:1/d.rate});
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
    }
  }
  const trades = extractTrades(rows,{fundingTickers:KNOWN_CASH_EQUIVALENT_TICKERS}).trades.filter(t=>!t.cash_equivalent);
  const linked = new Set(trades.map(t=>t.conversion_ref).filter(Boolean));
  const usdLegs = new Map(rows.filter(r => r.type === "Conversion" && r.ccy === "USD").map(r => [r.reference,r]));
  const eligible = currentCoverage && trades.length > 0 && trades.every(t => {
    if (t.fx_review_reason || t.pool) return false;
    if (t.ccy === "EUR") return true;
    const leg = t.conversion_ref && usdLegs.get(t.conversion_ref);
    if (!leg) return false;
    // Local references cannot prove that a same-amount exchange hours away
    // funded the trade. Require the existing proximity rule even for one pair.
    const fill = lightyearTimestampSeconds(t.datetime);
    const exchange = lightyearTimestampSeconds(leg.date);
    return fill !== null && exchange !== null && Math.abs(fill - exchange) <= FUNDING_WINDOW_SECONDS &&
      moneyToSafeCents(Math.abs(leg.gross_amount)) === moneyToSafeCents(tradeConversionAmountCcy(rows[t.row_index]!));
  }) && rows.every(r => r.type === "Conversion" ? linked.has(r.reference) : r.ccy === "EUR" ||
      (!KNOWN_CASH_EQUIVALENT_TICKERS.has(r.ticker) && (r.type === "Buy" || r.type === "Sell")));
  return { rows, reconciled: data.reconciled === true, period:{from,to,account_digest},
    evidence:{ source:"lightyear_mcp" as const, month:data.month, booked_through:data.booked_through, pages:data.pages.length,
      account_digest, activity_sha256:digest(canonicalPlanJson({from,to,account_digest,rows})), ignored_unfilled:ignored,
      outside_month:later, trade_count:trades.length, eligible_for_mixed_draft:eligible,
      note: [
        "Local references. Check the account, cash, positions and late settlements.",
        eligible ? "For the monthly trade draft verify opening holdings and each FX link. No trade CSV needed."
          : !currentCoverage ? "After month end refresh all activity through today UTC to include late settlements."
          : !trades.length ? "No securities trades for a monthly draft."
          : `Use the original Account Statement CSV for this month to verify USD balances and conversion links. MCP drafts require each USD trade to have one exact conversion within ${FUNDING_WINDOW_SECONDS} seconds and no other USD movements.`,
        ...(rows.some(r => ["Interest", "Dividend", "Distribution", "Reward"].includes(r.type))
          ? ["To book income separately use the Account Statement CSV."] : []),
      ].join(" ") } };
}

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
export const activityHelp = "Use complete unfiltered listActivity pages from the selected account. Include all settlements through today UTC for a draft. Check page order, timestamps, instruments, cash and fees. For unsupported, incomplete or ambiguous activity use the original Account Statement CSV.";
