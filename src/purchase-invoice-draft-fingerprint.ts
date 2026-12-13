import { createHash } from "node:crypto";
import type { PurchaseInvoice } from "./types/api.js";
import { canonicalPlanJson, stripUndefinedDeep } from "./plan-canonicalization.js";

// Until the register call even payment and accounting links are material.
export function draftFingerprint(invoice: PurchaseInvoice): string {
  return createHash("sha256").update(canonicalPlanJson(stripUndefinedDeep(invoice))).digest("hex");
}

// Only the comparison across a successful registration can ignore fields
// filled in by registration itself. Bank linking separately verifies payment.
export function registeredMaterialFingerprint(invoice: PurchaseInvoice): string {
  const { status, payment_status, journals, settlements, transactions, ...material } = invoice;
  return draftFingerprint(material);
}
