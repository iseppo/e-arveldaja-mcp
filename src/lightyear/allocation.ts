import { LIGHTYEAR_USD_INCOME } from "../ledger-evidence/windows.js";
import { possibleAmount, type BookedGroup, type Coverage } from "./coverage.js";
import type { UsdStep } from "./replay.js";

type Books = Pick<Coverage, "groups" | "of"> & Partial<Pick<Coverage, "movements">>;
export type Failed = ReadonlyMap<BookedGroup, string>;
const euros = (cents: number) => (cents / 100).toFixed(2);
export const correct = 'Correct the entry with the owner and preview again, or confirm a new start line after these movements (book_lightyear_fx_revaluation, mode "opening").';
export const reconcile = "Restore any missing entries, or confirm reconciled lots after these orders with cost_basis.";

/** Gross is supplied for USD receipts, converted at the same rate as net. */
export function netReceipt(posted: number, net: number, gross?: number) {
  const difference = Math.abs(posted - net);
  return Math.sign(posted) === Math.sign(net) && (gross === undefined ? possibleAmount(posted, net)
    : difference * 10000 <= Math.abs(net) * LIGHTYEAR_USD_INCOME && (gross === net || difference < Math.abs(posted - gross)));
}

/** Allocate a complete journal on one account. The broker account includes plain EUR as well as USD.
 * The walks supply values which depend on prior holdings. A failed check invalidates the entire group,
 * including the members already passed, so repeat the walk with those groups held from the start. */
export function allocate<T extends UsdStep, R>(coverage: Books, rows: T[],
  walk: (amount: (row: T, calculated?: number, average?: boolean, prior?: string) => number | string, groupOf: ReadonlyMap<string, BookedGroup>, emptied: () => void) => R) {
  const failed = new Map<BookedGroup, string>(), groups = coverage.groups;
  const groupOf = new Map(groups.flatMap(group => group.keys.map(key => [key, group] as const)));
  const members = new Map<BookedGroup, T[]>(), fixed = new Map<T, number>();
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
      : group.by === "owner" && group.keys.some(key => coverage.movements?.get(key)?.kind === "conversion")
        ? "Check the conversion fee and exchange result. For USD sold, subtract their carrying value from the EUR received. Book the missing part with Lightyear in the title and name it with own_entries. Or confirm a new start line."
      : group.by === "owner" && group.keys.some(key => coverage.movements?.get(key)?.kind === "trade")
        ? "Check the payment. Book any missing payment with Lightyear in the title and name both entries with own_entries, including any movement that funded the trade. Or confirm a new start line."
      : group.keys.some(key => coverage.movements?.get(key)?.kind === "income")
        ? "Correct the entry or book the missing gross receipt or withholding with Lightyear in the title and name both entries with own_entries. For accrued income, debit broker and credit receivable." : correct;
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
    // Same-second receipts can share a key. Only the complete sum can verify such a group.
    const single = group.keys.length === 1 && items.length <= 1, kind = single && coverage.movements?.get(group.keys[0]!)?.kind;
    if (group.by === "owner" && kind === "income") {
      const net = !first ? cash : typeof first.value === "object" && "cents" in first.value ? first.value.cents : undefined;
      if (net === undefined) { fail(group, "has no verified ECB value."); continue; }
      // The EUR rounding allowance must not accept a small gross payment
      // in place of its net when the entire deduction is one or two cents.
      const gross = coverage.movements?.get(group.keys[0]!)?.gross;
      if ((!first && posted === gross && gross !== net) || !netReceipt(posted, net, first ? first.gross ?? net : undefined)) {
        fail(group, `shows ${euros(posted)} EUR instead of the net ${euros(net)} EUR. Check for a missing ${posted < net ? "gross receipt" : "withholding"}.`);
        continue;
      }
      if (!first) continue;
    }
    // A direct USD deposit takes its EUR cost from the bank. Outflows always need the full relief.
    const deposit = first && first.usd > 0 && first.value === undefined && posted > 0 && (!kind || kind === "other");
    const booked = group.by === "owner" && kind === "income" || !group.changed && (group.by === "tool" || kind === "valuation" || deposit);
    if (single && first && !group.monthly && booked) fixed.set(first, posted - cash);
    totals.set(group, { posted, cash });
  }
  const entries = new Map(rows.map(member => [member, groupOf.get(member.key)]));
  for (;;) {
    const before = failed.size, known = new Map<T, number>(), sums = new Map<BookedGroup, number>();
    const last = new Map<BookedGroup, T>(), firstPool = new Map<BookedGroup, number>();
    let pool = 0;
    const result = walk((row, calculated, average, prior) => {
      const group = entries.get(row);
      if (!group) return "No journal amount could be verified. " + correct;
      if (failed.has(group)) return failed.get(group)!;
      const used = sums.get(group) ?? totals.get(group)!.cash;
      if (!firstPool.has(group)) firstPool.set(group, pool);
      if (average && firstPool.get(group) === pool) last.set(group, row);
      const cents = fixed.get(row) ?? calculated;
      if (cents === undefined) {
        if (prior) failed.set(group, prior);
        else fail(group, "has a movement whose EUR value is unknown.");
        return failed.get(group)!;
      }
      known.set(row, cents);
      sums.set(group, used + cents);
      return cents;
    }, groupOf, () => { pool++; });
    let retry = false;
    for (const [group, { posted, cash }] of totals) {
      if (failed.has(group)) continue;
      const items = members.get(group) ?? [], total = sums.get(group) ?? cash;
      if (items.some(item => !known.has(item))) fail(group, "cannot be allocated until every movement has a value.");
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
