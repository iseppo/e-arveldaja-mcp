import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { recordLhvMcpStatementUse, takeLhvMcpTip, type LhvMcpTip } from "../lhv/lhv-tip.js";
import { z } from "zod";
import { registerTool } from "../mcp-compat.js";
import type { OperationFailure } from "../operation-outcome.js";
import { isoDateString } from "./crud/shared.js";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { toMcpJson } from "../mcp-json.js";
import { getToolExposureConfig, type ToolExposureConfig } from "../config.js";
import { isGranularTool } from "../tool-catalog.js";
import { type ApiContext, coerceId } from "./crud-tools.js";
import { echoableSourcePath, type FileInputSource } from "../file-input-snapshot.js";
import { LHV_PROVISIONAL_ROW_ID_PATTERN, LHV_PROVISIONAL_ROW_IDS_MAX, type LhvStatementPeriod } from "../lhv/statement-adapter.js";
import { assertRuntimeSafetyContext, type RuntimeSafetyContext } from "../runtime-safety-context.js";
import { readOnly, batch } from "../annotations.js";
import { remapHiddenGranularWorkflowResult, type ApprovalPreview, type RemappedWorkflowEnvelope, type WorkflowAction } from "../workflow-response.js";
import { isRecord } from "../record-utils.js";
import { createCamtOperations } from "../camt/operations.js";
import { CamtPreflightRejectedError } from "../camt/executor.js";
import type { CamtSkipInterAccountLegs, CamtStatementMetadata, CamtTransferLegAcknowledgement } from "../camt/types.js";
import { currentToolProfile, isGuidedProfile } from "../tool-profile.js";
import {
  importPreflightFailurePayload,
  issueCamtResultHandle,
  renderCamtImportCompact,
  renderCamtImportPayload,
  renderCamtImportSlim,
  renderCamtParsePayload,
  type CamtImportFullPayload,
  type CamtImportSlimPayload,
} from "../camt/presenter.js";

// Re-exported for the identity-only consumers that still import through this
// module (e.g. bank-transaction-create.test). The definitions now live in the
// pure ../camt/* modules.
export { extractCamtDescriptionMetadata } from "../camt/duplicate-identity.js";
export type { ParsedCamtEntry, CamtParseResult, CamtStatementMetadata } from "../camt/types.js";

/** A plan / upstream failure from the operations layer (parse, dry run or execute). */
export type CamtPlanErrorPayload = {
  error: string;
  category: string;
  retry?: OperationFailure["retry"];
  /** plan_drift from a source re-read: why (`describeSourceReReadFailure`). */
  reason?: string;
  mutation_occurred: false;
};

/** The full import envelope as process_camt053 forwards it: its workflow names the merged entry points. */
export type CamtProcessedImportPayload = Omit<CamtImportFullPayload, "workflow"> & { workflow: RemappedWorkflowEnvelope };

/** Where the slim envelope keeps the execute arguments once (A-S5). */
export const EXECUTE_ARGS_REF = "recommended_next_action.args";

/**
 * The slim envelope's workflow: an available action or approval card for the
 * same call as recommended_next_action points at its args instead of repeating them.
 */
export type SlimWorkflowEnvelope = Omit<RemappedWorkflowEnvelope, "available_actions" | "approval_previews"> & {
  available_actions: Array<WorkflowAction | (Omit<WorkflowAction, "args"> & { args_ref: typeof EXECUTE_ARGS_REF })>;
  approval_previews: Array<ApprovalPreview | (Omit<ApprovalPreview, "execute_args"> & { execute_args_ref: typeof EXECUTE_ARGS_REF })>;
};

/** The slim (default) import envelope as process_camt053 forwards it. */
export type CamtProcessedSlimImportPayload = Omit<CamtImportSlimPayload, "workflow"> & { workflow: SlimWorkflowEnvelope };

/**
 * A-S5 (owner run 2026-12-17): the slim envelope carried the same execute
 * arguments three times (recommended_next_action, available_actions[0],
 * approval_previews[0].execute_args). Keep them in recommended_next_action;
 * an available action or approval card for the same tool and arguments gets a
 * reference instead. detail='full' is left byte-compatible.
 */
function withExecuteArgsOnce(result: unknown): unknown {
  if (!isRecord(result) || result.detail !== "compact" || !isRecord(result.workflow)) return result;
  const workflow = result.workflow;
  const recommended = workflow.recommended_next_action;
  if (!isRecord(recommended) || typeof recommended.tool !== "string" || !isRecord(recommended.args)) return result;
  const tool = recommended.tool;
  const argsKey = JSON.stringify(recommended.args);
  const actions = Array.isArray(workflow.available_actions) ? workflow.available_actions : [];
  const previews = Array.isArray(workflow.approval_previews) ? workflow.approval_previews : [];
  return {
    ...result,
    workflow: {
      ...workflow,
      available_actions: actions.map(action => {
        if (!isRecord(action) || action.tool !== tool || JSON.stringify(action.args) !== argsKey) return action;
        const { args: _args, ...rest } = action;
        return { ...rest, args_ref: EXECUTE_ARGS_REF };
      }),
      approval_previews: previews.map(preview => {
        if (!isRecord(preview) || preview.execute_tool !== tool || JSON.stringify(preview.execute_args) !== argsKey) return preview;
        const { execute_args: _executeArgs, ...rest } = preview;
        return { ...rest, execute_args_ref: EXECUTE_ARGS_REF };
      }),
    },
  };
}

/**
 * The process_camt053 envelope. R is the delegated payload for the invoked mode:
 * CamtParsePayload (parse), CamtProcessedSlimImportPayload (default) /
 * CamtProcessedImportPayload (detail="full") / CamtImportCompactPayload (guided)
 * (dry_run / execute), CamtPlanErrorPayload or ImportPreflightFailurePayload.
 */
export type ProcessCamt053Payload<R> = {
  recommended_entry_point: "process_camt053";
  mode: "parse" | "dry_run" | "execute";
  delegated_tool: "parse_camt053" | "import_camt053";
  delegated_args: Record<string, unknown>;
  result: R;
  /** Presentation-only pointer to the LHV MCP (parse / dry run; never execute). */
  tips?: LhvMcpTip[];
};

/** `statement_period` of an LHV MCP statement: the dateFrom/dateTo it was fetched with. */
export const statementPeriodSchema = z.object({
  from: isoDateString("dateFrom passed to the LHV MCP get_account_statement (YYYY-MM-DD)"),
  to: isoDateString("dateTo passed to the LHV MCP get_account_statement (YYYY-MM-DD)"),
  provisional_row_ids: z.array(z.string().regex(LHV_PROVISIONAL_ROW_ID_PATTERN)).min(1).max(LHV_PROVISIONAL_ROW_IDS_MAX).optional()
    .describe("Owner-approved, only with dateFrom = dateTo = today: accountsTransactionId of today's booked outgoing payments to create now instead of tomorrow (e.g. one just paid, to match to its invoice). Every other row of today stays held. Reuse at execute."),
}).strict();

/** acknowledged_transfer_legs: owner-confirmed transfer-leg holds to skip in this run. */
export const transferLegAcknowledgementsSchema = z.array(z.object({
  movement_identity: z.string().regex(/^[0-9a-f]{64}$/, "Expected the 64-hex movement_identity of the held entry"),
  journal_id: coerceId,
}).strict()).min(1).max(100);
export const TRANSFER_LEG_ACKNOWLEDGEMENTS_DESCRIPTION = "Owner-confirmed only: { movement_identity, journal_id } from a camt_journal_transfer_leg_review hold's transfer_leg_acknowledgement; skips that entry (not created) only when it names the hold's one journal. Same list at dry run and execute; bound into the plan.";

const STATEMENT_PERIOD_DESCRIPTION = "Required for LHV MCP only. Fetch get_account_statement with balances through yesterday in Tallinn (today alone only for provisional_row_ids). Reuse the same object at execute.";
const FILE_PATH_DESCRIPTION = "Absolute path or base64 (CAMT XML or LHV MCP .json / json:<raw JSON> / base64:json:<data>). Provide exactly one of file_path or file_ref. Never echo inline statements.";

interface AdapterResult {
  payload: Record<string, unknown>;
  isError: boolean;
  /** The statement read (parse / dry run): evidence for the LHV MCP tip only. */
  statement?: CamtStatementMetadata;
}

// The operations layer sets `retry` per failure ("never" for a plan rejection,
// "safe"/"unknown" for an upstream one), so dropping it here discarded a real
// per-site signal and left every CAMT failure looking equally unretryable.
function planErrorPayload(
  error: { code: string; message: string; retry?: OperationFailure["retry"]; reason?: string },
): CamtPlanErrorPayload {
  return {
    error: error.message,
    category: error.code,
    ...(error.reason !== undefined ? { reason: error.reason } : {}),
    ...(error.retry !== undefined ? { retry: error.retry } : {}),
    mutation_occurred: false,
  };
}

export function registerCamtImportTools(
  server: McpServer,
  api: ApiContext,
  runtimeSafetyContext: RuntimeSafetyContext,
  exposure: ToolExposureConfig = getToolExposureConfig(),
): void {
  assertRuntimeSafetyContext(runtimeSafetyContext);
  const operations = createCamtOperations(api, runtimeSafetyContext);

  // Guided profiles receive the token-lean compact CAMT surface. Standard/full
  // default to the slim envelope; detail="full" keeps the previous full
  // envelope byte-for-byte. `detail` is presentation only (not plan input).
  const useCompactCamt = (): boolean => isGuidedProfile(currentToolProfile());
  const renderStandardImport = (detail: "compact" | "full" | undefined, input: Parameters<typeof renderCamtImportPayload>[0]) =>
    detail === "full" ? renderCamtImportPayload(input) : renderCamtImportSlim(input);

  // parse_camt053 / import_camt053 are fully covered by the merged
  // process_camt053 modes (parse / dry_run / execute). They enter tools/list (a
  // fixed per-session token cost) only when EARVELDAJA_EXPOSE_GRANULAR_TOOLS=1.
  // Their handlers call the typed operations + presenter directly — there is no
  // captured-handler registry, no serialized-response parsing, and
  // process_camt053 dispatches by mode without invoking a captured handler.
  function maybeRegisterTool<Args extends z.ZodRawShape>(
    name: string,
    description: string,
    paramsSchema: Args,
    annotations: ToolAnnotations,
    cb: (args: z.infer<z.ZodObject<Args>>, extra: unknown) => unknown,
  ): void {
    if (isGranularTool(name) && !exposure.exposeGranularTools) return;
    registerTool(server, name, description, paramsSchema, annotations, cb);
  }

  async function runParse(source: FileInputSource, statementPeriod?: LhvStatementPeriod): Promise<AdapterResult> {
    try {
      const outcome = await operations.parse({ source, ...(statementPeriod !== undefined ? { statementPeriod } : {}) });
      if (!outcome.ok) return { payload: planErrorPayload(outcome.error), isError: true };
      return { payload: renderCamtParsePayload(outcome.value), isError: false, statement: outcome.value.statement_metadata };
    } catch (error) {
      if (error instanceof CamtPreflightRejectedError) {
        return { payload: importPreflightFailurePayload(error.source, error.rejected), isError: true };
      }
      throw error;
    }
  }

  async function runImport(args: {
    file_path?: string;
    file_ref?: string;
    accounts_dimensions_id: number;
    execute?: boolean;
    date_from?: string;
    date_to?: string;
    plan_handle?: string;
    detail?: "compact" | "full";
    skip_inter_account_legs?: CamtSkipInterAccountLegs;
    statement_period?: LhvStatementPeriod;
    acknowledged_transfer_legs?: CamtTransferLegAcknowledgement[];
  }): Promise<AdapterResult> {
    const { file_path, file_ref, accounts_dimensions_id, execute, date_from, date_to, plan_handle, detail, skip_inter_account_legs, statement_period, acknowledged_transfer_legs } = args;
    const skipLegs = {
      ...(skip_inter_account_legs !== undefined ? { skipInterAccountLegs: skip_inter_account_legs } : {}),
      ...(statement_period !== undefined ? { statementPeriod: statement_period } : {}),
      ...(acknowledged_transfer_legs !== undefined ? { transferLegAcknowledgements: acknowledged_transfer_legs } : {}),
    };
    if (date_from && date_to && date_from > date_to) {
      throw new Error(`date_from ${date_from} must be on or before date_to ${date_to}`);
    }
    const source: FileInputSource = {
      ...(file_path !== undefined ? { file_path } : {}),
      ...(file_ref !== undefined ? { file_ref } : {}),
    };
    try {
      if (execute !== true) {
        const outcome = await operations.prepareImport({
          source,
          accountsDimensionsId: accounts_dimensions_id,
          dateFrom: date_from,
          dateTo: date_to,
          ...skipLegs,
        });
        if (!outcome.ok) return { payload: planErrorPayload(outcome.error), isError: true };
        const statement = outcome.value.projection.parsed.statement_metadata;
        if (useCompactCamt()) {
          return { payload: renderCamtImportCompact({ mode: "DRY_RUN", data: outcome.value }), isError: false, statement };
        }
        return { payload: renderStandardImport(detail, { mode: "DRY_RUN", ...outcome.value }), isError: false, statement };
      }

      const outcome = await operations.executeImport({
        source,
        accountsDimensionsId: accounts_dimensions_id,
        dateFrom: date_from,
        dateTo: date_to,
        planHandle: plan_handle,
        ...skipLegs,
      });
      if (!outcome.ok) return { payload: planErrorPayload(outcome.error), isError: true };
      if (useCompactCamt()) {
        const operationHandle = issueCamtResultHandle(runtimeSafetyContext.operationResultStore, outcome.value, plan_handle);
        return {
          payload: renderCamtImportCompact({ mode: "EXECUTED", data: outcome.value, operationHandle }),
          isError: false,
        };
      }
      return { payload: renderStandardImport(detail, { mode: "EXECUTED", ...outcome.value }), isError: false };
    } catch (error) {
      if (error instanceof CamtPreflightRejectedError) {
        return { payload: importPreflightFailurePayload(error.source, error.rejected), isError: true };
      }
      throw error;
    }
  }

  function toToolResponse(result: AdapterResult) {
    return {
      ...(result.isError ? { isError: true } : {}),
      content: [{ type: "text" as const, text: toMcpJson(result.payload) }],
    };
  }

  maybeRegisterTool(
    "parse_camt053",
    "Preview CAMT.053 XML or LHV MCP JSON metadata and entries without checking the ledger.",
    {
      file_path: z.string().optional().describe(FILE_PATH_DESCRIPTION),
      file_ref: z.string().optional().describe("Opaque Accounting Inbox CAMT file reference. Provide exactly one of file_path or file_ref."),
      statement_period: statementPeriodSchema.optional().describe(STATEMENT_PERIOD_DESCRIPTION),
    },
    { ...readOnly, openWorldHint: true, title: "Parse CAMT.053" },
    async ({ file_path, file_ref, statement_period }) => toToolResponse(await runParse({
      ...(file_path !== undefined ? { file_path } : {}),
      ...(file_ref !== undefined ? { file_ref } : {}),
    }, statement_period)),
  );

  maybeRegisterTool(
    "import_camt053",
    "Import CAMT.053 XML or LHV MCP JSON. DRY RUN by default. Ask the owner about holds and obtain approval before execute=true.",
    {
      file_path: z.string().optional().describe(FILE_PATH_DESCRIPTION),
      file_ref: z.string().optional().describe("Opaque Accounting Inbox CAMT file reference. Provide exactly one of file_path or file_ref."),
      accounts_dimensions_id: coerceId.describe("Bank account dimension ID in e-arveldaja."),
      execute: z.boolean().optional().describe("Actually create transactions (default false = dry run)"),
      date_from: isoDateString("Only import entries from this date (YYYY-MM-DD)").optional(),
      date_to: isoDateString("Only import entries up to this date (YYYY-MM-DD)").optional(),
      plan_handle: z.string().optional().describe("Execution-plan handle from the reviewed dry run. Required for execute=true."),
      skip_inter_account_legs: z.enum(["none", "outgoing", "incoming"]).optional().describe("Own-account transfers (counterparty IBAN = another own bank account): leave out this side's outgoing or incoming legs because the other account's statement books them. Default none. Bound into the plan."),
      detail: z.enum(["compact", "full"]).optional().describe("Output detail on standard/full. Default compact: no sample rows, duplicates listed briefly, every held row kept. full = the complete envelope. Presentation only; not part of the reviewed plan."),
      statement_period: statementPeriodSchema.optional().describe(STATEMENT_PERIOD_DESCRIPTION),
      acknowledged_transfer_legs: transferLegAcknowledgementsSchema.optional().describe(TRANSFER_LEG_ACKNOWLEDGEMENTS_DESCRIPTION),
    },
    { ...batch, openWorldHint: true, title: "Import CAMT.053" },
    async ({ file_path, file_ref, accounts_dimensions_id, execute, date_from, date_to, plan_handle, detail, skip_inter_account_legs, statement_period, acknowledged_transfer_legs }) =>
      toToolResponse(await runImport({ file_path, file_ref, accounts_dimensions_id, execute, date_from, date_to, plan_handle, detail, skip_inter_account_legs, statement_period, acknowledged_transfer_legs })),
  );

  registerTool(server,
    "process_camt053",
    "Process CAMT.053 XML or LHV MCP JSON. Use mode='parse' to inspect. Run mode='dry_run' first, ask the owner about held rows and use mode='execute' only after approval.",
    {
      mode: z.enum(["parse", "dry_run", "execute"]).optional().describe("Workflow phase to run. Defaults to parse."),
      file_path: z.string().optional().describe(FILE_PATH_DESCRIPTION),
      file_ref: z.string().optional().describe("Opaque Accounting Inbox CAMT file reference. Provide exactly one of file_path or file_ref."),
      accounts_dimensions_id: coerceId.optional().describe("Bank account dimension ID in e-arveldaja. Required for dry_run and execute modes."),
      date_from: isoDateString("Only import entries from this date (YYYY-MM-DD)").optional(),
      date_to: isoDateString("Only import entries up to this date (YYYY-MM-DD)").optional(),
      plan_handle: z.string().optional().describe("Execution-plan handle returned by the reviewed dry run. Required for mode='execute'."),
      skip_inter_account_legs: z.enum(["none", "outgoing", "incoming"]).optional().describe("Own-account transfers (counterparty IBAN = another own bank account): leave out this side's outgoing or incoming legs because the other account's statement books them. Default none. Bound into the plan."),
      detail: z.enum(["compact", "full"]).optional().describe("Output detail on standard/full. Default compact: no sample rows, duplicates listed briefly, every held row kept. full = the complete envelope. Presentation only; not part of the reviewed plan."),
      statement_period: statementPeriodSchema.optional().describe(STATEMENT_PERIOD_DESCRIPTION),
      acknowledged_transfer_legs: transferLegAcknowledgementsSchema.optional().describe(TRANSFER_LEG_ACKNOWLEDGEMENTS_DESCRIPTION),
    },
    { ...batch, openWorldHint: true, title: "Process CAMT.053" },
    async ({ mode, file_path, file_ref, accounts_dimensions_id, date_from, date_to, plan_handle, detail, skip_inter_account_legs, statement_period, acknowledged_transfer_legs }) => {
      const selectedMode = mode ?? "parse";
      let delegatedTool: ProcessCamt053Payload<unknown>["delegated_tool"];
      let delegatedArgs: Record<string, unknown>;
      let inner: AdapterResult;

      // An inline `base64:` statement is never echoed back (it can be the whole statement).
      const echoedPath = file_path !== undefined ? echoableSourcePath({ file_path }) : undefined;
      if (selectedMode === "parse") {
        delegatedTool = "parse_camt053";
        delegatedArgs = {
          ...(echoedPath !== undefined ? { file_path: echoedPath } : {}),
          ...(file_ref !== undefined ? { file_ref } : {}),
          ...(statement_period !== undefined ? { statement_period } : {}),
        };
        inner = await runParse({
          ...(file_path !== undefined ? { file_path } : {}),
          ...(file_ref !== undefined ? { file_ref } : {}),
        }, statement_period);
      } else {
        if (accounts_dimensions_id === undefined) {
          throw new Error("accounts_dimensions_id is required when mode is dry_run or execute");
        }
        delegatedTool = "import_camt053";
        delegatedArgs = {
          ...(echoedPath !== undefined ? { file_path: echoedPath } : {}),
          ...(file_ref !== undefined ? { file_ref } : {}),
          accounts_dimensions_id,
          execute: selectedMode === "execute",
          ...(date_from !== undefined ? { date_from } : {}),
          ...(date_to !== undefined ? { date_to } : {}),
          ...(selectedMode === "execute" && plan_handle !== undefined ? { plan_handle } : {}),
          ...(detail !== undefined ? { detail } : {}),
          ...(skip_inter_account_legs !== undefined ? { skip_inter_account_legs } : {}),
          ...(statement_period !== undefined ? { statement_period } : {}),
          ...(acknowledged_transfer_legs !== undefined ? { acknowledged_transfer_legs } : {}),
        };
        inner = await runImport({
          ...(file_path !== undefined ? { file_path } : {}),
          ...(file_ref !== undefined ? { file_ref } : {}),
          accounts_dimensions_id,
          execute: selectedMode === "execute",
          ...(date_from !== undefined ? { date_from } : {}),
          ...(date_to !== undefined ? { date_to } : {}),
          ...(selectedMode === "execute" && plan_handle !== undefined ? { plan_handle } : {}),
          ...(detail !== undefined ? { detail } : {}),
          ...(skip_inter_account_legs !== undefined ? { skip_inter_account_legs } : {}),
          ...(statement_period !== undefined ? { statement_period } : {}),
          ...(acknowledged_transfer_legs !== undefined ? { acknowledged_transfer_legs } : {}),
        });
      }

      const result = withExecuteArgsOnce(remapHiddenGranularWorkflowResult(inner.payload));
      // §7: added after the plan is issued; never on execute or an error.
      if (inner.statement?.source === "lhv_mcp") recordLhvMcpStatementUse(api);
      const tips = selectedMode !== "execute" && !inner.isError && inner.statement !== undefined
        ? await takeLhvMcpTip(api, { ibans: [inner.statement.iban], bic: inner.statement.bank_bic })
        : undefined;
      return {
        ...(inner.isError ? { isError: true } : {}),
        content: [{
          type: "text" as const,
          text: toMcpJson({
            recommended_entry_point: "process_camt053",
            mode: selectedMode,
            delegated_tool: delegatedTool,
            delegated_args: delegatedArgs,
            result,
            ...(tips !== undefined ? { tips } : {}),
          } satisfies ProcessCamt053Payload<unknown>),
        }],
      };
    },
  );
}
