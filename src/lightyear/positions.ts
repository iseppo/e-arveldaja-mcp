import { wrapUntrustedOcr } from "../mcp-json.js";
import { evidenceDigest, type LotsFact } from "./account-facts.js";
import { decimal, units, validStatementOrder, type OrderCostBasis } from "./cost-basis.js";
import { investmentAmounts, type Coverage } from "./coverage.js";
import { reconcile, type Failed } from "./allocation.js";
import type { AccountStatementRow } from "./csv.js";
import type { InvestmentTrade } from "./trade-extraction.js";

/**
 * What each security has cost, worked out from the confirmed opening positions over every later order. What the books hold keeps the
 * amount of its journal: a purchase its debit on the investment account, a sale its credit. So the positions always add up to that
 * account, and a late order changes nothing that is booked. Its difference stays in the remaining positions of the security.
 */
type Lot = LotsFact["lots"][number];
export type Opening = Pick<LotsFact, "as_of" | "method" | "reconciliation_id" | "lots">;
export type Cost = { ok: true; basis: OrderCostBasis } | { ok: false; message: string };
export interface Positions {
  /** The cost of an order that this run books, or why it has none. */
  of(reference: string): Cost | undefined;
  /** The positions at the end, oldest first per security, and why some are not known. */
  lots: Lot[];
  open?: string;
  notes: string[];
  /** EUR cents between what booked sales took and what their shares cost here. */
  gap: number;
  /** Securities with a booked sale whose cost could not be compared. */
  unproven: ReadonlySet<string>;
}

/** Do two openings hold the same? The names of the lots are not compared: a file and Lightyear itself named the orders differently before. */
export function positionsDigest(lots: readonly Lot[], method: Opening["method"]): string {
  const held = new Map<string, [string, number, string][]>();
  for (const lot of lots) {
    const entries = held.get(lot.isin) ?? [];
    entries.push([decimal(units(lot.quantity)), lot.carrying_cents, method === "fifo" ? lot.acquired_on : ""]);
    held.set(lot.isin, entries);
  }
  return evidenceDigest([method, [...held].sort(([x], [y]) => x < y ? -1 : 1)]);
}

export const samePositions = (a: readonly Lot[], b: readonly Lot[], method: Opening["method"]) =>
  positionsDigest(a, method) === positionsDigest(b, method);

const quantityOf = (row: AccountStatementRow) => row.quantity_text ?? String(row.quantity), name = (reference: string) => wrapUntrustedOcr("LY:" + reference) ?? "", euros = (cents: number) => (cents / 100).toFixed(2);

interface PositionInput {
  investment_account: number; investment_dimension_id?: number; feeAccount?: number; fxAccount?: number;
  failed?: Failed;
  opening?: Opening;
  since?: string;
  /** Every order of the list, with the row it comes from. Cash funds have no positions. */
  orders: ReadonlyArray<{ trade: InvestmentTrade; row: AccountStatementRow }>;
  /** EUR cents that a purchase adds to the investment account. Undefined when they are not known. */
  debitOf(trade: InvestmentTrade): number | undefined;
  /** EUR cents of a purchase's exchange fee that another entry adds to the investment account, or why they are not known. */
  exchangeFeeOf?(trade: InvestmentTrade): number | string;
  coverage: Pick<Coverage, "of" | "groups"> & Partial<Pick<Coverage, "ledger" | "unsettled" | "monthlyOf">>;
  planned: ReadonlySet<string>;
  /** Why an order cannot be booked, whatever is before it. */
  held: ReadonlyMap<string, string>;
  /** Closing positions are reported at this day, but allocation uses the whole history. */
  through: string;
}

export function replayPositions(input: PositionInput): Positions {
  const orders = [...input.orders].sort((a, b) => a.trade.date.localeCompare(b.trade.date) || a.trade.datetime.localeCompare(b.trade.datetime) || a.trade.reference.localeCompare(b.trade.reference));
  const { opening, coverage } = input, as_of = opening?.as_of ?? input.since!, method = opening?.method;
  const { amount, hold, verify } = investmentAmounts(input.coverage, orders, input, as_of, input.failed);
  // A broker report supplies the cost, but an unresolved earlier order still holds a sale.
  const source = opening && { method: opening.method, as_of, reconciliation_id: opening.reconciliation_id };
  const positions = new Map<string, Lot[]>(), blocked = new Map<string, string>(), costs = new Map<string, Cost>(), notes: string[] = [];
  const acquired = new Map<string, string>(), seconds = new Map<string, number>();
  for (const { trade } of orders) { const key = trade.isin + trade.datetime; seconds.set(key, (seconds.get(key) ?? 0) + 1); }
  const tied = (held: Lot[], sold?: bigint) => {
    if (method !== "fifo") return;
    for (let i = 0; i < held.length && (sold === undefined || sold > 0n);) {
      const first = held[i++]!, second = acquired.get(first.reference);
      let total = units(first.quantity), unequal = false;
      while (second && i < held.length && acquired.get(held[i]!.reference) === second) {
        const next = held[i++]!;
        // Even at equal unit prices a fractional disposal rounds separately for each lot.
        unequal ||= first.carrying_cents !== next.carrying_cents || units(next.quantity) !== units(first.quantity);
        total += units(next.quantity);
      }
      if (unequal && (sold === undefined || sold < total)) return `Purchases of ${first.isin} in the same second have different costs or quantities. Confirm the lots in acquisition order with cost_basis after the purchases on ${first.acquired_on} and before the sale. For a sale that day, book it by hand and confirm the closing lots.`;
      if (sold !== undefined) sold -= total;
    }
  };
  const add = (lot: Lot) => {
    const held = positions.get(lot.isin) ?? [], [current] = held;
    if (method === "weighted_average") held.splice(0, held.length, { ...lot, quantity: decimal(units(lot.quantity)), reference: `AVG-${lot.isin}`, ...(current ? { acquired_on: current.acquired_on < lot.acquired_on ? current.acquired_on : lot.acquired_on, quantity: decimal(units(current.quantity) + units(lot.quantity)), carrying_cents: current.carrying_cents + lot.carrying_cents } : {}) });
    else held.push({ ...lot, quantity: decimal(units(lot.quantity)) });
    positions.set(lot.isin, held);
  };
  const relieve = (isin: string, quantity: string): OrderCostBasis | string => {
    const held = positions.get(isin) ?? [], allocations: OrderCostBasis["allocations"] = [];
    let remaining = units(quantity), carrying_cents = 0;
    const ambiguity = tied(held, remaining);
    if (ambiguity) return ambiguity;
    if (held.reduce((sum, lot) => sum + units(lot.quantity), 0n) < remaining) return `Insufficient reconciled ${isin}. Check opening positions and earlier orders.`;
    while (remaining > 0n) {
      const first = held[0]!, has = units(first.quantity), sold = has < remaining ? has : remaining;
      // Round the pro-rata cost once per lot. Its final sale takes the entire residual.
      const cost = Number((BigInt(first.carrying_cents) * sold + has / 2n) / has);
      allocations.push({ reference: first.reference, quantity: decimal(sold), carrying_cents: cost });
      carrying_cents += cost;
      if (has === sold) held.shift(); else { first.quantity = decimal(has - sold); first.carrying_cents -= cost; }
      remaining -= sold;
    }
    return { ...source!, quantity: decimal(units(quantity)), carrying_cents, allocations };
  };
  for (const lot of opening?.lots ?? []) add({ ...lot, quantity: decimal(units(lot.quantity)) });

  const changed: number[] = [];
  let gap = 0;
  const uncompared = new Map<string, string>();
  const purchases = new Set<string>(), reviewMonths = new Set<number>();
  const snapshot = () => {
    const lots = [...positions.values()].flat().map(lot => ({ ...lot }));
    const open = [...blocked.values()][0] ?? [...positions.values()].map(held => tied(held)).find(Boolean);
    return { lots, ...(open ? { open } : {}) };
  };
  let closing: ReturnType<typeof snapshot> | undefined = opening && as_of > input.through
    ? { lots: [], open: `The confirmed lots are for ${as_of}. Preview through that day or later.` } : undefined;

  for (const { trade, row } of orders) {
    if (!closing && trade.date > input.through) closing = snapshot();
    const { isin, reference } = trade, state = coverage.of(reference), isBuy = trade.type === "Buy";
    if (trade.cash_equivalent || trade.date <= (input.since ?? as_of) && state.state !== "disputed") continue;
    const block = (message: string) => { if (!blocked.has(isin)) blocked.set(isin, `${name(reference)} (${trade.type}, ${trade.date}) is not settled, so the cost of later sales of this security is not known: ${message}`); };
    const stop = (message: string) => { costs.set(reference, { ok: false, message }); block(message); };
    const before = blocked.get(isin), isOdd = !validStatementOrder(row) || Number(quantityOf(row)) !== row.quantity;
    if (state.state === "booked") {
      if (!isBuy && source && trade.date > as_of) uncompared.set(reference, isin);
      const cents = amount(trade, isBuy ? input.debitOf(trade) : undefined);
      if (typeof cents === "string") { block(cents); continue; }
      if (!isBuy && state.by === "tool" && purchases.has(isin)) {
        const journal = coverage.monthlyOf?.(reference);
        if (journal?.id) reviewMonths.add(journal.id);
      }
      if (!source || trade.date <= as_of) continue;
      if (isOdd) { block("Check its quantity, price and fee against the original statement."); continue; }
      if (isBuy) {
        const fee = input.exchangeFeeOf?.(trade) ?? 0;
        if (!cents || cents <= 0 || typeof fee === "string") { block(typeof fee === "string" ? fee : reconcile); continue; }
        acquired.set(reference, trade.datetime);
        add({ isin, reference, acquired_on: trade.date, quantity: quantityOf(row), carrying_cents: cents + fee });
      } else if (before === undefined) {
        const relief = relieve(isin, quantityOf(row));
        if (typeof relief === "string") { block(relief); continue; }
        if (cents === undefined) amount(trade, -relief.carrying_cents);
        const ledger = cents ?? -relief.carrying_cents;
        uncompared.delete(reference);
        const difference = -ledger - relief.carrying_cents, next = positions.get(isin)?.[0];
        if (difference === 0) continue;
        changed.push(...state.ids);
        gap += Math.abs(difference);
        if (next && next.carrying_cents >= difference) next.carrying_cents -= difference;
        else block(`Entry ${state.ids.join(" and ")} takes ${euros(-ledger)} EUR from the investment account, but the sold ${isin} cost ${euros(relief.carrying_cents)} EUR. ${reconcile}`);
      }
      continue;
    }
    if (state.state === "none") continue;
    const unknown = !isBuy && hold(isin);
    if (unknown) {
      if (state.state === "disputed") notes.push(unknown);
      stop(unknown);
      continue;
    }
    if (trade.date <= as_of && state.state === "open") { stop(`The order predates the confirmed positions of ${as_of}. Confirm the opening again with reconciled lots.`); continue; }
    const held = input.held.get(reference) ?? (state.state === "disputed" ? state.message : undefined);
    if (held !== undefined) { stop(held); continue; }
    if (!input.planned.has(reference)) { block("Book it first or restore the original entry."); continue; }
    if (isBuy && isin) purchases.add(isin);
    if (!source) {
      if (!isBuy && before) stop(before);
      continue;
    }
    if (isOdd) { stop(`Check order identity, price, quantity and fees on statement row ${(row.file_row ?? row.row_index) + 2}.`); continue; }
    if (seconds.get(isin + trade.datetime)! > 1) { stop("Two orders in one security have the same second. Book them by hand, identify them with own_entries and confirm the ordered lots with cost_basis after that day."); continue; }
    if (isBuy) {
      const debit = input.debitOf(trade), fee = input.exchangeFeeOf?.(trade) ?? 0;
      if (!debit || debit <= 0) { stop("Check the purchase amount."); continue; }
      // Its own entry does not have that fee. Only what the shares cost later depends on it.
      if (typeof fee === "string") { block(fee); continue; }
      const cents = debit + fee;
      add({ isin, reference, acquired_on: trade.date, quantity: quantityOf(row), carrying_cents: cents });
      costs.set(reference, { ok: true, basis: { ...source, quantity: decimal(units(quantityOf(row))), carrying_cents: cents, allocations: [] } });
    } else {
      const relief = before ?? relieve(isin, quantityOf(row));
      if (typeof relief === "string") stop(relief); else costs.set(reference, { ok: true, basis: relief });
    }
  }
  // Without opening lots, sale costs come from the gains report and cannot be replayed.
  const failed = source && verify();
  if (failed) return replayPositions({ ...input, failed });
  if (reviewMonths.size) notes.push(`A planned purchase precedes a sale of the same security in monthly ${reviewMonths.size === 1 ? "entry" : "entries"} ${[...reviewMonths].join(", ")}. Check the gains and losses on individual sales even if the total cost agrees. Existing entries stay unchanged.`);
  if (changed.length) notes.push(`Sales in ${changed.length > 5 ? `${changed.length} entries` : `entry ${changed.join(", ")}`} were booked at another cost than all orders give now. They stay as they are, and the difference stays in the remaining positions of the security.`);
  return { of: reference => costs.get(reference), ...closing ?? snapshot(), notes, gap, unproven: new Set(uncompared.values()) };
}
