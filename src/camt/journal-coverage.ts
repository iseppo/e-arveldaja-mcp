import { CAMT_IDENTITY_WINDOW_DAYS, CAMT_LANE_B_WINDOW_DAYS, CAMT_POSTING_SCAN_WINDOW_DAYS, CAMT_SETTLEMENT_WINDOW_DAYS } from "../ledger-evidence/windows.js";
import { scanDuplicatePostingsInJournals } from "../bank-posting-duplicate-guard.js";
import type { InterAccountQuery, InterAccountResolution } from "../booking-guard.js";
import { bankTransactionDirection, signedBankTransactionDirection } from "../bank-transaction-direction.js";
import { canonicalRefNumber } from "../ref-number.js";
import { normalizeIban } from "../resolution/bank-account-resolution.js";
import { buildBankAccountLookups } from "../tools/inter-account-utils.js";
import { toUtcDay } from "../date-utils.js";
import type { AccountDimension, BankAccount, Journal } from "../types/api.js";
import {
  bankReferenceLookupKey,
  extractCamtDescriptionMetadata,
  findRepeatedBankReferences,
  journalDocumentReferenceKeys,
  isTrustedCamtDescriptionMetadata,
  signedCamtDirection,
  normalizeOptionalReference,
  storedBankReferenceLookupKey,
} from "./duplicate-identity.js";
import type { ParsedCamtEntry, Transaction } from "./types.js";

// PURE: decides whether an existing journal already books a CAMT entry's cash
// movement on the statement's bank dimension. The journals, bank accounts and
// dimensions are injected as data; Lane B runs on a resolver the caller builds
// over the snapshot (BookingGuard.fromSnapshot).


export type CamtJournalReviewCode =
  | "camt_journal_conflict"
  | "camt_journal_posting_review"
  | "camt_journal_inconsistent_amounts"
  | "camt_journal_identity_stale"
  | "camt_journal_direction_conflict"
  /** An own-transfer journal found only beyond ±1 day (≤ 2 business days): maybe this row's other leg, maybe another transfer. */
  | "camt_journal_transfer_leg_review";

export type CamtJournalCoverage =
  | { readonly kind: "none" }
  | { readonly kind: "identity" | "inter_account"; readonly journal_ids: number[] }
  | { readonly kind: "review"; readonly code: CamtJournalReviewCode; readonly journal_ids: number[] };

export interface InterAccountResolver {
  resolveInterAccount(q: InterAccountQuery, opts?: { consume?: boolean }): InterAccountResolution;
  hasOtherLabelledInterAccount(q: InterAccountQuery): boolean;
}

export interface CamtJournalSnapshot {
  readonly journals: readonly Journal[];
  /** The statement dimension's resolved `accounts_id` (never assumed to be 1020). */
  readonly accountId: number;
  readonly bankAccounts: readonly BankAccount[];
  readonly accountDimensions: readonly AccountDimension[];
  readonly interAccountResolver: (journals: Journal[], ownDimensionIds: Set<number>) => InterAccountResolver;
}

export interface CamtJournalCoverageInput {
  readonly snapshot: CamtJournalSnapshot;
  readonly dimensionId: number;
  /** Every statement entry, already enriched with its transaction duplicates. */
  readonly entries: readonly ParsedCamtEntry[];
  readonly ledgerTransactions: readonly Transaction[];
  /** Per entry: the stored lookup key when its marker kept only the reference hash. */
  readonly entryReferenceKeys?: ReadonlyArray<string | undefined>;
}

export interface CamtJournalCoverageContext {
  readonly accountId: number;
  readonly dimensionId: number;
  readonly journals: Journal[];
  readonly journalsById: Map<number, Journal>;
  readonly sameDimensionTransactions: Map<number, Transaction>;
  readonly repeatedBankReferences: Set<string>;
  /** Journal id → distinct statement reference keys its document number matches. */
  readonly identityClaims: Map<number, Set<string>>;
  /** Transaction id → reference keys of the statement entries it matched (F3 included). */
  readonly matchedEntryKeys: Map<number, Set<string | undefined>>;
  /** Transaction id → its live registered TRANSACTION journals, for every transaction a statement entry matched. */
  readonly registrationJournals: Map<number, Journal[]>;
  readonly ownIbanToDimension: Map<string, Set<number>>;
  readonly laneB: InterAccountResolver;
  /** Statement entries per date + direction + currency + amount, over the whole file. */
  readonly entryAmountOccurrences: Map<string, number>;
  /** Snapshot-wide one-to-one Lane B assignment; no journal is consumed by row order. */
  readonly interAccountAssignments: Map<string, { candidates: number[]; journalId?: number }>;
  /** Every statement entry, whatever its status (duplicate, held, without an own IBAN). */
  readonly statementEntries: readonly ParsedCamtEntry[];
}

const REVIEW_PRIORITY: CamtJournalReviewCode[] = [
  "camt_journal_inconsistent_amounts",
  "camt_journal_identity_stale",
  "camt_journal_conflict",
  "camt_journal_transfer_leg_review",
];

const cents = (value: number) => Math.round(value * 100);

const entryAmountKey = (entry: ParsedCamtEntry) =>
  `${entry.date}|${entry.direction}|${entry.currency || "EUR"}|${cents(entry.amount)}`;

const assignmentKey = (entry: ParsedCamtEntry, referenceKey?: string) => JSON.stringify([
  entryAmountKey(entry), normalizeIban(entry.counterparty_iban), bankReferenceLookupKey(entry.bank_reference) ?? referenceKey,
]);

export function buildCamtJournalCoverageContext(input: CamtJournalCoverageInput): CamtJournalCoverageContext {
  const { snapshot, dimensionId, entries, ledgerTransactions, entryReferenceKeys } = input;
  // A same-dimension TRANSACTION journal books a statement entry the
  // transaction dedup already matched; only those are excluded. Any other
  // same-dimension transaction journal stays in the scan.
  // A journal whose document reference is not the matched entry's own is
  // kept, so the identity channel can report the contradiction.
  const matchedEntryKeys = new Map<number, Set<string | undefined>>();
  for (const entry of entries) {
    for (const id of entry.duplicate_transaction_ids) {
      const keys = matchedEntryKeys.get(id) ?? new Set<string | undefined>();
      keys.add(bankReferenceLookupKey(entry.bank_reference));
      matchedEntryKeys.set(id, keys);
    }
  }
  const journals = snapshot.journals.filter((journal) => {
    if (journal.id == null || journal.is_deleted) return false;
    const matchedKeys = journal.operation_type === "TRANSACTION" && journal.operations_id != null
      ? matchedEntryKeys.get(journal.operations_id)
      : undefined;
    if (!matchedKeys) return true;
    const documentKeys = journalDocumentReferenceKeys(journal.document_number);
    return documentKeys.length > 0 && !documentKeys.some((key) => matchedKeys.has(key));
  });
  // The matched transactions' own registration journals, kept apart from the
  // scan above so a matched duplicate can still be checked against them.
  const registrationJournals = new Map<number, Journal[]>();
  for (const journal of snapshot.journals) {
    if (journal.id == null || journal.is_deleted || journal.registered !== true) continue;
    if (journal.operation_type !== "TRANSACTION" || journal.operations_id == null) continue;
    const list = registrationJournals.get(journal.operations_id) ?? [];
    list.push(journal);
    registrationJournals.set(journal.operations_id, list);
  }
  // One hash per entry, not one per entry and journal.
  const ownReferenceKeys = entries.map((entry) => bankReferenceLookupKey(entry.bank_reference));
  const statementReferenceKeys = new Set(ownReferenceKeys.filter((key): key is string => key !== undefined));
  // One journal books one movement: a journal whose document reference
  // aliases two different statement references can cover neither.
  const identityClaims = new Map<number, Set<string>>();
  for (const journal of journals) {
    const documentKeys = journalDocumentReferenceKeys(journal.document_number);
    if (documentKeys.length === 0) continue;
    for (const [index, ownKey] of ownReferenceKeys.entries()) {
      // Distinct references have distinct keys, so a hash-only entry competes too.
      const key = ownKey ?? entryReferenceKeys?.[index];
      if (!key || !documentKeys.includes(key)) continue;
      const claims = identityClaims.get(journal.id!) ?? new Set<string>();
      claims.add(key);
      identityClaims.set(journal.id!, claims);
    }
  }
  // A journal labelled with a statement reference is judged by the identity
  // channel; Lane B would only see it as some other labelled transfer.
  const laneBJournals = journals.filter((journal) =>
    !journalDocumentReferenceKeys(journal.document_number).some((key) => statementReferenceKeys.has(key)));
  const lookups = buildBankAccountLookups([...snapshot.bankAccounts], [...snapshot.accountDimensions]);
  const entryAmountOccurrences = new Map<string, number>();
  for (const entry of entries) {
    const key = entryAmountKey(entry);
    entryAmountOccurrences.set(key, (entryAmountOccurrences.get(key) ?? 0) + 1);
  }
  const context: CamtJournalCoverageContext = {
    accountId: snapshot.accountId,
    dimensionId,
    journals,
    journalsById: new Map(journals.map((journal) => [journal.id!, journal])),
    sameDimensionTransactions: new Map(ledgerTransactions
      .filter((transaction) => transaction.accounts_dimensions_id === dimensionId && transaction.id)
      .map((transaction) => [transaction.id!, transaction])),
    repeatedBankReferences: findRepeatedBankReferences([...entries]),
    identityClaims,
    matchedEntryKeys,
    registrationJournals,
    ownIbanToDimension: lookups.ownIbanToDimension,
    laneB: snapshot.interAccountResolver(laneBJournals, lookups.ownDimensionIds),
    entryAmountOccurrences,
    interAccountAssignments: new Map(),
    statementEntries: entries,
  };
  assignInterAccountJournals(input, context, laneBJournals, lookups.ownDimensionIds);
  return context;
}

/** Prefer exact dates, then nearest dates, only when both the row and journal have one choice. */
function assignInterAccountJournals(
  input: CamtJournalCoverageInput,
  context: CamtJournalCoverageContext,
  journals: Journal[],
  ownDimensionIds: Set<number>,
): void {
  // Reuse Lane B's structural/amount rules rather than inventing another
  // inter-account predicate. The non-consuming singleton lookup exposes every
  // eligible candidate, including ties the usual nearest-first lookup hides.
  const resolvers = journals.map(journal => ({ journal, resolver: input.snapshot.interAccountResolver([journal], ownDimensionIds) }));
  const rows = input.entries.flatMap((entry, index) => {
    if (entry.duplicate || (entry.currency || "EUR") !== "EUR") return [];
    const query = interAccountQuery(entry, context);
    if (!query) return [];
    const key = assignmentKey(entry, input.entryReferenceKeys?.[index]);
    const candidates = resolvers.flatMap(({ journal, resolver }) => {
      const match = resolver.resolveInterAccount(query, { consume: false });
      return match.status === "matched" && journalBooksEntryExactly(journal.id!, entry, context) &&
        !contradictsSourceTransaction(journal, entry, bankReferenceLookupKey(entry.bank_reference) ?? input.entryReferenceKeys?.[index], context)
        ? [{ id: journal.id!, gap: Math.abs(toUtcDay(journal.effective_date) - toUtcDay(entry.date)) / 86_400_000 }]
        : [];
    });
    if (candidates.length === 0) return [];
    context.interAccountAssignments.set(key, { candidates: candidates.map(candidate => candidate.id).sort((a, b) => a - b) });
    return [{ key, candidates, assigned: false }];
  });
  const used = new Set<number>();
  const maxGap = Math.max(CAMT_LANE_B_WINDOW_DAYS, ...rows.flatMap(row => row.candidates.map(candidate => candidate.gap)));
  for (let gap = 0; gap <= maxGap; gap++) {
    const choices = rows.filter(row => !row.assigned).map(row => {
      const remaining = row.candidates.filter(candidate => !used.has(candidate.id));
      const nearest = Math.min(...remaining.map(candidate => candidate.gap));
      // Beyond ±CAMT_LANE_B_WINDOW_DAYS (the transfer-leg window) only a lone
      // remaining candidate is taken: several stay unassigned (review).
      const takes = nearest === gap && (gap <= CAMT_LANE_B_WINDOW_DAYS || remaining.length === 1);
      return { row, candidates: takes ? remaining.filter(candidate => candidate.gap === gap) : [] };
    });
    const claims = new Map<number, number>();
    for (const choice of choices) for (const candidate of choice.candidates) {
      claims.set(candidate.id, (claims.get(candidate.id) ?? 0) + 1);
    }
    for (const { row, candidates } of choices) {
      const only = candidates.length === 1 ? candidates[0] : undefined;
      if (!only || claims.get(only.id) !== 1) continue;
      row.assigned = true;
      used.add(only.id);
      context.interAccountAssignments.get(row.key)!.journalId = only.id;
    }
  }
}

function interAccountQuery(entry: ParsedCamtEntry, context: CamtJournalCoverageContext): InterAccountQuery | undefined {
  const iban = normalizeIban(entry.counterparty_iban);
  const otherDimensions = [...(iban ? context.ownIbanToDimension.get(iban) ?? [] : [])]
    .filter(dimension => dimension !== context.dimensionId);
  return otherDimensions.length === 1 ? {
    sourceDim: context.dimensionId, targetDim: otherDimensions[0]!, amount: entry.amount,
    date: entry.date, maxGapDays: CAMT_LANE_B_WINDOW_DAYS, transferLegWindow: true, reference: entry.bank_reference ?? null,
  } : undefined;
}

/** Signed EUR net (cents) the journal posts on the bank account + dimension, or undefined when inconsistent. */
function bankNetCents(journal: Journal, context: CamtJournalCoverageContext): number | undefined {
  let net = 0;
  for (const posting of journal.postings ?? []) {
    if (posting.is_deleted || posting.accounts_id !== context.accountId || posting.accounts_dimensions_id !== context.dimensionId) continue;
    const base = posting.base_amount ?? posting.amount;
    if ((posting.cl_currencies_id || journal.cl_currencies_id || "EUR") !== "EUR" || cents(base) !== cents(posting.amount)) return undefined;
    if (posting.type === "D") net += cents(base);
    else if (posting.type === "C") net -= cents(base);
    else return undefined;
  }
  return net;
}

/** The registered journal moves exactly the entry's signed EUR cents on the bank account + dimension. */
export function journalBooksEntryExactly(journalId: number, entry: ParsedCamtEntry, context: CamtJournalCoverageContext): boolean {
  const journal = context.journalsById.get(journalId);
  if (!journal || journal.registered !== true || (entry.currency || "EUR") !== "EUR") return false;
  return bankNetCents(journal, context) === (entry.direction === "CRDT" ? 1 : -1) * cents(entry.amount);
}

/**
 * The statement source of a journal's own bank row (a same-dimension
 * TRANSACTION journal whose row carries a trusted marker): "lhv" for `src=lhv`,
 * else "camt". An unverifiable LHV claim bars both sources from using its label.
 * Undefined when it cannot be told (a manual journal, an unmarked row).
 */
function journalStatementSource(journal: Journal, context: CamtJournalCoverageContext): "lhv" | "camt" | "unverified_lhv" | undefined {
  if (journal.operation_type !== "TRANSACTION" || journal.operations_id == null) return undefined;
  const source = context.sameDimensionTransactions.get(journal.operations_id);
  if (!source) return undefined;
  const metadata = extractCamtDescriptionMetadata(source.description);
  if (!isTrustedCamtDescriptionMetadata(source, metadata)) return metadata.source === "lhv" ? "unverified_lhv" : undefined;
  return metadata.source === "lhv" ? "lhv" : "camt";
}

/** A same-dimension transaction journal whose source transaction carries another bank reference (or comes from the other statement source). */
function contradictsSourceTransaction(journal: Journal, entry: ParsedCamtEntry, entryKey: string | undefined, context: CamtJournalCoverageContext): boolean {
  if (journal.operation_type !== "TRANSACTION" || journal.operations_id == null) return false;
  // Even a reference-free own transfer must not consume the other source's
  // row and release a neighbouring booking date from its settlement hold.
  const journalSource = journalStatementSource(journal, context);
  if (journalSource !== undefined && journalSource !== (entry.source === "lhv" ? "lhv" : "camt")) return true;
  if (!entryKey) return false;
  const source = context.sameDimensionTransactions.get(journal.operations_id);
  const sourceKey = source ? storedBankReferenceLookupKey(source) : undefined;
  if (sourceKey !== undefined && sourceKey !== entryKey) return true;
  // The identity a statement entry's match established (e.g. F3 for a row read
  // back without a direct reference) counts as the source's identity too.
  const matchedKeys = [...context.matchedEntryKeys.get(journal.operations_id) ?? []]
    .filter((key): key is string => key !== undefined);
  return matchedKeys.length > 0 && !matchedKeys.includes(entryKey);
}

export function classifyCamtJournalCoverage(
  entry: ParsedCamtEntry,
  context: CamtJournalCoverageContext,
  /** Stored lookup key for a row whose marker kept only the reference hash. */
  referenceKey?: string,
): CamtJournalCoverage {
  if ((entry.currency || "EUR") !== "EUR") {
    // Amounts cannot be compared in EUR, but an exact bank-reference label
    // still means the movement is already booked: hold it for review.
    const key = bankReferenceLookupKey(entry.bank_reference) ?? referenceKey;
    const ids = key === undefined ? [] : context.journals
      .filter(journal => journal.id != null && journalDocumentReferenceKeys(journal.document_number).includes(key))
      .map(journal => journal.id!)
      .sort((a, b) => a - b);
    return ids.length > 0
      ? { kind: "review", code: "camt_journal_inconsistent_amounts", journal_ids: ids }
      : { kind: "none" };
  }
  const expectedNet = (entry.direction === "CRDT" ? 1 : -1) * cents(entry.amount);
  const entryKey = bankReferenceLookupKey(entry.bank_reference) ?? referenceKey;
  const covering = new Map<number, "identity" | "inter_account">();
  const reviews = new Map<CamtJournalReviewCode, Set<number>>();
  const review = (code: CamtJournalReviewCode, journalId?: number) => {
    const ids = reviews.get(code) ?? new Set<number>();
    if (journalId !== undefined && journalId > 0) ids.add(journalId);
    reviews.set(code, ids);
  };
  const covers = (journal: Journal) => bankNetCents(journal, context) === expectedNet &&
    !contradictsSourceTransaction(journal, entry, entryKey, context);

  // a) Identity: the journal's document number carries this entry's bank reference.
  if (entryKey) {
    const reference = normalizeOptionalReference(entry.bank_reference)!;
    for (const journal of context.journals) {
      if (!journalDocumentReferenceKeys(journal.document_number).includes(entryKey)) continue;
      const id = journal.id!;
      // Labels carry no statement source (§3.2 P1 scoping): a label of the
      // other source's row is another movement; one whose source cannot be
      // told never proves an LHV entry.
      const journalSource = journalStatementSource(journal, context);
      const entrySource = entry.source === "lhv" ? "lhv" : "camt";
      if (journalSource === "unverified_lhv" || (journalSource === undefined && entrySource === "lhv")) {
        review("camt_journal_conflict", id);
        continue;
      }
      if (journalSource !== undefined && journalSource !== entrySource) continue;
      if (
        context.repeatedBankReferences.has(reference) ||
        (context.identityClaims.get(id)?.size ?? 0) > 1 ||
        journal.registered !== true
      ) review("camt_journal_conflict", id);
      else if (bankNetCents(journal, context) === undefined) review("camt_journal_inconsistent_amounts", id);
      else if (Math.abs(toUtcDay(journal.effective_date) - toUtcDay(entry.date)) > CAMT_IDENTITY_WINDOW_DAYS * 86_400_000) {
        review("camt_journal_identity_stale", id);
      } else if (!covers(journal)) review("camt_journal_conflict", id);
      else covering.set(id, "identity");
    }
  }

  // b) Lane B: an own transfer to/from exactly one other own bank dimension.
  const query = interAccountQuery(entry, context);
  const assignment = context.interAccountAssignments.get(assignmentKey(entry, referenceKey));
  if (query) {
    const resolution: InterAccountResolution = assignment
      ? assignment.journalId !== undefined
        ? { status: "matched", journal_id: assignment.journalId, matched_on: "refless", pool: "snapshot" }
        : { status: "ambiguous_refless" }
      : context.laneB.resolveInterAccount(query);
    if (resolution.status === "matched") {
      const journal = context.journalsById.get(resolution.journal_id);
      if (journal && bankNetCents(journal, context) === undefined) review("camt_journal_inconsistent_amounts", resolution.journal_id);
      else if (journal && covers(journal)) {
        // A journal dated beyond ±CAMT_LANE_B_WINDOW_DAYS (the transfer-leg window)
        // never proves the row is booked: hold it, neither create nor skip.
        if (Math.abs(toUtcDay(journal.effective_date) - toUtcDay(entry.date)) > CAMT_LANE_B_WINDOW_DAYS * 86_400_000) {
          review("camt_journal_transfer_leg_review", resolution.journal_id);
        } else covering.set(resolution.journal_id, covering.get(resolution.journal_id) ?? "inter_account");
      } else review("camt_journal_conflict", resolution.journal_id);
    } else if (resolution.status === "ambiguous_refless" || context.laneB.hasOtherLabelledInterAccount(query)) {
      review("camt_journal_conflict");
      for (const id of assignment?.candidates ?? []) review("camt_journal_conflict", id);
    }
  }

  // c) Posting scan: any other same-direction, same-amount posting on this dimension.
  const known = new Set([...covering.keys(), ...[...reviews.values()].flatMap((ids) => [...ids])]);
  const scan = scanDuplicatePostingsInJournals(context.journals, {
    accountId: context.accountId,
    dimensionId: context.dimensionId,
    amount: entry.amount,
    direction: entry.direction === "CRDT" ? "D" : "C",
    date: entry.date,
    excludeJournalIds: new Set([...known, ...(assignment?.journalId !== undefined ? assignment.candidates : [])]),
  }, { windowDays: CAMT_POSTING_SCAN_WINDOW_DAYS });
  for (const id of scan.unverified_journal_ids) review("camt_journal_inconsistent_amounts", id);
  const scanIds = [...new Set(scan.suspects.map((suspect) => suspect.journal_id))].filter(id => {
    // A bare different reference can be a manual edit. Exclude only the
    // unique registered journal of another verified, signed movement.
    const journal = context.journalsById.get(id);
    if (!entryKey || journal?.operation_type !== "TRANSACTION" || !journal.registered || journal.operations_id == null) return true;
    const source = context.sameDimensionTransactions.get(journal.operations_id);
    const key = source && storedBankReferenceLookupKey(source);
    if (!source || !key || key === entryKey || source.status !== "CONFIRMED" || signedCamtDirection(source) !== entry.direction ||
        context.registrationJournals.get(journal.operations_id)?.length !== 1 || source.date !== journal.effective_date ||
        source.amount !== entry.amount ||
        (source.cl_currencies_id ?? "EUR") !== "EUR" || bankNetCents(journal, context) !== expectedNet) return true;
    return false;
  });

  const journalIds = [...new Set([...known, ...scanIds])].sort((left, right) => left - right);
  const reviewCode = REVIEW_PRIORITY.find((code) => reviews.has(code));
  if (reviewCode) return { kind: "review", code: reviewCode, journal_ids: journalIds };
  if (covering.size > 1 || (covering.size === 1 && scanIds.length > 0)) {
    return { kind: "review", code: "camt_journal_conflict", journal_ids: journalIds };
  }
  const [only] = [...covering];
  if (only) return { kind: only[1], journal_ids: [only[0]] };
  if (scanIds.length > 0) return { kind: "review", code: "camt_journal_posting_review", journal_ids: journalIds };
  // d) An opposite-net registration journal can indicate the old type-"C"
  // direction bug, but dimension/date/EUR cents do not establish movement
  // identity or prove an incorrect booking: it can be a different valid
  // movement. Hold for review; destructive repair requires separate proof.
  const invertedIds = context.journals.filter((journal) => {
    if (journal.registered !== true || journal.operation_type !== "TRANSACTION" || journal.operations_id == null) return false;
    const transaction = context.sameDimensionTransactions.get(journal.operations_id);
    return transaction !== undefined && transaction.status === "CONFIRMED" && !transaction.is_deleted &&
      transaction.date === entry.date && cents(transaction.amount) === cents(entry.amount) &&
      bankNetCents(journal, context) === -expectedNet &&
      // A row carrying another bank reference is a different movement, not this one booked backwards.
      !contradictsSourceTransaction(journal, entry, entryKey, context);
  }).map((journal) => journal.id!).sort((left, right) => left - right);
  if (invertedIds.length > 0) return { kind: "review", code: "camt_journal_direction_conflict", journal_ids: invertedIds };
  return { kind: "none" };
}

/**
 * Across statement sources an own-transfer journal (Lane B) proves the entry
 * booked only when it cannot stand for another movement: it is a journal-only
 * booking on this dimension (not the registration journal of a bank row here,
 * which is that row's movement), the statement-wide one-to-one assignment gave
 * it to this entry as its only candidate, no other entry lists it as a
 * candidate, no other statement entry of any status (matched as a duplicate,
 * held, without an own IBAN — none of which get an assignment) has its
 * direction and amount within the settlement window of the journal's date, and
 * every day it could match lies inside the statement's complete days, so any
 * other movement it could stand for would be in this statement.
 */
export function interAccountCoverageIsExclusive(
  entry: ParsedCamtEntry,
  journalId: number,
  context: CamtJournalCoverageContext,
  completeDays: { readonly from?: string; readonly to?: string },
  referenceKey?: string,
): boolean {
  const journal = context.journalsById.get(journalId);
  if (!journal || journal.registered !== true || !completeDays.from || !completeDays.to) return false;
  if (context.entryAmountOccurrences.get(entryAmountKey(entry)) !== 1) return false;
  if (journal.operation_type === "TRANSACTION" && journal.operations_id != null &&
    context.sameDimensionTransactions.has(journal.operations_id)) return false;
  const assignment = context.interAccountAssignments.get(assignmentKey(entry, referenceKey));
  if (assignment?.journalId !== journalId || assignment.candidates.length !== 1) return false;
  const claims = [...context.interAccountAssignments.values()].filter(other => other.candidates.includes(journalId));
  if (claims.length !== 1) return false;
  const day = toUtcDay(journal.effective_date);
  if (context.statementEntries.some(other => other !== entry && other.direction === entry.direction &&
    (other.currency || "EUR") === (entry.currency || "EUR") && cents(other.amount) === cents(entry.amount) &&
    Math.abs(toUtcDay(other.date) - day) <= CAMT_SETTLEMENT_WINDOW_DAYS * 86_400_000)) return false;
  return day - CAMT_LANE_B_WINDOW_DAYS * 86_400_000 >= toUtcDay(completeDays.from) &&
    day + CAMT_LANE_B_WINDOW_DAYS * 86_400_000 <= toUtcDay(completeDays.to);
}

/**
 * A posting-scan review whose only candidate is the registration journal of a
 * row e-arveldaja's own bank import created (plain description, no bank
 * reference read back): the entry is already imported when every piece of
 * evidence holds, else undefined and the review stands. Evidence: a CONFIRMED,
 * non-deleted transaction on this dimension with the entry's date and EUR
 * cents; its one live TRANSACTION journal posts exactly the entry's signed EUR
 * net on the bank dimension; the counterparty agrees (IBAN when both sides
 * carry one, else the normalised name; neither → no proof); no stored bank
 * reference or contradicting signed marker on the row; no contradicting
 * payment reference (both sides carry one and they differ); and uniqueness
 * both ways — no other statement entry shares date + direction + amount, no
 * other ledger row on the dimension shares date + amount (a row proven to move
 * the money the other way does not count), and no entry matched
 * the transaction or claims the journal by reference.
 */
export function findCamtNativeImportMatch(
  entry: ParsedCamtEntry,
  coverage: CamtJournalCoverage,
  context: CamtJournalCoverageContext,
): { readonly transaction_id: number; readonly journal_id: number } | undefined {
  if (coverage.kind !== "review" || coverage.code !== "camt_journal_posting_review" || coverage.journal_ids.length !== 1) return undefined;
  if ((entry.currency || "EUR") !== "EUR" || context.entryAmountOccurrences.get(entryAmountKey(entry)) !== 1) return undefined;
  const journal = context.journalsById.get(coverage.journal_ids[0]!);
  if (!journal || journal.registered !== true || journal.operation_type !== "TRANSACTION" || journal.operations_id == null) return undefined;
  const transactionId = journal.operations_id;
  const transaction = context.sameDimensionTransactions.get(transactionId);
  if (!transaction || transaction.status !== "CONFIRMED" || transaction.is_deleted) return undefined;
  // A stored bank reference is another identity; the native import keeps none.
  if (storedBankReferenceLookupKey(transaction) !== undefined) return undefined;
  if (transaction.cl_currencies_id !== "EUR" || transaction.date !== entry.date || cents(transaction.amount) !== cents(entry.amount)) return undefined;
  // A signed marker that contradicts the statement direction is not this row.
  const direction = signedBankTransactionDirection(transaction);
  if (direction !== undefined && direction !== (entry.direction === "CRDT" ? "incoming" : "outgoing")) return undefined;
  const expectedNet = (entry.direction === "CRDT" ? 1 : -1) * cents(entry.amount);
  if (bankNetCents(journal, context) !== expectedNet) return undefined;
  if (context.matchedEntryKeys.has(transactionId) || context.identityClaims.has(journal.id!)) return undefined;
  const registrations = context.journals.filter((other) =>
    other.operation_type === "TRANSACTION" && other.operations_id === transactionId);
  if (registrations.length !== 1) return undefined;
  // A same-day same-amount row proven to move the money the other way (its
  // signed marker, or its one registration journal posting the opposite net)
  // is another movement, not a twin (L1: a 900 in and a 900 out on one day).
  const twins = [...context.sameDimensionTransactions.values()].filter((other) =>
    !other.is_deleted && other.date === entry.date && cents(other.amount) === cents(entry.amount) &&
    !(other.id !== transactionId && provenOppositeMovement(other, expectedNet, context)));
  if (twins.length !== 1) return undefined;
  // Two different payment references are two payments; a row without one
  // (the common native-import case) does not contradict.
  const entryPaymentRef = paymentReferenceKey(entry.reference_number);
  const transactionPaymentRef = paymentReferenceKey(transaction.ref_number);
  if (entryPaymentRef && transactionPaymentRef && entryPaymentRef !== transactionPaymentRef) return undefined;
  const entryIban = normalizeIban(entry.counterparty_iban);
  const transactionIban = normalizeIban(transaction.bank_account_no);
  if (entryIban && transactionIban) return entryIban === transactionIban ? { transaction_id: transactionId, journal_id: journal.id! } : undefined;
  const entryName = normalizeCounterpartyName(entry.counterparty_name);
  const transactionName = normalizeCounterpartyName(transaction.bank_account_name);
  if (!entryName || entryName !== transactionName) return undefined;
  return { transaction_id: transactionId, journal_id: journal.id! };
}

/**
 * The row moves `-expectedNet`: a checksum-verified CAMT marker the other
 * way, or exactly one registration journal posting that net. A marker that
 * does not verify (a Wise tag, a corrupted or legacy CAMT signature) is no
 * proof, and one that contradicts the journal keeps the row a twin.
 */
function provenOppositeMovement(transaction: Transaction, expectedNet: number, context: CamtJournalCoverageContext): boolean {
  const opposite = expectedNet > 0 ? "outgoing" : "incoming";
  const direction = bankTransactionDirection(transaction);
  if (direction !== "unknown" && isTrustedCamtDescriptionMetadata(transaction)) return direction === opposite;
  if (direction !== "unknown" && direction !== opposite) return false;
  const registrations = new Map<number, Journal>();
  for (const journal of [...context.journals, ...context.registrationJournals.get(transaction.id!) ?? []]) {
    if (journal.registered === true && journal.operation_type === "TRANSACTION" && journal.operations_id === transaction.id) {
      registrations.set(journal.id!, journal);
    }
  }
  const [only, ...rest] = [...registrations.values()];
  return only !== undefined && rest.length === 0 && bankNetCents(only, context) === -expectedNet;
}

/** The stored (cap-enforced) payment reference, whitespace- and case-insensitive. */
function paymentReferenceKey(value: string | null | undefined): string | undefined {
  return canonicalRefNumber(normalizeOptionalReference(value ?? undefined)).value?.replace(/\s+/g, "").toUpperCase() || undefined;
}

/** Case- and whitespace-insensitive only: a legal-form difference is another party. */
function normalizeCounterpartyName(value: string | null | undefined): string {
  return (value ?? "").trim().replace(/\s+/g, " ").toLowerCase();
}

/** Signed net the journal posts on the bank dimension in any currency (base amount when finite), for direction only. */
function bankDirectionNet(journal: Journal, context: CamtJournalCoverageContext): number | undefined {
  let net = 0;
  for (const posting of journal.postings ?? []) {
    if (posting.is_deleted || posting.accounts_id !== context.accountId || posting.accounts_dimensions_id !== context.dimensionId) continue;
    const value = Number.isFinite(posting.base_amount) ? posting.base_amount! : posting.amount;
    if (!Number.isFinite(value)) return undefined;
    if (posting.type === "D") net += value;
    else if (posting.type === "C") net -= value;
    else return undefined;
  }
  return net;
}

export type CamtDuplicateJournalCheck =
  | { readonly kind: "covered" }
  | { readonly kind: "conflict"; readonly journal_ids: number[]; readonly missing_transaction_ids: number[] };

/**
 * A statement entry the transaction dedup matched is only a plain duplicate
 * when every matched non-PROJECT transaction's registration journal(s) move
 * the entry's money on this dimension: same direction and, for a EUR entry,
 * the same cents. A confirmed row booked backwards (the old type-"C" bug), for
 * another amount, or with no registration journal is a conflict. A row of
 * unknown status is checked like a confirmed one (fail closed).
 */
export function checkCamtDuplicateRegistration(
  entry: ParsedCamtEntry,
  context: CamtJournalCoverageContext,
): CamtDuplicateJournalCheck {
  const sign = entry.direction === "CRDT" ? 1 : -1;
  const eur = (entry.currency || "EUR") === "EUR";
  const journalIds = new Set<number>();
  const missing: number[] = [];
  let conflict = false;
  for (const id of entry.duplicate_transaction_ids) {
    const transaction = context.sameDimensionTransactions.get(id);
    if (transaction?.status === "PROJECT") continue;
    const journals = context.registrationJournals.get(id) ?? [];
    if (journals.length === 0) {
      missing.push(id);
      continue;
    }
    let net: number | undefined = 0;
    for (const journal of journals) {
      journalIds.add(journal.id!);
      const journalNet = eur ? bankNetCents(journal, context) : bankDirectionNet(journal, context);
      net = journalNet === undefined || net === undefined ? undefined : net + journalNet;
    }
    if (net === undefined || (eur ? net !== sign * cents(entry.amount) : Math.sign(net) !== sign)) conflict = true;
  }
  if (!conflict && missing.length === 0) return { kind: "covered" };
  return {
    kind: "conflict",
    journal_ids: [...journalIds].sort((left, right) => left - right),
    missing_transaction_ids: missing,
  };
}
