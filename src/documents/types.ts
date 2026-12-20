import type { CompactReviewItem, CompactWarning, OperationOutcome } from "../operation-outcome.js";
import type { PlanData, PlanRecord } from "../plan-store.js";
import type { Resolution } from "../resolution/types.js";
import type { SupplierRef } from "../resolution/supplier-default-resolution.js";
import type { ExtractedReceiptFields } from "../tools/receipt-extraction.js";
import type { DocumentKnowledge, DocumentKnowledgeUnavailable } from "../ee-documents.js";
import type { ExtractionConfidenceSignals, InvoiceExtractionFallback } from "../invoice-extraction-fallback.js";
import type { FileInputSnapshot, FileInputSource } from "../file-input-snapshot.js";
import type { BookingSuggestionCore } from "./booking-suggestion.js";
import type { DuplicatePostingCandidate, DuplicatePostingScanResult, DuplicatePostingSuspect } from "../bank-posting-duplicate-guard.js";
import type { JournalReferenceScanResult } from "../journal-reference-scan.js";
import type { ApiResponse, PurchaseInvoice } from "../types/api.js";

// Typed accounting-document operations (Task 13, PR 8B). The interface
// references NO MCP types — inputs and results are plain typed, UNWRAPPED
// domain data. The guided façade (src/guided/process-accounting-document.ts) is
// the SOLE wrapUntrustedOcr site (F-RESOLVER-FACADE-WRAP); nothing here wraps.
// The compact preview carries NO raw OCR — `raw_text` is omitted from the
// extracted fields (full text only via the advanced/detail path).

/** Operator-supplied overrides threaded into prepare (all optional). */
export interface AccountingDocumentOverrides {
  readonly supplier_client_id?: number;
  readonly currency?: string;
  readonly currency_rate?: number;
  readonly base_net_price?: number;
  readonly base_vat_price?: number;
  readonly base_gross_price?: number;
  readonly is_physical_entity?: boolean;
  readonly foreign_identity_attested?: boolean;
  readonly country?: string;
  readonly notes?: string;
}

/** The FINAL reviewed booking fields. When supplied to prepare, the server
 * computes the canonical effective write model (supplier canonical name, items
 * after parse/desandbox/VAT defaults, defaults applied) and binds its
 * fingerprint into the create plan. The same shape is required at create so
 * the fingerprint can be recomputed fresh and drift-compared. */
export interface AccountingDocumentBookingFields {
  readonly supplierClientId: number;
  readonly invoiceNumber: string;
  readonly invoiceDate: string;
  readonly journalDate: string;
  readonly termDays: number;
  readonly items: unknown;
  readonly vatPrice?: number;
  readonly grossPrice?: number;
  readonly liabilityAccountsId?: number;
  readonly notes?: string;
  readonly refNumber?: string;
  readonly bankAccountNo?: string;
  readonly currency?: string;
  readonly currencyRate?: number;
  readonly baseNetPrice?: number;
  readonly baseVatPrice?: number;
  readonly baseGrossPrice?: number;
  readonly blockOnDuplicate?: boolean;
  /** Explicit acknowledgement that the supplier reuses this invoice number
   * (e.g. across years): an exact live supplier+number match becomes a warning
   * instead of a blocker. Bound into the plan fingerprint. Default false. */
  readonly allowDuplicateInvoiceNumber?: boolean;
  /** Required for travel tickets. Only the owner can confirm company payment. Bound at prepare and repeated at create. */
  readonly companyPaidTicketConfirmed?: boolean;
}

export interface PrepareAccountingDocumentInput {
  readonly source: FileInputSource;
  /** Request document evidence for extraction only. Never part of a booking. */
  readonly includeSourceText?: boolean;
  /** ADDITIVE (guided façade): an immutable snapshot captured ONCE upstream
   * under the receipt_input operation. When present it is threaded by identity
   * so the op does not read the source a second time. */
  readonly snapshot?: FileInputSnapshot;
  readonly overrides?: AccountingDocumentOverrides;
  /** FINAL reviewed booking fields. Absent ⇒ extraction-only preview (NO create
   * plan handle is issued). Present ⇒ the server computes and binds the
   * canonical effective booking model and issues the create plan handle. */
  readonly booking?: AccountingDocumentBookingFields;
}

/** Compact extraction summary — carries NO raw OCR text. */
export interface DocumentExtraction {
  readonly document_knowledge?: DocumentKnowledge;
  readonly document_knowledge_unavailable?: DocumentKnowledgeUnavailable;
  readonly image_source?: true;
  readonly source_sha256: string;
  readonly page_count: number;
  readonly min_ocr_confidence?: number;
  readonly partial_ocr_failure?: boolean;
  readonly confidence_signals: ExtractionConfidenceSignals;
  /** Structured extracted fields with `raw_text` OMITTED (no raw OCR in compact). */
  readonly fields: Omit<ExtractedReceiptFields, "raw_text">;
  readonly llm_fallback: InvoiceExtractionFallback;
  readonly warnings: string[];
}

export interface DocumentVatValidation {
  readonly valid: boolean;
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
  readonly summary?: Record<string, unknown>;
}

export interface AccountingDocumentPreview {
  /** Optional untrusted parser output. The presenter must cap and sandbox it. */
  readonly sourceText?: string;
  readonly extraction: DocumentExtraction;
  readonly vatValidation: DocumentVatValidation;
  /** Three-way supplier resolution — resolved (unique) / ambiguous / not_found. */
  readonly supplierResolution: Resolution<SupplierRef>;
  /** Duplicate detection result (UNWRAPPED supplier names). */
  readonly duplicate: Record<string, unknown>;
  /** suggest_booking core — present ONLY when the supplier resolved uniquely. */
  readonly proposedBooking?: BookingSuggestionCore;
  /** Cross-mechanism intake cash-duplicate suspects (advisory). */
  readonly possibleDuplicatePostings?: readonly DuplicatePostingSuspect[];
  readonly blockers: readonly CompactReviewItem[];
  readonly warnings: readonly CompactWarning[];
  /** Public, review-only plan projection (no private fingerprint). */
  readonly planProjection: PlanData;
  /** The canonical `Ostukorvi/tellimuse nr: <value>` notes line derived from the
   * document (UNWRAPPED document text); a bound booking's notes carry it. */
  readonly orderReferenceNote?: string;
  /** Present ONLY when the prepare bound the final booking fields — an
   * extraction-only preview is NOT create approval and mints no handle. */
  readonly planHandle?: string;
  /** The canonical effective booking model the plan fingerprint binds —
   * the exact write model create will execute. Present only with booking.
   * `supplier_identifier_acknowledged` records the printed identifier the
   * booking supplier carries when it acknowledged contested supplier ids. */
  readonly bookingProjection?: PlanRecord & { readonly supplier_identifier_acknowledged?: SupplierIdentifierAcknowledgement };
}

/** The document-printed identifier an explicit booking supplier carries, when
 * it acknowledges `supplier_identifier_ambiguous`. */
export interface SupplierIdentifierAcknowledgement {
  readonly client_id: number;
  readonly matched: "reg_code" | "vat_no";
  readonly identifier: string;
}

/** Create input: the SAME booking fields the prepare bound (the server
 * recomputes the canonical effective model from them and drift-compares it
 * against the consumed plan — the caller JSON is never authoritative). */
export interface ExecuteAccountingDocumentInput extends AccountingDocumentBookingFields {
  readonly source: FileInputSource;
  readonly snapshot?: FileInputSnapshot;
  readonly planHandle: string | undefined;
  /** SHA-256 the caller echoes from prepare; re-verified against the bytes. */
  readonly sourceSha256: string;
}

export interface AccountingDocumentExecution {
  readonly createdInvoiceId: number;
  readonly documentUploaded: boolean;
  readonly result: PurchaseInvoice;
  readonly readbackMismatch?: readonly string[];
  readonly draftReadbackUnavailable?: true;
  /** STRUCTURED, UNWRAPPED duplicate-scan data. The façade formats it into
   * warning lines and wraps the untrusted journal titles with wrapUntrustedOcr
   * (F-RESOLVER-FACADE-WRAP) — the op never embeds a raw title into a string. */
  readonly duplicateScan: DuplicatePostingScanResult & { skipped_no_eur_amount?: boolean };
  readonly duplicateCandidate: DuplicatePostingCandidate;
  readonly possibleDuplicatePostings?: readonly DuplicatePostingSuspect[];
  /** Live journals already referencing the invoice number (advisory; hits carry raw journal text). */
  readonly journalReferenceScan: JournalReferenceScanResult;
  /** Travel tickets use comparison-only journal advice, including after draft creation. */
  readonly travelTicket?: true;
  /** The supplier's recent confirmed invoices that came in as e-invoices (advisory `supplier_sends_einvoices`). */
  readonly einvoiceInvoiceIds?: readonly number[];
  /** Live invoices the create went ahead despite (allow_duplicate_invoice_number): same number, or same gross and nearby date under another number. */
  readonly duplicateInvoiceAcknowledged?: {
    readonly kind: "number" | "amount_date_other_number";
    readonly existingInvoiceIds: readonly number[];
  };
  /** SECOND plan minted for the SEPARATE confirm/link step — NEVER auto-run. */
  readonly confirmPlan?: {
    readonly planHandle: string;
    readonly invoiceId: number;
  };
}

/** Input for the SEPARATE confirm/link step. The handle binds the reviewed
 * actual draft; confirm reads it fresh without re-extracting the source. */
export interface ConfirmAccountingDocumentInput {
  /** The confirm plan handle minted at create time. Consume-once; NOT approval. */
  readonly planHandle: string | undefined;
  /** Optional: the handle binds the invoice; a given id must equal it. */
  readonly invoiceId: number | undefined;
  /** The owner's "not a duplicate" for exactly the ids a duplicate refusal's confirm_plan named. */
  readonly acknowledgedDuplicateInvoiceIds?: readonly number[];
}

export interface AccountingDocumentConfirmation {
  readonly confirmedInvoiceId: number;
  readonly status: string;
  readonly mutationOccurred: true;
  /** Raw register-endpoint response (UNWRAPPED). */
  readonly result: ApiResponse;
  /** Draft supplier name read back from the registered invoice for the confirm
   *  receipt. UNWRAPPED domain value — the façade wraps it (an OCR-created
   *  client name is untrusted). Omitted (undefined) if the best-effort read-back
   *  failed — an advisory echo must never fail a completed registration. */
  readonly echoedSupplierName?: string;
  /** Draft gross (invoice `gross_price`, the invoice-currency face value) read
   *  back for the confirm receipt. Labelled by `echoedCurrency`. Omitted if the
   *  read-back failed or the field was absent. */
  readonly echoedGross?: number;
  /** Invoice currency (`cl_currencies_id`) read back for the confirm receipt, so
   *  `echoedGross` is never an unlabelled number. Omitted if the read-back
   *  failed. */
  readonly echoedCurrency?: string;
  /** EUR-settled gross (`base_gross_price`) read back for the confirm receipt —
   *  the figure the ledger actually moves. Only meaningful when the invoice is
   *  non-EUR (for an EUR invoice it equals `echoedGross`). Omitted if the
   *  read-back failed or the field was absent. */
  readonly echoedBaseGross?: number;
}

export interface AccountingDocumentOperations {
  prepare(input: PrepareAccountingDocumentInput): Promise<OperationOutcome<AccountingDocumentPreview>>;
  create(input: ExecuteAccountingDocumentInput): Promise<OperationOutcome<AccountingDocumentExecution>>;
  confirmDraft(input: ConfirmAccountingDocumentInput): Promise<OperationOutcome<AccountingDocumentConfirmation>>;
}
