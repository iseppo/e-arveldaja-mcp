import { ORDER_REFERENCE } from "./movement-key.js";
import { z } from "zod";
import { createHash } from "node:crypto";
import { isStrictDate } from "../strict-date.js";
import { unknownLightyearTypes, type AccountStatementRow } from "./csv.js";
import { matchesOrderPrice, moneyToSafeCents } from "./fx.js";

const isinPattern = /^[A-Z]{2}[A-Z0-9]{9}[0-9]$/;
const quantityPattern = /^\d{1,15}(?:\.\d{1,9})?$/;
const id = z.string().regex(/^[A-Z0-9][A-Z0-9._-]{0,63}$/);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const lot = z.object({
  isin: z.string().regex(isinPattern), reference: id, acquired_on: date,
  quantity: z.string().regex(quantityPattern), carrying_cents: z.number().int().min(0).max(1_000_000_000_000_000),
}).strict();
export const holdingsSchema = z.array(lot.pick({ isin: true, quantity: true })).max(2000)
  .describe("All securities at the broker close, one quantity per ISIN. Exclude cash and savings.");

const method = z.enum(["fifo", "weighted_average"]);
export const methodChangeSchema = z.object({
  from: method.describe("The company's method before the change."),
  restore_from: date.refine(isStrictDate).optional().describe("For a lost decision only. Give the first day of the financial year when the method changed, on or before the confirmed start. The owner confirms that all sales since that date through the start used the new method, including sales with no method in the title."),
  reason: z.string().regex(/^\S[^\r\n]{4,199}$/).describe("The owner's reason: changed rules, or why the new method presents the company more objectively."),
  comparatives_considered: z.literal(true).describe("Owner considered the prior-year comparatives and opening retained earnings (RTJ 1 p 69-73)."),
}).strict();

/** For sales booked before the server saved the method of Lightyear's gains report, and to correct a saved method no booked trade uses. */
export const earlierGainsMethodSchema = z.object({
  method: method.describe("The method the company has used until now."),
  owner_confirmed: z.literal(true).describe("Owner confirmed that all earlier sales used this method."),
}).strict();

export const costBasisSchema = z.object({
  method: method.describe("One method for all the company's securities and Lightyear accounts, kept from year to year."),
  as_of: date,
  reconciliation_id: id,
  method_change: methodChangeSchema.optional().describe("Owner-confirmed change of method. Use as_of at the previous financial year end. With restore_from, give the reconciled lots as of the confirmed start or later."),
  balances_and_fees_reconciled: z.literal(true).describe("Owner verified the preceding day's quantities and EUR carrying cents including fees and all valuation adjustments. Same-day FIFO lots are in acquisition order."),
  complete_statement_confirmed: z.literal(true).describe("All movements for this portfolio are present, with no separate valuation adjustments, corporate actions or missing orders in this interval."),
  lots: z.array(lot).max(2000).describe("Remaining opening lots, oldest first per ISIN. Empty only for a verified empty opening. Weighted average accepts one combined position per ISIN or complete individual lots."),
}).strict();

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
/** What only the owner knows about share splits: Lightyear shows them nowhere. */
export const splitShape = {
  splits: z.array(z.object({
    isin: lot.shape.isin,
    first_day: day.describe("First day traded at the new share count."),
    new_shares: z.number().int().min(1).max(1000),
    old_shares: z.number().int().min(1).max(1000),
  }).strict()).max(50).optional().describe("Share splits confirmed by the owner, which the statement does not show. 10:1 is new_shares 10, old_shares 1."),
  no_split_isins: z.array(lot.shape.isin).max(50).optional().describe("Securities whose large price change the owner confirms was not a split."),
};
/** The argument of book_lightyear_trades: opening lots typed, or computed from the whole MCP history. */
export const costBasisArgument = costBasisSchema.partial({ lots: true, balances_and_fees_reconciled: true }).extend({
  opening_from_history: z.object({
    ...splitShape,
    confirmed_opening: z.string().regex(/^[a-f0-9]{64}$/).optional().describe("opening_confirmation after the owner has checked the holdings against the books. Check again if the journals change. Without it only the holdings are returned."),
  }).strict().optional().describe("mcp_activity read from 2020-01-01 only: compute the first opening lots instead of typing them. Replaces lots and balances_and_fees_reconciled."),
}).strict();

export type CostBasisInput = z.infer<typeof costBasisSchema>;
export type CostMethod = CostBasisInput["method"];
export type ReportingMethod = "efs_micro_abridged_cost" | "efs_fair_value";
export type MethodChange = z.infer<typeof methodChangeSchema>;
/** Marks sales booked from Lightyear's average cost report. Sales without it, from before or from the FIFO report, keep their title. */
export const AVERAGE_COST_TITLE = " (kaalutud keskmine)";
export const methodTitle = (method: CostMethod) => method === "fifo" ? " (FIFO)" : AVERAGE_COST_TITLE;
export const COST_METHOD_NAMES: Record<CostMethod, string> = { fifo: "FIFO", weighted_average: "weighted average" };
type Lot = CostBasisInput["lots"][number];
type Source = Pick<CostBasisInput, "method" | "as_of" | "reconciliation_id">;
type Allocation = Pick<Lot, "reference" | "quantity" | "carrying_cents">;
export type OrderCostBasis = Source & { quantity: string; carrying_cents: number; allocations: Allocation[] };
export type CostBasisSummary = Source & {
  through: string; closing_lots: Lot[]; closing_sha256: string;
};
export type CostMethodChangeReview = MethodChange & {
  to: CostMethod; as_of: string;
  financial_year: { from: string; to: string; source: string };
  other_lightyear_accounts?: string[];
  owner_note: string;
  /** Execute only. */
  status?: "recorded" | "not_recorded";
};
// Keep same-ISIN FIFO acquisition order. The order of different securities
// in a reconciliation file is immaterial.
export function lotsDigest(lots: readonly Lot[]): string {
  const positions = new Map<string, Lot[]>();
  for (const entry of lots) positions.set(entry.isin, [...(positions.get(entry.isin) ?? []), entry]);
  const rows = [...positions.keys()].sort().flatMap(isin => positions.get(isin)!.map(lot =>
    [isin, lot.reference, lot.acquired_on, lot.quantity, lot.carrying_cents]));
  return createHash("sha256").update(JSON.stringify(rows)).digest("hex");
}
export class CostBasisError extends Error {}

/** An unrecognised event may change the quantity or carrying value of securities. */
export function requireKnownMovements(rows: readonly AccountStatementRow[]): void {
  if (unknownLightyearTypes(rows).count) throw new CostBasisError("The statement contains an unrecognised movement. Check for splits or other changes in holdings. Confirm a new start with reconciled lots after such a change.");
}

const scale = 1_000_000_000n;
export function units(text: string): bigint {
  if (!quantityPattern.test(text)) throw new CostBasisError("Use exact share quantities with at most nine decimal places.");
  const [whole, fraction = ""] = text.split(".");
  const result = BigInt(whole!) * scale + BigInt(fraction.padEnd(9, "0"));
  if (result <= 0n) throw new CostBasisError("Every opening lot and order needs a positive quantity.");
  return result;
}
export function decimal(value: bigint): string {
  const result = String(value / scale) + "." + String(value % scale).padStart(9, "0");
  if (!quantityPattern.test(result)) throw new CostBasisError("Position quantity exceeds the supported range.");
  return result.replace(/\.?0+$/, "");
}
/** Aggregate lots by ISIN without rounding fractional units or their carrying cost. */
export function holdingsFromLots(lots: readonly Lot[]) {
  const positions = new Map<string, { quantity: bigint; cents: number }>();
  for (const lot of lots) {
    const position = positions.get(lot.isin) ?? { quantity: 0n, cents: 0 };
    position.quantity += units(lot.quantity);
    position.cents += lot.carrying_cents;
    if (!Number.isSafeInteger(position.cents)) throw new CostBasisError("Position cost exceeds the exact cents range.");
    positions.set(lot.isin, position);
  }
  return [...positions].map(([isin, { quantity, cents }]) => ({ isin, quantity: decimal(quantity), carrying_cents: cents }));
}

function checked(cents: number): number {
  if (!Number.isSafeInteger(cents) || cents < 0 || cents > 1_000_000_000_000_000 ||
      moneyToSafeCents(cents / 100) !== cents) throw new CostBasisError("Check the carrying amount in EUR cents.");
  return cents;
}
/** Identical order checks apply before a month is aggregated, including
 * purchases without an opening ledger and sales at the broker's cost. */
export function validOrderAmounts(row: AccountStatementRow): boolean {
  const quantity = row.quantity_text ?? String(row.quantity);
  const consideration = row.type === "Buy" ? row.net_amount : row.gross_amount;
  return (row.type === "Buy" || row.type === "Sell") &&
    quantityPattern.test(quantity) && Number(quantity) === row.quantity && row.quantity > 0 &&
    row.tax_amount === 0 &&
    consideration > 0 && matchesOrderPrice(row.quantity, row.price_per_share, consideration) &&
    [row.gross_amount, row.net_amount, row.fee].every(value => {
      const cents = moneyToSafeCents(value);
      return cents !== null && cents >= 0 && cents / 100 === value;
    }) && Math.round(row.gross_amount * 100) === Math.round(row.net_amount * 100) + Math.round(row.fee * 100);
}

export function validStatementOrder(row: AccountStatementRow): boolean {
  return ORDER_REFERENCE.test(row.reference) && isinPattern.test(row.isin) &&
    /^[A-Z0-9][A-Z0-9._+:/-]{0,31}$/.test(row.ticker) && validOrderAmounts(row);
}

/** The confirmed opening positions, in the one form that positions are carried in. */
export function openingLots(options: CostBasisInput): CostBasisInput {
  const parsed = costBasisSchema.safeParse(options);
  if (!parsed.success) throw new CostBasisError("Confirm the method, full statement, reconciliation and exact opening lots.");
  validateOpeningLots(parsed.data);
  return parsed.data;
}

/** Validate parsed lots independently of any booking confirmation. */
export function validateOpeningLots({ method, as_of, lots }: Pick<CostBasisInput, "method" | "as_of" | "lots">): void {
  const refs = new Set<string>(), lastDate = new Map<string, string>();
  if (!isStrictDate(as_of)) throw new CostBasisError("Give the day of the opening positions in as_of.");
  for (const opening of lots) {
    if (!isStrictDate(opening.acquired_on) || opening.acquired_on > as_of || refs.has(opening.reference) ||
        (method === "fifo" && (opening.reference.startsWith("AVG-") || opening.acquired_on < (lastDate.get(opening.isin) ?? "")))) {
      throw new CostBasisError("Supply unique opening lot references and actual acquisition order through the reconciliation date.");
    }
    lastDate.set(opening.isin, opening.acquired_on);
    refs.add(opening.reference);
    units(opening.quantity);
    checked(opening.carrying_cents);
  }
}

export const MAX_LOTS = 2000;
