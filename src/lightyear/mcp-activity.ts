import { createHash } from "node:crypto";
import { z } from "zod";
import { canonicalPlanJson } from "../plan-canonicalization.js";

import { isStrictDate, parseStrictMonth } from "../strict-date.js";
import { monthEnd } from "./monthly-buys.js";
import { KNOWN_CASH_EQUIVALENT_TICKERS, matchesOrderPrice, moneyToSafeCents, tradeConversionAmountCcy } from "./fx.js";
import { extractTrades, FUNDING_WINDOW_SECONDS } from "./trade-extraction.js";
import { lightyearTimestampSeconds, type AccountStatementRow } from "./csv.js";

// The host has access to the user's Lightyear connection. This server cannot
// authenticate a peer's output. Bind both passes to the same reviewed month.
export const activitySchema = z.object({
  account_id: z.string().trim().regex(/^[A-Za-z0-9_-]{3,96}$/).describe("Selected listAccounts id, distinct from the LY statement code."),
  month: z.string().regex(/^\d{4}-\d{2}$/).optional().describe("Closed calendar month (YYYY-MM). Omit with from/through."),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Per-trade or income window start (UTC day, inclusive). Use with through instead of month."),
  through: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Window end (UTC day, inclusive), at most yesterday UTC. booked_through must then be today UTC."),
  booked_through: z.string().describe("Inclusive listActivity to day, UTC. Start on the first window day, include later settlements."),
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
  const todayUtc = new Date().toISOString().slice(0, 10);
  requireEvidence(isStrictDate(data.booked_through));
  let from: string, to: string;
  if (data.month !== undefined) {
    requireEvidence(data.from === undefined && data.through === undefined && parseStrictMonth(data.month));
    from = data.month + "-01"; to = monthEnd(data.month);
    if (data.booked_through < to) {
      throw new ActivityCheckError("month_not_closed",
        `booked_through ${data.booked_through} is before the month end ${to}. A month can be read only once it has ended: readable from ${to}, bookable from ${new Date(Date.parse(to + "T00:00:00Z") + 86_400_000).toISOString().slice(0, 10)} UTC (booking needs the month end before today). For a part of a month use from/through instead of month.`);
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
  const earlyOrders: Array<{ reference: string; date: string; side: "Buy" | "Sell"; quantity: number; ticker: string; ccy: string; cents: number }> = [];
  /** Month form: income dated before the month but booked in it (not in this month's income; see book_lightyear_distributions). */
  const earlyIncome: Array<{ reference: string; date: string; type: string; ccy: string; cents: number; ticker: string; isin: string }> = [];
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
      // The identity hashes the fill instant in one canonical form, so the same
      // execution keeps its reference however the timestamp is written. This
      // normalisation changed `-MCP-` references only for pre-release per-trade
      // and income journals; v0.51.0 never created such journals.
      const instant = new Date(filled).toISOString().replace(/\.000Z$/, "Z");
      const identity = (ccy: string, amount: number) => digest(JSON.stringify([account_digest,i.type,instant,i.instrumentId,ccy,amount]));
      if (effective > to || (effective < from && data.month !== undefined)) {
        later++;
        if (effective < from && execution && i.amount) {
          const amount = cents(i.amount, i.amount.currency);
          const security = i.instrumentId ? instrument.safeParse(page.instruments[i.instrumentId]) : undefined;
          earlyOrders.push({ reference: "OR-MCP-" + identity(i.amount.currency, amount).slice(0,32).toUpperCase(), date: effective,
            side: execution.side === "BUY" ? "Buy" : "Sell", quantity: execution.filledQuantity,
            ticker: security?.success ? security.data.symbol : "", ccy: i.amount.currency, cents: amount });
        } else if (effective < from && i.amount?.currency === "EUR" && ["DIVIDEND", "INTEREST", "REWARD"].includes(i.type)) {
          // EUR only: non-EUR MCP income is held per row and booked from the CSV.
          const amount = cents(i.amount, "EUR");
          const security = i.instrumentId ? instrument.safeParse(page.instruments[i.instrumentId]) : undefined;
          earlyIncome.push({ reference: (i.type === "REWARD" ? "RW" : "IN") + "-MCP-" + identity("EUR", amount).slice(0,32).toUpperCase(),
            date: effective, type: i.type, ccy: "EUR", cents: amount,
            ticker: security?.success ? security.data.symbol : "", isin: security?.success ? security.data.isin : "" });
        }
        continue;
      }
      // Window form: a fill before `from` that booked only after the previous
      // window was read is in scope; the duplicate checks decide whether it
      // is already booked.
      if (effective < from) before++;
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
          `Two ${i.type} items with the same instrument, currency and amount have the same time (${instant}). Without a broker reference they cannot be told apart, so this activity is not booked. Use the Account Statement CSV for this period.`);
      }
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
  const directTrade = (t: typeof trades[number]) => {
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
  };
  const eligible = data.month !== undefined && currentCoverage && trades.length > 0 && trades.every(directTrade) &&
    rows.every(r => r.type === "Conversion" ? linked.has(r.reference) : r.ccy === "EUR" ||
      (!KNOWN_CASH_EQUIVALENT_TICKERS.has(r.ticker) && (r.type === "Buy" || r.type === "Sell")));
  // Per-trade booking keeps EUR rows and USD trades with their one exact
  // conversion. Every other non-EUR movement (USD pool, sweeps, standalone
  // conversions, a USD trade without its 1:1 exchange) is held: MCP cannot
  // show the USD pool's statement evidence.
  const directRefs = new Set<string>();
  for (const t of trades) if (directTrade(t)) {
    directRefs.add(t.reference);
    if (t.ccy !== "EUR" && t.conversion_ref) directRefs.add(t.conversion_ref);
  }
  const held = rows.filter(r => !["Interest", "Dividend", "Distribution", "Reward"].includes(r.type) &&
    !(r.ccy === "EUR" && r.type !== "Conversion") && !directRefs.has(r.reference));
  const heldRefs = new Set(held.map(r => r.reference));
  const perTradeRows = rows.filter(r => !heldRefs.has(r.reference)).map((r, row_index) => ({ ...r, row_index }));
  const perTradeHeld = held.filter((r, i) => r.ccy !== "EUR" || !held.some((o, j) => j !== i && o.reference === r.reference))
    .map(r => ({ reference: r.reference, type: r.type, date: r.date, ticker: r.ticker, ccy: r.ccy, amount: r.gross_amount,
      reason: r.type === "Buy" || r.type === "Sell"
        ? (KNOWN_CASH_EQUIVALENT_TICKERS.has(r.ticker)
          ? "USD cash-fund movement. The USD pool is not booked from Lightyear MCP activity. Use the Account Statement CSV for it."
          : `Non-EUR trade without one exact conversion within ${FUNDING_WINDOW_SECONDS} seconds. It may be paid from or into USD held at Lightyear. Use the Account Statement CSV for it.`)
        : "Currency conversion without a matching trade (USD pool). Use the Account Statement CSV for it." }));
  return { rows, perTradeRows, perTradeHeld, earlyOrders, earlyIncome, window: data.month === undefined, reconciled: data.reconciled === true, period:{from,to,account_digest},
    evidence:{ source:"lightyear_mcp" as const, ...(data.month !== undefined ? { month:data.month } : { from, through: to }),
      booked_through:data.booked_through, current_coverage: currentCoverage, pages:data.pages.length,
      account_digest, activity_sha256:digest(canonicalPlanJson({from,to,account_digest,rows})), ignored_unfilled:ignored,
      [data.month !== undefined ? "outside_month" : "outside_window"]:later, ...(data.month === undefined ? { before_window: before } : {}), trade_count:trades.length, eligible_for_mixed_draft:eligible,
      per_trade_held: perTradeHeld.length,
      note: [
        "Local references. Check the account, cash, positions and late settlements.",
        data.month === undefined ? "Window for per-trade entries or income. A monthly draft needs a closed month." +
          (before ? ` ${before} item(s) filled before the window booked inside it; they are checked against existing entries like the others.` : "")
          : eligible ? "For the monthly trade draft verify opening holdings and each FX link. No trade CSV needed."
          : !currentCoverage ? "After month end refresh all activity through today UTC to include late settlements."
          : !trades.length ? "No securities trades for a monthly draft."
          : `Use the original Account Statement CSV for this month to verify USD balances and conversion links. MCP drafts require each USD trade to have one exact conversion within ${FUNDING_WINDOW_SECONDS} seconds and no other USD movements.`,
        ...(rows.some(r => ["Interest", "Dividend", "Distribution", "Reward"].includes(r.type))
          ? ["Book income separately with book_lightyear_distributions. Non-EUR income needs the Account Statement CSV."] : []),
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
