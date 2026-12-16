import { exactAbsDifferenceAtMost, exactDecimal, exactEuroAmount, multiplyExact, readAmountsWithinCents, type ExactAmount } from "../money-cents.js";

export interface EurAmountRow {
  amount?: number | null;
  base_amount?: number | null;
  currency_rate?: number | null;
  cl_currencies_id?: string | null;
}

/**
 * A nominal or base amount that is beyond the safe-integer cent range (EUR 10^15 or more) cannot be
 * compared exactly, so it is no proof even when it stands alone (Astra EV4 P2).
 */
export const EUR_AMOUNT_OUT_OF_RANGE = "amount_out_of_safe_cent_range";

/** EUR base is evidence, never an absolute value or an inferred FX conversion. */
export function positiveEurAmount(row: EurAmountRow, inheritedCurrency?: string | null):
  {ok:true; value:number} | {ok:false; reason:string} {
  const nominal=row.amount;
  const base=row.base_amount;
  const rate=row.currency_rate;
  const rawCurrency=row.cl_currencies_id ?? inheritedCurrency;
  if (rawCurrency!=null && typeof rawCurrency!=="string") return {ok:false,reason:"currency_invalid"};
  const currency=rawCurrency?.trim().toUpperCase();
  if (currency!==undefined && !/^[A-Z]{3}$/.test(currency)) return {ok:false,reason:"currency_invalid"};
  if (nominal!=null && (!Number.isFinite(nominal) || nominal<=0)) return {ok:false,reason:"nominal_amount_nonpositive_or_invalid"};
  if (base!=null && (!Number.isFinite(base) || base<=0)) return {ok:false,reason:"base_amount_nonpositive_or_invalid"};
  if (rate!=null && (!Number.isFinite(rate) || rate<=0)) return {ok:false,reason:"currency_rate_nonpositive_or_invalid"};
  if ((nominal!=null && exactEuroAmount(nominal)===undefined) || (base!=null && exactEuroAmount(base)===undefined)) return {ok:false,reason:EUR_AMOUNT_OUT_OF_RANGE};
  // Native journal rows may omit currency and base. That established EUR
  // omission never overrides an explicitly foreign row or journal currency.
  const value=base ?? (currency===undefined || currency==="EUR" ? nominal : undefined);
  if (value==null) return {ok:false,reason:currency && currency!=="EUR"?"foreign_eur_base_unavailable":"amount_unavailable"};
  if (nominal!=null && base!=null && currency==="EUR" && !readAmountsWithinCents(nominal,base,1)) return {ok:false,reason:"eur_nominal_base_conflict"};
  if (nominal!=null && rate!=null && !nominalRateAgreesWithBase(nominal,rate,value)) return {ok:false,reason:"nominal_rate_base_conflict"};
  return {ok:true,value};
}

/**
 * |nominal / rate − base| ≤ EUR 0.01 for a positive rate, decided exactly as
 * 100 × |nominal − base × rate| ≤ rate by decimal cross-multiplication (Astra EV3 P3):
 * no float division and no epsilon, so a gap of 0.01 + 1/(100 × rate) is a conflict. The nominal
 * and base are the observed spellings (EV4 B2): EUR 12000000.010001 at 1.10 against USD 13200000
 * is a conflict, not EUR 12000000.01.
 */
function nominalRateAgreesWithBase(nominal: number, rate: number, base: number): boolean {
  const n = exactEuroAmount(nominal);
  const b = exactEuroAmount(base);
  const r = exactDecimal(rate);
  if (n === undefined || b === undefined || r === undefined) return false;
  const bound: ExactAmount = { units: r.units, scale: r.scale + 2 };
  return exactAbsDifferenceAtMost(n, multiplyExact(b, r), bound);
}
