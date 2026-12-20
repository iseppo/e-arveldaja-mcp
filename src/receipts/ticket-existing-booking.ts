import { checkIntakeCashDuplicates } from "../bank-posting-duplicate-guard.js";
import { checkJournalReferences } from "../journal-reference-scan.js";
import { RECEIPT_COMPANY_PAYMENT_WINDOW_DAYS } from "../ledger-evidence/windows.js";
import { readAmountsWithinCents } from "../money-cents.js";
import { extractOrderReferences } from "../tools/receipt-extraction.js";
import { findDuplicateInvoices } from "../tools/receipt-inbox-matching.js";
import { verifiedPostingEurAmount } from "../account-postings.js";
import { isInvalidatedPurchaseInvoice } from "../purchase-invoice-status.js";
import type { AccountDimension, BankAccount, Client, Journal, PurchaseInvoice } from "../types/api.js";
import { labelledTicketIdentifiers, textNamesSupplier } from "./company-paid-ticket.js";
import { completeReferences, isWholeTicketReference, textTicketReferences, ticketReferenceKey } from "./ticket-references.js";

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
 * fragment, on either side) in the title or reference of the supplier's own entry of a purchase kind, or a purchase
 * invoice the batch's duplicate-skip rule corroborates (`corroboratedNumberMatch`); and no check found a conflicting
 * date, amount, currency or client for that entry (a conflict found by any check vetoes the match). The same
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
  const distance = input.date && invoice.create_date ? dayDiff(invoice.create_date, input.date) : undefined;
  if (input.date && (distance === undefined || distance > RECEIPT_COMPANY_PAYMENT_WINDOW_DAYS)) {
    reasons.push(`it is dated ${invoice.create_date ?? "unknown"}, not near ${input.date}`);
  }
  return reasons;
}

// Journals that can book a ticket: a manual entry or a bank row's registration (a purchase invoice is checked as one).
const TICKET_BOOKING_JOURNAL_TYPES = new Set(["ENTRY", "TRANSACTION"]);

/** The EUR total a journal debits, or undefined when it cannot be read (no postings, an unvalued foreign posting). */
function journalDebitEur(journal: Journal | undefined): number | undefined {
  const postings = journal?.postings?.filter(posting => posting.is_deleted !== true && posting.type === "D") ?? [];
  if (!journal || postings.length === 0) return undefined;
  try {
    return postings.reduce((sum, posting) => sum + verifiedPostingEurAmount(posting, journal), 0);
  } catch {
    return undefined;
  }
}

/**
 * The facts one journal shows against the ticket, read once from its complete fields (never from the search hit
 * alone). `conflicts` contradict it; `missing` are the facts needed for "already booked" that could not be read.
 */
function journalFacts(
  journal: Journal | undefined,
  input: TicketExistingBookingInput,
  supplierId: number | undefined,
  currency: string,
  withPostings: Journal | undefined,
): { conflicts: string[]; missing: string[] } {
  if (!journal) return { conflicts: [], missing: ["the journal could not be read"] };
  if (supplierId === undefined || !input.supplier) return { conflicts: [], missing: ["this ticket's supplier is not identified, so it cannot be compared"] };
  if (conflictingClient(supplierId, journal.clients_id)) return { conflicts: [`belongs to another client (client ${journal.clients_id})`], missing: [] };
  const conflicts: string[] = [];
  const missing: string[] = [];
  if (!journal.operation_type) missing.push("its kind of entry could not be read");
  else if (!TICKET_BOOKING_JOURNAL_TYPES.has(journal.operation_type)) conflicts.push(`it is an entry of another kind (${journal.operation_type})`);
  if (journal.clients_id !== supplierId && !textNamesSupplier(journal.title, input.supplier)) conflicts.push("it names neither this supplier nor its client");
  const distance = input.date && journal.effective_date ? dayDiff(journal.effective_date, input.date) : undefined;
  if (!journal.effective_date || !input.date) missing.push("its date could not be compared");
  else if (distance === undefined || distance > RECEIPT_COMPANY_PAYMENT_WINDOW_DAYS) conflicts.push(`it is dated ${journal.effective_date}`);
  if (!journal.cl_currencies_id) missing.push("its currency could not be read");
  else if (journal.cl_currencies_id.trim().toUpperCase() !== currency) conflicts.push(`its currency is ${journal.cl_currencies_id}`);
  const debit = currency === "EUR" ? journalDebitEur(withPostings) : undefined;
  if (debit === undefined || input.gross === undefined) missing.push("its amount could not be read");
  else if (!readAmountsWithinCents(debit, input.gross, 0)) conflicts.push(`it books ${debit.toFixed(2)}, not ${input.gross.toFixed(2)}`);
  return { conflicts, missing };
}

type Gathered = {
  kind: TicketBookingCandidate["kind"]; id: number; reference?: "whole" | "partial" | "short"; partialOf?: string; notes: string[]; cash?: boolean;
};

export async function findTicketExistingBooking(
  api: {
    journals: { listAll(): Promise<Journal[]>; listAllWithPostings(): Promise<Journal[]> };
    readonly: { getBankAccounts(): Promise<BankAccount[]>; getAccountDimensions(): Promise<AccountDimension[]> };
  },
  input: TicketExistingBookingInput,
): Promise<TicketExistingBooking> {
  // The searches only find entries; each entry is then decided once, on its complete fields (ROOTCAUSE step 6).
  const gathered = new Map<string, Gathered>();
  const entry = (kind: Gathered["kind"], id: number) => {
    const key = `${kind}:${id}`;
    let found = gathered.get(key);
    if (!found) gathered.set(key, found = { kind, id, notes: [] });
    return found;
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
  let postedJournals: Map<number, Journal> | undefined;
  let postingsUnavailable = false;
  const journalWithPostings = async (journalId: number) => {
    if (postedJournals === undefined) {
      postedJournals = new Map();
      try {
        for (const journal of await api.journals.listAllWithPostings() ?? []) if (journal.id !== undefined) postedJournals.set(journal.id, journal);
      } catch {
        postingsUnavailable = true;
      }
    }
    return postedJournals.get(journalId);
  };

  // 1. Find. A registration journal of a purchase invoice stands for that invoice.
  const rawText = input.rawText ?? "";
  const searched = [input.invoiceNumber, ...extractOrderReferences(rawText), ...labelledTicketIdentifiers(rawText)];
  const ticketKeys = new Set(searched.filter((value): value is string => isWholeTicketReference(value)).map(ticketReferenceKey));
  const carriesTicket = (...texts: Array<string | null | undefined>) =>
    texts.some(text => completeReferences(textTicketReferences(text)).some(reference => ticketKeys.has(reference.key)));
  const referenceScan = await checkJournalReferences(api, searched);
  if (!referenceScan.scan_available) unavailable.push("the journals carrying its ticket or basket number");
  for (const hit of referenceScan.hits) {
    const found = hit.purchase_invoice_id !== undefined ? entry("purchase_invoice", hit.purchase_invoice_id) : entry("journal", hit.journal_id);
    const row = hit.purchase_invoice_id === undefined ? await journalRow(hit.journal_id) : undefined;
    const reference = !isWholeTicketReference(hit.reference) ? "short"
      : carriesTicket(row?.document_number ?? hit.document_number, row?.title ?? hit.title) ? "whole" : "partial";
    if (found.reference !== "whole") {
      found.reference = reference;
      if (reference !== "whole") found.partialOf = hit.reference;
    }
  }

  // The same supplier and amount near its date is never proof on its own: two tickets of one price are often bought
  // in the same week.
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
      const found = entry("journal", suspect.journal_id);
      found.notes.push(reasons.join("; "));
      found.cash = true;
    }
  }

  // A purchase invoice of the same supplier: the same number is this ticket only when fully corroborated (the batch's
  // duplicate-skip rule); the same amount and date under another number is a possible match.
  const corroborated = supplierId !== undefined && input.date && input.gross !== undefined
    ? corroboratedNumberMatch(input.purchaseInvoices, supplierId, {
      ...(input.invoiceNumber ? { invoiceNumber: input.invoiceNumber } : {}), date: input.date, currency, gross: input.gross,
    }) : undefined;
  if (supplierId !== undefined && input.date && input.gross !== undefined) {
    for (const match of findDuplicateInvoices([...input.purchaseInvoices], supplierId, input.invoiceNumber ?? "", input.date, input.gross, input.currency)) {
      entry("purchase_invoice", match.invoice_id).notes.push(match.reason === "supplier_invoice_number"
        ? (corroborated?.id === match.invoice_id ? "same supplier, number, date and amount"
          : `same supplier and number, but gross ${match.gross_price?.toFixed(2) ?? "unknown"} dated ${match.create_date ?? "unknown"}` +
            " (a reused number, or not this ticket's date and amount)")
        : `same supplier, gross ${match.gross_price?.toFixed(2) ?? "unknown"} dated ${match.create_date ?? "unknown"} under another number`);
    }
  }

  // 2. Decide each entry once.
  const decided: Array<{ kind: TicketBookingCandidate["kind"]; id: number; verified: boolean; reasons: string[] }> = [];
  for (const found of gathered.values()) {
    const reasons: string[] = [];
    if (found.reference === "whole") reasons.push("carries its ticket or basket number");
    else if (found.reference === "partial") reasons.push(`carries a number only partly equal to ${found.partialOf}`);
    else if (found.reference === "short") reasons.push(`carries the number ${found.partialOf}, too short to identify one ticket`);
    let verified: boolean;
    if (found.kind === "purchase_invoice") {
      const invoice = input.purchaseInvoices.find(row => row.id === found.id);
      const conflicts = purchaseInvoiceConflicts(invoice, supplierId, input, currency);
      verified = conflicts.length === 0 && (corroborated?.id === found.id || found.reference === "whole");
      reasons.push(...conflicts);
    } else {
      const facts = journalFacts(await journalRow(found.id), input, supplierId, currency,
        found.reference === "whole" ? await journalWithPostings(found.id) : undefined);
      verified = found.reference === "whole" && facts.conflicts.length === 0 && facts.missing.length === 0;
      if (found.reference !== undefined) reasons.push(...facts.conflicts, ...(found.reference === "whole" ? facts.missing : []));
      if (found.cash && found.reference !== "whole") {
        const last = found.notes.length - 1;
        found.notes[last] = `${found.notes[last]}; no ticket or basket number ties it to this ticket`;
      }
    }
    decided.push({ kind: found.kind, id: found.id, verified, reasons: [...dedupe(reasons.length > 0 ? [reasons.join("; ")] : []), ...found.notes] });
  }
  if (postingsUnavailable) unavailable.push("the amounts of the journals carrying its ticket or basket number");

  // Two entries that each fit completely compete: neither is "the" booking, both are compared.
  const fitting = decided.filter(candidate => candidate.verified);
  if (fitting.length > 1) {
    for (const candidate of fitting) {
      candidate.verified = false;
      candidate.reasons.push(`${fitting.length - 1 === 1 ? "another entry fits" : "other entries fit"} as well, so it is not clear which one books it`);
    }
  }
  const candidates = decided
    .map(candidate => ({ ...candidate, reasons: mergeReasons(candidate.reasons) }))
    .sort((a, b) => (a.kind === b.kind ? a.id - b.id : a.kind === "purchase_invoice" ? -1 : 1));
  return { candidates, unavailable };
}

const dedupe = (values: readonly string[]) => [...new Set(values)];
/** One entry's reasons as separate source phrases (the reference and its checks first). */
const mergeReasons = (reasons: readonly string[]) => dedupe(reasons.filter(reason => reason.length > 0));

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
      `Compare ${weak.length > 1 ? "them" : "it"} with this ticket before booking or skipping it.`);
  }
  if (found && found.unavailable.length > 0) {
    parts.push(`Not checked: ${found.unavailable.join(" and ")} could not be read, so it may already be booked; check before booking it.`);
  }
  if (verified.length === 0) parts.push(ask);
  return parts.join(" ");
}
