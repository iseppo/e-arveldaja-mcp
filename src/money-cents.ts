import { roundMoney } from "./money.js";

// Branded SAFE-INTEGER cents for float-epsilon-free monetary COMPARISON and
// IDENTITY (duplicate keys, reconciliation, CAMT fingerprints, closing-balance
// tolerances). This is NOT a currency wire type: API payloads, response bodies,
// and display stay in euros. Cents exist only so that "are these two euro
// amounts equal / within N cents?" is decided by exact integer arithmetic
// instead of IEEE-754 float subtraction.
//
// Cents are a `number` behind a brand — NEVER a `bigint`. A safe integer cent
// value covers ±90 071 992 547 409 EUR, far beyond any real ledger figure, so
// no bigint is ever needed and none may reach JSON / `toMcpJson`.
//
// Rounding is NOT redefined here: `toCents` builds on `money.ts` `roundMoney`,
// the single canonical euro rounding, so cents and euro rounding can never
// drift.

declare const CENTS_BRAND: unique symbol;

/** A monetary amount expressed as a safe-integer number of cents. */
export type Cents = number & { readonly [CENTS_BRAND]: true };

/** ±0.01 EUR expressed exactly as cents. */
export const ONE_CENT = 1;
/** ±0.10 EUR expressed exactly as cents (the CAMT closing-balance tolerance). */
export const TEN_CENTS = 10;

function assertFinite(euros: number, fn: string): void {
  if (typeof euros !== "number" || Number.isNaN(euros)) {
    throw new Error(`${fn} received NaN — indicates a bug in the caller`);
  }
  if (!Number.isFinite(euros)) {
    throw new Error(`${fn} received a non-finite value — indicates a bug in the caller`);
  }
}

/**
 * Convert a euro amount to integer cents, using the canonical `roundMoney` so a
 * float-fuzzy input (0.1 + 0.2, 1.005) lands on the same cent the rest of the
 * system would round it to. Rejects non-finite inputs and any result that is
 * not a safe integer (so the branded value is always exact). This is the
 * conversion the comparison/identity sites use — it is deliberately lenient
 * about sub-cent noise because that is exactly what `roundMoney` exists to
 * absorb.
 */
export function toCents(euros: number): Cents {
  assertFinite(euros, "toCents");
  const cents = Math.round(roundMoney(euros) * 100);
  if (!Number.isSafeInteger(cents)) {
    throw new Error("toCents produced a value outside the safe-integer cent range");
  }
  return cents as Cents;
}

/**
 * Strict conversion for a euro amount that is ASSERTED to already carry no more
 * than cent precision (e.g. a value read back from storage that must be whole
 * cents). Rejects non-finite, unsafe-integer, AND excess-precision (sub-cent)
 * inputs rather than silently rounding them away. Use `toCents` when the input
 * may legitimately need rounding.
 */
export function exactCents(euros: number): Cents {
  assertFinite(euros, "exactCents");
  const scaled = euros * 100;
  const nearest = Math.round(scaled);
  if (!Number.isSafeInteger(nearest)) {
    throw new Error("exactCents produced a value outside the safe-integer cent range");
  }
  // Float noise from a legitimate cent value (e.g. 12.34 * 100 = 1234.0000000002)
  // stays far under this bound; a genuine sub-cent amount (12.345 → 1234.5) does
  // not. Tightened enough to catch a third significant decimal, loose enough to
  // ignore representation error.
  if (Math.abs(scaled - nearest) > 1e-4) {
    throw new Error("exactCents received a value with more than cent precision");
  }
  return nearest as Cents;
}

/** Convert integer cents back to a euro `number` for emission/display. */
export function fromCents(cents: Cents): number {
  return roundMoney((cents as number) / 100);
}

/**
 * Canonical amount component for an INTERNAL duplicate/identity key: the exact
 * integer-cents string (e.g. `"1234"`). Float-epsilon-free by construction, so
 * two amounts collide in a key iff they are equal to the cent. Not for emission
 * — wire/display amounts stay euros.
 */
export function centsKey(euros: number): string {
  return String(toCents(euros) as number);
}

/** Exact equality of two cent amounts. */
export function centsEqual(a: Cents, b: Cents): boolean {
  return (a as number) === (b as number);
}

/** Sign of `a - b` in cents: -1, 0, or 1. */
export function compareCents(a: Cents, b: Cents): -1 | 0 | 1 {
  const left = a as number;
  const right = b as number;
  return left < right ? -1 : left > right ? 1 : 0;
}

/** True when `a` and `b` are within `toleranceCents` (inclusive) of each other. */
export function centsWithinTolerance(a: Cents, b: Cents, toleranceCents: number): boolean {
  return Math.abs((a as number) - (b as number)) <= toleranceCents;
}

/**
 * True when two EURO amounts are within `toleranceCents` (inclusive), decided by
 * exact integer cents rather than float subtraction. Convenience over
 * `centsWithinTolerance(toCents(a), toCents(b), …)` for the migrated comparison
 * sites.
 */
export function eurosWithinTolerance(aEur: number, bEur: number, toleranceCents: number): boolean {
  return centsWithinTolerance(toCents(aEur), toCents(bEur), toleranceCents);
}

/**
 * Within-cents test for amounts read from documents or the API, which may be absurd or carry
 * more than cent precision: an amount that is not finite or lies beyond the safe-integer cent
 * range is never within (instead of throwing). Operands are compared exactly (`exactEuroAmount`):
 * an observation is compared as its decimal spelling, so 500.014 is not within one cent of 500
 * and 12000000.010001 is not within one cent of 12000000; only float noise of a computed value
 * (0.1 + 0.2) snaps to its cent. Use it only where "not within" is the cautious answer (a hold,
 * a conflict, no repair).
 */
export function readAmountsWithinCents(aEur: number, bEur: number, toleranceCents: number): boolean {
  const a = exactEuroAmount(aEur);
  const b = exactEuroAmount(bEur);
  if (a === undefined || b === undefined) return false;
  return exactAmountsWithinCents(a, b, toleranceCents);
}

/**
 * An exact decimal euro amount: `units / 10^scale` EUR. Built by `exactEuroAmount`, which keeps a
 * read or stored observation exactly as its decimal spelling and snaps only the float noise of a
 * computed value onto its cent. So a computed 10.010000000000002 is EUR 10.01, while a read-back
 * 500.014 or 12000000.010001 stays as spelled and is never rounded into a one-cent bound
 * (Astra EV3 P2/P4, EV4 B2/B4/B5).
 */
export interface ExactAmount { readonly units: bigint; readonly scale: number }

/**
 * Float representation error of a cent value, relative to its size in cents: a few hundred ulps
 * (2.2e-16 each), enough for sums of many postings. Applied only to a value that is float noise
 * by its spelling (`FLOAT_NOISE_MIN_DIGITS`). Never below 1e-9 cents near zero.
 */
const CENT_SNAP_NOISE = 1e-13;

/**
 * A double spells every decimal of up to 15 significant digits exactly (it round-trips), so such
 * a spelling is the observation itself, whatever its size: it is never snapped. A shortest
 * round-trip spelling of 16 or 17 significant digits is what float arithmetic leaves behind
 * (0.1 + 0.2 = 0.30000000000000004); no read amount is faithfully carried at that precision, so
 * only such a value may be snapped onto a nearby cent (owner rule, Astra EV4 B2).
 */
const FLOAT_NOISE_MIN_DIGITS = 16;

/** The exact decimal value of a finite number, from its shortest round-trip spelling. */
function decimalOf(value: number): ExactAmount {
  const match = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]\d+))?$/.exec(String(value));
  if (!match) throw new Error("decimalOf received a value without a decimal spelling");
  const [, sign, whole, fraction = "", exponentText = "0"] = match;
  const exponent = Number(exponentText);
  let units = BigInt(`${whole}${fraction}`);
  let scale = fraction.length - exponent;
  if (scale < 0) { units *= 10n ** BigInt(-scale); scale = 0; }
  return { units: sign === "-" ? -units : units, scale };
}

/** Significant digits of a finite number's shortest round-trip spelling. */
function significantDigits(value: number): number {
  return String(Math.abs(value)).split("e")[0]!.replace(".", "").replace(/^0+/, "").replace(/0+$/, "").length;
}

/**
 * `ExactAmount` for a euro number, or undefined when it is not finite or lies beyond the
 * safe-integer cent range (callers treat that as "not within"). A spelling of up to 15
 * significant digits is kept exactly; only float noise (16+ digits within `CENT_SNAP_NOISE` of a
 * cent) is snapped onto that cent. Sum observations with `sumExactAmounts` over their own
 * `exactEuroAmount`s rather than summing floats first.
 */
export function exactEuroAmount(euros: number): ExactAmount | undefined {
  if (typeof euros !== "number" || !Number.isFinite(euros)) return undefined;
  const scaled = euros * 100;
  const nearest = Math.round(scaled);
  if (!Number.isSafeInteger(nearest)) return undefined;
  // A whole-cent double: its spelling is that cent (or, past 15 digits, snaps onto it anyway).
  if (nearest / 100 === euros) return { units: BigInt(nearest), scale: 2 };
  if (significantDigits(euros) >= FLOAT_NOISE_MIN_DIGITS
    && Math.abs(scaled - nearest) <= Math.max(1e-9, Math.abs(scaled) * CENT_SNAP_NOISE)) return { units: BigInt(nearest), scale: 2 };
  return decimalOf(euros);
}

/** The exact decimal value of a finite number (no cent snapping: for rates and factors). */
export function exactDecimal(value: number): ExactAmount | undefined {
  return typeof value === "number" && Number.isFinite(value) ? decimalOf(value) : undefined;
}

/**
 * The number nearest an exact amount. It spells the amount exactly whenever the amount has at
 * most 15 significant digits, so `exactEuroAmount` reads it back unchanged.
 */
export function exactAmountToNumber(amount: ExactAmount): number {
  return Number(`${amount.units}e-${amount.scale}`);
}

/** Exact product. */
export function multiplyExact(a: ExactAmount, b: ExactAmount): ExactAmount {
  return { units: a.units * b.units, scale: a.scale + b.scale };
}

/** Exact |a − b|. */
export function exactAbsDifference(a: ExactAmount, b: ExactAmount): ExactAmount {
  const scale = Math.max(a.scale, b.scale);
  const difference = atScale(a, scale) - atScale(b, scale);
  return { units: difference < 0n ? -difference : difference, scale };
}

/** Exact sign of a − b. */
export function compareExact(a: ExactAmount, b: ExactAmount): -1 | 0 | 1 {
  const scale = Math.max(a.scale, b.scale);
  const left = atScale(a, scale);
  const right = atScale(b, scale);
  return left < right ? -1 : left > right ? 1 : 0;
}

/** True when |a − b| ≤ bound, decided exactly. */
export function exactAbsDifferenceAtMost(a: ExactAmount, b: ExactAmount, bound: ExactAmount): boolean {
  return compareExact(exactAbsDifference(a, b), bound) <= 0;
}

function atScale(amount: ExactAmount, scale: number): bigint {
  return amount.units * 10n ** BigInt(scale - amount.scale);
}

/** Exact sum of amounts; undefined when any is undefined. */
export function sumExactAmounts(amounts: readonly (ExactAmount | undefined)[]): ExactAmount | undefined {
  if (amounts.some(amount => amount === undefined)) return undefined;
  const scale = Math.max(2, ...amounts.map(amount => amount!.scale));
  return { units: amounts.reduce((total, amount) => total + atScale(amount!, scale), 0n), scale };
}

/** True when |a − b| ≤ toleranceCents cents, decided exactly. */
export function exactAmountsWithinCents(a: ExactAmount, b: ExactAmount, toleranceCents: number): boolean {
  if (!Number.isSafeInteger(toleranceCents) || toleranceCents < 0) {
    throw new Error("exactAmountsWithinCents needs a non-negative whole number of cents");
  }
  return exactAbsDifferenceAtMost(a, b, { units: BigInt(toleranceCents), scale: 2 });
}
