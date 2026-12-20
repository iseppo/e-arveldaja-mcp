import { checkIntakeCashDuplicates } from "../bank-posting-duplicate-guard.js";
import { checkJournalReferences } from "../journal-reference-scan.js";
import { RECEIPT_COMPANY_PAYMENT_WINDOW_DAYS } from "../ledger-evidence/windows.js";
import { readAmountsWithinCents } from "../money-cents.js";
import { extractOrderReferences } from "../tools/receipt-extraction.js";
import { findDuplicateInvoices } from "../tools/receipt-inbox-matching.js";
import type { AccountDimension, BankAccount, Client, Journal, PurchaseInvoice } from "../types/api.js";
import { labelledTicketIdentifiers, textNamesSupplier } from "./company-paid-ticket.js";
import { dayDiff } from "./term-days.js";

/**
 * Where a travel ticket held for its payer may already be booked. The batch and the single-document prepare hold
 * such a ticket before their duplicate scans run, so without this a hold note would advise booking a ticket that a
 * journal or purchase invoice already books. Reuses the existing detectors:
 * - the journal reference scan (`checkJournalReferences`) on the ticket number and the printed ticket, basket and
 *   order numbers;
 * - the intake cash scan (`checkIntakeCashDuplicates`: a bank posting of about the same EUR amount nearby), kept only
 *   when that journal is the supplier's (its client, or its title names the supplier);
 * - the purchase-invoice duplicate rule (`findDuplicateInvoices`).
 * Only a verified identity says "already booked": the ticket, basket or order number in the entry's title or
 * reference, or the same supplier with the same amount (to the cent) dated within the ticket window, and no
 * conflicting client. Every weaker candidate is listed with its reasons for comparison. A check that could not run is
 * named, never read as "no match". Advisory: it never lifts or adds a hold.
 */
export interface TicketBookingCandidate {
  readonly kind: "journal" | "purchase_invoice";
  readonly id: number;
  /** Verified identity: the ticket is booked there. */
  readonly verified: boolean;
  /** Plain reasons, numbers and ids only (never document or journal text). */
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

/** A verified booking exists: the ticket is not to be booked again. */
export function hasTicketExistingBooking(found: TicketExistingBooking | undefined): found is TicketExistingBooking {
  return found !== undefined && found.candidates.some(candidate => candidate.verified);
}

const conflictingClient = (supplierId: number | undefined, clientId: number | null | undefined) =>
  supplierId !== undefined && typeof clientId === "number" && clientId !== supplierId;

export async function findTicketExistingBooking(
  api: {
    journals: { listAll(): Promise<Journal[]>; listAllWithPostings(): Promise<Journal[]> };
    readonly: { getBankAccounts(): Promise<BankAccount[]>; getAccountDimensions(): Promise<AccountDimension[]> };
  },
  input: TicketExistingBookingInput,
): Promise<TicketExistingBooking> {
  const candidates = new Map<string, { kind: TicketBookingCandidate["kind"]; id: number; verified: boolean; reasons: string[] }>();
  const add = (kind: TicketBookingCandidate["kind"], id: number, verified: boolean, reason: string) => {
    const key = `${kind}:${id}`;
    const existing = candidates.get(key);
    if (existing) {
      existing.verified ||= verified;
      if (!existing.reasons.includes(reason)) existing.reasons.push(reason);
    } else {
      candidates.set(key, { kind, id, verified, reasons: [reason] });
    }
  };
  const unavailable: string[] = [];
  const supplierId = input.supplier?.id;

  let journalClients: Map<number, number | null | undefined> | undefined;
  const clientOfJournal = async (journalId: number) => {
    if (journalClients === undefined) {
      journalClients = new Map();
      try {
        for (const journal of await api.journals.listAll()) if (journal.id !== undefined) journalClients.set(journal.id, journal.clients_id);
      } catch { /* unknown client: never verified by the client */ }
    }
    return journalClients.has(journalId) ? { known: true as const, client: journalClients.get(journalId) } : { known: false as const };
  };

  const rawText = input.rawText ?? "";
  const referenceScan = await checkJournalReferences(api, [input.invoiceNumber, ...extractOrderReferences(rawText), ...labelledTicketIdentifiers(rawText)]);
  if (!referenceScan.scan_available) unavailable.push("the journals carrying its ticket or basket number");
  for (const hit of referenceScan.hits) {
    if (hit.purchase_invoice_id !== undefined) {
      const invoice = input.purchaseInvoices.find(row => row.id === hit.purchase_invoice_id);
      const conflict = conflictingClient(supplierId, invoice?.clients_id);
      add("purchase_invoice", hit.purchase_invoice_id, !conflict, conflict
        ? `carries its ticket or basket number but belongs to another client (client ${invoice!.clients_id})`
        : "carries its ticket or basket number");
      continue;
    }
    const client = await clientOfJournal(hit.journal_id);
    const conflict = client.known && conflictingClient(supplierId, client.client);
    add("journal", hit.journal_id, !conflict, conflict
      ? `carries its ticket or basket number but belongs to another client (client ${client.client})`
      : "carries its ticket or basket number");
  }

  const currency = (input.currency ?? "EUR").trim().toUpperCase();
  if (input.supplier && input.gross !== undefined && input.date && currency === "EUR") {
    const cash = await checkIntakeCashDuplicates(api, { grossAmountEur: input.gross, invoiceDate: input.date });
    if (!cash.scan_available) unavailable.push("the bank payments booked near its date");
    for (const suspect of cash.suspects) {
      if (suspect.operation_type === "PURCHASE_INVOICE") continue;
      const client = await clientOfJournal(suspect.journal_id);
      const namesSupplier = textNamesSupplier(suspect.journal_title, input.supplier);
      const ofSupplier = (client.known && supplierId !== undefined && client.client === supplierId) || namesSupplier;
      if (!ofSupplier) continue;
      const reasons: string[] = [];
      if (suspect.amount === null) reasons.push("a bank payment near its date whose EUR amount could not be read");
      else {
        reasons.push(`a bank payment of ${suspect.amount.toFixed(2)} on ${suspect.date}`);
        if (!readAmountsWithinCents(suspect.amount, input.gross, 0)) reasons.push(`not exactly ${input.gross.toFixed(2)}`);
      }
      if (!client.known) reasons.push("its client could not be read");
      else if (conflictingClient(supplierId, client.client)) reasons.push(`its client is another party (client ${client.client})`);
      else if (client.client !== supplierId) reasons.push("it has no client, only a title naming the supplier");
      const verified = suspect.amount !== null && readAmountsWithinCents(suspect.amount, input.gross, 0) &&
        suspect.day_distance <= RECEIPT_COMPANY_PAYMENT_WINDOW_DAYS && client.known && client.client === supplierId;
      add("journal", suspect.journal_id, verified, reasons.join("; "));
    }
  }

  if (supplierId !== undefined && input.date && input.gross !== undefined) {
    for (const match of findDuplicateInvoices([...input.purchaseInvoices], supplierId, input.invoiceNumber ?? "", input.date, input.gross, input.currency)) {
      if (match.reason === "supplier_invoice_number") {
        add("purchase_invoice", match.invoice_id, true, "same supplier and number");
        continue;
      }
      const exact = match.gross_price !== undefined && readAmountsWithinCents(match.gross_price, input.gross, 0);
      const near = (dayDiff(match.create_date, input.date) ?? Infinity) <= RECEIPT_COMPANY_PAYMENT_WINDOW_DAYS;
      add("purchase_invoice", match.invoice_id, exact && near, exact && near
        ? `same supplier and amount, dated ${match.create_date}`
        : `same supplier, gross ${match.gross_price?.toFixed(2) ?? "unknown"} dated ${match.create_date ?? "unknown"} under another number`);
    }
  }

  const sorted = [...candidates.values()].sort((a, b) => (a.kind === b.kind ? a.id - b.id : a.kind === "purchase_invoice" ? -1 : 1));
  return { candidates: sorted, unavailable };
}

const describe = (candidate: TicketBookingCandidate) =>
  `${candidate.kind === "purchase_invoice" ? "purchase invoice" : "journal"} ${candidate.id} (${candidate.reasons.join("; ")})`;

/**
 * The hold advice for a ticket: a verified booking replaces `ask` (never book it again); weaker candidates are listed
 * for comparison and keep `ask`; checks that could not run are named.
 */
export function ticketBookingAdvice(found: TicketExistingBooking | undefined, ask: string): string {
  const verified = found?.candidates.filter(candidate => candidate.verified) ?? [];
  const weak = found?.candidates.filter(candidate => !candidate.verified) ?? [];
  const parts: string[] = [];
  if (verified.length > 0) {
    parts.push(`This ticket appears to be booked already: ${verified.map(describe).join("; ")}. ` +
      "Do not book it again; check that entry, and attach this file to it if it has none.");
  }
  if (weak.length > 0) {
    parts.push(`Possible match${weak.length > 1 ? "es" : ""}, not proven to be this ticket: ${weak.map(describe).join("; ")}. ` +
      `Compare ${weak.length > 1 ? "them" : "it"} with this ticket before booking or skipping it, and attach this file only to an entry that is this ticket.`);
  }
  if (found && found.unavailable.length > 0) {
    parts.push(`Not checked: ${found.unavailable.join(" and ")} could not be read, so it may already be booked; check before booking it.`);
  }
  if (verified.length === 0) parts.push(ask);
  return parts.join(" ");
}
