import type { PurchaseInvoice, SaleInvoice, Transaction } from "../../types/api.js";
import { sameCompanyIdentity } from "../../company-name.js";
import { journalReferenceKey, textCarriesStrongReference } from "../../journal-reference-scan.js";
import { orderReferencesFromNotes } from "../../order-reference-note.js";
import { stripCamtDescriptionMetadata } from "../../camt/duplicate-identity.js";

export const PAYMENT_TEXT_NAMES_OTHER_INVOICE = "payment_text_names_other_invoice";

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

// A single label can introduce several invoice numbers. Read only immediately
// adjacent list entries with a digit, so unrelated prose does not become a reference.
const NEXT_INVOICE_IN_LIST = /^(?:[ \t]*[,;][ \t]*|[ \t]+(?:ja|and|&)[ \t]+)([\p{L}\d][\p{L}\d/_-]*(?:\.[\p{L}\d/_-]+)*)/iu;

/** Comparison keys of the invoice numbers the visible payment text names behind an invoice-number label. */
export function invoiceNumbersNamedInText(description: string | null | undefined): Set<string> {
  const visibleText = stripCamtDescriptionMetadata(description ?? undefined) ?? "";
  const keys = new Set<string>();
  for (const match of visibleText.matchAll(LABELLED_INVOICE_NUMBER_RE)) {
    const key = journalReferenceKey(match[1]);
    if (!/\d/.test(key)) continue;
    keys.add(key);
    let tail = visibleText.slice(match.index! + match[0].length);
    for (let next = NEXT_INVOICE_IN_LIST.exec(tail); next; next = NEXT_INVOICE_IN_LIST.exec(tail)) {
      const nextKey = journalReferenceKey(next[1]);
      if (!/\d/.test(nextKey)) break;
      keys.add(nextKey);
      tail = tail.slice(next[0].length);
    }
  }
  return keys;
}

/** A short number is common across clients. Require the client ID or the same full name. */
export function labelledNumberOnInvoice(
  namedNumbers: ReadonlySet<string>,
  tx: Pick<Transaction, "clients_id" | "bank_account_name">,
  invoice: { number?: string | null; clients_id?: number | null; client_name?: string | null },
): string | undefined {
  const { number } = invoice;
  if (!number || !namedNumbers.has(journalReferenceKey(number))) return undefined;
  if (tx.clients_id != null) return tx.clients_id === invoice.clients_id ? number : undefined;
  const nameKey = (name: string | null | undefined) => (name ?? "").normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " ");
  const txName = nameKey(tx.bank_account_name);
  return (txName !== "" && txName === nameKey(invoice.client_name)) || sameCompanyIdentity(tx.bank_account_name, invoice.client_name)
    ? number : undefined;
}

interface NamedInvoiceCandidate {
  type: "sale_invoice" | "purchase_invoice";
  id: number;
  clients_id?: number | null;
}

/** A short labelled number can block automatic confirmation, including when the text names both invoices. */
export function otherNamedInvoice<T extends NamedInvoiceCandidate & { number?: string | null }>(
  namedNumbers: ReadonlySet<string>,
  candidate: NamedInvoiceCandidate,
  invoices: readonly T[],
): T | undefined {
  if (namedNumbers.size === 0 || candidate.clients_id == null) return undefined;
  return invoices.find(invoice => invoice.type === candidate.type && invoice.id !== candidate.id
    && invoice.clients_id === candidate.clients_id && namedNumbers.has(journalReferenceKey(invoice.number)));
}

/** A sale invoice's printed number: `number`, else prefix + suffix. One helper so a match and the veto pool agree. */
export function saleInvoiceNumber(inv: Pick<SaleInvoice, "number" | "number_prefix" | "number_suffix">): string {
  return inv.number ?? `${inv.number_prefix ?? ""}${inv.number_suffix ?? ""}`;
}
