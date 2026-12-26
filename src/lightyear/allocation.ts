import type { BookedGroup, Coverage } from "./coverage.js";

type Member<T> = { row: T; key: string; cash?: number };
type Books = Pick<Coverage, "groups" | "of"> & Partial<Pick<Coverage, "movements">>;
export type Failed = ReadonlyMap<BookedGroup, string>;
const euros = (cents: number) => (cents / 100).toFixed(2);
export const correct = 'Correct the entry with the owner and preview again, or confirm a new start line after these movements (book_lightyear_fx_revaluation, mode "opening").';
export const reconcile = "Restore any missing entries, or confirm reconciled lots after these orders with cost_basis.";

/** Allocate a complete journal on one account. The broker account includes plain EUR as well as USD.
 * The walks supply values which depend on prior holdings. A failed check invalidates the entire group,
 * including the members already passed, so repeat the walk with those groups held from the start. */
export function allocate<T, R>(coverage: Books, rows: Member<T>[],
  walk: (amount: (row: T, calculated?: number, average?: boolean) => number | string, groupOf: ReadonlyMap<string, BookedGroup>, emptied: () => void) => R) {
  const failed = new Map<BookedGroup, string>(), groups = coverage.groups;
  const groupOf = new Map(groups.flatMap(group => group.keys.map(key => [key, group] as const)));
  const members = new Map<BookedGroup, Member<T>[]>(), fixed = new Map<T, number>();
  for (const row of rows) {
    const group = groupOf.get(row.key);
    if (group) {
      if (!members.has(group)) members.set(group, []);
      members.get(group)!.push(row);
    }
  }
  const totals = new Map<BookedGroup, { posted: number; cash: number }>();
  const fail = (group: BookedGroup, detail: string) => {
    const remedy = group.changed?.length ? `Lost or changed entries ${group.changed.join(", ")}. Restore the entries, book what is missing and assign it with own_entries, or confirm a new start.`
      : group.by === "owner" && group.keys.some(key => coverage.movements?.get(key)?.kind === "trade")
        ? "Check the payment. Book any missing payment with Lightyear in the title and name both entries with own_entries, including any movement that funded the trade. Or confirm a new start line."
      : !group.broker_cents && group.keys.some(key => coverage.movements?.get(key)?.kind === "income")
        ? "For accrued income, post the receipt (debit broker, credit receivable) with Lightyear in the title and name both entries with own_entries." : correct;
    if (!failed.has(group)) failed.set(group, `Entry ${group.ids.join(" and ")} ${detail} ${remedy}`);
  };
  // Reconcile in walk order. An earlier adjustment can change the next month's average.
  for (const group of new Set([...members.keys(), ...groups])) {
    const items = members.get(group) ?? [], first = items[0];
    if (group.incomplete) { failed.set(group, group.incomplete); continue; }
    const posted = group.broker_cents, usd = new Set(items.map(item => item.key));
    const amounts = [...items.map(item => item.cash), ...group.keys.filter(key => !usd.has(key)).map(key => coverage.movements?.get(key)?.eur)];
    if (amounts.includes(undefined)) { fail(group, "has a movement with unknown EUR cash."); continue; }
    const cash = amounts.reduce<number>((sum, cents) => sum + cents!, 0);
    const kind = first && coverage.movements?.get(first.key)?.kind;
    if (first && items.length === 1 && !group.monthly && !group.changed && group.keys.length === 1 && (posted || kind !== "income") &&
      (group.by === "tool" || kind !== "trade")) fixed.set(first.row, posted - cash);
    totals.set(group, { posted, cash });
  }
  const entries = new Map(rows.map(member => [member.row, groupOf.get(member.key)]));
  for (;;) {
    const before = failed.size, known = new Map<T, number>(), sums = new Map<BookedGroup, number>();
    const last = new Map<BookedGroup, T>(), firstPool = new Map<BookedGroup, number>();
    let pool = 0;
    const result = walk((row, calculated, average) => {
      const group = entries.get(row);
      if (!group) return "No journal amount could be verified. " + correct;
      if (failed.has(group)) return failed.get(group)!;
      const used = sums.get(group) ?? totals.get(group)!.cash;
      if (!firstPool.has(group)) firstPool.set(group, pool);
      if (average && firstPool.get(group) === pool) last.set(group, row);
      const cents = fixed.get(row) ?? calculated;
      if (cents === undefined) { fail(group, "has a movement whose EUR value is unknown."); return failed.get(group)!; }
      known.set(row, cents);
      sums.set(group, used + cents);
      return cents;
    }, groupOf, () => { pool++; });
    let retry = false;
    for (const [group, { posted, cash }] of totals) {
      if (failed.has(group)) continue;
      const items = members.get(group) ?? [], total = sums.get(group) ?? cash;
      if (items.some(item => !known.has(item.row))) fail(group, "cannot be allocated until every movement has a value.");
      else if (total !== posted && group.by === "tool" && last.has(group) && !fixed.has(last.get(group)!)) {
        // A fresh USD inflow after zero keeps its own price. Carry the difference at the earlier relief.
        const row = last.get(group)!;
        fixed.set(row, known.get(row)! + posted - total);
        retry = true;
        break;
      } else if (total !== posted) fail(group, `moves ${euros(posted)} EUR on the Lightyear account, but its movements come to ${euros(total)} EUR (difference ${euros(posted - total)} EUR).`);
    }
    if (!retry && failed.size === before) return { result, failed };
  }
}
