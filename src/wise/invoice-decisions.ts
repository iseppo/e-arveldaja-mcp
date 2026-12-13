import type { PurchaseInvoice } from "../types/api.js";
import { roundMoney, roundTo } from "../money.js";
import type { WiseInvoiceFixCandidate, WiseRow } from "./types.js";
import {
  bookedAmountForWiseRow, counterpartyNameForWiseRow, normalizeWiseCompanyName,
  normalizeWiseCurrency, sourceDirectionForWiseDirection, wiseRowDate,
} from "./preflight.js";

// Raw invoice numbers stay inside the decision layer until the display adapter wraps them.
export type WiseInvoiceDecision = Omit<WiseInvoiceFixCandidate, "category" | "proposed_action" | "proposed_correction"> & (
  | { category: "foreign_currency_lock"; proposed_correction: { currency_rate: number; base_gross_price: number } }
  | { category: "eur_legacy_autofix"; proposed_correction: { gross_price: number }; difference: number }
);

export function decideWiseInvoiceFixes(
  eligible: readonly WiseRow[],
  allPurchaseInvoices: readonly PurchaseInvoice[],
): WiseInvoiceDecision[] {
  // --- Post-import: scan eligible payment rows for unpaid purchase invoices
  // that could be repriced to Wise's actual EUR conversion. ADVISORY ONLY: the
  // invoices are CONFIRMED, so the import never modifies them — it reports the
  // proposed correction for the operator to apply deliberately.
  const invoiceFixCandidates: WiseInvoiceDecision[] = [];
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
    const targetCurrency = normalizeWiseCurrency(row.targetCurrency);
    const sourceCurrency = normalizeWiseCurrency(row.sourceCurrency);
    const targetAmount = row.targetAmount;
    const sourceAmount = row.sourceAmount; // EUR (after fees) for OUT rows
    const isForeignCardPayment = sourceCurrency === "EUR" && targetCurrency !== "EUR" && targetAmount > 0 && sourceAmount > 0;

    for (const inv of unpaidInvoices) {
      const invSupplierKey = normalizeWiseCompanyName(inv.client_name);
      if (!invSupplierKey || invSupplierKey !== counterpartyKey) continue;

      // Date window: invoice within ±5 days of payment
      const invDate = inv.create_date;
      if (!invDate) continue;
      const dayDiff = Math.abs((Date.parse(invDate) - Date.parse(date)) / 86400000);
      if (!Number.isFinite(dayDiff) || dayDiff > 5) continue;

      const invCurrency = (inv.cl_currencies_id ?? "EUR").toUpperCase();
      const invGross = inv.gross_price;
      if (invGross === undefined || invGross === null) continue;

      // Preserve the open sub-cent window. Allow for subtraction error at
      // the boundary (10.01 - 10 can be just below one cent).
      const roundingError = Number.EPSILON * Math.max(Math.abs(invGross), targetAmount, 1);
      if (isForeignCardPayment && invCurrency === targetCurrency &&
          Math.abs(invGross - targetAmount) + roundingError < 0.01) {
        // e-arveldaja currency_rate is FOREIGN units per 1 EUR (ECB
        // convention): the EUR-funded card payment's rate is target / source.
        const wiseRate = roundTo(targetAmount / sourceAmount, 6);
        const proposedBaseGross = roundMoney(sourceAmount);
        // Compare at the precision of the proposed values.
        const currentBaseGross = inv.base_gross_price ?? undefined;
        const currentRate = inv.currency_rate ?? undefined;
        const baseGrossMatches = currentBaseGross !== undefined && roundMoney(currentBaseGross) === proposedBaseGross;
        const rateMatches = currentRate !== undefined && roundTo(currentRate, 6) === wiseRate;
        const candidate: WiseInvoiceDecision = {
          row_index: row.rowIndex,
          wise_id: row.id,
          date,
          supplier_name: counterparty,
          target_amount: targetAmount,
          target_currency: targetCurrency,
          source_amount_eur: sourceAmount,
          wise_currency_rate: wiseRate,
          invoice_id: inv.id!,
          invoice_number: inv.number,
          invoice_currency: invCurrency,
          invoice_gross: invGross,
          current_base_gross: currentBaseGross,
          current_currency_rate: currentRate,
          category: "foreign_currency_lock",
          proposed_correction: { currency_rate: wiseRate, base_gross_price: proposedBaseGross },
          current_object_state: inv,
        };
        invoiceFixCandidates.push(candidate);
        if (!baseGrossMatches || !rateMatches) relevant.add(candidate);
      } else {
        // sourceAmount is only a EUR figure when the row was FUNDED in EUR — the
        // sibling foreign_currency_lock branch establishes that via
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
  if (!relevant.size) return [];
  for (const fix of invoiceFixCandidates) {
    for (const id of [fix.wise_id, fix.invoice_id]) {
      const matches = byId.get(id) ?? [];
      matches.push(fix);
      byId.set(id, matches);
    }
  }
  for (const fix of invoiceFixCandidates) {
    const unique = byId.get(fix.wise_id)?.length === 1 && byId.get(fix.invoice_id)?.length === 1;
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
  return invoiceFixCandidates.filter(fix => relevant.has(fix));
}
