import { XMLParser, XMLValidator } from "fast-xml-parser";
import { roundMoney } from "../money.js";
import { exactCents } from "../money-cents.js";
import { assertRealDate, capture, reject } from "./preflight.js";
import { normalizeOptionalReference } from "./duplicate-identity.js";
import { stripSandboxMarkers } from "../sandbox-markers.js";
import { instantMs, tallinnDateOf } from "../settlement-time.js";
import { isStrictDate } from "../strict-date.js";
import type {
  CamtLegacyIdentity,
  CamtParseResult,
  CamtStatementMetadata,
  CamtPreflightResult,
  ImportRejectedField,
  ParsedCamtEntry,
} from "./types.js";

// PURE CAMT.053 XML parser. Imports only fast-xml-parser, the pure money
// helpers, and the pure preflight/identity helpers. No MCP, HTTP, filesystem,
// audit, or environment module.

const XML_DTD_PATTERN = /<!(?:DOCTYPE|ENTITY)/i;

/**
 * A date-only value date (ValDt/Dt, no DtTm): another day than BookgDt is a
 * booking-date mismatch (the movement may belong to that day in the other
 * source); one that is not a date is held like an unreadable DtTm.
 */
function valueDateCheck(
  rawValueDate: string | undefined,
  entryDate: string | undefined,
): { booking_date_mismatch?: true; hold?: { code: typeof CAMT_SETTLEMENT_TIME_UNREADABLE; note: string } } {
  if (rawValueDate === undefined || rawValueDate.trim() === "" || entryDate === undefined) return {};
  if (!isStrictDate(rawValueDate.trim())) {
    return { hold: { code: CAMT_SETTLEMENT_TIME_UNREADABLE, note: "The statement's value date (ValDt/Dt) could not be read, so the row's booking day cannot be checked. Not created; check the row against the bank statement." } };
  }
  return rawValueDate.trim() !== entryDate ? { booking_date_mismatch: true } : {};
}

/**
 * BookgDt/DtTm (no BookgDt/Dt): with an offset, a Tallinn day other than the
 * date as written is a booking-date mismatch, and an offset-bearing value that
 * is not an instant is held. A local DtTm (no offset) is its written date.
 */
function bookingDateTimeCheck(
  rawBookingDateTime: string | undefined,
  entryDate: string | undefined,
): { booking_date_mismatch?: true; hold?: { code: typeof CAMT_SETTLEMENT_TIME_UNREADABLE; note: string } } {
  const value = rawBookingDateTime?.trim();
  if (value === undefined || value === "" || entryDate === undefined) return {};
  if (!/(?:Z|[+-]\d{2}:?\d{2})$/i.test(value)) return {};
  const ms = instantMs(value);
  if (ms === undefined) {
    return { hold: { code: CAMT_SETTLEMENT_TIME_UNREADABLE, note: "The statement's booking time (BookgDt/DtTm) could not be read, so the row's booking day cannot be checked. Not created; check the row against the bank statement." } };
  }
  return tallinnDateOf(ms) !== entryDate ? { booking_date_mismatch: true } : {};
}

/** Hold code: a ValDt/DtTm is present but cannot be read as an instant. */
export const CAMT_SETTLEMENT_TIME_UNREADABLE = "camt_settlement_time_unreadable";

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  processEntities: false,
  trimValues: true,
  // Keep every tag value as raw text. The parser's built-in number coercion
  // rewrites the lexeme before it can be validated — it turns "1e2" into 100
  // and "0x10" into 16, so a statement could launder a hex or exponent literal
  // into a booked amount that strict validation never sees. It also silently
  // drops leading zeros from identifiers. M05 validates the bytes as sent.
  parseTagValue: false,
  // Strip XML namespace prefixes so a namespace-qualified statement
  // (<ns:Document>…) parses under the same unprefixed keys (Document, Stmt, …)
  // this code navigates by. Without it, valid prefixed CAMT files fail with
  // "Expected exactly one <Stmt>, found 0".
  removeNSPrefix: true,
});

/**
 * Parse after a well-formedness check: `parse()` alone closes a truncated document, accepts
 * mis-nested closing tags and keeps elements after the root, so a cut-off or corrupt export could
 * read as a shorter, valid-looking statement. (The bundled validator is marked deprecated in favour
 * of the separate fast-xml-validator package, which would add three dependencies for the same check.)
 */
function parseWellFormedXml(xml: string): unknown {
  // Blank lines before the XML declaration are a common export slip the parser has always read.
  const leading = /^\uFEFF?\s+/.exec(xml)?.[0] ?? "";
  const validation = XMLValidator.validate(xml.slice(leading.length));
  if (validation !== true) {
    // The validator's message quotes tag names from the file (untrusted text); report only its fixed
    // error code and the position, counted in the file as given.
    const { code, line, col } = validation.err;
    const fileLine = line + (leading.match(/\n/g)?.length ?? 0);
    throw new Error(`CAMT.053 XML is not well-formed (${code}, line ${fileLine}, column ${col}). Export the statement from the bank again.`);
  }
  const parsed: unknown = xmlParser.parse(xml);
  // One top-level element (the XML declaration and other processing instructions aside) and never a
  // repeated <Document>. A single other root (a lone <Ntry>) is left to the "no <Stmt>" explanation.
  const roots = parsed !== null && typeof parsed === "object" ? Object.keys(parsed).filter((key) => !key.startsWith("?")) : [];
  if (roots.length > 1 || Array.isArray((parsed as Record<string, unknown> | null)?.Document)) {
    throw new Error("CAMT.053 XML must have exactly one top-level <Document> element. Export the statement from the bank again.");
  }
  return parsed;
}

const CAMT_MONEY_REGEX = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/;
const CURRENCY_REGEX = /^[A-Z]{3}$/;
const CAMT_DATE_TIME_REGEX =
  /^(\d{4}-\d{2}-\d{2})(?:T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|([+-])(\d{2}):(\d{2}))?)?$/;

function parseCamtMoney(value: unknown, row: string, field: string): number {
  const text = String(value ?? "").trim();
  if (!CAMT_MONEY_REGEX.test(text)) {
    return reject(row, field, value, "CAMT amount must be a fully consumed finite decimal");
  }
  const amount = Number(text);
  return Number.isFinite(amount) ? amount : reject(row, field, value, "CAMT amount must be finite");
}

function parseCamtDate(value: unknown, row: string, field: string): string {
  const text = String(value ?? "").trim();
  const match = CAMT_DATE_TIME_REGEX.exec(text);
  if (!match) return reject(row, field, value, "Expected a complete CAMT YYYY-MM-DD or ISO date-time");

  // Retain the LEXICAL calendar prefix — converting through Date would shift the
  // day for offsets far from UTC.
  const date = assertRealDate(match[1]!, row, field, value);

  if (match[2] !== undefined && (Number(match[2]) > 23 || Number(match[3]) > 59 || Number(match[4]) > 59)) {
    return reject(row, field, value, "Impossible CAMT clock time");
  }
  if (match[6] !== undefined) {
    const offsetHours = Number(match[6]);
    const offsetMinutes = Number(match[7]);
    if (offsetHours > 14 || offsetMinutes > 59 || (offsetHours === 14 && offsetMinutes !== 0)) {
      return reject(row, field, value, "Invalid CAMT timezone offset");
    }
  }
  return date;
}

/**
 * The validated calendar day (YYYY-MM-DD) of a CAMT date or date-time, using the
 * same strict rule as the parser; undefined when absent or invalid. The
 * statement period strings are kept verbatim in statement_metadata, so callers
 * that compare periods take the day through this instead of slicing.
 */
export function camtDateDay(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  try {
    return parseCamtDate(value, "camt:statement:1", "period");
  } catch {
    return undefined;
  }
}

/** Validated CAMT dates without an offset already name a local calendar day. */
export function camtTallinnDay(value: string | undefined): string | undefined {
  const ms = instantMs(value);
  return ms === undefined ? value?.slice(0, 10) : tallinnDateOf(ms);
}

function parseCurrency(value: unknown, row: string, field: string): string {
  const text = String(value ?? "").trim().toUpperCase();
  return CURRENCY_REGEX.test(text)
    ? text
    : reject(row, field, value, "Expected a three-letter ISO currency code");
}

type XmlRecord = Record<string, unknown>;

function asArray<T>(value: T | T[] | undefined | null): T[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

function asRecord(value: unknown): XmlRecord | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as XmlRecord
    : undefined;
}

function textOf(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    const normalized = String(value).trim();
    return normalized || undefined;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const text = textOf(item);
      if (text) return text;
    }
    return undefined;
  }

  const record = asRecord(value);
  if (!record) return undefined;
  const directText = record["#text"];
  if (typeof directText === "string" || typeof directText === "number" || typeof directText === "boolean") {
    const normalized = String(directText).trim();
    return normalized || undefined;
  }

  return undefined;
}

function valueAt(node: unknown, path: string[]): unknown {
  let current = node;
  for (const key of path) {
    const record = asRecord(current);
    if (!record) return undefined;
    current = record[key];
  }
  return current;
}

function textAt(node: unknown, path: string[]): string | undefined {
  return textOf(valueAt(node, path));
}

// Source free text (names, remittance info, references, IBAN/registry ids)
// with literal sandbox delimiter tokens removed at parse time, so a planted
// `<<UNTRUSTED_OCR_…>>` can never reach a stored description, client name,
// marker signature or plan digest. Text without a marker is returned unchanged,
// keeping every existing identity key byte-identical. Strict-validated fields
// (amounts, dates, currency, direction) keep plain textAt so a marker there is
// still rejected rather than laundered.
function sourceTextOf(value: unknown): string | undefined {
  const text = textOf(value);
  return text === undefined ? undefined : textOf(stripSandboxMarkers(text));
}

function sourceTextAt(node: unknown, path: string[]): string | undefined {
  return sourceTextOf(valueAt(node, path));
}

function sourceTextArrayAt(node: unknown, path: string[]): string[] {
  return asArray(valueAt(node, path))
    .map(item => sourceTextOf(item))
    .filter((item): item is string => !!item);
}

function parseAmountNode(
  node: unknown,
  fallbackCurrency: string | undefined,
  sourceRowId: string,
  field = "amount",
): { amount: number; currency: string; text: string } | undefined {
  const amountText = textOf(node);
  if (!amountText) return undefined;

  const currencyText = textOf(asRecord(node)?.["@_Ccy"]);
  return {
    amount: parseCamtMoney(amountText, sourceRowId, field),
    currency: currencyText === undefined
      ? (fallbackCurrency ?? "EUR")
      : parseCurrency(currencyText, sourceRowId, `${field}_currency`),
    // The raw lexeme, so a later rule (positivity) can echo the bytes the file
    // actually carried rather than a reparsed number: `value` is the operator's
    // handle on the source document, and it is what the output boundary wraps.
    text: amountText,
  };
}

function parseOriginalAmountNode(
  txDetails: unknown,
  fallbackCurrency: string | undefined,
  sourceRowId: string,
): { amount: number; currency: string } | undefined {
  const amount =
    parseAmountNode(valueAt(txDetails, ["AmtDtls", "TxAmt", "Amt"]), fallbackCurrency, sourceRowId, "original_amount") ??
    parseAmountNode(valueAt(txDetails, ["AmtDtls", "InstdAmt", "Amt"]), fallbackCurrency, sourceRowId, "original_amount");
  // Direction is carried separately, so an original amount is positive.
  if (amount && !(amount.amount > 0)) {
    return reject(sourceRowId, "original_amount", amount.text, "CAMT original amount must be positive");
  }
  return amount;
}

function collectTransactionDetails(entryNode: unknown): Array<unknown | undefined> {
  const detailNodes = asArray(valueAt(entryNode, ["NtryDtls"]))
    .flatMap((detailBlock) => asArray(valueAt(detailBlock, ["TxDtls"])));

  return detailNodes.length > 0 ? detailNodes : [undefined];
}

// A batch must reconcile without rounding the bank's individual amounts.
function batchReconciles(amounts: Array<number | undefined>, total: number): boolean {
  try {
    let sum = 0;
    for (const amount of amounts) {
      if (amount === undefined || amount <= 0 || roundMoney(amount) !== amount) return false;
      sum += exactCents(amount);
    }
    return roundMoney(total) === total && sum === exactCents(total);
  } catch {
    // Amounts outside the safe integer-cent range cannot prove a split.
    return false;
  }
}

function bookedLegAmount(
  details: unknown,
  original: { amount: number; currency: string } | undefined,
  currency: string,
  direction: "DBIT" | "CRDT",
  rowId: string,
  singleEntryAmount: number | undefined,
): number | undefined {
  const legDirection = valueAt(details, ["CdtDbtInd"]);
  if (legDirection !== undefined && legDirection !== direction) return undefined;
  const directNode = valueAt(details, ["Amt"]);
  const direct = capture([], () => parseAmountNode(directNode, currency, rowId));
  if (directNode !== undefined && (Array.isArray(directNode) || !direct || direct.amount <= 0 ||
      (direct.currency !== currency && (singleEntryAmount === undefined || !original ||
        original.currency !== direct.currency || original.amount !== direct.amount)))) return undefined;
  const counterNode = valueAt(details, ["AmtDtls", "CntrValAmt", "Amt"]);
  const counter = capture([], () => parseAmountNode(counterNode, currency, rowId));
  const converted = counter?.currency === currency ? counter.amount : undefined;
  // InstdAmt is the instructed amount before any charges. It cannot
  // contradict direct booking evidence. A lone detail may supply only a
  // foreign original or no amount at all: the entry already gives its value.
  const instructedOnly = valueAt(details, ["AmtDtls", "TxAmt", "Amt"]) === undefined;
  const useOriginal = !instructedOnly || (direct === undefined && converted === undefined && singleEntryAmount === undefined);
  const originalBooked = useOriginal && original?.currency === currency ? original.amount : undefined;
  const booked = (direct?.currency === currency ? direct.amount : undefined) ?? originalBooked ?? converted ?? singleEntryAmount;
  // Direct booked values in v08 can coexist with foreign originals. Never
  // choose between conflicting representations in the booked currency.
  if (booked === undefined ||
      (originalBooked !== undefined && originalBooked !== booked) ||
      (converted !== undefined && converted !== booked)) return undefined;
  return booked;
}

// Reproduce the old allocation ONLY for matching previously imported rows.
function legacySplitAmounts(totalAmount: number, txOriginalAmounts: Array<number | undefined>): number[] {
  if (txOriginalAmounts.length <= 1) return [totalAmount];

  const canSplitProportionally = txOriginalAmounts.every((amount) => amount !== undefined && amount > 0);
  const weights = canSplitProportionally
    ? txOriginalAmounts.map((amount) => amount!)
    : txOriginalAmounts.map(() => 1);
  const totalWeight = weights.reduce((sum, amount) => sum + amount, 0);

  if (totalWeight <= 0) {
    return txOriginalAmounts.map((_, index) =>
      index === txOriginalAmounts.length - 1
        ? roundMoney(totalAmount)
        : 0,
    );
  }

  const allocated: number[] = [];
  let allocatedTotal = 0;

  for (let index = 0; index < weights.length; index++) {
    if (index === weights.length - 1) {
      allocated.push(roundMoney(totalAmount - allocatedTotal));
      continue;
    }

    const amount = roundMoney(totalAmount * (weights[index]! / totalWeight));
    allocated.push(amount);
    allocatedTotal = roundMoney(allocatedTotal + amount);
  }

  return allocated;
}

function extractOrgIdByScheme(party: unknown, schemeCode: string): string | undefined {
  const others = asArray(valueAt(party, ["Id", "OrgId", "Othr"]));
  for (const other of others) {
    if (textAt(other, ["SchmeNm", "Cd"]) === schemeCode) {
      return sourceTextAt(other, ["Id"]);
    }
  }
  return undefined;
}

function extractIban(account: unknown): string | undefined {
  return sourceTextAt(account, ["Id", "IBAN"]);
}

// camt.053.001.08 (LHV's newer export) wraps the party in <Pty>
// (<Dbtr><Pty><Nm>…</Nm></Pty></Dbtr>); camt.053.001.02 puts <Nm>/<Id> directly
// under <Dbtr>. A party given only as an agent (<Dbtr><Agt>) has no name or code.
function partyOf(node: unknown): unknown {
  return valueAt(node, ["Pty"]) ?? node;
}

function pickCounterparty(txDetails: unknown, direction: "CRDT" | "DBIT"): { party?: unknown; account?: unknown } {
  const parties = valueAt(txDetails, ["RltdPties"]);
  if (direction === "CRDT") {
    return {
      party: partyOf(valueAt(parties, ["Dbtr"])),
      account: valueAt(parties, ["DbtrAcct"]),
    };
  }

  return {
    party: partyOf(valueAt(parties, ["Cdtr"])),
    account: valueAt(parties, ["CdtrAcct"]),
  };
}

export function summarizeEntries(entries: ParsedCamtEntry[]): CamtParseResult["summary"] {
  const summary = {
    entry_count: entries.length,
    credit_count: 0,
    credit_total: 0,
    debit_count: 0,
    debit_total: 0,
    duplicate_count: 0,
  };

  for (const entry of entries) {
    if (entry.direction === "CRDT") {
      summary.credit_count += 1;
      summary.credit_total += entry.amount;
    } else {
      summary.debit_count += 1;
      summary.debit_total += entry.amount;
    }
    if (entry.duplicate) {
      summary.duplicate_count += 1;
    }
  }

  summary.credit_total = roundMoney(summary.credit_total);
  summary.debit_total = roundMoney(summary.debit_total);
  return summary;
}

/**
 * Statement totals as an assistant reads them: per currency, with the
 * direction from the account holder's view and the scope spelled out. A bare
 * `credit_total: 400` was read as 400 cents (GEAR P12) and CRDT/DBIT got
 * swapped with ledger debit/credit (P01). Currency comes from the summed
 * entries themselves, never from a sample or a default.
 */
export type CamtStatementTotals =
  & { readonly display: string }
  & { readonly [key: `incoming_${string}` | `outgoing_${string}`]: number };

export function camtStatementTotals(entries: readonly ParsedCamtEntry[]): CamtStatementTotals {
  const byCurrency = new Map<string, { incoming: number; outgoing: number }>();
  for (const entry of entries) {
    const currency = entry.currency || "UNKNOWN";
    const sums = byCurrency.get(currency) ?? { incoming: 0, outgoing: 0 };
    if (entry.direction === "CRDT") sums.incoming += entry.amount;
    else sums.outgoing += entry.amount;
    byCurrency.set(currency, sums);
  }
  const currencies = [...byCurrency.keys()].sort((left, right) =>
    Number(right === "EUR") - Number(left === "EUR") || left.localeCompare(right));
  const totals: Record<string, number | string> = {};
  const parts: string[] = [];
  for (const currency of currencies) {
    const incoming = roundMoney(byCurrency.get(currency)!.incoming);
    const outgoing = roundMoney(byCurrency.get(currency)!.outgoing);
    totals[`incoming_${currency.toLowerCase()}`] = incoming;
    totals[`outgoing_${currency.toLowerCase()}`] = outgoing;
    parts.push(`money in ${incoming.toFixed(2)} ${currency}, money out ${outgoing.toFixed(2)} ${currency}`);
  }
  totals.display = `Whole statement incl. rows not created: ${parts.length > 0 ? parts.join("; ") : "no entries"}`;
  return totals as CamtStatementTotals;
}

/**
 * Number of CAMT.053 `<Stmt>` statements in the XML, read with the same parser
 * and path the import uses; undefined when the XML cannot be parsed at all.
 */
export function countCamtStatements(xml: string): number | undefined {
  if (XML_DTD_PATTERN.test(xml)) return undefined;
  try {
    return asArray(valueAt(parseWellFormedXml(xml), ["Document", "BkToCstmrStmt", "Stmt"])).length;
  } catch {
    return undefined;
  }
}

// Offset of Europe/Tallinn (EET/EEST) at a zone-less local time. Estonian
// banks write local time; the creation stamp's own zone (often Z) is not it.
function tallinnOffset(local: string): string {
  const instant = Date.parse(local.slice(0, 19) + "Z");
  if (Number.isNaN(instant)) return "+02:00";
  const name = new Intl.DateTimeFormat("en-US", { timeZone: "Europe/Tallinn", timeZoneName: "longOffset" })
    .formatToParts(new Date(instant)).find(part => part.type === "timeZoneName")?.value;
  return name?.match(/[+-]\d\d:\d\d$/)?.[0] ?? "+02:00";
}

// An exclusive end at the next day's midnight (T00:00:00[.000]) closes the
// previous day; express it as that day's 23:59:59.999 in the same clock.
// Only when the statement proves nothing of that day is covered: a booked
// entry or the period start on that day (or no such evidence at all) means
// the midnight may be a plain date, and it is kept as written.
export function closeExclusiveMidnight(value: string | undefined, coveredThrough: string | undefined): string | undefined {
  const match = value?.match(/^(\d{4}-\d{2}-\d{2})T00:00:00(?:\.0+)?(Z|[+-]\d\d:\d\d)?$/);
  if (!match || !coveredThrough || coveredThrough >= match[1]) return value;
  const previous = new Date(Date.parse(match[1] + "T00:00:00Z") - 86_400_000).toISOString().slice(0, 10);
  return `${previous}T23:59:59.999${match[2] ?? ""}`;
}

// Day end reached when the clock time is at least 23:59:59 (any fraction).
function reachesDayEnd(value: string): boolean {
  const time = value.match(/T(\d\d):(\d\d):(\d\d)/);
  return !!time && Number(time[1]) * 3600 + Number(time[2]) * 60 + Number(time[3]) >= 86_399;
}

// Compare instants only after validating their calendar and clock. A missing
// offset shares the statement's other cutoff clock, else Europe/Tallinn
// local time; never the creation stamp's zone or the server's local zone.
function closingDayGap(
  rawEnd: string | undefined, rawClosing: string | undefined, lastEntry: string | undefined, stamps: unknown[],
  coveredThrough: string | undefined,
): CamtStatementMetadata["incomplete_day"] {
  const end = closeExclusiveMidnight(rawEnd, coveredThrough);
  const closing = closeExclusiveMidnight(rawClosing, coveredThrough);
  const periodDay = camtDateDay(end);
  const closingDate = camtDateDay(closing);
  const date = periodDay && closingDate ? (periodDay > closingDate ? periodDay : closingDate)
    : periodDay ?? closingDate ?? lastEntry;
  if (!date) return undefined;
  const next = `You can import the listed rows. Download a new statement including ${date} after that day ends and preview it again before reconciling. This file's closing balance will not be checked or saved as final.`;
  const zone = (value: string) => value.match(/(?:Z|[+-]\d\d:\d\d)$/)?.[0];
  const cutoffs = [end, closing].filter((v): v is string => !!v && v.startsWith(date + "T"));
  if (!cutoffs.length) cutoffs.push(`${date}T23:59:59.999`);
  const statementZone = cutoffs.map(zone).find(Boolean);
  const gap = (reason: NonNullable<CamtStatementMetadata["incomplete_day"]>["reason"], detail: string, created?: string) =>
    ({ date, reason, ...(created ? { created_at: created } : {}), message: `${detail} Later transactions may be missing. ${next}` });
  let early: string | undefined;
  let createdDay: string | undefined;
  let earliest = Infinity;
  for (const raw of stamps) {
    if (raw === undefined) continue;
    const created = textOf(raw);
    if (!created || !created.includes("T") || !camtDateDay(created)) {
      return gap("invalid_creation_time", `Cannot verify the statement creation time for ${date}.`);
    }
    const clock = (value: string) => statementZone ?? tallinnOffset(value);
    const instant = (value: string) => Date.parse(zone(value) ? value : value + clock(value));
    const offset = clock(date + "T12:00:00");
    const time = instant(created);
    if (time < earliest && cutoffs.some(cutoff => time < instant(cutoff))) {
      early = created;
      earliest = time;
      // Express creation in the statement's clock. An export requested
      // through Friday but generated Wednesday cannot cover Wednesday.
      const midnight = date + "T00:00:00";
      const shift = Date.parse(midnight + "Z") - Date.parse(midnight + offset);
      createdDay = new Date(time + shift).toISOString().slice(0, 10);
    }
  }
  if (early) {
    const warning = gap("early_creation", `Statement created at ${early} before the end of ${date}.`, early);
    if (!createdDay || createdDay >= date) return warning;
    return { ...warning, incomplete_from: createdDay,
      message: `Recheck the whole interval from ${createdDay} through ${date}. ${warning.message}` };
  }
  if (periodDay && end?.includes("T") && !reachesDayEnd(end)) {
    return gap("partial_period", `The statement period ends at ${rawEnd}.`);
  }
  if (closingDate && closing?.includes("T") && !reachesDayEnd(closing)) {
    return gap("partial_balance", `The balance is dated ${rawClosing}, before day end.`);
  }
  return undefined;
}

function buildStatement(xml: string, rejected: ImportRejectedField[]): CamtParseResult {
  if (XML_DTD_PATTERN.test(xml)) {
    throw new Error("CAMT.053 files must not contain DOCTYPE or ENTITY declarations");
  }
  const parsed = parseWellFormedXml(xml);
  const statements = asArray(valueAt(parsed, ["Document", "BkToCstmrStmt", "Stmt"]));

  if (statements.length === 0) {
    throw new Error(
      "No CAMT.053 <Stmt> statement found: this XML is not a bank statement export (for example a single <Ntry> entry). " +
      "Export the full statement from the bank.",
    );
  }
  if (statements.length !== 1) {
    throw new Error(
      `Expected exactly one <Stmt> in CAMT.053 file, found ${statements.length}. ` +
      "Split multi-statement CAMT exports into separate XML files and import them one statement at a time.",
    );
  }

  const statement = statements[0];
  // The declared period may cover all pages. Only a first and final page
  // proves complete coverage when either level declares pagination.
  const partialPage = [
    valueAt(parsed, ["Document", "BkToCstmrStmt", "GrpHdr", "MsgPgntn"]),
    valueAt(statement, ["StmtPgntn"]),
  ].some(page => page !== undefined &&
    (valueAt(page, ["PgNb"]) !== "1" || valueAt(page, ["LastPgInd"]) !== "true"));
  const accountIban = textAt(statement, ["Acct", "Id", "IBAN"]);
  if (!accountIban) {
    throw new Error("CAMT.053 file is missing statement account IBAN");
  }

  // Held to the same three-letter rule as every <Amt Ccy=""> attribute: this
  // value is the fallback currency for any amount that carries no attribute of
  // its own, so it reaches cl_currencies_id on the mutation payload, and it is
  // emitted in statement_metadata, which wraps only statement_id and bank_name.
  const rawAccountCurrency = textAt(statement, ["Acct", "Ccy"]);
  const accountCurrency = rawAccountCurrency === undefined
    ? "EUR"
    : capture(rejected, () => parseCurrency(rawAccountCurrency, "camt:statement:1", "account_currency")) ?? "EUR";

  // Statement period strings are validated but preserved verbatim on success.
  const periodFrom = textAt(statement, ["FrToDt", "FrDtTm"]) ?? textAt(statement, ["FrToDt", "FrDt"]);
  const periodTo = textAt(statement, ["FrToDt", "ToDtTm"]) ?? textAt(statement, ["FrToDt", "ToDt"]);
  if (periodFrom !== undefined) capture(rejected, () => parseCamtDate(periodFrom, "camt:statement:1", "period_from"));
  if (periodTo !== undefined) capture(rejected, () => parseCamtDate(periodTo, "camt:statement:1", "period_to"));

  const balances = asArray(valueAt(statement, ["Bal"])).map((balanceNode, balanceIndex) => {
    const rowId = `camt:balance:${balanceIndex + 1}`;
    const balanceCode = textAt(balanceNode, ["Tp", "CdOrPrtry", "Cd"]);
    // A balance amount may legitimately be zero; its sign is carried separately
    // by CdtDbtInd, so only the lexeme itself is validated here.
    const amount = capture(rejected, () => parseAmountNode(valueAt(balanceNode, ["Amt"]), accountCurrency, rowId));
    const rawDate = textAt(balanceNode, ["Dt", "Dt"]) ?? textAt(balanceNode, ["Dt", "DtTm"]);
    const date = rawDate === undefined
      ? undefined
      : capture(rejected, () => parseCamtDate(rawDate, rowId, "balance_date"));
    // Validated under the same row identity as the balance amount and date.
    // The direction decides the balance's sign, so an unvalidated value here
    // misstates the statement rather than merely echoing bad bytes. (This is a
    // local justification, not a completeness claim: statement_metadata still
    // emits bank_bic raw, an optional identifier nothing reads. The iban is
    // not in that set — it is required, and H08 validates it at the
    // statement-binding gate via assertStatementAccountMatchesDimension.)
    const rawDirection = textAt(balanceNode, ["CdtDbtInd"]);
    const direction = rawDirection === undefined
      ? undefined
      : capture(rejected, () => rawDirection === "CRDT" || rawDirection === "DBIT"
        ? rawDirection
        : reject(rowId, "balance_direction", rawDirection, "CAMT direction must be CRDT or DBIT"));
    return {
      code: balanceCode,
      rawDate,
      balance: amount && {
        amount: amount.amount,
        currency: amount.currency,
        direction,
        date,
      },
    };
  });

  const openingBalance = balances.find(balance => balance.code === "OPBD")?.balance;
  const closes = balances.filter(balance => balance.code === "CLBD");
  const close = closes[0];

  const entries: ParsedCamtEntry[] = [];
  for (const [entryIndex, entryNode] of asArray(valueAt(statement, ["Ntry"])).entries()) {
    // Positional identity only. The statement <Id> is attacker-controlled and
    // must never appear in a row identity.
    const entryRowId = `camt:ntry:${entryIndex + 1}`;

    const rawDirection = textAt(entryNode, ["CdtDbtInd"]);
    const direction = rawDirection === "CRDT" || rawDirection === "DBIT"
      ? rawDirection
      : capture(rejected, () => reject(entryRowId, "direction", rawDirection, "CAMT direction must be CRDT or DBIT"));

    // Only a booked entry (BOOK, or no status) is a ledger movement; a pending
    // (PDNG) or informational (INFO) one may still change or reappear booked.
    // camt.053.001.02 carries <Sts>BOOK</Sts>, .08 <Sts><Cd>BOOK</Cd></Sts>.
    const statusNode = valueAt(entryNode, ["Sts"]);
    const rawStatus = textAt(entryNode, ["Sts"]) ?? textAt(entryNode, ["Sts", "Cd"]);
    const statusBooked = statusNode === undefined || rawStatus === "BOOK" ||
      capture(rejected, () => reject(entryRowId, "status", rawStatus, "Only booked (BOOK) CAMT entries can be imported; pending or informational entries are not booked yet"));

    const rawDate = textAt(entryNode, ["BookgDt", "Dt"]) ?? textAt(entryNode, ["BookgDt", "DtTm"]);
    const entryDate = rawDate === undefined
      ? capture(rejected, () => reject(entryRowId, "booking_date", rawDate, "CAMT entry is missing a booking date"))
      : capture(rejected, () => parseCamtDate(rawDate, entryRowId, "booking_date"));

    const entryAmount = capture(rejected, () => {
      const amount = parseAmountNode(valueAt(entryNode, ["Amt"]), accountCurrency, entryRowId);
      if (!amount) return reject(entryRowId, "amount", undefined, "CAMT entry is missing an amount");
      // Direction is carried separately, so a booked entry amount is positive.
      if (!(amount.amount > 0)) return reject(entryRowId, "amount", amount.text, "CAMT entry amount must be positive");
      return amount;
    });

    // camt.053.001.08 carries the settlement instant in ValDt/DtTm (with an
    // offset); .02 has none. Only a well-formed instant is kept: it is the `t=`
    // evidence of cross-source matching, and its Europe/Tallinn day must be the
    // booking day, else the whole day goes to review (camt_booking_date_mismatch).
    const rawSettlement = textAt(entryNode, ["ValDt", "DtTm"]);
    const settlementMs = instantMs(rawSettlement);
    // A DtTm that is present but unreadable is never dropped: without it the
    // booking-date check cannot run, so the row is held (fail-safe).
    const settlement = settlementMs !== undefined && entryDate !== undefined
      ? {
          settlement_time: rawSettlement!,
          ...(tallinnDateOf(settlementMs) !== entryDate ? { booking_date_mismatch: true as const } : {}),
        }
      : rawSettlement !== undefined && rawSettlement.trim() !== ""
        ? { hold: { code: CAMT_SETTLEMENT_TIME_UNREADABLE, note: "The statement's settlement time (ValDt/DtTm) could not be read, so the row's booking day cannot be checked. Not created; check the row against the bank statement." } satisfies ParsedCamtEntry["hold"] }
        : valueDateCheck(textAt(entryNode, ["ValDt", "Dt"]), entryDate);
    // A BookgDt given as a DtTm with an offset is booked on its date as
    // written; its Europe/Tallinn day must be that day, else the row is held
    // like a ValDt mismatch (an LHV MCP row dates the movement in Tallinn).
    const bookingCheck = bookingDateTimeCheck(
      textAt(entryNode, ["BookgDt", "Dt"]) === undefined ? textAt(entryNode, ["BookgDt", "DtTm"]) : undefined, entryDate);
    const dayChecks = {
      ...bookingCheck,
      ...settlement,
      ...(bookingCheck.booking_date_mismatch === true ? { booking_date_mismatch: true as const } : {}),
    };

    const detailNodes = collectTransactionDetails(entryNode);
    const originalAmounts = detailNodes.map((txDetails, detailIndex) => capture(rejected, () =>
      parseOriginalAmountNode(txDetails, accountCurrency, `${entryRowId}:tx:${detailIndex + 1}`)));

    // An invalid core field excludes this row from the successful value but
    // never stops validation of later entries or details.
    if (!direction || !entryDate || !entryAmount || !statusBooked) continue;

    // A single foreign-currency detail needs no allocation. Retain the
    // original amount and check any account-currency countervalue below.
    if (detailNodes.length === 1 && !originalAmounts[0]) {
      const direct = capture([], () => parseAmountNode(valueAt(detailNodes[0], ["Amt"]), entryAmount.currency, entryRowId));
      if (direct && direct.currency !== entryAmount.currency) originalAmounts[0] = direct;
    }

    const bookedAmounts = detailNodes.map((details, i) => bookedLegAmount(details, originalAmounts[i],
      entryAmount.currency, direction, `${entryRowId}:tx:${i + 1}`, detailNodes.length === 1 ? entryAmount.amount : undefined));
    const unsplit = !batchReconciles(bookedAmounts, entryAmount.amount);
    // Keep AmtDtls separate from v08 direct amounts. An earlier import that
    // lacked AmtDtls split the batch equally, e.g. 150/150 instead of 100/200.
    const legacyAmounts = legacySplitAmounts(entryAmount.amount, originalAmounts.map((amount) => amount?.amount));
    // The intervening release ignored direct v08 amounts, but preferred a
    // complete set of account-currency weights to the bare originals. Only
    // replay these as duplicate aliases, never as amounts for booking.
    const weights = !unsplit && detailNodes.length > 1 ? originalAmounts.map((original, i) => {
      if (!original || original.currency === entryAmount.currency) return original?.amount;
      const converted = capture([], () => parseAmountNode(
        valueAt(detailNodes[i], ["AmtDtls", "CntrValAmt", "Amt"]), accountCurrency,
        `${entryRowId}:tx:${i + 1}`, "counter_value_amount"));
      return converted?.currency === entryAmount.currency && converted.amount > 0 ? converted.amount : undefined;
    }) : [];
    const weighted = weights.length && weights.every(value => value !== undefined)
      ? legacySplitAmounts(entryAmount.amount, weights) : [];

    const legs = detailNodes.map((txDetails, detailIndex) => {
      const { party, account } = pickCounterparty(txDetails, direction);
      const structuredRef = asArray(valueAt(txDetails, ["RmtInf", "Strd"]))
        .map(node => sourceTextAt(node, ["CdtrRefInf", "Ref"]))
        .find((value): value is string => !!value);
      const ustrd = sourceTextArrayAt(txDetails, ["RmtInf", "Ustrd"]).join(" | ") || undefined;
      return {
        amount: bookedAmounts[detailIndex] ?? entryAmount.amount,
        legacyAmount: legacyAmounts[detailIndex] ?? entryAmount.amount,
        originalAmount: originalAmounts[detailIndex],
        counterparty_name: sourceTextAt(party, ["Nm"]),
        counterparty_iban: extractIban(account),
        counterparty_reg_code: extractOrgIdByScheme(party, "COID"),
        ustrd,
        // A charge can have TxDtls but no remittance. A batch's entry-level
        // narrative does not identify any one of its individual legs.
        description: ustrd ?? sourceTextAt(txDetails, ["AddtlTxInf"]) ??
          (detailNodes.length === 1 ? sourceTextAt(entryNode, ["AddtlNtryInf"]) : undefined),
        reference_number: normalizeOptionalReference(structuredRef) ??
          normalizeOptionalReference(sourceTextAt(txDetails, ["Refs", "EndToEndId"])),
        ...(normalizeOptionalReference(structuredRef) ? { structured_reference: true as const } : {}),
        end_to_end_id: normalizeOptionalReference(sourceTextAt(txDetails, ["Refs", "EndToEndId"])),
        instruction_id: normalizeOptionalReference(sourceTextAt(txDetails, ["Refs", "InstrId"])),
        bank_reference: normalizeOptionalReference(sourceTextAt(txDetails, ["Refs", "AcctSvcrRef"]) ?? sourceTextAt(entryNode, ["AcctSvcrRef"])),
      };
    });
    // Older rows can carry the bare-original split and only Ustrd text.
    const legacyIdentity = (leg: typeof legs[number]): CamtLegacyIdentity => ({
      amount: leg.legacyAmount,
      description: leg.ustrd,
      counterparty_name: leg.counterparty_name,
      counterparty_iban: leg.counterparty_iban,
      reference_number: leg.reference_number,
      bank_reference: leg.bank_reference,
    });

    if (unsplit) {
      // Only missing evidence permits historical coverage to explain the
      // total. Direct contradictions must remain visible as holds.
      const missingOnly = bookedAmounts.some(value => value === undefined) &&
        detailNodes.every((detail, index) => {
          const legDirection = valueAt(detail, ["CdtDbtInd"]);
          if (legDirection !== undefined && legDirection !== direction) return false;
          const value = bookedAmounts[index];
          return value === undefined
            ? valueAt(detail, ["Amt"]) === undefined && valueAt(detail, ["AmtDtls", "CntrValAmt", "Amt"]) === undefined
            : value > 0 && roundMoney(value) === value;
        }) && bookedAmounts.reduce<number>((sum, value) => sum + (value ?? 0), 0) < entryAmount.amount;
      const allowsOldSplit = bookedAmounts.every((value, index) => value === undefined || value === legacyAmounts[index]);
      // Fields survive only where every leg agrees; descriptions are joined.
      const common = <T>(values: T[]): T | undefined => values.every((value) => value === values[0]) ? values[0] : undefined;
      entries.push({
        date: entryDate,
        amount: entryAmount.amount,
        currency: entryAmount.currency,
        direction,
        leg_index: 0,
        counterparty_name: common(legs.map((leg) => leg.counterparty_name)),
        counterparty_iban: common(legs.map((leg) => leg.counterparty_iban)),
        counterparty_reg_code: common(legs.map((leg) => leg.counterparty_reg_code)),
        description: [...new Set(legs.map((leg) => leg.description).filter((value): value is string => !!value))].join(" | ") || undefined,
        reference_number: common(legs.map((leg) => leg.reference_number)),
        end_to_end_id: common(legs.map((leg) => leg.end_to_end_id)),
        instruction_id: common(legs.map((leg) => leg.instruction_id)),
        bank_reference: normalizeOptionalReference(sourceTextAt(entryNode, ["AcctSvcrRef"])) ?? legs[0]!.bank_reference,
        // The previous release stored one row per leg; any of them means this
        // entry was already imported.
        legacy_identities: legs.map(legacyIdentity),
        ...(missingOnly ? { legacy_coverage: allowsOldSplit ? "aggregate_or_split" as const : "aggregate" as const } : {}),
        ...dayChecks,
        leg_count: legs.length,
        review_note: `${entryRowId} has missing or conflicting leg values, directions or totals. The entire entry is held. Compare the individual payments with the bank statement and ledger before booking any missing rows.`,
        duplicate: false,
        duplicate_transaction_ids: [],
      });
      continue;
    }

    for (const [detailIndex, leg] of legs.entries()) {
      const aliases = leg.legacyAmount !== leg.amount || leg.description !== leg.ustrd ? [legacyIdentity(leg)] : [];
      const prior = weighted[detailIndex];
      if (prior !== undefined && prior !== leg.amount && prior !== leg.legacyAmount) {
        aliases.push({ ...legacyIdentity(leg), amount: prior });
      }
      entries.push({
        date: entryDate,
        amount: leg.amount,
        currency: entryAmount.currency,
        direction,
        leg_index: detailIndex,
        original_amount: leg.originalAmount?.amount,
        original_currency: leg.originalAmount?.currency,
        counterparty_name: leg.counterparty_name,
        counterparty_iban: leg.counterparty_iban,
        counterparty_reg_code: leg.counterparty_reg_code,
        description: leg.description,
        reference_number: leg.reference_number,
        ...(leg.structured_reference ? { structured_reference: true as const } : {}),
        end_to_end_id: leg.end_to_end_id,
        instruction_id: leg.instruction_id,
        bank_reference: leg.bank_reference,
        ...(aliases.length ? { legacy_identities: aliases } : {}),
        ...dayChecks,
        ...(legs.length > 1 ? { leg_count: legs.length } : {}),
        duplicate: false,
        duplicate_transaction_ids: [],
      });
    }
  }

  const MAX_CAMT_ENTRIES = 50_000;
  if (entries.length > MAX_CAMT_ENTRIES) {
    throw new Error(`CAMT file contains ${entries.length} entries, exceeding the ${MAX_CAMT_ENTRIES} limit. Split the file into smaller date ranges.`);
  }

  const lastEntry = entries.reduce<string | undefined>((latest, row) => !latest || row.date > latest ? row.date : latest, undefined);
  const fromDay = camtDateDay(periodFrom);
  const coveredThrough = lastEntry && fromDay ? (lastEntry > fromDay ? lastEntry : fromDay) : lastEntry ?? fromDay;
  const incompleteDay = closingDayGap(periodTo, close?.rawDate, lastEntry,
    [...asArray(valueAt(statement, ["CreDtTm"])), ...asArray(valueAt(parsed, ["Document", "BkToCstmrStmt", "GrpHdr", "CreDtTm"]))],
    coveredThrough);
  // A CLBD stamped at an exclusive next-day midnight is that previous day's close.
  const closingAt = closeExclusiveMidnight(close?.rawDate, coveredThrough);
  const closingBalance = close?.balance && closingAt !== close.rawDate
    ? { ...close.balance, date: closingAt!.slice(0, 10) } : close?.balance;
  return {
    ...(partialPage ? { partial_page: true as const } : {}),
    // The selected close's Tallinn day, after the exclusive-midnight shift, must
    // be its stated date; a second CLBD or a close on another day is ambiguous.
    ...(closes.length > 1 || camtTallinnDay(closingAt) !== closingBalance?.date ? { ambiguous_close: true as const } : {}),
    statement_metadata: {
      ...(incompleteDay ? { incomplete_day: incompleteDay } : {}),
      statement_id: sourceTextAt(statement, ["Id"]),
      iban: accountIban,
      currency: accountCurrency,
      bank_bic: textAt(statement, ["Acct", "Svcr", "FinInstnId", "BIC"])
        ?? textAt(statement, ["Acct", "Svcr", "FinInstnId", "BICFI"]),
      bank_name: sourceTextAt(statement, ["Acct", "Svcr", "FinInstnId", "Nm"]),
      period: { from: periodFrom, to: periodTo },
      opening_balance: openingBalance,
      closing_balance: closingBalance,
    },
    entries,
    summary: summarizeEntries(entries),
  };
}

/**
 * Structured preflight used by the tool handlers: validates the whole file and
 * accumulates every invalid field. Structural failures (DTD/entity, malformed
 * XML, not exactly one statement) remain thrown.
 */
export function preflightCamt053Xml(xml: string): CamtPreflightResult {
  const rejected: ImportRejectedField[] = [];
  const value = buildStatement(xml, rejected);
  return rejected.length > 0
    ? { ok: false, source: "camt", rejected_fields: rejected }
    : { ok: true, source: "camt", value };
}

/**
 * Value-returning parser kept for callers that want an exception on any invalid
 * row. The thrown message is fixed and never echoes file content.
 */
export function parseCamt053Xml(xml: string): CamtParseResult {
  const rejected: ImportRejectedField[] = [];
  const value = buildStatement(xml, rejected);
  if (rejected.length > 0) {
    throw new Error(
      `CAMT.053 file contains ${rejected.length} invalid field(s). ` +
      "Use the import tool to see which rows and fields were rejected.",
    );
  }
  return value;
}
