import { type AccountingAutoBookingRule, findAutoBookingRule } from "../accounting-rules.js";
import { type ExtractedReceiptFields, type TransactionClassificationCategory, normalizeCounterpartyName } from "../tools/receipt-extraction.js";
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
