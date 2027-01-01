import type { RunJournalReads } from "../receipts/journal-recheck.js";
import type { Account, Client, PurchaseInvoice } from "../types/api.js";
import type { DocumentKnowledge } from "../ee-documents.js";
import type { InvoiceExtractionFallback } from "../invoice-extraction-fallback.js";
import type { BookingSuggestion, ExtractedReceiptFields, ReceiptClassification } from "./receipt-extraction.js";
import type { SupplierResolution } from "./supplier-resolution.js";
import type { ReviewGuidance } from "../estonian-accounting-guidance.js";
import type { getPurchaseArticlesWithVat } from "./purchase-vat-defaults.js";

export const FILE_TYPE_EXTENSIONS = {
  pdf: [".pdf"],
  jpg: [".jpg", ".jpeg"],
  png: [".png"],
} as const;

export const SUPPORTED_RECEIPT_EXTENSIONS = [
  ...FILE_TYPE_EXTENSIONS.pdf,
  ...FILE_TYPE_EXTENSIONS.jpg,
  ...FILE_TYPE_EXTENSIONS.png,
];

export const MAX_RECEIPT_SIZE = 50 * 1024 * 1024; // 50 MB

// Aggregate ceiling for a single receipt batch. prepareReceiptBatchSnapshot
// holds every file's bytes in memory AND on temp disk at once (to bind the
// approved SHA-256 manifest to immutable bytes), so without a batch-wide bound
// a pathological folder could exhaust memory/disk. Realistic monthly receipt
// folders are far below this; oversized batches are refused with a clear
// message to split them rather than risking an OOM.
export const MAX_RECEIPT_BATCH_TOTAL_SIZE = 256 * 1024 * 1024; // 256 MB

export const RECEIPT_BATCH_EXECUTION_MODES = ["dry_run", "create", "create_and_confirm"] as const;

export type FileType = keyof typeof FILE_TYPE_EXTENSIONS;
export type ReceiptBatchExecutionMode = typeof RECEIPT_BATCH_EXECUTION_MODES[number];

export type ReceiptBatchStatus =
  | "matched"
  | "created"
  | "skipped_duplicate"
  | "needs_review"
  | "failed"
  | "dry_run_preview"
  /** #4(b): the file's exact bytes are the current attachment of an existing purchase invoice; nothing created. */
  | "already_attached"
  /** #4(c): an existing invoice of the same supplier with the same number, date and gross; nothing created. */
  | "likely_already_booked";

export interface ReceiptFileInfo {
  name: string;
  path: string;
  extension: string;
  file_type: FileType;
  size_bytes: number;
  modified_at: string;
}

export interface ReceiptScanResult {
  files: ReceiptFileInfo[];
  skipped: Array<{ name: string; reason: string }>;
  folder_path: string;
  total_candidates: number;
}

export interface ReceiptApprovedManifestEntry {
  relative_path: string;
  sha256: string;
}

export interface ReceiptFileSnapshot {
  file: ReceiptFileInfo;
  relative_path: string;
  sha256: string;
  bytes: Buffer;
  snapshot_path: string;
}

export interface ReceiptBatchSnapshot {
  scan: ReceiptScanResult;
  files: ReceiptFileSnapshot[];
  manifest: ReceiptApprovedManifestEntry[];
  cleanup(): Promise<void>;
}

export interface TransactionMatchCandidate {
  transaction_id: number;
  amount: number;
  date: string;
  bank_account_name?: string | null;
  description?: string | null;
  confidence: number;
  reasons: string[];
}

export interface InvoiceDuplicateMatch {
  reason: "supplier_invoice_number" | "supplier_amount_date" | "supplier_amount_date_other_number";
  invoice_id: number;
  invoice_number: string;
  create_date: string;
  gross_price?: number;
}

/** An existing purchase invoice a needs_review receipt may already be booked as (ids and amounts only). */
export interface AlreadyBookedCandidate {
  invoice_id: number;
  reason: InvoiceDuplicateMatch["reason"] | "invoice_number_any_supplier";
  gross_price?: number;
}

/** A live purchase invoice matching the number or competing on supplier, amount and date. */
export interface InvoiceNumberCandidate {
  invoice_id: number;
  invoice_number: string;
  client_id: number;
  client_name?: string;
  gross_price?: number;
  create_date: string;
}

export interface ReceiptProcessingContext {
  clients: Client[];
  purchaseInvoices: PurchaseInvoice[];
  purchaseArticlesWithVat: Awaited<ReturnType<typeof getPurchaseArticlesWithVat>>;
  accounts: Account[];
  isVatRegistered: boolean;
  fullVatRegistrationFrom?: string | null;
  /** The company VAT status (src/company-vat-status.ts); drives the KMS § 21 advisory note only. */
  companyVatStatus?: "none" | "limited" | "full";
  /** Execute only (P4): the run's whole journal read; each create rechecks only the dates around its receipt. */
  runJournals?: RunJournalReads;
}

export interface ReceiptBatchFileResult {
  owner_receipt_hold?: import("../receipts/owner-booking.js").OwnerReceiptHold;
  /** needs_review only: a travel ticket held until the owner says who paid it (the notes list possible matches). */
  travel_ticket_hold?: { code: "travel_ticket_payer_unproven" };
  /**
   * needs_review only (dry run and execute): the supplier's recent confirmed invoices came in as e-invoices, so this
   * one is probably waiting in the e-invoice inbox. No batch acknowledgement: the owner books it with a single-document tool.
   */
  einvoice_supplier_hold?: { code: "supplier_sends_einvoices"; einvoice_invoice_ids: number[]; owner_sentence_et: string };
  file: ReceiptFileInfo;
  classification: ReceiptClassification;
  status: ReceiptBatchStatus;
  /** dry_run_preview only: why create_and_confirm would leave this receipt for review, creating nothing (mode create still makes the draft). */
  confirm_hold?: string;
  extracted?: ExtractedReceiptFields;
  /** Optional layout and VAT guidance, added after booking decisions. */
  document_knowledge?: DocumentKnowledge;
  llm_fallback?: InvoiceExtractionFallback;
  supplier_resolution?: SupplierResolution;
  booking_suggestion?: BookingSuggestion;
  duplicate_match?: InvoiceDuplicateMatch;
  duplicate_candidates?: InvoiceNumberCandidate[];
  /** needs_review only: existing purchase invoices this receipt may already be booked as. */
  already_booked_candidates?: AlreadyBookedCandidate[];
  /** Journals that may already book this receipt's cash outflow; the row is held as needs_review. */
  possible_duplicate_journal_ids?: number[];
  /** One journal may have both a matching EUR amount and another posting with unknown valuation. */
  possible_duplicate_postings?: Array<{ journal_id: number; dimension_id: number | null; amount: number | null }>;
  /** Live journals whose document_number or title already carries this invoice number; the row is held as needs_review. */
  referencing_journal_ids?: number[];
  /** The journal reference scan was unavailable twice, so the row is held as needs_review (re-run, or book it on its own). */
  journal_reference_scan_unavailable?: boolean;
  /**
   * `attachment_check_incomplete`: purchase invoices of the file's own candidate table the already-attached check
   * left unexamined (run download budget spent, or a failed read); the row is held as needs_review in the dry run and at execute (re-run the dry run, which checks the rest, or compare).
   */
  attachment_check_unexamined_invoice_ids?: number[];
  /**
   * Internal (not presented, not in the plan fingerprint), already_attached only: candidates of this file's own table
   * left unexamined (budget or a failed read), and the file's read-only supplier (Astra EV5B #2). A later
   * sibling receipt is held on those still unresolved.
   */
  attachment_unresolved_sibling?: { invoice_ids: number[]; supplier_resolution?: SupplierResolution };
  /** Detail of `referencing_journal_ids`; document_number / title are raw journal text, wrapped at output. */
  referencing_journals?: Array<{
    journal_id: number;
    matched_field: "document_number" | "title";
    document_number: string | null;
    title: string | null;
  }>;
  bank_partial?: ReceiptBankPartial;
  /** Known POST with failed follow-up, or POST with unknown commitment. Never authorizes retry. */
  creation_partial?: {
    created_invoice_id?: number;
    mutation_occurred?: true;
    mutation_may_have_occurred?: true;
    automatic_retry_forbidden: true;
    cleanup: import("../api/purchase-invoices.api.js").CreatedDraftCleanup;
    follow_up: import("../mutation-outcome.js").MutationCause & { upstream_detail?: string };
    cleanup_error?: import("../mutation-outcome.js").MutationCause & { upstream_detail?: string };
  };
  created_invoice?: {
    id?: number;
    number: string;
    status?: string;
    confirmed?: boolean;
    uploaded_document?: boolean;
  };
  bank_match?: {
    ambiguous?: boolean;
    top_confidence?: number;
    tied_count?: number;
    candidate?: TransactionMatchCandidate;
    linked?: boolean;
    confirmed_transaction_id?: number;
  };
  referenced_invoice?: {
    invoice_number: string;
    matched: boolean;
    matched_invoice_id?: number;
    ambiguity_reason?: string;
  };
  /**
   * Set on a byte-identical copy (same sha256) of another file in this batch:
   * the kept file's relative path (wrapped at output). The copy is
   * `skipped_duplicate`, never extracted or booked.
   */
  duplicate_file_of?: string;
  /** `already_attached`: the invoice whose current attachment has these exact bytes (fresh check this run). */
  already_attached_to?: { invoice_id: number; base_document_files_id: number };
  /** Execute only (status `needs_review`): the reviewed exclusion no longer held at mutation time; nothing was created, the next dry run re-decides. */
  exclusion_changed_after_review?: true;
  notes: string[];
  error?: string;
  review_guidance?: ReviewGuidance;
}

export interface ReceiptBatchSummary {
  execution_mode: ReceiptBatchExecutionMode;
  legacy_execute_create: boolean;
  dry_run: boolean;
  scanned_files: number;
  skipped_invalid_files: number;
  created: number;
  matched: number;
  skipped_duplicate: number;
  failed: number;
  needs_review: number;
  /** needs_review rows held because the cash outflow may already be booked by a journal. */
  possible_duplicate_review: number;
  /** needs_review rows held because a live journal already references the invoice number. */
  referenced_by_journal_review: number;
  dry_run_preview: number;
  /** skipped_duplicate rows that are byte-identical copies of another file in the batch. */
  duplicate_file_count: number;
  /** Present when > 0: files already attached to an existing purchase invoice (#4b). */
  already_attached?: number;
  /** Present when > 0: files matching an existing invoice by supplier, number, date and gross (#4c). */
  likely_already_booked?: number;
}
export type ReceiptBankPartial = import("../banking/confirmation-outcome.js").BankConfirmationPartial;
