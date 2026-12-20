import { createHash } from "node:crypto";
import { decodeInvoiceStatusCritical } from "../api/critical-codecs.js";
import { canonicalPlanJson } from "../plan-canonicalization.js";
import type { SaleInvoice } from "../types/api.js";

// Sale-invoice edits whose result a confirmation has not seen (live 2026-12,
// GEAR N01: update and confirm sent together, the update failed, the old
// content was confirmed). In process only, keyed by invoice id like
// withSaleInvoiceLock. An edit settles under that lock: a confirm queued
// behind it runs after it and sees its outcome here.
//
// - An update that did not apply (refused, rejected, or outcome unknown) holds
//   every confirm of the invoice until a fresh read started after it shows a
//   PROJECT draft, or a later update applies.
// - A confirm requested before an edit settled (`requestedAt` older than the
//   settle) is refused even when the edit applied: the owner has not seen the
//   stored content.

export type SaleInvoiceEditOutcome = "applied" | "failed" | "unknown";

interface EditState {
  settledAt: number;
  unapplied?: { readonly at: number; readonly outcome: "failed" | "unknown" };
}

let clock = 0;
const states = new Map<number, EditState>();

/** A point in the edit order: take it before a read or when a confirm is requested. */
export function saleInvoiceEditClock(): number {
  return ++clock;
}

export function settleSaleInvoiceEdit(id: number, outcome: SaleInvoiceEditOutcome): void {
  const at = ++clock;
  states.set(id, { settledAt: at, ...(outcome === "applied" ? {} : { unapplied: { at, outcome } }) });
}

/** A fresh read that started at `readStartedAt` showed this invoice. */
export function noteSaleInvoiceRead(id: number, readStartedAt: number, invoice: SaleInvoice): void {
  const state = states.get(id);
  if (!state?.unapplied || state.unapplied.at > readStartedAt) return;
  let status: string | undefined;
  try { status = decodeInvoiceStatusCritical(invoice).status; } catch { return; }
  if (status === "PROJECT") delete state.unapplied;
}

/** True when an unapplied edit still holds confirmation (a read should then bypass the cache). */
export function saleInvoiceHasUnappliedEdit(id: number): boolean {
  return states.get(id)?.unapplied !== undefined;
}

export interface SaleInvoiceConfirmRefusal {
  readonly code: "sale_invoice_edit_not_applied" | "sale_invoice_edit_unreviewed";
  readonly message: string;
}

/** Why a confirm requested at `requestedAt` must not be sent, if it must not. */
export function saleInvoiceConfirmRefusal(id: number, requestedAt: number, reread: string): SaleInvoiceConfirmRefusal | undefined {
  const state = states.get(id);
  if (!state) return undefined;
  if (state.unapplied) {
    const what = state.unapplied.outcome === "unknown"
      ? "has an unknown outcome (it may or may not have been saved)"
      : "was not applied";
    return {
      code: "sale_invoice_edit_not_applied",
      message: `The last edit of sale invoice ${id} ${what}. Nothing was confirmed. ${reread}, show the owner the content it actually has now, and confirm only after the owner approves that content.`,
    };
  }
  if (state.settledAt > requestedAt) {
    return {
      code: "sale_invoice_edit_unreviewed",
      message: `An edit of sale invoice ${id} finished after this confirmation was requested, so the confirmation was not sent. Nothing was confirmed. ${reread}, show the owner the stored content, then confirm.`,
    };
  }
  return undefined;
}

/** Digest of a fresh draft read: the same draft content gives the same value. */
export function saleInvoiceDraftFingerprint(invoice: SaleInvoice): string {
  return createHash("sha256").update(canonicalPlanJson(invoice)).digest("hex");
}

/** Tests only. */
export function resetSaleInvoiceEditStateForTests(): void {
  states.clear();
}
