import type { PlanExecutionReport, PlanFailureDetail } from "../../plan-execution.js";
import type { RECON_EXECUTION_INCOMPLETE, ReconItemStatus } from "../../tools/bank-reconciliation-plan.js";
import type { BankTransactionMaterialSnapshot, LinkedInvoiceMaterialSnapshot } from "../transaction-material-snapshot.js";
import type {
  DuplicatePostingCandidate,
  DuplicatePostingScanResult,
  DuplicatePostingSuspect,
} from "../../bank-posting-duplicate-guard.js";
import type { OperationOutcome } from "../../operation-outcome.js";
import type { OneSidedEurAmountErrorCode } from "./amount-resolution.js";
import type {
  ReceiptLedgerFailureCode,
  ReceiptLedgerFailureDetails,
} from "../receipt-ledger-check.js";

// ---------------------------------------------------------------------------
// Interfaces for the reconciliation typed operations. PURE type-only module.
// ---------------------------------------------------------------------------

// --- Exact-match confirm projection ------------------------------------------

export type ExactConfirmClientResolution = "unchanged" | "set_missing" | "reassign";

export type ThirdPartyPayerReviewReason = "third_party_payer" | "invoice_client_missing";

/** A unique exact match whose payer client cannot be reconciled with the
 * invoice's client, so it is reviewed instead of confirmed. `invoice_number` is
 * RAW domain text — the presenter is the sole sandbox site. */
export interface ThirdPartyPayerReview {
  transaction_id: number;
  date?: string;
  amount: number;
  currency: string;
  invoice_type: "sale_invoice" | "purchase_invoice";
  invoice_id: number;
  invoice_number: string;
  transaction_clients_id: number | null;
  invoice_clients_id: number | null;
  confidence: number;
  reason: ThirdPartyPayerReviewReason;
  next_action: string;
}

/** One failed post-confirm receipt-ledger invariant. The confirm ALREADY
 * mutated, so this is reported as an execution error, never as a skip. */
export interface ExactConfirmLedgerCheckFailure {
  transaction_id: number;
  journal_id?: number;
  code: ReceiptLedgerFailureCode;
  details: ReceiptLedgerFailureDetails;
}

export interface ExactConfirmLedgerChecks {
  unverified?: Array<{transaction_id: number; journal_id?: number; reasons: string[]}>;
  checked: number;
  ok: number;
  failures: ExactConfirmLedgerCheckFailure[];
  /** The ledger re-read itself failed (e.g. network). Advisory — a check that
   * could not run never turns a completed confirm into a failure. */
  warnings?: string[];
}

export interface ExactConfirmDescriptor {
  transactionMaterial?: BankTransactionMaterialSnapshot;
  invoiceMaterial?: LinkedInvoiceMaterialSnapshot;
  transactionId: number;
  date?: string;
  amount: number;
  currency: string;
  clientsId: number | null;
  invoiceType: "sale_invoice" | "purchase_invoice";
  invoiceTable: "sale_invoices" | "purchase_invoices";
  invoiceId: number;
  invoiceNumber: string;
  invoiceClientsId: number | null;
  confidence: number;
  /** Set when the match was admitted by the ref-number + exact-amount rule
   * (see duplicate-policy isRefNumberExactMatch) or chosen by the
   * document-reference rule (documentReferenceRuleGap), not by its score. */
  autoConfirmRule?: "ref_number_exact" | "document_reference_exact" | "payment_text_invoice_number" | "state_treasury_invoice_number" | "foreign_amount_exact";
  /** document_reference_exact: the invoice or order number the payment text names. */
  matchedDocumentReference?: string;
  /** A EUR payment settling a foreign-currency invoice in full: the invoice
   * row is the invoice's EUR base and the rest is an exchange-difference row
   * to the FX account. Absent for every other confirm (invoice row = amount). */
  fxDifference?: ExactConfirmFxDifference;
  /** How the confirm reconciles the transaction's client with the invoice's.
   * "set_missing": the transaction carries no client, so the invoice's is
   * copied onto it before registering. "unchanged": it already carries the
   * invoice's client. "reassign": the proven state treasury paid (or was paid)
   * for another state body, so the confirm itself moves the transaction (with
   * or without a client) to the invoice's client and undoes it on a refusal. Any other DIFFERING payer is never auto-confirmed — it
   * leaves `confirms` entirely and becomes a ThirdPartyPayerReview, because
   * journal.clients_id is copied from the transaction and would file the
   * receivable/payable leg in the payer's sub-ledger. */
  clientResolution: ExactConfirmClientResolution;
  /** Derived view of `clientResolution` === "set_missing". */
  needsClientUpdate: boolean;
  /** state_treasury_invoice_number only: both clients, shown to the owner before approval. Names are RAW text. */
  clientReassignment?: { from: number | null; to: number; payerName?: string; invoiceClientName?: string };
  // Cash-leg identity for the cross-mechanism duplicate guard (Task 3). The
  // dimension resolves to a bank account via resolveBankDimensions; direction
  // mirrors createBankTransaction (incoming -> D, else C).
  accountsDimensionsId: number | undefined;
  direction: "D" | "C";
  // EUR-equivalent of `amount` (base_amount ?? amount). The cross-mechanism
  // duplicate scan compares against journal postings' EUR base_amount, so the
  // scan candidate must use this, not the nominal `amount` (which stays nominal
  // for the actual confirm distribution).
  baseAmount: number;
  possibleDuplicatePostings?: DuplicatePostingSuspect[];
}

export interface ExactConfirmFxDifference {
  /** The invoice row: the invoice's EUR base (ECB rate), its whole open balance. */
  invoiceAmount: number;
  /** FX account (`accounts` row related_id). */
  accountsId: number;
  /** |bank EUR − invoice EUR base| (> 0). */
  amount: number;
  direction: "loss" | "gain";
  /** Signed `accounts` row amount: + debits the FX account (loss), − credits it (gain). */
  distributionAmount: number;
  foreignCurrency: string;
  foreignAmount: number;
}

export interface BlockedDuplicateSuspect {
  transaction_id: number;
  reason: string;
  conflicting_journal_ids: number[];
  suspects: DuplicatePostingSuspect[];
}

export interface ExactMatchProjection {
  totalUnconfirmed: number;
  confirms: ExactConfirmDescriptor[];
  skipped: Array<{ transaction_id?: number; reason: string }>;
  /** Unique exact matches partitioned OUT of `confirms` because the payer is
   * not the invoice client (or the invoice has no client). The invoice key is
   * still consumed, so no second transaction can claim the same invoice. */
  thirdPartyPayerReviews: ThirdPartyPayerReview[];
  /** Confirmed rows whose payment text also names a voided invoice: told to the owner, never held. Not in the digest. */
  paymentTextNotes?: Array<{ transaction_id: number; message: string }>;
  // Populated by enrichExactMatchProjectionWithDuplicateGuard (Task 3).
  blockedDuplicateSuspects: BlockedDuplicateSuspect[];
  duplicateScanNote?: string;
  // RAW scan inputs for the POSSIBLE-duplicate warning lines. Clean domain data:
  // the presenter (the sole sandbox site) formats them, wrapping the untrusted
  // journal title with wrapUntrustedOcr. NEVER part of the byte-stable digest.
  duplicateWarningInputs?: Array<{ scan: DuplicatePostingScanResult; candidate: DuplicatePostingCandidate }>;
}

// --- Suggest render rows -----------------------------------------------------

// Free-text fields (description/bank_account_name/ref_number, best_match.number/
// client_name/ref_number, possible_duplicate_postings) carry RAW domain text;
// the presenter is the sole sandbox site (wrapUntrustedOcr) for both the full
// and compact renders.
export type SuggestBestMatch = {
  type: "sale_invoice" | "purchase_invoice";
  id: number;
  number: string;
  client_name: string;
  clients_id: number;
  gross_price: number;
  payment_status: string;
  partially_paid_warning: boolean;
  ref_number?: string;
  confidence: number;
  match_reasons: string[];
};

export interface SuggestMatchRow {
  transaction_id: number | undefined;
  date: string | undefined;
  amount: number;
  description?: string;
  bank_account_name?: string;
  ref_number?: string;
  best_match: SuggestBestMatch;
  other_candidate_count: number;
  distribution?: { related_table: string; related_id: number; amount: number };
  /** With `distribution` only: the exchange-difference row when this EUR payment settles a
   * foreign-currency invoice in full (+ loss debits the FX account, − gain credits it). */
  fx_difference_distribution?: { related_table: "accounts"; related_id: number; amount: number };
  /** Several invoices the payment text names that add up to the payment exactly: a proposal for the owner to approve. */
  split_distribution?: Array<{ related_table: "sale_invoices" | "purchase_invoices"; related_id: number; amount: number }>;
  /** Informational notes that do not hold the row (a voided invoice also named in the text). */
  notes?: string[];
  /** With `fx_difference_distribution` only: how the exchange difference is booked and which tool confirms it. */
  fx_note?: string;
  possible_duplicate_postings?: DuplicatePostingSuspect[];
  duplicate_blocked?: true;
  manual_review_required?: string;
}

/** Compact-only aggregates for the guided surface. The FULL envelope ignores
 * these, so standard/full output stays byte-identical. */
export interface ReconciliationSuggestCompact {
  /** Each matched row's amount, currency and direction (money in: a payment for a sale invoice). */
  matchedTotals: Array<{ currency: string; direction: "incoming" | "outgoing"; amount: number }>;
  accountLabels: string[];
  dateFrom?: string;
  dateTo?: string;
}

/**
 * A purchase invoice whose exact amount and a strong document reference
 * (invoice number or the notes' order / cart number line) both appear on the
 * transaction, but which another candidate outranked as the row's best match.
 * Listed so it is not hidden; it never changes the auto-confirm set.
 */
export interface DocumentReferenceCandidateRow {
  transaction_id: number | undefined;
  date: string | undefined;
  amount: number;
  description?: string;
  bank_account_name?: string;
  invoice: {
    type: "purchase_invoice";
    id: number;
    number: string;
    client_name: string;
    gross_price: number;
    payment_status: string;
  };
  matched_reference: string;
  match_reasons: string[];
}

export interface ReconciliationSuggestions {
  totalUnconfirmed: number;
  matched: number;
  unmatched: number;
  // RAW match rows — the presenter wraps free-text.
  matches: SuggestMatchRow[];
  // RAW rows — the presenter wraps free-text. Absent when the group is off or empty.
  documentReferenceCandidates?: DocumentReferenceCandidateRow[];
  duplicateScanNote?: string;
  /** Requested transaction_ids that are not pending (unconfirmed) bank transactions. */
  notPendingTransactionIds?: number[];
  compact?: ReconciliationSuggestCompact;
}

// --- Inter-account row shapes ------------------------------------------------

export interface PairResult {
  registration_journal_id?: number;
  linkage_evidence?: "get_distribution" | "absent_actual_journal_proves_distribution";
  outgoing_transaction_id: number;
  incoming_transaction_id: number;
  amount: number;
  date_out: string;
  date_in: string;
  from_account: string;
  to_account: string;
  from_dimension_id: number;
  to_dimension_id: number;
  // RAW transaction descriptions — the presenter wraps them (wrapUntrustedOcr).
  description_out?: string | null;
  description_in?: string | null;
  confidence: number;
  match_reasons: string[];
  /** would_confirm (dry run); executed: a ReconItemStatus (confirmed / failed / indeterminate / not_attempted). */
  status: string;
  /** Executed, not confirmed: the failing step's code, or the code the run stopped on. */
  failure_code?: string;
  /** Executed, failed or indeterminate: the failing step's sanitized cause (HTTP status, error code, wrapped upstream message). */
  failure_detail?: PlanFailureDetail;
  /** The deleted (or to-be-deleted) leg's action; with `kept_side: "incoming"` the incoming leg is confirmed instead. */
  incoming_action?: "deleted" | "orphan" | "would_delete_duplicate" | "would_confirm" | "confirmed" | "not_confirmed";
  incoming_note?: string;
  /** Present with `kept_side: "incoming"` (#11): what happens to the outgoing leg. */
  outgoing_action?: "deleted" | "orphan" | "would_delete_duplicate";
  /** Present when keep_side "incoming" chose the incoming leg to confirm. */
  kept_side?: "incoming";
}

export interface AmbiguousPairResult {
  outgoing_transaction_id: number;
  amount: number;
  date_out: string;
  from_dimension_id: number;
  candidate_incoming_transaction_ids: number[];
  candidate_incoming_dimension_ids: number[];
  confidence: number;
  /** Why the pair needs review: unknown source leg, a possible fee-deducted
   * transfer, a mirror leg without own-origin evidence (so it cannot be
   * deleted), legs whose base amounts conflict, or a payment instruction id
   * naming a different candidate than the best-scoring one, or an LHV MCP
   * statement row (no instruction id) with several plausible counterparts, or
   * a reciprocal leg dated beyond max_date_gap that cannot be paired uniquely
   * (transfer_leg_outside_date_gap). */
  code?:
    | "direction_unresolved"
    | "transfer_leg_outside_date_gap"
    | "possible_fee_deducted_transfer"
    | "counterpart_lacks_own_origin"
    | "conflicting_transfer_amounts"
    | "instruction_id_conflict"
    | "instruction_id_unavailable";
  reason: string;
}

export interface OneSidedResult {
  transaction_id: number;
  type: string;
  amount: number;
  currency: string;
  amount_eur: number;
  date: string;
  source_account: string;
  source_dimension_id: number;
  target_account: string;
  target_dimension_id: number;
  // RAW transaction free-text — the presenter wraps it (wrapUntrustedOcr).
  description?: string | null;
  counterparty_name?: string | null;
  confidence: number;
  match_reasons: string[];
  /** would_confirm (dry run); executed: a ReconItemStatus (confirmed / failed / indeterminate / not_attempted). */
  status: string;
  /** Executed, not confirmed: the failing step's code, or the code the run stopped on. */
  failure_code?: string;
  /** Executed, failed or indeterminate: the failing step's sanitized cause (HTTP status, error code, wrapped upstream message). */
  failure_detail?: PlanFailureDetail;
}

export interface SkippedAlreadyHandledRow {
  transaction_id: number; amount: number; date: string;
  currency?: string; amount_eur?: number;
  source_account: string; source_dimension_id?: number;
  target_account?: string; target_dimension_id?: number;
  existing_journal_id: number; reason: string;
  /** Report-only: positive evidence that this PROJECT row mirrors the
   * journal's confirmed counterpart. Never deleted automatically. */
  mirror_proposal?: { counterpart_transaction_id: number; journal_id: number; evidence: string[] };
  /** A fresh dry run that re-proves the mirror and binds its deletion into a
   * reviewable plan; never a bare delete_transaction on stale evidence. */
  next_action?: {
    tool: "reconcile_bank_transactions";
    args: { mode: "inter_account_dry_run"; max_date_gap?: number; target_accounts_dimensions_id?: number; keep_side?: "incoming" | "outgoing"; delete_proposed_mirrors: true };
    approval_required: false;
  };
  /** Execute only: the plan's opt-in proposed-mirror deletion completed. */
  mirror_deleted?: boolean;
}

export interface AmbiguousReflessRow {
  transaction_ids: number[]; amount: number; date: string;
  currency?: string; amount_eur?: number;
  source_account: string; target_account: string; reason: string;
  /** Why the row needs review when it is not a plain ref-less collision: its CAMT
   * marker sig does not verify, or its signed marker contradicts the stored type
   * (transfer_direction_type_conflict), or the counterparty IBAN is an own account that
   * cannot be booked (no dimension, or not registered in e-arveldaja), or it
   * looks like the mirror of a transfer booked one-sided but has no signed
   * incoming direction (mirror_direction_unproven), or an existing journal
   * beyond max_date_gap may already book its other leg (transfer_leg_outside_date_gap),
   * or an existing journal books the transfer at an amount a fee may explain
   * (possible_fee_deducted_transfer). */
  code?: "camt_marker_unverified" | "transfer_direction_type_conflict" | "own_account_not_bookable" | "unregistered_iban_needs_mirror" | "mirror_direction_unproven" | "source_iban_conflict" | "mirror_iban_conflict" | "transfer_leg_outside_date_gap" | "possible_fee_deducted_transfer" | "conflicting_transfer_amounts";
}

export interface CrossCurrencyRow {
  transaction_ids: number[]; amount_out: number; amount_in: number; date: string;
  source_account: string; target_account: string; reason: string;
}

export interface InterAccountErrorRow {
  journal_id?: number;
  transaction_ids: number[]; code?: OneSidedEurAmountErrorCode | "account_not_bank_bindable" | typeof RECON_EXECUTION_INCOMPLETE; reason: string;
  /** code "execution_incomplete": the planned item's outcome and the failing (or stopping) step's code. */
  execution_status?: Exclude<ReconItemStatus, "confirmed">;
  failure_code?: string;
  /** The failing step's sanitized cause (HTTP status, error code, wrapped upstream message). */
  failure_detail?: PlanFailureDetail;
  account_number?: string;
  upstream_detail?: string;
}

/** Intended confirm/delete/client-update actions collected during matching. */
export interface InterAccountConfirmAction {
  pairEvidence?: {kind: "reciprocal" | "reciprocal_target" | "one_sided"; reasons: string[]; maxDateGap: number; sourceSide: "C" | "D"};
  registrationJournalId?: number;
  linkageEvidence?: PairResult["linkage_evidence"];
  sourceMaterial?: BankTransactionMaterialSnapshot;
  mirrorMaterial?: BankTransactionMaterialSnapshot;
  mappingMaterial?: string;
  confirmedTxId: number;
  confirmedClientsId: number | null;
  confirmedNominalAmount: number;
  confirmedCurrency: string;
  targetDimensionId: number;
  distributionAmount: number;
  deleteTxId?: number;
  auditSummary: string;
  auditDetails: Record<string, unknown>;
  deleteAuditSummary?: string;
  deleteAuditDetails?: Record<string, unknown>;
}

/**
 * A proposed mirror deletion bound into the plan by the opt-in
 * `delete_proposed_mirrors` argument. Execute deletes the row only while it is
 * still PROJECT with this exact material (id, dimension, amount, date, signed
 * direction, ...) and journal `journalId` still books confirmed transaction
 * `counterpartTransactionId`.
 */
export interface InterAccountMirrorDeleteAction {
  transactionId: number;
  journalId: number;
  counterpartTransactionId: number;
  targetDimensionId: number;
  material: BankTransactionMaterialSnapshot;
}

/** The read-only matching projection shared by inter-account dry run + execute. */
export interface InterAccountMatchResult {
  totalUnconfirmed: number;
  invoiceInfo: { invoice_company_name?: string | null };
  dimensionToIban: Map<number, string>;
  dimensionToTitle: Map<number, string>;
  /** Dimension → accounts_id, needed only by the execute-path distribution build. */
  dimensionToAccountsId: Map<number, number>;
  matchedPairs: PairResult[];
  matchedOneSided: OneSidedResult[];
  ambiguousPairs: AmbiguousPairResult[];
  skippedAlreadyHandled: SkippedAlreadyHandledRow[];
  ambiguousRefless: AmbiguousReflessRow[];
  crossCurrencyPairs: CrossCurrencyRow[];
  errors: InterAccountErrorRow[];
  confirmActions: InterAccountConfirmAction[];
  /** Present (possibly empty) only when `delete_proposed_mirrors` was requested. */
  mirrorDeleteActions?: InterAccountMirrorDeleteAction[];
  companyClientsId: number | null;
  normalizedArgs: Record<string, unknown>;
  fingerprint: string;
  /** Advisory limitations of this matching run (e.g. no name-based own-origin evidence). */
  warnings?: string[];
}

// --- Operation input / output ------------------------------------------------

export interface SuggestMatchesInput {
  readonly minConfidence: number | undefined;
  readonly blockOnDuplicate: boolean | undefined;
  /** Only these bank transactions are suggested for; absent = every pending row. */
  readonly transactionIds?: readonly number[];
}

export interface ExactConfirmInput {
  readonly minConfidence: number | undefined;
  readonly blockOnDuplicate: boolean | undefined;
  /** Only these bank transactions can be confirmed (bound into the plan args); absent = every pending row. */
  readonly transactionIds?: readonly number[];
}

export interface ExactConfirmExecutionInput extends ExactConfirmInput {
  readonly planHandle: string | undefined;
}

export interface ExactConfirmPreview {
  projection: ExactMatchProjection;
  planHandle: string;
  threshold: number;
}

export interface ExactConfirmExecution {
  projection: ExactMatchProjection;
  executionReport: PlanExecutionReport;
  threshold: number;
  ledgerChecks: ExactConfirmLedgerChecks;
}

export interface InterAccountInput {
  readonly maxDateGap: number | undefined;
  readonly targetAccountsDimensionsId: number | undefined;
  /** Opt-in: bind each proposed mirror deletion into the plan as a command.
   * Part of the plan's normalized args, so execute must resend it. */
  readonly deleteProposedMirrors?: boolean;
  /** #11: which leg of a matched pair is confirmed (default "outgoing"; the other
   * leg is deleted). "incoming" needs a checksum-verified CRDT marker on the
   * incoming leg. Part of the plan's normalized args when "incoming". */
  readonly keepSide?: "outgoing" | "incoming";
  /** false = preview only: no consume-once plan handle is minted (accounting
   * inbox dry run, which discards it). Default true. */
  readonly mintPlanHandles?: boolean;
}

export interface InterAccountExecutionInput extends InterAccountInput {
  readonly planHandle: string | undefined;
}

export interface InterAccountPreview {
  match: InterAccountMatchResult;
  /** Absent only when the caller passed mintPlanHandles:false. */
  planHandle?: string;
}

export interface InterAccountExecution {
  match: InterAccountMatchResult;
  executionReport: PlanExecutionReport;
}

export interface BankReconciliationOperations {
  suggestMatches(input: SuggestMatchesInput): Promise<OperationOutcome<ReconciliationSuggestions>>;
  prepareExactConfirm(input: ExactConfirmInput): Promise<OperationOutcome<ExactConfirmPreview>>;
  executeExactConfirm(input: ExactConfirmExecutionInput): Promise<OperationOutcome<ExactConfirmExecution>>;
  prepareInterAccount(input: InterAccountInput): Promise<OperationOutcome<InterAccountPreview>>;
  executeInterAccount(input: InterAccountExecutionInput): Promise<OperationOutcome<InterAccountExecution>>;
}
