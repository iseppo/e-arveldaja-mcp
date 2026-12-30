/** At this ceiling the spacing between adjacent Number values stays below
 * half a cent, so decimal amounts retain distinct cents after parsing. */
export const MAX_UNAMBIGUOUS_MONEY_CENTS = 1_000_000_000_000_000;

export function roundedFraction(numerator: bigint, denominator: bigint): number {
  const magnitude = numerator < 0n ? -numerator : numerator;
  const cents = (200n * magnitude + denominator) / (2n * denominator);
  if (cents > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("Line total exceeds exact cent precision");
  const result = Number(cents) / 100;
  return numerator < 0n && result !== 0 ? -result : result;
}

/** Divide foreign units by units per EUR, rounding only the final cents. */
export function quotedEuroAmount(amount: number, rate: number): number | undefined {
  return proportionalAmount(amount, 1, rate);
}

/** Allocate a settlement by nominal share without rounding an intermediate rate. */
export function proportionalAmount(amount: number, total: number, nominal: number): number | undefined {
  if (!Number.isFinite(amount) || !Number.isFinite(total) || !Number.isFinite(nominal) || nominal <= 0) return undefined;
  const [a, aScale] = decimalFraction(amount);
  const [t, tScale] = decimalFraction(total);
  const [n, nScale] = decimalFraction(nominal);
  try {
    return roundedFraction(a * t * nScale, n * aScale * tScale);
  } catch {
    return undefined;
  }
}

/** Wise settlement amounts can determine the six-decimal rate in reverse. */
export function settlementRateAgrees(amount: number, base: number, rate: number | null | undefined): boolean {
  if (rate == null || !Number.isFinite(rate) || rate <= 0 || !Number.isFinite(base)) return false;
  return quotedEuroAmount(amount, rate) === base ||
    (Number.isFinite(amount / base) && roundTo(amount / base, 6) === rate);
}

/** Multiply before rounding. Binary 3 × 1.005 falls just below the half cent. */
export function roundedProduct(amount: number, price: number): number {
  const [a, aScale] = decimalFraction(amount);
  const [p, pScale] = decimalFraction(price);
  return roundedFraction(a * p, aScale * pScale);
}

/**
 * Round to 2 decimal places (cents). Use for all monetary arithmetic.
 * Uses string exponent trick to avoid IEEE 754 intermediate multiplication errors
 * (e.g. 1.005 * 100 = 100.499... but parseFloat('1.005e2') = 100.5 exactly).
 */
export const roundMoney = (v: number): number => {
  if (v === 0) return 0;
  if (Number.isNaN(v)) throw new Error("roundMoney received NaN — indicates a bug in the caller");
  if (!Number.isFinite(v)) throw new Error("roundMoney received a non-finite value — indicates a bug in the caller");
  const abs = Math.abs(v);

  // Once the scaled value reaches 1e21, Number stringification switches to
  // exponential notation and the string-exponent trick becomes invalid
  // (e.g. Number(Math.round(...)) + "e-2" => "1e+21e-2"). At that magnitude
  // the IEEE 754 spacing is already much larger than 0.01, so the original
  // value is the closest representable cent-rounded result.
  if (abs >= 1e19) return v;

  const rounded = Number(Math.round(parseFloat(abs + "e2")) + "e-2");
  return (v < 0 ? -rounded : rounded) || 0;
};

/**
 * Exact decimal value of a number's shortest round-trip form (what the caller
 * wrote: `String(0.15)` is "0.15") or of a plain decimal string, as
 * [numerator, power-of-ten denominator].
 */
export function decimalFraction(value: number | string): [bigint, bigint] {
  if (typeof value === "number" && !Number.isFinite(value)) throw new Error("decimalFraction received a non-finite value — indicates a bug in the caller");
  const text = String(value);
  const match = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/.exec(text);
  if (!match) throw new Error(`Not a decimal number: "${text}"`);
  const fraction = match[3] ?? "";
  const integer = BigInt(`${match[1]}${match[2]}${fraction}`);
  const scale = fraction.length - Number(match[4] ?? 0);
  return scale < 0 ? [integer * 10n ** BigInt(-scale), 1n] : [integer, 10n ** BigInt(scale)];
}

/**
 * Product of `factors` divided by the product of `divisors`, computed exactly
 * from the decimal operands and rounded ONCE to cents, half-up and
 * sign-symmetric like `roundMoney`. Use it instead of `roundMoney(a * b)` /
 * `roundMoney(a / b)`: a binary float product can land just below a .5 tie
 * (0.15 × 1.5 = 0.22499…) and `roundMoney` cannot recover it.
 */
export function roundMoneyExact(factors: ReadonlyArray<number | string>, divisors: ReadonlyArray<number | string> = []): number {
  let numerator = 1n;
  let denominator = 1n;
  for (const factor of factors) {
    const [n, d] = decimalFraction(factor);
    numerator *= n;
    denominator *= d;
  }
  for (const divisor of divisors) {
    const [n, d] = decimalFraction(divisor);
    if (n === 0n) throw new Error("roundMoneyExact divisor is zero — indicates a bug in the caller");
    numerator *= d;
    denominator *= n;
  }
  const negative = (numerator < 0n) !== (denominator < 0n);
  const magnitude = numerator < 0n ? -numerator : numerator;
  const divisor = denominator < 0n ? -denominator : denominator;
  const cents = (200n * magnitude + divisor) / (2n * divisor);
  if (cents === 0n) return 0;
  return Number(`${negative ? "-" : ""}${cents}e-2`);
}

/**
 * Round to N decimals. Use for non-money quantities (exchange rates, ratios)
 * where 2dp would lose meaningful precision. Currency conversion uses 6dp
 * to match what most APIs accept and Wise's published precision.
 */
export const roundTo = (value: number, decimals: number): number => {
  if (value === 0) return 0;
  if (Number.isNaN(value)) throw new Error("roundTo received NaN");
  if (!Number.isFinite(value)) throw new Error("roundTo received a non-finite value");
  const factor = Math.pow(10, decimals);
  return Math.round(value * factor) / factor;
};

/** Parse a vat_rate_dropdown string (e.g. "9", "24", "-", "9,5") to a numeric rate or 0 for "-". */
export function parseVatRateDropdown(value: string | number | null | undefined): number {
  if (value == null) return 0;
  const str = String(value).trim();
  if (!str || str === "-") return 0;
  const parsed = Number(str.replace(",", ".").replace("%", ""));
  return Number.isFinite(parsed) ? parsed : 0;
}

/** Invoice gross amount in base currency, falling back to gross_price. Returns 0 with a warning if both are null. */
export function effectiveGross(inv: { base_gross_price?: number | null; gross_price?: number | null; id?: number }): number {
  const value = inv.base_gross_price ?? inv.gross_price;
  if (value == null) {
    process.stderr.write(`WARNING: Invoice ${inv.id ?? "unknown"} has no gross_price or base_gross_price — treating as 0\n`);
    return 0;
  }
  return value;
}

/**
 * Invoice gross in EUR, or `undefined` when a foreign-currency invoice has no
 * base_gross_price: its gross_price is in the invoice currency and must never
 * be summed into EUR totals (no guessed conversion rate). A missing
 * cl_currencies_id is treated as EUR, the API default.
 */
export function eurGross(inv: { base_gross_price?: number | null; gross_price?: number | null; id?: number; cl_currencies_id?: string | null }): number | undefined {
  if (inv.base_gross_price == null && (inv.cl_currencies_id || "EUR").toUpperCase() !== "EUR") return undefined;
  return effectiveGross(inv);
}

/** Comparable sale_invoice_type: RIK's credit note is "CREDIT-INVOICE" (live 2026-12-22); earlier versions of the tools sent "CREDIT_INVOICE", which RIK stores verbatim. */
export function saleInvoiceTypeKey(type: string | null | undefined): string {
  return (type ?? "").trim().toUpperCase().replace("-", "_");
}

/**
 * A sale credit note: money owed TO the customer. `credit_sale_invoices_id` is
 * the credit note's reference to the original invoice. A missing or unknown
 * type is not a credit note, so it never changes a sign.
 */
export function isSaleCreditNote(inv: { sale_invoice_type?: string | null; credit_sale_invoices_id?: number | null }): boolean {
  return Boolean(inv.credit_sale_invoices_id) || saleInvoiceTypeKey(inv.sale_invoice_type) === "CREDIT_INVOICE";
}

/**
 * RIK stores its own sale credit notes with a negative gross; one stored with a
 * positive gross would inflate AR and turnover instead of reducing them. Both
 * become a negative contribution, and a negative amount is never negated again.
 * PurchaseInvoice has no equivalent type field — purchase-side credit notes
 * already carry a negative gross_price — so this is a no-op for payables.
 */
export function signedByInvoiceType(amount: number, inv: Parameters<typeof isSaleCreditNote>[0]): number {
  return isSaleCreditNote(inv) ? -Math.abs(amount) : amount;
}

/**
 * Money totals as an assistant reads them: per currency, with the direction
 * from the account holder's view and the scope spelled out. A bare
 * `credit_total: 400` was read as 4 € (GEAR P12) and CRDT/DBIT got swapped
 * with ledger debit/credit (P01). The currency comes from the summed rows
 * themselves (`UNKNOWN` when a row has none), never from a default.
 */
export type DirectionTotals =
  & { readonly display: string }
  & { readonly [key: `incoming_${string}` | `outgoing_${string}`]: number };

export function directionTotals(
  rows: Iterable<{ readonly currency: string | null | undefined; readonly direction: "incoming" | "outgoing"; readonly amount: number }>,
  scope: string,
): DirectionTotals {
  const byCurrency = new Map<string, { incoming: number; outgoing: number }>();
  for (const row of rows) {
    const currency = row.currency || "UNKNOWN";
    const sums = byCurrency.get(currency) ?? { incoming: 0, outgoing: 0 };
    sums[row.direction] += row.amount;
    byCurrency.set(currency, sums);
  }
  const currencies = [...byCurrency.keys()].sort((left, right) =>
    Number(right === "EUR") - Number(left === "EUR") || left.localeCompare(right));
  const totals: Record<string, number | string> = {};
  const parts: string[] = [];
  for (const currency of currencies) {
    const incoming = roundMoney(byCurrency.get(currency)!.incoming);
    const outgoing = roundMoney(byCurrency.get(currency)!.outgoing);
    totals[`incoming_${currency.toLowerCase()}`] = incoming;
    totals[`outgoing_${currency.toLowerCase()}`] = outgoing;
    parts.push(`money in ${incoming.toFixed(2)} ${currency}, money out ${outgoing.toFixed(2)} ${currency}`);
  }
  totals.display = `${scope}: ${parts.length > 0 ? parts.join("; ") : "no entries"}`;
  return totals as DirectionTotals;
}
