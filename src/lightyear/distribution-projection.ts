import type { EntryQuestion } from "./coverage.js";
import type { LyPosting } from "./projection-types.js";
import type { PlanRecord } from "../plan-store.js";
import { isBookableDistribution, type LightyearDistribution } from "./distribution-extraction.js";
import type { DistributionFxProvenance } from "./fx.js";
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
}

export interface DistributionsProjection {
  commands: DistributionCommand[];
  manualResults: Array<Record<string, unknown>>;
  distributionsInOrder: LightyearDistribution[];
  newSet: Set<number>;
  duplicates: LightyearDistribution[];
  warnings: string[];
  totalDistributions: number;
  bookableCount: number;
  reviewRequired: number;
  /** The entries that book the rows of `duplicates`. */
  booked: ReadonlyMap<string, number[]>;
  /** Questions about entries made by hand. */
  ownEntries?: EntryQuestion[];
}

interface DistributionsProjectionParams {
  distributions: LightyearDistribution[];
  /** Income that something books already: reference → journals. */
  booked: ReadonlyMap<string, number[]>;
  seedWarnings: string[];
  broker_account: number;
  broker_dimension_id?: number;
  income_account: number;
  interest_account: number;
  fund_distribution_account: number;
  reward_account: number;
  tax_account?: number;
  fee_account: number;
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

export function distributionManualResult(distribution: LightyearDistribution): Record<string, unknown> {
  return {
    ...distributionSourceFields(distribution),
    status: "manual_review",
    review_reason: distribution.fx_review_reason,
    ...(distribution.candidate_journal_ids ? { candidate_journal_ids: distribution.candidate_journal_ids } : {}),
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

export function distributionTitle({ ticker, isin, type }: Pick<LightyearDistribution, "ticker" | "isin" | "type">): string {
  return `Lightyear tulu: ${ticker ? `${ticker} (${isin})` : type === "Reward" ? "boonus" : "intress"}`;
}

export function computeDistributionsProjection(params: DistributionsProjectionParams): DistributionsProjection {
  const { distributions, booked } = params, warnings = [...params.seedWarnings], alreadyBooked = (d: LightyearDistribution) => booked.has(d.reference);
  dropBookedReviewWarnings(warnings, distributions.filter(alreadyBooked));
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
    if (booked.has(d.reference) || seenRefs.has(d.reference)) duplicates.push(d);
    else { seenRefs.add(d.reference); newDist.push(d); }
  }
  const newSet = new Set(newDist.map(distribution => distribution.row_index));

  const commands: DistributionCommand[] = [];
  const manualResults: Array<Record<string, unknown>> = [];
  for (const dist of distributions) {
    if (!isBookableDistribution(dist)) {
      if (!alreadyBooked(dist)) manualResults.push(distributionManualResult(dist));
      continue;
    }
    if (!newSet.has(dist.row_index)) continue;
    const netEur = dist.net_eur;
    const taxEur = dist.tax_eur;
    const feeEur = dist.fee_eur;
    const grossEur = dist.gross_eur;
    if (netEur === null || taxEur === null || feeEur === null || grossEur === null) continue;
    const postings = distributionPostings(dist, params);
    const title = distributionTitle(dist);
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
      }) as PlanRecord,
      fxProvenance: canonicalFxProvenance(dist.fx_provenance),
    });
  }

  return {
    commands, manualResults,
    distributionsInOrder: distributions,
    newSet, duplicates, booked,
    warnings,
    totalDistributions: distributions.length,
    bookableCount: bookable.length,
    reviewRequired: reviewed.length,
  };
}
