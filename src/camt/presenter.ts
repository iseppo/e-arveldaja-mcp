import { wrapUntrustedOcr } from "../mcp-json.js";
import type { LhvMcpTip } from "../lhv/lhv-tip.js";
import { buildBatchExecutionContract, type BatchExecutionContract } from "../batch-execution.js";
import { buildWorkflowEnvelope, type WorkflowEnvelope } from "../workflow-response.js";
import { canonicalRefNumber } from "../ref-number.js";
import { cappedWarnings, compactImportStatus, createOperationSummary, type OperationSummaryV1 } from "../operation-summary.js";
import type { CompactReviewItem, CompactWarning } from "../operation-outcome.js";
import {
  createPublicOperationResultDetail,
  type OperationResultStatus,
  type OperationResultStore,
  type PublicOperationResultDetail,
} from "../operation-result-store.js";
import { CAMT_PLAN_DOMAIN, camtPlanCommandId } from "../tools/camt-plan.js";
import type { PlanExecutionReport } from "../plan-execution.js";
import {
  buildPossibleDuplicateRecommendationNote,
  BLANK_PROJECT_MATCH,
  camtMovementIdentity,
  determinePossibleDuplicateAction,
} from "./duplicate-identity.js";
import type { StatementBalanceCheck } from "../statement-balance-check.js";
import { CAMT_REVIEW_ACKNOWLEDGED, type CamtReviewAcknowledgementCandidate } from "./review-acknowledgement.js";
import { CAMT_SETTLEMENT_TIME_UNREADABLE, camtStatementTotals, type CamtStatementTotals } from "./parser.js";
import type { CamtSkipCode } from "./hold-registry.js";
import { unroutedHoldCode } from "../hold-spec.js";
import type {
  CamtCreateDescriptor,
  CamtImportProjection,
  CamtParseResult,
  CamtPossibleDuplicateMatch,
  CamtSkippedRow,
  CamtStatementMetadata,
  ImportRejectedField,
  ParsedCamtEntry,
  StatementBalanceCheckResult,
} from "./types.js";
import {
  CAMT_HELD_NEW_ROW_CODES,
  CAMT_HOLD_SKIP_CODES,
  CAMT_CLIENT_CODE_AMBIGUOUS,
  CAMT_LEGACY_AMOUNT_MISMATCH,
  CAMT_LOSSY_IDENTITY_AMBIGUOUS,
  CAMT_MARKER_CONFLICT_REVIEW,
  CAMT_MARKER_IDENTITY_UNFIT,
  CAMT_UNSPLIT_ENTRY,
  CAMT_INTER_ACCOUNT_OTHER_SIDE_KEPT,
  CAMT_TRANSFER_LEG_ACKNOWLEDGED,
  isCamtJournalReviewRow,
  isQuietSkipNeedingReview,
  LHV_CURRENCY_MISMATCH,
  LHV_BOOKED_ROW_MISMATCH,
} from "./projection.js";
import {
  CAMT_BOOKING_DATE_MISMATCH,
  CAMT_SPLIT_ENTRY_DAY,
  CROSS_SOURCE_AMBIGUOUS,
  CROSS_SOURCE_BALANCE_GATE,
  CROSS_SOURCE_POSSIBLE_DUPLICATE,
  PROVISIONAL_DAY,
  WRITE_OUTCOME_PENDING,
} from "./day-reconciliation.js";

// --- Wire payload types ------------------------------------------------------
//
// The envelopes as a consumer decodes them (toMcpJson drops undefined fields,
// so conditionally spread / possibly-undefined fields are optional, and an
// undefined array element becomes null). Tests parse tool payloads as these
// types (parseToolPayload<T>).

/** A created / would-create row before the output sandbox. */
export type CamtResultRow = ReturnType<typeof camtResultRow>;

/** A possible-duplicate row before the output sandbox. */
export type CamtPossibleDuplicateRow = ReturnType<typeof camtPossibleDuplicateRow>;

/** A result row as emitted: its statement text is sandbox-wrapped. */
export type CamtImportResultRow = Omit<CamtResultRow, "description" | "stored_description" | "counterparty" | "bank_reference" | "ref_number" | "clients_id" | "client_match"> & {
  /** Absent on the wire when no client was resolved (toMcpJson drops undefined). */
  clients_id?: NonNullable<CamtResultRow["clients_id"]>;
  client_match?: NonNullable<CamtResultRow["client_match"]>;
  description?: string;
  stored_description?: string;
  counterparty?: string;
  bank_reference?: string;
  ref_number?: string;
};

/** An existing transaction a possible duplicate matched, with its text sandbox-wrapped. */
export type CamtPossibleDuplicateMatchPayload = Omit<CamtPossibleDuplicateMatch, "counterparty" | "description" | "ref_number"> & {
  counterparty?: string;
  description?: string;
  ref_number?: string;
};

/** A possible-duplicate needs_review row as emitted. */
export type CamtPossibleDuplicatePayload = Omit<CamtPossibleDuplicateRow, "counterparty" | "bank_reference" | "ref_number" | "existing_transactions"> & {
  counterparty?: string;
  bank_reference?: string;
  ref_number?: string;
  existing_transactions: CamtPossibleDuplicateMatchPayload[];
};

/** A row left unimported because an existing journal may already book it. */
export type CamtJournalReviewItem = {
  code: "camt_journal_review";
  review_code?: string;
  date: string;
  amount: number;
  bank_reference?: string;
  journal_ids: number[];
  review_note?: string;
  /** Acknowledgeable review (#10b): pass this item to continue_accounting_workflow prepare_action. */
  acknowledgement?: CamtReviewAcknowledgementCandidate;
  /** A camt_journal_transfer_leg_review hold: the acknowledged_transfer_legs entry that skips it (owner-confirmed only). */
  transfer_leg_acknowledgement?: CamtSkippedRow["transfer_leg_acknowledgement"];
};

export type CamtBatchReviewItem = {
  registry_code?: string;
  candidate_client_ids?: number[];
  code: typeof CAMT_UNSPLIT_ENTRY | typeof CAMT_LEGACY_AMOUNT_MISMATCH | typeof CAMT_CLIENT_CODE_AMBIGUOUS | "camt_partial_legacy_import" | "camt_allocation_unverified";
  duplicate_transaction_ids: number[];
  date: string;
  amount: number;
  bank_reference?: string;
  review_note: string;
};

/** A row that would be new but is held (balance gate, day hold, possible duplicate): not created. */
export type CamtHeldRowReviewItem = {
  code: "camt_held_row";
  skip_code: string;
  date: string;
  amount: number;
  direction?: "CRDT" | "DBIT";
  counterparty?: string;
  bank_reference?: string;
  duplicate_transaction_ids: number[];
  review_note: string;
  owner_sentence_et?: string;
};

export type CamtImportReviewItem = CamtPossibleDuplicatePayload | CamtJournalReviewItem | CamtBatchReviewItem | CamtHeldRowReviewItem | CamtNotWrittenReviewItem;

export type CamtImportSummary = {
  total_statement_entries: number;
  eligible_entries: number;
  filtered_out: number;
  created_count: number;
  skipped_count: number;
  error_count: number;
  possible_duplicate_count: number;
  journal_review_count: number;
  /** Rows that would be new but are held for review, not created (CAMT_HELD_NEW_ROW_CODES); present when above 0. */
  held_new_row_count?: number;
  /** Rows quieted by an earlier acknowledgement (#10b); present when above 0. */
  acknowledged_review_count?: number;
  /** Rows whose counterparty is another own bank account (#11), created or left out; present when above 0. */
  inter_account_transfer_count?: number;
  description_truncated_count: number;
  counterparty_iban_omitted_count: number;
  /**
   * Execute with incomplete commands only (N3): error_count split by what
   * happened. failed = not created (stopped by a check or rejected);
   * indeterminate = the create was sent and its outcome is unknown (the row
   * may exist); not_attempted = nothing was sent.
   */
  failed_count?: number;
  indeterminate_count?: number;
  not_attempted_count?: number;
};

/** A row whose stored description is shorter than the statement text (no statement text). */
export type CamtDescriptionTruncatedRow = {
  date: string;
  amount: number;
  bank_reference?: string;
  stored_length: number;
  full_length: number;
};

/** The closing-balance tripwire: the check's fields when one ran, plus persistence and notes. */
export type CamtStatementBalanceCheckPayload = Partial<StatementBalanceCheck> & {
  comparison_unavailable?: true;
  statement_currency?: string;
  persisted: boolean;
  notes?: string[];
};

/** The full (standard/full profile) import_camt053 envelope, dry run and execute. */
export type CamtImportFullPayload = {
  mode: "DRY_RUN" | "EXECUTED";
  summary: CamtImportSummary;
  workflow: WorkflowEnvelope;
  statement_metadata: CamtStatementMetadata;
  total_statement_entries: number;
  eligible_entries: number;
  filtered_out: number;
  created_count: number;
  skipped_count: number;
  error_count: number;
  sample: CamtImportResultRow[];
  description_truncated_rows?: CamtDescriptionTruncatedRow[];
  execution: BatchExecutionContract<CamtImportResultRow, CamtSkippedRow, CamtUnwrittenRow, CamtImportReviewItem>;
  /** A row without a bank reference is undefined in memory and decodes as null. */
  skipped_summary?: { count: number; sample_refs: Array<string | null | undefined> };
  possible_duplicate_summary?: {
    count: number;
    sample_existing_transaction_ids: number[];
    default_policy: "link_confirmed_transaction_else_review_status";
  };
  plan_handle?: string;
  statement_balance_check?: CamtStatementBalanceCheckPayload;
  /** acknowledged_transfer_legs entries that named no held entry of this statement (not applied). */
  unused_transfer_leg_acknowledgements?: CamtImportProjection["unusedTransferLegAcknowledgements"];
};

/** A compact sample row (guided profiles); bank_reference and counterparty are sandbox-wrapped. */
export type CamtCompactSample = {
  i: number;
  status: CamtResultRow["status"];
  date: string;
  amount: number;
  currency: string;
  type: "C" | "D";
  bank_reference?: string;
  counterparty?: string;
};

/**
 * The compact (guided-profile) import_camt053 envelope. Its scope carries
 * statement_id and its samples are CamtCompactSample rows, which
 * OperationSummaryV1 types loosely (renderCamtImportCompact narrows with `as`).
 */
export type CamtImportCompactPayload = {
  summary: Omit<OperationSummaryV1, "scope" | "samples" | "totals"> & {
    scope?: OperationSummaryV1["scope"] & { statement_id?: string };
    samples?: CamtCompactSample[];
    /** Whole-statement totals per currency, labelled with direction and unit. */
    totals?: CamtStatementTotals;
  };
  /** Presentation-only LHV MCP pointer, added by the guided façade on prepare. */
  tips?: LhvMcpTip[];
};

/** A parse_camt053 entry: free-form text sandbox-wrapped, internal aliases dropped, flags only when set. */
export type CamtParsedEntryPayload = Omit<ParsedCamtEntry, "legacy_identities" | "legacy_coverage" | "duplicate" | "duplicate_transaction_ids"> & {
  duplicate?: true;
  duplicate_transaction_ids?: number[];
};

/** The parse_camt053 envelope. */
/** The parse summary as an assistant reads it: counts and totals by direction, totals per currency (`camtStatementTotals`). */
export interface CamtParseSummaryPayload {
  entry_count: number;
  incoming_count: number;
  outgoing_count: number;
  duplicate_count: number;
  totals: CamtStatementTotals;
}

export type CamtParsePayload = Pick<CamtParseResult, "statement_metadata"> & { summary: CamtParseSummaryPayload; entries: CamtParsedEntryPayload[] };

// OUTPUT layer. This is the only CAMT module that shapes MCP envelopes and
// applies the OCR/untrusted-text sandbox (wrapUntrustedOcr). The pure
// parser/identity/projection modules never sandbox — the presenter does,
// exactly as before.

const MAX_EXPOSED_ISSUES = 100;
const MAX_EXPOSED_VALUE_CHARS = 256;

/**
 * The compact warning text for rows held with this skip code; undefined when
 * the code gets no such warning (CAMT_CLIENT_CODE_AMBIGUOUS has a per-row
 * message; the others are not counted as held there). Exhaustive over the
 * hold registry (C1): a new skip code fails tsc until it is routed here.
 */
export function camtHoldWarningText(code: CamtSkipCode): string | undefined {
  switch (code) {
    case CAMT_LEGACY_AMOUNT_MISMATCH:
      return "existing transaction(s) have incorrect batch amounts. Check the allocation against the statement before confirming drafts. Correct only with owner approval.";
    case CAMT_UNSPLIT_ENTRY:
      return "batch(es) held because leg values, directions or totals could not be verified. Compare the payments with the statement and ledger before booking missing rows.";
    case CAMT_MARKER_IDENTITY_UNFIT:
      return "row(s) not created: the bank reference and counterparty account are too long for a verifiable import marker. Next: book them by hand from the bank statement.";
    case CAMT_MARKER_CONFLICT_REVIEW:
      return "row(s) not created: an existing transaction with a contradictory import marker may be the same payment. Next: check that transaction against the bank statement, correct or delete it, then re-run the preview.";
    case CAMT_LOSSY_IDENTITY_AMBIGUOUS:
      return "row(s) not created: a stored row with a shortened description, a left-out IBAN or a left-out counterparty name matches more than one statement entry. Next: compare the ledger with the bank statement and create only the missing rows manually.";
    case CROSS_SOURCE_AMBIGUOUS:
      return "row(s) not created and not counted as booked: a booked row may be the same movement, but it could not be matched exactly. Next: compare them with the bank statement.";
    case CROSS_SOURCE_POSSIBLE_DUPLICATE:
      return "new row(s) not created: the books already hold a row of the same day, amount and direction that may be the same movement from the other statement source. Next: compare it with the bank statement; create a row by hand only if it is a separate payment.";
    case CROSS_SOURCE_BALANCE_GATE:
      return "new row(s) not created: the closing balance does not reconcile with the books plus these rows (or the statement has no closing balance).";
    case CAMT_BOOKING_DATE_MISMATCH:
      return "new row(s) not created: a booking date on their day is not the settlement day, so the day cannot be reconciled. Next: compare the day with the bank statement.";
    case PROVISIONAL_DAY:
      return "new row(s) of today not created: the bank may still add rows. Next: import this day again tomorrow.";
    case CAMT_SPLIT_ENTRY_DAY:
      return "split statement entry(ies) not created or counted as booked. Next: compare them with the bank statement.";
    case WRITE_OUTCOME_PENDING:
      return "new row(s) not created: an earlier write near their day has no confirmed outcome yet. Next: check the ledger, then preview again.";
    case LHV_CURRENCY_MISMATCH:
      return "LHV row(s) in another currency not created. Next: book them by hand from the bank statement.";
    case LHV_BOOKED_ROW_MISMATCH:
      return "LHV row(s) whose bank reference is already stored on a row of another amount, currency or date: not created and not counted as booked. Next: compare that transaction with the bank statement and correct it after the owner approves.";
    case CAMT_CLIENT_CODE_AMBIGUOUS:
    case CAMT_SETTLEMENT_TIME_UNREADABLE:
    case "camt_native_import_match":
    case CAMT_TRANSFER_LEG_ACKNOWLEDGED:
    case CAMT_REVIEW_ACKNOWLEDGED:
    case CAMT_INTER_ACCOUNT_OTHER_SIDE_KEPT:
      return undefined;
    default:
      return unroutedHoldCode(code);
  }
}

/** Rows whose counterparty is another own bank account (#11): to create, or left out. */
export function interAccountTransferCount(projection: CamtImportProjection): number {
  return projection.descriptors.filter(descriptor => descriptor.inter_account_transfer !== undefined).length +
    projection.skipped.filter(row => row.inter_account_transfer !== undefined).length;
}

/** Journal reviews quieted by an earlier acknowledgement (#10b). */
export function acknowledgedReviewCount(projection: CamtImportProjection): number {
  return projection.skipped.filter(row => row.acknowledged_review !== undefined).length;
}

export function journalReviewClause(count: number): string {
  return count > 0 ? ` (${count} of them left unimported for existing-journal review)` : "";
}

function isHeldNewRow(row: CamtSkippedRow): boolean {
  if (row.skip_code === CROSS_SOURCE_AMBIGUOUS) return row.quiet_cross_source !== true;
  return row.skip_code !== undefined && CAMT_HELD_NEW_ROW_CODES.includes(row.skip_code);
}

/** " and hold N new row(s) …": held rows are not booked, so the summary never reads as complete. */
function heldNewRowClause(skipped: readonly CamtSkippedRow[], dryRun: boolean): string {
  const counts = new Map<string, number>();
  for (const row of skipped) if (isHeldNewRow(row)) counts.set(row.skip_code!, (counts.get(row.skip_code!) ?? 0) + 1);
  const total = [...counts.values()].reduce((sum, count) => sum + count, 0);
  if (total === 0) return "";
  const codes = [...counts].map(([code, count]) => `${code}: ${count}`).join(", ");
  return ` and ${dryRun ? "hold" : "held"} ${total} new row(s) for review without creating them (${codes}; listed in needs_review)`;
}

/** " The closing-balance check was skipped …" for an LHV range ending today (L2). */
function provisionalDayClause(meta: Pick<CamtStatementMetadata, "provisional_day" | "provisional_row_opt_in">, dryRun: boolean): string {
  if (meta.provisional_day === undefined) return "";
  const optIn = meta.provisional_row_opt_in;
  const created = optIn?.created ?? [];
  const listed = (created.length === 0 ? "" :
    ` Listed in provisional_row_ids, ${dryRun ? "created on approval" : "created"} although today is not over: ${created.join(", ")}. ` +
    `The balance of ${meta.provisional_day} is checked on its import after the day has ended (tomorrow), which recognises ${created.length === 1 ? "this row" : "these rows"} by bank reference and creates ${created.length === 1 ? "it" : "them"} no second time.`) +
    (optIn?.held ?? []).map(row => ` ${row.reason}`).join("");
  return ` The closing-balance check was skipped: the range ends today (${meta.provisional_day}), and the bank gives no closing balance for a day that has not ended. Re-run after ${meta.provisional_day} has ended to check the balance.${listed}`;
}

export type ImportPreflightFailurePayload = {
  error: "Import preflight failed";
  category: "import_preflight_failed";
  source: "camt" | "wise" | "lhv_json";
  rejected_field_count: number;
  rejected_fields_truncated: boolean;
  /** `value` is sandbox-wrapped (absent only for an unreachable undefined). */
  rejected_fields: Array<{ source_row_id: string; field: string; value?: string; reason: string }>;
  retry: "never";
  mutation_occurred: false;
};

/**
 * Bounded, sandboxed failure payload. The fixed `error` string is load-bearing:
 * without it toolError() falls through to serializeUnknownError(), which
 * JSON.stringifies the whole payload into one 500-char string and defeats both
 * the sandbox wrapping and the truncation below.
 */

export function importPreflightFailurePayload(
  source: "camt" | "wise" | "lhv_json",
  rejected: ImportRejectedField[],
): ImportPreflightFailurePayload {
  return {
    error: "Import preflight failed",
    category: "import_preflight_failed",
    source,
    rejected_field_count: rejected.length,
    rejected_fields_truncated: rejected.length > MAX_EXPOSED_ISSUES,
    rejected_fields: rejected.slice(0, MAX_EXPOSED_ISSUES).map(issue => ({
      source_row_id: issue.source_row_id,
      field: issue.field,
      value: wrapUntrustedOcr(issue.value.slice(0, MAX_EXPOSED_VALUE_CHARS)),
      reason: issue.reason,
    })),
    retry: "never",
    mutation_occurred: false,
  };
}

export function camtResultRow(
  descriptor: CamtCreateDescriptor,
  status: "would_create" | "created",
  apiId?: number,
) {
  return {
    status,
    date: descriptor.entry.date,
    amount: descriptor.entry.amount,
    currency: descriptor.entry.currency,
    type: (descriptor.entry.direction === "CRDT" ? "D" : "C") as "C" | "D",
    source_direction: descriptor.entry.direction,
    description: descriptor.entry.description,
    counterparty: descriptor.entry.counterparty_name,
    bank_reference: descriptor.entry.bank_reference,
    ref_number: canonicalRefNumber(descriptor.entry.reference_number).value,
    clients_id: descriptor.clientResolution.clients_id,
    client_match: descriptor.clientResolution.match_type,
    ...(descriptor.clientResolution.match_type === "deactivated_only"
      ? { client_note: "Only a deactivated client matches this counterparty; no client was set. Reactivate it or choose another client." }
      : {}),
    ...(descriptor.clientResolution.possible_client !== undefined
      ? {
          possible_client: descriptor.clientResolution.possible_client,
          client_note: "The name of possible_client only contains this counterparty's name; no client was set. If it is the same party, pass its id as clients_id to confirm_transaction when booking this payment (an invoice match takes the invoice's client).",
        }
      : {}),
    ...(apiId !== undefined ? { api_id: apiId } : {}),
    ...(descriptor.entry.review_note !== undefined ? { review_note: descriptor.entry.review_note } : {}),
    ...(descriptor.storedDescription !== descriptor.entry.description
      ? { stored_description: descriptor.storedDescription }
      : {}),
    ...(descriptor.description_truncated ? { description_truncated: descriptor.description_truncated } : {}),
    ...(descriptor.counterparty_iban_omitted ? { counterparty_iban_omitted: true as const } : {}),
    ...(descriptor.inter_account_transfer ? { inter_account_transfer: descriptor.inter_account_transfer } : {}),
  };
}

export function camtPossibleDuplicateRow(descriptor: CamtCreateDescriptor, newApiId?: number) {
  const recommendedDefaultAction = determinePossibleDuplicateAction(descriptor.possibleDuplicateMatches);
  return {
    date: descriptor.entry.date,
    amount: descriptor.entry.amount,
    currency: descriptor.entry.currency,
    type: (descriptor.entry.direction === "CRDT" ? "D" : "C") as "C" | "D",
    source_direction: descriptor.entry.direction,
    counterparty: descriptor.entry.counterparty_name,
    bank_reference: descriptor.entry.bank_reference,
    ref_number: canonicalRefNumber(descriptor.entry.reference_number).value,
    movement_identity: camtMovementIdentity(descriptor.entry),
    ...(newApiId !== undefined ? { new_transaction_api_id: newApiId } : {}),
    existing_transactions: descriptor.possibleDuplicateMatches,
    recommended_default_action: recommendedDefaultAction,
    recommendation_note: descriptor.possibleDuplicateMatches.some(match => match.match_reasons.includes(BLANK_PROJECT_MATCH))
      ? "A blank draft has the same date and amount. Compare the number of charges with the statement before approval. Do not patch or delete a draft on this evidence alone."
      : buildPossibleDuplicateRecommendationNote(recommendedDefaultAction),
  };
}

/** A row an executed run did not write (O-S3): why, and its place in the plan. */
export type CamtUnwrittenRow = {
  command_id: string;
  date: string;
  amount: number;
  direction: "CRDT" | "DBIT";
  bank_reference?: string;
  status: "failed" | "indeterminate" | "not_attempted";
  code: string;
  reason: string;
};

/** An executed run's incomplete commands, by what happened to each (N3). */
export function camtIncompleteCounts(unwritten: readonly Pick<CamtUnwrittenRow, "status">[]): { failed: number; indeterminate: number; not_attempted: number } {
  return {
    failed: unwritten.filter(row => row.status === "failed").length,
    indeterminate: unwritten.filter(row => row.status === "indeterminate").length,
    not_attempted: unwritten.filter(row => row.status === "not_attempted").length,
  };
}

const CAMT_INCOMPLETE_STATUS_LABEL: Readonly<Record<CamtUnwrittenRow["status"], string>> = {
  failed: "not created",
  indeterminate: "outcome unknown",
  not_attempted: "not attempted",
};

/** "N command(s) incomplete: …" — never calls an unknown outcome unwritten (N3). */
function camtIncompleteClause(unwritten: readonly Pick<CamtUnwrittenRow, "status">[]): string {
  const counts = camtIncompleteCounts(unwritten);
  const parts = [
    ...(counts.indeterminate > 0 ? [`${counts.indeterminate} with an unknown outcome (the row may exist: do not create it by hand)`] : []),
    ...(counts.failed > 0 ? [`${counts.failed} not created (stopped by a check or rejected)`] : []),
    ...(counts.not_attempted > 0 ? [`${counts.not_attempted} not attempted (nothing sent)`] : []),
  ];
  return `${unwritten.length} command(s) incomplete: ${parts.join(", ")}`;
}

/** The first incomplete row worth explaining: an unknown outcome first, then a failure. */
function camtLeadIncompleteRow<T extends Pick<CamtUnwrittenRow, "status">>(unwritten: readonly T[]): T | undefined {
  return unwritten.find(row => row.status === "indeterminate") ?? unwritten.find(row => row.status === "failed");
}

/** A needs_review item for a row an executed run did not write. */
export type CamtNotWrittenReviewItem = Omit<CamtUnwrittenRow, "command_id" | "code"> & {
  code: "camt_row_not_written";
  stop_code: string;
  review_note: string;
};

interface CamtImportRenderInput {
  mode: "DRY_RUN" | "EXECUTED";
  projection: CamtImportProjection;
  results: ReturnType<typeof camtResultRow>[];
  possibleDuplicates: ReturnType<typeof camtPossibleDuplicateRow>[];
  createdCount: number;
  errorCount: number;
  workflowArgs: Record<string, unknown>;
  executionReport?: PlanExecutionReport;
  /** Execute only: the plan's rows not written (stopped, failed or not attempted). */
  unwritten?: CamtUnwrittenRow[];
  planHandle?: string;
  statementBalanceCheck?: StatementBalanceCheckResult;
  /** The statement came inline (base64:/json: file_path): the suggested arguments cannot carry it (N4). */
  inlineSource?: true;
}

/**
 * N4: an inline statement is never echoed, so the suggested arguments are not
 * complete. Said on the approval card, the recommended action and the guided
 * next step (never the statement itself).
 */
/** astra r2 N4: what an execute without the inline statement does, true for both tools that render it. */
const CAMT_INLINE_OMISSION_EFFECT = "a call without it fails: on process_camt053 it also uses up the plan (then run a fresh dry run); " +
  "on process_bank_input the plan stays usable for a call that passes the statement";
const CAMT_INLINE_EXECUTE_NOTE = " The statement was passed inline, so it is not repeated in these arguments: " +
  "on the first execute call, pass the same unchanged inline file_path you sent to this dry run together with them " +
  `(${CAMT_INLINE_OMISSION_EFFECT}). Never echo the statement in a reply.`;
const CAMT_INLINE_DRY_RUN_NOTE = " The statement was passed inline, so it is not repeated in these arguments: " +
  "pass the same unchanged inline file_path with this dry run. Never echo the statement in a reply.";

/** Data the operation layer produces for the presenter to render. */
export type CamtImportRenderData = Omit<CamtImportRenderInput, "mode">;
export type CamtImportPreview = CamtImportRenderData;
export type CamtImportExecution = CamtImportRenderData;

export function renderCamtImportPayload(input: CamtImportRenderInput): CamtImportFullPayload {
  const { projection, mode } = input;
  const dryRun = mode === "DRY_RUN";
  const summary: CamtImportSummary = {
    total_statement_entries: projection.totalStatementEntries,
    eligible_entries: projection.eligibleEntries,
    filtered_out: projection.filteredOut,
    created_count: input.createdCount,
    skipped_count: projection.skipped.length,
    error_count: input.errorCount,
    possible_duplicate_count: input.possibleDuplicates.length,
    // Skipped rows an existing journal may already book; they stay unimported.
    journal_review_count: projection.skipped.filter(isCamtJournalReviewRow).length,
    ...(projection.skipped.some(isHeldNewRow) ? { held_new_row_count: projection.skipped.filter(isHeldNewRow).length } : {}),
    ...(acknowledgedReviewCount(projection) > 0 ? { acknowledged_review_count: acknowledgedReviewCount(projection) } : {}),
    ...(interAccountTransferCount(projection) > 0 ? { inter_account_transfer_count: interAccountTransferCount(projection) } : {}),
    // Rows whose stored text is shorter than the statement text, and rows
    // whose marker left the (proven external) counterparty IBAN out.
    description_truncated_count: input.results.filter(row => row.description_truncated !== undefined).length,
    counterparty_iban_omitted_count: input.results.filter(row => row.counterparty_iban_omitted === true).length,
    ...(!dryRun && (input.unwritten?.length ?? 0) > 0 ? (() => {
      const counts = camtIncompleteCounts(input.unwritten!);
      return { failed_count: counts.failed, indeterminate_count: counts.indeterminate, not_attempted_count: counts.not_attempted };
    })() : {}),
  };

  const sanitizedStatementMetadata = {
    ...projection.statementMetadata,
    statement_id: wrapUntrustedOcr(projection.statementMetadata.statement_id),
    bank_name: wrapUntrustedOcr(projection.statementMetadata.bank_name),
    iban: wrapUnlessShape(projection.statementMetadata.iban, IBAN_SHAPE, true),
    bank_bic: wrapUnlessShape(projection.statementMetadata.bank_bic, BIC_SHAPE, false),
  };
  // bank_reference / ref_number are statement text the remitter writes, exactly
  // like description and counterparty, so they are wrapped on this surface too.
  // The compact presenter already wrapped them; the full envelope kept them raw
  // "for byte-compatibility", which is a compatibility preference, not a safety
  // property — and this is the DEFAULT profile's surface. Identity and dedup run
  // on the raw upstream entry, never on these fields. A value that round-trips
  // back through the caller must be desandboxed by the write boundary that
  // accepts it: that is the boundary's job, not an automatic property of every
  // write path — `cleanup_camt_possible_duplicate` had to be fixed to do it.
  const sanitizedResults = input.results.map(row => ({
    ...row,
    description: wrapUntrustedOcr(row.description),
    stored_description: wrapUntrustedOcr(row.stored_description),
    counterparty: wrapUntrustedOcr(row.counterparty),
    bank_reference: wrapUntrustedOcr(row.bank_reference),
    ref_number: wrapUntrustedOcr(row.ref_number),
    ...(row.possible_client !== undefined
      ? { possible_client: { id: row.possible_client.id, name: wrapUntrustedOcr(row.possible_client.name) ?? "" } }
      : {}),
  }));
  // No statement text: date, amount, the wrapped bank reference and lengths only.
  const descriptionTruncatedRows = input.results
    .filter(row => row.description_truncated !== undefined)
    .map(row => ({
      date: row.date,
      amount: row.amount,
      bank_reference: wrapUntrustedOcr(row.bank_reference),
      stored_length: row.description_truncated!.stored_length,
      full_length: row.description_truncated!.full_length,
    }));
  const sanitizedSkipped = projection.skipped.map(row => ({
    ...row,
    registry_code: wrapUntrustedOcr(row.registry_code),
    bank_reference: wrapUntrustedOcr(row.bank_reference),
    counterparty: wrapUntrustedOcr(row.counterparty),
  }));
  const sanitizedPossibleDuplicates = input.possibleDuplicates.map(duplicate => ({
    ...duplicate,
    counterparty: wrapUntrustedOcr(duplicate.counterparty),
    bank_reference: wrapUntrustedOcr(duplicate.bank_reference),
    ref_number: wrapUntrustedOcr(duplicate.ref_number),
    existing_transactions: duplicate.existing_transactions.map(match => ({
      ...match,
      counterparty: wrapUntrustedOcr(match.counterparty ?? undefined),
      description: wrapUntrustedOcr(match.description ?? undefined),
      ref_number: wrapUntrustedOcr(match.ref_number ?? undefined),
      // Every patch value (ref_number, bank_account_name, description) and
      // every lost value (bank_ref_number, bank_account_no) is statement text.
      suggested_patch_missing_fields: Object.fromEntries(
        Object.entries(match.suggested_patch_missing_fields ?? {}).map(([key, value]) =>
          [key, typeof value === "string" && value ? wrapUntrustedOcr(value) : value]),
      ),
      ...(match.metadata_not_kept ? {
        metadata_not_kept: Object.fromEntries(
          Object.entries(match.metadata_not_kept).map(([key, value]) =>
            [key, typeof value === "string" && value ? wrapUntrustedOcr(value) : value]),
        ),
      } : {}),
    })),
  }));

  // Rows not created because an existing journal may already book them.
  const journalReviews = projection.skipped
    .filter(isCamtJournalReviewRow)
    .map<CamtJournalReviewItem>(row => ({
      code: "camt_journal_review",
      review_code: row.review_code,
      date: row.date,
      amount: row.amount,
      bank_reference: wrapUntrustedOcr(row.bank_reference),
      journal_ids: row.journal_ids ?? [],
      review_note: row.review_note,
      ...(row.acknowledgement !== undefined ? { acknowledgement: row.acknowledgement } : {}),
      ...(row.transfer_leg_acknowledgement !== undefined ? { transfer_leg_acknowledgement: row.transfer_leg_acknowledgement } : {}),
    }));
  const batchReviews = sanitizedSkipped.flatMap<CamtBatchReviewItem>(row => {
    if (row.allocation_unverified) return [{
      code: "camt_allocation_unverified", date: row.date, amount: row.amount, duplicate_transaction_ids: row.duplicate_transaction_ids,
      bank_reference: row.bank_reference, review_note: row.reason,
    }];
    if (row.review_code !== undefined || row.review_note === undefined) return [];
    const code = row.skip_code ?? "camt_partial_legacy_import";
    if (code !== CAMT_UNSPLIT_ENTRY && code !== CAMT_LEGACY_AMOUNT_MISMATCH && code !== CAMT_CLIENT_CODE_AMBIGUOUS && code !== "camt_partial_legacy_import") return [];
    return [{
      code, date: row.date, amount: row.amount, duplicate_transaction_ids: row.duplicate_transaction_ids,
      bank_reference: row.bank_reference, review_note: row.review_note,
      registry_code: row.registry_code, candidate_client_ids: row.candidate_client_ids,
    }];
  });
  const heldReviews = sanitizedSkipped.flatMap<CamtHeldRowReviewItem>(row => !isHeldNewRow(row) && !isQuietSkipNeedingReview(row, input.statementBalanceCheck) ? [] : [{
    code: "camt_held_row",
    skip_code: row.skip_code!,
    date: row.date,
    amount: row.amount,
    ...(row.direction !== undefined ? { direction: row.direction } : {}),
    ...(row.counterparty !== undefined ? { counterparty: row.counterparty } : {}),
    ...(row.bank_reference !== undefined ? { bank_reference: row.bank_reference } : {}),
    duplicate_transaction_ids: row.duplicate_transaction_ids,
    review_note: row.reason,
    ...(row.owner_sentence_et !== undefined ? { owner_sentence_et: row.owner_sentence_et } : {}),
  }]);
  // Execute: the plan's rows this run did not write, with the stop reason.
  const unwritten = dryRun ? [] : (input.unwritten ?? []).map(row => ({ ...row, bank_reference: wrapUntrustedOcr(row.bank_reference) }));
  const notWrittenReviews = unwritten.map<CamtNotWrittenReviewItem>(({ command_id: _id, code, reason, ...row }) => ({
    ...row, code: "camt_row_not_written", stop_code: code, reason, review_note: reason,
  }));
  const needsReview = [...sanitizedPossibleDuplicates, ...journalReviews, ...batchReviews, ...heldReviews, ...notWrittenReviews];

  const heldClause = heldNewRowClause(projection.skipped, dryRun);
  const stop = input.executionReport?.stop_reason;
  const stopClause = unwritten.length === 0 ? "" :
    ` ${camtIncompleteClause(unwritten)} (${stop?.code ?? "stopped"}): ${camtLeadIncompleteRow(unwritten)?.reason ?? ""}` +
    " The reviewed plan is used up; run a fresh dry run (listed in needs_review).";
  const workflowSummary = dryRun
    ? `CAMT dry run would create ${summary.created_count} bank transaction(s)${heldClause}, skip ${summary.skipped_count}${journalReviewClause(summary.journal_review_count)}, flag ${summary.possible_duplicate_count} possible duplicate(s), and report ${summary.error_count} error(s).${provisionalDayClause(projection.statementMetadata, true)}`
    : `CAMT import created ${summary.created_count} bank transaction(s)${heldClause}, skipped ${summary.skipped_count}${journalReviewClause(summary.journal_review_count)}, flagged ${summary.possible_duplicate_count} possible duplicate(s), and reported ${summary.error_count} error(s).${stopClause}${provisionalDayClause(projection.statementMetadata, false)}`;
  const workflow = buildWorkflowEnvelope({
    summary: workflowSummary,
    needs_review: needsReview,
    // A run that stopped is never "done": the next step is a fresh dry run.
    ...(unwritten.length > 0 ? {
      recommended_step: {
        tool: "import_camt053",
        suggested_args: { ...input.workflowArgs, execute: false },
        reason: `The run stopped with ${camtIncompleteClause(unwritten)} (${stop?.code ?? "stopped"}).` +
          (camtIncompleteCounts(unwritten).indeterminate > 0
            ? " Check the ledger for the row(s) with an unknown outcome first: their days stay held for the rest of this server session."
            : "") +
          " Run a fresh dry run of the same statement; the used plan cannot be retried." +
          (input.inlineSource === true ? CAMT_INLINE_DRY_RUN_NOTE : ""),
      },
    } : {}),
    dry_run_steps: dryRun
      ? [{
          tool: "import_camt053",
          summary: workflowSummary + (input.inlineSource === true && input.planHandle !== undefined ? CAMT_INLINE_EXECUTE_NOTE : ""),
          suggested_args: input.workflowArgs,
          preview: summary,
        }]
      : [],
  });

  return {
    mode,
    summary,
    workflow,
    statement_metadata: sanitizedStatementMetadata,
    total_statement_entries: summary.total_statement_entries,
    eligible_entries: summary.eligible_entries,
    filtered_out: summary.filtered_out,
    created_count: summary.created_count,
    skipped_count: summary.skipped_count,
    error_count: summary.error_count,
    sample: sanitizedResults.slice(0, 10),
    ...(descriptionTruncatedRows.length > 0 ? { description_truncated_rows: descriptionTruncatedRows } : {}),
    execution: buildBatchExecutionContract({
      mode,
      summary,
      results: sanitizedResults,
      skipped: sanitizedSkipped,
      errors: unwritten,
      needs_review: needsReview,
      ...(input.executionReport !== undefined ? { execution_report: input.executionReport } : {}),
    }),
    ...(projection.skipped.length > 0 && {
      skipped_summary: {
        count: projection.skipped.length,
        sample_refs: sanitizedSkipped.slice(0, 10).map(row => row.bank_reference),
      },
    }),
    ...(input.possibleDuplicates.length > 0 && {
      possible_duplicate_summary: {
        count: input.possibleDuplicates.length,
        sample_existing_transaction_ids: input.possibleDuplicates
          .slice(0, 10)
          .flatMap(item => item.existing_transactions.map(match => match.id))
          .slice(0, 10),
        default_policy: "link_confirmed_transaction_else_review_status",
      },
    }),
    ...(input.planHandle !== undefined ? { plan_handle: input.planHandle } : {}),
    ...(projection.unusedTransferLegAcknowledgements !== undefined ? { unused_transfer_leg_acknowledgements: projection.unusedTransferLegAcknowledgements } : {}),
    ...(input.statementBalanceCheck !== undefined ? {
      statement_balance_check: (() => {
        const sbc = input.statementBalanceCheck;
        const combinedNotes = [...(sbc.check?.notes ?? []), ...sbc.notes];
        return {
          ...(sbc.observedClosing ?? sbc.check ?? {}),
          ...(sbc.comparisonUnavailable ? { comparison_unavailable: true as const } : {}),
          persisted: sbc.persisted,
          ...(combinedNotes.length > 0 ? { notes: combinedNotes } : {}),
        };
      })(),
    } : {}),
  };
}

// --- SLIM presenter (standard / full default, detail="compact") ----------------
//
// The full envelope minus the bulk: no `sample`, and `execution.skipped` split
// into proven duplicates (an existing transaction is this entry, nothing to
// do) and every held row (anything that needs a look — hold codes, journal
// reviews, native-import matches, partial-legacy notes) with its code, note and
// ids. `detail: "full"` restores the full envelope.

/**
 * A proven-duplicate skipped row in the slim envelope; `i` indexes the plan
 * exclusions. The amount is in the statement currency (`statement_metadata`).
 */
export type CamtSlimDuplicateRow = {
  allocation_unverified?: true;
  i: number;
  date: string;
  amount: number;
  existing_transaction_ids: number[];
};

/** A held (not created, not a plain duplicate) row in the slim envelope. */
export type CamtSlimSkippedRow = {
  registry_code?: string;
  candidate_client_ids?: number[];
  i: number;
  date: string;
  amount: number;
  bank_reference?: string;
  direction?: "CRDT" | "DBIT";
  counterparty?: string;
  reason: string;
  owner_sentence_et?: string;
  skip_code?: string;
  review_code?: string;
  review_note?: string;
  duplicate_transaction_ids: number[];
  journal_ids?: number[];
  acknowledged_review?: { review_code: string; journal_ids: number[] };
  transfer_leg_acknowledgement?: CamtSkippedRow["transfer_leg_acknowledgement"];
  inter_account_transfer?: { counterparty_dimension_id: number };
};

/** The slim (default standard/full) import_camt053 envelope, dry run and execute. */
export type CamtImportSlimPayload = Omit<CamtImportFullPayload, "sample" | "skipped_summary" | "execution" | "summary"> & {
  detail: "compact";
  detail_hint: string;
  summary: CamtImportSummary & { held_by_code: Record<string, number> };
  execution: Omit<CamtImportFullPayload["execution"], "skipped"> & {
    /**
     * `bank_references` is ONE sandboxed JSON array of the rows' bank
     * references (index-aligned with `rows`, null when absent): one wrapper
     * instead of one per row keeps the compact view small.
     */
    duplicates: { count: number; rows: CamtSlimDuplicateRow[]; bank_references?: string };
    held: CamtSlimSkippedRow[];
  };
};

/** A skipped row that is only a proven duplicate: no hold, review or note. */
function isProvenDuplicateRow(row: CamtSkippedRow): boolean {
  return row.skip_code === undefined && row.review_code === undefined && row.review_note === undefined;
}

/** The held-row code a slim `held_by_code` count uses. */
function slimHeldCode(row: CamtSkippedRow): string {
  return row.skip_code ?? row.review_code ?? "camt_partial_legacy_import";
}

export function renderCamtImportSlim(input: CamtImportRenderInput): CamtImportSlimPayload {
  const { sample: _sample, skipped_summary: _skippedSummary, execution, summary, ...full } = renderCamtImportPayload(input);
  const { skipped: _skipped, ...executionRest } = execution;
  const duplicates: CamtSlimDuplicateRow[] = [];
  const duplicateReferences: Array<string | null> = [];
  const held: CamtSlimSkippedRow[] = [];
  const heldByCode: Record<string, number> = {};
  input.projection.skipped.forEach((row, i) => {
    if (isProvenDuplicateRow(row)) {
      duplicates.push({
        i, date: row.date, amount: row.amount,
        existing_transaction_ids: row.duplicate_transaction_ids,
        ...(row.allocation_unverified ? { allocation_unverified: true as const } : {}),
      });
      duplicateReferences.push(row.bank_reference ?? null);
      return;
    }
    const bankReference = wrapUntrustedOcr(row.bank_reference);
    const code = slimHeldCode(row);
    heldByCode[code] = (heldByCode[code] ?? 0) + 1;
    held.push({
      i, date: row.date, amount: row.amount,
      ...(row.registry_code !== undefined ? { registry_code: wrapUntrustedOcr(row.registry_code), candidate_client_ids: row.candidate_client_ids } : {}),
      ...(bankReference !== undefined ? { bank_reference: bankReference } : {}),
      ...(row.direction !== undefined ? { direction: row.direction } : {}),
      ...(row.counterparty !== undefined ? { counterparty: wrapUntrustedOcr(row.counterparty) } : {}),
      reason: row.reason,
      ...(row.owner_sentence_et !== undefined ? { owner_sentence_et: row.owner_sentence_et } : {}),
      ...(row.skip_code !== undefined ? { skip_code: row.skip_code } : {}),
      ...(row.review_code !== undefined ? { review_code: row.review_code } : {}),
      ...(row.review_note !== undefined ? { review_note: row.review_note } : {}),
      duplicate_transaction_ids: row.duplicate_transaction_ids,
      ...(row.journal_ids !== undefined ? { journal_ids: row.journal_ids } : {}),
      ...(row.acknowledged_review !== undefined ? { acknowledged_review: row.acknowledged_review } : {}),
      ...(row.transfer_leg_acknowledgement !== undefined ? { transfer_leg_acknowledgement: row.transfer_leg_acknowledgement } : {}),
      ...(row.inter_account_transfer !== undefined ? { inter_account_transfer: row.inter_account_transfer } : {}),
    });
  });
  const pageHint = input.planHandle !== undefined
    ? ` or page get_execution_plan_page { plan_handle: "${input.planHandle}", section: "exclusions" }`
    : "";
  return {
    ...full,
    detail: "compact",
    detail_hint: `Compact view: sample rows are omitted and duplicates are listed briefly. Rerun with detail='full' for the full envelope${pageHint}.`,
    summary: { ...summary, held_by_code: heldByCode },
    execution: {
      ...executionRest,
      duplicates: {
        count: duplicates.length,
        rows: duplicates,
        ...(duplicateReferences.some(reference => reference !== null)
          ? { bank_references: wrapUntrustedOcr(JSON.stringify(duplicateReferences)) }
          : {}),
      },
      held,
    },
  };
}

// --- COMPACT presenter (guided / guided-sales) -------------------------------
//
// Size is approximately CONSTANT regardless of row count: counts/totals are
// scalars, at most THREE samples are inlined, and the full per-row detail is
// referenced via get_operation_result_page (execute) or the plan_handle
// (dry_run). Blockers are never hidden. Untrusted free-form text
// (counterparty) is OCR-sandbox-wrapped here, at the output layer.

/**
 * Safe, scalar-only per-row details for the operation-result store. The full
 * free-form fields (counterparty/description) are intentionally omitted — the
 * store forbids/does not sandbox them; the compact samples carry the wrapped
 * counterparty instead.
 */
function buildCamtResultDetailItems(data: CamtImportRenderData): PublicOperationResultDetail[] {
  const partitions = data.executionReport?.command_partitions;
  if (partitions === undefined) {
    return data.results.map((row, index) => createPublicOperationResultDetail({
      i: index,
      status: row.status,
      date: row.date,
      amount: row.amount,
      currency: row.currency,
      ...(typeof row.api_id === "number" ? { id: row.api_id } : {}),
    }));
  }
  // N3: one item per command of the plan, in plan order: created, failed,
  // indeterminate or not attempted (results hold the created ones in order).
  const completed = new Set(partitions.completed.map(item => item.command_id));
  const unwritten = new Map((data.unwritten ?? []).map(row => [row.command_id, row]));
  let createdIndex = 0;
  return data.projection.descriptors.flatMap((descriptor, index) => {
    const commandId = camtPlanCommandId(index);
    const common = { item_id: commandId, i: index, date: descriptor.entry.date, amount: descriptor.entry.amount, currency: descriptor.entry.currency };
    if (completed.has(commandId)) {
      const row = data.results[createdIndex++];
      return [createPublicOperationResultDetail({ ...common, status: "created", ...(typeof row?.api_id === "number" ? { id: row.api_id } : {}) })];
    }
    const missing = unwritten.get(commandId);
    return missing === undefined ? [] : [createPublicOperationResultDetail({ ...common, status: missing.status, code: missing.code })];
  });
}

/**
 * Execute-only: mint an operation-result handle bound to the just-consumed CAMT
 * plan so the compact response can reference get_operation_result_page for the
 * full per-row detail. Fail-safe — the import already mutated, so a store
 * failure degrades to a compact response without the handle.
 */
export function issueCamtResultHandle(
  store: Pick<OperationResultStore, "issue">,
  execution: CamtImportExecution,
  planHandle: string | undefined,
): string | undefined {
  if (typeof planHandle !== "string" || planHandle.length === 0) return undefined;
  try {
    const stopCategory = (execution.executionReport?.stop_reason as { category?: unknown } | undefined)?.category;
    const status: OperationResultStatus = execution.errorCount === 0
      ? "completed"
      : stopCategory === "mutation_indeterminate" ? "indeterminate" : "partial";
    return store.issue({
      operation: CAMT_PLAN_DOMAIN,
      status,
      items: buildCamtResultDetailItems(execution),
      plan_handle: planHandle,
    });
  } catch {
    return undefined;
  }
}

/** The number of result-detail items an execute stores (one per command, N3). */
function detailItemCount(data: CamtImportRenderData): number {
  return data.executionReport?.command_partitions === undefined ? data.results.length : data.results.length + (data.unwritten?.length ?? 0);
}

/**
 * Characters of held-row listing a zero-write compact preview inlines across all
 * hold codes: about half the batch summary target (16 KB), so the count and
 * reason of every code stay visible; the rest is reached with narrower dates.
 */
const ZERO_WRITE_HELD_LIST_CHARS = 8_000;

/** " (transaction 1, 2; journal 3)": the booked rows a held row was compared against. */
function heldRowComparedClause(row: CamtSkippedRow): string {
  const parts = [
    ...(row.duplicate_transaction_ids.length > 0 ? [`transaction ${row.duplicate_transaction_ids.join(", ")}`] : []),
    ...((row.journal_ids?.length ?? 0) > 0 ? [`journal ${row.journal_ids!.join(", ")}`] : []),
  ];
  return parts.length > 0 ? ` (${parts.join("; ")})` : "";
}

interface CamtCompactInput {
  readonly mode: "DRY_RUN" | "EXECUTED";
  readonly data: CamtImportRenderData;
  /** Execute only: an operation-result handle bound to the consumed CAMT plan. */
  readonly operationHandle?: string;
}

export function renderCamtImportCompact(input: CamtCompactInput): CamtImportCompactPayload {
  const { mode, data } = input;
  const dryRun = mode === "DRY_RUN";
  // A dry run with no rows to create has nothing to approve and issues no plan.
  const zeroWrite = dryRun && data.createdCount === 0;
  const meta = data.projection.statementMetadata;

  const possibleDuplicateCount = data.possibleDuplicates.length;
  // Journal reviews are not duplicates: nothing is created and each needs its
  // own follow-up; automatic native-import matches name the stored row.
  const journalReviews = data.projection.skipped.filter(isCamtJournalReviewRow);
  const partialLegacy = data.projection.skipped.filter(row => row.skip_code === undefined && row.review_code === undefined && row.review_note !== undefined);
  const nativeMatches = data.projection.skipped.filter(row => row.skip_code === "camt_native_import_match");
  const acknowledgedTransferLegs = data.projection.skipped.filter(row => row.skip_code === CAMT_TRANSFER_LEG_ACKNOWLEDGED);
  // Neither created nor skipped as duplicates: each needs a human look.
  const heldRows = data.projection.skipped.filter(row => row.skip_code !== undefined && CAMT_HOLD_SKIP_CODES.includes(row.skip_code));
  const allocationReviews = data.projection.skipped.filter(row => row.allocation_unverified);
  // These filters retain the same row objects. A row can have multiple warnings.
  const heldCount = new Set([...journalReviews, ...partialLegacy, ...heldRows, ...allocationReviews]).size;
  const truncatedCount = data.results.filter(row => row.description_truncated !== undefined).length;
  const ibanOmittedCount = data.results.filter(row => row.counterparty_iban_omitted === true).length;
  const counts = {
    total_statement_entries: data.projection.totalStatementEntries,
    eligible_entries: data.projection.eligibleEntries,
    filtered_out: data.projection.filteredOut,
    [dryRun ? "would_create" : "created"]: data.createdCount,
    skipped: data.projection.skipped.length,
    possible_duplicates: possibleDuplicateCount,
    journal_reviews: journalReviews.length,
    auto_matched: nativeMatches.length,
    held_for_review: heldCount,
    errors: data.errorCount,
    ...(!dryRun && (data.unwritten?.length ?? 0) > 0 ? (() => {
      const incomplete = camtIncompleteCounts(data.unwritten!);
      return { failed: incomplete.failed, indeterminate: incomplete.indeterminate, not_attempted: incomplete.not_attempted };
    })() : {}),
    ...(acknowledgedReviewCount(data.projection) > 0 ? { acknowledged_reviews: acknowledgedReviewCount(data.projection) } : {}),
    ...(acknowledgedTransferLegs.length > 0 ? { acknowledged_transfer_legs: acknowledgedTransferLegs.length } : {}),
    ...(interAccountTransferCount(data.projection) > 0 ? { inter_account_transfers: interAccountTransferCount(data.projection) } : {}),
  };
  const totals = camtStatementTotals(data.projection.parsed.entries);

  // Rows skipped quietly as booked by another source's confirmed row are named
  // whenever the closing balance was not verified, so a difference can be traced.
  const quietRows = data.projection.skipped.filter(row => isQuietSkipNeedingReview(row, data.statementBalanceCheck));
  const quietClause = quietRows.length === 0 ? "" :
    ` Rows not created because a confirmed transaction of the same day, amount and counterparty may book them (check these first): ${quietRows.slice(0, 3)
      .map(row => `${row.date} ${row.amount.toFixed(2)} (transaction ${row.duplicate_transaction_ids.join(", ")})`).join("; ")}${quietRows.length > 3 ? `; +${quietRows.length - 3} more` : ""}.`;
  const balanceWarnings = data.statementBalanceCheck?.check?.warnings ?? [];
  const warnings: CompactWarning[] = balanceWarnings.map((message, index) =>
    ({ code: "closing_balance", message: index === balanceWarnings.length - 1 ? message + quietClause : message }));
  if (balanceWarnings.length === 0 && quietRows.length > 0) {
    warnings.push({ code: "camt_quiet_cross_source_rows", message: quietClause.trim() });
  }
  if (meta.incomplete_day) {
    warnings.push({ code: "camt_incomplete_day", message: meta.incomplete_day.message });
  } else if (data.statementBalanceCheck?.comparisonUnavailable) {
    const { check, notes } = data.statementBalanceCheck;
    warnings.push({ code: "closing_balance_unverified", message: [...(check?.notes ?? []), ...notes].join(" ") });
  } else if (data.statementBalanceCheck?.observedClosing) {
    const { observedClosing, notes } = data.statementBalanceCheck;
    warnings.push({ code: "closing_balance_fx_skipped", message:
      `Statement close ${observedClosing.statement_closing_balance} ${observedClosing.statement_currency} on ${observedClosing.balance_date}. ` +
      notes.join(" ") });
  }
  const pageHint = (section: "commands" | "exclusions"): string => dryRun && data.planHandle !== undefined
    ? `page them with get_execution_plan_page { plan_handle: "${data.planHandle}", section: "${section}", detail: "full" }.`
    : zeroWrite
      ? "nothing will be written; to see them all, re-run process_bank_input mode='prepare' with a narrower date_from/date_to, or use process_camt053 on the standard/full profile."
      : `re-run the preview and page its plan ${section} with get_execution_plan_page.`;
  const moreHint = pageHint("exclusions");
  const blankDraftReviews = data.possibleDuplicates.filter(row =>
    row.existing_transactions.some(match => match.match_reasons.includes(BLANK_PROJECT_MATCH)));
  if (blankDraftReviews.length) {
    warnings.push({ code: BLANK_PROJECT_MATCH, message:
      `${blankDraftReviews.length} possible duplicate(s) match blank drafts by date and amount. Compare the number of charges with the statement before approval. Do not patch or delete a draft on this evidence alone.` });
  }
  warnings.push(...cappedWarnings("camt_allocation_unverified", allocationReviews.map(row => ({
    code: "camt_allocation_unverified",
    message: `${row.date} ${row.amount} — ${row.reason}`,
  })), moreHint));
  // Older saved results carried a warning on the created row. New unsplit
  // batches are exclusions instead (see holdWarning below).
  warnings.push(...cappedWarnings("camt_unsplit_entry", data.results.filter(result => result.review_note !== undefined).map(row => ({
    code: "camt_unsplit_entry",
    message: row.review_note!,
  })), pageHint("commands")));
  // One cap across all journal-review codes; each warning keeps its own code.
  warnings.push(...cappedWarnings("camt_journal_review", journalReviews.map(row => ({
    code: row.review_code!,
    message: row.review_note ?? row.reason,
  })), moreHint));
  warnings.push(...cappedWarnings("camt_partial_legacy_import", partialLegacy.map(row => ({
    code: "camt_partial_legacy_import",
    message: row.review_note!,
  })), moreHint));
  warnings.push(...cappedWarnings("camt_native_import_match", nativeMatches.map(row => {
    const transactionId = row.duplicate_transaction_ids[0];
    const journalId = row.journal_ids?.[0];
    return {
      ...(transactionId !== undefined ? { item_id: String(transactionId) } : {}),
      code: "camt_native_import_match",
      message: `The ${row.amount} row on ${row.date} was not created: automatic match (camt_native_import_match) to transaction ${transactionId} `
        + `that e-arveldaja's own bank import created (journal ${journalId}). A different movement does not make transaction ${transactionId} wrong: `
        + "keep it if it books another real movement and book this row separately; "
        + `correct or delete transaction ${transactionId} only once it is shown to be erroneous or a duplicate, then re-run the preview.`,
    };
  }), moreHint));

  warnings.push(...cappedWarnings(CAMT_TRANSFER_LEG_ACKNOWLEDGED, acknowledgedTransferLegs.map(row => ({
    code: CAMT_TRANSFER_LEG_ACKNOWLEDGED,
    message: `The ${row.amount} row on ${row.date} was not created: the owner acknowledged that journal ${row.journal_ids?.[0]} already books this transfer (acknowledged_transfer_legs).`,
  })), moreHint));
  warnings.push(...cappedWarnings("camt_transfer_leg_acknowledgement_unused", (data.projection.unusedTransferLegAcknowledgements ?? []).map(ack => ({
    code: "camt_transfer_leg_acknowledgement_unused",
    message: `acknowledged_transfer_legs entry for journal ${ack.journal_id} (movement_identity ${ack.movement_identity}) was not applied: no entry of this statement is held for that movement and journal.`,
  })), moreHint));
  let heldListChars = ZERO_WRITE_HELD_LIST_CHARS;
  for (const code of CAMT_HOLD_SKIP_CODES) {
    if (code === CAMT_CLIENT_CODE_AMBIGUOUS) {
      warnings.push(...cappedWarnings(code, heldRows.filter(row => row.skip_code === code).map(row => ({
        code,
        message: `${row.date} ${row.amount} held. Registry code ${wrapUntrustedOcr(row.registry_code) ?? "unknown"}, candidate client IDs: ${row.candidate_client_ids?.join(", ") || "unavailable"}. ${row.reason}`,
      })), moreHint));
      continue;
    }
    const rows = heldRows.filter(row => row.skip_code === code);
    if (rows.length === 0) continue;
    // The gate's reason carries the measured balance difference: show it once.
    const detail = code === CROSS_SOURCE_BALANCE_GATE ? ` ${rows[0]!.reason}` : "";
    // A zero-write preview issues no plan to page, so the held rows of every
    // hold code are named here, with the booked rows they were compared
    // against, up to one listing budget shared by all codes: one warning per
    // code keeps its count and reason when the summary budget prunes warnings.
    const texts = rows.map(row => `${row.date} ${row.direction === "DBIT" ? "-" : ""}${row.amount.toFixed(2)}${row.counterparty ? ` ${wrapUntrustedOcr(row.counterparty)}` : ""}${zeroWrite ? heldRowComparedClause(row) : ""}`);
    let shownCount = Math.min(3, texts.length);
    if (zeroWrite) {
      shownCount = 0;
      while (shownCount < texts.length && texts[shownCount]!.length + 2 <= heldListChars) {
        heldListChars -= texts[shownCount]!.length + 2;
        shownCount += 1;
      }
    }
    const notListed = rows.length - shownCount;
    const listed = !zeroWrite && !CAMT_HELD_NEW_ROW_CODES.includes(code)
      ? ""
      : shownCount === 0
        ? ` ${notListed} row(s) not listed (response size); ${moreHint}`
        : ` Rows: ${texts.slice(0, shownCount).join("; ")}${notListed > 0 ? `; ${zeroWrite ? `${notListed} more not listed; ` : ""}${moreHint}` : "."}`;
    warnings.push({ code, message: `${rows.length} ${camtHoldWarningText(code)}${detail}${listed}` });
  }
  if (data.inlineSource === true && ((dryRun && data.planHandle !== undefined) || (!dryRun && (data.unwritten?.length ?? 0) > 0))) {
    // First, so a warning budget never drops it.
    warnings.unshift({ code: "camt_inline_source", message: dryRun
      ? "The statement was passed inline and is not repeated here: on the first execute call pass the same unchanged inline file_path you sent to this preview, with the plan_handle " +
        `(${CAMT_INLINE_OMISSION_EFFECT}). Never echo the statement in a reply.`
      : "The statement was passed inline: pass the same unchanged inline file_path with the fresh preview. Never echo the statement in a reply." });
  }
  if (truncatedCount > 0) {
    warnings.push({
      code: "camt_description_truncated",
      message: `${truncatedCount} row(s) store a shortened description. Next: nothing to do; the full text is in the bank statement and the row is still recognised on re-import.`,
    });
  }
  if (ibanOmittedCount > 0) {
    warnings.push({
      code: "camt_counterparty_iban_omitted",
      message: `${ibanOmittedCount} row(s) keep the full description but leave the counterparty IBAN out of the import marker. Next: nothing to do; the IBAN is only in the bank statement, and these rows are treated as external payments and never auto-paired as own transfers.`,
    });
  }

  // Errors (indeterminate / failed commands) surface as blockers — never hidden.
  const blockers: CompactReviewItem[] = [];
  if (!dryRun && data.errorCount > 0) {
    const stop = data.executionReport?.stop_reason as { command_id?: unknown; category?: unknown } | undefined;
    blockers.push({
      item_id: typeof stop?.command_id === "string" ? stop.command_id : "camt-import",
      code: typeof stop?.category === "string" ? stop.category : "import_incomplete",
      message: `${data.unwritten !== undefined && data.unwritten.length > 0 ? camtIncompleteClause(data.unwritten) : `${data.errorCount} CAMT command(s) incomplete`}.` +
        (data.unwritten ?? []).slice(0, 3).map(row => ` ${row.date} ${row.amount.toFixed(2)} ${CAMT_INCOMPLETE_STATUS_LABEL[row.status]}: ${row.reason}`).join("") +
        ((data.unwritten?.length ?? 0) > 3 ? ` +${data.unwritten!.length - 3} more in the result detail.` : "") +
        " Re-preview before retrying; a prior plan is not approval.",
      severity: "blocker",
    });
  }

  const samples = data.results.slice(0, 3).map((row, index) => ({
    i: index,
    status: row.status,
    date: row.date,
    amount: row.amount,
    currency: row.currency,
    // In words: a bare `type: "D"` reads as a ledger debit (money out), but D is money in.
    direction: row.type === "D" ? "money in" : "money out",
    // Display-only in the compact surface; identity/dedup operate on the raw
    // entry.bank_reference upstream, so wrapping here is safe. (The full
    // envelope keeps bank_reference raw, unchanged, for byte-compatibility.)
    ...(row.bank_reference !== undefined ? { bank_reference: wrapUntrustedOcr(row.bank_reference) } : {}),
    ...(row.counterparty !== undefined ? { counterparty: wrapUntrustedOcr(row.counterparty) } : {}),
  }));

  // A plan may also cover the writable subset of a statement with holds.
  const cleanFilePlan = dryRun && data.planHandle && !data.inlineSource && data.createdCount > 0 &&
    data.errorCount === 0 && heldCount === 0 && possibleDuplicateCount === 0 && warnings.length === 0;
  // A hint about a later booking, not about this import: it does not make the file less clean.
  const possibleClients = data.results.filter(row => row.possible_client !== undefined);
  if (possibleClients.length > 0) {
    warnings.push({
      code: "camt_possible_client",
      message: `${possibleClients.length} row(s) have no client: a client's name only contains the counterparty's name. If the owner confirms it is the same party: a payment matched to an invoice takes that invoice's client; otherwise set the client on the transaction in e-arveldaja. ` +
        possibleClients.slice(0, 3).map(row =>
          `${row.date} ${row.amount.toFixed(2)}: possible client ${row.possible_client!.id} ${wrapUntrustedOcr(row.possible_client!.name)}`).join("; ") +
        (possibleClients.length > 3 ? `; ${possibleClients.length - 3} more not listed.` : "."),
    });
  }
  const message = (zeroWrite
    ? `Nothing to approve: the CAMT dry run found no rows to write (${data.projection.skipped.length} skipped); no plan handle was issued.`
    : dryRun
    ? `CAMT dry run would create ${data.createdCount} bank transaction(s), skip ${data.projection.skipped.length}, flag ${possibleDuplicateCount} possible duplicate(s), and report ${data.errorCount} error(s).`
    : `CAMT import created ${data.createdCount} bank transaction(s), skipped ${data.projection.skipped.length}, flagged ${possibleDuplicateCount} possible duplicate(s), and reported ${data.errorCount} error(s).`) +
    provisionalDayClause(meta, dryRun) +
    (dryRun && !zeroWrite && possibleDuplicateCount > 0
      ? ` Approval creates the possible duplicates too. Before approval, compare the pairs${data.planHandle !== undefined ? " (get_execution_plan_page, section 'reviews')" : ""}; ` +
        "after execute, remove a proven duplicate with cleanup_camt_possible_duplicate once the owner approves."
      : "") +
    (heldCount ? ` ${heldCount} skipped ${heldCount === 1 ? "row needs" : "rows need"} review. Verify each match with the owner before treating it as booked.` : "") +
    (cleanFilePlan ? " After explicit approval, use mode='execute' with plan_handle, the same file_path or file_ref, statement_period or date_from/date_to, and options." : "");

  // Journal reviews are skipped rows: they do not block approving the rows a
  // preview creates.
  const status = compactImportStatus({
    dryRun,
    zeroWrite,
    reviews: heldCount > 0
      || data.statementBalanceCheck?.comparisonUnavailable === true,
    reviewsBlockApproval: false,
    failed: data.errorCount > 0,
  });

  // Statement identity: IBAN identifies the account (validated shape stays
  // raw; anything else is wrapped); statement_id identifies the statement and
  // is attacker-controllable XML text, so it is OCR-sandbox-wrapped. bank_name
  // is a display label, not identity, and is deliberately kept off the lean
  // compact surface (the full envelope still carries it wrapped).
  const wrappedStatementId = wrapUntrustedOcr(meta.statement_id);
  const scope = {
    account: wrapUnlessShape(meta.iban, IBAN_SHAPE, true),
    ...(wrappedStatementId !== undefined ? { statement_id: wrappedStatementId } : {}),
    ...(meta.period.from !== undefined || meta.period.to !== undefined
      ? { period: { ...(meta.period.from !== undefined ? { from: meta.period.from } : {}), ...(meta.period.to !== undefined ? { to: meta.period.to } : {}) } }
      : {}),
  } as OperationSummaryV1["scope"];

  const details = !dryRun && input.operationHandle !== undefined
    ? {
        available: detailItemCount(data) > samples.length,
        total_items: detailItemCount(data),
        returned_items: samples.length,
        tool: "get_operation_result_page",
        args: { operation_handle: input.operationHandle },
      }
    : undefined;

  const summary = createOperationSummary({
    status,
    message,
    counts,
    totals,
    scope,
    warnings,
    blockers,
    samples,
    ...(dryRun && data.planHandle !== undefined ? { plan_handle: data.planHandle } : {}),
    ...(details ? { details } : {}),
  }, {
    budget: "batch", measureEnvelope: "summary",
    warningHints: {
      camt_unsplit_entry: heldRows.some(row => row.skip_code === CAMT_UNSPLIT_ENTRY)
        ? pageHint("exclusions") : pageHint("commands"),
    },
  });

  return { summary } as CamtImportCompactPayload;
}

const IBAN_SHAPE = /^[A-Z]{2}\d{2}[A-Z0-9]{1,30}$/;
const BIC_SHAPE = /^[A-Z0-9]{8}([A-Z0-9]{3})?$/;

// iban and bank_bic are free text from the file. A value of the validated
// shape cannot carry prose, so it stays plain; anything else is wrapped.
function wrapUnlessShape(value: string, shape: RegExp, stripWhitespace: boolean): string;
function wrapUnlessShape(value: string | undefined, shape: RegExp, stripWhitespace: boolean): string | undefined;
function wrapUnlessShape(value: string | undefined, shape: RegExp, stripWhitespace: boolean): string | undefined {
  if (value === undefined) return undefined;
  return shape.test(stripWhitespace ? value.replace(/\s+/g, "") : value) ? value : wrapUntrustedOcr(value);
}

/**
 * The parse_camt053 output projection: statement metadata + entries with the
 * attacker-controllable free-form fields OCR-sandbox-wrapped at MCP output.
 */
export function renderCamtParsePayload(parsed: CamtParseResult): CamtParsePayload {
  return {
    // credit_total / debit_total were bare numbers: 400 was read as 4 € (GEAR
    // P12) and CRDT/DBIT got swapped with ledger debit/credit.
    summary: {
      entry_count: parsed.summary.entry_count,
      incoming_count: parsed.summary.credit_count,
      outgoing_count: parsed.summary.debit_count,
      duplicate_count: parsed.summary.duplicate_count,
      totals: camtStatementTotals(parsed.entries, "Whole statement (parsed only, nothing created)"),
    },
    // statement_id and bank_name originate from the uploaded XML and
    // are attacker-controllable at the same layer as the entries.
    statement_metadata: {
      ...parsed.statement_metadata,
      statement_id: wrapUntrustedOcr(parsed.statement_metadata.statement_id),
      bank_name: wrapUntrustedOcr(parsed.statement_metadata.bank_name),
      iban: wrapUnlessShape(parsed.statement_metadata.iban, IBAN_SHAPE, true),
      bank_bic: wrapUnlessShape(parsed.statement_metadata.bank_bic, BIC_SHAPE, false),
    },
    entries: parsed.entries.map(entry => ({
      ...entry,
      // CAMT free-form fields (RmtInf/Ustrd, Dbtr/Nm, Cdtr/Nm) carry
      // attacker-controllable bytes from a bank statement sent by
      // any counterparty. Treat them like OCR text at MCP output.
      // The reference fields belong to the same class: AcctSvcrRef / EndToEndId
      // and RmtInf/Strd/CdtrRefInf/Ref are written by the remitter, not the
      // bank, and only trimmed on the way in.
      counterparty_name: wrapUntrustedOcr(entry.counterparty_name),
      description: wrapUntrustedOcr(entry.description),
      bank_reference: wrapUntrustedOcr(entry.bank_reference),
      reference_number: wrapUntrustedOcr(entry.reference_number),
      end_to_end_id: wrapUntrustedOcr(entry.end_to_end_id),
      instruction_id: wrapUntrustedOcr(entry.instruction_id),
      counterparty_iban: wrapUntrustedOcr(entry.counterparty_iban),
      counterparty_reg_code: wrapUntrustedOcr(entry.counterparty_reg_code),
      // Internal dedup aliases (raw statement text): never rendered.
      legacy_identities: undefined,
      legacy_coverage: undefined,
      ...(entry.duplicate ? { duplicate: true } : { duplicate: undefined }),
      ...(entry.duplicate_transaction_ids.length > 0 ? { duplicate_transaction_ids: entry.duplicate_transaction_ids } : { duplicate_transaction_ids: undefined }),
    })),
  };
}
