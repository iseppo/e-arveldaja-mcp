import { createHash } from "node:crypto";
import type { TradeResultRow, TradesProjection } from "./trade-projection.js";
import type { PlanRecord } from "../plan-store.js";
import { canonicalPlanJson } from "../plan-canonicalization.js";
import { stripSandboxMarkers } from "../sandbox-markers.js";
import {
  LIGHTYEAR_TRADE_CREATE_CATEGORY,
  lightyearTradeCommandId,
  type LightyearPlanReviewCommand,
} from "../tools/lightyear-plan.js";
import { reviewProjectionWithPostings } from "./review-postings.js";

/** A digest, because it is only compared and a plan holds a limited amount of text. */
export function tradesFingerprint(projection: TradesProjection, normalizedArgs: PlanRecord): string {
  return createHash("sha256").update(canonicalPlanJson({
    normalized_args: normalizedArgs,
    ...(projection.cost_basis ? { cost_basis: projection.cost_basis } : {}),
    ...(projection.methodChange ? { method_change: projection.methodChange } : {}),
    ...(projection.costMethod ? { cost_method: projection.costMethod as unknown as PlanRecord } : {}),
    accounts: projection.accounts,
    ...(projection.poolOpening ? { usd_pool_opening: projection.poolOpening as unknown as PlanRecord } : {}),
    commands: projection.commands.map((command, index) => ({
      id: lightyearTradeCommandId(index),
      reference: command.reference,
      type: command.tradeType,
      title: command.title,
      postings: command.postings,
      ...(command.prior_orders_sha256 ? { prior_orders_sha256: command.prior_orders_sha256 } : {}),
      ...(command.position_checkpoint ? { position_checkpoint: command.position_checkpoint } : {}),
      ...(command.conversion_reference ? { conversion_reference: command.conversion_reference } : {}),
      ...(command.monthly ? { monthly_summary: command.monthly } : {}),
      ...(command.mixed ? { mixed: command.mixed } : {}),
      ...(command.cost_basis ? { cost_basis: command.cost_basis } : {}),
      ...(command.pool ? { pool: command.pool } : {}),
    })),
    skipped: projection.planned
      .filter((row): row is { kind: "result"; row: TradeResultRow } => row.kind === "result")
      .map(row => ({
        reference: row.row.reference, status: row.row.status, skip_reason: row.row.skip_reason && stripSandboxMarkers(row.row.skip_reason),
        ...(row.row.candidate_journal_ids !== undefined ? { candidate_journal_ids: row.row.candidate_journal_ids } : {}),
      })),
    duplicates: projection.duplicates,
  })).digest("hex");
}

export function tradesReviewCommands(projection: TradesProjection): LightyearPlanReviewCommand[] {
  return projection.commands.map((command, index) => ({
    id: lightyearTradeCommandId(index),
    category: LIGHTYEAR_TRADE_CREATE_CATEGORY,
    reviewProjection: reviewProjectionWithPostings(command),
  }));
}
