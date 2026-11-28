import type { PurchaseInvoice, SaleInvoice } from "../../types/api.js";
import { journalReferenceKey, textCarriesStrongReference } from "../../journal-reference-scan.js";
import { orderReferencesFromNotes } from "../../order-reference-note.js";
import { stripCamtDescriptionMetadata } from "../../camt/duplicate-identity.js";

/**
 * The strong document reference (invoice number, then the notes' order / cart
 * number lines) that `description`'s visible payment text carries as a whole
 * token, if any. The CAMT metadata marker (`br=`, `instr=`, …) is stripped
 * first: a bank or instruction id is not payment text. Shared by
 * the reconcile suggestion's document-reference group and the classification
 * partition, so a row reconcile offers as an invoice payment is never booked
 * as a new expense.
 */
export function documentReferenceOnTransaction(
  description: string | null | undefined,
  inv: Pick<PurchaseInvoice, "number" | "notes">,
): string | undefined {
  const references = [inv.number, ...orderReferencesFromNotes(inv.notes)];
  const visibleText = stripCamtDescriptionMetadata(description ?? undefined);
  return references.find(reference => textCarriesStrongReference(visibleText, reference));
}

// An invoice-number label ("Arve nr 128", "arve: 128", "Invoice no. 128", "inv #128") and the token after it.
// The token may hold inner dots (SOP.3356), never a trailing one.
const LABELLED_INVOICE_NUMBER_RE =
  /(?<![\p{L}\d])(?:arve|invoice|inv|arv)(?:[ \t.]*(?:nr|no|number)(?!\p{L}))?[ \t:#.]+([\p{L}\d][\p{L}\d/_-]*(?:\.[\p{L}\d/_-]+)*)/giu;

/** Comparison keys of the invoice numbers the visible payment text names behind an invoice-number label. */
export function invoiceNumbersNamedInText(description: string | null | undefined): Set<string> {
  const visibleText = stripCamtDescriptionMetadata(description ?? undefined) ?? "";
  const keys = new Set<string>();
  for (const match of visibleText.matchAll(LABELLED_INVOICE_NUMBER_RE)) {
    const key = journalReferenceKey(match[1]);
    if (key !== "" && /\d/.test(key)) keys.add(key);
  }
  return keys;
}

/**
 * The first of `others` whose number the payment text names behind an invoice-number label while it does not
 * name `chosenNumber`. Callers pass only the same client's invoices of the same kind. A veto only: short numbers ("Arve nr 128") never select an invoice (that is the strong
 * document reference's job), but they do contradict a match chosen by the reference number or the amount
 * (live 2026-11-28: "Arve nr 128" paid with invoice 127's reference scored 127 at 90).
 */
export function otherInvoiceNamedInText<T extends { number?: string | null }>(
  description: string | null | undefined,
  chosenNumber: string | null | undefined,
  others: readonly T[],
): T | undefined {
  const named = invoiceNumbersNamedInText(description);
  if (named.size === 0) return undefined;
  const own = journalReferenceKey(chosenNumber);
  if (own !== "" && named.has(own)) return undefined;
  return others.find(other => {
    const key = journalReferenceKey(other.number);
    return key !== "" && key !== own && named.has(key);
  });
}

/** A sale invoice's printed number: `number`, else prefix + suffix. One helper so a match and the veto pool agree. */
export function saleInvoiceNumber(inv: Pick<SaleInvoice, "number" | "number_prefix" | "number_suffix">): string {
  return inv.number ?? `${inv.number_prefix ?? ""}${inv.number_suffix ?? ""}`;
}
