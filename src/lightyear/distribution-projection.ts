import type { LyPosting, PendingPoolEvent } from "./projection-types.js";
import type { PlanRecord } from "../plan-store.js";
import { distributionWarning, isBookableDistribution, type LightyearDistribution } from "./distribution-extraction.js";
import type { ExistingRefMatches } from "./journal-matching.js";
import { fxReason, type DistributionFxProvenance } from "./fx.js";
import { ecbProvenanceFingerprint } from "../fx/ecb-rates.js";
import { stripUndefinedDeep } from "../plan-canonicalization.js";

// ---- Distributions projection ----------------------------------------------

export interface DistributionCommand {
  conversion_reference?: string;
  reference: string;
  date: string;
  title: string;
  postings: LyPosting[];
  sourceFields: Record<string, unknown>;
  auditSummary: string;
  /** Review fields without postings; see reviewProjectionWithPostings. */
  reviewProjection: PlanRecord;
  /** Canonical rate evidence for the fingerprint (exact ECB string and dates). */
  fxProvenance: PlanRecord | null;
  /** A retained USD distribution logged into the USD pool at execute. */
  poolEvent?: PendingPoolEvent;
}

export interface DistributionsProjection {
  commands: DistributionCommand[];
  manualResults: Array<Record<string, unknown>>;
  reviewedInOrder: LightyearDistribution[];
  distributionsInOrder: LightyearDistribution[];
  newSet: Set<number>;
  duplicates: LightyearDistribution[];
  /** row_index → candidate journal ids shown on review rows. */
  reviewCandidates: ReadonlyMap<number, number[]>;
  warnings: string[];
  totalDistributions: number;
  bookableCount: number;
  reviewRequired: number;
}

interface DistributionsProjectionParams {
  distributions: LightyearDistribution[];
  existing: ExistingRefMatches;
  /** References whose rows differ in content (findConflictedDistributionReferences). */
  conflictedRefs: ReadonlySet<string>;
  /** row_index → journal ids that may be a legacy booking of the row. */
  legacyCandidates?: ReadonlyMap<number, number[]>;
  /** row_index → own-reference journals dated next to (not on) the row's date. */
  ownRefCandidates?: ReadonlyMap<number, number[]>;
  /** row_index of rows whose legacy-booking check hit the request budget. */
  legacyCheckIncomplete?: ReadonlySet<number>;
  /** row_index → journals of the other Lightyear source (CSV / MCP) that may book the row. */
  otherSourceCandidates?: ReadonlyMap<number, number[]>;
  seedWarnings: string[];
  broker_account: number;
  broker_dimension_id?: number;
  income_account: number;
  interest_account: number;
  fund_distribution_account: number;
  reward_account: number;
  tax_account?: number;
  fee_account: number;
  /** row_index → pool event for retained USD distributions that are logged. */
  poolEvents?: ReadonlyMap<number, PendingPoolEvent>;
}

function canonicalFxProvenance(provenance: DistributionFxProvenance | null): PlanRecord | null {
  if (provenance === null) return null;
  if (provenance.source === "ecb") return ecbProvenanceFingerprint(provenance) as unknown as PlanRecord;
  return { source: provenance.source, rate: provenance.rate, orientation: provenance.orientation, conversion_reference: provenance.conversion_reference };
}

export function distributionSourceFields(distribution: LightyearDistribution): Record<string, unknown> {
  return {
    reference: distribution.reference,
    ticker: distribution.ticker,
    date: distribution.date,
    currency: distribution.currency,
    gross_amount: distribution.gross_amount,
    tax_amount: distribution.tax_amount,
    fee: distribution.fee,
    net_amount: distribution.net_amount,
    gross_eur: distribution.gross_eur,
    tax_eur: distribution.tax_eur,
    fee_eur: distribution.fee_eur,
    net_eur: distribution.net_eur,
    fx_provenance: distribution.fx_provenance,
    ...(distribution.fx_provenance?.source === "ecb"
      ? { fx_rate_text: `${distribution.fx_provenance.rate} ${distribution.currency}/EUR ECB ${distribution.fx_provenance.rate_date}` }
      : {}),
  };
}

/**
 * Extraction-time review warnings name the row by its (wrapped) reference;
 * drop them for rows that are already booked so they do not read as open work.
 */
function dropBookedReviewWarnings(warnings: string[], bookedRows: readonly LightyearDistribution[]): void {
  if (bookedRows.length === 0) return;
  const refs = bookedRows.map(d => `\n${d.reference}\n`);
  for (let i = warnings.length - 1; i >= 0; i--) {
    const warning = warnings[i]!;
    if (warning.includes(": distribution review [") && refs.some(ref => warning.includes(ref))) warnings.splice(i, 1);
  }
}

export function distributionContentKey(d: LightyearDistribution): string {
  return JSON.stringify([d.date, d.type, d.ticker, d.isin, d.currency, d.gross_amount, d.fee, d.net_amount, d.tax_amount]);
}

/**
 * References carried by several statement rows with differing content: they
 * cannot share one `LY:{ref}` journal, so none of their rows is auto-booked.
 * Same-reference rows with identical content collapse to one booking instead.
 */
export function findConflictedDistributionReferences(rows: readonly LightyearDistribution[]): Set<string> {
  const firstContentByRef = new Map<string, string>();
  const conflictedRefs = new Set<string>();
  for (const d of rows) {
    const first = firstContentByRef.get(d.reference);
    if (first === undefined) firstContentByRef.set(d.reference, distributionContentKey(d));
    else if (first !== distributionContentKey(d)) conflictedRefs.add(d.reference);
  }
  return conflictedRefs;
}

/**
 * Reference-level classification and review routing shared by every
 * distributions path (plan-bound and zero-bookable).
 *
 * Every row of a conflicted reference goes to review (`reference_conflict`)
 * until the reference is cleared as a whole: every row date has exactly as
 * many journals for the reference as distinct rows, no journal for the
 * reference sits on another date, and no bare-reference journal sits a day
 * off any of its rows. A journal count cannot tell which row a journal books,
 * so a partial or misdated booking keeps all rows in review, naming the
 * reference's journals as candidates.
 * A row of a non-conflicted, already-booked reference is a duplicate whether
 * or not it is auto-bookable today (its FX review warning is dropped).
 * Any other row goes to review, in this order, when a bare-reference journal
 * sits a day off it (`reference_journal_date_mismatch`, keeping an earlier
 * review reason in its message), when a legacy journal may book it
 * (`possible_existing_journal`), or when its legacy check did not finish
 * (`legacy_check_incomplete`, bookable rows only).
 */
export function routeDistributionReviews(params: {
  rows: readonly LightyearDistribution[];
  existing: ExistingRefMatches;
  conflictedRefs: ReadonlySet<string>;
  ownRefCandidates: ReadonlyMap<number, number[]>;
  legacyCandidates: ReadonlyMap<number, number[]>;
  incompleteRows: ReadonlySet<number>;
  otherSourceCandidates?: ReadonlyMap<number, number[]>;
  warnings: string[];
}): {
  distributions: LightyearDistribution[];
  alreadyBooked: (d: LightyearDistribution) => boolean;
  reviewCandidates: Map<number, number[]>;
} {
  const { existing, conflictedRefs, ownRefCandidates, legacyCandidates, incompleteRows, warnings } = params;
  const clearedConflictRefs = new Set<string>();
  const conflictCandidates = new Map<number, number[]>();
  for (const reference of conflictedRefs) {
    const refRows = params.rows.filter(d => d.reference === reference);
    const contentsByDate = new Map<string, Set<string>>();
    for (const d of refRows) {
      const contents = contentsByDate.get(d.date) ?? new Set<string>();
      contents.add(distributionContentKey(d));
      contentsByDate.set(d.date, contents);
    }
    const journalsByDate = existing.journalCountByRefDate.get(reference) ?? new Map<string, number>();
    const cleared = !existing.issues?.has(reference) && journalsByDate.size > 0 &&
      [...contentsByDate].every(([date, contents]) => journalsByDate.get(date) === contents.size) &&
      [...journalsByDate.keys()].every(date => contentsByDate.has(date)) &&
      refRows.every(d => !ownRefCandidates.has(d.row_index));
    if (cleared) {
      clearedConflictRefs.add(reference);
      continue;
    }
    warnings.push(distributionWarning(reference, fxReason("reference_conflict", existing.issues?.get(reference))));
    const ids = existing.idsByRef.get(reference) ?? [];
    if (ids.length > 0) for (const d of refRows) conflictCandidates.set(d.row_index, ids);
  }
  const alreadyBooked = (d: LightyearDistribution) => existing.refs.has(d.reference) && !existing.issues?.has(d.reference) &&
    (!conflictedRefs.has(d.reference) || clearedConflictRefs.has(d.reference));

  const distributions = params.rows.map((d): LightyearDistribution => {
    const issue = existing.issues?.get(d.reference);
    if (conflictedRefs.has(d.reference)) return { ...d, fx_review_reason: fxReason("reference_conflict", issue) };
    if (issue) {
      conflictCandidates.set(d.row_index, existing.idsByRef.get(d.reference) ?? []);
      return { ...d, fx_review_reason: fxReason("reference_journal_conflict", issue) };
    }
    if (existing.refs.has(d.reference)) return d;
    if (ownRefCandidates.has(d.row_index)) {
      const mismatch = fxReason("reference_journal_date_mismatch");
      const earlier = d.fx_review_reason;
      return { ...d, fx_review_reason: earlier ? { ...mismatch, message: `${mismatch.message} Also: ${earlier.message}` } : mismatch };
    }
    if (legacyCandidates.has(d.row_index)) return { ...d, fx_review_reason: fxReason("possible_existing_journal") };
    if (incompleteRows.has(d.row_index) && isBookableDistribution(d)) return { ...d, fx_review_reason: fxReason("legacy_check_incomplete") };
    return d;
  });
  const reviewCandidates = mergeCandidateMaps(legacyCandidates, ownRefCandidates, conflictCandidates, params.otherSourceCandidates ?? new Map());
  for (const d of distributions) {
    const reason = d.fx_review_reason;
    const ids = reviewCandidates.get(d.row_index);
    if (ids && reason && (reason.code === "possible_existing_journal" || reason.code === "reference_journal_date_mismatch" || reason.code === "reference_journal_conflict" ||
        reason.code === "lightyear_other_source_journal")) {
      warnings.push(`${distributionWarning(d.reference, reason)} Candidate journal id(s): ${ids.join(", ")}.`);
    } else if (reason?.code === "legacy_check_incomplete") {
      warnings.push(distributionWarning(d.reference, reason));
    }
  }
  dropBookedReviewWarnings(warnings, distributions.filter(d => !isBookableDistribution(d) && alreadyBooked(d)));
  return { distributions, alreadyBooked, reviewCandidates };
}

/** Union of candidate-id maps keyed by row_index (ids ascending). */
function mergeCandidateMaps(...maps: ReadonlyArray<ReadonlyMap<number, number[]>>): Map<number, number[]> {
  const merged = new Map<number, number[]>();
  for (const map of maps) {
    for (const [row, ids] of map) merged.set(row, [...new Set([...(merged.get(row) ?? []), ...ids])].sort((a, b) => a - b));
  }
  return merged;
}

export function distributionManualResult(
  distribution: LightyearDistribution,
  reviewCandidates?: ReadonlyMap<number, number[]>,
): Record<string, unknown> {
  const code = distribution.fx_review_reason?.code;
  const candidates = code === "possible_existing_journal" || code === "reference_journal_date_mismatch" || code === "reference_conflict" ||
      code === "reference_journal_conflict" || code === "lightyear_other_source_journal"
    ? reviewCandidates?.get(distribution.row_index)
    : undefined;
  return {
    ...distributionSourceFields(distribution),
    status: "manual_review",
    review_reason: distribution.fx_review_reason,
    ...(candidates ? { candidate_journal_ids: candidates } : {}),
  };
}

export function distributionPostings(dist: LightyearDistribution, params: Pick<DistributionsProjectionParams,
  "broker_account" | "broker_dimension_id" | "income_account" | "interest_account" | "fund_distribution_account" | "reward_account" | "tax_account" | "fee_account">): LyPosting[] {
  const {
    broker_account, broker_dimension_id, income_account, interest_account,
    fund_distribution_account, reward_account, tax_account, fee_account,
  } = params;
  const { net_eur: netEur, tax_eur: taxEur, fee_eur: feeEur, gross_eur: grossEur } = dist;
  if (netEur === null || taxEur === null || feeEur === null || grossEur === null) return [];
  const brokerDim = broker_dimension_id ? { accounts_dimensions_id: broker_dimension_id } : {};
  const postings: LyPosting[] = [];
  if (netEur > 0) postings.push({ accounts_id: broker_account, ...brokerDim, type: "D", amount: netEur });
  if (taxEur > 0 && tax_account) postings.push({ accounts_id: tax_account, type: "D", amount: taxEur });
  if (feeEur > 0) postings.push({ accounts_id: fee_account, type: "D", amount: feeEur });
  const creditAccount = dist.type === "Reward" ? reward_account
    : dist.type === "Interest" ? interest_account
      : dist.type === "Distribution" ? fund_distribution_account
        : income_account;
  postings.push({ accounts_id: creditAccount, type: "C", amount: grossEur });
  return postings;
}

export function computeDistributionsProjection(params: DistributionsProjectionParams): DistributionsProjection {
  const existingRefs = params.existing.refs;
  const warnings: string[] = [...params.seedWarnings];
  const { distributions, alreadyBooked, reviewCandidates } = routeDistributionReviews({
    rows: params.distributions,
    existing: params.existing,
    conflictedRefs: params.conflictedRefs,
    ownRefCandidates: params.ownRefCandidates ?? new Map(),
    legacyCandidates: params.legacyCandidates ?? new Map(),
    incompleteRows: params.legacyCheckIncomplete ?? new Set(),
    otherSourceCandidates: params.otherSourceCandidates,
    warnings,
  });
  const bookable = distributions.filter(isBookableDistribution);
  const reviewed = distributions.filter(distribution => !isBookableDistribution(distribution) && !alreadyBooked(distribution));

  const seenRefs = new Set<string>();
  const newDist: LightyearDistribution[] = [];
  const duplicates: LightyearDistribution[] = [];
  for (const d of distributions) {
    if (!isBookableDistribution(d)) {
      if (alreadyBooked(d)) duplicates.push(d);
      continue;
    }
    if (existingRefs.has(d.reference) || seenRefs.has(d.reference)) duplicates.push(d);
    else { seenRefs.add(d.reference); newDist.push(d); }
  }
  const newSet = new Set(newDist.map(distribution => distribution.row_index));

  const commands: DistributionCommand[] = [];
  const manualResults: Array<Record<string, unknown>> = [];
  for (const dist of distributions) {
    if (!isBookableDistribution(dist)) {
      if (!alreadyBooked(dist)) manualResults.push(distributionManualResult(dist, reviewCandidates));
      continue;
    }
    if (!newSet.has(dist.row_index)) continue;
    const netEur = dist.net_eur;
    const taxEur = dist.tax_eur;
    const feeEur = dist.fee_eur;
    const grossEur = dist.gross_eur;
    if (netEur === null || taxEur === null || feeEur === null || grossEur === null) continue;
    const postings = distributionPostings(dist, params);
    const title = dist.ticker
      ? `Lightyear tulu: ${dist.ticker} (${dist.isin})`
      : `Lightyear tulu: ${dist.type === "Reward" ? "boonus" : "intress"}`;
    commands.push({
      reference: dist.reference,
      ...(dist.fx_provenance?.source === "statement_conversion"
        ? { conversion_reference: dist.fx_provenance.conversion_reference } : {}),
      date: dist.date,
      title,
      postings,
      sourceFields: distributionSourceFields(dist),
      auditSummary: `Lightyear distribution: ${dist.ticker || "interest"} gross ${grossEur} EUR`,
      reviewProjection: stripUndefinedDeep({
        reference: dist.reference, ticker: dist.ticker, isin: dist.isin, date: dist.date,
        currency: dist.currency, gross_eur: grossEur, net_eur: netEur, tax_eur: taxEur, fee_eur: feeEur,
        fx_provenance: canonicalFxProvenance(dist.fx_provenance) ?? undefined,
        usd_pool_logged: params.poolEvents?.has(dist.row_index) ? true : undefined,
      }) as PlanRecord,
      fxProvenance: canonicalFxProvenance(dist.fx_provenance),
      ...(params.poolEvents?.has(dist.row_index) ? { poolEvent: params.poolEvents.get(dist.row_index)! } : {}),
    });
  }

  return {
    commands, manualResults,
    reviewedInOrder: reviewed,
    distributionsInOrder: distributions,
    newSet, duplicates, reviewCandidates,
    warnings,
    totalDistributions: distributions.length,
    bookableCount: bookable.length,
    reviewRequired: reviewed.length,
  };
}
