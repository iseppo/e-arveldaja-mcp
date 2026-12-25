import type { EcbRateRecord, FxFailureCode } from "../fx/ecb-rates.js";
import { USD_POOL_REVIEW_MESSAGES, type UsdPoolReviewCode } from "./usd-pool.js";
import { roundMoney } from "../money.js";
import type { AccountStatementRow } from "./csv.js";

// Known Lightyear cash-sweep / cash-equivalent instruments. Lightyear's capital
// gains report does not cover these, so we book buy/sell only for EUR-denominated
// sweeps where proceeds equal cost basis 1:1. Non-EUR sweeps (e.g. ICSUSSDP in USD)
// would need a proper cost-basis source to avoid FX drift on the investment account.
export const KNOWN_CASH_EQUIVALENT_TICKERS = new Set(["BRICEKSP", "ICSUSSDP"]);

export type FxRateOrientation = "eur_per_foreign" | "foreign_per_eur";

export type FxReviewCode =
  | "invalid_net_amount"
  | "missing_rate"
  | "invalid_rate"
  | "contradictory_rate"
  | "ambiguous_orientation"
  | "ambiguous_rate"
  | "invalid_conversion_pair"
  | "conversion_amount_conflict"
  | "conversion_tax_conflict"
  | "conversion_fee_conflict"
  | "trade_amount_conflict"
  | "trade_fee_unresolved"
  | "distribution_currency_missing"
  | "distribution_amount_conflict"
  | "invalid_date"
  | "reference_conflict"
  | "reference_missing"
  | "reference_journal_conflict"
  | "possible_existing_journal"
  | "lightyear_other_source_day"
  | "lightyear_conversion_claimed"
  | "lightyear_mcp_unsupported"
  | "reference_journal_date_mismatch"
  | "legacy_check_incomplete"
  | "portfolio_arithmetic_overflow"
  | "portfolio_missing_position"
  | "usd_pool_funded"
  | "micro_sale_carrying_value"
  | "pool_sell_gains_unmatched"
  | "pool_sell_proceeds_conflict"
  | "fx_revaluation_conflict"
  | FxFailureCode
  | "fx_rate_unbound"
  | UsdPoolReviewCode;

export interface FxReviewReason {
  code: FxReviewCode;
  message: string;
}

export type FxPairResolution =
  | { ok: true; rate: number; orientation: FxRateOrientation }
  | { ok: false; reason: FxReviewReason };

export const FX_REVIEW_MESSAGES: Record<FxReviewCode, string> = {
  pool_sell_proceeds_conflict: "The proceeds in the gains report conflict with the USD sale at the ECB rate. Verify the account, sale and original gains report before booking this sale or later USD movements.",
  invalid_net_amount: "The conversion pair has missing or invalid net amount evidence.",
  missing_rate: "The conversion pair has no exchange-rate evidence.",
  invalid_rate: "The conversion pair contains an invalid exchange rate.",
  contradictory_rate: "The conversion rates contradict the paired EUR and foreign net amounts.",
  ambiguous_orientation: "A conversion rate fits both exchange-rate orientations.",
  ambiguous_rate: "Multiple exchange rates fit equally well and cannot be selected deterministically.",
  invalid_conversion_pair: "The conversion reference does not contain one unambiguous EUR/foreign row pair.",
  conversion_amount_conflict: "The conversion gross, net, sign, or fee arithmetic is inconsistent.",
  conversion_tax_conflict: "This conversion includes tax. Review both currency legs against the statement before booking.",
  conversion_fee_conflict: "The conversion fee cannot be attributed and converted to EUR unambiguously.",
  trade_amount_conflict: "The trade gross, net, or fee arithmetic is inconsistent.",
  trade_fee_unresolved: "The foreign-currency trade fee has no proven EUR conversion.",
  distribution_currency_missing: "The distribution has no explicit source currency.",
  distribution_amount_conflict: "The distribution gross, net, tax, fee, or converted EUR amounts are inconsistent.",
  invalid_date: "The statement date is not a valid calendar day.",
  reference_missing: "This statement row has an empty Reference, so it has no LY: document number for duplicate detection; it is not booked automatically. Check the row against the original export (a re-export may carry the reference). Book it by hand with create_journal on its statement date only after confirming it is not already booked.",
  reference_journal_conflict: "A journal claims this reference but its date or postings do not agree or could not be verified. Reconcile it before proceeding. No new journal was created for this row.",
  reference_conflict: "Several statement rows share this reference with differing content; none is booked automatically. Book each row by hand with create_journal on its statement date, with document_number LY: followed by the reference (e.g. LY:RW-ABC123). The rows count as booked once every row date has exactly one such journal per differing row and no journal for the reference sits on another date.",
  lightyear_other_source_day: "Not booked, because this source may not book this day.",
  lightyear_conversion_claimed: "Not booked. Another booking has, or may have, the currency conversion that belongs here. Compare the named journal with the movements of that day together with the owner. If this row is missing in the books, book it by hand with create_journal and document_number LY: followed by its reference.",
  lightyear_mcp_unsupported: "A currency conversion can take up to 7 days to appear in Lightyear MCP activity, so it is not known yet whether this income stayed in USD. Not booked. Book it 7 days after its date with a period that includes that day.",
  possible_existing_journal: "A journal without this Lightyear reference already debits the broker account with the same net amount on or next to this date; it may be a legacy booking of this row. Not booked automatically — if it is this row, set its document_number to LY: followed by this row's reference (e.g. LY:RW-ABC123); if it is unrelated, book this row by hand with create_journal and that document_number.",
  reference_journal_date_mismatch: "A journal numbered with this row's bare Lightyear reference exists within a day of the row's date but not on it (e.g. on the settlement day); it may be this row's booking. Its amounts are not checked. Not booked automatically — if it is this row, set its document_number to LY: followed by this row's reference (e.g. LY:RW-ABC123); if it is unrelated, book this row by hand with create_journal and that document_number.",
  legacy_check_incomplete: "The legacy-booking check for this row could not verify all journal amounts or exceeded its request budget. An existing booking under another document number cannot be ruled out. Not booked automatically — check the broker account for this date and amount, or rerun with a shorter statement.",
  portfolio_arithmetic_overflow: "The portfolio arithmetic exceeds the supported exact bounds.",
  portfolio_missing_position: "This sale exceeds the holdings shown for this security. Check opening quantities and missing purchases before relying on this estimate.",
  usd_pool_funded: "This USD trade is settled through the USD held at Lightyear (a sale kept in USD, or a buy paid partly or fully from USD already there); book_lightyear_trades values it from the ECB rate and the USD pool.",
  micro_sale_carrying_value: "Review the carrying value manually and supply verified opening holdings in cost_basis for fifo or weighted_average before booking a sale under the micro abridged cost method. Lightyear’s fee-exclusive gains statement cannot establish it. Later USD pool entries must wait for any unrecorded USD sale.",
  pool_sell_gains_unmatched: "This USD sale kept in USD has no capital-gains row with the same date and time, ticker and quantity (or more than one), so its cost basis is unknown; it is not booked, and every later USD pool booking waits for it. If using calculated FIFO or weighted average, supply reconciled cost_basis instead of a gains file. For the broker's cost: First supply the capital-gains statement that holds this sale's row (capital_gains_file) and re-run. Only if no such row exists: book the sale by hand (create_journal, document_number LY: followed by the reference), then re-open the pool with book_lightyear_fx_revaluation mode \"opening\" with the same capital_gains_file, dated on or after this row's day and after every record the pool already holds. Rows dated on or before the new opening are then no longer booked by these tools, and the pool's carrying value restarts at that day's ECB value (book any difference to the books by hand).",
  fx_revaluation_conflict: "A journal with this revaluation's document number already exists but does not match the USD pool's checkpoint for the date; nothing is booked. Check the journal by hand.",
  ecb_rate_unavailable: "No ECB reference rate could be read for this day (no publication within 7 days, or the ECB data API did not answer); nothing is guessed. Retry the dry run later.",
  ecb_rate_not_final: "The ECB reference rate for this day is not final yet (today or later); retry the dry run on a later day.",
  ecb_response_invalid: "The ECB data API answered with data that failed validation; nothing is guessed.",
  fx_rate_unbound: "The reviewed plan never resolved this ECB rate.",
  ...USD_POOL_REVIEW_MESSAGES,
};

/** Rate evidence from the paired Lightyear conversion on the statement. */
export interface StatementConversionFxProvenance {
  source: "statement_conversion";
  rate: number;
  orientation: FxRateOrientation;
  conversion_reference: string;
  conversion_row_indexes: [number, number];
}

/** A retained (unconverted) foreign distribution valued at the ECB reference rate. */
export type EcbFxProvenance = EcbRateRecord;

export type DistributionFxProvenance = StatementConversionFxProvenance | EcbFxProvenance;

export function isCashEquivalentTicker(ticker: string): boolean {
  return KNOWN_CASH_EQUIVALENT_TICKERS.has(ticker);
}

export const MIN_FX_RATE = 1e-4;

// Account-statement decimals are parsed through Number, so accepting values all
// the way to Number.MAX_SAFE_INTEGER cents would pretend adjacent source cents
// remain distinguishable where the binary ULP is already larger than a cent.
// At this deliberately conservative ceiling (10 trillion EUR), the ULP stays
// below half a cent and decimal -> Number -> integer-cent recovery is unambiguous.
export const MAX_UNAMBIGUOUS_MONEY_CENTS = 1_000_000_000_000_000;

export function fxReason(code: FxReviewCode, guidance?: string): FxReviewReason {
  return { code, message: FX_REVIEW_MESSAGES[code] + (guidance ? " " + guidance : "") };
}

export function normalizedCurrency(currency: string): string {
  return currency.trim().toUpperCase();
}

export function isFinitePositive(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

export function isFiniteNonNegative(value: number): boolean {
  return Number.isFinite(value) && value >= 0;
}

export const LEGACY_CENT_MATCH_TOLERANCE = 0.0100000001;

export function boundedIeeeNoise(...values: number[]): number {
  return Math.min(
    1e-9,
    Number.EPSILON * Math.max(1, ...values.map(value => Math.abs(value))) * 4,
  );
}

export function strictCandidateResidualTolerance(left: number, right: number): number {
  return 0.01 + boundedIeeeNoise(left, right);
}

export function agreesToCent(left: number, right: number): boolean {
  if (!Number.isFinite(left) || !Number.isFinite(right)) return false;
  return Math.abs(roundMoney(left) - roundMoney(right)) <= LEGACY_CENT_MATCH_TOLERANCE;
}

/** The broker rounds to the cent, an exact half cent either way, and has also cut the rest of a cent off. */
export function matchesOrderPrice(quantity: number, price: number, consideration: number): boolean {
  const rest = quantity * price - consideration;
  return Math.abs(rest) <= 0.005 + 1e-7 + consideration * 1e-12 || (rest > 0 && rest < 0.01);
}

export function moneyToPostingSafeCents(value: number): number | null {
  if (!Number.isFinite(value)) return null;
  const rounded = roundMoney(value);
  const scaled = rounded * 100;
  if (!Number.isFinite(scaled)) return null;
  const cents = Math.round(scaled);
  if (!Number.isSafeInteger(cents)) return null;
  const normalizedCents = Object.is(cents, -0) ? 0 : cents;
  return roundMoney(normalizedCents / 100) === rounded ? normalizedCents : null;
}

export function moneyToSafeCents(value: number): number | null {
  const cents = moneyToPostingSafeCents(value);
  return cents !== null && Math.abs(cents) <= MAX_UNAMBIGUOUS_MONEY_CENTS ? cents : null;
}

export function hasExactRoundedMoneyBalance(gross: number, net: number, tax: number, fee: number): boolean {
  const grossCents = moneyToSafeCents(gross);
  const netCents = moneyToSafeCents(net);
  const taxCents = moneyToSafeCents(tax);
  const feeCents = moneyToSafeCents(fee);
  if (grossCents === null || netCents === null || taxCents === null || feeCents === null) return false;
  const netAndTaxCents = netCents + taxCents;
  if (!Number.isSafeInteger(netAndTaxCents)) return false;
  const componentCents = netAndTaxCents + feeCents;
  return Number.isSafeInteger(componentCents) && grossCents === componentCents;
}

export function convertForeignToEur(
  amount: number,
  rate: number,
  orientation: FxRateOrientation,
): number {
  return orientation === "eur_per_foreign" ? amount * rate : amount / rate;
}

export function resolveFxPair(
  eurNet: number,
  foreignNet: number,
  rates: number[],
): FxPairResolution {
  if (!isFinitePositive(eurNet) || !isFinitePositive(foreignNet)) {
    return { ok: false, reason: fxReason("invalid_net_amount") };
  }

  const distinctRates: number[] = [];
  for (const rate of rates) {
    if (rate === 0) continue;
    if (!Number.isFinite(rate) || rate < MIN_FX_RATE) {
      return { ok: false, reason: fxReason("invalid_rate") };
    }
    if (!distinctRates.includes(rate)) distinctRates.push(rate);
  }
  if (distinctRates.length === 0) {
    return { ok: false, reason: fxReason("missing_rate") };
  }

  type Candidate = {
    rate: number;
    orientation: FxRateOrientation;
    convertedEur: number;
    residual: number;
  };
  const byOrientation: Record<FxRateOrientation, Candidate[]> = {
    eur_per_foreign: [],
    foreign_per_eur: [],
  };
  let hasAmbiguousOrientation = false;
  let hasContradictoryRate = false;

  for (const rate of distinctRates) {
    const multiplied = convertForeignToEur(foreignNet, rate, "eur_per_foreign");
    const divided = convertForeignToEur(foreignNet, rate, "foreign_per_eur");
    const multiplyFits = agreesToCent(multiplied, eurNet);
    const divideFits = agreesToCent(divided, eurNet);

    if (multiplyFits && divideFits) {
      hasAmbiguousOrientation = true;
      continue;
    }
    if (!multiplyFits && !divideFits) {
      hasContradictoryRate = true;
      continue;
    }

    const orientation: FxRateOrientation = multiplyFits ? "eur_per_foreign" : "foreign_per_eur";
    const convertedEur = multiplyFits ? multiplied : divided;
    byOrientation[orientation].push({
      rate,
      orientation,
      convertedEur,
      residual: Math.abs(convertedEur - eurNet),
    });
  }

  // Classify the complete evidence set before returning. Orientation ambiguity
  // is the more specific failure when mixed with a contradictory rate; this
  // precedence keeps the result independent of CSV/rate array order.
  if (hasAmbiguousOrientation) {
    return { ok: false, reason: fxReason("ambiguous_orientation") };
  }
  if (hasContradictoryRate) {
    return { ok: false, reason: fxReason("contradictory_rate") };
  }

  const chooseBest = (candidates: Candidate[]): Candidate | null | "ambiguous" => {
    if (candidates.length === 0) return null;
    const ordered = [...candidates].sort((left, right) =>
      left.residual - right.residual || left.rate - right.rate
    );
    const best = ordered[0]!;
    const tieTolerance = 1e-12 * Math.max(1, eurNet);
    if (ordered.slice(1).some(candidate => Math.abs(candidate.residual - best.residual) <= tieTolerance)) {
      return "ambiguous";
    }
    return best;
  };

  const multiply = chooseBest(byOrientation.eur_per_foreign);
  const divide = chooseBest(byOrientation.foreign_per_eur);
  if (multiply === "ambiguous" || divide === "ambiguous") {
    return { ok: false, reason: fxReason("ambiguous_rate") };
  }
  if (multiply && divide) {
    if (!agreesToCent(multiply.convertedEur, divide.convertedEur)) {
      return { ok: false, reason: fxReason("contradictory_rate") };
    }
    return { ok: true, rate: multiply.rate, orientation: "eur_per_foreign" };
  }
  const selected = multiply || divide;
  if (!selected) return { ok: false, reason: fxReason("contradictory_rate") };
  return { ok: true, rate: selected.rate, orientation: selected.orientation };
}

export function fxFeeToEur(
  eurConv: AccountStatementRow,
  foreignConv: AccountStatementRow,
  resolution: FxPairResolution & { ok: true },
): number | null {
  const eurFee = eurConv.fee;
  const foreignFee = foreignConv.fee;
  if (!isFiniteNonNegative(eurFee) || !isFiniteNonNegative(foreignFee)) return null;
  if (eurFee > 0 && foreignFee > 0) return null;
  if (eurFee > 0) return roundMoney(eurFee);
  if (foreignFee === 0) return 0;
  const convertedFee = convertForeignToEur(foreignFee, resolution.rate, resolution.orientation);
  return Number.isFinite(convertedFee) ? roundMoney(convertedFee) : null;
}

/**
 * The cash that moves through the broker balance in the trade's own currency —
 * the figure a paired FX conversion is built around.
 *
 * Because Lightyear takes the fee out of the gross, the two directions read
 * different columns: a buy spends the whole gross (shares plus fee), while a sell
 * receives only the net. Matching a sell on its gross means looking for a
 * conversion that is larger than the one the statement actually contains, which
 * left every fee-bearing FX sell unpaired with `invalid_conversion_pair`.
 */
export function tradeConversionAmountCcy(
  trade: Pick<AccountStatementRow, "type" | "gross_amount" | "net_amount">,
): number {
  return Math.abs(trade.type === "Sell" ? trade.net_amount : trade.gross_amount);
}

/**
 * A buy is funded by a conversion INTO the trade currency (foreign leg
 * positive); a sell's proceeds leave by one OUT of it (foreign leg negative).
 * A conversion clearly in the opposite direction is someone else's; zero or
 * sign-conflicting legs are left to validateConversionAmounts.
 */
export function conversionMatchesTradeDirection(
  trade: Pick<AccountStatementRow, "type">,
  foreignConversion: Pick<AccountStatementRow, "gross_amount" | "net_amount">,
): boolean {
  const wrongSign = trade.type === "Sell" ? 1 : -1;
  return Math.sign(foreignConversion.gross_amount) !== wrongSign && Math.sign(foreignConversion.net_amount) !== wrongSign;
}

export function validateTradeAmounts(row: AccountStatementRow): FxReviewReason | null {
  const gross = Math.abs(row.gross_amount);
  const net = Math.abs(row.net_amount);
  if (!isFinitePositive(gross) || !isFinitePositive(net) || !isFiniteNonNegative(row.fee)) {
    return fxReason("trade_amount_conflict");
  }
  if (Math.sign(row.gross_amount) !== Math.sign(row.net_amount)) {
    return fxReason("trade_amount_conflict");
  }
  // Lightyear reports the fee INSIDE `Gross Amount`, for buys and sells alike:
  // `Net Amt.` is always `Gross − Fee`. On a buy the gross is the cash that leaves
  // the broker balance and the net is the share consideration; on a sell the gross
  // is the consideration and the net is the cash that arrives. Treating a buy as
  // `gross + fee` rejected every fee-bearing buy with `trade_amount_conflict`
  // (verified against real statements: 107 fee-bearing buys, all `gross − fee`,
  // none `gross + fee`).
  const expectedNet = gross - row.fee;
  if (!isFinitePositive(expectedNet) || !agreesToCent(net, expectedNet)) {
    return fxReason("trade_amount_conflict");
  }
  return null;
}

export function validateConversionAmounts(
  eurConv: AccountStatementRow,
  foreignConv: AccountStatementRow,
): FxReviewReason | null {
  const eurGross = Math.abs(eurConv.gross_amount);
  const eurNet = Math.abs(eurConv.net_amount);
  const foreignGross = Math.abs(foreignConv.gross_amount);
  const foreignNet = Math.abs(foreignConv.net_amount);
  if (!isFinitePositive(eurNet) || !isFinitePositive(foreignNet)) {
    return fxReason("invalid_net_amount");
  }
  if ([eurConv.fee, foreignConv.fee].some(fee => fee > 0 && moneyToSafeCents(fee) === null)) {
    return fxReason("conversion_fee_conflict");
  }
  if (eurConv.tax_amount !== 0 || foreignConv.tax_amount !== 0) return fxReason("conversion_tax_conflict");
  if (
    !isFinitePositive(eurGross) ||
    !isFinitePositive(foreignGross) ||
    !isFiniteNonNegative(eurConv.fee) ||
    !isFiniteNonNegative(foreignConv.fee) ||
    Math.sign(eurConv.gross_amount) !== Math.sign(eurConv.net_amount) ||
    Math.sign(foreignConv.gross_amount) !== Math.sign(foreignConv.net_amount) ||
    Math.sign(eurConv.net_amount) === Math.sign(foreignConv.net_amount) ||
    !conversionFeeMatches(eurGross, eurNet, eurConv.fee) ||
    !conversionFeeMatches(foreignGross, foreignNet, foreignConv.fee)
  ) {
    return fxReason("conversion_amount_conflict");
  }
  if (eurConv.fee > 0 && foreignConv.fee > 0) {
    return fxReason("conversion_fee_conflict");
  }
  return null;
}

function conversionFeeMatches(gross: number, net: number, fee: number): boolean {
  // Both magnitudes are positive even on an outgoing leg. A fee reduces
  // what gets exchanged, never the gross debit. Keep the existing rounding
  // tolerance for fee-free sub-cent evidence evaluated by the legacy matcher.
  return fee === 0 ? gross >= net && agreesToCent(gross - net, 0) :
    gross > net && hasExactRoundedMoneyBalance(gross, net, 0, fee);
}
