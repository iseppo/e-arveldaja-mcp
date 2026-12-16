import { wrapUntrustedOcr } from "../mcp-json.js";
import type { PurchaseInvoice, Transaction } from "../types/api.js";
import { isInvalidatedPurchaseInvoice, normalizeInvoiceNumberForComparison } from "../purchase-invoice-status.js";
import type { InvoiceSummaryForMatching } from "./receipt-extraction.js";
import { scoreTransactionToInvoice } from "./receipt-extraction.js";
import { detectDuplicatePurchaseInvoice } from "../documents/duplicate-evidence.js";
import type { ExtractedReceiptFields } from "./receipt-extraction.js";
import type { AlreadyBookedCandidate, InvoiceDuplicateMatch, InvoiceNumberCandidate, TransactionMatchCandidate } from "./receipt-inbox-types.js";
import { readAmountsWithinCents } from "../money-cents.js";

const POSSIBLE_MATCH_THRESHOLD = 70;

interface TransactionMatchResult {
  candidate?: TransactionMatchCandidate;
  ambiguous: boolean;
  topConfidence?: number;
  tiedCount: number;
}

export function findBestTransactionMatch(
  transactions: Transaction[],
  invoice: InvoiceSummaryForMatching,
  consumedTransactionIds: Set<number>,
): TransactionMatchResult {
  const candidates = transactions
    .filter(transaction => transaction.id !== undefined && !consumedTransactionIds.has(transaction.id))
    .map(transaction => {
      const { confidence, reasons } = scoreTransactionToInvoice(transaction, invoice);
      return {
        transaction_id: transaction.id!,
        amount: transaction.amount,
        date: transaction.date,
        bank_account_name: wrapUntrustedOcr(transaction.bank_account_name ?? undefined),
        description: wrapUntrustedOcr(transaction.description ?? undefined),
        confidence,
        reasons,
      };
    })
    .filter(candidate => candidate.confidence >= POSSIBLE_MATCH_THRESHOLD)
    .sort((a, b) => b.confidence - a.confidence);

  const best = candidates[0];
  if (!best) {
    return { ambiguous: false, tiedCount: 0 };
  }

  const tiedTopCandidates = candidates.filter(candidate => candidate.confidence === best.confidence);
  if (tiedTopCandidates.length > 1) {
    return { ambiguous: true, topConfidence: best.confidence, tiedCount: tiedTopCandidates.length };
  }

  return { candidate: best, ambiguous: false, topConfidence: best.confidence, tiedCount: 1 };
}

export function findDuplicateInvoices(
  invoices: PurchaseInvoice[],
  clientsId: number,
  invoiceNumber: string,
  createDate: string,
  grossPrice: number,
  /** The receipt's currency (default EUR): amount/date rules compare same-currency invoices only. */
  currency?: string,
): InvoiceDuplicateMatch[] {
  const normalizedNumber = normalizeInvoiceNumberForComparison(invoiceNumber);
  const receiptCurrency = (currency ?? "EUR").trim().toUpperCase();
  const matches = new Map<number, InvoiceDuplicateMatch>();
  const add = (invoice: PurchaseInvoice, reason: InvoiceDuplicateMatch["reason"]) => {
    if (!invoice.id || matches.has(invoice.id)) return;
    matches.set(invoice.id, {
      reason, invoice_id: invoice.id, invoice_number: invoice.number,
      create_date: invoice.create_date, gross_price: invoice.gross_price,
    });
  };
  const sameCurrency: PurchaseInvoice[] = [];
  for (const invoice of invoices) {
    if (invoice.clients_id !== clientsId || isInvalidatedPurchaseInvoice(invoice)) continue;
    if (normalizedNumber && normalizeInvoiceNumberForComparison(invoice.number) === normalizedNumber) {
      add(invoice, "supplier_invoice_number");
      continue;
    }
    if ((invoice.cl_currencies_id ?? "EUR").trim().toUpperCase() !== receiptCurrency) continue;
    sameCurrency.push(invoice);
    if (invoice.create_date === createDate && readAmountsWithinCents(invoice.gross_price ?? 0, grossPrice, 0) &&
        (!invoice.number?.trim() || !normalizedNumber)) add(invoice, "supplier_amount_date");
  }
  // An older number hit can coexist with the real duplicate under a
  // different or missing number. Use the same window as the create guard.
  for (const invoice of otherNumberAmountDateMatches(sameCurrency, clientsId, invoiceNumber, grossPrice, createDate)) {
    add(invoice, "supplier_amount_date_other_number");
  }
  return [...matches.values()];
}

/** Only a unique candidate may support a likely-already-booked decision. */
export function findDuplicateInvoice(...args: Parameters<typeof findDuplicateInvoices>): InvoiceDuplicateMatch | undefined {
  const matches = findDuplicateInvoices(...args);
  return matches.length === 1 ? matches[0] : undefined;
}

/**
 * Live invoices of the supplier with the same gross and a nearby date
 * (detectDuplicatePurchaseInvoice's candidate_same_amount_date_matches) whose
 * number differs from a non-blank, non-placeholder `invoiceNumber`. A missing
 * ledger number is also a possible duplicate and needs manual review.
 * AUTO- numbers are extractor/auto-booking placeholders and never match, on
 * either side.
 */
export function otherNumberAmountDateMatches(
  invoices: PurchaseInvoice[],
  clientsId: number,
  invoiceNumber: string,
  grossPrice: number,
  invoiceDate: string,
): PurchaseInvoice[] {
  const normalizedNumber = normalizeInvoiceNumberForComparison(invoiceNumber);
  if (!normalizedNumber || invoiceNumber.trim().toUpperCase().startsWith("AUTO-")) return [];
  const found = detectDuplicatePurchaseInvoice(invoices, { clients_id: clientsId, gross_price: grossPrice, invoice_date: invoiceDate }) as
    { candidate_same_amount_date_matches: { items: Array<{ id?: number }> } };
  const ids = new Set(found.candidate_same_amount_date_matches.items.map(item => item.id));
  return invoices.filter(invoice => {
    const number = normalizeInvoiceNumberForComparison(invoice.number);
    return invoice.id !== undefined && ids.has(invoice.id) && number !== normalizedNumber &&
      !(invoice.number ?? "").trim().toUpperCase().startsWith("AUTO-");
  });
}

/**
 * Live purchase invoices of ANY supplier carrying the receipt's invoice number.
 * Used when the receipt's supplier could not be resolved to an existing client:
 * the supplier-scoped `findDuplicateInvoice` cannot run, yet an already-booked
 * invoice may sit under a differently named client. A bare number is not unique
 * across suppliers (#23), so callers route a match to review, never skip it.
 * AUTO- numbers are extractor placeholders and never match.
 */
export function findInvoiceNumberMatchesAnySupplier(
  invoices: PurchaseInvoice[],
  invoiceNumber: string,
): InvoiceNumberCandidate[] {
  if (invoiceNumber.trim().toUpperCase().startsWith("AUTO-")) return [];
  const normalizedNumber = normalizeInvoiceNumberForComparison(invoiceNumber);
  if (!normalizedNumber) return [];
  return invoices
    .filter(invoice =>
      invoice.id !== undefined &&
      !isInvalidatedPurchaseInvoice(invoice) &&
      normalizeInvoiceNumberForComparison(invoice.number) === normalizedNumber)
    .map(invoice => ({
      invoice_id: invoice.id!,
      invoice_number: invoice.number,
      client_id: invoice.clients_id,
      ...(invoice.client_name ? { client_name: invoice.client_name } : {}),
      ...(invoice.gross_price !== undefined ? { gross_price: invoice.gross_price } : {}),
      create_date: invoice.create_date,
    }));
}

/**
 * Existing purchase invoices a receipt may already be booked as: with a
 * resolved supplier client and complete fields, the supplier-scoped duplicate
 * lookup; otherwise live invoices of any supplier with the same number. A hint
 * for review only — it never changes a receipt's status.
 */
export function findAlreadyBookedCandidates(
  invoices: PurchaseInvoice[],
  extracted: Partial<Pick<ExtractedReceiptFields, "invoice_number" | "invoice_date" | "total_gross" | "currency">>,
  resolvedClientId: number | undefined,
): AlreadyBookedCandidate[] {
  const { invoice_number: invoiceNumber, invoice_date: invoiceDate, total_gross: gross } = extracted;
  if (resolvedClientId !== undefined && invoiceNumber && invoiceDate && gross !== undefined) {
    const matches = findDuplicateInvoices(invoices, resolvedClientId, invoiceNumber, invoiceDate, gross, extracted.currency);
    if (matches.length) {
      return matches.map(({ invoice_id, reason, gross_price }) => ({ invoice_id, reason, ...(gross_price !== undefined ? { gross_price } : {}) }));
    }
  }
  if (!invoiceNumber) return [];
  return findInvoiceNumberMatchesAnySupplier(invoices, invoiceNumber).map(candidate => ({
    invoice_id: candidate.invoice_id,
    reason: "invoice_number_any_supplier" as const,
    ...(candidate.gross_price !== undefined ? { gross_price: candidate.gross_price } : {}),
  }));
}
