import {
  type AccountingAutoBookingRule, findAutoBookingRule, matchingAutoBookingRules, normalizeAutoBookingRuleMatch, pickAutoBookingRule,
} from "../accounting-rules.js";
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

/** What a saved rule says about deducting VAT the document charges. */
export interface SavedInputVatRule {
  /** "-" (never deduct) or a rate (deduct). */
  rate: string;
  /** The rule's match text as saved. */
  match: string;
  /** The match is this supplier's whole name (legal form and case aside), not only a part of it. */
  exact: boolean;
}

/**
 * The saved rule that decides the VAT treatment. A rule for exactly this supplier wins over one whose match is only
 * part of the name ("Prisma" also matches "Prisma Print OÜ"), whatever their categories; otherwise it is the rule
 * findReceiptAutoBookingRule chooses. `client_name` is the resolved supplier's name in e-arveldaja: the document's
 * own name may be a shorter logo word. A rule without a rate says nothing here, and neither does a reverse-charge
 * rule, which is stored with the rate "-" too.
 */
export function savedInputVatRule(
  supplier: Pick<ExtractedReceiptFields, "supplier_name" | "description"> & { client_name?: string | null },
): SavedInputVatRule | undefined {
  const names = [normalizeCounterpartyName(supplier.client_name), normalizeCounterpartyName(supplier.supplier_name)].filter(name => name !== "");
  const matches = [...new Set(names.flatMap(matchingAutoBookingRules))];
  const category = inferReceiptAutoBookingCategory(supplier);
  const vatRate = (rule: AccountingAutoBookingRule) => (rule.reversed_vat_id ?? null) === null ? normalizeVatRate(rule.vat_rate_dropdown) : undefined;
  const isExact = (rule: AccountingAutoBookingRule) => normalizeAutoBookingRuleMatch(rule.match) === names[0];
  const rule = pickAutoBookingRule(matches.filter(candidate => isExact(candidate) && vatRate(candidate) !== undefined), category)
    ?? pickAutoBookingRule(matches, category);
  const rate = rule && vatRate(rule);
  return rule && rate !== undefined ? { rate, match: rule.match, exact: isExact(rule) } : undefined;
}

/** Preview note for a bill booked by an explicit rule "-"; `overriddenInvoiceId` when the supplier's history was booked another way. */
export function neverDeductRuleNote(vat: number, overriddenInvoiceId?: number): string {
  return `The VAT ${vat} is booked on the cost account without a deduction, because the saved booking rule for this supplier has the VAT rate "-" (never deduct).` +
    (overriddenInvoiceId !== undefined
      ? ` This differs from the supplier's earlier purchase invoice ${overriddenInvoiceId}: only its VAT treatment is overridden, the account and other fields follow it.` : "");
}

/** Preview note for a bill whose VAT is deducted by a rule with a rate, over a history that kept it in the cost. */
export function alwaysDeductRuleNote(vat: number, overriddenInvoiceId: number | undefined): string {
  return `Input VAT ${vat} is deducted: the supplier's saved booking rule has a VAT rate, although its earlier purchase invoice ${overriddenInvoiceId} has no deduction.`;
}

/**
 * Why a rule "-" that is not for exactly this supplier does not decide alone: the supplier's history was booked another
 * way (`deductedInvoiceId`), or it does not show the treatment (`unclearInvoiceId`, or no earlier invoice at all).
 */
export function partialRuleReason(match: string, history: { deductedInvoiceId?: number; unclearInvoiceId?: number }): string {
  const shown = match.replace(/\s+/g, " ").trim().slice(0, 80);
  return `the saved booking rule "${shown}" has the VAT rate "-" (never deduct) but is not saved under this supplier's full name, and ` + (history.deductedInvoiceId !== undefined
    ? `the supplier's earlier purchase invoice ${history.deductedInvoiceId} was booked without that restriction`
    : history.unclearInvoiceId !== undefined
      ? `the supplier's earlier purchase invoice ${history.unclearInvoiceId} does not show how its VAT was treated`
      : "the supplier has no earlier purchase invoice that shows the treatment");
}

/** How the owner settles the VAT treatment for every bill of one supplier. */
export const SAVE_INPUT_VAT_RULE_HINT = "If the answer is the same for every bill of this supplier, save a booking rule (save_auto_booking_rule) " +
  "with the supplier's full name in e-arveldaja as match, without a category, and with the VAT rate \"-\" (never deduct) or the document's VAT rate (always deduct)";
