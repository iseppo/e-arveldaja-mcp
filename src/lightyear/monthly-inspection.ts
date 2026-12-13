import { isDeepStrictEqual } from "node:util";
import type { ApiContext } from "../tools/crud-tools.js";
import { canonicalPoolPostings, checkJournalDetail, listedJournalConflicts, type JournalExpectation } from "./journal-evidence.js";
import { journalReservations, pendingJournals } from "./journal-reservations.js";
import { orderRefs, tradeHistory, type TradeClaim } from "./trade-history.js";
import type { Journal } from "../types/api.js";
import type { TradeCommand } from "./trade-projection.js";
import { poolConnectionIdentity, withUsdHistoryLock } from "./usd-pool.js";

/** Equal postings and month can represent different order sets. The title binds the statement digest. */
export function monthlyTitlesMatch(title: string, detail: Journal, listed: Journal): boolean {
  return detail.title === title && (listed.title == null || listed.title === title);
}

export async function readMonthlyJournal(api: ApiContext, command: TradeClaim & { title: string }, expected: JournalExpectation) {
  if (!expected.journal_id) return null;
  const refs = orderRefs(command);
  api.journals.invalidateListCache();
  const matches = (await api.journals.listAll()).filter(j => !j.is_deleted &&
    refs.has(String(j.document_number ?? "").trim().replace(/^LY:/i, "")));
  if (matches.length !== 1 || listedJournalConflicts(matches[0]!, expected)) return null;
  const detail = await api.journals.get(expected.journal_id);
  if (!monthlyTitlesMatch(command.title, detail, matches[0]!) || checkJournalDetail(detail, expected) !== "ok" ||
      typeof detail.registered !== "boolean" || (matches[0]!.registered != null && matches[0]!.registered !== detail.registered)) return null;
  return { id: expected.journal_id, registered: detail.registered };
}

/** Only for an inspection-only preview. Never adopt an unknown or replacement monthly journal. */
export function inspectMonthlyDuplicate(api: ApiContext, command: TradeCommand) {
  return withUsdHistoryLock(poolConnectionIdentity(api.journals.connectionFingerprint), async () => {
    try {
      const summary = command.monthly;
      if (!summary) return null;
      tradeHistory.reset();
      const saved = tradeHistory.read()?.find(row => row.reference === command.reference);
      const postings = canonicalPoolPostings(command.postings);
      if (!saved?.journal_id || !isDeepStrictEqual(saved.monthly_summary, summary) || !isDeepStrictEqual(saved.postings, postings)) return null;
      const expected: JournalExpectation = {
        journal_id: saved.journal_id, document_number: summary.document_number,
        effective_date: command.date, postings, broker: null, registration: "either",
      };
      const refs = orderRefs(command);
      const holds = pendingJournals(refs);
      if (holds.some(h => h.reference !== command.reference || h.date !== command.date ||
          h.journal_id !== saved.journal_id || !isDeepStrictEqual(h.postings, postings))) return null;
      const verified = await readMonthlyJournal(api, command, expected);
      if (!verified) return null;
      if (holds.length) journalReservations.remove([command.reference]);
      return verified;
    } catch {
      return null;
    }
  });
}
