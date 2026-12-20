import { checkIntakeCashDuplicates } from "../bank-posting-duplicate-guard.js";
import { checkJournalReferences } from "../journal-reference-scan.js";
import { RECEIPT_COMPANY_PAYMENT_WINDOW_DAYS } from "../ledger-evidence/windows.js";
import { readAmountsWithinCents } from "../money-cents.js";
import { extractOrderReferences } from "../tools/receipt-extraction.js";
import { findDuplicateInvoices } from "../tools/receipt-inbox-matching.js";
import { isInvalidatedPurchaseInvoice } from "../purchase-invoice-status.js";
import type { AccountDimension, BankAccount, Client, Journal, PurchaseInvoice } from "../types/api.js";
import { isWholeTicketIdentifier, labelledTicketIdentifiers, textNamesSupplier } from "./company-paid-ticket.js";
import { corroboratedNumberMatch } from "./duplicate-corroboration.js";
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
 * Only a verified identity says "already booked": a whole ticket, basket or order number (never a short number or a
 * fragment) in the title or reference of the supplier's own entry of a purchase kind whose amount and date agree where
 * readable, or a purchase invoice the batch's duplicate-skip rule corroborates (`corroboratedNumberMatch`). The same
 * supplier, amount and date without such a number is only a possible match: two tickets of one price are often
 * bought in the same week. Every weaker candidate is listed with its reasons for comparison. A check that could not
 * run is named, never read as "no match". Advisory: it never lifts or adds a hold.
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

/** Why a purchase invoice carrying the ticket's number may not be this ticket (empty: it fits). */
function purchaseInvoiceConflicts(
  invoice: PurchaseInvoice | undefined,
  supplierId: number | undefined,
  input: TicketExistingBookingInput,
  currency: string,
): string[] {
  if (!invoice) return ["the invoice could not be read"];
  if (supplierId === undefined) return ["this ticket's supplier is not identified, so it cannot be compared"];
  if (invoice.clients_id !== supplierId) return [`belongs to another client (client ${invoice.clients_id ?? "none"})`];
  const reasons: string[] = [];
  if (isInvalidatedPurchaseInvoice(invoice)) reasons.push("it is invalidated");
  if ((invoice.cl_currencies_id ?? "EUR").trim().toUpperCase() !== currency) reasons.push(`its currency is ${invoice.cl_currencies_id}`);
  if (input.gross !== undefined && (invoice.gross_price === undefined || !readAmountsWithinCents(invoice.gross_price, input.gross, 0))) {
    reasons.push(`its gross is ${invoice.gross_price?.toFixed(2) ?? "unknown"}, not ${input.gross.toFixed(2)}`);
  }
  return reasons;
}

// Journals that can book a ticket: a manual entry or a bank row's registration (a purchase invoice is checked as one).
const TICKET_BOOKING_JOURNAL_TYPES = new Set(["ENTRY", "TRANSACTION"]);

/** Why a journal carrying the ticket's number may not be this ticket (empty: it fits). */
function journalConflicts(journal: Journal | undefined, input: TicketExistingBookingInput, supplierId: number | undefined): string[] {
  if (!journal) return ["the journal could not be read"];
  if (supplierId === undefined || !input.supplier) return ["this ticket's supplier is not identified, so it cannot be compared"];
  if (conflictingClient(supplierId, journal.clients_id)) return [`belongs to another client (client ${journal.clients_id})`];
  const reasons: string[] = [];
  if (journal.operation_type && !TICKET_BOOKING_JOURNAL_TYPES.has(journal.operation_type)) {
    reasons.push(`it is an entry of another kind (${journal.operation_type})`);
  }
  if (journal.clients_id !== supplierId && !textNamesSupplier(journal.title, input.supplier)) reasons.push("it names neither this supplier nor its client");
  const distance = input.date && journal.effective_date ? dayDiff(journal.effective_date, input.date) : undefined;
  if (distance !== undefined && distance > RECEIPT_COMPANY_PAYMENT_WINDOW_DAYS) reasons.push(`it is dated ${journal.effective_date}`);
  return reasons;
}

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
  const currency = (input.currency ?? "EUR").trim().toUpperCase();

  let journalRows: Map<number, Journal> | undefined;
  const journalRow = async (journalId: number) => {
    if (journalRows === undefined) {
      journalRows = new Map();
      try {
        for (const journal of await api.journals.listAll()) if (journal.id !== undefined) journalRows.set(journal.id, journal);
      } catch { /* unknown journal: never verified */ }
    }
    return journalRows.get(journalId);
  };

  // A reference hit names this ticket only on a whole ticket, basket or order number (never a short number or a
  // fragment) in an entry that fits it: the supplier's own entry of a purchase kind, its amount and date agreeing
  // where they can be read. Anything less is a possible match, listed with its reasons.
  const rawText = input.rawText ?? "";
  const referenceScan = await checkJournalReferences(api, [input.invoiceNumber, ...extractOrderReferences(rawText), ...labelledTicketIdentifiers(rawText)]);
  if (!referenceScan.scan_available) unavailable.push("the journals carrying its ticket or basket number");
  for (const hit of referenceScan.hits) {
    const whole = isWholeTicketIdentifier(hit.reference);
    const reasons = [`carries ${whole ? "its ticket or basket number" : `the number ${hit.reference}, too short to identify one ticket`}`];
    if (hit.purchase_invoice_id !== undefined) {
      const invoice = input.purchaseInvoices.find(row => row.id === hit.purchase_invoice_id);
      reasons.push(...purchaseInvoiceConflicts(invoice, supplierId, input, currency));
      add("purchase_invoice", hit.purchase_invoice_id, whole && reasons.length === 1, reasons.join("; "));
      continue;
    }
    const journal = await journalRow(hit.journal_id);
    reasons.push(...journalConflicts(journal, input, supplierId));
    add("journal", hit.journal_id, whole && reasons.length === 1, reasons.join("; "));
  }

  // The same supplier and amount near its date is never proof on its own: two tickets of one price are often bought
  // in the same week. These are listed for comparison only.
  if (input.supplier && input.gross !== undefined && input.date && currency === "EUR") {
    const cash = await checkIntakeCashDuplicates(api, { grossAmountEur: input.gross, invoiceDate: input.date });
    if (!cash.scan_available) unavailable.push("the bank payments booked near its date");
    for (const suspect of cash.suspects) {
      if (suspect.operation_type === "PURCHASE_INVOICE") continue;
      const journal = await journalRow(suspect.journal_id);
      const namesSupplier = textNamesSupplier(suspect.journal_title, input.supplier);
      const ofSupplier = (journal !== undefined && supplierId !== undefined && journal.clients_id === supplierId) || namesSupplier;
      if (!ofSupplier) continue;
      const reasons: string[] = [];
      if (suspect.amount === null) reasons.push("a bank payment near its date whose EUR amount could not be read");
      else {
        reasons.push(`a bank payment of ${suspect.amount.toFixed(2)} on ${suspect.date}`);
        if (!readAmountsWithinCents(suspect.amount, input.gross, 0)) reasons.push(`not exactly ${input.gross.toFixed(2)}`);
      }
      if (journal === undefined) reasons.push("its client could not be read");
      else if (conflictingClient(supplierId, journal.clients_id)) reasons.push(`its client is another party (client ${journal.clients_id})`);
      else if (journal.clients_id !== supplierId) reasons.push("it has no client, only a title naming the supplier");
      reasons.push("no ticket or basket number ties it to this ticket");
      add("journal", suspect.journal_id, false, reasons.join("; "));
    }
  }

  // A purchase invoice of the same supplier: the same number is this ticket only when fully corroborated (the batch's
  // duplicate-skip rule: one live invoice with that number, same date, currency and gross); the same amount and date
  // under another number is a possible match.
  if (supplierId !== undefined && input.date && input.gross !== undefined) {
    const corroborated = corroboratedNumberMatch(input.purchaseInvoices, supplierId, {
      ...(input.invoiceNumber ? { invoiceNumber: input.invoiceNumber } : {}),
      date: input.date, currency, gross: input.gross,
    });
    for (const match of findDuplicateInvoices([...input.purchaseInvoices], supplierId, input.invoiceNumber ?? "", input.date, input.gross, input.currency)) {
      if (match.reason === "supplier_invoice_number") {
        const verified = corroborated?.id === match.invoice_id;
        add("purchase_invoice", match.invoice_id, verified, verified
          ? "same supplier, number, date and amount"
          : `same supplier and number, but gross ${match.gross_price?.toFixed(2) ?? "unknown"} dated ${match.create_date ?? "unknown"}` +
            " (a reused number, or not this ticket's date and amount)");
        continue;
      }
      add("purchase_invoice", match.invoice_id, false,
        `same supplier, gross ${match.gross_price?.toFixed(2) ?? "unknown"} dated ${match.create_date ?? "unknown"} under another number`);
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
