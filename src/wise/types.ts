import type { ReviewedFx } from "./activity-identity.js";
import type { ApiContext } from "../tools/crud/shared.js";
import type { PurchaseInvoice } from "../types/api.js";
import type { ImportRejectedField } from "../camt/preflight.js";

// --- Parsed Wise rows --------------------------------------------------------

export interface WiseRow {
  rowIndex: number;
  id: string;
  status: string;
  direction: string;
  createdOn: string;
  finishedOn: string;
  sourceFeeAmount: number;
  sourceFeeCurrency: string;
  targetFeeAmount: number;
  targetFeeCurrency: string;
  sourceName: string;
  sourceAmount: number;
  sourceCurrency: string;
  targetName: string;
  targetAmount: number;
  targetCurrency: string;
  exchangeRate: number;
  reference: string;
  category: string;
  note: string;
  /** Fileless route only: the foreign side of an owner-verified card payment
   * booked at the EUR amount debited (fee not separated). Never from a CSV. */
  reviewedFx?: ReviewedFx;
  /** Fileless route only: untagged ledger transaction IDs the owner confirmed
   * are a different payment (releases wise_possible_manual_duplicate). Never from a CSV. */
  reviewedNotDuplicateOf?: number[];
  /** Fileless route only: the owner's salary-or-advance answer for an outgoing
   * transfer to a payroll recipient without a reference. Never from a CSV. */
  reviewedPayrollPurpose?: "salary" | "advance_or_other";
}

export type WiseTransferOwnershipBasis = "verified_endpoints" | "operator_approved";

/** How a transfer row's counterpart bank account was determined: own-account
 * evidence on that bank, the owner's pick among the evidenced banks
 * (counterpart_overrides), the explicit inter_account_dimension_id, or the
 * company's only other bank account. */
export type WiseCounterpartBasis = "evidence" | "owner_selected" | "explicit" | "only_other_bank";

export interface WiseTransferReview {
  wise_id: string;
  code:
    | "wise_movement_requires_review"
    | "wise_imported_row_no_longer_completed"
    | "wise_activity_csv_conflict"
    | "wise_leg_unconfirmed"
    | "wise_transfer_dimensions_unverified"
    | "wise_transfer_ownership_unverified"
    | "wise_transfer_cross_currency"
    | "wise_transfer_journal_ambiguous"
    | "wise_transfer_journal_inconsistent"
    | "wise_transfer_already_imported"
    | "wise_legacy_leg_ambiguous"
    | "wise_transfer_mapping_rejected"
    | "unused_mapping"
    | "unused_acknowledgement"
    | "unused_counterpart_override"
    | "wise_untagged_ledger_match"
    | "wise_transfer_counterpart_conflict"
    | "wise_transfer_journal_existing_elsewhere"
    | "wise_fee_journal_existing_elsewhere"
    | "wise_exact_label_possible_double_booking"
    | "not_own_transfer_conflicts_evidence"
    | "wise_fx_rate_unavailable"
    | "wise_write_outcome_pending"
    | "wise_transfer_counterpart_mirror";
  reason: string;
  source_verified: boolean;
  target_verified: boolean;
  approval_required: boolean;
  /** wise_transfer_journal_ambiguous: the same-key (±1 day) journals the row
   * could not be told apart from; wise_transfer_journal_inconsistent: the
   * journals labelled with the row's Wise ID. */
  candidate_journal_ids?: number[];
  candidates?: WiseTransferJournalCandidate[];
  /** wise_transfer_mapping_rejected / unused_mapping: the mapped journal;
   * wise_exact_label_possible_double_booking: the journal labelled with the
   * row's Wise ID (the other bookings are candidate_journal_ids and
   * ledger_transaction_ids). */
  journal_id?: number;
  /** wise_transfer_journal_ambiguous / _inconsistent: candidate journals that already book the
   * row's fee, so the fee row is held out of the plan with the review. */
  fee_held_journal_ids?: number[];
  /** wise_untagged_ledger_match / wise_exact_label_possible_double_booking:
   * the stored untagged rows that look like this one; wise_write_outcome_pending:
   * the transactions of the uncertain write. */
  ledger_transaction_ids?: number[];
  /** Counterpart holds: the own bank account dimensions the evidence points to
   * (conflict), or every other configured bank account (unresolved). */
  counterpart_candidate_dimension_ids?: number[];
  /** Counterpart holds: the other banks' stored transactions behind the hold. */
  evidence_transaction_ids?: number[];
  /** Releasable Wise-side journal holds (wise_transfer_journal_ambiguous /
   * _existing_elsewhere / wise_exact_label_possible_double_booking): every journal acknowledged_journal_holds must list
   * to release the row (all pending legs, certain and uncertain evidence, and
   * the ambiguous candidates). */
  required_acknowledgement_ids?: number[];
  /** Journals that may move this row's amount on the Wise account but cannot
   * be shown to (composite journal, or no shared currency). */
  uncertain_journal_ids?: number[];
  /** Journals that may book this row's fee leg. */
  fee_leg_journal_ids?: number[];
  /** A held transfer's fee that no listed journal books: still unbooked even when a listed
   * journal is the transfer's principal; it needs an owner-approved fee-only booking. */
  unbooked_fee?: { wise_id: string; amount: number; currency: string; document_number: string };
  /** A short acknowledged_journal_holds entry: the required journals it did not list. */
  unacknowledged_journal_ids?: number[];
}

/** These reviews concern excluded movements or existing legs. Approval never
 * authorises an additional command for the reviewed leg. */
export function wiseSeparateFollowUp(code: string): boolean {
  return code === "wise_movement_requires_review" || code === "wise_activity_csv_conflict" ||
    code === "wise_leg_unconfirmed" || code === "wise_imported_row_no_longer_completed" ||
    code === "wise_transfer_counterpart_mirror";
}

/** Unverified ownership is a plain draft. Unknown codes always block. */
export function wiseReviewBlocksApproval(code: string): boolean {
  return code !== "wise_transfer_ownership_unverified" && !wiseSeparateFollowUp(code);
}

/** One owner acknowledgement (acknowledged_journal_holds): the listed journals
 * do not book this Wise transfer. Releases a held row only when it lists every
 * required_acknowledgement_ids journal. */
export interface WiseAcknowledgedJournalHold {
  wise_id: string;
  journal_ids: number[];
}

/** One owner choice (counterpart_overrides): the own bank account a transfer
 * row goes to or from, picked among the banks its own-account evidence points
 * to. Never a fallback for a row without evidence. */
export interface WiseCounterpartOverride {
  wise_id: string;
  dimension_id: number;
}

/** One operator-reviewed journalized_transfer_ids entry. */
export interface WiseJournalizedTransferMapping {
  wise_id: string;
  journal_id: number;
}

export interface WiseTransferJournalCandidate {
  journal_id: number;
  /** The journal's source bank transaction, when it is a live row on another
   * own bank dimension. */
  counterpart_transaction_id?: number;
  /** "counterpart_bank_ref" when the journal's document_number is that bank
   * row's bank_ref_number. Informational only: it tells where the label came
   * from, not which Wise movement the journal books. */
  label_source: "counterpart_bank_ref" | "other";
}

/** Why a transfer row is imported as an ordinary payment (a plain
 * unconfirmed row, no inter-account booking): its external endpoint is
 * provably not an own account ("automatic"), or the owner listed it in
 * not_own_transfer_ids ("owner"). */
export type WiseExternalPaymentBasis = "automatic" | "owner";

/** One transfer row imported as an ordinary payment (info only, not a review). */
export interface WiseTransferTreatedAsPayment {
  wise_id: string;
  basis: WiseExternalPaymentBasis;
}

/** A row's counterparty-name client lookup (the CAMT rule, selectClientByName),
 * or for an outgoing card row without one, the client its earlier confirmed
 * payments to the same merchant consistently carry (resolveWiseCardClientFromHistory). */
export interface WiseClientResolution {
  clients_id?: number;
  match_type?: "exact_name" | "confirmed_history" | "wise_client";
  matched_client_name?: string;
  /** Internal identity evidence for activity approval, never copied into a payment payload. */
  matched_client_code?: string | null;
  /** Multiple normalized matches, or unresolved competing candidates for an activity. */
  ambiguous?: true;
  /** Activity only: the ambiguity is between substring (not exact-name) candidates. Flagged, never a hold. */
  weak?: true;
}

export interface WiseTransferDecision {
  targetDimensionId?: number;
  /** Set when targetDimensionId came from the per-row counterpart resolution. */
  counterpartBasis?: WiseCounterpartBasis;
  /** The row's counterpart cannot be determined, or evidence contradicts the
   * selected one: a hard hold, its only review; the row is not imported. */
  counterpartHold?: WiseTransferReview;
  /** The row's counterpart_overrides entry decided its counterpart (or its
   * conflict hold, for a bank the evidence does not point to). */
  counterpartOverrideApplied?: true;
  sourceVerified: boolean;
  targetVerified: boolean;
  ownershipBasis?: WiseTransferOwnershipBasis;
  review?: WiseTransferReview;
  /** The row is a payment to or from a third party, not an own transfer: no
   * targetDimensionId, ownershipBasis or review, so it is created as a plain
   * unconfirmed row. It stays a transfer candidate for every hold. */
  externalPayment?: WiseExternalPaymentBasis;
  /** not_own_transfer_ids named a row held for its counterpart: the hold
   * stays, and this review reports the conflict without binding to the row. */
  notOwnConflict?: WiseTransferReview;
}

// --- M05: strict Wise row validation -----------------------------------------

// One rejected-field shape for both importers (the CAMT definition).
export type { ImportRejectedField } from "../camt/preflight.js";

export type WisePreflightResult =
  | { ok: true; source: "wise"; rows: WiseRow[] }
  | { ok: false; source: "wise"; rejected_fields: ImportRejectedField[] };

/**
 * Fields whose VALUE is derived by validation. `id`, `status`, and `direction`
 * are deliberately absent: they are validated but stored raw, because their
 * stored bytes decide filtering eligibility and M04 identity.
 */
export interface ValidatedWiseFields {
  createdOn: string; finishedOn: string;
  sourceAmount: number; targetAmount: number;
  sourceCurrency: string; targetCurrency: string;
  sourceFeeAmount: number; targetFeeAmount: number;
  exchangeRate: number;
}

// --- Compiled commands -------------------------------------------------------

// v4 dropped the constant/always-null command fields (mutation_mode, and the
// inter-account existing_journal_id / current_journal_state /
// current_client_state): a v3 plan's digest never matches a v4 rebuild.
export const WISE_COMMAND_VERSION = "wise_import_command_v4";

export type TransactionCreatePayload = Parameters<ApiContext["transactions"]["create"]>[0];
export type TransactionConfirmPayload = Parameters<ApiContext["transactions"]["confirm"]>[1];

export interface WiseCommandBase {
  version: typeof WISE_COMMAND_VERSION;
  row_index: number;
  row_key: string;
  identity_hash: string;
  wise_id: string;
  date: string;
  transaction_type: "C" | "D";
  source_direction: "IN" | "OUT";
  booked_amount: number;
  booked_currency: string;
  source_amount: number;
  source_currency: string;
  target_amount: number;
  target_currency: string;
  exchange_rate: number;
  exchange_rate_orientation: "source_to_target";
  wise_dimension_id: number;
  depends_on: string | null;
}

/** A non-EUR main or fee row's ECB rate, resolved by the dry run and frozen
 * in the plan (execute never refetches). The create payload carries `rate` as
 * currency_rate; `eur_amount` = round(booked_amount / rate, 2), the base
 * amount the API stores. Absent on EUR rows. */
export interface WiseCommandFx {
  source: "ecb";
  /** Published decimal string, FOREIGN units per 1 EUR. */
  rate: string;
  rate_date: string;
  requested_date: string;
  series: string;
  eur_amount: number;
}

export interface MainCreateCommand extends WiseCommandBase {
  action: "main_create";
  create_payload: TransactionCreatePayload;
  fx?: WiseCommandFx;
}

export interface FeeCreateCommand extends WiseCommandBase {
  action: "fee_create_and_confirm";
  posting_account_id: number;
  posting_dimension_id: number;
  create_payload: TransactionCreatePayload;
  confirmation_distribution: TransactionConfirmPayload;
  wise_client_id: number;
  fx?: WiseCommandFx;
}

export interface InterAccountCommand extends WiseCommandBase {
  action: "inter_account";
  counterpart_dimension_id: number;
  flow_source_dimension_id: number;
  flow_target_dimension_id: number;
  posting_account_id: number;
  posting_dimension_id: number;
  ownership_basis: WiseTransferOwnershipBasis;
  client_update: { clients_id: number } | null;
  confirmation_distribution: TransactionConfirmPayload | null;
}

export type WiseImportCommand = MainCreateCommand | FeeCreateCommand | InterAccountCommand;

/** An approved own transfer an existing journal already books. Not a command:
 * nothing is written for it. The plan digest binds it, and execute re-checks
 * the journal once after all writes. */
export interface WiseAlreadyJournalizedAssertion {
  row_index: number;
  row_key: string;
  wise_id: string;
  date: string;
  booked_amount: number;
  booked_currency: string;
  source_direction: "IN" | "OUT";
  /** Absent when the row is covered by its exact Wise-ID label rather than
   * as an own transfer: ownership was never established. */
  ownership_basis?: WiseTransferOwnershipBasis;
  existing_journal_id: number;
  current_journal_state: unknown;
}

// --- Preview / execution accumulators ----------------------------------------

export interface WiseCreatedEntry {
  wise_id: string;
  date: string;
  type: string;
  source_direction: "IN" | "OUT";
  amount: number;
  description: string;
  status: string;
  api_id?: number;
  source_row?: WiseRow;
  /** Transfer rows: the counterpart bank account dimension and how it was found. */
  counterpart_dimension_id?: number;
  counterpart_basis?: WiseCounterpartBasis;
  /** Currency this row is booked in, for entries that carry no `source_row`
   * (fee rows are synthesised, not lifted from a CSV line). Presentation only —
   * the amount is already the booked figure. */
  booked_currency?: string;
  /** Non-EUR rows: the frozen ECB rate (foreign units per 1 EUR), its
   * observation date and the EUR amount the row books. */
  currency_rate?: string;
  currency_rate_date?: string;
  eur_amount?: number;
  /** The client set on the created row (create_payload.clients_id). */
  clients_id?: number;
  /** Dry run: how clients_id was found (counterparty name, earlier confirmed card payments to the merchant,
   * or Wise itself as the counterparty: the Wise client the fee rows use). */
  client_match?: "exact_name" | "confirmed_history" | "wise_client";
  matched_client_name?: string;
  /** Several clients have exactly the counterparty name: the row is created without
   * a client and needs one before it can be confirmed. */
  client_ambiguous?: true;
}

/** Why a row was skipped. Every kind but "error" is a planned, non-error skip;
 * "already_imported" / "already_journalized" mean the ledger already books it. */
export type WiseSkipKind =
  | "already_imported"
  | "already_journalized"
  | "held"
  | "unsupported_direction"
  | "dependency"
  | "error";

export interface WiseSkippedEntry {
  /** Execution failures can leave a draft. Keep its ID with the failed step. */
  failed_step?: "create" | "confirm";
  draft_id?: number;
  outcome_unknown?: true;
  transaction_id?: number;
  /** Internal canonical resource ID of a reviewed draft that stopped this batch. */
  reviewed_draft_conflict_id?: string;
  wise_id: string;
  reason: string;
  kind: WiseSkipKind;
  review_reason?: import("../banking/account-binding-refusal.js").AccountBindingRefusal;
  /** The ledger record the reason names (a transaction for already_imported,
   * else a journal): skipped_details groups the reason with it templated out. */
  record_id?: number;
  /** Set when an automatic match (not the row's own WISE: tag) kept the row
   * out of the plan: names the stored transaction or journal it was matched
   * to, so a wrong match can be undone by correcting that record. */
  auto_match?: {
    code: "wise_untagged_ledger_unique" | "wise_transfer_journal_unique_legacy";
    transaction_id?: number;
    journal_id?: number;
  };
}

export interface WiseSkippedJarRow {
  wise_id: string;
  reason: string;
  amount: number;
  date: string;
}

export interface WiseInterAccountResult {
  /** Absent for an already-journalized transfer: no Wise bank row is created. */
  api_id?: number;
  wise_id: string;
  amount: number;
  status: string;
  /** Absent for an already-journalized row covered by its exact Wise-ID label. */
  ownership_basis?: WiseTransferOwnershipBasis;
  journal_id?: number;
  orphan_project_transaction_id?: number;
  orphan_action_hint?: string;
}

export interface WiseInvoiceFixCandidate {
  row_index: number;
  wise_id: string;
  date: string;
  supplier_name: string;
  target_amount: number;
  target_currency: string;
  source_amount_eur: number;
  wise_currency_rate: number;
  invoice_id: number;
  invoice_number: string;
  invoice_currency: string;
  invoice_gross: number;
  current_base_gross?: number;
  current_currency_rate?: number;
  category: "eur_legacy_autofix";
  proposed_action: string;
  /** The correction the operator may apply by hand. Advisory only: the Wise
   * import never modifies a confirmed purchase invoice. */
  proposed_correction?: { gross_price: number };
  result?: "advisory" | "ambiguous_skipped";
  current_object_state: PurchaseInvoice;
}

/** A EUR-funded Wise payment of a confirmed unpaid foreign-currency invoice's
 * exact foreign amount. Info only: the invoice keeps its ECB rate and bank
 * reconciliation books the exchange difference. */
export interface WiseForeignInvoiceNote {
  row_index: number;
  wise_id: string;
  invoice_id: number;
  invoice_number: string;
  invoice_currency: string;
  invoice_gross: number;
  source_amount_eur: number;
  current_base_gross?: number;
  /** Set by the presenter (invoice number sandbox-wrapped). */
  message?: string;
}

export type { PurchaseInvoice };
