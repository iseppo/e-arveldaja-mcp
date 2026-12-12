import { TRANSACTION_DESCRIPTION_MAX_LENGTH } from "../bank-transaction-create.js";
import { centsKey } from "../money-cents.js";
import { canonicalRefNumber } from "../ref-number.js";
import { encodeMarkerTime, instantMs, tallinnDateOf } from "../settlement-time.js";
import {
  bankReferenceLookupKey,
  extractCamtDescriptionMetadata,
  isTrustedCamtDescriptionMetadata,
  markerSafeDescription,
  normalizeOptionalReference,
  storedBankAccountNo,
  stripCamtDescriptionMetadata,
} from "./duplicate-identity.js";
import { camtDateDay } from "./parser.js";
import type { CamtStatementMetadata, ParsedCamtEntry, Transaction } from "./types.js";

// Day-level reconciliation of a statement against the ledger (plan §3). PURE.
//
// The unit is (bank dimension, date). Inside a day, a statement entry is
// skipped only on a unique proof: P1 (same-source bank reference, the existing
// duplicate lookup), P2 (equal settlement second, amount, direction and
// byte-identical text, plus IBAN and reference when either side has them) or
// P3 (an LHV entry against a trusted, non-lossy CAMT marker without `t=`).
// Then: when ledger rows of the day remain unmatched (L), no entry of that day
// is created; every one goes to review. A double create needs a stored copy
// that is unmatched, and such a copy sits in L.

export const CROSS_SOURCE_UNRECONCILED_DAY = "cross_source_unreconciled_day";
export const CROSS_SOURCE_AMBIGUOUS = "cross_source_ambiguous";
export const CAMT_BOOKING_DATE_MISMATCH = "camt_booking_date_mismatch";
export const PROVISIONAL_DAY = "provisional_day";
export const CAMT_SPLIT_ENTRY_DAY = "camt_split_entry_day";
export const WRITE_OUTCOME_PENDING = "write_outcome_pending";
export const CAMT_LEGACY_ROW_DAY = "camt_legacy_row_day";

export type CamtDayHoldCode =
  | typeof CROSS_SOURCE_UNRECONCILED_DAY
  | typeof CAMT_BOOKING_DATE_MISMATCH
  | typeof PROVISIONAL_DAY
  | typeof CAMT_SPLIT_ENTRY_DAY
  | typeof CAMT_LEGACY_ROW_DAY
  | typeof WRITE_OUTCOME_PENDING;

/** Every review code the day rule and the cross-source matching produce. */
export const CAMT_DAY_REVIEW_CODES: readonly string[] = [
  CROSS_SOURCE_UNRECONCILED_DAY,
  CROSS_SOURCE_AMBIGUOUS,
  CAMT_BOOKING_DATE_MISMATCH,
  PROVISIONAL_DAY,
  CAMT_SPLIT_ENTRY_DAY,
  CAMT_LEGACY_ROW_DAY,
  WRITE_OUTCOME_PENDING,
];

export interface CamtCrossSourceProof {
  readonly transaction_id: number;
  readonly proof: "P2" | "P3";
}

export interface CamtCrossSourceResult {
  /** Entries proven to be a ledger row of the other source (both sides of the edge unique). */
  readonly matches: ReadonlyMap<ParsedCamtEntry, CamtCrossSourceProof>;
  /** Entries with a P2/P3 edge that is not unique on both sides: review, never created or skipped. */
  readonly ambiguous: ReadonlyMap<ParsedCamtEntry, number[]>;
}

export interface CamtDayHold {
  readonly code: CamtDayHoldCode;
  /** Live ledger rows of the day no statement entry accounts for. */
  readonly unmatched_ledger_transaction_ids: number[];
}

const MIN_CENTS = 1;

function isLiveRow(row: Transaction, dimension: number): row is Transaction & { id: number } {
  return typeof row.id === "number" && row.id > 0 && row.accounts_dimensions_id === dimension &&
    row.is_deleted !== true && row.status !== "VOID" &&
    Number.isFinite(row.amount) && Math.abs(Math.round(row.amount * 100)) >= MIN_CENTS;
}

function normalizeText(value: string | null | undefined): string {
  return normalizeOptionalReference(value ?? undefined)?.replace(/\s+/g, " ").toLowerCase() ?? "";
}

function normalizeIban(value: string | null | undefined): string {
  return value?.replace(/\s+/g, "").toUpperCase() ?? "";
}

/** Not a split leg, not on a day that is reviewed whole, and not held: it may take part in P2/P3. */
function isCrossSourceCandidateEntry(entry: ParsedCamtEntry, provisionalDay: string | undefined): boolean {
  return !entry.duplicate && entry.leg_count === undefined && entry.booking_date_mismatch !== true &&
    entry.hold === undefined && entry.date !== provisionalDay;
}

interface StoredCandidate {
  readonly row: Transaction & { id: number };
  readonly source: "lhv" | "camt";
  readonly time?: string;
  readonly direction: ParsedCamtEntry["direction"];
  readonly text: string | undefined;
  readonly iban: string;
  readonly ibanOmitted: boolean;
  /** The stored text may be a shortened statement text (see storedTextMayBeCut). */
  readonly textMayBeCut: boolean;
  readonly referenceKey?: string;
}

const STORED_MARKER_BODY = /(?:^|\n)\[e-arveldaja-mcp:camt\s+([^\]\r\n]+)\]\s*$/;

/**
 * True unless the stored row provably holds its whole statement text. Every
 * renderer that shortens a text leaves one of two shapes: the current and the
 * pre-#9 cut write the shortest complete marker, which is always a compact
 * (`d=`) form without `instr=`; the frozen V1 renderer cuts the text to fill
 * the description cap (less at most the whitespace its trimEnd removes). A
 * V1 cut that ended on a whitespace run is caught by the statement-prefix
 * check in findCrossSourceMatches.
 */
function storedTextMayBeCut(description: string | null | undefined): boolean {
  if (!description) return true;
  if (description.length >= TRANSACTION_DESCRIPTION_MAX_LENGTH - 1) return true;
  const body = STORED_MARKER_BODY.exec(description)?.[1];
  if (body === undefined) return true;
  return /(?:^|\s)d=/.test(body) && !/(?:^|\s)instr=/.test(body);
}

function storedCandidate(row: Transaction & { id: number }): StoredCandidate | undefined {
  const metadata = extractCamtDescriptionMetadata(row.description);
  // Only a trusted marker carries evidence; a split leg (`l=`) never does (§3.9).
  if (metadata.poisoned || metadata.leg !== undefined || metadata.source_direction === undefined) return undefined;
  if (!isTrustedCamtDescriptionMetadata(row, metadata)) return undefined;
  return {
    row,
    source: metadata.source === "lhv" ? "lhv" : "camt",
    ...(metadata.time !== undefined ? { time: metadata.time } : {}),
    direction: metadata.source_direction,
    text: stripCamtDescriptionMetadata(row.description ?? undefined),
    iban: normalizeIban(storedBankAccountNo(row)),
    ibanOmitted: metadata.iban_omitted === true,
    textMayBeCut: storedTextMayBeCut(row.description),
    ...(metadata.bank_ref_number !== undefined || metadata.bank_ref_hash !== undefined
      ? { referenceKey: bankReferenceLookupKey(metadata.bank_ref_number) ?? metadata.bank_ref_hash }
      : {}),
  };
}

function sameText(entry: ParsedCamtEntry, stored: StoredCandidate): boolean {
  // Byte-identical text: the full statement text was stored, uncut.
  return (stored.text ?? "") === (markerSafeDescription(entry.description) ?? "");
}

/** The stored text could be this entry's text shortened: the entry's text extends it. */
function storedTextIsPrefixOf(entry: ParsedCamtEntry, stored: StoredCandidate): boolean {
  const text = markerSafeDescription(entry.description) ?? "";
  const storedText = stored.text ?? "";
  return text.length > storedText.length && text.startsWith(storedText);
}

/** Date, amount, currency, direction and counterparty IBAN; text and reference are compared apart. */
function sameMovementCore(entry: ParsedCamtEntry, stored: StoredCandidate): boolean {
  const row = stored.row;
  return row.date === entry.date &&
    centsKey(row.amount) === centsKey(entry.amount) &&
    (row.cl_currencies_id || "EUR") === (entry.currency || "EUR") &&
    stored.direction === entry.direction &&
    // A left-out IBAN is unknown, never equal.
    !stored.ibanOmitted &&
    stored.iban === normalizeIban(entry.counterparty_iban);
}

/**
 * How the payment references compare. The CAMT parser falls back to the
 * EndToEndId when a leg has no structured reference, so a CAMT reference may
 * be an EndToEndId, which is never compared with an LHV customer reference:
 * - "agree": equal references (neither side a CAMT entry's EndToEndId fallback);
 * - "unknown": a CAMT entry's reference is its EndToEndId, or a stored CAMT
 *   row's reference (possibly one) differs: no proof, but the pair may be one movement;
 * - "differ": different references, neither possibly an EndToEndId.
 */
function referenceRelation(entry: ParsedCamtEntry, stored: StoredCandidate): "agree" | "unknown" | "differ" {
  if (entry.source !== "lhv" && entry.reference_number !== undefined && entry.reference_number === entry.end_to_end_id) return "unknown";
  const entryReference = normalizeText(canonicalRefNumber(entry.reference_number).value);
  const storedReference = normalizeText(stored.row.ref_number);
  if (entryReference === storedReference) return "agree";
  return stored.source === "camt" && storedReference !== "" ? "unknown" : "differ";
}

/** P2: equal settlement second plus the movement (cross-source only). */
function proofP2(entry: ParsedCamtEntry, stored: StoredCandidate): boolean {
  const time = encodeMarkerTime(entry.settlement_time);
  return time !== undefined && stored.time === time && sameText(entry, stored) && sameMovementCore(entry, stored);
}

function isLegacyCamtRowFor(entry: ParsedCamtEntry, stored: StoredCandidate): boolean {
  return entry.source === "lhv" && stored.source === "camt" && stored.time === undefined &&
    normalizeText(stored.row.bank_account_name) === normalizeText(entry.counterparty_name) &&
    sameMovementCore(entry, stored);
}

/**
 * P3: an LHV entry against a legacy (no `t=`), trusted, non-lossy CAMT marker
 * whose stored text is provably the whole statement text; the name must agree too.
 */
function proofP3(entry: ParsedCamtEntry, stored: StoredCandidate, sharedReference: boolean): boolean {
  return isLegacyCamtRowFor(entry, stored) && !sharedReference && !stored.textMayBeCut && sameText(entry, stored);
}

/**
 * P2/P3 edges between statement entries and ledger rows of the other source
 * on the same dimension and date. An edge is accepted only when it is the one
 * edge of both its entry and its row; any other entry with an edge is ambiguous.
 */
export function findCrossSourceMatches(input: {
  readonly entries: readonly ParsedCamtEntry[];
  readonly ledger: readonly Transaction[];
  readonly dimension: number;
  /** Ledger rows already accounted for (P1, journals): never a P2/P3 candidate. */
  readonly consumed: ReadonlySet<number>;
  readonly provisionalDay?: string;
}): CamtCrossSourceResult {
  const candidates = new Map<string, StoredCandidate[]>();
  const referenceCounts = new Map<string, number>();
  // P2 needs the movement to be the only one of its second, amount and
  // direction on both sides; text and references never tell such rows apart.
  // A marker second is absolute. A different booking date must not hide a
  // same-second twin, even when that twin itself goes to date review.
  const WILDCARD = "*";
  const secondKey = (source: string, date: string, time: string, amount: number, direction: string) =>
    `${source}\0${time === WILDCARD ? date : ""}\0${time}\0${centsKey(amount)}\0${direction}`;
  const secondCounts = new Map<string, number>();
  const countSecond = (key: string) => secondCounts.set(key, (secondCounts.get(key) ?? 0) + 1);
  // A row without a settlement time (a date-only ValDt, a legacy or unmarked
  // ledger row) may belong to any second of its day: it counts in every group
  // of that day, amount and direction (WILDCARD; an unknown direction both ways).
  for (const entry of input.entries) {
    const time = encodeMarkerTime(entry.settlement_time) ?? WILDCARD;
    countSecond(secondKey(entry.source === "lhv" ? "lhv" : "camt", entry.date, time, entry.amount, entry.direction));
  }
  for (const row of input.ledger) {
    if (!isLiveRow(row, input.dimension)) continue;
    const stored = storedCandidate(row);
    if (stored?.time === undefined && Number.isFinite(row.amount)) {
      const metadata = extractCamtDescriptionMetadata(row.description);
      const direction = stored?.direction ?? (metadata.poisoned ? undefined : metadata.source_direction);
      for (const each of direction !== undefined ? [direction] : ["CRDT", "DBIT"]) {
        countSecond(`stored\0${secondKey(WILDCARD, row.date, WILDCARD, row.amount, each)}`);
      }
    }
    if (!stored) continue;
    if (stored.time !== undefined) countSecond(`stored\0${secondKey(stored.source, row.date, stored.time, row.amount, stored.direction)}`);
    if (stored.referenceKey !== undefined) {
      const key = `${stored.source}\0${stored.referenceKey}`;
      referenceCounts.set(key, (referenceCounts.get(key) ?? 0) + 1);
    }
    if (input.consumed.has(row.id)) continue;
    const list = candidates.get(row.date) ?? [];
    list.push(stored);
    candidates.set(row.date, list);
  }
  // `blocking`: the pair may be one movement but nothing proves it (the row's
  // stored text may be the entry's text shortened, or a reference may be an
  // EndToEndId); the edge never proves, it only makes both sides ambiguous.
  const edges: Array<{ entry: ParsedCamtEntry; row: number; proof: "P2" | "P3"; blocking?: true }> = [];
  for (const entry of input.entries) {
    if (!isCrossSourceCandidateEntry(entry, input.provisionalDay)) continue;
    const entrySource = entry.source === "lhv" ? "lhv" : "camt";
    for (const stored of candidates.get(entry.date) ?? []) {
      if (stored.source === entrySource) continue;
      // A legacy CAMT reference two stored rows share may be the legs of one split entry.
      const shared = stored.referenceKey !== undefined && (referenceCounts.get(`${stored.source}\0${stored.referenceKey}`) ?? 0) > 1;
      const references = referenceRelation(entry, stored);
      if (references === "differ") continue;
      const blocking = references === "unknown" ? { blocking: true as const } : {};
      if (proofP2(entry, stored)) {
        const entrySide = (secondCounts.get(secondKey(entrySource, entry.date, stored.time!, entry.amount, entry.direction)) ?? 0) +
          (secondCounts.get(secondKey(entrySource, entry.date, WILDCARD, entry.amount, entry.direction)) ?? 0);
        const storedSide = (secondCounts.get(`stored\0${secondKey(stored.source, stored.row.date, stored.time!, stored.row.amount, stored.direction)}`) ?? 0) +
          (secondCounts.get(`stored\0${secondKey(WILDCARD, stored.row.date, WILDCARD, stored.row.amount, stored.direction)}`) ?? 0);
        const crowded = entrySide > 1 || storedSide > 1;
        edges.push({ entry, row: stored.row.id, proof: "P2", ...(crowded ? { blocking: true as const } : blocking) });
      }
      else if (proofP3(entry, stored, shared)) edges.push({ entry, row: stored.row.id, proof: "P3", ...blocking });
      else if (isLegacyCamtRowFor(entry, stored) && storedTextIsPrefixOf(entry, stored)) {
        edges.push({ entry, row: stored.row.id, proof: "P3", blocking: true });
      }
    }
  }
  // A row without a settlement time can be dated anywhere in the settlement
  // window, so it may be the movement an edge claims: a P2 edge is no proof
  // while another row of that amount and direction without a settlement time
  // (a statement entry or a ledger row, matched or not) is in the window; a
  // P3 edge (its stored row has none) while any other such row is.
  const others: Array<{ readonly entry?: ParsedCamtEntry; readonly row?: number; readonly date: string; readonly cents: string;
    readonly direction: ParsedCamtEntry["direction"] | undefined; readonly timed: boolean }> = [
    ...input.entries.map((entry) => ({ entry, date: entry.date, cents: centsKey(entry.amount), direction: entry.direction,
      timed: encodeMarkerTime(entry.settlement_time) !== undefined })),
    ...input.ledger.filter((row) => isLiveRow(row, input.dimension) && Number.isFinite(row.amount)).map((row) => {
      const metadata = extractCamtDescriptionMetadata(row.description);
      const trusted = !metadata.poisoned && isTrustedCamtDescriptionMetadata(row, metadata);
      return { row: row.id!, date: row.date, cents: centsKey(row.amount),
        direction: metadata.poisoned ? undefined : metadata.source_direction, timed: trusted && metadata.time !== undefined };
    }),
  ];
  for (const edge of edges) {
    if (edge.blocking === true) continue;
    const cents = centsKey(edge.entry.amount);
    const contested = others.some((other) => {
      if (other.entry === edge.entry || other.row === edge.row ||
        (other.direction !== undefined && other.direction !== edge.entry.direction)) return false;
      // A split leg need not equal its aggregate. P2 could take the aggregate
      // for a twin, or P3 could take a legacy leg for a separate payment.
      // Same-day legacy aggregates already hold the match via camt_legacy_row_day.
      const possibleSplit = edge.proof === "P2"
        ? other.entry?.leg_count !== undefined && (!other.timed ||
          encodeMarkerTime(other.entry.settlement_time) === encodeMarkerTime(edge.entry.settlement_time))
        : other.entry?.source === "lhv" && other.date !== edge.entry.date;
      const lookAlike = other.cents === cents && (edge.proof === "P3" || !other.timed);
      // An incoming LHV payment can face a legacy CAMT date on either
      // side of the comparison. Incoming CAMT keeps its date mismatch flag.
      const offsetUncertain = edge.entry.source === "lhv" || other.entry?.booking_date_mismatch === true;
      return (possibleSplit || lookAlike) && withinSettlementWindow(other.date, edge.entry.date, offsetUncertain);
    });
    if (contested) edge.blocking = true;
  }
  const entryDegree = new Map<ParsedCamtEntry, number>();
  const rowDegree = new Map<number, number>();
  for (const edge of edges) {
    entryDegree.set(edge.entry, (entryDegree.get(edge.entry) ?? 0) + 1);
    rowDegree.set(edge.row, (rowDegree.get(edge.row) ?? 0) + 1);
  }
  const matches = new Map<ParsedCamtEntry, CamtCrossSourceProof>();
  const ambiguous = new Map<ParsedCamtEntry, number[]>();
  for (const edge of edges) {
    if (edge.blocking !== true && entryDegree.get(edge.entry) === 1 && rowDegree.get(edge.row) === 1) {
      matches.set(edge.entry, { transaction_id: edge.row, proof: edge.proof });
    } else {
      const rows = ambiguous.get(edge.entry) ?? [];
      rows.push(edge.row);
      ambiguous.set(edge.entry, rows);
    }
  }
  return { matches, ambiguous };
}

/**
 * The days on which no statement entry may be created, with the reason and
 * the unmatched ledger rows. `consumed` = every ledger row a statement entry
 * accounts for (P1/P2/P3 matches, rows whose registration journal books an
 * entry). Priority: a pending write, the provisional day, a booking-date
 * mismatch, a split entry, a P3 match, then unmatched ledger rows.
 *
 * `legacyMatchDays`: days on which a P3 match consumed a legacy CAMT row. A
 * row stored before `l=` existed may be one leg of a split entry (its other
 * legs lost), and P3 may have given it to a separate payment that looks like
 * the leg, so nothing else is created that day.
 */
/**
 * Days whose books hold a live row of this dimension claiming an LHV MCP
 * marker: on such a day a CAMT entry matched to a ledger row only by amount,
 * direction and name (native import match, journal coverage) is no proof.
 */
export function lhvSourcedDays(ledger: readonly Transaction[], dimension: number): Set<string> {
  const days = new Set<string>();
  for (const row of ledger) {
    if (!isLiveRow(row, dimension)) continue;
    const metadata = extractCamtDescriptionMetadata(row.description);
    if (metadata.source === "lhv") days.add(row.date);
  }
  return days;
}

/**
 * The assumed maximum gap, in calendar days, between a movement's booking
 * date in one source and its settlement day in the other. A row without a
 * settlement time may stand for a movement anywhere in ±this many days.
 */
export const CROSS_SOURCE_SETTLEMENT_WINDOW_DAYS = 7;

function dayNumber(date: string): number {
  return Math.round(Date.parse(`${date}T00:00:00Z`) / 86_400_000);
}

// Older CAMT imports kept the written BookgDt day and lost the offset.
// Its Tallinn day can be one day earlier or later than the stored date.
function settlementWindowDays(offsetUncertain: boolean): number {
  return CROSS_SOURCE_SETTLEMENT_WINDOW_DAYS + (offsetUncertain ? 1 : 0);
}

export function withinSettlementWindow(left: string, right: string, offsetUncertain = false): boolean {
  return Math.abs(dayNumber(left) - dayNumber(right)) <= settlementWindowDays(offsetUncertain);
}

/** A missing, partial or provisional boundary day can hide a competing movement. */
export function coversSettlementWindow(metadata: CamtStatementMetadata, date: string): boolean {
  const { from, to } = metadata.period;
  const first = camtDateDay(from);
  const last = camtDateDay(to);
  if (!first || !last) return false;
  // An LHV statement must cover both possible shifts of the legacy P3 row.
  const days = settlementWindowDays(metadata.source === "lhv_mcp");
  const start = dayNumber(date) - days;
  const end = dayNumber(date) + days;
  // An offset can move a written date outside the window while the actual
  // instant still cuts into its first or last day in Tallinn.
  const fromMs = instantMs(from);
  const toMs = instantMs(to);
  if ((fromMs !== undefined && dayNumber(tallinnDateOf(fromMs)) >= start) ||
      (toMs !== undefined && dayNumber(tallinnDateOf(toMs)) <= end)) return false;
  return (dayNumber(first) < start || (dayNumber(first) === start && (from === first || from === `${first}T00:00:00`))) &&
    (dayNumber(last) > end || (dayNumber(last) === end && (to === last || to === `${last}T23:59:59`))) &&
    (metadata.provisional_day === undefined || dayNumber(metadata.provisional_day) > end);
}

/**
 * `row` may hold (part of) this entry's movement on another day: the other
 * source, the same direction (or unknown), and a settlement time missing on
 * at least one side. Any amount: a split entry's legs count.
 */
function mayBeSameMovementOnAnotherDay(entry: ParsedCamtEntry, row: Transaction): boolean {
  const metadata = extractCamtDescriptionMetadata(row.description);
  const trusted = !metadata.poisoned && isTrustedCamtDescriptionMetadata(row, metadata);
  const rowSource = trusted ? (metadata.source === "lhv" ? "lhv" : "camt") : undefined;
  const rowTime = trusted ? metadata.time : undefined;
  const direction = metadata.poisoned ? undefined : metadata.source_direction;
  if (direction !== undefined && direction !== entry.direction) return false;
  if (entry.source === "lhv") {
    return rowSource !== "lhv" && rowTime === undefined;
  }
  // A missing read-back field can break the signature. The source claim
  // still warrants a hold, even though it cannot establish a match.
  return metadata.source === "lhv" && encodeMarkerTime(entry.settlement_time) === undefined;
}

export function findDayHolds(input: {
  readonly entries: readonly ParsedCamtEntry[];
  readonly ledger: readonly Transaction[];
  readonly dimension: number;
  readonly consumed: ReadonlySet<number>;
  readonly provisionalDay?: string;
  readonly pendingDays?: ReadonlySet<string>;
  readonly legacyMatchDays?: ReadonlySet<string>;
}): Map<string, CamtDayHold> {
  const unmatchedByDay = new Map<string, number[]>();
  const liveDays = new Set<string>();
  for (const row of input.ledger) {
    if (!isLiveRow(row, input.dimension)) continue;
    liveDays.add(row.date);
    if (input.consumed.has(row.id)) continue;
    const list = unmatchedByDay.get(row.date) ?? [];
    list.push(row.id);
    unmatchedByDay.set(row.date, list);
  }
  // A movement with no settlement time on one side may be booked on another
  // day by the other source (a CAMT BookgDt vs the LHV Tallinn day, a
  // rollover, a split): any unmatched other-source row of the same direction
  // (any amount) within the settlement window holds the entry's day too. Rows
  // with a settlement time on both sides keep the exact day rule; a CAMT entry
  // looks only at LHV MCP rows (CAMT-only days are unchanged).
  const neighbourByDay = new Map<string, Set<number>>();
  for (const entry of input.entries) {
    if (entry.duplicate) continue;
    for (const row of input.ledger) {
      if (row.date === entry.date || !isLiveRow(row, input.dimension) || input.consumed.has(row.id)) continue;
      if (!withinSettlementWindow(row.date, entry.date, entry.source === "lhv") || !mayBeSameMovementOnAnotherDay(entry, row)) continue;
      const ids = neighbourByDay.get(entry.date) ?? new Set<number>();
      ids.add(row.id);
      neighbourByDay.set(entry.date, ids);
    }
  }
  // A pending write of this process may be a movement the other source dates
  // anywhere in the window.
  const pendingNear = (day: string) => [...input.pendingDays ?? []].some((pending) => withinSettlementWindow(pending, day));
  const splitDays = new Set(input.entries.filter((entry) => entry.leg_count !== undefined).map((entry) => entry.date));
  const mismatchDays = new Set(input.entries.filter((entry) => entry.booking_date_mismatch === true).map((entry) => entry.date));
  const holds = new Map<string, CamtDayHold>();
  for (const day of new Set(input.entries.map((entry) => entry.date))) {
    const unmatched = [...new Set([...unmatchedByDay.get(day) ?? [], ...neighbourByDay.get(day) ?? []])].sort((left, right) => left - right);
    // A split entry never cross-matches (§3.9): its day is reviewed whenever
    // the books hold anything on it; on an empty day its legs are created
    // with their `l=` mark, which keeps them out of every later P2/P3.
    const code: CamtDayHoldCode | undefined =
      pendingNear(day) ? WRITE_OUTCOME_PENDING
        : day === input.provisionalDay ? PROVISIONAL_DAY
          : mismatchDays.has(day) ? CAMT_BOOKING_DATE_MISMATCH
            : splitDays.has(day) && liveDays.has(day) ? CAMT_SPLIT_ENTRY_DAY
              : input.legacyMatchDays?.has(day) ? CAMT_LEGACY_ROW_DAY
                : unmatched.length > 0 ? CROSS_SOURCE_UNRECONCILED_DAY
                  : undefined;
    if (code !== undefined) holds.set(day, { code, unmatched_ledger_transaction_ids: unmatched });
  }
  return holds;
}

export function dayHoldReason(code: CamtDayHoldCode, day: string, ledgerIds: readonly number[]): string {
  const rows = ledgerIds.length > 0 ? ` Unmatched ledger rows that day: ${ledgerIds.join(", ")}.` : "";
  switch (code) {
    case WRITE_OUTCOME_PENDING:
      return `An earlier write on or within ${CROSS_SOURCE_SETTLEMENT_WINDOW_DAYS} days of ${day} in this session ended without a confirmed outcome, or its row is not listed by the API; the day is held until that row is seen in the ledger. Not created.`;
    case PROVISIONAL_DAY:
      return `${day} is today: the bank may still add rows, so only rows matched by their bank reference are recognised. Not created; import this day again tomorrow.`;
    case CAMT_BOOKING_DATE_MISMATCH:
      return `A statement entry on ${day} has a booking date that is not the date of its settlement time; the day cannot be reconciled. Not created.${rows}`;
    case CAMT_SPLIT_ENTRY_DAY:
      return `${day} holds a statement entry split into several legs and the books already have rows that day; it cannot be reconciled row by row. Not created.${rows}`;
    case CAMT_LEGACY_ROW_DAY:
      return `A statement entry on ${day} was matched to a row an earlier release stored without a settlement time; such a row may be one leg of a split entry, ` +
        `so no other row of that day is created.${rows} Compare that day with the bank statement.`;
    case CROSS_SOURCE_UNRECONCILED_DAY:
      return `The books hold rows on ${day} (or, when a side has no settlement time, rows of the other source in the same direction within ${CROSS_SOURCE_SETTLEMENT_WINDOW_DAYS} days plus one day for uncertain CAMT offsets) ` +
        "that no statement entry accounts for (entered by hand, from another statement source or changed); " +
        `new rows of that day are not created until the day is reconciled.${ledgerIds.length > 0 ? ` Unmatched ledger rows: ${ledgerIds.join(", ")}.` : ""} Compare that day with the bank statement.`;
  }
}
