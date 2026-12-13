/**
 * Single-use handle for an owner-approved equity exception (share-capital
 * change, dividend over the retained-earnings floor, unverifiable floor).
 * The refusal issues it for exactly the postings it showed; the retry with the
 * flag must bring it back. A flag therefore never works on a first call, and
 * the approval covers exactly these postings. It does not prove consent.
 * Reuses the execution-plan store: in-process, 10 minutes, single use, bound
 * to connection + profile + catalog fingerprint.
 */
import type { RuntimeSafetyContext } from "./runtime-safety-context.js";

export const EQUITY_EXCEPTION_DOMAIN = "equity_exception";

export type EquityExceptionCategory =
  | "share_capital_change_requires_confirmation"
  | "dividend_exceeds_retained_earnings"
  | "later_retained_earnings_shortfall"
  | "reserve_allocation_requires_review"
  | "reserve_payout_requires_review"
  | "retained_earnings_shortfall"
  | "dividend_capacity_check_unavailable";

export interface EquityExceptionBinding {
  /** Every exception the bookings need, in guard order. */
  categories: EquityExceptionCategory[];
  stage: "create" | "update" | "confirm" | "bank" | "delete_journal" | "invalidate_journal" | "invalidate_transaction";
  /** Journal id (update/confirm), transaction id (bank), null (create). */
  entity_id: number | null;
  effective_date: string;
  /** Upper-case, "EUR" default. */
  currency: string;
  /** Header identity and sorted material rows, preserving multiplicity. */
  posting_signature: string[];
  /** Exact registered balances reviewed for an over-limit distribution. */
  floor?: readonly [before: number, after: number, laterDate: string | null, laterAfter: number | null];
}

export function issueEquityException(runtime: RuntimeSafetyContext, binding: EquityExceptionBinding): string {
  const record = { ...binding };
  return runtime.planStore.issue(EQUITY_EXCEPTION_DOMAIN, {
    normalizedArgs: record, sourceIdentities: [], liveSnapshot: {},
    commands: [{ id: "equity-exception", category: "equity_exception", reviewProjection: record }],
    counts: {}, totals: {}, exclusions: [], reviews: [], privatePayload: record,
  });
}

const sameList = (a: readonly unknown[], b: readonly unknown[]): boolean =>
  a.length === b.length && a.every((value, index) => value === b[index]);

/** Burns the handle (PlanStoreError when expired, consumed, out of scope or of another domain). */
export function consumeEquityException(
  runtime: RuntimeSafetyContext,
  handle: string,
  binding: EquityExceptionBinding,
): "ok" | "mismatch" {
  const stored = runtime.planStore.consume(handle, EQUITY_EXCEPTION_DOMAIN).normalizedArgs;
  const ok = Array.isArray(stored.categories) && sameList(stored.categories, binding.categories) &&
    stored.stage === binding.stage &&
    stored.entity_id === binding.entity_id &&
    stored.effective_date === binding.effective_date &&
    stored.currency === binding.currency &&
    (binding.floor === undefined ? stored.floor === undefined :
      Array.isArray(stored.floor) && sameList(stored.floor, binding.floor)) &&
    Array.isArray(stored.posting_signature) && sameList(stored.posting_signature, binding.posting_signature);
  return ok ? "ok" : "mismatch";
}
