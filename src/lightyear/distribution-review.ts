import type { DistributionsProjection } from "./distribution-projection.js";
import type { PlanRecord } from "../plan-store.js";
import { canonicalPlanJson } from "../plan-canonicalization.js";
import {
  LIGHTYEAR_DISTRIBUTION_CREATE_CATEGORY,
  lightyearDistributionCommandId,
  type LightyearPlanReviewCommand,
} from "../tools/lightyear-plan.js";
import { reviewProjectionWithPostings } from "./review-postings.js";

export function distributionsFingerprint(projection: DistributionsProjection, normalizedArgs: PlanRecord): string {
  return canonicalPlanJson({
    normalized_args: normalizedArgs,
    commands: projection.commands.map((command, index) => ({
      id: lightyearDistributionCommandId(index),
      reference: command.reference,
      title: command.title,
      postings: command.postings,
      fx_provenance: command.fxProvenance,
      ...(command.poolEvent ? { usd_pool_event: { ts: command.poolEvent.ts, usd_cents: command.poolEvent.usd_cents, eur_cents: command.poolEvent.eur_cents } } : {}),
    })),
    manual_review: projection.manualResults.map(row => ({
      reference: row.reference,
      review_reason: (row.review_reason as { code?: string } | null)?.code ?? null,
      ...(row.candidate_journal_ids !== undefined ? { candidate_journal_ids: row.candidate_journal_ids } : {}),
    })),
    duplicates: projection.duplicates.map(d => ({ reference: d.reference, date: d.date })),
  });
}

export function distributionsReviewCommands(projection: DistributionsProjection): LightyearPlanReviewCommand[] {
  return projection.commands.map((command, index) => ({
    id: lightyearDistributionCommandId(index),
    category: LIGHTYEAR_DISTRIBUTION_CREATE_CATEGORY,
    reviewProjection: reviewProjectionWithPostings(command),
  }));
}
