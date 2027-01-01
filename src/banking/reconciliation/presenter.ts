import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { wrapUntrustedOcr } from "../../mcp-json.js";
import { PAYROLL_OTHER_MONTH_ROUTE_ET } from "../payroll-remainder-route.js";
import { buildBatchExecutionContract } from "../../batch-execution.js";
import { toolError } from "../../tool-error.js";
import type { OperationFailure } from "../../operation-outcome.js";
import type { PlanExecutionReport, PlanFailureDetail } from "../../plan-execution.js";
import type { BatchExecutionContract } from "../../batch-execution.js";
import {
  formatDuplicatePostingWarnings,
  type RenderedDuplicatePostingSuspect,
  renderDuplicatePostingSuspects,
} from "../../bank-posting-duplicate-guard.js";
import { directionTotals, roundMoney } from "../../money.js";
import { cappedWarnings, createOperationSummary, type OperationSummaryV1 } from "../../operation-summary.js";
import { currentToolProfile, isToolVisibleForProfile } from "../../tool-profile.js";
import type { CompactReviewItem, CompactWarning } from "../../operation-outcome.js";
import { createPublicOperationResultDetail, type PublicOperationResultDetail } from "../../operation-result-store.js";
import { stripUndefinedDeep } from "../../plan-canonicalization.js";
import {
  reconClientUpdateCommandId,
  reconInvoiceConfirmCommandId,
  reconItemOutcome,
  RECON_UPDATE_CLIENT_CATEGORY,
  RECON_CONFIRM_INVOICE_CATEGORY,
  type ReconciliationReviewCommand,
  type ReconExecutionStatus,
  type ReconItemOutcome,
  type ReconItemStatus,
} from "../../tools/bank-reconciliation-plan.js";
import type {
  AmbiguousPairResult,
  AmbiguousReflessRow,
  CrossCurrencyRow,
  DocumentReferenceCandidateRow,
  ExactConfirmLedgerChecks,
  ExactMatchProjection,
  InterAccountErrorRow,
  InterAccountMatchResult,
  OneSidedResult,
  PairResult,
  ReconciliationSuggestions,
  SkippedAlreadyHandledRow,
  SuggestMatchRow,
  ThirdPartyPayerReview,
} from "./types.js";
import type { ReconFailure } from "./executor.js";
import { PAYMENT_TEXT_NAMES_OTHER_INVOICE, PAYMENT_TEXT_NAMES_VOIDED_INVOICE } from "./document-reference.js";
import { SALARY_PAYMENT, SALE_CREDIT_NOTE, STATE_TREASURY_INVOICE_NUMBER, STATE_TREASURY_REVIEW } from "./duplicate-policy.js";
import { DIRECTION_TYPE_CONFLICT, INVOICE_DIRECTION_CONFLICT } from "../transaction-material-snapshot.js";

// --- Wire payload types ------------------------------------------------------
//
// The FULL envelopes as a consumer decodes them (toMcpJson drops undefined
// fields, so conditionally spread / possibly-undefined fields are optional).
// Tests parse tool payloads as these types (parseToolPayload<T>).

/** Non-mutating plan-gate failure envelope. */
export type ReconPlanErrorPayload = {
  error: string;
  category: string;
  retry: OperationFailure["retry"];
  mutation_occurred: false;
};

/** One suggest match row: untrusted free text sandbox-wrapped, suspects rendered. */
export type ReconSuggestMatch = Omit<SuggestMatchRow, "possible_duplicate_postings"> & {
  possible_duplicate_postings?: RenderedDuplicatePostingSuspect[];
};

export type ReconSuggestPayload = {
  total_unconfirmed: number;
  matched: number;
  unmatched: number;
  matches: ReconSuggestMatch[];
  /** Purchase invoices with an exact amount and a document reference on the row that did not become its best match; never auto-confirmed. */
  document_reference_candidates?: DocumentReferenceCandidateRow[];
  document_reference_note?: string;
  duplicate_scan_note?: string;
  /** Requested transaction_ids that are not pending (unconfirmed) bank transactions. */
  not_pending_transaction_ids?: number[];
};

/** A proposed / executed exact-match confirm row. */
export type ReconExactMatchConfirmRow = {
  transaction_id: number;
  amount: number;
  date?: string;
  match: {
    type: "sale_invoice" | "purchase_invoice";
    id: number;
    number: string;
    confidence: number;
    auto_confirm_rule?: "ref_number_exact" | "document_reference_exact" | "payment_text_invoice_number" | "state_treasury_invoice_number" | "foreign_amount_exact";
    /** document_reference_exact: the invoice or order number the payment text names (sandbox-wrapped). */
    matched_document_reference?: string;
  };
  /** State treasury payment: the client change this confirm makes. */
  client_reassignment?: RenderedClientReassignment;
  /** The confirm's rows when the payment settles a foreign-currency invoice in full. */
  fx_difference?: RenderedFxDifference;
  status: "would_confirm" | ReconItemStatus;
  /** Executed, not confirmed: the failing step's code, or the code the run stopped on. */
  failure_code?: string;
  /** Executed, failed or indeterminate: the failing step's sanitized cause (HTTP status, error code, wrapped upstream message). */
  failure_detail?: PlanFailureDetail;
  possible_duplicate_postings?: RenderedDuplicatePostingSuspect[];
};

/** The bank counterparty (its client, null when the row has none) and the invoice's client the row is moved to. */
export type RenderedClientReassignment = {
  from_clients_id: number | null;
  /** Counterparty on the bank row, kept as it is (sandbox-wrapped). */
  payer_name?: string;
  to_clients_id: number;
  /** The invoice's client (sandbox-wrapped). */
  invoice_client_name?: string;
};

function renderClientReassignment(change: NonNullable<ExactMatchProjection["confirms"][number]["clientReassignment"]>): RenderedClientReassignment {
  return {
    from_clients_id: change.from,
    ...(change.payerName ? { payer_name: wrapUntrustedOcr(change.payerName) } : {}),
    to_clients_id: change.to,
    ...(change.invoiceClientName ? { invoice_client_name: wrapUntrustedOcr(change.invoiceClientName) } : {}),
  };
}

/** Executed only: one exact-match confirm's outcome (client update, then the confirm). */
function exactConfirmOutcome(report: PlanExecutionReport, transactionId: number): ReconItemOutcome {
  return reconItemOutcome(report, transactionId, [reconClientUpdateCommandId(transactionId), reconInvoiceConfirmCommandId(transactionId)]);
}

/** Executed only: "completed" only when every command ran and `errorCount` (the errors that count) is 0. */
function reconExecutionStatus(report: PlanExecutionReport | undefined, errorCount: number): ReconExecutionStatus {
  return report?.status === "completed" && errorCount === 0 ? "completed" : "partial";
}

/** The invoice row (EUR base) and the exchange-difference row of one confirm. */
export type RenderedFxDifference = {
  invoice_amount: number;
  fx_accounts_id: number;
  fx_amount: number;
  kind: "exchange_loss" | "exchange_gain";
  /** Signed `accounts` row amount sent with the confirm. */
  fx_distribution_amount: number;
  foreign_amount: number;
  foreign_currency: string;
  /** The FX row includes the Wise card fee (not separated on the Wise draft). */
  note: "exchange difference incl. Wise fee";
};

function renderFxDifference(fx: NonNullable<ExactMatchProjection["confirms"][number]["fxDifference"]>): RenderedFxDifference {
  return {
    invoice_amount: fx.invoiceAmount,
    fx_accounts_id: fx.accountsId,
    fx_amount: fx.amount,
    kind: fx.direction === "loss" ? "exchange_loss" : "exchange_gain",
    fx_distribution_amount: fx.distributionAmount,
    foreign_amount: fx.foreignAmount,
    foreign_currency: fx.foreignCurrency,
    note: "exchange difference incl. Wise fee",
  };
}

function fxDifferenceMessage(descriptor: ExactMatchProjection["confirms"][number], dryRun: boolean): string {
  const fx = descriptor.fxDifference!;
  return `Transaction ${descriptor.transactionId} (${descriptor.amount.toFixed(2)} ${descriptor.currency}, ${fx.foreignAmount.toFixed(2)} ${fx.foreignCurrency}) `
    + `${dryRun ? "would settle" : "settles"} ${descriptor.invoiceType} #${descriptor.invoiceId} in full: invoice row ${fx.invoiceAmount.toFixed(2)} EUR `
    + `(the invoice's own EUR base; its rate is not changed) plus an exchange ${fx.direction} of ${fx.amount.toFixed(2)} EUR (exchange difference incl. Wise fee) on account ${fx.accountsId}.`;
}

/** A row partitioned out of the confirm set by block_on_duplicate. */
export type ReconExactMatchBlockedRow = {
  transaction_id: number;
  status: "blocked_duplicate_suspect";
  reason: string;
  conflicting_journal_ids: number[];
  possible_duplicate_postings: RenderedDuplicatePostingSuspect[];
};

export type ReconExactMatchResultRow = ReconExactMatchConfirmRow | ReconExactMatchBlockedRow;

export type ReconExactMatchError = {
  transaction_id?: number;
  reason: string;
  /** A planned confirm that did not complete: its outcome and the failing (or stopping) step's code. */
  execution_status?: Exclude<ReconItemStatus, "confirmed">;
  failure_code?: string;
  /** The failing step's sanitized cause (HTTP status, error code, wrapped upstream message). */
  failure_detail?: PlanFailureDetail;
  journal_id?: number;
  mutation_occurred?: boolean;
  automatic_retry_forbidden?: boolean;
  accounting_status?: string;
};

/** A `salary_payment` skip: kept as a draft for the payroll routes its reason names. */
export type ReconSalaryPaymentRow = {
  transaction_id?: number;
  reason: string;
  owner_sentence_et: string;
};

const SALARY_PAYMENT_OWNER_SENTENCE_ET = "See on palgamakse: jäta pangarida kinnitamata ja ära seo seda arvega. Seo makse e-arveldajas palgaarvestusega " +
  "(Personal → Väljamaksete arvestus, ava arvestus; seotud makse on plokis „Tasumised”) või, kui palk läks muud teed (nt Wise'i kaudu omanikule), " +
  "kinnita rida kontole 1360 (aruandev isik), vajuta arvestusel „Tühista väljamakse kanded”, märgi „Märgi makstuks” koos maksva konto ja kuupäevaga ning kinnita uuesti. " +
  PAYROLL_OTHER_MONTH_ROUTE_ET;

function isSalaryPaymentSkip(row: { reason: string }): boolean {
  return row.reason.startsWith(`${SALARY_PAYMENT}:`);
}

export type ReconExactMatchSummary = {
  total_unconfirmed: number;
  auto_confirmed: number;
  skipped: number;
  third_party_payer_reviews: number;
  /** Includes every planned confirm that failed, has an unknown outcome or was not attempted. */
  error_count: number;
  /** Executed only. */
  status?: ReconExecutionStatus;
};

export type ReconExactMatchPayload = {
  mode: "DRY_RUN" | "EXECUTED";
  /** Executed only: "partial" whenever a planned confirm did not complete or a post-confirm ledger check failed. */
  status?: ReconExecutionStatus;
  summary: ReconExactMatchSummary;
  total_unconfirmed: number;
  auto_confirmed: number;
  skipped: number;
  results: ReconExactMatchResultRow[];
  errors: ReconExactMatchError[];
  /** Rows with explicit salary evidence: not errors, booked through the payroll calculation (item 5, live 2026-12-19). */
  salary_payment_rows: ReconSalaryPaymentRow[];
  third_party_payer_reviews: ThirdPartyPayerReview[];
  ledger_checks?: ExactConfirmLedgerChecks;
  accounting_status?: "needs_review" | "unverified";
  mutation_occurred?: true;
  automatic_retry_forbidden?: true;
  execution: BatchExecutionContract<ReconExactMatchResultRow, ReconSalaryPaymentRow, ReconExactMatchError, ThirdPartyPayerReview>;
  warnings?: string[];
  duplicate_scan_note?: string;
  plan_handle?: string;
};

/** A matched transfer pair with its descriptions sandbox-wrapped. */
export type ReconInterAccountPair = Omit<PairResult, "description_out" | "description_in"> & {
  description_out?: string;
  description_in?: string;
};

/** A one-sided transfer with its free text sandbox-wrapped. */
export type ReconInterAccountOneSided = Omit<OneSidedResult, "description" | "counterparty_name"> & {
  description?: string;
  counterparty_name?: string;
};

export type ReconInterAccountSummary = {
  total_unconfirmed: number;
  matched_pairs: number;
  matched_one_sided: number;
  skipped_ambiguous: number;
  skipped_already_handled: number;
  needs_review_ambiguous_refless: number;
  needs_review_cross_currency: number;
  /** Includes every planned transfer or mirror delete that failed, has an unknown outcome or was not attempted. */
  error_count: number;
  /** Executed only. */
  status?: ReconExecutionStatus;
  /** Dry run only: proposed mirror rows this plan deletes (delete_proposed_mirrors). */
  mirror_deletions_planned?: number;
};

export type ReconInterAccountPayload = {
  mode: "DRY_RUN" | "EXECUTED";
  /** Executed only: "partial" whenever any planned item did not complete or an error is listed. */
  status?: ReconExecutionStatus;
  summary: ReconInterAccountSummary;
  company_name?: string | null;
  total_unconfirmed: number;
  matched_pairs: number;
  matched_one_sided: number;
  skipped_ambiguous: number;
  skipped_already_handled: number;
  needs_review_ambiguous_refless: number;
  needs_review_cross_currency: number;
  own_bank_accounts: Array<{ accounts_dimensions_id: number; iban: string; title?: string }>;
  pairs: ReconInterAccountPair[];
  ambiguous_pairs: AmbiguousPairResult[];
  one_sided: ReconInterAccountOneSided[];
  already_handled: SkippedAlreadyHandledRow[];
  ambiguous_refless: AmbiguousReflessRow[];
  cross_currency_review: CrossCurrencyRow[];
  errors: InterAccountErrorRow[];
  execution: BatchExecutionContract<
    ReconInterAccountPair | ReconInterAccountOneSided,
    AmbiguousPairResult | SkippedAlreadyHandledRow | AmbiguousReflessRow | CrossCurrencyRow,
    InterAccountErrorRow
  >;
  warnings?: string[];
  plan_handle?: string;
};

/** The compact (guided-profile) envelope of every reconciliation mode. */
export type ReconCompactPayload = { summary: OperationSummaryV1 };

// ---------------------------------------------------------------------------
// OUTPUT layer. The only reconciliation module that shapes MCP envelopes and
// applies the OCR/untrusted-text sandbox (wrapUntrustedOcr). The pure modules
// never sandbox. standard/full keep the byte-identical FULL envelopes; the
// COMPACT presenter (Phase B) serves guided/guided-sales.
// ---------------------------------------------------------------------------

// --- Failure envelopes -------------------------------------------------------

// `retry` is carried, not guessed: every reconciliation failure that reaches
// this envelope is a plan-gate rejection (handle required / store error /
// drift), and the operations layer already types them `retry: "never"` — a
// caller must re-preview, never repeat the same call. Dropping the field left
// the consumer unable to tell "do not retry" from "unknown".
export function reconPlanErrorPayload(
  category: string,
  message: string,
): ReconPlanErrorPayload {
  return { error: message, category, retry: "never", mutation_occurred: false };
}

export function reconPlanError(category: string, message: string): CallToolResult {
  return toolError(reconPlanErrorPayload(category, message));
}

/** Map a structured executor failure to the exact non-mutating MCP envelope it
 * produced before the refactor. Byte-identical to the inline handler returns. */
export function renderReconFailure(failure: ReconFailure): CallToolResult {
  return reconPlanError(failure.category, failure.message);
}

// --- Suspect wrapping + plan review commands ---------------------------------


export function exactMatchReviewCommands(projection: ExactMatchProjection): ReconciliationReviewCommand[] {
  const commands: ReconciliationReviewCommand[] = [];
  for (const descriptor of projection.confirms) {
    if (descriptor.needsClientUpdate) {
      commands.push({
        id: reconClientUpdateCommandId(descriptor.transactionId),
        category: RECON_UPDATE_CLIENT_CATEGORY,
        reviewProjection: stripUndefinedDeep({
          transaction_id: descriptor.transactionId,
          set_clients_id: descriptor.invoiceClientsId,
          from_invoice: descriptor.invoiceId,
        }),
      });
    }
    commands.push({
      id: reconInvoiceConfirmCommandId(descriptor.transactionId),
      category: RECON_CONFIRM_INVOICE_CATEGORY,
      reviewProjection: stripUndefinedDeep({
        transaction_id: descriptor.transactionId,
        invoice_type: descriptor.invoiceType,
        invoice_id: descriptor.invoiceId,
        invoice_number: descriptor.invoiceNumber,
        amount: descriptor.amount,
        currency: descriptor.currency,
        date: descriptor.date,
        accounts_id: descriptor.transactionMaterial?.accounts_id,
        accounts_dimensions_id: descriptor.accountsDimensionsId,
        payer_name: descriptor.transactionMaterial?.bank_account_name,
        bank_account_no: descriptor.transactionMaterial?.bank_account_no,
        ref_number: descriptor.transactionMaterial?.ref_number,
        bank_ref_number: descriptor.transactionMaterial?.bank_ref_number,
        confidence: descriptor.confidence,
        ...(descriptor.autoConfirmRule !== undefined ? { auto_confirm_rule: descriptor.autoConfirmRule } : {}),
        ...(descriptor.matchedDocumentReference !== undefined ? { matched_document_reference: wrapUntrustedOcr(descriptor.matchedDocumentReference) } : {}),
        ...(descriptor.clientReassignment !== undefined ? { client_reassignment: renderClientReassignment(descriptor.clientReassignment) } : {}),
        ...(descriptor.fxDifference !== undefined ? { fx_difference: renderFxDifference(descriptor.fxDifference) } : {}),
        ...(descriptor.possibleDuplicatePostings && descriptor.possibleDuplicatePostings.length > 0
          ? { possible_duplicate_postings: renderDuplicatePostingSuspects(descriptor.possibleDuplicatePostings) }
          : {}),
      }),
    });
  }
  return commands;
}

/** Third-party-payer review rows for MCP output. Only `invoice_number` is
 * untrusted free text; ids, amounts, reason and next_action are ours. */
export function renderThirdPartyPayerReviews(
  reviews: readonly ThirdPartyPayerReview[],
): ThirdPartyPayerReview[] {
  return reviews.map(row => ({
    ...row,
    invoice_number: wrapUntrustedOcr(row.invoice_number) ?? "",
  }));
}

// --- Suggest FULL envelope ---------------------------------------------------

// Wrap every untrusted free-text field on a RAW suggest match row at MCP output.
// Reassigning existing keys preserves their position, so the decoded structure is
// identical to the pre-relocation executor-side wrapping (each field wrapped once).
function wrapSuggestMatch(match: SuggestMatchRow): ReconSuggestMatch {
  const out: ReconSuggestMatch = { ...match };
  if ("description" in match) out.description = wrapUntrustedOcr(match.description as string | undefined);
  if ("bank_account_name" in match) out.bank_account_name = wrapUntrustedOcr(match.bank_account_name as string | undefined);
  if ("ref_number" in match) out.ref_number = wrapUntrustedOcr(match.ref_number as string | undefined);
  const bestMatch = match.best_match;
  if (bestMatch !== null && typeof bestMatch === "object") {
    const b = bestMatch;
    out.best_match = {
      ...b,
      number: wrapUntrustedOcr(b.number as string | undefined) ?? "",
      client_name: wrapUntrustedOcr(b.client_name as string | undefined) ?? "",
      ref_number: wrapUntrustedOcr(b.ref_number as string | undefined),
    };
  }
  if (Array.isArray(match.possible_duplicate_postings)) {
    out.possible_duplicate_postings = renderDuplicatePostingSuspects(match.possible_duplicate_postings);
  }
  return out;
}

const DOCUMENT_REFERENCE_NOTE =
  "These purchase invoices match a transaction's exact amount and a document reference (invoice number or order / cart number) "
  + "in its description, but another invoice ranked higher for that transaction. Suggestion scores only rank candidates and never "
  + "confirm a payment; the auto-confirm dry run admits a document reference only through its guarded document_reference_exact rule "
  + "(exactly one named invoice, no competing evidence), so these rows stay out of it too. Check each one and confirm the transaction "
  + "against that invoice only when it is that invoice's payment.";

// Wrap every untrusted free-text field on a RAW document-reference row.
function wrapDocumentReferenceCandidate(row: DocumentReferenceCandidateRow): DocumentReferenceCandidateRow {
  return {
    ...row,
    ...(row.description !== undefined ? { description: wrapUntrustedOcr(row.description) } : {}),
    ...(row.bank_account_name !== undefined ? { bank_account_name: wrapUntrustedOcr(row.bank_account_name) } : {}),
    invoice: {
      ...row.invoice,
      number: wrapUntrustedOcr(row.invoice.number) ?? "",
      client_name: wrapUntrustedOcr(row.invoice.client_name) ?? "",
    },
    matched_reference: wrapUntrustedOcr(row.matched_reference) ?? "",
  };
}

export function renderSuggestPayload(data: ReconciliationSuggestions): ReconSuggestPayload {
  const documentReferenceCandidates = data.documentReferenceCandidates ?? [];
  return {
    total_unconfirmed: data.totalUnconfirmed,
    matched: data.matched,
    unmatched: data.unmatched,
    matches: data.matches.map(wrapSuggestMatch),
    ...(documentReferenceCandidates.length > 0
      ? {
          document_reference_candidates: documentReferenceCandidates.map(wrapDocumentReferenceCandidate),
          document_reference_note: DOCUMENT_REFERENCE_NOTE,
        }
      : {}),
    ...(data.duplicateScanNote !== undefined ? { duplicate_scan_note: data.duplicateScanNote } : {}),
    ...(data.notPendingTransactionIds !== undefined ? { not_pending_transaction_ids: data.notPendingTransactionIds } : {}),
  };
}

// The POSSIBLE-duplicate warning lines are built HERE (the sole sandbox site)
// from the executor's RAW scan inputs, wrapping the untrusted journal title.
const wrapReconTitle = (title: string): string => wrapUntrustedOcr(title) ?? "";
function reconDuplicateWarnings(projection: ExactMatchProjection, omitBlocked = false): string[] {
  return (projection.duplicateWarningInputs ?? [])
    // With block_on_duplicate an available scan with suspects blocked the row
    // (it has a blocked_duplicate_suspect warning instead).
    .filter(({ scan }) => !(omitBlocked && scan.scan_available && scan.suspects.length > 0))
    .flatMap(({ scan, candidate }) => formatDuplicatePostingWarnings(scan, candidate, wrapReconTitle));
}

// --- Exact-match FULL envelope (byte-identical to the pre-refactor tool) ------

export function renderExactMatchPayload(input: {
  mode: "DRY_RUN" | "EXECUTED";
  projection: ExactMatchProjection;
  planHandle?: string;
  executionReport?: PlanExecutionReport;
  ledgerChecks?: ExactConfirmLedgerChecks;
}): ReconExactMatchPayload {
  const { projection, mode } = input;
  const dryRun = mode === "DRY_RUN";

  const outcomes = new Map(input.executionReport && !dryRun
    ? projection.confirms.map(descriptor => [descriptor.transactionId, exactConfirmOutcome(input.executionReport!, descriptor.transactionId)] as const)
    : []);
  const results: ReconExactMatchResultRow[] = projection.confirms.map<ReconExactMatchResultRow>(descriptor => {
    const outcome = outcomes.get(descriptor.transactionId);
    return {
      transaction_id: descriptor.transactionId,
      amount: descriptor.amount,
      date: descriptor.date,
      match: {
        type: descriptor.invoiceType, id: descriptor.invoiceId, number: wrapUntrustedOcr(descriptor.invoiceNumber) ?? "", confidence: descriptor.confidence,
        ...(descriptor.autoConfirmRule !== undefined ? { auto_confirm_rule: descriptor.autoConfirmRule } : {}),
        ...(descriptor.matchedDocumentReference !== undefined ? { matched_document_reference: wrapUntrustedOcr(descriptor.matchedDocumentReference) ?? "" } : {}),
      },
      ...(descriptor.clientReassignment !== undefined ? { client_reassignment: renderClientReassignment(descriptor.clientReassignment) } : {}),
      ...(descriptor.fxDifference !== undefined ? { fx_difference: renderFxDifference(descriptor.fxDifference) } : {}),
      status: dryRun ? "would_confirm" : outcome?.status ?? "not_attempted",
      ...(outcome?.code !== undefined && outcome.status !== "confirmed" ? { failure_code: outcome.code } : {}),
      ...(outcome?.failure_detail !== undefined ? { failure_detail: outcome.failure_detail } : {}),
      ...(descriptor.possibleDuplicatePostings && descriptor.possibleDuplicatePostings.length > 0
        ? { possible_duplicate_postings: renderDuplicatePostingSuspects(descriptor.possibleDuplicatePostings) }
        : {}),
    };
  });

  // Descriptors partitioned out by block_on_duplicate render like skipped rows,
  // never would_confirm — the operator sees the conflict instead of an approval.
  for (const blockedRow of projection.blockedDuplicateSuspects) {
    results.push({
      transaction_id: blockedRow.transaction_id,
      status: "blocked_duplicate_suspect",
      reason: blockedRow.reason,
      conflicting_journal_ids: blockedRow.conflicting_journal_ids,
      possible_duplicate_postings: renderDuplicatePostingSuspects(blockedRow.suspects),
    });
  }

  const salaryPaymentRows: ReconSalaryPaymentRow[] = projection.skipped.filter(isSalaryPaymentSkip)
    .map(row => ({ ...row, owner_sentence_et: SALARY_PAYMENT_OWNER_SENTENCE_ET }));
  const errors: ReconExactMatchError[] = projection.skipped.filter(row => !isSalaryPaymentSkip(row)).map(row => ({ ...row }));
  // Rows the plan left for review (projection.skipped, salary rows included) were never planned: they are listed,
  // but only an incomplete confirm or a broken ledger makes the run partial, so those are counted here directly.
  let runFailureCount = 0;
  if (!dryRun && input.executionReport) {
    for (const descriptor of projection.confirms) {
      const outcome = outcomes.get(descriptor.transactionId)!;
      if (outcome.status === "confirmed") continue;
      runFailureCount++;
      errors.push({ transaction_id: descriptor.transactionId, reason: outcome.reason!, execution_status: outcome.status,
        ...(outcome.code !== undefined ? { failure_code: outcome.code } : {}),
        ...(outcome.failure_detail !== undefined ? { failure_detail: outcome.failure_detail } : {}) });
    }
  }
  // A broken post-confirm ledger invariant is an ERROR on a batch that
  // otherwise reports success: the money moved, but the receipt is filed in the
  // wrong sub-ledger. It must never be hidden under `auto_confirmed`.
  for (const failure of input.ledgerChecks?.failures ?? []) {
    runFailureCount++;
    errors.push({
      transaction_id: failure.transaction_id,
      journal_id: failure.journal_id,
      mutation_occurred: true,
      automatic_retry_forbidden: true,
      accounting_status: "needs_review",
      reason: `Post-confirm ledger check ${failure.code} for transaction ${failure.transaction_id}`
        + `${failure.journal_id !== undefined ? ` (journal ${failure.journal_id})` : ""}`
        + (failure.code === "ledger_client_mismatch" ? ". The transaction IS confirmed; review controlled client reassignment and correction." : ". The transaction IS confirmed; manually review the statement and journal direction before correction. Automatic retry is forbidden."),
    });
  }

  const thirdPartyPayerReviews = renderThirdPartyPayerReviews(projection.thirdPartyPayerReviews);

  const autoConfirmed = dryRun ? projection.confirms.length : results.filter(row => row.status === "confirmed").length;
  const summary: ReconExactMatchSummary = {
    total_unconfirmed: projection.totalUnconfirmed,
    auto_confirmed: autoConfirmed,
    skipped: projection.skipped.length,
    third_party_payer_reviews: thirdPartyPayerReviews.length,
    error_count: errors.length,
    ...(!dryRun ? { status: reconExecutionStatus(input.executionReport, runFailureCount) } : {}),
  };
  const confirmedTransactionIds = new Set(projection.confirms.map(descriptor => descriptor.transactionId));
  const duplicateWarnings = [
    // The exchange-difference row is part of what the owner approves: listed like on the compact card.
    ...projection.confirms.filter(descriptor => descriptor.fxDifference !== undefined)
      .map(descriptor => `fx_difference_line: ${fxDifferenceMessage(descriptor, dryRun)}`),
    ...reconDuplicateWarnings(projection),
    ...(input.ledgerChecks?.warnings ?? []),
    // Server text only (ids and a plain number token): a voided invoice named in the text did not hold the row.
    ...(projection.paymentTextNotes ?? []).filter(note => confirmedTransactionIds.has(note.transaction_id))
      .map(note => `${PAYMENT_TEXT_NAMES_VOIDED_INVOICE}: transaction ${note.transaction_id}: ${note.message}`),
  ];

  return {
    mode,
    ...(summary.status !== undefined ? { status: summary.status } : {}),
    summary,
    total_unconfirmed: summary.total_unconfirmed,
    auto_confirmed: summary.auto_confirmed,
    skipped: summary.skipped,
    results,
    errors,
    salary_payment_rows: salaryPaymentRows,
    third_party_payer_reviews: thirdPartyPayerReviews,
    ...(input.ledgerChecks !== undefined ? { ledger_checks: input.ledgerChecks } : {}),
    ...(input.ledgerChecks?.failures.length ? {accounting_status: "needs_review", mutation_occurred: true, automatic_retry_forbidden: true} : input.ledgerChecks?.unverified?.length || input.ledgerChecks?.warnings?.length ? {accounting_status: "unverified", automatic_retry_forbidden: true} : {}),
    execution: buildBatchExecutionContract({
      mode,
      summary,
      results,
      skipped: salaryPaymentRows,
      errors,
      needs_review: thirdPartyPayerReviews,
      ...(input.executionReport !== undefined ? { execution_report: input.executionReport } : {}),
    }),
    ...(duplicateWarnings.length > 0 ? { warnings: duplicateWarnings } : {}),
    ...(projection.duplicateScanNote !== undefined ? { duplicate_scan_note: projection.duplicateScanNote } : {}),
    ...(input.planHandle !== undefined ? { plan_handle: input.planHandle } : {}),
  };
}

/** Rows the inter-account plan leaves out, for the approval card. */
export function interAccountHeldNote(held: number, crossCurrency: number): string {
  const counts = [held > 0 ? `${held} held for review` : "", crossCurrency > 0 ? `${crossCurrency} cross-currency` : ""].filter(Boolean);
  return counts.length > 0 ? ` ${counts.join(", ")}; not in this plan.` : "";
}

// --- Inter-account FULL envelope (byte-identical to the pre-refactor tool) ----

export function buildInterAccountPayload(input: {
  mode: "DRY_RUN" | "EXECUTED";
  match: InterAccountMatchResult;
  planHandle?: string;
  executionReport?: PlanExecutionReport;
}): ReconInterAccountPayload {
  const m = input.match;
  const summary: ReconInterAccountSummary = {
    total_unconfirmed: m.totalUnconfirmed,
    matched_pairs: m.matchedPairs.length,
    matched_one_sided: m.matchedOneSided.length,
    skipped_ambiguous: m.ambiguousPairs.length,
    skipped_already_handled: m.skippedAlreadyHandled.length,
    needs_review_ambiguous_refless: m.ambiguousRefless.length,
    needs_review_cross_currency: m.crossCurrencyPairs.length,
    error_count: m.errors.length,
    ...(input.mode === "EXECUTED" ? { status: reconExecutionStatus(input.executionReport, m.errors.length) } : {}),
    ...(input.mode === "DRY_RUN" && (m.mirrorDeleteActions?.length ?? 0) > 0 ? { mirror_deletions_planned: m.mirrorDeleteActions!.length } : {}),
  };
  // Wrap the RAW transaction descriptions here (the sole sandbox site), once
  // each, in the same position they hold today — the decoded structure is
  // byte-identical to the pre-relocation executor-side wrapping. The batch
  // execution contract must carry the SAME wrapped rows, so it is fed the
  // wrapped arrays below.
  const wrappedPairs = m.matchedPairs.map(pair => ({
    ...pair,
    description_out: wrapUntrustedOcr(pair.description_out ?? undefined),
    description_in: wrapUntrustedOcr(pair.description_in ?? undefined),
  }));
  const wrappedOneSided = m.matchedOneSided.map(row => ({
    ...row,
    description: wrapUntrustedOcr(row.description ?? undefined),
    counterparty_name: wrapUntrustedOcr(row.counterparty_name ?? undefined),
  }));
  return {
    mode: input.mode,
    ...(summary.status !== undefined ? { status: summary.status } : {}),
    summary,
    company_name: m.invoiceInfo.invoice_company_name,
    total_unconfirmed: summary.total_unconfirmed,
    matched_pairs: summary.matched_pairs,
    matched_one_sided: summary.matched_one_sided,
    skipped_ambiguous: summary.skipped_ambiguous,
    skipped_already_handled: summary.skipped_already_handled,
    needs_review_ambiguous_refless: summary.needs_review_ambiguous_refless,
    needs_review_cross_currency: summary.needs_review_cross_currency,
    own_bank_accounts: [...m.dimensionToIban.entries()].map(([dimId, iban]) => ({
      accounts_dimensions_id: dimId,
      iban,
      title: m.dimensionToTitle.get(dimId),
    })),
    pairs: wrappedPairs,
    ambiguous_pairs: m.ambiguousPairs,
    one_sided: wrappedOneSided,
    already_handled: m.skippedAlreadyHandled,
    ambiguous_refless: m.ambiguousRefless,
    cross_currency_review: m.crossCurrencyPairs,
    errors: m.errors,
    execution: buildBatchExecutionContract({
      mode: input.mode,
      summary,
      results: [...wrappedPairs, ...wrappedOneSided],
      skipped: [...m.ambiguousPairs, ...m.skippedAlreadyHandled, ...m.ambiguousRefless, ...m.crossCurrencyPairs],
      errors: [...m.errors],
      ...(input.executionReport !== undefined ? { execution_report: input.executionReport } : {}),
    }),
    ...(m.warnings !== undefined ? { warnings: m.warnings } : {}),
    ...(input.planHandle !== undefined ? { plan_handle: input.planHandle } : {}),
  };
}

// --- COMPACT presenter (guided / guided-sales) -------------------------------
//
// Size is approximately CONSTANT regardless of reconciliation row count: counts
// and totals are scalars (bounded by #currencies / #accounts), at most THREE
// samples are inlined, clean match rows are OMITTED, and the full per-row detail
// is referenced via get_operation_result_page (execute) or the plan_handle (dry
// run). Blockers/errors are NEVER hidden. All untrusted free-text (description /
// counterparty / reference / invoice number) is OCR-sandbox-wrapped here — the
// presenter owns wrapping for BOTH full and compact, and since the typed results
// are clean domain data there is no double-wrap. The compact response carries the
// full source-spec 2.3 approval-summary list: blockers; scope (connection/company,
// affected account, date range); financial totals with currencies; object counts
// by type; duplicates; errors/unresolved review items; partial/destructive/
// indeterminate state (status); and the exact approval action (plan_handle on dry
// run, get_operation_result_page on execute).

/** Active connection label surfaced as scope.connection. */
export interface ReconCompactContext {
  readonly connectionName?: string;
  /** The suggest call's transaction_ids filter, forwarded into next_action. */
  readonly transactionIds?: readonly number[];
}

function reconDateRange(dates: ReadonlyArray<string | null | undefined>): { from?: string; to?: string } {
  let from: string | undefined;
  let to: string | undefined;
  for (const date of dates) {
    if (typeof date !== "string" || date.length === 0) continue;
    if (from === undefined || date < from) from = date;
    if (to === undefined || date > to) to = date;
  }
  return { ...(from !== undefined ? { from } : {}), ...(to !== undefined ? { to } : {}) };
}

function reconScope(input: {
  connectionName?: string;
  company?: string | null;
  accountLabels: readonly string[];
  period: { from?: string; to?: string };
}): OperationSummaryV1["scope"] {
  const hasPeriod = input.period.from !== undefined || input.period.to !== undefined;
  return {
    ...(input.connectionName ? { connection: input.connectionName } : {}),
    ...(input.company ? { company: input.company } : {}),
    ...(input.accountLabels.length > 0 ? { account: input.accountLabels.join(", ") } : {}),
    ...(hasPeriod ? { period: input.period } : {}),
  } as OperationSummaryV1["scope"];
}

// --- Suggest compact ---------------------------------------------------------

export function renderSuggestCompact(
  data: ReconciliationSuggestions,
  ctx: ReconCompactContext = {},
): ReconCompactPayload {
  const matches = data.matches;
  const duplicateRows = matches.filter(
    row => Array.isArray(row.possible_duplicate_postings) && (row.possible_duplicate_postings as unknown[]).length > 0,
  );
  const reviewRows = matches.filter(row => typeof row.manual_review_required === "string");

  const counts = {
    total_unconfirmed: data.totalUnconfirmed,
    matched: data.matched,
    unmatched: data.unmatched,
    duplicates: duplicateRows.length,
    needs_review: reviewRows.length,
  };
  const totals = directionTotals(data.compact?.matchedTotals ?? [], "Bank rows with a suggested invoice match (nothing confirmed)");

  // Unresolved review items + a degraded duplicate scan surface as warnings —
  // never dropped from the lean surface.
  const moreSuggestions = "use reconcile_bank_transactions mode=\"suggest\" on the standard/full profile with the same min_confidence to see the full suggestions. Keep unresolved rows out of expense classification.";
  const warnings: CompactWarning[] = cappedWarnings("manual_review_required", reviewRows.map(row => ({
    item_id: String(row.transaction_id ?? ""),
    code: "manual_review_required",
    message: String(row.manual_review_required),
  })), moreSuggestions);
  if (data.duplicateScanNote !== undefined) {
    warnings.push({ code: "duplicate_scan_unavailable", message: data.duplicateScanNote });
  }
  for (const id of data.notPendingTransactionIds ?? []) {
    warnings.push({ item_id: String(id), code: "transaction_not_pending", message: `Transaction ${id} is not a pending (unconfirmed) bank transaction; it was not evaluated.` });
  }
  // Server text only (ids and a plain number token): a voided invoice named in the text did not hold the row.
  warnings.push(...cappedWarnings(PAYMENT_TEXT_NAMES_VOIDED_INVOICE, matches.flatMap(row => (row.notes ?? []).map(note => ({
    item_id: String(row.transaction_id ?? ""),
    code: PAYMENT_TEXT_NAMES_VOIDED_INVOICE,
    message: note,
  }))), moreSuggestions));
  // Server text only (ids, amounts, account ids): the FX row proposed beside the invoice row.
  warnings.push(...cappedWarnings("fx_difference_line", matches.flatMap(row => row.fx_note !== undefined ? [{
    item_id: String(row.transaction_id ?? ""),
    code: "fx_difference_line",
    message: row.fx_note,
  }] : []), moreSuggestions));
  // Server-authored text only: ids and amounts, no document strings.
  warnings.push(...cappedWarnings("document_reference_candidate", (data.documentReferenceCandidates ?? []).map(row => ({
    item_id: String(row.transaction_id ?? ""),
    code: "document_reference_candidate",
    message: `Transaction ${row.transaction_id ?? "?"} (${row.amount}) carries the exact amount and a document reference of purchase invoice #${row.invoice.id}, `
      + "but another invoice ranked higher for it; suggestion scores only rank candidates, and with this competing evidence the "
      + "guarded document_reference_exact confirm rule does not take it either. Check it before confirming the payment against that invoice.",
  })), moreSuggestions));

  // Suggest is read-only (no execution) — it never produces execution blockers.
  const blockers: CompactReviewItem[] = [];

  const samples = matches.slice(0, 3).map((row, index) => {
    const best = (row.best_match ?? {}) as Record<string, unknown>;
    return {
      i: index,
      transaction_id: row.transaction_id,
      date: row.date,
      amount: row.amount,
      ...(row.bank_account_name !== undefined
        ? { counterparty: wrapUntrustedOcr(row.bank_account_name as string | undefined) }
        : {}),
      match: {
        type: best.type,
        id: best.id,
        number: wrapUntrustedOcr(best.number as string | undefined) ?? "",
        confidence: best.confidence,
      },
      ...(Array.isArray(row.possible_duplicate_postings) && (row.possible_duplicate_postings as unknown[]).length > 0
        ? { possible_duplicate: true }
        : {}),
    };
  });

  const message = `Reconcile suggestions: ${data.matched} of ${data.totalUnconfirmed} unconfirmed transaction(s) matched an open invoice; ${duplicateRows.length} possible duplicate(s), ${reviewRows.length} need review.`;

  const scope = reconScope({
    connectionName: ctx.connectionName,
    accountLabels: data.compact?.accountLabels ?? [],
    period: { from: data.compact?.dateFrom, to: data.compact?.dateTo },
  });

  const summary = createOperationSummary({
    status: "needs_review",
    message,
    counts,
    totals,
    scope,
    warnings,
    blockers,
    samples,
    // Suggest has no execution plan; the exact approval action is to run the
    // dry-run confirm and review its plan_handle.
    next_action: {
      tool: "reconcile_bank_transactions",
      args: {
        mode: "dry_run_auto_confirm", block_on_duplicate: true,
        ...(ctx.transactionIds !== undefined ? { transaction_ids: [...ctx.transactionIds] } : {}),
      },
      approval_required: false,
    },
  }, {
    budget: "batch",
    measureEnvelope: "summary",
    warningHints: { manual_review_required: moreSuggestions, document_reference_candidate: moreSuggestions, [PAYMENT_TEXT_NAMES_VOIDED_INVOICE]: moreSuggestions, fx_difference_line: moreSuggestions },
  });

  return { summary };
}

// --- Exact-match compact -----------------------------------------------------

export interface ExactMatchCompactInput {
  readonly mode: "DRY_RUN" | "EXECUTED";
  readonly projection: ExactMatchProjection;
  readonly planHandle?: string;
  readonly executionReport?: PlanExecutionReport;
  /** Execute only: an operation-result handle bound to the consumed recon plan. */
  readonly operationHandle?: string;
  readonly connectionName?: string;
  readonly ledgerChecks?: ExactConfirmLedgerChecks;
  /** Dry run only: the matching inputs the reviewed plan was built with. The
   * execute_auto_confirm next_action must resend them unchanged (plan_drift). */
  readonly minConfidence?: number;
  readonly blockOnDuplicate?: boolean;
  readonly transactionIds?: readonly number[];
}

/** Scalar-only per-confirm details for the operation-result store. Free-form
 * fields (invoice number) are intentionally omitted — the compact samples carry
 * the wrapped invoice number instead. */
export function buildReconExactResultDetailItems(
  projection: ExactMatchProjection,
  executionReport?: PlanExecutionReport,
): PublicOperationResultDetail[] {
  return projection.confirms.map((descriptor, index) => createPublicOperationResultDetail({
    i: index,
    status: executionReport ? exactConfirmOutcome(executionReport, descriptor.transactionId).status : "would_confirm",
    ...(descriptor.date !== undefined ? { date: descriptor.date } : {}),
    amount: descriptor.amount,
    id: descriptor.transactionId,
  }));
}

// The third-party-payer / ledger-repair follow-ups need a single-transaction
// confirm (with reassign_client_to_invoice) that only confirm_transaction
// performs. Name it only when it is registered on the active profile; the guided
// profiles have no such route, so they get a tool-free description instead.
const GUIDED_THIRD_PARTY_PAYER_NEXT_ACTION =
  "Ask on whose behalf the payer paid. Only after verifying this settlement and obtaining approval, confirm against the invoice with reassign_client_to_invoice: true "
  + "(books the receipt under the invoice's client), which this profile cannot do: list the proposed distribution and "
  + "confirm it on the standard or full profile (EARVELDAJA_PROFILE). Otherwise match manually.";
const GUIDED_INVOICE_CLIENT_MISSING_NEXT_ACTION =
  "The matched invoice has no client, so the receipt cannot be pinned to a client sub-ledger: set the client on the "
  + "invoice first, then confirm the transaction against it on the standard or full profile (EARVELDAJA_PROFILE).";

function singleConfirmToolVisible(): boolean {
  try {
    return isToolVisibleForProfile("confirm_transaction", currentToolProfile());
  } catch {
    return false;
  }
}

function thirdPartyPayerNextAction(review: ExactMatchProjection["thirdPartyPayerReviews"][number]): string {
  if (singleConfirmToolVisible()) return review.next_action;
  return review.reason === "invoice_client_missing"
    ? GUIDED_INVOICE_CLIENT_MISSING_NEXT_ACTION
    : GUIDED_THIRD_PARTY_PAYER_NEXT_ACTION;
}

function ledgerRepairInstruction(transactionId: number): string {
  return singleConfirmToolVisible()
    ? `Run invalidate_transaction ${transactionId}, then confirm_transaction with reassign_client_to_invoice: true.`
    : "Repair it by invalidating the transaction and re-confirming it with reassign_client_to_invoice: true on the "
      + "standard or full profile (EARVELDAJA_PROFILE); this profile cannot.";
}

export function renderExactMatchCompact(input: ExactMatchCompactInput): ReconCompactPayload {
  const { mode, projection } = input;
  const dryRun = mode === "DRY_RUN";
  const completedIds = new Set(input.executionReport?.command_partitions.completed.map(item => item.command_id) ?? []);
  const confirmedCount = dryRun
    ? projection.confirms.length
    : projection.confirms.filter(descriptor => completedIds.has(reconInvoiceConfirmCommandId(descriptor.transactionId))).length;
  const notCompleted = dryRun ? 0 : projection.confirms.length - confirmedCount;
  const ledgerFailures = input.ledgerChecks?.failures ?? [];
  // Confirms that never ran, versus confirms that ran and left a wrong ledger:
  // both are errors, but only the former means "did not complete". A row the plan skipped was never a
  // confirm: it is left for review, not an error (Neon 9e9318d3 #12b).
  const incompleteCount = notCompleted;
  const errorCount = incompleteCount + ledgerFailures.length;
  const duplicateCount =
    projection.confirms.filter(descriptor => (descriptor.possibleDuplicatePostings?.length ?? 0) > 0).length
    + projection.blockedDuplicateSuspects.length;

  // Confirms that rest on the ref_number_exact rule (confidence stays below
  // 90) and rows skipped for an unproven direction are counted and itemised,
  // so the approval names them.
  const refRuleConfirms = projection.confirms.filter(descriptor => descriptor.autoConfirmRule === "ref_number_exact");
  const documentRuleConfirms = projection.confirms.filter(descriptor => descriptor.autoConfirmRule === "document_reference_exact");
  const textNumberConfirms = projection.confirms.filter(descriptor => descriptor.autoConfirmRule === "payment_text_invoice_number");
  const treasuryConfirms = projection.confirms.filter(descriptor => descriptor.autoConfirmRule === STATE_TREASURY_INVOICE_NUMBER);
  const foreignAmountConfirms = projection.confirms.filter(descriptor => descriptor.autoConfirmRule === "foreign_amount_exact");
  const fxLineConfirms = projection.confirms.filter(descriptor => descriptor.fxDifference !== undefined);
  const fxReviews = projection.skipped.filter(row => row.reason.startsWith("fx_difference_review:"));
  const notPending = projection.skipped.filter(row => row.reason.startsWith("transaction_not_pending:"));
  const directionUnproven = projection.skipped.filter(row => row.reason.startsWith("direction_unproven:"));
  // Rows withheld because several invoices, or one ineligible named invoice,
  // compete for the payment: itemised so the operator reviews them inline.
  const ambiguousCandidates = projection.skipped.filter(row => row.reason.startsWith("ambiguous_invoice_candidates:"));
  const documentReviews = projection.skipped.filter(row => row.reason.startsWith("document_reference_review:"));
  const paymentTextConflicts = projection.skipped.filter(row => row.reason.startsWith(`${PAYMENT_TEXT_NAMES_OTHER_INVOICE}:`));
  const salaryPayments = projection.skipped.filter(isSalaryPaymentSkip);
  const creditNotes = projection.skipped.filter(row => row.reason.startsWith(`${SALE_CREDIT_NOTE}:`));
  const typeConflicts = projection.skipped.filter(row => row.reason.startsWith(`${DIRECTION_TYPE_CONFLICT}:`));
  const treasuryReviews = projection.skipped.filter(row => row.reason.startsWith(`${STATE_TREASURY_REVIEW}:`));
  const invoiceDirectionConflicts = projection.skipped.filter(row => row.reason.startsWith(`${INVOICE_DIRECTION_CONFLICT}:`));

  const counts = {
    total_unconfirmed: projection.totalUnconfirmed,
    [dryRun ? "would_confirm" : "confirmed"]: confirmedCount,
    ref_number_exact: refRuleConfirms.length,
    document_reference_exact: documentRuleConfirms.length,
    payment_text_invoice_number: textNumberConfirms.length,
    [STATE_TREASURY_INVOICE_NUMBER]: treasuryConfirms.length,
    foreign_amount_exact: foreignAmountConfirms.length,
    fx_difference_lines: fxLineConfirms.length,
    skipped: projection.skipped.length,
    direction_unproven: directionUnproven.length,
    ambiguous_invoice_candidates: ambiguousCandidates.length,
    document_reference_review: documentReviews.length,
    fx_difference_review: fxReviews.length,
    [PAYMENT_TEXT_NAMES_OTHER_INVOICE]: paymentTextConflicts.length,
    [SALARY_PAYMENT]: salaryPayments.length,
    [SALE_CREDIT_NOTE]: creditNotes.length,
    [DIRECTION_TYPE_CONFLICT]: typeConflicts.length,
    [INVOICE_DIRECTION_CONFLICT]: invoiceDirectionConflicts.length,
    [STATE_TREASURY_REVIEW]: treasuryReviews.length,
    third_party_payer_reviews: projection.thirdPartyPayerReviews.length,
    blocked_duplicates: projection.blockedDuplicateSuspects.length,
    duplicates: duplicateCount,
    errors: errorCount,
  };

  const totals = directionTotals(
    projection.confirms.map(descriptor => ({
      currency: descriptor.currency,
      direction: descriptor.direction === "D" ? "incoming" as const : "outgoing" as const,
      amount: descriptor.amount,
    })),
    dryRun ? "Bank rows this run would confirm against invoices" : "Bank rows this run planned to confirm against invoices (counts say how many were confirmed)",
  );

  const warnings: CompactWarning[] = [];
  const moreHint = dryRun && input.planHandle !== undefined
    ? `page them with get_execution_plan_page { plan_handle: "${input.planHandle}", section: "commands" or "exclusions", detail: "full" }.`
    : "re-run the dry run and page its plan with get_execution_plan_page.";
  warnings.push(...cappedWarnings("ref_number_exact", refRuleConfirms.map(descriptor => ({
    item_id: String(descriptor.transactionId),
    code: "ref_number_exact",
    message: `Transaction ${descriptor.transactionId} is in the ${dryRun ? "proposed" : "executed"} confirm set against ${descriptor.invoiceType} #${descriptor.invoiceId} `
      + `by the ref_number_exact rule (confidence ${descriptor.confidence}, below 90): the reference of exactly one open unpaid EUR invoice, the exact EUR amount `
      + "and a direction matching the invoice kind. Approve this batch only if every proposed match is acceptable.",
  })), moreHint));
  warnings.push(...cappedWarnings("document_reference_exact", documentRuleConfirms.map(descriptor => ({
    item_id: String(descriptor.transactionId),
    code: "document_reference_exact",
    message: `Transaction ${descriptor.transactionId} is in the ${dryRun ? "proposed" : "executed"} confirm set against ${descriptor.invoiceType} #${descriptor.invoiceId} `
      + `by the document_reference_exact rule (confidence ${descriptor.confidence}): its payment text names this one open unpaid EUR purchase invoice, `
      + "the amount is exact and the outgoing direction is checksum-verified. Approve this batch only if every proposed match is acceptable.",
  })), moreHint));
  warnings.push(...cappedWarnings("payment_text_invoice_number", textNumberConfirms.map(descriptor => ({
    item_id: String(descriptor.transactionId),
    code: "payment_text_invoice_number",
    message: `Transaction ${descriptor.transactionId} is in the ${dryRun ? "proposed" : "executed"} confirm set against ${descriptor.invoiceType} #${descriptor.invoiceId} `
      + `(nr ${wrapUntrustedOcr(descriptor.invoiceNumber)}) by the payment_text_invoice_number rule (confidence ${descriptor.confidence}): its payment text names this invoice's number, `
      + "it is the payee's only open EUR invoice of that number, the amount is exact and the direction is verified; the bank reference identifies no other unpaid invoice. "
      + "Approve this batch only if every proposed match is acceptable.",
  })), moreHint));
  warnings.push(...cappedWarnings(STATE_TREASURY_INVOICE_NUMBER, treasuryConfirms.map(descriptor => ({
    item_id: String(descriptor.transactionId),
    code: STATE_TREASURY_INVOICE_NUMBER,
    message: `Transaction ${descriptor.transactionId} is in the ${dryRun ? "proposed" : "executed"} confirm set against ${descriptor.invoiceType} #${descriptor.invoiceId} `
      + `(nr ${wrapUntrustedOcr(descriptor.invoiceNumber)}): the state treasury (Rahandusministeerium) made or received this payment for another state body, and its text names this one open EUR invoice for the exact amount. `
      + (descriptor.clientReassignment !== undefined
        ? `The transaction's client changes from ${descriptor.clientReassignment.from ?? "none"} to the invoice's client ${descriptor.clientReassignment.to} (${wrapUntrustedOcr(descriptor.clientReassignment.invoiceClientName) ?? "no name"}); the bank's payer name is kept. `
        : "")
      + "Approve this batch only if every proposed match is acceptable.",
  })), moreHint));
  warnings.push(...cappedWarnings("foreign_amount_exact", foreignAmountConfirms.map(descriptor => ({
    item_id: String(descriptor.transactionId),
    code: "foreign_amount_exact",
    message: `Transaction ${descriptor.transactionId} is in the ${dryRun ? "proposed" : "executed"} confirm set against ${descriptor.invoiceType} #${descriptor.invoiceId} `
      + `by the foreign_amount_exact rule (confidence ${descriptor.confidence}): its owner-reviewed foreign amount and currency equal this one open unpaid invoice of the payee to the cent. `
      + "Approve this batch only if every proposed match is acceptable.",
  })), moreHint));
  warnings.push(...cappedWarnings("fx_difference_line", fxLineConfirms.map(descriptor => ({
    item_id: String(descriptor.transactionId),
    code: "fx_difference_line",
    message: fxDifferenceMessage(descriptor, dryRun),
  })), moreHint));
  for (const [code, rows] of [
    ["direction_unproven", directionUnproven],
    ["ambiguous_invoice_candidates", ambiguousCandidates],
    ["document_reference_review", documentReviews],
    ["fx_difference_review", fxReviews],
    [PAYMENT_TEXT_NAMES_OTHER_INVOICE, paymentTextConflicts],
    [SALARY_PAYMENT, salaryPayments],
    [SALE_CREDIT_NOTE, creditNotes],
    [DIRECTION_TYPE_CONFLICT, typeConflicts],
    [INVOICE_DIRECTION_CONFLICT, invoiceDirectionConflicts],
    [STATE_TREASURY_REVIEW, treasuryReviews],
    ["transaction_not_pending", notPending],
  ] as const) {
    warnings.push(...cappedWarnings(code, rows.map(row => ({
      ...(row.transaction_id !== undefined ? { item_id: String(row.transaction_id) } : {}),
      code,
      message: row.reason,
    })), moreHint));
  }
  // A voided invoice named in the text does not hold the row; the owner is told why it was matched anyway.
  const confirmedIds = new Set(projection.confirms.map(descriptor => descriptor.transactionId));
  warnings.push(...cappedWarnings(PAYMENT_TEXT_NAMES_VOIDED_INVOICE, (projection.paymentTextNotes ?? [])
    .filter(note => confirmedIds.has(note.transaction_id))
    .map(note => ({ item_id: String(note.transaction_id), code: PAYMENT_TEXT_NAMES_VOIDED_INVOICE, message: note.message })), moreHint));
  // Blocked suspects are in neither plan section (removed from the confirms,
  // not plan exclusions): only the full dry-run output lists every one.
  const blockedHint = "they are not in the plan; the standard or full profile (EARVELDAJA_PROFILE) lists every one as a "
    + "blocked_duplicate_suspect result row of reconcile_bank_transactions mode=\"dry_run_auto_confirm\" with block_on_duplicate: true.";
  // A row blocked by block_on_duplicate already has its blocked_duplicate_suspect
  // warning (same journals); only rows that stay in the confirm set (an
  // unavailable scan, or advisory suspects without block_on_duplicate) carry a
  // possible_duplicate warning, and those rows are plan commands.
  const duplicateHint = moreHint;
  warnings.push(...cappedWarnings("possible_duplicate", reconDuplicateWarnings(projection, input.blockOnDuplicate === true).map(line => ({
    code: "possible_duplicate",
    message: line,
  })), duplicateHint));
  warnings.push(...cappedWarnings("blocked_duplicate_suspect", projection.blockedDuplicateSuspects.map(blocked => ({
    item_id: String(blocked.transaction_id),
    code: "blocked_duplicate_suspect",
    message: blocked.reason,
  })), blockedHint));
  if (projection.duplicateScanNote !== undefined) {
    warnings.push({ code: "duplicate_scan_unavailable", message: projection.duplicateScanNote });
  }
  // One cap across the third-party payer reasons; each warning keeps its own code.
  const thirdPartyPayerHint = dryRun && input.planHandle !== undefined
    ? `page them with get_execution_plan_page { plan_handle: "${input.planHandle}", section: "reviews", detail: "full" }.`
    : "re-run the dry run and page its plan reviews with get_execution_plan_page.";
  warnings.push(...cappedWarnings("third_party_payer_review", projection.thirdPartyPayerReviews.map(review => ({
    item_id: String(review.transaction_id),
    code: review.reason,
    message: `Payer client ${review.transaction_clients_id ?? "none"} does not match ${review.invoice_type} `
      + `#${review.invoice_id} client ${review.invoice_clients_id ?? "none"}; withheld from the confirm batch. `
      + thirdPartyPayerNextAction(review),
  })), thirdPartyPayerHint));
  for (const warning of input.ledgerChecks?.warnings ?? []) {
    warnings.push({ code: "ledger_check_unavailable", message: warning });
  }
  for (const row of input.ledgerChecks?.unverified ?? []) {
    warnings.push({code: "ledger_check_unverified", message: `Transaction ${row.transaction_id}${row.journal_id != null ? ` journal ${row.journal_id}` : ""} remains unverified: ${row.reasons.join("; ")}`});
  }

  // Execution errors (indeterminate / failed confirms) surface as blockers —
  // never hidden.
  const blockers: CompactReviewItem[] = [];
  // A confirmed transaction whose registration journal broke the receipt
  // invariant is the most severe outcome here: the mutation happened AND the
  // ledger is wrong, so it is listed before the generic incomplete-batch row.
  for (const failure of ledgerFailures.slice(0, 3)) {
    blockers.push({
      item_id: String(failure.transaction_id),
      code: failure.code,
      message: `Transaction ${failure.transaction_id} IS confirmed but its registration journal failed the receipt `
        + `ledger check (${failure.code}). ${failure.code === "ledger_client_mismatch" ? ledgerRepairInstruction(failure.transaction_id) : "Review statement and journal direction manually before correction; automatic retry is forbidden."}`,
      severity: "blocker",
    });
  }
  if (!dryRun && incompleteCount > 0) {
    const stop = input.executionReport?.stop_reason as { command_id?: unknown; category?: unknown } | undefined;
    blockers.push({
      item_id: typeof stop?.command_id === "string" ? stop.command_id : "reconcile-exact",
      code: typeof stop?.category === "string" ? stop.category : "confirm_incomplete",
      message: `${incompleteCount} exact-match confirm(s) did not complete. Re-preview before retrying; a prior plan is not approval.`,
      severity: "blocker",
    });
  }

  const samples = projection.confirms.slice(0, 3).map((descriptor, index) => ({
    i: index,
    transaction_id: descriptor.transactionId,
    amount: descriptor.amount,
    currency: descriptor.currency,
    ...(descriptor.date !== undefined ? { date: descriptor.date } : {}),
    match: {
      type: descriptor.invoiceType,
      id: descriptor.invoiceId,
      number: wrapUntrustedOcr(descriptor.invoiceNumber) ?? "",
      confidence: descriptor.confidence,
      ...(descriptor.autoConfirmRule !== undefined ? { auto_confirm_rule: descriptor.autoConfirmRule } : {}),
    },
    ...(descriptor.clientReassignment !== undefined ? { client_reassignment: renderClientReassignment(descriptor.clientReassignment) } : {}),
    ...(descriptor.fxDifference !== undefined ? { fx_difference: renderFxDifference(descriptor.fxDifference) } : {}),
    status: dryRun ? "would_confirm" : input.executionReport ? exactConfirmOutcome(input.executionReport, descriptor.transactionId).status : "not_attempted",
  }));

  const accountLabels = [...new Set(
    projection.confirms.map(descriptor => descriptor.accountsDimensionsId).filter((id): id is number => id != null).map(String),
  )];
  const scope = reconScope({
    connectionName: input.connectionName,
    accountLabels,
    period: reconDateRange(projection.confirms.map(descriptor => descriptor.date)),
  });

  // Payer conflicts and blocked duplicates are separate partitions, not skips.
  const reviewCount = projection.skipped.length + projection.thirdPartyPayerReviews.length + projection.blockedDuplicateSuspects.length;
  const reviewOnly = reviewCount > 0 && projection.confirms.length === 0;
  const message = dryRun
    ? `Exact-match dry run would confirm ${confirmedCount} transaction(s), leave ${reviewCount} for review, and report ${errorCount} error(s).`
    : `Exact-match confirm completed ${confirmedCount} transaction(s), left ${reviewCount} for review, and reported ${errorCount} error(s).`;

  const status = dryRun
    ? (reviewOnly ? "needs_review" as const : "ready_for_approval" as const)
    : (errorCount > 0 ? "partial" as const
      : (reviewCount > 0 || input.ledgerChecks?.unverified?.length || input.ledgerChecks?.warnings?.length) ? "needs_review" as const
      : "completed" as const);

  const details = !dryRun && input.operationHandle !== undefined
    ? {
        available: projection.confirms.length > samples.length,
        total_items: projection.confirms.length,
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
    ...(dryRun && input.planHandle !== undefined ? { plan_handle: input.planHandle } : {}),
    // The compact surface serves the guided profiles, where the standalone
    // auto_confirm_exact_matches is not registered: the reviewed plan is
    // executed through reconcile_bank_transactions mode="execute_auto_confirm".
    ...(dryRun && !reviewOnly && input.planHandle !== undefined
      ? {
          next_action: {
            tool: "reconcile_bank_transactions",
            args: {
              mode: "execute_auto_confirm",
              plan_handle: input.planHandle,
              ...(input.minConfidence !== undefined ? { min_confidence: input.minConfidence } : {}),
              ...(input.blockOnDuplicate !== undefined ? { block_on_duplicate: input.blockOnDuplicate } : {}),
              ...(input.transactionIds !== undefined ? { transaction_ids: [...input.transactionIds] } : {}),
            },
            approval_required: true,
          },
        }
      : {}),
    ...(details ? { details } : {}),
  }, {
    budget: "batch",
    measureEnvelope: "summary",
    warningHints: {
      ref_number_exact: moreHint,
      document_reference_exact: moreHint,
      payment_text_invoice_number: moreHint,
      [STATE_TREASURY_INVOICE_NUMBER]: moreHint,
      [STATE_TREASURY_REVIEW]: moreHint,
      direction_unproven: moreHint,
      ambiguous_invoice_candidates: moreHint,
      document_reference_review: moreHint,
      [PAYMENT_TEXT_NAMES_OTHER_INVOICE]: moreHint,
      [PAYMENT_TEXT_NAMES_VOIDED_INVOICE]: moreHint,
      foreign_amount_exact: moreHint,
      fx_difference_line: moreHint,
      fx_difference_review: moreHint,
      [SALE_CREDIT_NOTE]: moreHint,
      [DIRECTION_TYPE_CONFLICT]: moreHint,
      [INVOICE_DIRECTION_CONFLICT]: moreHint,
      transaction_not_pending: moreHint,
      possible_duplicate: duplicateHint,
      blocked_duplicate_suspect: blockedHint,
      ...Object.fromEntries(projection.thirdPartyPayerReviews.map(review => [review.reason, thirdPartyPayerHint])),
    },
  });

  return { summary };
}

// --- Inter-account compact ---------------------------------------------------

export interface InterAccountCompactInput {
  readonly mode: "DRY_RUN" | "EXECUTED";
  readonly match: InterAccountMatchResult;
  readonly planHandle?: string;
  readonly executionReport?: PlanExecutionReport;
  /** Execute only: an operation-result handle bound to the consumed recon plan. */
  readonly operationHandle?: string;
  readonly connectionName?: string;
  /** Dry run only: the matching inputs the reviewed plan was built with. The
   * execute_inter_account next_action must resend them unchanged (plan_drift). */
  readonly maxDateGap?: number;
  readonly targetAccountsDimensionsId?: number;
  readonly deleteProposedMirrors?: boolean;
  readonly keepSide?: "outgoing" | "incoming";
}

/** Scalar-only per-transfer details for the operation-result store. */
export function buildReconInterAccountResultDetailItems(
  match: InterAccountMatchResult,
): PublicOperationResultDetail[] {
  const items: PublicOperationResultDetail[] = [];
  match.matchedPairs.forEach((pair, index) => items.push(createPublicOperationResultDetail({
    i: index,
    status: pair.status,
    // The row that is confirmed; the other one is deleted.
    date: pair.kept_side === "incoming" ? pair.date_in : pair.date_out,
    amount: pair.amount,
    id: pair.kept_side === "incoming" ? pair.incoming_transaction_id : pair.outgoing_transaction_id,
  })));
  match.matchedOneSided.forEach((row, index) => items.push(createPublicOperationResultDetail({
    i: match.matchedPairs.length + index,
    status: row.status,
    date: row.date,
    amount: row.amount,
    id: row.transaction_id,
  })));
  return items;
}

export function renderInterAccountCompact(input: InterAccountCompactInput): ReconCompactPayload {
  const m = input.match;
  const dryRun = input.mode === "DRY_RUN";
  const errorCount = m.errors.length;
  // Report-only unless delete_proposed_mirrors bound their deletions into the plan.
  const proposedMirrors = m.skippedAlreadyHandled.filter(row => row.mirror_proposal !== undefined);
  const mirrorDeletesPlanned = m.mirrorDeleteActions?.length ?? 0;
  const mirrorsDeleted = m.skippedAlreadyHandled.filter(row => row.mirror_deleted === true).length;

  const counts = {
    total_unconfirmed: m.totalUnconfirmed,
    matched_pairs: m.matchedPairs.length,
    matched_one_sided: m.matchedOneSided.length,
    skipped_ambiguous: m.ambiguousPairs.length,
    duplicates: m.skippedAlreadyHandled.length,
    proposed_mirrors: proposedMirrors.length,
    ...(m.mirrorDeleteActions !== undefined ? { proposed_mirror_deletes: mirrorDeletesPlanned } : {}),
    ...(!dryRun && mirrorsDeleted > 0 ? { mirrors_deleted: mirrorsDeleted } : {}),
    needs_review_ambiguous_refless: m.ambiguousRefless.length,
    needs_review_cross_currency: m.crossCurrencyPairs.length,
    errors: errorCount,
  };

  // Money moved between the company's own accounts: neither in nor out of the
  // company, so one `transferred_<ccy>` sum per currency, labelled like the
  // other bank totals.
  const totals: Record<string, number | string> = {};
  for (const action of m.confirmActions) {
    const key = `transferred_${(action.confirmedCurrency || "UNKNOWN").toLowerCase()}`;
    totals[key] = roundMoney(((totals[key] as number | undefined) ?? 0) + action.confirmedNominalAmount);
  }
  const transferred = Object.entries(totals).map(([key, amount]) => `${(amount as number).toFixed(2)} ${key.slice("transferred_".length).toUpperCase()}`);
  totals.display = `${dryRun ? "Transfers between your own accounts this run would confirm" : "Transfers between your own accounts this run planned to confirm (counts say how many were confirmed)"}: ${transferred.length > 0 ? transferred.join("; ") : "none"}`;

  // Ambiguous / cross-currency / unresolved rows surface as warnings — never
  // dropped from the lean surface.
  // Each category is capped at 3 with an "N more" notice; ambiguous pairs are
  // the plan's reviews, the other review categories its exclusions.
  const warnings: CompactWarning[] = [];
  const pageHint = (section: "exclusions" | "reviews"): string => dryRun && input.planHandle !== undefined
    ? `page them with get_execution_plan_page { plan_handle: "${input.planHandle}", section: "${section}", detail: "full" }.`
    : `re-run the dry run and page its plan ${section} with get_execution_plan_page.`;
  warnings.push(...cappedWarnings("ambiguous_pair", m.ambiguousPairs.map(pair => ({
    item_id: String(pair.outgoing_transaction_id),
    code: "ambiguous_pair",
    message: pair.reason,
  })), pageHint("reviews")));
  warnings.push(...cappedWarnings("mirror_proposal", proposedMirrors.map(row => ({
    item_id: String(row.transaction_id),
    code: "mirror_proposal",
    message: row.reason,
  })), pageHint("exclusions")));
  // One cap across the ref-less review codes; each warning keeps its own code.
  warnings.push(...cappedWarnings("ambiguous_refless", m.ambiguousRefless.map(row => ({
    code: row.code ?? "ambiguous_refless",
    message: row.reason,
  })), pageHint("exclusions")));
  warnings.push(...cappedWarnings("cross_currency_review", m.crossCurrencyPairs.map(row => ({
    code: "cross_currency_review",
    message: row.reason,
  })), pageHint("exclusions")));
  const errorHint = "resolve the listed errors and re-run the dry run to see the rest.";
  warnings.push(...cappedWarnings("inter_account_error", m.errors.map(row => ({
    code: row.code ?? "inter_account_error",
    message: row.reason,
    ...(row.account_number !== undefined ? { account_number: row.account_number } : {}),
    ...(row.upstream_detail !== undefined ? { upstream_detail: row.upstream_detail } : {}),
  })), errorHint));
  for (const message of m.warnings ?? []) {
    warnings.push({ code: "company_name_without_legal_form", message });
  }

  const executionStopped = !dryRun && input.executionReport?.stop_reason != null;
  const blockers: CompactReviewItem[] = [];
  for (const row of m.errors) {
    if (row.code === "account_not_bank_bindable") blockers.push({
      item_id: row.transaction_ids.join(","),
      code: row.code,
      message: row.reason,
      severity: "blocker",
      ...(row.account_number !== undefined ? { account_number: row.account_number } : {}),
      ...(row.upstream_detail !== undefined ? { upstream_detail: row.upstream_detail } : {}),
    });
  }
  if (executionStopped) {
    const stop = input.executionReport?.stop_reason as { command_id?: unknown; category?: unknown } | undefined;
    blockers.push({
      item_id: typeof stop?.command_id === "string" ? stop.command_id : "reconcile-inter-account",
      code: typeof stop?.category === "string" ? stop.category : "transfer_incomplete",
      message: "An inter-account command did not complete. Re-preview before retrying; a prior plan is not approval.",
      severity: "blocker",
    });
  }

  const samplePairs = m.matchedPairs.slice(0, 3).map((pair, index) => ({
    i: index,
    kind: "pair",
    outgoing_transaction_id: pair.outgoing_transaction_id,
    incoming_transaction_id: pair.incoming_transaction_id,
    ...(pair.kept_side !== undefined ? { kept_side: pair.kept_side } : {}),
    amount: pair.amount,
    date: pair.date_out,
    from_account: pair.from_account,
    to_account: pair.to_account,
    ...(pair.description_out ? { description_out: wrapUntrustedOcr(pair.description_out ?? undefined) } : {}),
    status: pair.status,
  }));
  const remaining = 3 - samplePairs.length;
  const sampleOneSided = remaining > 0
    ? m.matchedOneSided.slice(0, remaining).map((row, index) => ({
        i: samplePairs.length + index,
        kind: "one_sided",
        transaction_id: row.transaction_id,
        amount: row.amount,
        currency: row.currency,
        date: row.date,
        source_account: row.source_account,
        target_account: row.target_account,
        ...(row.counterparty_name ? { counterparty: wrapUntrustedOcr(row.counterparty_name ?? undefined) } : {}),
        status: row.status,
      }))
    : [];
  const samples = [...samplePairs, ...sampleOneSided];

  const accountLabels = [...m.dimensionToTitle.values()];
  const scope = reconScope({
    connectionName: input.connectionName,
    company: m.invoiceInfo.invoice_company_name,
    accountLabels,
    period: reconDateRange([
      ...m.matchedPairs.flatMap(pair => [pair.date_out, pair.date_in]),
      ...m.matchedOneSided.map(row => row.date),
    ]),
  });

  const mirrorNote = proposedMirrors.length === 0
    ? ""
    : m.mirrorDeleteActions !== undefined
      ? `; this plan deletes ${mirrorDeletesPlanned} proposed mirror row(s) (verify each against the bank statements before approving)`
      : `; ${proposedMirrors.length} proposed mirror deletion(s) for owner review (to delete them after explicit approval, re-run this dry run with delete_proposed_mirrors: true)`;
  const message = dryRun
    ? `Inter-account dry run would reconcile ${m.matchedPairs.length} transfer pair(s), ${m.matchedOneSided.length} one-sided transfer(s), skip ${m.ambiguousPairs.length} ambiguous, and report ${errorCount} error(s)${mirrorNote}.${interAccountHeldNote(m.ambiguousRefless.length, m.crossCurrencyPairs.length)}`
    : `Inter-account reconcile handled ${m.matchedPairs.length} transfer pair(s) and ${m.matchedOneSided.length} one-sided transfer(s)${mirrorsDeleted > 0 ? `, deleted ${mirrorsDeleted} proposed mirror row(s)` : ""}; ${errorCount} error(s).`;
  // A plan with nothing to execute but proposed mirrors points at the opt-in
  // re-preview that binds their deletions, not at an empty execute.
  const previewMirrorDeletes = dryRun && m.mirrorDeleteActions === undefined && proposedMirrors.length > 0 && m.confirmActions.length === 0;
  const matchingArgs = {
    ...(input.maxDateGap !== undefined ? { max_date_gap: input.maxDateGap } : {}),
    ...(input.targetAccountsDimensionsId !== undefined ? { target_accounts_dimensions_id: input.targetAccountsDimensionsId } : {}),
  };

  const status = dryRun
    ? "ready_for_approval" as const
    : (executionStopped || errorCount > 0 ? "partial" as const : "completed" as const);

  const totalItems = m.matchedPairs.length + m.matchedOneSided.length;
  const details = !dryRun && input.operationHandle !== undefined
    ? {
        available: totalItems > samples.length,
        total_items: totalItems,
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
    ...(dryRun && input.planHandle !== undefined ? { plan_handle: input.planHandle } : {}),
    // The compact surface serves the guided profiles, where the standalone
    // reconcile_inter_account_transfers is not registered: the reviewed plan is
    // executed through reconcile_bank_transactions mode="execute_inter_account".
    ...(dryRun && input.planHandle !== undefined
      ? {
          next_action: previewMirrorDeletes
            ? {
                tool: "reconcile_bank_transactions",
                args: { mode: "inter_account_dry_run", ...matchingArgs, delete_proposed_mirrors: true,
                  ...(input.keepSide !== undefined ? { keep_side: input.keepSide } : {}) },
                approval_required: false,
              }
            : {
                tool: "reconcile_bank_transactions",
                args: {
                  mode: "execute_inter_account",
                  plan_handle: input.planHandle,
                  ...matchingArgs,
                  ...(input.deleteProposedMirrors === true ? { delete_proposed_mirrors: true } : {}),
                  ...(input.keepSide !== undefined ? { keep_side: input.keepSide } : {}),
                },
                approval_required: true,
              },
        }
      : {}),
    ...(details ? { details } : {}),
  }, {
    budget: "batch",
    measureEnvelope: "summary",
    warningHints: {
      ambiguous_pair: pageHint("reviews"),
      ...Object.fromEntries(m.errors.map(row => [row.code ?? "inter_account_error", errorHint])),
    },
  });

  return { summary };
}
