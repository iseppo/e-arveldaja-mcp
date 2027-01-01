import { lightyearTimestampSeconds, parseLightyearDate, type AccountStatementRow } from "./csv.js";
import { conversionLegsFromRows, usdCentsToEurCents, type ConversionLegEvidence } from "./usd-pool.js";
import {
  fxReason,
  normalizedCurrency,
  resolveFxPair,
  validateConversionAmounts,
  type FxReviewReason,
} from "./fx.js";
import {
  buyFeeCents,
  fxReviewWarning,
  quantityToSafeMicrounits,
  type InvestmentTrade,
  type TradeExtractionResult,
} from "./trade-extraction.js";
import { statementPool } from "./statement-events.js";
import { withDealtRates } from "./dealt-rates.js";
import { statementDay } from "./conversion-reservations.js";
import { replayFrozenFx, resolveFrozenFxRange, type EcbRateDeps, type EcbRateRecord, type FrozenFxOutcomes } from "../fx/ecb-rates.js";
import { isRateDayFor } from "../fx/target-days.js";
import { statementDayOf } from "./pool-order.js";

/** Half-up integer division for non-negative cents (BigInt, exact). */
function divideHalfUp(numerator: bigint, denominator: bigint): number {
  return Number((2n * numerator + denominator) / (2n * denominator));
}

/** A conversion between EUR and USD (statement role conversion_in or conversion_out). */
export interface PoolConversion {
  reference: string;
  /** The number printed on the statement. */
  broker_reference?: string;
  date: string;
  datetime: string;
  ts: number;
  /** USD entering (> 0) or leaving (< 0) the pool: what leaves is the gross, what arrives is the net. */
  usd_cents: number;
  /** EUR arriving (> 0, net) or leaving (< 0, gross) as cash. */
  eur_cents: number;
  /** Fee on the EUR leg, or the fee on the USD leg at the rate of the conversion. */
  fee_eur_cents: number;
  /** Normalized statement legs (journal-free evidence); null when the rows are not one EUR + one USD leg. */
  legs: ConversionLegEvidence[] | null;
  review_reason: FxReviewReason | null;
  valuation?: {
    /** EUR entering (> 0: the EUR paid without the fee) or leaving (< 0: average carrying value) the pool. */
    pool_eur_cents: number;
    /** > 0 loss (D fx_account), < 0 gain (C fx_account). A conversion into the pool has none. */
    fx_eur_cents: number;
    /** EUR cash and pool together: the one broker line (D if > 0, C if < 0). */
    broker_net_cents: number;
  };
}

/** The statement's conversions between EUR and USD, in both directions. */
export function extractPoolConversions(rows: AccountStatementRow[]): PoolConversion[] {
  const refs = new Set(statementPool(rows).events.filter(event => event.role === "conversion_out" || event.role === "conversion_in").map(event => event.ref));
  return [...refs].map((ref): PoolConversion => {
    const group = rows.filter(row => row.reference === ref);
    const legRows = group.filter(row => row.type === "Conversion");
    const usd = legRows.find(row => normalizedCurrency(row.ccy) === "USD")!, eur = legRows.find(row => normalizedCurrency(row.ccy) === "EUR")!;
    const conversion: PoolConversion = {
      reference: ref, ...(usd.broker_reference === undefined ? {} : { broker_reference: usd.broker_reference }), date: statementDay(usd.date) ?? parseLightyearDate(usd.date), datetime: usd.date, ts: lightyearTimestampSeconds(usd.date) ?? 0,
      usd_cents: 0, eur_cents: 0, fee_eur_cents: 0, legs: conversionLegsFromRows(legRows, ref), review_reason: null,
    };
    const held = (reason: FxReviewReason) => ({ ...conversion, review_reason: reason });
    // A same-reference row that is not one of the two legs holds it (T-FC9).
    if (group.length !== legRows.length) return held(fxReason("reference_conflict"));
    if (conversion.legs === null || lightyearTimestampSeconds(eur.date) !== conversion.ts) return held(fxReason("invalid_conversion_pair"));
    const amountFailure = validateConversionAmounts(eur, usd);
    if (amountFailure) return held(amountFailure);
    // The amounts are booked. A printed rate that they contradict, before and after the fee, means that the row is not what Lightyear wrote.
    const beforeFee = legRows.map(row => row.net_amount < 0 ? row : { ...row, net_amount: row.gross_amount, fee: 0 });
    const contradictions = [legRows, beforeFee].map(legs => {
      const rate = resolveFxPair(...[eur, usd].map(leg => Math.abs(legs[legRows.indexOf(leg)]!.net_amount)) as [number, number], withDealtRates(legs).rows.map(row => row.fx_rate).filter(value => value > 0));
      return !rate.ok && rate.reason.code === "contradictory_rate" ? rate.reason : null;
    });
    if (contradictions.every(reason => reason)) return held(contradictions[0]!);
    const [eurLeg, usdLeg] = conversion.legs as [ConversionLegEvidence, ConversionLegEvidence];
    if (usdLeg.net_cents === 0 || Math.sign(usdLeg.net_cents) === Math.sign(eurLeg.net_cents)) return held(fxReason("conversion_amount_conflict"));
    if (usdLeg.fee_cents > 0 && eurLeg.fee_cents > 0) return held(fxReason("conversion_fee_conflict"));
    const moved = (leg: ConversionLegEvidence) => leg.net_cents < 0 ? leg.gross_cents : leg.net_cents;
    // The amounts exchanged: the net of what leaves, the gross of what arrives.
    const dealt = (leg: ConversionLegEvidence) => Math.abs(leg.net_cents < 0 ? leg.net_cents : leg.gross_cents);
    conversion.usd_cents = moved(usdLeg);
    conversion.eur_cents = moved(eurLeg);
    conversion.fee_eur_cents = usdLeg.fee_cents > 0 ? divideHalfUp(BigInt(usdLeg.fee_cents) * BigInt(dealt(eurLeg)), BigInt(dealt(usdLeg))) : eurLeg.fee_cents;
    return conversion;
  });
}

/** For reports: the ECB rates of the days with USD trades and income. */
export function usdRates(rows: readonly AccountStatementRow[], ecb: EcbRateDeps | undefined): Promise<FrozenFxOutcomes> {
  const { events } = statementPool(rows);
  return resolveFrozenFxRange("USD", events.flatMap(event => event.ts !== null && ["distribution_in", "sell_in", "buy_relief"].includes(event.role) ? [statementDayOf(event.ts)] : []), ecb);
}

/** For reports: USD trades at the ECB rate of their day, as they are booked. Only the exchange result needs the USD pool. */
export function withEcbValues(extraction: TradeExtractionResult, rates: FrozenFxOutcomes): TradeExtractionResult {
  const reasons = new Map<string, FxReviewReason | null>();
  const trades = extraction.trades.map(trade => {
    if (trade.fx_review_reason?.code !== "usd_pool_funded" || !trade.pool) return trade;
    const outcome = replayFrozenFx(rates, "USD", trade.date), missing = outcome.ok && !isRateDayFor(outcome.rate.rate_date, trade.date);
    const cents = outcome.ok && !missing ? usdCentsToEurCents(trade.pool.pool_usd_cents, outcome.rate.rate) : null;
    const reason = !outcome.ok ? fxReason(outcome.code) : missing ? fxReason("ecb_rate_day_missing") : cents === null ? fxReason("trade_amount_conflict") : null;
    reasons.set(trade.reference, reason);
    return { ...trade, fx_review_reason: reason, ...(outcome.ok && cents !== null ? { eur_amount: cents / 100, fx_rate: Number(outcome.rate.rate), fx_orientation: "foreign_per_eur" as const } : {}) };
  });
  const warnings = extraction.warnings.flatMap(warning => {
    const reason = reasons.get(warning.reference);
    return reason === undefined ? [warning] : reason === null ? [] : [{ ...warning, text: fxReviewWarning(warning.reference, reason) }];
  });
  return { ...extraction, trades, warnings };
}

/** The parts of a purchase valued at ECB; null when the investment rounds to ≤ 0. */
function buyInvestmentCents(trade: InvestmentTrade, total: number): { fee: number; investment: number } | null {
  const fee = buyFeeCents(trade.pool!, total);
  return total - fee <= 0 ? null : { fee, investment: total - fee };
}

/** What a USD trade is worth at the ECB rate of its day, or why it cannot be booked whatever is before it. */
export function ecbValue(trade: InvestmentTrade, rates: FrozenFxOutcomes): { ecb: EcbRateRecord; total: number; fee: number } | FxReviewReason {
  const pool = trade.pool!, conflict = fxReason("trade_amount_conflict"), outcome = replayFrozenFx(rates, "USD", trade.date);
  // Only the missing value may be filled in: an error of the row itself stays one.
  if (trade.fx_review_reason !== null && trade.fx_review_reason.code !== "usd_pool_funded") return trade.fx_review_reason;
  if (!outcome.ok) return fxReason(outcome.code);
  const { rate } = outcome.rate, total = usdCentsToEurCents(pool.pool_usd_cents, rate);
  if (total === null || !(trade.quantity > 0) || quantityToSafeMicrounits(trade.quantity) === null) return conflict;
  if (pool.kind === "buy_relief") { const parts = buyInvestmentCents(trade, total); return parts ? { ecb: outcome.rate, total, fee: parts.fee } : conflict; }
  const fee = usdCentsToEurCents(pool.fee_usd_cents, rate), gross = usdCentsToEurCents(pool.gross_usd_cents, rate);
  return fee === null || gross === null || Math.abs(total + fee - gross) > 1 ? conflict : { ecb: outcome.rate, total, fee };
}

/**
 * A USD trade with its EUR amounts:
 * - sale: net and fee at the ECB rate of its day; the kept USD gain the net at the net EUR;
 * - purchase: its gross at ECB; the kept USD relieved at average carrying value; realised FX = relief − ECB value.
 */
export function valueTrade(trade: InvestmentTrade, { ecb, total, fee }: { ecb: EcbRateRecord; total: number; fee: number }, eur: number): void {
  trade.pool!.valuation = trade.pool!.kind === "sell_in" ? { kind: "sell_in", ecb, net_eur_cents: total, fee_eur_cents: fee, consideration_eur_cents: total + fee }
    : { kind: "buy_relief", ecb, relief_eur_cents: -eur, total_eur_cents: total, fee_eur_cents: fee, investment_eur_cents: total - fee, fx_eur_cents: -eur - total };
  trade.fx_review_reason = null;
}

/** A conversion into the kept USD at the EUR paid without the fee, or out of it at average carrying value. */
export function valueConversion(conversion: PoolConversion, eur: number): void {
  const broker_net_cents = conversion.eur_cents + eur;
  conversion.valuation = { pool_eur_cents: eur, fx_eur_cents: -broker_net_cents - conversion.fee_eur_cents, broker_net_cents };
}
