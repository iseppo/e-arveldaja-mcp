import type { Transaction } from "../../types/api.js";
import { stripCamtDescriptionMetadata } from "../../camt/duplicate-identity.js";
import { isInvalidatedPurchaseInvoice } from "../../purchase-invoice-status.js";
import { describeInvoiceState, invoiceLabel, sameFullCounterpartyName, type NamedInvoicePoolEntry } from "./document-reference.js";
import { afterShortenedName, COMPLETE_DATE_SOURCE, foldText as fold, textWords as words } from "../../camt/state-treasury-text.js";

// Where a payment text spells an invoice number, whatever its separators: banks and payers write "1024/2" as "1024 2".
// PURE. Shared by the state treasury rule and the check that a matched number is not a part of another invoice's.

// The treasury's own payment text: "RKID:<20 digits> <paying body> <invoice number> <invoice date>", where the
// number's separators have become spaces ("2026_15" → "2026 15"). The import may have dropped the digits, the token, or the end
// of the body's name ("RKID NÄID.. 2026 15 02.03.2026").
const RKID_START = /^\s*rkid\b/u;
const RKID_TOKEN = /^\s*rkid(?::\s*\d{20}(?!\d))?(?=\s)/u;
const COMPLETE_DATE = new RegExp(COMPLETE_DATE_SOURCE, "gu");

type TextWord = { word: string; start: number; end: number; date: boolean };

/** The words of the payment text without the RKID token; a complete date is one word of its own. */
export function readPaymentText(tx: Pick<Transaction, "description">) {
  const visible = stripCamtDescriptionMetadata(tx.description ?? undefined) ?? "";
  const plain = fold(visible);
  // Nothing before the mark of a shortened name counts as text: "MA.. 15" is not MA-15.
  const shortened = afterShortenedName(plain);
  const body = shortened ?? plain.replace(RKID_TOKEN, "");
  const dates = [...body.matchAll(COMPLETE_DATE)].map(match => ({ word: match[0], start: match.index, end: match.index + match[0].length, date: true }));
  const inDate = (start: number) => dates.some(date => start >= date.start && start < date.end);
  const textWords: TextWord[] = [
    ...dates,
    ...[...body.matchAll(/[\p{L}\d]+/gu)].filter(match => !inDate(match.index))
      .map(match => ({ word: match[0], start: match.index, end: match.index + match[0].length, date: false })),
  ].sort((a, b) => a.start - b.start);
  return { visible, plain, body, words: textWords, dates: dates.map(date => date.word), rkid: RKID_START.test(plain), shortened };
}
export type PaymentText = ReturnType<typeof readPaymentText>;

/** Every run of words, dates apart, that read together spells the number whatever its separators, as [first, last] word positions. */
function spellings(read: PaymentText, number: string): Array<[number, number]> {
  const joined = words(number).join("");
  if (!/\d/u.test(joined)) return [];
  return read.words.flatMap((_, first): Array<[number, number]> => {
    let text = "";
    for (let last = first; last < read.words.length && !read.words[last]!.date; last++) {
      text += read.words[last]!.word;
      if (text === joined) return [[first, last]];
      if (!joined.startsWith(text)) break;
    }
    return [];
  });
}

/**
 * The words that hold every digit of the text outside its dates and spell the number ("1024 2" for 1024/2). A number
 * that leaves another digit out is only a part of what is named.
 */
export function wholeNumberAt(read: PaymentText, number: string): [number, number] | undefined {
  const digits = read.words.flatMap((word, index) => !word.date && /\d/u.test(word.word) ? [index] : []);
  return spellings(read, number).find(([first, last]) => first <= digits[0]! && last >= digits.at(-1)!);
}

// A date as people write it ("2.03.2026", "24.12.26", "2/3/2026", "2026-12-24"), not glued to a number before or after it.
const [DAY, MONTH, YEAR] = ["(?:0?[1-9]|[12]\\d|3[01])", "(?:0?[1-9]|1[0-2])", "(?:19|20)\\d{2}"];
const ORDINARY_DATE = new RegExp(`(?<![\\p{L}\\d./_-])(?:${DAY}\\.${MONTH}\\.${YEAR}|${DAY}\\.(?:0[1-9]|1[0-2])\\.\\d{2}`
  + `|${DAY}/${MONTH}/${YEAR}|${YEAR}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\\d|3[01]))(?![\\p{L}\\d]|[./_-][\\p{L}\\d])`, "gu");

/**
 * The text spells `number` inside the longer number `other`: "1024 2" may mean 1024 or 1024/2, but
 * "1024, 2.03.2026" only 1024: a longer reading never takes a part of a date. One that takes the whole date still counts.
 */
export function mayNameLongerNumber(read: PaymentText, number: string, other: string): boolean {
  const own = spellings(read, number);
  if (own.length === 0) return false;
  const dates = [...read.body.matchAll(ORDINARY_DATE)].map(match => ({ start: match.index, end: match.index + match[0].length }));
  const cutsDate = (start: number, end: number) => dates.some(date =>
    start < date.end && end > date.start && (start > date.start || end < date.end));
  return spellings(read, other).some(([first, last]) => !cutsDate(read.words[first]!.start, read.words[last]!.end)
    && own.some(([from, to]) => first <= from && to <= last && last - first > to - from));
}

/** Whether the text spells the number at all: only then can it name a longer one. */
export function spellsNumber(tx: Pick<Transaction, "description">, number: string | undefined): boolean {
  return !!number && spellings(readPaymentText(tx), number).length > 0;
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
 * the state treasury is paid for other bodies, so there the payee settles nothing.
 */
export function longerNumberInvoices(
  tx: Pick<Transaction, "description" | "clients_id" | "bank_account_name">, match: NumberedMatch, pool: readonly NamedInvoicePoolEntry[], treasury = false,
): NamedInvoicePoolEntry[] {
  // Also when no label names the number: a bank reference may point to 2026-120 while the text says "2026-120/2".
  const number = match.matched_document_reference ?? match.number;
  if (!number) return [];
  const read = readPaymentText(tx);
  const knownPayee = !treasury && match.type === "purchase_invoice" && match.clients_id != null
    && (tx.clients_id != null ? tx.clients_id === match.clients_id : sameFullCounterpartyName(tx.bank_account_name, match.client_name));
  return pool.filter(inv => inv.type === match.type && inv.id !== match.id && !isInvalidatedPurchaseInvoice(inv)
    && !(knownPayee && inv.clients_id != null && inv.clients_id !== match.clients_id)
    && mayNameLongerNumber(read, number, inv.number)).sort((a, b) => a.id - b.id);
}

/** The rest of a sentence that began with the number the text gives. */
export function longerNumberText(longer: readonly NamedInvoicePoolEntry[]): string {
  return "but read with what stands beside it, it may name "
    + `${longer.map(inv => `${invoiceLabel(inv.type, inv.id, inv.number)}, ${describeInvoiceState(inv)}`).join("; ")}.`;
}
