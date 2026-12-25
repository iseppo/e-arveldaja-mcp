import { LIGHTYEAR_LEGACY_DISTRIBUTION_WINDOW_DAYS, LIGHTYEAR_SETTLEMENT_WINDOW_DAYS } from "../ledger-evidence/windows.js";
import type { Account, AccountDimension, Journal } from "../types/api.js";
import { isBookableDistribution, type LightyearDistribution } from "./distribution-extraction.js";
import { validatePostingDimensions } from "../account-validation.js";
import type { ApiContext } from "../tools/crud-tools.js";
import { HttpError } from "../http-client.js";
import { scanDuplicatePostingsInJournals } from "../bank-posting-duplicate-guard.js";
import { canonicalPoolPostings, isEurJournal, journalBrokerNetCents } from "./journal-evidence.js";
import type { LyPosting } from "./projection-types.js";
import { isDeepStrictEqual } from "node:util";

export interface LightyearRefLookup {
  reference: string;
  date: string;
}

// Scans a pre-loaded journal snapshot (from the BookingGuard) rather than
// issuing its own listAll — this keeps the legacy raw-ref date-cross-check
// (which the guard's LY:-prefix Lane A does not model) while sharing the single
// per-run snapshot. The guard handles the canonical LY: prefix at create time;
// this function additionally catches legacy journals booked with a bare ref.
export function findExistingJournalsByRef(
  allJournals: readonly Journal[],
  lookups: LightyearRefLookup[],
): Set<string> {
  return new Set(matchJournalsByRef(allJournals, lookups).map(match => match.reference));
}

/** Journals that claim statement references, indexed for per-row checks. */
export interface ExistingRefMatches {
  issues?: Map<string, string>;
  refs: Set<string>;
  /** reference → effective date → number of journals claiming it on that date. */
  journalCountByRefDate: Map<string, Map<string, number>>;
  /** reference → ids of the journals claiming it (ascending). */
  idsByRef: Map<string, number[]>;
  /** Ids of every claiming journal; never a legacy candidate for another row. */
  journalIds: Set<number>;
}

/** A reference reserves the row even when the earlier booking disagrees.
 * Check registered list stubs against detail. Draft stubs are inspected by
 * the separate pending-journal path, never approved as a side effect here. */
export async function checkExistingReferences(
  api: ApiContext, journals: readonly Journal[], existing: ExistingRefMatches,
  expected: Array<LightyearRefLookup & { cash: number | null; postings?: LyPosting[]; filled_postings?: LyPosting[] }>,
  accounts: { broker_account: number; broker_dimension_id?: number },
): Promise<Map<string, string>> {
  const issues = new Map<string, string>();
  if (!existing.refs.size) return issues;
  const grouped = new Map<string, typeof expected>();
  for (const row of expected) {
    const group = grouped.get(row.reference) ?? [];
    group.push(row);
    grouped.set(row.reference, group);
  }
  const byId = new Map(journals.map(j => [j.id, j]));
  const target = { broker_account: accounts.broker_account, broker_dimension_id: accounts.broker_dimension_id ?? null };
  let budget = LEGACY_DISTRIBUTION_FETCH_BUDGET;
  for (const [ref, ids] of existing.idsByRef) {
    const remaining = grouped.get(ref) ?? [];
    if (ids.length !== remaining.length) {
      issues.set(ref, "The number of claiming journals differs from the number of distinct statement rows.");
      continue;
    }
    for (const id of ids) {
      const listed = byId.get(id)!;
      let journal = listed;
      if (listed.registered === true && !listed.postings?.length && remaining.some(r => r.cash !== null)) {
        if (budget-- > 0) {
          try { journal = await api.journals.get(id); }
          catch (error) { if (!(error instanceof HttpError)) throw error; }
        }
        if (!journal?.postings?.length || journal.id !== id || journal.is_deleted || journal.registered !== true ||
            journal.document_number !== listed.document_number || journal.effective_date !== listed.effective_date) {
          issues.set(ref, `Could not verify journal ${id}. Check its date and postings.`);
          break;
        }
      }
      const date = /^\d{4}-\d{2}-\d{2}$/.test(journal.effective_date) ? journal.effective_date : "unknown";
      try {
        const cash = journal.postings?.length ? journalBrokerNetCents(journal, target) : null;
        const index = remaining.findIndex(row => {
          if (row.date !== date) return false;
          if (cash === null || row.cash === null) return true;
          if (!isEurJournal(journal) || cash !== Math.round(row.cash * 100)) return false;
          if (!row.postings) return true;
          const actual = canonicalPoolPostings(journal.postings!, journal);
          // RIK fills an account's only dimension on create (as the booking does
          // before it), so the expected postings with that dimension filled in
          // are the same booking. A dimension-less journal still matches as before.
          return isDeepStrictEqual(canonicalPoolPostings(row.postings), actual) ||
            (!!row.filled_postings && isDeepStrictEqual(canonicalPoolPostings(row.filled_postings), actual));
        });
        if (index >= 0) { remaining.splice(index, 1); continue; }
        issues.set(ref, `Journal ${id} dated ${date}` + (cash === null ? "." : ` has broker movement ${(cash / 100).toFixed(2)} EUR. Check the accounts and postings.`));
      } catch {
        issues.set(ref, `Could not verify the EUR postings of journal ${id}.`);
      }
      break;
    }
  }
  return issues;
}

export function resolveExistingRefs(
  allJournals: readonly Journal[],
  lookups: LightyearRefLookup[],
): ExistingRefMatches {
  const result: ExistingRefMatches = { refs: new Set(), journalCountByRefDate: new Map(), idsByRef: new Map(), journalIds: new Set() };
  for (const { reference, journal } of matchJournalsByRef(allJournals, lookups)) {
    result.refs.add(reference);
    if (typeof journal.id === "number") {
      if (result.journalIds.has(journal.id)) continue;
      const counts = result.journalCountByRefDate.get(reference) ?? new Map<string, number>();
      counts.set(journal.effective_date, (counts.get(journal.effective_date) ?? 0) + 1);
      result.journalCountByRefDate.set(reference, counts);
      result.journalIds.add(journal.id);
      const ids = result.idsByRef.get(reference) ?? [];
      if (!ids.includes(journal.id)) ids.push(journal.id);
      result.idsByRef.set(reference, ids.sort((a, b) => a - b));
    }
  }
  return result;
}

export function matchJournalsByRef(
  allJournals: readonly Journal[],
  lookups: LightyearRefLookup[],
): Array<{ reference: string; journal: Journal }> {
  if (lookups.length === 0) return [];

  const matches: Array<{ reference: string; journal: Journal }> = [];

  // Two document_number forms:
  // - `LY:{ref}` — our canonical prefix. Collision-free with hand-entered
  //   journals (the `LY:` namespace is ours), so a match is authoritative.
  // - Raw `{ref}` — legacy. Lightyear references use fixed prefixes (OR-, CN-,
  //   DT-, WL-, IN-, RW-) but a hand-entered journal could accidentally use
  //   the same string. Require the journal's effective_date to match the
  //   trade date before treating a raw match as a duplicate. Without the
  //   date cross-check, a pasted broker reference on an unrelated journal
  //   would silently suppress a real import.
  const prefixedTargets = new Set(lookups.map(l => `LY:${l.reference}`));
  // A reference can occur on several rows (and dates); keep every date so a
  // raw-ref journal matches whichever row it was booked for.
  const rawRefToDates = new Map<string, Set<string>>();
  for (const l of lookups) {
    const dates = rawRefToDates.get(l.reference) ?? new Set<string>();
    dates.add(l.date);
    rawRefToDates.set(l.reference, dates);
  }

  for (const journal of allJournals) {
    if (journal.is_deleted) continue;
    if (!journal.document_number) continue;
    const documentNumber = String(journal.document_number).trim();

    if (prefixedTargets.has(documentNumber)) {
      matches.push({ reference: documentNumber.substring(3), journal });
      continue;
    }

    const expectedDates = rawRefToDates.get(documentNumber);
    if (expectedDates !== undefined) {
      // Raw-ref match: require date alignment as a cross-check.
      if (journal.effective_date !== undefined && expectedDates.has(journal.effective_date)) {
        matches.push({ reference: documentNumber, journal });
      }
    }
  }

  return matches;
}

/** Max journal detail GETs per run (~30 s at the client's 10 req/s). */
export const LEGACY_DISTRIBUTION_FETCH_BUDGET = 300;
/**
 * Journal kinds that never debit a broker account with an income receipt.
 * `operation_type` values as the live journal list returns them (verified
 * against a production ledger 2026-10-13: INITIAL, SALE_INVOICE,
 * PURCHASE_INVOICE, TRANSACTION, …). An unknown value is simply checked.
 */
const NON_LEGACY_OPERATION_TYPES: ReadonlySet<string> = new Set(["SALE_INVOICE", "PURCHASE_INVOICE", "INITIAL"]);

function utcDayNumber(date: string): number {
  return Date.parse(`${date.slice(0, 10)}T00:00:00Z`) / 86_400_000;
}

/** Live journals bucketed by effective day, for the ±1-day lookups below. */
type JournalDayIndex = Map<number, Journal[]>;

export function indexJournalsByDay(allJournals: readonly Journal[]): JournalDayIndex {
  const index: JournalDayIndex = new Map();
  for (const journal of allJournals) {
    if (journal.is_deleted || typeof journal.id !== "number" || !journal.effective_date) continue;
    const day = utcDayNumber(journal.effective_date);
    if (!Number.isFinite(day)) continue;
    const bucket = index.get(day) ?? [];
    bucket.push(journal);
    index.set(day, bucket);
  }
  return index;
}

function journalsNear(index: JournalDayIndex, date: string, after = LIGHTYEAR_LEGACY_DISTRIBUTION_WINDOW_DAYS): Journal[] {
  const day = utcDayNumber(date);
  const near: Journal[] = [];
  for (let offset = -LIGHTYEAR_LEGACY_DISTRIBUTION_WINDOW_DAYS; offset <= after; offset++) {
    near.push(...(index.get(day + offset) ?? []));
  }
  return near;
}

function journalDocumentNumber(journal: Journal): string {
  return String(journal.document_number ?? "").trim();
}

/**
 * Journals numbered with a row's bare reference, dated within ±1 day (or up to
 * `after` days later) of the row but not on it (e.g. booked on the settlement day), that no exact
 * reference match claims. The exact-date raw-ref match misses them, so the
 * row would otherwise be booked again. `check` selects the rows to look at
 * (every row not already booked); needs no API reads.
 */
export function findOwnRefDateMismatches<T extends { reference: string; date: string }, K>(
  index: JournalDayIndex,
  rows: readonly T[],
  key: (row: T) => K,
  check: (row: T) => boolean,
  claimedJournalIds: ReadonlySet<number>,
  after = LIGHTYEAR_LEGACY_DISTRIBUTION_WINDOW_DAYS,
): Map<K, number[]> {
  const result = new Map<K, number[]>();
  for (const row of rows) {
    // A blank reference names no journal (it is `reference_missing`): never
    // compare it with the blank document number of an unrelated journal.
    if (row.reference.trim() === "" || !check(row)) continue;
    const ids = journalsNear(index, row.date, after)
      .filter(journal => journal.effective_date !== row.date &&
        !claimedJournalIds.has(journal.id!) &&
        journalDocumentNumber(journal) === row.reference)
      .map(journal => journal.id!);
    if (ids.length > 0) result.set(key(row), [...new Set([...(result.get(key(row)) ?? []), ...ids])].sort((a, b) => a - b));
  }
  return result;
}

export function findDistributionOwnRefMismatches(
  index: JournalDayIndex,
  distributions: readonly LightyearDistribution[],
  existing: ExistingRefMatches,
  conflictedRefs: ReadonlySet<string>,
): Map<number, number[]> {
  return findOwnRefDateMismatches(index, distributions, d => d.row_index,
    d => !existing.refs.has(d.reference) || conflictedRefs.has(d.reference), existing.journalIds, LIGHTYEAR_SETTLEMENT_WINDOW_DAYS);
}

/**
 * Dimension scope of the legacy posting match: the given broker dimension,
 * else any dimension (`null`). When posting-dimension validation itself
 * refuses a dimensionless broker posting (a shared multi-dimension account),
 * the check is skipped: any same-amount receipt would match, and every
 * booking of such a row is refused by that same validation anyway.
 */
function legacyCheckDimensionScope(
  accounts: Account[],
  accountDimensions: AccountDimension[],
  brokerAccount: number,
  brokerDimensionId: number | undefined,
): number | null | "skip" {
  if (brokerDimensionId !== undefined) return brokerDimensionId;
  const probe = [{ accounts_id: brokerAccount, type: "D" as const, amount: 1 }];
  return validatePostingDimensions(probe, accounts, accountDimensions).length > 0 ? "skip" : null;
}

/**
 * Legacy-booking candidates for bookable distributions that no `LY:{ref}` /
 * raw-ref journal claims and that have no own-reference date mismatch: live
 * journals within ±1 day (any status), not `LY:`-numbered and not numbered
 * with a statement reference, that debit the broker account (scoped by
 * `legacyCheckDimensionScope`) with the row's net EUR amount — e.g.
 * historical rows booked by hand under a generic document number such as
 * `reward`. A match is a SUSPECT, not proof, so the caller routes the row to
 * review. Postings are fetched only for the date-window shortlist, cheapest
 * rows first, within `LEGACY_DISTRIBUTION_FETCH_BUDGET`. A row whose
 * shortlist could not be fetched (budget spent or a failed read) is
 * `incomplete`: the check is advisory and never fails the run.
 */
export async function findLegacyDistributionCandidates(
  api: ApiContext,
  index: JournalDayIndex,
  distributions: readonly LightyearDistribution[],
  existing: ExistingRefMatches,
  conflictedRefs: ReadonlySet<string>,
  ownRefRows: ReadonlyMap<number, number[]>,
  accounts: Account[],
  brokerAccount: number,
  brokerDimensionId: number | undefined,
): Promise<{ candidates: Map<number, number[]>; incomplete: Set<number> }> {
  const candidates = new Map<number, number[]>();
  const incomplete = new Set<number>();
  const statementRefs = new Set(distributions.map(d => d.reference));
  const journalsById = new Map<number, Journal>();
  const rows: Array<{ distribution: LightyearDistribution; shortlist: number[] }> = [];
  for (const distribution of distributions) {
    if (!isBookableDistribution(distribution) || (distribution.net_eur ?? 0) <= 0) continue;
    if (existing.refs.has(distribution.reference) || conflictedRefs.has(distribution.reference)) continue;
    if (ownRefRows.has(distribution.row_index)) continue;
    const shortlist: number[] = [];
    for (const journal of journalsNear(index, distribution.date)) {
      if (existing.journalIds.has(journal.id!)) continue;
      // `LY:` journals and journals numbered with a statement reference
      // belong to their own row, never a legacy booking of this one.
      const documentNumber = journalDocumentNumber(journal);
      if (documentNumber.startsWith("LY:") || statementRefs.has(documentNumber)) continue;
      if (NON_LEGACY_OPERATION_TYPES.has(journal.operation_type ?? "")) continue;
      shortlist.push(journal.id!);
      journalsById.set(journal.id!, journal);
    }
    if (shortlist.length > 0) rows.push({ distribution, shortlist });
  }
  if (rows.length === 0) return { candidates, incomplete };

  let scope: number | null | "skip";
  try {
    scope = legacyCheckDimensionScope(accounts, await api.readonly.getAccountDimensions(), brokerAccount, brokerDimensionId);
  } catch (error) {
    // Advisory check: an API refusal leaves these rows unchecked, not the run
    // failed. Anything else (e.g. an interrupted connection switch) propagates.
    if (!(error instanceof HttpError)) throw error;
    for (const { distribution } of rows) incomplete.add(distribution.row_index);
    return { candidates, incomplete };
  }
  if (scope === "skip") return { candidates, incomplete };

  // Postings are fetched once per journal, in parallel batches of 5 (as
  // listAllWithPostings does), cheapest rows first so one busy date cannot
  // starve the rest of the statement.
  const fetched = new Set<number>();
  const failed = new Set<number>();
  const needsFetch = (id: number) => !fetched.has(id) && (journalsById.get(id)?.postings?.length ?? 0) === 0;
  const ordered = rows
    .map(row => ({ ...row, cost: row.shortlist.filter(needsFetch).length }))
    .sort((a, b) => a.cost - b.cost || a.distribution.row_index - b.distribution.row_index);
  let budget = LEGACY_DISTRIBUTION_FETCH_BUDGET;
  for (const { distribution, shortlist } of ordered) {
    const missing = shortlist.filter(id => needsFetch(id) && !failed.has(id));
    if (missing.length > budget) {
      incomplete.add(distribution.row_index);
      continue;
    }
    budget -= missing.length;
    for (let i = 0; i < missing.length; i += 5) {
      const batch = missing.slice(i, i + 5);
      const outcomes = await Promise.allSettled(batch.map(id => api.journals.get(id)));
      batch.forEach((id, k) => {
        const outcome = outcomes[k]!;
        if (outcome.status === "fulfilled") {
          journalsById.set(id, outcome.value);
          fetched.add(id);
        } else if (outcome.reason instanceof HttpError) {
          // A per-journal API failure (e.g. deleted meanwhile) leaves the row unchecked.
          failed.add(id);
        } else {
          throw outcome.reason;
        }
      });
    }
    if (shortlist.some(id => failed.has(id))) {
      incomplete.add(distribution.row_index);
      continue;
    }
    const { suspects, unverified_journal_ids } = scanDuplicatePostingsInJournals(
      shortlist.map(id => journalsById.get(id)!),
      { accountId: brokerAccount, dimensionId: scope, amount: distribution.net_eur!, direction: "D", date: distribution.date },
      { windowDays: LIGHTYEAR_LEGACY_DISTRIBUTION_WINDOW_DAYS, amountTolerance: 0.005, includeUnregistered: true },
    );
    if (unverified_journal_ids.length > 0) incomplete.add(distribution.row_index);
    const hits = [...new Set(suspects.filter(s => s.amount !== null).map(suspect => suspect.journal_id))].sort((a, b) => a - b);
    if (hits.length > 0) candidates.set(distribution.row_index, hits);
  }
  return { candidates, incomplete };
}
