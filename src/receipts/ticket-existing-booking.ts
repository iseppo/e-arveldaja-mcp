import { checkIntakeCashDuplicates } from "../bank-posting-duplicate-guard.js";
import { checkJournalReferences } from "../journal-reference-scan.js";
import { extractOrderReferences } from "../tools/receipt-extraction.js";
import { findDuplicateInvoices } from "../tools/receipt-inbox-matching.js";
import type { AccountDimension, BankAccount, Client, Journal, PurchaseInvoice } from "../types/api.js";
import { textNamesSupplier } from "./company-paid-ticket.js";

/**
 * Where a travel ticket held for its payer already seems to be booked. The batch and the single-document prepare
 * hold such a ticket before their duplicate scans run, so without this a hold note would advise booking a ticket
 * that a journal or purchase invoice already books. Reuses the existing detectors:
 * - the journal reference scan (`checkJournalReferences`) on the ticket number and the printed basket/order number;
 * - the intake cash scan (`checkIntakeCashDuplicates`: a bank posting of the same EUR amount within the scan window)
 *   kept only when that journal is the supplier's (its client, or its title names the supplier);
 * - the purchase-invoice duplicate rule (`findDuplicateInvoices`: same supplier and number, or same gross and date).
 * Advisory: it never lifts or adds a hold, and an unreadable list just finds nothing.
 */
export interface TicketExistingBooking {
  /** Journals carrying the ticket or basket number in their document number or title. */
  readonly referencing_journal_ids: number[];
  /** Journals of the same supplier booking a payment of the same amount near the ticket date. */
  readonly same_payment_journal_ids: number[];
  /** Live purchase invoices of the same supplier with the same number, or the same gross and date. */
  readonly purchase_invoice_ids: number[];
}

export interface TicketExistingBookingInput {
  readonly supplier?: Pick<Client, "id" | "name">;
  readonly invoiceNumber?: string;
  readonly rawText?: string;
  readonly gross?: number;
  readonly currency?: string;
  readonly date?: string;
  readonly purchaseInvoices: readonly PurchaseInvoice[];
}

export function hasTicketExistingBooking(found: TicketExistingBooking | undefined): found is TicketExistingBooking {
  return found !== undefined &&
    found.referencing_journal_ids.length + found.same_payment_journal_ids.length + found.purchase_invoice_ids.length > 0;
}

export async function findTicketExistingBooking(
  api: {
    journals: { listAll(): Promise<Journal[]>; listAllWithPostings(): Promise<Journal[]> };
    readonly: { getBankAccounts(): Promise<BankAccount[]>; getAccountDimensions(): Promise<AccountDimension[]> };
  },
  input: TicketExistingBookingInput,
): Promise<TicketExistingBooking> {
  const references = [input.invoiceNumber, ...extractOrderReferences(input.rawText ?? "")];
  const referenceScan = await checkJournalReferences(api, references);
  // A purchase invoice's own registration journal is that invoice, named below.
  const referencingInvoiceIds = referenceScan.hits.flatMap(hit => hit.purchase_invoice_id !== undefined ? [hit.purchase_invoice_id] : []);
  const referencingJournalIds = referenceScan.hits.filter(hit => hit.purchase_invoice_id === undefined).map(hit => hit.journal_id);

  const samePaymentJournalIds: number[] = [];
  const currency = (input.currency ?? "EUR").trim().toUpperCase();
  if (input.supplier && input.gross !== undefined && input.date && currency === "EUR") {
    const cash = await checkIntakeCashDuplicates(api, { grossAmountEur: input.gross, invoiceDate: input.date });
    const suspects = cash.suspects.filter(suspect => suspect.amount !== null && suspect.operation_type !== "PURCHASE_INVOICE" &&
      !referencingJournalIds.includes(suspect.journal_id));
    if (suspects.length > 0) {
      const clients = new Map<number, number | null | undefined>();
      try {
        for (const journal of await api.journals.listAll()) if (journal.id !== undefined) clients.set(journal.id, journal.clients_id);
      } catch { /* advisory: without the list only a title can name the supplier */ }
      for (const suspect of suspects) {
        const ofSupplier = (input.supplier.id !== undefined && clients.get(suspect.journal_id) === input.supplier.id) ||
          textNamesSupplier(suspect.journal_title, input.supplier);
        if (ofSupplier && !samePaymentJournalIds.includes(suspect.journal_id)) samePaymentJournalIds.push(suspect.journal_id);
      }
    }
  }

  const invoiceIds = new Set(referencingInvoiceIds);
  if (input.supplier?.id !== undefined && input.date && input.gross !== undefined) {
    for (const match of findDuplicateInvoices([...input.purchaseInvoices], input.supplier.id, input.invoiceNumber ?? "", input.date, input.gross, input.currency)) {
      invoiceIds.add(match.invoice_id);
    }
  }
  const sorted = (ids: Iterable<number>) => [...new Set(ids)].sort((a, b) => a - b);
  return {
    referencing_journal_ids: sorted(referencingJournalIds),
    same_payment_journal_ids: sorted(samePaymentJournalIds),
    purchase_invoice_ids: sorted(invoiceIds),
  };
}

/** One plain sentence naming where the ticket appears to be booked already, and the advice not to book it again. */
export function ticketExistingBookingNote(found: TicketExistingBooking): string {
  const places: string[] = [];
  if (found.purchase_invoice_ids.length > 0) places.push(`purchase invoice(s) ${found.purchase_invoice_ids.join(", ")}`);
  if (found.referencing_journal_ids.length > 0) {
    places.push(`journal(s) ${found.referencing_journal_ids.join(", ")} (carrying its ticket or basket number)`);
  }
  if (found.same_payment_journal_ids.length > 0) {
    places.push(`journal(s) ${found.same_payment_journal_ids.join(", ")} (a payment to the same supplier of the same amount near its date)`);
  }
  return `This ticket appears to be booked already: ${places.join("; ")}. Do not book it again; check that entry, and attach this file to it if it has none.`;
}
