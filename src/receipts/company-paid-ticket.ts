import { bankTransactionDirection } from "../bank-transaction-direction.js";
import { salaryPaymentEvidence } from "../banking/salary-payment.js";
import { normalizeCompanyName } from "../company-name.js";
import { isValidEeRegistryCode, isValidIban } from "../document-identifiers.js";
import { documentWords, loadDocumentEntries } from "../ee-documents.js";
import { isPayerlessTravelTicket, type ReceiptClassification } from "../tools/receipt-extraction.js";
import { RECEIPT_COMPANY_PAYMENT_WINDOW_DAYS } from "../ledger-evidence/windows.js";
import { BASKET_OR_ORDER_LABEL, hasTravelTicketWording, TICKET_NUMBER_LABEL } from "../travel-ticket-wording.js";
import { readAmountsWithinCents } from "../money-cents.js";
import { isInvalidatedPurchaseInvoice, normalizeInvoiceNumberForComparison } from "../purchase-invoice-status.js";
import { isProjectTransaction } from "../transaction-status.js";
import type { Client, PurchaseInvoice, Transaction } from "../types/api.js";
import { dayDiff } from "./term-days.js";

/** The one company bank row that proves a travel ticket was paid by the company (bound into the batch plan). */
export interface CompanyPaymentEvidence {
  transaction_id: number;
  date: string;
  amount: number;
}

export type CompanyPaidTicketDecision =
  | { kind: "company_paid"; evidence: CompanyPaymentEvidence }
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

// An EU (or UK / Swiss) VAT number: country prefix directly followed by digits.
const VAT_NUMBER_RE = /^(?:AT|BE|BG|CY|CZ|DE|DK|EE|EL|ES|FI|FR|HR|HU|IE|IT|LT|LU|LV|MT|NL|PL|PT|RO|SE|SI|SK|XI|GB|CHE)\d/i;
// A phone label, or an international "+", right before the number on its line.
const PHONE_CONTEXT_RE = /(?:\+\s*|(?:tel|telefon|phone|mob|mobiil|gsm)\.?\s*:?\s*\+?\s*)(?:\d{1,4}[\s-]+)?$/i;

/** An Estonian personal code (isikukood): 11 digits, century/sex digit 1-6, mod-11 check digit. */
function isEstonianPersonalCode(token: string): boolean {
  if (!/^[1-6]\d{10}$/.test(token)) return false;
  const digits = [...token].map(Number);
  const checkWith = (weights: number[]) => weights.reduce((sum, weight, index) => sum + weight * digits[index]!, 0) % 11;
  let check = checkWith([1, 2, 3, 4, 5, 6, 7, 8, 9, 1]);
  if (check === 10) check = checkWith([3, 4, 5, 6, 7, 8, 9, 1, 2, 3]) % 10;
  return check === digits[10];
}

/**
 * A token that identifies a party or an account, not a ticket: an Estonian registry code, a VAT number, an IBAN,
 * a personal code or a phone number (372-prefixed, or after "+" or a phone label). The supplier prints these on
 * every ticket, so they never tie a bank row to one ticket.
 */
function isPartyIdentifier(token: string, before: string): boolean {
  return isValidEeRegistryCode(token) || VAT_NUMBER_RE.test(token) ||
    (/^[A-Z]{2}\d{2}/i.test(token) && isValidIban(token)) || isEstonianPersonalCode(token) ||
    /^372\d{7,8}$/.test(token) || PHONE_CONTEXT_RE.test(before);
}

// A date ("2026-03-20", "20/03/2026") is no identifier, even with six digits.
const DATE_TOKEN_RE = /^(?:\d{4}[-/_]\d{1,2}[-/_]\d{1,2}|\d{1,2}[-/_]\d{1,2}[-/_]\d{4})$/;

/**
 * An identifier in its one consistent form, compared whole: upper case, separators (-, /, _) removed, so
 * "260320-001" and "260320/001" are one number and "260320-002" another (the suffix stays part of it).
 */
const identifierKey = (value: string) => value.toUpperCase().replace(/[-/_]/g, "");

/**
 * Identifier-like tokens in their printed form (at least 6 digits, a suffix after "-", "/" or "_" kept: "260320-001"),
 * never a date or a party identifier: a ticket's basket or order number in a bank-link payment's text.
 */
function identifierTokens(text?: string | null): string[] {
  const source = text ?? "";
  const tokens: string[] = [];
  for (const match of source.matchAll(/[\p{L}\p{N}]+(?:[-/_][\p{L}\p{N}]+)*/gu)) {
    const token = match[0];
    if ((token.match(/\d/g)?.length ?? 0) < 6 || DATE_TOKEN_RE.test(token)) continue;
    const before = source.slice(Math.max(0, match.index - 24), match.index).split("\n").pop() ?? "";
    if (!isPartyIdentifier(token, before) && !isPartyIdentifier(identifierKey(token), before)) tokens.push(token);
  }
  return tokens;
}

const LABELLED_VALUE = String.raw`\.?[:#\t ¦.-]*([A-Z0-9][A-Z0-9/_-]*)`;
// A ticket, basket or order number after its label (the labels shared with extraction and detection). Only these (and
// the ticket's own number) tie a bank row to one ticket: a customer number, a phone number or any other six-digit
// token printed on every ticket never does.
const TICKET_IDENTIFIER_RE = new RegExp(
  String.raw`(?<![\p{L}\d])(?:${TICKET_NUMBER_LABEL}|${BASKET_OR_ORDER_LABEL})` + LABELLED_VALUE, "giu");
// In a payment's description a bare "Pilet 2603200002" or "Ticket 2603200002" also names a ticket.
const ROW_TICKET_IDENTIFIER_RE = new RegExp(
  String.raw`(?<![\p{L}\d])(?:${TICKET_NUMBER_LABEL}|${BASKET_OR_ORDER_LABEL}|pileti?|ticket)` + LABELLED_VALUE, "giu");

function labelledIdentifiers(text: string | null | undefined, pattern: RegExp): string[] {
  const found = new Set<string>();
  for (const match of (text ?? "").matchAll(pattern)) {
    for (const token of identifierTokens(match[1])) found.add(token);
  }
  return [...found];
}

/** The labelled ticket, basket and order numbers in `text`, whole as printed (at least 6 digits, never a party identifier). */
export function labelledTicketIdentifiers(text: string | null | undefined): string[] {
  return labelledIdentifiers(text, TICKET_IDENTIFIER_RE);
}

/** `value` is one whole identifier (at least 6 digits, not a date or a party identifier), not a short number or a fragment. */
export function isWholeTicketIdentifier(value: string | null | undefined): boolean {
  const trimmed = (value ?? "").trim();
  const tokens = identifierTokens(trimmed);
  return tokens.length === 1 && tokens[0] === trimmed;
}

/** The identifiers that name this ticket, by key: its labelled ticket, basket and order numbers and its own number. */
function ticketIdentifiers(documentText: string | undefined, invoiceNumber: string | undefined): Map<string, string> {
  return new Map([...labelledTicketIdentifiers(documentText), ...identifierTokens(invoiceNumber)].map(token => [identifierKey(token), token]));
}

/**
 * Two different numbers of one series: both carry a suffix and share a part of at least 6 digits ("260320-001" and
 * "260320-002"). A plain number equal to one part ("260320", often a card row's date) or contained in another is
 * neither a match nor a conflict.
 */
function sameSeriesOtherNumber(a: string, b: string): boolean {
  if (identifierKey(a) === identifierKey(b)) return false;
  const parts = (value: string) => value.toUpperCase().split(/[-/_]/);
  const partsA = parts(a);
  const partsB = parts(b);
  if (partsA.length < 2 || partsB.length < 2) return false;
  const digits = (value: string) => (value.match(/\d/g)?.length ?? 0) >= 6;
  return partsA.some(part => digits(part) && partsB.includes(part));
}

const rowTexts = (transaction: Transaction) => [transaction.description, transaction.ref_number];

/**
 * The whole identifiers `text` carries: its identifier-like tokens and its labelled ticket, basket and order values
 * ("Ostukorvi nr-2603209999" reads 2603209999), read by the same reader as the ticket, suffixes kept.
 */
function carriedIdentifiers(text: string | null | undefined): string[] {
  return [...identifierTokens(text), ...labelledIdentifiers(text, ROW_TICKET_IDENTIFIER_RE)];
}

/** `text` carries `identifier` whole (never a fragment: "123456-001" does not carry 123456). */
export function textCarriesIdentifier(text: string | null | undefined, identifier: string): boolean {
  const key = identifierKey(identifier.trim());
  return carriedIdentifiers(text).some(token => identifierKey(token) === key);
}

/** The row's description or reference carries, whole, an identifier printed on this ticket. */
const rowNamesTicket = (transaction: Transaction, documentTokens: ReadonlyMap<string, string>) =>
  rowTexts(transaction).some(text => carriedIdentifiers(text).some(token => documentTokens.has(identifierKey(token))));

/**
 * The row names another ticket: a ticket, basket or order number (also a bare "Pilet 2603200002") this ticket does not
 * print, or another number of the same series as one it prints ("260320-001" for "260320-002"). Such a row proves
 * nothing, whatever else names the supplier.
 */
function rowNamesOtherTicket(transaction: Transaction, documentTokens: ReadonlyMap<string, string>): boolean {
  const texts = rowTexts(transaction);
  if (texts.flatMap(text => labelledIdentifiers(text, ROW_TICKET_IDENTIFIER_RE)).some(token => !documentTokens.has(identifierKey(token)))) {
    return true;
  }
  return texts.flatMap(text => identifierTokens(text)).some(token =>
    !documentTokens.has(identifierKey(token)) && [...documentTokens.values()].some(printed => sameSeriesOtherNumber(token, printed)));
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
function rowNamesSupplier(transaction: Transaction, supplier: Client, documentTokens: ReadonlyMap<string, string>): boolean {
  if (supplier.id !== undefined && transaction.clients_id === supplier.id) return true;
  if (rowNamesTicket(transaction, documentTokens)) return true;
  return [transaction.bank_account_name, transaction.description].some(text => textNamesSupplier(text, supplier));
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

/**
 * The text reads as a travel ticket, whatever the document is classified as and whatever its file is called: travel
 * ticket wording (`hasTravelTicketWording`: a Sõidupilet/Bussipilet/Rongipilet heading, a trip summary or passenger
 * line, or the ticket word or a ticket-number label such as Pilet, Pileti nr, Pilet nr or Ticket No with a departure,
 * route, seat, passenger or basket line), or every marker of a shipped travel-ticket layout. A ticket-number label
 * alone can be a support ticket, so it needs that travel context.
 */
export function travelTicketEvidence(text: string | undefined): boolean {
  if (hasTravelTicketWording(text ?? "")) return true;
  const words = " " + documentWords(text ?? "") + " ";
  return knowledgeTicketMarkers().some(markers => markers.length > 0 && markers.every(phrase => words.includes(phrase)));
}

/**
 * A travel ticket whose payer only company bank evidence (or the owner) can prove. Text evidence decides
 * (`travelTicketEvidence`); the classifier's payerless-ticket reading can only add one, so neither a file name
 * ("receipt.pdf") nor a payment-method line removes the check.
 */
export function isTravelTicketDocument(text: string | undefined, fileName: string): boolean {
  return travelTicketEvidence(text) || isPayerlessTravelTicket(text ?? fileName, fileName);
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
  if (classification === "purchase_invoice" && (hasTravelTicketLayout(text ?? "") || travelTicketEvidence(text))) return "invoice";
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
  const documentTokens = ticketIdentifiers(input.documentText, input.invoiceNumber);
  const rows = input.bankTransactions.filter(transaction =>
    transaction.id !== undefined && !input.consumedTransactionIds.has(transaction.id) &&
    isProjectTransaction(transaction) && transaction.is_deleted !== true &&
    bankTransactionDirection(transaction) === "outgoing" &&
    (transaction.cl_currencies_id ?? "EUR").trim().toUpperCase() === currency &&
    readAmountsWithinCents(transaction.amount, input.gross, 0) &&
    (dayDiff(transaction.date, input.date) ?? Infinity) <= RECEIPT_COMPANY_PAYMENT_WINDOW_DAYS &&
    rowNamesSupplier(transaction, supplier, documentTokens));
  if (rows.length === 0) return { kind: "no_evidence", reason: "no_bank_row" };
  if (rows.length > 1) return { kind: "ambiguous", transaction_ids: rows.map(row => row.id!).sort((a, b) => a - b) };
  const row = rows[0]!;
  // Veto after counting, so a payroll conflict cannot turn two candidates into unique proof.
  if (salaryPaymentEvidence(row).explicitSalary) return { kind: "salary_payment", transaction_id: row.id! };
  // Also after counting: a contradicting row is no proof, and a second fitting row stays a second candidate.
  if (supplier.id !== undefined && typeof row.clients_id === "number" && row.clients_id !== supplier.id) {
    return { kind: "contradicted", transaction_id: row.id!, other_client_id: row.clients_id };
  }
  const ownNumber = normalizeInvoiceNumberForComparison(input.invoiceNumber);
  const rowTokens = rowTexts(row).flatMap(text => identifierTokens(text));
  const otherInvoices = input.purchaseInvoices.filter(invoice => invoice.id !== undefined && !isInvalidatedPurchaseInvoice(invoice) &&
    normalizeInvoiceNumberForComparison(invoice.number) !== ownNumber &&
    rowTokens.some(token => normalizeInvoiceNumberForComparison(token) === normalizeInvoiceNumberForComparison(invoice.number)));
  if (otherInvoices.length > 0) {
    return { kind: "contradicted", transaction_id: row.id!, other_invoice_ids: otherInvoices.map(invoice => invoice.id!).sort((a, b) => a - b) };
  }
  if (rowNamesOtherTicket(row, documentTokens)) {
    return { kind: "contradicted", transaction_id: row.id!, other_reference: true };
  }
  // A row naming an identifier printed on this ticket (a bank-link payment's basket number) is this ticket's own.
  if (rowNamesTicket(row, documentTokens)) {
    return { kind: "company_paid", evidence: { transaction_id: row.id!, date: row.date, amount: row.amount } };
  }
  const claimants = input.purchaseInvoices.filter(invoice =>
    invoice.id !== undefined && invoice.clients_id === supplier.id && !isInvalidatedPurchaseInvoice(invoice) &&
    (invoice.cl_currencies_id ?? "EUR").trim().toUpperCase() === currency &&
    invoice.gross_price !== undefined && readAmountsWithinCents(invoice.gross_price, input.gross, 0) &&
    (dayDiff(invoice.create_date, row.date) ?? Infinity) <= RECEIPT_COMPANY_PAYMENT_WINDOW_DAYS &&
    !(ownNumber && normalizeInvoiceNumberForComparison(invoice.number) === ownNumber) &&
    // Not PAID (unpaid, partly paid or no status) is open; a PAID one counts only when it is linked to this row.
    (invoice.payment_status !== "PAID" || invoice.transactions?.includes(row.id!) === true));
  if (claimants.length > 0) {
    return { kind: "claimed", transaction_id: row.id!, invoice_ids: claimants.map(invoice => invoice.id!).sort((a, b) => a - b) };
  }
  return { kind: "company_paid", evidence: { transaction_id: row.id!, date: row.date, amount: row.amount } };
}
