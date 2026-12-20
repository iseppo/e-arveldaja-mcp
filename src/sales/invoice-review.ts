import { createHmac, randomBytes } from "node:crypto";
import { WriteRefusedBeforeSendError } from "../mutation-outcome.js";
import { canonicalPlanJson } from "../plan-canonicalization.js";
import type { RuntimeSafetyContext } from "../runtime-safety-context.js";
import type { SaleInvoice } from "../types/api.js";

// One signing key for the process. Any sale edit revokes ALL outstanding
// reviews, including those under another key of an unidentified company.
// No history, ordering or outcome inference. Never restore an old key.
let key = randomBytes(32);
let editing = 0;

export function revokeSaleReviews(): void {
  key = randomBytes(32);
}

/** Covers the entire edit, including queueing. Nested boundaries are safe. */
export function beginSaleEdit(): () => void {
  revokeSaleReviews();
  editing++;
  return () => { editing--; };
}

export function isSaleDraft(id: number, invoice: SaleInvoice | undefined): boolean {
  return invoice?.id === id && invoice.status === "PROJECT" && !invoice.is_deleted
    && Array.isArray(invoice.items) && invoice.items.length > 0;
}

/** Capture before the uncached read. An edit during that read also revokes it. */
export function captureSaleReview(runtime: RuntimeSafetyContext | undefined) {
  if (editing) return undefined;
  const signingKey = key;
  const scope = runtime?.getActiveScope();
  const connection = scope && [scope.serverInstanceId, scope.baseUrl, scope.connectionFingerprint, scope.connectionGeneration];
  return {
    fingerprint(invoice: SaleInvoice): string | undefined {
      if (key !== signingKey) return undefined;
      return createHmac("sha256", signingKey).update(canonicalPlanJson([connection, invoice])).digest("hex");
    },
    beforeSend(): void {
      if (key !== signingKey) {
        throw new WriteRefusedBeforeSendError("draft_changed",
          "A sale invoice update invalidated this review. Read the draft again and obtain approval before confirming.");
      }
    },
  };
}
