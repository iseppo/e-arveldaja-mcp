import type { PurchaseInvoice, Transaction } from "../types/api.js";
import { isProjectTransaction } from "../transaction-status.js";
import { bankTransactionDirection } from "../bank-transaction-direction.js";
import { normalizeCompanyName } from "../company-name.js";
import { isInvalidatedPurchaseInvoice, normalizeInvoiceNumberForComparison } from "../purchase-invoice-status.js";

/**
 * Build the typed cross-reference for a payment receipt (issue #23).
 *
 * Payment receipts (Stripe / Anthropic / Wise outbound notifications) print
 * a reference to the underlying invoice they confirm. The deterministic
 * extractor's `invoice_number` is the receipt's best guess at that
 * reference. We expose the value as a typed field so downstream callers
 * (auto-attach via attach_document, manual review UIs) don't have
 * to parse it back out of the human note.
 *
 * `matched: true` AND `matched_invoice_id` are populated when the receipt's
 * invoice number resolves to an existing purchase invoice in this company's
 * book, not invalidated (VOID/INVALIDATED/DELETED, see isInvalidatedPurchaseInvoice). A no-match is still returned with
 * the invoice number so callers can chain a fallback (search the batch,
 * ask the user, etc.).
 *
 * AUTO-prefixed invoice numbers are placeholders the extractor synthesises
 * when it cannot find a confident number; we don't expose those — they'd
 * cause spurious cross-references.
 */
export function buildReferencedInvoiceForPaymentReceipt(
  invoiceNumber: string | undefined,
  purchaseInvoices: PurchaseInvoice[],
  supplier: { client_id?: number; name?: string },
): { invoice_number: string; matched: boolean; matched_invoice_id?: number; ambiguity_reason?: string } | undefined {
  const trimmed = invoiceNumber?.trim();
  if (!trimmed || trimmed.toUpperCase().startsWith("AUTO-")) return undefined;
  // Same comparison the purchase-invoice duplicate checks use (case, spaces
  // and dash variants ignored), so "ABC 001" on the receipt links "ABC-001".
  const normalized = normalizeInvoiceNumberForComparison(trimmed);
  const numberMatches = normalized ? purchaseInvoices.filter(invoice =>
    !isInvalidatedPurchaseInvoice(invoice) &&
    normalizeInvoiceNumberForComparison(invoice.number) === normalized,
  ) : [];

  // An invoice number is not unique across suppliers, so a bare number match
  // must never auto-link — it could book the receipt against a different legal
  // entity's identically-numbered invoice (#23). Confirm the supplier: prefer
  // a resolved client_id; otherwise require the receipt's supplier name to
  // normalise-equal the invoice's client_name. Absent any supplier identity we
  // cannot confirm the link, so nothing matches and the caller routes to review.
  const supplierNameKey = supplier.name ? normalizeCompanyName(supplier.name) : "";
  const supplierMatches = numberMatches.filter(invoice => {
    if (supplier.client_id !== undefined) return invoice.clients_id === supplier.client_id;
    if (!supplierNameKey) return false;
    return normalizeCompanyName(invoice.client_name) === supplierNameKey;
  });

  if (supplierMatches.length === 1 && supplierMatches[0]!.id !== undefined) {
    return { invoice_number: trimmed, matched: true, matched_invoice_id: supplierMatches[0]!.id };
  }
  return {
    invoice_number: trimmed,
    matched: false,
    ...(numberMatches.length > 1 ? { ambiguity_reason: "supplier_identity_required" } : {}),
  };
}

/**
 * Select the bank transactions eligible for receipt auto-matching in a batch.
 *
 * Accounting-date bounds are SEPARATE from the receipt file-modified-date window
 * (`date_from`/`date_to`): a receipt saved in July can settle a bank transaction
 * dated in June, so the file-scan window must never narrow the bank rows (M08).
 * This helper accepts ONLY accounting-date bounds — it has no access to the
 * file-date params, so the two windows cannot be conflated by construction.
 */
export function selectBatchBankTransactions(
  allTransactions: Transaction[],
  accountsDimensionsId: number,
  bounds: { transaction_date_from?: string; transaction_date_to?: string },
): Transaction[] {
  return allTransactions.filter(transaction =>
    transaction.accounts_dimensions_id === accountsDimensionsId &&
    isProjectTransaction(transaction) &&
    // Receipts settle OUTGOING payments only: exclude rows signed incoming.
    // Unsigned rows ("unknown" — the API reads every type back as "C") stay
    // match candidates, but auto-confirm requires proven outgoing
    // (receipt-inbox-booking).
    bankTransactionDirection(transaction) !== "incoming" &&
    (!bounds.transaction_date_from || transaction.date >= bounds.transaction_date_from) &&
    (!bounds.transaction_date_to || transaction.date <= bounds.transaction_date_to),
  );
}
