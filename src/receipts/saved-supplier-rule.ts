import { type AccountingAutoBookingRule, findAutoBookingRule } from "../accounting-rules.js";
import { type ExtractedReceiptFields, type TransactionClassificationCategory, normalizeCounterpartyName } from "../tools/receipt-extraction.js";
import { normalizeVatRate } from "../purchase-invoice-policy.js";
import { CATEGORY_KEYWORD_MAP } from "./booking-keywords.js";

function inferReceiptAutoBookingCategory(
  extracted: Pick<ExtractedReceiptFields, "supplier_name" | "description">,
): TransactionClassificationCategory | undefined {
  const text = `${extracted.supplier_name ?? ""} ${extracted.description ?? ""}`.toLowerCase();
  return CATEGORY_KEYWORD_MAP.find(entry =>
    entry.category !== "unknown" && (entry.receiptAutoBookingPattern ?? entry.pattern).test(text)
  )?.category;
}

/** The owner's saved booking rule for a document's supplier. Throws AccountingRulesInvalidError when the rules cannot be read. */
export function findReceiptAutoBookingRule(
  extracted: Pick<ExtractedReceiptFields, "supplier_name" | "description">,
): AccountingAutoBookingRule | undefined {
  const normalizedSupplier = normalizeCounterpartyName(extracted.supplier_name);
  if (!normalizedSupplier) return undefined;
  const inferredCategory = inferReceiptAutoBookingCategory(extracted);
  return inferredCategory !== undefined
    ? findAutoBookingRule(normalizedSupplier, inferredCategory)
    : findAutoBookingRule(normalizedSupplier);
}

/** Preview note for a bill booked by an explicit rule "-"; `overriddenInvoiceId` when the supplier's history was booked another way. */
export function neverDeductRuleNote(vat: number, overriddenInvoiceId?: number): string {
  return `The VAT ${vat} is booked on the cost account without a deduction, because the saved booking rule for this supplier has the VAT rate "-" (never deduct).` +
    (overriddenInvoiceId !== undefined
      ? ` This differs from the supplier's earlier purchase invoice ${overriddenInvoiceId}: only its VAT treatment is overridden, the account and other fields follow it.` : "");
}

/**
 * What the saved rule says about deducting VAT the document charges: "-" (never), a rate (deduct), or undefined. A
 * reverse-charge rule is stored with the rate "-" too, but says nothing about VAT the supplier charged.
 */
export function savedInputVatRate(extracted: Pick<ExtractedReceiptFields, "supplier_name" | "description">): string | undefined {
  const rule = findReceiptAutoBookingRule(extracted);
  return rule && (rule.reversed_vat_id ?? null) === null ? normalizeVatRate(rule.vat_rate_dropdown) : undefined;
}
