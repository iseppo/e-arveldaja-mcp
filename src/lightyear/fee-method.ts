import { z } from "zod";
import { addUtcDays } from "../date-utils.js";
import { isStrictDate } from "../strict-date.js";
import { factsOf, type AccountScope, type FeeMethodPeriod, type StartFact } from "./account-facts.js";
import type { ReportingMethod } from "./cost-basis.js";

/**
 * Where the fees of a purchase go: into the cost of the share or into expenses (RTJ 3 p 9-11). The type of the annual report decides, and
 * only the owner knows it.
 * It is asked once, saved with an approved plan, and never worked out from the entries: an earlier mistake is no policy.
 */
export const FEE_TREATMENTS: Record<ReportingMethod, string> = {
  efs_micro_abridged_cost: "purchase fee into the share's cost", efs_fair_value: "purchase fee into expenses",
};
const named = (method: ReportingMethod) => `"${FEE_TREATMENTS[method]}" (${method})`;

export const reportingMethodChangeSchema = z.object({
  from: z.enum(["efs_micro_abridged_cost", "efs_fair_value"]).describe("The treatment before the change."),
  first_day: z.string().refine(isStrictDate).describe("First day of the new treatment (YYYY-MM-DD). Entries and lots from before it stay as they are."),
  reason: z.string().regex(/^\S[^\r\n]{4,199}$/).describe("The owner's reason. Never supply one yourself."),
  owner_confirmed: z.literal(true).describe("Owner confirmed the change, its first day, and that leaving earlier amounts as they are is immaterial or agreed with the accountant."),
}).strict();
export type ReportingMethodChange = z.infer<typeof reportingMethodChangeSchema>;

/** One treatment for every trade, or the one of its day. */
export type FeePolicy = ReportingMethod | ((date: string) => ReportingMethod | undefined);
export const feeMethodOn = (policy: FeePolicy | undefined, date: string) => typeof policy === "function" ? policy(date) : policy;

/** The treatment of a day. Before the first recorded day it is what the owner named as the earlier one. */
export const feeMethodAt = (periods: readonly FeeMethodPeriod[], date: string): ReportingMethod | undefined =>
  periods.filter(period => period.from <= date).at(-1)?.method ?? periods[0]?.changed_from ?? periods[0]?.method;

/** What is saved for the account. An opening reviewed with its positions carries the owner's choice as well. */
export function savedFeeMethods(scope: AccountScope, start: StartFact | undefined): FeeMethodPeriod[] {
  const review = start?.historical_review;
  return factsOf("fee_method", scope)[0]?.periods ?? (review ? [{ method: review.reporting_method, from: addUtcDays(review.as_of, 1) }] : []);
}

export interface FeeMethodPlan {
  periods: FeeMethodPeriod[];
  /** Where it comes from. `given` and `change` are saved when the plan is executed. */
  source: "saved" | "given" | "change" | "unknown";
}

/** The treatment of this plan, whose last day is `through`, or why it is refused. */
export function planFeeMethod(saved: FeeMethodPeriod[], since: string, through: string, given: ReportingMethod | undefined, change?: ReportingMethodChange): FeeMethodPlan | { refused: string } {
  const last = saved.at(-1);
  if (change) {
    const { from, first_day, reason } = change;
    if (!given || given === from) return { refused: "Give the new treatment in reporting_method and the earlier one in reporting_method_change.from." };
    if (last && last.method !== from) return { refused: `The saved choice is ${named(last.method)} from ${last.from}, so it cannot change from ${named(from)}.` +
      (last.method === given ? " The change is already saved: omit reporting_method_change." : "") };
    // A change that nothing was booked with can be taken back on its own first day.
    if (last?.changed_from && first_day <= last.from) return first_day === last.from
      ? { periods: saved.length > 1 ? saved.slice(0, -1) : [{ method: given, from: first_day }], source: "change" }
      : { refused: `The treatment already changed on ${last.from}. Choose a later first_day.` };
    return { periods: [...saved.filter(period => period.from < first_day), { method: given, from: first_day, changed_from: from, reason }], source: "change" };
  }
  if (!last) return given ? { periods: [{ method: given, from: addUtcDays(since, 1) }], source: "given" } : { periods: [], source: "unknown" };
  const now = feeMethodAt(saved, through)!;
  if (given && given !== now) {
    const from = saved.filter(period => period.from <= through).at(-1)?.from;
    return { refused: `Nothing is booked. reporting_method says ${named(given)}, but the saved choice for this Lightyear account is ${named(now)}${from ? ` from ${from}` : ` before ${saved[0]!.from}`}. ` +
      "Omit reporting_method to use the saved choice. Only if the owner has decided to change it, give the new treatment in reporting_method with reporting_method_change (from, first_day, reason, owner_confirmed). Earlier entries and lots then stay as they are." +
      (saved.length === 1 && !last.changed_from ? ` To correct an answer when no entry has used the choice yet, first_day is ${last.from}.` : "") };
  }
  return { periods: saved, source: "saved" };
}

/** What to ask the owner, once. */
export const feeMethodQuestion = (why: string) => `Nothing is booked. ${why} Ask the owner which annual report the company files, because that decides where purchase fees go. ` +
  "The micro-enterprise abridged report (mikroettevõtja lühendatud aastaaruanne): into the share's price, reporting_method \"efs_micro_abridged_cost\". Shares are then kept at cost, also listed ones. " +
  "The small-enterprise abridged report or a full report, with listed shares: into expenses, reporting_method \"efs_fair_value\". Shares are then kept at fair value. " +
  "Being a small company does not decide it, because a micro-enterprise may file a fuller report. Nor does an earlier entry, which can be wrong. " +
  "The answer is saved with the first approved plan and not asked again.";

/** The choice in plain words, for a preview and after an execution. */
export function describeFeeMethod({ periods, source }: FeeMethodPlan, status: "already_saved" | "saved_on_execution" | "saved" | "not_saved") {
  const shown = periods.map(({ method, from, changed_from }) => ({ treatment: FEE_TREATMENTS[method], reporting_method: method, applies_from: from, ...(changed_from ? { changed_from } : {}) }));
  const last = periods.at(-1)!;
  return {
    status, periods: shown,
    note: `${source === "saved" ? "The saved choice is used" : source === "change" ? "The owner changes the choice" : "The owner's choice"}: ${FEE_TREATMENTS[last.method]} from ${last.from}.` +
      (last.changed_from ? ` Entries and lots from before that day stay as they are, also when their fees went ${last.changed_from === "efs_fair_value" ? "into expenses" : "into the cost"}. Sales use the carrying amount of each lot.` : "") +
      (source === "change" ? " A change of method and a material error are normally corrected in earlier amounts too (RTJ 1 p 69-73, 84). Ask the owner to confirm that the earlier amounts are immaterial or that this is agreed with the accountant." : ""),
  };
}
export type FeeMethodView = ReturnType<typeof describeFeeMethod>;
