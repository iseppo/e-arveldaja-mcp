import { PURCHASE_INVOICE_SAME_AMOUNT_GROSS_TOLERANCE, PURCHASE_INVOICE_SAME_AMOUNT_WINDOW_DAYS } from "../ledger-evidence/windows.js";
import type { checkIntakeCashDuplicates } from "../bank-posting-duplicate-guard.js";
import type { PurchaseInvoice } from "../types/api.js";
import { eurosWithinTolerance } from "../money-cents.js";
import { isInvalidatedPurchaseInvoice, normalizeInvoiceNumberForComparison } from "../purchase-invoice-status.js";

/** One journal can have both a verified match and an unvalued movement. */
export function describeIntakePostings(rows: readonly { journal_id: number; amount: number | null }[]): string {
  const ids = (verified: boolean) => [...new Set(rows.filter(row => (row.amount !== null) === verified).map(row => row.journal_id))].join(", ");
  const matches = ids(true);
  const unknown = ids(false);
  return [
    matches && `Journal(s) ${matches} have a matching EUR amount. Verify the payment identity.`,
    unknown && `Journal(s) ${unknown} have an outflow with no verified EUR amount (amount null). Checking the valuation alone does not clear the batch hold. Only if fresh bank evidence rules out every duplicate and the owner approves, prepare this invoice separately without block_on_duplicate.`,
  ].filter(Boolean).join(" ");
}

/** A false result can also mean unavailable or skipped. Keep those notes on the scan. */
export function hasIntakePostingSuspects(scan: Awaited<ReturnType<typeof checkIntakeCashDuplicates>>): boolean {
  return scan.scan_available === true && !scan.skipped_no_eur_amount && scan.suspects.length > 0;
}

export interface DetectDuplicateFilters {
  clients_id?: number;
  date_from?: string;
  date_to?: string;
  invoice_number?: string;
  gross_price?: number;
  /** Incoming invoice date: bounds the same-amount candidates to ±PURCHASE_INVOICE_SAME_AMOUNT_WINDOW_DAYS. */
  invoice_date?: string;
}

function withinDateWindow(date: string | undefined, anchor: string, windowDays: number): boolean {
  if (!date) return false;
  const diff = Math.abs(Date.parse(`${date.slice(0, 10)}T00:00:00Z`) - Date.parse(`${anchor.slice(0, 10)}T00:00:00Z`));
  return Number.isFinite(diff) && diff <= windowDays * 86_400_000;
}

/**
 * Shared by ledger matching and projected sibling invoices in receipt batches.
 * The gross tolerance is decided in integer cents: an exact EUR 0.02 difference
 * matches whatever the amounts' float representation (1.02 vs 1 as 20.02 vs 20).
 */
export function matchesPurchaseAmountDate(
  gross: number | undefined, date: string | undefined, candidateGross: number, candidateDate?: string,
): boolean {
  return gross !== undefined && Number.isFinite(gross) && Number.isFinite(candidateGross) &&
    eurosWithinTolerance(gross, candidateGross, Math.round(PURCHASE_INVOICE_SAME_AMOUNT_GROSS_TOLERANCE * 100)) &&
    (candidateDate === undefined || withinDateWindow(date, candidateDate, PURCHASE_INVOICE_SAME_AMOUNT_WINDOW_DAYS));
}

/**
 * Pure duplicate-purchase-invoice detection core, EXTRACTED from the
 * `detect_duplicate_purchase_invoice` handler (behavior-preserving). Returns the
 * raw computed structure with UNWRAPPED supplier names; the tool handler wraps
 * `supplier` at MCP output, and the typed AccountingDocumentOperations reuse this
 * same core with the guided façade owning wrapping instead.
 */
export function detectDuplicatePurchaseInvoice(
  allPurchases: PurchaseInvoice[],
  { clients_id, date_from, date_to, invoice_number, gross_price, invoice_date }: DetectDuplicateFilters,
): Record<string, unknown> {
  const normalizedInvoiceNumber = invoice_number !== undefined ? normalizeInvoiceNumberForComparison(invoice_number) : undefined;

  const filtered = allPurchases.filter((inv: PurchaseInvoice) => {
    if (isInvalidatedPurchaseInvoice(inv)) return false;
    if (clients_id && inv.clients_id !== clients_id) return false;
    if (date_from && inv.create_date < date_from) return false;
    if (date_to && inv.create_date > date_to) return false;
    return true;
  });

  // Group by supplier + invoice number
  const groups = new Map<string, PurchaseInvoice[]>();
  for (const inv of filtered) {
    const key = `${inv.clients_id}:${normalizeInvoiceNumberForComparison(inv.number)}`;
    const group = groups.get(key) ?? [];
    group.push(inv);
    groups.set(key, group);
  }

  const duplicates = [];
  for (const [, invoices] of groups) {
    if (invoices.length > 1) {
      duplicates.push({
        supplier: invoices[0]!.client_name ?? undefined,
        invoice_number: invoices[0]!.number,
        count: invoices.length,
        invoices: invoices.map(inv => ({
          id: inv.id,
          date: inv.create_date,
          gross: inv.gross_price,
          status: inv.status,
        })),
      });
    }
  }

  // Also check for same supplier + same amount + same date (different number)
  const amountDupes = [];
  const amountGroups = new Map<string, PurchaseInvoice[]>();
  for (const inv of filtered) {
    const key = `${inv.clients_id}:${inv.gross_price}:${inv.create_date}`;
    const group = amountGroups.get(key) ?? [];
    group.push(inv);
    amountGroups.set(key, group);
  }

  for (const [, invoices] of amountGroups) {
    if (invoices.length > 1) {
      const numbers = new Set(invoices.map(i => i.number));
      if (numbers.size > 1) { // Different invoice numbers but same amount+date
        amountDupes.push({
          supplier: invoices[0]!.client_name ?? undefined,
          amount: invoices[0]!.gross_price,
          date: invoices[0]!.create_date,
          invoices: invoices.map(inv => ({
            id: inv.id,
            number: inv.number,
            status: inv.status,
          })),
        });
      }
    }
  }

  const candidateInvoiceNumberMatches = normalizedInvoiceNumber
    ? filtered.filter(inv => normalizeInvoiceNumberForComparison(inv.number) === normalizedInvoiceNumber)
    : [];
  const candidateSameAmountDateMatches = gross_price !== undefined
    ? filtered.filter(inv => matchesPurchaseAmountDate(inv.gross_price, inv.create_date, gross_price, invoice_date))
    : [];

  // Also look at invalidated/deleted invoices for the candidate so the caller
  // sees "we tried to book this before and voided it" instead of assuming new.
  const voidedCandidates = allPurchases.filter((inv) => {
    if (!isInvalidatedPurchaseInvoice(inv)) return false;
    if (clients_id && inv.clients_id !== clients_id) return false;
    if (date_from && inv.create_date < date_from) return false;
    if (date_to && inv.create_date > date_to) return false;
    const numberMatch = normalizedInvoiceNumber
      ? normalizeInvoiceNumberForComparison(inv.number) === normalizedInvoiceNumber
      : false;
    const amountMatch = gross_price !== undefined && matchesPurchaseAmountDate(inv.gross_price, inv.create_date, gross_price, invoice_date);
    return numberMatch || amountMatch;
  });

  return {
    exact_duplicates: {
      count: duplicates.length,
      items: duplicates,
    },
    suspicious_same_amount_date: {
      count: amountDupes.length,
      items: amountDupes,
    },
    candidate_invoice_number_matches: {
      count: candidateInvoiceNumberMatches.length,
      items: candidateInvoiceNumberMatches.map(inv => ({
        id: inv.id,
        supplier: inv.client_name ?? undefined,
        supplier_id: inv.clients_id,
        invoice_number: inv.number,
        date: inv.create_date,
        gross: inv.gross_price,
        status: inv.status,
      })),
    },
    candidate_same_amount_date_matches: {
      count: candidateSameAmountDateMatches.length,
      items: candidateSameAmountDateMatches.map(inv => ({
        id: inv.id,
        supplier: inv.client_name ?? undefined,
        supplier_id: inv.clients_id,
        invoice_number: inv.number,
        date: inv.create_date,
        gross: inv.gross_price,
        status: inv.status,
      })),
    },
    candidate_invalidated_matches: {
      count: voidedCandidates.length,
      note: voidedCandidates.length > 0
        ? "A previous booking of this same supplier+number or supplier+amount+date was invalidated or deleted — verify this isn't a re-attempt before creating."
        : undefined,
      items: voidedCandidates.map(inv => ({
        id: inv.id,
        supplier: inv.client_name ?? undefined,
        supplier_id: inv.clients_id,
        invoice_number: inv.number,
        date: inv.create_date,
        gross: inv.gross_price,
        status: inv.status,
      })),
    },
    candidate_duplicate_risk:
      candidateInvoiceNumberMatches.length > 0 || candidateSameAmountDateMatches.length > 0,
    total_invoices_checked: filtered.length,
  };
}
