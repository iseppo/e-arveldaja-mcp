import { logAudit } from "../audit-log.js";
import { wrapUntrustedOcr } from "../mcp-json.js";
import { sanitizeUploadFileName } from "../file-validation.js";
import { checkIntakeCashDuplicates, formatDuplicatePostingWarnings } from "../bank-posting-duplicate-guard.js";
import { checkJournalReferences, type JournalReferenceHit } from "../journal-reference-scan.js";
import { DEFAULT_LIABILITY_ACCOUNT } from "../accounting-defaults.js";
import { roundMoney } from "../money.js";
import { REDUCED_VAT_RATES, STANDARD_VAT_RATE_TIMELINE, standardVatRateOn, vatRatesInForceOn } from "../estonian-tax-rules.js";
import { isProjectTransaction } from "../transaction-status.js";
import { PurchaseVatHistoricalReviewError } from "../company-vat-status.js";
import { MIXED_VAT_RATE_HOLD_NOTE, NON_EUR_RECEIPT_NOTE } from "../receipts/booking-policy.js";
import { snapshotBankTransaction, compareBankTransactionMaterial, snapshotLinkedInvoice } from "../banking/transaction-material-snapshot.js";
import { bankConfirmationPartial } from "../banking/confirmation-outcome.js";
import { longerNumberInvoices, longerNumberText, countedNamedNumbers, describeNamedNumbers, invoiceNumbersNamedInText, namedInvoicePoolEntries, otherNamedInvoice, PAYMENT_TEXT_NAMES_OTHER_INVOICE, readNamedNumbers, unknownNamedNumber, withLedgerNumbers } from "../banking/reconciliation/document-reference.js";
import { spellsNumber } from "../banking/reconciliation/payment-text-number.js";
import { journalReferenceKey } from "../journal-reference-scan.js";
import { scanPurchaseIntakeDuplicates } from "../documents/purchase-invoice-lock.js";
import { einvoiceSupplierInvoiceIds, einvoiceSupplierSignal } from "../documents/einvoice-supplier.js";
import { recheckedJournals } from "../receipts/journal-recheck.js";
import { withTicketCheckedCreate } from "../documents/ticket-payer.js";
import { isTravelTicketDocument, TRAVEL_TICKET_PAYER_UNPROVEN } from "../receipts/company-paid-ticket.js";
import type { OwnerReceiptHold } from "../receipts/owner-booking.js";
import { draftFingerprint, draftReadbackMismatches } from "../documents/purchase-draft-verification.js";
import { registeredMaterialFingerprint } from "../purchase-invoice-draft-fingerprint.js";
import { MutationIndeterminateError, describeMutationCause, classifyMutationFailure } from "../mutation-outcome.js";
import { HttpError } from "../http-client.js";
import { isInvalidatedPurchaseInvoice } from "../purchase-invoice-status.js";
import type { CreatePurchaseInvoiceData, PurchaseInvoice, PurchaseInvoiceItem, Transaction } from "../types/api.js";
import { type ApiContext, tagNotes } from "./crud/shared.js";
import { applyPurchaseVatDefaults, normalizeVatRate } from "./purchase-vat-defaults.js";
import { withoutUndeductedVatFields } from "../input-vat-history.js";
import type { BookingSuggestion, ExtractedReceiptFields, InvoiceSummaryForMatching } from "./receipt-extraction.js";
import { computeTermDays } from "../receipts/term-days.js";
import { amountConsistencyIssues, extractOrderReferences, extractPaymentReferences, snapVatRate } from "./receipt-extraction.js";
import { appendOrderReferenceNote, orderReferenceNoteLine } from "../order-reference-note.js";
import { InvoiceCreationError, PurchaseInvoiceDraftVerificationError, PurchaseInvoiceTotalsCorrectionError, previewPurchaseInvoiceTotals } from "../api/purchase-invoices.api.js";
import { sha256Hex } from "./receipt-inbox-files.js";
import { recordReceiptAttachmentDigest } from "../receipts/attachment-digest-store.js";
import type { SupplierResolution } from "./supplier-resolution.js";
import { findBestTransactionMatch } from "./receipt-inbox-matching.js";
import type {
  ReceiptBatchExecutionMode,
  ReceiptBatchFileResult,
  ReceiptFileSnapshot,
  ReceiptProcessingContext,
} from "./receipt-inbox-types.js";

const EXACT_MATCH_THRESHOLD = 90;
const PAYMENT_TEXT_CONFLICT_CONFIDENCE = 85;

function purchaseInvoiceNamedInPayment(
  namedNumbers: ReadonlySet<string>,
  supplierId: number | undefined,
  invoices: readonly PurchaseInvoice[],
  candidateNumber: string | undefined,
  candidateId = 0,
) {
  if (namedNumbers.size === 0 || supplierId === undefined) return undefined;
  // The receipt's own number is never "another invoice named", as in the bank reconciliation veto.
  return otherNamedInvoice(namedNumbers, { type: "purchase_invoice", id: candidateId, clients_id: supplierId, number: candidateNumber ?? null },
    invoices.flatMap(invoice => invoice.id !== undefined && invoice.clients_id === supplierId && !isInvalidatedPurchaseInvoice(invoice)
      ? [{ type: "purchase_invoice" as const, id: invoice.id, clients_id: invoice.clients_id, number: invoice.number }]
      : []));
}

export function buildDryRunCreatedInvoicePreview(invoiceNumber: string) {
  return {
    number: invoiceNumber,
    status: "would_create",
    confirmed: false,
    uploaded_document: false,
  };
}

/** Deletes an unconfirmed draft only. Preserve the underlying cleanup error for review. */
export async function discardAndReport(
  api: ApiContext,
  invoice: Pick<PurchaseInvoice, "id" | "base_document_files_id">,
  expectedFingerprint: string,
  notes: string[],
  messages: {
    reason: string;
    onDiscarded: (invoiceId: number, outcome: "deleted") => string;
    onDiscardFailed: (invoiceId: number, failureMessage: string) => string;
  },
): Promise<{ error: unknown } | undefined> {
  if (!invoice.id) return undefined;
  try {
    const outcome = invoice.base_document_files_id == null
      ? await api.purchaseInvoices.discardCreatedInvoice(invoice.id, expectedFingerprint)
      : await api.purchaseInvoices.discardCreatedInvoice(invoice.id, expectedFingerprint, invoice.base_document_files_id);
    // A deleted draft leaves no trace in e-arveldaja: the local audit log is the record.
    logAudit({ tool: "process_receipt_batch", action: "DELETED", entity_type: "purchase_invoice", entity_id: invoice.id,
      summary: `Created receipt invoice deleted (unconfirmed draft) after ${messages.reason}.`,
      details: { follow_up_failed: true, reason: messages.reason } });
    notes.push(messages.onDiscarded(invoice.id, outcome));
    return undefined;
  } catch (discardError) {
    const failureMessage = discardError instanceof Error ? discardError.message : String(discardError);
    notes.push(messages.onDiscardFailed(invoice.id, failureMessage));
    return { error: discardError };
  }
}

function buildSyntheticItem(
  suggestion: BookingSuggestion,
  description: string,
  amount: number,
  purchaseArticlesWithVat: ReceiptProcessingContext["purchaseArticlesWithVat"],
  isVatRegistered: boolean,
  vatRateDropdown?: string,
): PurchaseInvoiceItem {
  return applyPurchaseVatDefaults(
    purchaseArticlesWithVat,
    {
      ...suggestion.item,
      total_net_price: amount,
      custom_title: description,
      // Keep a legacy reverse-charge history rate until the shared defaults
      // map its reduced rate to the reverse option and write the canonical 0.
      vat_rate_dropdown: suggestion.item.reversed_vat_id != null
        ? suggestion.item.vat_rate_dropdown
        : vatRateDropdown ?? suggestion.item.vat_rate_dropdown ?? "-",
    },
    isVatRegistered,
  );
}

function numericVatRate(dropdown: string | undefined | null): number | undefined {
  if (dropdown === undefined || dropdown === null) return undefined;
  const parsed = Number(String(dropdown).replace(",", ".").replace("%", "").trim());
  return String(dropdown).trim() !== "" && String(dropdown).trim() !== "-" && Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * VAT rate for the synthetic receipt item, derived from the extracted totals
 * and the invoice date — never copied blindly from history (a 22% history row
 * on a 24% receipt) or defaulted to "-" when VAT was charged (keyword path).
 * Returns `review` when the extracted VAT does not snap to the standard rate in
 * force on the invoice date or a valid reduced rate.
 */
export function resolveReceiptVatRateDropdown(
  extracted: Pick<ExtractedReceiptFields, "total_vat" | "invoice_date">,
  netAmount: number,
  suggestionItem: Pick<PurchaseInvoiceItem, "vat_rate_dropdown" | "reversed_vat_id">,
): { rate?: string; review?: string } {
  const standardRate = standardVatRateOn(extracted.invoice_date);
  const isReverseCharge = suggestionItem.reversed_vat_id !== undefined && suggestionItem.reversed_vat_id !== null;
  if (extracted.total_vat === undefined) return {};
  if (isReverseCharge && extracted.total_vat > 0) {
    // The supplier charged VAT (e.g. Estonian OSS VAT), so the document is not
    // reverse charge as printed; booking both would count the VAT twice.
    return {
      review: `Reverse charge is suggested (supplier history, invoice phrase or foreign supplier) but the receipt shows VAT ${extracted.total_vat} charged by the supplier; ` +
        "decide the VAT treatment and book this document on its own (process_accounting_document, or create_purchase_invoice_from_pdf on the standard surface).",
    };
  }
  if (extracted.total_vat === 0) {
    if (!isReverseCharge) return { rate: "-" };
    // RIK's reverse option carries the self-assessed rate; the row dropdown is
    // always 0. Validate legacy history rates before the shared VAT defaults
    // map a supported reduced rate to its reverse option.
    if (standardRate === null) {
      return { review: "Reverse-charge receipt has no valid invoice date to derive the self-assessed VAT rate." };
    }
    const historyRate = numericVatRate(suggestionItem.vat_rate_dropdown);
    if (historyRate === undefined || historyRate <= 0
      || STANDARD_VAT_RATE_TIMELINE.some(period => period.rate === historyRate)) {
      return { rate: "0" };
    }
    const reverseChargeDate = extracted.invoice_date ?? "";
    if (historyRate === 9 && REDUCED_VAT_RATES.some(reduced => reduced.rate === historyRate
      && (reduced.from === null || reverseChargeDate >= reduced.from))) {
      return { rate: "0" };
    }
    return {
      review: `Reverse-charge receipt: the supplier's history VAT rate ${historyRate}% has no supported reverse-charge option ` +
        `mapping in force on the invoice date (standard ${standardRate}%); confirm the self-assessed rate.`,
    };
  }
  const candidates = vatRatesInForceOn(extracted.invoice_date).filter(rate => rate > 0);
  const snapped = snapVatRate(netAmount, extracted.total_vat, candidates);
  if (snapped === undefined) {
    const implied = netAmount > 0 ? roundMoney(extracted.total_vat / netAmount * 100) : undefined;
    return {
      review: `Extracted VAT ${extracted.total_vat} on net ${netAmount}${implied !== undefined ? ` implies ${implied}%` : ""}, ` +
        `which matches neither the standard rate${standardRate !== null ? ` ${standardRate}%` : ""} in force on the invoice date nor a valid reduced rate.`,
    };
  }
  return { rate: String(snapped) };
}

/**
 * The pure amount checks of an automatic receipt booking, run before ANY write
 * (the batch flow calls it before materializing a supplier as well):
 * - the receipt SOURCE gate: extracted amount_consistency_issues, or
 *   amountConsistencyIssues of the final totals, hold the row in every mode and
 *   for both VAT-registration states;
 * - the VAT-rate review for a VAT-registered company;
 * - createAndSetTotals' own totals rules on the synthetic item
 *   (previewPurchaseInvoiceTotals).
 * Notes carry codes and numbers only (no untrusted text).
 */
export function prepareReceiptInvoiceItem(
  context: Pick<ReceiptProcessingContext, "isVatRegistered" | "purchaseArticlesWithVat" | "fullVatRegistrationFrom">,
  extracted: ExtractedReceiptFields,
  bookingSuggestion: BookingSuggestion,
  description: string,
): { ok: true; item: PurchaseInvoiceItem; grossTotal: number } | { ok: false; notes: string[] } {
  const prepared = prepareReceiptInvoiceItems(context, extracted, bookingSuggestion, description);
  return prepared.ok ? { ok: true, item: prepared.items[0]!, grossTotal: prepared.grossTotal } : prepared;
}

/**
 * The items of an automatic receipt booking (#5c): one per printed VAT-rate line when the
 * extraction proved a mixed-rate breakdown and the company is VAT-registered — the non-taxed
 * line first at rate "-", the rated line last (createAndSetTotals puts the VAT residue on the
 * last row); otherwise the single synthetic item. The checks of prepareReceiptInvoiceItem apply.
 */
export function prepareReceiptInvoiceItems(
  context: Pick<ReceiptProcessingContext, "isVatRegistered" | "purchaseArticlesWithVat" | "fullVatRegistrationFrom">,
  extracted: ExtractedReceiptFields,
  bookingSuggestion: BookingSuggestion,
  description: string,
): { ok: true; items: PurchaseInvoiceItem[]; grossTotal: number } | { ok: false; notes: string[] } {
  if (context.isVatRegistered && context.fullVatRegistrationFrom && extracted.invoice_date && extracted.invoice_date < context.fullVatRegistrationFrom) {
    return { ok: false, notes: [new PurchaseVatHistoricalReviewError(extracted.invoice_date, context.fullVatRegistrationFrom).message] };
  }
  const itemNetAmount = extracted.total_net
    ?? (extracted.total_gross !== undefined && extracted.total_vat !== undefined
      ? roundMoney(extracted.total_gross - extracted.total_vat)
      : undefined);
  if (itemNetAmount === undefined || extracted.total_gross === undefined) {
    return { ok: false, notes: ["Could not derive reliable net/gross totals for invoice creation."] };
  }

  // A proven breakdown explains a VAT that is no single rate of the whole net.
  const mixedVatRates = extracted.mixed_vat_rates?.proven ? extracted.mixed_vat_rates : undefined;
  const vatRate = mixedVatRates ? {} : resolveReceiptVatRateDropdown(extracted, itemNetAmount, bookingSuggestion.item);
  const sourceIssues = [...new Set([
    ...(extracted.amount_consistency_issues ?? []),
    ...amountConsistencyIssues({ ...extracted, total_net: itemNetAmount }),
  ])].filter(code => !mixedVatRates || code !== "vat_rate_implausible");
  if (sourceIssues.length > 0) {
    return {
      ok: false,
      notes: [
        `Held: the extracted amounts are inconsistent (${sourceIssues.join(", ")}; net ${itemNetAmount}, ` +
        `VAT ${extracted.total_vat ?? "none"}, gross ${extracted.total_gross}). Verify the totals and book this document ` +
        "on its own (process_accounting_document, or create_purchase_invoice_from_pdf on the standard surface).",
        ...(vatRate.review ? [vatRate.review] : []),
      ],
    };
  }

  if (vatRate.review && context.isVatRegistered) {
    return { ok: false, notes: [vatRate.review] };
  }

  if (mixedVatRates && context.isVatRegistered) {
    return prepareMixedVatRateItems(context, extracted, bookingSuggestion, description, mixedVatRates, extracted.total_gross);
  }

  const item = buildSyntheticItem(
    // A bill without VAT has none to leave in the cost: it gets the ordinary untaxed row.
    vatRate.rate === "-" ? withoutVatOnCostAccount(bookingSuggestion) : bookingSuggestion,
    description,
    // Fold non-deductible source VAT into the expense cost. A rate "-"
    // row has no computed VAT: its accounting net must equal payable gross.
    context.isVatRegistered ? itemNetAmount : extracted.total_gross,
    context.purchaseArticlesWithVat,
    context.isVatRegistered,
    vatRate.rate,
  );

  // Only an EUR receipt reaches createAndSetTotals (a non-EUR one is held
  // before create), so the preview is for EUR.
  const totalsPreview = previewPurchaseInvoiceTotals(
    { items: [item], cl_currencies_id: "EUR" } as CreatePurchaseInvoiceData,
    extracted.total_vat,
    extracted.total_gross,
    context.isVatRegistered,
  );
  if (!totalsPreview.ok) {
    return { ok: false, notes: [`Held (${totalsPreview.code}): ${totalsPreview.message}`] };
  }
  return { ok: true, items: [item], grossTotal: extracted.total_gross };
}

/** The suggestion for a row without VAT: a history row with its VAT on the cost account loses those VAT fields. */
function withoutVatOnCostAccount(suggestion: BookingSuggestion): BookingSuggestion {
  const { item } = suggestion;
  return item.vat_accounts_id != null && item.vat_accounts_id === item.purchase_accounts_id
    ? { ...suggestion, item: withoutUndeductedVatFields(item) } : suggestion;
}

function prepareMixedVatRateItems(
  context: Pick<ReceiptProcessingContext, "isVatRegistered" | "purchaseArticlesWithVat">,
  extracted: ExtractedReceiptFields,
  bookingSuggestion: BookingSuggestion,
  description: string,
  mixedVatRates: NonNullable<ExtractedReceiptFields["mixed_vat_rates"]>,
  grossTotal: number,
): { ok: true; items: PurchaseInvoiceItem[]; grossTotal: number } | { ok: false; notes: string[] } {
  const review = (reason: string) => ({
    ok: false as const,
    notes: [`${MIXED_VAT_RATE_HOLD_NOTE} ${reason} Book this document with one item per VAT rate (process_accounting_document, or create_purchase_invoice_from_pdf on the standard surface).`],
  });
  if (bookingSuggestion.item.reversed_vat_id !== undefined && bookingSuggestion.item.reversed_vat_id !== null) {
    return review("the booking suggestion is reverse charge, which a per-rate breakdown of charged VAT contradicts.");
  }
  // Non-taxed lines first, the rated line last: the VAT residue lands on the last row.
  const ordered = [...mixedVatRates.lines].sort((a, b) => (a.rate === null ? 0 : 1) - (b.rate === null ? 0 : 1));
  // The non-taxed line has no VAT to leave in the cost: it keeps the ordinary untaxed row.
  const untaxedSuggestion = withoutVatOnCostAccount(bookingSuggestion);
  const items = ordered.map(line => buildSyntheticItem(
    line.rate === null ? untaxedSuggestion : bookingSuggestion, description, line.net, context.purchaseArticlesWithVat, true, line.rate === null ? "-" : String(line.rate),
  ));
  // Q14: the non-taxed line stays rate "-" (no input VAT) after the VAT defaults.
  if (ordered.some((line, index) => line.rate === null && normalizeVatRate(items[index]!.vat_rate_dropdown) !== "-")) {
    return review("the VAT defaults would make the non-taxed line taxable.");
  }
  const totalsPreview = previewPurchaseInvoiceTotals(
    { items, cl_currencies_id: "EUR" } as CreatePurchaseInvoiceData,
    extracted.total_vat,
    grossTotal,
    true,
  );
  if (!totalsPreview.ok) {
    return { ok: false, notes: [`Held (${totalsPreview.code}): ${totalsPreview.message}`] };
  }
  return { ok: true, items, grossTotal };
}

export async function createAndMaybeMatchPurchaseInvoice(
  api: ApiContext,
  context: ReceiptProcessingContext,
  snapshot: ReceiptFileSnapshot,
  extracted: ExtractedReceiptFields,
  supplierResolution: SupplierResolution,
  bookingSuggestion: BookingSuggestion,
  bankTransactions: Transaction[],
  executionMode: ReceiptBatchExecutionMode,
  legacyExecuteCreate: boolean,
  consumedTransactionIds: Set<number>,
  /** During a batch mutation pass, null means no bank link was approved for this file. */
  approvedBankTransactionId?: number | null,
): Promise<Pick<ReceiptBatchFileResult, "created_invoice" | "creation_partial" | "bank_match" | "bank_partial" | "notes" | "status" | "error" | "possible_duplicate_journal_ids" | "possible_duplicate_postings" | "referencing_journal_ids" | "referencing_journals" | "journal_reference_scan_unavailable" | "owner_receipt_hold" | "einvoice_supplier_hold">> {
  const file = snapshot.file;
  // The inbox dir-entry name is untrusted (control chars, odd bytes): upload and
  // audit it only in sanitized form.
  const uploadFileName = sanitizeUploadFileName(file.name);
  const notes: string[] = [];
  const dryRun = executionMode === "dry_run";
  const shouldConfirm = executionMode === "create_and_confirm";
  const ticketHold = () => isTravelTicketDocument(extracted.raw_text, file.name)
    ? { notes: [...notes, TRAVEL_TICKET_PAYER_UNPROVEN], status: "needs_review" as const }
    : undefined;
  if (dryRun) {
    const held = ticketHold();
    if (held) return held;
  }
  const supplier = supplierResolution.client;
  const supplierId = supplier?.id;
  const supplierName = supplier?.name ?? supplierResolution.preview_client?.name;
  const invoiceCurrency = extracted.currency ?? "EUR";
  // Never the source filename (user preference): the file name is not a
  // description of the purchase.
  // Okt 2026 finding 5: the printed order / cart number, which a card
  // payment's bank description names, goes into the notes on its own line.
  const orderReferenceNote = orderReferenceNoteLine(extractOrderReferences(extracted.raw_text ?? ""));
  const invoiceNotes = appendOrderReferenceNote("Receipt inbox import", orderReferenceNote) ?? "Receipt inbox import";

  if (!supplierName) {
    notes.push("Supplier resolution did not return a concrete client ID.");
    return { notes, status: "needs_review" };
  }
  if (invoiceCurrency !== "EUR") {
    notes.push(
      `${NON_EUR_RECEIPT_NOTE} ${invoiceCurrency} requires an explicit currency_rate before automatic invoice creation. Review manually or create the invoice with the correct EUR conversion rate.`
    );
    return { notes, status: "needs_review" };
  }
  if (!extracted.invoice_number || !extracted.invoice_date) {
    notes.push("Missing a confident supplier invoice number required for auto-booking.");
    return { notes, status: "needs_review" };
  }

  if (extracted.due_date && extracted.due_date < extracted.invoice_date) {
    notes.push(`Due date ${extracted.due_date} precedes invoice date ${extracted.invoice_date}; payment term set to 0 days — verify the dates.`);
  }

  // P2 E1b: the single point where the booked line is built, after supplier
  // resolution or creation. A generated description (possibly a logo word such
  // as "PRINT") is replaced by the bound client's name: an existing client, or
  // one just created under its registry-verified name (E1). A document or
  // operator description, and the extracted supplier_name, are never changed.
  const description = extracted.description_source === "generated" && supplier?.name
    ? `Expense from ${supplier.name}`
    : extracted.description ?? `Expense from ${supplierName}`;
  const prepared = prepareReceiptInvoiceItems(
    context,
    extracted,
    bookingSuggestion,
    description,
  );
  if (!prepared.ok) {
    notes.push(...prepared.notes);
    return { notes, status: "needs_review" };
  }

  const invoiceDraft: InvoiceSummaryForMatching = {
    clients_id: supplierId,
    client_name: supplierName,
    cl_currencies_id: invoiceCurrency,
    number: extracted.invoice_number,
    create_date: extracted.invoice_date,
    gross_price: extracted.total_gross,
    bank_ref_number: extracted.ref_number,
  };

  // Task 6: cross-mechanism intake duplicate guard — catches the incident at
  // the EARLIEST moment (the dry-run preview, before any invoice exists), and
  // again at execute right before the create. Currency is guaranteed EUR here
  // (a non-EUR receipt already returned needs_review above), so the extracted
  // gross total IS the EUR figure — no conversion, never a guessed rate.
  // A batch has no person looking at each row, so a suspect HOLDS the row as
  // needs_review in both modes (unlike the advisory single-document tools);
  // an unavailable scan keeps its note and never holds. Returns the suspect
  // journal ids.
  const grossTotal = prepared.grossTotal;
  const invoiceDate = extracted.invoice_date;
  /** The journals both scans read: the live lists, or at execute the recheck window over the run's read (P4). */
  let scannedJournals: Pick<ApiContext["journals"], "listAll" | "listAllWithPostings"> = api.journals;
  const appendIntakeDuplicateNotes = async () => {
    const duplicateScan = await checkIntakeCashDuplicates({ readonly: api.readonly, journals: scannedJournals }, {
      grossAmountEur: grossTotal,
      invoiceDate,
    });
    if (duplicateScan.suspects.length > 0) {
      notes.push(...formatDuplicatePostingWarnings(
        duplicateScan,
        { accountId: -1, dimensionId: null, amount: grossTotal, direction: "C", date: invoiceDate },
        t => wrapUntrustedOcr(t) ?? "",
      ));
    } else if (!duplicateScan.scan_available && duplicateScan.scan_note) {
      notes.push(duplicateScan.scan_note);
    }
    return duplicateScan.suspects.map(({ journal_id, dimension_id, amount }) => ({ journal_id, dimension_id, amount }));
  };
  // A live journal whose document_number or title carries this invoice number
  // (e.g. a manual prepayment journal `ETR1:EE1966453`) may already book this
  // document — the cash scan cannot see it (no bank posting in the window).
  // Same policy: holds in both modes. An unavailable scan is retried once and,
  // still unavailable, holds too: no person reads each row, so an unchecked
  // row must not be created. Only the final scan note is kept.
  // F-PREPAY-REF: label-anchored prepayment / payment references printed on
  // the document are scanned too (a final invoice citing its prepayment
  // invoice `EMSS70002960`, booked by a manual journal `ETR1:EMSS70002960`).
  const invoiceNumber = extracted.invoice_number;
  const scanReferences = [invoiceNumber, ...extractPaymentReferences(extracted.raw_text ?? "")];
  const findReferencingJournals = async (): Promise<{ hits: JournalReferenceHit[]; unavailable: boolean }> => {
    const reader = { journals: scannedJournals };
    let referenceScan = await checkJournalReferences(reader, scanReferences);
    if (!referenceScan.scan_available) referenceScan = await checkJournalReferences(reader, scanReferences);
    if (!referenceScan.scan_available && referenceScan.scan_note) notes.push(referenceScan.scan_note);
    return { hits: referenceScan.hits, unavailable: !referenceScan.scan_available };
  };
  // Both scans run before any hold so a held row reports both id lists.
  const holdIfAlreadyBooked = async () => {
    const postings = await appendIntakeDuplicateNotes();
    const suspects = [...new Set(postings.map(s => s.journal_id))];
    const { hits: referencing, unavailable: referenceScanUnavailable } = await findReferencingJournals();
    if (suspects.length === 0 && referencing.length === 0 && !referenceScanUnavailable) return undefined;
    if (suspects.length > 0) {
      notes.push(
        `Held: this cash outflow may already be booked by journal(s) ${suspects.join(", ")}. ` +
        "If it is a separate payment, book this one document on its own (process_accounting_document, or create_purchase_invoice_from_pdf on the standard surface).",
      );
    }
    const referencingIds = referencing.map(hit => hit.journal_id);
    if (referencingIds.length > 0) {
      const matched = [...new Set(referencing.map(hit => hit.reference))]
        .map(reference => `${reference === invoiceNumber ? "invoice number" : "prepayment reference"} ${wrapUntrustedOcr(reference) ?? ""}`);
      notes.push(
        `Held: journal(s) ${referencingIds.join(", ")} already reference ${matched.join(" / ")}; ` +
        "this document may already be booked. Attach it to that journal (attach_document entity_type=journal on the standard surface, or in the e-arveldaja UI) instead of creating an invoice.",
      );
    }
    if (referenceScanUnavailable) {
      notes.push(
        "Held: the journal reference scan was unavailable (twice), so journals that may already book this invoice number were not checked. " +
        "Re-run the batch, or book this document on its own (process_accounting_document, or create_purchase_invoice_from_pdf on the standard surface).",
      );
    }
    return {
      notes,
      status: "needs_review" as const,
      ...(suspects.length > 0 ? { possible_duplicate_journal_ids: suspects, possible_duplicate_postings: postings } : {}),
      ...(referenceScanUnavailable ? { journal_reference_scan_unavailable: true } : {}),
      ...(referencingIds.length > 0
        ? {
            referencing_journal_ids: referencingIds,
            referencing_journals: referencing.map(hit => ({
              journal_id: hit.journal_id,
              matched_field: hit.matched_field,
              document_number: hit.document_number,
              title: hit.title,
            })),
          }
        : {}),
    };
  };

  // Session 2026-12-20: a supplier whose recent invoices came in as e-invoices. The real e-invoice is
  // probably waiting in the e-invoice inbox and cannot be accepted once this PDF is booked. Nobody reads a
  // batch's advisories, so the row is held; the owner's way on is the single-document tools (they only warn).
  const einvoiceHold = (einvoiceInvoiceIds: readonly number[] | undefined) => {
    const signal = einvoiceSupplierSignal(einvoiceInvoiceIds);
    if (!signal) return undefined;
    notes.push(
      `Held (${signal.code}): this supplier's recent invoice(s) ${signal.einvoice_invoice_ids.join(", ")} came in as e-invoices, so this one is probably waiting in the e-arveldaja e-invoice inbox and booking it from the file would block accepting it. ` +
      "Ask the owner to accept the e-invoice in the e-arveldaja web UI and link the payment to it. If the owner says this invoice will not arrive as an e-invoice, book this one document on its own (process_accounting_document, or create_purchase_invoice_from_pdf on the standard surface); those only warn.",
    );
    return { code: signal.code, einvoice_invoice_ids: signal.einvoice_invoice_ids, owner_sentence_et: signal.owner_sentence_et };
  };

  // The dry run scans before reserving a bank candidate, so a held row does
  // not take a transaction another row could preview.
  if (dryRun) {
    const held = await holdIfAlreadyBooked();
    const einvoice = einvoiceHold(einvoiceSupplierInvoiceIds(context.purchaseInvoices, supplierId));
    if (held) return einvoice ? { ...held, einvoice_supplier_hold: einvoice } : held;
    if (einvoice) return { notes, status: "needs_review" as const, einvoice_supplier_hold: einvoice };
  }

  const dryRunMatch = findBestTransactionMatch(bankTransactions, invoiceDraft, consumedTransactionIds);
  const rawCandidate = dryRunMatch.candidate;
  const approvedTransaction = rawCandidate ? bankTransactions.find(tx => tx.id === rawCandidate.transaction_id) : undefined;
  // Labelled numbers, plus a period- or amount-shaped one that is a live invoice's number.
  const namedNumbers = withLedgerNumbers(invoiceNumbersNamedInText(approvedTransaction?.description), context.purchaseInvoices);
  const namedOther = purchaseInvoiceNamedInPayment(namedNumbers, supplierId, context.purchaseInvoices, invoiceNumber);
  // A number carried only by a voided invoice of this supplier counts only beside another number than the receipt's own.
  const multipleInvoices = countedNamedNumbers(namedNumbers, supplierId, "purchase_invoice",
    namedInvoicePoolEntries([], context.purchaseInvoices), invoiceNumber).size > 1;
  // Astra D1: one named number, not this receipt's own, that no invoice of this supplier carries yet.
  const namedUnknown = unknownNamedNumber(namedNumbers, supplierId, "purchase_invoice",
    namedInvoicePoolEntries([], context.purchaseInvoices), invoiceNumber, approvedTransaction?.ref_number);
  // The number read may be only a part: "Arve 1024 2" is 1024/2 when such an invoice exists.
  const receiptNumber = { type: "purchase_invoice" as const, number: invoiceNumber, clients_id: supplierId, client_name: supplier?.name };
  const longer = approvedTransaction === undefined ? []
    : longerNumberInvoices(approvedTransaction, receiptNumber, namedInvoicePoolEntries([], context.purchaseInvoices));
  const candidate = rawCandidate !== undefined && (namedOther !== undefined || multipleInvoices || namedUnknown !== undefined || longer.length > 0)
    ? { ...rawCandidate, confidence: Math.min(rawCandidate.confidence, PAYMENT_TEXT_CONFLICT_CONFIDENCE),
      reasons: [...rawCandidate.reasons, PAYMENT_TEXT_NAMES_OTHER_INVOICE] }
    : rawCandidate;
  // What each named number refers to among this supplier's invoices, leaving out this receipt's own number.
  const ownKey = journalReferenceKey(invoiceNumber);
  const otherReadings = namedNumbers.size === 0 ? [] : readNamedNumbers(namedNumbers, supplierId, "purchase_invoice",
    namedInvoicePoolEntries([], context.purchaseInvoices)).filter(reading => journalReferenceKey(reading.number) !== ownKey);
  const namesOwn = ownKey !== "" && namedNumbers.has(ownKey);
  const readingText = otherReadings.length === 0 ? "only this receipt's own number"
    : `${describeNamedNumbers(otherReadings)}${namesOwn ? " (besides this receipt's own number)" : ""}`;
  if (approvedTransaction !== undefined && namedOther !== undefined) {
    notes.push(`${PAYMENT_TEXT_NAMES_OTHER_INVOICE}: payment text for transaction ${approvedTransaction.id} names other purchase invoice ${namedOther.id} of this supplier: ${readingText}. `
      + "The payment is not linked; ask which invoice it settles.");
  } else if (approvedTransaction !== undefined && multipleInvoices) {
    notes.push(`${PAYMENT_TEXT_NAMES_OTHER_INVOICE}: payment text for transaction ${approvedTransaction.id} names several invoice numbers: ${readingText}. `
      + "The payment is not linked; ask how it is split before linking it.");
  } else if (approvedTransaction !== undefined && namedUnknown !== undefined) {
    notes.push(`${PAYMENT_TEXT_NAMES_OTHER_INVOICE}: payment text for transaction ${approvedTransaction.id} names invoice number ${readingText}, not this receipt's number. `
      + "The payment is not linked; enter that invoice first, or link this payment by hand if it does pay this receipt.");
  } else if (approvedTransaction !== undefined && longer.length > 0) {
    notes.push(`${PAYMENT_TEXT_NAMES_OTHER_INVOICE}: payment text for transaction ${approvedTransaction.id} gives this receipt's number, ${longerNumberText(longer)} `
      + "The payment is not linked; ask which invoice it settles.");
  } else if (approvedTransaction !== undefined && otherReadings.some(reading => reading.state === "voided")) {
    notes.push(`Payment text for transaction ${approvedTransaction.id} also names ${describeNamedNumbers(otherReadings.filter(reading => reading.state === "voided"))}; `
      + "a voided invoice does not hold the link.");
  }
  // Base-amount-only matches need a manual distribution in the transaction's
  // currency, even at a high score. Share this eligibility with the dry run,
  // invoice confirmation checks and the eventual bank link.
  const crossCurrencyMatch = candidate !== undefined &&
    candidate.reasons.includes("exact_base_amount") && !candidate.reasons.includes("exact_amount");
  // Only a candidate approved for automatic linking can gate confirmation of
  // the invoice. Other candidates stay available for later reconciliation.
  const bankLinkApproved = approvedBankTransactionId === undefined || approvedBankTransactionId === candidate?.transaction_id;
  const canAutoLink = candidate !== undefined &&
    candidate.confidence >= EXACT_MATCH_THRESHOLD && !crossCurrencyMatch && bankLinkApproved;
  const approvedSnapshot = approvedTransaction ? snapshotBankTransaction(approvedTransaction) : undefined;
  const approvedClientTransition = approvedSnapshot && supplierId !== undefined && approvedSnapshot.clients_id !== supplierId
    ? { from: approvedSnapshot.clients_id, to: supplierId } : undefined;

  if (dryRun) {
    if (candidate) {
      // Reserve the candidate the same way execute does (consumedTransactionIds)
      // when it would meet the execute-time auto-link criteria, so a second
      // receipt in the same dry-run can't also preview linking this exact
      // transaction. Mirror the execute-path canAutoLink guard (#2).
      if (canAutoLink) {
        consumedTransactionIds.add(candidate.transaction_id);
      }
      notes.push(`Dry run: matched candidate transaction ${candidate.transaction_id} at confidence ${candidate.confidence}.`);
    } else if (dryRunMatch?.ambiguous) {
      notes.push(`Dry run: ${dryRunMatch.tiedCount} bank transactions tied at confidence ${dryRunMatch.topConfidence}; no candidate auto-selected.`);
    }
    if (orderReferenceNote !== undefined) {
      notes.push(`Dry run: the invoice notes will carry the document's order number line ${wrapUntrustedOcr(orderReferenceNote) ?? ""}.`);
    }
    notes.push("Dry run: purchase invoice document was not uploaded and the invoice was not confirmed.");

    return {
      notes,
      status: "dry_run_preview",
      created_invoice: buildDryRunCreatedInvoicePreview(extracted.invoice_number),
      bank_match: candidate || dryRunMatch.ambiguous ? { candidate, linked: false, ambiguous: dryRunMatch.ambiguous,
        top_confidence: candidate?.confidence ?? dryRunMatch.topConfidence, tied_count: dryRunMatch.tiedCount } : undefined,
    };
  }

  if (!supplierId || !supplier) {
    notes.push("Supplier resolution did not return a concrete client ID.");
    return { notes, status: "needs_review" };
  }

  // Uncached, right before the create: the execute projection pass refilled
  // the journal list cache, and a payment booked since then must be seen.
  if (legacyExecuteCreate) {
    notes.push('Legacy execute=true maps to execution_mode="create"; invoice will be created and uploaded but left unconfirmed (#19).');
  }

  let createdInvoice!: PurchaseInvoice;
  let preUploadInvoice!: PurchaseInvoice;
  const invoiceModel: CreatePurchaseInvoiceData = {
    clients_id: supplierId, client_name: supplier.name, number: invoiceNumber,
    create_date: invoiceDate, journal_date: invoiceDate, term_days: computeTermDays(invoiceDate, extracted.due_date),
    cl_currencies_id: invoiceCurrency,
    liability_accounts_id: bookingSuggestion.suggested_liability_account_id ?? DEFAULT_LIABILITY_ACCOUNT,
    bank_ref_number: extracted.ref_number, bank_account_no: extracted.supplier_iban,
    notes: tagNotes(invoiceNotes), items: prepared.items,
  };
  let uploadedDocument = false;
  const describe = (cause: unknown) => {
    const original = cause instanceof PurchaseInvoiceDraftVerificationError && cause.cause !== undefined ? cause.cause : cause;
    return { ...(original instanceof MutationIndeterminateError ? original.cause : describeMutationCause(original)),
      ...(original instanceof HttpError && original.upstream_detail !== undefined ? { upstream_detail: original.upstream_detail } : {}) };
  };
  const heldCreated = (changed: readonly string[], error?: unknown, uploadUncertain = false) => {
    notes.push(`Held purchase invoice ${createdInvoice.id}: material verification failed (${changed.join(", ")}). Reuse this invoice after fresh review; automatic retry is forbidden. No automatic invalidation was attempted.`);
    context.purchaseInvoices.push(createdInvoice);
    const creation_partial: NonNullable<ReceiptBatchFileResult["creation_partial"]> = {
      created_invoice_id: createdInvoice.id, mutation_occurred: true, automatic_retry_forbidden: true, cleanup: "unknown",
      follow_up: error !== undefined ? describe(error) : { name: "ReceiptVerificationHold", message: changed.join(", ") },
    };
    return { notes, status: "needs_review" as const, creation_partial,
      created_invoice: { id: createdInvoice.id, number: createdInvoice.number, status: createdInvoice.status,
        confirmed: createdInvoice.status === "CONFIRMED", ...(!uploadUncertain ? { uploaded_document: uploadedDocument } : {}) },
      bank_match: candidate ? {
        candidate: changed.includes(PAYMENT_TEXT_NAMES_OTHER_INVOICE)
          ? { ...candidate, reasons: [...candidate.reasons, PAYMENT_TEXT_NAMES_OTHER_INVOICE] }
          : candidate,
        linked: false,
      } : undefined };
  };
  const rollbackCreatedInvoice = async (reason: string, error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    // The API error message is untrusted upstream text; wrap only the
    // interpolated fragment when it goes into a `notes[]` string (which is not
    // wrapped at MCP output, unlike the `error` field), keeping the
    // server-authored template clean — consistent with how `error` is wrapped.
    const wrappedMessage = wrapUntrustedOcr(message) ?? message;

    if (!createdInvoice.id) {
      return {
        notes,
        status: "failed" as const,
        error: message,
      };
    }

    // Only the confirmation path has checked the uploaded bytes and file ID.
    // A refused upload must still match the original unattached draft.
    const expectedDraft = uploadedDocument ? createdInvoice : preUploadInvoice;
    const discardFailure = await discardAndReport(api, { id: expectedDraft.id,
      base_document_files_id: uploadedDocument ? expectedDraft.base_document_files_id : undefined },
    draftFingerprint(expectedDraft), notes, {
      reason,
      onDiscarded: invoiceId => `Deleted unconfirmed created purchase invoice ${invoiceId} because ${reason}: ${wrappedMessage}.`,
      onDiscardFailed: (invoiceId, failedMessage) =>
        `Purchase invoice ${invoiceId} needs review after ${reason}: ${wrappedMessage}. ` +
        `Deletion was not confirmed: ${wrapUntrustedOcr(failedMessage) ?? failedMessage}. ` +
        "Check the invoice status and attachments with a fresh read before any new plan. Automatic retry is forbidden.",
    });
    if (!discardFailure) {
      return {
        notes,
        status: "failed" as const,
        error: message,
        creation_partial: {
          created_invoice_id: createdInvoice.id, mutation_occurred: true, automatic_retry_forbidden: true,
          cleanup: "deleted", follow_up: describe(error),
        } as const,
      };
    }
    const cleanupError = discardFailure.error;
    const creation_partial: NonNullable<ReceiptBatchFileResult["creation_partial"]> = {
      created_invoice_id: createdInvoice.id, mutation_occurred: true, automatic_retry_forbidden: true,
      cleanup: cleanupError instanceof PurchaseInvoiceDraftVerificationError || classifyMutationFailure(cleanupError) === "definitive"
        ? "failed" : "unknown",
      follow_up: describe(error), cleanup_error: describe(cleanupError),
    };
    return {
      notes, status: "needs_review" as const, creation_partial,
      created_invoice: { id: createdInvoice.id, number: createdInvoice.number },
    };
  };

  // Keep duplicate scans, create/readback, upload and upload-failure cleanup in
  // one FIFO. A waiter must not mistake a soon-to-be-deleted draft for the
  // completed intake of the first writer.
  const createLocked = async () => {
    api.journals.invalidateListCache();
    const run = context.runJournals;
    if (run) scannedJournals = recheckedJournals(api.journals, run, invoiceDate, consumedTransactionIds);
    const held = await holdIfAlreadyBooked();
    if (run?.disagree) {
      notes.push("Held (ledger_reads_disagree): two journal reads of this run show the same journal in different states (registered or deleted), so the duplicate check before creating this invoice is not reliable. Nothing was created for this file. Run a fresh dry run.");
      return { ...held, notes, status: "needs_review" as const };
    }
    if (held) return held;
    const duplicates = await scanPurchaseIntakeDuplicates(api, { supplierClientId: supplierId, invoiceNumber, grossPrice: grossTotal, invoiceDate, currency: invoiceCurrency });
    if (duplicates.comparisonUnavailable?.length) {
      notes.push(`Held: purchase invoice duplicate comparison requires a valid ${duplicates.comparisonUnavailable.join(", ")}. Correct the document data before creating an invoice.`);
      return { notes, status: "needs_review" as const };
    }
    if (duplicates.invoiceIds.length) {
      notes.push(`Held: existing purchase invoice(s) ${duplicates.invoiceIds.join(", ")} match this receipt. Reuse the existing invoice.`);
      return { notes, status: "needs_review" as const };
    }
    // The dry run's e-invoice hold, re-checked on the fresh list right before the create. A matching invoice comes
    // first: it may be this very e-invoice, accepted during the run, and its reuse advice is the more specific one.
    const einvoice = einvoiceHold(duplicates.einvoiceInvoiceIds);
    if (einvoice) return { notes, status: "needs_review" as const, einvoice_supplier_hold: einvoice };
    try {
      createdInvoice = await api.purchaseInvoices.createAndSetTotals(invoiceModel, extracted.total_vat, extracted.total_gross, context.isVatRegistered);
      preUploadInvoice = structuredClone(createdInvoice);
      logAudit({ tool: "process_receipt_batch", action: "CREATED", entity_type: "purchase_invoice", entity_id: createdInvoice.id,
        summary: `Receipt batch: created invoice "${invoiceNumber}" from ${supplier.name}`,
        details: { supplier_name: supplier.name, invoice_number: invoiceNumber, invoice_date: invoiceDate, total_vat: extracted.total_vat, total_gross: extracted.total_gross, file_name: uploadFileName } });
    } catch (error) {
      if (error instanceof InvoiceCreationError) {
        const creation_partial: NonNullable<ReceiptBatchFileResult["creation_partial"]> = {
          created_invoice_id: error.invoiceId, mutation_occurred: true, automatic_retry_forbidden: true,
          cleanup: error.cleanup,
          follow_up: describe(error.cause),
          ...(error.cleanupError !== undefined ? { cleanup_error: describe(error.cleanupError) } : {}),
        };
        logAudit({ tool: "process_receipt_batch", action: "CREATED", entity_type: "purchase_invoice", entity_id: error.invoiceId,
          summary: `Receipt invoice created; follow-up failed; cleanup ${error.cleanup}. Automatic retry is forbidden.`,
          details: { invoice_number: invoiceNumber, file_name: uploadFileName, follow_up_failed: true, cleanup: error.cleanup,
            automatic_retry_forbidden: true } });
        if (error.cleanup === "deleted") logAudit({ tool: "process_receipt_batch", action: "DELETED", entity_type: "purchase_invoice", entity_id: error.invoiceId,
          summary: "Created unconfirmed receipt draft deleted after failed follow-up.", details: { follow_up_failed: true } });
        return { notes, status: error.cleanup === "not_attempted" ? "needs_review" as const : "failed" as const,
          error: error.message, creation_partial,
          ...(error.cleanup === "deleted" ? {} : { created_invoice: { id: error.invoiceId, number: invoiceNumber } }) };
      }
      if (error instanceof MutationIndeterminateError) {
        logAudit({ tool: "process_receipt_batch", action: "MUTATION_INDETERMINATE", entity_type: "purchase_invoice",
          summary: "Receipt creation outcome unknown. Reconcile the source and invoice business key before any retry.",
          details: { invoice_number: invoiceNumber, supplier_client_id: supplierId, total_gross: extracted.total_gross,
            automatic_retry_forbidden: true } });
        return { notes, status: "failed" as const, error: error.message,
          creation_partial: { mutation_may_have_occurred: true, automatic_retry_forbidden: true, cleanup: "unknown", follow_up: describe(error) } as const };
      }
      return { notes, status: "failed" as const, error: error instanceof Error ? error.message : String(error) };
    }
    if (createdInvoice.id) {
      try {
        const contents = snapshot.bytes.toString("base64");
        await api.purchaseInvoices.uploadDocument(createdInvoice.id, uploadFileName, contents);
        uploadedDocument = true;
        notes.push("Uploaded source document to created purchase invoice.");
        // #4(b): remember which bytes this invoice carries (a hint; a store failure is a note only).
        const digestNote = recordReceiptAttachmentDigest({
          sha256: snapshot.sha256, entity_id: createdInvoice.id,
          base_document_files_id: null, number: createdInvoice.number ?? null,
          clients_id: createdInvoice.clients_id ?? null, gross_price: createdInvoice.gross_price ?? null,
        });
        if (digestNote !== undefined) notes.push(digestNote);
        logAudit({
          tool: "process_receipt_batch", action: "UPLOADED", entity_type: "purchase_invoice",
          entity_id: createdInvoice.id,
          summary: `Uploaded document "${uploadFileName}" to purchase invoice ${createdInvoice.id}`,
          details: { file_name: uploadFileName },
        });
      } catch (error) {
        if (classifyMutationFailure(error) === "indeterminate") return heldCreated(["source_document_upload_unknown"], error, true);
        return rollbackCreatedInvoice("source document upload failed", error);
      }
    }
    return undefined;
    };
  type CreationOutcome = Awaited<ReturnType<typeof createLocked>>;
  const creationOutcome = await withTicketCheckedCreate<CreationOutcome | { notes: string[]; status: "needs_review"; owner_receipt_hold?: OwnerReceiptHold }, undefined>(api, snapshot.sha256, {
    ownerHold: ownerHold => ({ notes: [...notes, ownerHold.message], status: "needs_review" as const, owner_receipt_hold: ownerHold }),
    preflight: async () => ({ context: undefined }),
    ticket: async () => {
      const held = ticketHold();
      return held ? { stop: held } : { pass: true as const };
    },
    write: () => createLocked(),
  });
  if (creationOutcome) return creationOutcome;

  if (!shouldConfirm) {
    notes.push("Created purchase invoice was left unconfirmed. Review it and call confirm_purchase_invoice after approval (#19).");
    context.purchaseInvoices.push(createdInvoice);
    return {
      notes,
      status: "created",
      created_invoice: {
        id: createdInvoice.id,
        number: createdInvoice.number,
        status: createdInvoice.status,
        confirmed: false,
        uploaded_document: uploadedDocument,
      },
    };
  }

  const checkApprovedBank = async () => {
    if (!candidate || !approvedSnapshot) return undefined;
    api.transactions.invalidateListCache();
    const fresh = await api.transactions.get(candidate.transaction_id);
    const comparison = compareBankTransactionMaterial(approvedSnapshot, fresh);
    const score = findBestTransactionMatch([fresh], { ...invoiceDraft, ...createdInvoice }, new Set());
    if (!comparison.ok) return comparison.changedFields;
    if (!isProjectTransaction(fresh) || comparison.snapshot.trusted_direction !== "outgoing") return ["status", "trusted_direction"];
    if (!score.candidate || score.ambiguous || score.candidate.confidence < EXACT_MATCH_THRESHOLD ||
      (score.candidate.reasons.includes("exact_base_amount") && !score.candidate.reasons.includes("exact_amount"))) return ["match_score"];
    const spelled = spellsNumber(fresh, invoiceNumber);
    if (namedNumbers.size > 0 || spelled) {
      api.purchaseInvoices.invalidateListCache();
      const invoices = supplierId === undefined ? [] : await api.purchaseInvoices.listAll();
      if (spelled && longerNumberInvoices(fresh, { ...receiptNumber, id: createdInvoice.id }, namedInvoicePoolEntries([], invoices)).length > 0) return [PAYMENT_TEXT_NAMES_OTHER_INVOICE];
      const freshNumbers = withLedgerNumbers(namedNumbers, invoices);
      if (countedNamedNumbers(freshNumbers, supplierId, "purchase_invoice", namedInvoicePoolEntries([], invoices), invoiceNumber).size > 1) return [PAYMENT_TEXT_NAMES_OTHER_INVOICE];
      if (supplierId !== undefined && purchaseInvoiceNamedInPayment(freshNumbers, supplierId, invoices, invoiceNumber, createdInvoice.id) !== undefined) return [PAYMENT_TEXT_NAMES_OTHER_INVOICE];
      if (unknownNamedNumber(freshNumbers, supplierId, "purchase_invoice", namedInvoicePoolEntries([], invoices), invoiceNumber, fresh.ref_number) !== undefined) return [PAYMENT_TEXT_NAMES_OTHER_INVOICE];
    }
    return undefined;
  };
  if (canAutoLink) {
    try { const drift = await checkApprovedBank(); if (drift) return heldCreated(drift); }
    catch { return heldCreated(["transaction_read_unavailable"]); }
  }
  if (createdInvoice.id) {
    try {
      api.purchaseInvoices.invalidateListCache();
      const freshDraft = await api.purchaseInvoices.get(createdInvoice.id);
      const mismatches = draftReadbackMismatches(freshDraft, invoiceModel, { vatPrice: extracted.total_vat, grossPrice: extracted.total_gross }, context.isVatRegistered, context.accounts);
      if (freshDraft.id !== createdInvoice.id || freshDraft.status !== "PROJECT" || mismatches.length) {
        createdInvoice = { ...createdInvoice, status: freshDraft.status };
        return heldCreated(["purchase_invoice_material", ...mismatches]);
      }
      const fileId = freshDraft.base_document_files_id;
      if (preUploadInvoice.base_document_files_id != null || !Number.isInteger(fileId) || fileId! <= 0 ||
          draftFingerprint({ ...preUploadInvoice, base_document_files_id: fileId }) !== draftFingerprint(freshDraft)) {
        return heldCreated(["purchase_invoice_upload_transition"]);
      }
      const document = await api.purchaseInvoices.getDocument(createdInvoice.id);
      const encodedLimit = Math.ceil(snapshot.bytes.length / 3) * 4;
      // The API wraps base64 in lines (live 2026-11-29: 76 characters + newline, so a 93 KB receipt came back with
      // ~1 600 extra characters): allow a line break pair per 64 characters before the exact byte comparison below.
      const wrappedLimit = encodedLimit + Math.ceil(encodedLimit / 64) * 2 + 1024;
      if (typeof document?.contents !== "string" || document.contents.length > wrappedLimit) return heldCreated(["source_document_readback_mismatch"]);
      const encoded = document.contents.replace(/\s/g, "");
      if (encoded.length !== encodedLimit) return heldCreated(["source_document_readback_mismatch"]);
      const bytes = Buffer.from(encoded, "base64");
      if (bytes.length !== snapshot.bytes.length || bytes.toString("base64") !== encoded || sha256Hex(bytes) !== snapshot.sha256) return heldCreated(["source_document_readback_mismatch"]);
      api.purchaseInvoices.invalidateListCache();
      const verifiedDraft = await api.purchaseInvoices.get(createdInvoice.id);
      if (verifiedDraft.id !== createdInvoice.id || verifiedDraft.status !== "PROJECT" || draftFingerprint(verifiedDraft) !== draftFingerprint(freshDraft)) return heldCreated(["source_document_attachment_changed"]);
      createdInvoice = verifiedDraft;
    } catch (error) { return heldCreated(["purchase_invoice_or_document_read_unavailable"], error); }
  }
  const intendedInvoiceFingerprint = draftFingerprint(createdInvoice);
  const registeredMaterial = registeredMaterialFingerprint(createdInvoice);
  if (canAutoLink) {
    try { const drift = await checkApprovedBank(); if (drift) return heldCreated(drift); }
    catch (error) { return heldCreated(["transaction_read_unavailable"], error); }
  }

  if (createdInvoice.id) {
    try {
      await api.purchaseInvoices.confirmWithTotals(createdInvoice.id, context.isVatRegistered, { expectedDraftFingerprint: intendedInvoiceFingerprint });
      createdInvoice = {
        ...createdInvoice,
        status: "CONFIRMED",
      };
      notes.push("Confirmed created purchase invoice for booking and bank matching.");
      logAudit({
        tool: "process_receipt_batch", action: "CONFIRMED", entity_type: "purchase_invoice",
        entity_id: createdInvoice.id,
        summary: `Confirmed purchase invoice ${createdInvoice.id} (${createdInvoice.number ?? ""})`,
        details: { invoice_number: createdInvoice.number, file_name: uploadFileName },
      });
    } catch (error) {
      if (error instanceof PurchaseInvoiceDraftVerificationError || error instanceof PurchaseInvoiceTotalsCorrectionError) {
        return heldCreated([error.code], error);
      }
      if (classifyMutationFailure(error) === "indeterminate") {
        // A registration can still complete after a timeout and a PROJECT read.
        // Neither the old draft status nor an immediate cleanup is reliable.
        notes.push(`Confirmation of invoice ${createdInvoice.id} is uncertain. Check its current status before any further action.`);
        logAudit({ tool: "process_receipt_batch", action: "MUTATION_INDETERMINATE", entity_type: "purchase_invoice",
          entity_id: createdInvoice.id, summary: "Invoice confirmation outcome unknown. No cleanup attempted.",
          details: { automatic_retry_forbidden: true } });
        return { notes, status: "needs_review",
          created_invoice: { id: createdInvoice.id, number: createdInvoice.number, uploaded_document: uploadedDocument },
          creation_partial: { created_invoice_id: createdInvoice.id, mutation_occurred: true,
            automatic_retry_forbidden: true, cleanup: "not_attempted", follow_up: describe(error) } };
      }
      return rollbackCreatedInvoice("invoice confirmation failed", error);
    }
  }

  const matchedCandidate = candidate;
  let linked = false;
  if (dryRunMatch.ambiguous) {
    notes.push(`Skipped bank match because ${dryRunMatch.tiedCount} candidate transactions tied at confidence ${dryRunMatch.topConfidence}; invoice was created without bank link.`);
  } else if (crossCurrencyMatch && matchedCandidate) {
    notes.push(`Skipped auto-link of transaction ${matchedCandidate.transaction_id} at confidence ${matchedCandidate.confidence}: cross-currency match (base-amount only). Compute the correct distribution amount manually before confirming; invoice was created without bank link.`);
  }
  if (createdInvoice.id && matchedCandidate && canAutoLink) {
    try {
      const freshMatch = await api.transactions.get(matchedCandidate.transaction_id);
      const drift = await checkApprovedBank();
      if (drift) return heldCreated(drift);
      const freshInvoice = await api.purchaseInvoices.get(createdInvoice.id);
      if (freshInvoice.status !== "CONFIRMED" || registeredMaterialFingerprint(freshInvoice) !== registeredMaterial) {
        createdInvoice = { ...createdInvoice, status: freshInvoice.status };
        return heldCreated(["purchase_invoice_material"]);
      }
      // Confirming books a payment, so it needs a proven outgoing row. Without
      // a signed statement marker a stored "C" is no proof (old rows may carry
      // it wrongly) — a same-amount supplier refund must not be booked
      // as the payment.
      const matchDirection = snapshotBankTransaction(freshMatch).trusted_direction;
      if (isProjectTransaction(freshMatch) && matchDirection !== "outgoing") {
        notes.push(`Matched transaction ${matchedCandidate.transaction_id} has no signed outgoing direction (direction: ${matchDirection}); invoice was created without bank link — confirm the payment after checking it.`);
      } else if (isProjectTransaction(freshMatch)) {
        // The invoice was just created from the receipt for its own supplier,
        // while the matched transaction's client came from bank counterparty
        // resolution. The supplier owns the payable sub-ledger, so this
        // plan-approved flow moves the transaction to it rather than refusing.
        const clientReassignedToInvoice =
          freshMatch.clients_id != null && freshMatch.clients_id !== createdInvoice.clients_id;
        await api.transactions.confirm(matchedCandidate.transaction_id, [{
          related_table: "purchase_invoices",
          related_id: createdInvoice.id,
          amount: createdInvoice.base_gross_price ?? createdInvoice.gross_price ?? matchedCandidate.amount,
        }], { reassignClientToInvoice: approvedClientTransition !== undefined, approvedClientTransition,
          expectedTransaction: approvedSnapshot,
          expectedLinkedInvoices: { [`purchase_invoices:${createdInvoice.id}`]: snapshotLinkedInvoice("purchase_invoices", freshInvoice) } });
        logAudit({
          tool: "process_receipt_batch", action: "CONFIRMED", entity_type: "transaction",
          entity_id: matchedCandidate.transaction_id,
          summary: `Receipt batch: confirmed transaction ${matchedCandidate.transaction_id} against invoice ${createdInvoice.id}`,
          details: {
            amount: matchedCandidate.amount,
            invoice_id: createdInvoice.id,
            ...(clientReassignedToInvoice ? { client_reassigned_to_invoice: true } : {}),
          },
        });
        consumedTransactionIds.add(matchedCandidate.transaction_id);
        linked = true;
        notes.push(`Linked transaction ${matchedCandidate.transaction_id} to purchase invoice ${createdInvoice.id}.`);
        if (clientReassignedToInvoice) {
          notes.push(
            `Transaction ${matchedCandidate.transaction_id}: payer client ${freshMatch.clients_id} replaced by supplier client `
            + `${createdInvoice.clients_id} so the payable is booked under the invoice's supplier (bank payer name kept).`
          );
        }
      } else {
        notes.push(`Matched transaction ${matchedCandidate.transaction_id} is no longer bookable (status ${freshMatch.status ?? "UNKNOWN"}); invoice was created without bank link.`);
      }
    } catch (error) {
      const id = matchedCandidate.transaction_id;
      consumedTransactionIds.add(id);
      const partial = bankConfirmationPartial(error, id);
      if (!partial) return heldCreated(["bank_link_verification_failed"], error);
      context.purchaseInvoices.push(createdInvoice);
      notes.push(`Check transaction ${id}, its client and its link to invoice ${createdInvoice.id}. Do not retry automatically.`);
      if (error instanceof MutationIndeterminateError) {
        logAudit({ tool: "process_receipt_batch", action: "MUTATION_INDETERMINATE", entity_type: "transaction",
          entity_id: id, summary: "Bank link needs reconciliation.",
          details: { invoice_id: createdInvoice.id, operation: error.operation, automatic_retry_forbidden: true } });
      }
      return {
        notes, status: "needs_review",
        created_invoice: { id: createdInvoice.id, number: createdInvoice.number, status: "CONFIRMED", confirmed: true, uploaded_document: uploadedDocument },
        bank_match: { candidate: matchedCandidate, ...(!partial.register_attempted ? { linked: false } : {}) },
        bank_partial: partial,
      };
    }
  } else if (matchedCandidate && !crossCurrencyMatch && !bankLinkApproved && matchedCandidate.confidence >= EXACT_MATCH_THRESHOLD) {
    notes.push(`Skipped auto-link of transaction ${matchedCandidate.transaction_id}: this bank link was not approved for this receipt. Review it in a fresh preview.`);
  } else if (matchedCandidate && !crossCurrencyMatch && matchedCandidate.confidence < EXACT_MATCH_THRESHOLD) {
    notes.push(`Found transaction candidate ${matchedCandidate.transaction_id}, but confidence ${matchedCandidate.confidence} was below auto-link threshold ${EXACT_MATCH_THRESHOLD}.`);
  }

  context.purchaseInvoices.push(createdInvoice);

  return {
    notes,
    status: linked ? "matched" : "created",
    created_invoice: {
      id: createdInvoice.id,
      number: createdInvoice.number,
      status: createdInvoice.status,
      confirmed: true,
      uploaded_document: uploadedDocument,
    },
    bank_match: matchedCandidate ? {
      candidate: matchedCandidate,
      linked,
      confirmed_transaction_id: linked ? matchedCandidate.transaction_id : undefined,
    } : undefined,
  };
}
