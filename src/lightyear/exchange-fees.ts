import { isCashEquivalentTicker, lightyearTimestampSeconds, parseLightyearDate, type AccountStatementRow } from "./csv.js";
import { normalizedCurrency } from "./fx.js";
import { memberHash } from "./movement-key.js";
import { getStatementRowCashDelta } from "./statement-cash.js";
import type { InvestmentTrade } from "./trade-extraction.js";
import type { PoolConversion } from "./trade-valuation.js";

/** An exchange into dollars made for one purchase. Only its fee is tied to the purchase, never the dollars. */
export interface DollarExchange {
  conversion: PoolConversion;
  purchase: InvestmentTrade;
  /** EUR cents of the fee that arose from the purchase. The rest of a larger exchange stays an expense. */
  cents: number;
}
/** The fee of an exchange into dollars and its purchase, with what goes, or went, into the cost. */
export interface DollarFee extends DollarExchange {
  in_cost: number;
  /** One entry holds both, so the cost that it shows includes the fee already. */
  is_inside: boolean;
  /** The fee is on another investment account or dimension, so the purchase has to wait. */
  is_elsewhere?: true;
  /** Why the cost of the purchase is not known. */
  unknown?: string;
}
export interface DollarExchanges {
  linked: DollarExchange[];
  unclear: Array<{ conversion: PoolConversion; why: string }>;
  /** Each exchange with a fee, and the purchases that it can have been made for: those right after it, and the others of its day. */
  possible: Array<{ conversion: PoolConversion; near: InvestmentTrade[]; day: InvestmentTrade[] }>;
}
/** The title of an exchange names the purchase whose cost has its fee, so that the entry itself proves the link later. A whole key does not fit. */
export const shareFeeTitle = (purchase: string) => `, tasu aktsia hinnas #${memberHash(purchase)}`;
/** The hash of that purchase. */
export const purchaseInTitle = (title: string | null | undefined) => /, tasu aktsia hinnas #([0-9a-f]{12})$/.exec(title ?? "")?.[1];

/** The order is filled in the second of its exchange or the next one. */
export const followsAtOnce = (seconds: number) => seconds === 0 || seconds === 1;
/** What of the fee arose from the purchase: all of it, or its share when more dollars were bought than the purchase took. */
export function feeOfPurchase(fee_cents: number, converted_usd_cents: number, gross_usd_cents: number): number {
  const converted = BigInt(converted_usd_cents);
  return converted > gross_usd_cents ? Number((2n * BigInt(fee_cents) * BigInt(gross_usd_cents) + converted) / (2n * converted)) : fee_cents;
}

/**
 * Lightyear makes the exchange for a purchase right before it: the order is filled in the same second or the next one. Time is the
 * evidence, because the exchange often covers only the missing dollars. With a second purchase or exchange that near, it proves nothing.
 * Both have to be of one day, since a day is always read, and booked, as a whole.
 */
export function dollarExchanges(trades: readonly InvestmentTrade[], conversions: readonly PoolConversion[]): DollarExchanges {
  const buys = trades.filter(trade => trade.type === "Buy" && !trade.cash_equivalent && normalizedCurrency(trade.ccy) === "USD").map(trade => ({ trade, ts: lightyearTimestampSeconds(trade.datetime) ?? Number.NaN }));
  // The direction of an exchange that cannot be read is not known either.
  const exchanges = conversions.filter(({ usd_cents, review_reason }) => usd_cents > 0 || (usd_cents === 0 && review_reason));
  const isNext = (conversion: PoolConversion, ts: number) => followsAtOnce(ts - conversion.ts);
  const result: DollarExchanges = { linked: [], unclear: [], possible: [] };
  for (const conversion of exchanges) {
    const near = buys.filter(({ ts }) => isNext(conversion, ts)), [first] = near;
    if (conversion.review_reason || conversion.fee_eur_cents <= 0) continue;
    result.possible.push({ conversion, near: near.map(({ trade }) => trade), day: buys.filter(({ trade }) => trade.date === conversion.date).map(({ trade }) => trade) });
    if (!first) continue;
    const { trade: purchase, ts } = first, gross = purchase.pool?.pool_usd_cents ?? 0;
    const why = near.length > 1 ? "more than one purchase follows it at once" : exchanges.filter(other => isNext(other, ts)).length > 1 ? "more than one exchange comes right before the purchase"
      : purchase.date !== conversion.date ? "the purchase is of the next day" : gross <= 0 ? "the amount of the purchase is not clear" : undefined;
    if (why) { result.unclear.push({ conversion, why }); continue; }
    const cents = feeOfPurchase(conversion.fee_eur_cents, conversion.usd_cents, gross);
    if (cents > 0) result.linked.push({ conversion, purchase, cents });
  }
  return result;
}

/**
 * Share purchases for which the USD cash was too small, with the cents that were missing: what brought them is not in these rows.
 * Dollars in the cash fund pay for nothing until they are sold. The cash is known from a proven opening, or once no USD is left at
 * all. A shortage shows that something is missing, so after it nothing is known and no later purchase is judged.
 */
export function usdShortfalls(rows: readonly AccountStatementRow[], start: { usd_cents: number; usd_cash_cents?: number }): Map<string, number> {
  const short = new Map<string, number>(), usd = rows.filter(row => normalizedCurrency(row.ccy) === "USD").map(row => {
    const cash = Math.round((getStatementRowCashDelta(row)?.amount ?? 0) * 100), isTrade = row.type === "Buy" || row.type === "Sell", isFund = isTrade && isCashEquivalentTicker(row.ticker);
    const day = parseLightyearDate(row.date), ts = lightyearTimestampSeconds(row.date) ?? Date.parse(`${day}T${cash > 0 ? "00:00:00" : "23:59:59"}Z`) / 1000;
    return { row, day, ts, cash, total: isFund ? 0 : cash, isShare: row.type === "Buy" && !isFund };
  }).sort((a, b) => a.ts - b.ts);
  // Without a valid day a movement has no place in the order, so the cash before a purchase is not known.
  if (usd.some(row => Number.isNaN(row.ts))) return short;
  let total = start.usd_cents, cash = total === 0 ? 0 : start.usd_cash_cents;
  for (let index = 0; index < usd.length;) {
    const { ts, day } = usd[index]!, first = index;
    while (index < usd.length && usd[index]!.ts === ts) index++;
    const second = usd.slice(first, index);
    total += second.reduce((sum, row) => sum + row.total, 0);
    if (cash === undefined) { if (total === 0) cash = 0; continue; }
    cash += second.reduce((sum, row) => sum + row.cash, 0);
    if (cash >= 0) continue;
    // Income of the same day can have an hour after its use, and the sale of the fund can be recorded a second after the order that it pays for.
    const late = usd.slice(index).filter(row => row.cash > 0 && (["Interest", "Distribution"].includes(row.row.type) ? row.day === day : row.row.type === "Sell" && row.total === 0 && followsAtOnce(row.ts - ts)))
      .reduce((sum, row) => sum + row.cash, 0);
    if (cash + late >= 0) continue;
    for (const { row, isShare } of second) if (isShare) short.set(row.reference, -cash);
    break;
  }
  return short;
}
