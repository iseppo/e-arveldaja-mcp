import { normalizeCamtDescriptionLineBreaks } from "../camt/marker-identity.js";
import { parseDescription, withoutImporterMarkerSpans } from "../ledger-markers/description-codec.js";
import { isValidEeRegistryCode, isValidIban } from "../document-identifiers.js";
import { BASKET_OR_ORDER_LABEL, LABEL_VALUE_SEPARATOR, TICKET_NUMBER_LABEL, TICKET_VALUE_TOKEN } from "../travel-ticket-wording.js";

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
 * - At least 6 digits; never a date or a party identifier (registry code, VAT number, IBAN, personal code, phone
 *   number). An unlabelled amount ("1234.56", "12345,67") is no reference; a labelled value is kept whole whatever it
 *   looks like ("Pilet 123456.01" names a ticket).
 * - Every complete spelling is kept with its role and source field ("Order No 123456.001 Arve nr 123456001" keeps both),
 *   so a conflict sees every value; only the final proof is deduplicated by its key.
 * - Importer metadata never counts: line breaks (also `&#10;` / `&#xA;`) are decoded first, a description is read as
 *   its narrative (no trailing CAMT/direction marker, no leading Wise tag or reviewed head) and every marker-shaped span
 *   anywhere is cut out (text on either side stays). A reference field is read on its own, without the description grammar.
 * Global journal search and invoice-number equality keep their own keys (discovery only).
 */

export type TicketReferenceRole = "ticket" | "basket" | "order" | "invoice" | "number";
/** Where a reference was read: the ticket, a bank row's narrative or reference field, an entry's title or number. */
export type TicketReferenceField = "document" | "description" | "reference" | "title" | "document_number" | "text";

export interface TicketReference {
  /** The value as printed, complete (suffix kept). */
  readonly value: string;
  /** The comparison key: NFKC, upper case, dashes, slashes, underscores and dots removed. */
  readonly key: string;
  /** "number" for an unlabelled value (or the document's own number). */
  readonly role: TicketReferenceRole;
  /** A part of a longer value: finds an entry to compare, never proves or vetoes. */
  readonly searchOnly: boolean;
  /** The field it was read from. */
  readonly field: TicketReferenceField;
}

const DASHES = String.raw`\-\u2010-\u2015\u2212\uFE58\uFE63\uFF0D`;
const TOKEN = TICKET_VALUE_TOKEN;
const TOKEN_RE = new RegExp(TOKEN, "gu");
const PART_SPLIT_RE = new RegExp(String.raw`[${DASHES}/_.]`, "u");
const KEY_STRIP_RE = new RegExp(String.raw`[${DASHES}/_.]`, "gu");

const DOCUMENT_LABELS = String.raw`(?<label>${TICKET_NUMBER_LABEL}|${BASKET_OR_ORDER_LABEL})`;
// An invoice-number label in a payment's narrative ("Arve nr 123456001", "Invoice No 123"): another document's number.
const INVOICE_LABEL = String.raw`(?:arve|invoice)[ \t]*(?:nr|number|no)`;
// In a payment's narrative a bare "Pilet 2603200002" or "Ticket 2603200002" also names a ticket.
const ROW_LABELS = String.raw`(?<label>${TICKET_NUMBER_LABEL}|${BASKET_OR_ORDER_LABEL}|${INVOICE_LABEL}|pileti?|ticket)`;
const labelledRe = (labels: string) => new RegExp(String.raw`(?<![\p{L}\p{N}])${labels}${LABEL_VALUE_SEPARATOR}(?<value>${TOKEN})`, "giu");
const DOCUMENT_LABELLED_RE = labelledRe(DOCUMENT_LABELS);
const ROW_LABELLED_RE = labelledRe(ROW_LABELS);

/** Line breaks as stored by the API decoded (`&#10;`, `&#xA;`, CR LF): every reader splits on real ones. */
const decodedLineBreaks = (text: string) => normalizeCamtDescriptionLineBreaks(text.normalize("NFC")).replace(/\r\n?/g, "\n");

/**
 * The text of `field` that can carry identifiers: a description's narrative (the shared codec drops the trailing
 * CAMT/direction marker and the leading Wise tag or reviewed head), any other field as it is; then every marker-shaped
 * span is cut out. Also the text supplier names are matched in, so both decisions read the same words.
 */
export function ticketFieldText(text: string | null | undefined, field: TicketReferenceField): string {
  const decoded = decodedLineBreaks(text ?? "");
  return withoutImporterMarkerSpans(field === "description" ? parseDescription(decoded).narrative : decoded);
}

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

/**
 * `value` (whole, at `index` in `source`) can be a reference: 6+ digits, not a date or a party identifier, and when
 * unlabelled not an amount. A labelled value keeps its label's context: "Pilet 123456.01" is a ticket number.
 */
function qualifies(value: string, source: string, index: number, labelled = false): boolean {
  if (digitCount(value) < 6 || DATE_RE.test(value)) return false;
  // "1234.56", or "123456,78" (the integer part of a comma-decimal amount): an unlabelled amount.
  if (!labelled && (AMOUNT_RE.test(value) || (/^\d+$/u.test(value) && /^,\d{2}(?!\d)/u.test(source.slice(index + value.length))))) return false;
  const before = source.slice(Math.max(0, index - 24), index).split("\n").pop() ?? "";
  return !isPartyIdentifier(value, before) && !isPartyIdentifier(ticketReferenceKey(value), before);
}

function roleOf(label: string): TicketReferenceRole {
  const normalized = label.toLowerCase();
  if (/ostukorv|basket/u.test(normalized)) return "basket";
  if (/tellimus|order/u.test(normalized)) return "order";
  if (/^(?:arve|invoice)/u.test(normalized)) return "invoice";
  return "ticket";
}

function readReferences(
  text: string | null | undefined,
  field: TicketReferenceField,
  labelled: RegExp,
  unlabelled = true,
): TicketReference[] {
  const source = ticketFieldText(text, field);
  // Every complete spelling with its role is kept: conflicts compare them all (the proof dedupes by key).
  const found = new Map<string, TicketReference>();
  const add = (reference: TicketReference) => {
    const id = `${reference.value}|${reference.role}|${reference.searchOnly}`;
    if (!found.has(id)) found.set(id, reference);
  };
  const covered: Array<[number, number]> = [];
  for (const match of source.matchAll(labelled)) {
    let value = match.groups!.value!;
    const valueIndex = match.index + match[0].length - value.length;
    let end = match.index + match[0].length;
    // "Pilet 123456,01": a labelled value continued past a comma is kept whole, never cut to 123456.
    const continued = /^,\d+/u.exec(source.slice(end));
    if (continued) {
      value += continued[0];
      end += continued[0].length;
    }
    covered.push([match.index, end]);
    if (qualifies(value, source, valueIndex, true)) {
      add({ value, key: ticketReferenceKey(value), role: roleOf(match.groups!.label!), searchOnly: false, field });
    }
  }
  for (const match of unlabelled ? source.matchAll(TOKEN_RE) : []) {
    const start = match.index;
    const end = start + match[0].length;
    if (covered.some(([from, to]) => start < to && end > from)) continue;
    if (qualifies(match[0], source, start)) add({ value: match[0], key: ticketReferenceKey(match[0]), role: "number", searchOnly: false, field });
  }
  for (const reference of [...found.values()]) {
    if (reference.searchOnly) continue;
    const parts = reference.value.split(PART_SPLIT_RE);
    if (parts.length < 2) continue;
    for (const part of parts) {
      if (digitCount(part) >= 6 && ticketReferenceKey(part) !== reference.key) {
        add({ value: part, key: ticketReferenceKey(part), role: reference.role, searchOnly: true, field });
      }
    }
  }
  return [...found.values()];
}

/** The document prints `value` complete: one of its whole values has the same key (a cut "123456" of "123456.001" does not). */
export function documentPrintsWhole(text: string | null | undefined, value: string | null | undefined): boolean {
  const key = ticketReferenceKey(value ?? "");
  if (!key) return false;
  const source = ticketFieldText(text, "document");
  return [...source.matchAll(TOKEN_RE)].some(match => ticketReferenceKey(match[0]) === key);
}

/**
 * The references a ticket prints that tie a payment to it: its labelled ticket, basket and order numbers and its own
 * (booking) number when the document independently prints that number complete. A reviewed or suggested booking
 * number that is cut ("123456" read from "Pileti nr 123456.001") or not printed proves nothing. Unlabelled numbers (a
 * customer number printed on every ticket) never do.
 */
export function documentTicketReferences(text: string | null | undefined, invoiceNumber?: string | null): TicketReference[] {
  const references = readReferences(text, "document", DOCUMENT_LABELLED_RE, false);
  const own = (invoiceNumber ?? "").trim();
  if (own && qualifies(own, own, 0) && documentPrintsWhole(text, own) &&
    !references.some(reference => !reference.searchOnly && reference.key === ticketReferenceKey(own))) {
    references.push({ value: own, key: ticketReferenceKey(own), role: "number", searchOnly: false, field: "document" });
  }
  return references;
}

/**
 * The references a bank row's narrative or reference field, or an entry's title or document number, carries:
 * labelled values (also a bare "Pilet …" or "Ticket …") and unlabelled whole values.
 */
export function textTicketReferences(text: string | null | undefined, field: TicketReferenceField = "text"): TicketReference[] {
  return readReferences(text, field, ROW_LABELLED_RE);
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
