import { isInvalidatedPurchaseInvoice, normalizeInvoiceNumberForComparison } from "../purchase-invoice-status.js";
import type { PurchaseInvoice } from "../types/api.js";

/** The document values a number match must agree with before it counts as the same invoice. */
export interface CorroborationValues {
  readonly invoiceNumber?: string;
  readonly date?: string;
  readonly currency?: string;
  readonly gross?: number;
}

/**
 * The one live purchase invoice of `clientId` that the document's number fully corroborates: a real (not AUTO-)
 * number held by exactly one live invoice of that supplier, with the same date, currency and gross. Suppliers reuse
 * numbers, so a number hit alone never proves the same invoice; only this match may justify skipping a document as
 * already booked (receipt_batch's duplicate skip, the ticket "already booked" advice). Undefined otherwise.
 */
export function corroboratedNumberMatch(
  purchaseInvoices: readonly PurchaseInvoice[],
  clientId: number,
  values: CorroborationValues,
): PurchaseInvoice | undefined {
  const number = normalizeInvoiceNumberForComparison(values.invoiceNumber);
  if (!number || values.invoiceNumber?.trim().toUpperCase().startsWith("AUTO-")) return undefined;
  const matches = purchaseInvoices.filter(invoice =>
    invoice.clients_id === clientId && !isInvalidatedPurchaseInvoice(invoice) &&
    normalizeInvoiceNumberForComparison(invoice.number) === number);
  const [invoice] = matches;
  const currency = values.currency?.trim().toUpperCase();
  if (matches.length !== 1 || !invoice || !values.date || invoice.create_date !== values.date ||
      !currency || invoice.cl_currencies_id?.trim().toUpperCase() !== currency ||
      values.gross === undefined || !Number.isFinite(values.gross) || invoice.gross_price !== values.gross) {
    return undefined;
  }
  return invoice;
}
