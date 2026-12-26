import { accountCents, type BookedGroup, type Coverage } from "./coverage.js";

type Member<T> = { row: T; key: string; cash?: number; security?: string; debit?: number };
type Books = Pick<Coverage, "groups" | "of"> & Partial<Pick<Coverage, "movements">>;
type Investment = { investment_account: number; investment_dimension_id?: number; counterparts?: number[] };
export type Failed = ReadonlyMap<BookedGroup, string>;
const euros = (cents: number) => (cents / 100).toFixed(2);
export const correct = 'Correct the entry with the owner and preview again, or confirm a new start line after these movements (book_lightyear_fx_revaluation, mode "opening").';
export const reconcile = "Restore any missing entries, or confirm reconciled lots after these orders with cost_basis.";

// Only investment postings can link the principal of different orders. A common fee does not.
function principals(group: BookedGroup, orders: Set<string>, coverage: Books, target: Investment): BookedGroup[] {
  const journals = group.journals.filter(j => j.postings?.some(p => !p.is_deleted && p.accounts_id === target.investment_account &&
    (p.accounts_dimensions_id ?? null) === (target.investment_dimension_id ?? null) && p.amount));
  const parts: BookedGroup[] = [];
  for (const key of group.keys) if (orders.has(key)) {
    const state = coverage.of(key), own = journals.filter(j => state.state === "booked" && state.ids.includes(j.id!));
    const keys = [key], connected = new Set(own);
    for (let i = parts.length - 1; i >= 0; i--) {
      const part = parts[i]!;
      if (!part.journals.some(j => connected.has(j))) continue;
      parts.splice(i, 1);
      keys.push(...part.keys);
      for (const journal of part.journals) connected.add(journal);
    }
    parts.push({ ...group, keys, journals: [...connected] });
  }
  return journals.length === parts.reduce((sum, part) => sum + part.journals.length, 0) ? parts :
    [{ ...group, incomplete: `Entry ${group.ids.join(" and ")} has an investment posting without a matching order. ${reconcile}` }];
}

/** Allocate a complete journal on one account. The broker account includes plain EUR as well as USD.
 * The walks supply values which depend on prior holdings. A failed check invalidates the entire group,
 * including the members already passed, so repeat the walk with those groups held from the start. */
export function allocate<T, R>(coverage: Books, rows: Member<T>[], account: Investment | "broker", prior: Failed | undefined,
  walk: (amount: (row: T, calculated?: number, average?: boolean, zero?: boolean) => number | string, groupOf: ReadonlyMap<string, BookedGroup>) => R) {
  const broker = account === "broker", failed = new Map(prior);
  let orders: Set<string> | undefined;
  const groups = broker ? coverage.groups : coverage.groups.flatMap(group => group.ids.length < 2 || group.incomplete || failed.has(group)
    ? group : principals(group, orders ??= new Set(rows.map(row => row.key)), coverage, account));
  const groupOf = new Map(groups.flatMap(group => group.keys.map(key => [key, group] as const)));
  const members = new Map<BookedGroup, Member<T>[]>(), fixed = new Map<T, number>();
  for (const row of rows) {
    const group = groupOf.get(row.key);
    if (group) {
      if (!members.has(group)) members.set(group, []);
      members.get(group)!.push(row);
    }
  }
  const totals = new Map<BookedGroup, { posted: number; cash: number; proportional: boolean }>();
  const fail = (group: BookedGroup, detail: string) => {
    if (!failed.has(group)) failed.set(group, `Entry ${group.ids.join(" and ")} ${detail} ${broker ? correct : reconcile}`);
  };
  const split = (group: BookedGroup, items: Member<T>[], posted: number, weights: (number | undefined)[]) => {
    const sum = weights.reduce<number>((value, weight) => value + Math.abs(weight ?? 0), 0);
    if (!sum || weights.includes(undefined)) return fail(group, "has orders whose cost cannot be determined.");
    let remaining = Math.abs(posted);
    items.forEach(({ row }, index) => {
      const share = Number((BigInt(Math.abs(posted)) * BigInt(Math.abs(weights[index]!)) + BigInt(sum) / 2n) / BigInt(sum));
      const cents = index === items.length - 1 ? remaining : Math.min(remaining, share);
      fixed.set(row, posted < 0 ? -cents : cents);
      remaining -= cents;
    });
  };
  // Reconcile in walk order. An earlier adjustment can change the next month's average.
  for (const group of new Set([...members.keys(), ...groups])) {
    const items = members.get(group) ?? [], first = items[0];
    if (!broker && !first) continue;
    if (group.incomplete) { failed.set(group, group.incomplete); continue; }
    let posted = group.broker_cents, cash = 0;
    if (broker) {
      const usd = new Set(items.map(item => item.key));
      const amounts = [...items.map(item => item.cash), ...group.keys.filter(key => !usd.has(key)).map(key => coverage.movements?.get(key)?.eur)];
      if (amounts.includes(undefined)) { fail(group, "has a movement with unknown EUR cash."); continue; }
      cash = amounts.reduce<number>((sum, cents) => sum + cents!, 0);
    } else {
      try { posted = group.journals.reduce((sum, journal) => sum + accountCents(journal, account.investment_account, account.investment_dimension_id), 0); }
      catch { fail(group, "has no verifiable investment amount."); continue; }
    }
    const proportional = !broker && !!first && items.every(item => item.security === first.security) &&
      group.journals.every(j => j.postings?.every(p => p.is_deleted || p.accounts_id === account.investment_account || !account.counterparts || account.counterparts.includes(p.accounts_id)));
    if (first && items.length === 1 && (proportional || (broker && !group.monthly && group.keys.length === 1))) fixed.set(first.row, posted - cash);
    else if (proportional && first?.debit !== undefined) split(group, items, posted, items.map(item => item.debit));
    totals.set(group, { posted, cash, proportional });
  }
  const entries = new Map(rows.map(member => [member.row, groupOf.get(member.key)]));
  for (;;) {
    const before = failed.size, known = new Map<T, number>(), sums = new Map<BookedGroup, number>();
    const last = new Map<BookedGroup, T>(), empty = new Set<BookedGroup>();
    const result = walk((row, calculated, average, zero) => {
      const group = entries.get(row);
      if (!group) return "No journal amount could be verified. " + (broker ? correct : reconcile);
      if (failed.has(group)) return failed.get(group)!;
      const used = sums.get(group) ?? totals.get(group)!.cash;
      if (average && !empty.has(group)) last.set(group, row);
      if (zero) empty.add(group);
      const cents = fixed.get(row) ?? calculated;
      if (cents === undefined) { fail(group, "has a movement whose EUR value is unknown."); return failed.get(group)!; }
      known.set(row, cents);
      sums.set(group, used + cents);
      return cents;
    }, groupOf);
    let retry = false;
    for (const [group, { posted, cash, proportional }] of totals) {
      if (failed.has(group)) continue;
      const items = members.get(group) ?? [], total = sums.get(group) ?? cash;
      if (items.some(item => !known.has(item.row))) fail(group, "cannot be allocated until every movement has a value.");
      else if (total !== posted && broker && group.by === "tool" && last.has(group) && !fixed.has(last.get(group)!)) {
        // A fresh USD inflow after zero keeps its own price. Carry the difference at the earlier relief.
        const row = last.get(group)!;
        fixed.set(row, known.get(row)! + posted - total);
        retry = true;
        break;
      } else if (total !== posted && proportional && !fixed.has(items[0]!.row)) {
        split(group, items, posted, items.map(item => known.get(item.row)));
        retry = true;
      } else if (total !== posted) fail(group, `moves ${euros(posted)} EUR on the ${broker ? "Lightyear" : "investment"} account, but its movements come to ${euros(total)} EUR (difference ${euros(posted - total)} EUR).`);
    }
    if (!retry && failed.size === before) return { result, failed };
  }
}
