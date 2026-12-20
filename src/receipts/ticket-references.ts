import { parseDescription } from "../ledger-markers/description-codec.js";
import { isValidEeRegistryCode, isValidIban } from "../document-identifiers.js";
import { BASKET_OR_ORDER_LABEL, LABEL_VALUE_SEPARATOR, TICKET_NUMBER_LABEL } from "../travel-ticket-wording.js";

/**
 * The one reader of ticket, basket and order references for document-backed ticket intake: the ticket's own text, a
 * bank row's narrative and reference, and the title or document number of an entry that may already book it. Every
 * decision (does a row qualify, is it vetoed, is an entry this ticket) compares the same complete values, so a new
 * spelling cannot reach one decision and miss another.
 *
 * - A value is read whole, its suffix kept across any dash, a slash, an underscore or an internal dot: "123456-001",
 *   "123456‑001" (U+2011), "123456.001" and "123456/001" are one number, never 123456.
 * - A labelled value is read after its label and the shared separator, so "Order No-123456", "Order No: 123456" and
 *   "Order No 123456" all read 123456.
 * - The parts of a multi-part value are search-only: they can find an entry to compare, never prove or veto anything.
 * - At least 6 digits; never a date, an amount or a party identifier (registry code, VAT number, IBAN, personal code,
 *   phone number). CAMT metadata markers are stripped from a narrative first.
 * Global journal search and invoice-number equality keep their own keys (discovery only).
 */

export type TicketReferenceRole = "ticket" | "basket" | "order" | "number";

export interface TicketReference {
  /** The value as printed, complete (suffix kept). */
  readonly value: string;
  /** The comparison key: NFKC, upper case, dashes, slashes, underscores and dots removed. */
  readonly key: string;
  /** "number" for an unlabelled value (or the document's own number). */
  readonly role: TicketReferenceRole;
  /** A part of a longer value: finds an entry to compare, never proves or vetoes. */
  readonly searchOnly: boolean;
}

const DASHES = String.raw`\-\u2010-\u2015\u2212\uFE58\uFE63\uFF0D`;
const TOKEN = String.raw`[\p{L}\p{N}]+(?:(?:[${DASHES}/_]|\.(?=[\p{L}\p{N}]))[\p{L}\p{N}]+)*`;
const TOKEN_RE = new RegExp(TOKEN, "gu");
const PART_SPLIT_RE = new RegExp(String.raw`[${DASHES}/_.]`, "u");
const KEY_STRIP_RE = new RegExp(String.raw`[${DASHES}/_.]`, "gu");

const DOCUMENT_LABELS = String.raw`(?<label>${TICKET_NUMBER_LABEL}|${BASKET_OR_ORDER_LABEL})`;
// In a payment's narrative a bare "Pilet 2603200002" or "Ticket 2603200002" also names a ticket.
const ROW_LABELS = String.raw`(?<label>${TICKET_NUMBER_LABEL}|${BASKET_OR_ORDER_LABEL}|pileti?|ticket)`;
const labelledRe = (labels: string) => new RegExp(String.raw`(?<![\p{L}\p{N}])${labels}${LABEL_VALUE_SEPARATOR}(?<value>${TOKEN})`, "giu");
const DOCUMENT_LABELLED_RE = labelledRe(DOCUMENT_LABELS);
const ROW_LABELLED_RE = labelledRe(ROW_LABELS);

// Importer metadata is never a reference: the shared description codec keeps only the narrative (no trailing CAMT
// or direction marker, no leading Wise tag or reviewed head).
const narrativeOf = (text: string) => parseDescription(text).narrative;

// A date ("2026-03-20", "20.03.2026", "20/03/2026"): never an identifier, even with six digits.
const DATE_RE = /^(?:\d{4}[-/_.\u2010-\u2015]\d{1,2}[-/_.\u2010-\u2015]\d{1,2}|\d{1,2}[-/_.\u2010-\u2015]\d{1,2}[-/_.\u2010-\u2015]\d{4})$/u;
// An amount ("1234.56", "12345,67"): never an identifier.
const AMOUNT_RE = /^\d+[.,]\d{2}$/u;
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

/** A party or account identifier the supplier prints on every ticket: it never ties a row to one ticket. */
function isPartyIdentifier(token: string, before: string): boolean {
  return isValidEeRegistryCode(token) || VAT_NUMBER_RE.test(token) ||
    (/^[A-Z]{2}\d{2}/i.test(token) && isValidIban(token)) || isEstonianPersonalCode(token) ||
    /^372\d{7,8}$/.test(token) || PHONE_CONTEXT_RE.test(before);
}

/** The comparison key of a reference value. */
export function ticketReferenceKey(value: string): string {
  return value.normalize("NFKC").trim().toUpperCase().replace(KEY_STRIP_RE, "");
}

const digitCount = (value: string) => value.match(/\p{N}/gu)?.length ?? 0;

/** `value` (whole, at `index` in `source`) can be a reference: 6+ digits, not a date, an amount or a party identifier. */
function qualifies(value: string, source: string, index: number): boolean {
  if (digitCount(value) < 6 || DATE_RE.test(value) || AMOUNT_RE.test(value)) return false;
  // "123456,78": the integer part of a comma-decimal amount.
  if (/^\d+$/u.test(value) && /^,\d{2}(?!\d)/u.test(source.slice(index + value.length))) return false;
  const before = source.slice(Math.max(0, index - 24), index).split("\n").pop() ?? "";
  return !isPartyIdentifier(value, before) && !isPartyIdentifier(ticketReferenceKey(value), before);
}

function roleOf(label: string): TicketReferenceRole {
  const normalized = label.toLowerCase();
  if (/ostukorv|basket/u.test(normalized)) return "basket";
  if (/tellimus|order/u.test(normalized)) return "order";
  return "ticket";
}

function readReferences(text: string | null | undefined, labelled: RegExp, unlabelled = true): TicketReference[] {
  const source = narrativeOf((text ?? "").normalize("NFC"));
  const found = new Map<string, TicketReference>();
  const add = (reference: TicketReference) => {
    const id = `${reference.key}|${reference.searchOnly}`;
    const existing = found.get(id);
    // A labelled role wins over an unlabelled one for the same value.
    if (!existing || (existing.role === "number" && reference.role !== "number")) found.set(id, reference);
  };
  const covered: Array<[number, number]> = [];
  for (const match of source.matchAll(labelled)) {
    const value = match.groups!.value!;
    const valueIndex = match.index + match[0].length - value.length;
    covered.push([match.index, match.index + match[0].length]);
    if (qualifies(value, source, valueIndex)) {
      add({ value, key: ticketReferenceKey(value), role: roleOf(match.groups!.label!), searchOnly: false });
    }
  }
  for (const match of unlabelled ? source.matchAll(TOKEN_RE) : []) {
    const start = match.index;
    const end = start + match[0].length;
    if (covered.some(([from, to]) => start < to && end > from)) continue;
    if (qualifies(match[0], source, start)) add({ value: match[0], key: ticketReferenceKey(match[0]), role: "number", searchOnly: false });
  }
  for (const reference of [...found.values()]) {
    if (reference.searchOnly) continue;
    const parts = reference.value.split(PART_SPLIT_RE);
    if (parts.length < 2) continue;
    for (const part of parts) {
      if (digitCount(part) >= 6 && ticketReferenceKey(part) !== reference.key) {
        add({ value: part, key: ticketReferenceKey(part), role: reference.role, searchOnly: true });
      }
    }
  }
  return [...found.values()];
}

/**
 * The references a ticket prints that tie a payment to it: its labelled ticket, basket and order numbers and its own
 * number. Unlabelled numbers (a customer number printed on every ticket) never do.
 */
export function documentTicketReferences(text: string | null | undefined, invoiceNumber?: string | null): TicketReference[] {
  const references = readReferences(text, DOCUMENT_LABELLED_RE, false);
  const own = (invoiceNumber ?? "").trim();
  if (own && qualifies(own, own, 0) && !references.some(reference => !reference.searchOnly && reference.key === ticketReferenceKey(own))) {
    references.push({ value: own, key: ticketReferenceKey(own), role: "number", searchOnly: false });
  }
  return references;
}

/**
 * The references a bank row's narrative or reference field, or an entry's title or document number, carries:
 * labelled values (also a bare "Pilet …" or "Ticket …") and unlabelled whole values.
 */
export function textTicketReferences(text: string | null | undefined): TicketReference[] {
  return readReferences(text, ROW_LABELLED_RE);
}

/** The complete (not search-only) references. */
export const completeReferences = (references: readonly TicketReference[]) => references.filter(reference => !reference.searchOnly);

/** `value` is one whole reference by this reader: a short number or a fragment is not. */
export function isWholeTicketReference(value: string | null | undefined): boolean {
  const trimmed = (value ?? "").trim();
  const complete = completeReferences(textTicketReferences(trimmed));
  return complete.length === 1 && complete[0]!.value === trimmed;
}

/**
 * Two different numbers of one series: both have a suffix and share a part of at least 6 digits ("260320-001" and
 * "260320-002"). A plain number equal to one part (often a card row's date) is neither a match nor a conflict.
 */
export function sameSeriesOtherNumber(a: TicketReference, b: TicketReference): boolean {
  if (a.key === b.key) return false;
  const parts = (value: string) => value.toUpperCase().split(PART_SPLIT_RE);
  const partsA = parts(a.value);
  const partsB = parts(b.value);
  if (partsA.length < 2 || partsB.length < 2) return false;
  return partsA.some(part => digitCount(part) >= 6 && partsB.includes(part));
}
