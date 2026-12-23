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

const sumCents = (items: readonly PurchaseInvoiceItem[], withVat: boolean): number => items.reduce((sum, item) =>
  sum + Math.round(toCents(purchaseItemNet(item)!) * (withVat ? 100 + parseVatRateDropdown(item.vat_rate_dropdown) : 100) / 100), 0);

/**
 * One bill booked in halves: the deducted rows' net plus VAT equals, to the cent (two cents for rounding), the
 * undeducted half, booked at rate "-" (net only) or with its VAT on the cost account (net plus VAT).
 */
function isHalfDeducted(items: readonly PurchaseInvoiceItem[]): boolean {
  if (items.some(item => purchaseItemNet(item) === undefined)) return false;
  const deducted = sumCents(items.filter(isDeductedRow), true);
  if (deducted === 0) return false;
  const untaxed = sumCents(items.filter(isUntaxedRow), false);
  const onCost = sumCents(items.filter(isNonDeductibleVatItem), true);
  return [untaxed, onCost, untaxed + onCost].some(undeducted => undeducted !== 0 && Math.abs(undeducted - deducted) <= 2);
}

/**
 * How the earlier invoice treated input VAT, or undefined when its row gives no reason to doubt the deduction: VAT
 * deducted, a 0 % or reverse-charge row, or the untaxed line of an invoice that deducted VAT on another line.
 */
export function pastInputVat(item: PurchaseInvoiceItem, invoiceItems: readonly PurchaseInvoiceItem[]): PastInputVat | undefined {
  if ((item.reversed_vat_id ?? null) !== null) return undefined;
  if (isHalfDeducted(invoiceItems)) return "partly_deducted";
  if (isNonDeductibleVatItem(item)) return "vat_on_cost_account";
  if (isVatOnCostAccount(item)) return "not_deducted_unclear";
  if (!isUntaxedRow(item) || invoiceItems.some(isDeductedRow)) return undefined;
  // The untaxed line of a mixed-rate bill whose other line has its VAT on the cost account.
  return invoiceItems.some(isNonDeductibleVatItem) ? "vat_on_cost_account" : "not_deducted_unclear";
}

/** True when the invoice deducted all VAT of a row on this cost account (not a bill booked in halves). */
export function deductedInputVatOn(costAccountId: number | null | undefined, invoiceItems: readonly PurchaseInvoiceItem[]): boolean {
  return costAccountId != null && !isHalfDeducted(invoiceItems)
    && invoiceItems.some(item => item.purchase_accounts_id === costAccountId && isDeductedRow(item));
}

/**
 * The row in the full non-deductible form (isNonDeductibleVatItem): the document's net and VAT rate, with the VAT on
 * the row's own cost account and dimension, article 11. The next bill then follows it without a question. Without
 * `vatRate` the caller sets the document's rate later. Undefined when the row names no cost account.
 */
export function withVatOnCostAccount(item: PurchaseInvoiceItem, vatRate?: string): PurchaseInvoiceItem | undefined {
  if (item.purchase_accounts_id == null) return undefined;
  const { vat_rate_dropdown: _rate, vat_accounts_dimensions_id: _dimension, ...rest } = item;
  return {
    ...rest,
    ...(vatRate !== undefined ? { vat_rate_dropdown: vatRate } : {}),
    vat_accounts_id: item.purchase_accounts_id,
    ...(item.purchase_accounts_dimensions_id != null ? { vat_accounts_dimensions_id: item.purchase_accounts_dimensions_id } : {}),
    cl_vat_articles_id: 11,
  };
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
