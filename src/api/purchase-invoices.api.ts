import { currentToolProfile, isToolVisibleForProfile } from "../tool-profile.js";
import { createHash } from "node:crypto";
import type { HttpClient } from "../http-client.js";
import type { Account, PurchaseInvoice, PurchaseInvoiceItem, CreatePurchaseInvoiceData, ApiResponse } from "../types/api.js";
import type { CreatePurchaseInvoiceRequest, UpdatePurchaseInvoiceRequest } from "../types/mutations.js";
import { BaseResource } from "./base-resource.js";
import { draftFingerprint } from "../purchase-invoice-draft-fingerprint.js";
import { chargedVatAgrees, foldedPurchaseGross, numericPurchaseDraft, purchaseItemNet, samePurchaseCents as sameCents, verifiedPurchaseNets } from "../purchase-invoice-readback-numbers.js";
import { roundMoney, parseVatRateDropdown } from "../money.js";
import { classifyMutationFailure, MutationIndeterminateError } from "../mutation-outcome.js";
import {
  applyPurchaseItemStructuralDefaults,
  classifyNonVatInvoiceForm,
  hasVatAccountFields,
  normalizeVatRate,
  nonVatRegisterRefusal,
  reverseChargeRegisterRefusal,
  proveNonDeductibleInvoice,
} from "../tools/purchase-vat-defaults.js";

export type CreatedDraftCleanup = "not_attempted" | "deleted" | "invalidated" | "failed" | "unknown";

export function draftCleanupStatus(error: unknown): "failed" | "unknown" {
  return error instanceof PurchaseInvoiceDraftVerificationError || classifyMutationFailure(error) === "definitive" ? "failed" : "unknown";
}

export function draftDeletionFailure(id: number, error: unknown): string {
  const reason = error instanceof Error ? error.message : String(error);
  if (error instanceof PurchaseInvoiceDraftVerificationError) {
    return `Automatic deletion stopped because invoice ${id} could not be verified as the unchanged PROJECT draft. Check its current status and attachments before any action.`;
  }
  if (classifyMutationFailure(error) === "indeterminate") {
    return `Automatic deletion outcome is unknown: ${reason}. Check invoice ${id} with a fresh read before any retry. Do not repeat deletion or creation automatically.`;
  }
  const remove = isToolVisibleForProfile("delete_purchase_invoice", currentToolProfile())
    ? `use delete_purchase_invoice (id ${id})`
    : "remove it in e-arveldaja or switch to the standard profile for deletion";
  return `Automatic deletion was refused: ${reason}. Check invoice ${id} with a fresh read before any retry. Only if it remains an unconfirmed draft and the owner approves, ${remove}.`;
}

export class InvoiceCreationError extends Error {
  readonly cleanup: CreatedDraftCleanup;
  readonly cleanupError?: unknown;
  /** Reconcile an uncertain deletion before proposing another mutation. */
  readonly next_actions?: Array<{ tool: string; args: Record<string, unknown>; why: string }>;
  constructor(message: string, public readonly invoiceId: number, options?: ErrorOptions & { cleanup?: CreatedDraftCleanup; cleanupError?: unknown }) {
    super(message, options);
    this.name = "InvoiceCreationError";
    this.cleanup = options?.cleanup ?? "unknown";
    this.cleanupError = options?.cleanupError;
    if (this.cleanup === "unknown" || this.cleanup === "failed" || this.cleanup === "not_attempted") {
      const granular = isToolVisibleForProfile("get_purchase_invoice", currentToolProfile());
      this.next_actions = [{
        tool: granular ? "get_purchase_invoice" : "inspect_accounting_record",
        args: granular ? { id: invoiceId } : { entity: "purchase_invoices", id: invoiceId },
        why: `Check invoice ${invoiceId} with a fresh read before any retry. Verify its status and attachments with the owner before proposing any changes.`,
      }];
    }
  }
}

export interface PurchaseInvoiceTotalsCorrectionPreview {
  invoice_id: number;
  is_vat_registered: boolean;
  current_vat_price: number | null;
  current_gross_price: number | null;
  proposed_vat_price: number;
  proposed_gross_price: number;
  correction_required: boolean;
  approval_digest: string;
}

export class PurchaseInvoiceDraftVerificationError extends Error {
  constructor(public readonly code: "draft_changed" | "draft_readback_unavailable", options?: ErrorOptions, public readonly totalsUpdated = false) {
    super(code === "draft_changed" ? "The purchase invoice differs from the reviewed PROJECT draft." : "The reviewed purchase invoice could not be read fresh.", options);
    this.name = "PurchaseInvoiceDraftVerificationError";
  }
}

interface ConfirmPurchaseInvoiceOptions {
  expectedDraftFingerprint?: string;
  recalculateTotals?: boolean;
  approvedCorrection?: PurchaseInvoiceTotalsCorrectionPreview;
  /** Fresh chart for the non-VAT register proof (GitHub #63); a non-VAT draft with a VAT-account item is held without it. */
  accounts?: readonly Account[];
}

export type PurchaseInvoiceTotalsCorrectionCode =
  | "correction_invoice_not_project"
  | "correction_currency_not_supported"
  | "correction_reverse_charge_not_supported"
  | "correction_items_missing"
  | "correction_preview_required"
  | "correction_preview_mismatch"
  | "correction_nonvat_form_unproven"
  | "purchase_totals_mismatch"
  | "reverse_charge_register_refused";

const TOTALS_CORRECTION_ERRORS: Record<PurchaseInvoiceTotalsCorrectionCode, {
  message: string;
  nextAction: string;
}> = {
  correction_invoice_not_project: {
    message: "Purchase invoice totals correction requires a PROJECT draft.",
    nextAction: "Fetch the invoice; if it is confirmed, invalidate it explicitly, then request and approve a new correction preview.",
  },
  correction_currency_not_supported: {
    message: "Automatic purchase invoice totals correction supports EUR invoices only.",
    nextAction: "Review the currency and base totals manually; do not use automatic totals correction.",
  },
  correction_reverse_charge_not_supported: {
    message: "Automatic totals correction is disabled for reverse-charge purchase invoices.",
    nextAction: "Review and preserve the reverse-charge totals manually, then confirm without recalculation only after approval.",
  },
  correction_items_missing: {
    message: "Purchase invoice totals correction requires at least one item.",
    nextAction: "Add or repair the invoice items, then request and approve a new correction preview.",
  },
  correction_preview_required: {
    message: "An exact approved purchase invoice totals correction preview is required.",
    nextAction: "Call preview_purchase_invoice_totals_correction, obtain approval, and resubmit that preview unchanged.",
  },
  correction_preview_mismatch: {
    message: "The approved purchase invoice totals correction preview no longer matches fresh invoice state.",
    nextAction: "Call preview_purchase_invoice_totals_correction again and obtain approval for the new snapshot.",
  },
  reverse_charge_register_refused: {
    message: "Purchase invoice is not registered: its reverse charge (reversed_vat_id) does not fit the company VAT status or the invoice VAT (a reverse-charge row under a charged invoice VAT, or reverse charge on a company that is not fully VAT-registered).",
    nextAction: "Fix the rows in e-arveldaja (remove the reverse charge, or set the invoice VAT to the VAT of the ordinary rows), or delete the draft and recreate it; then confirm again.",
  },
  correction_nonvat_form_unproven: {
    message: "Non-VAT purchase invoice carries a VAT account that is not a proven non-deductible form (VAT on the cost account, cent-exact, EUR); it is not registered.",
    nextAction: "Fix the rows and totals in e-arveldaja (VAT account = the item's cost account, article 11, one rate, invoice VAT = item VAT sum), or delete the draft and recreate it.",
  },
  purchase_totals_mismatch: {
    message: "The purchase invoice's line prices, net total or charged VAT could not be verified.",
    nextAction: "Check each row's quantity, unit price, net amount, gross and VAT against the source, then review the invoice totals before confirming.",
  },
};

export class PurchaseInvoiceTotalsCorrectionError extends Error {
  readonly nextAction: string;

  constructor(public readonly code: PurchaseInvoiceTotalsCorrectionCode) {
    const contract = TOTALS_CORRECTION_ERRORS[code];
    super(contract.message);
    this.name = "PurchaseInvoiceTotalsCorrectionError";
    this.nextAction = contract.nextAction;
  }
}

function normalizeCorrectionSnapshot(value: unknown): unknown {
  if (value === undefined) return null;
  if (Array.isArray(value)) return value.map(normalizeCorrectionSnapshot);
  if (value !== null && typeof value === "object") {
    const normalized: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      normalized[key] = normalizeCorrectionSnapshot((value as Record<string, unknown>)[key]);
    }
    return normalized;
  }
  return value;
}

function canonicalCorrectionJson(value: unknown): string {
  return JSON.stringify(normalizeCorrectionSnapshot(value));
}

const CORRECTION_PREVIEW_KEYS = [
  "invoice_id",
  "is_vat_registered",
  "current_vat_price",
  "current_gross_price",
  "proposed_vat_price",
  "proposed_gross_price",
  "correction_required",
  "approval_digest",
] as const;

function isFiniteNullableNumber(value: unknown): boolean {
  return value === null || (typeof value === "number" && Number.isFinite(value));
}

function isCorrectionPreview(value: unknown): value is PurchaseInvoiceTotalsCorrectionPreview {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  if (keys.length !== CORRECTION_PREVIEW_KEYS.length ||
      keys.some((key, index) => key !== [...CORRECTION_PREVIEW_KEYS].sort()[index])) return false;
  return Number.isInteger(record.invoice_id) && (record.invoice_id as number) > 0 &&
    typeof record.is_vat_registered === "boolean" &&
    isFiniteNullableNumber(record.current_vat_price) &&
    isFiniteNullableNumber(record.current_gross_price) &&
    typeof record.proposed_vat_price === "number" && Number.isFinite(record.proposed_vat_price) &&
    typeof record.proposed_gross_price === "number" && Number.isFinite(record.proposed_gross_price) &&
    typeof record.correction_required === "boolean" &&
    typeof record.approval_digest === "string" && /^[0-9a-f]{64}$/.test(record.approval_digest);
}

/**
 * For non-VAT companies: set project_no_vat_gross_price on items
 * so the API computes item-level vat_amount for informational tracking.
 * Without this field, item vat_amount stays 0 and gross_price = net_price.
 * The non-deductible form (GitHub #63) is left unchanged: its VAT is real.
 */
export function normalizeItemsForNonVat(
  items: PurchaseInvoiceItem[],
  isVatRegistered: boolean,
  grossPrice?: number,
  nonDeductible = false,
) : PurchaseInvoiceItem[] {
  if (!items || isVatRegistered || nonDeductible) return items;

  // Multi-item invoice with a known invoice gross: distribute that gross across
  // the items pro rata to their net, cent-exact with the remainder on the last
  // item. Non-VAT defaults force vat_rate_dropdown "-", so a per-item rate
  // cannot be derived and the gross would otherwise collapse to net.
  if (items.length > 1 && grossPrice !== undefined && items.every(item => item.project_no_vat_gross_price == null)) {
    const nets = items.map(purchaseItemNet);
    if (nets.every((net): net is number => net !== undefined)) {
      const netCents = nets.map(net => Math.round(roundMoney(net) * 100));
      const totalNetCents = netCents.reduce((sum, cents) => sum + cents, 0);
      if (totalNetCents !== 0) {
        const grossCents = Math.round(roundMoney(grossPrice) * 100);
        let allocated = 0;
        return items.map((item, idx) => {
          const share = idx === items.length - 1
            ? grossCents - allocated
            : Math.round(grossCents * netCents[idx]! / totalNetCents);
          allocated += share;
          return { ...item, project_no_vat_gross_price: share / 100 };
        });
      }
    }
  }

  return items.map(item => {
    // Preserve caller-provided value
    if (item.project_no_vat_gross_price != null) return item;

    const net = purchaseItemNet(item);

    const rate = item.vat_rate_dropdown !== undefined
      ? parseVatRateDropdown(item.vat_rate_dropdown)
      : undefined;

    // Single-item invoice: use explicit gross_price if available
    const derivedGross =
      items.length === 1 && grossPrice !== undefined ? grossPrice :
      net !== undefined && rate !== undefined ? roundMoney(net * (1 + rate / 100)) :
      undefined;

    if (derivedGross === undefined) return item; // best-effort: skip if not derivable

    return { ...item, project_no_vat_gross_price: derivedGross };
  });
}

/** Net and VAT of one invoice item, predicted before create or read back after it. */
export interface PurchaseItemAmounts {
  net: number;
  vat: number;
}

export type PurchaseInvoiceTotalsResolution =
  | {
      ok: true;
      vat: number;
      gross: number;
      /** New project_no_vat_gross_price of the last item, absorbing a per-line VAT rounding residue. */
      lastItemGross?: number;
      /** EUR base trio, foreign-currency invoices only. */
      base?: { net: number; vat: number; gross: number };
    }
  | {
      ok: false;
      code: "currency_rate_required" | "purchase_totals_mismatch" | "purchase_base_sign_mismatch" | "nonvat_form_unproven" | "purchase_items_all_zero_price";
      message: string;
    };

/** Partial draft edits must reconcile against the remaining stored amounts. */
export function purchaseBaseTotalsAgree(net: unknown, vat: unknown, gross: unknown): boolean {
  const cents = (value: unknown) => typeof value === "number" && Number.isFinite(value)
    ? Math.round(roundMoney(value) * 100) : NaN;
  const n = cents(net), v = cents(vat), g = cents(gross);
  return [n, v, g].every(Number.isSafeInteger) && n + v === g;
}

export function purchaseBaseAmountAgrees(currency: string | undefined, base: number | undefined, nominal: number | undefined): boolean {
  if (base == null) return true;
  if (nominal == null || !Number.isFinite(nominal) || !Number.isFinite(base)) return false;
  return (currency ?? "EUR").toUpperCase() === "EUR" ? sameCents(base, nominal) : base * nominal >= 0;
}

/** EUR base fields mirror the document fields individually. Folded VAT
 * appears only in gross, so its net and VAT need not sum to the gross. */
function baseMatchesDocument(
  data: Pick<PurchaseInvoice, "cl_currencies_id" | "base_net_price" | "base_vat_price" | "base_gross_price">,
  net: number, vat: number, gross: number,
): boolean {
  const euro = (data.cl_currencies_id ?? "EUR").toUpperCase() === "EUR";
  const { base_net_price: n, base_vat_price: v, base_gross_price: g } = data;
  const matches = (base: number | undefined, nominal: number) => purchaseBaseAmountAgrees(data.cl_currencies_id, base, nominal);
  return matches(n, net) && matches(v, vat) && matches(g, gross) &&
    (euro || n == null || v == null || g == null || purchaseBaseTotalsAgree(n, v, g));
}

/** Common proof for reviewed drafts in CRUD and both document flows.
 * The separate chart-dependent non-deductible proof still applies. */
export function purchaseDraftTotalsAgree(draft: PurchaseInvoice, isVatRegistered: boolean): boolean {
  const numeric = numericPurchaseDraft(draft);
  const rows = numeric.items ?? [];
  const prices = verifiedPurchaseNets(rows, numeric.net_price, { allowDerivedUnit: true });
  if (!prices || (numeric.gross_price != null && !Number.isFinite(numeric.gross_price)) ||
      (numeric.vat_price != null && !Number.isFinite(numeric.vat_price))) return false;
  const net = prices.total;
  if (rows.some((row, i) => !purchaseBaseAmountAgrees(numeric.cl_currencies_id, row.base_total_net_price, prices.nets[i]))) return false;
  if (isVatRegistered || rows.some(hasVatAccountFields)) {
    const charged = roundMoney(rows.reduce((sum, item) =>
      sum + (item.reversed_vat_id == null && Number.isFinite(item.vat_amount) ? roundMoney(item.vat_amount!) : 0), 0));
    const vat = numeric.vat_price ?? (numeric.gross_price == null ? charged : roundMoney(numeric.gross_price - net));
    const gross = numeric.gross_price ?? roundMoney(net + vat);
    return chargedVatAgrees(rows, vat) && purchaseBaseTotalsAgree(net, vat, gross) &&
      baseMatchesDocument(numeric, net, vat, gross);
  }
  if (numeric.vat_price != null && !sameCents(numeric.vat_price, 0)) return false;
  const folded = foldedPurchaseGross(rows);
  if (folded == null) return false;
  const gross = numeric.gross_price ?? folded;
  return baseMatchesDocument(numeric, net, 0, gross) && (sameCents(gross, folded) ||
    (!rows.some(row => row.project_no_vat_gross_price != null) && chargedVatAgrees(rows, roundMoney(gross - net))));
}

/**
 * The invoice-level totals rules of createAndSetTotals, as a pure function.
 * Runs before create on predicted item amounts and after the read-back on the
 * API's item amounts, so both stages refuse with the same rules.
 *
 * `items` are the items the PATCH would send (their count sets the rounding
 * tolerance, a `reversed_vat_id` exempts the residue check, and the last one
 * absorbs the residue); `itemAmounts` are the item net/VAT figures, indexed
 * like the API items.
 */
export function resolvePurchaseInvoiceTotals(input: {
  data: CreatePurchaseInvoiceData;
  vatPrice?: number;
  grossPrice?: number;
  isVatRegistered: boolean;
  items: readonly PurchaseInvoiceItem[] | undefined;
  itemAmounts: readonly PurchaseItemAmounts[] | undefined;
  /** A non-VAT invoice in the proven non-deductible form: its VAT is the invoice VAT, as for VAT-registered. */
  nonDeductible?: boolean;
}): PurchaseInvoiceTotalsResolution {
  const { data, vatPrice, grossPrice, items, itemAmounts } = input;
  const prices = items?.length ? verifiedPurchaseNets(items, undefined) : undefined;
  if (items?.length && !prices) {
    return { ok: false, code: "purchase_totals_mismatch", message: "Purchase invoice totals mismatch: missing line net or quantity × unit_net_price differs from total_net_price. Check the line prices." };
  }
  const isVatRegistered = input.isVatRegistered || input.nonDeductible === true;
  const currency = (data.cl_currencies_id ?? "EUR").toUpperCase();
  if (prices && items?.some((row, i) => !purchaseBaseAmountAgrees(currency, row.base_total_net_price, prices.nets[i]))) {
    return { ok: false, code: "purchase_totals_mismatch", message: "Check each line's base_total_net_price against its net amount and currency." };
  }
  const isForeignCurrency = currency !== "EUR";
  if (isForeignCurrency && (data.currency_rate === undefined || data.currency_rate === null || !Number.isFinite(data.currency_rate) || data.currency_rate <= 0)) {
    return {
      ok: false,
      code: "currency_rate_required",
      message: `currency_rate is required when cl_currencies_id="${currency}". ` +
        `Pass the ${currency}-per-1-EUR rate (for Wise card payments use Target amount / Source amount from the Wise CSV).`,
    };
  }

  const itemVat = itemAmounts ? roundMoney(itemAmounts.reduce((s, i) => s + i.vat, 0)) : 0;
  const itemNet = itemAmounts ? roundMoney(itemAmounts.reduce((s, i) => s + i.net, 0)) : 0;

  // A reverse-charge item's VAT is self-assessed, never part of the invoice
  // VAT: the invoice VAT of the items is the VAT of the other (charged) items.
  const isReversed = (item: PurchaseInvoiceItem) => item.reversed_vat_id !== undefined && item.reversed_vat_id !== null;
  const hasItems = items !== undefined && items.length > 0 && itemAmounts !== undefined;
  const chargedItemVat = hasItems && items.some(isReversed)
    ? roundMoney(itemAmounts.reduce((sum, amounts, index) => sum + (items[index] && isReversed(items[index]) ? 0 : amounts.vat), 0))
    : itemVat;

  // Invoice-level VAT: explicit value wins for VAT-registered companies.
  // Non-VAT companies must keep invoice-level vat_price at 0 even if item VAT is tracked.
  const vat = isVatRegistered
    ? (vatPrice !== undefined ? vatPrice : chargedItemVat)
    : 0;

  // Invoice-level gross: VAT-registered (and non-deductible) = item net + invoice
  // VAT; folded = the sum of the items' gross (net + folded VAT). An explicit
  // gross must equal it to the cent.
  // Compared in whole cents: each amount is rounded half-up (sign-symmetric,
  // roundMoney) to cents before summing, so 1.005 counts as 1.01.
  const cents = (value: number) => Math.round(roundMoney(value) * 100);
  const foldedItemGross = !isVatRegistered && hasItems
    ? foldedPurchaseGross(items.map((item, index) => ({ ...item, vat_amount: itemAmounts[index]!.vat })))
    : roundMoney(itemNet + itemVat);
  if (foldedItemGross == null) {
    return { ok: false, code: "purchase_totals_mismatch", message: "Purchase invoice totals mismatch: check the folded gross against the net and VAT on each line." };
  }
  const expectedGross = isVatRegistered ? (cents(itemNet) + cents(vat)) / 100 : foldedItemGross;
  const gross = grossPrice !== undefined ? grossPrice : expectedGross;
  if (hasItems && grossPrice !== undefined && cents(grossPrice) !== cents(expectedGross)) {
    return {
      ok: false,
      code: "purchase_totals_mismatch",
      message: `Purchase invoice totals mismatch: explicit gross_price ${grossPrice} differs from ` +
        (isVatRegistered ? `the item net ${itemNet} + invoice VAT ${vat} = ${expectedGross}` : `the items' gross ${expectedGross}`) +
        ". Fix the item net amounts / VAT rates or the invoice totals.",
    };
  }

  // When explicit VAT differs from item-computed VAT (rounding), adjust
  // project_no_vat_gross_price on the last item so the API computes matching totals.
  let lastItemGross: number | undefined;
  if (items && items.length > 0 && vatPrice !== undefined && isVatRegistered) {
    // Only a per-line rounding residue (≤ 1 cent per ordinary item) may be absorbed.
    // A larger gap means the explicit totals disagree with the items; a
    // reverse-charge item under a charged invoice VAT is refused.
    const chargedVatDiff = (cents(vatPrice) - cents(chargedItemVat)) / 100;
    const ordinaryRows = items.filter(item => !isReversed(item)).length;
    if (Math.abs(chargedVatDiff) > ordinaryRows / 100) {
      return {
        ok: false,
        code: "purchase_totals_mismatch",
        message: `Purchase invoice totals mismatch: explicit vat_price ${vatPrice} differs from the item-computed VAT ${chargedItemVat} ` +
          `by ${chargedVatDiff}, more than the ${ordinaryRows / 100} rounding tolerance for ${ordinaryRows} ordinary item(s)` +
          `${chargedItemVat !== itemVat ? " (reverse-charge items carry no invoice VAT)" : ""}. ` +
          "Fix the item net amounts / VAT rates or the invoice totals.",
      };
    }
  }
  // The residue is the gap to the CHARGED rows' VAT: a reverse-charge row's
  // self-assessed VAT is never part of it, and never absorbs it.
  const vatDiff = vatPrice !== undefined ? (cents(vatPrice) - cents(chargedItemVat)) / 100 : 0;
  if (items && items.length > 0 && vatPrice !== undefined && isVatRegistered && vatDiff !== 0) {
    const lastItem = items[items.length - 1]!;
    if (isReversed(lastItem)) {
      return {
        ok: false,
        code: "purchase_totals_mismatch",
        message: `Purchase invoice totals mismatch: the invoice VAT ${vatPrice} differs from the ordinary rows' VAT ${chargedItemVat} by ${vatDiff}, ` +
          "and the last row is reverse charge, which cannot absorb a rounding residue. Put an ordinary row last or fix the totals.",
      };
    }
    const last = itemAmounts?.[items.length - 1];
    if (!last) return { ok: false, code: "purchase_totals_mismatch", message: "Purchase invoice totals mismatch: missing last row amounts." };
    // The request may supply only a unit price. Use the same extended net
    // that contributed to the header, including for credit notes.
    lastItemGross = (cents(last.net) + cents(last.vat) + cents(vatDiff)) / 100;
  }
  if (isVatRegistered && hasItems) {
    const rows = items.map((item, index) => {
      const { net, vat } = itemAmounts[index]!;
      return index === items.length - 1 && lastItemGross !== undefined
        ? { ...item, total_net_price: net, project_no_vat_gross_price: lastItemGross, vat_amount: roundMoney(lastItemGross - net) }
        : { ...item, total_net_price: net, vat_amount: vat };
    });
    if (!chargedVatAgrees(rows, vat)) {
      return { ok: false, code: "purchase_totals_mismatch", message: "Purchase invoice totals mismatch: check each item's net, VAT and gross against the invoice." };
    }
  }

  if (!isForeignCurrency) {
    if (!baseMatchesDocument(data, itemNet, vat, gross)) {
      return { ok: false, code: "purchase_totals_mismatch", message: "Purchase invoice EUR base amounts must match the corresponding invoice amounts to the cent." };
    }
    return { ok: true, vat, gross, ...(lastItemGross !== undefined ? { lastItemGross } : {}) };
  }

  const rate = data.currency_rate!;
  const net = roundMoney(itemNet);
  // currency_rate is FOREIGN units per 1 EUR, so EUR = foreign / rate.
  const baseGross = data.base_gross_price ?? roundMoney(gross / rate);
  // With an explicit EUR gross (actual settlement), split it in the
  // invoice's own net/gross proportion rather than re-deriving net from
  // the nominal rate — otherwise a 0-VAT invoice gets a phantom base VAT.
  const baseNet = data.base_net_price ?? (
    data.base_gross_price !== undefined && gross !== 0
      ? roundMoney(net * baseGross / gross)
      : roundMoney(net / rate)
  );
  // Derive base_vat as the residual of base_gross − base_net so the trio
  // reconciles exactly (base_net + base_vat === base_gross). Rounding net,
  // vat, and gross independently against the rate can leave them off by a
  // cent, which fails API sum validation or re-trips currency rounding.
  const baseVat = data.base_vat_price ?? roundMoney(baseGross - baseNet);

  // The EUR base of an amount cannot have the opposite sign of the amount.
  // Only opposite NONZERO signs are refused: a non-VAT invoice posts VAT 0
  // while its informational base VAT may be positive.
  const oppositeSigns = (a: number, b: number) => a !== 0 && b !== 0 && Math.sign(a) !== Math.sign(b);
  const mismatched = [
    oppositeSigns(baseNet, net) ? `base_net_price ${baseNet} vs net ${net}` : undefined,
    oppositeSigns(baseVat, vat) ? `base_vat_price ${baseVat} vs vat_price ${vat}` : undefined,
    oppositeSigns(baseGross, gross) ? `base_gross_price ${baseGross} vs gross_price ${gross}` : undefined,
  ].filter((entry): entry is string => entry !== undefined);
  if (mismatched.length > 0) {
    return {
      ok: false,
      code: "purchase_base_sign_mismatch",
      message: `Purchase invoice base (EUR) amounts have the opposite sign of the document-currency amounts: ${mismatched.join(", ")}. ` +
        "Fix the base_* amounts or the invoice totals.",
    };
  }

  if (!purchaseBaseTotalsAgree(baseNet, baseVat, baseGross)) {
    return {
      ok: false,
      code: "purchase_totals_mismatch",
      message: "Purchase invoice EUR base net and VAT must add up to the EUR base gross to the cent.",
    };
  }

  return {
    ok: true,
    vat,
    gross,
    ...(lastItemGross !== undefined ? { lastItemGross } : {}),
    base: { net: baseNet, vat: baseVat, gross: baseGross },
  };
}

/**
 * Item net/VAT the API is expected to compute on create: net from
 * total_net_price (else unit price × quantity), VAT from
 * project_no_vat_gross_price when set, else net × the dropdown rate.
 */
export function predictPurchaseItemAmounts(items: readonly PurchaseInvoiceItem[]): PurchaseItemAmounts[] {
  return items.map(item => {
    const net = purchaseItemNet(item) ?? 0;
    const vat = item.project_no_vat_gross_price != null
      ? roundMoney(item.project_no_vat_gross_price - net)
      : roundMoney(net * parseVatRateDropdown(item.vat_rate_dropdown) / 100);
    return { net, vat };
  });
}

/**
 * RIK refuses a purchase invoice whose items all have price 0 (live-verified
 * 2026-12-06: 409 "At least one item must have nonzero price"); +0.50 / −0.50
 * rows with gross 0 are accepted. Refused before any write instead.
 */
export function purchaseItemsAllZeroPriceRefusal(
  items: readonly PurchaseInvoiceItem[] | undefined,
): Extract<PurchaseInvoiceTotalsResolution, { ok: false }> | undefined {
  if (!items || items.length === 0) return undefined;
  const amounts = predictPurchaseItemAmounts(items);
  const allZero = items.every((item, index) =>
    sameCents(amounts[index]!.net, 0) && sameCents(item.project_no_vat_gross_price ?? 0, 0));
  if (!allZero) return undefined;
  return {
    ok: false,
    code: "purchase_items_all_zero_price",
    message: "RIK requires at least one purchase invoice item with a nonzero price; every item here has price 0. Nothing was created.",
  };
}

/**
 * Pre-write check of createAndSetTotals' totals rules on predicted item
 * amounts. Call it before any mutation (supplier creation, upload, create) so
 * totals the API would refuse after create cause zero writes.
 */
export function previewPurchaseInvoiceTotals(
  data: CreatePurchaseInvoiceData,
  vatPrice: number | undefined,
  grossPrice: number | undefined,
  isVatRegistered: boolean,
  accounts?: readonly Account[],
): PurchaseInvoiceTotalsResolution {
  if (!isVatRegistered && data.items?.some(hasVatAccountFields)) {
    const nonDeductible = previewNonDeductibleTotals(data, vatPrice, grossPrice, accounts);
    return nonDeductible.ok ? purchaseItemsAllZeroPriceRefusal(data.items) ?? nonDeductible : nonDeductible;
  }
  const normalizedItems = normalizeItemsForNonVat(data.items, isVatRegistered, grossPrice);
  const totals = resolvePurchaseInvoiceTotals({
    data,
    vatPrice,
    grossPrice,
    isVatRegistered,
    items: normalizedItems,
    itemAmounts: normalizedItems ? predictPurchaseItemAmounts(normalizedItems) : undefined,
  });
  // After the totals rules, so a totals mismatch keeps its more specific code.
  return totals.ok ? purchaseItemsAllZeroPriceRefusal(data.items) ?? totals : totals;
}

type TotalsFailure = Extract<PurchaseInvoiceTotalsResolution, { ok: false }>;
type TotalsSuccess = Extract<PurchaseInvoiceTotalsResolution, { ok: true }>;

/**
 * P1 (GitHub #63): a non-VAT invoice whose items carry a VAT account must be
 * the proven non-deductible form before anything is written. Returns the
 * totals and the intended rows after the last-row residue (the immutable
 * baseline createAndSetTotals writes and compares against).
 */
function resolveNonDeductibleIntended(
  data: CreatePurchaseInvoiceData,
  vatPrice: number | undefined,
  grossPrice: number | undefined,
  accounts: readonly Account[] | undefined,
): { ok: true; totals: TotalsSuccess; rows: PurchaseInvoiceItem[] } | { ok: false; totals: TotalsFailure } {
  const items = data.items;
  if (classifyNonVatInvoiceForm(items, accounts) !== "non_deductible") {
    return {
      ok: false,
      totals: {
        ok: false,
        code: "nonvat_form_unproven",
        message: "Non-VAT purchase invoice items carry a VAT account but are not the proven non-deductible form " +
          "(VAT account and dimension = the item's cost account and dimension, a non-VAT chart account, article 11, one rate). Nothing was created.",
      },
    };
  }
  const totals = resolvePurchaseInvoiceTotals({
    data, vatPrice, grossPrice, isVatRegistered: false, nonDeductible: true, items, itemAmounts: predictPurchaseItemAmounts(items),
  });
  if (!totals.ok) return { ok: false, totals };
  const last = items[items.length - 1]!;
  const suppliedOverride = last.project_no_vat_gross_price ?? null;
  // The residue is never placed on a caller-supplied override (it would rewrite it).
  if (totals.lastItemGross !== undefined && suppliedOverride !== null &&
      !sameCents(totals.lastItemGross, suppliedOverride)) {
    return {
      ok: false,
      totals: {
        ok: false,
        code: "purchase_totals_mismatch",
        message: `Purchase invoice totals mismatch: the invoice VAT differs from the item VAT and the last item's supplied project_no_vat_gross_price ${suppliedOverride} ` +
          "would have to change; it is never rewritten. Fix the item amounts or the invoice totals.",
      },
    };
  }
  const rows = totals.lastItemGross !== undefined
    ? [...items.slice(0, -1), { ...last, project_no_vat_gross_price: totals.lastItemGross }]
    : [...items];
  const net = roundMoney(predictPurchaseItemAmounts(rows).reduce((sum, entry) => sum + entry.net, 0));
  const proof = proveNonDeductibleInvoice(rows, {
    net_price: net,
    vat_price: totals.vat,
    gross_price: totals.gross,
    cl_currencies_id: data.cl_currencies_id,
    currency_rate: data.currency_rate,
    base_net_price: data.base_net_price,
    base_vat_price: data.base_vat_price,
    base_gross_price: data.base_gross_price,
  }, accounts, { intended: true });
  if (!proof.ok) {
    return {
      ok: false,
      totals: { ok: false, code: "purchase_totals_mismatch", message: `Purchase invoice totals mismatch (non-deductible VAT form): ${proof.reason}. Nothing was created.` },
    };
  }
  return { ok: true, totals, rows };
}

function previewNonDeductibleTotals(
  data: CreatePurchaseInvoiceData,
  vatPrice: number | undefined,
  grossPrice: number | undefined,
  accounts: readonly Account[] | undefined,
): PurchaseInvoiceTotalsResolution {
  return resolveNonDeductibleIntended(data, vatPrice, grossPrice, accounts).totals;
}

/**
 * P2/P3 (GitHub #63): read-back rows that differ from the immutable intended
 * baseline: count, accounts, dimensions, article, rate, reversed_vat_id and net;
 * after the PATCH (`afterPatch`), also the expected item VAT and, when
 * present, the gross override.
 */
function nonDeductibleBaselineMismatches(
  readBack: readonly PurchaseInvoiceItem[] | undefined,
  baseline: readonly PurchaseInvoiceItem[],
  afterPatch: boolean,
): string[] {
  const rows = readBack ?? [];
  if (rows.length !== baseline.length) return [`items (${rows.length} read back, ${baseline.length} intended)`];
  const amounts = predictPurchaseItemAmounts(baseline);
  const mismatches: string[] = [];
  baseline.forEach((expected, index) => {
    const actual = rows[index]!;
    const same = (field: keyof PurchaseInvoiceItem) => (expected[field] ?? null) === (actual[field] ?? null);
    for (const field of ["purchase_accounts_id", "purchase_accounts_dimensions_id", "vat_accounts_id", "vat_accounts_dimensions_id",
      "cl_vat_articles_id", "reversed_vat_id"] as const) {
      if (!same(field)) mismatches.push(`items[${index}].${field}`);
    }
    if (normalizeVatRate(expected.vat_rate_dropdown) !== normalizeVatRate(actual.vat_rate_dropdown)) mismatches.push(`items[${index}].vat_rate_dropdown`);
    const { net, vat } = amounts[index]!;
    if (!sameCents(actual.total_net_price, net)) mismatches.push(`items[${index}].total_net_price`);
    if (afterPatch) {
      if (!sameCents(actual.vat_amount, vat)) mismatches.push(`items[${index}].vat_amount`);
      const expectedOverride = expected.project_no_vat_gross_price ?? null;
      const actualOverride = actual.project_no_vat_gross_price ?? null;
      if (expectedOverride !== null ? !sameCents(actualOverride, expectedOverride)
        : actualOverride !== null && !sameCents(actualOverride, roundMoney(net + vat))) {
        mismatches.push(`items[${index}].project_no_vat_gross_price`);
      }
    }
  });
  return mismatches;
}

/** The confirmation fingerprint intentionally ignores server-populated ledger
 * links. They must still prevent a totals rewrite or an automatic DELETE. */
function isUnlinkedDraft(invoice: PurchaseInvoice, id: number, attachmentId?: number): boolean {
  return invoice.id === id && invoice.status === "PROJECT" &&
    (invoice.base_document_files_id ?? undefined) === attachmentId &&
    invoice.bank_payment_orders_id == null && !invoice.paid_in_cash &&
    invoice.cash_accounts_id == null && invoice.cash_accounts_dimensions_id == null && !invoice.cash_payment_date &&
    invoice.liability_accounts_dimensions_id == null && invoice.subclients_id == null && !invoice.is_xls_imported &&
    !invoice.payment_type?.trim() &&
    (invoice.payment_status == null || invoice.payment_status === "" || invoice.payment_status === "NOT_PAID" || invoice.payment_status === "UNPAID") &&
    !invoice.journals?.length && !invoice.transactions?.length && !invoice.settlements?.length;
}

/** A read before or after PATCH can already contain someone else's edits.
 * The server can return placeholders before PATCH, never as final totals. */
function verifyCreatedDraft(
  draft: PurchaseInvoice, data: CreatePurchaseInvoiceData, patch: UpdatePurchaseInvoiceRequest, phase: "before" | "after",
  isVatRegistered: boolean,
): void {
  const changed = () => { throw new PurchaseInvoiceDraftVerificationError("draft_changed"); };
  const after = phase === "after";
  const amounts = predictPurchaseItemAmounts(data.items);
  const patchedAmounts = after && patch.items ? predictPurchaseItemAmounts(patch.items) : amounts;
  const net = roundMoney(amounts.reduce((sum, item) => sum + item.net, 0));
  const vat = roundMoney(amounts.reduce((sum, item) => sum + item.vat, 0));
  const matchesTotal = (value: unknown, expected: unknown, ...prePatch: unknown[]) =>
    sameCents(value, expected) || (!after && (value == null || value === 0 || prePatch.some(amount => sameCents(value, amount))));
  const same = (left: unknown, right: unknown) =>
    (typeof left === "string" ? left.trim() || null : left ?? null) ===
    (typeof right === "string" ? right.trim() || null : right ?? null);
  for (const key of ["clients_id", "client_name", "number", "create_date", "journal_date", "term_days", "liability_accounts_id",
    "bank_ref_number", "bank_account_no", "notes", "cl_currencies_id"] as const) {
    if (!same(data[key], draft[key])) changed();
  }
  if ((draft.currency_rate ?? 1) !== (data.currency_rate ?? 1) || (draft.overdue_charge ?? 0) !== (data.overdue_charge ?? 0) ||
      draft.items?.length !== data.items.length ||
      (draft.net_price != null && !sameCents(draft.net_price, net)) ||
      !matchesTotal(draft.vat_price, patch.vat_price, vat) ||
      !matchesTotal(draft.gross_price, patch.gross_price, net + vat) ||
      (draft.base_net_price != null && !matchesTotal(draft.base_net_price, patch.base_net_price ?? net, data.base_net_price)) ||
      (draft.base_vat_price != null && !matchesTotal(draft.base_vat_price, patch.base_vat_price ?? patch.vat_price, data.base_vat_price, vat)) ||
      (draft.base_gross_price != null && !matchesTotal(draft.base_gross_price, patch.base_gross_price ?? patch.gross_price, data.base_gross_price, net + vat))) changed();
  data.items.forEach((item, index) => {
    const row = draft.items![index]!;
    const amount = patchedAmounts[index]!;
    for (const key of ["purchase_accounts_id", "purchase_accounts_dimensions_id", "custom_title", "cl_purchase_articles_id",
      "projects_project_id", "projects_person_id", "projects_location_id", "reversed_vat_id", "products_id"] as const) {
      if (!same(row[key], item[key])) changed();
    }
    // RIK clears VAT metadata when the row has no VAT posting.
    const cleared = (item.vat_rate_dropdown === "-" || item.vat_rate_dropdown === "0") &&
      row.vat_accounts_id == null && row.vat_accounts_dimensions_id == null && row.cl_vat_articles_id == null;
    if (!cleared && (!same(item.vat_accounts_id, row.vat_accounts_id) ||
        !same(item.vat_accounts_dimensions_id, row.vat_accounts_dimensions_id) ||
        !same(item.cl_vat_articles_id, row.cl_vat_articles_id))) changed();
    // RIK may ignore the last-row rounding override and retain net × rate.
    const unabsorbed = after && isVatRegistered && index === data.items.length - 1 &&
      patch.items?.[index]?.project_no_vat_gross_price != null && patch.items[index]?.project_no_vat_gross_price !== item.project_no_vat_gross_price &&
      row.project_no_vat_gross_price == null &&
      sameCents(row.vat_amount, amount.net * parseVatRateDropdown(item.vat_rate_dropdown) / 100);
    // The RIK schema specifies no decimal scale. Preserve every supplied
    // digit and diagnose any rounding without assuming it was server-side.
    if ((row.unit_net_price != null || item.unit_net_price != null) &&
        row.unit_net_price !== (item.unit_net_price ?? roundMoney(amount.net / (item.amount ?? 1)))) {
      const error = new PurchaseInvoiceDraftVerificationError("draft_changed");
      error.message += ` Check unit_net_price on row ${index + 1} against the original invoice before correcting this draft.`;
      throw error;
    }
    if ((row.amount ?? 1) !== (item.amount ?? 1) || !sameCents(row.total_net_price, amount.net) ||
        (row.base_total_net_price != null && !sameCents(row.base_total_net_price, item.base_total_net_price ?? roundMoney(amount.net / (data.currency_rate ?? 1)))) ||
        (row.vat_rate != null && row.vat_rate !== (item.vat_rate ?? parseVatRateDropdown(item.vat_rate_dropdown))) ||
        normalizeVatRate(row.vat_rate_dropdown) !== normalizeVatRate(item.vat_rate_dropdown) ||
        (item.cl_fringe_benefits_id != null && item.cl_fringe_benefits_id !== row.cl_fringe_benefits_id) ||
        (row.project_no_vat_gross_price != null && !sameCents(row.project_no_vat_gross_price, amount.net + amount.vat)) ||
        (!sameCents(row.vat_amount, amount.vat) && !unabsorbed &&
          !(item.vat_rate_dropdown === "-" && (row.vat_amount == null || row.vat_amount === 0)))) changed();
  });
  if (!verifiedPurchaseNets(draft.items!, draft.net_price, { allowDerivedUnit: true })) changed();
  if (after && !purchaseDraftTotalsAgree(draft, isVatRegistered)) changed();
}

export class PurchaseInvoicesApi extends BaseResource<PurchaseInvoice> {
  constructor(client: HttpClient) {
    super(client, "/purchase_invoices");
  }

  // Narrow the create/update boundary from `Partial<PurchaseInvoice>` to request
  // types that omit server-managed fields (id, status, payment_status,
  // journals/settlements/transactions back-refs, …). Delegates to the base
  // mutate/cache logic; the internal createAndSetTotals / confirmWithTotals paths
  // call through these overrides unchanged.
  override async create(data: CreatePurchaseInvoiceRequest): Promise<ApiResponse> {
    return super.create(data);
  }

  override async update(id: number, data: UpdatePurchaseInvoiceRequest): Promise<ApiResponse> {
    return super.update(id, data);
  }

  override async delete(id: number): Promise<ApiResponse> {
    try {
      return await super.delete(id);
    } catch (error) {
      // Even a definitive refusal can mean another operator registered the
      // draft since our last GET. Recovery must read its current status.
      this.invalidateItemCache(id);
      throw error;
    }
  }

  /**
   * Create a purchase invoice and set invoice-level totals.
   * The API does not auto-compute vat_price/gross_price at invoice level,
   * so we PATCH them after creation based on item-level VAT amounts.
   * If explicit vatPrice/grossPrice are given, those are used (to match the original invoice exactly).
   *
   * For non-VAT companies (isVatRegistered=false): invoice-level vat_price stays 0
   * because input VAT is not deductible. gross_price is still set to actual payable amount.
   * Items get project_no_vat_gross_price set for VAT tracking.
   *
   * For foreign-currency invoices (cl_currencies_id != "EUR"):
   * data.currency_rate is required (foreign units per 1 EUR, ECB convention —
   * e.g. USD 1.08 means 1 EUR = 1.08 USD). base_net_price /
   * base_vat_price / base_gross_price can be supplied explicitly to match the
   * actual EUR settlement (e.g. Wise card-payment rate); otherwise they are
   * auto-derived as round(amount / currency_rate, 2). For EUR invoices the
   * base_* fields are forced to mirror the foreign-currency totals so the
   * server-side payment matcher does not see a phantom rounding gap.
   */
  async createAndSetTotals(
    data: CreatePurchaseInvoiceData,
    vatPrice?: number,
    grossPrice?: number,
    isVatRegistered = true,
    accounts?: readonly Account[],
  ): Promise<PurchaseInvoice> {
    // Send the same cent amounts used by the preview on POST and PATCH.
    // Preserve the supplied quantity and unit price at full precision.
    if (data.items) {
      data = { ...data, items: data.items.map(item => {
        const net = purchaseItemNet(item);
        return net == null || net === item.total_net_price ? item : { ...item, total_net_price: net };
      }) };
    }
    if (!isVatRegistered && data.items?.some(hasVatAccountFields)) {
      const zeroPrice = purchaseItemsAllZeroPriceRefusal(data.items);
      if (zeroPrice) throw new Error(zeroPrice.message);
      return this.createNonDeductible(data, vatPrice, grossPrice, accounts);
    }
    // Same totals rules as after the read-back, on predicted item amounts:
    // totals the API would refuse are refused before the draft exists.
    const preview = previewPurchaseInvoiceTotals(data, vatPrice, grossPrice, isVatRegistered);
    if (!preview.ok) throw new Error(preview.message);
    const normalizedItems = normalizeItemsForNonVat(
      data.items,
      isVatRegistered,
      grossPrice,
    );
    const createData: CreatePurchaseInvoiceData = {
      ...data,
      items: normalizedItems,
    };
    return this.createWithTotalsPatch(createData, isVatRegistered, invoice => {
      const apiItems = invoice.items;

      if (apiItems?.length !== normalizedItems.length) throw new PurchaseInvoiceDraftVerificationError("draft_changed");
      const patchItems = normalizedItems.map((orig, idx) => applyPurchaseItemStructuralDefaults({
        ...orig,
        id: apiItems[idx]!.id,
        cl_fringe_benefits_id: orig.cl_fringe_benefits_id ?? apiItems[idx]!.cl_fringe_benefits_id,
      }));

      const totals = resolvePurchaseInvoiceTotals({
        data,
        vatPrice,
        grossPrice,
        isVatRegistered,
        items: patchItems,
        itemAmounts: apiItems.map(item => ({ net: purchaseItemNet(item) ?? 0, vat: item.vat_amount ?? 0 })),
      });
      if (!totals.ok) throw new Error(totals.message);

      // Apply the rounding difference to the last item's gross
      if (totals.lastItemGross !== undefined) {
        patchItems[patchItems.length - 1]!.project_no_vat_gross_price = totals.lastItemGross;
      }

      const patchPayload: Partial<PurchaseInvoice> = {
        vat_price: totals.vat,
        gross_price: totals.gross,
        items: patchItems,
      };

      if (totals.base) {
        patchPayload.cl_currencies_id = (data.cl_currencies_id ?? "EUR").toUpperCase();
        patchPayload.currency_rate = data.currency_rate!;
        patchPayload.base_net_price = totals.base.net;
        patchPayload.base_vat_price = totals.base.vat;
        patchPayload.base_gross_price = totals.base.gross;
      }

      return patchPayload;
    });
  }

  /** Both VAT forms share one recovery boundary. Only a definitive PATCH refusal
   * can leave a provably unchanged pre-PATCH draft eligible for cleanup. */
  private async createWithTotalsPatch(
    data: CreatePurchaseInvoiceData,
    isVatRegistered: boolean,
    prepare: (first: PurchaseInvoice) => UpdatePurchaseInvoiceRequest,
    verify?: (stored: PurchaseInvoice) => void,
  ): Promise<PurchaseInvoice> {
    const response = await this.create(data);
    const id = response?.created_object_id;
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) {
      throw new MutationIndeterminateError({
        operation: "create", entity: "purchase_invoice", businessKey: "purchase invoice",
        affectedCaches: [this.basePath], cause: new Error("Purchase invoice POST returned no usable ID"),
        nextAction: "Check existing invoices by supplier and number before any retry. Do not repeat creation automatically.",
      });
    }

    const readDraft = async () => {
      const draft = await this.getFreshInvoice(id);
      if (!isUnlinkedDraft(draft, id)) {
        throw new PurchaseInvoiceDraftVerificationError("draft_changed");
      }
      return draft;
    };
    try {
      const rawFirst = await readDraft();
      const fingerprint = draftFingerprint(rawFirst);
      const first = numericPurchaseDraft(rawFirst);
      const payload = prepare(first);
      verifyCreatedDraft(first, data, payload, "before", isVatRegistered);
      try {
        await this.update(id, payload);
      } catch (error) {
        if (classifyMutationFailure(error) === "definitive") {
          return await this.deleteAfterFailedFollowUp(id, error, fingerprint);
        }
        throw error;
      }
      const rawStored = await readDraft();
      const stored = numericPurchaseDraft(rawStored);
      verify?.(stored);
      verifyCreatedDraft(stored, data, payload, "after", isVatRegistered);
      return rawStored;
    } catch (error) {
      this.invalidateItemCache(id);
      if (error instanceof InvoiceCreationError) throw error;
      const reason = error instanceof Error ? error.message : String(error);
      throw new InvoiceCreationError(
        `Purchase invoice ${id} was created but follow-up could not be verified: ${reason.replace(/\.$/, "")}. ` +
        "No deletion attempted. Check the invoice before any retry. Do not repeat creation automatically.",
        id, { cause: error, cleanup: "not_attempted" },
      );
    }
  }

  private async deleteAfterFailedFollowUp(id: number, error: unknown, fingerprint: string): Promise<never> {
    const followUpMessage = error instanceof Error ? error.message : String(error);
    try {
      await this.discardCreatedInvoice(id, fingerprint);
    } catch (deleteError) {
      throw new InvoiceCreationError(
        `Purchase invoice ${id} was created but follow-up failed: ${followUpMessage}. ` +
        draftDeletionFailure(id, deleteError),
        id,
        { cause: error, cleanup: draftCleanupStatus(deleteError), cleanupError: deleteError },
      );
    }

    throw new InvoiceCreationError(
      `Purchase invoice ${id} was created but follow-up failed and the unconfirmed draft was deleted: ${followUpMessage}`,
      id,
      { cause: error, cleanup: "deleted" },
    );
  }

  /** Automatic cleanup is limited to the unregistered draft. Never reverse a registration. */
  async discardCreatedInvoice(id: number, expectedFingerprint: string, verifiedAttachmentId?: number): Promise<"deleted"> {
    const current = await this.getFreshInvoice(id);
    if (!isUnlinkedDraft(current, id, verifiedAttachmentId) || draftFingerprint(current) !== expectedFingerprint) {
      throw new PurchaseInvoiceDraftVerificationError("draft_changed");
    }
    await this.delete(id);
    return "deleted";
  }

  /**
   * GitHub #63: create a non-VAT invoice in the non-deductible form (VAT on the
   * cost account). P1 proves the intended payload before the POST; P2 compares
   * the first read-back with the immutable intended rows before the PATCH; P3
   * proves the read-back after the PATCH. Unverified drafts stay for review.
   */
  private async createNonDeductible(
    data: CreatePurchaseInvoiceData,
    vatPrice: number | undefined,
    grossPrice: number | undefined,
    accounts: readonly Account[] | undefined,
  ): Promise<PurchaseInvoice> {
    const intended = resolveNonDeductibleIntended(data, vatPrice, grossPrice, accounts);
    if (!intended.ok) throw new Error(intended.totals.message);
    const { totals } = intended;
    const baseline: readonly PurchaseInvoiceItem[] = intended.rows.map(applyPurchaseItemStructuralDefaults);
    return this.createWithTotalsPatch(data, false, first => {
      // P2: the first read-back must be the intended rows; never fall back to API rows.
      const p2 = nonDeductibleBaselineMismatches(first.items, baseline, false);
      if (p2.length > 0) throw new Error(`nonvat_form_unproven: the created rows differ from the intended rows (${p2.join(", ")})`);
      // The first GET precedes the totals PATCH. Prove the actual rows with
      // their own sums; its invoice totals (and matching base totals) are not
      // final yet. Currency, row base nets and every shape/amount rule still apply.
      const firstNet = roundMoney(first.items!.reduce((sum, item) => sum + roundMoney(item.total_net_price!), 0));
      const firstVat = roundMoney(first.items!.reduce((sum, item) => sum + roundMoney(item.vat_amount!), 0));
      const firstProof = proveNonDeductibleInvoice(first.items!, {
        cl_currencies_id: first.cl_currencies_id, currency_rate: first.currency_rate,
        net_price: firstNet, vat_price: firstVat, gross_price: roundMoney(firstNet + firstVat),
      }, accounts);
      if (!firstProof.ok) throw new Error(`nonvat_form_unproven: ${firstProof.reason}`);

      return {
        vat_price: totals.vat,
        gross_price: totals.gross,
        items: baseline.map((item, index) => ({ ...item, id: first.items![index]!.id })),
      };
    }, stored => {
      // P3: the stored draft must be exactly the intended one, and proven.
      const p3 = nonDeductibleBaselineMismatches(stored.items, baseline, true);
      const expectedNet = roundMoney(predictPurchaseItemAmounts(baseline).reduce((sum, entry) => sum + entry.net, 0));
      if (!sameCents(stored.net_price, expectedNet)) p3.push("net_price");
      if (!sameCents(stored.vat_price, totals.vat)) p3.push("vat_price");
      if (!sameCents(stored.gross_price, totals.gross)) p3.push("gross_price");
      if (p3.length > 0) throw new Error(`nonvat_form_unproven: the stored draft differs from the intended one (${p3.join(", ")})`);
      const proof = proveNonDeductibleInvoice(stored.items ?? [], stored, accounts);
      if (!proof.ok) throw new Error(`nonvat_form_unproven: ${proof.reason}`);
    });
  }

  private async getFreshInvoice(id: number): Promise<PurchaseInvoice> {
    this.invalidateCache();
    return this.get(id);
  }

  private buildTotalsCorrectionPreview(
    id: number,
    invoice: PurchaseInvoice,
    isVatRegistered: boolean,
    accounts?: readonly Account[],
  ): PurchaseInvoiceTotalsCorrectionPreview {
    if (invoice.status !== "PROJECT") {
      throw new PurchaseInvoiceTotalsCorrectionError("correction_invoice_not_project");
    }
    if (invoice.cl_currencies_id?.toUpperCase() !== "EUR") {
      throw new PurchaseInvoiceTotalsCorrectionError("correction_currency_not_supported");
    }
    if (!invoice.items || invoice.items.length === 0) {
      throw new PurchaseInvoiceTotalsCorrectionError("correction_items_missing");
    }
    if (invoice.items.some(item => item.reversed_vat_id !== undefined && item.reversed_vat_id !== null)) {
      throw new PurchaseInvoiceTotalsCorrectionError("correction_reverse_charge_not_supported");
    }

    const numeric = numericPurchaseDraft(invoice);
    const currentVat = numeric.vat_price ?? null;
    const currentGross = numeric.gross_price ?? null;
    // GitHub #63: no correction PATCH for a non-VAT invoice with a VAT-account
    // item. A proven one already has consistent totals (no correction); an
    // unproven one has nothing to approve.
    const nonVatWithVatAccount = !isVatRegistered && invoice.items.some(hasVatAccountFields);
    if (nonVatWithVatAccount && nonVatRegisterRefusal(numeric, accounts) !== undefined) {
      throw new PurchaseInvoiceTotalsCorrectionError("correction_nonvat_form_unproven");
    }
    const prices = verifiedPurchaseNets(numeric.items!, numeric.net_price);
    if (!prices) throw new PurchaseInvoiceTotalsCorrectionError("purchase_totals_mismatch");
    const itemNet = prices.total;
    const itemVat = roundMoney(numeric.items!.reduce((sum, item) => sum + roundMoney(item.vat_amount ?? 0), 0));
    if (isVatRegistered && !chargedVatAgrees(numeric.items!, itemVat)) {
      throw new PurchaseInvoiceTotalsCorrectionError("purchase_totals_mismatch");
    }
    const proposedVat = nonVatWithVatAccount ? currentVat! : isVatRegistered ? itemVat : 0;
    const proposedGross = nonVatWithVatAccount ? currentGross! : isVatRegistered
      ? roundMoney(itemNet + itemVat) : foldedPurchaseGross(numeric.items!);
    if (proposedGross == null) throw new PurchaseInvoiceTotalsCorrectionError("purchase_totals_mismatch");
    const correctionRequired =
      currentVat === null || roundMoney(currentVat) !== proposedVat ||
      currentGross === null || roundMoney(currentGross) !== proposedGross;
    // Only the VAT and gross mirrors can move during the approved correction.
    const proposed = correctionRequired ? { ...numeric, vat_price: proposedVat, gross_price: proposedGross,
      base_vat_price: proposedVat, base_gross_price: proposedGross } : numeric;
    if (!purchaseDraftTotalsAgree(proposed, isVatRegistered)) {
      throw new PurchaseInvoiceTotalsCorrectionError("purchase_totals_mismatch");
    }

    const digestSnapshot = {
      invoice_id: id,
      draft_fingerprint: draftFingerprint(invoice),
      is_vat_registered: isVatRegistered,
      status: invoice.status,
      net_price: invoice.net_price,
      vat_price: invoice.vat_price,
      gross_price: invoice.gross_price,
      cl_currencies_id: invoice.cl_currencies_id,
      currency_rate: invoice.currency_rate,
      base_net_price: invoice.base_net_price,
      base_vat_price: invoice.base_vat_price,
      base_gross_price: invoice.base_gross_price,
      proposed_vat_price: proposedVat,
      proposed_gross_price: proposedGross,
      correction_required: correctionRequired,
      items: invoice.items,
    };
    const approvalDigest = createHash("sha256")
      .update(canonicalCorrectionJson(digestSnapshot))
      .digest("hex");

    return {
      invoice_id: id,
      is_vat_registered: isVatRegistered,
      current_vat_price: currentVat,
      current_gross_price: currentGross,
      proposed_vat_price: proposedVat,
      proposed_gross_price: proposedGross,
      correction_required: correctionRequired,
      approval_digest: approvalDigest,
    };
  }

  async previewTotalsCorrection(
    id: number,
    isVatRegistered = true,
    accounts?: readonly Account[],
  ): Promise<PurchaseInvoiceTotalsCorrectionPreview> {
    const invoice = await this.getFreshInvoice(id);
    return this.buildTotalsCorrectionPreview(id, invoice, isVatRegistered, accounts);
  }

  /**
   * Confirm without changing totals unless an exact fresh correction preview was approved.
   * A non-VAT invoice is read fresh first: one with a VAT-account item registers only
   * when proveNonDeductibleInvoice accepts it against `options.accounts` (P4, GitHub #63).
   */
  async confirmWithTotals(
    id: number,
    isVatRegistered = true,
    options: ConfirmPurchaseInvoiceOptions = {},
  ): Promise<ApiResponse> {
    if (!options.recalculateTotals) {
      if (options.approvedCorrection !== undefined) {
        throw new PurchaseInvoiceTotalsCorrectionError("correction_preview_mismatch");
      }
      let draft: PurchaseInvoice;
      try { draft = await this.getFreshInvoice(id); }
      catch (error) {
        if (options.expectedDraftFingerprint !== undefined) throw new PurchaseInvoiceDraftVerificationError("draft_readback_unavailable", { cause: error });
        throw error;
      }
      // The totals proof and the final registration read must describe the
      // same reviewed invoice, even if the draft briefly changed in between.
      if (options.expectedDraftFingerprint !== undefined &&
          (draft.id !== id || draft.status !== "PROJECT" || draftFingerprint(draft) !== options.expectedDraftFingerprint)) {
        throw new PurchaseInvoiceDraftVerificationError("draft_changed");
      }
      const numeric = numericPurchaseDraft(draft);
      if (reverseChargeRegisterRefusal(numeric, isVatRegistered) !== undefined) throw new PurchaseInvoiceTotalsCorrectionError("reverse_charge_register_refused");
      if (!isVatRegistered && nonVatRegisterRefusal(numeric, options.accounts) !== undefined) {
        throw new PurchaseInvoiceTotalsCorrectionError("correction_nonvat_form_unproven");
      }
      if (!purchaseDraftTotalsAgree(numeric, isVatRegistered)) throw new PurchaseInvoiceTotalsCorrectionError("purchase_totals_mismatch");
      // The reviewed-draft fingerprint is checked on a final fresh read after these prerequisites.
      return this.confirm(id, { expectedDraftFingerprint: options.expectedDraftFingerprint });
    }
    if (options.approvedCorrection === undefined) {
      throw new PurchaseInvoiceTotalsCorrectionError("correction_preview_required");
    }
    if (!isCorrectionPreview(options.approvedCorrection)) {
      throw new PurchaseInvoiceTotalsCorrectionError("correction_preview_mismatch");
    }

    const invoice = await this.getFreshInvoice(id);
    const freshPreview = this.buildTotalsCorrectionPreview(id, invoice, isVatRegistered, options.accounts);
    // Check both snapshots: the duplicate scan may already have seen a
    // different draft from the one whose totals the user approved.
    if (options.expectedDraftFingerprint !== undefined &&
        (invoice.id !== id || draftFingerprint(invoice) !== options.expectedDraftFingerprint)) {
      throw new PurchaseInvoiceDraftVerificationError("draft_changed");
    }
    if (canonicalCorrectionJson(options.approvedCorrection) !== canonicalCorrectionJson(freshPreview)) {
      throw new PurchaseInvoiceTotalsCorrectionError("correction_preview_mismatch");
    }
    if (freshPreview.correction_required) {
      const correction = {
        vat_price: freshPreview.proposed_vat_price,
        gross_price: freshPreview.proposed_gross_price,
        items: invoice.items?.map(applyPurchaseItemStructuralDefaults),
      };
      await this.update(id, correction);
      // The approved preview already binds the original draft, even when
      // the caller supplied no separate duplicate-scan fingerprint.
      let corrected: PurchaseInvoice;
      try { corrected = await this.getFreshInvoice(id); }
      catch (cause) { throw new PurchaseInvoiceDraftVerificationError("draft_readback_unavailable", { cause }, true); }
      // A correction is EUR-only. Any base amounts returned by the server
      // must mirror the corrected totals. Only this PATCH can move modified_at.
      const expected = {
        ...invoice, ...correction, modified_at: undefined,
        ...(invoice.base_vat_price != null || corrected.base_vat_price != null ? { base_vat_price: correction.vat_price } : {}),
        ...(invoice.base_gross_price != null || corrected.base_gross_price != null ? { base_gross_price: correction.gross_price } : {}),
      };
      const actual = { ...corrected, modified_at: undefined, items: corrected.items?.map(applyPurchaseItemStructuralDefaults) };
      if (corrected.id !== id || corrected.status !== "PROJECT" || draftFingerprint(actual) !== draftFingerprint(expected) ||
          !purchaseDraftTotalsAgree(corrected, isVatRegistered)) {
        throw new PurchaseInvoiceDraftVerificationError("draft_changed", undefined, true);
      }
      return this.confirm(id);
    }
    return this.confirm(id, { expectedDraftFingerprint: options.expectedDraftFingerprint });
  }

  async confirm(id: number, options: { expectedDraftFingerprint?: string } = {}): Promise<ApiResponse> {
    if (options.expectedDraftFingerprint !== undefined) {
      let draft: PurchaseInvoice;
      try { draft = await this.getFreshInvoice(id); }
      catch { throw new PurchaseInvoiceDraftVerificationError("draft_readback_unavailable"); }
      if (draft.id !== id || draft.status !== "PROJECT" || draftFingerprint(draft) !== options.expectedDraftFingerprint) {
        throw new PurchaseInvoiceDraftVerificationError("draft_changed");
      }
    }
    // Registering a purchase invoice creates a journal server-side and can
    // flip payment_status on any linked transaction — bust both caches.
    return this.writer.write({
      action: "register", id,
      nextAction: `Re-read purchase invoice ${id} and check whether it is already confirmed before retrying.`,
    });
  }

  async invalidate(id: number): Promise<ApiResponse> {
    return this.writer.write({
      action: "invalidate", id,
      nextAction: `Re-read purchase invoice ${id} and check whether it is already invalidated before retrying.`,
    });
  }

  // getDocument / uploadDocument / deleteDocument are inherited from BaseResource
  // (document_user is generic across purchase_invoices, sale_invoices, journals,
  // and transactions).
}
