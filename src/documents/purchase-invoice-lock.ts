import type { ApiContext } from "../tools/crud-tools.js";
import type { PurchaseInvoice } from "../types/api.js";
import { textForProfile } from "../tool-profile.js";
import type { ConfirmPlanDuplicateBinding } from "../purchase-invoice-confirm-plan.js";
import { detectDuplicatePurchaseInvoice } from "./duplicate-evidence.js";
import { normalizeInvoiceNumberForComparison } from "../purchase-invoice-status.js";
import { isStrictDate } from "../strict-date.js";
import { otherNumberAmountDateMatches } from "../tools/receipt-inbox-matching.js";
import { ownerReceiptHold, ownerReceiptKey, withOwnerReceiptLock, type OwnerReceiptHold } from "../receipts/owner-booking.js";
import { einvoiceSupplierInvoiceIds } from "./einvoice-supplier.js";

// All byte-backed purchase writers must serialize with owner-expense creation
// through upload and cleanup. Always take the purchase FIFO first.
export function withPurchaseDocumentLock<T>(
  api: ApiContext,
  digest: string,
  run: (hold: OwnerReceiptHold | undefined) => Promise<T>,
): Promise<T> {
  return withPurchaseInvoiceLock(api, async () => {
    let key: string;
    try {
      key = await ownerReceiptKey(api, digest);
    } catch {
      return run({ code: "own_company_identity_unavailable", message: "Cannot check prior owner journal bookings without a company and document identity. Nothing was written." });
    }
    return withOwnerReceiptLock(key, async () => run(await ownerReceiptHold(key, api)));
  });
}

// Cooperating intake writers in this process and credential/base-URL scope.
// RIK UI, other processes and other credentials remain outside this FIFO.
const tails = new Map<string, Promise<void>>();

export async function withPurchaseInvoiceLock<T>(
  api: Pick<ApiContext, "purchaseInvoices">,
  run: () => Promise<T>,
): Promise<T> {
  const key = api.purchaseInvoices.connectionFingerprint || "__unscoped_purchase_intake__";
  const previous = tails.get(key) ?? Promise.resolve();
  const result = previous.then(run, run);
  const tail = result.then(() => undefined, () => undefined);
  tails.set(key, tail);
  try { return await result; }
  finally { if (tails.get(key) === tail) tails.delete(key); }
}

export type PurchaseIntakeDuplicateScan = {
  kind: "number" | "amount_date" | "amount_date_other_number" | "mixed";
  invoiceIds: number[];
  /** Numbered input held because an existing amount/date match lacks a number (also listed on a mixed result). */
  existingBlankNumberIds?: number[];
  comparisonUnavailable?: Array<"gross_price" | "invoice_date">;
  /**
   * The supplier's recent confirmed invoices that came in as e-invoices (`einvoiceSupplierInvoiceIds`, read
   * from the same fresh list; present only when nonempty). Not a duplicate: callers warn or hold on it.
   */
  einvoiceInvoiceIds?: number[];
};

export type PurchaseIntakeDuplicateRefusal = {
  error: string;
  category: "purchase_duplicate_comparison_required" | "duplicate_purchase_invoice" | "possible_duplicate_purchase_invoice";
  retry?: "never";
  existing_invoice_ids?: number[];
  next_action: string;
};

/**
 * The refusal for a scan result, or undefined when the intake may proceed.
 * `allowDuplicate` (allow_duplicate_invoice_number) lifts a number or
 * other-number match, never a blank-number amount/date match or a missing comparison value.
 */
export function purchaseIntakeDuplicateRefusal(
  duplicates: PurchaseIntakeDuplicateScan,
  allowDuplicate: boolean | undefined,
): PurchaseIntakeDuplicateRefusal | undefined {
  if (duplicates.comparisonUnavailable) {
    return { category: "purchase_duplicate_comparison_required", retry: "never",
      error: (duplicates.kind === "amount_date"
        ? "Blank invoice numbers require a positive finite supplied gross_price and a valid invoice_date for duplicate review."
        : "The same-supplier amount/date duplicate review needs a nonzero gross and a valid invoice_date.") +
        ` Missing or invalid: ${duplicates.comparisonUnavailable.join(", ")}.`,
      next_action: "Supply the original document comparison values and review again before creating." };
  }
  const ids = duplicates.invoiceIds;
  if (ids.length === 0) return undefined;
  if (duplicates.kind === "mixed") {
    return {
      error: "Both an invoice number match and a separate amount/date match require review.",
      category: "possible_duplicate_purchase_invoice",
      existing_invoice_ids: ids,
      next_action: `Check every match (${ids.join(", ")}) against the original documents. A reused invoice number does not resolve the separate amount/date match.`,
    };
  }
  if (duplicates.existingBlankNumberIds?.length) {
    return {
      error: "An existing purchase invoice with a blank invoice number matches the supplier, gross and nearby date.",
      category: "possible_duplicate_purchase_invoice",
      existing_invoice_ids: ids,
      next_action: `Compare every match (${ids.join(", ")}) with the original documents. Manually reconcile the existing records with a blank invoice number (${duplicates.existingBlankNumberIds.join(", ")}) before proceeding. A number override cannot clear this hold.`,
    };
  }
  if (duplicates.kind !== "amount_date" && allowDuplicate === true) return undefined;
  if (duplicates.kind === "amount_date_other_number") {
    return {
      error: "A live purchase invoice of the same supplier with the same gross and a date within 7 days already exists under a different invoice number",
      category: "possible_duplicate_purchase_invoice",
      existing_invoice_ids: ids,
      next_action: `Compare with purchase invoice(s) ${ids.join(", ")}: it may be the same invoice with a misread number. ` +
        "If this is a separate invoice, pass allow_duplicate_invoice_number=true.",
    };
  }
  return {
    error: `A live purchase invoice with the same supplier and ${duplicates.kind === "number" ? "invoice number" : "amount/date"} already exists`,
    category: duplicates.kind === "number" ? "duplicate_purchase_invoice" : "possible_duplicate_purchase_invoice",
    existing_invoice_ids: ids,
    next_action: duplicates.kind === "number"
      ? `Review purchase invoice(s) ${ids.join(", ")}; if this is a deliberate re-booking, delete the existing invoice after the owner approves (invalidate it first if it is confirmed; an invalidated invoice still counts), ` +
        "or pass allow_duplicate_invoice_number=true if the supplier genuinely reuses this number (e.g. across years)."
      // allow_duplicate_invoice_number never lifts a blank-number match (Fable B2): name what does.
      : `Review purchase invoice(s) ${ids.join(", ")}; if this is a deliberate re-booking, delete the existing invoice after the owner approves (invalidate it first if it is confirmed; an invalidated invoice still counts), ` +
        "or enter the invoice number from the document if this is a separate invoice.",
  };
}

/** A plan-handle confirmation's duplicate refusal; `confirm_plan` is the owner's way on after comparing. */
export type PlanConfirmDuplicateRefusal = Omit<PurchaseIntakeDuplicateRefusal, "category"> & {
  category: PurchaseIntakeDuplicateRefusal["category"] | "duplicate_acknowledgement_mismatch";
  /**
   * A fresh single-use handle for the same unchanged draft, binding the matches shown here. Used only
   * after the owner answers "not a duplicate", with acknowledged_duplicate_invoice_ids exactly as given.
   */
  confirm_plan?: { invoice_id: number; plan_handle: string; acknowledged_duplicate_invoice_ids?: number[] };
};

const sameIds = (a: readonly number[], b: readonly number[]) => {
  const left = new Set(a);
  const right = new Set(b);
  return left.size === right.size && [...left].every(id => right.has(id));
};

/**
 * A plan-handle confirmation's own rescan (Astra B5): run inside the intake FIFO,
 * immediately before registering `draft` (already verified against the plan's
 * fingerprint), uncached and excluding the draft itself. Matches the plan accepted
 * pass; a refusal's ids pass only when `acknowledged` names exactly them. Any other
 * match (one booked after the approval, e.g. the same invoice entered in the UI)
 * refuses and, unless a draft correction is the only way on, returns a fresh handle
 * (`reissue.mintHandle`) binding the matches shown, so the owner can continue after
 * comparing. A blank-number match or a missing comparison value is never lifted.
 */
export async function planConfirmDuplicateRefusal(
  api: Pick<ApiContext, "purchaseInvoices">,
  draft: PurchaseInvoice,
  binding: ConfirmPlanDuplicateBinding,
  acknowledged: readonly number[] | undefined,
  reissue: { call: string; mintHandle: (binding: ConfirmPlanDuplicateBinding) => string },
): Promise<PlanConfirmDuplicateRefusal | undefined> {
  const required = binding.acknowledgementRequired;
  const acknowledgementMatches = sameIds(acknowledged ?? [], required);
  const accepted = new Set(binding.accepted.filter(id => acknowledgementMatches || !required.includes(id)));
  // A readback may carry amounts as numeric strings ("124.00").
  const rawGross: unknown = draft.gross_price;
  const grossPrice = typeof rawGross === "number" ? rawGross
    : typeof rawGross === "string" && rawGross.trim() !== "" ? Number(rawGross) : undefined;
  const duplicates = await scanPurchaseIntakeDuplicates(api, {
    supplierClientId: draft.clients_id, invoiceNumber: draft.number ?? "",
    grossPrice, invoiceDate: draft.create_date, currency: draft.cl_currencies_id ?? undefined,
    excludeInvoiceId: draft.id, zeroGrossIsValue: true,
  });
  const ids = duplicates.invoiceIds;
  // A numberless draft with a match, or no comparison values (held even without a match, as at
  // intake: an unavailable comparison is never an empty scan): only a draft correction helps, so no handle.
  const blankIds = duplicates.existingBlankNumberIds ?? [];
  const draftMustChange = duplicates.comparisonUnavailable !== undefined
    || (duplicates.kind === "amount_date" && blankIds.length === 0 && ids.length > 0);
  if (acknowledgementMatches && !draftMustChange && blankIds.length === 0 && ids.every(id => accepted.has(id))) return undefined;

  const intake = purchaseIntakeDuplicateRefusal(duplicates, false);
  const refusal: PlanConfirmDuplicateRefusal = acknowledgementMatches && intake ? { ...intake } : {
    category: "duplicate_acknowledgement_mismatch",
    error: `acknowledged_duplicate_invoice_ids must name exactly the invoices this confirm handle was issued for (${required.length ? required.join(", ") : "none"})`,
    ...(ids.length ? { existing_invoice_ids: ids } : {}),
    next_action: "",
  };
  const id = draft.id;
  const newIds = ids.filter(candidate => !accepted.has(candidate));
  const lead = `Draft ${id} is kept and was not registered. ` +
    (newIds.length ? `Purchase invoice(s) ${newIds.join(", ")} are not covered by the approval of this draft. ` : "");
  if (draftMustChange) {
    const correctAndConfirm = textForProfile(
      "in the e-arveldaja UI and, once the owner has ruled out a duplicate, confirm it there, or do both on the standard or full profile (which repeats this check)",
      "with update_purchase_invoice and confirm it with confirm_purchase_invoice without plan_handle (it repeats this check)",
    );
    refusal.next_action = lead + (duplicates.comparisonUnavailable
      ? `The draft lacks a usable gross or invoice date for the duplicate check: correct it from the original document ${correctAndConfirm}, or delete draft ${id}. `
      : `The draft has no invoice number, so an acknowledgement cannot clear a same-amount match: show the owner the draft and invoice(s) ${ids.join(", ")} next to the original document; delete draft ${id} if it is the same invoice, otherwise enter the number from the document ${correctAndConfirm}. `) +
      "Do not create the invoice again.";
    return refusal;
  }
  let planHandle: string | undefined;
  try {
    planHandle = reissue.mintHandle({ accepted: [...accepted, ...ids], acknowledgementRequired: ids });
  } catch {
    planHandle = undefined;
  }
  if (planHandle === undefined || id === undefined) {
    refusal.next_action = lead + `No new confirm handle could be issued: report this to the owner, compare the draft and every listed invoice with the original document, and delete draft ${id} if it is the same invoice. Do not create the invoice again.`;
    return refusal;
  }
  refusal.confirm_plan = { invoice_id: id, plan_handle: planHandle, ...(ids.length ? { acknowledged_duplicate_invoice_ids: [...ids] } : {}) };
  refusal.next_action = lead + (ids.length === 0
    ? `No duplicate is found now: call ${reissue.call} with confirm_plan.plan_handle from this answer and without acknowledged_duplicate_invoice_ids.`
    : `Show the owner the draft and each listed invoice (${ids.join(", ")}) next to the original document and ask whether they are the same invoice. ` +
      `Same invoice: delete draft ${id} after the owner approves; never register both. ` +
      `Only when the owner answers that it is not a duplicate: ` +
      (blankIds.length
        ? `first enter the invoice number from its own document on the existing invoice(s) with a blank number (${blankIds.join(", ")}), since an acknowledgement does not clear a blank-number match; then `
        : "") +
      `call ${reissue.call} with confirm_plan.plan_handle from this answer and acknowledged_duplicate_invoice_ids exactly ${JSON.stringify(ids)}. ` +
      "The handle is single-use and the confirmation repeats this check; another match refuses again with a fresh handle. " +
      "Never pass the acknowledgement without the owner's answer. Do not create the invoice again.");
  return refusal;
}

/** Run inside the intake FIFO, after waiting, immediately before create. */
export async function scanPurchaseIntakeDuplicates(
  api: Pick<ApiContext, "purchaseInvoices">,
  candidate: {
    supplierClientId: number; invoiceNumber: string; grossPrice?: number; invoiceDate?: string; currency?: string;
    /** Gross the totals rules derive from the items; compared only for a numbered invoice when no gross was supplied. */
    derivedGrossPrice?: number;
    /** The draft being confirmed: never its own duplicate. */
    excludeInvoiceId?: number;
    /**
     * A supplied gross of exactly 0 is the document's value (a 0.00 invoice), compared like any other
     * (create_purchase_invoice / confirm_purchase_invoice). Unset: 0 counts as no comparison value.
     */
    zeroGrossIsValue?: boolean;
  },
): Promise<PurchaseIntakeDuplicateScan> {
  const numbered = normalizeInvoiceNumberForComparison(candidate.invoiceNumber).length > 0;
  if (!numbered) {
    const unavailable: Array<"gross_price" | "invoice_date"> = [];
    if (typeof candidate.grossPrice !== "number" || !Number.isFinite(candidate.grossPrice) || candidate.grossPrice <= 0) unavailable.push("gross_price");
    if (typeof candidate.invoiceDate !== "string" || !isStrictDate(candidate.invoiceDate)) unavailable.push("invoice_date");
    // Item predictors cannot replace supplied document comparison values.
    // An unavailable comparison is a hold, never a successful empty scan.
    if (unavailable.length) return { kind: "amount_date", invoiceIds: [], comparisonUnavailable: unavailable };
  }
  api.purchaseInvoices.invalidateListCache();
  const rows = (await api.purchaseInvoices.listAll())
    .filter(row => candidate.excludeInvoiceId === undefined || row.id !== candidate.excludeInvoiceId);
  // An absent number has no exact-number match. Keep the existing amount/date
  // window and currency, rather than inventing a number or comparing FX sums.
  const currency = (candidate.currency ?? "EUR").trim().toUpperCase();
  const sameCurrency = rows.filter(row => (row.cl_currencies_id ?? "EUR").trim().toUpperCase() === currency);
  const eligible = numbered ? rows : sameCurrency;
  const result = detectDuplicatePurchaseInvoice(eligible, {
    clients_id: candidate.supplierClientId,
    ...(numbered ? { invoice_number: candidate.invoiceNumber } : {
      ...(Number.isFinite(candidate.grossPrice) ? { gross_price: candidate.grossPrice } : {}),
      ...(candidate.invoiceDate ? { invoice_date: candidate.invoiceDate } : {}),
    }),
  });
  const matches = result[numbered ? "candidate_invoice_number_matches" : "candidate_same_amount_date_matches"] as { items: Array<{ id?: number }> };
  const invoiceIds = matches.items.flatMap(row => row.id === undefined ? [] : [row.id]);
  const einvoiceIds = einvoiceSupplierInvoiceIds(rows, candidate.supplierClientId);
  const einvoice = einvoiceIds.length ? { einvoiceInvoiceIds: einvoiceIds } : {};
  // Even when a supplier reuses a number, a separate same-amount match
  // under another or missing number may be the actual duplicate.
  // The gross is the supplied one, else the one the totals
  // rules derive from the items (createAndSetTotals writes that); a signed
  // credit-note gross is compared as signed. AUTO- placeholders never match.
  if (numbered && !candidate.invoiceNumber.trim().toUpperCase().startsWith("AUTO-")) {
    const gross = candidate.grossPrice ?? candidate.derivedGrossPrice;
    const unavailable: Array<"gross_price" | "invoice_date"> = [];
    const zeroCompares = candidate.zeroGrossIsValue === true && candidate.grossPrice === 0;
    if (typeof gross !== "number" || !Number.isFinite(gross) || (gross === 0 && !zeroCompares)) unavailable.push("gross_price");
    if (typeof candidate.invoiceDate !== "string" || !isStrictDate(candidate.invoiceDate)) unavailable.push("invoice_date");
    if (unavailable.length) return { kind: "amount_date_other_number", invoiceIds, comparisonUnavailable: unavailable, ...einvoice };
    const other = otherNumberAmountDateMatches(sameCurrency, candidate.supplierClientId, candidate.invoiceNumber, gross!, candidate.invoiceDate!);
    if (other.length > 0) {
      const blankIds = other.filter(row => !normalizeInvoiceNumberForComparison(row.number)).map(row => row.id!);
      return {
        kind: invoiceIds.length ? "mixed" : blankIds.length ? "amount_date" : "amount_date_other_number",
        // Also on a mixed result, so an id-by-id acknowledgement never clears a blank-number match.
        ...(blankIds.length ? { existingBlankNumberIds: blankIds } : {}),
        invoiceIds: [...invoiceIds, ...other.map(row => row.id!)],
        ...einvoice,
      };
    }
  }
  return { kind: numbered ? "number" : "amount_date", invoiceIds, ...einvoice };
}
