import type { TradeResultRow, TradesProjection } from "./trade-projection.js";
import type { PlanRecord } from "../plan-store.js";
import { canonicalPlanJson } from "../plan-canonicalization.js";
import {
  LIGHTYEAR_TRADE_CREATE_CATEGORY,
  lightyearTradeCommandId,
  type LightyearPlanReviewCommand,
} from "../tools/lightyear-plan.js";
import { reviewProjectionWithPostings } from "./review-postings.js";

export function tradesFingerprint(projection: TradesProjection, normalizedArgs: PlanRecord): string {
  return canonicalPlanJson({
    normalized_args: normalizedArgs,
    accounts: projection.accounts,
    commands: projection.commands.map((command, index) => ({
      id: lightyearTradeCommandId(index),
      reference: command.reference,
      type: command.tradeType,
      title: command.title,
      postings: command.postings,
      ...(command.pool ? { pool: command.pool } : {}),
    })),
    skipped: projection.planned
      .filter((row): row is { kind: "result"; row: TradeResultRow } => row.kind === "result")
      .map(row => ({
        reference: row.row.reference, status: row.row.status, skip_reason: row.row.skip_reason,
        ...(row.row.candidate_journal_ids !== undefined ? { candidate_journal_ids: row.row.candidate_journal_ids } : {}),
      })),
    duplicates: projection.duplicates,
  });
}

export function tradesReviewCommands(projection: TradesProjection): LightyearPlanReviewCommand[] {
  return projection.commands.map((command, index) => ({
    id: lightyearTradeCommandId(index),
    category: LIGHTYEAR_TRADE_CREATE_CATEGORY,
    reviewProjection: reviewProjectionWithPostings(command),
  }));
}
