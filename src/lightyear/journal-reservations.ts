import { isDeepStrictEqual } from "node:util";
import { createConnectionScopedBundleStore } from "../connection-scoped-bundle-store.js";
import type { ApiContext } from "../tools/crud-tools.js";
import { matchJournalsByRef, type LightyearRefLookup } from "./journal-matching.js";
import { canonicalPoolPostings, isEurJournal, poolConnectionIdentity, withUsdHistoryLock, type PoolPosting } from "./usd-pool.js";

/** Unfinished ordinary creates only. Pool events have their own durable intent.
 * The reference is connection-wide even if a revised statement routes it to USD. */
export interface JournalReservation extends LightyearRefLookup {
  postings: PoolPosting[];
  journal_id: number | null;
}

export const journalReservations = createConnectionScopedBundleStore<JournalReservation>({
  fileName: "lightyear-pending-journals.json",
  label: "Pending Lightyear journals",
  keyOf: row => row.reference,
  // The byte limit fails closed. Never evict another unresolved reservation.
  maxEntries: Number.MAX_SAFE_INTEGER,
  normalizeOwn: rows => {
    const seen = new Set<string>();
    for (const row of rows) {
      if (typeof row.reference !== "string" || !row.reference || seen.has(row.reference) ||
          typeof row.date !== "string" || !Array.isArray(row.postings) || !row.postings.length ||
          (row.journal_id !== null && (!Number.isSafeInteger(row.journal_id) || row.journal_id <= 0))) {
        throw new Error("Invalid pending Lightyear journal history.");
      }
      seen.add(row.reference);
    }
    return [...rows];
  },
});

export function pendingJournals(refs: ReadonlySet<string>): JournalReservation[] {
  journalReservations.reset();
  const rows = journalReservations.read();
  if (!rows) throw new Error("Pending Lightyear journal history unavailable.");
  return rows.filter(row => refs.has(row.reference));
}

/** Only resolve an earlier ambiguity during a fresh preview that already
 * skipped the reference. Never turn a recovered marker into a new command. */
export async function checkJournalReservations(
  api: ApiContext,
  projection: { commands: readonly { reference: string }[]; duplicates: readonly LightyearRefLookup[] },
  preview: boolean,
): Promise<JournalReservation[]> {
  const creating = new Set(projection.commands.map(c => c.reference));
  const refs = new Set([...creating, ...projection.duplicates.map(d => d.reference)]);
  if (!refs.size) return [];
  const held = pendingJournals(refs);
  if (!preview || !held.some(row => row.journal_id !== null && !creating.has(row.reference))) return held;
  return withUsdHistoryLock(poolConnectionIdentity(api.journals.connectionFingerprint), async () => {
    const current = pendingJournals(refs);
    const resolved = new Set<string>();
    try {
      api.journals.invalidateListCache();
      const journals = await api.journals.listAll();
      for (const row of current) {
        if (row.journal_id === null || creating.has(row.reference)) continue;
        const matches = matchJournalsByRef(journals, [row]);
        const listed = matches[0]?.journal;
        if (matches.length !== 1 || listed?.id !== row.journal_id || listed.document_number !== `LY:${row.reference}` ||
            !isEurJournal(listed) || (listed.effective_date && listed.effective_date.slice(0, 10) !== row.date) ||
            (listed.postings?.length && !isDeepStrictEqual(canonicalPoolPostings(listed.postings, listed), row.postings))) continue;
        const detail = await api.journals.get(row.journal_id);
        if (detail.id !== row.journal_id || detail.is_deleted || detail.document_number !== listed.document_number ||
            detail.effective_date?.slice(0, 10) !== row.date || !isEurJournal(detail) ||
            !isDeepStrictEqual(canonicalPoolPostings(detail.postings ?? [], detail), row.postings)) continue;
        resolved.add(row.reference);
      }
      if (resolved.size) journalReservations.remove([...resolved]);
    } catch {
      return current;
    }
    return current.filter(row => !resolved.has(row.reference));
  });
}
