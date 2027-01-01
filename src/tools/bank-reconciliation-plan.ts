import {
  type PlanExecutionCommandSpec,
  type PlanReviewCommand,
} from "./plan-module-core.js";
import type { PlanExecutionReport, PlanFailureDetail } from "../plan-execution.js";

// The plan domain string that binds a reviewed reconciliation dry run to its
// execute. Both the exact-invoice-match confirm path and the inter-account
// transfer path issue/consume under this one domain, distinguished by the
// enumerated command fingerprint stored in the plan's private payload.
export const BANK_RECONCILIATION_PLAN_DOMAIN = "bank_reconciliation";

export const RECON_UPDATE_CLIENT_CATEGORY = "reconcile_update_client";
export const RECON_CONFIRM_INVOICE_CATEGORY = "reconcile_confirm_invoice";
export const RECON_CONFIRM_TRANSFER_CATEGORY = "reconcile_confirm_transfer";
export const RECON_DELETE_DUPLICATE_CATEGORY = "reconcile_delete_duplicate";
export const RECON_DELETE_PROPOSED_MIRROR_CATEGORY = "reconcile_delete_proposed_mirror";

/** Stable, transaction-identity-derived command ids. Deterministic across dry run and execute. */
export function reconClientUpdateCommandId(transactionId: number): string {
  return `recon-update-client-tx-${transactionId}`;
}
export function reconInvoiceConfirmCommandId(transactionId: number): string {
  return `recon-confirm-invoice-tx-${transactionId}`;
}
export function reconTransferConfirmCommandId(transactionId: number): string {
  return `recon-confirm-transfer-tx-${transactionId}`;
}
export function reconDeleteDuplicateCommandId(transactionId: number): string {
  return `recon-delete-duplicate-tx-${transactionId}`;
}
export function reconDeleteProposedMirrorCommandId(transactionId: number): string {
  return `recon-delete-proposed-mirror-tx-${transactionId}`;
}

/** Executed-run outcome of one planned item (a confirm with its client update, a mirror delete). */
export type ReconItemStatus = "confirmed" | "failed" | "indeterminate" | "not_attempted";
/** Error-row code of a planned item that did not complete (its outcome is in `execution_status`). */
export const RECON_EXECUTION_INCOMPLETE = "execution_incomplete";
/** Top-level outcome of an executed reconciliation run. */
export type ReconExecutionStatus = "completed" | "partial";

export interface ReconItemOutcome {
  readonly status: ReconItemStatus;
  /** The failing step's code (failed / indeterminate), or the code the run stopped on (not_attempted). */
  readonly code?: string;
  /** Plain reason, set for every status but confirmed. */
  readonly reason?: string;
  /** failed / indeterminate: the failing step's sanitized cause (HTTP status, error code, wrapped upstream message). */
  readonly failure_detail?: PlanFailureDetail;
}

/**
 * One planned item's outcome from the execution report. `commandIds` are the
 * item's commands in plan order, the item's own write last (e.g. client update,
 * then confirm): the item counts as done only when that last command completed.
 */
export function reconItemOutcome(report: PlanExecutionReport, transactionId: number, commandIds: readonly string[]): ReconItemOutcome {
  const partitions = report.command_partitions;
  const last = commandIds[commandIds.length - 1];
  if (partitions.completed.some(item => item.command_id === last)) return { status: "confirmed" };
  for (const id of commandIds) {
    const failed = partitions.failed.find(item => item.command_id === id);
    if (failed) {
      const code = failed.code ?? "failed";
      return { status: "failed", code,
        // Drift: the row or its evidence changed since the preview, so its current state is not known here.
        reason: report.stop_reason?.category === "plan_drift" && report.stop_reason.command_id === failed.command_id
          ? `Transaction ${transactionId}: step ${failed.command_id} stopped (${code}). This run did not book it. Re-read it: it may have been confirmed or changed elsewhere, and its client may already be updated. Then run a fresh dry run.`
          : `Transaction ${transactionId} was not booked: step ${failed.command_id} failed (${code}). It is still unconfirmed; run a fresh dry run before retrying.`,
        ...(failed.failure_detail ? { failure_detail: failed.failure_detail } : {}) };
    }
    const unknown = partitions.indeterminate.find(item => item.command_id === id);
    if (unknown) {
      const code = unknown.code ?? "mutation_outcome_unknown";
      return { status: "indeterminate", code,
        reason: `Transaction ${transactionId}: the outcome of step ${unknown.command_id} is unknown (${code}). Re-read the transaction and its journals before anything else; do not retry automatically.`,
        ...(unknown.failure_detail ? { failure_detail: unknown.failure_detail } : {}) };
    }
  }
  const stop = report.stop_reason;
  return { status: "not_attempted", ...(stop ? { code: stop.code } : {}),
    reason: `Transaction ${transactionId} was not attempted${stop ? `: the run stopped earlier at ${stop.command_id} (${stop.code})` : ""}. It is still unconfirmed; run a fresh dry run before retrying.` };
}

export type ReconciliationReviewCommand = PlanReviewCommand;

/**
 * PLANNER: assemble the immutable execution-plan input for a reviewed
 * reconciliation dry run. The drift `fingerprint` is kept in `privatePayload`,
 * stripped from every public/inspect view so the review page cannot leak it.
 */
export { buildExecutionPlanInput as buildReconciliationExecutionPlanInput } from "./plan-module-core.js";

/**
 * EXECUTOR command spec. `prepare` rechecks this command's preconditions against
 * a fresh read immediately before its own `mutate`; the tracker stops at the
 * first drift, failure, or indeterminate outcome (no match substitution).
 */
export type ReconciliationExecutionCommand = PlanExecutionCommandSpec;

/**
 * EXECUTOR: drive the reviewed reconciliation commands through the shared
 * plan-execution tracker in the exact enumerated order. The plan-data command
 * list handed to the tracker carries no closures; `prepare`/`mutate` dispatch by
 * position into the spec list.
 */
export { executePlanCommandSpecs as executeReconciliationCommands } from "./plan-module-core.js";
