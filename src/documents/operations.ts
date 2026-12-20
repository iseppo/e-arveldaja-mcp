import { crossCheckSupplierWithRegistry } from "../receipts/registry-supplier-check.js";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { issueConfirmPlan, planConfirmDuplicateBinding } from "../purchase-invoice-confirm-plan.js";
import { plainFailureOutcome as fail, plainSuccessOutcome as ok, type CompactReviewItem, type CompactWarning, type OperationOutcome } from "../operation-outcome.js";
import type { ExecutionPlanInput, PlanData, PlanRecord } from "../plan-store.js";
import type { ApiContext } from "../tools/crud-tools.js";
import type { RuntimeSafetyContext } from "../runtime-safety-context.js";
import {
  assertFileInputSnapshotIdentity,
  captureFileInputSnapshot,
  FileInputSnapshotError,
  planBoundFileReference,
  type FileInputSnapshot,
  type FileInputSource,
} from "../file-input-snapshot.js";
import { FILE_REFERENCE_OPERATIONS } from "../file-reference-store.js";
import { sanitizeUploadFileName } from "../file-validation.js";
import { parseDocument, type ParsedDocument } from "../document-parser.js";
import {
  computeMinOcrConfidence,
  extractOrderReferences,
  mixedVatRateLinesText,
  extractReceiptFieldsFromText,
  inferSupplierCountry,
  type ExtractedReceiptFields,
} from "../tools/receipt-extraction.js";
import { appendOrderReferenceNote, orderReferenceNoteLine } from "../order-reference-note.js";
import { isRecord } from "../record-utils.js";
import { CREATION_GATING_EXTRACTION_SIGNALS, CREATION_GATING_SIGNAL_WARNINGS, creationGatingSignalWarning, summarizeInvoiceExtraction, WRONG_COMPANY_SIGNALS } from "../invoice-extraction-fallback.js";
import { checkCurrencyEquivalent } from "../currency-equivalent-check.js";
import { decimalShiftWarning } from "../ocr-decimal-shift.js";
import { isOwnCompanyClient, resolveOwnCompanyIdentifiers } from "../tools/own-company-identity.js";
import { normalizeCompanyName } from "../company-name.js";
import { buildExtractionConfidenceSignals } from "../receipts/extraction-signals.js";
import { isInvoiceImage, pageCoverageGap, textHazardSignals } from "../tools/document-text-hazards.js";
import { resolveSupplierDefault } from "../resolution/supplier-default-resolution.js";
import { computeBookingSuggestion } from "./booking-suggestion.js";
import { parsedBuyerMismatch, textItemsWithPageNums } from "./buyer-evidence.js";
import { logDocumentPurchaseInvoiceAudit, documentCreationFailure, uploadSourceDocumentOrDelete } from "./source-document-operations.js";
import { amountReviewMessage, validateInvoiceData } from "./invoice-validation.js";
import { describeIntakePostings, detectDuplicatePurchaseInvoice, hasIntakePostingSuspects } from "./duplicate-evidence.js";
import { checkJournalReferences, formatJournalReferenceWarnings, type RegisteredInvoiceAttachment } from "../journal-reference-scan.js";
import { currentAttachmentState } from "../receipts/already-booked.js";
import { assessTravelTicketDocument, isTravelTicketDocument } from "../receipts/company-paid-ticket.js";
import {
  assessTicketPayer, decideTicketPayer, ticketDocumentReading, ticketPayerBinding, ticketPlanDrift, withTicketCheckedCreate,
  type TicketPayerAssessment, type TicketPrintedValues,
} from "./ticket-payer.js";
import {
  checkIntakeCashDuplicates,
  type DuplicatePostingCandidate,
} from "../bank-posting-duplicate-guard.js";
import {
  applyPurchaseVatDefaultsAndValidateDimensions,
  collectNonVatItemErrors,
  getPurchaseArticlesWithVat,
  hasVatAccountFields,
} from "../tools/purchase-vat-defaults.js";
import { parsePurchaseInvoiceItems, tagNotes } from "../tools/crud/shared.js";
import { isCompanyVatRegistered } from "../company-vat-status.js";
import { previewDocumentKnowledge } from "../ee-documents.js";
import { InvoiceCreationError } from "../api/purchase-invoices.api.js";
import { previewPurchaseInvoiceTotals } from "../purchase-invoice-totals.js";
import { purchaseRegistrationRefusal } from "../purchase-invoice-policy.js";
import { createWithFollowUpAudit } from "./purchase-creation-audit.js";
import { DEFAULT_LIABILITY_ACCOUNT } from "../accounting-defaults.js";
import { logAudit } from "../audit-log.js";
import { desandboxAllStrings, desandboxText } from "../external-text-renderer.js";
import { canonicalPlanJson, stripUndefinedDeep } from "../plan-canonicalization.js";
import type { Account, Client, CreatePurchaseInvoiceData, PurchaseInvoice } from "../types/api.js";
import { normalizeVatValue } from "../document-identifiers.js";
import { draftFingerprint, draftReadbackMismatches } from "./purchase-draft-verification.js";
import { planConfirmDuplicateRefusal, purchaseIntakeDuplicateRefusal, scanPurchaseIntakeDuplicates, withPurchaseInvoiceLock } from "./purchase-invoice-lock.js";
import { normalizeInvoiceNumberForComparison } from "../purchase-invoice-status.js";
import { otherNumberAmountDateMatches } from "../tools/receipt-inbox-matching.js";
import { checkInvoiceEcbRate, creationRateCheckInput } from "../fx/invoice-rate-check.js";
import type {
  AccountingDocumentBookingFields,
  AccountingDocumentConfirmation,
  AccountingDocumentExecution,
  AccountingDocumentOperations,
  AccountingDocumentPreview,
  ConfirmAccountingDocumentInput,
  ExecuteAccountingDocumentInput,
  PrepareAccountingDocumentInput,
  SupplierIdentifierAcknowledgement,
} from "./types.js";

/**
 * Live (non-invalidated) purchase invoices of `supplierClientId` whose number
 * equals the bound invoice number — the same supplier+number key
 * `detect_duplicate_purchase_invoice` uses. An exact match is a hard blocker.
 */
function exactLiveSupplierNumberMatches(
  allPurchases: Parameters<typeof detectDuplicatePurchaseInvoice>[0],
  supplierClientId: number,
  invoiceNumber: string,
): number[] {
  const result = detectDuplicatePurchaseInvoice(allPurchases, { clients_id: supplierClientId, invoice_number: invoiceNumber });
  const matches = result.candidate_invoice_number_matches as { items: Array<{ id?: number }> };
  return matches.items.map(item => item.id).filter((id): id is number => id !== undefined);
}

// The execution-plan domain that binds a reviewed accounting-document dry run to
// its create. Distinct from the confirm-plan domain minted AFTER create for the
// SEPARATE confirm/link step (Step 3 — the op NEVER confirms/registers).
export const ACCOUNTING_DOCUMENT_PLAN_DOMAIN = "accounting_document";

export const ACCOUNTING_DOCUMENT_CONFIRM_DOMAIN = "accounting_document_confirm";

export { WRONG_COMPANY_SIGNALS };

export const INVOICE_DOCUMENT_EXTENSIONS = [".pdf", ".jpg", ".jpeg", ".png"] as const;
export const MAX_INVOICE_DOCUMENT_SIZE = 50 * 1024 * 1024; // 50 MB

export interface MaterializedSnapshot {
  readonly path: string;
  readonly fileName: string;
  readonly contentsBase64: string;
  readonly source_sha256: string;
  readonly cleanup: () => Promise<void>;
}

// Materialize an immutable in-memory snapshot to a private temp file so the
// document parser (which reads a path) and the uploader run over the exact
// reviewed bytes — the source is never read a second time. `source_sha256` is
// the snapshot's own digest, so a swapped file cannot slip past prepare→create.
// `fileName` (the upload name) is the source's sanitized basename when a local
// path or file_ref names it, else `document<ext>` (inline base64).
export async function materializeSnapshot(
  snapshot: FileInputSnapshot,
  source: FileInputSource,
  runtimeSafetyContext: RuntimeSafetyContext,
): Promise<MaterializedSnapshot> {
  const bytes = snapshot.bytes();
  const extension = snapshot.identity.extension;
  let sourcePath: string | undefined;
  try {
    if (source.file_ref !== undefined) {
      sourcePath = runtimeSafetyContext.fileReferenceStore.resolve(source.file_ref, {
        kind: "file",
        operation: FILE_REFERENCE_OPERATIONS.receipt,
      });
    } else if (source.file_path !== undefined && !source.file_path.toLowerCase().startsWith("base64:")) {
      sourcePath = source.file_path;
    }
  } catch {
    // Naming is cosmetic; the snapshot already bound the bytes. An expired
    // file_ref re-read from its plan-bound path keeps that path's name.
    sourcePath = source.file_ref !== undefined ? snapshot.canonicalPath() : undefined;
  }
  const fileName = sanitizeUploadFileName(sourcePath ?? "document", extension);
  const dir = await mkdtemp(join(tmpdir(), "e-arveldaja-document-"));
  const cleanup = async () => { await rm(dir, { recursive: true, force: true }).catch(() => {}); };
  const path = join(dir, `document${extension}`);
  try {
    await writeFile(path, bytes, { mode: 0o600 });
  } catch (error) {
    await cleanup();
    throw error;
  }
  return {
    path,
    fileName,
    contentsBase64: bytes.toString("base64"),
    source_sha256: snapshot.identity.digest_sha256,
    cleanup,
  };
}

export async function loadSnapshot(
  source: FileInputSource,
  runtimeSafetyContext: RuntimeSafetyContext,
  provided?: FileInputSnapshot,
): Promise<FileInputSnapshot> {
  if (provided) return provided;
  return captureFileInputSnapshot(source, {
    runtimeSafetyContext,
    operation: FILE_REFERENCE_OPERATIONS.receipt,
    allowedExtensions: [...INVOICE_DOCUMENT_EXTENSIONS],
    maxSize: MAX_INVOICE_DOCUMENT_SIZE,
  });
}

/** The canonical effective write model shared by prepare (bind) and create
 * (recompute + compare). Everything here is post-desandbox, post-default,
 * post-validation — the ACTUAL write model, never the raw caller payload. */
export interface EffectiveBookingModel {
  readonly fingerprint: PlanRecord;
  readonly invoiceData: CreatePurchaseInvoiceData;
  readonly isVatReg: boolean;
  readonly supplierName: string;
  readonly currencyCode: string;
  readonly blockOnDuplicate: boolean;
  readonly allowDuplicateInvoiceNumber: boolean;
  readonly grossAmountEur?: number;
  /** The gross createAndSetTotals writes (supplied or derived from the items), for duplicate comparison. */
  readonly comparisonGross: number;
  /** The chart the items were validated against (uncached for a non-VAT VAT-account item); not fingerprinted. */
  readonly accounts?: readonly Account[];
}

// P0-1: compute the canonical effective booking model. Called IDENTICALLY at
// prepare (to bind the fingerprint into the plan) and at create (to recompute
// fresh and drift-compare) so the plan proves the exact effect the operator
// reviewed: supplier canonical name is read from the server, items go through
// parse → desandbox → VAT defaults → dimension validation, and every default
// (currency, liability account, block_on_duplicate) is applied BEFORE the
// fingerprint — an omitted default and its explicit value never drift apart.
export async function computeEffectiveBooking(
  api: ApiContext,
  booking: AccountingDocumentBookingFields,
  sourceSha256: string,
  fileName: string,
): Promise<OperationOutcome<EffectiveBookingModel>> {
  const supplier = await api.clients.get(booking.supplierClientId);
  const allClients = await api.clients.listAll().catch(() => [supplier]);
  const own = await resolveOwnCompanyIdentifiers(api, allClients, { fresh: true });
  if (normalizeCompanyName(own.ownCompanyName) === "" && !own.ownCompanyRegistryCode?.trim()) {
    return fail("own_company_identity_unavailable", "Your own company's name and registry code could not be established, so the selected supplier cannot be checked against your own company. Retry when invoice settings are available. Nothing was written.", "never");
  }
  if (isOwnCompanyClient(supplier, own)) {
    return fail("supplier_is_own", "The selected supplier is the active company itself. Select the invoice's vendor and review again. Nothing was written.", "never");
  }
  const supplierName = desandboxText(supplier.name);
  const isVatReg = await isCompanyVatRegistered(api, { purchaseDate: booking.invoiceDate });
  const purchaseArticles = await getPurchaseArticlesWithVat(api);
  const rawItems = desandboxAllStrings(parsePurchaseInvoiceItems(booking.items));
  // Same guard as create_purchase_invoice and create_purchase_invoice_from_pdf:
  // a non-VAT company must not book deductible VAT fields
  // (applyPurchaseVatDefaults would silently strip them).
  if (!isVatReg) {
    const details = collectNonVatItemErrors(rawItems);
    if (details.length > 0) {
      return fail(
        "manual_review_required",
        `Non-VAT purchase invoice contains deductible VAT fields: ${details.join("; ")}. ` +
          "Use one non-VAT form for every item: folded (no VAT account, article 11, rate \"-\") or non-deductible VAT on the cost account " +
          "(VAT account and dimension = the item's cost account and dimension, article 11, the document's VAT rate), then review and retry.",
        "never",
      );
    }
  }
  const { items, dimErrors, accounts } = await applyPurchaseVatDefaultsAndValidateDimensions(
    api, purchaseArticles, rawItems, isVatReg, { allowNonDeductible: true, ...(booking.grossPrice !== undefined ? { grossPrice: booking.grossPrice } : {}) },
  );
  if (dimErrors.length > 0) {
    return fail("account_validation_failed", `Account validation failed: ${dimErrors.join("; ")}`, "never");
  }

  const currencyCode = (booking.currency ?? "EUR").toUpperCase();
  if (currencyCode !== "EUR" && (booking.currencyRate === undefined || booking.currencyRate === null)) {
    return fail("currency_rate_required", `currency_rate is required when currency="${currencyCode}".`, "never");
  }

  // Write-boundary canonicalization of every free-text field (matches the
  // former inline create logic): only defined strings are desandboxed.
  const invoiceNumber = desandboxText(booking.invoiceNumber);
  const refNumber = booking.refNumber === undefined ? undefined : desandboxText(booking.refNumber);
  const bankAccountNo = booking.bankAccountNo === undefined ? undefined : desandboxText(booking.bankAccountNo);
  const notes = booking.notes === undefined ? undefined : desandboxText(booking.notes);
  const liabilityAccountsId = booking.liabilityAccountsId ?? DEFAULT_LIABILITY_ACCOUNT;
  const blockOnDuplicate = booking.blockOnDuplicate === true;
  const allowDuplicateInvoiceNumber = booking.allowDuplicateInvoiceNumber === true;
  // Bound only when given, so every other booking keeps its fingerprint.
  const companyPaidTicketConfirmed = booking.companyPaidTicketConfirmed === true ? true : undefined;

  const invoiceData: CreatePurchaseInvoiceData = {
    clients_id: booking.supplierClientId,
    client_name: supplierName,
    number: invoiceNumber,
    create_date: booking.invoiceDate,
    journal_date: booking.journalDate,
    term_days: booking.termDays,
    cl_currencies_id: currencyCode,
    currency_rate: booking.currencyRate,
    base_net_price: booking.baseNetPrice,
    base_vat_price: booking.baseVatPrice,
    base_gross_price: booking.baseGrossPrice,
    liability_accounts_id: liabilityAccountsId,
    bank_ref_number: refNumber,
    bank_account_no: bankAccountNo,
    notes: tagNotes(notes),
    items,
  };

  // createAndSetTotals' own totals rules, on predicted item amounts, before
  // the fingerprint: prepare refuses, and so does a create whose stored plan
  // predates this check (create recomputes this model before any write).
  const totalsPreview = previewPurchaseInvoiceTotals(invoiceData, booking.vatPrice, booking.grossPrice, isVatReg, accounts);
  if (!totalsPreview.ok) return fail(totalsPreview.code, totalsPreview.message, "never");
  const grossAmountEur = currencyCode === "EUR" ? totalsPreview.gross : booking.baseGrossPrice;

  // Every material write value is bound: source identity, supplier id +
  // canonical name, number, dates, term, EFFECTIVE items (accounts,
  // dimensions, VAT config), exact totals, currency/rate/base amounts,
  // liability account, reference/bank/notes, duplicate policy, and the
  // create + upload command pair. stripUndefinedDeep sorts keys and drops
  // undefined so the JSON form is stable for canonicalPlanJson comparison.
  const fingerprint = stripUndefinedDeep({
    source_sha256: sourceSha256,
    file_name: fileName,
    supplier_client_id: booking.supplierClientId,
    supplier_name: supplierName,
    invoice_number: invoiceNumber,
    invoice_date: booking.invoiceDate,
    journal_date: booking.journalDate,
    term_days: booking.termDays,
    items,
    vat_price: booking.vatPrice,
    gross_price: booking.grossPrice,
    currency: currencyCode,
    currency_rate: booking.currencyRate,
    base_net_price: booking.baseNetPrice,
    base_vat_price: booking.baseVatPrice,
    base_gross_price: booking.baseGrossPrice,
    liability_accounts_id: liabilityAccountsId,
    ref_number: refNumber,
    bank_account_no: bankAccountNo,
    notes,
    block_on_duplicate: blockOnDuplicate,
    allow_duplicate_invoice_number: allowDuplicateInvoiceNumber,
    company_paid_ticket_confirmed: companyPaidTicketConfirmed,
    // Explicit bind: isVatReg already shapes the effective items/totals, but
    // binding it directly keeps it covered even if a future refactor stops
    // feeding it into the item defaults.
    vat_registered: isVatReg,
    commands: ["purchase_invoice_create", "purchase_invoice_upload_document"],
  }) as PlanRecord;

  return ok({
    fingerprint,
    invoiceData,
    isVatReg,
    supplierName,
    currencyCode,
    blockOnDuplicate,
    allowDuplicateInvoiceNumber,
    ...(grossAmountEur !== undefined ? { grossAmountEur } : {}),
    comparisonGross: totalsPreview.gross,
    accounts,
  });
}

// Registry codes compare as their digits; VAT numbers through normalizeVatValue.
function normalizeRegistryCode(value: string | null | undefined): string | undefined {
  const digits = value?.replace(/\D/g, "");
  return digits || undefined;
}

// The client's identifier of `kind`, normalized as acknowledgements compare it.
function clientIdentifier(client: Pick<Client, "code" | "invoice_vat_no">, kind: SupplierIdentifierAcknowledgement["matched"]): string | undefined {
  return kind === "reg_code" ? normalizeRegistryCode(client.code) : normalizeVatValue(client.invoice_vat_no);
}

// The client's registry code or VAT number among the identifiers the document
// prints, registry code first. Never the active company itself, and nothing
// when neither of its own identifiers could be read (offline / unconfigured):
// then nothing proves the client is not the buyer. (The own registry code is
// derived from an own-company client record, so a VAT-registered company may
// know only its VAT number; a client carrying either own id is refused.)
/**
 * What a ticket prints on one parse (amount, currency, date), read the same way at review and at create so the two
 * readings compare like for like.
 */
function ticketPrintedOf(parsed: ParsedDocument, fileName: string): TicketPrintedValues {
  const fields = extractReceiptFieldsFromText(parsed.text, fileName, { textItems: textItemsWithPageNums(parsed.result?.pages) });
  const currency = fields.currency?.toUpperCase();
  return {
    ...(fields.total_gross !== undefined ? { gross: fields.total_gross } : {}),
    ...(currency && /^[A-Z]{3}$/.test(currency) ? { currency } : {}),
    ...(fields.invoice_date ? { date: fields.invoice_date } : {}),
  };
}

function printedSupplierIdentifierMatch(
  client: Pick<Client, "code" | "invoice_vat_no">,
  extracted: Pick<ExtractedReceiptFields, "supplier_reg_code" | "supplier_vat_no" | "all_reg_code_candidates" | "all_vat_candidates">,
  own: { ownCompanyVat?: string; ownCompanyRegistryCode?: string },
): Omit<SupplierIdentifierAcknowledgement, "client_id"> | undefined {
  const ownRegCode = normalizeRegistryCode(own.ownCompanyRegistryCode);
  const ownVat = normalizeVatValue(own.ownCompanyVat);
  const regCode = clientIdentifier(client, "reg_code");
  const vatNo = clientIdentifier(client, "vat_no");
  if (ownRegCode === undefined && ownVat === undefined) return undefined;
  if ((regCode !== undefined && regCode === ownRegCode) || (vatNo !== undefined && vatNo === ownVat)) return undefined;
  if (regCode && [extracted.supplier_reg_code, ...(extracted.all_reg_code_candidates ?? [])].map(normalizeRegistryCode).includes(regCode)) {
    return { matched: "reg_code", identifier: regCode };
  }
  if (vatNo && [extracted.supplier_vat_no, ...(extracted.all_vat_candidates ?? [])].map(value => normalizeVatValue(value)).includes(vatNo)) {
    return { matched: "vat_no", identifier: vatNo };
  }
  return undefined;
}

/** The wrong-company signal the document raises for the active company, if any. */
export async function wrongCompanySignal(
  api: ApiContext, path: string, fileName: string, parsed?: ParsedDocument,
): Promise<typeof WRONG_COMPANY_SIGNALS[number] | undefined> {
  const parsedDocument = parsed ?? await parseDocument(path);
  const allClients = await api.clients.listAll().catch(() => []);
  let own: Awaited<ReturnType<typeof resolveOwnCompanyIdentifiers>> | undefined;
  try {
    own = await resolveOwnCompanyIdentifiers(api, allClients);
  } catch {
    // Offline / unconfigured — nothing known to compare the buyer against.
  }
  return parsedBuyerMismatch(parsedDocument, fileName, own);
}

/** Downloads a prepare may spend to tell whether this file is already a referenced purchase invoice's attachment. */
const MAX_REFERENCED_INVOICE_ATTACHMENT_CHECKS = 3;

/** What the guided create's preflight hands to its ticket decision and its write. */
type GuidedCreateContext = {
  readonly stored: Record<string, unknown>;
  readonly effective: Extract<Awaited<ReturnType<typeof computeEffectiveBooking>>, { ok: true }>;
  readonly parsedAtCreate: Awaited<ReturnType<typeof parseDocument>>;
};

class AccountingDocumentOperationsImpl implements AccountingDocumentOperations {
  constructor(
    private readonly api: ApiContext,
    private readonly runtimeSafetyContext: RuntimeSafetyContext,
  ) {}

  private computeEffectiveBooking(
    booking: AccountingDocumentBookingFields,
    sourceSha256: string,
    fileName: string,
  ): Promise<OperationOutcome<EffectiveBookingModel>> {
    return computeEffectiveBooking(this.api, booking, sourceSha256, fileName);
  }

  async prepare(input: PrepareAccountingDocumentInput): Promise<OperationOutcome<AccountingDocumentPreview>> {
    const snapshot = await loadSnapshot(input.source, this.runtimeSafetyContext, input.snapshot);
    const material = await materializeSnapshot(snapshot, input.source, this.runtimeSafetyContext);
    try {
      const parsedDocument = await parseDocument(material.path);
      const allTextItems = textItemsWithPageNums(parsedDocument.result?.pages);
      const minOcrConfidence = computeMinOcrConfidence(allTextItems);

      // Resolve the active company's own identifiers so extraction excludes
      // them from supplier fields. Best-effort — offline extraction still runs.
      let ownCompanyVat: string | undefined;
      let ownCompanyRegistryCode: string | undefined;
      let ownIbans: string[] | undefined;
      let ownCompanyName: string | undefined;
      const allClients = await this.api.clients.listAll().catch(() => []);
      try {
        ({ ownCompanyVat, ownCompanyRegistryCode, ownIbans, ownCompanyName } = await resolveOwnCompanyIdentifiers(this.api, allClients));
      } catch {
        // Offline / unconfigured — extract without self-exclusions.
      }

      const extracted = await crossCheckSupplierWithRegistry(extractReceiptFieldsFromText(parsedDocument.text, material.fileName, {
        textItems: allTextItems,
        ownCompanyVat,
        ownCompanyRegistryCode,
        ownIbans,
        ownCompanyName,
      }), { ownCompanyRegistryCode, ownCompanyName });

      // Okt 2026 finding 5: the order / cart number the document prints goes
      // into the booking notes (bound by the fingerprint, stored in the plan
      // for create — create never re-parses it).
      const orderReferenceNote = orderReferenceNoteLine(extractOrderReferences(extracted.raw_text ?? ""));

      const signals = buildExtractionConfidenceSignals(extracted, {
        partialOcrFailure: parsedDocument.ocrPartialFailure,
        minOcrConfidence,
        ownCompanyVat,
        ownCompanyRegistryCode,
      });
      Object.assign(signals, await textHazardSignals(parsedDocument, extracted.currency, material.path));
      let llmFallback = summarizeInvoiceExtraction(extracted, signals, "advanced_detail.raw_text", inferSupplierCountry(extracted));

      const extractionWarnings: string[] = [];
      const rawCurrency = extracted.currency?.toUpperCase();
      const detectedCurrency = rawCurrency && /^[A-Z]{3}$/.test(rawCurrency) ? rawCurrency : undefined;
      if (detectedCurrency && detectedCurrency !== "EUR") {
        extractionWarnings.push(
          `Invoice in ${detectedCurrency}. Booking uses currency="${detectedCurrency}" plus currency_rate = the ECB rate of the invoice date (${detectedCurrency} per 1 EUR), not the bank's or Wise's rate; bank reconciliation books the difference to the EUR paid.`,
        );
      }

      // Compact preview carries NO raw OCR — omit raw_text entirely.
      const { raw_text: _rawText, ...fieldsWithoutRawText } = extracted;

      // VAT validation over the regex-extracted totals (advisory pre-review).
      const vatValidationRaw = validateInvoiceData({
        total_net: extracted.total_net ?? 0,
        total_vat: extracted.total_vat ?? 0,
        total_gross: extracted.total_gross ?? 0,
        items: [],
        invoice_date: extracted.invoice_date,
        due_date: extracted.due_date,
        cl_currencies_id: detectedCurrency,
        reg_code: extracted.supplier_reg_code,
        vat_no: extracted.supplier_vat_no,
      });
      const vatValid = Boolean(vatValidationRaw.valid);

      // Supplier resolution — three-way; NEVER guesses a tie (self-match /
      // strong-identifier conflict / tied name → ambiguous; miss → not_found).
      // An explicit supplier_client_id override wins silently when present.
      const overrideId = input.overrides?.supplier_client_id;
      let supplierResolution;
      if (overrideId !== undefined) {
        const overridden = allClients.find(client => client.id === overrideId);
        if (overridden && isOwnCompanyClient(overridden, { ownCompanyVat, ownCompanyRegistryCode, ownCompanyName })) {
          return fail("supplier_is_own", "The selected supplier override is the active company itself. Select the invoice's vendor and review again. Nothing was written.", "never");
        }
        supplierResolution = overridden
          ? resolveSupplierDefault([overridden], { supplier_reg_code: overridden.code ?? undefined, supplier_name: overridden.name })
          : resolveSupplierDefault(allClients, {
              supplier_name: extracted.supplier_name,
              supplier_reg_code: extracted.supplier_reg_code,
              supplier_vat_no: extracted.supplier_vat_no,
              supplier_iban: extracted.supplier_iban,
            }, { ownCompanyVat, ownCompanyRegistryCode });
      } else {
        supplierResolution = resolveSupplierDefault(allClients, {
          supplier_name: extracted.supplier_name,
          supplier_reg_code: extracted.supplier_reg_code,
          supplier_vat_no: extracted.supplier_vat_no,
          supplier_iban: extracted.supplier_iban,
        }, { ownCompanyVat, ownCompanyRegistryCode });
      }

      const resolvedClientId = supplierResolution.status === "resolved"
        ? supplierResolution.value.client.id
        : undefined;

      // Duplicate detection over the whole purchase-invoice history.
      const allPurchases = await this.api.purchaseInvoices.listAll();

      // F-CURRENCY-EQUIVALENT: cross-check a two-currency document's extracted
      // currency against the resolved supplier's invoice history (the list just
      // loaded). Advisory: a contradiction is a review warning; the extracted
      // currency is never changed.
      const currencyWarning = await checkCurrencyEquivalent({
        rawText: extracted.raw_text,
        extractedCurrency: extracted.currency,
        extractedGross: extracted.total_gross,
        invoiceDate: extracted.invoice_date,
        supplierClientId: resolvedClientId,
        loadPurchaseInvoices: async () => allPurchases,
      });
      if (currencyWarning) {
        signals.currency_equivalent_ambiguity = true;
        llmFallback = summarizeInvoiceExtraction(extracted, signals, "advanced_detail.raw_text", inferSupplierCountry(extracted));
      }
      const duplicate = detectDuplicatePurchaseInvoice(allPurchases, {
        ...(resolvedClientId !== undefined ? { clients_id: resolvedClientId } : {}),
        invoice_number: extracted.invoice_number,
        gross_price: extracted.total_gross,
        ...(extracted.invoice_date ? { invoice_date: extracted.invoice_date } : {}),
      });

      // Cross-mechanism intake cash-duplicate scan (real EUR gross only).
      const grossAmountEur = input.overrides?.base_gross_price
        ?? ((detectedCurrency === undefined || detectedCurrency === "EUR") ? extracted.total_gross : undefined);
      const intakeScan = await checkIntakeCashDuplicates(this.api, {
        grossAmountEur,
        invoiceDate: extracted.invoice_date ?? "",
      });
      // Advisory only on a single-document tool: a live journal that already
      // references this invoice number (receipt_batch holds on it).
      const journalReferenceScan = await checkJournalReferences(this.api, [extracted.invoice_number]);
      // A hit on a purchase invoice's own registration journal names that invoice: is this very file attached to it?
      const referencedInvoiceAttachments = new Map<number, RegisteredInvoiceAttachment>();
      const referencedInvoiceIds = [...new Set(journalReferenceScan.hits.flatMap(hit =>
        hit.purchase_invoice_id !== undefined ? [hit.purchase_invoice_id] : []))].slice(0, MAX_REFERENCED_INVOICE_ATTACHMENT_CHECKS);
      for (const invoiceId of referencedInvoiceIds) {
        // Fresh presence and the byte comparison, never the cached list row; a failed read stays unknown.
        const state = await currentAttachmentState(this.api, invoiceId, material.source_sha256);
        if (state !== undefined) referencedInvoiceAttachments.set(invoiceId, state);
      }

      // The receipt_batch travel-ticket rule on this one document, detected from the text whatever the document is
      // classified as or called. A ticket is the company's purchase only on company bank evidence for the values that
      // will be booked (the reviewed booking when given, below); otherwise booking it needs the owner's explicit
      // confirmation that the company paid it.
      const travelTicket = isTravelTicketDocument(parsedDocument.text, material.fileName);
      const ticketPrinted = {
        ...(extracted.total_gross !== undefined ? { gross: extracted.total_gross } : {}),
        ...(detectedCurrency ? { currency: detectedCurrency } : {}),
        ...(extracted.invoice_date ? { date: extracted.invoice_date } : {}),
      };
      let ticketPayer: TicketPayerAssessment | undefined;
      if (travelTicket && input.booking === undefined) {
        ticketPayer = await assessTicketPayer(this.api, {
          text: parsedDocument.text, fileName: material.fileName,
          values: {
            ...(resolvedClientId !== undefined ? { supplierClientId: resolvedClientId } : {}),
            ...ticketPrinted,
            ...(extracted.invoice_number ? { invoiceNumber: extracted.invoice_number } : {}),
          },
          ownerConfirmed: false, purchaseInvoices: allPurchases, clients: allClients,
        });
      }

      // Proposed booking — ONLY when the supplier resolved uniquely.
      const proposedBooking = resolvedClientId !== undefined
        ? await computeBookingSuggestion(this.api, { clients_id: resolvedClientId, description: extracted.description, documentVatNo: extracted.supplier_vat_no })
        : undefined;

      // Blockers / warnings surfaced compactly.
      const blockers: CompactReviewItem[] = [];
      const warnings: CompactWarning[] = [];
      if (hasIntakePostingSuspects(intakeScan)) {
        warnings.push({ code: "possible_duplicate_posting", message: describeIntakePostings(intakeScan.suspects) });
      }
      const repair = decimalShiftWarning(extracted);
      if (repair) warnings.push(repair);
      let supplierIdentifierAcknowledged: SupplierIdentifierAcknowledgement | undefined;
      if (!vatValid) {
        // Regex-extracted totals are frequently incomplete (net/VAT often absent),
        // so this is advisory — the operator supplies the reviewed totals at
        // create, where createAndSetTotals enforces gross/VAT consistency.
        warnings.push({ code: "vat_validation", message: "The auto-extracted totals did not validate; supply the reviewed totals before booking." });
      }
      if (signals.partial_ocr_failure || signals.low_ocr_confidence) {
        warnings.push({ code: "ocr_quality", message: "OCR quality is low; verify extracted fields before booking." });
      }
      if (signals.total_gross_conflict) {
        warnings.push({ code: "total_gross_conflict", message: "Layout and text extraction disagree on the gross total; verify the payable amount before booking." });
      }
      if (signals.amounts_inconsistent) {
        warnings.push({ code: "amounts_inconsistent", message: amountReviewMessage(extracted) });
      }
      if (signals.vat_rate_implausible) {
        warnings.push({ code: "vat_rate_implausible", message: "The extracted VAT matches no VAT rate in force on the invoice date (or the document mixes rates); verify the VAT before booking." });
      }
      if (extracted.mixed_vat_rates?.proven) {
        warnings.push({ code: "mixed_vat_rates", message: `The document prints a VAT breakdown by rate (${mixedVatRateLinesText(extracted.mixed_vat_rates.lines)}); book one item per line: the non-taxed line at rate "-", the rated line last.` });
      }
      for (const signal of CREATION_GATING_EXTRACTION_SIGNALS) {
        if (!signals[signal]) continue;
        // A document addressed to another company would be booked whole into
        // the wrong books — no reviewed amounts fix that, so no plan handle.
        // A footer-derived or contested supplier id is only a suggestion: no
        // plan handle either (a wrong id resolves or creates the wrong client).
        // An explicit booking supplier whose registry code or VAT number is one
        // the document prints acknowledges the contested id (owner decision,
        // live 2026-10-30: a ticket names seller and carrier): a warning, and
        // the match is recorded in the bound booking projection.
        if (signal === "supplier_identifier_ambiguous" && input.booking !== undefined) {
          const supplierClientId = input.booking.supplierClientId;
          const client = allClients.find(entry => entry.id === supplierClientId)
            ?? await this.api.clients.get(supplierClientId).catch(() => undefined);
          const match = client ? printedSupplierIdentifierMatch(client, extracted, { ownCompanyVat, ownCompanyRegistryCode }) : undefined;
          if (match) {
            supplierIdentifierAcknowledged = { client_id: supplierClientId, ...match };
            warnings.push({
              code: "supplier_identifier_acknowledged",
              message: `${CREATION_GATING_SIGNAL_WARNINGS[signal]} The booking supplier (client ${supplierClientId}) carries the ${match.matched === "vat_no" ? "VAT number" : "registry code"} ${match.identifier} the document prints, which acknowledges it.`,
            });
            continue;
          }
        }
        // #65: values read from part of the document are not a plan: a
        // missing page may hold VAT details, a correction or another document.
        if (
          (WRONG_COMPANY_SIGNALS as readonly string[]).includes(signal) ||
          signal === "supplier_from_footer_block" ||
          signal === "supplier_identifier_ambiguous" ||
          signal === "page_coverage_incomplete"
        ) {
          blockers.push({ item_id: signal, code: signal, message: creationGatingSignalWarning(signal, signals), severity: "blocker" });
        } else {
          warnings.push({ code: signal, message: creationGatingSignalWarning(signal, signals) });
        }
      }
      if (currencyWarning) {
        warnings.push({ code: currencyWarning.code, message: currencyWarning.message });
      }
      if (signals.self_vat_detected || signals.self_reg_code_detected) {
        warnings.push({ code: "self_supplier_signal", message: "An identifier matched the active company itself; verify the supplier." });
      }
      // The extraction-only preview (no booking): the booking-bound one is assessed with the reviewed values below.
      if (input.booking === undefined && ticketPayer?.blocker) blockers.push(ticketPayer.blocker);
      if (input.booking === undefined && ticketPayer?.warning) warnings.push(ticketPayer.warning);
      if (journalReferenceScan.hits.length > 0) {
        warnings.push({
          code: "invoice_referenced_by_journal",
          message: formatJournalReferenceWarnings(journalReferenceScan, referencedInvoiceAttachments).join(" "),
        });
      } else if (!journalReferenceScan.scan_available) {
        // Server-authored text only: the scan note carries the upstream error.
        warnings.push({
          code: "journal_reference_scan_unavailable",
          message: "The journal list could not be read, so journals that may already book this document were not checked.",
        });
      }
      if (supplierResolution.status === "ambiguous") {
        warnings.push({ code: "supplier_ambiguous", message: "The supplier is ambiguous; resolve it before booking." });
      }
      if (Array.isArray(proposedBooking?.dimension_notes) && proposedBooking.dimension_notes.length > 0) {
        warnings.push({ code: "ambiguous_dimension", message: "A historical account maps to more than one dimension; confirm the dimension." });
      }

      const planProjection: PlanData = {
        source_sha256: material.source_sha256,
        supplier_resolved: resolvedClientId !== undefined,
        vat_valid: vatValid,
        candidate_duplicate_risk: Boolean((duplicate as { candidate_duplicate_risk?: unknown }).candidate_duplicate_risk),
        booking_bound: input.booking !== undefined,
      };

      // P0-1: mint the create plan ONLY when the FINAL reviewed booking fields
      // are supplied. An extraction preview alone is NOT create approval — it
      // issues NO handle, so a create can never run off a mere OCR preview.
      // With booking present, the canonical effective model is computed and its
      // fingerprint becomes the plan's normalizedArgs; create recomputes the
      // same model fresh and drift-compares before any write.
      let planHandle: string | undefined;
      let bookingProjection: AccountingDocumentPreview["bookingProjection"];
      if (input.booking !== undefined) {
        const booking = { ...input.booking, notes: appendOrderReferenceNote(input.booking.notes, orderReferenceNote) };
        const effective = await this.computeEffectiveBooking(booking, material.source_sha256, material.fileName);
        if (!effective.ok) return effective;
        // The acknowledgement rides in the reviewed projection and the stored
        // plan; the fingerprint already binds supplier_client_id, and create
        // re-checks the acknowledged client against its booking supplier.
        bookingProjection = supplierIdentifierAcknowledged
          ? { ...effective.value.fingerprint, supplier_identifier_acknowledged: { ...supplierIdentifierAcknowledged } }
          : effective.value.fingerprint;
        // The extraction-level duplicate check above keys on the OCR number and
        // OCR-resolved supplier; the create writes the REVIEWED supplier+number.
        // An exact live match on those is a blocker (no plan handle is issued)
        // unless the operator acknowledged a supplier that reuses numbers
        // (allowDuplicateInvoiceNumber, bound into the fingerprint) — then it
        // is a warning.
        const boundDuplicates = exactLiveSupplierNumberMatches(
          allPurchases, input.booking.supplierClientId, effective.value.invoiceData.number,
        );
        if (boundDuplicates.length > 0 && effective.value.allowDuplicateInvoiceNumber) {
          warnings.push({
            code: "duplicate_purchase_invoice_acknowledged",
            message: `A live purchase invoice with the same supplier and invoice number already exists (id ${boundDuplicates.join(", ")}); ` +
              "allow_duplicate_invoice_number acknowledges the supplier reuses this number.",
          });
        } else if (boundDuplicates.length > 0) {
          blockers.push({
            item_id: "duplicate_purchase_invoice",
            code: "duplicate_purchase_invoice",
            message: `A live purchase invoice with the same supplier and invoice number already exists (id ${boundDuplicates.join(", ")}).`,
            severity: "blocker",
          });
        }
        // The create-time rule on the same reviewed fields: same supplier,
        // currency, gross and nearby date under another number.
        const nearby = otherNumberAmountDateMatches(
          allPurchases.filter(row => (row.cl_currencies_id ?? "EUR").trim().toUpperCase() === effective.value.currencyCode),
          input.booking.supplierClientId, effective.value.invoiceData.number,
          effective.value.comparisonGross, effective.value.invoiceData.create_date,
        );
        const otherNumber = nearby.map(row => row.id!);
        if (nearby.length && (boundDuplicates.length || nearby.some(row => !normalizeInvoiceNumberForComparison(row.number)))) {
          blockers.push({
            item_id: "possible_duplicate_purchase_invoice",
            code: "possible_duplicate_purchase_invoice",
            message: `Check every supplier match (id ${[...boundDuplicates, ...otherNumber].join(", ")}) against the original documents. A number override cannot clear a blank number or a separate amount/date match alongside an exact match.`,
            severity: "blocker",
          });
        } else if (otherNumber.length > 0 && effective.value.allowDuplicateInvoiceNumber) {
          warnings.push({
            code: "duplicate_purchase_invoice_acknowledged",
            message: `A live purchase invoice of the same supplier with the same gross and a date within 7 days exists under another number (id ${otherNumber.join(", ")}); ` +
              "allow_duplicate_invoice_number acknowledges it is a separate invoice.",
          });
        } else if (otherNumber.length > 0) {
          blockers.push({
            item_id: "possible_duplicate_purchase_invoice",
            code: "possible_duplicate_purchase_invoice",
            message: `A live purchase invoice of the same supplier with the same gross and a date within 7 days exists under another number (id ${otherNumber.join(", ")}); ` +
              "it may be this invoice with a misread number. If it is a separate invoice, prepare again with allow_duplicate_invoice_number=true.",
            severity: "blocker",
          });
        }
        // The payer proof on the values that will be booked: the reviewed supplier, derived gross, currency, date and
        // number. A reviewed value that differs from the printed ticket is not proven by a bank row of that value.
        let boundTicketPayer: PlanRecord | undefined;
        if (travelTicket) {
          ticketPayer = await assessTicketPayer(this.api, {
            text: parsedDocument.text, fileName: material.fileName,
            values: {
              supplierClientId: input.booking.supplierClientId, gross: effective.value.comparisonGross,
              currency: effective.value.currencyCode, date: effective.value.invoiceData.create_date,
              ...(effective.value.invoiceData.number ? { invoiceNumber: effective.value.invoiceData.number } : {}),
            },
            printed: ticketPrinted,
            ownerConfirmed: input.booking.companyPaidTicketConfirmed === true,
            purchaseInvoices: allPurchases, clients: allClients,
          });
          if (ticketPayer.blocker) blockers.push(ticketPayer.blocker);
          if (ticketPayer.warning) warnings.push(ticketPayer.warning);
          // The reading bound is the one create reads again (`ticketPrintedOf` on the fresh parse).
          const reading = ticketDocumentReading(parsedDocument.text, effective.value.invoiceData.number ?? undefined,
            ticketPrintedOf(parsedDocument, material.fileName));
          boundTicketPayer = ticketPayerBinding(ticketPayer, reading, input.booking.companyPaidTicketConfirmed === true) as unknown as PlanRecord;
        }
        const planInput: ExecutionPlanInput = {
          normalizedArgs: effective.value.fingerprint,
          sourceIdentities: [{ ...snapshot.identity } as unknown as PlanRecord],
          liveSnapshot: planProjection,
          commands: [
            { id: "accounting-document-create", category: "purchase_invoice_create", reviewProjection: bookingProjection },
            { id: "accounting-document-upload", category: "purchase_invoice_upload", reviewProjection: { file_name: material.fileName, source_sha256: material.source_sha256 } },
          ],
          counts: { blockers: blockers.length, warnings: warnings.length },
          totals: {
            ...(input.booking.vatPrice !== undefined ? { vat_price: input.booking.vatPrice } : {}),
            ...(input.booking.grossPrice !== undefined ? { gross_price: input.booking.grossPrice } : {}),
          },
          exclusions: [],
          reviews: [],
          privatePayload: {
            source_sha256: material.source_sha256,
            source_paths: [planBoundFileReference(input.source, snapshot, FILE_REFERENCE_OPERATIONS.receipt)],
            ...(orderReferenceNote !== undefined ? { order_reference_note: orderReferenceNote } : {}),
            ...(supplierIdentifierAcknowledged ? { supplier_identifier_acknowledged: { ...supplierIdentifierAcknowledged } } : {}),
            ...(boundTicketPayer ? { ticket_payer: boundTicketPayer } : {}),
          },
        };
        // ...but a bound booking is not by itself approval. When the supplier
        // did not resolve, or a blocker stands, the preview reports
        // "needs_input" and tells the operator to resolve it BEFORE booking —
        // so minting here handed back a fully usable create credential attached
        // to a preview that says it is not ready. (computeEffectiveBooking can
        // resolve the supplier through clients.get while the preview's own
        // resolution failed, e.g. a transient clients.listAll error, so the two
        // genuinely disagree.) The projection is still computed and shown for
        // review; only the credential is withheld. Mirrors the sale-invoice
        // façade, which issues no handle on needs_input.
        const approvable = supplierResolution.status === "resolved" && blockers.length === 0;
        if (approvable) {
          planHandle = this.runtimeSafetyContext.planStore.issue(ACCOUNTING_DOCUMENT_PLAN_DOMAIN, planInput);
        }
        // Advisory, after the plan is issued (never part of it, never a blocker):
        // the rate is compared with the ECB rate of the invoice date.
        const ecbCheck = await checkInvoiceEcbRate(creationRateCheckInput({
          currency: effective.value.currencyCode, currency_rate: effective.value.invoiceData.currency_rate,
          date: effective.value.invoiceData.create_date, gross_price: input.booking.grossPrice ?? effective.value.comparisonGross,
          vat_price: input.booking.vatPrice, base_net_price: effective.value.invoiceData.base_net_price,
          base_vat_price: effective.value.invoiceData.base_vat_price, base_gross_price: effective.value.invoiceData.base_gross_price,
        }));
        if (ecbCheck?.status === "deviates") warnings.push({ code: ecbCheck.finding.code, message: ecbCheck.finding.message });
        else if (ecbCheck?.status === "unavailable") warnings.push({ code: "ecb_rate_check_skipped", message: ecbCheck.note });
      }

      // Outside the approval projection. A layout match never resolves a supplier or changes a blocker.
      const { knowledge, unavailable } = await previewDocumentKnowledge(this.api, extracted);
      const preview: AccountingDocumentPreview = {
        ...(input.includeSourceText && !input.booking ? { sourceText: parsedDocument.text } : {}),
        extraction: {
          ...(knowledge ? { document_knowledge: knowledge } : {}),
          ...(unavailable ? { document_knowledge_unavailable: unavailable } : {}),
          source_sha256: material.source_sha256,
          page_count: parsedDocument.pageCount,
          ...(isInvoiceImage(parsedDocument, material.fileName) ? { image_source: true as const } : {}),
          ...(minOcrConfidence !== undefined ? { min_ocr_confidence: minOcrConfidence } : {}),
          ...(parsedDocument.ocrPartialFailure ? { partial_ocr_failure: true } : {}),
          confidence_signals: signals,
          fields: fieldsWithoutRawText as Omit<ExtractedReceiptFields, "raw_text">,
          llm_fallback: llmFallback,
          warnings: extractionWarnings,
        },
        vatValidation: {
          valid: Boolean(vatValidationRaw.valid),
          errors: (vatValidationRaw.errors as string[] | undefined) ?? [],
          warnings: (vatValidationRaw.warnings as string[] | undefined) ?? [],
          ...(vatValidationRaw.summary ? { summary: vatValidationRaw.summary as Record<string, unknown> } : {}),
        },
        supplierResolution,
        duplicate,
        ...(proposedBooking ? { proposedBooking } : {}),
        ...(intakeScan.scan_available && !intakeScan.skipped_no_eur_amount && intakeScan.suspects.length > 0
          ? { possibleDuplicatePostings: intakeScan.suspects }
          : {}),
        blockers,
        warnings,
        planProjection,
        ...(orderReferenceNote !== undefined ? { orderReferenceNote } : {}),
        ...(planHandle !== undefined ? { planHandle } : {}),
        ...(bookingProjection !== undefined ? { bookingProjection } : {}),
      };
      return ok(preview);
    } finally {
      await material.cleanup();
    }
  }

  /** The wrong-company signal the document raises for the active company, if any. */
  private wrongCompanySignal(path: string, fileName: string, parsed?: ParsedDocument): Promise<typeof WRONG_COMPANY_SIGNALS[number] | undefined> {
    return wrongCompanySignal(this.api, path, fileName, parsed);
  }

  async create(input: ExecuteAccountingDocumentInput): Promise<OperationOutcome<AccountingDocumentExecution>> {
    if (!/^[0-9a-f]{64}$/.test(input.sourceSha256 ?? "")) {
      return fail("source_sha256_required", "source_sha256 from the reviewed preview is required", "never");
    }

    // Consume the reviewed plan (consume-once). The handle is REQUIRED for
    // create: every create must follow a mode='prepare' in the same scope
    // (profile + catalog + connection), giving mandatory replay + scope
    // protection. A missing/replayed/out-of-scope handle is a hard failure —
    // the handle is not itself approval, and source_sha256 still binds the
    // reviewed bytes, but a create with no prepared handle is refused outright.
    if (input.planHandle === undefined) {
      return fail("plan_handle_required", "mode='create' requires the plan_handle from the reviewed mode='prepare'.", "never");
    }
    let storedPlan;
    try {
      storedPlan = this.runtimeSafetyContext.planStore.consume(input.planHandle, ACCOUNTING_DOCUMENT_PLAN_DOMAIN);
    } catch (error) {
      const code = (error as { code?: string }).code ?? "plan_handle_invalid";
      return fail(code, "The reviewed execution plan could not be consumed.", "never");
    }

    const snapshot = await loadSnapshot(input.source, this.runtimeSafetyContext, input.snapshot);
    // Re-verify the reviewed bytes BEFORE any API mutation (H15 TOCTOU close).
    if (snapshot.identity.digest_sha256 !== input.sourceSha256) {
      return fail("digest_mismatch", "The document no longer matches the reviewed source bytes.", "never");
    }
    // The full identity the plan bound at prepare (bytes, size, extension and
    // canonical location): a copied or moved document is plan drift too — the
    // same code the effective-model fingerprint below returns for another file.
    try {
      assertFileInputSnapshotIdentity(snapshot, storedPlan.sourceIdentities[0], {
        allowedExtensions: INVOICE_DOCUMENT_EXTENSIONS,
        maxSize: MAX_INVOICE_DOCUMENT_SIZE,
      });
    } catch (error) {
      if (!(error instanceof FileInputSnapshotError)) throw error;
      return fail("plan_drift", error.code === "file_input_changed"
        ? "The document file (bytes or location) no longer matches the reviewed plan. Re-run mode='prepare' on the file to book and review again."
        : "The reviewed plan's document identity is invalid. Re-run mode='prepare' and review again.", "never");
    }
    const material = await materializeSnapshot(snapshot, input.source, this.runtimeSafetyContext);
    try {
      return await withTicketCheckedCreate<OperationOutcome<AccountingDocumentExecution>, GuidedCreateContext>(this.api, material.source_sha256, {
      ownerHold: hold => fail(hold.code, hold.message, "never"),
      preflight: async () => {
      // P0-1 drift gate: recompute the canonical effective model FRESH (live
      // supplier name, live VAT defaults, live dimension validation) and
      // compare it byte-for-byte against the model the operator reviewed at
      // prepare. ANY material difference — source bytes, supplier, number,
      // dates, items, accounts, dimensions, VAT config, totals, currency,
      // rate, base amounts, liability account, references, notes, duplicate
      // policy — rejects as plan_drift with ZERO API writes.
      // The order-reference notes line prepare derived from these same bytes
      // (stored with their digest) is added again, idempotently — never re-parsed.
      const stored = isRecord(storedPlan.privatePayload) ? storedPlan.privatePayload : {};
      const storedOrderReferenceNote = stored.source_sha256 === material.source_sha256 && typeof stored.order_reference_note === "string"
        ? stored.order_reference_note
        : undefined;
      const booking = { ...input, notes: appendOrderReferenceNote(input.notes, storedOrderReferenceNote) };
      const effective = await this.computeEffectiveBooking(booking, material.source_sha256, material.fileName);
      if (!effective.ok) return { stop: effective };
      const acknowledged = isRecord(stored.supplier_identifier_acknowledged) ? stored.supplier_identifier_acknowledged : undefined;
      if (
        canonicalPlanJson(storedPlan.normalizedArgs) !== canonicalPlanJson(effective.value.fingerprint) ||
        (acknowledged !== undefined && acknowledged.client_id !== input.supplierClientId)
      ) {
        const differing = driftedPlanFields(storedPlan.normalizedArgs, effective.value.fingerprint);
        const supplierAck = acknowledged !== undefined && acknowledged.client_id !== input.supplierClientId ? ["supplier_client_id (acknowledged)"] : [];
        const names = [...new Set([...differing, ...supplierAck])];
        return { stop: fail("plan_drift", `The reviewed booking plan no longer matches the requested create model.${names.length > 0 ? ` Fields that differ: ${names.join(", ")}.` : ""} Re-run mode='prepare' with the final booking fields and review again. Every booking field, the totals (vat_price, gross_price) included, is bound at that prepare, so create must repeat the same values.`, "never") };
      }
      // The acknowledged client must still carry the printed identifier and
      // must still not be the active company: re-read it and the own
      // identifiers past the cache (either may have changed since prepare).
      if (acknowledged !== undefined) {
        this.api.clients.invalidateListCache();
        const client = await this.api.clients.get(input.supplierClientId);
        // A failed list read degrades as in wrongCompanySignal; with no own id left, the veto below refuses.
        const allClients = await this.api.clients.listAll().catch(() => []);
        const own = await resolveOwnCompanyIdentifiers(this.api, allClients, { fresh: true });
        const kind = acknowledged.matched === "vat_no" ? "vat_no" : "reg_code";
        if (clientIdentifier(client, kind) !== acknowledged.identifier) {
          return { stop: fail("plan_drift", "The supplier's registry code or VAT number no longer matches the printed identifier that acknowledged the contested supplier ids. Re-run mode='prepare' and review again.", "never") };
        }
        // The same own-ID veto as at prepare, over the acknowledged identifier
        // alone; nothing is acknowledged when neither own id can be read.
        const recheck = printedSupplierIdentifierMatch(
          client,
          kind === "vat_no" ? { supplier_vat_no: acknowledged.identifier } : { supplier_reg_code: acknowledged.identifier },
          own,
        );
        if (recheck?.matched !== kind || recheck.identifier !== acknowledged.identifier) {
          return { stop: fail("plan_drift", "The acknowledged supplier now carries one of the active company's own identifiers, or the company's own identifiers cannot be read. Re-run mode='prepare' and review again.", "never") };
        }
      }
      // Re-check the document before any write, on a parse of the snapshot
      // that is uploaded: a handle issued earlier (other own-company identity,
      // older extraction, a page that parsed then) must not book another
      // company's document or one only partly read (#65).
      const parsedAtCreate = await parseDocument(material.path);
      const coverageGap = pageCoverageGap(parsedAtCreate);
      if (coverageGap) {
        return { stop: fail("page_coverage_incomplete", `${creationGatingSignalWarning("page_coverage_incomplete", { page_coverage: coverageGap })} Nothing was written.`, "never") };
      }
      const wrongCompany = await this.wrongCompanySignal(material.path, material.fileName, parsedAtCreate);
      if (wrongCompany !== undefined) {
        return { stop: fail(wrongCompany, CREATION_GATING_SIGNAL_WARNINGS[wrongCompany], "never") };
      }
      return { context: { stored, effective, parsedAtCreate } };
      },
      // The required ticket decision, under the same lock, after the preflight and before any write.
      ticket: async ({ stored, effective, parsedAtCreate }) => {
      // The required ticket decision on fresh bank rows and purchase invoices: the plan bound what mattered at review
      // (whether it is a ticket, the proving row, its basis and references, the printed values), and each must hold
      // again (`ticketPlanDrift`). The owner's bound confirmation (company_paid_ticket_confirmed, in the fingerprint)
      // stands for the payer proof alone.
      if (input.companyPaidTicketConfirmed === true) return { pass: true };
      const binding = isRecord(stored.ticket_payer) ? stored.ticket_payer : undefined;
      const reading = assessTravelTicketDocument(parsedAtCreate.text, material.fileName);
      if (binding === undefined && !reading.isTicket) return { pass: true };
      this.api.purchaseInvoices.invalidateListCache();
      // The fresh reading's material printed fields (never the ones bound at review) decide and are compared.
      const freshPrinted: TicketPrintedValues = ticketPrintedOf(parsedAtCreate, material.fileName);
      const decided = await decideTicketPayer(this.api, {
        reading, route: "guided", text: parsedAtCreate.text,
        values: {
          supplierClientId: input.supplierClientId, gross: effective.value.comparisonGross, currency: effective.value.currencyCode,
          date: effective.value.invoiceData.create_date,
          ...(effective.value.invoiceData.number ? { invoiceNumber: effective.value.invoiceData.number } : {}),
        },
        printed: freshPrinted,
        purchaseInvoices: await this.api.purchaseInvoices.listAll(), clients: [], fresh: true,
      });
      const drift = ticketPlanDrift(binding, decided,
        ticketDocumentReading(parsedAtCreate.text, effective.value.invoiceData.number ?? undefined, freshPrinted));
      return drift ? { stop: fail("plan_drift", drift, "never") } : { pass: true };
      },
      write: async ({ effective }) => {
      const { invoiceData, isVatReg, blockOnDuplicate, allowDuplicateInvoiceNumber, grossAmountEur, accounts } = effective.value;
      const supplierName = effective.value.supplierName;
      const invoiceNumber = invoiceData.number;
      const items = invoiceData.items;

      // Re-check the reviewed supplier+number against FRESH live invoices: one
      // may have been booked between prepare and create — here, in the UI or
      // by another process — so bypass the 120 s list cache.
      const duplicates = await scanPurchaseIntakeDuplicates(this.api, {
        supplierClientId: invoiceData.clients_id, invoiceNumber,
        grossPrice: input.grossPrice, invoiceDate: input.invoiceDate, currency: invoiceData.cl_currencies_id,
        derivedGrossPrice: effective.value.comparisonGross,
      });
      if (duplicates.comparisonUnavailable) {
        return fail("purchase_duplicate_comparison_required",
          (duplicates.kind === "amount_date"
            ? "Blank invoice numbers require a positive finite supplied gross_price and a valid invoice_date for duplicate review."
            : "The same-supplier amount/date duplicate review needs a nonzero gross and a valid invoice_date.") +
            ` Missing or invalid: ${duplicates.comparisonUnavailable.join(", ")}. Supply the original document values and prepare again.`, "never");
      }
      const refusal = purchaseIntakeDuplicateRefusal(duplicates, allowDuplicateInvoiceNumber);
      if (refusal) return fail(refusal.category, `${refusal.error} (id ${duplicates.invoiceIds.join(", ")}).`, "never");

      // Cross-mechanism intake duplicate guard — BEFORE any invoice/document
      // mutation. Uncached, like the invoice re-check above: a bank posting
      // booked since prepare must be seen.
      this.api.journals.invalidateListCache();
      const duplicateScan = await checkIntakeCashDuplicates(this.api, {
        grossAmountEur,
        invoiceDate: input.invoiceDate,
      });
      if (blockOnDuplicate && hasIntakePostingSuspects(duplicateScan)) {
        return fail("possible_duplicate_posting", `Possible duplicate bank posting. ${describeIntakePostings(duplicateScan.suspects)}`, "never");
      }
      // Advisory only (never blocks; block_on_duplicate stays scoped to bank
      // postings): a live journal already referencing the reviewed number.
      const journalReferenceScan = await checkJournalReferences(this.api, [invoiceNumber]);

      let result;
      try {
        result = await createWithFollowUpAudit(this.api.purchaseInvoices, "process_accounting_document",
          invoiceData, input.vatPrice, input.grossPrice, isVatReg, accounts);
      } catch (error: unknown) {
        if (error instanceof InvoiceCreationError) {
          return documentCreationFailure("invoice_creation_failed", error);
        }
        throw error;
      }
      if (!result.id) {
        // Same post-mutation shape: the create call returned without an id, so
        // a record may exist that we cannot name.
        return fail("invoice_id_missing", "Purchase invoice was created but no invoice ID was returned.", "never", {
          mutationOccurred: true,
        });
      }

      // APPROVAL ONE (create + upload). An uncertain upload holds the invoice for review.
      const uploadFailure = await uploadSourceDocumentOrDelete(this.api, result.id, material.fileName, material.contentsBase64, "process_accounting_document", draftFingerprint(result));
      if (uploadFailure !== undefined) {
        return documentCreationFailure("document_upload_failed", uploadFailure);
      }

      logDocumentPurchaseInvoiceAudit({
        tool: "process_accounting_document",
        invoiceId: result.id,
        createdSummary: `Created purchase invoice "${invoiceNumber}" from document`,
        supplierName,
        invoiceNumber,
        invoiceDate: input.invoiceDate,
        totalVat: input.vatPrice,
        totalGross: input.grossPrice,
        items,
        fileName: material.fileName,
      });

      // Advisory duplicate candidate (invoice already created above). The op
      // exposes the STRUCTURED scan + candidate UNWRAPPED; the guided façade —
      // the sole wrapUntrustedOcr site — formats the warning lines and wraps
      // the untrusted journal titles there (F-RESOLVER-FACADE-WRAP).
      const duplicateCandidate: DuplicatePostingCandidate = {
        accountId: -1, dimensionId: null, amount: grossAmountEur ?? 0, direction: "C", date: input.invoiceDate,
      };

      // Approval two reviews the actual uploaded draft. Never mint authority
      // from a POST echo or a draft whose readback differs from the write model.
      let confirmPlanHandle: string | undefined;
      let readbackMismatch: string[] | undefined;
      let draftReadbackUnavailable = false;
      let actualDraft: PurchaseInvoice | undefined;
      try {
        this.api.purchaseInvoices.invalidateListCache();
        actualDraft = await this.api.purchaseInvoices.get(result.id);
        readbackMismatch = draftReadbackMismatches(actualDraft, invoiceData,
          { vatPrice: input.vatPrice, grossPrice: input.grossPrice }, isVatReg, accounts);
        if (actualDraft.id !== result.id) readbackMismatch.push("id");
        if (actualDraft.status !== "PROJECT") readbackMismatch.push("status");
        if (readbackMismatch.length === 0) {
          // The matches this approval acknowledged (allow_duplicate_invoice_number); confirm rescans.
          confirmPlanHandle = issueConfirmPlan(this.runtimeSafetyContext, ACCOUNTING_DOCUMENT_CONFIRM_DOMAIN, "accounting-document-confirm",
            result.id, draftFingerprint(actualDraft), { accepted: duplicates.invoiceIds, acknowledgementRequired: [] });
        }
      } catch {
        // Fail-safe: the invoice already exists; a plan-mint failure degrades to
        // no confirm handle rather than failing a completed mutation.
        confirmPlanHandle = undefined;
        draftReadbackUnavailable = actualDraft === undefined;
      }

      const execution: AccountingDocumentExecution = {
        createdInvoiceId: result.id,
        documentUploaded: true,
        result: actualDraft ?? result,
        duplicateScan,
        duplicateCandidate,
        ...(duplicateScan.suspects.length > 0 ? { possibleDuplicatePostings: duplicateScan.suspects } : {}),
        journalReferenceScan,
        ...(duplicates.invoiceIds.length > 0
          ? { duplicateInvoiceAcknowledged: { kind: duplicates.kind as "number" | "amount_date_other_number", existingInvoiceIds: duplicates.invoiceIds } }
          : {}),
        ...(confirmPlanHandle ? { confirmPlan: { planHandle: confirmPlanHandle, invoiceId: result.id } } : {}),
        ...(readbackMismatch?.length ? { readbackMismatch } : {}),
        ...(draftReadbackUnavailable ? { draftReadbackUnavailable: true as const } : {}),
      };
      return ok(execution);
      },
      });
    } finally {
      await material.cleanup();
    }
  }

  // Step 3 — the SEPARATE confirm/link step. Consumes the confirm plan minted by
  // create (ACCOUNTING_DOCUMENT_CONFIRM_DOMAIN) and registers the DRAFT invoice.
  // Confirm compares the reviewed actual draft with fresh reads. It never
  // re-reads the source or re-runs extraction.
  async confirmDraft(input: ConfirmAccountingDocumentInput): Promise<OperationOutcome<AccountingDocumentConfirmation>> {
    // Consume the reviewed confirm plan (consume-once). A missing/replayed/invalid
    // handle is a HARD fail-closed error — the plan handle is NOT itself approval.
    if (input.planHandle === undefined) {
      return fail("plan_handle_required", "mode='confirm' requires the plan_handle from the create step's confirm_plan.", "never");
    }
    let storedPlan;
    try {
      storedPlan = this.runtimeSafetyContext.planStore.consume(input.planHandle, ACCOUNTING_DOCUMENT_CONFIRM_DOMAIN);
    } catch (error) {
      const code = (error as { code?: string }).code ?? "plan_handle_invalid";
      return fail(code, "The reviewed confirm plan could not be consumed.", "never");
    }

    const planned = storedPlan.normalizedArgs;
    const planDuplicates = planConfirmDuplicateBinding(planned);
    if (typeof planned.invoice_id !== "number" || !Number.isSafeInteger(planned.invoice_id) || planned.invoice_id <= 0 || typeof planned.draft_fingerprint !== "string"
      || planDuplicates === undefined) {
      return fail("plan_drift", "The reviewed confirm plan no longer matches the requested invoice_id.", "never");
    }
    const invoiceId = input.invoiceId ?? planned.invoice_id;
    if (planned.invoice_id !== invoiceId) {
      return fail("plan_drift", "The reviewed confirm plan no longer matches the requested invoice_id.", "never");
    }

    return withPurchaseInvoiceLock<OperationOutcome<AccountingDocumentConfirmation>>(this.api, async () => {
    const readReviewedDraft = async (): Promise<PurchaseInvoice | undefined> => {
      this.api.purchaseInvoices.invalidateListCache();
      try {
        const draft = await this.api.purchaseInvoices.get(invoiceId);
        return draft.id === invoiceId && draft.status === "PROJECT" && draftFingerprint(draft) === planned.draft_fingerprint ? draft : undefined;
      } catch { return undefined; }
    };
    const draft = await readReviewedDraft();
    if (!draft) return fail("draft_changed", `The reviewed draft changed or could not be read. Check invoice ${invoiceId} in e-arveldaja or use inspect_accounting_record (entity "purchase_invoices", id ${invoiceId}). Obtain fresh approval before confirming. Do not create it again.`, "never");

    // GitHub #63 (P4): a non-VAT draft is read fresh; one carrying a VAT account
    // registers only when the non-deductible proof accepts it on a fresh chart.
    const confirmVatReg = await isCompanyVatRegistered(this.api, { purchaseDate: draft.create_date, freshVatInfo: true });
    const chart = !confirmVatReg && draft.items?.some(hasVatAccountFields)
      ? await this.api.readonly.getAccounts({ fresh: true }) : undefined;

    // Prerequisite lookups may await: compare once more at the register boundary.
    const latest = await readReviewedDraft();
    if (!latest) return fail("draft_changed", "The draft changed after the confirmation review or could not be read; review the existing draft again before confirming it.", "never");
    const refusal = purchaseRegistrationRefusal(latest, confirmVatReg, chart);
    if (refusal?.code === "reverse_charge_register_refused") {
      return fail(refusal.code,
        `Purchase invoice ${invoiceId} is not registered: ${refusal.reason}. Fix the rows in e-arveldaja or recreate the draft.`, "never");
    }
    if (refusal?.code === "nonvat_form_unproven") {
      return fail(refusal.code,
        `Purchase invoice ${invoiceId} is not registered: its VAT-account rows are not a proven non-deductible form (${refusal.reason}). Fix it in e-arveldaja or recreate it.`,
        "never");
    }
    if (refusal) {
      return fail("purchase_totals_mismatch", "Check the existing draft's line amounts, VAT and base totals against the document before confirming.", "never");
    }
    // The same invoice may have been entered elsewhere since create (Astra B5):
    // rescan right before registering; only the matches the owner accepted pass. A
    // refusal returns a fresh handle bound to this verified draft and the matches shown.
    const draftFingerprintReviewed = draftFingerprint(latest);
    const duplicateRefusal = await planConfirmDuplicateRefusal(this.api, latest, planDuplicates, input.acknowledgedDuplicateInvoiceIds, {
      call: "process_accounting_document with mode='confirm'",
      mintHandle: binding => issueConfirmPlan(this.runtimeSafetyContext, ACCOUNTING_DOCUMENT_CONFIRM_DOMAIN, "accounting-document-confirm",
        invoiceId, draftFingerprintReviewed, binding),
    });
    if (duplicateRefusal) {
      return fail(duplicateRefusal.category, `${duplicateRefusal.error}${duplicateRefusal.existing_invoice_ids ? ` (id ${duplicateRefusal.existing_invoice_ids.join(", ")})` : ""}.`, "never", {
        duplicateReview: {
          created_invoice_id: invoiceId,
          ...(duplicateRefusal.existing_invoice_ids ? { existing_invoice_ids: duplicateRefusal.existing_invoice_ids } : {}),
          next_action: duplicateRefusal.next_action,
          ...(duplicateRefusal.confirm_plan ? { confirm_plan: duplicateRefusal.confirm_plan } : {}),
        },
      });
    }
    // Register via the same API confirm_purchase_invoice uses (PATCH .../register).
    const result = await this.api.purchaseInvoices.confirm(invoiceId);
    logAudit({
      tool: "process_accounting_document", action: "CONFIRMED", entity_type: "purchase_invoice",
      entity_id: invoiceId,
      summary: `Confirmed purchase invoice ${invoiceId} from document`,
      details: {},
    });

    // Best-effort confirm receipt: read the registered invoice back so the
    // ledger-affecting approval names the supplier + gross, not a bare id.
    // Reading the stored invoice entity is trusted ledger state (NOT a re-read of
    // the OCR source), and it is FAIL-SAFE — the registration already succeeded,
    // so a read-back error degrades to an id-only receipt, never a failure.
    let echoedSupplierName: string | undefined;
    let echoedGross: number | undefined;
    let echoedCurrency: string | undefined;
    let echoedBaseGross: number | undefined;
    try {
      const registered = await this.api.purchaseInvoices.get(invoiceId);
      echoedSupplierName = registered.client_name !== undefined ? desandboxText(registered.client_name) : undefined;
      echoedGross = registered.gross_price;
      echoedCurrency = registered.cl_currencies_id;
      echoedBaseGross = registered.base_gross_price;
    } catch {
      echoedSupplierName = undefined;
      echoedGross = undefined;
      echoedCurrency = undefined;
      echoedBaseGross = undefined;
    }
    return ok({
      confirmedInvoiceId: invoiceId,
      status: "CONFIRMED",
      mutationOccurred: true,
      result,
      ...(echoedSupplierName !== undefined ? { echoedSupplierName } : {}),
      ...(echoedGross !== undefined ? { echoedGross } : {}),
      ...(echoedCurrency !== undefined ? { echoedCurrency } : {}),
      ...(echoedBaseGross !== undefined ? { echoedBaseGross } : {}),
    });
    });
  }
}

export function createAccountingDocumentOperations(
  api: ApiContext,
  runtimeSafetyContext: RuntimeSafetyContext,
): AccountingDocumentOperations {
  return new AccountingDocumentOperationsImpl(api, runtimeSafetyContext);
}

/** Top-level keys whose canonical value differs between the reviewed plan and the create model (names only, no values). */
function driftedPlanFields(stored: unknown, current: Record<string, unknown>): string[] {
  const reviewed = isRecord(stored) ? stored : {};
  const keys = new Set([...Object.keys(reviewed), ...Object.keys(current)]);
  return [...keys].filter((key) => canonicalPlanJson(reviewed[key] ?? null) !== canonicalPlanJson(current[key] ?? null)).sort();
}
