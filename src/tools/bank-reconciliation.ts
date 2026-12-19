import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { takeLhvMcpTip, type LhvMcpTip } from "../lhv/lhv-tip.js";
import { z } from "zod";
import { registerTool } from "../mcp-compat.js";
import { toMcpJson } from "../mcp-json.js";
import { toolError } from "../tool-error.js";
import { getToolExposureConfig, type ToolExposureConfig } from "../config.js";
import { isGranularTool } from "../tool-catalog.js";
import type { ApiContext } from "./crud-tools.js";
import { readOnly, batch } from "../annotations.js";
import { buildWorkflowEnvelope, remapHiddenGranularWorkflowEnvelope, type RemappedWorkflowEnvelope } from "../workflow-response.js";
import { assertRuntimeSafetyContext, type RuntimeSafetyContext } from "../runtime-safety-context.js";
import { createBankReconciliationOperations } from "../banking/reconciliation/operations.js";
import { currentToolProfile, isGuidedProfile } from "../tool-profile.js";
import { BANK_RECONCILIATION_PLAN_DOMAIN, type ReconExecutionStatus } from "./bank-reconciliation-plan.js";
import type { PlanExecutionReport } from "../plan-execution.js";
import type { OperationResultStatus, PublicOperationResultDetail } from "../operation-result-store.js";
import {
  MAX_INTER_ACCOUNT_DATE_GAP_DAYS,
  ReconciliationOperationFailedError,
} from "../banking/reconciliation/executor.js";
import {
  buildInterAccountPayload,
  buildReconExactResultDetailItems,
  buildReconInterAccountResultDetailItems,
  reconPlanError,
  reconPlanErrorPayload,
  renderExactMatchCompact,
  renderExactMatchPayload,
  renderInterAccountCompact,
  renderReconFailure,
  renderSuggestCompact,
  renderSuggestPayload,
  type ReconExactMatchPayload,
  type ReconInterAccountPayload,
  type ReconPlanErrorPayload,
  type ReconSuggestPayload,
} from "../banking/reconciliation/presenter.js";

export type ReconcileBankTransactionsMode =
  | "suggest"
  | "dry_run_auto_confirm"
  | "execute_auto_confirm"
  | "inter_account_dry_run"
  | "execute_inter_account";

/** Every payload the merged tool can nest under `result` on the full surface. */
export type ReconcileBankTransactionsResult =
  | ReconSuggestPayload
  | ReconExactMatchPayload
  | ReconInterAccountPayload
  | ReconPlanErrorPayload;

/** Full-surface (standard/full profile) envelope of reconcile_bank_transactions.
 * `R` names the result payload of the invoked mode; the guided profiles return
 * ReconCompactPayload instead. */
export type ReconcileBankTransactionsPayload<R extends ReconcileBankTransactionsResult = ReconcileBankTransactionsResult> = {
  recommended_entry_point: "reconcile_bank_transactions";
  mode: ReconcileBankTransactionsMode;
  delegated_tool: "reconcile_transactions" | "auto_confirm_exact_matches" | "reconcile_inter_account_transfers";
  delegated_args: Record<string, unknown>;
  /** Execute modes: the run's outcome, lifted from `result.status` ("partial" when any planned item did not complete). */
  status?: ReconExecutionStatus;
  workflow?: RemappedWorkflowEnvelope;
  result: R;
  /** Presentation-only LHV MCP pointer (suggest mode only). */
  tips?: LhvMcpTip[];
};

// Thin adapter. It registers the reconciliation tools, gates the granular
// constituents, and routes each mode to the typed BankReconciliationOperations
// facade (suggest / prepare|execute exact-confirm / prepare|execute inter-account).
// All matching, byte-stable digests, execution safety, and MCP-envelope shaping
// live in the ../banking/reconciliation/* modules. Domain failures reach the
// presenter two ways, mirroring CAMT/Wise: a thrown ReconciliationOperationFailedError
// carries the rich kinds (real plan-store code, plan-drift detail); the simple
// plan_handle_required kind arrives as an OperationOutcome error reprojected below.

// Re-exported for the pure-helper consumers that still import through this
// module (analyze-unconfirmed.ts, the reconciliation test's
// `matchScore`). The definitions now live in the pure ../banking/reconciliation/*
// modules.
export { buildInvoiceIndex, getIndexedCandidates } from "../banking/reconciliation/invoice-index.js";
export { matchScore, getInvoiceMatchEligibility } from "../banking/reconciliation/match-score.js";

const response = (payload: Record<string, unknown>) => ({
  content: [{ type: "text" as const, text: toMcpJson(payload) }],
});

function recordValue(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function numberValue(record: Record<string, unknown>, key: string): number {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export function registerBankReconciliationTools(
  server: McpServer,
  api: ApiContext,
  runtimeSafetyContext: RuntimeSafetyContext,
  exposure: ToolExposureConfig = getToolExposureConfig(),
): void {
  assertRuntimeSafetyContext(runtimeSafetyContext);
  const operations = createBankReconciliationOperations(api, runtimeSafetyContext);

  // Guided profiles receive the token-lean compact reconciliation surface;
  // standard/full keep the byte-identical full envelope.
  const useCompactRecon = (): boolean => isGuidedProfile(currentToolProfile());
  const compactResponse = (payload: { summary: unknown }) => ({
    content: [{ type: "text" as const, text: toMcpJson(payload) }],
  });
  const activeConnectionName = (): string | undefined => {
    try {
      return runtimeSafetyContext.getActiveScope().connectionName;
    } catch {
      return undefined;
    }
  };
  // Execute-only: mint an operation-result handle bound to the just-consumed
  // reconciliation plan so the compact response can reference
  // get_operation_result_page for the full per-row detail. FAIL-SAFE — the
  // confirm already mutated, so a store failure degrades to a compact response
  // without the handle; it never throws and never blocks the completed mutation.
  const issueReconResultHandle = (
    items: PublicOperationResultDetail[],
    planHandle: string | undefined,
    executionReport: PlanExecutionReport,
  ): string | undefined => {
    if (typeof planHandle !== "string" || planHandle.length === 0) return undefined;
    try {
      const status: OperationResultStatus = executionReport.stop_reason == null ? "completed" : "partial";
      return runtimeSafetyContext.operationResultStore.issue({
        operation: BANK_RECONCILIATION_PLAN_DOMAIN,
        status,
        items,
        plan_handle: planHandle,
      });
    } catch {
      return undefined;
    }
  };

  // Constituents fully covered by the merged reconcile_bank_transactions modes
  // (suggest / dry_run_auto_confirm / execute_auto_confirm). They enter
  // tools/list (a fixed per-session token cost) only when
  // EARVELDAJA_EXPOSE_GRANULAR_TOOLS=1. reconcile_inter_account_transfers is
  // never gated: the merged tool has no inter-account execute mode.
  // Limits the invoice-matching modes to named bank rows (e.g. one payment):
  // bound into the reviewed plan's arguments, so execute must resend it unchanged.
  const transactionIdsParam = z.array(z.number().int().positive()).min(1).max(100).optional().describe(
    "Optional: only these bank transaction IDs (1-100) are evaluated; every other pending row is left untouched. Bound into the plan: execute must pass the same list. IDs that are not pending are reported.",
  );

  function registerReconTool<Args extends z.ZodRawShape>(
    name: string,
    description: string,
    paramsSchema: Args,
    annotations: Parameters<typeof registerTool>[4],
    cb: (args: z.infer<z.ZodObject<Args>>, extra: unknown) => unknown,
  ): void {
    if (isGranularTool(name) && !exposure.exposeGranularTools) return;
    registerTool(server, name, description, paramsSchema, annotations, cb);
  }

  registerReconTool("reconcile_transactions",
    "Match unconfirmed bank transactions to open sale/purchase invoices. " +
    "Returns suggested matches with confidence scores and ready-to-use distribution data.",
    {
      min_confidence: z.number().min(0).max(100).optional().describe("Minimum confidence threshold 0-100 (default 50)"),
      block_on_duplicate: z.boolean().optional().describe(
        "Read-only: annotate any match whose cash movement appears already booked by another journal with duplicate_blocked=true. Suggest mode never confirms, so this only labels the row."
      ),
      transaction_ids: transactionIdsParam,
    },
    { ...readOnly, title: "Reconcile Transactions" },
    async ({ min_confidence, block_on_duplicate, transaction_ids }) => {
      const outcome = await operations.suggestMatches({ minConfidence: min_confidence, blockOnDuplicate: block_on_duplicate, transactionIds: transaction_ids });
      if (outcome.ok) return response(renderSuggestPayload(outcome.value));
      return reconPlanError(outcome.error.code, outcome.error.message);
    }
  );

  registerReconTool("auto_confirm_exact_matches",
    "Batch-confirm bank transactions with a single high-confidence match (>=90, or ref_number_exact: exact EUR amount + the reference of exactly one open unpaid invoice + a signed direction matching the invoice kind, or document_reference_exact: exact EUR amount + a verified outgoing CAMT direction + payment text naming exactly one open unpaid purchase invoice by its number or order number, or payment_text_invoice_number: payment text naming by its number exactly one open EUR invoice of the payee for the exact amount + a verified direction, while the bank reference identifies no other unpaid invoice, or foreign_amount_exact: an owner-reviewed Wise foreign amount equal to one open unpaid foreign-currency purchase invoice of the payee; the invoice row is its EUR base and the difference, up to max(1.00 EUR, 3% of the base), an exchange gain/loss row to the FX account). DRY RUN by default — the dry run returns a plan_handle enumerating the reviewed confirms; execute=true REQUIRES that handle and confirms exactly the reviewed set.",
    {
      execute: z.boolean().optional().describe("Actually confirm transactions (default false = dry run)"),
      min_confidence: z.number().min(0).max(100).optional().describe("Minimum confidence (default 90). Above 90, ref_number_exact, document_reference_exact, payment_text_invoice_number and foreign_amount_exact no longer admit rows; the conflict checks (a structured reference or payment text naming another invoice, or several) still hold rows for review."),
      block_on_duplicate: z.boolean().optional().describe(
        "Refuse (partition out of the confirm set) any exact match whose cash movement appears already booked by another journal (an available cross-mechanism duplicate scan finds a suspect). Default false = advisory only."
      ),
      plan_handle: z.string().optional().describe("Execution-plan handle from the reviewed dry run. Required for execute=true."),
      transaction_ids: transactionIdsParam,
    },
    { ...batch, title: "Auto-Confirm Bank Matches" },
    async ({ execute, min_confidence, block_on_duplicate, plan_handle, transaction_ids }) => {
      try {
        if (execute !== true) {
          const outcome = await operations.prepareExactConfirm({ minConfidence: min_confidence, blockOnDuplicate: block_on_duplicate, transactionIds: transaction_ids });
          if (outcome.ok) return response(renderExactMatchPayload({ mode: "DRY_RUN", projection: outcome.value.projection, planHandle: outcome.value.planHandle }));
          return reconPlanError(outcome.error.code, outcome.error.message);
        }
        const outcome = await operations.executeExactConfirm({ minConfidence: min_confidence, blockOnDuplicate: block_on_duplicate, planHandle: plan_handle, transactionIds: transaction_ids });
        if (outcome.ok) return response(renderExactMatchPayload({ mode: "EXECUTED", projection: outcome.value.projection, executionReport: outcome.value.executionReport, ledgerChecks: outcome.value.ledgerChecks }));
        return reconPlanError(outcome.error.code, outcome.error.message);
      } catch (error) {
        if (error instanceof ReconciliationOperationFailedError) return renderReconFailure(error.failure);
        throw error;
      }
    }
  );

  registerReconTool("reconcile_inter_account_transfers",
    "Match own-account bank transfers. DUPLICATE-SAFE: skips transfers already journalized from the other side. DRY RUN by default returns a plan_handle enumerating the reviewed confirms/deletes; execute=true REQUIRES that handle and runs exactly the reviewed set. For one-sided transfers with 2+ possible targets, pass target_accounts_dimensions_id.",
    {
      execute: z.boolean().optional().describe("Actually confirm matched pairs (default false = dry run)"),
      max_date_gap: z.number().int().min(0).max(MAX_INTER_ACCOUNT_DATE_GAP_DAYS).optional()
        .describe(`Maximum days between C and D transaction dates (default 1, max ${MAX_INTER_ACCOUNT_DATE_GAP_DAYS})`),
      target_accounts_dimensions_id: z.number().optional().describe(
        "For one-sided transfers (no matching D/C pair), specify the target bank account dimension ID. " +
        "Required when there are 3+ bank accounts and counterparty IBAN is missing."
      ),
      delete_proposed_mirrors: z.boolean().optional().describe(
        "Inter-account only, opt-in: bind each proposed mirror deletion (a PROJECT row already journalized from the other account side) into the dry-run plan; execute deletes only rows still matching the reviewed identity. Resend the same value at execute."
      ),
      keep_side: z.enum(["outgoing", "incoming"]).optional().describe(
        "Inter-account only: which leg of a matched transfer pair is confirmed (the other is deleted). Default outgoing. incoming requires a checksum-verified incoming CAMT marker on that leg, else the pair goes to ambiguous_pairs (direction_unresolved). Resend the same value at execute."
      ),
      plan_handle: z.string().optional().describe("Execution-plan handle from the reviewed dry run. Required for execute=true."),
    },
    { ...batch, title: "Reconcile Inter-Account Transfers" },
    async ({ execute, max_date_gap, target_accounts_dimensions_id, delete_proposed_mirrors, keep_side, plan_handle }) => {
      const input = { maxDateGap: max_date_gap, targetAccountsDimensionsId: target_accounts_dimensions_id, deleteProposedMirrors: delete_proposed_mirrors, keepSide: keep_side };
      const compact = useCompactRecon();
      const connectionName = activeConnectionName();
      try {
        if (execute !== true) {
          const outcome = await operations.prepareInterAccount(input);
          if (!outcome.ok) return reconPlanError(outcome.error.code, outcome.error.message);
          return compact
            ? compactResponse(renderInterAccountCompact({ mode: "DRY_RUN", match: outcome.value.match, planHandle: outcome.value.planHandle, connectionName, maxDateGap: max_date_gap, targetAccountsDimensionsId: target_accounts_dimensions_id, deleteProposedMirrors: delete_proposed_mirrors, keepSide: keep_side }))
            : response(buildInterAccountPayload({ mode: "DRY_RUN", match: outcome.value.match, planHandle: outcome.value.planHandle }));
        }
        const outcome = await operations.executeInterAccount({ ...input, planHandle: plan_handle });
        if (!outcome.ok) return reconPlanError(outcome.error.code, outcome.error.message);
        if (!compact) return response(buildInterAccountPayload({ mode: "EXECUTED", match: outcome.value.match, executionReport: outcome.value.executionReport }));
        const operationHandle = issueReconResultHandle(
          buildReconInterAccountResultDetailItems(outcome.value.match),
          plan_handle,
          outcome.value.executionReport,
        );
        return compactResponse(renderInterAccountCompact({ mode: "EXECUTED", match: outcome.value.match, executionReport: outcome.value.executionReport, operationHandle, connectionName }));
      } catch (error) {
        if (error instanceof ReconciliationOperationFailedError) return renderReconFailure(error.failure);
        throw error;
      }
    }
  );

  registerTool(server, "reconcile_bank_transactions",
    "Merged bank reconciliation entry point. Use mode='suggest' for invoice-match suggestions, mode='dry_run_auto_confirm' or mode='execute_auto_confirm' for exact invoice matches (confidence >= 90, or the ref_number_exact rule: the reference of exactly one open unpaid EUR invoice + the exact EUR amount + a proven direction matching the invoice kind, or the document_reference_exact rule: payment text naming exactly one open unpaid EUR purchase invoice by its number or order number + the exact amount + a verified outgoing CAMT direction, or the payment_text_invoice_number rule: payment text naming by its number the payee's one open EUR invoice for the exact amount + a verified direction, the bank reference naming no other unpaid invoice, or the foreign_amount_exact rule: an owner-reviewed Wise foreign amount equal to the payee's one open unpaid foreign-currency purchase invoice, confirmed at the invoice's EUR base plus an exchange gain/loss row to the FX account; such rows keep their lower confidence and carry auto_confirm_rule), mode='inter_account_dry_run' for own-account transfer detection, and mode='execute_inter_account' (REQUIRES the plan_handle from the dry run) to reconcile the reviewed inter-account transfers.",
    {
      mode: z.enum(["suggest", "dry_run_auto_confirm", "execute_auto_confirm", "inter_account_dry_run", "execute_inter_account"])
        .optional()
        .describe("Workflow phase to run. Defaults to suggest."),
      min_confidence: z.number().min(0).max(100).optional().describe("Minimum confidence threshold for invoice matching modes (auto-confirm default 90). Above 90, ref_number_exact, document_reference_exact, payment_text_invoice_number and foreign_amount_exact no longer admit rows; the conflict checks (a structured reference or payment text naming another invoice, or several) still hold rows for review."),
      max_date_gap: z.number().int().min(0).max(MAX_INTER_ACCOUNT_DATE_GAP_DAYS).optional()
        .describe(`Maximum days between inter-account transfer legs (default 1, max ${MAX_INTER_ACCOUNT_DATE_GAP_DAYS}).`),
      target_accounts_dimensions_id: z.number().optional().describe(
        "For inter_account_dry_run one-sided transfers, specify the target bank account dimension ID when it cannot be inferred."
      ),
      delete_proposed_mirrors: z.boolean().optional().describe(
        "Inter-account only, opt-in: bind each proposed mirror deletion (a PROJECT row already journalized from the other account side) into the dry-run plan; execute deletes only rows still matching the reviewed identity. Resend the same value at execute."
      ),
      keep_side: z.enum(["outgoing", "incoming"]).optional().describe(
        "Inter-account only: which leg of a matched transfer pair is confirmed (the other is deleted). Default outgoing. incoming requires a checksum-verified incoming CAMT marker on that leg, else the pair goes to ambiguous_pairs (direction_unresolved). Resend the same value at execute."
      ),
      block_on_duplicate: z.boolean().optional().describe(
        "For the invoice-matching modes (suggest / dry_run_auto_confirm / execute_auto_confirm): refuse (or, in suggest, flag) an exact match whose cash movement appears already booked by another journal. Default false = advisory only."
      ),
      transaction_ids: transactionIdsParam.describe(
        "Optional, for suggest / dry_run_auto_confirm / execute_auto_confirm: only these bank transaction IDs (1-100) are evaluated, e.g. one payment; every other pending row is left untouched. Bound into the plan: execute_auto_confirm must pass the same list. IDs that are not pending are reported.",
      ),
      plan_handle: z.string().optional().describe(
        "Execution-plan handle from the reviewed dry run. Required for mode='execute_auto_confirm' and mode='execute_inter_account', and forwarded to the executor."
      ),
    },
    { ...batch, title: "Reconcile Bank Transactions" },
    async ({ mode, min_confidence, max_date_gap, target_accounts_dimensions_id, delete_proposed_mirrors, keep_side, block_on_duplicate, plan_handle, transaction_ids }) => {
      const selectedMode = mode ?? "suggest";
      const transactionIds = transaction_ids;
      const idsArg = transaction_ids !== undefined ? { transaction_ids } : {};
      if (transaction_ids !== undefined && (selectedMode === "inter_account_dry_run" || selectedMode === "execute_inter_account")) {
        return toolError({
          error_code: "invalid_arguments",
          error: `transaction_ids applies only to mode='suggest', 'dry_run_auto_confirm' and 'execute_auto_confirm', not to mode='${selectedMode}'.`,
          note: "Nothing was written.",
        });
      }

      // Guided surface: emit the token-lean compact operation summary and return
      // early. Rich domain failures still surface as the full non-mutating error
      // envelope (mirroring CAMT/Wise), so the compact path only handles success.
      if (useCompactRecon()) {
        const connectionName = activeConnectionName();
        try {
          switch (selectedMode) {
            case "dry_run_auto_confirm": {
              const outcome = await operations.prepareExactConfirm({ minConfidence: min_confidence, blockOnDuplicate: block_on_duplicate, transactionIds });
              if (!outcome.ok) return reconPlanError(outcome.error.code, outcome.error.message);
              return compactResponse(renderExactMatchCompact({ mode: "DRY_RUN", projection: outcome.value.projection, planHandle: outcome.value.planHandle, connectionName, minConfidence: min_confidence, blockOnDuplicate: block_on_duplicate, transactionIds }));
            }
            case "execute_auto_confirm": {
              const outcome = await operations.executeExactConfirm({ minConfidence: min_confidence, blockOnDuplicate: block_on_duplicate, planHandle: plan_handle, transactionIds });
              if (!outcome.ok) return reconPlanError(outcome.error.code, outcome.error.message);
              const operationHandle = issueReconResultHandle(
                buildReconExactResultDetailItems(outcome.value.projection, outcome.value.executionReport),
                plan_handle,
                outcome.value.executionReport,
              );
              return compactResponse(renderExactMatchCompact({ mode: "EXECUTED", projection: outcome.value.projection, executionReport: outcome.value.executionReport, ledgerChecks: outcome.value.ledgerChecks, operationHandle, connectionName, blockOnDuplicate: block_on_duplicate }));
            }
            case "inter_account_dry_run": {
              const outcome = await operations.prepareInterAccount({ maxDateGap: max_date_gap, targetAccountsDimensionsId: target_accounts_dimensions_id, deleteProposedMirrors: delete_proposed_mirrors, keepSide: keep_side });
              if (!outcome.ok) return reconPlanError(outcome.error.code, outcome.error.message);
              return compactResponse(renderInterAccountCompact({ mode: "DRY_RUN", match: outcome.value.match, planHandle: outcome.value.planHandle, connectionName, maxDateGap: max_date_gap, targetAccountsDimensionsId: target_accounts_dimensions_id, deleteProposedMirrors: delete_proposed_mirrors, keepSide: keep_side }));
            }
            case "execute_inter_account": {
              const outcome = await operations.executeInterAccount({ maxDateGap: max_date_gap, targetAccountsDimensionsId: target_accounts_dimensions_id, deleteProposedMirrors: delete_proposed_mirrors, keepSide: keep_side, planHandle: plan_handle });
              if (!outcome.ok) return reconPlanError(outcome.error.code, outcome.error.message);
              const operationHandle = issueReconResultHandle(
                buildReconInterAccountResultDetailItems(outcome.value.match),
                plan_handle,
                outcome.value.executionReport,
              );
              return compactResponse(renderInterAccountCompact({ mode: "EXECUTED", match: outcome.value.match, executionReport: outcome.value.executionReport, operationHandle, connectionName }));
            }
            default: {
              const outcome = await operations.suggestMatches({ minConfidence: min_confidence, blockOnDuplicate: block_on_duplicate, transactionIds });
              if (!outcome.ok) return reconPlanError(outcome.error.code, outcome.error.message);
              // §7: presentation-only LHV MCP pointer on the read-only suggest mode.
              const tips = await takeLhvMcpTip(api);
              return compactResponse({ ...renderSuggestCompact(outcome.value, { connectionName, transactionIds }), ...(tips !== undefined ? { tips } : {}) });
            }
          }
        } catch (error) {
          if (error instanceof ReconciliationOperationFailedError) return renderReconFailure(error.failure);
          throw error;
        }
      }

      let delegatedTool: ReconcileBankTransactionsPayload["delegated_tool"];
      let delegatedArgs: Record<string, unknown>;

      switch (selectedMode) {
        case "suggest":
          delegatedTool = "reconcile_transactions";
          delegatedArgs = {
            ...(min_confidence !== undefined ? { min_confidence } : {}),
            ...(block_on_duplicate !== undefined ? { block_on_duplicate } : {}),
            ...idsArg,
          };
          break;
        case "dry_run_auto_confirm":
          delegatedTool = "auto_confirm_exact_matches";
          delegatedArgs = {
            execute: false,
            ...(min_confidence !== undefined ? { min_confidence } : {}),
            ...(block_on_duplicate !== undefined ? { block_on_duplicate } : {}),
            ...idsArg,
          };
          break;
        case "execute_auto_confirm":
          delegatedTool = "auto_confirm_exact_matches";
          delegatedArgs = {
            execute: true,
            ...(min_confidence !== undefined ? { min_confidence } : {}),
            ...(block_on_duplicate !== undefined ? { block_on_duplicate } : {}),
            ...idsArg,
            ...(plan_handle !== undefined ? { plan_handle } : {}),
          };
          break;
        case "inter_account_dry_run":
          delegatedTool = "reconcile_inter_account_transfers";
          delegatedArgs = {
            execute: false,
            ...(max_date_gap !== undefined ? { max_date_gap } : {}),
            ...(target_accounts_dimensions_id !== undefined ? { target_accounts_dimensions_id } : {}),
            ...(delete_proposed_mirrors !== undefined ? { delete_proposed_mirrors } : {}),
            ...(keep_side !== undefined ? { keep_side } : {}),
          };
          break;
        case "execute_inter_account":
          delegatedTool = "reconcile_inter_account_transfers";
          delegatedArgs = {
            execute: true,
            ...(max_date_gap !== undefined ? { max_date_gap } : {}),
            ...(target_accounts_dimensions_id !== undefined ? { target_accounts_dimensions_id } : {}),
            ...(delete_proposed_mirrors !== undefined ? { delete_proposed_mirrors } : {}),
            ...(keep_side !== undefined ? { keep_side } : {}),
            ...(plan_handle !== undefined ? { plan_handle } : {}),
          };
          break;
      }

      let result: ReconcileBankTransactionsResult;
      try {
        switch (selectedMode) {
          case "suggest": {
            const outcome = await operations.suggestMatches({ minConfidence: min_confidence, blockOnDuplicate: block_on_duplicate, transactionIds });
            result = outcome.ok ? renderSuggestPayload(outcome.value) : reconPlanErrorPayload(outcome.error.code, outcome.error.message);
            break;
          }
          case "dry_run_auto_confirm": {
            const outcome = await operations.prepareExactConfirm({ minConfidence: min_confidence, blockOnDuplicate: block_on_duplicate, transactionIds });
            result = outcome.ok
              ? renderExactMatchPayload({ mode: "DRY_RUN", projection: outcome.value.projection, planHandle: outcome.value.planHandle })
              : reconPlanErrorPayload(outcome.error.code, outcome.error.message);
            break;
          }
          case "execute_auto_confirm": {
            const outcome = await operations.executeExactConfirm({ minConfidence: min_confidence, blockOnDuplicate: block_on_duplicate, planHandle: plan_handle, transactionIds });
            result = outcome.ok
              ? renderExactMatchPayload({ mode: "EXECUTED", projection: outcome.value.projection, executionReport: outcome.value.executionReport, ledgerChecks: outcome.value.ledgerChecks })
              : reconPlanErrorPayload(outcome.error.code, outcome.error.message);
            break;
          }
          case "execute_inter_account": {
            const outcome = await operations.executeInterAccount({ maxDateGap: max_date_gap, targetAccountsDimensionsId: target_accounts_dimensions_id, deleteProposedMirrors: delete_proposed_mirrors, keepSide: keep_side, planHandle: plan_handle });
            result = outcome.ok
              ? buildInterAccountPayload({ mode: "EXECUTED", match: outcome.value.match, executionReport: outcome.value.executionReport })
              : reconPlanErrorPayload(outcome.error.code, outcome.error.message);
            break;
          }
          default: {
            const outcome = await operations.prepareInterAccount({ maxDateGap: max_date_gap, targetAccountsDimensionsId: target_accounts_dimensions_id, deleteProposedMirrors: delete_proposed_mirrors, keepSide: keep_side });
            result = outcome.ok
              ? buildInterAccountPayload({ mode: "DRY_RUN", match: outcome.value.match, planHandle: outcome.value.planHandle })
              : reconPlanErrorPayload(outcome.error.code, outcome.error.message);
            break;
          }
        }
      } catch (error) {
        if (error instanceof ReconciliationOperationFailedError) {
          result = reconPlanErrorPayload(error.failure.category, error.failure.message);
        } else {
          throw error;
        }
      }

      const resultSummary = recordValue((result as Record<string, unknown>).summary);
      const workflowSummary = selectedMode === "dry_run_auto_confirm"
        ? `Exact-match dry run would confirm ${numberValue(resultSummary, "auto_confirmed")} bank transaction(s), skip ${numberValue(resultSummary, "skipped")}, and report ${numberValue(resultSummary, "error_count")} error(s).`
        : selectedMode === "inter_account_dry_run"
          ? `Inter-account dry run would reconcile ${numberValue(resultSummary, "matched_pairs")} transfer pair(s), ${numberValue(resultSummary, "matched_one_sided")} one-sided transfer(s), skip ${numberValue(resultSummary, "skipped_ambiguous")} ambiguous transfer(s), and report ${numberValue(resultSummary, "error_count")} error(s).` +
            (numberValue(resultSummary, "mirror_deletions_planned") > 0
              ? ` This plan deletes ${numberValue(resultSummary, "mirror_deletions_planned")} proposed mirror bank row(s); verify each against the bank statements before approving.` : "")
          : undefined;
      const workflow = workflowSummary
        ? buildWorkflowEnvelope({
            summary: workflowSummary,
            dry_run_steps: [{
              tool: delegatedTool,
              summary: workflowSummary,
              suggested_args: {
                ...delegatedArgs,
                // Use only the handle actually issued by this preparation.
                // The approval builder and public-tool remapper retain it in
                // both the recommended call and approval preview arguments.
                ...(typeof (result as Record<string, unknown>).plan_handle === "string" && ((result as Record<string, unknown>).plan_handle as string).length > 0
                  ? { plan_handle: (result as Record<string, unknown>).plan_handle } : {}),
              },
              preview: resultSummary,
            }],
          })
        : undefined;
      const tips = selectedMode === "suggest" && (result as Record<string, unknown>).error === undefined ? await takeLhvMcpTip(api) : undefined;
      return {
        content: [{
          type: "text",
          text: toMcpJson({
            recommended_entry_point: "reconcile_bank_transactions",
            mode: selectedMode,
            delegated_tool: delegatedTool,
            delegated_args: delegatedArgs,
            ...("status" in result && result.status !== undefined ? { status: result.status } : {}),
            ...(workflow ? { workflow: remapHiddenGranularWorkflowEnvelope(workflow) } : {}),
            result,
            ...(tips !== undefined ? { tips } : {}),
          } satisfies ReconcileBankTransactionsPayload),
        }],
      };
    },
  );
}
