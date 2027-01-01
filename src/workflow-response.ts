import { arrayAt, isRecord, numberAt, recordAt, stringAt } from "./record-utils.js";
import { currentToolProfile, isProfileUnavailableBlocker, projectActionForCurrentProfile, remapHiddenGranularTool } from "./tool-profile.js";
import { buildWorkflowActionV2, type BuildWorkflowActionV2Options, type WorkflowActionV2 } from "./workflow-action-v2.js";
import type { WorkflowStateStore } from "./workflow-state-store.js";
export { remapGuidedBankFacade, remapHiddenGranularTool } from "./tool-profile.js";

export type WorkflowActionKind =
  | "tool_call"
  | "answer_question"
  | "review_item"
  | "approve_tool_call"
  | "done";

export interface WorkflowAction {
  kind: WorkflowActionKind;
  label: string;
  why: string;
  approval_required: boolean;
  tool?: string;
  args?: Record<string, unknown>;
  question?: string;
  recommendation?: string;
}

export interface ApprovalPreview {
  title: string;
  summary: string;
  approval_required: true;
  source_tool: string;
  execute_tool: string;
  execute_args: Record<string, unknown>;
  accounting_impact: string[];
  duplicate_risk: string;
  source_documents: string[];
}

export interface WorkflowEnvelope {
  contract: "workflow_action_v1";
  summary: string;
  done: unknown[];
  needs_decision: unknown[];
  needs_review: unknown[];
  recommended_next_action: WorkflowAction;
  available_actions: WorkflowAction[];
  approval_previews: ApprovalPreview[];
}

interface BuildWorkflowEnvelopeOptions {
  summary: string;
  done?: unknown[];
  needs_decision?: unknown[];
  needs_review?: unknown[];
  recommended_step?: unknown;
  dry_run_steps?: unknown[];
  approval_previews?: ApprovalPreview[];
  fallback_actions?: WorkflowAction[];
  /**
   * The dry_run_steps come from a pipeline that minted no consume-once plan
   * handles (the accounting inbox dry run). Their execute step would fail with
   * plan_handle_required, so an approvable step becomes a "rerun the dry run"
   * tool call (which returns the handle) instead of an approval card.
   */
  dry_run_steps_without_plan_handles?: boolean;
}

type MaterializingDryRunTool =
  | "import_camt053"
  | "import_wise_transactions"
  | "process_receipt_batch"
  | "apply_transaction_classifications"
  | "auto_confirm_exact_matches"
  | "reconcile_inter_account_transfers";

// --- Hidden-granular → merged entry-point remap -----------------------------
//
// With EARVELDAJA_EXPOSE_GRANULAR_TOOLS unset (the default) the 10 granular
// constituent tools are not registered in tools/list. The merged entry points
// still delegate to them internally and, when they emit a workflow_action_v1
// envelope, name the granular delegate as the next action / approval to run.
// Left unrewritten, the contract would point the caller at a tool that is not
// in tools/list. These helpers rewrite any granular tool named in an emitted
// envelope back to its merged entry point plus the equivalent `mode`, so the
// contract only ever names a tool the caller can actually invoke. The merged
// tools are always registered, so this remap is applied unconditionally (it is
// a no-op for any name that is not a hidden granular constituent).
function remapHiddenGranularAction(action: unknown): unknown {
  if (!isRecord(action)) return action;
  const tool = stringAt(action, "tool");
  if (!tool) return action;
  const remapped = remapHiddenGranularTool(tool, recordAt(action, "args") ?? {});
  return projectActionForCurrentProfile(remapped
    ? { ...action, tool: remapped.tool, args: remapped.args }
    : { ...action, tool, args: recordAt(action, "args") ?? {} });
}

function remapHiddenGranularApprovalPreview(preview: unknown): unknown {
  if (!isRecord(preview)) return preview;
  const tool = stringAt(preview, "execute_tool");
  if (!tool) return preview;
  const remapped = remapHiddenGranularTool(tool, recordAt(preview, "execute_args") ?? {});
  if (!remapped) return preview;
  return { ...preview, source_tool: remapped.tool, execute_tool: remapped.tool, execute_args: remapped.args };
}

/**
 * Fields the remap adds when an action carries a needs_review blocker: the
 * blocked proposals move to needs_review and the only remaining action is the
 * setup / resolve step.
 */
export type BlockedWorkflowFields = {
  status: "needs_review";
  blocker: Record<string, unknown>;
  proposal: Record<string, unknown>;
  blocked_proposals: Record<string, unknown>[];
  safe_action_context: Record<string, unknown>[];
  action_proposals: Record<string, unknown>[];
};

/** A remapped v1 envelope: the blocked fields are present only on the blocked branch. */
export type RemappedWorkflowEnvelope = WorkflowEnvelope & Partial<BlockedWorkflowFields>;

export function remapHiddenGranularWorkflowEnvelope(workflow: WorkflowEnvelope): RemappedWorkflowEnvelope;
export function remapHiddenGranularWorkflowEnvelope(workflow: unknown): unknown;
/**
 * Rewrites every granular tool named in a workflow envelope's actions and
 * approval previews to its merged entry point. Operates on the loosely-typed
 * envelope (it may be a parsed JSON record forwarded from a delegated tool), so
 * it never assumes the concrete WorkflowEnvelope shape.
 */
export function remapHiddenGranularWorkflowEnvelope(workflow: unknown): unknown {
  if (!isRecord(workflow)) return workflow;
  const next: Record<string, unknown> = { ...workflow };
  if (workflow.recommended_next_action !== undefined) {
    next.recommended_next_action = remapHiddenGranularAction(workflow.recommended_next_action);
  }
  if (workflow.available_actions !== undefined) {
    next.available_actions = arrayAt(workflow, "available_actions").map(remapHiddenGranularAction);
  }
  if (workflow.approval_previews !== undefined) {
    next.approval_previews = arrayAt(workflow, "approval_previews").map(remapHiddenGranularApprovalPreview);
  }
  const actions = [next.recommended_next_action, ...arrayAt(next, "available_actions")].filter(isRecord);
  const uniqueByValue = (records: Record<string, unknown>[]): Record<string, unknown>[] => {
    const seen = new Set<string>();
    return records.filter((record) => {
      let key: string;
      try {
        key = JSON.stringify(record);
      } catch {
        return true;
      }
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  };
  const blockedActions = actions.filter((action) => isRecord(action.blocker) && action.status === "needs_review");
  if (blockedActions.length > 0) {
    const blockedProposals = uniqueByValue(blockedActions.map((action) => recordAt(action, "proposal") ?? {}));
    const safeActionContext = uniqueByValue(actions.filter((action) => !(isRecord(action.blocker) && action.status === "needs_review")));
    const actionProposals = uniqueByValue(actions.map((action) =>
      isRecord(action.blocker) && action.status === "needs_review"
        ? (recordAt(action, "proposal") ?? {})
        : action
    ));
    const blocker = blockedActions[0]!.blocker;
    const blockerMessage = String(recordAt(blockedActions[0]!, "blocker")?.message ?? "This action needs the owner's decision.");
    const setupAction: WorkflowAction = isProfileUnavailableBlocker(blocker)
      ? {
          kind: "tool_call",
          label: "Show setup and profile instructions",
          why: "Switch to standard or full before running a fresh preview.",
          approval_required: false,
          tool: "get_setup_instructions",
          args: {},
        }
      // Not a profile problem: switching profile would not help. Ask instead.
      : {
          kind: "answer_question",
          label: "Resolve the blocked action",
          why: blockerMessage,
          approval_required: false,
          question: blockerMessage,
        };
    next.status = "needs_review";
    next.blocker = blocker;
    next.proposal = blockedProposals[0];
    next.blocked_proposals = blockedProposals;
    next.safe_action_context = safeActionContext;
    next.action_proposals = actionProposals;
    next.needs_review = [...arrayAt(next, "needs_review"), ...blockedProposals];
    next.recommended_next_action = setupAction;
    next.available_actions = [setupAction];
    next.approval_previews = [];
  }
  return next;
}

/**
 * Convenience for the merged tools that forward a delegated granular tool's raw
 * result: remap the `workflow` envelope nested on that result object. A no-op
 * when the result carries no workflow envelope.
 */
export function remapHiddenGranularWorkflowResult(result: unknown): unknown {
  if (!isRecord(result) || !isRecord(result.workflow)) return result;
  return { ...result, workflow: remapHiddenGranularWorkflowEnvelope(result.workflow) };
}

function humanizeToolName(name: string): string {
  return name
    .split(/[_-]+/)
    .filter(Boolean)
    .map(segment => segment.charAt(0).toUpperCase() + segment.slice(1))
    .join(" ");
}

function questionLabel(prompt: string): string {
  const normalized = prompt.toLowerCase();
  if (normalized.includes("bank account dimension") || normalized.includes("bank dimension")) {
    return "Choose bank account dimension";
  }
  if (normalized.includes("fee") && normalized.includes("dimension")) {
    return "Choose fee expense dimension";
  }
  if (normalized.includes("storage_scope") || (normalized.includes("local") && normalized.includes("global"))) {
    return "Choose credential storage scope";
  }
  if (normalized.includes("apikey") || normalized.includes("which file") || normalized.includes("file should be imported")) {
    return "Choose credential file";
  }
  if (normalized.includes("supplier")) {
    return "Confirm supplier choice";
  }
  if (normalized.includes("account")) {
    return "Choose account";
  }
  return "Answer next workflow question";
}

function actionLabelForTool(tool: string, args: Record<string, unknown>): string {
  const mode = typeof args.mode === "string" ? args.mode : undefined;
  const action = typeof args.action === "string" ? args.action : undefined;
  const execute = typeof args.execute === "boolean" ? args.execute : undefined;
  const dryRun = typeof args.dry_run === "boolean" ? args.dry_run : undefined;

  switch (tool) {
    case "accounting_inbox":
      return "Scan accounting inbox";
    case "continue_accounting_workflow":
      if (action === "resolve_review") return "Resolve accounting review item";
      if (action === "prepare_action") return "Prepare review action for approval";
      return "Continue accounting workflow";
    case "extract_pdf_invoice":
      return "Extract invoice data";
    case "validate_invoice_data":
      return "Validate invoice totals";
    case "resolve_supplier":
      return "Resolve supplier";
    case "detect_duplicate_purchase_invoice":
      return "Check duplicate invoice risk";
    case "suggest_booking":
      return "Suggest invoice booking";
    case "create_purchase_invoice_from_pdf":
      return "Create purchase invoice";
    case "confirm_purchase_invoice":
      return "Confirm purchase invoice";
    case "receipt_batch":
      if (mode === "scan") return "Scan receipt folder";
      if (mode === "dry_run") return "Preview receipt batch booking";
      if (mode === "create") return "Create receipt batch invoices";
      if (mode === "create_and_confirm") return "Create and confirm receipt batch";
      return "Process receipt batch";
    case "process_camt053":
      if (mode === "parse") return "Parse CAMT statement";
      if (mode === "dry_run") return "Preview CAMT statement import";
      if (mode === "execute") return "Import CAMT bank transactions";
      return "Process CAMT statement";
    case "import_camt053":
      return execute ? "Import CAMT bank transactions" : "Preview CAMT statement import";
    case "import_wise_transactions":
      return execute ? "Import Wise transactions" : "Preview Wise transaction import";
    case "classify_bank_transactions":
      if (mode === "classify") return "Classify unmatched bank transactions";
      if (mode === "dry_run_apply") return "Preview transaction classification booking";
      if (mode === "execute_apply") return "Apply transaction classifications";
      return "Classify bank transactions";
    case "apply_transaction_classifications":
      return execute ? "Apply transaction classifications" : "Preview transaction classification booking";
    case "reconcile_bank_transactions":
      if (mode === "suggest") return "Find bank transaction matches";
      if (mode === "dry_run_auto_confirm") return "Preview exact-match confirmations";
      if (mode === "execute_auto_confirm") return "Confirm exact bank matches";
      if (mode === "inter_account_dry_run") return "Preview inter-account transfer reconciliation";
      return "Reconcile bank transactions";
    case "auto_confirm_exact_matches":
      return execute ? "Confirm exact bank matches" : "Preview exact-match confirmations";
    case "reconcile_inter_account_transfers":
      return execute ? "Reconcile inter-account transfers" : "Preview inter-account transfer reconciliation";
    case "month_end_close_checklist":
      return "Check month-end blockers";
    case "find_missing_documents":
      return "Find missing source documents";
    case "compute_trial_balance":
      return "Compute trial balance";
    case "compute_profit_and_loss":
      return "Compute profit and loss";
    case "compute_balance_sheet":
      return "Compute balance sheet";
    case "compute_receivables_aging":
      return "Compute receivables aging";
    case "compute_payables_aging":
      return "Compute payables aging";
    case "find_client_by_code":
    case "search_client":
      return "Check existing supplier";
    case "create_client":
      return "Create supplier";
    case "parse_lightyear_statement":
      return "Parse Lightyear statement";
    case "parse_lightyear_capital_gains":
      return "Parse Lightyear capital gains";
    case "lightyear_portfolio_summary":
      return "Preview Lightyear cost basis";
    case "book_lightyear_trades":
      return dryRun === false ? "Book Lightyear trades" : "Preview Lightyear trade bookings";
    case "book_lightyear_distributions":
      return dryRun === false ? "Book Lightyear distributions" : "Preview Lightyear distribution bookings";
    case "book_lightyear_fx_revaluation":
      return dryRun === false ? "Revalue Lightyear USD pool" : "Preview Lightyear USD revaluation";
    case "get_setup_instructions":
      return "Inspect credential setup";
    case "import_apikey_credentials":
      return "Import API credentials";
    case "list_connections":
      return "List configured connections";
    default:
      return humanizeToolName(tool);
  }
}

function actionFromQuestion(question: unknown): WorkflowAction | undefined {
  if (!isRecord(question)) return undefined;
  const prompt = stringAt(question, "summary") ?? stringAt(question, "question");
  if (!prompt) return undefined;

  return {
    kind: "answer_question",
    label: questionLabel(prompt),
    question: prompt,
    recommendation: stringAt(question, "recommendation"),
    why: "This missing input blocks the next safe workflow step.",
    approval_required: false,
  };
}

function actionFromReviewItem(reviewItem: unknown): WorkflowAction | undefined {
  if (!isRecord(reviewItem)) return undefined;
  const resolverInput = recordAt(reviewItem, "resolver_input") ?? reviewItem;
  // Without a review_type, resolve_review can only answer unsupported_review_type:
  // such an item is a direct action whose recommendation is the next step.
  if (!stringAt(resolverInput, "review_type")) {
    return {
      kind: "review_item",
      label: "Act on the first accounting review item",
      why: stringAt(reviewItem, "summary") ?? "A review item needs accounting judgement before execution.",
      recommendation: stringAt(reviewItem, "recommendation"),
      approval_required: false,
    };
  }
  return {
    kind: "review_item",
    label: "Resolve the first accounting review item",
    tool: "continue_accounting_workflow",
    args: { action: "resolve_review", review_item_json: resolverInput },
    why: stringAt(reviewItem, "summary") ?? "A review item needs accounting judgement before execution.",
    recommendation: stringAt(reviewItem, "recommendation"),
    approval_required: false,
  };
}

export function actionFromRecommendedStep(step: unknown): WorkflowAction | undefined {
  if (!isRecord(step)) return undefined;
  const tool = stringAt(step, "tool");
  if (!tool) return undefined;
  const args = recordAt(step, "suggested_args") ?? recordAt(step, "args") ?? {};
  return {
    kind: "tool_call",
    label: actionLabelForTool(tool, args),
    tool,
    args,
    why: stringAt(step, "reason") ?? stringAt(step, "why") ?? stringAt(step, "purpose") ?? "Run the next safe workflow step.",
    approval_required: false,
  };
}

function actionFromApprovalPreview(preview: ApprovalPreview): WorkflowAction {
  return {
    kind: "approve_tool_call",
    label: preview.title,
    tool: preview.execute_tool,
    args: preview.execute_args,
    why: preview.summary,
    approval_required: true,
  };
}

// An approvable dry-run step that carries no plan_handle: point the caller at
// the tool's own dry run (which mints the handle its execute step requires)
// rather than at an execute call that would fail with plan_handle_required.
function planHandleActionFromDryRunStep(step: unknown): WorkflowAction | undefined {
  const preview = approvalPreviewFromDryRunStep(step);
  if (!preview || !isRecord(step)) return undefined;
  const args = recordAt(step, "suggested_args") ?? {};
  return {
    kind: "tool_call",
    label: actionLabelForTool(preview.source_tool, args),
    tool: preview.source_tool,
    args,
    why: `${preview.summary} Run this dry run to get the approval plan_handle its execute step requires; this preview minted none.`,
    approval_required: false,
  };
}

function blockedDryRunLabel(tool: MaterializingDryRunTool): string {
  switch (tool) {
    case "import_camt053":
      return "Review blocked CAMT dry run";
    case "import_wise_transactions":
      return "Review blocked Wise dry run";
    case "process_receipt_batch":
      return "Review blocked receipt batch dry run";
    case "apply_transaction_classifications":
      return "Review blocked transaction classification dry run";
    case "auto_confirm_exact_matches":
      return "Review blocked exact-match confirmation dry run";
    case "reconcile_inter_account_transfers":
      return "Review blocked inter-account reconciliation dry run";
  }
}

function isMaterializingDryRunTool(tool: string): tool is MaterializingDryRunTool {
  return DRY_RUN_TOOL_REGISTRY.some(spec => spec.tool === tool);
}

function doneAction(): WorkflowAction {
  return {
    kind: "done",
    label: "No workflow action is currently pending",
    why: "There are no unanswered questions, review items, approval cards, or recommended dry-run steps in this response.",
    approval_required: false,
  };
}

export function buildWorkflowEnvelope(options: BuildWorkflowEnvelopeOptions): WorkflowEnvelope {
  const done = options.done ?? [];
  const needsDecision = options.needs_decision ?? [];
  const needsReview = options.needs_review ?? [];
  const dryRunSteps = options.dry_run_steps ?? [];
  const handleLess = options.dry_run_steps_without_plan_handles === true;
  const approvalPreviews = [
    ...(options.approval_previews ?? []),
    ...(handleLess ? [] : approvalPreviewsFromDryRunSteps(dryRunSteps)),
  ];
  const planHandleActions = handleLess
    ? dryRunSteps
      .map(planHandleActionFromDryRunStep)
      .filter((action): action is WorkflowAction => action !== undefined)
    : [];
  const blockedDryRunActions = workflowActionsFromBlockedDryRunSteps(dryRunSteps);
  const recommendedAction = actionFromRecommendedStep(options.recommended_step);
  const decisionActions = needsDecision
    .slice(0, 1)
    .map(actionFromQuestion)
    .filter((action): action is WorkflowAction => action !== undefined);
  const reviewActions = needsReview
    .slice(0, 3)
    .map(actionFromReviewItem)
    .filter((action): action is WorkflowAction => action !== undefined);

  const availableActions: WorkflowAction[] = [
    ...approvalPreviews.map(actionFromApprovalPreview),
    ...planHandleActions,
    ...blockedDryRunActions,
    ...(recommendedAction ? [recommendedAction] : []),
    ...decisionActions,
    ...reviewActions,
    ...(options.fallback_actions ?? []),
  ];

  const workflow: WorkflowEnvelope = {
    contract: "workflow_action_v1",
    summary: options.summary,
    done,
    needs_decision: needsDecision,
    needs_review: needsReview,
    recommended_next_action: availableActions[0] ?? doneAction(),
    available_actions: availableActions,
    approval_previews: approvalPreviews,
  };
  return currentToolProfile() === "guided" || currentToolProfile() === "guided-sales"
    ? remapHiddenGranularWorkflowEnvelope(workflow)
    : workflow;
}

/**
 * Route a built v1 workflow envelope to the profile-appropriate output. Guided
 * and guided-sales receive the compact, additive `workflow_action_v2` envelope
 * backed by an opaque workflow handle; standard and full keep the byte-compatible
 * `workflow_action_v1` envelope unchanged. A workflow handle never records or
 * implies approval and grants no mutation authority.
 */
export function projectWorkflowResponse(
  envelope: WorkflowEnvelope,
  store: WorkflowStateStore,
  options: BuildWorkflowActionV2Options = {},
): WorkflowEnvelope | WorkflowActionV2 {
  const profile = currentToolProfile();
  return profile === "guided" || profile === "guided-sales"
    ? buildWorkflowActionV2(envelope, store, options)
    : envelope;
}

function sourceDocuments(args: Record<string, unknown>): string[] {
  return [args.file_path, args.folder_path]
    .filter((value): value is string => typeof value === "string" && value.length > 0);
}

function withExecuteTrue(args: Record<string, unknown>): Record<string, unknown> {
  return { ...args, execute: true };
}

function withReceiptCreateMode(args: Record<string, unknown>): Record<string, unknown> {
  const { execute: _execute, execution_mode: _executionMode, ...rest } = args;
  return { ...rest, execution_mode: "create" };
}

function impactLine(count: number | undefined, singular: string, plural = `${singular}s`): string | undefined {
  if (!count || count <= 0) return undefined;
  return `${count} ${count === 1 ? singular : plural}`;
}

function receiptSignalCounts(preview: Record<string, unknown>): { partialOcrFailure: number; lowOcrConfidence: number } {
  let partialOcrFailure = 0;
  let lowOcrConfidence = 0;
  for (const result of arrayAt(preview, "results") ?? []) {
    if (!isRecord(result)) continue;
    const fallback = recordAt(result, "llm_fallback");
    const signals = fallback ? arrayAt(fallback, "confidence_signals") : undefined;
    if (!signals) continue;
    if (signals.includes("partial_ocr_failure")) partialOcrFailure += 1;
    if (signals.includes("low_ocr_confidence")) lowOcrConfidence += 1;
  }
  return { partialOcrFailure, lowOcrConfidence };
}

type DryRunToolCounts = Record<string, number>;

interface DryRunToolSpec {
  tool: MaterializingDryRunTool;
  title: string;
  defaultSummary: (counts: DryRunToolCounts) => string;
  executeArgs: (args: Record<string, unknown>) => Record<string, unknown>;
  extractCounts: (preview: Record<string, unknown>) => DryRunToolCounts;
  canApprove: (counts: DryRunToolCounts) => boolean;
  buildImpact: (counts: DryRunToolCounts, preview: Record<string, unknown>) => string[];
  duplicateRisk: (counts: DryRunToolCounts) => string;
  blockedReasons: (counts: DryRunToolCounts) => string[];
  /** Whole sentences for counts that stop this preview's own approval step but not the plan itself. */
  blockedNotes?: (counts: DryRunToolCounts) => string[];
}

const DRY_RUN_TOOL_REGISTRY: DryRunToolSpec[] = [
  {
    tool: "import_camt053",
    title: "Approve CAMT transaction import",
    defaultSummary: counts => `CAMT dry run would create ${counts.created} transaction(s).`,
    executeArgs: withExecuteTrue,
    extractCounts: preview => ({
      created: numberAt(preview, "created_count") ?? 0,
      duplicateCount: numberAt(preview, "possible_duplicate_count") ?? 0,
      errorCount: numberAt(preview, "error_count") ?? 0,
      skipped: numberAt(preview, "skipped_count") ?? 0,
      journalReviewCount: numberAt(preview, "journal_review_count") ?? 0,
    }),
    canApprove: counts => counts.created > 0 && counts.duplicateCount <= 0 && counts.errorCount <= 0,
    buildImpact: counts => [
      impactLine(counts.created, "bank transaction"),
      impactLine(counts.skipped, "skipped row"),
      counts.journalReviewCount > 0
        ? `${counts.journalReviewCount} skipped row(s) match an existing journal ambiguously and stay unimported until reviewed`
        : undefined,
      counts.errorCount > 0 ? `${counts.errorCount} import error(s) must be reviewed before approval` : undefined,
    ].filter((line): line is string => line !== undefined),
    duplicateRisk: counts => [
      counts.duplicateCount > 0
        ? `${counts.duplicateCount} possible duplicate(s) were reported; review them before approval, because approving the plan creates these rows too.`
        : "No possible duplicate transactions were reported by the dry run.",
      counts.journalReviewCount > 0
        ? `${counts.journalReviewCount} skipped row(s) need existing-journal review (needs_review camt_journal_review); approval does not import them.`
        : undefined,
    ].filter((line): line is string => line !== undefined).join(" "),
    blockedReasons: counts => [
      impactLine(counts.errorCount, "import error"),
    ].filter((line): line is string => line !== undefined),
    // Deliberate stop: a preview with possible duplicates gets no ready-made approval; the rows are reviewed first.
    blockedNotes: counts => counts.duplicateCount > 0
      ? [`${counts.duplicateCount} ${counts.duplicateCount === 1 ? "row" : "rows"} may duplicate existing ones; review them first, because approving the plan creates them too. ` +
          "Clean up after execute with cleanup_camt_possible_duplicate."]
      : [],
  },
  {
    tool: "import_wise_transactions",
    title: "Approve Wise transaction import",
    defaultSummary: counts => `Wise dry run would create ${counts.created} transaction(s).`,
    executeArgs: withExecuteTrue,
    extractCounts: preview => ({
      created: numberAt(preview, "created") ?? 0,
      commandCount: numberAt(preview, "command_count") ?? numberAt(preview, "created") ?? 0,
      errorCount: numberAt(preview, "error_count") ?? 0,
      skipped: numberAt(preview, "skipped") ?? 0,
      // Fail-closed: a preview without blocking_review_count (an older
      // producer) blocks on every review it counts.
      reviewCount: numberAt(preview, "blocking_review_count") ?? numberAt(preview, "needs_review") ?? 0,
      separateFollowUpCount: numberAt(preview, "separate_follow_up_count") ?? 0,
      nonBlockingReviewCount: Math.max(0, (numberAt(preview, "needs_review") ?? 0) - (numberAt(preview, "separate_follow_up_count") ?? 0) -
        (numberAt(preview, "blocking_review_count") ?? numberAt(preview, "needs_review") ?? 0)),
    }),
    canApprove: counts => counts.commandCount > 0 && counts.errorCount <= 0 && counts.reviewCount <= 0,
    buildImpact: (counts) => [
      impactLine(counts.created, "bank transaction"),
      impactLine(counts.skipped, "skipped row"),
      counts.separateFollowUpCount > 0 ? `Reconcile ${counts.separateFollowUpCount} Wise follow-up${counts.separateFollowUpCount === 1 ? "" : "s"} separately. This approval excludes ${counts.separateFollowUpCount === 1 ? "it" : "them"}.` : undefined,
      counts.nonBlockingReviewCount > 0
        ? `${counts.nonBlockingReviewCount} transfer(s) will be imported as unconfirmed ordinary rows; to book one as an own transfer, re-run the preview with it in confirm_own_transfer_ids`
        : undefined,
      counts.reviewCount > 0 ? `${counts.reviewCount} Wise review(s) must be resolved before approval` : undefined,
      counts.errorCount > 0 ? `${counts.errorCount} import error(s) must be reviewed before approval` : undefined,
    ].filter((line): line is string => line !== undefined),
    duplicateRisk: () => "Review skipped rows, transfer handling, and invoice_currency_fixes before approval. Execution confirms or links source bank transactions where the dry run shows fee or inter-account handling.",
    blockedReasons: counts => [
      impactLine(counts.reviewCount, "Wise review blocking approval", "Wise reviews blocking approval"),
      impactLine(counts.errorCount, "import error"),
    ].filter((line): line is string => line !== undefined),
  },
  {
    tool: "process_receipt_batch",
    title: "Approve receipt batch booking",
    defaultSummary: counts => `Receipt dry run would create ${counts.wouldCreate} invoice(s).`,
    executeArgs: withReceiptCreateMode,
    extractCounts: preview => {
      const created = numberAt(preview, "created") ?? 0;
      const dryRunPreview = numberAt(preview, "dry_run_preview") ?? 0;
      return {
        created,
        dryRunPreview,
        wouldCreate: created > 0 ? created : dryRunPreview,
        matched: numberAt(preview, "matched") ?? 0,
        skippedDuplicate: numberAt(preview, "skipped_duplicate") ?? 0,
        reviewCount: numberAt(preview, "needs_review") ?? 0,
        failed: numberAt(preview, "failed") ?? 0,
        ...receiptSignalCounts(preview),
      };
    },
    canApprove: counts =>
      (counts.wouldCreate > 0 || counts.matched > 0) &&
      counts.skippedDuplicate <= 0 &&
      counts.reviewCount <= 0 &&
      counts.failed <= 0 &&
      counts.partialOcrFailure <= 0 &&
      counts.lowOcrConfidence <= 0,
    buildImpact: counts => [
      impactLine(counts.wouldCreate, "purchase invoice"),
      impactLine(counts.matched, "matched transaction"),
      impactLine(counts.skippedDuplicate, "skipped duplicate"),
      counts.partialOcrFailure > 0 ? `${counts.partialOcrFailure} receipt(s) with partial OCR failure requiring review` : undefined,
      counts.reviewCount > 0 ? `${counts.reviewCount} receipt(s) still need review before approval` : undefined,
      counts.failed > 0 ? `${counts.failed} receipt(s) failed and should be fixed before approval` : undefined,
    ].filter((line): line is string => line !== undefined),
    duplicateRisk: counts => counts.skippedDuplicate > 0 || counts.reviewCount > 0 || counts.failed > 0 || counts.partialOcrFailure > 0 || counts.lowOcrConfidence > 0
      ? "Review unresolved receipt items before approving execution."
      : "No unresolved receipt review items were reported by the dry run.",
    blockedReasons: counts => [
      impactLine(counts.skippedDuplicate, "skipped duplicate"),
      impactLine(counts.reviewCount, "receipt needing review", "receipts needing review"),
      impactLine(counts.failed, "failed receipt"),
      impactLine(counts.partialOcrFailure, "receipt with partial OCR failure", "receipts with partial OCR failure"),
      impactLine(counts.lowOcrConfidence, "receipt with low OCR confidence", "receipts with low OCR confidence"),
    ].filter((line): line is string => line !== undefined),
  },
  {
    tool: "apply_transaction_classifications",
    title: "Approve transaction classification booking",
    defaultSummary: counts => `Classification dry run would create ${counts.invoices} purchase invoice(s) and confirm ${counts.direct} group(s) directly to an account.`,
    executeArgs: withExecuteTrue,
    extractCounts: preview => ({
      invoices: numberAt(preview, "would_create") ?? 0,
      invoiceGroups: (numberAt(preview, "dry_run_preview") ?? 0) - (numberAt(preview, "direct_confirmation") ?? 0),
      direct: numberAt(preview, "direct_confirmation") ?? 0,
      skipped: numberAt(preview, "skipped") ?? 0,
      failed: numberAt(preview, "failed") ?? 0,
    }),
    canApprove: counts => counts.invoices + counts.direct > 0 && counts.failed <= 0,
    buildImpact: counts => [
      impactLine(counts.invoices, "purchase invoice"),
      impactLine(counts.invoiceGroups, "purchase invoice group"),
      impactLine(counts.direct, "group whose bank transactions are confirmed directly to an account (no purchase invoice)", "groups whose bank transactions are confirmed directly to an account (no purchase invoice)"),
      impactLine(counts.skipped, "skipped classification"),
      counts.failed > 0 ? `${counts.failed} classification group(s) failed and should be fixed before approval` : undefined,
    ].filter((line): line is string => line !== undefined),
    duplicateRisk: () => "Review the classification source groups before approving execution.",
    blockedReasons: counts => [
      impactLine(counts.failed, "failed classification group"),
    ].filter((line): line is string => line !== undefined),
  },
  {
    tool: "auto_confirm_exact_matches",
    title: "Approve exact-match transaction confirmations",
    defaultSummary: counts => `Exact-match dry run would confirm ${counts.autoConfirmed} bank transaction(s).`,
    executeArgs: withExecuteTrue,
    extractCounts: preview => ({
      autoConfirmed: numberAt(preview, "auto_confirmed") ?? 0,
      skipped: numberAt(preview, "skipped") ?? 0,
      errorCount: numberAt(preview, "error_count") ?? 0,
    }),
    canApprove: counts => counts.autoConfirmed > 0 && counts.skipped <= 0 && counts.errorCount <= 0,
    buildImpact: counts => [
      impactLine(counts.autoConfirmed, "bank transaction confirmation"),
      impactLine(counts.skipped, "skipped transaction"),
      counts.errorCount > 0 ? `${counts.errorCount} confirmation error(s) must be reviewed before approval` : undefined,
    ].filter((line): line is string => line !== undefined),
    duplicateRisk: () => "Review invoice and transaction matches before approving confirmation.",
    // The preview reports its skipped rows as errors too: only what goes beyond them is an error of its own.
    blockedReasons: counts => [
      impactLine(Math.max(0, counts.errorCount - counts.skipped), "confirmation error"),
    ].filter((line): line is string => line !== undefined),
    // Deliberate stop: a preview with skipped rows gets no ready-made approval; the skipped rows are reviewed first.
    blockedNotes: counts => counts.skipped > 0
      ? [`${counts.skipped} skipped ${counts.skipped === 1 ? "row stays" : "rows stay"} unconfirmed; review ${counts.skipped === 1 ? "it" : "them"} first.` +
          (counts.autoConfirmed > 0 ? " The plan covers only the listed rows; approve it or narrow with transaction_ids." : "")]
      : [],
  },
  {
    tool: "reconcile_inter_account_transfers",
    title: "Approve inter-account transfer reconciliation",
    defaultSummary: counts => `Inter-account dry run would reconcile ${counts.matchedPairs + counts.matchedOneSided} transfer(s)` +
      (counts.mirrorDeletions > 0 ? ` and delete ${counts.mirrorDeletions} proposed mirror row(s).` : "."),
    executeArgs: withExecuteTrue,
    extractCounts: preview => ({
      matchedPairs: numberAt(preview, "matched_pairs") ?? 0,
      matchedOneSided: numberAt(preview, "matched_one_sided") ?? 0,
      mirrorDeletions: numberAt(preview, "mirror_deletions_planned") ?? 0,
      skippedAlreadyHandled: numberAt(preview, "skipped_already_handled") ?? 0,
      skippedAmbiguous: numberAt(preview, "skipped_ambiguous") ?? 0,
      errorCount: numberAt(preview, "error_count") ?? 0,
    }),
    canApprove: counts => (counts.matchedPairs + counts.matchedOneSided + counts.mirrorDeletions) > 0 && counts.skippedAmbiguous <= 0 && counts.errorCount <= 0,
    buildImpact: counts => [
      impactLine(counts.matchedPairs, "inter-account transfer pair"),
      impactLine(counts.matchedOneSided, "one-sided inter-account transfer"),
      counts.mirrorDeletions > 0 ? `${counts.mirrorDeletions} proposed mirror bank row deletion(s) (verify each against the bank statements)` : undefined,
      impactLine(counts.skippedAlreadyHandled, "already handled transfer"),
      counts.skippedAmbiguous > 0 ? `${counts.skippedAmbiguous} ambiguous transfer(s) must be reviewed before approval` : undefined,
      counts.errorCount > 0 ? `${counts.errorCount} reconciliation error(s) must be reviewed before approval` : undefined,
    ].filter((line): line is string => line !== undefined),
    duplicateRisk: () => "Existing inter-account journals are checked before approval; review already-handled and ambiguous transfers.",
    blockedReasons: counts => [
      impactLine(counts.errorCount, "reconciliation error"),
    ].filter((line): line is string => line !== undefined),
    // Deliberate stop, as above: the ambiguous transfers are reviewed first, though the plan never touches them.
    blockedNotes: counts => counts.skippedAmbiguous > 0
      ? [`${counts.skippedAmbiguous} ambiguous ${counts.skippedAmbiguous === 1 ? "transfer stays" : "transfers stay"} unconfirmed; check both bank statements first.` +
          (counts.matchedPairs + counts.matchedOneSided + counts.mirrorDeletions > 0 ? " The plan covers only the listed transfers." : "")]
      : [],
  },
];

export function approvalPreviewFromDryRunStep(step: unknown): ApprovalPreview | undefined {
  if (!isRecord(step)) return undefined;
  const tool = stringAt(step, "tool");
  const args = recordAt(step, "suggested_args") ?? {};
  const preview = recordAt(step, "preview");
  if (!tool || !preview) return undefined;

  const spec = DRY_RUN_TOOL_REGISTRY.find(candidate => candidate.tool === tool);
  if (!spec) return undefined;
  const counts = spec.extractCounts(preview);
  if (!spec.canApprove(counts)) return undefined;
  return {
    title: spec.title,
    summary: stringAt(step, "summary") ?? spec.defaultSummary(counts),
    approval_required: true,
    source_tool: spec.tool,
    execute_tool: spec.tool,
    execute_args: spec.executeArgs(args),
    accounting_impact: spec.buildImpact(counts, preview),
    duplicate_risk: spec.duplicateRisk(counts),
    source_documents: (() => {
      const explicit = arrayAt(step, "source_documents");
      return (explicit.length > 0 ? explicit : sourceDocuments(args))
        .filter((value): value is string => typeof value === "string" && value.length > 0);
    })(),
  };
}

export function approvalPreviewsFromDryRunSteps(steps: unknown[]): ApprovalPreview[] {
  return steps
    .map(approvalPreviewFromDryRunStep)
    .filter((preview): preview is ApprovalPreview => preview !== undefined);
}

/** Why this preview offers no approval step: real blockers as one "Blocked by" sentence, then the notes that say what to do. */
function blockedDryRunSentences(tool: MaterializingDryRunTool, preview: Record<string, unknown>): string[] {
  const spec = DRY_RUN_TOOL_REGISTRY.find(candidate => candidate.tool === tool);
  if (!spec) return [];
  const counts = spec.extractCounts(preview);
  const reasons = spec.blockedReasons(counts);
  return [...(reasons.length > 0 ? [`Blocked by ${reasons.join(", ")}.`] : []), ...(spec.blockedNotes?.(counts) ?? [])];
}

export function workflowActionFromBlockedDryRunStep(step: unknown): WorkflowAction | undefined {
  if (!isRecord(step)) return undefined;
  const tool = stringAt(step, "tool");
  const args = recordAt(step, "suggested_args") ?? {};
  const preview = recordAt(step, "preview");
  if (!tool || !isMaterializingDryRunTool(tool) || !preview) return undefined;
  if (approvalPreviewFromDryRunStep(step)) return undefined;

  const sentences = blockedDryRunSentences(tool, preview);
  if (sentences.length === 0) return undefined;

  return {
    kind: "review_item",
    label: blockedDryRunLabel(tool),
    why: [
      stringAt(step, "summary") ?? "This materializing dry run is not safe to approve yet.",
      ...sentences,
    ].join(" "),
    approval_required: false,
    args: {
      source_tool: tool,
      source_documents: sourceDocuments(args),
      preview,
    },
  };
}

export function workflowActionsFromBlockedDryRunSteps(steps: unknown[]): WorkflowAction[] {
  return steps
    .map(workflowActionFromBlockedDryRunStep)
    .filter((action): action is WorkflowAction => action !== undefined);
}

export function workflowFromAccountingInboxPayload(payload: Record<string, unknown>): WorkflowEnvelope {
  const autopilot = recordAt(payload, "autopilot");
  if (autopilot) {
    // Keep every result in autopilot history. Only steps whose source survived
    // public file-reference projection can generate a runnable follow-up.
    const history = arrayAt(autopilot, "executed_steps");
    const replayable = history.filter(step => {
      if (!isRecord(step)) return true;
      const args = recordAt(step, "suggested_args") ?? {};
      if (stringAt(args, "file_ref")) return true;
      if (step.tool === "process_receipt_batch") return !!stringAt(args, "folder_path");
      if (step.tool === "import_wise_transactions" && isRecord(args.wise_activity)) return true;
      return (step.tool !== "import_camt053" && step.tool !== "import_wise_transactions") || !!stringAt(args, "file_path");
    });
    const summary = stringAt(autopilot, "user_summary") ?? "Accounting inbox has a workflow state.";
    return buildWorkflowEnvelope({
      summary: replayable.length === history.length ? summary : summary + " Some file references are unavailable. Rescan a smaller selection before continuing.",
      done: arrayAt(autopilot, "done_automatically"),
      needs_decision: arrayAt(autopilot, "needs_one_decision"),
      needs_review: arrayAt(autopilot, "needs_accountant_review"),
      recommended_step: recordAt(autopilot, "next_recommended_action"),
      dry_run_steps: replayable,
      dry_run_steps_without_plan_handles: true,
    });
  }

  const preparedInbox = recordAt(payload, "prepared_inbox") ?? payload;
  return buildWorkflowEnvelope({
    summary: stringAt(preparedInbox, "user_summary") ?? "Prepared accounting inbox workflow.",
    done: [],
    needs_decision: arrayAt(preparedInbox, "questions"),
    needs_review: [],
    recommended_step: recordAt(preparedInbox, "next_recommended_action"),
  });
}
