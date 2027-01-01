import { lightyearTimestampSeconds } from "./csv.js";
import { normalizedCurrency } from "./fx.js";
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
  /** Why the cost of the purchase is not known. */
  unknown?: string;
}
export interface DollarExchanges { linked: DollarExchange[]; unclear: Array<{ conversion: PoolConversion; why: string }> }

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
  const result: DollarExchanges = { linked: [], unclear: [] };
  for (const conversion of exchanges) {
    const near = buys.filter(({ ts }) => isNext(conversion, ts)), [first] = near;
    if (!first || conversion.review_reason || conversion.fee_eur_cents <= 0) continue;
    const { trade: purchase, ts } = first, gross = purchase.pool?.pool_usd_cents ?? 0;
    const why = near.length > 1 ? "more than one purchase follows it at once" : exchanges.filter(other => isNext(other, ts)).length > 1 ? "more than one exchange comes right before the purchase"
      : purchase.date !== conversion.date ? "the purchase is of the next day" : gross <= 0 ? "the amount of the purchase is not clear" : undefined;
    if (why) { result.unclear.push({ conversion, why }); continue; }
    const cents = feeOfPurchase(conversion.fee_eur_cents, conversion.usd_cents, gross);
    if (cents > 0) result.linked.push({ conversion, purchase, cents });
  }
  return result;
}
