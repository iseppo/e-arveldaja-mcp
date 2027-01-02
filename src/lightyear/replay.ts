import { wrapUntrustedOcr } from "../mcp-json.js";
import { allocate, correct, type Failed } from "./allocation.js";
import { balanceDigest, changed } from "./account-facts.js";
import type { Coverage, State } from "./coverage.js";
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
  /** Gross income valued at the same ECB rate as the net receipt. */
  gross?: number;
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
  failed: Failed;
  /** Valuations made by hand whose amount misses the rate of their day. */
  misvalued: ReadonlyMap<string, string>;
  state(key: string): State;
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

export function replayUsd(input: {
  start: HeldUsd;
  steps: readonly UsdStep[];
  coverage: Pick<Coverage, "of" | "groups" | "movements"> & Partial<Pick<Coverage, "checkpoints">>;
  startIssue?: string;
  /** Movements that this run books. */
  planned: ReadonlySet<string>;
}): Replay {
  const { coverage, planned, start } = input, from: HeldUsd = { usd_cents: start.usd_cents, eur_cents: start.eur_cents, ...(start.residual_cents ? { residual_cents: start.residual_cents } : {}) };
  const steps = [...input.steps].sort((a, b) => compareOrder(a.order, b.order)), byKey = new Map(steps.map(step => [step.key, step]));
  const initial = input.startIssue ? { key: "start", reason: { ...fxReason("usd_pool_prerequisite_unbooked"), message: input.startIssue } } : undefined;
  const { result, failed } = allocate(coverage, steps, (amount, groupOf, emptied) => {
    const state: HeldUsd = { ...from }, results = new Map<string, Valued>(), days: Array<{ step: UsdStep; after: HeldUsd; open?: { key: string; reason: FxReviewReason } }> = [];
    const others: Array<{ id: number; ledger: number; now: number }> = [];
    const reopened = new Map<string, string>(), byHand = new Map<string, string>();
    let open: { key: string; reason: FxReviewReason } | undefined = initial, emptyDay: string | undefined;
    const worth = ({ usd, value }: UsdStep): number | FxReviewCode => {
      if (value === undefined) return "usd_pool_unsupported_event";
      if (value === "average") { const relief = relieveCents(state, -usd); return relief.ok ? -relief.value : relief.code; }
      if ("cents" in value) return value.cents;
      if (state.usd_cents === 0) return -state.eur_cents;
      const cents = value.rate === undefined ? null : usdCentsToEurCents(state.usd_cents, value.rate);
      return cents === null ? "usd_pool_validation_unavailable" : cents - state.eur_cents;
    };
    for (const step of steps) {
      let booked = coverage.of(step.key);
      const group = groupOf.get(step.key), own = worth(step), hold = (reason: FxReviewReason) => { open ??= { key: step.key, reason }; };
      const checkpoint = coverage.checkpoints?.get(step.key);
      if (!open && checkpoint && booked.state === "booked" && !booked.ids.length && (own !== 0 || changed(checkpoint, balanceDigest(state)))) {
        reopened.set(step.key, `The balance approved for ${step.date} changed. Revalue that day or withdraw the approval with mode "drop".`);
        booked = { state: "open" };
      }
      const apply = (eur: number) => {
        if (state.usd_cents === 0 && state.eur_cents) state.residual_cents = state.eur_cents;
        state.usd_cents += step.usd;
        state.eur_cents += eur;
        // A posted valuation clears the residual even if a later correction changes the target.
        const valued = typeof step.value === "object" && "rate" in step.value && (eur !== 0 || eur === own);
        if (state.usd_cents === 0 || valued) delete state.residual_cents;
        if (state.usd_cents === 0 && step.usd < 0) { emptyDay = step.date; emptied(); }
      };
      if (booked.state === "booked") {
        // A valuation approved without a journal always contributed zero to the ledger.
        const eur = !booked.ids.length && step.usd === 0 ? 0
          : !group ? `Entry ${booked.ids.join(" and ")} has no verifiable EUR amount. ${correct}`
          : amount(step, typeof own === "number" && !(open && (step.value === "average" || step.usd === 0)) ? own : undefined, step.value === "average", open?.reason.message);
        if (typeof eur === "string") hold({ ...fxReason("usd_pool_prerequisite_unbooked"), message: eur });
        else {
          if (group?.by === "tool" && typeof own === "number" && open === undefined && own !== eur) others.push({ id: group.ids[0]!, ledger: eur, now: own });
          // The owner's valuation keeps its amount, but whoever reads it has to know that the USD is not at the rate of that day.
          if (group?.by === "owner" && typeof step.value === "object" && "rate" in step.value && typeof own === "number" && open === undefined && Math.abs(own - eur) > 1) // A cent is rounding.
            byHand.set(step.key, `Entry ${group.ids.join(" and ")} changes the value of the USD by ${euros(eur)} EUR on ${step.date}, but the ECB rate of that day gives ${euros(own)} EUR (difference ${euros(own - eur)} EUR). The posted amount stays. Show the owner, and correct the entry if it is wrong.`);
          apply(eur);
        }
      } else {
        // An exchange without a fee or a difference needs no journal, whoever asks.
        const needsNone = booked.state === "open" && step.held === undefined && step.cash !== undefined && typeof own === "number" && step.usd !== 0 && step.cash !== 0 && !step.fee && own + step.cash === 0;
        const isNew = needsNone || planned.has(step.key), ownReason = booked.state === "disputed" ? { ...fxReason("usd_pool_prerequisite_unbooked"), message: booked.message }
          : !isNew && reopened.has(step.key) ? { ...fxReason("usd_pool_prerequisite_unbooked"), message: reopened.get(step.key)! }
          : step.held ?? (step.value === undefined ? fxReason("usd_pool_unsupported_event") : isNew ? undefined : fxReason("usd_pool_prerequisite_unbooked"));
        // What comes in has a value of its own, whatever is missing before it.
        if (ownReason === undefined && open !== undefined && (step.value === "average" || step.usd === 0)) results.set(step.key, { ok: false, first: open.key,
          reason: fxReason("usd_pool_prerequisite_failed", `The first held row is ${wrap("LY:" + open.key)} of ${byKey.get(open.key)?.date || "unknown time"}: ${open.reason.message}`) });
        else if (ownReason !== undefined || typeof own !== "number") { const reason = ownReason ?? fxReason(own as FxReviewCode); hold(reason); results.set(step.key, { ok: false, reason }); }
        else {
          results.set(step.key, { ok: true, eur: own, before: { ...state } });
          apply(own);
        }
      }
      days.push({ step, after: { ...state }, ...(open ? { open } : {}) });
    }
    return { results, days, others, byHand, emptyDay, reopened };
  });
  const { others } = result, notes = [...failed.values(), ...result.reopened.values(), ...result.byHand.values(), ...(initial ? [initial.reason.message] : [])];
  if (others.length) notes.push(`${others.length} entr${others.length === 1 ? "y" : "ies"} of these tools hold another EUR value for the USD than all movements and rates give now, because something came later: ${others.slice(0, 5).map(({ id, ledger, now }) => `entry ${id} ${euros(ledger)} EUR, now ${euros(now)} EUR`).join("; ")}${others.length > 5 ? `; and ${others.length - 5} more` : ""}. ` +
    "Posted amounts stay as they are.");
  notes.push(...residualNotes(result.days.at(-1)?.after ?? from, result.emptyDay));
  // Assignment identifies the journals. A failed allocation still holds the movement for review.
  const disputed = new Map<string, State>();
  for (const [group, message] of failed) if (group.by === "owner") for (const key of group.keys) if (coverage.of(key).state === "booked")
    disputed.set(key, { state: "disputed", ids: group.ids, message });
  return {
    state: key => result.reopened.has(key) ? { state: "open" } : disputed.get(key) ?? coverage.of(key),
    failed, misvalued: result.byHand, of: key => result.results.get(key),
    at: day => { const last = result.days.filter(({ step }) => step.date <= day).at(-1); return { ...(last?.after ?? from), ...(last?.open || initial ? { open: last?.open ?? initial } : {}) }; },
    notes,
  };
}
