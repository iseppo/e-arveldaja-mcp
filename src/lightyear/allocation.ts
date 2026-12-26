import { accountCents, possibleAmount, type BookedGroup, type Coverage } from "./coverage.js";
import type { CostMethod } from "./cost-basis.js";
import { isPosting } from "./journal-evidence.js";

type Member<T> = { row: T; key: string; cash?: number; security?: string; debit?: number };
type Books = Pick<Coverage, "groups" | "of"> & Partial<Pick<Coverage, "movements">>;
export type Investment<T = never> = {
  investment_account: number; investment_dimension_id?: number;
  opening?: { method: CostMethod };
  counterparts?: [number, (number | null)?][];
  principalOf?(row: T): number | undefined;
};
export type Failed = ReadonlyMap<BookedGroup, string>;
const euros = (cents: number) => (cents / 100).toFixed(2);
export const correct = 'Correct the entry with the owner and preview again, or confirm a new start line after these movements (book_lightyear_fx_revaluation, mode "opening").';
export const reconcile = "Restore any missing entries, or confirm reconciled lots after these orders with cost_basis.";

// Only investment postings link orders. A common expensed fee does not.
function principals(group: BookedGroup, orders: Set<string>, coverage: Books, target: Investment): BookedGroup[] {
  const journals = group.journals.filter(j => j.postings?.some(p => isPosting(p, target.investment_account, target.investment_dimension_id) && p.amount));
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
export function allocate<T, R>(coverage: Books, rows: Member<T>[], account: Investment<T> | "broker", prior: Failed | undefined,
  walk: (amount: (row: T, calculated?: number, average?: boolean) => number | string, groupOf: ReadonlyMap<string, BookedGroup>, emptied: () => void) => R) {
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
    const remedy = group.changed?.length ? `Lost or changed entries ${group.changed.join(", ")}. Restore the entries, book what is missing and assign it with own_entries, or confirm a new start.`
      : !broker ? reconcile : !group.broker_cents && group.keys.some(key => coverage.movements?.get(key)?.kind === "income")
        ? "For accrued income, post the receipt (debit broker, credit receivable) with Lightyear in the title and name both entries with own_entries." : correct;
    if (!failed.has(group)) failed.set(group, `Entry ${group.ids.join(" and ")} ${detail} ${remedy}`);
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
    let posted = group.broker_cents, cash = 0, proportional = false;
    if (broker) {
      const usd = new Set(items.map(item => item.key));
      const amounts = [...items.map(item => item.cash), ...group.keys.filter(key => !usd.has(key)).map(key => coverage.movements?.get(key)?.eur)];
      if (amounts.includes(undefined)) { fail(group, "has a movement with unknown EUR cash."); continue; }
      cash = amounts.reduce<number>((sum, cents) => sum + cents!, 0);
    } else {
      const pure = group.journals.every(j => j.postings?.every(p => p.is_deleted || isPosting(p, account.investment_account, account.investment_dimension_id) ||
        !account.counterparts || account.counterparts.some(([id, dimension]) => isPosting(p, id, dimension))));
      let lines: number[][];
      try { lines = group.journals.map(journal => accountCents(journal, account.investment_account, account.investment_dimension_id)); }
      catch { fail(group, "has no verifiable investment amount."); continue; }
      const values = lines.map(amounts => amounts.reduce((sum, amount) => sum + amount, 0));
      posted = values.reduce((sum, value) => sum + value, 0);
      const portions = items.length > 1 && values.length > 1 ? group.journals.map((journal, i) => ({ value: values[i]!,
        owners: items.filter(item => { const state = coverage.of(item.key); return state.state === "booked" && state.ids.includes(journal.id!); }) })) : [];
      if (group.monthly && portions.length && portions.filter(p => p.owners.length > 1).length === 1) {
        // The monthly principal already includes each calculated debit. Apply a separate correction to its owner.
        for (const { owners, value } of portions) if (owners.length === 1) {
          const { row, debit } = owners[0]!;
          if (debit === undefined) fail(group, "has no purchase price to correct.");
          else fixed.set(row, (fixed.get(row) ?? debit) + value);
        }
      } else if (portions.some(part => part.owners.length !== items.length)) {
        // Keep each order's own principal. Shared entries can only add the fees they explain.
        const charged = new Set<T>();
        for (const { owners, value } of portions) if (owners.length === 1) {
          const row = owners[0]!.row;
          fixed.set(row, (fixed.get(row) ?? 0) + value);
        }
        for (const { owners, value } of portions) if (owners.length > 1) {
          let sum = 0;
          for (const { row, debit } of owners) {
            const principal = account.principalOf?.(row);
            if (!pure || !fixed.has(row) || charged.has(row) || debit === undefined || principal === undefined) {
              fail(group, "has shared investment amounts without a clear principal and fee for each purchase.");
              break;
            }
            charged.add(row);
            fixed.set(row, fixed.get(row)! + debit - principal);
            sum += debit - principal;
          }
          if (sum !== value) fail(group, `adds ${euros(value)} EUR in shared fees, but the statement shows ${euros(sum)} EUR.`);
        }
      } else {
        const same = items.every(item => item.security === first!.security);
        const buys = items.filter(item => item.debit !== undefined);
        if (group.by === "owner" && (!same || account.opening?.method === "fifo") && buys.length > 1 && lines.some(row => row.length > 1)) {
          // With one tolerance a matching exists in sorted order. Any ambiguity permits an adjacent swap.
          const amounts = lines.flat().filter(c => c > 0).sort((a, b) => a - b);
          buys.sort((a, b) => a.debit! - b.debit!);
          const fits = (i: number, j: number) => possibleAmount(amounts[i]!, buys[j]!.debit!);
          if (amounts.length !== buys.length || buys.some((_, i) => !fits(i, i) || i > 0 && fits(i, i - 1) && fits(i - 1, i)))
            fail(group, "has separate investment lines that cannot be matched to the individual purchases.");
          else buys.forEach(({ row }, i) => fixed.set(row, amounts[i]!));
        } else proportional = same && pure;
      }
    }
    if (first && items.length === 1 && (proportional || (broker && !group.monthly && !group.changed && group.keys.length === 1 &&
      (posted || coverage.movements?.get(first.key)?.kind !== "income")))) fixed.set(first.row, posted - cash);
    else if (proportional && first?.debit !== undefined) split(group, items, posted, items.map(item => item.debit));
    totals.set(group, { posted, cash, proportional });
  }
  const entries = new Map(rows.map(member => [member.row, groupOf.get(member.key)]));
  for (;;) {
    const before = failed.size, known = new Map<T, number>(), sums = new Map<BookedGroup, number>();
    const last = new Map<BookedGroup, T>(), firstPool = new Map<BookedGroup, number>();
    let pool = 0;
    const result = walk((row, calculated, average) => {
      const group = entries.get(row);
      if (!group) return "No journal amount could be verified. " + (broker ? correct : reconcile);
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
