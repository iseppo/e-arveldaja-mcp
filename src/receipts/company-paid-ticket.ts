import { bankTransactionDirection } from "../bank-transaction-direction.js";
import { salaryPaymentEvidence } from "../banking/salary-payment.js";
import { normalizeCompanyName } from "../company-name.js";
import { isValidEeRegistryCode, isValidIban } from "../document-identifiers.js";
import { documentWords } from "../ee-documents.js";
import { isPayerlessTravelTicket, type ReceiptClassification } from "../tools/receipt-extraction.js";
import { RECEIPT_COMPANY_PAYMENT_WINDOW_DAYS } from "../ledger-evidence/windows.js";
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
  | { kind: "no_evidence"; reason: "no_supplier_history" | "no_bank_row" };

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

/** Identifier-like tokens (at least 6 digits): a ticket's basket or order number in a bank-link payment's text. */
function identifierTokens(text?: string | null): string[] {
  const source = text ?? "";
  const tokens: string[] = [];
  for (const match of source.matchAll(/[\p{L}\p{N}]+/gu)) {
    const token = match[0];
    if ((token.match(/\d/g)?.length ?? 0) < 6) continue;
    const before = source.slice(Math.max(0, match.index - 24), match.index).split("\n").pop() ?? "";
    if (!isPartyIdentifier(token, before)) tokens.push(token);
  }
  return tokens;
}

/** The row's description or reference carries an identifier printed on this ticket. */
const rowNamesTicket = (transaction: Transaction, documentTokens: ReadonlySet<string>) =>
  [transaction.description, transaction.ref_number].some(text => identifierTokens(text).some(token => documentTokens.has(token)));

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
function rowNamesSupplier(transaction: Transaction, supplier: Client, documentTokens: ReadonlySet<string>): boolean {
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

/**
 * A travel ticket whose payer needs company bank proof (the same rule in receipt_batch and the single-document
 * prepare): `payerless` when it names no payer and reads as an owner's expense or unclassifiable; `invoice` when it
 * reads as an invoice but has a ticket layout ("Sõidupilet/Arve"). Undefined for any other document.
 */
export function travelTicketPayerCheck(
  classification: ReceiptClassification,
  text: string | undefined,
  fileName: string,
): "payerless" | "invoice" | undefined {
  if ((classification === "owner_paid_expense_reimbursement" || classification === "unclassifiable") &&
    isPayerlessTravelTicket(text ?? fileName, fileName)) return "payerless";
  if (classification === "purchase_invoice" && hasTravelTicketLayout(text ?? "")) return "invoice";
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
} as const;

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
    case "no_evidence":
      return decision.reason === "no_supplier_history"
        ? "Its supplier has no confirmed purchase invoices in this company."
        : "No unmatched company bank payment of this amount names its supplier or this ticket.";
    default:
      return "The fields needed to look for its company payment could not be read.";
  }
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
  const documentTokens = new Set(identifierTokens(input.documentText));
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
  // A row naming an identifier printed on this ticket (a bank-link payment's basket number) is this ticket's own.
  if (rowNamesTicket(row, documentTokens)) {
    return { kind: "company_paid", evidence: { transaction_id: row.id!, date: row.date, amount: row.amount } };
  }
  const ownNumber = normalizeInvoiceNumberForComparison(input.invoiceNumber);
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
