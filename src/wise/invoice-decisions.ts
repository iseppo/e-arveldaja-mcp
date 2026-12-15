import { WISE_INVOICE_PAYMENT_WINDOW_DAYS } from "../ledger-evidence/windows.js";
import type { PurchaseInvoice } from "../types/api.js";
import { roundMoney } from "../money.js";
import type { WiseForeignInvoiceNote, WiseInvoiceFixCandidate, WiseRow } from "./types.js";
import {
  bookedAmountForWiseRow, counterpartyNameForWiseRow, normalizeWiseCompanyName,
  normalizeWiseCurrency, sourceDirectionForWiseDirection, wiseRowDate,
} from "./preflight.js";

// Raw invoice numbers stay inside the decision layer until the display adapter wraps them.
export type WiseInvoiceDecision = Omit<WiseInvoiceFixCandidate, "category" | "proposed_action" | "proposed_correction"> &
  { category: "eur_legacy_autofix"; proposed_correction: { gross_price: number }; difference: number };

export interface WiseInvoiceDecisions {
  fixes: WiseInvoiceDecision[];
  /** EUR-funded payments of a foreign invoice's exact amount: never a fix (the
   * invoice keeps its ECB rate), only a note that bank reconciliation books the
   * exchange difference. Raw invoice numbers; the presenter wraps them. */
  foreignInvoiceNotes: WiseForeignInvoiceNote[];
}

export function decideWiseInvoiceFixes(
  eligible: readonly WiseRow[],
  allPurchaseInvoices: readonly PurchaseInvoice[],
): WiseInvoiceDecisions {
  // --- Post-import: scan eligible payment rows for unpaid purchase invoices.
  // ADVISORY ONLY: the invoices are CONFIRMED, so the import never modifies
  // them. A foreign-currency invoice is never repriced to Wise's rate (owner
  // decision 2026-12-14: it keeps the ECB rate of its tax point).
  const invoiceFixCandidates: WiseInvoiceDecision[] = [];
  const foreignInvoiceNotes: WiseForeignInvoiceNote[] = [];
  // An invoice needing no change can still be the one this payment belongs to.
  const relevant = new Set<WiseInvoiceDecision>();

  const paymentRows = eligible.filter(r => sourceDirectionForWiseDirection(r.direction) === "OUT" && bookedAmountForWiseRow(r) > 0);
  const unpaidInvoices: PurchaseInvoice[] = allPurchaseInvoices.filter(inv =>
    inv.id !== undefined &&
    inv.status === "CONFIRMED" &&
    // The live API reads an unpaid CONFIRMED invoice back as "" or null.
    (inv.payment_status == null || inv.payment_status === "" ||
      inv.payment_status === "PARTIALLY_PAID" || inv.payment_status === "UNPAID" || inv.payment_status === "OVERDUE")
  );

  for (const row of paymentRows) {
    const counterparty = counterpartyNameForWiseRow(row);
    if (!counterparty) continue;
    const counterpartyKey = normalizeWiseCompanyName(counterparty);
    if (!counterpartyKey) continue;
    const date = wiseRowDate(row);
    // A fileless Wise activity row is booked in EUR; its owner-reviewed
    // foreign amount (reviewedFx) is what the supplier invoice states.
    const targetCurrency = row.reviewedFx ? row.reviewedFx.currency : normalizeWiseCurrency(row.targetCurrency);
    const sourceCurrency = normalizeWiseCurrency(row.sourceCurrency);
    const targetAmount = row.reviewedFx ? Number(row.reviewedFx.amount) : row.targetAmount;
    const sourceAmount = row.sourceAmount; // EUR (after fees) for OUT rows
    const isForeignCardPayment = sourceCurrency === "EUR" && targetCurrency !== "EUR" && targetAmount > 0 && sourceAmount > 0;

    for (const inv of unpaidInvoices) {
      const invSupplierKey = normalizeWiseCompanyName(inv.client_name);
      if (!invSupplierKey || invSupplierKey !== counterpartyKey) continue;

      // Date window: invoice within ±5 days of payment
      const invDate = inv.create_date;
      if (!invDate) continue;
      const dayDiff = Math.abs((Date.parse(invDate) - Date.parse(date)) / 86400000);
      if (!Number.isFinite(dayDiff) || dayDiff > WISE_INVOICE_PAYMENT_WINDOW_DAYS) continue;

      const invCurrency = (inv.cl_currencies_id ?? "EUR").toUpperCase();
      const invGross = inv.gross_price;
      if (invGross === undefined || invGross === null) continue;

      // Preserve the open sub-cent window. Allow for subtraction error at
      // the boundary (10.01 - 10 can be just below one cent).
      const roundingError = Number.EPSILON * Math.max(Math.abs(invGross), targetAmount, 1);
      // Reconciliation never settles a partially paid invoice at its foreign amount.
      if (isForeignCardPayment && invCurrency === targetCurrency && inv.payment_status !== "PARTIALLY_PAID" &&
          Math.abs(invGross - targetAmount) + roundingError < 0.01) {
        foreignInvoiceNotes.push({
          row_index: row.rowIndex,
          wise_id: row.id,
          invoice_id: inv.id!,
          invoice_number: inv.number,
          invoice_currency: invCurrency,
          invoice_gross: invGross,
          source_amount_eur: sourceAmount,
          ...(inv.base_gross_price != null ? { current_base_gross: inv.base_gross_price } : {}),
        });
      } else {
        // sourceAmount is only a EUR figure when the row was FUNDED in EUR — the
        // sibling foreign-invoice branch establishes that via
        // isForeignCardPayment, this one asserted it. Without the guard a
        // USD-funded row is compared against a EUR invoice gross as if the two
        // were the same unit; whenever the pair rate sits within ~0.1% of 1.0
        // the difference slips under the 10-cent window and the candidate
        // proposes overwriting a confirmed invoice's gross_price with a
        // foreign-currency number relabelled EUR (source_amount_eur, rate 1).
        const eurDiff = roundMoney(invGross - sourceAmount);
        if (sourceCurrency === "EUR" && invCurrency === "EUR" && Math.abs(eurDiff) < 0.10) {
          const candidate: WiseInvoiceDecision = {
            row_index: row.rowIndex,
            wise_id: row.id,
            date,
            supplier_name: counterparty,
            target_amount: targetAmount,
            target_currency: targetCurrency,
            source_amount_eur: sourceAmount,
            wise_currency_rate: 1,
            invoice_id: inv.id!,
            invoice_number: inv.number,
            invoice_currency: invCurrency,
            invoice_gross: invGross,
            current_base_gross: inv.base_gross_price ?? undefined,
            current_currency_rate: inv.currency_rate ?? undefined,
            category: "eur_legacy_autofix",
            difference: eurDiff,
            proposed_correction: { gross_price: roundMoney(sourceAmount) },
            current_object_state: inv,
          };
          invoiceFixCandidates.push(candidate);
          if (eurDiff !== 0) relevant.add(candidate);
        }
      }
    }
  }

  // Wise IDs are strings, invoice IDs are numbers. Count both sides before
  // dropping anything so even an aligned alternative prevents advice.
  const byId = new Map<string | number, WiseInvoiceDecision[]>();
  if (!relevant.size) return { fixes: [], foreignInvoiceNotes };
  for (const fix of invoiceFixCandidates) {
    for (const id of [fix.wise_id, fix.invoice_id]) {
      const matches = byId.get(id) ?? [];
      matches.push(fix);
      byId.set(id, matches);
    }
  }
  // A Wise row that also exactly pays a foreign invoice (noted, never
  // corrected) is another candidate for that row: the EUR fix is ambiguous.
  const notedWiseIds = new Set(foreignInvoiceNotes.map(note => note.wise_id));
  for (const fix of invoiceFixCandidates) {
    const unique = byId.get(fix.wise_id)?.length === 1 && byId.get(fix.invoice_id)?.length === 1 &&
      !notedWiseIds.has(fix.wise_id);
    fix.result = unique ? "advisory" : "ambiguous_skipped";
  }

  // Follow every link from a possible correction. Set iteration visits new
  // additions too. Consume each bucket once, then restore input order.
  for (const fix of relevant) {
    for (const id of [fix.wise_id, fix.invoice_id]) {
      for (const match of byId.get(id) ?? []) relevant.add(match);
      byId.delete(id);
    }
  }
  return { fixes: invoiceFixCandidates.filter(fix => relevant.has(fix)), foreignInvoiceNotes };
}
