import type { PurchaseInvoice, SaleInvoice, Transaction } from "../../types/api.js";
import { INVOICE_DIRECTION_CONFLICT, invoiceDirectionConflictText } from "../transaction-material-snapshot.js";
import { sameCompanyIdentity } from "../../company-name.js";
import { journalReferenceKey, textCarriesStrongReference } from "../../journal-reference-scan.js";
import { isSaleCreditNote, saleInvoiceTypeKey } from "../../money.js";
import { orderReferencesFromNotes } from "../../order-reference-note.js";
import { stripCamtDescriptionMetadata } from "../../camt/duplicate-identity.js";
import { isInvalidatedPurchaseInvoice } from "../../purchase-invoice-status.js";
import { mayNameLongerNumber, readPaymentText } from "./payment-text-number.js";
import { isStateTreasuryPayment } from "../state-treasury.js";

export const PAYMENT_TEXT_NAMES_OTHER_INVOICE = "payment_text_names_other_invoice";
/** Informational: the text also names a voided invoice; the row is still matched. */
export const PAYMENT_TEXT_NAMES_VOIDED_INVOICE = "payment_text_names_voided_invoice";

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

// A date, period, amount or percentage after the number ("Arve nr 127, 15.03.2026", "Arve 127, 150.00 EUR",
// "Arve 127, 150,00") is payment detail, not a second invoice number: it is skipped and the list goes on, so a
// number after it is still read. Only a purely numeric entry can be an amount ("INV-128 EUR" stays an invoice
// number), and a comma decimal needs a spaced list separator, so a compact list ("10,11,12") stays a list. A bare
// 4-digit number stays an invoice number ("Arve nr 2001, 2002"), and so does a dashed year-month ("2026-11").
// A skipped detail that is a live invoice's number in the ledger still counts (`withLedgerNumbers`).
const DAY = "(?:0?[1-9]|[12]\\d|3[01])";
const MONTH = "(?:0?[1-9]|1[0-2])";
const LIST_DATE_OR_PERIOD = new RegExp(`^(?:${DAY}[./-]${MONTH}[./-](?:\\d{2}|\\d{4})|\\d{4}[./-]${MONTH}[./-]${DAY}|${MONTH}[./]\\d{4}|\\d{4}[./]${MONTH})$`, "u");
const LIST_DECIMAL_AMOUNT = /^\d+[.]\d{1,2}$/u;
const NUMERIC_ENTRY = /^\d+(?:[.]\d{1,2})?$/u;
const CURRENCY_OR_PERCENT_FOLLOWS = /^(?:,\d{1,2}(?![\d,]))?[ \t]*(?:%|€|eur(?!\p{L})|usd(?!\p{L})|gbp(?!\p{L}))/iu;
const COMMA_DECIMAL_FOLLOWS = /^,\d{2}(?![\d,])/u;

/** Characters after the token that belong to the detail (a currency or comma decimal), or undefined when the token is no detail. */
function paymentDetailTail(token: string, separator: string, after: string): number | undefined {
  if (LIST_DATE_OR_PERIOD.test(token) || LIST_DECIMAL_AMOUNT.test(token)) return 0;
  if (!NUMERIC_ENTRY.test(token)) return undefined;
  const currency = CURRENCY_OR_PERCENT_FOLLOWS.exec(after);
  if (currency) return currency[0].length;
  const decimal = /[ \t]/u.test(separator) ? COMMA_DECIMAL_FOLLOWS.exec(after) : null;
  return decimal ? decimal[0].length : undefined;
}

// An unspaced dash between two digit runs, any dash glyph ("2026–127"), is read as one number "2026-127", as the
// full-reference matcher joins those tokens (Astra full2 D). Not when the digits after it start a date or amount
// ("127–15.03.2026", "127–240,00", "127–240 EUR", "127–15%").
const AMOUNT_OR_DATE_AHEAD = "(?=\\d+(?!\\d|[.,]\\d)(?![ \\t]*(?:%|€|eur(?!\\p{L})|usd(?!\\p{L})|gbp(?!\\p{L}))))";
const DASH_INSIDE_NUMBER = new RegExp(`(?<=\\d)[-‐‑‒–—]${AMOUNT_OR_DATE_AHEAD}`, "giu");
// A spaced dash ("2026 - 127", "2026 -127") joins the two runs only when the joined number is a known invoice
// number (a live invoice in the pool, or the candidate's own): "2026-127 - 2026-128" stays 2026-127 (the text after
// the spaced dash is not read as a number), and "127 - 250" or "127 - 2 osamakse" stay the own number (Fable B1).
const NUMBER_TOKEN = "([\\p{L}\\d][\\p{L}\\d/_-]*(?:\\.[\\p{L}\\d/_-]+)*)";
const SPACED_DASH_TAIL = new RegExp(`^(?:[ \\t]+[-‐‑‒–—][ \\t]*|[-‐‑‒–—][ \\t]+)${AMOUNT_OR_DATE_AHEAD}${NUMBER_TOKEN}`, "iu");
// "2026- 127": the token already ends with the dash.
const AFTER_TRAILING_DASH = new RegExp(`^[ \\t]+${AMOUNT_OR_DATE_AHEAD}${NUMBER_TOKEN}`, "iu");

// How each key was written in the payment text (first spelling), the skipped detail tokens, and the spaced-dash
// joins not yet proven (left key → joined key and spelling), kept beside the returned set.
const SPELLINGS = new WeakMap<ReadonlySet<string>, Map<string, string>>();
const DETAILS = new WeakMap<ReadonlySet<string>, Map<string, string>>();
type SpacedJoin = { key: string; raw: string };
const JOINS = new WeakMap<ReadonlySet<string>, Map<string, SpacedJoin[]>>();

/** The spaced-dash join a number token may continue into, and the characters it takes from `after`. */
function spacedJoin(token: string, after: string): { join: SpacedJoin; length: number } | undefined {
  const trailingDash = /\d-$/u.test(token);
  if (!trailingDash && !/\d$/u.test(token)) return undefined;
  const match = (trailingDash ? AFTER_TRAILING_DASH : SPACED_DASH_TAIL).exec(after);
  if (!match) return undefined;
  const raw = trailingDash ? `${token}${match[1]!}` : `${token}-${match[1]!}`;
  return { join: { key: journalReferenceKey(raw), raw }, length: match[0].length };
}

/** Comparison keys of the invoice numbers the visible payment text names behind an invoice-number label. */
export function invoiceNumbersNamedInText(description: string | null | undefined): Set<string> {
  const visibleText = (stripCamtDescriptionMetadata(description ?? undefined) ?? "").replace(DASH_INSIDE_NUMBER, "-");
  const keys = new Set<string>();
  const spellings = new Map<string, string>();
  const details = new Map<string, string>();
  const joins = new Map<string, SpacedJoin[]>();
  // Adds the number; returns how many characters of `after` a possible spaced-dash join takes.
  const add = (key: string, raw: string, after: string): number => {
    keys.add(key);
    if (!spellings.has(key)) spellings.set(key, raw);
    const joined = spacedJoin(raw, after);
    if (!joined || joined.join.key === key) return 0;
    // "2026 – 128, 2026 – 127": one left key, a join each.
    joins.set(key, [...(joins.get(key) ?? []), joined.join]);
    return joined.length;
  };
  for (const match of visibleText.matchAll(LABELLED_INVOICE_NUMBER_RE)) {
    const key = journalReferenceKey(match[1]);
    if (!/\d/.test(key)) continue;
    let tail = visibleText.slice(match.index! + match[0].length);
    tail = tail.slice(add(key, match[1]!, tail));
    for (let next = NEXT_INVOICE_IN_LIST.exec(tail); next; next = NEXT_INVOICE_IN_LIST.exec(tail)) {
      const token = next[1]!;
      const nextKey = journalReferenceKey(token);
      if (!/\d/.test(nextKey)) break;
      const after = tail.slice(next[0].length);
      const detailTail = paymentDetailTail(token, next[0].slice(0, next[0].length - token.length), after);
      if (detailTail === undefined) tail = after.slice(add(nextKey, token, after));
      else {
        if (!details.has(nextKey)) details.set(nextKey, token);
        tail = after.slice(detailTail);
      }
    }
  }
  for (const key of keys) details.delete(key);
  SPELLINGS.set(keys, spellings);
  DETAILS.set(keys, details);
  JOINS.set(keys, joins);
  return keys;
}

/**
 * `namedNumbers` plus every skipped payment detail ("2026/01", "14.03") that is a live invoice's number in `pool`:
 * a number in the ledger is an invoice number even when it looks like a period or amount.
 */
export function withLedgerNumbers(
  namedNumbers: ReadonlySet<string>,
  pool: readonly { number?: string | null; status?: string | null; is_deleted?: boolean | null }[],
): Set<string> {
  const out = new Set(namedNumbers);
  const spellings = new Map(SPELLINGS.get(namedNumbers) ?? []);
  const details = DETAILS.get(namedNumbers);
  const joins = JOINS.get(namedNumbers);
  const live = new Set(pool.filter(invoice => !isInvalidatedPurchaseInvoice(invoice)).map(invoice => journalReferenceKey(invoice.number)));
  if (details !== undefined && details.size > 0) {
    for (const [key, raw] of details) {
      if (!live.has(key)) continue;
      out.add(key);
      spellings.set(key, raw);
    }
  }
  // "2026 - 127" is the one number 2026-127 when a live invoice carries it. The left number stays
  // while any of its joins is unproven.
  for (const [left, leftJoins] of joins ?? []) {
    if (!out.has(left)) continue;
    const proven = leftJoins.filter(join => live.has(join.key));
    if (proven.length === 0) continue;
    if (proven.length === leftJoins.length) out.delete(left);
    for (const join of proven) {
      out.add(join.key);
      if (!spellings.has(join.key)) spellings.set(join.key, join.raw);
    }
  }
  SPELLINGS.set(out, spellings);
  if (details !== undefined) DETAILS.set(out, details);
  if (joins !== undefined) JOINS.set(out, joins);
  return out;
}

/** The number as the payment text wrote it, when `namedNumbers` came from `invoiceNumbersNamedInText`. */
function spellingOf(namedNumbers: ReadonlySet<string>, key: string): string {
  return SPELLINGS.get(namedNumbers)?.get(key) ?? key;
}

/** A short number is common across clients. Require the client ID or the same full name. */
export function labelledNumberOnInvoice(
  namedNumbers: ReadonlySet<string>,
  tx: Pick<Transaction, "clients_id" | "bank_account_name">,
  invoice: { number?: string | null; clients_id?: number | null; client_name?: string | null },
): string | undefined {
  const { number } = invoice;
  const key = journalReferenceKey(number);
  // The invoice's own number written with a spaced dash ("2026 - 127") is a known number (Fable B1).
  const joined = [...(JOINS.get(namedNumbers)?.entries() ?? [])]
    .some(([left, joins]) => namedNumbers.has(left) && joins.some(join => join.key === key));
  if (!number || !(namedNumbers.has(key) || joined)) return undefined;
  if (tx.clients_id != null) return tx.clients_id === invoice.clients_id ? number : undefined;
  return sameFullCounterpartyName(tx.bank_account_name, invoice.client_name) ? number : undefined;
}

/**
 * The bank row's counterparty name and the invoice's client name are the same full name
 * (NFKC, case and whitespace folded) or the same legal person (`sameCompanyIdentity`).
 * An empty name never matches.
 */
export function sameFullCounterpartyName(bankName: string | null | undefined, clientName: string | null | undefined): boolean {
  const nameKey = (name: string | null | undefined) => (name ?? "").normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " ");
  const key = nameKey(bankName);
  return (key !== "" && key === nameKey(clientName)) || sameCompanyIdentity(bankName, clientName);
}

interface NamedInvoiceCandidate {
  type: "sale_invoice" | "purchase_invoice";
  id: number;
  clients_id?: number | null;
  /** The candidate's own number: another invoice carrying the same number is not "another invoice named". */
  number?: string | null;
}

/**
 * A short labelled number can block automatic confirmation, including when the text names both invoices.
 * Invalidated or deleted invoices never count, and neither does an invoice with the candidate's own number
 * (a re-issued invoice under the voided one's number, or a supplier repeating a number).
 */
export function otherNamedInvoice<T extends NamedInvoiceCandidate & { status?: string | null; is_deleted?: boolean | null }>(
  namedNumbers: ReadonlySet<string>,
  candidate: NamedInvoiceCandidate,
  invoices: readonly T[],
): T | undefined {
  if (namedNumbers.size === 0 || candidate.clients_id == null) return undefined;
  const own = journalReferenceKey(candidate.number);
  return invoices.find(invoice => {
    if (invoice.type !== candidate.type || invoice.id === candidate.id || invoice.clients_id !== candidate.clients_id) return false;
    if (isInvalidatedPurchaseInvoice(invoice)) return false;
    const key = journalReferenceKey(invoice.number);
    return key !== "" && key !== own && namedNumbers.has(key);
  });
}

/** A sale invoice's printed number: `number`, else prefix + suffix. One helper so a match and the veto pool agree. */
export function saleInvoiceNumber(inv: Pick<SaleInvoice, "number" | "number_prefix" | "number_suffix">): string {
  return inv.number ?? `${inv.number_prefix ?? ""}${inv.number_suffix ?? ""}`;
}

/**
 * A sale invoice a receipt never settles automatically: a credit note, or a type this code does not know.
 * A missing type alone is an ordinary invoice, so incomplete data holds nothing.
 */
export function isSaleCreditNoteOrUnknownType(inv: Parameters<typeof isSaleCreditNote>[0]): boolean {
  return isSaleCreditNote(inv) || !["", "INVOICE"].includes(saleInvoiceTypeKey(inv.sale_invoice_type));
}

/**
 * Registration takes the bank side from the row's stored type, whatever the money really did: "C" credits the
 * bank and "D" debits it. So a stored "C" on an ordinary sale invoice and a stored "D" on an ordinary purchase
 * invoice always book the bank backwards. A credit note (negative gross, or a sale type other than INVOICE) is not
 * ordinary: money out settles a sale credit note.
 */
export function storedTypeReversesInvoice(
  tx: { type?: string | null },
  kind: "sale_invoice" | "purchase_invoice",
  invoice: Parameters<typeof isSaleCreditNote>[0] & { gross_price?: number | null; base_gross_price?: number | null },
): boolean {
  if (!((invoice.gross_price ?? invoice.base_gross_price ?? 0) > 0)) return false;
  return kind === "sale_invoice" ? tx.type === "C" && !isSaleCreditNoteOrUnknownType(invoice) : tx.type === "D";
}

/** The exact-match skip reason of such a row. */
export function invoiceDirectionConflictSkip(kind: "sale_invoice" | "purchase_invoice", invoiceIds: readonly number[]): string {
  const { reason, nextAction } = invoiceDirectionConflictText(kind);
  return `${INVOICE_DIRECTION_CONFLICT}: it matches ${invoiceIds.map(id => `${kind} #${id}`).join(", ")}, but ${reason}. ${nextAction}`;
}

/** An invoice a payment text may name, with what the owner needs to see about it. */
export interface NamedInvoicePoolEntry {
  type: "sale_invoice" | "purchase_invoice";
  id: number;
  number: string;
  clients_id?: number | null;
  client_name?: string | null;
  status?: string | null;
  is_deleted?: boolean | null;
  payment_status?: string | null;
  gross_price?: number | null;
  /** Upper-case 3-letter ISO code when the invoice states one, else null (unknown, never assumed EUR). */
  currency?: string | null;
}

export type NamedNumberState = "open" | "partially_paid" | "paid" | "unclear" | "draft" | "voided" | "several" | "not_found";

/** One number read from the payment text and what it refers to among the client's invoices of one kind. */
export interface NamedNumberReading {
  /** The invoice's printed number when found, else the number as the payment text wrote it. */
  number: string;
  state: NamedNumberState;
  invoice?: { type: NamedInvoicePoolEntry["type"]; id: number; gross_price: number; currency: string | null };
}

// Letters (diacritics too), digits, single spaces and / _ . - only: no control, format or bidi characters.
const SAFE_DISPLAY_NUMBER = /^[\p{L}\p{N}](?:[\p{L}\p{N}/_.-]| (?! ))*$/u;

/** The number as it may appear in a plain reason string: payment text is untrusted, so only a short plain token. */
function displayNumber(value: string): string {
  return value.length <= 32 && SAFE_DISPLAY_NUMBER.test(value) ? value : "(unprintable number)";
}

/** "purchase_invoice #5577961 (nr 128)": the id the tools take, and the number the owner knows. */
export function invoiceLabel(type: NamedInvoicePoolEntry["type"], id: number, number?: string | null, note?: string): string {
  const parts = [...(number ? [`nr ${displayNumber(number)}`] : []), ...(note ? [note] : [])];
  return parts.length > 0 ? `${type} #${id} (${parts.join(", ")})` : `${type} #${id}`;
}

/** Pool entries of a raw sale or purchase invoice list, voided ones included (readings report them). */
export function namedInvoicePoolEntries(
  sales: readonly SaleInvoice[],
  purchases: readonly PurchaseInvoice[],
): NamedInvoicePoolEntry[] {
  const currencyOf = (raw: unknown) => {
    const code = typeof raw === "string" ? raw.trim().toUpperCase() : "";
    return /^[A-Z]{3}$/u.test(code) ? code : null;
  };
  return [
    ...sales.flatMap(inv => inv.id === undefined ? [] : [{
      type: "sale_invoice" as const, id: inv.id, number: saleInvoiceNumber(inv), clients_id: inv.clients_id,
      client_name: inv.client_name ?? null, status: inv.status ?? null, is_deleted: (inv as { is_deleted?: boolean | null }).is_deleted ?? null,
      payment_status: inv.payment_status ?? null, gross_price: inv.gross_price ?? null,
      currency: currencyOf((inv as { cl_currencies_id?: unknown }).cl_currencies_id),
    }]),
    ...purchases.flatMap(inv => inv.id === undefined ? [] : [{
      type: "purchase_invoice" as const, id: inv.id, number: inv.number ?? "", clients_id: inv.clients_id,
      client_name: inv.client_name ?? null, status: inv.status ?? null, is_deleted: (inv as { is_deleted?: boolean | null }).is_deleted ?? null,
      payment_status: inv.payment_status ?? null, gross_price: inv.gross_price ?? null,
      currency: currencyOf((inv as { cl_currencies_id?: unknown }).cl_currencies_id),
    }]),
  ];
}

export function stateOf(invoice: NamedInvoicePoolEntry): NamedNumberState {
  if (isInvalidatedPurchaseInvoice(invoice)) return "voided";
  if ((invoice.status ?? "").toUpperCase() !== "CONFIRMED") return "draft";
  // As isUnpaidPaymentStatus: the live API reports an unpaid invoice as null or "" (or NOT_PAID).
  const payment = invoice.payment_status;
  if (payment === null || payment === undefined || payment === "" || payment === "NOT_PAID") return "open";
  if (payment === "PAID") return "paid";
  if (payment === "PARTIALLY_PAID") return "partially_paid";
  return "unclear";
}

/**
 * What each number the payment text names refers to among one client's invoices of one kind. A number carried by
 * several live invoices is `several`; voided invoices count only when no live invoice carries the number.
 * Readings follow the text's order of first appearance (Set insertion order).
 */
export function readNamedNumbers(
  namedNumbers: ReadonlySet<string>,
  clientsId: number | null | undefined,
  type: NamedInvoicePoolEntry["type"],
  pool: readonly NamedInvoicePoolEntry[],
): NamedNumberReading[] {
  return [...namedNumbers].map(key => {
    // Sorted by id, so the reading (and a plan's skip reason) does not depend on the API's list order.
    const hits = clientsId == null ? [] : pool.filter(invoice =>
      invoice.type === type && invoice.clients_id === clientsId && journalReferenceKey(invoice.number) === key)
      .sort((a, b) => a.id - b.id);
    const live = hits.filter(invoice => !isInvalidatedPurchaseInvoice(invoice));
    const chosen = live.length > 0 ? live : hits;
    if (chosen.length === 0) return { number: spellingOf(namedNumbers, key), state: "not_found" as const };
    if (chosen.length > 1) return { number: chosen[0]!.number || key, state: live.length > 0 ? "several" as const : "voided" as const };
    const invoice = chosen[0]!;
    return {
      number: invoice.number || key,
      state: stateOf(invoice),
      invoice: { type: invoice.type, id: invoice.id, gross_price: invoice.gross_price ?? 0, currency: invoice.currency ?? null },
    };
  });
}

const STATE_TEXT: Record<NamedNumberState, string> = {
  open: "open",
  partially_paid: "partially paid",
  paid: "already paid",
  unclear: "payment status unclear",
  draft: "not confirmed yet",
  voided: "voided",
  several: "several invoices carry this number",
  not_found: "no such invoice of this client (may be a date or other detail)",
};

/** "open, 150.00 EUR" or "already paid": one invoice's state as the readings print it. */
export function describeInvoiceState(invoice: NamedInvoicePoolEntry): string {
  const state = stateOf(invoice);
  const amount = state === "open" || state === "draft"
    ? `, ${(invoice.gross_price ?? 0).toFixed(2)}${invoice.currency ? ` ${invoice.currency}` : ""}` : "";
  return `${STATE_TEXT[state]}${amount}`;
}

/** "127 → sale_invoice #5, open, 150.00 EUR; 2026-11 → no such invoice of this client …" for a reason string. */
export function describeNamedNumbers(readings: readonly NamedNumberReading[]): string {
  return readings.map(reading => {
    const target = reading.invoice ? `${reading.invoice.type} #${reading.invoice.id}, ` : "";
    const amount = reading.invoice && (reading.state === "open" || reading.state === "draft")
      ? `, ${reading.invoice.gross_price.toFixed(2)}${reading.invoice.currency ? ` ${reading.invoice.currency}` : ""}` : "";
    return `${displayNumber(reading.number)} → ${target}${STATE_TEXT[reading.state]}${amount}`;
  }).join("; ");
}

export interface SplitDistributionRow { related_table: "sale_invoices" | "purchase_invoices"; related_id: number; amount: number }

/**
 * The split a multi-invoice payment most likely means: every number read is an open (not partially paid) invoice
 * of the client or a voided one, at least two are open, all in EUR like the payment, and their gross amounts add up
 * to the payment to the cent. Anything else (an unknown number, a paid or partially paid invoice, another currency,
 * a cent off) gives no split. A proposal only: the owner approves it before anything is confirmed.
 */
export function exactSplitDistribution(
  readings: readonly NamedNumberReading[],
  paymentAmount: number,
  paymentCurrency: string,
): SplitDistributionRow[] | undefined {
  if (paymentCurrency !== "EUR" || !Number.isFinite(paymentAmount) || paymentAmount <= 0) return undefined;
  if (readings.some(reading => reading.state !== "open" && reading.state !== "voided")) return undefined;
  const open = readings.filter(reading => reading.state === "open" && reading.invoice !== undefined);
  if (open.length < 2 || open.some(reading => reading.invoice!.currency !== "EUR"
    || !Number.isFinite(reading.invoice!.gross_price) || reading.invoice!.gross_price <= 0)) return undefined;
  const cents = (value: number) => Math.round(value * 100);
  // Whole cents only: a sub-cent amount is no proof of an exact split.
  if ([paymentAmount, ...open.map(reading => reading.invoice!.gross_price)].some(value => Math.abs(value * 100 - cents(value)) > 1e-6)) return undefined;
  const total = open.reduce((sum, reading) => sum + cents(reading.invoice!.gross_price), 0);
  if (total !== cents(paymentAmount)) return undefined;
  return open.map(reading => ({
    related_table: reading.invoice!.type === "sale_invoice" ? "sale_invoices" as const : "purchase_invoices" as const,
    related_id: reading.invoice!.id,
    amount: reading.invoice!.gross_price,
  }));
}

/** "sale_invoices #5 150.00 + sale_invoices #6 80.00" */
export function describeSplit(split: readonly SplitDistributionRow[]): string {
  return split.map(row => `${row.related_table === "sale_invoices" ? "sale_invoice" : "purchase_invoice"} #${row.related_id} ${row.amount.toFixed(2)}`).join(" + ");
}

interface PaymentTextPayment {
  amount: number;
  /** The payment's explicit upper-case currency, or "" when unproven (no split is proposed then). */
  currency: string;
  /** The payer's client, to warn when the split invoices belong to another client. */
  clientsId?: number | null;
  /** The payment's text and payee, to tell whether a number in it may be a part of a longer one. */
  text?: Transaction;
  /** Paid by or to the state treasury, which stands for other bodies: the payee does not tell whose invoice it is. */
  treasury?: boolean;
}

interface NumberedMatch {
  type: NamedInvoicePoolEntry["type"];
  /** Absent for a receipt whose invoice is not created yet. */
  id?: number;
  number?: string | null;
  matched_document_reference?: string;
  clients_id?: number | null;
  client_name?: string | null;
}

/**
 * Live invoices, paid and draft ones too, whose longer number the text may name instead of the matched one: "Arve 1024 2"
 * is 1024/2 as well as 1024. Another supplier's invoice does not count when the payee is known to be the matched one's;
 * the state treasury is paid for other bodies, so there the payee settles nothing. Without the client list (the default)
 * only a row without a client is known to be the treasury's, by its IBAN.
 */
export function longerNumberInvoices(
  tx: Transaction, match: NumberedMatch, pool: readonly NamedInvoicePoolEntry[],
  treasury = isStateTreasuryPayment(tx, new Set()),
): NamedInvoicePoolEntry[] {
  // Also when no label names the number: a bank reference may point to 2026-120 while the text says "2026-120/2".
  // An order reference that led to the invoice does not settle which number the text gives, so both are read.
  const numbers = [...new Set([match.number, match.matched_document_reference])].filter((number): number is string => !!number);
  const read = readPaymentText(tx);
  // The text's amount is in euros: it is the payment's own only for a payment stated in euros.
  const { amount, currency } = splitPaymentOf(tx);
  const euros = currency === "EUR" ? amount : undefined;
  const knownPayee = !treasury && match.type === "purchase_invoice" && match.clients_id != null
    && (tx.clients_id != null ? tx.clients_id === match.clients_id : sameFullCounterpartyName(tx.bank_account_name, match.client_name));
  return pool.filter(inv => inv.type === match.type && inv.id !== match.id && !isInvalidatedPurchaseInvoice(inv)
    && !(knownPayee && inv.clients_id != null && inv.clients_id !== match.clients_id)
    && numbers.some(number => mayNameLongerNumber(read, number, inv.number, euros))).sort((a, b) => a.id - b.id);
}

/** The rest of a sentence that began with the number the text gives. */
export function longerNumberText(longer: readonly NamedInvoicePoolEntry[]): string {
  return "but read with what stands beside it, it may name "
    + `${longer.map(inv => `${invoiceLabel(inv.type, inv.id, inv.number)}, ${describeInvoiceState(inv)}`).join("; ")}.`;
}

/** Why an exact split is not proposed: a number of the split may be a part of the number of an invoice outside it. */
function splitDoubt(payment: PaymentTextPayment, split: readonly SplitDistributionRow[], pool: readonly NamedInvoicePoolEntry[]): string | undefined {
  const text = payment.text;
  if (text === undefined) return undefined;
  const members = pool.filter(inv => split.some(row => row.related_id === inv.id
    && row.related_table === (inv.type === "sale_invoice" ? "sale_invoices" : "purchase_invoices")));
  const doubts = members.flatMap(member => {
    const longer = longerNumberInvoices(text, member, pool, payment.treasury).filter(inv => !members.includes(inv));
    return longer.length === 0 ? [] : [`The payment text gives the number of ${invoiceLabel(member.type, member.id, member.number)}, ${longerNumberText(longer)}`];
  });
  return doubts.length === 0 ? undefined : `${doubts.join(" ")} Ask which invoices this payment settles; no split is proposed until then.`;
}

/**
 * The payment as a split may use it: its currency only when stated explicitly, and only when a stated EUR base
 * amount agrees with the amount to the cent (otherwise "", which never splits).
 */
export function splitPaymentOf(tx: Transaction): PaymentTextPayment {
  const raw = (tx as { cl_currencies_id?: unknown }).cl_currencies_id;
  const code = typeof raw === "string" ? raw.trim().toUpperCase() : "";
  const baseAgrees = tx.base_amount == null || Math.round(tx.base_amount * 100) === Math.round(tx.amount * 100);
  return { amount: tx.amount, currency: /^[A-Z]{3}$/u.test(code) && baseAgrees ? code : "", clientsId: tx.clients_id ?? null, text: tx };
}

/** "bank reference and amount", "bank reference" or "amount": only what actually matched. */
function matchBasis(match: PaymentTextMatch): { text: string; plural: boolean } {
  const reasons = match.match_reasons ?? [];
  const byReference = reasons.includes("ref_number");
  const byAmount = reasons.includes("exact_amount") || reasons.includes("exact_base_amount");
  if (byReference && byAmount) return { text: "bank reference and amount", plural: true };
  if (byReference) return { text: "bank reference", plural: false };
  return { text: byAmount ? "amount" : "best score", plural: false };
}

interface PaymentTextMatch {
  type: NamedInvoicePoolEntry["type"];
  id: number;
  number?: string | null;
  clients_id?: number | null;
  gross_price?: number | null;
  match_reasons?: readonly string[];
}

function splitInstruction(split: readonly SplitDistributionRow[]): string {
  return `These invoices add up exactly to the payment: ${describeSplit(split)}. If that is right, confirm the transaction `
    + `with this split (distributions ${JSON.stringify(split)}).`;
}

/**
 * The review reason for a matched payment whose text names another invoice or several: what each number refers to,
 * then the next step (a ready split when the named invoices add up exactly, else which invoice to choose).
 */
export function paymentTextHoldReason(
  payment: PaymentTextPayment,
  match: PaymentTextMatch,
  namedNumbers: ReadonlySet<string>,
  pool: readonly NamedInvoicePoolEntry[],
): string {
  const readings = readNamedNumbers(namedNumbers, match.clients_id, match.type, pool);
  const { text: basis, plural } = matchBasis(match);
  const matchAmount = typeof match.gross_price === "number" ? `, ${match.gross_price.toFixed(2)}` : "";
  const head = `${PAYMENT_TEXT_NAMES_OTHER_INVOICE}: the ${basis} ${plural ? "point" : "points"} to ${invoiceLabel(match.type, match.id, match.number)}${matchAmount}, `
    + `but the payment text names ${readings.length > 1 ? "several invoice numbers" : "another invoice"}: ${describeNamedNumbers(readings)}.`;
  const split = exactSplitDistribution(readings, payment.amount, payment.currency);
  if (split !== undefined) {
    const doubt = splitDoubt(payment, split, pool);
    if (doubt !== undefined) return `${head} ${doubt}`;
    const payer = payment.clientsId != null && payment.clientsId !== match.clients_id
      ? " The payer is another client than the invoices': confirm with client reassignment only if the owner approves that too."
      : "";
    return `${head} ${splitInstruction(split)}${payer}`;
  }
  const namesMatch = readings.some(reading => reading.invoice?.type === match.type && reading.invoice.id === match.id);
  const otherOpen = readings.filter(reading => reading.state === "open" && reading.invoice !== undefined && reading.invoice.id !== match.id);
  // A choice between two invoices only when the text names one number; several numbers are an allocation question.
  if (!namesMatch && otherOpen.length > 0 && readings.length === 1) {
    const options = [invoiceLabel(match.type, match.id, match.number, basis),
      ...otherOpen.map(reading => invoiceLabel(reading.invoice!.type, reading.invoice!.id, reading.number, "named in the text"))];
    return `${head} Ask which invoice this payment settles: ${options.join(" or ")}; nothing is confirmed until then.`;
  }
  const unknown = readings.length === 1 && readings[0]!.state === "not_found" ? readings[0]!.number : undefined;
  if (unknown !== undefined) {
    return `${head} If invoice ${displayNumber(unknown)} is not entered yet, enter it first; `
      + `if this payment does pay ${invoiceLabel(match.type, match.id, match.number)}, confirm it by hand.`;
  }
  return `${head} Ask how the payment is allocated before confirming; nothing is confirmed until then.`;
}

/**
 * A payment no single invoice matches whose text names invoices of one client that add up to it exactly: the review
 * reason proposing that split, else undefined. The client comes from the transaction's client, or the same full
 * name, as for a labelled number; several possible clients or kinds give no proposal.
 */
export interface PaymentTextSplit {
  type: NamedInvoicePoolEntry["type"];
  clientsId: number;
  readings: NamedNumberReading[];
  split: SplitDistributionRow[];
  /** Set when the split must not be proposed: the text may name another invoice than one of its rows. */
  doubt?: string;
}

/**
 * For a payment no single invoice matches: the named invoices of one client that add up to it exactly, else
 * undefined. The client comes from the transaction's client, or the same full name, as for a labelled number;
 * several possible clients or kinds give no proposal.
 */
export function findSplitWithoutMatch(
  tx: Pick<Transaction, "clients_id" | "bank_account_name">,
  payment: PaymentTextPayment,
  namedNumbers: ReadonlySet<string>,
  pool: readonly NamedInvoicePoolEntry[],
  allowed: { sale: boolean; purchase: boolean },
  /** "sale:<id>" / "purchase:<id>" of invoices already matched to another payment in the same run. */
  consumed: ReadonlySet<string> = new Set(),
): PaymentTextSplit | undefined {
  if (namedNumbers.size < 2) return undefined;
  const owners = new Map<string, { type: NamedInvoicePoolEntry["type"]; clientsId: number }>();
  for (const invoice of pool) {
    if (invoice.clients_id == null || isInvalidatedPurchaseInvoice(invoice)) continue;
    if (invoice.type === "sale_invoice" ? !allowed.sale : !allowed.purchase) continue;
    if (labelledNumberOnInvoice(namedNumbers, tx, invoice) === undefined) continue;
    owners.set(`${invoice.type}:${invoice.clients_id}`, { type: invoice.type, clientsId: invoice.clients_id });
  }
  if (owners.size !== 1) return undefined;
  const { type, clientsId } = [...owners.values()][0]!;
  const readings = readNamedNumbers(namedNumbers, clientsId, type, pool);
  const split = exactSplitDistribution(readings, payment.amount, payment.currency);
  if (split === undefined) return undefined;
  if (split.some(row => consumed.has(`${row.related_table === "sale_invoices" ? "sale" : "purchase"}:${row.related_id}`))) return undefined;
  const doubt = splitDoubt(payment, split, pool);
  return { type, clientsId, readings, split, ...(doubt !== undefined ? { doubt } : {}) };
}

/**
 * The one open invoice the payment text names by its number, of the payee's own client, for the whole payment
 * (owner decision 2026-11-29: a right invoice number and a right payee settle it even when the bank reference is
 * stale). Every other named number must be one only voided invoices carry; the invoice must be open (not partially
 * paid), stated EUR like the payment, equal to the payment to the cent and not matched in this run already.
 * The caller still checks the bank reference, the direction and the usual confirm gates.
 */
export function invoiceNamedByPaymentText(
  tx: Pick<Transaction, "clients_id" | "bank_account_name">,
  payment: PaymentTextPayment,
  namedNumbers: ReadonlySet<string>,
  pool: readonly NamedInvoicePoolEntry[],
  allowed: { sale: boolean; purchase: boolean },
  consumed: ReadonlySet<string> = new Set(),
): { type: NamedInvoicePoolEntry["type"]; id: number; number: string } | undefined {
  if (namedNumbers.size === 0 || payment.currency !== "EUR" || !Number.isFinite(payment.amount) || payment.amount <= 0) return undefined;
  const owners = new Map<string, { type: NamedInvoicePoolEntry["type"]; clientsId: number }>();
  for (const invoice of pool) {
    if (invoice.clients_id == null || isInvalidatedPurchaseInvoice(invoice)) continue;
    if (invoice.type === "sale_invoice" ? !allowed.sale : !allowed.purchase) continue;
    if (labelledNumberOnInvoice(namedNumbers, tx, invoice) === undefined) continue;
    owners.set(`${invoice.type}:${invoice.clients_id}`, { type: invoice.type, clientsId: invoice.clients_id });
  }
  if (owners.size !== 1) return undefined;
  const { type, clientsId } = [...owners.values()][0]!;
  const live = readNamedNumbers(namedNumbers, clientsId, type, pool).filter(reading => reading.state !== "voided");
  if (live.length !== 1) return undefined;
  const [reading] = live;
  const invoice = reading!.invoice;
  if (reading!.state !== "open" || invoice === undefined || invoice.currency !== "EUR") return undefined;
  if (!Number.isFinite(invoice.gross_price) || Math.round(invoice.gross_price * 100) !== Math.round(payment.amount * 100)) return undefined;
  if (consumed.has(`${type === "sale_invoice" ? "sale" : "purchase"}:${invoice.id}`)) return undefined;
  return { type, id: invoice.id, number: reading!.number };
}

/** The review reason proposing the split of a payment no single invoice matches, else undefined. */
export function paymentTextSplitWithoutMatch(
  tx: Pick<Transaction, "clients_id" | "bank_account_name" | "type">,
  payment: PaymentTextPayment,
  namedNumbers: ReadonlySet<string>,
  pool: readonly NamedInvoicePoolEntry[],
  allowed: { sale: boolean; purchase: boolean },
  consumed: ReadonlySet<string> = new Set(),
): string | undefined {
  const found = findSplitWithoutMatch(tx, payment, namedNumbers, pool, allowed, consumed);
  if (found === undefined) return undefined;
  // The rows of an exact split are open invoices with a positive amount; an incoming row never reaches a purchase split.
  if (found.type === "sale_invoice" && tx.type === "C") return invoiceDirectionConflictSkip("sale_invoice", found.split.map(row => row.related_id));
  return `${PAYMENT_TEXT_NAMES_OTHER_INVOICE}: no single invoice matches the payment, but its text names ${describeNamedNumbers(found.readings)}. `
    + (found.doubt ?? splitInstruction(found.split));
}

/** What the owner is told about the numbers of a matched suggestion whose text names another invoice or several. */
export function paymentTextSuggestionNote(
  payment: PaymentTextPayment,
  match: PaymentTextMatch,
  namedNumbers: ReadonlySet<string>,
  pool: readonly NamedInvoicePoolEntry[],
): { note: string; split?: SplitDistributionRow[] } {
  const reason = paymentTextHoldReason(payment, match, namedNumbers, pool);
  const readings = readNamedNumbers(namedNumbers, match.clients_id, match.type, pool);
  const split = exactSplitDistribution(readings, payment.amount, payment.currency);
  const text = reason.slice(`${PAYMENT_TEXT_NAMES_OTHER_INVOICE}: `.length);
  return { note: text.charAt(0).toUpperCase() + text.slice(1), ...(split && splitDoubt(payment, split, pool) === undefined ? { split } : {}) };
}

/** A note (never a hold) when the payment text also names a voided invoice of the matched invoice's client. */
export function voidedNamedInvoiceNote(
  match: PaymentTextMatch,
  namedNumbers: ReadonlySet<string>,
  pool: readonly NamedInvoicePoolEntry[],
): string | undefined {
  if (namedNumbers.size === 0) return undefined;
  const voided = readNamedNumbers(namedNumbers, match.clients_id, match.type, pool)
    .filter(reading => reading.state === "voided");
  if (voided.length === 0) return undefined;
  const basis = `its ${matchBasis(match).text}`;
  return `The payment text names ${voided.map(reading => displayNumber(reading.number)).join(", ")}, which ${voided.length > 1 ? "are" : "is"} voided; `
    + `the payment is matched to ${invoiceLabel(match.type, match.id, match.number)} by ${basis}.`;
}

/** True when a number token as the payment text wrote it is a date, period or decimal amount ("11.2026", "240.00"). */
export function isDateOrAmountShaped(spelling: string): boolean {
  return LIST_DATE_OR_PERIOD.test(spelling) || LIST_DECIMAL_AMOUNT.test(spelling);
}

/** O/0, I/l/1, S/5 read as one glyph: a one-glyph misreading of the own number is still the own number. */
function foldGlyphs(key: string): string {
  return key.replace(/o/g, "0").replace(/[il]/g, "1").replace(/s/g, "5");
}

/** Characters a reference key drops (`journalReferenceKey`): whitespace, dashes and `/._:`. */
const KEY_DROPPED_CHAR = /[\s\-‐‑‒–—/._:]/;

/**
 * True when `longerSpelling` ends with `shorterKey` at a boundary: the character before it, as written, is a
 * delimiter, the start, or of another kind than the key's first character (a letter before a digit, a digit before
 * a letter). "2026-127" and "INV127" end with "127"; "1127" does not (Astra rr1 D1).
 */
function endsAtBoundary(longerSpelling: string, shorterKey: string): boolean {
  const chars = longerSpelling.toLowerCase();
  let i = chars.length - 1;
  for (let j = shorterKey.length - 1; j >= 0; i--) {
    if (i < 0) return false;
    if (KEY_DROPPED_CHAR.test(chars[i]!)) continue;
    if (foldGlyphs(chars[i]!) !== shorterKey[j]) return false;
    j--;
  }
  const before = chars[i];
  if (before === undefined || KEY_DROPPED_CHAR.test(before)) return true;
  const isDigit = (c: string) => /[0-9]/.test(c);
  return isDigit(before) !== isDigit(shorterKey[0]!);
}

/**
 * The own number written differently: equal after glyph folding, or one ends with the other (3+ characters) at a
 * boundary ("2026-127" / "INV127" ~ "127", never "1127" ~ "127"). Spellings are as written; keys as compared.
 */
function sameOwnNumber(namedKey: string, namedSpelling: string, ownKey: string, ownSpelling: string): boolean {
  const [a, b] = [foldGlyphs(namedKey), foldGlyphs(ownKey)];
  if (a === b) return true;
  const [shorter, longer, longerSpelling] = a.length <= b.length ? [a, b, ownSpelling] : [b, a, namedSpelling];
  return shorter.length >= 3 && longer.endsWith(shorter) && endsAtBoundary(longerSpelling, shorter);
}

/**
 * The one number the payment text names that differs from the matched invoice's own number and that no invoice
 * of the client carries (Astra D1): "Arve nr 128" against invoice 127 when 128 is not entered yet. Undefined when
 * the text names no number or several, the candidate has no real number (blank or an `AUTO-` placeholder), the
 * number is the own one written differently, any invoice of the client carries it (live: `otherNamedInvoice`;
 * voided: never holds), it is the payment's own structured reference copied into the text ("Arve 202618"), or it
 * is a date, period or amount. Returns the number as the text wrote it.
 */
export function unknownNamedNumber(
  namedNumbers: ReadonlySet<string>,
  clientsId: number | null | undefined,
  type: NamedInvoicePoolEntry["type"],
  pool: readonly NamedInvoicePoolEntry[],
  ownNumber: string | null | undefined,
  paymentReference?: string | null,
): string | undefined {
  if (namedNumbers.size !== 1 || clientsId == null) return undefined;
  const own = journalReferenceKey(ownNumber);
  if (own === "" || (ownNumber ?? "").trim().toUpperCase().startsWith("AUTO-")) return undefined;
  const [reading] = readNamedNumbers(namedNumbers, clientsId, type, pool);
  if (reading?.state !== "not_found") return undefined;
  const [key] = [...namedNumbers];
  const spelling = spellingOf(namedNumbers, key!);
  if (sameOwnNumber(key!, spelling, own, ownNumber ?? "") || isDateOrAmountShaped(spelling) || key === journalReferenceKey(paymentReference)) return undefined;
  // "2026 - 127": the own number, or another invoice of the client (the other checks), joined across the spaced
  // dash; otherwise the joined spelling is what the owner is asked about (Fable B1).
  const joins = JOINS.get(namedNumbers)?.get(key!);
  if (joins !== undefined) {
    const unknown = joins.find(join => !sameOwnNumber(join.key, join.raw, own, ownNumber ?? "") &&
      readNamedNumbers(new Set([join.key]), clientsId, type, pool)[0]?.state === "not_found");
    return unknown?.raw;
  }
  return spelling;
}

/**
 * The named numbers that count toward "names several invoices". A number carried only by voided invoices of the
 * client is left out only when every other number is the matched invoice's own (`ownNumber`): "Arve 127, 128" with
 * 128 voided pays 127. Otherwise every number counts, so an unknown number beside a voided one still holds the row.
 */
export function countedNamedNumbers(
  namedNumbers: ReadonlySet<string>,
  clientsId: number | null | undefined,
  type: NamedInvoicePoolEntry["type"],
  pool: readonly NamedInvoicePoolEntry[],
  ownNumber: string | null | undefined,
): Set<string> {
  const all = new Set(namedNumbers);
  if (namedNumbers.size === 0) return all;
  const own = journalReferenceKey(ownNumber);
  const readings = readNamedNumbers(namedNumbers, clientsId, type, pool);
  const live = [...namedNumbers].filter((_key, index) => readings[index]!.state !== "voided");
  return own !== "" && live.every(key => key === own) ? new Set(live) : all;
}
