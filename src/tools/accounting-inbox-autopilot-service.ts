import { createHash } from "crypto";
import { canonicalBusinessText, wrapUntrustedOcr, capUntrustedText } from "../mcp-json.js";
import { arrayAt, isRecord, numberAt, recordAt, stringArrayAt, stringAt } from "../record-utils.js";
import {
  buildCamtDuplicateReviewGuidance,
  type ReviewGuidance,
} from "../estonian-accounting-guidance.js";
import {
  buildReceiptDryRunPreview,
  receiptDryRunLeavesPendingMaterialization,
  summarizeReceiptDryRunPreview,
} from "./accounting-inbox-autopilot.js";
import type { OperationOutcome } from "../operation-outcome.js";
import type { AccountingOperations } from "../accounting-operations.js";
import type { CamtParseResult } from "../camt/types.js";
import { journalReviewClause, type CamtImportPreview } from "../camt/presenter.js";
import {
  CAMT_CLIENT_CODE_AMBIGUOUS,
  CAMT_INTER_ACCOUNT_OTHER_SIDE_KEPT,
  CAMT_LEGACY_AMOUNT_MISMATCH,
  CAMT_LOSSY_IDENTITY_AMBIGUOUS,
  CAMT_MARKER_CONFLICT_REVIEW,
  CAMT_MARKER_IDENTITY_UNFIT,
  CAMT_TRANSFER_LEG_ACKNOWLEDGED,
  CAMT_UNSPLIT_ENTRY,
  LHV_BOOKED_ROW_MISMATCH,
  LHV_CURRENCY_MISMATCH,
  isCamtJournalReviewRow,
  isQuietSkipNeedingReview,
} from "../camt/projection.js";
import {
  CAMT_BOOKING_DATE_MISMATCH,
  CAMT_SPLIT_ENTRY_DAY,
  CROSS_SOURCE_AMBIGUOUS,
  CROSS_SOURCE_BALANCE_GATE,
  CROSS_SOURCE_POSSIBLE_DUPLICATE,
  PROVISIONAL_DAY,
  WRITE_OUTCOME_PENDING,
} from "../camt/day-reconciliation.js";
import { CAMT_SETTLEMENT_TIME_UNREADABLE } from "../camt/parser.js";
import { CAMT_REVIEW_ACKNOWLEDGED } from "../camt/review-acknowledgement.js";
import type { CamtSkipCode } from "../camt/hold-registry.js";
import { ONE_TRANSFER_ONE_LEG, type InterAccountAmbiguousPairCode, type InterAccountReflessCode } from "../banking/reconciliation/hold-registry.js";
import { unroutedHoldCode } from "../hold-spec.js";
import type { WiseImportPreview } from "../wise/presenter.js";
import { wiseReviewBlocksApproval, wiseSeparateFollowUp } from "../wise/types.js";

import type { ReceiptBatchResult } from "../receipts/types.js";
import type { UnmatchedAnalysisResult } from "../receipts/classification-operations.js";
import type { InterAccountPreview } from "../banking/reconciliation/types.js";
import { DIRECTION_TYPE_CONFLICT, DIRECTION_TYPE_CONFLICT_NEXT_ACTION } from "../banking/transaction-material-snapshot.js";

interface AutopilotRecommendedStep {
  step: number;
  tool: string;
  purpose: string;
  recommended: boolean;
  suggested_args: Record<string, unknown>;
  missing_inputs: string[];
  reason: string;
}

export interface AutopilotPreparedInboxData {
  workspacePath: string;
  scan: {
    max_depth: number;
    scanned_directories: number;
    scanned_candidate_files: number;
    truncated: boolean;
  };
  camtFiles: unknown[];
  wiseFiles: unknown[];
  receiptFolders: unknown[];
  defaults: unknown;
  steps: AutopilotRecommendedStep[];
  questions: Array<{
    id: string;
    question: string;
    recommendation: string;
  }>;
  liveApiDefaultsAvailable: boolean;
}

/**
 * Freshness of the live ledger the autopilot's ledger-dependent steps read:
 * - `current`: no approved import is waiting to be materialized.
 * - `pending_imports`: an import/receipt dry run would create rows that are not
 *   yet in the ledger, so reading it now would reflect the OLD state.
 * - `failed`: an earlier import/receipt step failed, so the ledger is
 *   incomplete and unsafe to reconcile against.
 * - `pending_input`: an earlier import/receipt step was skipped (missing input,
 *   prerequisite, or credentials), so the ledger is incomplete until it runs.
 */
type AutopilotMaterializationState = "current" | "pending_imports" | "failed" | "pending_input";

interface AutopilotStepResult {
  step: number;
  tool: string;
  status: "completed" | "skipped" | "failed" | "deferred";
  purpose: string;
  summary: string;
  suggested_args: Record<string, unknown>;
  preview?: Record<string, unknown>;
  /**
   * Set on a step deferred because the ledger it reads is not `current` (M12).
   * The step is safe to run only after the pending imports are materialized and
   * a fresh ledger is loaded.
   */
  materialization_state?: AutopilotMaterializationState;
}

interface AutopilotFollowUp {
  /**
   * Deterministic, resume-stable identifier for a resolvable review item (see
   * stableReviewId). Present on every follow-up that carries a resolver_input
   * (CAMT/receipt/classification review items); absent on aggregate notices that
   * have nothing to resume against (e.g. a failed-step message).
   */
  id?: string;
  source: string;
  summary: string;
  recommendation?: string;
  compliance_basis?: string[];
  follow_up_questions?: string[];
  policy_hint?: string;
  resolver_input?: Record<string, unknown>;
  /** Set when the same review item was raised by more than one step (e.g.
   * overlapping CAMT statements); lists those steps' numbers. */
  seen_in_steps?: number[];
  /** Internal only (never emitted): positive leg identity used to merge
   * repeats of one CAMT review item across steps. */
  merge_key?: string;
}

/** Internal merge identity of a CAMT review row: only a row with a bank
 * reference and a leg identity is positively identified; anything else is
 * never merged. */
function camtReviewMergeKey(fields: {
  category: string;
  review_code?: string;
  bank_reference?: unknown;
  movement_identity?: unknown;
  journal_ids?: readonly number[];
  transaction_ids?: readonly number[];
}): string | undefined {
  if (typeof fields.bank_reference !== "string" || fields.bank_reference.trim().length === 0) return undefined;
  if (typeof fields.movement_identity !== "string" || fields.movement_identity.length === 0) return undefined;
  const sorted = (ids: readonly number[] | undefined) => [...(ids ?? [])].sort((a, b) => a - b);
  return JSON.stringify({
    category: fields.category,
    review_code: fields.review_code ?? null,
    movement_identity: fields.movement_identity,
    journal_ids: sorted(fields.journal_ids),
    transaction_ids: sorted(fields.transaction_ids),
  });
}

interface AutopilotReviewPage {
  /**
   * Number of review items on this page (i.e. `needs_accountant_review.length`).
   * Each resolvable item carries an `id`; a few aggregate notices (e.g. a
   * failed-step message) have none but are still counted as page rows.
   */
  total: number;
  /**
   * True when the page is guaranteed to contain every review item. The
   * summarizer never slices, so incompleteness can only come from upstream: a
   * truncated file scan may have missed CAMT/receipt files whose reviews would
   * belong here, so `complete` is false whenever `prepared.scan.truncated` is set.
   */
  complete: boolean;
}

interface AccountingInboxDryRunPipelineResult {
  executed_step_count: number;
  skipped_step_count: number;
  executed_steps: AutopilotStepResult[];
  skipped_steps: AutopilotStepResult[];
  done_automatically: string[];
  needs_one_decision: AutopilotFollowUp[];
  needs_accountant_review: AutopilotFollowUp[];
  review_page: AutopilotReviewPage;
  next_question?: AutopilotFollowUp;
  next_recommended_action?: AutopilotRecommendedStep;
  user_summary: string;
}

/**
 * Deterministic, resume-stable identifier for one accountant-review item.
 *
 * The identity is a curated set of STABLE business keys spanning the three
 * review sources (CAMT possible-duplicate, receipt, classification group) — not
 * the whole item, whose free-text fields are wrapped with a per-call random
 * nonce (see wrapUntrustedOcr) and would change the id on every dry-run. Text
 * keys are run through canonicalBusinessText so a re-run that re-wraps the same
 * counterparty with a fresh nonce still yields the same id — that stability is
 * what makes a review item resumable by id across dry-runs.
 */
/** `<tool>:` and the first 16 hex digits of SHA-256 over JSON `[tool, ...keyParts]`:
 * the shared shape of every resume-stable review id. */
export function shortReviewId(tool: string, keyParts: readonly unknown[]): string {
  return `${tool}:${createHash("sha256").update(JSON.stringify([tool, ...keyParts])).digest("hex").slice(0, 16)}`;
}

export function stableReviewId(sourceTool: string, item: Record<string, unknown>): string {
  const file = recordAt(item, "file");
  // Filesystem path is a trusted, per-item-unique key (two receipts can share a
  // name across folders); it is not OCR-derived, so it is used verbatim.
  const filePath = typeof item.file_path === "string" && item.file_path
    ? item.file_path
    : (file ? (stringAt(file, "path") ?? stringAt(file, "name") ?? "") : "");
  // Counterparty/reference arrive under different field names per source
  // (classification: normalized/display_counterparty; CAMT: counterparty,
  // bank_reference, ref_number) and may be nonce-wrapped, so canonicalize each
  // and take the first non-empty — an empty normalized value must not suppress a
  // present display value.
  const counterparty =
    canonicalBusinessText(item.normalized_counterparty)
    || canonicalBusinessText(item.display_counterparty)
    || canonicalBusinessText(item.counterparty);
  const reference =
    canonicalBusinessText(item.bank_reference)
    || canonicalBusinessText(item.bank_ref_number)
    || canonicalBusinessText(item.ref_number)
    || canonicalBusinessText(item.reference_number);
  // A reference-less CAMT row can still differ from another by direction and by
  // which existing transactions it matched, so fold both in: a debit and a
  // credit for the same date/amount/counterparty, or rows matched to different
  // candidates, get distinct ids. The candidate ids are sorted for determinism.
  const candidateIds = arrayAt(item, "existing_transactions")
    .map((candidate) => (isRecord(candidate) ? numberAt(candidate, "id") : undefined))
    .filter((id): id is number => id !== undefined)
    .sort((left, right) => left - right);
  const memberIds = arrayAt(item, "transactions")
    .map((member) => (isRecord(member) ? numberAt(member, "id") : undefined))
    .filter((id): id is number => id !== undefined)
    .sort((left, right) => left - right);
  return shortReviewId(sourceTool, [
    item.transaction_id ?? null,
    item.new_transaction_api_id ?? null,
    filePath || null,
    canonicalBusinessText(item.category) || null,
    counterparty || null,
    item.date ?? null,
    item.amount ?? null,
    item.currency ?? null,
    typeof item.type === "string" ? item.type : null,
    reference || null,
    candidateIds,
    // A classification group is its member rows: two groups of one counterparty
    // and category (split by direction or history) must not share an id.
    ...(memberIds.length > 0 ? [memberIds] : []),
  ]);
}

function toAutopilotFollowUp(
  source: string,
  summary: string,
  guidance?: Partial<ReviewGuidance> & { recommendation?: string },
  resolverInput?: Record<string, unknown>,
  mergeKey?: string,
): AutopilotFollowUp {
  // The resolver_input's `item`/`group` is the raw review record; derive the
  // resume-stable id from it and thread it back into resolver_input so the id
  // the caller sees is the same id continuation payloads carry.
  const identityItem = resolverInput
    ? (recordAt(resolverInput, "item") ?? recordAt(resolverInput, "group"))
    : undefined;
  const id = identityItem ? stableReviewId(source, identityItem) : undefined;
  const resolver_input = resolverInput && id !== undefined
    ? { ...resolverInput, id }
    : resolverInput;
  return {
    ...(id !== undefined ? { id } : {}),
    source,
    summary,
    recommendation: guidance?.recommendation,
    compliance_basis: guidance?.compliance_basis,
    follow_up_questions: guidance?.follow_up_questions,
    policy_hint: guidance?.policy_hint,
    resolver_input,
    ...(mergeKey !== undefined ? { merge_key: mergeKey } : {}),
  };
}

function reviewGuidanceFromRecord(record: Record<string, unknown>): ReviewGuidance | undefined {
  const guidance = recordAt(record, "review_guidance");
  if (!guidance) return undefined;

  const recommendation = stringAt(guidance, "recommendation");
  if (!recommendation) return undefined;

  return {
    recommendation,
    compliance_basis: stringArrayAt(guidance, "compliance_basis"),
    follow_up_questions: stringArrayAt(guidance, "follow_up_questions"),
    policy_hint: stringAt(guidance, "policy_hint"),
  };
}

const PREREQ_TOOL_BY_DOWNSTREAM: Record<string, string> = {
  import_camt053: "parse_camt053",
};

function failedPrerequisiteForStep(
  step: AutopilotRecommendedStep,
  handledSteps: AutopilotStepResult[],
): string | undefined {
  const prereqTool = PREREQ_TOOL_BY_DOWNSTREAM[step.tool];
  if (!prereqTool) return undefined;

  const fileIdentity = step.suggested_args.file_ref ?? step.suggested_args.file_path;
  if (typeof fileIdentity !== "string") return undefined;

  const failedPrereq = handledSteps.find(prior =>
    prior.tool === prereqTool &&
    prior.status === "failed" &&
    (prior.suggested_args.file_ref ?? prior.suggested_args.file_path) === fileIdentity
  );
  return failedPrereq ? prereqTool : undefined;
}

function pickNextAutopilotRecommendedAction(
  prepared: AutopilotPreparedInboxData,
  handledSteps: AutopilotStepResult[],
  options: {
    hasPendingDecision: boolean;
    hasReviewFollowUp: boolean;
  },
): AutopilotRecommendedStep | undefined {
  if (options.hasPendingDecision || options.hasReviewFollowUp) {
    return undefined;
  }

  const handledStepNumbers = new Set(handledSteps.map(step => step.step));

  return prepared.steps.find((step) => {
    if (!step.recommended) return false;
    if (step.missing_inputs.length > 0) return false;
    if (handledStepNumbers.has(step.step)) return false;
    if (failedPrerequisiteForStep(step, handledSteps)) return false;
    return true;
  });
}

function fileInputSource(args: Record<string, unknown>): { file_path?: string; file_ref?: string } {
  const filePath = stringAt(args, "file_path");
  const fileRef = stringAt(args, "file_ref");
  return {
    ...(filePath !== undefined ? { file_path: filePath } : {}),
    ...(fileRef !== undefined ? { file_ref: fileRef } : {}),
  };
}

/**
 * Dispatch one recommended step to its typed operation on the AccountingOperations
 * facade, mapping the step's suggested_args to the operation's typed input. This
 * replaces the former captured-MCP-handler round-trip: there is no handler Map,
 * no serialized response, and no MCP-JSON decoding boundary — the caller reads the
 * typed OperationOutcome<T>.value directly. Only DRY-RUN read/preview methods are
 * bound (the autopilot never applies/mutates).
 */
function invokeAutopilotOperation(
  operations: AccountingOperations,
  tool: string,
  args: Record<string, unknown>,
): Promise<OperationOutcome<unknown>> {
  switch (tool) {
    case "parse_camt053":
      return operations.parseBankInput({ source: fileInputSource(args) });
    case "import_camt053":
      return operations.prepareCamtImport({
        source: fileInputSource(args),
        accountsDimensionsId: numberAt(args, "accounts_dimensions_id") ?? 0,
        dateFrom: stringAt(args, "date_from"),
        dateTo: stringAt(args, "date_to"),
        // The pipeline discards plan handles (like receipts below), so minting
        // one per dry run would leak plan-store slots until approval paths hit
        // plan_capacity_exceeded. The approval handle comes from the tool's own
        // dry run.
        mintPlanHandles: false,
      });
    case "import_wise_transactions":
      return operations.prepareWiseImport({
        source: fileInputSource(args),
        accountsDimensionsId: numberAt(args, "accounts_dimensions_id") ?? 0,
        feeAccountDimensionsId: numberAt(args, "fee_account_dimensions_id"),
        feeAccountRelationId: numberAt(args, "fee_account_relation_id"),
        interAccountDimensionId: numberAt(args, "inter_account_dimension_id"),
        confirmOwnTransferIds: undefined,
        approvedCommandDigest: undefined,
        dateFrom: stringAt(args, "date_from"),
        dateTo: stringAt(args, "date_to"),
        skipJarTransfers: undefined,
        mintPlanHandle: false,
      });
    case "process_receipt_batch":
      return operations.prepareReceiptBatch({
        folderPath: stringAt(args, "folder_path") ?? "",
        accountsDimensionsId: numberAt(args, "accounts_dimensions_id") ?? 0,
        ...(stringAt(args, "date_from") !== undefined ? { dateFrom: stringAt(args, "date_from")! } : {}),
        ...(stringAt(args, "date_to") !== undefined ? { dateTo: stringAt(args, "date_to")! } : {}),
      });
    case "classify_unmatched_transactions":
      return operations.classifyTransactions({
        accountsDimensionsId: numberAt(args, "accounts_dimensions_id") ?? 0,
        ...(stringAt(args, "date_from") !== undefined ? { dateFrom: stringAt(args, "date_from")! } : {}),
        ...(stringAt(args, "date_to") !== undefined ? { dateTo: stringAt(args, "date_to")! } : {}),
      });
    case "reconcile_inter_account_transfers":
      return operations.prepareInterAccount({
        maxDateGap: numberAt(args, "max_date_gap"),
        targetAccountsDimensionsId: numberAt(args, "target_accounts_dimensions_id"),
        mintPlanHandles: false,
      });
    default:
      throw new Error(`Internal inbox autopilot has no operation binding for ${tool}`);
  }
}

/**
 * Which inbox follow-up a held CAMT row gets: its day's reconciliation
 * (day_review), a per-row review (row_review), or none from its skip code.
 * Exhaustive over the hold registry (C1): a new skip code fails tsc until it
 * is routed here.
 */
export function camtInboxRoute(code: CamtSkipCode): "day_review" | "row_review" | "not_held" {
  switch (code) {
    case CROSS_SOURCE_AMBIGUOUS:
    case CROSS_SOURCE_BALANCE_GATE:
    case CROSS_SOURCE_POSSIBLE_DUPLICATE:
    case CAMT_BOOKING_DATE_MISMATCH:
    case PROVISIONAL_DAY:
    case CAMT_SPLIT_ENTRY_DAY:
    case WRITE_OUTCOME_PENDING:
      return "day_review";
    case CAMT_CLIENT_CODE_AMBIGUOUS:
    case CAMT_MARKER_IDENTITY_UNFIT:
    case CAMT_MARKER_CONFLICT_REVIEW:
    case CAMT_LOSSY_IDENTITY_AMBIGUOUS:
    case CAMT_UNSPLIT_ENTRY:
    case CAMT_LEGACY_AMOUNT_MISMATCH:
    case LHV_CURRENCY_MISMATCH:
    case LHV_BOOKED_ROW_MISMATCH:
      return "row_review";
    case CAMT_SETTLEMENT_TIME_UNREADABLE:
    case "camt_native_import_match":
    case CAMT_TRANSFER_LEG_ACKNOWLEDGED:
    case CAMT_REVIEW_ACKNOWLEDGED:
    case CAMT_INTER_ACCOUNT_OTHER_SIDE_KEPT:
      return "not_held";
    default:
      return unroutedHoldCode(code);
  }
}

/** No skip code is not held; a code outside the registry throws in camtInboxRoute instead of passing as not held (Astra M6). */
function camtInboxRouteOf(code: CamtSkipCode | undefined): ReturnType<typeof camtInboxRoute> {
  return code === undefined ? "not_held" : camtInboxRoute(code);
}

/** Recommendation for an inter-account ambiguous pair. Exhaustive over the hold registry (C1). */
export function interAccountPairRecommendation(code: InterAccountAmbiguousPairCode): string {
  switch (code) {
    case "ambiguous_pair":
    case "direction_unresolved":
    case "transfer_leg_outside_date_gap":
    case "possible_fee_deducted_transfer":
    case "counterpart_lacks_own_origin":
    case "conflicting_transfer_amounts":
    case "instruction_id_conflict":
    case "instruction_id_unavailable":
      return "Check the bank statements and resolve this pair with the owner before confirming anything; it is not in the plan.";
    default:
      return unroutedHoldCode(code);
  }
}

/** Recommendation for an inter-account row held out of the plan. Exhaustive over the hold registry (C1). */
export function interAccountReflessRecommendation(code: InterAccountReflessCode): string {
  switch (code) {
    case "transfer_direction_type_conflict":
      return `Held out of the plan. ${DIRECTION_TYPE_CONFLICT_NEXT_ACTION}`;
    case "ambiguous_refless":
    case "camt_marker_unverified":
    case "own_account_not_bookable":
    case "unregistered_iban_needs_mirror":
    case "mirror_direction_unproven":
    case "source_iban_conflict":
    case "mirror_iban_conflict":
    case "transfer_leg_outside_date_gap":
    case "possible_fee_deducted_transfer":
    case "conflicting_transfer_amounts":
      return "Held out of the plan. Check the bank statements and resolve these rows with the owner; delete or confirm a row only after explicit approval.";
    default:
      return unroutedHoldCode(code);
  }
}

/** Per-code follow-up for a Wise transfer review row. */
function wiseReviewRecommendation(review: WiseImportPreview["ownershipReviews"][number]): string {
  const resumedTreatment = "An acknowledgement restores the reviewed treatment: ordinary third-party payments stay PROJECT for later reconciliation; only eligible own-account transfers receive inter-account confirmation.";
  switch (review.code) {
    case "wise_movement_requires_review":
      return "Compare the movement and fees with both Wise balances and the ledger. It is outside this import. Book only missing legs after owner approval.";
    case "wise_activity_csv_conflict":
      return "All legs for this Wise ID are excluded. Compare the reviewed draft and original Wise payment with the owner before correcting either.";
    case "wise_imported_row_no_longer_completed":
      return "Compare the existing payment and fee transactions with the reversal or refund. Ask the owner before correcting the ledger.";
    case "wise_transfer_counterpart_mirror":
      return `Not a blocker: the transfer is imported and confirmed. Afterwards, bank row(s) ${(review.ledger_transaction_ids ?? []).join(", ")} on the other account may be a mirror of it: run reconcile_bank_transactions (inter_account_dry_run, delete_proposed_mirrors: true) and delete the proposed mirror after the owner approves, or that account's balance stays off by the transfer amount.`;
    case "wise_leg_unconfirmed":
      return "Check the existing draft and registration history. Reconcile the transfer or confirm the fee only after owner approval. Do not recreate the payment.";
    case "wise_transfer_ownership_unverified":
      return "Not a blocker: on approval the transfer is imported as an unconfirmed ordinary bank row. Only if the owner confirms it is a real own transfer (both accounts belong to the company), rerun the Wise dry run with this wise_id in confirm_own_transfer_ids before execute=true.";
    case "wise_transfer_dimensions_unverified":
      return "Rerun the Wise dry run with inter_account_dimension_id naming the company's other own bank account in this transfer (and make sure the Wise account is a configured bank account) before execute=true.";
    case "wise_untagged_ledger_match":
      return `Compare the row with stored transaction(s) ${(review.ledger_transaction_ids ?? []).join(", ") || "named in the reason"}. A card or payment row is still imported (advisory only): if they are the same movement, delete one of them after the owner approves. A transfer row is held (not imported): if the stored row is this transfer nothing more is needed, otherwise book the transfer with the owner.`;
    case "wise_transfer_journal_ambiguous":
      return `Show the owner candidate journal(s) ${(review.candidate_journal_ids ?? []).join(", ")}. Only if the owner picks the one that books exactly this transfer, rerun the Wise dry run with journalized_transfer_ids [{ wise_id, journal_id }] (a new preview and digest). Only if the owner confirms every journal ${(review.required_acknowledgement_ids ?? review.candidate_journal_ids ?? []).join(", ")} is a different movement, rerun with acknowledged_journal_holds listing all of them. ${resumedTreatment} The row is held (not imported) meanwhile.`;
    case "wise_transfer_journal_existing_elsewhere":
      return `Journal(s) ${(review.required_acknowledgement_ids ?? review.candidate_journal_ids ?? []).join(", ")} already move this amount on the Wise account, so the row is held (not imported). Show them to the owner: if one books this transfer, nothing more is needed (or rerun with journalized_transfer_ids); only if the owner confirms each is a different movement, rerun with acknowledged_journal_holds listing all of them. ${resumedTreatment}`;
    case "wise_fee_journal_existing_elsewhere":
      return `Journal(s) ${(review.required_acknowledgement_ids ?? review.candidate_journal_ids ?? []).join(", ")} on the Wise account may already book this row's fee, so the fee is not imported. Show them to the owner: if one books this fee, nothing more is needed; only if the owner confirms each is a different movement, rerun the Wise dry run with acknowledged_journal_holds listing all of them.`;
    case "wise_exact_label_possible_double_booking":
      return `Journal ${review.journal_id ?? "(see the reason)"} carries this Wise ID and books the movement, but ${[
        ...(review.candidate_journal_ids ?? []).length > 0 ? [`journal(s) ${review.candidate_journal_ids!.join(", ")}`] : [],
        ...(review.ledger_transaction_ids ?? []).length > 0 ? [`stored transaction(s) ${review.ledger_transaction_ids!.join(", ")}`] : [],
      ].join(" and ")} also move this amount on the Wise account, so the row is held (not imported). Show them to the owner: if one is a second booking of this movement, remove it after approval and rerun the Wise dry run; only if the owner confirms each of required_acknowledgement_ids is a different movement, rerun with acknowledged_journal_holds [{ wise_id, journal_ids }] listing all of them. This acknowledgement does not create another main transaction; the exact-label journal already books it.`;
    case "wise_transfer_journal_inconsistent":
      return `Journal(s) ${(review.candidate_journal_ids ?? []).join(", ")} carry this Wise ID but do not book this amount and direction. Correct or remove the labelled journal with the owner's approval, then rerun the Wise dry run; the row is held (not imported) meanwhile.`;
    case "wise_transfer_mapping_rejected":
      return `The journalized_transfer_ids mapping${review.journal_id !== undefined ? ` to journal ${review.journal_id}` : ""} was rejected; tell the owner why, fix or drop the mapping and rerun the Wise dry run. The row resolves as if unmapped meanwhile (see its own result).`;
    case "unused_mapping":
      return "Tell the owner this journalized_transfer_ids mapping did nothing (row absent or already imported); drop it and rerun the Wise dry run.";
    case "unused_counterpart_override":
      return "Tell the owner this counterpart_overrides entry decided nothing (see the reason); drop or correct it and rerun the Wise dry run.";
    case "unused_acknowledgement":
      return "Tell the owner this acknowledged_journal_holds entry released nothing (see the reason); drop or correct it and rerun the Wise dry run.";
    case "wise_legacy_leg_ambiguous":
      return "This leg and its fee are not imported. Compare the stored row with the Wise statement and book the missing leg manually with the owner.";
    case "wise_transfer_cross_currency":
      return "The row is created unconfirmed; after the import, reconcile it as an inter-account transfer with the correct per-account amounts.";
    case "wise_transfer_already_imported":
      return "The transfer is already stored; confirm_own_transfer_ids does not act on it. Reconcile the existing bank transaction as an inter-account transfer.";
    default:
      return "Resolve this transfer as described, then rerun the Wise dry run before execute=true.";
  }
}

/** A scan and its dry runs may report the same day. Keep one notice even
 * when import is skipped or every known movement is already in the ledger. */
export function incompleteDayNotice(filesOrPreviews: readonly unknown[]): string {
  const dates = new Set<string>();
  for (const value of filesOrPreviews) {
    if (!isRecord(value) || value.coverage === "superseded" || value.coverage === "duplicate") continue;
    const warning = recordAt(value, "incomplete_day");
    const date = warning && stringAt(warning, "date");
    const from = warning && stringAt(warning, "incomplete_from");
    const isoDay = /^\d{4}-\d{2}-\d{2}$/;
    if (date && isoDay.test(date)) dates.add(from && isoDay.test(from) ? `${from} through ${date}` : date);
  }
  return dates.size
    ? `CAMT coverage may be incomplete for ${[...dates].sort().join(", ")}. Import the listed rows after approval and check a final statement including those dates before closing the period.`
    : "";
}

function summarizeAutopilotToolResult(
  tool: string,
  value: unknown,
): { summary: string; preview?: Record<string, unknown>; followUps: AutopilotFollowUp[] } {
  switch (tool) {
    case "parse_camt053": {
      const parsed = value as CamtParseResult;
      const entryCount = parsed.summary.entry_count;
      const duplicateCount = parsed.summary.duplicate_count;
      const partial = parsed.statement_metadata.incomplete_day;
      return {
        summary: `Parsed CAMT preview with ${entryCount} entries and ${duplicateCount} duplicate hint(s) inside the statement.${partial ? " " + partial.message : ""}`,
        preview: {
          ...(partial ? { incomplete_day: partial } : {}),
          entry_count: entryCount,
          duplicate_count: duplicateCount,
          iban: parsed.statement_metadata.iban,
        },
        followUps: [],
      };
    }
    case "import_camt053": {
      const preview = value as CamtImportPreview;
      const partial = preview.projection.statementMetadata?.incomplete_day;
      const createdCount = preview.createdCount;
      const skippedCount = preview.projection.skipped.length;
      const errorCount = preview.errorCount;
      const reviewItems = preview.possibleDuplicates as unknown as Record<string, unknown>[];
      const reviewCount = reviewItems.length;
      // Skipped rows an existing journal may already book stay unimported;
      // the approval summary must name them (see DRY_RUN_TOOL_REGISTRY).
      const journalReviewCount = preview.projection.skipped.filter(isCamtJournalReviewRow).length;
      const held = preview.projection.skipped.filter(row => row.allocation_unverified || (camtInboxRouteOf(row.skip_code) !== "not_held" &&
        (row.quiet_cross_source !== true || isQuietSkipNeedingReview(row, preview.statementBalanceCheck))));
      const heldClause = held.length ? ` (${held.length} held for review)` : "";
      return {
        summary: `CAMT dry run would create ${createdCount} transaction(s), skip ${skippedCount}${heldClause}${journalReviewClause(journalReviewCount)}, raise ${reviewCount} possible duplicate review item(s), and report ${errorCount} error(s).${partial ? " " + partial.message : ""}`,
        preview: {
          ...(partial ? { incomplete_day: partial } : {}),
          created_count: createdCount,
          skipped_count: skippedCount,
          possible_duplicate_count: reviewCount,
          journal_review_count: journalReviewCount,
          held_count: held.length,
          error_count: errorCount,
        },
        followUps: [...reviewItems.map((item) => {
          const hasConfirmedMatch = arrayAt(item, "existing_transactions").some((candidate) =>
            isRecord(candidate) && stringAt(candidate, "status") === "CONFIRMED"
          );
          const duplicateGuidance = buildCamtDuplicateReviewGuidance({ hasConfirmedMatch });
          const date = stringAt(item, "date");
          const amount = numberAt(item, "amount");
          const currency = stringAt(item, "currency");
          const counterparty = stringAt(item, "counterparty");
          const existingIds = arrayAt(item, "existing_transactions")
            .filter(isRecord)
            .map((candidate) => numberAt(candidate, "id"))
            .filter((id): id is number => id !== undefined);
          const dateLabel = date ?? "unknown date";
          const amountLabel = amount !== undefined ? `${amount}${currency ? ` ${currency}` : ""}` : "unknown amount";
          const counterpartyLabel = counterparty ? ` for ${counterparty}` : "";
          const shownIds = existingIds.slice(0, 5);
          const hiddenCount = existingIds.length - shownIds.length;
          const existingIdsSummary = hiddenCount > 0
            ? `${shownIds.join(", ")}, +${hiddenCount} more`
            : shownIds.join(", ");
          const existingLabel = existingIds.length > 0
            ? ` against existing transaction${existingIds.length === 1 ? "" : "s"} ${existingIdsSummary}`
            : "";
          const mergeKey = camtReviewMergeKey({
            category: "camt_possible_duplicate",
            bank_reference: item.bank_reference,
            movement_identity: item.movement_identity,
            transaction_ids: existingIds,
          });
          return toAutopilotFollowUp(
            tool,
            `CAMT row ${dateLabel} ${amountLabel}${counterpartyLabel} looks like a possible duplicate${existingLabel}.`,
            duplicateGuidance,
            {
              review_type: "camt_possible_duplicate",
              source_tool: tool,
              item,
            },
            mergeKey,
          );
        }),
        // Rows not created because an existing journal may already book them,
        // the bank's split is unverified, or prior imports may cover them.
        // Day-review rows get their own follow-up below, never a second one here.
        ...preview.projection.skipped.filter(row => camtInboxRouteOf(row.skip_code) !== "day_review" &&
          (row.allocation_unverified || isCamtJournalReviewRow(row) || row.review_note !== undefined ||
          camtInboxRouteOf(row.skip_code) === "row_review")).map((row) => {
          const journalReview = isCamtJournalReviewRow(row);
          const unsplit = row.skip_code === CAMT_UNSPLIT_ENTRY;
          const category = row.allocation_unverified ? "camt_allocation_unverified" : journalReview ? "camt_journal_review" : row.skip_code ?? "camt_partial_legacy";
          const batchReason = unsplit ? "the batch amounts could not be verified"
            : row.skip_code === CAMT_LEGACY_AMOUNT_MISMATCH ? "an earlier batch import has the wrong amount"
            : row.skip_code ? `the bank movement identity needs review (${row.skip_code})`
            : "a previous import may already cover some or all of this entry";
          const mergeKey = camtReviewMergeKey({
            category,
            review_code: row.review_code,
            bank_reference: row.bank_reference,
            movement_identity: row.movement_identity,
            journal_ids: row.journal_ids,
            transaction_ids: row.duplicate_transaction_ids,
          });
          // A direct action, not a continuation, except an acknowledgeable
          // journal review (#10b): its resolver_input lets prepare_action record
          // that the named journal books the row. The id makes the item resumable.
          const id = stableReviewId(tool, {
            category,
            date: row.date,
            amount: row.amount,
            bank_reference: row.bank_reference,
            existing_transactions: (row.journal_ids ?? []).map(id => ({ id })),
          });
          const acknowledgeable = row.acknowledgement !== undefined && row.acknowledgement.refused === undefined;
          return {
            id,
            ...toAutopilotFollowUp(
              tool,
              row.allocation_unverified || (unsplit && row.duplicate_transaction_ids.length)
                ? `CAMT row ${row.date} ${row.amount} needs review against existing transaction(s) ${row.duplicate_transaction_ids.join(", ")} before confirmation.`
                : `CAMT row ${row.date} ${row.amount} was not created: ${!journalReview
                ? batchReason
                : row.review_code === "camt_duplicate_journal_conflict"
                  ? `an existing confirmed transaction is booked wrongly (wrong direction or amount) and needs correction (${row.review_code})`
                  : row.review_code === "camt_journal_direction_conflict"
                    ? `an existing confirmed transaction has an opposite-direction journal; prove movement identity before proposing correction (${row.review_code})`
                  : `an existing journal may already book it (${row.review_code})`}.`,
              {
                recommendation: `${row.review_note ?? row.reason}${acknowledgeable
                  ? ` If the owner confirms journal ${row.acknowledgement!.journal_ids[0]} books this row, call continue_accounting_workflow action='prepare_action' with this item's resolver_input so later imports do not raise it again.`
                  : ""}`,
              },
              undefined,
              mergeKey,
            ),
            ...(row.acknowledgement !== undefined
              ? {
                  resolver_input: {
                    review_type: "camt_journal_review",
                    source_tool: tool,
                    item: { code: "camt_journal_review", review_code: row.review_code, date: row.date, amount: row.amount, journal_ids: row.journal_ids ?? [], acknowledgement: row.acknowledgement },
                    id,
                  },
                }
              : {}),
          };
        }),
        // §3: rows held because their day does not reconcile with the ledger.
        // Never created; the owner checks the listed ledger rows of that day.
        ...preview.projection.skipped
          // A quiet cross-source skip is booked as far as the books can tell:
          // a follow-up only when the closing balance was not verified.
          .filter((row) => camtInboxRouteOf(row.skip_code) === "day_review" &&
            (row.quiet_cross_source !== true || isQuietSkipNeedingReview(row, preview.statementBalanceCheck)))
          .map((row) => {
            const ledgerIds = row.reconciliation?.unmatched_ledger_transaction_ids ?? row.duplicate_transaction_ids;
            const id = stableReviewId(tool, {
              category: "camt_day_review",
              date: row.date,
              amount: row.amount,
              bank_reference: row.bank_reference,
              existing_transactions: ledgerIds.map(id => ({ id })),
            });
            const shownIds = ledgerIds.slice(0, 5);
            const idsLabel = ledgerIds.length > shownIds.length
              ? `${shownIds.join(", ")}, +${ledgerIds.length - shownIds.length} more`
              : shownIds.join(", ");
            return {
              id,
              ...toAutopilotFollowUp(
                tool,
                `CAMT row ${row.date} ${row.amount} was not created: its day needs reconciliation with the ledger (${row.skip_code})${ledgerIds.length > 0 ? `; unmatched ledger transaction(s) ${idsLabel}` : ""}.`,
                { recommendation: row.reason },
                undefined,
                camtReviewMergeKey({
                  category: "camt_day_review",
                  review_code: row.skip_code,
                  bank_reference: row.bank_reference,
                  movement_identity: row.movement_identity,
                  transaction_ids: ledgerIds,
                }),
              ),
            };
          })],
      };
    }
    case "import_wise_transactions": {
      const preview = value as WiseImportPreview;
      // The Wise presenter splits the `skipped` render rows into non-error
      // skips vs errors by kind. The summarizer must
      // reproduce that split so `error_count` / `skipped` match the former
      // decoded execution.summary exactly (M12 gating reads created/error counts).
      const created = preview.created.length;
      const skipped = preview.skipped.filter(entry => entry.kind !== "error").length;
      const errorCount = preview.skipped.filter(entry => entry.kind === "error").length;
      // Ownership/dimension reviews are the Wise preview's own needs_review rows:
      // an unverified own-account transfer must never read as approvable. One
      // follow-up per review, keyed by wise_id so the id is resume-stable.
      const wiseReviewId = (...key: string[]) => shortReviewId(tool, key);
      // Rows held for their counterpart collapse into ONE follow-up, scoped to
      // this file and Wise account; the other rows are unaffected.
      const counterpart = preview.transferCounterpart;
      const ownershipFollowUps: AutopilotFollowUp[] = preview.ownershipReviews
        .filter(review => counterpart === undefined || review.counterpart_candidate_dimension_ids === undefined)
        .map(review => ({
          id: wiseReviewId("wise_transfer_review", review.wise_id, review.code),
          source: tool,
          summary: `Wise transfer ${review.wise_id} needs review (${review.code}): ${review.reason}`,
          recommendation: wiseReviewRecommendation(review),
        }));
      if (counterpart !== undefined) {
        const candidates = counterpart.candidates
          .map(candidate => `${candidate.label} (${candidate.accounts_dimensions_id})`)
          .join(", ");
        const held = counterpart.unresolved_row_count + counterpart.conflict_row_count;
        ownershipFollowUps.unshift({
          id: wiseReviewId("wise_transfer_counterpart_unresolved", preview.sourceIdentity.digest_sha256, String(preview.accountsDimensionsId)),
          source: tool,
          summary: `${held} Wise transfer row(s) are held for their counterpart bank account (wise_transfer_counterpart_unresolved: ${counterpart.unresolved_row_count} unresolved, ${counterpart.conflict_row_count} contradicted by own-account evidence); own bank account(s): ${candidates}. The other rows are unaffected.`,
          recommendation: `${preview.ownershipReviews.some(review => review.counterpart_candidate_dimension_ids !== undefined && (review.evidence_transaction_ids?.length ?? 0) > 0)
            ? "Bank rows that may be these transfers are already imported but do not prove the account: ask"
            : "If the other bank's statement is not imported yet, import it first; otherwise ask"} the owner which own bank account the held Wise transfers go to and from, then answer accounting_inbox with wise_inter_account_dimension_id (or rerun the Wise dry run with inter_account_dimension_id). Evidence on another bank is never overridden.`,
        });
      }
      // Invoice FX corrections are advisory only (the import never applies
      // them); surface each so the manual correction is not silently dropped.
      const invoiceFixFollowUps: AutopilotFollowUp[] = preview.invoiceFixCandidates.map(fix => ({
        id: wiseReviewId("wise_invoice_currency_advisory", fix.wise_id, String(fix.invoice_id)),
        source: tool,
        summary: fix.result === "ambiguous_skipped"
          ? `Wise row ${fix.wise_id} has an ambiguous match with invoice ID ${fix.invoice_id} (${fix.invoice_number}). The payment or invoice has multiple possible matches.`
          : `Wise row ${fix.wise_id} may match invoice ${fix.invoice_number}: ${fix.proposed_action}`,
        recommendation: fix.result === "ambiguous_skipped"
          ? "Ask the owner to match this payment manually before making any changes. No correction is proposed."
          : "Advisory only: the Wise import does not change the invoice. Apply the correction by hand if it is right.",
      }));
      return {
        summary: `Wise dry run would create ${created} transaction(s), skip ${skipped}, and report ${errorCount} error(s).`,
        preview: {
          created,
          skipped,
          error_count: errorCount,
          needs_review: preview.ownershipReviews.length,
          blocking_review_count: preview.ownershipReviews.filter(review => wiseReviewBlocksApproval(review.code)).length,
          separate_follow_up_count: preview.ownershipReviews.filter(review => wiseSeparateFollowUp(review.code)).length,
          command_count: preview.commands.length,
          ...(counterpart !== undefined
            ? { transfer_counterpart_unresolved: counterpart.unresolved_row_count + counterpart.conflict_row_count }
            : {}),
        },
        followUps: [
          ...ownershipFollowUps,
          ...invoiceFixFollowUps,
          ...(errorCount > 0
            ? [{
                source: tool,
                summary: `${errorCount} Wise CSV row(s) still failed preview.`,
                recommendation: "Review the Wise import errors before execute=true.",
              }]
            : []),
        ],
      };
    }
    case "process_receipt_batch": {
      const result = value as ReceiptBatchResult;
      // Only a reviewed owner receipt can become a journal via continuation.
      // Bind it by canonical path, never by display name or array position.
      const sourceDigests = new Map(result.snapshotFiles?.map(({ file, sha256 }) => [file.path, sha256]));
      const preview = buildReceiptDryRunPreview(result.summary as unknown as Record<string, unknown>);
      // Per-file review rows are the raw batch results with status needs_review.
      // sanitizeReceiptResultForOutput leaves file.name / classification RAW (it
      // wraps only OCR-derived extracted/supplier/error text), so the summary text
      // and stableReviewId identity are byte-identical to the former decoded rows.
      const reviewResults = result.results.filter(entry => entry.status === "needs_review") as unknown as Record<string, unknown>[];
      const followUps: AutopilotFollowUp[] = reviewResults
        .map((item) => {
          const file = recordAt(item, "file");
          const fileName = stringAt(file ?? {}, "name") ?? "receipt";
          const classification = stringAt(item, "classification") ?? "needs review";
          const ownerReceipt = classification === "owner_paid_expense_reimbursement";
          const sha256 = ownerReceipt ? sourceDigests.get(stringAt(file ?? {}, "path") ?? "") : undefined;
          if (ownerReceipt && !sha256) throw new Error("Owner receipt has no matching source snapshot");
          const duplicateJournalIds = (arrayAt(item, "possible_duplicate_journal_ids") ?? [])
            .filter((id): id is number => typeof id === "number");
          const referencingJournalIds = (arrayAt(item, "referencing_journal_ids") ?? [])
            .filter((id): id is number => typeof id === "number");
          const unexaminedInvoiceIds = (arrayAt(item, "attachment_check_unexamined_invoice_ids") ?? [])
            .filter((id): id is number => typeof id === "number");
          const supplierResolution = recordAt(item, "supplier_resolution");
          const identityHoldReason = supplierResolution?.code === "own_company_identity_unavailable"
            ? stringAt(supplierResolution, "reason")
            : undefined;
          const duplicateSuffix = identityHoldReason !== undefined
            ? `: ${identityHoldReason}`
            : unexaminedInvoiceIds.length > 0
            ? `: purchase invoice(s) ${unexaminedInvoiceIds.join(", ")} could not be checked for this exact file; re-run the dry run (it checks the rest) or compare their attachments`
            : referencingJournalIds.length > 0
            ? `: journal(s) ${referencingJournalIds.join(", ")} already reference its invoice number`
            : item.journal_reference_scan_unavailable === true
              ? ": the journal list could not be read to check for an earlier booking; re-run the batch"
              : duplicateJournalIds.length > 0
                ? `: the payment may already be booked by journal(s) ${duplicateJournalIds.join(", ")}`
                : recordAt(item, "einvoice_supplier_hold") !== undefined
                  ? ": this supplier's invoices have come in as e-invoices, so this one is probably waiting in the e-arveldaja e-invoice inbox"
                  : "";
          return toAutopilotFollowUp(
            tool,
            `${fileName} was left for review in the dry run (${classification})${duplicateSuffix}.`,
            reviewGuidanceFromRecord(item) ?? {
              recommendation: identityHoldReason !== undefined
                ? `${identityHoldReason} Re-run the dry run once invoice settings can be read, or choose the supplier yourself.`
                : "Review only this flagged receipt and confirm the missing data or the correct tax treatment before execute.",
            },
            {
              review_type: "receipt_review",
              source_tool: tool,
              item: ownerReceipt ? { ...item, file: { ...file, sha256 } } : item,
            },
          );
        });
      if (preview.failed > 0) {
        followUps.push(toAutopilotFollowUp(
          tool,
          `${preview.failed} receipt(s) failed the dry run completely.`,
          {
            recommendation: "Check the exact extraction or booking error first; do not let these through automatically without a sufficient source document or the correct treatment.",
          },
        ));
      }
      return {
        summary: summarizeReceiptDryRunPreview(preview),
        preview,
        followUps,
      };
    }
    case "classify_unmatched_transactions": {
      // UNWRAPPED analysis value: the op returns camelCase totalUnmatched /
      // categoryCounts (the presenter renders the snake_case envelope); the
      // groups are the same ClassifiedTransactionGroupResult rows the presenter
      // wraps for output, so apply_mode/category are read raw here.
      const result = value as UnmatchedAnalysisResult;
      const groups = result.groups as unknown as Record<string, unknown>[];
      const reviewGroups = groups.filter((group) =>
        isRecord(group) && stringAt(group, "apply_mode") !== "purchase_invoice"
      );
      // F6: rows the ledger check took out of classification must stay in the
      // inbox as review items, or they would vanish from it.
      const partitionFollowUp = (
        reviewType: string,
        row: { transaction_id: number; date: string; amount: number; counterparty?: string; next_action: string },
        what: string,
      ) => {
        const counterparty = row.counterparty !== undefined ? wrapUntrustedOcr(row.counterparty) : undefined;
        // A direct action, not a continuation: no resolver handles these rows,
        // so there is no resolver_input; the id still makes the item resumable.
        return {
          id: stableReviewId(tool, { ...row, category: reviewType }),
          ...toAutopilotFollowUp(
            tool,
            `Transaction ${row.transaction_id} (${row.date} ${row.amount}${counterparty ? ` ${counterparty}` : ""}) ${what}`,
            { recommendation: row.next_action },
          ),
        };
      };
      const partitionFollowUps: AutopilotFollowUp[] = [
        ...result.invoiceMatched.map((row) => partitionFollowUp(
          "classification_invoice_matched", row,
          `may pay open ${row.invoice_type === "sale_invoice" ? "sale" : "purchase"} invoice ${row.invoice_id ?? ""} (${row.matched_by}); reconcile it instead of classifying.`)),
        ...result.alreadyBooked.map((row) => partitionFollowUp(
          "classification_already_booked", row, `is already booked by journal ${row.journal_ids.join(", ")} (same bank reference).`)),
        ...result.ownTransfers.map((row) => partitionFollowUp(
          "classification_own_transfer", row, row.target_dimension_id !== null
            ? `is a transfer to/from own account dimension ${row.target_dimension_id}.`
            : "is a transfer between own accounts with no single target account.")),
        ...result.possibleDuplicates.map((row) => partitionFollowUp(
          "classification_possible_duplicate", row, row.code === "camt_marker_unverified"
            ? "has a CAMT marker whose checksum does not verify, so its direction and counterparty account are unproven (camt_marker_unverified)."
            : row.code === DIRECTION_TYPE_CONFLICT
              ? `has a statement marker that contradicts the direction stored in e-arveldaja (${row.code}).`
              : `may already be booked (${row.code}).`)),
        ...(result.ledgerContextUnavailable !== undefined
          ? [{
              source: tool,
              summary: result.ledgerContextUnavailable,
              recommendation: "Re-run the classification once the journals and bank accounts can be read, before booking anything from it.",
            }]
          : []),
      ];
      return {
        summary: `Classified ${result.totalUnmatched} unmatched transaction(s) into ${groups.length} group(s), of which ${reviewGroups.length} still need accounting judgement instead of auto-booking.`
          + (result.totalPartitionedOut > 0
            ? ` ${result.totalPartitionedOut} more were taken out (${result.invoiceMatched.length} may pay an open invoice, ${result.alreadyBooked.length} already booked, ${result.ownTransfers.length} own transfer(s), ${result.possibleDuplicates.length} possible duplicate(s)).`
            : ""),
        preview: {
          total_unmatched: result.totalUnmatched,
          group_count: groups.length,
          category_counts: result.categoryCounts,
          total_partitioned_out: result.totalPartitionedOut,
          invoice_matched: result.invoiceMatched.length,
          already_booked: result.alreadyBooked.length,
          own_transfers: result.ownTransfers.length,
          possible_duplicates: result.possibleDuplicates.length,
        },
        followUps: [...partitionFollowUps, ...reviewGroups.map((group) => {
          const record = group as Record<string, unknown>;
          const displayCounterparty = stringAt(record, "display_counterparty") ?? "transaction group";
          const category = stringAt(record, "category") ?? "review_only";
          return toAutopilotFollowUp(
            tool,
            `${displayCounterparty} was left for review in category ${category}.`,
            reviewGuidanceFromRecord(record) ?? {
              recommendation: "Do not auto-book this group as a purchase invoice until the transaction content and source documents are confirmed.",
            },
            {
              review_type: "classification_group",
              source_tool: tool,
              group: record,
            },
          );
        })],
      };
    }
    case "reconcile_inter_account_transfers": {
      // The presenter builds execution.summary from the match arrays' lengths;
      // read the same lengths off the typed InterAccountPreview.match.
      const match = (value as InterAccountPreview).match;
      const matchedPairs = match.matchedPairs.length;
      const matchedOneSided = match.matchedOneSided.length;
      const ambiguous = match.ambiguousPairs.length;
      const skippedAlreadyHandled = match.skippedAlreadyHandled.length;
      const errorCount = match.errors.length;
      const ambiguousRefless = match.ambiguousRefless ?? [];
      const crossCurrency = match.crossCurrencyPairs ?? [];
      const proposedMirrors = match.skippedAlreadyHandled.filter(row => row.mirror_proposal !== undefined);
      // Every held row is its own follow-up with its ids: a count alone reads
      // as "clean" when transfers are held for review and never booked. The
      // reasons are server-built (ids, amounts, own account titles).
      const transferFollowUp = (category: string, ids: number[], summary: string, recommendation: string): AutopilotFollowUp => ({
        id: `${tool}:${createHash("sha256").update(JSON.stringify([tool, category, ...ids])).digest("hex").slice(0, 16)}`,
        source: tool,
        summary,
        recommendation,
      });
      const followUps: AutopilotFollowUp[] = [
        ...match.ambiguousPairs.map(pair => transferFollowUp(
          "inter_account_ambiguous_pair",
          [pair.outgoing_transaction_id, ...pair.candidate_incoming_transaction_ids],
          `Inter-account transaction ${pair.outgoing_transaction_id} is ambiguous (${pair.code ?? "ambiguous_pair"}): ${pair.reason}`,
          interAccountPairRecommendation(pair.code ?? "ambiguous_pair"),
        )),
        ...ambiguousRefless.map(row => transferFollowUp(
          row.code ?? "ambiguous_refless",
          row.transaction_ids,
          `Inter-account transaction(s) ${row.transaction_ids.join(", ")} need review (${row.code ?? "ambiguous_refless"}): ${row.reason}`,
          interAccountReflessRecommendation(row.code ?? "ambiguous_refless"),
        )),
        ...crossCurrency.map(row => transferFollowUp(
          "cross_currency",
          row.transaction_ids,
          `Inter-account transaction(s) ${row.transaction_ids.join(", ")} are a cross-currency pair (${row.amount_out} out / ${row.amount_in} in): ${row.reason}`,
          `Held out of the plan. ${ONE_TRANSFER_ONE_LEG}`,
        )),
        ...proposedMirrors.map(row => transferFollowUp(
          "mirror_proposal",
          [row.transaction_id],
          `PROJECT transaction ${row.transaction_id} looks like the mirror of confirmed transaction ${row.mirror_proposal!.counterpart_transaction_id}, `
            + `already booked by journal ${row.mirror_proposal!.journal_id} (evidence: ${row.mirror_proposal!.evidence.join(", ")}).`,
          `Verify against both bank statements. To delete transaction ${row.transaction_id}, run reconcile_bank_transactions mode='inter_account_dry_run' with delete_proposed_mirrors: true (the Reconcile Bank workflow), review the planned deletion, and only after the owner explicitly approves it call mode='execute_inter_account' with the returned plan_handle and the same arguments.`,
        )),
        ...match.errors.map(row => transferFollowUp(
          row.code ?? "inter_account_error",
          row.transaction_ids,
          `Inter-account transaction(s) ${row.transaction_ids.join(", ")} failed (${row.code ?? "inter_account_error"}): ${row.reason}`,
          "Resolve this error before confirming the related transfer.",
        )),
      ];
      return {
        summary: `Inter-account transfer dry run found ${matchedPairs} matched pair(s), ${matchedOneSided} one-sided match(es), ${ambiguous} ambiguous case(s), `
          + `${ambiguousRefless.length} held for review, ${crossCurrency.length} cross-currency pair(s), ${proposedMirrors.length} proposed mirror deletion(s), and ${errorCount} error(s).`,
        preview: {
          matched_pairs: matchedPairs,
          matched_one_sided: matchedOneSided,
          skipped_ambiguous: ambiguous,
          skipped_already_handled: skippedAlreadyHandled,
          needs_review_ambiguous_refless: ambiguousRefless.length,
          cross_currency: crossCurrency.length,
          proposed_mirrors: proposedMirrors.length,
          error_count: errorCount,
        },
        followUps,
      };
    }
    default:
      return {
        summary: `${tool} completed successfully.`,
        preview: undefined,
        followUps: [],
      };
  }
}

function isAutopilotRunnableStep(step: AutopilotRecommendedStep, liveApiDefaultsAvailable: boolean): boolean {
  if (step.missing_inputs.length > 0) return false;
  if (!step.recommended) return false;
  if (liveApiDefaultsAvailable) return true;
  return step.tool === "parse_camt053";
}

function isMaterializationStep(tool: string): boolean {
  return tool === "import_camt053" ||
    tool === "import_wise_transactions" ||
    tool === "process_receipt_batch";
}

/**
 * Steps that READ the live ledger and would therefore act on stale data if an
 * approved import has not been materialized yet: classification of unmatched
 * transactions and inter-account transfer reconciliation. These are the only
 * ledger-reading tools the autopilot ever runs. Both are deferred until the
 * ledger is `current` (M12) — previously only classification was gated, so
 * reconciliation ran against the pre-import ledger.
 */
const LEDGER_DEPENDENT_TOOLS = new Set([
  "classify_unmatched_transactions",
  "reconcile_inter_account_transfers",
]);

type MaterializationBlockReason = "pending_materialization" | "earlier_step_failed" | "skipped_prerequisite";

function materializationStateFromBlockReason(
  reason: MaterializationBlockReason | undefined,
): AutopilotMaterializationState {
  if (reason === "pending_materialization") return "pending_imports";
  if (reason === "earlier_step_failed") return "failed";
  if (reason === "skipped_prerequisite") return "pending_input";
  return "current";
}

function leavesPendingMaterializationAfterDryRun(
  tool: string,
  preview: Record<string, unknown> | undefined,
): boolean {
  if (!preview) return false;

  switch (tool) {
    case "import_camt053":
      return (numberAt(preview, "created_count") ?? 0) > 0 ||
        (numberAt(preview, "possible_duplicate_count") ?? 0) > 0 ||
        (numberAt(preview, "error_count") ?? 0) > 0;
    case "import_wise_transactions":
      return (numberAt(preview, "created") ?? 0) > 0 ||
        (numberAt(preview, "needs_review") ?? 0) > 0 ||
        (numberAt(preview, "error_count") ?? 0) > 0;
    case "process_receipt_batch":
      return receiptDryRunLeavesPendingMaterialization(preview);
    default:
      return false;
  }
}

export async function runAccountingInboxDryRunPipeline({
  prepared,
  operations,
}: {
  prepared: AutopilotPreparedInboxData;
  operations: AccountingOperations;
}): Promise<AccountingInboxDryRunPipelineResult> {
  const executedSteps: AutopilotStepResult[] = [];
  const skippedSteps: AutopilotStepResult[] = [];
  const doneAutomatically: string[] = [];
  const needsOneDecision: AutopilotFollowUp[] = prepared.questions.map(question => ({
    id: question.id,
    source: question.id,
    summary: question.question,
    recommendation: question.recommendation,
  }));
  const needsAccountantReview: AutopilotFollowUp[] = [];
  // Overlapping statements raise the same CAMT review item once per file. A
  // positively identified item (merge_key) is kept once per occurrence: the
  // merged multiplicity is the maximum count any single step raised, so two
  // distinct legs one file raises never collapse into one.
  const keptByMergeKey = new Map<string, AutopilotFollowUp[]>();
  const stepsByItem = new Map<AutopilotFollowUp, number[]>();
  const mergeStepFollowUps = (stepNumber: number, accountId: number | undefined, followUps: AutopilotFollowUp[]) => {
    const countThisStep = new Map<string, number>();
    for (const followUp of followUps) {
      if (followUp.merge_key === undefined) {
        needsAccountantReview.push(followUp);
        continue;
      }
      const key = JSON.stringify([accountId ?? null, followUp.merge_key]);
      const occurrence = countThisStep.get(key) ?? 0;
      countThisStep.set(key, occurrence + 1);
      const kept = keptByMergeKey.get(key) ?? [];
      keptByMergeKey.set(key, kept);
      // The n-th occurrence in this step is the n-th kept item: only that item
      // gains this step's provenance.
      if (occurrence < kept.length) {
        stepsByItem.get(kept[occurrence]!)!.push(stepNumber);
      } else {
        kept.push(followUp);
        stepsByItem.set(followUp, [stepNumber]);
        needsAccountantReview.push(followUp);
      }
    }
  };
  let materializationBlockReason: MaterializationBlockReason | undefined;

  for (const step of prepared.steps) {
    const failedPrereqTool = failedPrerequisiteForStep(step, [...executedSteps, ...skippedSteps]);
    const runnable = isAutopilotRunnableStep(step, prepared.liveApiDefaultsAvailable);
    const blockedByMaterialization = LEDGER_DEPENDENT_TOOLS.has(step.tool) &&
      materializationBlockReason !== undefined;
    // A ledger-dependent step is DEFERRED (not merely skipped) only when the
    // stale ledger is its sole obstacle — an independent skip reason (failed
    // prerequisite, not runnable, missing inputs) keeps the ordinary "skipped"
    // status and its more specific message.
    const deferredForMaterialization = blockedByMaterialization &&
      !failedPrereqTool && runnable && step.missing_inputs.length === 0;
    if (failedPrereqTool || !runnable || blockedByMaterialization) {
      let skipSummary: string;
      let status: "skipped" | "deferred" = "skipped";
      let materializationState: AutopilotMaterializationState | undefined;
      if (deferredForMaterialization) {
        status = "deferred";
        materializationState = materializationStateFromBlockReason(materializationBlockReason);
        skipSummary = materializationBlockReason === "earlier_step_failed"
          ? `Deferred until approved imports are materialized and a fresh ledger is loaded: an earlier import or receipt step failed, so ${step.tool} would otherwise reflect an incomplete ledger.`
          : materializationBlockReason === "skipped_prerequisite"
            ? `Deferred until the skipped import or receipt step can run: it still needs input or a prerequisite, so ${step.tool} would otherwise reflect an incomplete ledger.`
            : `Deferred until approved imports are materialized and a fresh ledger is loaded: earlier import or receipt steps still show pending changes, so ${step.tool} would otherwise reflect the old live ledger.`;
      } else if (failedPrereqTool) {
        skipSummary = `Skipped because prerequisite ${failedPrereqTool} failed for the same input.`;
      } else if (step.missing_inputs.length > 0) {
        skipSummary = `Skipped because ${step.missing_inputs.join(", ")} is still missing.`;
      } else if (!prepared.liveApiDefaultsAvailable && step.tool !== "parse_camt053") {
        skipSummary = "Skipped because live API-backed dry runs are unavailable until credentials are configured.";
      } else {
        skipSummary = "Skipped because this step is not currently marked as a safe default.";
      }
      skippedSteps.push({
        step: step.step,
        tool: step.tool,
        status,
        purpose: step.purpose,
        summary: skipSummary,
        suggested_args: step.suggested_args,
        ...(materializationState !== undefined ? { materialization_state: materializationState } : {}),
      });
      if (isMaterializationStep(step.tool) && materializationBlockReason === undefined) {
        // Skipped, not failed: the step never ran, so the ledger is waiting on
        // input rather than broken.
        materializationBlockReason = "skipped_prerequisite";
      }
      continue;
    }

    try {
      const outcome = await invokeAutopilotOperation(operations, step.tool, step.suggested_args);
      if (!outcome.ok) {
        // A domain failure (ok:false) surfaces as a failed step, exactly like a
        // thrown operation error — the dry-run pipeline never proceeds on an
        // operation that did not produce a value.
        throw new Error(outcome.error.message);
      }
      const summarized = summarizeAutopilotToolResult(step.tool, outcome.value);
      executedSteps.push({
        step: step.step,
        tool: step.tool,
        status: "completed",
        purpose: step.purpose,
        summary: summarized.summary,
        suggested_args: step.suggested_args,
        preview: summarized.preview,
      });
      doneAutomatically.push(summarized.summary);
      mergeStepFollowUps(step.step, numberAt(step.suggested_args, "accounts_dimensions_id"), summarized.followUps);
      if (leavesPendingMaterializationAfterDryRun(step.tool, summarized.preview)) {
        materializationBlockReason = "pending_materialization";
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // Import-step errors (Wise/CAMT parsing) can embed raw counterparty-
      // controlled CSV cell/header bytes in their message. Cap it here; the MCP
      // output boundary (accounting_inbox's publicStepResult / publicFollowUp)
      // sandbox-wraps executed-step and review summaries exactly once.
      const safeMessage = capUntrustedText(message).text ?? message;
      executedSteps.push({
        step: step.step,
        tool: step.tool,
        status: "failed",
        purpose: step.purpose,
        summary: safeMessage,
        suggested_args: step.suggested_args,
      });
      needsAccountantReview.push({
        source: step.tool,
        summary: `${step.tool} failed during autopilot dry run: ${safeMessage}`,
        recommendation: "Inspect this specific step before relying on the automatic first pass.",
      });
      if (isMaterializationStep(step.tool) && materializationBlockReason === undefined) {
        materializationBlockReason = "earlier_step_failed";
      }
    }
  }

  for (const [index, item] of needsAccountantReview.entries()) {
    const { merge_key: _mergeKey, ...publicItem } = item;
    const steps = stepsByItem.get(item);
    needsAccountantReview[index] = steps !== undefined && steps.length > 1
      ? { ...publicItem, seen_in_steps: steps }
      : publicItem;
  }

  const nextQuestion = needsOneDecision[0];
  const nextRecommendedAction = pickNextAutopilotRecommendedAction(prepared, [...executedSteps, ...skippedSteps], {
    hasPendingDecision: needsOneDecision.length > 0,
    hasReviewFollowUp: needsAccountantReview.length > 0,
  });

  const notice = incompleteDayNotice([...prepared.camtFiles, ...executedSteps.map(step => step.preview)]);
  const runSummary = doneAutomatically.length > 0
    ? `Ran ${executedSteps.length} safe dry-run step(s) automatically.`
    : "No safe dry-run steps could be completed automatically yet.";
  return {
    executed_step_count: executedSteps.length,
    skipped_step_count: skippedSteps.length,
    executed_steps: executedSteps,
    skipped_steps: skippedSteps,
    done_automatically: doneAutomatically,
    needs_one_decision: needsOneDecision,
    needs_accountant_review: needsAccountantReview,
    // No review item is ever sliced away; the page is complete unless the
    // upstream file scan was truncated and may have missed source files.
    review_page: { total: needsAccountantReview.length, complete: !prepared.scan.truncated },
    next_question: nextQuestion,
    next_recommended_action: nextRecommendedAction,
    user_summary: `${runSummary} ${needsOneDecision.length} small decision(s) and ${needsAccountantReview.length} review item(s) remain.${notice ? " " + notice : ""}`,
  };
}
