import type { Journal } from "../types/api.js";
import type { ApiContext } from "../tools/crud-tools.js";
import { HttpError } from "../http-client.js";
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
  let budget = JOURNAL_CHECK_FETCH_BUDGET;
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
const JOURNAL_CHECK_FETCH_BUDGET = 300;
