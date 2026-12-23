import type { PurchaseInvoiceItem } from "./types/api.js";
import { parseVatRateDropdown } from "./money.js";
import { toCents } from "./money-cents.js";
import { purchaseItemNet } from "./purchase-invoice-readback-numbers.js";
import { isNonDeductibleVatItem, normalizeVatRate } from "./purchase-invoice-policy.js";

// DOC-1: what an earlier booking row of a VAT-registered company says about
// deducting input VAT, for a new document of the same supplier that prints VAT.

/**
 * - `not_deducted_unclear`: the row has no VAT (rate "-"), or its VAT account is the cost account without the full
 *   non-deductible form. RIK stores the same row for a bill whose VAT was left in the cost and for a bill that had
 *   no VAT, so the row alone cannot decide the next bill.
 * - `partly_deducted`: the invoice splits one cost into a deducted and an undeducted half (passenger car, 50 %).
 * - `vat_on_cost_account`: the full non-deductible form; that bill had VAT and it was booked as cost.
 */
export type PastInputVat = "not_deducted_unclear" | "partly_deducted" | "vat_on_cost_account";

const isVatOnCostAccount = (item: PurchaseInvoiceItem): boolean =>
  (item.vat_accounts_id ?? null) !== null && item.vat_accounts_id === item.purchase_accounts_id;

const isUntaxedRow = (item: PurchaseInvoiceItem): boolean =>
  (item.reversed_vat_id ?? null) === null && normalizeVatRate(item.vat_rate_dropdown) === "-";

function isDeductedRow(item: PurchaseInvoiceItem): boolean {
  if ((item.reversed_vat_id ?? null) !== null || isVatOnCostAccount(item)) return false;
  return Number(normalizeVatRate(item.vat_rate_dropdown)) > 0;
}

/** The untaxed rows equal the deducted rows' gross to the cent (two cents for rounding): one bill booked in halves. */
function isHalfDeducted(items: readonly PurchaseInvoiceItem[]): boolean {
  const untaxed = items.filter(isUntaxedRow);
  const deducted = items.filter(isDeductedRow);
  if (untaxed.length === 0 || deducted.length === 0) return false;
  const nets = items.map(purchaseItemNet);
  if (nets.some(net => net === undefined)) return false;
  const untaxedCents = untaxed.reduce((sum, item) => sum + toCents(purchaseItemNet(item)!), 0);
  const deductedCents = deducted.reduce((sum, item) =>
    sum + Math.round(toCents(purchaseItemNet(item)!) * (100 + parseVatRateDropdown(item.vat_rate_dropdown)) / 100), 0);
  return untaxedCents !== 0 && Math.abs(untaxedCents - deductedCents) <= 2;
}

/**
 * How the earlier invoice treated input VAT, or undefined when its row gives no reason to doubt the deduction: VAT
 * deducted, a 0 % or reverse-charge row, or the untaxed line of an invoice that deducted VAT on another line.
 */
export function pastInputVat(item: PurchaseInvoiceItem, invoiceItems: readonly PurchaseInvoiceItem[]): PastInputVat | undefined {
  if ((item.reversed_vat_id ?? null) !== null) return undefined;
  if (isNonDeductibleVatItem(item)) return "vat_on_cost_account";
  if (isHalfDeducted(invoiceItems)) return "partly_deducted";
  if (isVatOnCostAccount(item)) return "not_deducted_unclear";
  if (!isUntaxedRow(item) || invoiceItems.some(isDeductedRow)) return undefined;
  return "not_deducted_unclear";
}

/**
 * The row without the rate "-", cost-account VAT account and article 11 of an undeducted booking: the document's rate
 * and the purchase VAT defaults then fill the deductible form.
 */
export function withoutUndeductedVatFields(item: PurchaseInvoiceItem): PurchaseInvoiceItem {
  if (!isUntaxedRow(item) && !isVatOnCostAccount(item)) return item;
  const { vat_rate_dropdown: _rate, vat_accounts_id, vat_accounts_dimensions_id, cl_vat_articles_id, ...rest } = item;
  return {
    ...rest,
    ...(vat_accounts_id != null && vat_accounts_id !== item.purchase_accounts_id
      ? { vat_accounts_id, ...(vat_accounts_dimensions_id != null ? { vat_accounts_dimensions_id } : {}) } : {}),
    ...(cl_vat_articles_id != null && cl_vat_articles_id !== 11 ? { cl_vat_articles_id } : {}),
  };
}

/** True when the earlier invoice predates the company's full VAT registration: it could not deduct VAT whatever the bill said. */
export function predatesVatRegistration(invoiceDate: string | null | undefined, fullVatRegistrationFrom: string | null | undefined): boolean {
  return !!invoiceDate && !!fullVatRegistrationFrom && invoiceDate < fullVatRegistrationFrom;
}
