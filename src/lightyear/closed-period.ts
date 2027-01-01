import { createHash } from "node:crypto";
import { canonicalPlanJson } from "../plan-canonicalization.js";
import { isStrictDate } from "../strict-date.js";
import type { Account, AccountDimension, Journal } from "../types/api.js";
import { evidenceDigest, factsOf, isOfAccount, type AccountScope, type LotsFact, type StartFact } from "./account-facts.js";
import type { ClosedAccounts } from "./closed-accounts.js";
import { CostBasisError, lotsDigest } from "./cost-basis.js";
import { reviewedLotsDigest } from "./coverage.js";
import { parseLightyearDate } from "./csv.js";
import { balancedEuroPostings, hasCorrectionMarker, isEurJournal, isPosting } from "./journal-evidence.js";
import { HISTORY_FROM, wholeReading, type ActivityInput, type LightyearActivity } from "./mcp-activity.js";
import { baseNumber, claimOf, hasStatementPrefix, legacyNumber } from "./numbers.js";
import { positionsDigest } from "./positions.js";
import { completeThroughOf } from "./settlement.js";
import type { AnyScope } from "./start.js";

/** Re-read the complete effective history, including later settlements of earlier
 * fills. Paging, the chosen display window and rows added after the close may
 * change. Multiplicity, broker identities, dates, fees and quantities may not. */
export function closedActivityDigest(activity: LightyearActivity, input: ActivityInput, asOf: string, options?: { readOnly: true }): string {
  const { account_digest, booked_through, current_coverage } = activity.evidence;
  if ((!options?.readOnly && activity.cached) || !current_coverage || activity.readFrom !== HISTORY_FROM ||
      input.read_from !== HISTORY_FROM || booked_through !== input.booked_through ||
      !isStrictDate(asOf) || asOf > completeThroughOf(booked_through) ||
      createHash("sha256").update(input.account_id).digest("hex") !== account_digest) {
    throw new CostBasisError(`The reviewed opening requires fresh, complete MCP activity from ${HISTORY_FROM} through today UTC. Pass all original pages or page_files for the same account.`);
  }
  // wholeReading revalidates the UTC cutoff even for a cached comparison.
  const rows = wholeReading(activity, input, HISTORY_FROM)
    .filter(row => parseLightyearDate(row.date) <= asOf)
    .map(({ row_index: _index, file_row: _file, ...row }) => canonicalPlanJson(row)).sort();
  return evidenceDigest([asOf, account_digest, rows]);
}

/** A new label or broker dimension must not hide an existing reviewed cutoff.
 * A genuinely different broker target and Lightyear account stay independent. */
export function closedScopeIssue(scope: AnyScope, accountDigest: string | undefined, creatingClosed = false): string | undefined {
  const starts = factsOf("start");
  // A lost review must not turn its surviving lots into an ordinary opening.
  if (factsOf("lots").some(lot => lot.reviewed_lots_sha256 &&
      !starts.some(start => start.historical_review?.closed_period && isOfAccount(start, lot)))) {
    return "The closed-period review for the saved lots is missing. Restore the reviewed opening before continuing.";
  }
  for (const previous of starts) {
    const review = previous.historical_review;
    if (!review?.closed_period && !creatingClosed) continue;
    const code = previous.lightyear_account === scope.lightyear_account;
    const broker = previous.broker_account === scope.broker_account && previous.broker_dimension_id === scope.broker_dimension_id;
    const account = !!review && review.account_digest === accountDigest;
    if ((code || broker || account) && !(code && broker && account)) {
      return "The reviewed opening ties the Lightyear account to its original statement code, broker account and dimension. Check these against listAccounts and use fresh MCP activity.";
    }
  }
}

type Investment = { investment_account: number; investment_dimension_id?: number | null };

/** Only an independently identified bank transaction can remove a holding
 * from the shared balance. A sale may also post its realised result. */
export function unrelatedInvestmentCents(journal: Journal, scope: AccountScope, target: Investment, banks: ReadonlySet<string>): number | undefined {
  const number = baseNumber(journal.document_number ?? "").trim();
  if (journal.is_deleted || journal.registered !== true || journal.operation_type !== "TRANSACTION" ||
      claimOf(number) || legacyNumber(number) || hasStatementPrefix(number) ||
      /\bLightyear\b/i.test(number + " " + (journal.title ?? "")) ||
      hasCorrectionMarker(journal) || !journal.postings?.length || !isEurJournal(journal) || !balancedEuroPostings(journal.postings)) return;
  const lines = journal.postings.filter(p => !p.is_deleted);
  if (lines.some(p => !p.amount || isPosting(p, scope.broker_account, scope.broker_dimension_id))) return;
  const assets = lines.filter(p => p.accounts_id === target.investment_account);
  const [asset] = assets;
  if (assets.length !== 1 || !asset || !isPosting(asset, target.investment_account, target.investment_dimension_id)) return;
  const cash = lines.filter(p => p !== asset && banks.has(`${p.accounts_id}/${p.accounts_dimensions_id ?? ""}`));
  if (cash.length !== 1 || cash[0]!.type === asset.type) return;
  const other = lines.filter(p => p !== asset && p !== cash[0]);
  if (other.length && (asset.type !== "C" || other.length !== 1 ||
      !(other[0]!.accounts_id === 8330 || other[0]!.accounts_id === 8335 && other[0]!.type === "D"))) return;
  return Math.round(asset.amount * 100) * (asset.type === "D" ? 1 : -1);
}

/** Return the net movement and the first end-of-day deficit, even if a later
 * purchase restores a nonnegative balance. */
export function unrelatedInvestments(target: Investment & { scope: AccountScope; as_of: string }, journals: readonly Journal[],
  banks: ReadonlySet<string>, unrelatedIds: readonly number[], openingCents = 0):
  { ok: true; cents: number; firstNegative?: { as_of: string; cents: number } } | { ok: false; message: string } {
  const invalid = { ok: false as const, message: "Identify each unrelated investment once with its registered bank transaction on this investment dimension. Check dates, bank accounts and corrections." };
  const ids = new Set(unrelatedIds);
  if (ids.size !== unrelatedIds.length || !isStrictDate(target.as_of) ||
      unrelatedIds.some(id => !Number.isSafeInteger(id) || id <= 0)) return invalid;
  const byDay = new Map<string, number>();
  const found = new Set<number>();
  for (const journal of journals) {
    if (journal.is_deleted) continue;
    if (journal.parent_id && ids.has(journal.parent_id)) return invalid;
    if (!journal.id || !ids.has(journal.id)) continue;
    const day = journal.effective_date?.slice(0, 10);
    if (found.has(journal.id) || !isStrictDate(day) || day > target.as_of) return invalid;
    const amount = unrelatedInvestmentCents(journal, target.scope, target, banks);
    if (amount === undefined) return invalid;
    const daily = (byDay.get(day) ?? 0) + amount;
    if (!Number.isSafeInteger(daily)) return invalid;
    found.add(journal.id);
    byDay.set(day, daily);
  }
  if (found.size !== ids.size) return invalid;
  let cents = 0, firstNegative: { as_of: string; cents: number } | undefined;
  for (const day of [...byDay.keys()].sort()) {
    cents += byDay.get(day)!;
    const balance = openingCents + cents;
    if (!Number.isSafeInteger(cents) || !Number.isSafeInteger(balance)) return invalid;
    if (balance < 0) firstNegative ??= { as_of: day, cents: balance };
  }
  return { ok: true, cents, firstNegative };
}

export function closedAllocationIssue(start: StartFact, journals: readonly Journal[], banks: ReadonlySet<string>): string | undefined {
  const review = start.historical_review;
  if (!review?.closed_period) return;
  const closed = review.closed_period;
  const checked = unrelatedInvestments({ ...review, scope: start }, journals, banks, closed.unrelated_journal_ids, 0);
  if (!checked.ok) return checked.message;
  if (checked.cents < 0 || checked.cents !== closed.unrelated_cents) return "The investment balance assigned to other holdings changed. Repeat the historical review.";
}

/** Bind the full, immutable opening and the current lots to the evidence through
 * the lot date, including later fees outside the selected statement window. */
export function bindClosedLots(start: StartFact, fact: LotsFact, journals: readonly Journal[], activityDigest: string, accounts: ClosedAccounts): LotsFact {
  const bound = { ...fact, reviewed_activity_sha256: activityDigest };
  return { ...bound, reviewed_lots_sha256: reviewedLotsDigest(start, bound, journals, accounts) };
}

export function closedLotsIssue(start: StartFact, fact: LotsFact | undefined, journals: readonly Journal[],
  accounts: ClosedAccounts, activityDigest?: (asOf: string) => string): string | undefined {
  const review = start.historical_review;
  const changed = "The reviewed opening, lots or evidence through their reconciliation changed. Restore the reconciled lots or repeat the historical review.";
  if (!review?.closed_period) return fact?.reviewed_lots_sha256 ? changed : undefined;
  if (!fact?.reviewed_activity_sha256 || !isOfAccount(fact, start) || fact.as_of < review.as_of ||
      fact.reviewed_lots_sha256 !== reviewedLotsDigest(start, fact, journals, accounts)) return changed;
  if (fact.as_of === review.as_of) {
    if (fact.reviewed_activity_sha256 !== review.closed_period.activity_sha256 ||
        lotsDigest(fact.lots) !== review.closed_period.opening_lots_sha256 || positionsDigest(fact.lots, "fifo") !== review.positions_sha256) return changed;
  } else if (activityDigest && activityDigest(fact.as_of) !== fact.reviewed_activity_sha256) return changed;
}

/** Advancing the cutoff keeps the original approval in force. A complete
 * re-review on its own date is how the owner can correct that approval. */
export function closedPredecessorIssue(start: StartFact | undefined, asOf: string, journals: readonly Journal[],
  accounts: ClosedAccounts, activityDigest?: (day: string) => string): string | undefined {
  const closed = start?.historical_review?.closed_period;
  if (!start || !closed || asOf <= start.as_of) return;
  const lots = factsOf("lots", start)[0];
  if (!activityDigest || activityDigest(start.as_of) !== closed.activity_sha256 ||
      !lots || lots.as_of > asOf || closedAllocationIssue(start, journals, accounts.banks) ||
      closedLotsIssue(start, lots, journals, accounts, activityDigest)) {
    return `The previous opening or its later reconciliation could not be verified. Check the original evidence and repeat the full review at ${start.as_of} before advancing the date.`;
  }
}

/** Re-resolving a deleted or newly mandatory dimension could silently move the opening. */
export function closedTargetIssue(start: StartFact, chart: readonly Account[], dimensions: readonly AccountDimension[]): string | undefined {
  const review = start.historical_review;
  if (review?.closed_period) return closedAccountIssue(start, review, chart, dimensions);
}

export function closedAccountIssue(scope: AccountScope, target: Investment, chart: readonly Account[], dimensions: readonly AccountDimension[]): string | undefined {
  for (const [id, dimension] of [[scope.broker_account, scope.broker_dimension_id], [target.investment_account, target.investment_dimension_id]] as const) {
    const accounts = chart.filter(a => a.id === id);
    const account = accounts[0];
    if (accounts.length !== 1 || !account || account.is_valid !== true || account.is_disabled ||
        "is_deleted" in account && account.is_deleted === true ||
        account.account_type_est && account.account_type_est !== "Varad" ||
        (dimension == null ? account.allows_dimensions : account.allows_dimensions !== true ||
          dimensions.filter(d => !d.is_deleted && d.accounts_id === id && d.id === dimension).length !== 1)) {
      return "The reviewed broker or investment account or dimension is no longer available. Check the chart of accounts and repeat the historical review.";
    }
  }
}
