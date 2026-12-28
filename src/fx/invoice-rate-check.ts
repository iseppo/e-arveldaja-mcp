import { decimalFraction, quotedEuroAmount, roundMoney } from "../money.js";
import { resolveEcbRate, type EcbRateDeps, type FxOutcome } from "./ecb-rates.js";
import { isRateDayFor } from "./target-days.js";

/**
 * Advisory ECB check of a foreign-currency purchase invoice's currency_rate
 * (owner decision 2026-12-14: the invoice is booked at the ECB rate of its tax
 * point, normally the invoice date, never at the Wise/bank rate; the
 * difference to the EUR actually paid is booked at bank reconciliation).
 *
 * The invoice's rate is compared with the ECB reference rate for create_date
 * (weekends and TARGET holidays use the preceding publication day).
 * A missing publication skips the comparison. A deviation is reported
 * with the EUR effect and a proposed correction that is NEVER applied here.
 * Fails open: an unreachable ECB yields a note, never a refusal.
 */

/** A rate more than 0.5 % away from the ECB rate is reported. Rounding a rate
 * to 4-6 decimals stays far below this, while a card/Wise conversion rate
 * (typically 0.5-2 % off ECB) or a rate of 1 is caught. Inclusive: a rate
 * exactly 0.5 % away matches. */
export const ECB_RATE_RELATIVE_TOLERANCE = 0.005;

/**
 * |rate − ecb| ≤ tolerance × ecb, decided exactly on the decimals the rates
 * carry (the invoice's number as written, the ECB's published string), so a
 * rate exactly at the bound is never pushed outside by float division.
 */
function withinRelativeTolerance(rate: number, ecb: number | string, tolerance: number): boolean {
  if (!(tolerance >= 0)) return false;
  const [rn, rd] = decimalFraction(rate);
  const [en, ed] = decimalFraction(ecb);
  const [tn, td] = decimalFraction(tolerance);
  const gap = rn * ed - en * rd;
  return (gap < 0n ? -gap : gap) * td <= tn * en * rd;
}

export interface InvoiceRateCheckInput {
  currency: string | null | undefined;
  currency_rate: number | null | undefined;
  /** Invoice date (create_date), the default tax point. */
  date: string | null | undefined;
  gross_price: number | null | undefined;
  net_price?: number | null;
  vat_price?: number | null;
  base_gross_price?: number | null;
  base_net_price?: number | null;
  base_vat_price?: number | null;
}

export interface EcbRateDeviation {
  code: "invoice_rate_differs_from_ecb";
  currency: string;
  invoice_date: string;
  current_rate: number;
  ecb_rate: number;
  ecb_rate_date: string;
  /** |current − ECB| / ECB, rounded to 4 decimals. */
  relative_difference: number;
  current_base_gross_price?: number;
  ecb_base_gross_price: number;
  /** ECB-rate EUR gross minus current EUR gross. */
  base_gross_effect_eur?: number;
  current_base_vat_price?: number;
  ecb_base_vat_price?: number;
  /** Suggestion only; nothing applies it automatically. */
  proposed_correction: { currency_rate: number; base_net_price?: number; base_vat_price?: number; base_gross_price: number };
  applied: false;
  message: string;
}

/**
 * ECB dependencies plus an optional per-call memo of failed lookups
 * (currency:date): an unreachable ECB is asked once per call, not once per
 * invoice. Successful rates are already cached by resolveEcbRate.
 */
export type RateCheckDeps = EcbRateDeps & { failedLookups?: Map<string, FxOutcome> };

export type InvoiceEcbRateCheck =
  | { status: "matches"; ecb_rate: number; ecb_rate_date: string }
  | { status: "deviates"; finding: EcbRateDeviation }
  | { status: "unavailable"; note: string };

const finite = (value: number | null | undefined): value is number => typeof value === "number" && Number.isFinite(value);

/** EUR equivalent at a rate: the stored base when given, else amount / rate. */
function eurAt(amount: number | null | undefined, rate: number, stored?: number | null): number | undefined {
  if (finite(stored)) return stored;
  return finite(amount) ? quotedEuroAmount(amount, rate) : undefined;
}

/**
 * The check, or `undefined` when it does not apply (EUR invoice, no positive
 * rate, no strict date or no gross).
 */
export async function checkInvoiceEcbRate(input: InvoiceRateCheckInput, deps: RateCheckDeps = {}): Promise<InvoiceEcbRateCheck | undefined> {
  const currency = (input.currency ?? "EUR").trim().toUpperCase();
  const rate = input.currency_rate;
  const date = input.date?.slice(0, 10);
  if (currency === "EUR" || !finite(rate) || rate <= 0 || !date || !finite(input.gross_price)) return undefined;
  const lookupKey = `${currency}:${date}`;
  const outcome = deps.failedLookups?.get(lookupKey) ?? await resolveEcbRate(currency, date, deps);
  if (!outcome.ok || !isRateDayFor(outcome.rate.rate_date, date)) {
    deps.failedLookups?.set(lookupKey, outcome);
    const why = outcome.ok ? `the ECB response has no applicable rate for ${date}`
      : outcome.code === "ecb_rate_not_final" ? `no final ECB rate exists yet for ${date}` : "the ECB rate could not be fetched";
    const one = rate === 1 ? ` Note: currency_rate 1 for a ${currency} invoice is almost certainly wrong.` : "";
    return { status: "unavailable", note: `ECB rate check skipped: ${why}. The invoice's rate ${rate} ${currency} per EUR was not compared with ECB.${one}` };
  }
  const ecb = Number(outcome.rate.rate);
  const rateDate = outcome.rate.rate_date;
  const relative = Math.abs(rate - ecb) / ecb;
  if (rate !== 1 && withinRelativeTolerance(rate, outcome.rate.rate, ECB_RATE_RELATIVE_TOLERANCE)) return { status: "matches", ecb_rate: ecb, ecb_rate_date: rateDate };

  const ecbGross = quotedEuroAmount(input.gross_price, ecb)!;
  const ecbNet = finite(input.net_price) ? quotedEuroAmount(input.net_price, ecb) : undefined;
  // Like resolvePurchaseInvoiceTotals: with a net, the EUR VAT is gross − net so the trio adds up to the cent.
  const ecbVat = !finite(input.vat_price) ? undefined
    : ecbNet !== undefined ? roundMoney(ecbGross - ecbNet)
    : quotedEuroAmount(input.vat_price, ecb);
  const currentGross = eurAt(input.gross_price, rate, input.base_gross_price);
  const currentVat = eurAt(input.vat_price, rate, input.base_vat_price);
  const grossEffect = currentGross !== undefined ? roundMoney(ecbGross - currentGross) : undefined;
  const dateText = rateDate === date ? rateDate : `${rateDate}, the last rate published on or before ${date}`;
  const vatText = ecbVat !== undefined && currentVat !== undefined ? ` VAT base ${currentVat.toFixed(2)} → ${ecbVat.toFixed(2)} EUR.` : "";
  const grossText = currentGross !== undefined
    ? `At the ECB rate the EUR gross is ${ecbGross.toFixed(2)} instead of ${currentGross.toFixed(2)} EUR (${grossEffect! >= 0 ? "+" : ""}${grossEffect!.toFixed(2)} EUR).`
    : `At the ECB rate the EUR gross is ${ecbGross.toFixed(2)} EUR.`;
  return {
    status: "deviates",
    finding: {
      code: "invoice_rate_differs_from_ecb",
      currency,
      invoice_date: date,
      current_rate: rate,
      ecb_rate: ecb,
      ecb_rate_date: rateDate,
      relative_difference: Math.round(relative * 10_000) / 10_000,
      ...(currentGross !== undefined ? { current_base_gross_price: currentGross } : {}),
      ecb_base_gross_price: ecbGross,
      ...(grossEffect !== undefined ? { base_gross_effect_eur: grossEffect } : {}),
      ...(currentVat !== undefined ? { current_base_vat_price: currentVat } : {}),
      ...(ecbVat !== undefined ? { ecb_base_vat_price: ecbVat } : {}),
      proposed_correction: {
        currency_rate: ecb,
        ...(ecbNet !== undefined ? { base_net_price: ecbNet } : {}),
        ...(ecbVat !== undefined ? { base_vat_price: ecbVat } : {}),
        base_gross_price: ecbGross,
      },
      applied: false,
      message: `The invoice's rate ${rate} ${currency} per EUR differs from the ECB rate ${outcome.rate.rate} (ECB reference rate of ${dateText}) `
        + `by ${(relative * 100).toFixed(2)} %. ${grossText}${vatText} `
        + `Suggestion, not applied: currency_rate ${outcome.rate.rate} with the EUR amounts recomputed (proposed_correction). `
        + "A foreign-currency invoice is booked at the ECB rate, not the bank's or Wise's rate; the difference to the EUR paid is booked as exchange difference at bank reconciliation. "
        + "If the tax point is another date (e.g. the invoice was prepaid before its date), that date's ECB rate may be the right one: ask the owner before changing the invoice.",
    },
  };
}

/** One sentence for a reconciliation fx_difference_review hold: does the invoice's rate agree with ECB? */
export async function ecbRateHoldNote(input: InvoiceRateCheckInput, deps: RateCheckDeps = {}): Promise<string | undefined> {
  const check = await checkInvoiceEcbRate(input, deps);
  if (check === undefined) return undefined;
  if (check.status === "unavailable") return check.note;
  if (check.status === "matches") {
    return `The invoice's rate ${input.currency_rate} agrees with the ECB rate ${check.ecb_rate} of ${check.ecb_rate_date}, so a wrong match is the likelier cause.`;
  }
  const f = check.finding;
  return `The invoice's rate ${f.current_rate} differs from the ECB rate ${f.ecb_rate} of ${f.ecb_rate_date} by ${(f.relative_difference * 100).toFixed(2)} %: `
    + `at the ECB rate its EUR base would be ${f.ecb_base_gross_price.toFixed(2)} EUR, so check the invoice's rate first (advisory, not applied).`;
}

/** Response fields for a create/prepare result: the deviation finding or the skip note (nothing when it matches or does not apply). */
export function ecbRateCheckFields(check: InvoiceEcbRateCheck | undefined): { ecb_rate_check?: EcbRateDeviation; ecb_rate_note?: string } {
  if (check?.status === "deviates") return { ecb_rate_check: check.finding };
  if (check?.status === "unavailable") return { ecb_rate_note: check.note };
  return {};
}

/** The check input for a purchase invoice being created (net = gross − VAT). */
export function creationRateCheckInput(fields: {
  currency: string; currency_rate: number | null | undefined; date: string; gross_price: number | undefined; vat_price: number | undefined;
  base_net_price?: number; base_vat_price?: number; base_gross_price?: number;
}): InvoiceRateCheckInput {
  const { currency, currency_rate, date, gross_price, vat_price } = fields;
  return {
    currency, currency_rate, date, gross_price, vat_price,
    net_price: gross_price !== undefined && vat_price !== undefined ? roundMoney(gross_price - vat_price) : undefined,
    base_net_price: fields.base_net_price, base_vat_price: fields.base_vat_price, base_gross_price: fields.base_gross_price,
  };
}
