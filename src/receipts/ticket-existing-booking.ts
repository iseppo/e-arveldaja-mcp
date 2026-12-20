import { checkIntakeCashDuplicates } from "../bank-posting-duplicate-guard.js";
import { findJournalsReferencingDocument, textCarriesStrongReference } from "../journal-reference-scan.js";
import { isInvalidatedPurchaseInvoice } from "../purchase-invoice-status.js";
import { extractOrderReferences } from "../tools/receipt-extraction.js";
import { findDuplicateInvoices, findInvoiceNumberMatchesAnySupplier } from "../tools/receipt-inbox-matching.js";
import type { AccountDimension, BankAccount, Client, Journal, PurchaseInvoice } from "../types/api.js";
import { labelledTicketIdentifiers, textNamesSupplier } from "./company-paid-ticket.js";

/** A search result for the owner to compare. No match or combination of matches decides identity. */
export interface TicketBookingCandidate {
  readonly kind: "journal" | "purchase_invoice";
  readonly id: number;
  /** Plain reasons, never raw document or journal text. */
  readonly reasons: readonly string[];
}

export interface TicketExistingBooking {
  readonly candidates: readonly TicketBookingCandidate[];
  /** The checks that could not run, as plain phrases. */
  readonly unavailable: readonly string[];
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

const otherClient = (supplierId: number | undefined, clientId: number | null | undefined) =>
  supplierId !== undefined && typeof clientId === "number" && clientId !== supplierId
    ? `belongs to another client (client ${clientId})` : undefined;

export async function findTicketExistingBooking(
  api: {
    journals: { listAll(): Promise<Journal[]>; listAllWithPostings(): Promise<Journal[]> };
    readonly: { getBankAccounts(): Promise<BankAccount[]>; getAccountDimensions(): Promise<AccountDimension[]> };
  },
  input: TicketExistingBookingInput,
): Promise<TicketExistingBooking> {
  const candidates = new Map<string, { kind: TicketBookingCandidate["kind"]; id: number; reasons: string[] }>();
  const add = (kind: TicketBookingCandidate["kind"], id: number, reason: string) => {
    const key = `${kind}:${id}`;
    const candidate = candidates.get(key);
    if (!candidate) candidates.set(key, { kind, id, reasons: [reason] });
    else if (!candidate.reasons.includes(reason)) candidate.reasons.push(reason);
  };
  const unavailable: string[] = [];
  const supplierId = input.supplier?.id;
  const rawText = input.rawText ?? "";
  const references = [input.invoiceNumber, ...extractOrderReferences(rawText), ...labelledTicketIdentifiers(rawText)];

  // Share the journal list with the supplier check below. If unavailable, a cash hit can still name the supplier.
  const journals = new Map<number, Journal>();
  try {
    const rows = await api.journals.listAll();
    for (const row of rows) if (row.id !== undefined) journals.set(row.id, row);
    for (const hit of findJournalsReferencingDocument(rows, references)) {
      // The scan reports a document number first. A short number may coincide with a basket in the title.
      const title = hit.matched_field === "title" || references.some(ref => textCarriesStrongReference(hit.title, ref));
      const field = hit.matched_field === "title" ? "title" : title ? "document number and title" : "document number";
      if (hit.purchase_invoice_id !== undefined) {
        add("purchase_invoice", hit.purchase_invoice_id, `reference search hit in the ${field} of registration journal ${hit.journal_id}`);
      } else {
        add("journal", hit.journal_id, `reference search hit in the ${field}`);
      }
    }
  } catch {
    unavailable.push("the journals carrying its ticket or basket number");
  }

  // Only the cash scan identifies bank outflows. A reference alone might be on a refund.
  if (input.supplier && input.gross !== undefined && input.date && (input.currency ?? "EUR").trim().toUpperCase() === "EUR") {
    const cash = await checkIntakeCashDuplicates(api, { grossAmountEur: input.gross, invoiceDate: input.date });
    if (!cash.scan_available) unavailable.push("the bank payments booked near its date");
    for (const suspect of cash.suspects) {
      if (suspect.operation_type === "PURCHASE_INVOICE") continue;
      const clientId = journals.get(suspect.journal_id)?.clients_id;
      if ((supplierId === undefined || clientId !== supplierId) && !textNamesSupplier(suspect.journal_title, input.supplier)) continue;
      add("journal", suspect.journal_id, suspect.amount === null
        ? `a bank payment on ${suspect.date} whose amount could not be read`
        : `a bank payment of ${suspect.amount.toFixed(2)} on ${suspect.date}`);
    }
  }

  if (supplierId !== undefined && input.date && input.gross !== undefined) {
    for (const match of findDuplicateInvoices([...input.purchaseInvoices], supplierId, input.invoiceNumber ?? "", input.date, input.gross, input.currency)) {
      add("purchase_invoice", match.invoice_id, match.reason === "supplier_invoice_number"
        ? "same supplier and number" : "same supplier with a similar amount near the ticket date");
    }
  } else if (input.invoiceNumber) {
    for (const match of findInvoiceNumberMatchesAnySupplier([...input.purchaseInvoices], input.invoiceNumber)) {
      add("purchase_invoice", match.invoice_id, "same number");
    }
  }

  // Report the ledger facts once even when both a registration and an invoice search surfaced the purchase.
  const invoices = new Map(input.purchaseInvoices.map(invoice => [invoice.id, invoice]));
  for (const candidate of candidates.values()) {
    const { kind, id, reasons } = candidate;
    const invoice = kind === "purchase_invoice" ? invoices.get(id) : undefined;
    const journal = kind === "journal" ? journals.get(id) : undefined;
    const conflict = otherClient(supplierId, invoice?.clients_id ?? journal?.clients_id);
    if (conflict) reasons.push(conflict);
    if (kind === "purchase_invoice") {
      if (!invoice) reasons.push("the invoice could not be read");
      else {
        if (isInvalidatedPurchaseInvoice(invoice)) reasons.push("it is invalidated");
        reasons.push(`gross ${invoice.gross_price?.toFixed(2) ?? "unknown"} ${invoice.cl_currencies_id || "(currency unknown)"} dated ${invoice.create_date ?? "unknown"}`);
      }
    }
  }
  return {
    candidates: [...candidates.values()].sort((a, b) => a.kind === b.kind ? a.id - b.id : a.kind === "purchase_invoice" ? -1 : 1),
    unavailable,
  };
}

const describe = (candidate: TicketBookingCandidate) =>
  `${candidate.kind === "purchase_invoice" ? "purchase invoice" : "journal"} ${candidate.id} (${candidate.reasons.join("; ")})`;

/** Keep the payer question independent of possible ledger matches. */
export function ticketBookingAdvice(found: TicketExistingBooking | undefined, ask: string): string {
  const candidates = found?.candidates ?? [];
  const parts: string[] = [];
  if (candidates.length > 0) {
    parts.push(`Possible match${candidates.length > 1 ? "es" : ""}, not proven to be this ticket: ${candidates.map(describe).join("; ")}. ` +
      `Compare ${candidates.length > 1 ? "them" : "it"} with this ticket before deciding how to proceed.`);
  }
  if (found && found.unavailable.length > 0) {
    parts.push(`Not checked: ${found.unavailable.join(" and ")} could not be read. Check the ledger before proceeding.`);
  }
  if (ask) parts.push(ask);
  return parts.join(" ");
}
