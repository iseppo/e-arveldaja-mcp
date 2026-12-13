/** Exact decimal fractions of JSON numbers, shared by purchase and sale lines. */
export function decimalFraction(value: number): [bigint, bigint] {
  const [coefficient, exponent = "0"] = String(value).split("e");
  const decimals = coefficient!.split(".")[1]?.length ?? 0;
  const integer = BigInt(coefficient!.replace(".", ""));
  const scale = decimals - Number(exponent);
  return scale < 0 ? [integer * 10n ** BigInt(-scale), 1n] : [integer, 10n ** BigInt(scale)];
}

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

/**
 * Credit invoices (SaleInvoice.sale_invoice_type === "CREDIT_INVOICE") are
 * sometimes stored with a positive gross_price, which would inflate AR instead
 * of reducing it. Normalize to a negative contribution (same -Math.abs()
 * convention as estonian-tax.ts's saleInvoiceTurnoverAmount). PurchaseInvoice
 * has no equivalent type field — purchase-side credit notes already carry a
 * negative gross_price — so this is a no-op for payables.
 */
export function signedByInvoiceType(amount: number, inv: { sale_invoice_type?: string }): number {
  return inv.sale_invoice_type === "CREDIT_INVOICE" ? -Math.abs(amount) : amount;
}
