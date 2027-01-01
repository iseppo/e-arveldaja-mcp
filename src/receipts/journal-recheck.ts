import { CAMT_RECHECK_MARGIN_DAYS, mergeRecheckWindow } from "../camt/executor.js";
import { readsConflictOnState } from "../camt/read-state-conflict.js";
import { addUtcDays } from "../date-utils.js";
import type { Journal } from "../types/api.js";

type JournalList = (range?: { start_date: string; end_date: string }) => Promise<Journal[]>;
interface JournalReader { listAll: JournalList; listAllWithPostings: JournalList }
type ListName = keyof JournalReader;

/** The journal lists of one receipt-batch execute: one whole read, updated with each receipt's fresh window. */
export interface RunJournalReads {
  whole: Partial<Record<ListName, readonly Journal[]>>;
  /** Two reads of this run listed one journal in different states: no later receipt of the run is created. */
  disagree?: true;
}

/** The run's whole read. A list that could not be read is left out: each receipt then reads it whole, as a retry. */
export async function readRunJournals(journals: JournalReader): Promise<RunJournalReads> {
  const reads: RunJournalReads = { whole: {} };
  for (const name of ["listAllWithPostings", "listAll"] as const) {
    try {
      reads.whole[name] = await journals[name]();
    } catch {
      // The per-receipt scan reports an unavailable list and holds the row.
    }
  }
  return reads;
}

/**
 * The same for a run of several writes that reads only this list: the first call reads it whole, each later one
 * reads the days around `dates` again. The caller invalidates the list cache first and stops when `reads.disagree`.
 */
export async function recheckRunJournals(
  journals: JournalReader, reads: RunJournalReads, dates: readonly string[], ownTransactionIds: ReadonlySet<number>,
): Promise<Journal[]> {
  const days = [...dates].sort();
  if (reads.whole.listAllWithPostings) {
    return recheckedJournals(journals, reads, days[0]!, ownTransactionIds, days.at(-1)).listAllWithPostings();
  }
  const whole = await journals.listAllWithPostings();
  reads.whole.listAllWithPostings = whole;
  return whole;
}

/**
 * P4: the journals for the duplicate scans right before a receipt's create. Within ±CAMT_RECHECK_MARGIN_DAYS of the
 * invoice date they are read again; the rest is the run's whole read. Accepted (as in the CAMT import): a journal
 * someone else enters during the run, dated outside that window, is not seen. The caller invalidates the list cache
 * first. `ownTransactionIds`: bank transactions this run confirmed, whose journals it registered itself.
 */
export function recheckedJournals(
  journals: JournalReader,
  reads: RunJournalReads,
  invoiceDate: string,
  ownTransactionIds: ReadonlySet<number>,
  lastDate = invoiceDate,
): Record<ListName, () => Promise<Journal[]>> {
  const window = { start_date: addUtcDays(invoiceDate, -CAMT_RECHECK_MARGIN_DAYS), end_date: addUtcDays(lastDate, CAMT_RECHECK_MARGIN_DAYS) };
  const inWindow = (journal: Journal) => journal.effective_date >= window.start_date && journal.effective_date <= window.end_date;
  const read = async (name: ListName): Promise<Journal[]> => {
    const whole = reads.whole[name];
    if (whole === undefined) return journals[name]();
    const fresh = await journals[name](window);
    const own = new Set(whole.filter(journal =>
      journal.operation_type === "TRANSACTION" && journal.operations_id != null && ownTransactionIds.has(journal.operations_id)).map(journal => journal.id));
    if (readsConflictOnState(whole, fresh.filter(inWindow), journal => `${journal.registered === true}|${journal.is_deleted === true}`, own)) reads.disagree = true;
    const merged = mergeRecheckWindow(whole, fresh, inWindow);
    reads.whole[name] = merged;
    return merged;
  };
  return { listAll: () => read("listAll"), listAllWithPostings: () => read("listAllWithPostings") };
}
