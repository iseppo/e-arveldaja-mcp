import { wrapUntrustedOcr } from "../mcp-json.js";
import type { BookedGroup, Coverage } from "./coverage.js";
import { fxReason, type FxReviewCode, type FxReviewReason } from "./fx.js";
import { compareOrder, type PoolOrder } from "./pool-order.js";
import { relieveCents, usdCentsToEurCents } from "./usd-pool.js";

/**
 * The EUR value of the USD at Lightyear (cash and the USD cash fund together), worked out from the start line over every movement
 * since then. What the books already hold keeps the EUR of its journal, so a late movement or a corrected rate changes nothing that
 * is booked. EUR left at zero USD waits for valuation, even when new USD arrive.
 */
export interface UsdStep {
  key: string;
  date: string;
  order: PoolOrder;
  /** Signed cents. A valuation moves none. */
  usd: number;
  /** Signed EUR cents that the same movement moves as cash on the broker account. Undefined when they are not known. */
  cash?: number;
  /** A fee needs its own posting even when the exchange result cancels it out. */
  fee?: number;
  /**
   * What the USD is worth: an amount of its own (what comes in), the average of what is held (what leaves), or the rate of a day
   * for all of it (a valuation). Undefined when these tools cannot tell.
   */
  value?: { cents: number } | "average" | { rate: string | undefined };
  /** Why the movement cannot be booked now, whatever is before it. */
  held?: FxReviewReason;
}
export interface HeldUsd { usd_cents: number; eur_cents: number; residual_cents?: number }
export type Valued =
  /** `eur`: what the movement adds to the EUR value. `before`: what was held before it. */
  | { ok: true; eur: number; before: HeldUsd }
  | { ok: false; reason: FxReviewReason; /** The held movement that this one waits for. */ first?: string };
export interface Replay {
  /** Only for movements that no journal books yet. */
  of(key: string): Valued | undefined;
  /** What is held at the end of a day, and the first movement up to then that is not settled. */
  at(day: string): HeldUsd & { open?: { key: string; reason: FxReviewReason } };
  notes: string[];
}

const euros = (cents: number) => (cents / 100).toFixed(2), wrap = (text: string) => wrapUntrustedOcr(text) ?? "";
export function residualNotes(balance: HeldUsd, day?: string): string[] {
  const cents = balance.usd_cents === 0 ? balance.eur_cents : balance.residual_cents;
  return cents ? [`The balance reached 0 USD${day ? ` on ${day}` : ""} with ${euros(cents)} EUR left. The valuation of that day clears this amount (book_lightyear_fx_revaluation, mode "revalue"). If the day is already closed, use the next valuation. Until then this amount stays separate from the cost of new USD.`] : [];
}
const WAY_OUT = "Correct the entry with the owner and preview again, or confirm a new start line after these movements (book_lightyear_fx_revaluation, mode \"opening\").";

export function replayUsd(input: {
  start: HeldUsd;
  steps: readonly UsdStep[];
  coverage: Pick<Coverage, "of" | "groups" | "movements">;
  /** Movements that this run books. */
  planned: ReadonlySet<string>;
}): Replay {
  const { coverage, planned, start } = input, from: HeldUsd = { usd_cents: start.usd_cents, eur_cents: start.eur_cents, ...(start.residual_cents ? { residual_cents: start.residual_cents } : {}) };
  const steps = [...input.steps].sort((a, b) => compareOrder(a.order, b.order)), byKey = new Map(steps.map(step => [step.key, step]));
  const groupOf = new Map(coverage.groups.flatMap(group => group.keys.map(key => [key, group] as const)));
  const membersByGroup = new Map<BookedGroup, UsdStep[]>();
  for (const step of steps) {
    const group = groupOf.get(step.key);
    if (group) membersByGroup.set(group, [...membersByGroup.get(group) ?? [], step]);
  }
  const usdOf = (group: BookedGroup) => membersByGroup.get(group) ?? [];
  /** The EUR cash of its members that are no USD, or undefined. */
  const cashOf = (group: BookedGroup) => {
    const amounts = [...usdOf(group).map(step => step.cash), ...group.keys.filter(key => !byKey.has(key)).map(key => coverage.movements.get(key)?.eur)];
    return amounts.reduce<number | undefined>((sum, cash) => sum === undefined || cash === undefined ? undefined : sum + cash, 0);
  };
  const notes = coverage.groups.flatMap(group => {
    const cash = group.by === "owner" && !usdOf(group).length ? cashOf(group) : undefined;
    return cash === undefined || cash === group.broker_cents ? [] : [`Entry ${group.ids.join(" and ")} moves ${euros(group.broker_cents)} EUR on the Lightyear account, but its movements come to ${euros(cash)} EUR. Show the owner the difference.`];
  });

  const walk = (wrong: ReadonlyMap<BookedGroup, FxReviewReason>) => {
    const state: HeldUsd = { ...from }, results = new Map<string, Valued>(), days: Array<{ step: UsdStep; after: HeldUsd; open?: { key: string; reason: FxReviewReason } }> = [];
    const taken = new Map<BookedGroup, number>(), incomplete = new Set<BookedGroup>(), others: Array<{ id: number; ledger: number; now: number }> = [];
    let open: { key: string; reason: FxReviewReason } | undefined, emptyDay: string | undefined;
    const worth = ({ usd, value }: UsdStep): number | FxReviewCode => {
      if (value === undefined) return "usd_pool_unsupported_event";
      if (value === "average") { const relief = relieveCents(state, -usd); return relief.ok ? -relief.value : relief.code; }
      if ("cents" in value) return value.cents;
      if (state.usd_cents === 0) return -state.eur_cents;
      const cents = value.rate === undefined ? null : usdCentsToEurCents(state.usd_cents, value.rate);
      return cents === null ? "usd_pool_validation_unavailable" : cents - state.eur_cents;
    };
    for (const step of steps) {
      const booked = coverage.of(step.key), group = groupOf.get(step.key), own = worth(step), hold = (reason: FxReviewReason) => { open ??= { key: step.key, reason }; };
      const apply = (eur: number) => {
        if (state.usd_cents === 0 && state.eur_cents) state.residual_cents = state.eur_cents;
        state.usd_cents += step.usd;
        state.eur_cents += eur;
        // A valuation approved before the late row may never have cleared the difference.
        const valued = typeof step.value === "object" && "rate" in step.value && eur === own;
        if (state.usd_cents === 0 || valued) delete state.residual_cents;
        if (state.usd_cents === 0 && step.usd < 0) emptyDay = step.date;
      };
      if (booked.state === "booked") {
        const members = group ? usdOf(group) : [step], isLast = members.at(-1) === step, cash = group ? cashOf(group) : 0;
        let eur: number | undefined;
        if (group && wrong.has(group)) hold(wrong.get(group)!);
        else if (group && cash !== undefined && (members.length === 1 && (group.by === "tool" || group.keys.length === 1))) {
          eur = group.broker_cents - cash;
        } else if (group && cash !== undefined && group.by === "tool") eur = isLast ? group.broker_cents - cash - (taken.get(group) ?? 0) : typeof own === "number" ? own : 0;
        else if (group) { eur = typeof own === "number" ? own : undefined; if (eur === undefined || cash === undefined) incomplete.add(group); }
        // Only a valuation approved without a journal can have no EUR evidence.
        else if (!booked.ids.length && step.usd === 0) eur = 0;
        else hold({ ...fxReason("usd_pool_validation_unavailable"), message: `Entry ${booked.ids.join(" and ")} has no verifiable EUR amount. ${WAY_OUT}` });
        if (group?.by === "tool" && typeof own === "number" && open === undefined && eur !== undefined && own !== eur) others.push({ id: group.ids[0]!, ledger: eur, now: own });
        if (group) taken.set(group, (taken.get(group) ?? 0) + (eur ?? 0));
        apply(eur ?? 0);
      } else {
        // An exchange without a fee or a difference needs no journal, whoever asks.
        const needsNone = booked.state === "open" && step.held === undefined && step.cash !== undefined && typeof own === "number" && step.usd !== 0 && step.cash !== 0 && !step.fee && own + step.cash === 0;
        const isNew = needsNone || planned.has(step.key), ownReason = booked.state === "disputed" ? { ...fxReason("usd_pool_prerequisite_unbooked"), message: booked.message }
          : step.held ?? (step.value === undefined ? fxReason("usd_pool_unsupported_event") : isNew ? undefined : fxReason("usd_pool_prerequisite_unbooked"));
        // What comes in has a value of its own, whatever is missing before it.
        if (ownReason === undefined && open !== undefined && (step.value === "average" || step.usd === 0)) results.set(step.key, { ok: false, first: open.key,
          reason: fxReason("usd_pool_prerequisite_failed", `The first held row is ${wrap("LY:" + open.key)} of ${byKey.get(open.key)!.date || "unknown time"}: ${open.reason.message}`) });
        else if (ownReason !== undefined || typeof own !== "number") { const reason = ownReason ?? fxReason(own as FxReviewCode); hold(reason); results.set(step.key, { ok: false, reason }); }
        else {
          results.set(step.key, { ok: true, eur: own, before: { ...state } });
          apply(own);
        }
      }
      days.push({ step, after: { ...state }, ...(open ? { open } : {}) });
    }
    return { results, days, taken, incomplete, others, emptyDay };
  };

  // Entries made by hand that book several movements: their EUR has to be what the movements come to, else nobody knows what the USD is worth.
  const wrong = new Map<BookedGroup, FxReviewReason>();
  let result = walk(wrong);
  for (const group of coverage.groups) {
    if (group.by !== "owner" || (group.keys.length === 1 && usdOf(group).length === 1) || !usdOf(group).length) continue;
    // Something before it is not settled, so its value is not known yet either.
    if (result.days.find(({ step }) => step === usdOf(group).at(-1))?.open) continue;
    const names = `entry ${group.ids.join(" and ")}`, unknown = usdOf(group).find(step => step.value === undefined || step.cash === undefined) ?? group.keys.find(key => !byKey.has(key) && coverage.movements.get(key)?.eur === undefined);
    const ours = (result.taken.get(group) ?? 0) + (cashOf(group) ?? 0);
    const message = result.incomplete.has(group) || unknown !== undefined ? `${unknown === undefined ? "A movement" : wrap(typeof unknown === "string" ? unknown : unknown.key)}, which ${names} books, has no EUR value that these tools can calculate. ${WAY_OUT}`
      : ours !== group.broker_cents ? `Entry ${group.ids.join(" and ")} moves ${euros(group.broker_cents)} EUR on the Lightyear account, but its movements come to ${euros(ours)} EUR (difference ${euros(group.broker_cents - ours)} EUR). So the EUR value of the kept USD is not known after it. ${WAY_OUT}` : undefined;
    if (message === undefined) continue;
    wrong.set(group, { ...fxReason("usd_pool_prerequisite_unbooked"), message });
    notes.push(message);
    result = walk(wrong);
  }
  const { others } = result;
  if (others.length) notes.push(`${others.length} entr${others.length === 1 ? "y" : "ies"} of these tools hold another EUR value for the USD than all movements and rates give now, because something came later: ${others.slice(0, 5).map(({ id, ledger, now }) => `entry ${id} ${euros(ledger)} EUR, now ${euros(now)} EUR`).join("; ")}${others.length > 5 ? `; and ${others.length - 5} more` : ""}. ` +
    "Posted amounts stay as they are.");
  notes.push(...residualNotes(result.days.at(-1)?.after ?? from, result.emptyDay));
  return {
    of: key => result.results.get(key),
    at: day => { const last = result.days.filter(({ step }) => step.date <= day).at(-1); return { ...(last?.after ?? from), ...(last?.open ? { open: last.open } : {}) }; },
    notes,
  };
}
