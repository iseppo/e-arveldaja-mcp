import { bankTransactionDirection } from "../bank-transaction-direction.js";
import { normalizeCompanyName } from "../company-name.js";
import { RECEIPT_COMPANY_PAYMENT_WINDOW_DAYS } from "../ledger-evidence/windows.js";
import { readAmountsWithinCents } from "../money-cents.js";
import { isInvalidatedPurchaseInvoice } from "../purchase-invoice-status.js";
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
  /** Several rows fit: the paying row is not proven. */
  | { kind: "ambiguous"; transaction_ids: number[] }
  | { kind: "no_evidence"; reason: "no_supplier_history" | "no_bank_row" };

const nameWords = (text?: string | null) => normalizeCompanyName(text, { stripNonAlphanumeric: true }).split(" ").filter(Boolean);

/** Identifier-like tokens (at least 6 digits): a ticket's basket or order number in a bank-link payment's text. */
const identifierTokens = (text?: string | null) =>
  (text ?? "").match(/[\p{L}\p{N}]+/gu)?.filter(token => (token.match(/\d/g)?.length ?? 0) >= 6) ?? [];

/**
 * The row names the supplier or this ticket: its client is the supplier; its counterparty name or description
 * carries the supplier's first two name words in order, legal form removed (a card row reads "Lux Express 2612…" for
 * "AS Lux Express Estonia"; a one-word name needs at least 4 letters); or its description or reference carries an
 * identifier printed on the ticket (a bank-link payment names the basket number, which differs from the ticket number).
 */
function rowNamesSupplier(transaction: Transaction, supplier: Client, documentTokens: ReadonlySet<string>): boolean {
  if (supplier.id !== undefined && transaction.clients_id === supplier.id) return true;
  if ([transaction.description, transaction.ref_number].some(text => identifierTokens(text).some(token => documentTokens.has(token)))) return true;
  const key = nameWords(supplier.name).slice(0, 2);
  if (key.length === 0 || key.join(" ").length < 4) return false;
  return [transaction.bank_account_name, transaction.description].some(text => {
    const words = nameWords(text);
    return words.some((_, start) => key.every((word, offset) => words[start + offset] === word));
  });
}

/**
 * A travel ticket without invoice words or a payment line cannot say who paid it, so it is read as the owner's
 * expense. It is the company's purchase only when (a) the supplier already has confirmed purchase invoices in this
 * company and (b) exactly one unmatched (PROJECT) outgoing row of the batch's company bank account, not used by an
 * earlier file, has the ticket's exact gross and currency, names the supplier or an identifier printed on the ticket
 * and is dated within
 * RECEIPT_COMPANY_PAYMENT_WINDOW_DAYS of the ticket. Two or more such rows, or none, prove nothing.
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
  const [row] = rows;
  return { kind: "company_paid", evidence: { transaction_id: row!.id!, date: row!.date, amount: row!.amount } };
}
