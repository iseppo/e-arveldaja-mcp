import { ORDER_REFERENCE } from "./movement-key.js";
import { z } from "zod";
import { createHash } from "node:crypto";
import { isStrictDate } from "../strict-date.js";
import { lightyearTimestampSeconds, parseLightyearDate, type AccountStatementRow } from "./csv.js";
import { KNOWN_CASH_EQUIVALENT_TICKERS, matchesOrderPrice, moneyToSafeCents } from "./fx.js";
import type { InvestmentTrade } from "./trade-extraction.js";

const isinPattern = /^[A-Z]{2}[A-Z0-9]{9}[0-9]$/;
const quantityPattern = /^\d{1,15}(?:\.\d{1,9})?$/;
const id = z.string().regex(/^[A-Z0-9][A-Z0-9._-]{0,63}$/);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const lot = z.object({
  isin: z.string().regex(isinPattern), reference: id, acquired_on: date,
  quantity: z.string().regex(quantityPattern), carrying_cents: z.number().int().min(0).max(1_000_000_000_000_000),
}).strict();

const method = z.enum(["fifo", "weighted_average"]);
export const methodChangeSchema = z.object({
  from: method.describe("The method used so far. Sales from the broker's gains file are fifo."),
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
  adjustment_id: id.optional().describe("Only for a documented change to the prior closing positions (e.g. split or valuation). Use a separate, unique adjustment record and a fresh reconciliation ID."),
  method_change: methodChangeSchema.optional().describe("Owner-confirmed change of method, once, with the first trades of a financial year. as_of = last day of the previous financial year. If closing lots were recorded before, also a fresh reconciliation_id and an adjustment_id."),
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
    confirmed_opening: z.string().regex(/^[a-f0-9]{64}$/).optional().describe("opening_confirmation from the answer with the holdings, after the owner confirmed them. Without it only the holdings are returned."),
  }).strict().optional().describe("mcp_activity read from 2020-01-01 only: compute the first opening lots instead of typing them. Replaces lots and balances_and_fees_reconciled."),
}).strict();

export type CostBasisInput = z.infer<typeof costBasisSchema>;
export type CostMethod = CostBasisInput["method"];
export type MethodChange = z.infer<typeof methodChangeSchema>;
/** Marks sales booked from Lightyear's average cost report. Sales without it, from before or from the FIFO report, keep their title. */
export const AVERAGE_COST_TITLE = " (kaalutud keskmine)";
export const COST_METHOD_NAMES: Record<CostMethod, string> = { fifo: "FIFO", weighted_average: "weighted average" };
type Lot = CostBasisInput["lots"][number];
type Source = Pick<CostBasisInput, "method" | "as_of" | "reconciliation_id">;
type Allocation = Pick<Lot, "reference" | "quantity" | "carrying_cents">;
export type OrderCostBasis = Source & { quantity: string; carrying_cents: number; allocations: Allocation[] };
export type CostBasisSummary = Source & {
  through: string; closing_lots: Lot[]; opening_sha256: string; closing_sha256: string; adjustment_id?: string;
};
export type CostMethodChangeReview = MethodChange & {
  to: CostMethod; as_of: string;
  financial_year: { from: string; to: string; source: string };
  other_lightyear_accounts?: string[];
  owner_note: string;
  /** Execute only. */
  status?: "recorded" | "not_recorded";
};
export type PositionCheckpoint = Omit<CostBasisSummary, "closing_lots"> & {
  lightyear_account?: string;
  // Absent only in previously stored checkpoints. Require a reviewed transfer
  // before moving those positions to a newly declared investment ledger.
  investment_account?: number;
  investment_dimension_id?: number | null;
};

// Keep same-ISIN FIFO acquisition order. The order of different securities
// in a reconciliation file is immaterial.
export function lotsDigest(lots: readonly Lot[]): string {
  const positions = new Map<string, Lot[]>();
  for (const entry of lots) positions.set(entry.isin, [...(positions.get(entry.isin) ?? []), entry]);
  return holdingsDigest(positions);
}
function holdingsDigest(positions: Map<string, Lot[]>): string {
  const rows = [...positions.keys()].sort().flatMap(isin => positions.get(isin)!.map(lot =>
    [isin, lot.reference, lot.acquired_on, lot.quantity, lot.carrying_cents]));
  return createHash("sha256").update(JSON.stringify(rows)).digest("hex");
}
export class CostBasisError extends Error {}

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
function checked(cents: number): number {
  if (!Number.isSafeInteger(cents) || cents < 0 || cents > 1_000_000_000_000_000 ||
      moneyToSafeCents(cents / 100) !== cents) throw new CostBasisError("Check the carrying amount in EUR cents.");
  return cents;
}
const nonTrades = new Set(["Deposit", "Withdrawal", "Distribution", "Dividend", "Reward", "Interest", "Conversion"]);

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

/** A fresh per-plan ledger. Only completed projections may export their remaining lots. */
export class CostBasisLedger {
  private readonly positions = new Map<string, Lot[]>();
  private readonly quantities = new Map<string, string>();
  private readonly source: Source;
  private readonly through: string;
  private readonly openingHash: string;
  private readonly adjustment?: string;
  readonly evidence = new Map<string, OrderCostBasis>();

  constructor(options: CostBasisInput, period: { from: string; to: string } | null,
    rows: AccountStatementRow[], skip: ReadonlySet<string>) {
    const parsed = costBasisSchema.safeParse(options);
    if (!parsed.success) throw new CostBasisError("Confirm the method, full statement, reconciliation and exact opening lots.");
    const { method, as_of, reconciliation_id, lots } = parsed.data;
    if (!period || !isStrictDate(period.from) || !isStrictDate(period.to) || period.from > period.to || !isStrictDate(as_of) ||
        Date.parse(period.from) - Date.parse(as_of) !== 86_400_000 || !rows.length) {
      throw new CostBasisError("Use a dated original export and a reconciled opening as of the preceding day.");
    }
    this.source = { method, as_of, reconciliation_id };
    this.through = period.to;
    const refs = new Set<string>();
    const lastDate = new Map<string, string>();
    for (const opening of lots) {
      if (!isStrictDate(opening.acquired_on) || opening.acquired_on > as_of || refs.has(opening.reference) ||
          (method === "fifo" && (opening.reference.startsWith("AVG-") || opening.acquired_on < (lastDate.get(opening.isin) ?? "")))) {
        throw new CostBasisError("Supply unique opening lot references and actual acquisition order through the reconciliation date.");
      }
      lastDate.set(opening.isin, opening.acquired_on);
      refs.add(opening.reference);
      this.add({ ...opening, quantity: decimal(units(opening.quantity)) });
    }
    this.openingHash = holdingsDigest(this.positions);
    this.adjustment = parsed.data.adjustment_id;
    const seconds = new Set<string>();
    for (const row of rows) {
      const day = parseLightyearDate(row.date);
      if (lightyearTimestampSeconds(row.date) === null || row.date.trim() !== row.date || day < period.from || day > period.to) {
        throw new CostBasisError("Check all timestamps against the original statement's date range.");
      }
      if (nonTrades.has(row.type)) continue;
      if (row.type !== "Buy" && row.type !== "Sell") throw new CostBasisError("Reconcile unrecognised statement events before calculating carrying amounts.");
      if (KNOWN_CASH_EQUIVALENT_TICKERS.has(row.ticker) && skip.has(row.ticker)) continue;
      const key = row.isin + "/" + row.date;
      if (skip.has(row.ticker) || KNOWN_CASH_EQUIVALENT_TICKERS.has(row.ticker) ||
          refs.has(row.reference) || !validStatementOrder(row)) {
        throw new CostBasisError("Check order identity, price, quantity and fees on statement row " + (row.row_index + 2) + ". Include every security trade exactly once.");
      }
      if (seconds.has(key)) throw new CostBasisError("Two orders in one security have the same second, so Lightyear does not show which came first. The owner books them by hand in their order and names them in own_entries. Start the next period after that day, with cost_basis lots that include them.");
      seconds.add(key);
      refs.add(row.reference);
      const quantity = decimal(units(row.quantity_text ?? String(row.quantity)));
      if (Number(quantity) !== row.quantity) throw new CostBasisError("Check the order's original share quantity.");
      this.quantities.set(row.reference, quantity);
    }
  }

  private add(entry: Lot): void {
    const position = this.positions.get(entry.isin) ?? [];
    if (this.source.method === "weighted_average") {
      const current = position[0];
      entry.reference = "AVG-" + entry.isin;
      if (current) {
        entry.acquired_on = current.acquired_on < entry.acquired_on ? current.acquired_on : entry.acquired_on;
        entry.quantity = decimal(units(current.quantity) + units(entry.quantity));
        entry.carrying_cents = checked(current.carrying_cents + entry.carrying_cents);
      }
      position.length = 0;
    }
    position.push(entry);
    this.positions.set(entry.isin, position);
  }

  /** For buys use the investment debit, including precisely the approved fee treatment. */
  book(trade: InvestmentTrade, investmentDebit?: number): OrderCostBasis {
    const { isin, reference } = trade;
    const quantity = this.quantities.get(reference);
    if (!quantity || this.evidence.has(reference)) throw new CostBasisError("A statement order is missing or repeated.");
    const allocations: Allocation[] = [];
    let carrying_cents = 0;
    if (trade.type === "Buy") {
      const cents = investmentDebit === undefined ? null : moneyToSafeCents(investmentDebit);
      if (!cents || cents / 100 !== investmentDebit) throw new CostBasisError("Check the investment debit before adding this purchase.");
      carrying_cents = checked(cents);
      this.add({ isin, reference, quantity, acquired_on: trade.date, carrying_cents });
    } else {
      let remaining = units(quantity);
      const position = this.positions.get(isin);
      while (remaining > 0n) {
        const first = position?.[0];
        if (!first) throw new CostBasisError("Insufficient reconciled " + isin + " before sale " + reference + ". Check opening positions and earlier orders.");
        const held = units(first.quantity);
        const sold = held < remaining ? held : remaining;
        // Round the pro-rata carrying cents once per lot. Its final sale takes the entire residual.
        const cost = Number((BigInt(first.carrying_cents) * sold + held / 2n) / held);
        allocations.push({ reference: first.reference, quantity: decimal(sold), carrying_cents: cost });
        carrying_cents = checked(carrying_cents + cost);
        if (held === sold) position!.shift();
        else {
          first.quantity = decimal(held - sold);
          first.carrying_cents -= cost;
        }
        remaining -= sold;
      }
    }
    const evidence = { ...this.source, quantity, carrying_cents, allocations };
    this.evidence.set(reference, evidence);
    return evidence;
  }

  finish(): CostBasisSummary {
    if (this.evidence.size !== this.quantities.size) throw new CostBasisError("Reconcile skipped or previously booked trades before using the projected closing lots.");
    const closing_lots = [...this.positions.values()].flat();
    if (closing_lots.length > 2000) throw new CostBasisError("Too many closing lots to carry forward. Review the portfolio separately.");
    return { ...this.source, through: this.through, closing_lots, opening_sha256: this.openingHash,
      closing_sha256: holdingsDigest(this.positions), ...(this.adjustment ? { adjustment_id: this.adjustment } : {}) };
  }
}
