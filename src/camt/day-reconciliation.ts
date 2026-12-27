import { CROSS_SOURCE_SETTLEMENT_WINDOW_DAYS } from "../ledger-evidence/windows.js";
import type { CamtDayReviewCode } from "./hold-registry.js";
import { TRANSACTION_DESCRIPTION_MAX_LENGTH } from "../bank-transaction-create.js";
import { signedBankTransactionDirection } from "../bank-transaction-direction.js";
import { centsKey } from "../money-cents.js";
import { canonicalRefNumber, REF_NUMBER_MAX_LENGTH } from "../ref-number.js";
import { normalizeIban } from "../resolution/bank-account-resolution.js";
import { encodeMarkerTime } from "../settlement-time.js";
import {
  extractCamtDescriptionMetadata,
  isTrustedCamtDescriptionMetadata,
  markerSafeDescription,
  stripCamtDescriptionMetadata,
} from "./duplicate-identity.js";
import { shortenedStateTreasuryTexts } from "./state-treasury-text.js";
import { camtMarkerLine } from "../ledger-markers/description-codec.js";
import type { ParsedCamtEntry, Transaction } from "./types.js";

// Cross-source reconciliation of a statement against the ledger (plan §3). PURE.
//
// After P1 (same-source bank reference, the existing duplicate lookup), an
// entry counts as already booked only on an exact, unique match against one
// unmatched ledger row of the other source (or an unmarked row): same date,
// amount, direction, payment reference and byte-identical text (settlement
// second too when both sides have one), with no other statement entry or
// ledger row sharing that key. Anything else that would be created passes the
// closing-balance gate (executor) or goes to review. An equal offset from
// missing movements can still mask a duplicate.

export const CROSS_SOURCE_AMBIGUOUS = "cross_source_ambiguous";
export const CROSS_SOURCE_BALANCE_GATE = "cross_source_balance_gate";
/** An LHV row the exact match did not prove, next to a booked row of its date, amount and direction. */
export const CROSS_SOURCE_POSSIBLE_DUPLICATE = "cross_source_possible_duplicate";
export const CAMT_BOOKING_DATE_MISMATCH = "camt_booking_date_mismatch";
export const PROVISIONAL_DAY = "provisional_day";
export const CAMT_SPLIT_ENTRY_DAY = "camt_split_entry_day";
export const WRITE_OUTCOME_PENDING = "write_outcome_pending";

export type CamtDayHoldCode =
  | typeof CAMT_BOOKING_DATE_MISMATCH
  | typeof PROVISIONAL_DAY
  | typeof WRITE_OUTCOME_PENDING;

/** Every review code the cross-source rules produce. */
export const CAMT_DAY_REVIEW_CODES: readonly CamtDayReviewCode[] = [
  CROSS_SOURCE_AMBIGUOUS,
  CROSS_SOURCE_BALANCE_GATE,
  CROSS_SOURCE_POSSIBLE_DUPLICATE,
  CAMT_BOOKING_DATE_MISMATCH,
  PROVISIONAL_DAY,
  CAMT_SPLIT_ENTRY_DAY,
  WRITE_OUTCOME_PENDING,
];

export interface CamtCrossSourceProof {
  readonly transaction_id: number;
  readonly proof: "exact";
}

export interface CamtCrossSourceAmbiguity {
  readonly ids: number[];
  /** Reason the row cannot safely be counted as booked or created. */
  readonly kind: "key" | "split_entry" | "split_legs" | "after_close" | "opposite_replays" | "possible_duplicate";
  /**
   * possible_duplicate only: the one statement entry of its date, amount and
   * direction agrees by counterparty or text with the one booked row of the
   * other source (or unmarked), and no other entry's review names that row.
   */
  readonly identity_agreed?: true;
  /**
   * key only (Astra high B1): a twin of this entry was matched by bank
   * reference, and the books hold an unaccounted row of this movement (the
   * ids) within the settlement window that may be this entry.
   */
  readonly released_twin?: true;
}

export interface CamtCrossSourceResult {
  /** Entries exactly and uniquely matched to a ledger row of the other source. */
  readonly matches: ReadonlyMap<ParsedCamtEntry, CamtCrossSourceProof>;
  /** Entries a ledger row could be but not uniquely (or split entries): review, never created or skipped. */
  readonly ambiguous: ReadonlyMap<ParsedCamtEntry, CamtCrossSourceAmbiguity>;
  /**
   * Entries neither matched nor held whose creation relies on the closing
   * balance to rule out a replay: an unaccounted row of their amount (or split
   * legs that may add up to it) lies within the settlement window (Astra high B2).
   */
  readonly residual: ReadonlySet<ParsedCamtEntry>;
}

export interface CamtDayHold {
  readonly code: CamtDayHoldCode;
  readonly unmatched_ledger_transaction_ids: number[];
}

export { CROSS_SOURCE_SETTLEMENT_WINDOW_DAYS };

function dayNumber(date: string): number {
  return Math.round(Date.parse(`${date}T00:00:00Z`) / 86_400_000);
}

export function withinSettlementWindow(left: string, right: string): boolean {
  return Math.abs(dayNumber(left) - dayNumber(right)) <= CROSS_SOURCE_SETTLEMENT_WINDOW_DAYS;
}

function isLiveRow(row: Transaction, dimension: number): row is Transaction & { id: number } {
  return row.id !== undefined && row.accounts_dimensions_id === dimension && !row.is_deleted && Number.isFinite(row.amount);
}

/** The statement source a ledger row's marker claims ("lhv", "camt"), or undefined when unmarked. */
export function transactionStatementSource(row: Transaction): "lhv" | "camt" | undefined {
  return rowSource(row);
}

function rowSource(row: Transaction): "lhv" | "camt" | undefined {
  const metadata = extractCamtDescriptionMetadata(row.description);
  if (metadata.source === "lhv") return "lhv";
  return metadata.source_direction !== undefined || metadata.bank_ref_number !== undefined || metadata.bank_ref_hash !== undefined
    ? "camt" : undefined;
}

/**
 * Cross-source situation: the statement is an LHV MCP statement, or the books
 * hold a row claiming the LHV MCP source on this dimension within the
 * statement's dates and period, widened by the settlement window (a booking
 * date may differ from the settlement day). Only then do the exact match and
 * the balance gate apply.
 */
export function isCrossSourceSituation(
  entries: readonly ParsedCamtEntry[],
  ledger: readonly Transaction[],
  dimension: number,
  period: { readonly from?: string; readonly to?: string } = {},
): boolean {
  if (entries.some((entry) => entry.source === "lhv")) return true;
  const dates = [...entries.map((entry) => entry.date), period.from?.slice(0, 10), period.to?.slice(0, 10)]
    .filter((date): date is string => date !== undefined && /^\d{4}-\d{2}-\d{2}$/.test(date))
    .map(dayNumber);
  if (dates.length === 0) return false;
  const from = Math.min(...dates) - CROSS_SOURCE_SETTLEMENT_WINDOW_DAYS;
  const to = Math.max(...dates) + CROSS_SOURCE_SETTLEMENT_WINDOW_DAYS;
  return ledger.some((row) => isLiveRow(row, dimension) && rowSource(row) === "lhv" &&
    dayNumber(row.date) >= from && dayNumber(row.date) <= to);
}

/** The stored CAMT marker line, read case-insensitively after `&#10;` decoding. */
const STORED_MARKER_LINE = { caseInsensitive: true, decodeLineBreaks: true } as const;

/**
 * The stored text may be a shortened statement text: every renderer that
 * cuts fills the description to its cap (less the whitespace trimmed at the
 * cut, which the statement-prefix check in findCrossSourceMatches catches).
 * A row whose marker carries `t=` always holds its full text.
 */
function storedTextMayBeCut(description: string | null | undefined): boolean {
  if (!description || extractCamtDescriptionMetadata(description).time !== undefined) return false;
  return description.length >= TRANSACTION_DESCRIPTION_MAX_LENGTH - 1;
}

/**
 * A CAMT row's stored reference without `r=p` may be an EndToEndId (older
 * markers never told them apart, and a full marker leaves the flag out). It
 * still stands for an LHV entry's payment reference when the row's marker
 * makes it a CAMT-imported row and the entry's counterparty name and IBAN are
 * both stored on the row too: the key already requires the same date, amount,
 * direction, reference and full text, and the match must be unique both ways.
 * An unmarked or hand-made row with a reference proves nothing this way. A
 * reference at the storage cap may be cut.
 */
function legacyReferenceAgrees(row: Transaction, entry: ParsedCamtEntry): boolean {
  if (entry.source !== "lhv" || transactionStatementSource(row) !== "camt" || !row.ref_number || row.ref_number.length >= REF_NUMBER_MAX_LENGTH) return false;
  const name = plainText(entry.counterparty_name);
  const iban = normalizeIban(entry.counterparty_iban);
  if (!name || !iban || name !== plainText(row.bank_account_name)) return false;
  return iban === normalizeIban(row.bank_account_no) ||
    iban === normalizeIban(extractCamtDescriptionMetadata(row.description).bank_account_no);
}

/**
 * A ledger row that may stand for an entry of the other source: an unmarked
 * row, or a row with a trusted marker that is not a split leg (§3.9), whose
 * text is not possibly cut.
 */
function mayProveOtherSource(row: Transaction & { id: number }, entry: ParsedCamtEntry): boolean {
  const entrySource = entry.source === "lhv" ? "lhv" : "camt";
  if (storedTextMayBeCut(row.description)) return false;
  const metadata = extractCamtDescriptionMetadata(row.description);
  // Confirmed rows also undergo the registration-journal check. PROJECT
  // rows have no journal, and the API's type cannot prove direction.
  if (row.status === "PROJECT" && !metadata.source_direction) return false;
  // Older CAMT markers never distinguished a payment reference from an
  // EndToEndId. Even LHV rows may have been shortened at the storage cap.
  if (row.ref_number && !metadata.paymentReference && (metadata.source === "lhv"
    ? row.ref_number.length >= REF_NUMBER_MAX_LENGTH
    : !legacyReferenceAgrees(row, entry))) return false;
  if (camtMarkerLine(row.description, STORED_MARKER_LINE) === undefined && !metadata.entry_sig && !metadata.source_direction && !metadata.poisoned) return true;
  if (metadata.poisoned || metadata.leg !== undefined || !isTrustedCamtDescriptionMetadata(row, metadata)) return false;
  return rowSource(row) !== entrySource;
}

const IDENTITY_PREFIX_MIN_LENGTH = 16;
const plainText = (value: string | null | undefined) => (value ?? "").trim().replace(/\s+/g, " ").toLowerCase();

/** The entry's counterparty name or IBAN, or its text, equals what the booked row stored. */
function identityAgrees(entry: ParsedCamtEntry, row: Transaction): boolean {
  const name = plainText(entry.counterparty_name);
  if (name && name === plainText(row.bank_account_name)) return true;
  const iban = normalizeIban(entry.counterparty_iban);
  // The API reads bank_account_no back empty: the marker's iban= still holds it.
  if (iban && (iban === normalizeIban(row.bank_account_no) ||
    iban === normalizeIban(extractCamtDescriptionMetadata(row.description).bank_account_no))) return true;
  // One source may carry a shorter text than the other (a CAMT export cut a
  // card text the LHV MCP lists whole): a long enough prefix still agrees.
  // A state treasury text may be stored without its RKID digits, token or the end of the name.
  const storedText = stripCamtDescriptionMetadata(row.description ?? undefined) ?? "";
  const stored = plainText(storedText);
  const full = markerSafeDescription(entry.description);
  return [full, ...shortenedStateTreasuryTexts(full, storedText)].map(plainText).some((text) => {
    if (text === "" || stored === "") return false;
    if (text === stored) return true;
    const [shorter, longer] = text.length < stored.length ? [text, stored] : [stored, text];
    return shorter.length >= IDENTITY_PREFIX_MIN_LENGTH && longer.startsWith(shorter);
  });
}

function normalizeReference(value: string | null | undefined): string {
  return (canonicalRefNumber(value ?? undefined).value ?? "").replace(/\s+/g, "").toUpperCase();
}

/** The payment reference: never a CAMT EndToEndId fallback (treated as no reference). */
function entryReference(entry: ParsedCamtEntry): string {
  if (entry.source !== "lhv" && !entry.structured_reference && entry.reference_number === entry.end_to_end_id) return "";
  return normalizeReference(entry.reference_number);
}

function entryKey(entry: ParsedCamtEntry): string {
  return [entry.date, centsKey(entry.amount), entry.direction, entryReference(entry), markerSafeDescription(entry.description) ?? ""].join("\0");
}

/** A row's keys: one per possible direction (an unmarked row may be either). */
function rowKeys(row: Transaction & { id: number }): string[] {
  const metadata = extractCamtDescriptionMetadata(row.description);
  const directions = metadata.source_direction !== undefined ? [metadata.source_direction] : ["CRDT", "DBIT"];
  const text = stripCamtDescriptionMetadata(row.description ?? undefined) ?? "";
  return directions.map((direction) =>
    [row.date, centsKey(row.amount), direction, normalizeReference(row.ref_number), text].join("\0"));
}

/**
 * Rule 1: an entry is already booked when exactly one unmatched ledger row of
 * the other source (or an unmarked row) has its key, the settlement seconds
 * agree when both sides have one, and no other statement entry or ledger row
 * shares the key. A key shared but not uniquely is a review; a split entry
 * never matches (review).
 */
export function findCrossSourceMatches(input: {
  readonly closingDate?: string;
  readonly openingDate?: string;
  readonly entries: readonly ParsedCamtEntry[];
  readonly ledger: readonly Transaction[];
  readonly dimension: number;
  /** Ledger rows already matched to an entry by P1. */
  readonly consumed: ReadonlySet<number>;
}): CamtCrossSourceResult {
  // An entry P1 already matched by its bank reference (its row is consumed)
  // is accounted for: it does not compete for the rows left of its key.
  const entryKeyCounts = new Map<string, number>();
  /** Keys of entries P1 matched: an unmatched entry of such a key is a released twin (B1). */
  const consumedEntryKeys = new Set<string>();
  for (const entry of input.entries) {
    if (entry.duplicate && entry.duplicate_transaction_ids.every(id => input.consumed.has(id))) {
      consumedEntryKeys.add(entryKey(entry));
      continue;
    }
    const key = entryKey(entry);
    entryKeyCounts.set(key, (entryKeyCounts.get(key) ?? 0) + 1);
  }
  const rowsByKey = new Map<string, Array<Transaction & { id: number }>>();
  for (const row of input.ledger) {
    if (!isLiveRow(row, input.dimension)) continue;
    for (const key of rowKeys(row)) {
      const list = rowsByKey.get(key) ?? [];
      list.push(row);
      rowsByKey.set(key, list);
    }
  }
  const matches = new Map<ParsedCamtEntry, CamtCrossSourceProof>();
  const ambiguous = new Map<ParsedCamtEntry, CamtCrossSourceAmbiguity>();
  const ids = (rows: ReadonlyArray<{ id: number }>) => rows.map((row) => row.id).sort((left, right) => left - right);
  // Stored split legs (`l=`, §3.9): a movement of the other source on their
  // day may be their aggregate, which never matches a leg.
  const legsByDate = new Map<string, Array<Transaction & { id: number }>>();
  for (const row of input.ledger) {
    if (!isLiveRow(row, input.dimension) || input.consumed.has(row.id) ||
        extractCamtDescriptionMetadata(row.description).leg === undefined) continue;
    const legs = legsByDate.get(row.date) ?? [];
    legs.push(row);
    legsByDate.set(row.date, legs);
  }
  for (const entry of input.entries) {
    if (entry.duplicate || entry.hold !== undefined) continue;
    const key = entryKey(entry);
    // A row P1 matched to another entry is that entry's movement, not a
    // candidate for this one (two identical same-day payments, O-S1).
    const keyRows = (rowsByKey.get(key) ?? []).filter(row => !input.consumed.has(row.id));
    if (entry.leg_count !== undefined) {
      ambiguous.set(entry, { ids: ids(keyRows), kind: "split_entry" });
      continue;
    }
    const entrySourceOfLegs = entry.source === "lhv" ? "lhv" : "camt";
    const sameDayLegs = (legsByDate.get(entry.date) ?? []).filter((row) => rowSource(row) !== entrySourceOfLegs &&
      extractCamtDescriptionMetadata(row.description).source_direction === entry.direction);
    if (sameDayLegs.length > 0) {
      ambiguous.set(entry, { ids: ids(sameDayLegs), kind: "split_legs" });
      continue;
    }
    if (keyRows.length === 0) continue;
    const entryTime = encodeMarkerTime(entry.settlement_time);
    const candidates = keyRows.filter((row) => {
      if (!mayProveOtherSource(row, entry)) return false;
      if (row.cl_currencies_id !== entry.currency) return false;
      if (entryReference(entry) && canonicalRefNumber(entry.reference_number).truncated) return false;
      // A stored text another statement entry of the movement extends may be
      // that entry's text cut short (or a shortened state treasury text): no
      // proof for either.
      const storedText = stripCamtDescriptionMetadata(row.description ?? undefined) ?? "";
      if (input.entries.some((other) => {
        if (other.date !== row.date || centsKey(other.amount) !== centsKey(row.amount)) return false;
        const text = markerSafeDescription(other.description) ?? "";
        return (text.length > storedText.length && text.startsWith(storedText)) || shortenedStateTreasuryTexts(text, storedText).some((form) => form.startsWith(storedText));
      })) return false;
      const rowTime = extractCamtDescriptionMetadata(row.description).time;
      return entryTime === undefined || rowTime === undefined || entryTime === rowTime;
    });
    const [only] = candidates;
    if (only !== undefined && candidates.length === 1 && keyRows.length === 1 && entryKeyCounts.get(key) === 1) {
      matches.set(entry, { transaction_id: only.id, proof: "exact" });
    } else {
      ambiguous.set(entry, { ids: ids(keyRows), kind: "key" });
    }
  }
  // Two cases where a correct closing balance cannot rule out a replay:
  // a later-dated posting is outside the balance, and duplicate debits and
  // credits can cancel. Amount alone never proves a match.
  const close = input.closingDate;
  /** Entries with a plausible same-amount or split overlap the balance must discharge (B2). */
  const overlapEntries = new Set<ParsedCamtEntry>();
  if (close) {
    const accounted = new Set([...input.consumed, ...Array.from(matches.values(), proof => proof.transaction_id)]);
    const byDay = new Map<number, Array<Transaction & { id: number }>>();
    for (const row of input.ledger) {
      if (!isLiveRow(row, input.dimension) || accounted.has(row.id)) continue;
      const key = dayNumber(row.date);
      const rows = byDay.get(key) ?? [];
      rows.push(row);
      byDay.set(key, rows);
    }
    const overlaps = new Map<ParsedCamtEntry, number[]>();
    for (const entry of input.entries) {
      if (entry.duplicate || entry.hold || matches.has(entry) || ambiguous.has(entry)) continue;
      const possible: Array<Transaction & { id: number }> = [];
      const day = dayNumber(entry.date);
      const cents = Math.round(entry.amount * 100);
      for (let offset = -CROSS_SOURCE_SETTLEMENT_WINDOW_DAYS; offset <= CROSS_SOURCE_SETTLEMENT_WINDOW_DAYS; offset++) {
        const smaller: typeof possible = [];
        let total = 0;
        for (const row of byDay.get(day + offset) ?? []) {
          const amount = Math.round(row.amount * 100);
          if (amount > cents || rowSource(row) === (entry.source ?? "camt")) continue;
          const { source_direction, time, leg } = extractCamtDescriptionMetadata(row.description);
          if (source_direction && source_direction !== entry.direction) continue;
          if (amount === cents) possible.push(row);
          // Legacy and reference-less CAMT splits can lack a leg marker.
          else if (entry.source === "lhv" && (leg || !time)) {
            smaller.push(row);
            total += amount;
          }
        }
        if (total >= cents) possible.push(...smaller);
      }
      if (possible.some(row => row.date > close)) {
        ambiguous.set(entry, { ids: ids(possible), kind: "after_close" });
      } else if (possible.length) {
        overlaps.set(entry, ids(possible));
        overlapEntries.add(entry);
      }
    }
    if (new Set(Array.from(overlaps.keys(), entry => entry.direction)).size > 1) {
      for (const [entry, rows] of overlaps) ambiguous.set(entry, { ids: rows, kind: "opposite_replays" });
    }
  }
  // A statement row the exact match did not prove is never created while the
  // books hold a row of its date, amount and direction that no statement
  // entry was matched to (any source or status, with or without an id): the
  // closing balance cannot rule out such a replay. A CAMT row is held only
  // against rows the LHV MCP source stored. Only rows proven by a match (P1
  // or exact) are accounted. A row another entry's review names (key, split
  // and after-close ambiguities) may be that entry's movement or this one's:
  // every entry of its key is held (fail closed). When a key's rows are at
  // least as many as its entries, every entry is held; otherwise each booked
  // row is absorbed by the one entry whose identity (stored counterparty name
  // or IBAN, or text) agrees with it, and when a row agrees with no entry or
  // with several, every entry of the key is held.
  const accounted = new Set([...input.consumed, ...Array.from(matches.values(), proof => proof.transaction_id)]);
  const namedByReview = new Set<number>();
  for (const ambiguity of ambiguous.values()) {
    if (ambiguity.kind === "opposite_replays" || ambiguity.kind === "possible_duplicate") continue;
    for (const id of ambiguity.ids) namedByReview.add(id);
  }
  const sameKeyRows = new Map<string, Transaction[]>();
  // Only identified, unaccounted rows can claim an entry across dates.
  // Same-day evidence below also includes rows without an ID.
  const byCents = new Map<string, Array<Transaction & { id: number }>>();
  for (const entry of input.entries) {
    if (!entry.duplicate && entry.hold === undefined && !matches.has(entry)) byCents.set(centsKey(entry.amount), []);
  }
  for (const row of input.ledger) {
    if (row.accounts_dimensions_id !== input.dimension || row.is_deleted || !Number.isFinite(row.amount)) continue;
    if (row.id !== undefined && accounted.has(row.id)) continue;
    const cents = centsKey(row.amount);
    if (isLiveRow(row, input.dimension)) byCents.get(cents)?.push(row);
    // Only a signed marker proves a direction (a stored "C" may be wrong on old rows).
    const signed = signedBankTransactionDirection(row);
    for (const direction of signed === undefined ? ["CRDT", "DBIT"] : [signed === "incoming" ? "CRDT" : "DBIT"]) {
      const key = [row.date, cents, direction, row.cl_currencies_id ?? "EUR"].join("\0");
      const rows = sameKeyRows.get(key) ?? [];
      rows.push(row);
      sameKeyRows.set(key, rows);
    }
  }
  const movementKey = (entry: ParsedCamtEntry) => [entry.date, centsKey(entry.amount), entry.direction, entry.currency].join("\0");
  const statementKeyCounts = new Map<string, number>();
  for (const entry of input.entries) statementKeyCounts.set(movementKey(entry), (statementKeyCounts.get(movementKey(entry)) ?? 0) + 1);
  const groups = new Map<string, ParsedCamtEntry[]>();
  for (const entry of input.entries) {
    if (entry.duplicate || entry.hold !== undefined || matches.has(entry)) continue;
    const earlier = ambiguous.get(entry);
    if (earlier !== undefined && earlier.kind !== "opposite_replays") continue;
    const source = entry.source === "lhv" ? "lhv" : "camt";
    const group = `${source}\0${movementKey(entry)}`;
    groups.set(group, [...groups.get(group) ?? [], entry]);
  }
  const withId = (rows: readonly Transaction[]) => ids(rows.filter((row): row is Transaction & { id: number } => row.id !== undefined && row.id > 0));
  const quiet: Array<[ParsedCamtEntry, Transaction]> = [];
  for (const entries of groups.values()) {
    const [first] = entries;
    if (first === undefined) continue;
    const source = first.source === "lhv" ? "lhv" : "camt";
    const rows = (sameKeyRows.get(movementKey(first)) ?? []).filter(row => source === "lhv" || rowSource(row) === "lhv");
    if (rows.length === 0) continue;
    const holdAll = () => {
      for (const entry of entries) ambiguous.set(entry, { ids: withId(rows), kind: "possible_duplicate" });
    };
    if ((entries.length <= rows.length && entries.length > 1) || rows.some(row => row.id !== undefined && namedByReview.has(row.id))) {
      holdAll();
      continue;
    }
    const owners = rows.map(row => entries.filter(entry => identityAgrees(entry, row)));
    if (owners.some(owner => owner.length !== 1) || new Set(owners.map(owner => owner[0])).size !== rows.length) {
      holdAll();
      continue;
    }
    rows.forEach((row, index) => {
      const entry = owners[index]![0]!;
      ambiguous.set(entry, { ids: withId([row]), kind: "possible_duplicate" });
      if (entries.length === 1 && statementKeyCounts.get(movementKey(entry)) === 1 && rowSource(row) !== source) quiet.push([entry, row]);
    });
  }
  // The two sources can date one movement on different days. A booked row
  // no match accounted for, within the settlement window of two or more
  // unproven entries of its amount, direction and currency on different days,
  // may be any of them: when one of them would otherwise be created, every
  // one is held against it (fail closed), with the group stage's source rule
  // (a CAMT entry only against LHV-source rows). Entries each absorbed by a
  // row of their own day create nothing and stay as they are. A lone claimant
  // of a row dated before the statement's first day is held too: the row may
  // be this entry's movement dated a day earlier by the other source, and a
  // missing payment of that day would hide the replay from the balance.
  const claimants = new Map<number, ParsedCamtEntry[]>();
  const claimingEntries = new Set<ParsedCamtEntry>();
  const unheld = new Set(input.entries.filter(entry => !ambiguous.has(entry)));
  for (const entry of input.entries) {
    if (entry.duplicate || entry.hold !== undefined || matches.has(entry)) continue;
    for (const row of byCents.get(centsKey(entry.amount)) ?? []) {
      if ((row.cl_currencies_id ?? "EUR") !== entry.currency) continue;
      if (!withinSettlementWindow(row.date, entry.date)) continue;
      if (entry.source !== "lhv" && rowSource(row) !== "lhv") continue;
      const signed = signedBankTransactionDirection(row);
      if (signed !== undefined && (signed === "incoming" ? "CRDT" : "DBIT") !== entry.direction) continue;
      const claiming = claimants.get(row.id) ?? [];
      claiming.push(entry);
      claimingEntries.add(entry);
      claimants.set(row.id, claiming);
    }
  }
  const rowDates = input.openingDate ? new Map(input.ledger.map(row => [row.id, row.date])) : undefined;
  for (const [id, entries] of claimants) {
    const [lone] = entries;
    const rowDate = rowDates?.get(id);
    if (input.openingDate && entries.length === 1 && lone !== undefined && !ambiguous.has(lone) && rowDate !== undefined &&
      rowDate < input.openingDate && rowDate !== lone.date) {
      ambiguous.set(lone, { ids: [id], kind: "possible_duplicate" });
      continue;
    }
    if (entries.length < 2 || new Set(entries.map(entry => entry.date)).size < 2 || !entries.some(entry => unheld.has(entry))) continue;
    for (const entry of entries) {
      const prior = ambiguous.get(entry);
      if (prior !== undefined && prior.kind !== "possible_duplicate" && prior.kind !== "opposite_replays") continue;
      const held = prior === undefined ? [id] : [...prior.ids, id];
      ambiguous.set(entry, { ids: [...new Set(held)].sort((left, right) => left - right), kind: prior?.kind ?? "possible_duplicate" });
    }
    for (let index = quiet.length - 1; index >= 0; index--) if (entries.includes(quiet[index]![0])) quiet.splice(index, 1);
  }
  // Astra high B1: O-S1 keeps a twin P1 matched (and its row) out of the
  // exact match, which releases the other twin. A released twin that still
  // has an unaccounted row of its movement in reach (a claimant above, inside
  // the period too) is held visibly: a missing or misdated payment can offset
  // the replay in the closing balance, so the close cannot prove it is new.
  // An existing hold keeps its kind; the quiet same-day skip never applies.
  const released = (entry: ParsedCamtEntry) => {
    const key = entryKey(entry);
    return consumedEntryKeys.has(key) || (rowsByKey.get(key) ?? []).some(row => input.consumed.has(row.id));
  };
  // Astra r2 B1: the twin's movement may also be booked as one split CAMT
  // entry: a complete group of signed legs (`l=i/n`, every index once, one
  // entry by its settlement second, else its bank reference) whose sum is the
  // twin's amount. Legs of different entries never add up to a twin.
  const splitGroups = new Map<string, Array<Transaction & { id: number }>>();
  const dateOnlyLegs = new Map<string, Array<Transaction & { id: number }>>();
  for (const row of input.ledger) {
    if (!isLiveRow(row, input.dimension) || accounted.has(row.id)) continue;
    const { leg, time, source_direction, bank_ref_number, bank_ref_hash, poisoned } = extractCamtDescriptionMetadata(row.description);
    const entryIdentity = time !== undefined ? `t\0${time}` : (bank_ref_number ?? bank_ref_hash) !== undefined ? `r\0${bank_ref_number ?? bank_ref_hash}` : undefined;
    if (leg === undefined || source_direction === undefined || poisoned || entryIdentity === undefined) continue;
    const key = [row.date, source_direction, row.cl_currencies_id ?? "EUR", leg.split("/")[1], entryIdentity].join("\0");
    splitGroups.set(key, [...splitGroups.get(key) ?? [], row]);
    // Astra final B2: a date-only split (no `t=`) can carry a distinct detail
    // reference on every leg, so no group above is complete. Its legs of one
    // day, direction, currency and leg count are pooled; the pool is read
    // by `completeSplitsOf` below.
    if (time === undefined) {
      const poolKey = [row.date, source_direction, row.cl_currencies_id ?? "EUR", leg.split("/")[1]].join("\0");
      dateOnlyLegs.set(poolKey, [...dateOnlyLegs.get(poolKey) ?? [], row]);
    }
  }
  /**
   * The rows of every complete signed index set (each `l=i/n` index once, one
   * row per index) of a date-only pool that adds up to the amount. Several
   * such sets are all named (review only); past a cap of combinations every
   * leg of the pool is named (fail closed).
   */
  const dateOnlySplitsOf = (entry: ParsedCamtEntry): number[] => [...dateOnlyLegs.values()].flatMap(rows => {
    const [first] = rows;
    const count = Number(extractCamtDescriptionMetadata(first?.description).leg?.split("/")[1]);
    if (first === undefined || !Number.isInteger(count) || count < 2) return [];
    if (extractCamtDescriptionMetadata(first.description).source_direction !== entry.direction) return [];
    if ((first.cl_currencies_id ?? "EUR") !== entry.currency || !withinSettlementWindow(first.date, entry.date)) return [];
    if (entry.source !== "lhv" && rowSource(first) !== "lhv") return [];
    const byIndex: Array<Array<Transaction & { id: number }>> = Array.from({ length: count }, () => []);
    for (const row of rows) {
      const index = Number(extractCamtDescriptionMetadata(row.description).leg?.split("/")[0]);
      if (Number.isInteger(index) && index >= 0 && index < count) byIndex[index]!.push(row);
    }
    if (byIndex.some(candidates => candidates.length === 0)) return [];
    const wanted = Math.round(entry.amount * 100);
    const named = new Set<number>();
    let visited = 0;
    const walk = (index: number, chosen: Array<Transaction & { id: number }>, cents: number): void => {
      if (index === count) {
        if (cents === wanted) for (const row of chosen) named.add(row.id);
        return;
      }
      for (const row of byIndex[index]!) {
        if (++visited > 5000) return;
        walk(index + 1, [...chosen, row], cents + Math.round(row.amount * 100));
      }
    };
    walk(0, [], 0);
    return visited > 5000 ? rows.map(row => row.id) : [...named];
  });
  const completeSplitsOf = (entry: ParsedCamtEntry): number[] => [...new Set([...dateOnlySplitsOf(entry), ...[...splitGroups.values()].flatMap(rows => {
    const [first] = rows;
    const count = Number(extractCamtDescriptionMetadata(first?.description).leg?.split("/")[1]);
    const indices = new Set(rows.map(row => extractCamtDescriptionMetadata(row.description).leg?.split("/")[0]));
    if (first === undefined || rows.length !== count || indices.size !== count) return [];
    if (extractCamtDescriptionMetadata(first.description).source_direction !== entry.direction) return [];
    if ((first.cl_currencies_id ?? "EUR") !== entry.currency || !withinSettlementWindow(first.date, entry.date)) return [];
    if (entry.source !== "lhv" && rowSource(first) !== "lhv") return [];
    const total = rows.reduce((sum, row) => sum + Math.round(row.amount * 100), 0);
    return total === Math.round(entry.amount * 100) ? rows.map(row => row.id) : [];
  })])];
  for (const entry of input.entries) {
    if (entry.duplicate || entry.hold !== undefined || matches.has(entry) || !released(entry)) continue;
    const residual = [
      ...[...claimants].filter(([, claiming]) => claiming.includes(entry)).map(([id]) => id),
      ...completeSplitsOf(entry),
    ];
    if (residual.length === 0) continue;
    const prior = ambiguous.get(entry);
    if (prior !== undefined && prior.kind !== "possible_duplicate" && prior.kind !== "opposite_replays") continue;
    const held = [...new Set([...prior?.ids ?? [], ...residual])].sort((left, right) => left - right);
    // An existing possible-duplicate or opposite-replay review keeps its kind (and loses any quiet skip).
    ambiguous.set(entry, prior === undefined ? { ids: held, kind: "key", released_twin: true } : { ids: held, kind: prior.kind });
    for (let index = quiet.length - 1; index >= 0; index--) if (quiet[index]![0] === entry) quiet.splice(index, 1);
  }
  // A row of today listed in provisional_row_ids has no balance gate behind
  // it: any booked row no match accounted for, of its amount and currency, a
  // compatible direction and within the settlement window on either side, may
  // be the same movement (hand-made or from the other source), so it holds the
  // row. Any source, status or date in the window counts.
  for (const entry of input.entries) {
    if (entry.provisional_opt_in !== true || entry.duplicate || entry.hold !== undefined || matches.has(entry)) continue;
    const near = (byCents.get(centsKey(entry.amount)) ?? []).filter(row => {
      if ((row.cl_currencies_id ?? "EUR") !== entry.currency) return false;
      if (!withinSettlementWindow(row.date, entry.date)) return false;
      const signed = signedBankTransactionDirection(row);
      return signed === undefined || (signed === "incoming" ? "CRDT" : "DBIT") === entry.direction;
    });
    if (near.length === 0) continue;
    const prior = ambiguous.get(entry);
    if (prior !== undefined && prior.kind !== "possible_duplicate") continue;
    ambiguous.set(entry, { ids: [...new Set([...prior?.ids ?? [], ...ids(near)])].sort((left, right) => left - right), kind: "possible_duplicate" });
    for (let index = quiet.length - 1; index >= 0; index--) if (quiet[index]![0] === entry) quiet.splice(index, 1);
  }
  // A quiet skip only for a row no other entry's review names, and never on
  // the closing day: the row's own twin may be dated after the close.
  for (const [entry, row] of quiet) {
    if (row.id === undefined || entry.date === close) continue;
    const named = [...ambiguous].some(([other, ambiguity]) => other !== entry && ambiguity.ids.includes(row.id!));
    if (!named) ambiguous.set(entry, { ...ambiguous.get(entry)!, identity_agreed: true });
  }
  const residual = new Set(input.entries.filter(entry => !entry.duplicate && entry.hold === undefined && !matches.has(entry) &&
    !ambiguous.has(entry) && (claimingEntries.has(entry) || overlapEntries.has(entry))));
  return { matches, ambiguous, residual };
}

/**
 * The days of `entries` on which nothing may be created: a pending write of
 * this process within the settlement window, the provisional day, a
 * booking-date mismatch.
 */
export function findDayHolds(input: {
  readonly entries: readonly ParsedCamtEntry[];
  readonly provisionalDay?: string;
  readonly pendingDays?: ReadonlySet<string>;
}): Map<string, CamtDayHold> {
  const mismatchDays = new Set(input.entries.filter((entry) => entry.booking_date_mismatch === true).map((entry) => entry.date));
  const pendingNear = (day: string) => [...input.pendingDays ?? []].some((pending) => withinSettlementWindow(pending, day));
  const holds = new Map<string, CamtDayHold>();
  for (const day of new Set(input.entries.map((entry) => entry.date))) {
    const code: CamtDayHoldCode | undefined =
      pendingNear(day) ? WRITE_OUTCOME_PENDING
        : day === input.provisionalDay ? PROVISIONAL_DAY
          : mismatchDays.has(day) ? CAMT_BOOKING_DATE_MISMATCH
            : undefined;
    if (code !== undefined) holds.set(day, { code, unmatched_ledger_transaction_ids: [] });
  }
  return holds;
}

/**
 * The day hold that applies to one create: the provisional day does not hold
 * a row the owner listed in `provisional_row_ids` (the adapter checked it is a
 * booked outgoing EUR row of today) unless the books hold a possible duplicate
 * of it.
 */
export function dayHoldFor(
  hold: CamtDayHold | undefined,
  entry: ParsedCamtEntry,
  possibleDuplicateCount = 0,
): CamtDayHold | undefined {
  return hold?.code === PROVISIONAL_DAY && entry.provisional_opt_in === true && possibleDuplicateCount === 0 ? undefined : hold;
}

export function dayHoldReason(code: CamtDayHoldCode, day: string): string {
  switch (code) {
    case WRITE_OUTCOME_PENDING:
      return `An earlier write on or within ${CROSS_SOURCE_SETTLEMENT_WINDOW_DAYS} days of ${day} in this session ended without a confirmed outcome, or its created row is not listed by the API yet. ` +
        "A write whose created id is known holds the day until that row is listed, or is read back deleted, VOID or gone; a write without a created id holds it for the rest of this server session (a listed look-alike cannot prove it is that write). " +
        "Do not create the row by hand: check the ledger and settle it before a new session and a fresh dry run. Not created.";
    case PROVISIONAL_DAY:
      return `${day} is today: the bank may still add rows, so only rows matched by their bank reference are recognised. Not created; import this day again tomorrow.`;
    case CAMT_BOOKING_DATE_MISMATCH:
      return `A statement entry on ${day} has a booking date that is not the date of its settlement time; the day cannot be reconciled. Not created.`;
  }
}
