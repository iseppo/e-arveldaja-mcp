import { CROSS_SOURCE_SETTLEMENT_WINDOW_DAYS, TRANSFER_LEG_ACK_FILTER_WINDOW_DAYS } from "../ledger-evidence/windows.js";
import type { CamtSkipCode } from "./hold-registry.js";
import { centsKey } from "../money-cents.js";
import { addUtcDays, toUtcDay } from "../date-utils.js";
import { canonicalRefNumber } from "../ref-number.js";
import { normalizeIban } from "../resolution/bank-account-resolution.js";
import { summarizeEntries } from "./parser.js";
import {
  buildBatchDuplicateKey,
  buildDuplicateLookup,
  buildPossibleDuplicateLookup,
  camtMovementIdentity,
  exactUnsplitCoverage,
  extractCamtDescriptionMetadata,
  findDuplicateTransactionIds,
  findExactKeyOccurrences,
  findLossyIdentityConflicts,
  findPartialLegacyEntries,
  findPoisonedMarkerHolds,
  findPossibleDuplicateMatches,
  findRepeatedBankReferences,
  normalizeOptionalReference,
  renderCamtDescriptionDetailed,
} from "./duplicate-identity.js";
import { camtIbanOmissionEvidence, isCamtIbanOmissionEligible } from "./iban-omission.js";
import {
  CAMT_DAY_REVIEW_CODES,
  CAMT_SPLIT_ENTRY_DAY,
  CAMT_BOOKING_DATE_MISMATCH,
  CROSS_SOURCE_AMBIGUOUS,
  CROSS_SOURCE_BALANCE_GATE,
  CROSS_SOURCE_POSSIBLE_DUPLICATE,
  dayHoldFor,
  dayHoldReason,
  findCrossSourceMatches,
  findDayHolds,
  isCrossSourceSituation,
  PROVISIONAL_DAY,
  WRITE_OUTCOME_PENDING,
  type CamtCrossSourceAmbiguity,
  transactionStatementSource,
  type CamtCrossSourceProof,
  type CamtDayHold,
} from "./day-reconciliation.js";
import {
  buildCamtJournalCoverageContext,
  checkCamtDuplicateRegistration,
  classifyCamtJournalCoverage,
  findCamtNativeImportMatch,
  interAccountCoverageIsExclusive,
  journalBooksEntryExactly,
  type CamtJournalCoverage,
  type CamtJournalCoverageContext,
  type CamtJournalSnapshot,
} from "./journal-coverage.js";
import {
  CAMT_REVIEW_ACKNOWLEDGED,
  camtReviewAcknowledgementKey,
  findClaimingAcknowledgement,
  isAcknowledgeableCamtReviewCode,
  type CamtAckRefusalCode,
  type CamtReviewAcknowledgementRecord,
} from "./review-acknowledgement.js";
import type {
  CamtCreateDescriptor,
  CamtImportProjection,
  CamtInterAccountTransferTag,
  CamtParseResult,
  CamtProvisionalRowOptIn,
  CamtSkipInterAccountLegs,
  CamtSkippedRow,
  CamtTransferLegAckRefusal,
  CamtTransferLegAcknowledgement,
  ClientResolution,
  ClientResolutionCache,
  CreateTransactionPayload,
  ParsedCamtEntry,
  StatementBalanceCheckResult,
  Transaction,
} from "./types.js";

// PURE projection. The ledger transactions are injected as DATA; client
// resolution and progress reporting are injected as narrow ports so the I/O
// (api.transactions.listAll, client lookups, progress) lives in the
// operation/adapter layer, never here. No MCP, HTTP, filesystem, audit, or
// environment module is imported.

function enrichWithDuplicates(
  parsed: CamtParseResult,
  ledgerTransactions: Transaction[],
  selectedDimensionId: number,
): CamtParseResult {
  const duplicateLookup = buildDuplicateLookup(ledgerTransactions, selectedDimensionId);
  const repeatedBankReferences = findRepeatedBankReferences(parsed.entries);
  const exactKeyOccurrences = findExactKeyOccurrences(parsed.entries, selectedDimensionId);
  const entries = parsed.entries.map(entry => {
    const duplicateIds = findDuplicateTransactionIds(
      entry,
      duplicateLookup,
      repeatedBankReferences,
      selectedDimensionId,
      exactKeyOccurrences.get(buildBatchDuplicateKey(entry)),
    );
    return {
      ...entry,
      duplicate: duplicateIds.length > 0,
      duplicate_transaction_ids: duplicateIds,
    };
  });

  return {
    ...parsed,
    entries,
    summary: summarizeEntries(entries),
  };
}

/**
 * Rule 1 (§3.2) after P1, in a cross-source situation only: an entry exactly
 * and uniquely matched to a ledger row of the other source becomes a
 * duplicate of that row; one a row could be but not uniquely is ambiguous.
 */
export function applyCrossSourceMatches(
  parsed: CamtParseResult,
  ledgerTransactions: readonly Transaction[],
  selectedDimensionId: number,
  crossSource: boolean,
): {
  parsed: CamtParseResult;
  proofs: Map<ParsedCamtEntry, CamtCrossSourceProof>;
  ambiguous: Map<ParsedCamtEntry, CamtCrossSourceAmbiguity>;
  /** Entries left to the balance gate next to a plausible replay (findCrossSourceMatches `residual`). */
  residual: Set<ParsedCamtEntry>;
} {
  const proofs = new Map<ParsedCamtEntry, CamtCrossSourceProof>();
  const ambiguous = new Map<ParsedCamtEntry, CamtCrossSourceAmbiguity>();
  const residual = new Set<ParsedCamtEntry>();
  if (!crossSource) return { parsed, proofs, ambiguous, residual };
  const consumed = new Set(parsed.entries.flatMap(entry => entry.duplicate ? entry.duplicate_transaction_ids : []));
  const result = findCrossSourceMatches({
    entries: parsed.entries, ledger: ledgerTransactions, dimension: selectedDimensionId, consumed,
    closingDate: parsed.statement_metadata.closing_balance?.date,
    openingDate: parsed.statement_metadata.period.from?.slice(0, 10),
  });
  const entries = parsed.entries.map(entry => {
    const proof = result.matches.get(entry);
    const ambiguousRows = result.ambiguous.get(entry);
    const updated = proof ? { ...entry, duplicate: true, duplicate_transaction_ids: [proof.transaction_id] } : entry;
    if (proof) proofs.set(updated, proof);
    if (ambiguousRows) ambiguous.set(updated, ambiguousRows);
    if (result.residual.has(entry)) residual.add(updated);
    return updated;
  });
  return { parsed: { ...parsed, entries, summary: summarizeEntries(entries) }, proofs, ambiguous, residual };
}

/** §3.3: the days of `entries` on which nothing may be created. */
export function computeCamtDayHolds(input: {
  readonly parsed: CamtParseResult;
  readonly entries: readonly ParsedCamtEntry[];
  readonly pendingDays?: ReadonlySet<string>;
}): Map<string, CamtDayHold> {
  return findDayHolds({
    entries: input.entries,
    ...(input.parsed.statement_metadata.provisional_day !== undefined ? { provisionalDay: input.parsed.statement_metadata.provisional_day } : {}),
    ...(input.pendingDays !== undefined ? { pendingDays: input.pendingDays } : {}),
  });
}


const CAMT_DUPLICATE_JOURNAL_CONFLICT = "camt_duplicate_journal_conflict";
const CAMT_NATIVE_IMPORT_MATCH = "camt_native_import_match";
const CAMT_PARTIAL_LEGACY_REASON = "Possible prior batch import; needs review";
export const CAMT_CLIENT_CODE_AMBIGUOUS = "camt_client_code_ambiguous";
export const CAMT_MARKER_IDENTITY_UNFIT = "camt_marker_identity_unfit";
export const CAMT_MARKER_CONFLICT_REVIEW = "camt_marker_conflict_review";
export const CAMT_LOSSY_IDENTITY_AMBIGUOUS = "camt_lossy_identity_ambiguous";
export const CAMT_UNSPLIT_ENTRY = "camt_unsplit_entry";
export const CAMT_LEGACY_AMOUNT_MISMATCH = "camt_legacy_amount_mismatch";
/** An LHV MCP row in a currency other than EUR (the adapter's hold). */
export const LHV_CURRENCY_MISMATCH = "lhv_currency_mismatch";
/** An LHV MCP row whose bank reference names a stored LHV row of another amount, currency or date. */
export const LHV_BOOKED_ROW_MISMATCH = "lhv_booked_row_mismatch";

/**
 * Stored LHV rows on the dimension whose marker carries this LHV entry's bank
 * reference but another amount, currency or date (`lhv_booked_row_mismatch`).
 * Shared by the projection and the executor's under-lock recheck.
 */
export function lhvBookedRowMismatches(
  entry: Pick<ParsedCamtEntry, "source" | "bank_reference" | "amount" | "currency" | "date">,
  rows: readonly Transaction[],
  accountsDimensionsId: number,
): Transaction[] {
  if (entry.source !== "lhv" || entry.bank_reference === undefined) return [];
  return rows.filter(row => row.id !== undefined && row.accounts_dimensions_id === accountsDimensionsId && !row.is_deleted &&
    transactionStatementSource(row) === "lhv" &&
    normalizeOptionalReference(extractCamtDescriptionMetadata(row.description).bank_ref_number ?? undefined) === entry.bank_reference &&
    (centsKey(row.amount) !== centsKey(entry.amount) || (row.cl_currencies_id ?? "EUR") !== entry.currency || row.date !== entry.date));
}
/** Skip codes of rows held for review: neither created nor skipped as duplicates. */
export const CAMT_HOLD_SKIP_CODES: readonly CamtSkipCode[] = [
  CAMT_CLIENT_CODE_AMBIGUOUS,
  CAMT_MARKER_IDENTITY_UNFIT,
  CAMT_MARKER_CONFLICT_REVIEW,
  CAMT_LOSSY_IDENTITY_AMBIGUOUS,
  CAMT_UNSPLIT_ENTRY,
  CAMT_LEGACY_AMOUNT_MISMATCH,
  ...CAMT_DAY_REVIEW_CODES,
  LHV_CURRENCY_MISMATCH,
  LHV_BOOKED_ROW_MISMATCH,
];
/**
 * Holds of rows that would otherwise be created: each is listed in needs_review with its date, amount and counterparty.
 * A cross_source_ambiguous row that is not a quiet skip is listed the same way (presenter isHeldNewRow).
 */
export const CAMT_HELD_NEW_ROW_CODES: readonly string[] = [
  CROSS_SOURCE_BALANCE_GATE,
  CROSS_SOURCE_POSSIBLE_DUPLICATE,
  PROVISIONAL_DAY,
  WRITE_OUTCOME_PENDING,
  CAMT_BOOKING_DATE_MISMATCH,
  LHV_BOOKED_ROW_MISMATCH,
];

function journalCoverageSkip(entry: ParsedCamtEntry, coverage: Exclude<CamtJournalCoverage, { kind: "none" }>): CamtSkippedRow {
  const ids = coverage.journal_ids.join(", ");
  const base = {
    date: entry.date,
    amount: entry.amount,
    bank_reference: entry.bank_reference,
    duplicate_transaction_ids: [],
    journal_ids: coverage.journal_ids,
  };
  if (coverage.kind !== "review") {
    return { ...base, reason: `Already booked by journal ${ids}` };
  }
  if (coverage.code === "camt_journal_direction_conflict") {
    // The opposite bank net is a suspect only: date/amount do not prove that
    // the transaction represents this statement movement.
    return {
      ...base,
      reason: "An existing confirmed transaction's journal has the opposite bank direction; movement identity needs review",
      review_code: coverage.code,
      movement_identity: camtMovementIdentity(entry),
      review_note: `The ${entry.amount} ${entry.currency} ${entry.direction} row on ${entry.date} has the same date and amount as a confirmed transaction whose registration ` +
        `journal${coverage.journal_ids.length === 1 ? "" : "s"} ${ids} has the opposite bank direction (${coverage.code}). ` +
        "This does not prove that it is the same statement movement or that the existing booking is wrong. It was not created. " +
        "Compare the statement reference and counterparty with the transaction and journal. Only if the same movement is proved " +
        "and its booking is wrong, propose invalidating, deleting and re-importing that row after the owner approves " +
        "(re-confirming the old row can book the wrong direction again). If it is a different valid movement, preserve the existing transaction " +
        "and offer inline creation of the missing statement row after the owner approves. If identity remains uncertain, keep the row for review.",
    };
  }
  return {
    ...base,
    reason: "An existing journal may already book this movement; needs review",
    review_code: coverage.code,
    movement_identity: camtMovementIdentity(entry),
    review_note: `The ${entry.amount} ${entry.currency} ${entry.direction} row on ${entry.date} may already be booked by ` +
      `journal${coverage.journal_ids.length === 1 ? "" : "s"} ${ids || "(unidentified own transfer)"} (${coverage.code}). ` +
      "It was not created; check the journal and create the transaction manually only if the movement is not booked yet.",
  };
}

/**
 * A possible duplicate whose identity agrees with its single same-key row
 * (see findCrossSourceMatches), that row being CONFIRMED with exactly one
 * registration journal that moves the entry's signed EUR cents on this bank
 * dimension: the transaction and journal, else undefined.
 */
function confirmedBookingOf(
  entry: ParsedCamtEntry,
  ambiguity: CamtCrossSourceAmbiguity,
  ledgerById: ReadonlyMap<number | undefined, Transaction>,
  context: CamtJournalCoverageContext,
): { transaction_id: number; journal_id: number; marked: boolean } | undefined {
  const [id] = ambiguity.ids;
  if (ambiguity.kind !== "possible_duplicate" || ambiguity.identity_agreed !== true) return undefined;
  const row = id === undefined ? undefined : ledgerById.get(id);
  if (id === undefined || ambiguity.ids.length !== 1 || row?.status !== "CONFIRMED") return undefined;
  const journals = context.registrationJournals.get(id) ?? [];
  if (journals.length !== 1) return undefined;
  if (checkCamtDuplicateRegistration({ ...entry, duplicate_transaction_ids: [id] }, context).kind !== "covered") return undefined;
  return { transaction_id: id, journal_id: journals[0]!.id!, marked: transactionStatementSource(row) !== undefined };
}

/**
 * A quiet cross-source skip that must still be reviewed: the closing balance
 * was not verified to reconcile to the cent (no comparison, or any
 * difference, even one within the balance check's tolerance).
 */
export function isQuietSkipNeedingReview(row: CamtSkippedRow, balance: StatementBalanceCheckResult | undefined): boolean {
  const check = balance?.check;
  return row.quiet_cross_source === true && !(check?.within_tolerance === true && Math.round(check.difference * 100) === 0);
}

/**
 * Why a stored CAMT row of the entry's key proves nothing when its reference
 * has no `r=p` flag (a marker of an older release, or one too full for it),
 * and whether that row is booked: an empty string when no such row is named.
 */
function unflaggedReferenceNote(
  ids: readonly number[],
  ledgerById: ReadonlyMap<number | undefined, Transaction>,
  context: CamtJournalCoverageContext,
): string {
  return ids.map(id => {
    const row = ledgerById.get(id);
    if (!row?.ref_number || transactionStatementSource(row) !== "camt" || extractCamtDescriptionMetadata(row.description).paymentReference) return "";
    const journals = context.registrationJournals.get(id) ?? [];
    const state = row.status === "CONFIRMED"
      ? journals.length === 1 ? `it is CONFIRMED with registration journal ${journals[0]!.id}` : "it is CONFIRMED"
      : "it is not confirmed";
    return ` Transaction ${id} was imported from a CAMT file and stores this reference, but its marker predates the payment-reference flag (or had no room for it), ` +
      "so the stored reference cannot be proven to be the complete payment reference rather than the EndToEndId; it would count only with the same counterparty name and IBAN " +
      `and no other row or entry of this key. ${state[0]!.toUpperCase()}${state.slice(1)}.`;
  }).join("");
}

/** The dates of the rows an entry is held against (the entry's own date when they share it or have no id yet). */
function heldRowDates(entry: ParsedCamtEntry, ids: readonly number[], ledgerById: ReadonlyMap<number | undefined, Transaction>): string {
  const dates = [...new Set(ids.map(id => ledgerById.get(id)?.date).filter((date): date is string => date !== undefined))].sort();
  return dates.length === 0 || (dates.length === 1 && dates[0] === entry.date) ? entry.date : dates.join(" or ");
}

/** The direction and counterparty a held new row shows in the review list. */
export function heldRowParty(entry: ParsedCamtEntry): Pick<CamtSkippedRow, "direction" | "counterparty"> {
  return { direction: entry.direction, ...(entry.counterparty_name ? { counterparty: entry.counterparty_name } : {}) };
}

/**
 * A skipped row left unimported because an existing journal may already book
 * it (or books it wrongly). The single definition every CAMT summary counts by.
 */
export function isCamtJournalReviewRow(row: CamtSkippedRow): boolean {
  return row.review_code !== undefined;
}

interface CamtProjectionInput {
  readonly loaded: CamtParseResult;
  readonly accountsDimensionsId: number;
  readonly dateFrom: string | undefined;
  readonly dateTo: string | undefined;
  /** Non-void ledger transactions, already fetched by the operation layer. */
  readonly ledgerTransactions: Transaction[];
  /** Journals that may already book a statement entry. Required: an
   * unavailable snapshot refuses the import upstream, never reads as empty. */
  readonly journalCoverage: CamtJournalSnapshot;
  /** Injected client resolver; the api + cache live in the operation layer. */
  readonly resolveClient: (entry: ParsedCamtEntry, cache: ClientResolutionCache) => Promise<ClientResolution>;
  /** Injected progress reporter; the transport lives in the operation layer. */
  readonly reportProgress: (index: number, total: number) => Promise<void>;
  /** This connection's stored journal-review acknowledgements (#10b), read by the operation layer. */
  readonly reviewAcknowledgements?: readonly CamtReviewAcknowledgementRecord[];
  /** #11: leave out own-account transfer legs of this direction (default "none"). */
  readonly skipInterAccountLegs?: CamtSkipInterAccountLegs;
  /**
   * B3b: occurrences of a movement identity in the OTHER statements an inbox
   * scan retained for this connection. Absent when no scan in this process
   * retained this statement: then no acknowledgement applies (fail closed).
   */
  readonly otherStatementOccurrences?: (movementIdentity: string) => number;
  /** SHA-256 of the statement file; bound into each acknowledgement candidate. */
  readonly statementDigest?: string;
  /** §3.10: days of this connection and dimension with a write of unknown outcome. */
  readonly pendingDays?: ReadonlySet<string>;
  /** Owner acknowledgements for this run (acknowledged_transfer_legs); bound into the plan. */
  readonly transferLegAcknowledgements?: readonly CamtTransferLegAcknowledgement[];
}

export const CAMT_INTER_ACCOUNT_OTHER_SIDE_KEPT = "inter_account_other_side_kept";
export const CAMT_JOURNAL_TRANSFER_LEG_REVIEW = "camt_journal_transfer_leg_review";
/** A transfer-leg hold the owner acknowledged in this run (acknowledged_transfer_legs). */
export const CAMT_TRANSFER_LEG_ACKNOWLEDGED = "camt_transfer_leg_acknowledged";

const TRANSFER_LEG_ACK_REFUSAL_TEXT: Record<CamtTransferLegAckRefusal, string> = {
  transfer_leg_ack_journal_mismatch: "it names another journal than the one this hold names",
  transfer_leg_ack_nonunique_movement: "this statement holds more than one entry with this movement identity",
  transfer_leg_ack_journal_already_claimed: "another entry of this statement names the same journal (one journal books one movement)",
  transfer_leg_ack_multiple_journals: "the hold names more than one journal",
  transfer_leg_ack_date_filter_neighbour: `date_from / date_to left out an entry of the same amount and direction within ${TRANSFER_LEG_ACK_FILTER_WINDOW_DAYS} days that may name the same journal; run the import without the date filter to acknowledge it`,
  transfer_leg_ack_listed_twice: "acknowledged_transfer_legs lists this movement identity with different journals",
  transfer_leg_ack_journal_acknowledged_twice: "acknowledged_transfer_legs names this journal for more than one movement (one journal books one movement)",
  transfer_leg_ack_not_held: "no entry of this statement is held for that movement identity and journal",
};

/** Refusals that hold whatever is passed: the hold itself cannot be acknowledged in this run. */
const STRUCTURAL_TRANSFER_LEG_ACK_REFUSALS: ReadonlySet<CamtTransferLegAckRefusal> = new Set([
  "transfer_leg_ack_nonunique_movement", "transfer_leg_ack_journal_already_claimed",
  "transfer_leg_ack_multiple_journals", "transfer_leg_ack_date_filter_neighbour",
]);

/**
 * acknowledged_transfer_legs: skip a `camt_journal_transfer_leg_review` hold
 * the owner confirmed is the transfer its one named journal already books.
 * Applies only when the acknowledgement names exactly that journal for exactly
 * that entry, the movement occurs once in the statement, no other entry or
 * acknowledgement names the journal, and no entry the date filter left out
 * could name it (same amount and direction within
 * TRANSFER_LEG_ACK_FILTER_WINDOW_DAYS: fail closed instead of classifying
 * rows outside the run); otherwise the entry stays held and says why. Every
 * transfer-leg hold says what to pass, or that it cannot be acknowledged.
 * Returns the acknowledgements that matched no hold.
 */
export function applyTransferLegAcknowledgements(
  skipped: CamtSkippedRow[],
  entries: readonly ParsedCamtEntry[],
  excludedEntries: readonly ParsedCamtEntry[],
  acknowledgements: readonly CamtTransferLegAcknowledgement[],
  otherClaims: ReadonlySet<number> = new Set(),
): Array<CamtTransferLegAcknowledgement & { refused: CamtTransferLegAckRefusal }> {
  const occurrences = new Map<string, number>();
  const entryByIdentity = new Map<string, ParsedCamtEntry>();
  for (const entry of entries) {
    const identity = camtMovementIdentity(entry);
    occurrences.set(identity, (occurrences.get(identity) ?? 0) + 1);
    entryByIdentity.set(identity, entry);
  }
  const journalRows = new Map<number, number>();
  for (const row of skipped) {
    for (const id of new Set(row.journal_ids ?? [])) journalRows.set(id, (journalRows.get(id) ?? 0) + 1);
  }
  // Identical pairs listed twice count once.
  const distinct = [...new Map(acknowledgements.map(ack => [`${ack.movement_identity}|${ack.journal_id}`, ack])).values()];
  const ackJournalIdentities = new Map<number, Set<string>>();
  for (const ack of distinct) {
    const identities = ackJournalIdentities.get(ack.journal_id) ?? new Set<string>();
    identities.add(ack.movement_identity);
    ackJournalIdentities.set(ack.journal_id, identities);
  }
  const filterNeighbour = (identity: string): boolean => {
    const entry = entryByIdentity.get(identity);
    if (!entry) return true;
    return excludedEntries.some(other => other.direction === entry.direction && centsKey(other.amount) === centsKey(entry.amount) &&
      Math.abs(toUtcDay(other.date) - toUtcDay(entry.date)) <= TRANSFER_LEG_ACK_FILTER_WINDOW_DAYS * 86_400_000);
  };
  const used = new Set<CamtTransferLegAcknowledgement>();
  skipped.forEach((row, index) => {
    if (row.review_code !== CAMT_JOURNAL_TRANSFER_LEG_REVIEW || row.movement_identity === undefined) return;
    const identity = row.movement_identity;
    const acks = distinct.filter(ack => ack.movement_identity === identity);
    for (const ack of acknowledgements) if (ack.movement_identity === identity) used.add(ack);
    const journalIds = [...new Set(row.journal_ids ?? [])];
    const journalId = journalIds.length === 1 ? journalIds[0]! : undefined;
    let refused: CamtTransferLegAckRefusal | undefined;
    if (journalId === undefined) refused = "transfer_leg_ack_multiple_journals";
    else if (occurrences.get(identity) !== 1) refused = "transfer_leg_ack_nonunique_movement";
    else if ((journalRows.get(journalId) ?? 0) > 1) refused = "transfer_leg_ack_journal_already_claimed";
    else if (filterNeighbour(identity)) refused = "transfer_leg_ack_date_filter_neighbour";
    else if (otherClaims.has(journalId)) refused = "transfer_leg_ack_journal_already_claimed";
    else if (acks.length > 1) refused = "transfer_leg_ack_listed_twice";
    else if (acks.length === 1 && acks[0]!.journal_id !== journalId) refused = "transfer_leg_ack_journal_mismatch";
    else if (acks.length === 1 && (ackJournalIdentities.get(journalId)?.size ?? 0) > 1) refused = "transfer_leg_ack_journal_acknowledged_twice";
    if (journalId !== undefined && acks.length === 1 && refused === undefined) {
      skipped[index] = {
        date: row.date,
        amount: row.amount,
        bank_reference: row.bank_reference,
        duplicate_transaction_ids: [],
        journal_ids: [journalId],
        reason: `Acknowledged by the owner: journal ${journalId} already books this transfer (acknowledged_transfer_legs); not created`,
        skip_code: CAMT_TRANSFER_LEG_ACKNOWLEDGED,
        movement_identity: identity,
      };
      return;
    }
    if (journalId !== undefined) row.transfer_leg_acknowledgement = { movement_identity: identity, journal_id: journalId, ...(refused !== undefined ? { refused } : {}) };
    const exit = refused !== undefined && STRUCTURAL_TRANSFER_LEG_ACK_REFUSALS.has(refused)
      ? ` It cannot be acknowledged as it stands (${refused}): ${TRANSFER_LEG_ACK_REFUSAL_TEXT[refused]}. Compare the entries with the bank statement and the journal.`
      : ` If the owner confirms journal ${journalId} is this transfer (its other leg already booked it, e.g. paired by reconcile), ` +
        `run the dry run again with acknowledged_transfer_legs: [{ "movement_identity": "${identity}", "journal_id": ${journalId} }]; ` +
        "the entry is then skipped, not created." +
        (refused !== undefined ? ` The acknowledgement given was not applied (${refused}): ${TRANSFER_LEG_ACK_REFUSAL_TEXT[refused]}.` : "");
    row.review_note = `${row.review_note ?? row.reason}${exit}`;
  });
  return acknowledgements
    .filter(ack => !used.has(ack))
    .map(ack => ({ movement_identity: ack.movement_identity, journal_id: ack.journal_id, refused: "transfer_leg_ack_not_held" as const }));
}

/** The one other own bank dimension the counterparty IBAN belongs to, if exactly one. */
function interAccountTransferTag(
  entry: ParsedCamtEntry,
  ownIbanToDimension: ReadonlyMap<string, ReadonlySet<number>>,
  dimensionId: number,
): CamtInterAccountTransferTag | undefined {
  const iban = normalizeIban(entry.counterparty_iban);
  const others = [...(iban ? ownIbanToDimension.get(iban) ?? [] : [])].filter(dimension => dimension !== dimensionId);
  return others.length === 1 ? { counterparty_dimension_id: others[0]! } : undefined;
}

/**
 * #10(b): give each acknowledgeable journal review its acknowledgement
 * candidate, and quiet the ones whose full key a stored acknowledgement
 * matches. The statement must have been retained by an inbox scan in this
 * process and a movement must occur once in it and the other retained
 * statements of the inbox (B3b), the review must name
 * exactly one journal that moves exactly the row's signed EUR cents, and no
 * other row (or another movement's acknowledgement) may name that journal;
 * otherwise the candidate is refused and any stored acknowledgement ignored.
 */
function applyReviewAcknowledgements(
  skipped: CamtSkippedRow[],
  pending: ReadonlyMap<CamtSkippedRow, { entry: ParsedCamtEntry; booksExactly: boolean }>,
  entries: readonly ParsedCamtEntry[],
  otherClaims: ReadonlySet<number>,
  accountsDimensionsId: number,
  records: readonly CamtReviewAcknowledgementRecord[],
  otherStatementOccurrences: ((movementIdentity: string) => number) | undefined,
  statementDigest: string | undefined,
): void {
  const occurrences = new Map<string, number>();
  for (const entry of entries) {
    const identity = camtMovementIdentity(entry);
    occurrences.set(identity, (occurrences.get(identity) ?? 0) + 1);
  }
  const journalRows = new Map<number, number>();
  for (const row of skipped) {
    for (const id of new Set(row.journal_ids ?? [])) journalRows.set(id, (journalRows.get(id) ?? 0) + 1);
  }
  const stored = new Set(records.map(camtReviewAcknowledgementKey));
  skipped.forEach((row, index) => {
    const source = pending.get(row);
    if (!source || !isAcknowledgeableCamtReviewCode(row.review_code) || row.movement_identity === undefined) return;
    const journalIds = [...row.journal_ids ?? []].sort((left, right) => left - right);
    const key = { accounts_dimensions_id: accountsDimensionsId, movement_identity: row.movement_identity, review_code: row.review_code, journal_ids: journalIds };
    let refused: CamtAckRefusalCode | undefined;
    if (journalIds.length !== 1) refused = "camt_ack_multiple_candidates";
    else if (occurrences.get(row.movement_identity) !== 1 || (otherStatementOccurrences?.(row.movement_identity) ?? 0) > 0) refused = "camt_ack_nonunique_movement";
    else if (!source.booksExactly) refused = "camt_ack_journal_mismatch";
    else if ((journalRows.get(journalIds[0]!) ?? 0) > 1 || otherClaims.has(journalIds[0]!) ||
      findClaimingAcknowledgement(records, key)) refused = "camt_ack_journal_already_claimed";
    else if (otherStatementOccurrences === undefined) refused = "camt_ack_needs_inbox_scan";
    // §3.8: an LHV MCP entry never takes an acknowledgement (no inbox scan covers it).
    if (source.entry.source === "lhv") refused = "camt_ack_needs_inbox_scan";
    if (refused === undefined && stored.has(camtReviewAcknowledgementKey(key))) {
      skipped[index] = {
        date: row.date,
        amount: row.amount,
        bank_reference: row.bank_reference,
        duplicate_transaction_ids: [],
        journal_ids: journalIds,
        reason: `Checked earlier: journal ${journalIds[0]} books this movement (acknowledged ${row.review_code})`,
        skip_code: CAMT_REVIEW_ACKNOWLEDGED,
        movement_identity: row.movement_identity,
        acknowledged_review: { review_code: row.review_code, journal_ids: journalIds },
      };
      return;
    }
    if (refused === "camt_ack_needs_inbox_scan" && stored.has(camtReviewAcknowledgementKey(key))) {
      row.reason = `${row.reason} — checked earlier, but that check applies only after an inbox scan has compared this statement with the other statements; run an inbox scan first`;
    }
    row.acknowledgement = {
      ...key,
      date: source.entry.date,
      amount: source.entry.amount,
      direction: source.entry.direction,
      ...(statementDigest !== undefined ? { statement_digest: statementDigest } : {}),
      ...(refused !== undefined ? { refused } : {}),
    };
  });
}

/**
 * `provisional_row_ids` after the projection: the listed rows it creates, and
 * every other listed id with the reason it is not created (the adapter's
 * refusals, else the reason the row was skipped).
 */
function settleProvisionalOptIn(
  optIn: CamtProvisionalRowOptIn,
  descriptors: readonly CamtCreateDescriptor[],
  skipped: readonly CamtSkippedRow[],
): CamtProvisionalRowOptIn {
  const created = descriptors.filter(descriptor => descriptor.entry.provisional_opt_in === true).map(descriptor => descriptor.entry.bank_reference!);
  const held = [...optIn.held];
  for (const reference of optIn.requested) {
    if (created.includes(reference) || held.some(row => row.bank_reference === reference)) continue;
    const row = skipped.find(other => other.bank_reference === reference);
    held.push({
      bank_reference: reference,
      reason: `${reference} was listed in provisional_row_ids but was not created: ${row?.reason ?? "it is outside date_from/date_to."}`,
    });
  }
  return { requested: optIn.requested, created, held };
}

/**
 * Item 6 (live 2026-12-19): a held entry that names a booked row dated before
 * the statement's first day. The hold stays (no statement row can account for
 * that row); a statement starting the settlement window earlier puts the row
 * inside the period and its opening balance, which resolved it live.
 */
function earlierStartNote(ids: readonly number[], ledgerById: ReadonlyMap<number | undefined, Transaction>, statementFrom: string | undefined): string {
  if (statementFrom === undefined) return "";
  const earlier = ids.filter(id => {
    const date = ledgerById.get(id)?.date;
    return date !== undefined && date < statementFrom;
  });
  if (earlier.length === 0) return "";
  const start = addUtcDays(statementFrom, -CROSS_SOURCE_SETTLEMENT_WINDOW_DAYS);
  return ` Transaction ${earlier.join(", ")} is dated before this statement starts (${statementFrom}). Next step: start the statement period at least ` +
    `${CROSS_SOURCE_SETTLEMENT_WINDOW_DAYS} days earlier (from ${start} or before) so that row is inside the period, and preview again.`;
}

export async function computeCamtImportProjection(input: CamtProjectionInput): Promise<CamtImportProjection> {
  const { loaded, accountsDimensionsId, dateFrom, dateTo, ledgerTransactions, resolveClient, reportProgress } = input;
  // §3: the exact match and (executor) the balance gate apply only when the
  // statement is an LHV MCP statement or the books hold LHV MCP rows near its dates.
  const crossSourceMode = isCrossSourceSituation(loaded.entries, ledgerTransactions, accountsDimensionsId, loaded.statement_metadata.period);
  const enriched = enrichWithDuplicates(loaded, ledgerTransactions, accountsDimensionsId);
  const crossSource = applyCrossSourceMatches(enriched, ledgerTransactions, accountsDimensionsId, crossSourceMode);
  const parsed = crossSource.parsed;
  const coverageFor = (entries: readonly ParsedCamtEntry[]) => buildCamtJournalCoverageContext({
    snapshot: input.journalCoverage,
    dimensionId: accountsDimensionsId,
    entries,
    ledgerTransactions,
  });
  const journalCoverage = coverageFor(parsed.entries);
  // What a CAMT-only import of this statement sees: a cross-source exact match
  // takes its registration journal out of the scan, and with it the rival that
  // would have kept an equal entry under review.
  let camtOnlyCoverage: CamtJournalCoverageContext | undefined;
  const camtOnly = () => camtOnlyCoverage ??= crossSource.proofs.size === 0 ? journalCoverage : coverageFor(enriched.entries);
  const originalCoverage = new Map<ParsedCamtEntry, CamtJournalCoverage>();
  const camtCoverage = (entry: ParsedCamtEntry) => {
    const prior = originalCoverage.get(entry);
    if (prior) return prior;
    const coverage = classifyCamtJournalCoverage(entry, camtOnly());
    originalCoverage.set(entry, coverage);
    return coverage;
  };
  const nearLhvByDay = new Map<string, boolean>();
  const existingTransactions = ledgerTransactions;
  // The statement days known to be complete: none when a day is provisional or incomplete.
  const metadata = loaded.statement_metadata;
  const completeDays = loaded.partial_page || metadata.provisional_day !== undefined || metadata.incomplete_day !== undefined
    ? {} : { from: metadata.period?.from?.slice(0, 10), to: metadata.period?.to?.slice(0, 10) };
  const filteredEntries: ParsedCamtEntry[] = [];
  const excludedEntries: ParsedCamtEntry[] = [];
  for (const entry of parsed.entries) {
    if ((dateFrom && entry.date < dateFrom) || (dateTo && entry.date > dateTo)) excludedEntries.push(entry);
    else filteredEntries.push(entry);
  }
  const repeatedBankReferences = findRepeatedBankReferences(parsed.entries);
  const seenBatchDuplicateKeys = new Set(
    filteredEntries.filter(entry => entry.duplicate).map(entry => buildBatchDuplicateKey(entry)),
  );
  const refLessOccurrences = new Map<string, number>();
  const clientCache: ClientResolutionCache = { byName: new Map() };
  const possibleDuplicateLookup = buildPossibleDuplicateLookup(existingTransactions, accountsDimensionsId);
  const duplicateLookup = buildDuplicateLookup(existingTransactions, accountsDimensionsId);
  const partialLegacyEntries = findPartialLegacyEntries(parsed.entries, duplicateLookup, accountsDimensionsId, possibleDuplicateLookup);
  const ledgerById = new Map(existingTransactions.map(row => [row.id, row]));
  const lossyIdentityConflicts = findLossyIdentityConflicts(parsed.entries, duplicateLookup, accountsDimensionsId);
  // Computed once per import: may a counterparty IBAN be left out of the marker?
  const ibanOmissionEvidence = camtIbanOmissionEvidence(input.journalCoverage.bankAccounts, parsed.statement_metadata.iban);
  const descriptors: CamtCreateDescriptor[] = [];
  const skipped: CamtSkippedRow[] = [];
  const acknowledgeable = new Map<CamtSkippedRow, { entry: ParsedCamtEntry; booksExactly: boolean }>();
  const unscanned = new Set(parsed.entries.filter(entry => !entry.duplicate));
  const farAckJournals = new Map<number, ParsedCamtEntry>();
  const reportCoverage = (entry: ParsedCamtEntry, coverage: Exclude<CamtJournalCoverage, { kind: "none" }>, context: CamtJournalCoverageContext) => {
    const row = journalCoverageSkip(entry, coverage);
    if (coverage.kind === "review") {
      const id = coverage.journal_ids.length === 1 ? coverage.journal_ids[0] : undefined;
      const storedReview = isAcknowledgeableCamtReviewCode(coverage.code);
      if (storedReview || coverage.code === CAMT_JOURNAL_TRANSFER_LEG_REVIEW) {
        if (id !== undefined && context !== journalCoverage) farAckJournals.set(id, entry);
        if (storedReview) acknowledgeable.set(row, { entry, booksExactly: id !== undefined && journalBooksEntryExactly(id, entry, context) });
      }
    }
    skipped.push(row);
  };

  for (let index = 0; index < filteredEntries.length; index++) {
    const entry = filteredEntries[index]!;
    await reportProgress(index, filteredEntries.length);
    const batchDuplicateKey = buildBatchDuplicateKey(entry);

    // A legacy alias proves this movement must not be re-created, but its
    // allocated amount can be wrong even if every old leg exists and the
    // entire batch balances. Drafts need this warning before confirmation.
    const mismatch = !entry.review_note && entry.legacy_identities?.some(old => old.amount !== entry.amount)
      ? entry.duplicate_transaction_ids.map(id => ledgerById.get(id)).find(row =>
        row && (row.cl_currencies_id ?? "EUR") === entry.currency && row.amount !== entry.amount &&
        entry.legacy_identities?.some(old => old.amount === row.amount))
      : undefined;
    if (mismatch) {
      const note = `Transaction ${mismatch.id} stores ${mismatch.amount.toFixed(2)} ${entry.currency} instead of ${entry.amount.toFixed(2)} ${entry.currency} on ${entry.date}. Check the whole batch against the statement and correct the existing allocation after owner approval. Do not confirm an incorrect draft or import it again.`;
      skipped.push({
        date: entry.date, amount: entry.amount, bank_reference: entry.bank_reference,
        duplicate_transaction_ids: entry.duplicate_transaction_ids,
        movement_identity: camtMovementIdentity(entry),
        reason: note, review_note: note, skip_code: CAMT_LEGACY_AMOUNT_MISMATCH,
      });
      continue;
    }
    if (partialLegacyEntries.has(entry)) {
      // With no bank reference even an identical-looking stored payment is
      // only a candidate. Expose the corroborated IDs for reconciliation.
      const candidates = entry.bank_reference ? [] : findPossibleDuplicateMatches(entry, possibleDuplicateLookup).map(row => row.id);
      skipped.push({
        date: entry.date,
        amount: entry.amount,
        bank_reference: entry.bank_reference,
        duplicate_transaction_ids: candidates.length ? candidates : entry.duplicate_transaction_ids,
        reason: CAMT_PARTIAL_LEGACY_REASON,
        movement_identity: camtMovementIdentity(entry),
        review_note: candidates.length
          ? `Possible existing payment without a bank reference (transaction IDs ${candidates.join(", ")}). Compare each row with the statement. Do not rebook a covered payment.`
          : `The ${entry.amount} ${entry.currency} ${entry.direction} row on ${entry.date} may belong to a batch a previous release imported only in part or with different amounts. Verify the whole batch against the ledger. Do not rebook a covered payment.`,
      });
      continue;
    }
    // An unverified batch never becomes a transaction. A historical split
    // requires proof of each leg, including its registration if confirmed.
    if (entry.review_note !== undefined) {
      const coverage = lossyIdentityConflicts.has(batchDuplicateKey) ? undefined :
        exactUnsplitCoverage(entry, duplicateLookup, accountsDimensionsId, ledgerById);
      if (coverage && coverage.every(({ id, amount }) =>
        checkCamtDuplicateRegistration({ ...entry, amount, duplicate_transaction_ids: [id] }, journalCoverage).kind === "covered")) {
        skipped.push({
          date: entry.date, amount: entry.amount, bank_reference: entry.bank_reference,
          duplicate_transaction_ids: coverage.map(row => row.id),
          allocation_unverified: true,
          reason: `Existing transaction(s) ${coverage.map(row => row.id).join(", ")} cover the booked total, allocation unverified. Check the statement details and direction against the ledger before confirmation. Do not rebook.`,
        });
        continue;
      }
      const note = entry.duplicate_transaction_ids.length
        ? `Transaction(s) ${entry.duplicate_transaction_ids.join(", ")} may already cover this held entry. Check the allocation and registration against the bank statement. Do not rebook an existing payment.`
        : entry.review_note;
      skipped.push({
        date: entry.date,
        amount: entry.amount,
        bank_reference: entry.bank_reference,
        duplicate_transaction_ids: entry.duplicate_transaction_ids,
        reason: note,
        review_note: note,
        skip_code: CAMT_UNSPLIT_ENTRY,
      });
      continue;
    }
    // Before the duplicate check: a lossy key shared by competing entries is
    // no evidence either way.
    if (lossyIdentityConflicts.has(batchDuplicateKey)) {
      skipped.push({
        date: entry.date,
        amount: entry.amount,
        bank_reference: entry.bank_reference,
        duplicate_transaction_ids: [],
        reason: "A stored row with a shortened description, a left-out IBAN or a left-out counterparty name cannot be told apart from another statement entry; " +
          "not created and not skipped as a duplicate. Compare the ledger with the bank statement and create the row manually only if it is missing.",
        skip_code: CAMT_LOSSY_IDENTITY_AMBIGUOUS,
      });
      continue;
    }
    if (entry.hold) {
      skipped.push({
        date: entry.date,
        amount: entry.amount,
        bank_reference: entry.bank_reference,
        duplicate_transaction_ids: [],
        reason: entry.hold.note,
        skip_code: entry.hold.code,
      });
      continue;
    }
    // An LHV row whose bank reference a stored LHV row's marker carries, while
    // that row holds another amount, currency or date (edited, or created
    // from a statement that changed; an edit can also void its signature), is
    // neither skipped nor created: review.
    const changedRows = lhvBookedRowMismatches(entry, existingTransactions, accountsDimensionsId);
    if (changedRows.length > 0) {
      const ids = changedRows.map(row => row.id!).sort((left, right) => left - right);
      skipped.push({
        date: entry.date,
        amount: entry.amount,
        bank_reference: entry.bank_reference,
        ...heldRowParty(entry),
        duplicate_transaction_ids: ids,
        movement_identity: camtMovementIdentity(entry),
        reason: `Transaction ${ids.join(", ")} carries this row's bank reference but stores ` +
          changedRows.map(row => `${row.amount.toFixed(2)} ${row.cl_currencies_id ?? "EUR"} on ${row.date}`).join(" and ") +
          `, while the statement shows ${entry.amount.toFixed(2)} ${entry.currency} on ${entry.date}. Not created and not counted as booked; ` +
          "compare the transaction with the bank statement and correct it after the owner approves.",
        skip_code: LHV_BOOKED_ROW_MISMATCH,
      });
      continue;
    }
    // One LHV row near the period puts the whole statement in cross-source
    // mode. An entry without an LHV row in its own settlement window can only
    // be booked by a row of its own source, so the native-import match and an
    // own-transfer journal prove it when a CAMT-only import would name the
    // same journal.
    const farFromLhv = () => {
      if (entry.source === "lhv") return false;
      if (!nearLhvByDay.has(entry.date)) nearLhvByDay.set(entry.date, isCrossSourceSituation([entry], ledgerTransactions, accountsDimensionsId));
      return !nearLhvByDay.get(entry.date);
    };
    const camtOnlyJournal = () => {
      const coverage = camtCoverage(entry);
      return coverage.kind === "inter_account" || coverage.kind === "identity"
        ? coverage.journal_ids[0] : findCamtNativeImportMatch(entry, coverage, camtOnly())?.journal_id;
    };
    const keyAmbiguity = crossSource.ambiguous.get(entry);
    const keyNative = keyAmbiguity?.kind === "key" && keyAmbiguity.released_twin !== true && keyAmbiguity.ids.length === 1
      ? findCamtNativeImportMatch(entry, classifyCamtJournalCoverage(entry, journalCoverage), journalCoverage) : undefined;
    const provenNative = keyNative !== undefined && keyNative.transaction_id === keyAmbiguity?.ids[0] &&
      farFromLhv() && camtOnlyJournal() === keyNative.journal_id;
    const ambiguity = provenNative ? undefined : keyAmbiguity;
    // The only booked row of this date, amount and direction is CONFIRMED and
    // its one registration journal books exactly this movement: the row is
    // booked as far as the books can tell. Without a matching reference that
    // is no exact proof, so it is neither created nor counted as booked, but
    // it is not raised for review either (only a journal-only booking is).
    const confirmed = ambiguity !== undefined ? confirmedBookingOf(entry, ambiguity, ledgerById, journalCoverage) : undefined;
    if (confirmed) {
      skipped.push({
        date: entry.date,
        amount: entry.amount,
        bank_reference: entry.bank_reference,
        duplicate_transaction_ids: [confirmed.transaction_id],
        journal_ids: [confirmed.journal_id],
        movement_identity: camtMovementIdentity(entry),
        reason: `Confirmed transaction ${confirmed.transaction_id} ${confirmed.marked ? "from the other statement source" : "(entered without a statement marker)"} has this date, amount, direction and ` +
          `counterparty or text, and its registration journal ${confirmed.journal_id} books it. ` +
          "Without a matching reference that is no exact proof: not created and not counted as booked. Compare it with the bank statement only if the closing balance differs.",
        skip_code: CROSS_SOURCE_AMBIGUOUS,
        quiet_cross_source: true,
      });
      continue;
    }
    if (ambiguity) {
      const list = ambiguity.ids.join(", ");
      skipped.push({
        date: entry.date,
        amount: entry.amount,
        bank_reference: entry.bank_reference,
        ...heldRowParty(entry),
        duplicate_transaction_ids: ambiguity.ids,
        // Named so that no acknowledgement of another row can claim this journal.
        ...(keyNative !== undefined ? { journal_ids: [keyNative.journal_id] } : {}),
        movement_identity: camtMovementIdentity(entry),
        reason: (ambiguity.kind === "possible_duplicate"
          ? `The books already hold a row of ${heldRowDates(entry, ambiguity.ids, ledgerById)} with this amount and direction (transaction ${list || "without an id yet"}) that no statement row was matched to. ` +
            "It may be this movement imported from the other statement source, so this row was not created, whatever the closing balance. " +
            "Compare it with the bank statement; if it is a separate payment, create it by hand."
          : ambiguity.kind === "after_close"
          ? `Possible booking after the closing date (candidates: ${list}). Check a statement covering both dates before importing.`
          : ambiguity.kind === "opposite_replays"
          ? `Possible duplicate of transaction ${list}. Possible duplicate credits and debits can cancel in the closing balance. Compare both sides before importing.`
          : ambiguity.kind === "split_entry"
          ? `This statement entry is split into ${entry.leg_count} legs, which never match rows of the other statement source. Not created or counted as booked; compare it with the bank statement.`
          : ambiguity.released_twin === true
            ? `Another statement row of this date, amount and text was matched to its stored row by bank reference, but the books also hold a row of ${heldRowDates(entry, ambiguity.ids, ledgerById)} ` +
              `with this amount and direction (transaction ${list}) that no statement row was matched to. It may be this movement imported from the other statement source, ` +
              "and a missing or misdated row can hide that from the closing balance, so this row was not created. " +
              "Compare the named transaction and the opening balance with the bank statement: keep the named row if it is this payment, correct a mismatch, then preview again."
          : ambiguity.kind === "split_legs"
            ? `The books hold split legs of a CAMT entry on ${entry.date} (transaction ${list}); this movement may be their total, which never matches a leg. Not created or counted as booked; compare the day with the bank statement.`
            : `No unique verified match for this statement row${list ? ` (transaction ${list})` : ""}.` +
              unflaggedReferenceNote(ambiguity.ids, ledgerById, journalCoverage) +
              " Not created or counted as booked; compare it with the bank statement.") +
          (ambiguity.kind === "split_entry" || ambiguity.kind === "split_legs" || ambiguity.kind === "after_close"
            ? "" : earlierStartNote(ambiguity.ids, ledgerById, metadata.period.from?.slice(0, 10))),
        skip_code: ambiguity.kind === "split_entry" ? CAMT_SPLIT_ENTRY_DAY
          : ambiguity.kind === "possible_duplicate" ? CROSS_SOURCE_POSSIBLE_DUPLICATE : CROSS_SOURCE_AMBIGUOUS,
      });
      continue;
    }
    if (entry.duplicate) {
      // A matched confirmed row is a plain duplicate only when its registration
      // journal books this movement; otherwise surface it, never create it.
      const registration = checkCamtDuplicateRegistration(entry, journalCoverage);
      if (registration.kind === "conflict") {
        const ids = registration.journal_ids.join(", ");
        const rows = entry.duplicate_transaction_ids.join(", ");
        skipped.push({
          date: entry.date,
          amount: entry.amount,
          bank_reference: entry.bank_reference,
          duplicate_transaction_ids: entry.duplicate_transaction_ids,
          journal_ids: registration.journal_ids,
          reason: "Existing transaction matched, but its registration journal does not book this movement; needs review",
          review_code: CAMT_DUPLICATE_JOURNAL_CONFLICT,
          movement_identity: camtMovementIdentity(entry),
          review_note: `The ${entry.amount} ${entry.currency} ${entry.direction} row on ${entry.date} is already in the ledger as ` +
            `transaction ${rows}, but ` +
            (registration.missing_transaction_ids.length > 0
              ? `transaction ${registration.missing_transaction_ids.join(", ")} has no registered journal${ids ? ` and journal ${ids} does not match` : ""}. `
              : `its registration journal ${ids} does not book ${entry.amount} ${entry.currency} ${entry.direction === "CRDT" ? "into" : "out of"} this bank account (wrong direction or amount). `) +
            "It was not created again; correct the existing transaction: invalidate it, delete it and re-import this statement entry " +
            "(re-confirming the old row can book the wrong direction again), after the owner approves.",
        });
        continue;
      }
      const proof = crossSource.proofs.get(entry);
      if (proof && farFromLhv()) {
        // An unmarked native row can match the text and reference exactly
        // even when its payee differs or another journal competes for it.
        const context = camtOnly();
        const registrations = context.registrationJournals.get(proof.transaction_id) ?? [];
        const journalId = camtOnlyJournal();
        if (journalId === undefined || registrations.length !== 1 || registrations[0]!.id !== journalId) {
          const original = camtCoverage(entry);
          if (original.kind === "review" && registrations.some(j => original.journal_ids.includes(j.id!))) {
            reportCoverage(entry, original, context);
          } else {
            skipped.push({
              date: entry.date, amount: entry.amount, bank_reference: entry.bank_reference,
              ...heldRowParty(entry), duplicate_transaction_ids: entry.duplicate_transaction_ids,
              movement_identity: camtMovementIdentity(entry), skip_code: CROSS_SOURCE_AMBIGUOUS,
              reason: `Transaction ${proof.transaction_id} matches the statement text, but the CAMT evidence does not establish its journal. Compare it with the statement before booking.`,
            });
          }
          continue;
        }
      }
      skipped.push({
        date: entry.date,
        amount: entry.amount,
        bank_reference: entry.bank_reference,
        duplicate_transaction_ids: entry.duplicate_transaction_ids,
        reason: proof === undefined
          ? "Existing transaction matched by bank reference"
          : "Existing transaction from the other statement source matched by date, amount, direction, payment reference and full text",
      });
      continue;
    }
    // A stored row whose CAMT marker contradicts itself is never duplicate
    // evidence; when it may be this entry, hold instead of creating.
    const poisonedHolds = findPoisonedMarkerHolds(entry, duplicateLookup);
    if (poisonedHolds.length > 0) {
      const ids = poisonedHolds.map(row => row.id!).sort((left, right) => left - right);
      skipped.push({
        date: entry.date,
        amount: entry.amount,
        bank_reference: entry.bank_reference,
        duplicate_transaction_ids: ids,
        reason: `Existing transaction ${ids.join(", ")} carries a contradictory CAMT marker and may be this entry; not created. ` +
          "Check it against the bank statement, correct or delete it (after owner approval), then re-run the preview.",
        skip_code: CAMT_MARKER_CONFLICT_REVIEW,
      });
      continue;
    }
    // An entry WITH a bank reference (AcctSvcrRef) repeated in the file is the
    // same bank entry listed twice. A ref-less entry has no identity beyond its
    // content, so two identical ones are two genuine payments until proven
    // otherwise: count them (cardinality) instead of collapsing them, and let
    // the ledger comparison below decide which copies are possible duplicates.
    const hasBankReference = normalizeOptionalReference(entry.bank_reference) !== undefined;
    let refLessOccurrence = 1;
    if (!hasBankReference) {
      refLessOccurrence = (refLessOccurrences.get(batchDuplicateKey) ?? 0) + 1;
      refLessOccurrences.set(batchDuplicateKey, refLessOccurrence);
    }
    if (hasBankReference && seenBatchDuplicateKeys.has(batchDuplicateKey)) {
      skipped.push({
        date: entry.date,
        amount: entry.amount,
        bank_reference: entry.bank_reference,
        duplicate_transaction_ids: [],
        reason: "Duplicate CAMT entry inside current import batch",
      });
      continue;
    }
    unscanned.delete(entry);
    const coverage = classifyCamtJournalCoverage(entry, journalCoverage);
    // A row e-arveldaja's own bank import created reads back with no bank
    // reference; its registration journal is then the only scan hit.
    const nativeMatch = findCamtNativeImportMatch(entry, coverage, journalCoverage);
    // Across sources a row found only by amount, direction and name (the
    // native-import match, an own-transfer journal) is no proof: review. An
    // own-transfer journal that can stand for no other movement is.
    const unproven = nativeMatch?.journal_id ?? (coverage.kind === "inter_account" &&
      !interAccountCoverageIsExclusive(entry, coverage.journal_ids[0]!, journalCoverage, completeDays) ? coverage.journal_ids[0] : undefined);
    if (crossSourceMode && unproven !== undefined && !(farFromLhv() && camtOnlyJournal() === unproven)) {
      skipped.push({
        date: entry.date,
        amount: entry.amount,
        bank_reference: entry.bank_reference,
        duplicate_transaction_ids: nativeMatch ? [nativeMatch.transaction_id] : [],
        journal_ids: [unproven],
        movement_identity: camtMovementIdentity(entry),
        reason: `A booked row of ${entry.date} has this amount, direction and counterparty (journal ${unproven}), but across statement sources ` +
          "that is no proof it is this movement. Not created and not skipped; compare it with the bank statement.",
        skip_code: CROSS_SOURCE_AMBIGUOUS,
      });
      continue;
    }
    if (nativeMatch) {
      skipped.push({
        date: entry.date,
        amount: entry.amount,
        bank_reference: entry.bank_reference,
        duplicate_transaction_ids: [nativeMatch.transaction_id],
        journal_ids: [nativeMatch.journal_id],
        reason: `Already imported by e-arveldaja's bank import as transaction ${nativeMatch.transaction_id} (${CAMT_NATIVE_IMPORT_MATCH})`,
        skip_code: CAMT_NATIVE_IMPORT_MATCH,
      });
      continue;
    }
    // Keep an existing hold. Otherwise a distant LHV row cannot remove a
    // CAMT review, whether the result would be a create, a skip by label or
    // a review that an earlier acknowledgement could now clear.
    if (crossSource.proofs.size > 0 && farFromLhv() && (coverage.kind !== "review" ||
        (coverage.journal_ids.length === 1 && (isAcknowledgeableCamtReviewCode(coverage.code) || coverage.code === CAMT_JOURNAL_TRANSFER_LEG_REVIEW)))) {
      const original = camtCoverage(entry);
      if (original.kind === "review") {
        reportCoverage(entry, original, camtOnly());
        continue;
      }
      if (coverage.kind === "none" && original.kind !== "none") {
        reportCoverage(entry, { kind: "review", code: "camt_journal_conflict", journal_ids: original.journal_ids }, camtOnly());
        continue;
      }
    }
    if (coverage.kind !== "none") {
      reportCoverage(entry, coverage, journalCoverage);
      continue;
    }

    // #11: the other account's statement books this own transfer; leave this leg out.
    const interAccountTransfer = interAccountTransferTag(entry, journalCoverage.ownIbanToDimension, accountsDimensionsId);
    const skipLegs = input.skipInterAccountLegs ?? "none";
    if (interAccountTransfer && skipLegs !== "none" && (entry.direction === "DBIT") === (skipLegs === "outgoing")) {
      skipped.push({
        date: entry.date,
        amount: entry.amount,
        currency: entry.currency,
        bank_reference: entry.bank_reference,
        duplicate_transaction_ids: [],
        reason: `Own-account transfer ${entry.direction === "DBIT" ? "out to" : "in from"} bank dimension ${interAccountTransfer.counterparty_dimension_id} left out: ` +
          "the other account's statement books it (skip_inter_account_legs). Import that statement too, or the transfer stays unbooked.",
        skip_code: CAMT_INTER_ACCOUNT_OTHER_SIDE_KEPT,
        inter_account_transfer: interAccountTransfer,
      });
      continue;
    }

    const rendering = renderCamtDescriptionDetailed(entry.description, entry, {
      omitCounterpartyIban: isCamtIbanOmissionEligible(ibanOmissionEvidence, entry.counterparty_iban),
    });
    if (rendering.held) {
      skipped.push({
        date: entry.date,
        amount: entry.amount,
        bank_reference: entry.bank_reference,
        duplicate_transaction_ids: [],
        reason: "The bank reference and counterparty account are too long to store with a verifiable import marker; not created. " +
          "Book this payment by hand from the bank statement.",
        skip_code: CAMT_MARKER_IDENTITY_UNFIT,
      });
      continue;
    }
    // §5: an LHV MCP row never gets a client from its name alone.
    const clientResolution: ClientResolution = entry.source === "lhv" ? {} : await resolveClient(entry, clientCache);
    if (clientResolution.match_type === "ambiguous_code") {
      const note = "The registry code does not identify one active client. Check the client records and preview again.";
      skipped.push({
        date: entry.date, amount: entry.amount, currency: entry.currency, bank_reference: entry.bank_reference,
        duplicate_transaction_ids: [], reason: note, review_note: note, skip_code: CAMT_CLIENT_CODE_AMBIGUOUS,
        registry_code: entry.counterparty_reg_code,
        candidate_client_ids: [...new Set(clientResolution.candidate_client_ids)].sort((a, b) => a - b),
      });
      continue;
    }
    const storedDescription = rendering.description;
    const ledgerMatches = findPossibleDuplicateMatches(entry, possibleDuplicateLookup);
    // Cardinality: k matching ledger rows can already account for at most the
    // first k in-file copies of a ref-less entry; copies beyond that are new.
    const possibleDuplicateMatches = refLessOccurrence <= ledgerMatches.length
      ? ledgerMatches
      : [];
    const payload: CreateTransactionPayload = {
      accounts_dimensions_id: accountsDimensionsId,
      // API type drives the cash-account leg at confirmation: incoming (CRDT) →
      // "D" (cash debited, "Laekumine"), outgoing (DBIT) → "C" ("Tasumine").
      type: entry.direction === "CRDT" ? "D" : "C",
      amount: entry.amount,
      cl_currencies_id: entry.currency || "EUR",
      date: entry.date,
      description: storedDescription,
      bank_account_name: entry.counterparty_name,
      bank_account_no: entry.counterparty_iban,
      clients_id: clientResolution.clients_id,
      // Canonicalize the reference at source so the write boundary is a no-op
      // (ref already ≤ cap → not truncated → not woven into the description),
      // keeping build-time and verify-time CAMT identities symmetric.
      ref_number: canonicalRefNumber(entry.reference_number).value,
      bank_ref_number: entry.bank_reference,
    };
    descriptors.push({
      entry, payload, storedDescription, clientResolution, possibleDuplicateMatches, batchDuplicateKey,
      ...(refLessOccurrence > 1 ? { refLessOccurrence } : {}),
      ...(rendering.truncated ? { description_truncated: rendering.truncated } : {}),
      ...(rendering.ibanOmitted ? { counterparty_iban_omitted: true as const } : {}),
      ...(interAccountTransfer ? { inter_account_transfer: interAccountTransfer } : {}),
    });
    seenBatchDuplicateKeys.add(batchDuplicateKey);
  }

  const otherClaims = new Set<number>();
  if (acknowledgeable.size > 0 || skipped.some(row => row.review_code === CAMT_JOURNAL_TRANSFER_LEG_REVIEW)) {
    // Date filters and earlier holds can leave a claimant out of the reported
    // journal rows. Acknowledgements apply to the whole statement even then.
    for (const entry of unscanned) {
      const coverage = classifyCamtJournalCoverage(entry, journalCoverage);
      if (coverage.kind !== "none") for (const id of coverage.journal_ids) otherClaims.add(id);
    }
    // For far entries a cross-source match can remove the competing
    // statement row or its registration journal from the scan.
    if (farAckJournals.size > 0) {
      for (const entry of parsed.entries) {
        if (entry.duplicate && !crossSource.proofs.has(entry)) continue;
        const original = camtCoverage(entry);
        if (original.kind === "none") continue;
        for (const id of original.journal_ids) {
          const claimant = farAckJournals.get(id);
          if (claimant && claimant !== entry) otherClaims.add(id);
        }
      }
    }
    applyReviewAcknowledgements(skipped, acknowledgeable, parsed.entries, otherClaims, accountsDimensionsId,
      input.reviewAcknowledgements ?? [], input.otherStatementOccurrences, input.statementDigest);
  }
  const unusedTransferLegAcknowledgements = applyTransferLegAcknowledgements(skipped, parsed.entries, excludedEntries, input.transferLegAcknowledgements ?? [], otherClaims);

  // §3.3/§3.10: a pending write, the provisional day or a booking-date mismatch creates nothing that day.
  const dayHolds = computeCamtDayHolds({
    parsed,
    entries: filteredEntries,
    ...(input.pendingDays !== undefined ? { pendingDays: input.pendingDays } : {}),
  });
  const createdPerDay = new Map<string, number>();
  for (const descriptor of descriptors) {
    createdPerDay.set(descriptor.entry.date, (createdPerDay.get(descriptor.entry.date) ?? 0) + 1);
  }
  const keptDescriptors = descriptors.filter(descriptor => {
    const entry = descriptor.entry;
    const hold = dayHoldFor(dayHolds.get(entry.date), entry, descriptor.possibleDuplicateMatches.length);
    if (!hold) return true;
    const listedWithDuplicates = entry.provisional_opt_in === true && hold.code === PROVISIONAL_DAY
      ? ` It was listed in provisional_row_ids, but the books hold a possible duplicate (transaction ${descriptor.possibleDuplicateMatches.map(match => match.id).join(", ")}).`
      : "";
    skipped.push({
      date: entry.date,
      amount: entry.amount,
      bank_reference: entry.bank_reference,
      ...heldRowParty(entry),
      duplicate_transaction_ids: [],
      movement_identity: camtMovementIdentity(entry),
      reason: dayHoldReason(hold.code, entry.date) + listedWithDuplicates,
      skip_code: hold.code,
      reconciliation: {
        day: entry.date,
        unmatched_statement_entries: createdPerDay.get(entry.date) ?? 0,
        unmatched_ledger_transaction_ids: hold.unmatched_ledger_transaction_ids,
      },
    });
    return false;
  });

  const optIn = parsed.statement_metadata.provisional_row_opt_in;
  return {
    parsed,
    statementMetadata: optIn === undefined
      ? parsed.statement_metadata
      : { ...parsed.statement_metadata, provisional_row_opt_in: settleProvisionalOptIn(optIn, keptDescriptors, skipped) },
    descriptors: keptDescriptors,
    skipped,
    crossSourceMode,
    repeatedBankReferences,
    totalStatementEntries: parsed.entries.length,
    eligibleEntries: filteredEntries.length,
    filteredOut: excludedEntries.length,
    ...(unusedTransferLegAcknowledgements.length > 0 ? { unusedTransferLegAcknowledgements } : {}),
  };
}
