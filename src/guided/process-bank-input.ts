import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { registerTool } from "../mcp-compat.js";
import { isStrictDate } from "../strict-date.js";
import { batch } from "../annotations.js";
import { toMcpJson, wrapUntrustedOcr } from "../mcp-json.js";
import { type ApiContext, coerceId } from "../tools/crud-tools.js";
import { assertRuntimeSafetyContext, type RuntimeSafetyContext } from "../runtime-safety-context.js";
import {
  capturePlanBoundFileInputSnapshot,
  describeSourceReReadFailure,
  FileInputSnapshotError,
  fileInputSnapshotRetry,
  type FileInputSnapshot,
  type FileInputSource,
} from "../file-input-snapshot.js";
import { FILE_REFERENCE_OPERATIONS } from "../file-reference-store.js";
import { detectBankInputFormat } from "../banking/input-format.js";
import { createCamtOperations } from "../camt/operations.js";
import { CamtPreflightRejectedError } from "../camt/executor.js";
import {
  importPreflightFailurePayload,
  issueCamtResultHandle,
  renderCamtImportCompact,
} from "../camt/presenter.js";
import { createWiseOperations } from "../wise/operations.js";
import { activityInputs, handleWiseActivity, type ActivityArgs } from "../wise/activity-handler.js";
import { WiseOperationFailedError, type WiseRunInput } from "../wise/executor.js";
import { SHA256_HEX } from "../wise/projection.js";
import {
  issueWiseResultHandle,
  renderWiseFailure,
  renderWiseImportCompact,
  renderWiseOperationFailure,
  wiseDigestInputRejection,
} from "../wise/presenter.js";
import {
  buildBankDimensionCandidates,
  resolveBankAccount,
  type BankResolutionInput,
  noBankDimensionHint,
} from "../resolution/bank-account-resolution.js";
import type { AccountDimension } from "../types/api.js";
import { ambiguous, notFound, type Resolution } from "../resolution/types.js";
import type { Elicitor } from "../elicitation.js";
import type { ConnectionDefaultsStore } from "../connection-defaults-store.js";
import { createOperationResultPageHandler } from "../operation-result-page.js";
import { getActiveNoticesForFlow, type ReleaseFlow } from "../server/release-notices.js";
import { failureResponsePayload } from "../operation-outcome.js";
import { statementPeriodSchema, TRANSFER_LEG_ACKNOWLEDGEMENTS_DESCRIPTION, transferLegAcknowledgementsSchema } from "../tools/camt-import.js";
import type { LhvStatementPeriod } from "../lhv/statement-adapter.js";
import { recordLhvMcpStatementUse, takeLhvMcpTip } from "../lhv/lhv-tip.js";
import { wiseIdentifiedDimensionIds } from "../wise/bank-account-identity.js";
import { INLINE_INPUT_LIMIT_NOTE } from "../inline-input-limit.js";

// GUIDED FAÇADE. `process_bank_input` unifies CAMT.053 and Wise import behind one
// guided-visible tool. It captures the immutable source ONCE under the unified
// `bank_input` operation, auto-detects the format from the validated CONTENT
// (both parser preflights, never the filename), and routes to the existing typed
// createCamtOperations / createWiseOperations by threading the pre-captured
// snapshot by identity. It calls NO MCP handler, never parses an MCP response,
// and never surfaces a delegated granular tool name/args. Untrusted resolver +
// preflight-rejection text is OCR-sandbox-wrapped at THIS boundary
// (F-RESOLVER-FACADE-WRAP); the pure resolvers/ops stay unwrapped.

const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const BANK_INPUT_MAX_FILE_SIZE = 10 * 1024 * 1024;
const HANDLE_PATTERN = /^[A-Za-z0-9_-]{43}$/;

function textResult(payload: Record<string, unknown>, isError = false) {
  return {
    ...(isError ? { isError: true } : {}),
    content: [{ type: "text" as const, text: toMcpJson(payload) }],
  };
}

/**
 * Point-of-use release notices: build a payload emitter for one bank flow that
 * prepends any active bank notices to every response the flow constructs, so
 * guided bank flows surface them at the start of the affected flow. Notices are
 * first-party advisory metadata (NOT untrusted OCR) so they are emitted
 * unwrapped. Merged into the payload BEFORE encoding — the façade never parses
 * an MCP response (internal-mcp-delegation contract).
 */
function releaseNoticeEmitter(flow: ReleaseFlow, now: () => Date) {
  const notices = getActiveNoticesForFlow(flow, now());
  return (payload: Record<string, unknown>, isError = false) =>
    textResult(notices.length > 0 ? { release_notices: notices, ...payload } : payload, isError);
}

/** The single bank ledger (GL) account backing the candidate dimensions, when
 * they all share ONE — the `expectedLedgerAccountId` rung-3 requires. Ambiguous
 * (multiple ledger accounts) or unknown ⇒ undefined ⇒ rung 3 stays dark. */
function uniqueLedgerAccountId(
  candidates: readonly { accounts_dimensions_id: number }[],
  accountDimensions: readonly AccountDimension[],
): number | undefined {
  const dimById = new Map<number, AccountDimension>();
  for (const dim of accountDimensions) {
    if (dim.id !== undefined && !dim.is_deleted) dimById.set(dim.id, dim);
  }
  const ledgerIds = new Set<number>();
  for (const candidate of candidates) {
    const dim = dimById.get(candidate.accounts_dimensions_id);
    if (dim?.accounts_id !== undefined) ledgerIds.add(dim.accounts_id);
  }
  return ledgerIds.size === 1 ? [...ledgerIds][0] : undefined;
}

export interface ProcessBankInputDeps {
  /** Capability-aware elicitor. Absent (tests) ⇒ text needs_input only. */
  elicit?: Elicitor;
  /** Persisted connection-defaults store. Absent ⇒ rung 3 stays dark. */
  defaultsStore?: ConnectionDefaultsStore;
  /** Injectable clock for point-of-use release-notice gating. Absent ⇒ real time. */
  now?: () => Date;
}

export function registerProcessBankInputTool(
  server: McpServer,
  api: ApiContext,
  runtimeSafetyContext: RuntimeSafetyContext,
  deps: ProcessBankInputDeps = {},
): void {
  assertRuntimeSafetyContext(runtimeSafetyContext);
  const { elicit, defaultsStore, now = () => new Date() } = deps;
  const camtOperations = createCamtOperations(api, runtimeSafetyContext);
  const wiseOperations = createWiseOperations(api, runtimeSafetyContext);
  // Sign show_details cursors with the ONE shared operation-result-page secret
  // owned by the runtime context, so a cursor issued by get_operation_result_page
  // is valid here and vice versa (P3 §14.4).
  const pageHandler = createOperationResultPageHandler(runtimeSafetyContext, { cursorSecret: runtimeSafetyContext.operationResultPageCursorSecret });

  interface DimensionResolution {
    resolution: Resolution<number>;
    input: BankResolutionInput;
    expectedLedgerAccountId: number | undefined;
    scope: ReturnType<RuntimeSafetyContext["getActiveScope"]>;
    /** Bank dimensions whose own account data identifies them as Wise. */
    wiseDimensionIds: ReadonlySet<number>;
  }

  // Build the full resolver input for the CURRENT fetch and run the ASYNC
  // resolver. Rung 3 (the persisted saved-default) goes live here: the store is
  // read through the port and re-verified (active/connection/ledger/currency/
  // IBAN/candidate) by verifySavedDefault before it can resolve — a hint NEVER
  // short-circuits the resolver. With no store/scope, it degrades to the same
  // override → IBAN → unique-local behaviour as before.
  async function resolveDimension(
    override: number | undefined,
    statementIban: string | undefined,
    statementCurrency: string | undefined,
  ): Promise<DimensionResolution> {
    const scope = runtimeSafetyContext.getActiveScope();
    const [bankAccounts, accountDimensions] = await Promise.all([
      api.readonly.getBankAccounts(),
      api.readonly.getAccountDimensions(),
    ]);
    const candidates = buildBankDimensionCandidates(bankAccounts, accountDimensions);
    const expectedLedgerAccountId = uniqueLedgerAccountId(candidates, accountDimensions);

    const canUseSavedDefault = defaultsStore !== undefined &&
      scope.connectionFingerprint !== undefined &&
      expectedLedgerAccountId !== undefined;

    const input: BankResolutionInput = {
      candidates,
      ...(override !== undefined ? { override } : {}),
      ...(statementIban ? { statementIban } : {}),
      ...(statementCurrency ? { statementCurrency } : {}),
      accountDimensions,
      ...(expectedLedgerAccountId !== undefined ? { expectedLedgerAccountId } : {}),
      ...(canUseSavedDefault
        ? {
            currentConnectionId: scope.connectionFingerprint,
            savedDefaultPort: defaultsStore!.bankDefaultPort({
              connectionId: scope.connectionFingerprint,
              environmentKind: scope.environmentKind,
            }),
          }
        : {}),
    };
    return {
      resolution: await resolveBankAccount(input), input, expectedLedgerAccountId, scope,
      wiseDimensionIds: wiseIdentifiedDimensionIds(bankAccounts, accountDimensions),
    };
  }

  // A Wise CSV names no account, so an automatic pick (unique bank by count,
  // saved default) proves nothing about Wise: it stands only when that account is
  // itself identified as Wise. Otherwise ask, offering only Wise-identified
  // accounts. An explicit accounts_dimensions_id is kept as given.
  function requireWiseIdentity(first: DimensionResolution, override: number | undefined): DimensionResolution {
    if (override !== undefined) return first;
    const { resolution, wiseDimensionIds } = first;
    if (resolution.status === "resolved" && wiseDimensionIds.has(resolution.value)) return first;
    if (resolution.status === "not_found") return first;
    const wiseCandidates = first.input.candidates.filter(c => wiseDimensionIds.has(c.accounts_dimensions_id));
    const guarded: Resolution<number> = wiseCandidates.length === 0
      ? notFound(
          "No bank account is identified as the Wise account (name or bank \"Wise\", or BIC TRWI…), so this Wise CSV is not booked to another bank automatically. Pass the Wise bank account's accounts_dimensions_id explicitly. " +
            (first.input.candidates.length > 0
              ? `Bank accounts: ${first.input.candidates.map(c => `${c.accounts_dimensions_id} (${c.label})`).join(", ")}.`
              : noBankDimensionHint()),
        )
      : ambiguous(
          wiseCandidates.slice(0, 3).map(c => ({ id: String(c.accounts_dimensions_id), label: c.label })),
          "Which bank account dimension is the Wise account for this CSV?",
        );
    return { ...first, resolution: guarded };
  }

  // F-RESOLVER-FACADE-WRAP: the pure resolver returns question / choice labels
  // embedding statement/account text; wrap them here, at the façade boundary.
  function resolverQuestionPayload(resolution: Resolution<number>): Record<string, unknown> {
    if (resolution.status === "ambiguous") {
      return {
        status: "needs_input",
        category: "bank_account_dimension_required",
        question: wrapUntrustedOcr(resolution.question),
        choices: resolution.choices.map(choice => ({ id: choice.id, label: wrapUntrustedOcr(choice.label) })),
        mutation_occurred: false,
      };
    }
    const question = resolution.status === "not_found"
      ? resolution.question
      : "A bank account dimension is required.";
    return {
      status: "needs_input",
      category: "bank_account_dimension_required",
      question: wrapUntrustedOcr(question),
      mutation_occurred: false,
    };
  }

  function resolverQuestion(resolution: Resolution<number>) {
    return textResult(resolverQuestionPayload(resolution));
  }

  /**
   * Resolve the bank dimension, offering a capability-aware form when the
   * resolver (incl. rung 3) still cannot resolve. On an elicitation answer the
   * resolver is RE-RUN with the chosen candidate as an override (the answer is
   * never trusted straight into a plan), and — only with explicit
   * `remember_for_connection` consent, AFTER re-resolution — the choice is
   * persisted as a non-secret hint that future scans re-validate.
   */
  async function resolveDimensionOrElicit(
    override: number | undefined,
    statementIban: string | undefined,
    statementCurrency: string | undefined,
    inputType: "camt" | "wise",
  ): Promise<{ ok: true; value: number } | { ok: false; response: ReturnType<typeof textResult> }> {
    const resolvedFirst = await resolveDimension(override, statementIban, statementCurrency);
    const first = inputType === "wise" ? requireWiseIdentity(resolvedFirst, override) : resolvedFirst;
    if (first.resolution.status === "resolved") return { ok: true, value: first.resolution.value };

    // No elicitor, or nothing to choose from ⇒ the existing compact question.
    if (!elicit || first.resolution.status !== "ambiguous") {
      return { ok: false, response: resolverQuestion(first.resolution) };
    }
    const choices = first.resolution.choices;
    const outcome = await elicit({
      message: "Which bank account dimension should be used for this statement?",
      fields: {
        accounts_dimensions_id: {
          type: "enum",
          title: "Bank account dimension",
          choices: choices.map(choice => ({ const: choice.id, title: wrapUntrustedOcr(choice.label) ?? choice.id })),
        },
        remember_for_connection: {
          type: "boolean",
          title: "Remember this choice for this connection",
          description: "Store only the bank dimension id so future statements on this connection resolve automatically. Re-validated on every read.",
          default: false,
        },
      },
      required: ["accounts_dimensions_id"],
      needsInput: resolverQuestionPayload(first.resolution),
    });

    if (outcome.kind === "unsupported") return { ok: false, response: textResult(outcome.needsInput) };
    if (outcome.kind === "declined") return { ok: false, response: resolverQuestion(first.resolution) };

    const chosenRaw = outcome.content.accounts_dimensions_id;
    const chosen = typeof chosenRaw === "string" || typeof chosenRaw === "number" ? Number(chosenRaw) : NaN;
    // The answer must be one of the candidates we offered (never trust a
    // free-form value); anything else falls back to a fresh question.
    if (!Number.isInteger(chosen) || !choices.some(c => c.id === String(chosen))) {
      return { ok: false, response: resolverQuestion(first.resolution) };
    }

    // RE-RUN the resolver (resolver-revalidation-before-plan) — the plan value is
    // minted by the resolver, not read straight from the answer.
    const second = await resolveDimension(chosen, statementIban, statementCurrency);
    if (second.resolution.status !== "resolved") {
      return { ok: false, response: resolverQuestion(second.resolution) };
    }
    const value = second.resolution.value;

    // Persist ONLY with explicit consent, AFTER re-validation, and only a
    // currency-carrying, ledger-bound, non-secret hint (fail-closed). Best-effort:
    // a persist failure never blocks the import.
    if (
      outcome.content.remember_for_connection === true &&
      defaultsStore !== undefined &&
      second.scope.connectionFingerprint !== undefined &&
      second.expectedLedgerAccountId !== undefined &&
      statementCurrency
    ) {
      try {
        defaultsStore.saveBankDefault({
          connectionId: second.scope.connectionFingerprint,
          environmentKind: second.scope.environmentKind,
          accounts_dimensions_id: value,
          ledgerAccountId: second.expectedLedgerAccountId,
          currency: statementCurrency,
          ...(statementIban ? { iban: statementIban } : {}),
          input_type: inputType,
        });
      } catch {
        /* hint persistence is best-effort; never fail the import over it. */
      }
    }
    return { ok: true, value };
  }

  interface BankArgs extends ActivityArgs {
    mode?: "prepare" | "execute" | "show_details";
    file_path?: string;
    file_ref?: string;
    accounts_dimensions_id?: number;
    date_from?: string;
    date_to?: string;
    plan_handle?: string;
    fee_account_dimensions_id?: number;
    inter_account_dimension_id?: number;
    confirm_own_transfer_ids?: string[];
    not_own_transfer_ids?: string[];
    journalized_transfer_ids?: Array<{ wise_id: string; journal_id: number }>;
    acknowledged_journal_holds?: Array<{ wise_id: string; journal_ids: number[] }>;
    counterpart_overrides?: Array<{ wise_id: string; dimension_id: number }>;
    approved_command_digest?: string;
    skip_jar_transfers?: boolean;
    skip_inter_account_legs?: "none" | "outgoing" | "incoming";
    acknowledged_transfer_legs?: Array<{ movement_identity: string; journal_id: number }>;
    statement_period?: LhvStatementPeriod;
    operation_handle?: string;
    cursor?: string;
    page_size?: number;
  }

  async function handleCamt(mode: "prepare" | "execute", args: BankArgs, source: FileInputSource, snapshot: FileInputSnapshot, statementIban: string | undefined, statementCurrency: string | undefined) {
    // Prepend any active CAMT-flow release notices to every response this flow builds.
    const emit = releaseNoticeEmitter("camt", now);
    const resolved = await resolveDimensionOrElicit(args.accounts_dimensions_id, statementIban, statementCurrency, "camt");
    if (!resolved.ok) return resolved.response;
    const accountsDimensionsId = resolved.value;
    try {
      if (mode === "prepare") {
        const outcome = await camtOperations.prepareImport({
          source, accountsDimensionsId, dateFrom: args.date_from, dateTo: args.date_to, snapshot,
          sourceOperation: FILE_REFERENCE_OPERATIONS.bank,
          ...(args.skip_inter_account_legs !== undefined ? { skipInterAccountLegs: args.skip_inter_account_legs } : {}),
          ...(args.acknowledged_transfer_legs !== undefined ? { transferLegAcknowledgements: args.acknowledged_transfer_legs } : {}),
          ...(args.statement_period !== undefined ? { statementPeriod: args.statement_period } : {}),
        });
        if (!outcome.ok) return emit(failureResponsePayload(outcome.error), true);
        const statement = outcome.value.projection.parsed.statement_metadata;
        if (statement.source === "lhv_mcp") recordLhvMcpStatementUse(api);
        // §7: presentation only, after the plan is issued; never on execute.
        const tips = await takeLhvMcpTip(api, { ibans: [statement.iban], bic: statement.bank_bic });
        return emit({ ...renderCamtImportCompact({ mode: "DRY_RUN", data: outcome.value }), ...(tips !== undefined ? { tips } : {}) });
      }
      const outcome = await camtOperations.executeImport({
        source, accountsDimensionsId, dateFrom: args.date_from, dateTo: args.date_to, planHandle: args.plan_handle, snapshot,
        ...(args.skip_inter_account_legs !== undefined ? { skipInterAccountLegs: args.skip_inter_account_legs } : {}),
        ...(args.acknowledged_transfer_legs !== undefined ? { transferLegAcknowledgements: args.acknowledged_transfer_legs } : {}),
        ...(args.statement_period !== undefined ? { statementPeriod: args.statement_period } : {}),
      });
      if (!outcome.ok) return emit(failureResponsePayload(outcome.error), true);
      const operationHandle = issueCamtResultHandle(runtimeSafetyContext.operationResultStore, outcome.value, args.plan_handle);
      return emit(renderCamtImportCompact({ mode: "EXECUTED", data: outcome.value, operationHandle }));
    } catch (error) {
      if (error instanceof CamtPreflightRejectedError) {
        return emit(importPreflightFailurePayload(error.source, error.rejected), true);
      }
      throw error;
    }
  }

  async function handleWise(mode: "prepare" | "execute", args: BankArgs, source: FileInputSource, snapshot: FileInputSnapshot) {
    // Prepend any active Wise-flow release notices to every response this flow builds.
    const emit = releaseNoticeEmitter("wise", now);
    // Wise CSV carries no statement IBAN/currency to the façade; the resolver
    // relies on override / saved default / unique-local rungs.
    const resolved = await resolveDimensionOrElicit(args.accounts_dimensions_id, undefined, undefined, "wise");
    if (!resolved.ok) return resolved.response;
    const accountsDimensionsId = resolved.value;

    // Preserve the Wise digest gate before any read/mutation.
    const digestRejection = wiseDigestInputRejection(args.approved_command_digest, mode === "execute");
    if (digestRejection) return digestRejection;

    const runInput: WiseRunInput = {
      source,
      accountsDimensionsId,
      feeAccountDimensionsId: args.fee_account_dimensions_id,
      feeAccountRelationId: undefined,
      interAccountDimensionId: args.inter_account_dimension_id,
      confirmOwnTransferIds: args.confirm_own_transfer_ids,
      notOwnTransferIds: args.not_own_transfer_ids,
      journalizedTransferIds: args.journalized_transfer_ids,
      acknowledgedJournalHolds: args.acknowledged_journal_holds,
      counterpartOverrides: args.counterpart_overrides,
      approvedCommandDigest: args.approved_command_digest,
      dateFrom: args.date_from,
      dateTo: args.date_to,
      skipJarTransfers: args.skip_jar_transfers,
      snapshot,
      sourceOperation: FILE_REFERENCE_OPERATIONS.bank,
    };
    try {
      const outcome = mode === "execute"
        ? await wiseOperations.execute({ ...runInput, planHandle: args.plan_handle })
        : await wiseOperations.prepare(runInput);
      if (!outcome.ok) return renderWiseOperationFailure(outcome.error);
      if (mode !== "execute") return emit(renderWiseImportCompact({ data: outcome.value }));
      const operationHandle = issueWiseResultHandle(runtimeSafetyContext.operationResultStore, outcome.value, args.plan_handle);
      return emit(renderWiseImportCompact({ data: outcome.value, operationHandle }));
    } catch (error) {
      if (error instanceof WiseOperationFailedError) return renderWiseFailure(error.failure);
      throw error;
    }
  }

  registerTool(server,
    "process_bank_input",
    "Auto-detect CAMT.053 XML, LHV MCP JSON or Wise transaction-history CSV. Use mode='prepare' (default) for a dry run. Ask the owner about holds before approval. Use mode='execute' only after approval and mode='show_details' for per-row results. Resolves a unique bank dimension automatically (Wise CSV requires a Wise account).",
    {
      ...activityInputs,
      mode: z.enum(["prepare", "execute", "show_details"]).optional().describe("Workflow phase. Defaults to prepare (dry-run preview)."),
      file_ref: z.string().optional().describe("Opaque Accounting Inbox bank_input file reference. Provide exactly one of file_ref or file_path."),
      file_path: z.string().optional().describe(`Absolute path or base64 (LHV MCP: a .json file, json:<raw JSON> or base64:json:<data>). ${INLINE_INPUT_LIMIT_NOTE} Provide exactly one of file_ref or file_path. Never echo inline statements.`),
      accounts_dimensions_id: coerceId.optional().describe("Optional bank account dimension ID. Omit to let a unique bank account resolve automatically."),
      date_from: z.string().regex(ISO_DATE_REGEX, "Expected YYYY-MM-DD").refine(isStrictDate, "Expected a real calendar date (canonical YYYY-MM-DD)").optional().describe("Only import entries from this date (YYYY-MM-DD)."),
      date_to: z.string().regex(ISO_DATE_REGEX, "Expected YYYY-MM-DD").refine(isStrictDate, "Expected a real calendar date (canonical YYYY-MM-DD)").optional().describe("Only import entries up to this date (YYYY-MM-DD)."),
      plan_handle: z.string().optional().describe("Execution-plan handle from the reviewed dry run. Required for mode='execute'."),
      fee_account_dimensions_id: z.number().optional().describe("Wise only: account dimension ID for the Wise fee expense account."),
      inter_account_dimension_id: coerceId.optional().describe("Wise only: other bank account dimension ID for inter-account transfers. Fallback for transfer rows without own-account evidence on another bank; with several other bank accounts such rows are held (not imported) until it is given."),
      confirm_own_transfer_ids: z.array(z.string().min(1)).optional().describe("Wise only: exact Wise IDs explicitly approved as own transfers."),
      not_own_transfer_ids: z.array(z.string().min(1)).optional().describe("Wise only, owner-confirmed only: exact transfer Wise IDs that are payments to or from a third party; imported as ordinary unconfirmed rows."),
      journalized_transfer_ids: z.array(z.object({ wise_id: z.string().min(1), journal_id: coerceId })).optional().describe("Wise only: checked { wise_id, journal_id } pairs whose labelled journal already books that transfer; each is validated."),
      acknowledged_journal_holds: z.array(z.object({ wise_id: z.string().min(1), journal_ids: z.array(coerceId).min(1) })).optional().describe("Wise only, owner-confirmed only: { wise_id, journal_ids } stating those journals do not book that held transfer; releases the row only when it lists every required_acknowledgement_ids journal."),
      counterpart_overrides: z.array(z.object({ wise_id: z.string().min(1), dimension_id: coerceId })).optional().describe("Wise only, owner-confirmed only: { wise_id, dimension_id } picking the own bank account of a transfer whose evidence points to several; must be one of the evidenced accounts."),
      approved_command_digest: z.string().regex(SHA256_HEX).optional().describe("Wise only: exact lowercase SHA-256 command digest from the reviewed dry run. Required for Wise mode='execute'."),
      skip_jar_transfers: z.boolean().optional().describe("Wise only: skip Jar (savings pot) transfers (default true)."),
      skip_inter_account_legs: z.enum(["none", "outgoing", "incoming"]).optional().describe("CAMT or LHV MCP: leave out own-account transfer legs of this direction (counterparty IBAN = another own bank account) because the other account's statement books them. Default none; bound into the plan."),
      acknowledged_transfer_legs: transferLegAcknowledgementsSchema.optional().describe(`CAMT or LHV MCP: ${TRANSFER_LEG_ACKNOWLEDGEMENTS_DESCRIPTION}`),
      statement_period: statementPeriodSchema.optional().describe("Required for LHV MCP only. Fetch get_account_statement with balances through yesterday in Tallinn (today alone only for provisional_row_ids). Reuse the same object at execute."),
      operation_handle: z.string().regex(HANDLE_PATTERN).optional().describe("mode='show_details' only: operation-result handle from a prior execute."),
      cursor: z.string().max(128).optional().describe("mode='show_details' only: opaque cursor returned by the preceding page."),
      page_size: z.number().int().min(1).max(50).optional().describe("mode='show_details' only: maximum items to return (default 20, max 50)."),
    },
    { ...batch, openWorldHint: true, title: "Process Bank Input" },
    async (args: BankArgs) => {
      const mode = args.mode ?? "prepare";
      if (args.wise_activity || args.approved_wise_ids) {
        if (mode === "show_details") {
          return textResult({ category: "wise_activity_arguments_invalid", mutation_occurred: false,
            unexpected_keys: (["wise_activity", "approved_wise_ids"] as const).filter(key => args[key] !== undefined),
            next_step: "mode='show_details' pages an earlier execute result by operation_handle; the fileless Wise activity keys are unsupported there. Use mode='prepare' or mode='execute' for wise_activity." }, true);
        }
        return handleWiseActivity(wiseOperations, args, mode === "execute");
      }

      if (mode === "show_details") {
        if (args.operation_handle === undefined) {
          return textResult({ error: "operation_handle is required for mode='show_details'.", category: "operation_handle_required", retry: "never", mutation_occurred: false }, true);
        }
        return pageHandler({ operation_handle: args.operation_handle, ...(args.cursor !== undefined ? { cursor: args.cursor } : {}), ...(args.page_size !== undefined ? { page_size: args.page_size } : {}) });
      }

      if (args.date_from && args.date_to && args.date_from > args.date_to) {
        return textResult({ error: `date_from ${args.date_from} must be on or before date_to ${args.date_to}`, category: "invalid_date_range", retry: "never", mutation_occurred: false }, true);
      }

      const source: FileInputSource = {
        ...(args.file_path !== undefined ? { file_path: args.file_path } : {}),
        ...(args.file_ref !== undefined ? { file_ref: args.file_ref } : {}),
      };

      // CAPTURE ONCE under the unified bank_input operation. A bank_input ref
      // resolves only here; a camt_input/wise_input ref cannot, so the op-mismatch
      // guard fires and this rejects without any second read.
      let snapshot: FileInputSnapshot;
      try {
        // On execute, an expired inbox file_ref may re-read the path the
        // reviewed plan bound (the executor then checks the plan identity).
        const binding = mode === "execute" && args.plan_handle !== undefined
          ? runtimeSafetyContext.planStore.boundSourcePath(args.plan_handle, 0)
          : undefined;
        snapshot = await capturePlanBoundFileInputSnapshot(source, binding, {
          runtimeSafetyContext,
          operation: FILE_REFERENCE_OPERATIONS.bank,
          allowedExtensions: [".xml", ".csv", ".json"],
          maxSize: BANK_INPUT_MAX_FILE_SIZE,
        });
      } catch (error) {
        if (error instanceof FileInputSnapshotError) {
          return textResult({
            error: error.message,
            category: error.code,
            ...(mode === "execute" ? { reason: describeSourceReReadFailure(error.code).reason } : {}),
            retry: fileInputSnapshotRetry(error.code),
            mutation_occurred: false,
          }, true);
        }
        throw error;
      }

      // AUTO-DETECT from the captured bytes (both preflights). No second read.
      const detected = detectBankInputFormat(snapshot);
      if (detected.format === "ambiguous" || detected.format === "unsupported") {
        return textResult({
          error: detected.format === "ambiguous"
            ? "The file matched both CAMT.053 and Wise CSV signatures and cannot be routed."
            : "The file was not recognized as a CAMT.053 statement, an LHV MCP statement JSON or a Wise transaction-history CSV.",
          category: detected.format === "ambiguous" ? "bank_input_ambiguous" : "bank_input_unsupported",
          camt_rejected_field_count: detected.camt_rejected_field_count,
          wise_rejected_field_count: detected.wise_rejected_field_count,
          retry: "never",
          mutation_occurred: false,
        }, true);
      }

      if (detected.format === "wise" && args.statement_period !== undefined) {
        return textResult({
          error: "statement_period applies to an LHV MCP statement only; this file is a Wise CSV.",
          category: "invalid_argument_for_input",
          retry: "never",
          mutation_occurred: false,
        }, true);
      }
      if (detected.format === "lhv_json") {
        return handleCamt(mode, args, source, snapshot, detected.iban, "EUR");
      }
      if (detected.format === "wise" && args.acknowledged_transfer_legs !== undefined) {
        return textResult({
          error: "acknowledged_transfer_legs applies to CAMT.053 and LHV MCP statements only; this file is a Wise CSV (use journalized_transfer_ids).",
          category: "invalid_argument_for_input",
          retry: "never",
          mutation_occurred: false,
        }, true);
      }
      if (detected.format === "wise" && args.skip_inter_account_legs !== undefined) {
        return textResult({
          error: "skip_inter_account_legs applies to CAMT.053 and LHV MCP statements only; this file is a Wise CSV.",
          category: "invalid_argument_for_input",
          retry: "never",
          mutation_occurred: false,
        }, true);
      }
      return detected.format === "camt"
        ? handleCamt(mode, args, source, snapshot, detected.preflight.value.statement_metadata.iban, detected.preflight.value.statement_metadata.currency)
        : handleWise(mode, args, source, snapshot);
    },
  );
}

