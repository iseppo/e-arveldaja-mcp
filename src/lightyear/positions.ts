import { wrapUntrustedOcr } from "../mcp-json.js";
import type { LotsFact } from "./account-facts.js";
import { decimal, units, validStatementOrder, type OrderCostBasis } from "./cost-basis.js";
import { accountCents, type BookedGroup, type Coverage } from "./coverage.js";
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
}

/** Do two openings hold the same? The names of the lots are not compared: a file and Lightyear itself named the orders differently before. */
export const samePositions = (a: readonly Lot[], b: readonly Lot[], method: Opening["method"]) => {
  const text = (lots: readonly Lot[]) => { const held = new Map<string, string[]>(); for (const lot of lots) held.set(lot.isin, [...held.get(lot.isin) ?? [], JSON.stringify([decimal(units(lot.quantity)), lot.carrying_cents, method === "fifo" ? lot.acquired_on : ""])]); return JSON.stringify([...held].sort(([x], [y]) => x < y ? -1 : 1)); };
  return text(a) === text(b);
};

const quantityOf = (row: AccountStatementRow) => row.quantity_text ?? String(row.quantity), name = (reference: string) => wrapUntrustedOcr("LY:" + reference) ?? "", euros = (cents: number) => (cents / 100).toFixed(2);

export function replayPositions(input: {
  opening?: Opening;
  since?: string;
  /** Every order of the list, with the row it comes from. Cash funds have no positions. */
  orders: ReadonlyArray<{ trade: InvestmentTrade; row: AccountStatementRow }>;
  /** EUR cents that a purchase adds to the investment account. Undefined when they are not known. */
  debitOf(trade: InvestmentTrade): number | undefined;
  coverage: Pick<Coverage, "of" | "groups">;
  planned: ReadonlySet<string>;
  /** Why an order cannot be booked, whatever is before it. */
  held: ReadonlyMap<string, string>;
  investment_account: number;
  /** The last day to look at. */
  through: string;
}): Positions {
  const { opening, coverage } = input, as_of = opening?.as_of ?? input.since!, method = opening?.method;
  // A broker report supplies the cost, but an unresolved earlier order still holds a sale.
  const source = opening && { method: opening.method, as_of, reconciliation_id: opening.reconciliation_id };
  const positions = new Map<string, Lot[]>(), blocked = new Map<string, string>(), costs = new Map<string, Cost>(), notes: string[] = [];
  const add = (lot: Lot) => {
    const held = positions.get(lot.isin) ?? [], [current] = held;
    if (method === "weighted_average") held.splice(0, held.length, { ...lot, quantity: decimal(units(lot.quantity)), reference: `AVG-${lot.isin}`, ...(current ? { acquired_on: current.acquired_on < lot.acquired_on ? current.acquired_on : lot.acquired_on, quantity: decimal(units(current.quantity) + units(lot.quantity)), carrying_cents: current.carrying_cents + lot.carrying_cents } : {}) });
    else held.push({ ...lot, quantity: decimal(units(lot.quantity)) });
    positions.set(lot.isin, held);
  };
  const relieve = (isin: string, quantity: string): OrderCostBasis | string => {
    const held = positions.get(isin) ?? [], allocations: OrderCostBasis["allocations"] = [];
    let remaining = units(quantity), carrying_cents = 0;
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

  const orders = input.orders.filter(({ trade }) => {
    if (trade.date > input.through) return false;
    const state = coverage.of(trade.reference);
    return trade.date > as_of || state.state === "disputed" || (state.state === "open" && trade.date > (input.since ?? as_of));
  }).sort((a, b) => a.trade.date.localeCompare(b.trade.date) || a.trade.datetime.localeCompare(b.trade.datetime) || (a.trade.reference < b.trade.reference ? -1 : 1));
  const seconds = new Map<string, number>();
  for (const { trade } of orders) { const key = trade.isin + trade.datetime; seconds.set(key, (seconds.get(key) ?? 0) + 1); }
  const groupOf = new Map(coverage.groups.flatMap(group => group.keys.map(key => [key, group] as const)));
  const tradesOf = (group: BookedGroup) => orders.filter(({ trade }) => groupOf.get(trade.reference) === group), taken = new Map<BookedGroup, number>();
  /** What the entry moves on the investment account for this order, or undefined when only the calculated value is known. */
  const ledgerOf = (group: BookedGroup, reference: string, calculated: number | undefined): number | undefined => {
    let total: number;
    try { total = group.journals.reduce((sum, journal) => sum + accountCents(journal, input.investment_account), 0); } catch { return undefined; }
    const members = tradesOf(group);
    if (members.length === 1) return group.by === "tool" || total !== 0 ? total : undefined;
    return group.by === "tool" && members.at(-1)!.trade.reference === reference ? total - (taken.get(group) ?? 0) : calculated;
  };
  const changed: number[] = [];

  for (const { trade, row } of orders) {
    const { isin, reference } = trade, state = coverage.of(reference), group = groupOf.get(reference), isBuy = trade.type === "Buy";
    const block = (message: string) => { if (!blocked.has(isin)) blocked.set(isin, `${name(reference)} (${trade.type}, ${trade.date}) is not settled, so the cost of later sales of this security is not known: ${message}`); };
    const stop = (message: string) => { costs.set(reference, { ok: false, message }); block(message); };
    const before = blocked.get(isin), isOdd = !validStatementOrder(row) || Number(quantityOf(row)) !== row.quantity;
    if (state.state === "booked") {
      if (!source) continue;
      if (isOdd) { block("Check its quantity, price and fee against the original statement."); continue; }
      const own = isBuy ? input.debitOf(trade) : undefined;
      if (isBuy) {
        const cents = (group && ledgerOf(group, reference, own)) ?? own;
        if (cents === undefined || cents <= 0) { block("Its cost is not known."); continue; }
        if (group) taken.set(group, (taken.get(group) ?? 0) + cents);
        add({ isin, reference, acquired_on: trade.date, quantity: quantityOf(row), carrying_cents: cents });
      } else if (before === undefined) {
        const relief = relieve(isin, quantityOf(row));
        if (typeof relief === "string") { block(relief); continue; }
        const ledger = (group && ledgerOf(group, reference, -relief.carrying_cents)) ?? -relief.carrying_cents, difference = -ledger - relief.carrying_cents, next = positions.get(isin)?.[0];
        if (group) taken.set(group, (taken.get(group) ?? 0) + ledger);
        if (difference === 0) continue;
        changed.push(...group!.ids);
        if (next && next.carrying_cents >= difference) next.carrying_cents -= difference;
        else notes.push(`Entry ${group!.ids.join(" and ")} takes ${euros(-ledger)} EUR from the investment account, but the sold ${isin} cost ${euros(relief.carrying_cents)} EUR, and no position is left for the difference. Show the owner.`);
      }
      continue;
    }
    if (state.state === "none") continue;
    if (trade.date <= as_of && state.state === "open") { stop(`The order predates the confirmed positions of ${as_of}. Confirm the opening again with reconciled lots.`); continue; }
    const held = input.held.get(reference) ?? (state.state === "disputed" ? state.message : undefined);
    if (held !== undefined) { stop(held); continue; }
    if (!input.planned.has(reference)) { block("It is not booked."); continue; }
    if (!source) {
      if (!isBuy && before) stop(before);
      continue;
    }
    if (isOdd) { stop(`Check order identity, price, quantity and fees on statement row ${(row.file_row ?? row.row_index) + 2}.`); continue; }
    if (seconds.get(isin + trade.datetime)! > 1) { stop("Two orders in one security have the same second, so Lightyear does not show which came first. The owner books them by hand in their order and names them in own_entries."); continue; }
    if (isBuy) {
      const cents = input.debitOf(trade);
      if (!cents || cents <= 0) { stop("Check the purchase amount."); continue; }
      add({ isin, reference, acquired_on: trade.date, quantity: quantityOf(row), carrying_cents: cents });
      costs.set(reference, { ok: true, basis: { ...source, quantity: decimal(units(quantityOf(row))), carrying_cents: cents, allocations: [] } });
    } else {
      const relief = before ?? relieve(isin, quantityOf(row));
      if (typeof relief === "string") stop(relief); else costs.set(reference, { ok: true, basis: relief });
    }
  }
  if (changed.length) notes.push(`Sales in ${changed.length > 5 ? `${changed.length} entries` : `entry ${changed.join(", ")}`} were booked at another cost than all orders give now. They stay as they are, and the difference stays in the remaining positions of the security.`);
  return { of: reference => costs.get(reference), lots: [...positions.values()].flat(), ...(blocked.size ? { open: [...blocked.values()][0]! } : {}), notes };
}
