import type { PurchaseInvoice } from "./types/api.js";
import type { RuntimeSafetyContext } from "./runtime-safety-context.js";
import { draftFingerprint } from "./purchase-invoice-draft-fingerprint.js";

export const PURCHASE_INVOICE_PDF_CONFIRM_DOMAIN = "purchase_invoice_pdf_confirm";

/**
 * `acceptedDuplicateInvoiceIds`: live invoices the create approval acknowledged
 * (allow_duplicate_invoice_number). The confirmation rescans and lets only these pass.
 */
export function issuePurchaseInvoiceConfirmPlan(runtime: RuntimeSafetyContext, draft: PurchaseInvoice, acceptedDuplicateInvoiceIds: readonly number[] = []): string {
  if (typeof draft.id !== "number" || !Number.isSafeInteger(draft.id) || draft.id <= 0) throw new Error("A persisted invoice ID is required.");
  const args = {
    invoice_id: draft.id, draft_fingerprint: draftFingerprint(draft),
    accepted_duplicate_invoice_ids: [...new Set(acceptedDuplicateInvoiceIds)].sort((a, b) => a - b),
  };
  return runtime.planStore.issue(PURCHASE_INVOICE_PDF_CONFIRM_DOMAIN, {
    normalizedArgs: args, sourceIdentities: [], liveSnapshot: { invoice_id: draft.id },
    commands: [{ id: "purchase-invoice-pdf-confirm", category: "purchase_invoice_confirm", reviewProjection: args }],
    counts: {}, totals: {}, exclusions: [], reviews: [], privatePayload: { invoice_id: draft.id },
  });
}

/** The accepted duplicate ids a confirm plan bound; absent = none, malformed = undefined (refuse). */
export function planAcceptedDuplicateInvoiceIds(value: unknown): number[] | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every(id => typeof id === "number" && Number.isSafeInteger(id) && id > 0)) return undefined;
  return value as number[];
}
