import { bankTransactionDirection } from "../bank-transaction-direction.js";
import { salaryPaymentEvidence } from "../banking/salary-payment.js";
import { normalizeCompanyName } from "../company-name.js";
import { documentWords, loadDocumentEntries } from "../ee-documents.js";
import { isPayerlessTravelTicket, type ReceiptClassification } from "../tools/receipt-extraction.js";
import { RECEIPT_COMPANY_PAYMENT_WINDOW_DAYS } from "../ledger-evidence/windows.js";
import { assessTravelTicketWording, type TravelTicketWordingOutcome } from "../travel-ticket-wording.js";
import { readAmountsWithinCents } from "../money-cents.js";
import { isInvalidatedPurchaseInvoice, normalizeInvoiceNumberForComparison } from "../purchase-invoice-status.js";
import { isProjectTransaction } from "../transaction-status.js";
import type { Client, PurchaseInvoice, Transaction } from "../types/api.js";
import { dayDiff } from "./term-days.js";
import {
  completeReferences, documentTicketReferences, sameSeriesOtherNumber, textTicketReferences, ticketFieldText, type TicketReference,
} from "./ticket-references.js";

/** The one company bank row that proves a travel ticket was paid by the company (bound into the batch plan). */
export interface CompanyPaymentEvidence {
  transaction_id: number;
  date: string;
  amount: number;
}

/**
 * How the one row qualified as proof: it carries a complete reference printed on this ticket, or it names only the
 * supplier (its client or name) and no claimant, conflicting invoice number, link or other ticket reference stands.
 */
export type CompanyPaymentBasis = "ticket_reference" | "supplier_only";

export type CompanyPaidTicketDecision =
  | { kind: "company_paid"; evidence: CompanyPaymentEvidence; basis: CompanyPaymentBasis; references: string[] }
  | { kind: "salary_payment"; transaction_id: number }
  /** Several rows fit: the paying row is not proven. */
  | { kind: "ambiguous"; transaction_ids: number[] }
  /**
   * The one fitting row may already pay another live purchase invoice of this supplier (same gross and currency,
   * dated within the window of the row, unpaid or linked to the row): an earlier run's ticket left the row PROJECT.
   */
  | { kind: "claimed"; transaction_id: number; invoice_ids: number[] }
  /**
   * The one fitting row contradicts this ticket: its client is another party, or its text carries the number of
   * another live purchase invoice or a ticket/basket/order number this ticket does not print.
   */
  | { kind: "contradicted"; transaction_id: number; other_client_id?: number; other_invoice_ids?: number[]; other_reference?: true }
  | { kind: "no_evidence"; reason: "no_supplier_history" | "no_bank_row" | "supplier_unresolved" };

const nameWords = (text?: string | null) => normalizeCompanyName(text, { stripNonAlphanumeric: true }).split(" ").filter(Boolean);

/**
 * The complete references a bank row carries (its description's narrative and, read on its own, its reference field,
 * by the one reader, `ticket-references.ts`): the same values decide whether the row qualifies and whether it is vetoed.
 */
const rowReferences = (transaction: Transaction) => [
  ...completeReferences(textTicketReferences(transaction.description, "description")),
  ...completeReferences(textTicketReferences(transaction.ref_number, "reference")),
];

/** The labelled ticket, basket and order numbers a ticket prints, whole as printed. */
export function labelledTicketIdentifiers(text: string | null | undefined): string[] {
  return completeReferences(documentTicketReferences(text)).filter(reference => reference.role !== "number").map(reference => reference.value);
}

/** The row names this ticket: one of its complete references is printed on the ticket. */
const rowNamesTicket = (references: readonly TicketReference[], ticketKeys: ReadonlySet<string>) =>
  references.some(reference => ticketKeys.has(reference.key));

/**
 * The row (or an entry's title or number) names another ticket: a labelled ticket, basket or order number (also a bare "Pilet 2603200002") this ticket
 * does not print, or another number of the same series as one it prints ("260320-001" for "260320-002").
 */
export function rowNamesOtherTicket(references: readonly TicketReference[], ticket: readonly TicketReference[], ticketKeys: ReadonlySet<string>): boolean {
  return references.some(reference => !ticketKeys.has(reference.key) &&
    (reference.role !== "number" || ticket.some(printed => sameSeriesOtherNumber(reference, printed))));
}

/**
 * `text` carries the supplier's first two name words in order, legal form removed (a card row reads
 * "Lux Express 2612…" for "AS Lux Express Estonia"; a one-word name needs at least 4 letters).
 */
export function textNamesSupplier(text: string | null | undefined, supplier: Pick<Client, "name">): boolean {
  const key = nameWords(supplier.name).slice(0, 2);
  if (key.length === 0 || key.join(" ").length < 4) return false;
  const words = nameWords(text);
  return words.some((_, start) => key.every((word, offset) => words[start + offset] === word));
}

/**
 * The row names the supplier or this ticket: its client is the supplier; its counterparty name or description
 * names the supplier (`textNamesSupplier`); or its description or reference carries an identifier printed on the
 * ticket (a bank-link payment names the basket number, which differs from the ticket number).
 */
function rowNamesSupplier(transaction: Transaction, supplier: Client, ticketKeys: ReadonlySet<string>): boolean {
  if (supplier.id !== undefined && transaction.clients_id === supplier.id) return true;
  if (rowNamesTicket(rowReferences(transaction), ticketKeys)) return true;
  return [transaction.bank_account_name, ticketFieldText(transaction.description, "description")].some(text => textNamesSupplier(text, supplier));
}

/** "Arve" on a ticket (including in its filename) does not identify who paid. This additional
 * proof requirement stays in force even if the supplier knowledge is disabled or unreadable. */
export function hasTravelTicketLayout(text: string): boolean {
  const words = " " + documentWords(text) + " ";
  return words.includes(" sõidupilet ") ||
    (words.includes(" pileti nr ") && (words.includes(" reisi kokkuvõte ") || words.includes(" ostukorvi nr ")));
}

let ticketMarkerSets: string[][] | undefined;
/** The shipped knowledge's travel-ticket marker sets (an unreadable knowledge base adds none; the generic words stay). */
function knowledgeTicketMarkers(): string[][] {
  if (ticketMarkerSets) return ticketMarkerSets;
  try {
    ticketMarkerSets = loadDocumentEntries().filter(entry => entry.kind === "travel_ticket")
      .map(entry => entry.markers.map(marker => " " + documentWords(marker) + " "));
  } catch {
    ticketMarkerSets = [];
  }
  return ticketMarkerSets;
}

/** The one reading of a document for ticket intake: travel ticket, ticket label to review, or ordinary. */
export interface TravelTicketAssessment {
  /** A travel ticket or an ambiguous ticket label: its payer must be proven before it is booked. */
  readonly isTicket: boolean;
  readonly outcome: TravelTicketWordingOutcome;
  readonly reason: string;
}

/**
 * The document's ticket reading, whatever it is classified as or its file is called: the wording
 * (`assessTravelTicketWording`: headings and trip evidence first; an Estonian ticket label without a trip is
 * ambiguous; an invoice billing a service by the hour is ordinary), every marker of a shipped travel-ticket layout, or
 * the classifier's payerless-ticket reading (which can only add a ticket, never remove one).
 */
export function assessTravelTicketDocument(text: string | undefined, fileName: string): TravelTicketAssessment {
  const wording = assessTravelTicketWording(text ?? "");
  if (wording.outcome === "travel") return { isTicket: true, outcome: "travel", reason: wording.reason };
  const words = " " + documentWords(text ?? "") + " ";
  if (knowledgeTicketMarkers().some(markers => markers.length > 0 && markers.every(phrase => words.includes(phrase)))) {
    return { isTicket: true, outcome: "travel", reason: "known_ticket_layout" };
  }
  if (wording.outcome === "ambiguous") return { isTicket: true, outcome: "ambiguous", reason: wording.reason };
  if (hasTravelTicketLayout(text ?? "")) return { isTicket: true, outcome: "travel", reason: "ticket_layout" };
  const serviceInvoice = wording.reason === "hourly_service_invoice" || wording.reason === "it_support_invoice";
  if (!serviceInvoice && isPayerlessTravelTicket(text ?? fileName, fileName)) {
    return { isTicket: true, outcome: "ambiguous", reason: "payerless_ticket_words" };
  }
  return { isTicket: false, outcome: "ordinary", reason: wording.reason };
}

/** The text reads as a travel ticket (or an ambiguous ticket label) by the one document reading. */
export function travelTicketEvidence(text: string | undefined): boolean {
  return assessTravelTicketDocument(text, "").isTicket;
}

/** A travel ticket whose payer only company bank evidence (or the owner) can prove (`assessTravelTicketDocument`). */
export function isTravelTicketDocument(text: string | undefined, fileName: string): boolean {
  return assessTravelTicketDocument(text, fileName).isTicket;
}

/**
 * A travel ticket whose payer needs company bank proof in receipt_batch: `payerless` when it names no payer and
 * reads as an owner's expense or unclassifiable (the batch books it as a purchase only on that proof); `invoice`
 * when it reads as an invoice but is a ticket (`travelTicketEvidence`: "Sõidupilet/Arve", or "Ticket No" with a
 * journey under an invoice heading). Undefined otherwise: the batch holds a ticket read as an owner's receipt by
 * that classification.
 */
export function travelTicketPayerCheck(
  classification: ReceiptClassification,
  text: string | undefined,
  fileName: string,
): "payerless" | "invoice" | undefined {
  if ((classification === "owner_paid_expense_reimbursement" || classification === "unclassifiable") &&
    isPayerlessTravelTicket(text ?? fileName, fileName)) return "payerless";
  if (classification === "purchase_invoice" && assessTravelTicketDocument(text, fileName).isTicket) return "invoice";
  return undefined;
}

/** The single-document prepare's travel-ticket codes: one named set, shared by the operation and the guided façade. */
export const TRAVEL_TICKET_CODES = {
  /** Blocker: no company bank payment proves the ticket and the owner has not confirmed the company paid it. */
  payerUnproven: "travel_ticket_payer_unproven",
  /** Warning: the owner confirmed the company paid it (company_paid_ticket_confirmed=true). */
  payerConfirmed: "travel_ticket_payer_confirmed",
  /** Warning: the one company bank payment that proves it. */
  companyPayment: "travel_ticket_company_payment",
  /** Refusal on a document writer without the payer rule (the PDF tool, the verified-reading path). */
  needsPrepare: "travel_ticket_needs_prepare",
} as const;

/**
 * The plain refusal for a travel ticket on the verified-reading path of process_accounting_document: the ticket is
 * booked through the same tool's prepare, which checks the company's bank payment and takes the owner's confirmation
 * when it is not proven.
 */
/**
 * The refusal of create_purchase_invoice_from_pdf (standard and full profiles) for a travel ticket. It names routes that
 * exist on those profiles: receipt_batch, which books the ticket on a company bank payment, and, once the owner confirms
 * the company paid it, create_purchase_invoice plus attach_document (or process_accounting_document where available).
 */
export const TRAVEL_TICKET_PDF_REFUSAL_MESSAGE =
  "Travel ticket: this tool cannot check who paid it, so nothing was written. Import the company's bank statement and book it " +
  "with receipt_batch: it books the ticket as the company's purchase only when one company bank payment proves it. If the owner " +
  "confirms the company paid it, create the purchase invoice with create_purchase_invoice and attach this file with attach_document " +
  "(where process_accounting_document is available, its mode='prepare' takes that confirmation as company_paid_ticket_confirmed=true). " +
  "If the owner paid it, book it as an owner expense instead.";

export const TRAVEL_TICKET_NEEDS_PREPARE_MESSAGE =
  "Travel ticket: this path cannot check who paid it, so nothing was written. Book it with process_accounting_document " +
  "mode='prepare' (without document reading): it looks for the company's bank payment and, when none proves it, asks the owner " +
  "to confirm the company paid it (company_paid_ticket_confirmed=true). If the owner paid it, book it as an owner expense instead.";

/** The plain heading of every travel-ticket hold whose payer is not proven. */
export const TRAVEL_TICKET_PAYER_UNPROVEN = "Travel ticket: no proof yet of who paid it.";

/** Why the payer is not proven, as one or two plain sentences (undefined decision: the fields could not be read). */
export function travelTicketPayerReason(decision: Exclude<CompanyPaidTicketDecision, { kind: "company_paid" }> | undefined): string {
  switch (decision?.kind) {
    case "salary_payment":
      return `Bank transaction ${decision.transaction_id} looks like a salary payment.`;
    case "ambiguous":
      return `Bank transactions ${decision.transaction_ids.join(", ")} all fit its amount and supplier, so it is not clear which one paid it.`;
    case "claimed":
      return `Bank transaction ${decision.transaction_id} fits its amount and supplier, but purchase invoice(s) ${decision.invoice_ids.join(", ")} ` +
        "of the same supplier and amount, dated near that payment, may already be paid by it (one payment cannot prove two tickets). " +
        "Check which ticket that payment was for.";
    case "contradicted":
      return `Bank transaction ${decision.transaction_id} fits its amount, but ` +
        (decision.other_client_id !== undefined ? `it belongs to another client (client ${decision.other_client_id})`
          : decision.other_invoice_ids?.length ? `it names the number of purchase invoice(s) ${decision.other_invoice_ids.join(", ")}`
            : "it names another ticket, basket or order number (one this ticket does not print, or only partly equal to its number)") +
        ", so it does not prove this ticket.";
    case "no_evidence":
      return decision.reason === "no_supplier_history"
        ? "Its supplier has no confirmed purchase invoices in this company."
        : decision.reason === "supplier_unresolved"
          ? "Its supplier could not be identified, so its payments could not be looked for."
          : "No unmatched company bank payment of this amount names its supplier or this ticket.";
    default:
      return "The fields needed to look for its company payment could not be read.";
  }
}

/** The warning for a ticket the owner confirmed the company paid, when bank records do not show it. */
export function travelTicketOwnerConfirmedNote(reason: string): string {
  return "Travel ticket: the owner confirmed the company paid it (company_paid_ticket_confirmed=true). " +
    `We could not verify this from bank records: ${reason}`;
}

/** The note for a ticket the company bank row proves as the company's purchase. */
export function travelTicketCompanyPaidNote(evidence: CompanyPaymentEvidence): string {
  return "Travel ticket, treated as the company's purchase: its supplier has confirmed purchase invoices here and bank transaction " +
    `${evidence.transaction_id} (${evidence.amount.toFixed(2)}, ${evidence.date}) is the one unmatched company payment of this amount naming that supplier or this ticket.`;
}

/**
 * A travel ticket without invoice words or a payment line cannot say who paid it, so it is read as the owner's
 * expense. It is the company's purchase only when (a) the supplier already has confirmed purchase invoices in this
 * company and (b) exactly one unmatched (PROJECT) outgoing row of the batch's company bank account, not used by an
 * earlier file, has the ticket's exact gross and currency, names the supplier or an identifier printed on the ticket
 * and is dated within
 * RECEIPT_COMPANY_PAYMENT_WINDOW_DAYS of the ticket. Two or more such rows, or none, prove nothing. The one row is
 * `claimed` (held) when another live purchase invoice of the supplier with the same gross and currency, dated within
 * that window of the row, is not paid or is linked to it: an earlier run's ticket created on the row left it PROJECT, so
 * one payment would back two invoices. An invoice with this ticket's own number is not a claimant (a re-run of the
 * same ticket reaches the duplicate check), and a row naming an identifier printed on this ticket is never claimed
 * (it pays this ticket; two online tickets of one week each have their own bank-link row).
 */
export function companyPaidTicketDecision(input: {
  supplier: Client;
  purchaseInvoices: readonly PurchaseInvoice[];
  bankTransactions: readonly Transaction[];
  consumedTransactionIds: ReadonlySet<number>;
  gross: number;
  currency: string | undefined;
  date: string;
  /** The ticket's text: identifiers printed on it (ticket, basket or order number). */
  documentText?: string;
  /** The ticket's own number: an invoice carrying it is this ticket, not another claimant of the row. */
  invoiceNumber?: string;
}): CompanyPaidTicketDecision {
  const { supplier } = input;
  const hasHistory = supplier.id !== undefined && input.purchaseInvoices.some(invoice =>
    invoice.clients_id === supplier.id && invoice.status === "CONFIRMED" && !isInvalidatedPurchaseInvoice(invoice));
  if (!hasHistory) return { kind: "no_evidence", reason: "no_supplier_history" };
  const currency = (input.currency ?? "EUR").trim().toUpperCase();
  // One reading of the ticket and of each row: the same complete references qualify, veto and prove.
  const ticket = completeReferences(documentTicketReferences(input.documentText, input.invoiceNumber));
  const ticketKeys = new Set(ticket.map(reference => reference.key));
  // Every eligible contender is counted before any veto, in a stable order.
  const rows = input.bankTransactions.filter(transaction =>
    transaction.id !== undefined && !input.consumedTransactionIds.has(transaction.id) &&
    isProjectTransaction(transaction) && transaction.is_deleted !== true &&
    bankTransactionDirection(transaction) === "outgoing" &&
    (transaction.cl_currencies_id ?? "EUR").trim().toUpperCase() === currency &&
    readAmountsWithinCents(transaction.amount, input.gross, 0) &&
    (dayDiff(transaction.date, input.date) ?? Infinity) <= RECEIPT_COMPANY_PAYMENT_WINDOW_DAYS &&
    rowNamesSupplier(transaction, supplier, ticketKeys));
  if (rows.length === 0) return { kind: "no_evidence", reason: "no_bank_row" };
  if (rows.length > 1) return { kind: "ambiguous", transaction_ids: rows.map(row => row.id!).sort((a, b) => a - b) };
  const row = rows[0]!;
  const rowId = row.id!;
  // Vetoes before any success, so a reference to this ticket cannot outrank a competing claim.
  if (salaryPaymentEvidence(row).explicitSalary) return { kind: "salary_payment", transaction_id: rowId };
  if (supplier.id !== undefined && typeof row.clients_id === "number" && row.clients_id !== supplier.id) {
    return { kind: "contradicted", transaction_id: rowId, other_client_id: row.clients_id };
  }
  const references = rowReferences(row);
  // Invoice-number equality keeps its own rule (`normalizeInvoiceNumberForComparison`), applied to the row's complete values.
  const ownNumber = normalizeInvoiceNumberForComparison(input.invoiceNumber);
  const rowNumbers = new Set(references.map(reference => normalizeInvoiceNumberForComparison(reference.value)));
  const live = input.purchaseInvoices.filter(invoice => invoice.id !== undefined && !isInvalidatedPurchaseInvoice(invoice));
  // Only this supplier's invoice with this ticket's own number is this ticket (a re-run reaches the duplicate check);
  // another supplier's invoice with the same number is another purchase.
  const notThisTicket = (invoice: PurchaseInvoice) =>
    !(ownNumber && invoice.clients_id === supplier.id && normalizeInvoiceNumberForComparison(invoice.number) === ownNumber);
  const ids = (invoices: readonly PurchaseInvoice[]) => invoices.map(invoice => invoice.id!).sort((a, b) => a - b);
  const linked = (invoice: PurchaseInvoice) => invoice.transactions?.includes(rowId) === true;
  // A live invoice (any supplier) whose whole number the row carries, or another supplier's invoice the row is linked to.
  const otherInvoices = live.filter(invoice => notThisTicket(invoice) &&
    (rowNumbers.has(normalizeInvoiceNumberForComparison(invoice.number)) || (invoice.clients_id !== supplier.id && linked(invoice))));
  if (otherInvoices.length > 0) return { kind: "contradicted", transaction_id: rowId, other_invoice_ids: ids(otherInvoices) };
  // An actual link to another purchase of this supplier vetoes before any reference success: one payment, one purchase.
  const linkedPurchases = live.filter(invoice => notThisTicket(invoice) && invoice.clients_id === supplier.id && linked(invoice));
  if (linkedPurchases.length > 0) return { kind: "claimed", transaction_id: rowId, invoice_ids: ids(linkedPurchases) };
  if (rowNamesOtherTicket(references, ticket, ticketKeys)) return { kind: "contradicted", transaction_id: rowId, other_reference: true };
  const evidence = { transaction_id: rowId, date: row.date, amount: row.amount };
  // A complete, uncontested reference printed on this ticket (a bank-link payment's basket number) is this ticket's own.
  const matched = references.filter(reference => ticketKeys.has(reference.key)).map(reference => reference.key);
  if (matched.length > 0) return { kind: "company_paid", evidence, basis: "ticket_reference", references: [...new Set(matched)].sort() };
  const claimants = live.filter(invoice =>
    invoice.clients_id === supplier.id && notThisTicket(invoice) &&
    (invoice.cl_currencies_id ?? "EUR").trim().toUpperCase() === currency &&
    invoice.gross_price !== undefined && readAmountsWithinCents(invoice.gross_price, input.gross, 0) &&
    (dayDiff(invoice.create_date, row.date) ?? Infinity) <= RECEIPT_COMPANY_PAYMENT_WINDOW_DAYS &&
    // Not PAID (unpaid, partly paid or no status) is open; a PAID one counts only when it is linked to this row.
    (invoice.payment_status !== "PAID" || invoice.transactions?.includes(rowId) === true));
  if (claimants.length > 0) return { kind: "claimed", transaction_id: rowId, invoice_ids: ids(claimants) };
  return { kind: "company_paid", evidence, basis: "supplier_only", references: [] };
}
