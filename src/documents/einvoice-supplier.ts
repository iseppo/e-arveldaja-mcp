import type { PurchaseInvoice } from "../types/api.js";

/**
 * A supplier whose recent invoices came in as e-invoices (session 2026-12-20).
 *
 * An invoice booked from its PDF blocks the real e-invoice: e-arveldaja then
 * refuses to accept it from the e-invoice inbox as a duplicate, and the repair
 * takes six steps in the UI. The public API has no e-invoice inbox endpoint, so
 * the only signal is the supplier's own history: a confirmed purchase invoice
 * that reads back with `payment_type: "E-arve"` was accepted from the inbox.
 *
 * Only rows the caller already listed are read (no extra request), so an
 * unreadable history is the caller's existing failure, never a new one.
 */

export const SUPPLIER_SENDS_EINVOICES = "supplier_sends_einvoices" as const;

/** How many of the supplier's newest confirmed invoices are read for the e-invoice signal. */
export const EINVOICE_SUPPLIER_HISTORY_WINDOW = 5;

export const EINVOICE_SUPPLIER_OWNER_SENTENCE_ET =
  "Selle tarnija arved on varem tulnud e-arvena. See arve ootab tõenäoliselt e-arvete postkastis; " +
  "kui kirjendad selle siin, ei saa e-arvet hiljem vastu võtta. Võta e-arve vastu e-arveldaja veebis ja seo makse sellega.";

/** `payment_type` as e-arveldaja stores an invoice accepted from the e-invoice inbox ("E-arve"). */
export function isEinvoicePaymentType(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const folded = value.normalize("NFKC").toLowerCase().replace(/[^\p{L}]/gu, "");
  return folded === "earve" || folded === "einvoice";
}

export interface EinvoiceSupplierSignal {
  code: typeof SUPPLIER_SENDS_EINVOICES;
  /** The supplier's recent confirmed invoices that came in as e-invoices (newest first). */
  einvoice_invoice_ids: number[];
  owner_sentence_et: string;
  next_action: string;
}

/** Where the caller stands: nothing written yet, or a draft already created from the PDF. */
export type EinvoiceSignalStage = { stage: "before_create" } | { stage: "draft_created"; draftId?: number };

function nextAction(ids: readonly number[], where: EinvoiceSignalStage): string {
  const evidence = `This supplier's recent invoice(s) ${ids.join(", ")} came in as e-invoices (payment_type E-arve). ` +
    "This document is probably waiting in the e-arveldaja e-invoice inbox, and once it is booked from the PDF the e-invoice can no longer be accepted. ";
  const exit = "The public API has no e-invoice inbox, so the owner accepts the e-invoice in the e-arveldaja web UI and links the payment to it there. " +
    "Book from the PDF only when the owner says this invoice will not arrive as an e-invoice.";
  if (where.stage === "draft_created") {
    const draft = where.draftId !== undefined ? `draft ${where.draftId}` : "the draft";
    return evidence + `Show the owner owner_sentence_et before confirming ${draft}. If the e-invoice is waiting, delete ${draft} (it is not confirmed) instead of confirming it. ` + exit;
  }
  return evidence + "Show the owner owner_sentence_et and ask before creating anything. " + exit;
}

/**
 * The supplier's recent e-invoices, from rows already listed: among its newest
 * confirmed, live purchase invoices (by invoice date, then id), the ids carrying an
 * e-invoice payment type, newest first. Empty when none does or there is no supplier.
 */
export function einvoiceSupplierInvoiceIds(
  rows: readonly PurchaseInvoice[],
  supplierClientId: number | undefined,
  excludeInvoiceId?: number,
): number[] {
  if (supplierClientId === undefined) return [];
  const recent = rows
    .filter(row => row.clients_id === supplierClientId && row.is_deleted !== true && row.status === "CONFIRMED"
      && typeof row.id === "number" && row.id !== excludeInvoiceId)
    .sort((a, b) => (b.create_date ?? "").localeCompare(a.create_date ?? "") || (b.id ?? 0) - (a.id ?? 0))
    .slice(0, EINVOICE_SUPPLIER_HISTORY_WINDOW);
  return recent.filter(row => isEinvoicePaymentType(row.payment_type)).flatMap(row => row.id === undefined ? [] : [row.id]);
}

/** The advisory for those ids (undefined when there are none). */
export function einvoiceSupplierSignal(
  einvoiceInvoiceIds: readonly number[] | undefined,
  where: EinvoiceSignalStage = { stage: "before_create" },
): EinvoiceSupplierSignal | undefined {
  if (!einvoiceInvoiceIds || einvoiceInvoiceIds.length === 0) return undefined;
  return { code: SUPPLIER_SENDS_EINVOICES, einvoice_invoice_ids: [...einvoiceInvoiceIds],
    owner_sentence_et: EINVOICE_SUPPLIER_OWNER_SENTENCE_ET, next_action: nextAction(einvoiceInvoiceIds, where) };
}

/** The one-line warning the single-document tools add next to `einvoice_supplier`. */
export function einvoiceSupplierWarning(signal: EinvoiceSupplierSignal): string {
  return `supplier_sends_einvoices: this supplier's recent invoice(s) ${signal.einvoice_invoice_ids.join(", ")} came in as e-invoices; ` +
    "this one is probably waiting in the e-arveldaja e-invoice inbox. Ask the owner before booking it from the PDF (see einvoice_supplier).";
}
