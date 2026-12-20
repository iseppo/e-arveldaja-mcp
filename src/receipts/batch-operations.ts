import { ownerReceiptHold, ownerReceiptKey } from "./owner-booking.js";
import { crossCheckSupplierWithRegistry } from "./registry-supplier-check.js";
import { plainFailureOutcome as fail, plainSuccessOutcome as ok, type OperationOutcome } from "../operation-outcome.js";
import type { ApiContext } from "../tools/crud-tools.js";
import type { RuntimeSafetyContext } from "../runtime-safety-context.js";
import type { ExecutionPlanInput, PlanData, PlanRecord } from "../plan-store.js";
import { canonicalPlanJson, stripUndefinedDeep } from "../plan-canonicalization.js";
import { DEFAULT_LIABILITY_ACCOUNT } from "../accounting-defaults.js";
import type { Account, PurchaseInvoice, PurchaseInvoiceItem, Transaction } from "../types/api.js";
import { reportProgress } from "../progress.js";
import { wrapUntrustedOcr } from "../mcp-json.js";
import { normalizeCompanyName } from "../company-name.js";
import { snapshotBankTransaction } from "../banking/transaction-material-snapshot.js";
import { normalizeVatValue } from "../document-identifiers.js";
import { normalizeInvoiceNumberForComparison } from "../purchase-invoice-status.js";
import { findAttachedInvoice, MAX_ATTACHMENT_CHECKS, MAX_ATTACHMENT_READS, newAttachmentCheckBudget, verifyCurrentAttachment, type AttachmentCheckBudget, type AttachmentCheckOutcome } from "./already-booked.js";
import { parseDocument } from "../document-parser.js";
import {
  creationGatingSignalWarning,
  type ExtractionConfidenceSignals,
  type InvoiceExtractionFallback,
  summarizeInvoiceExtraction,
} from "../invoice-extraction-fallback.js";
import { CATEGORY_KEYWORD_MAP, buildKeywordSuggestion } from "./booking-keywords.js";
import { computeTermDays } from "./term-days.js";
import {
  type BookingSuggestion,
  type ExtractedReceiptFields,
  type ReceiptClassification,
  type TransactionClassificationCategory,
  classifyReceiptDocument,
  computeMinOcrConfidence,
  detectReverseChargeFromText,
  extractReceiptFieldsFromText,
  hasAutoBookableReceiptFields,
  inferSupplierCountry,
  looksLikeOfferDocument,
  normalizeCounterpartyName,
  suggestBookingInternal,
} from "../tools/receipt-extraction.js";
import { resolveSupplierInternal, type SupplierResolution } from "../tools/supplier-resolution.js";
import {
  type AccountingAutoBookingRule,
  findAutoBookingRule,
} from "../accounting-rules.js";
import { buildReceiptReviewGuidance } from "../estonian-accounting-guidance.js";
import { getPurchaseArticlesWithVat } from "../tools/purchase-vat-defaults.js";
import {
  type InvoiceDuplicateMatch,
  type ReceiptBatchExecutionMode,
  type ReceiptBatchFileResult,
  type ReceiptFileInfo,
  type ReceiptFileSnapshot,
  type ReceiptProcessingContext,
} from "../tools/receipt-inbox-types.js";
import {
  prepareReceiptBatchSnapshot,
  scanReceiptFolderInternal,
} from "../tools/receipt-inbox-files.js";
import { findAlreadyBookedCandidates, findDuplicateInvoices, findInvoiceNumberMatchesAnySupplier } from "../tools/receipt-inbox-matching.js";
import { matchesPurchaseAmountDate } from "../documents/duplicate-evidence.js";
import { decimalShiftNotes } from "../ocr-decimal-shift.js";
import { loadOwnIbans } from "../tools/own-company-identity.js";
import { createAndMaybeMatchPurchaseInvoice, prepareReceiptInvoiceItems } from "../tools/receipt-inbox-booking.js";
import { ALREADY_BOOKED_STATUSES, buildReceiptBatchSummary } from "../tools/receipt-inbox-summary.js";
import { checkCurrencyEquivalent } from "../currency-equivalent-check.js";
import { resolveCompanyVatStatus, requireKnownCompanyVatStatus } from "../company-vat-status.js";
import { createDocumentInterpreter } from "../ee-documents.js";
import { limitedVatPointOfUseNote } from "../limited-vat.js";
import { isInvoiceImage, textHazardSignals } from "../tools/document-text-hazards.js";
import { groupByDigest } from "../file-digest-groups.js";
import { deriveOwnCompanyRegistryCode } from "../company-registry-code.js";
import { applyReverseChargeAutoDetection, reverseChargePhraseOnEstonianSupplier, shouldGateCreation, supplierCountryNeedsReview } from "./booking-policy.js";
import { buildExtractionConfidenceSignals } from "./extraction-signals.js";
import { buildReferencedInvoiceForPaymentReceipt, selectBatchBankTransactions } from "./payment-matching.js";
import {
  assessTravelTicketDocument, travelTicketCompanyPaidNote, travelTicketPayerCheck, travelTicketPayerReason,
  TRAVEL_TICKET_PAYER_UNPROVEN, type CompanyPaidTicketDecision, type TravelTicketAssessment,
} from "./company-paid-ticket.js";
import { decideTicketPayer } from "../documents/ticket-payer.js";
import { findTicketExistingBooking, ticketBookingAdvice, type TicketExistingBooking } from "./ticket-existing-booking.js";
import { corroboratedNumberMatch } from "./duplicate-corroboration.js";
import { resolveAutoBookingRuleTargets, resolveMergedPurchaseAccountDimension } from "./rule-targets.js";
import type {
  ReceiptBatchResult,
  ReceiptBatchRunInput,
  ReceiptScanResult,
  ReceiptScanRunInput,
} from "./types.js";

// Typed receipt batch operations. The interface references NO MCP types — inputs
// and results are plain typed data. The operation orchestrates I/O (folder byte
// snapshot binding the approved SHA-256 manifest, OCR extraction, api
// create/upload/confirm/link) and returns UNWRAPPED domain data; the presenter
// (./presenter.js) owns ALL wrapUntrustedOcr + sanitizeReceiptResultForOutput +
// the workflow/execution-contract builders + the file-reference projection.
//
// The staged-approval mechanism is preserved EXACTLY: prepareReceiptBatchSnapshot
// re-snapshots the folder bytes and throws `manifest_mismatch` (propagated to the
// adapter/framework, never swallowed) BEFORE any api mutation; create/upload
// (APPROVAL ONE) and confirm/link (APPROVAL TWO) stay distinct inside
// createAndMaybeMatchPurchaseInvoice; an ambiguous post-create failure is
// compensated (rollbackCreatedInvoice) and reported, never retried.

// P0-3: the execution-plan domain that binds a reviewed receipt-batch dry run to
// its create / create_and_confirm. The SHA-256 manifest alone proves only the
// file BYTES; the plan additionally proves the whole ACCOUNTING effect — the
// bank dimension, receipt+transaction date filters, execution effect
// (create vs create_and_confirm), every file's final supplier/booking
// projection, and the live bank-transaction state the plan intended to link.
const RECEIPT_BATCH_PLAN_DOMAIN = "receipt_batch";

// ---------------------------------------------------------------------------
// Mode resolution
// ---------------------------------------------------------------------------

export function resolveReceiptBatchExecutionMode(
  execute: boolean | undefined,
  executionMode: ReceiptBatchExecutionMode | undefined,
): { mode: ReceiptBatchExecutionMode; legacyExecuteCreate: boolean } {
  if (executionMode) {
    return { mode: executionMode, legacyExecuteCreate: false };
  }
  if (execute === true) {
    return { mode: "create", legacyExecuteCreate: true };
  }
  return { mode: "dry_run", legacyExecuteCreate: false };
}

// ---------------------------------------------------------------------------
// Receipt auto-booking-rule merge chain (batch-only)
// ---------------------------------------------------------------------------

function inferReceiptAutoBookingCategory(
  extracted: Pick<ExtractedReceiptFields, "supplier_name" | "description">,
): TransactionClassificationCategory | undefined {
  const text = `${extracted.supplier_name ?? ""} ${extracted.description ?? ""}`.toLowerCase();
  return CATEGORY_KEYWORD_MAP.find(entry =>
    entry.category !== "unknown" && (entry.receiptAutoBookingPattern ?? entry.pattern).test(text)
  )?.category;
}

function mergeReceiptAutoBookingRule(
  bookingSuggestion: BookingSuggestion | undefined,
  purchaseArticlesWithVat: Awaited<ReturnType<typeof getPurchaseArticlesWithVat>>,
  accounts: Account[],
  rule: AccountingAutoBookingRule,
  description: string,
): BookingSuggestion | undefined {
  const { article, account } = resolveAutoBookingRuleTargets(purchaseArticlesWithVat, accounts, rule);
  const baseItem = bookingSuggestion?.item;
  let changed = false;

  const mergedItem: PurchaseInvoiceItem = {
    ...(baseItem ?? {}),
    custom_title: baseItem?.custom_title ?? description,
    amount: baseItem?.amount ?? 1,
  };

  const resolvedArticleId = article?.id ?? rule.purchase_article_id;
  if (resolvedArticleId !== undefined && mergedItem.cl_purchase_articles_id !== resolvedArticleId) {
    mergedItem.cl_purchase_articles_id = resolvedArticleId;
    changed = true;
  }

  const resolvedAccountId = account?.id ?? article?.accounts_id ?? rule.purchase_account_id;
  if (resolvedAccountId !== undefined && mergedItem.purchase_accounts_id !== resolvedAccountId) {
    mergedItem.purchase_accounts_id = resolvedAccountId;
    changed = true;
  }

  const mergedPurchaseAccountDimensionsId = resolveMergedPurchaseAccountDimension(
    baseItem?.purchase_accounts_dimensions_id,
    baseItem?.purchase_accounts_id,
    resolvedAccountId,
    rule.purchase_account_dimensions_id,
  );
  if ((mergedItem.purchase_accounts_dimensions_id ?? undefined) !== mergedPurchaseAccountDimensionsId) {
    if (mergedPurchaseAccountDimensionsId === undefined) {
      delete mergedItem.purchase_accounts_dimensions_id;
    } else {
      mergedItem.purchase_accounts_dimensions_id = mergedPurchaseAccountDimensionsId;
    }
    changed = true;
  }

  if (rule.vat_rate_dropdown !== undefined && mergedItem.vat_rate_dropdown !== rule.vat_rate_dropdown) {
    mergedItem.vat_rate_dropdown = rule.vat_rate_dropdown;
    changed = true;
  }

  if (rule.reversed_vat_id !== undefined && mergedItem.reversed_vat_id !== rule.reversed_vat_id) {
    mergedItem.reversed_vat_id = rule.reversed_vat_id;
    changed = true;
  }

  const mergedSuggestedAccount = account ?? bookingSuggestion?.suggested_account;
  const mergedSuggestedArticle = article
    ? { id: article.id, name: article.name_est || article.name_eng }
    : bookingSuggestion?.suggested_purchase_article;
  const mergedLiabilityAccountId = rule.liability_account_id ?? bookingSuggestion?.suggested_liability_account_id;

  if (
    rule.liability_account_id !== undefined &&
    bookingSuggestion?.suggested_liability_account_id !== rule.liability_account_id
  ) {
    changed = true;
  }

  const hasBookingTarget = mergedItem.cl_purchase_articles_id !== undefined || mergedItem.purchase_accounts_id !== undefined;
  if (!hasBookingTarget) {
    return bookingSuggestion;
  }

  if (!changed && bookingSuggestion) {
    return bookingSuggestion;
  }

  return {
    source: "local_rules",
    matched_invoice_id: bookingSuggestion?.matched_invoice_id,
    matched_invoice_number: bookingSuggestion?.matched_invoice_number,
    suggested_account: mergedSuggestedAccount,
    suggested_purchase_article: mergedSuggestedArticle,
    suggested_liability_account_id: mergedLiabilityAccountId,
    item: mergedItem,
  };
}

function applyReceiptAutoBookingRule(
  bookingSuggestion: BookingSuggestion | undefined,
  extracted: Pick<ExtractedReceiptFields, "supplier_name" | "description">,
  context: Pick<ReceiptProcessingContext, "purchaseArticlesWithVat" | "accounts">,
): BookingSuggestion | undefined {
  if (bookingSuggestion?.source === "supplier_history") {
    return bookingSuggestion;
  }

  const normalizedSupplier = normalizeCounterpartyName(extracted.supplier_name);
  if (!normalizedSupplier) {
    return bookingSuggestion;
  }

  const inferredCategory = inferReceiptAutoBookingCategory(extracted);
  const rule = inferredCategory !== undefined
    ? findAutoBookingRule(normalizedSupplier, inferredCategory)
    : findAutoBookingRule(normalizedSupplier);
  if (!rule) {
    return bookingSuggestion;
  }

  return mergeReceiptAutoBookingRule(
    bookingSuggestion,
    context.purchaseArticlesWithVat,
    context.accounts,
    rule,
    extracted.description ?? extracted.supplier_name ?? "Receipt expense",
  );
}

// ---------------------------------------------------------------------------
// Needs-review builders (batch-only)
// ---------------------------------------------------------------------------

function maybeAddLlmFallbackNote(notes: string[], fallback: InvoiceExtractionFallback): void {
  if (!fallback.recommended) return;
  // With the #20 confidence model, `recommended` is true for any non-high
  // outcome — including medium with no missing required fields (e.g.
  // supplier_resolution_failed only). Don't emit "incomplete ()" when the
  // field list is empty; surface the confidence signals instead.
  if (fallback.missing_required_fields.length > 0) {
    const missing = fallback.missing_required_fields.join(", ");
    notes.push(`Deterministic extraction is incomplete (${missing}). Use extracted.raw_text and llm_fallback guidance instead of guessing missing fields.`);
  } else {
    const detail = fallback.confidence_signals.length > 0
      ? fallback.confidence_signals.join(", ")
      : fallback.reason;
    notes.push(`Deterministic extraction confidence is ${fallback.confidence} (${detail}). Use extracted.raw_text and llm_fallback guidance to verify before booking.`);
  }
}

function buildNeedsReviewResult(
  file: ReceiptFileInfo,
  classification: ReceiptClassification,
  extracted: ExtractedReceiptFields,
  fallback: InvoiceExtractionFallback,
  notes: string[],
  extras?: Pick<ReceiptBatchFileResult, "supplier_resolution" | "booking_suggestion" | "referenced_invoice" | "duplicate_candidates" | "duplicate_match">,
): ReceiptBatchFileResult {
  return {
    file,
    classification,
    status: "needs_review",
    extracted,
    llm_fallback: fallback,
    ...extras,
    review_guidance: buildReceiptReviewGuidance({
      classification,
      notes,
      extracted,
      llmFallback: fallback,
    }),
    notes,
  };
}

/** #4(a): every needs_review receipt names the existing invoices it may already be booked as. */
function withAlreadyBookedCandidates(context: ReceiptProcessingContext, result: ReceiptBatchFileResult): ReceiptBatchFileResult {
  if (result.status !== "needs_review" || result.extracted === undefined) return result;
  const candidates = findAlreadyBookedCandidates(context.purchaseInvoices, result.extracted, result.supplier_resolution?.client?.id);
  return candidates.length > 0 ? { ...result, already_booked_candidates: candidates } : result;
}

// ---------------------------------------------------------------------------
// Per-file OCR extraction + orchestration (batch-only, the operation core)
// ---------------------------------------------------------------------------

async function extractReceiptFields(
  snapshot: ReceiptFileSnapshot,
  ownCompanyVat?: string,
  ownCompanyRegistryCode?: string,
  ownIbans?: string[],
  ownCompanyName?: string,
): Promise<{ extracted: ExtractedReceiptFields; textHazards: ExtractionConfidenceSignals; imageSource: boolean }> {
  // Parse the immutable snapshot bytes (snapshot_path), never the live folder
  // file, so the parser and the later uploader observe byte-identical content.
  const parsedDocument = await parseDocument(snapshot.snapshot_path);
  const allTextItems = parsedDocument.result?.pages?.flatMap(page =>
    (page.textItems ?? []).map(item => ({
      ...item,
      pageNum: page.pageNum,
    }))
  );
  const extracted = await crossCheckSupplierWithRegistry(extractReceiptFieldsFromText(parsedDocument.text, snapshot.file.name, {
    ownCompanyVat,
    ownCompanyRegistryCode,
    ownIbans,
    ownCompanyName,
    textItems: allTextItems,
    minOcrConfidence: computeMinOcrConfidence(allTextItems),
    partialOcrFailure: parsedDocument.ocrPartialFailure,
  }), { ownCompanyRegistryCode, ownCompanyName });
  const imageSource = isInvoiceImage(parsedDocument, snapshot.file.name);
  return { extracted, textHazards: await textHazardSignals(parsedDocument, extracted.currency, snapshot.snapshot_path), imageSource };
}

/**
 * P2 E1: the hold note for a new supplier the registry did not name. The name
 * provenance is a diagnostic only (code-defined source / rationale, no OCR text);
 * the extracted name itself is in `extracted.supplier_name` for confirmation.
 */
function supplierNameUnverifiedNote(resolution: SupplierResolution, extracted: ExtractedReceiptFields): string {
  const entry = extracted.field_provenance?.find(candidate => candidate.field === "supplier_name");
  const diagnostic = entry
    ? ` Name provenance (diagnostic): ${entry.source}${entry.rationale ? `/${entry.rationale}` : ""}` +
      `${entry.ocr_occurrence ? ", OCR occurrence" : ""}${entry.filename_occurrence ? ", file-name occurrence" : ""}.`
    : "";
  return `Supplier auto-create refused (supplier_name_unverified): ${resolution.reason}${diagnostic} ` +
    "Confirm the extracted supplier name (extracted.supplier_name), then create the supplier with that name or book this document on its own.";
}

interface ProcessSingleReceiptOptions {
  ownCompanyVat?: string;
  ownCompanyRegistryCode?: string;
  ownIbans?: string[];
  ownCompanyName?: string;
  /** Hold the receipt: our name is unavailable and no registry code derives from our VAT. */
  ownIdentityUnavailable?: boolean;
  bankTransactions: Transaction[];
  executionMode: ReceiptBatchExecutionMode;
  legacyExecuteCreate: boolean;
  dryRun: boolean;
  consumedTransactionIds: Set<number>;
  previousResults: ReceiptBatchFileResult[];
  /** #4(b): the invoice whose current attachment is exactly this file (proven fresh), or the invoices the check left unexamined. */
  findAttached?: (snapshot: ReceiptFileSnapshot, invoiceNumber: string | undefined, gross?: number, date?: string) => Promise<AttachmentCheckOutcome>;
  /** Astra EV5B #2: whether no file of the run has examined this invoice yet (still unresolved). */
  attachmentStillUnresolved?: (invoiceId: number) => boolean;
  /** Mutation pass: the create command the reviewed plan approved for this file. */
  approvedCreate?: ApprovedCreateCommand;
  /** Mutation pass: the prepared rows + totals the reviewed plan approved for this file (preparedBookingOf). */
  approvedPreparedBooking?: PlanData;
  /** Mutation pass: the reviewed bank link for this file, or null when none was approved. */
  approvedBankTransactionId?: number | null;
  /** Mutation pass: the company bank row the reviewed plan took as proof that a travel ticket is the company's purchase. */
  approvedCompanyPaymentTransactionId?: number | null;
  /** How that row proved the ticket at review (basis and references): the same proof is required again. */
  approvedCompanyPaymentProof?: { basis: string; references: string[] } | null;
  /** Re-reads the purchase invoices and the batch's bank rows (same account and dates) past the caches, for the ticket check under the create lock. */
  refreshTicketEvidence?: () => Promise<{ purchaseInvoices: PurchaseInvoice[]; bankTransactions: Transaction[] } | undefined>;
  /** Mutation pass: the approved legal identity of a prospective (not yet existing) supplier. */
  approvedSupplierIdentity?: string;
  /** Mutation pass: supplier clients this execution created, by approved legal identity. */
  createdSupplierClientIds?: ReadonlyMap<string, number>;
}

/**
 * The legal identity a reviewed plan approved for a supplier it would create:
 * the preview client's registry code and VAT number. Undefined for an existing
 * supplier or a preview without either.
 */
function prospectiveSupplierIdentity(result: Pick<ReceiptBatchFileResult, "supplier_resolution">): string | undefined {
  const resolution = result.supplier_resolution;
  if (!resolution || resolution.client?.id !== undefined || !resolution.preview_client) return undefined;
  const code = resolution.preview_client.code?.trim() || null;
  const vat = resolution.preview_client.invoice_vat_no?.replace(/\s+/g, "").toUpperCase() || null;
  return code || vat ? JSON.stringify([code, vat]) : undefined;
}

/** The create-command identity bound by the reviewed plan (B2 mutation binding). */
interface ApprovedCreateCommand {
  invoice_number: string | null;
  gross_amount: number | null;
  supplier_client_id: number | null;
  supplier_name: string | null;
}

function createCommandOf(result: Pick<ReceiptBatchFileResult, "extracted" | "supplier_resolution">): ApprovedCreateCommand {
  return {
    invoice_number: result.extracted?.invoice_number ?? null,
    gross_amount: result.extracted?.total_gross ?? null,
    supplier_client_id: result.supplier_resolution?.client?.id ?? null,
    supplier_name: result.supplier_resolution?.client?.name ?? result.supplier_resolution?.preview_client?.name ?? null,
  };
}

/**
 * The existing duplicate-skip decision for a same-supplier invoice match: an
 * ambiguous number or supplier id, a footer-only supplier without number+gross
 * agreement, and a credit/refund word or signed amount stay in review.
 */
function duplicateDecision(
  context: ReceiptProcessingContext,
  clientId: number,
  extracted: ExtractedReceiptFields,
  signals: ExtractionConfidenceSignals,
  duplicate: InvoiceDuplicateMatch,
): { kind: "skip" } | { kind: "review"; note: string } {
  // A missing page may contain a correction or a separate invoice, even if
  // every field read on the first page matches an existing purchase invoice.
  if (signals.page_coverage_incomplete) {
    return {
      kind: "review",
      note: `Possible duplicate of purchase invoice ${duplicate.invoice_id}. Check all pages before skipping or booking it.`,
    };
  }
  // Neither a blank number nor a different one proves this is the same receipt.
  if (duplicate.reason === "supplier_amount_date" || duplicate.reason === "supplier_amount_date_other_number") {
    return {
      kind: "review",
      note: `Possible duplicate of purchase invoice ${duplicate.invoice_id} (same supplier, gross and date within 7 days, ` +
        "but no matching invoice number); check whether it is the same invoice before booking it.",
    };
  }
  // An ambiguous invoice number, or a client resolved from a contested
  // supplier id, may match the wrong existing invoice: a real, unbooked
  // invoice must not be skipped on it, so it is reviewed.
  if (extracted.invoice_number_ambiguous || extracted.supplier_identifier_ambiguous) {
    return {
      kind: "review",
      note: `Possible duplicate of purchase invoice ${duplicate.invoice_id} (${duplicate.reason}), but the document labels ` +
        (extracted.invoice_number_ambiguous
          ? "several different invoice numbers; verify which is this invoice's number before skipping or booking it."
          : "several different supplier registry codes or VAT numbers; verify the supplier before skipping or booking it."),
    };
  }
  // Suppliers can reuse numbers. A number hit anywhere in history warrants
  // review, but only one fully corroborated row can justify skipping.
  const invoice = corroboratedNumberMatch(context.purchaseInvoices, clientId, {
    ...(extracted.invoice_number !== undefined ? { invoiceNumber: extracted.invoice_number } : {}),
    ...(extracted.invoice_date !== undefined ? { date: extracted.invoice_date } : {}),
    ...(extracted.currency !== undefined ? { currency: extracted.currency } : {}),
    ...(extracted.total_gross !== undefined ? { gross: extracted.total_gross } : {}),
  });
  if (!invoice || invoice.id !== duplicate.invoice_id) {
    return {
      kind: "review",
      note: `Possible duplicate of purchase invoice ${duplicate.invoice_id}. ` +
        (extracted.supplier_from_footer_block ? "Supplier read from a footer identity block. " : "") +
        "Check the invoice number, date, gross and currency against the original before skipping or booking it.",
    };
  }
  if (signals.credit_word_present || signals.signed_amount_present) {
    return {
      kind: "review",
      note: `Possible duplicate of purchase invoice ${duplicate.invoice_id} (${duplicate.reason}), but a credit/refund word or signed amount ` +
        "means this cannot be decided as an ordinary duplicate; review the document before skipping or booking it.",
    };
  }
  return { kind: "skip" };
}

const OWN_IDENTITY_UNAVAILABLE_REASON =
  "Your own company's name could not be read from e-arveldaja (invoice settings), and your registry code could not be found " +
  "from your VAT number either, so it cannot be ruled out that this document's supplier is your own company; nothing was created. " +
  "Retry later, or choose the supplier yourself.";

/** The batch's ticket decision through the one decision point (`decideTicketPayer`, route "batch": no owner override). */
async function batchTicketDecision(
  api: ApiContext,
  supplier: SupplierResolution["client"],
  reading: TravelTicketAssessment,
  extracted: ExtractedReceiptFields,
  evidence: { purchaseInvoices: readonly PurchaseInvoice[]; bankTransactions: readonly Transaction[] },
  consumedTransactionIds: ReadonlySet<number>,
): Promise<CompanyPaidTicketDecision> {
  if (supplier?.id === undefined) return { kind: "no_evidence", reason: "supplier_unresolved" };
  const decided = await decideTicketPayer(api, {
    reading, route: "batch", text: extracted.raw_text ?? "",
    values: {
      supplierClientId: supplier.id, gross: extracted.total_gross!, date: extracted.invoice_date!,
      ...(extracted.currency ? { currency: extracted.currency } : {}),
      ...(extracted.invoice_number ? { invoiceNumber: extracted.invoice_number } : {}),
    },
    purchaseInvoices: evidence.purchaseInvoices, clients: [supplier], bankTransactions: evidence.bankTransactions, consumedTransactionIds,
  });
  if (decided.outcome === "bank_proven") {
    return { kind: "company_paid", evidence: decided.evidence, basis: decided.basis, references: [...decided.references] };
  }
  return decided.outcome === "ordinary" || decided.decision === undefined
    ? { kind: "no_evidence", reason: "no_bank_row" } : decided.decision;
}

function sharedPaymentRowNote(transactionId: number): string {
  return `Bank transaction ${transactionId} is the company payment proof of more than one travel ticket in this batch; ` +
    "one payment cannot prove two tickets, so nothing was created for this file. Check which ticket that payment was for.";
}

function payerlessTicketNote(decision: CompanyPaidTicketDecision | undefined, existing?: TicketExistingBooking): string {
  if (decision?.kind === "company_paid") return travelTicketCompanyPaidNote(decision.evidence);
  // A ticket verified as booked already is never advised to be booked again; weaker candidates are named for comparison.
  const ask = "Nothing was created: if the company paid it, book it as a purchase invoice " +
    "(or import that bank statement first and run the batch again); if you paid it yourself, book it as an owner expense.";
  return `${TRAVEL_TICKET_PAYER_UNPROVEN} ${travelTicketPayerReason(decision)} ${ticketBookingAdvice(existing, ask)}`;
}

/** The held ticket's note, naming where it already seems booked (journal or purchase invoice). */
async function heldTicketNote(
  api: ApiContext,
  context: ReceiptProcessingContext,
  extracted: ExtractedReceiptFields,
  supplier: SupplierResolution["client"],
  decision: CompanyPaidTicketDecision | undefined,
): Promise<string> {
  const existing = await findTicketExistingBooking(api, {
    ...(supplier ? { supplier } : {}),
    ...(extracted.invoice_number ? { invoiceNumber: extracted.invoice_number } : {}),
    ...(extracted.raw_text !== undefined ? { rawText: extracted.raw_text } : {}),
    ...(extracted.total_gross !== undefined ? { gross: extracted.total_gross } : {}),
    ...(extracted.currency ? { currency: extracted.currency } : {}),
    ...(extracted.invoice_date ? { date: extracted.invoice_date } : {}),
    purchaseInvoices: context.purchaseInvoices,
  });
  return payerlessTicketNote(decision, existing);
}

async function processSingleReceipt(
  api: ApiContext,
  context: ReceiptProcessingContext,
  snapshot: ReceiptFileSnapshot,
  options: ProcessSingleReceiptOptions,
): Promise<ReceiptBatchFileResult> {
  const file = snapshot.file;
  const notes: string[] = [];

  try {
    const { extracted, textHazards, imageSource } = await extractReceiptFields(
      snapshot,
      options.ownCompanyVat,
      options.ownCompanyRegistryCode,
      options.ownIbans,
      options.ownCompanyName,
    );
    const documentClassification = classifyReceiptDocument(extracted.raw_text ?? file.name, file.name, options.ownCompanyName);
    const signals = buildExtractionConfidenceSignals(extracted, {
      partialOcrFailure: extracted.partial_ocr_failure,
      minOcrConfidence: extracted.min_ocr_confidence,
      ownCompanyVat: options.ownCompanyVat,
      ownCompanyRegistryCode: options.ownCompanyRegistryCode,
    });
    Object.assign(signals, textHazards);
    // #65: name the pages not read; the signal itself holds creation (CREATION_GATING_EXTRACTION_SIGNALS).
    if (signals.page_coverage_incomplete) {
      notes.push(`page_coverage_incomplete: ${creationGatingSignalWarning("page_coverage_incomplete", signals)}`);
    }
    // #65 part 3: name the fields read with low OCR confidence; the signal itself holds creation.
    if (signals.low_field_ocr_confidence) {
      notes.push(`low_field_ocr_confidence: ${creationGatingSignalWarning("low_field_ocr_confidence", signals)}`);
    }
    const selfVatDetected = signals.self_vat_detected === true;
    const selfRegCodeDetected = signals.self_reg_code_detected === true;
    // #1: an echo-only supplier identifier (rationale coordinate_confirmed_echo)
    // is kept but UNCONFIRMED — coordinate data cannot tell a legit supplier-id
    // echo in the buyer block from a buyer-id echo in a supplier-column
    // reference line. Route it to review so the operator verifies the supplier
    // before booking, rather than trusting it as coordinate-confirmed.
    if (signals.supplier_identifier_echo_unconfirmed) {
      notes.push(
        "Supplier identifier was only kept because the same value also appears in a supplier column (echo). Coordinate data cannot confirm it is the supplier's own code — verify the supplier before booking (#1).",
      );
    }
    if (extracted.supplier_from_footer_block) {
      const supplierName = extracted.supplier_name ? wrapUntrustedOcr(extracted.supplier_name) ?? extracted.supplier_name : "(unnamed)";
      notes.push(
        `Supplier ${supplierName} was read only from a footer identity block; it is a suggestion, not a verified supplier. ` +
        "The receipt is never created from it (no new client either) and is skipped only as a duplicate of the same supplier's invoice with the same number and gross — verify the supplier before booking.",
      );
    }
    const inferredSupplierCountry = inferSupplierCountry(extracted);
    const summarize = () => summarizeInvoiceExtraction(extracted, signals, "extracted.raw_text", inferredSupplierCountry);
    const llmFallback = summarize();

    // #4(b): a file whose exact bytes are an existing invoice's current
    // attachment is already booked: decided before supplier resolution and
    // before any write, in every mode.
    const attached = options.findAttached ? await options.findAttached(snapshot, extracted.invoice_number, extracted.total_gross, extracted.invoice_date) : undefined;
    // A blank or missing own-company name is unavailable: no new supplier is
    // created without it (it is what tells the buyer's code from the supplier's).
    const ownCompanyOptions = {
      ...(options.ownCompanyVat ? { ownCompanyVat: options.ownCompanyVat } : {}),
      ...(options.ownCompanyRegistryCode ? { ownCompanyRegistryCode: options.ownCompanyRegistryCode } : {}),
      ...(options.ownIbans?.length ? { ownIbans: options.ownIbans } : {}),
      ...(options.ownCompanyName?.trim() ? { ownCompanyName: options.ownCompanyName.trim() } : {}),
      ownCompanyNameRequired: true,
    };
    // A travel ticket that names no payer is neither proven owner-paid nor proven company-paid. It is created as the
    // company's purchase only on company bank evidence; without it the batch holds it for the payer question, never
    // routing it to the owner-expense (1360) flow by default (owner, 2026-12-19).
    const ticketCheck = travelTicketPayerCheck(documentClassification, extracted.raw_text, file.name);
    const payerlessTicket = ticketCheck === "payerless";
    const ticketInvoice = ticketCheck === "invoice";
    const assessedTicket = assessTravelTicketDocument(extracted.raw_text, file.name);
    const ticketReading: TravelTicketAssessment = assessedTicket.isTicket ? assessedTicket
      : { isTicket: true, outcome: "ambiguous", reason: "classified_payerless_ticket" };
    // The bank proof and the duplicate checks must refer to the same resolved client.
    const ticketSupplier = (payerlessTicket || ticketInvoice) && !options.ownIdentityUnavailable && hasAutoBookableReceiptFields(extracted)
      ? await resolveSupplierInternal(api, context.clients, extracted, false, ownCompanyOptions)
      : undefined;
    const ticketDecision = ticketSupplier
      ? await batchTicketDecision(api, ticketSupplier.client, ticketReading, extracted,
        { purchaseInvoices: context.purchaseInvoices, bankTransactions: options.bankTransactions }, options.consumedTransactionIds)
      : undefined;
    const companyPaymentProof = ticketDecision?.kind === "company_paid"
      ? { basis: ticketDecision.basis, references: [...ticketDecision.references] } : undefined;
    const companyPayment = ticketDecision?.kind === "company_paid" ? ticketDecision.evidence : undefined;
    // One bank row proves one ticket: a later file of the run cannot take it, even when this file is held below.
    if (companyPayment) options.consumedTransactionIds.add(companyPayment.transaction_id);
    const classification: ReceiptClassification = payerlessTicket ? "purchase_invoice" : documentClassification;
    if (options.approvedCreate !== undefined && ((companyPayment?.transaction_id ?? null) !== (options.approvedCompanyPaymentTransactionId ?? null) ||
      canonicalPlanJson((companyPaymentProof ?? null) as unknown as PlanData) !== canonicalPlanJson((options.approvedCompanyPaymentProof ?? null) as unknown as PlanData))) {
      return buildNeedsReviewResult(file, classification, extracted, summarize(), [...notes,
        "The company bank row that made this travel ticket a company purchase changed after review; nothing was created. Re-run the dry run."]);
    }
    // The ticket's note says, before any hold can return, where it may already be booked (also when its total is
    // missing or another check holds it first), and names the checks that could not run.
    if (payerlessTicket || ticketInvoice) {
      notes.push(companyPayment ? payerlessTicketNote(ticketDecision)
        : await heldTicketNote(api, context, extracted, ticketSupplier?.client, ticketDecision));
    }
    // A held file, or a matched one that left nearby attached invoices unexamined, keeps its (read-only) supplier,
    // so a later file of the batch still finds it in the sibling-duplicate search (Astra EV4 B3, EV5B #2).
    const readOnlySupplier = () => classification === "purchase_invoice" && !options.ownIdentityUnavailable && hasAutoBookableReceiptFields(extracted)
      ? ticketSupplier ?? resolveSupplierInternal(api, context.clients, extracted, false, ownCompanyOptions)
      : Promise.resolve(undefined);
    if (attached?.kind === "attached") {
      const unresolvedNearby = attached.unresolved_invoice_ids;
      const nearbySupplier = unresolvedNearby.length > 0 ? await readOnlySupplier() : undefined;
      return {
        file,
        classification,
        status: "already_attached",
        extracted,
        llm_fallback: llmFallback,
        ...(unresolvedNearby.length > 0 ? {
          attachment_unresolved_sibling: {
            invoice_ids: unresolvedNearby,
            ...(nearbySupplier?.client || nearbySupplier?.preview_client ? { supplier_resolution: nearbySupplier } : {}),
          },
        } : {}),
        already_attached_to: attached.invoice,
        notes: [`Already attached: these exact file bytes are the current document of purchase invoice ${attached.invoice.invoice_id}; nothing created.`],
      };
    }
    // An eligible invoice the check could not examine may already carry these
    // bytes: unresolved, never "no match". Held in the dry run and at execute.
    if (attached?.kind === "incomplete") {
      const heldSupplier = await readOnlySupplier();
      return {
        file,
        classification,
        status: "needs_review",
        extracted,
        llm_fallback: llmFallback,
        ...(heldSupplier?.client || heldSupplier?.preview_client ? { supplier_resolution: heldSupplier } : {}),
        attachment_check_unexamined_invoice_ids: attached.unexamined_invoice_ids,
        notes: [...notes, attachmentCheckIncompleteNote(attached.unexamined_invoice_ids, attached.failed_invoice_ids, attached.store_unreadable)],
      };
    }

    if (file.file_type !== "pdf") {
      notes.push("Image receipt OCR-parsed with LiteParse.");
    }
    if (selfVatDetected) {
      notes.push(
        "Document only printed the buyer's VAT (matches active company). Supplier VAT cleared — verify supplier manually before booking (#14).",
      );
    }
    if (selfRegCodeDetected) {
      notes.push(
        "Document only printed the buyer's registry code (matches active company). Supplier reg code cleared — verify supplier manually before booking (#22).",
      );
    }

    if (classification === "owner_paid_expense_reimbursement" || classification === "purchase_invoice") {
      const hold = await ownerReceiptHold(await ownerReceiptKey(api, snapshot.sha256), api);
      if (hold) return {
        file, classification, extracted, status: hold.code === "owner_expense_already_booked" ? "skipped_duplicate" : "needs_review",
        owner_receipt_hold: hold, notes: [...notes, hold.message],
      };
    }
    if (payerlessTicket && !companyPayment) {
      maybeAddLlmFallbackNote(notes, llmFallback);
      return buildNeedsReviewResult(file, classification, extracted, llmFallback, notes, { supplier_resolution: ticketSupplier });
    }
    if (classification !== "purchase_invoice") {
      const referencedInvoice =
        classification === "payment_receipt"
          ? buildReferencedInvoiceForPaymentReceipt(extracted.invoice_number, context.purchaseInvoices, {
              ...(extracted.supplier_name ? { name: extracted.supplier_name } : {}),
            })
          : undefined;
      notes.push(
        classification === "owner_paid_expense_reimbursement"
          ? "PDF looks like an owner-paid expense receipt. Review manually before booking."
          : classification === "payment_receipt"
            ? `Document is a payment receipt${
                referencedInvoice
                  // invoice_number is OCR-derived; wrap only the interpolated
                  // fragment so it is delimited as data, consistent with how
                  // `error` is wrapped elsewhere (#9).
                  ? ` for invoice ${wrapUntrustedOcr(referencedInvoice.invoice_number) ?? referencedInvoice.invoice_number}`
                  : ""
              }, not a separate purchase invoice. Booking it would duplicate the underlying invoice — attach to the existing invoice document instead (#15).`
            : looksLikeOfferDocument(extracted.raw_text ?? "")
              ? "Document is a sales offer/quote, not an invoice."
              : "Document could not be classified as a supplier purchase invoice.",
      );
      maybeAddLlmFallbackNote(notes, llmFallback);
      return buildNeedsReviewResult(file, classification, extracted, llmFallback, notes, {
        ...(referencedInvoice ? { referenced_invoice: referencedInvoice } : {}),
      });
    }

    if (!hasAutoBookableReceiptFields(extracted)) {
      notes.push("Missing supplier name, confident invoice number, invoice date, or gross total required for auto-booking.");
      maybeAddLlmFallbackNote(notes, llmFallback);
      return buildNeedsReviewResult(file, classification, extracted, llmFallback, notes);
    }

    // #22 needs our registry code to refuse ourselves as the supplier. With
    // neither our name nor a VAT-derived code, no supplier can be trusted.
    if (options.ownIdentityUnavailable) {
      signals.supplier_resolution_failed = true;
      const reason = OWN_IDENTITY_UNAVAILABLE_REASON;
      notes.push(reason);
      const fallback = summarize();
      maybeAddLlmFallbackNote(notes, fallback);
      return buildNeedsReviewResult(file, classification, extracted, fallback, notes, {
        supplier_resolution: { found: false, created: false, requires_manual_review: true, code: "own_company_identity_unavailable", reason },
      });
    }

    const supplierResolution = ticketSupplier ?? await resolveSupplierInternal(
      api,
      context.clients,
      extracted,
      false,
      ownCompanyOptions,
    );
    if (supplierResolution.self_match_blocked) {
      notes.push(
        "Refused to resolve supplier to the active company — manual supplier resolution required (#14).",
      );
    }
    if (!supplierResolution.found) signals.supplier_resolution_failed = true;
    if (supplierResolution.code === "supplier_name_unverified") {
      notes.push(supplierNameUnverifiedNote(supplierResolution, extracted));
      const fallback = summarize();
      maybeAddLlmFallbackNote(notes, fallback);
      return buildNeedsReviewResult(file, classification, extracted, fallback, notes, {
        supplier_resolution: supplierResolution,
      });
    }
    if (!supplierResolution.client && !supplierResolution.preview_client) {
      const fallback = summarize();
      notes.push(
        (supplierResolution.code === "supplier_client_deactivated" || supplierResolution.code === "supplier_is_own_company" ||
          supplierResolution.code === "own_company_identity_unavailable") && supplierResolution.reason
          ? supplierResolution.reason
          : "Supplier could not be resolved or prepared for creation.",
      );
      maybeAddLlmFallbackNote(notes, fallback);
      return buildNeedsReviewResult(file, classification, extracted, fallback, notes, {
        supplier_resolution: supplierResolution,
      });
    }

    const visualReview = imageSource && process.env.EARVELDAJA_INVOICE_VISION === "1";
    if (visualReview) notes.push("Invoice vision review: check this scan or photo individually in book-invoice before approval. No image was shared by this batch.");

    if (supplierCountryNeedsReview(supplierResolution)) {
      const fallback = summarize();
      notes.push("Supplier country could not be inferred from IBAN, VAT number, or OCR country text. Manual review required before booking.");
      maybeAddLlmFallbackNote(notes, fallback);
      return buildNeedsReviewResult(file, classification, extracted, fallback, notes, {
        supplier_resolution: supplierResolution,
      });
    }

    const resolvedClientId = supplierResolution.client?.id;
    // Unresolved supplier: the supplier-scoped duplicate check below cannot
    // run, but the invoice may already be booked under a differently named
    // client (OCR "Anthropic, PBC @anthropic" vs client "Anthropic"). A number
    // match across suppliers is not proof (#23), so route to review instead of
    // creating.
    if (!resolvedClientId && extracted.invoice_number) {
      const numberMatches = findInvoiceNumberMatchesAnySupplier(context.purchaseInvoices, extracted.invoice_number);
      if (numberMatches.length > 0) {
        const ids = numberMatches.map(match => match.invoice_id).join(", ");
        notes.push(
          `Possible duplicate: this invoice number already exists as purchase invoice ${ids}, but the receipt's supplier ` +
          "could not be resolved to that invoice's client. If it is the same supplier, the receipt is already entered — do not " +
          "create it again; otherwise resolve the supplier and re-run. See duplicate_candidates.",
        );
        return buildNeedsReviewResult(file, classification, extracted, summarize(), notes, {
          supplier_resolution: supplierResolution,
          duplicate_candidates: numberMatches,
        });
      }
    }

    if (!resolvedClientId && options.dryRun) {
      notes.push("Dry run: supplier would need to be created before invoice creation.");
    }

    const bookingSuggestion = applyReceiptAutoBookingRule(
      resolvedClientId
      ? await suggestBookingInternal(api, context, resolvedClientId, extracted.description ?? extracted.supplier_name ?? "Receipt expense", extracted.raw_text)
      : buildKeywordSuggestion(
        context.purchaseArticlesWithVat,
        context.accounts,
        `${extracted.description ?? ""} ${extracted.supplier_name ?? ""}`,
      ),
      extracted,
      context,
    );

    if (bookingSuggestion) {
      // #6: if a recent-invoice GET rejected, the booking suggestion may be
      // based on stale history — surface the degradation note so the operator
      // knows the freshest history may be missing.
      if (bookingSuggestion.history_partial_note) {
        notes.push(bookingSuggestion.history_partial_note);
      }
      if (bookingSuggestion.history_conflict_note) {
        notes.push(bookingSuggestion.history_conflict_note);
        signals.booking_history_conflict = true;
      }
      applyReverseChargeAutoDetection(bookingSuggestion, extracted, supplierResolution, context.isVatRegistered, notes);
      const limitedVatNote = context.companyVatStatus
        ? limitedVatPointOfUseNote(context.companyVatStatus, supplierResolution.client ?? supplierResolution.preview_client)
        : undefined;
      if (limitedVatNote) notes.push(limitedVatNote);
      if (bookingSuggestion.reverse_charge_reason === "foreign_supplier_default") {
        signals.foreign_reverse_charge_default_unverified = true;
      }
      if (reverseChargePhraseOnEstonianSupplier(bookingSuggestion, supplierResolution)) {
        signals.domestic_reverse_charge_phrase_unverified = true;
      }
      signals.booking_from_history = bookingSuggestion.source === "supplier_history";
      if (
        bookingSuggestion.suggested_account?.is_fixed_asset &&
        extracted.total_gross !== undefined &&
        extracted.total_gross < 1000
      ) {
        signals.improbable_fixed_asset = true;
      }
      if (
        context.isVatRegistered &&
        detectReverseChargeFromText(extracted.raw_text) &&
        !bookingSuggestion.item.reversed_vat_id
      ) {
        signals.reverse_charge_phrase_unhandled = true;
      }
    }

    if (extracted.invoice_number) {
      const myInvoice = normalizeInvoiceNumberForComparison(extracted.invoice_number);
      const myRegCode = extracted.supplier_reg_code?.trim();
      const myVat = normalizeVatValue(extracted.supplier_vat_no);
      const myNameKey = extracted.supplier_name ? normalizeCompanyName(extracted.supplier_name) : "";
      const earlier = options.previousResults.find(prev => {
        if (!myInvoice || normalizeInvoiceNumberForComparison(prev.extracted?.invoice_number) !== myInvoice) return false;
        if (resolvedClientId && prev.supplier_resolution?.client?.id === resolvedClientId) return true;
        if (myRegCode && prev.extracted?.supplier_reg_code?.trim() === myRegCode) return true;
        if (myVat && normalizeVatValue(prev.extracted?.supplier_vat_no) === myVat) return true;
        if (myNameKey.length >= 4 && prev.extracted?.supplier_name &&
            normalizeCompanyName(prev.extracted.supplier_name) === myNameKey) return true;
        return false;
      });
      if (earlier) {
        signals.duplicate_invoice_in_batch = true;
      }
    }

    // Execute adds earlier creates to purchaseInvoices. Mirror that check in
    // the projection without manufacturing invoice IDs or changing history.
    if (options.dryRun && extracted.invoice_number && extracted.invoice_date && extracted.total_gross !== undefined) {
      const { invoice_number: number, invoice_date: date, total_gross: gross } = extracted;
      // Names can justify a duplicate review, never automatic supplier reuse.
      const siblingKey = (resolution: ReceiptBatchFileResult["supplier_resolution"]) => {
        const identity = prospectiveSupplierIdentity({ supplier_resolution: resolution });
        if (identity || resolution?.client?.id !== undefined) return identity;
        const name = normalizeCompanyName(resolution?.preview_client?.name ?? "");
        return name ? "name:" + name : undefined;
      };
      const identity = siblingKey(supplierResolution);
      // A held file still counts (Astra EV4 B3): holding one receipt never clears its sibling. So does a matched
      // file that left nearby attached invoices no file has examined since (Astra EV5B #2): one may carry this file.
      const stillUnresolved = (prev: ReceiptBatchFileResult) =>
        (prev.attachment_unresolved_sibling?.invoice_ids ?? []).filter(id => options.attachmentStillUnresolved?.(id) ?? true);
      const sibling = options.previousResults.find(prev => {
        const other = prev.extracted;
        if (!other) return false;
        if (prev.status !== "dry_run_preview" && prev.status !== "needs_review" &&
          !(prev.status === "already_attached" && stillUnresolved(prev).length > 0)) return false;
        const prevSupplier = prev.supplier_resolution ?? prev.attachment_unresolved_sibling?.supplier_resolution;
        if (resolvedClientId ? prevSupplier?.client?.id !== resolvedClientId :
          !identity || siblingKey(prevSupplier) !== identity) return false;
        if ((extracted.currency ?? "EUR").trim().toUpperCase() !== (other.currency ?? "EUR").trim().toUpperCase()) return false;
        if (!normalizeInvoiceNumberForComparison(number) || number.trim().toUpperCase().startsWith("AUTO-") ||
            other.invoice_number?.trim().toUpperCase().startsWith("AUTO-") ||
            normalizeInvoiceNumberForComparison(other.invoice_number) === normalizeInvoiceNumberForComparison(number)) return false;
        return matchesPurchaseAmountDate(other.total_gross, other.invoice_date, gross, date);
      });
      if (sibling) {
        signals.duplicate_invoice_in_batch = true;
        notes.push(`Possible duplicate of ${wrapUntrustedOcr(sibling.file.name)} in this batch (same supplier, amount and nearby date, different number). Review before booking.`);
        const siblingUnexamined = sibling.status === "already_attached" ? stillUnresolved(sibling) : sibling.attachment_check_unexamined_invoice_ids;
        if (siblingUnexamined?.length) {
          notes.push(sibling.status === "already_attached"
            ? `attachment_check_incomplete: that file is already attached to another invoice, and nearby purchase invoice(s) ${siblingUnexamined.join(", ")} were not compared with this file; ` +
              "compare their attachment with this file before booking it."
            : `attachment_check_incomplete: that file is held because purchase invoice(s) ${siblingUnexamined.join(", ")} could not be compared; ` +
              "compare their attachment with this file too before booking it.");
        }
        return buildNeedsReviewResult(file, classification, extracted, summarize(), notes, {
          supplier_resolution: supplierResolution, booking_suggestion: bookingSuggestion,
          ...(siblingUnexamined?.length ? { attachment_check_unexamined_invoice_ids: siblingUnexamined } : {}),
        });
      }
    }

    // Review every candidate even when there is no suggested purchase article.
    if (resolvedClientId && extracted.invoice_number && extracted.invoice_date && extracted.total_gross !== undefined) {
      const duplicates = findDuplicateInvoices(
        context.purchaseInvoices,
        resolvedClientId,
        extracted.invoice_number,
        extracted.invoice_date,
        extracted.total_gross,
        extracted.currency,
      );
      if (duplicates.length > 1) {
        notes.push("Several purchase invoices match the invoice number or the amount and date. Review duplicate_candidates before booking or skipping.");
        return buildNeedsReviewResult(file, classification, extracted, summarize(), notes, {
          supplier_resolution: supplierResolution,
          booking_suggestion: bookingSuggestion,
          duplicate_candidates: duplicates.map(({ invoice_id, invoice_number, create_date, gross_price }) => ({
            invoice_id, invoice_number, create_date, gross_price, client_id: resolvedClientId,
          })),
        });
      }
      const duplicate = duplicates[0];
      const decision = duplicate ? duplicateDecision(context, resolvedClientId, extracted, signals, duplicate) : undefined;
      if (duplicate && decision?.kind === "review") {
        notes.push(decision.note);
        return buildNeedsReviewResult(file, classification, extracted, summarize(), notes, {
          supplier_resolution: supplierResolution,
          booking_suggestion: bookingSuggestion,
          duplicate_match: duplicate,
        });
      }
      if (duplicate) {
        if (visualReview) return buildNeedsReviewResult(file, classification, extracted, summarize(), notes, {
          supplier_resolution: supplierResolution, booking_suggestion: bookingSuggestion, duplicate_match: duplicate,
        });
        return {
          file,
          classification,
          status: bookingSuggestion ? "skipped_duplicate" : "likely_already_booked",
          extracted,
          llm_fallback: summarize(),
          supplier_resolution: supplierResolution,
          booking_suggestion: bookingSuggestion,
          duplicate_match: duplicate,
          notes: [bookingSuggestion ? `Skipped duplicate by ${duplicate.reason}.`
            : `Likely already booked as purchase invoice ${duplicate.invoice_id} (same supplier, invoice number, date and gross); nothing created.`],
        };
      }
    }

    // An invoice-shaped ticket still gets the ordinary invoice duplicate checks above, even with no bank row.
    if (ticketInvoice && !companyPayment) {
      return buildNeedsReviewResult(file, classification, extracted, summarize(), notes, {
        supplier_resolution: supplierResolution, booking_suggestion: bookingSuggestion,
      });
    }

    if (!bookingSuggestion) {
      const fallback = summarize();
      notes.push("Could not find a purchase article / account suggestion for this receipt.");
      maybeAddLlmFallbackNote(notes, fallback);
      return buildNeedsReviewResult(file, classification, extracted, fallback, notes, {
        supplier_resolution: supplierResolution,
      });
    }

    // F-CURRENCY-EQUIVALENT: advisory cross-check of a two-currency document
    // against the supplier's invoice history and the candidate bank rows, both
    // already loaded for this run. A contradiction gates creation; the
    // extracted currency itself is never changed.
    const currencyWarning = await checkCurrencyEquivalent({
      rawText: extracted.raw_text,
      extractedCurrency: extracted.currency,
      extractedGross: extracted.total_gross,
      invoiceDate: extracted.invoice_date,
      supplierClientId: resolvedClientId,
      supplierName: supplierResolution.client?.name ?? supplierResolution.preview_client?.name,
      invoiceNumber: extracted.invoice_number,
      refNumber: extracted.ref_number,
      loadPurchaseInvoices: async () => context.purchaseInvoices,
      loadTransactions: async () => options.bankTransactions,
    });
    if (currencyWarning) {
      signals.currency_equivalent_ambiguity = true;
      notes.push(`${currencyWarning.code}: ${currencyWarning.message}`);
    }

    const preCreateSummary = summarize();
    // A folder approval cannot bind an individual visual correction. Send
    // image sources through single-document review before any supplier write.
    if (visualReview) {
      return buildNeedsReviewResult(file, classification, extracted, preCreateSummary, notes, {
        supplier_resolution: supplierResolution, booking_suggestion: bookingSuggestion,
      });
    }
    const creationGate = shouldGateCreation(preCreateSummary, options.executionMode);
    if (creationGate.gate) {
      const tense = options.dryRun ? "would be skipped" : "skipped";
      notes.push(
        `Auto-create ${tense}: confidence is ${preCreateSummary.confidence} (${creationGate.reason}). Manual review required before booking or confirming (#19).`,
      );
      return buildNeedsReviewResult(file, classification, extracted, preCreateSummary, notes, {
        supplier_resolution: supplierResolution,
        booking_suggestion: bookingSuggestion,
      });
    }

    // The pure amount checks of the booking (source gate, VAT-rate review,
    // createAndSetTotals' totals rules) run BEFORE the supplier is
    // materialized, so a receipt they hold causes no write of any kind.
    // createAndMaybeMatchPurchaseInvoice repeats them before its own create.
    const preparedAmounts = prepareReceiptInvoiceItems(
      context,
      extracted,
      bookingSuggestion,
      extracted.description ?? "Receipt expense",
    );
    if (!preparedAmounts.ok) {
      notes.push(...preparedAmounts.notes);
      return buildNeedsReviewResult(file, classification, extracted, preCreateSummary, notes, {
        supplier_resolution: supplierResolution,
        booking_suggestion: bookingSuggestion,
      });
    }

    // B2 mutation binding: the file is created only with the command the
    // reviewed plan approved; anything else stops before any supplier write.
    // The one accepted change: a supplier the plan would create was created
    // earlier in this execution (for another file) for the same approved legal
    // identity, so this file now resolves to that client.
    const liveCreate = createCommandOf({ extracted, supplier_resolution: supplierResolution });
    if (
      options.approvedCreate?.supplier_client_id === null &&
      liveCreate.supplier_client_id !== null &&
      options.approvedSupplierIdentity !== undefined &&
      options.createdSupplierClientIds?.get(options.approvedSupplierIdentity) === liveCreate.supplier_client_id
    ) {
      liveCreate.supplier_client_id = null;
    }
    // The booking actually written must be the approved one: supplier history
    // can change within this execution (an earlier receipt of the same
    // supplier was just booked) and pick other accounts or VAT treatment.
    const livePreparedBooking = preparedBookingSnapshot(preparedAmounts, extracted, bookingSuggestion, context);
    if (options.approvedPreparedBooking !== undefined &&
        canonicalPlanJson(livePreparedBooking) !== canonicalPlanJson(options.approvedPreparedBooking)) {
      return {
        file,
        classification,
        status: "failed",
        extracted,
        supplier_resolution: supplierResolution,
        notes: [...notes, "plan_drift: this file's booking rows (accounts, VAT treatment or totals) differ from the reviewed plan; nothing was written for it. Re-run the dry run."],
        error: "plan_drift: booking rows differ from the reviewed plan",
      };
    }
    if (options.approvedCreate !== undefined &&
        canonicalPlanJson(liveCreate as unknown as PlanData) !==
          canonicalPlanJson(options.approvedCreate as unknown as PlanData)) {
      return {
        file,
        classification,
        status: "failed",
        extracted,
        supplier_resolution: supplierResolution,
        notes: [...notes, "plan_drift: this file's create command (supplier, invoice number or gross) differs from the reviewed plan; nothing was written for it. Re-run the dry run."],
        error: "plan_drift: create command differs from the reviewed plan",
      };
    }

    // A ticket is created only on company bank proof, which needs a supplier that already exists with confirmed
    // purchase invoices here: never one materialized now.
    if ((payerlessTicket || ticketInvoice) && (!companyPayment || !supplierResolution.found || supplierResolution.client?.id === undefined)) {
      notes.push(`${TRAVEL_TICKET_PAYER_UNPROVEN} Its supplier must already exist here with confirmed purchase invoices before a bank payment can prove it. Nothing was created.`);
      return buildNeedsReviewResult(file, classification, extracted, summarize(), notes, { supplier_resolution: supplierResolution, booking_suggestion: bookingSuggestion });
    }

    let materializedSupplierResolution = supplierResolution;
    if (!options.dryRun && !supplierResolution.found && supplierResolution.preview_client) {
      materializedSupplierResolution = await resolveSupplierInternal(
        api,
        context.clients,
        extracted,
        true,
        ownCompanyOptions,
      );
      if (materializedSupplierResolution.self_match_blocked) {
        notes.push(
          "Refused to resolve supplier to the active company — manual supplier resolution required (#14).",
        );
      }
    }

    if (materializedSupplierResolution.self_match_blocked && !materializedSupplierResolution.found) {
      notes.push("Supplier materialization blocked: self-match detected. Manual review required.");
      const fallback = summarize();
      return buildNeedsReviewResult(file, classification, extracted, fallback, notes, {
        supplier_resolution: materializedSupplierResolution,
        booking_suggestion: bookingSuggestion,
      });
    }

    // P17: the legal-entity identity gate refused to auto-create the supplier
    // (no verified Estonian registry code, no explicit natural person, and no
    // operator attestation for a foreign registration). Create NEITHER the
    // supplier NOR the invoice — route to manual review.
    // P2 E1: the persistence-time registry lookup did not prove a file-name /
    // top-line / OCR supplier name (whatever the preview's lookup returned).
    if (
      (materializedSupplierResolution.code === "legal_entity_identity_required" ||
        materializedSupplierResolution.code === "supplier_name_unverified") &&
      !materializedSupplierResolution.found
    ) {
      notes.push(
        materializedSupplierResolution.code === "supplier_name_unverified"
          ? supplierNameUnverifiedNote(materializedSupplierResolution, extracted)
          : `Supplier auto-create refused: ${materializedSupplierResolution.reason ?? "a verified legal-entity identity is required"} Manual review required before booking.`,
      );
      const fallback = summarize();
      return buildNeedsReviewResult(file, classification, extracted, fallback, notes, {
        supplier_resolution: materializedSupplierResolution,
        booking_suggestion: bookingSuggestion,
      });
    }

    // The ticket's own evidence row stays linkable to the invoice it proves; it is reserved again afterwards.
    if (companyPayment) options.consumedTransactionIds.delete(companyPayment.transaction_id);
    const created = await createAndMaybeMatchPurchaseInvoice(
      api,
      context,
      snapshot,
      extracted,
      materializedSupplierResolution,
      bookingSuggestion,
      options.bankTransactions,
      options.executionMode,
      options.legacyExecuteCreate,
      options.consumedTransactionIds,
      options.approvedBankTransactionId,
      companyPayment?.transaction_id,
      companyPayment && companyPaymentProof ? async () => {
        // Under the create lock: the same row must prove it again, for the same reason, on fresh purchase invoices and
        // the batch's bank rows (same account and dates); only this file's own reservation is released.
        const fresh = await options.refreshTicketEvidence?.();
        if (!fresh) return `${TRAVEL_TICKET_PAYER_UNPROVEN} The bank rows or purchase invoices could not be read again just before creating it. Nothing was created.`;
        const again = await batchTicketDecision(api, ticketSupplier?.client, ticketReading, extracted, fresh, options.consumedTransactionIds);
        if (again.kind === "company_paid" && again.evidence.transaction_id === companyPayment.transaction_id &&
          again.basis === companyPaymentProof.basis && again.references.join(",") === companyPaymentProof.references.join(",")) return undefined;
        return `Travel ticket: bank transaction ${companyPayment.transaction_id}, which proved at review that the company paid it, no longer proves it ` +
          `for the same reason. ${again.kind === "company_paid" ? `Bank transaction ${again.evidence.transaction_id} fits it now.` : travelTicketPayerReason(again)} ` +
          "Nothing was created. Re-run the dry run.";
      } : undefined,
    ).finally(() => {
      if (companyPayment) options.consumedTransactionIds.add(companyPayment.transaction_id);
    });

    return {
      file,
      classification,
      status: created.status,
      extracted,
      llm_fallback: summarize(),
      ...(companyPayment ? { company_payment_evidence: companyPayment } : {}),
      ...(companyPaymentProof ? { company_payment_proof: companyPaymentProof } : {}),
      supplier_resolution: materializedSupplierResolution,
      booking_suggestion: bookingSuggestion,
      created_invoice: created.created_invoice,
      ...(created.owner_receipt_hold ? { owner_receipt_hold: created.owner_receipt_hold } : {}),
      creation_partial: created.creation_partial,
      bank_partial: created.bank_partial,
      bank_match: created.bank_match,
      ...(created.possible_duplicate_journal_ids || created.referencing_journal_ids || created.journal_reference_scan_unavailable
        ? {
            ...(created.possible_duplicate_journal_ids
              ? { possible_duplicate_journal_ids: created.possible_duplicate_journal_ids, possible_duplicate_postings: created.possible_duplicate_postings }
              : {}),
            ...(created.referencing_journal_ids
              ? {
                  referencing_journal_ids: created.referencing_journal_ids,
                  referencing_journals: created.referencing_journals,
                }
              : {}),
            ...(created.journal_reference_scan_unavailable ? { journal_reference_scan_unavailable: true } : {}),
            review_guidance: buildReceiptReviewGuidance({
              classification,
              notes: created.notes,
              extracted,
              possibleDuplicateJournalIds: created.possible_duplicate_journal_ids,
              possibleDuplicatePostings: created.possible_duplicate_postings,
              referencingJournalIds: created.referencing_journal_ids,
              journalReferenceScanUnavailable: created.journal_reference_scan_unavailable,
            }),
          }
        : {}),
      notes: [...notes, ...created.notes],
      error: created.error,
    };
  } catch (error) {
    return {
      file,
      classification: "unclassifiable",
      status: "failed",
      notes,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

// ---------------------------------------------------------------------------
// Typed operation facade
// ---------------------------------------------------------------------------

export interface ReceiptBatchOperations {
  scan(input: ReceiptScanRunInput): Promise<OperationOutcome<ReceiptScanResult>>;
  runBatch(input: ReceiptBatchRunInput): Promise<OperationOutcome<ReceiptBatchResult>>;
}

class ReceiptBatchOperationsImpl implements ReceiptBatchOperations {
  constructor(
    private readonly api: ApiContext,
    private readonly runtimeSafetyContext: RuntimeSafetyContext,
  ) {}

  async scan(input: ReceiptScanRunInput): Promise<OperationOutcome<ReceiptScanResult>> {
    const scan = await scanReceiptFolderInternal(
      input.resolvedFolderPath,
      input.fileTypes,
      input.dateFrom,
      input.dateTo,
      input.directoryAccessOptions,
    );
    return ok(scan);
  }

  async runBatch(input: ReceiptBatchRunInput): Promise<OperationOutcome<ReceiptBatchResult>> {
    // Snapshot every receipt's bytes ONCE and (for create/confirm) verify the
    // folder still matches the approved manifest before any API mutation. A drift
    // throws `manifest_mismatch` here (propagated, never swallowed).
    const snapshot = await prepareReceiptBatchSnapshot(
      input.resolvedFolderPath,
      undefined,
      input.dateFrom,
      input.dateTo,
      input.approvedManifest,
      input.directoryAccessOptions,
    );
    try {
      const scan = snapshot.scan;
      if (!input.dryRun) {
        // Execute gates writes on these reads (existing supplier / invoice
        // duplicate / bank match / intake cash-duplicate scan): re-read them
        // uncached once, before the projection pass. In-run creates are pushed
        // onto the in-memory lists, so no per-row re-read is needed.
        this.api.clients.invalidateListCache();
        this.api.purchaseInvoices.invalidateListCache();
        this.api.transactions.invalidateListCache();
        this.api.journals.invalidateListCache();
      }
      const resolvedVatStatus = await resolveCompanyVatStatus(this.api, { freshVatInfo: !input.dryRun });
      const ownCompanyVat = resolvedVatStatus.vat_number ?? undefined;
      const companyVatStatus = requireKnownCompanyVatStatus(resolvedVatStatus);
      const context: ReceiptProcessingContext = {
        clients: await this.api.clients.listAll(),
        purchaseInvoices: await this.api.purchaseInvoices.listAll(),
        purchaseArticlesWithVat: await getPurchaseArticlesWithVat(this.api),
        accounts: await this.api.readonly.getAccounts(),
        isVatRegistered: companyVatStatus === "full",
        fullVatRegistrationFrom: companyVatStatus === "full" ? resolvedVatStatus.effective_from : null,
        companyVatStatus,
      };
      const ownCompanyRegistryCode = deriveOwnCompanyRegistryCode(
        context.clients,
        ownCompanyVat,
        input.ownCompanyName,
      );
      // invoice_info failed: run only while the #22 guard keeps full strength.
      const ownIdentityUnavailable = input.ownCompanyNameUnavailable === true && ownCompanyRegistryCode === undefined;
      const ownIbans = await loadOwnIbans(this.api);
      const allTransactions = await this.api.transactions.listAll();
      const selectedTransactions = selectBatchBankTransactions(allTransactions, input.accountsDimensionsId, {
        ...(input.transactionDateFrom ? { transaction_date_from: input.transactionDateFrom } : {}),
        ...(input.transactionDateTo ? { transaction_date_to: input.transactionDateTo } : {}),
      });

      const bankTransactions = await Promise.all(selectedTransactions.map(tx => this.api.transactions.get(tx.id!)));
      // The ticket check under the create lock re-reads the same scope (account and dates) past the caches.
      const refreshTicketEvidence = async () => {
        try {
          this.api.purchaseInvoices.invalidateListCache?.();
          const purchaseInvoices = await this.api.purchaseInvoices.listAll();
          this.api.transactions.invalidateListCache?.();
          const rows = selectBatchBankTransactions(await this.api.transactions.listAll(), input.accountsDimensionsId, {
            ...(input.transactionDateFrom ? { transaction_date_from: input.transactionDateFrom } : {}),
            ...(input.transactionDateTo ? { transaction_date_to: input.transactionDateTo } : {}),
          });
          return { purchaseInvoices, bankTransactions: await Promise.all(rows.map(tx => this.api.transactions.get(tx.id!))) };
        } catch {
          return undefined;
        }
      };

      // Byte-identical files: the newest (then lowest path) is processed, the rest are skipped copies.
      const fileCopies = groupByDigest(snapshot.files.map((entry, index) => ({
        index, path: entry.relative_path, modifiedAt: entry.file.modified_at, digest: entry.sha256,
      })));

      // One per-file pass. In dry_run / projection mode it is side-effect-free
      // (createAndMaybeMatchPurchaseInvoice returns a preview before any write),
      // so it doubles as the read-only fingerprint pass at execute.
      const runLoop = async (
        executionMode: ReceiptBatchExecutionMode,
        dryRun: boolean,
        legacyExecuteCreate: boolean,
        // #4: `backfill` in the dry run and its execute projection; `approved` (mutation pass)
        // = the execute projection's per-file results, which equal the plan.
        loopOptions: {
          backfill: boolean;
          approved?: ReadonlyMap<string, ReceiptBatchFileResult>;
          approvedBankTransactionIds?: ReadonlyMap<number, number>;
        },
      ): Promise<ReceiptBatchFileResult[]> => {
        const consumedTransactionIds = new Set<number>();
        // Company bank rows a file of this pass already took as proof of a travel ticket's payment.
        const claimedPaymentRows = new Set<number>();
        const createdSupplierClientIds = new Map<string, number>();
        const results: ReceiptBatchFileResult[] = [];
        const attachmentBudget = newAttachmentCheckBudget();
        const findAttached = (fileSnapshot: ReceiptFileSnapshot, invoiceNumber: string | undefined, gross?: number, date?: string) =>
          findAttachedInvoice(this.api, context.purchaseInvoices, fileSnapshot.sha256, invoiceNumber, {
            backfill: loopOptions.backfill, budget: attachmentBudget,
            ...(gross !== undefined && date !== undefined ? { grossAndDate: { gross, date } } : {}),
          });
        for (let index = 0; index < snapshot.files.length; index++) {
          const fileSnapshot = snapshot.files[index]!;
          await reportProgress(index, snapshot.files.length);
          const keptIndex = fileCopies[index]!.duplicate_of;
          if (keptIndex !== undefined) {
            // A byte-identical copy: never extracted or booked. Its
            // classification is filled from the kept file after the loop.
            const keptPath = snapshot.files[keptIndex]!.relative_path;
            results.push({
              file: fileSnapshot.file,
              classification: "unclassifiable",
              status: "skipped_duplicate",
              duplicate_file_of: keptPath,
              notes: ["Skipped: byte-identical copy of another file in this batch (duplicate_file_of); only that file is processed."],
            });
            continue;
          }
          const approved = loopOptions.approved?.get(`${fileSnapshot.relative_path}\n${fileSnapshot.sha256}`);
          if (approved !== undefined && ALREADY_BOOKED_STATUSES.has(approved.status)) {
            // An approved exclusion is never created, resolved or uploaded,
            // even if its evidence disappeared after the execute projection;
            // the next dry run re-decides it.
            const stillAttached = approved.status !== "already_attached" || (approved.already_attached_to !== undefined &&
              await verifyCurrentAttachment(this.api, approved.already_attached_to.invoice_id, fileSnapshot.sha256) !== undefined);
            // A changed exclusion is a review item: counted and listed as such, never hidden as already booked.
            results.push(stillAttached ? approved : {
              ...approved,
              status: "needs_review",
              exclusion_changed_after_review: true,
              notes: [...approved.notes, "The attachment changed after review; nothing was created. Re-run the dry run to decide this file again."],
            });
            continue;
          }
          if (loopOptions.approved !== undefined && approved?.status !== "dry_run_preview") {
            // Execute writes only rows the reviewed plan approved as a create
            // command. Every other reviewed decision (needs_review, a skip, a
            // failure) stands, even if its cause (e.g. an unavailable scan)
            // has cleared by now; the next dry run re-decides it.
            results.push(approved ?? {
              file: fileSnapshot.file,
              classification: "unclassifiable",
              status: "needs_review",
              notes: ["Not in the reviewed projection; nothing was created. Re-run the dry run."],
            });
            continue;
          }
          const approvedPaymentRow = approved?.company_payment_evidence?.transaction_id;
          if (approvedPaymentRow !== undefined && claimedPaymentRows.has(approvedPaymentRow)) {
            results.push({ ...approved!, status: "needs_review", notes: [...approved!.notes, sharedPaymentRowNote(approvedPaymentRow)] });
            continue;
          }
          const approvedSupplierIdentity = approved?.status === "dry_run_preview" ? prospectiveSupplierIdentity(approved) : undefined;
          const processed = withAlreadyBookedCandidates(context, await processSingleReceipt(this.api, context, fileSnapshot, {
            ownCompanyVat,
            ownCompanyRegistryCode,
            ownIbans,
            ownCompanyName: input.ownCompanyName,
            ...(ownIdentityUnavailable ? { ownIdentityUnavailable: true } : {}),
            bankTransactions,
            refreshTicketEvidence,
            executionMode,
            legacyExecuteCreate,
            dryRun,
            consumedTransactionIds,
            previousResults: results,
            findAttached,
            attachmentStillUnresolved: (invoiceId: number) => !attachmentBudget.hashed.has(invoiceId),
            ...(approved !== undefined && approved.status === "dry_run_preview"
              ? { approvedCreate: createCommandOf(approved), approvedPreparedBooking: preparedBookingOf(approved, context),
                approvedBankTransactionId: loopOptions.approvedBankTransactionIds?.get(index) ?? null,
                approvedCompanyPaymentTransactionId: approved.company_payment_evidence?.transaction_id ?? null,
                approvedCompanyPaymentProof: approved.company_payment_proof ?? null }
              : {}),
            ...(approvedSupplierIdentity !== undefined ? { approvedSupplierIdentity, createdSupplierClientIds } : {}),
          }));
          const createdClientId = processed.supplier_resolution?.created ? processed.supplier_resolution.client?.id : undefined;
          if (approvedSupplierIdentity !== undefined && createdClientId !== undefined) {
            createdSupplierClientIds.set(approvedSupplierIdentity, createdClientId);
          }
          if (processed.company_payment_evidence) claimedPaymentRows.add(processed.company_payment_evidence.transaction_id);
          results.push(processed);
        }
        // One bank row proves one ticket: a plan in which two files share it holds both (dry run and projection).
        if (dryRun) {
          const rowUses = new Map<number, number>();
          for (const result of results) {
            const row = result.company_payment_evidence?.transaction_id;
            if (row !== undefined) rowUses.set(row, (rowUses.get(row) ?? 0) + 1);
          }
          for (let index = 0; index < results.length; index++) {
            const result = results[index]!;
            const row = result.company_payment_evidence?.transaction_id;
            if (row !== undefined && rowUses.get(row)! > 1) {
              results[index] = { ...result, status: "needs_review", notes: [...result.notes, sharedPaymentRowNote(row)] };
            }
          }
        }
        // Astra EV4 B3 / A4: file order must not decide. An invoice a later file's
        // candidate table proved to carry an earlier preview's bytes makes it already attached.
        if (loopOptions.backfill) {
          for (let index = 0; index < results.length; index++) {
            results[index] = withLaterAttachmentEvidence(results[index]!, snapshot.files[index]!.sha256, attachmentBudget);
          }
        }
        return results.map((result, index) => {
          const keptIndex = fileCopies[index]!.duplicate_of;
          return keptIndex === undefined ? result : { ...result, classification: results[keptIndex]!.classification };
        });
      };

      const finish = (results: ReceiptBatchFileResult[], dryRun: boolean, planHandles?: ReceiptBatchResult["planHandles"]): OperationOutcome<ReceiptBatchResult> => {
        const summary = buildReceiptBatchSummary({
          executionMode: input.executionMode,
          legacyExecuteCreate: input.legacyExecuteCreate,
          dryRun,
          scannedFiles: scan.files.length,
          skippedInvalidFiles: scan.skipped.length,
          results,
        });
        // Advisory only. Decisions, plan handles, writes and the summary are already final.
        const { interpret, unavailable: knowledgeUnavailable } = createDocumentInterpreter();
        return ok({
          mode: dryRun ? "DRY_RUN" : "EXECUTED",
          executionMode: input.executionMode,
          scan,
          results: results.map(result => {
            const knowledge = result.extracted && interpret(result.extracted, resolvedVatStatus);
            return knowledge ? { ...result, document_knowledge: knowledge } : result;
          }),
          summary,
          manifest: snapshot.manifest,
          snapshotFiles: snapshot.files.map(entry => ({ file: entry.file, sha256: entry.sha256 })),
          ...(planHandles !== undefined ? { planHandles } : {}),
          ...(knowledgeUnavailable ? { document_knowledge_unavailable: knowledgeUnavailable } : {}),
        });
      };

      if (input.dryRun) {
        // Preview + mint ONE consume-once handle PER execution effect so a
        // `create` approval can never be replayed as `create_and_confirm`.
        const results = await runLoop("dry_run", true, false, { backfill: true });
        const mintHandle = (effect: ReceiptBatchExecutionMode): string => {
          const fingerprint = computeBatchFingerprint(results, input, snapshot, bankTransactions, effect, context);
          const reviews = receiptEffectReviews(fingerprint);
          const planInput: ExecutionPlanInput = {
            normalizedArgs: fingerprint,
            sourceIdentities: snapshot.manifest.map(entry => ({ relative_path: entry.relative_path, sha256: entry.sha256 })),
            liveSnapshot: {
              accounts_dimensions_id: input.accountsDimensionsId,
              execution_effect: effect,
              files: snapshot.manifest.length,
              bank_transactions: bankTransactions.length,
            },
            commands: [{ id: `receipt-batch-${effect}`, category: `receipt_batch_${effect}`, reviewProjection: { execution_effect: effect, files: snapshot.manifest.length, receipt_effects_section: "reviews", receipt_effects_count: reviews.length } }],
            counts: { files: snapshot.manifest.length },
            totals: {},
            exclusions: [],
            reviews,
            privatePayload: {
              schema: "receipt_batch_v1",
              execution_effect: effect,
              ...(input.sourceBinding !== undefined ? { source_paths: [input.sourceBinding] } : {}),
            },
          };
          return this.runtimeSafetyContext.planStore.issue(RECEIPT_BATCH_PLAN_DOMAIN, planInput);
        };
        // A caller that discards planHandles must not consume plan-store slots:
        // the store throws at capacity instead of evicting, so leaked handles
        // take the whole approval path down with them until the TTL drains.
        if (input.mintPlanHandles === false) return finish(results, true);
        return finish(results, true, {
          create: mintHandle("create"),
          create_and_confirm: mintHandle("create_and_confirm"),
        });
      }

      // create / create_and_confirm. The manifest was already re-checked in the
      // snapshot above; now bind the full accounting effect to the reviewed plan.
      if (input.planHandle === undefined) {
        return fail("plan_handle_required", `execution_mode='${input.executionMode}' requires the plan_handle returned by the reviewed dry_run.`);
      }
      // Read-only projection pass → FRESH canonical fingerprint for the requested
      // effect. A changed bank dimension, date filter, execution effect, booking
      // rule, supplier/article/account/dimension, or live bank transaction all
      // change this fingerprint.
      // The projection repeats the dry run's backfill, so a file the dry run
      // held because the check left an invoice unexamined is held here too.
      const projection = await runLoop("dry_run", true, false, { backfill: true });
      const freshFingerprint = computeBatchFingerprint(projection, input, snapshot, bankTransactions, input.executionMode, context);

      let storedPlan;
      try {
        storedPlan = this.runtimeSafetyContext.planStore.consume(input.planHandle, RECEIPT_BATCH_PLAN_DOMAIN);
      } catch (error) {
        const code = (error as { code?: string }).code ?? "plan_handle_invalid";
        return fail(code, "The reviewed receipt-batch plan could not be consumed.");
      }
      if (canonicalPlanJson(storedPlan.normalizedArgs) !== canonicalPlanJson(freshFingerprint)) {
        return fail("plan_drift", heldFileNowDecided(storedPlan.normalizedArgs, freshFingerprint)
          ? `The receipt batch no longer matches the reviewed dry_run plan. ${RECEIPT_BATCH_HELD_FILE_DECIDED}`
          : "The receipt batch no longer matches the reviewed dry_run plan (bank dimension, date filters, execution effect, booking rule, supplier/article/account/dimension, or a live bank transaction changed). Re-run the dry_run and review again.");
      }

      // Only now mutate. The manifest already bound the file bytes; the plan bound
      // the accounting effect.
      const approved = new Map(projection.map((result, index) =>
        [`${snapshot.files[index]!.relative_path}\n${snapshot.files[index]!.sha256}`, result]));
      const approvedBankTransactionIds = new Map(receiptEffectReviews(freshFingerprint).flatMap(review =>
        typeof review.file_index === "number" && review.bank_confirmation !== null
          ? [[review.file_index, review.bank_confirmation.transaction_id] as const]
          : []));
      const results = await runLoop(input.executionMode, false, input.legacyExecuteCreate, { backfill: false, approved, approvedBankTransactionIds });
      return finish(results, false);
    } finally {
      await snapshot.cleanup();
    }
  }
}

/** plan_drift next step when a file the plan held is decided at execute (a download-capped dry run recorded ids). */
export const RECEIPT_BATCH_HELD_FILE_DECIDED = "A file the reviewed dry run held is decided now: the attachment check records the attachment ids it proved, so each dry run gets further than the last. Re-run the dry_run (it converges) and review again.";

/** A file the reviewed plan held (needs_review) has another status in the execute projection. */
function heldFileNowDecided(stored: unknown, fresh: unknown): boolean {
  type Files = { files?: Array<{ relative_path?: unknown; status?: unknown }> };
  const freshStatus = new Map(((fresh as Files).files ?? []).map(file => [file.relative_path, file.status]));
  return ((stored as Files).files ?? []).some(file => file.status === "needs_review" &&
    freshStatus.has(file.relative_path) && freshStatus.get(file.relative_path) !== "needs_review");
}

function attachmentCheckIncompleteNote(ids: readonly number[], failedIds: readonly number[], storeUnreadable: boolean): string {
  return `attachment_check_incomplete: the already-attached check could not compare this file with purchase invoice(s) ${ids.join(", ")} ` +
    `(limit: ${MAX_ATTACHMENT_CHECKS} attachment downloads and ${MAX_ATTACHMENT_READS} invoice reads per run, each invoice downloaded once` +
    (failedIds.length > 0 ? `; download failed for ${failedIds.join(", ")}` : "") +
    (storeUnreadable ? "; the recorded attachment digests could not be read" : "") +
    "); nothing was created. " +
    "Re-run the dry run: each run records the attachment ids it proved, so the next one checks the rest (it converges; " +
    "executing this plan may stop as plan_drift for that reason). Or open those invoices and compare their attachment with this file before booking it on its own.";
}

/**
 * A previewed file re-decided on what the whole run read (Astra EV4 B3, A4):
 * an invoice another file's candidate table proved to carry its bytes makes
 * it already attached, whatever the file order. (Its own unresolved
 * candidates already held it: each file's table covers every nearby invoice.)
 */
function withLaterAttachmentEvidence(result: ReceiptBatchFileResult, sha256: string, budget: AttachmentCheckBudget): ReceiptBatchFileResult {
  if (result.status !== "dry_run_preview") return result;
  const proven = [...budget.hashed.values()].filter(record => record !== null && record.sha256 === sha256 && record.base_document_files_id !== null)
    .sort((a, b) => a!.entity_id - b!.entity_id)[0];
  if (!proven || proven.base_document_files_id === null) return result;
  return {
    file: result.file,
    classification: result.classification,
    status: "already_attached",
    ...(result.extracted ? { extracted: result.extracted } : {}),
    ...(result.llm_fallback ? { llm_fallback: result.llm_fallback } : {}),
    already_attached_to: { invoice_id: proven.entity_id, base_document_files_id: proven.base_document_files_id },
    notes: [`Already attached: these exact file bytes are the current document of purchase invoice ${proven.entity_id}; nothing created.`],
  };
}

/** The prepared invoice rows + totals of a previewed receipt (null when the row is not created). */
function preparedBookingOf(
  result: ReceiptBatchFileResult,
  context: Pick<ReceiptProcessingContext, "isVatRegistered" | "purchaseArticlesWithVat">,
): PlanData {
  if (result.status !== "dry_run_preview" || !result.extracted || !result.booking_suggestion) return null;
  const prepared = prepareReceiptInvoiceItems(context, result.extracted, result.booking_suggestion, result.extracted.description ?? "Receipt expense");
  return preparedBookingSnapshot(prepared, result.extracted, result.booking_suggestion, context);
}

/**
 * The effective creation model the receipt writer sends: every prepared row
 * field (accounts, articles, VAT fields), the liability account and totals.
 */
function preparedBookingSnapshot(
  prepared: ReturnType<typeof prepareReceiptInvoiceItems>,
  extracted: ExtractedReceiptFields,
  bookingSuggestion: Pick<BookingSuggestion, "suggested_liability_account_id">,
  context: Pick<ReceiptProcessingContext, "isVatRegistered">,
): PlanData {
  if (!prepared.ok) return { held: true };
  const repairs = decimalShiftNotes(extracted);
  return stripUndefinedDeep({
    ...(repairs.length ? { ocr_decimal_shift_notes: repairs } : {}),
    // The dates the create writes (create_date = journal_date = invoice date;
    // term_days from the due date), bound and shown on the approval card.
    invoice_date: extracted.invoice_date ?? null,
    journal_date: extracted.invoice_date ?? null,
    due_date: extracted.due_date ?? null,
    term_days: computeTermDays(extracted.invoice_date, extracted.due_date),
    gross_total: prepared.grossTotal,
    vat_total: context.isVatRegistered ? extracted.total_vat ?? null : 0,
    liability_accounts_id: bookingSuggestion.suggested_liability_account_id ?? DEFAULT_LIABILITY_ACCOUNT,
    items: prepared.items,
  }) as unknown as PlanData;
}

/**
 * P0-3 canonical drift fingerprint of a receipt batch. Binds — for ONE execution
 * effect — the manifest (file bytes), folder identity, bank dimension, every date
 * filter, the create/upload/confirm/link command list, each file's final
 * supplier/booking projection, and the live bank-transaction state the plan
 * intended to link. Recomputed fresh at execute from a read-only projection pass
 * and compared against the reviewed plan; any material difference is plan_drift.
 */
function computeBatchFingerprint(
  results: ReceiptBatchFileResult[],
  input: ReceiptBatchRunInput,
  snapshot: { manifest: { relative_path: string; sha256: string }[]; files: ReceiptFileSnapshot[] },
  bankTransactions: Transaction[],
  effect: ReceiptBatchExecutionMode,
  context: Pick<ReceiptProcessingContext, "isVatRegistered" | "purchaseArticlesWithVat" | "companyVatStatus">,
): PlanRecord {
  const files: PlanData[] = results.map((result, index) => {
    // Bind the row to the actual snapshotted path, never a basename or sorted
    // manifest position (the manifest and processing order need not agree).
    const source = snapshot.files.find(entry => entry.file.path === result.file.path);
    if (!source || !snapshot.manifest.some(entry => entry.relative_path === source.relative_path && entry.sha256 === source.sha256)) {
      throw new Error("Receipt result has no matching source snapshot");
    }
    const supplier = result.supplier_resolution?.client ?? result.supplier_resolution?.preview_client;
    return stripUndefinedDeep({
      file_index: index,
      relative_path: source.relative_path,
      source_sha256: source.sha256,
      invoice_number: result.extracted?.invoice_number ?? null,
      gross_amount: result.extracted?.total_gross ?? null,
      currency: result.extracted?.currency ?? "EUR",
      supplier_identity: supplier ? {
        name: supplier.name ?? null, code: supplier.code ?? null,
        invoice_vat_no: supplier.invoice_vat_no ?? null,
        cl_code_country: supplier.cl_code_country ?? null,
        is_physical_entity: supplier.is_physical_entity ?? null,
      } : null,
      file: result.file.name,
      classification: result.classification,
      status: result.status,
      // #4: the reviewed exclusion and its evidence (execute must reproduce it).
      already_attached_to: result.already_attached_to ?? null,
      likely_booked_invoice_id: result.status === "likely_already_booked" ? result.duplicate_match?.invoice_id ?? null : null,
      supplier_client_id: result.supplier_resolution?.client?.id ?? null,
      supplier_name: result.supplier_resolution?.client?.name
        ?? result.supplier_resolution?.preview_client?.name
        ?? null,
      bank_match: result.bank_match ? {
        transaction_id: result.bank_match.candidate?.transaction_id ?? null,
        confidence: result.bank_match.candidate?.confidence ?? null,
        reasons: result.bank_match.candidate?.reasons ?? [],
        ambiguous: result.bank_match.ambiguous ?? false,
        top_confidence: result.bank_match.top_confidence ?? null,
        tied_count: result.bank_match.tied_count ?? 0,
        cross_currency: result.bank_match.candidate?.reasons.includes("exact_base_amount") && !result.bank_match.candidate.reasons.includes("exact_amount"),
      } : null,
      company_payment_transaction_id: result.company_payment_evidence?.transaction_id ?? null,
      // Tickets only (ordinary fingerprints unchanged): how that row proved it.
      ...(result.company_payment_proof ? { company_payment_proof: { basis: result.company_payment_proof.basis, references: [...result.company_payment_proof.references] } } : {}),
      approved_client_transition: result.bank_match?.candidate ? {
        from: bankTransactions.find(tx => tx.id === result.bank_match!.candidate!.transaction_id)?.clients_id ?? null,
        to: result.supplier_resolution?.client?.id ?? null,
      } : null,
      booking: result.booking_suggestion
        ? {
            article_id: result.booking_suggestion.item?.cl_purchase_articles_id ?? null,
            account_id: result.booking_suggestion.item?.purchase_accounts_id ?? null,
            dimension_id: result.booking_suggestion.item?.purchase_accounts_dimensions_id ?? null,
            liability_account_id: result.booking_suggestion.suggested_liability_account_id ?? null,
            vat_rate_dropdown: result.booking_suggestion.item?.vat_rate_dropdown ?? null,
            reversed_vat_id: result.booking_suggestion.item?.reversed_vat_id ?? null,
          }
        : null,
      // The effective VAT treatment the create would write: the prepared rows
      // and totals (folded gross vs net + input VAT, reverse charge), so a VAT
      // status change between preview and execute is plan drift.
      prepared_booking: preparedBookingOf(result, context),
    });
  });
  const bankTx: PlanData[] = bankTransactions.map(tx => stripUndefinedDeep(snapshotBankTransaction(tx)) as unknown as PlanData);
  return stripUndefinedDeep({
    schema: "receipt_batch_v1",
    execution_effect: effect,
    company_vat_status: context.companyVatStatus ?? (context.isVatRegistered ? "full" : "none"),
    folder: input.resolvedFolderPath,
    accounts_dimensions_id: input.accountsDimensionsId,
    date_from: input.dateFrom ?? null,
    date_to: input.dateTo ?? null,
    transaction_date_from: input.transactionDateFrom ?? null,
    transaction_date_to: input.transactionDateTo ?? null,
    commands: effect === "create_and_confirm"
      ? ["purchase_invoice_create", "purchase_invoice_upload", "purchase_invoice_confirm", "transaction_confirm_link"]
      : ["purchase_invoice_create", "purchase_invoice_upload"],
    manifest: snapshot.manifest.map(entry => ({ relative_path: entry.relative_path, sha256: entry.sha256 })),
    files,
    bank_transactions: bankTx,
  }) as PlanRecord;
}

/** Public approval rows use ONLY the exact values bound into the plan. */
function receiptEffectReviews(fingerprint: PlanRecord) {
  const confirm = fingerprint.execution_effect === "create_and_confirm";
  const banks = fingerprint.bank_transactions as PlanRecord[];
  return (fingerprint.files as PlanRecord[]).filter(file => file.status === "dry_run_preview").map(file => {
    const invoiceReference = `receipt:${file.file_index}:future_purchase_invoice`;
    const supplierReference = file.supplier_client_id === null ? `receipt:${file.file_index}:future_supplier` : null;
    const match = file.bank_match as PlanRecord | null;
    const bank = match ? banks.find(tx => tx.id === match.transaction_id) : undefined;
    const bankId = bank?.id;
    const eligible = confirm && match && match.ambiguous === false && typeof match.confidence === "number" && match.confidence >= 90 && !match.cross_currency && typeof bankId === "number" && bank?.status === "PROJECT" && bank.is_deleted === false && bank.trusted_direction === "outgoing" && Array.isArray(bank.invalid) && bank.invalid.length === 0;
    const clientTransition: PlanData = !eligible ? null : supplierReference !== null
      ? { from: bank.clients_id!, to_supplier_reference: supplierReference }
      : bank.clients_id === file.supplier_client_id ? null : { from: bank.clients_id!, to: file.supplier_client_id! };
    return {
      kind: "planned_receipt_effect", file_index: file.file_index!, relative_path: file.relative_path!, source_sha256: file.source_sha256!,
      invoice_reference: invoiceReference, invoice_number: file.invoice_number!,
      supplier_client_id: file.supplier_client_id!, supplier_identity: file.supplier_identity!,
      create_supplier: supplierReference !== null, supplier_reference: supplierReference,
      gross_amount: file.gross_amount!, currency: file.currency!,
      // A payerless travel ticket booked as the company's purchase: the bank row that proved it.
      ...(typeof file.company_payment_transaction_id === "number" ? { company_payment_transaction_id: file.company_payment_transaction_id } : {}),
      ...(file.company_payment_proof !== undefined ? { company_payment_proof: file.company_payment_proof } : {}),
      // The bound booking the create writes (rows with accounts, dimensions, VAT
      // fields; liability account; totals), so the owner approves the accounting
      // choices, not only the supplier and amount.
      prepared_booking: file.prepared_booking ?? null,
      create_invoice: true, upload_document: true, confirm_invoice: confirm,
      bank_confirmation: eligible ? {
        transaction_id: bankId, distribution: { related_table: "purchase_invoices", invoice_reference: invoiceReference, amount: file.gross_amount! },
        client_transition: clientTransition,
      } : null,
    };
  });
}

export function createReceiptBatchOperations(
  api: ApiContext,
  runtimeSafetyContext: RuntimeSafetyContext,
): ReceiptBatchOperations {
  return new ReceiptBatchOperationsImpl(api, runtimeSafetyContext);
}
