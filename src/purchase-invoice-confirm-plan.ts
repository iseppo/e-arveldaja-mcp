import type { PurchaseInvoice } from "./types/api.js";
import type { RuntimeSafetyContext } from "./runtime-safety-context.js";
import { draftFingerprint } from "./purchase-invoice-draft-fingerprint.js";

export const PURCHASE_INVOICE_PDF_CONFIRM_DOMAIN = "purchase_invoice_pdf_confirm";

/**
 * The duplicates a plan-handle confirm lets pass at its rescan. `accepted`: live invoices
 * the owner acknowledged (allow_duplicate_invoice_number at create, or by id after a confirm
 * refusal). `acknowledgementRequired`: the ids a refusal showed; the confirm must name exactly
 * these in acknowledged_duplicate_invoice_ids, else none of them pass.
 */
export type ConfirmPlanDuplicateBinding = { readonly accepted: readonly number[]; readonly acknowledgementRequired: readonly number[] };

const sortedIds = (ids: readonly number[]) => [...new Set(ids)].sort((a, b) => a - b);

/** Issue the single-use confirm plan both plan-handle confirm domains use for one reviewed draft. */
export function issueConfirmPlan(
  runtime: RuntimeSafetyContext, domain: string, commandId: string, invoiceId: number, fingerprint: string,
  binding: ConfirmPlanDuplicateBinding = { accepted: [], acknowledgementRequired: [] },
): string {
  const args = {
    invoice_id: invoiceId, draft_fingerprint: fingerprint,
    accepted_duplicate_invoice_ids: sortedIds([...binding.accepted, ...binding.acknowledgementRequired]),
    ...(binding.acknowledgementRequired.length ? { duplicate_acknowledgement_required_ids: sortedIds(binding.acknowledgementRequired) } : {}),
  };
  return runtime.planStore.issue(domain, {
    normalizedArgs: args, sourceIdentities: [], liveSnapshot: { invoice_id: invoiceId },
    commands: [{ id: commandId, category: "purchase_invoice_confirm", reviewProjection: args }],
    counts: {}, totals: {}, exclusions: [], reviews: [], privatePayload: { invoice_id: invoiceId },
  });
}

export function issuePurchaseInvoiceConfirmPlan(runtime: RuntimeSafetyContext, draft: PurchaseInvoice, binding?: ConfirmPlanDuplicateBinding): string {
  if (typeof draft.id !== "number" || !Number.isSafeInteger(draft.id) || draft.id <= 0) throw new Error("A persisted invoice ID is required.");
  return issueConfirmPlan(runtime, PURCHASE_INVOICE_PDF_CONFIRM_DOMAIN, "purchase-invoice-pdf-confirm", draft.id, draftFingerprint(draft), binding);
}

function planIds(value: unknown): number[] | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every(id => typeof id === "number" && Number.isSafeInteger(id) && id > 0)) return undefined;
  return value as number[];
}

/** The duplicate binding a confirm plan carries; absent = none, malformed = undefined (refuse). */
export function planConfirmDuplicateBinding(args: Readonly<Record<string, unknown>>): ConfirmPlanDuplicateBinding | undefined {
  const accepted = planIds(args.accepted_duplicate_invoice_ids);
  const acknowledgementRequired = planIds(args.duplicate_acknowledgement_required_ids);
  if (!accepted || !acknowledgementRequired || !acknowledgementRequired.every(id => accepted.includes(id))) return undefined;
  return { accepted, acknowledgementRequired };
}
