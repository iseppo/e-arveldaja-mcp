import type { Journal } from "../types/api.js";

/** By date, with a correction after the entry it corrects. */
export const bookingOrder = (a: Journal, b: Journal) =>
  a.effective_date.localeCompare(b.effective_date) || Number(!!a.parent_id) - Number(!!b.parent_id);

/**
 * Movements without those a `parent_id` entry reversed, and without the reversals.
 * Rows come in `bookingOrder`. A reversal whose parent is not among them stays.
 */
export function withoutReversals<T extends { j: Journal; account: number; cents: number }>(rows: readonly T[]): T[] {
  const originals = new Map<number, T[]>();
  const cancelled = new Set<T>();
  for (const row of rows) {
    const { id, parent_id, operation_type } = row.j;
    const source = parent_id == null ? undefined : originals.get(parent_id)?.find(r =>
      r.account === row.account && r.cents === -row.cents && !cancelled.has(r));
    if (source) cancelled.add(source).add(row);
    else if (id != null && operation_type !== "INITIAL") {
      if (!originals.has(id)) originals.set(id, []);
      originals.get(id)!.push(row);
    }
  }
  return rows.filter(r => !cancelled.has(r));
}
