import type { ApiContext } from "../tools/crud/shared.js";
import type { Journal, Transaction } from "../types/api.js";
import { mergeRecheckWindow } from "../camt/executor.js";
import { readsConflictOnState } from "../camt/read-state-conflict.js";

/**
 * Two reads of one run contradict each other, so neither can prove what the
 * books hold. Starts with "Stale ", like the other failed pre-write checks.
 */
export class WiseLedgerReadsDisagreeError extends Error {
  constructor(list: "transactions" | "journals") {
    super(`Stale ledger precondition (ledger_reads_disagree): two reads of the ${list} in this run do not agree on a record (its status changed, or one read did not list it). ` +
      "This step and the rest of the import were not written. Run a fresh dry run.");
    this.name = "WiseLedgerReadsDisagreeError";
  }
}

export interface WiseLedgerRecheck {
  /** Every transaction, with the statement window read again now. */
  readTransactions(): Promise<Transaction[]>;
  /** Every journal with postings, with the statement window read again now. */
  readJournals(): Promise<Journal[]>;
}

interface RecheckList<T> {
  readonly name: "transactions" | "journals";
  /** The run's whole read; undefined when the run has not read this list. */
  readonly whole: readonly T[] | undefined;
  readonly dayOf: (record: T) => string | undefined;
  readonly stateOf: (record: T) => string;
  /** Written by this run: its status may change between two reads. */
  readonly isOwn: (record: T) => boolean;
  /** An uncached read of the range, or of the whole list. */
  readonly read: (range?: { start_date: string; end_date: string }) => Promise<T[]>;
}

/**
 * The ledger reads before every write of a Wise execute. Each one is a fresh
 * read, but only of the statement dates ± CAMT_RECHECK_MARGIN_DAYS; the rest
 * comes from the run's one whole read, so checks that look for a Wise ID, a
 * label or an earlier payment on any date still see the whole ledger. Records
 * a window read finds (this run's own included) stay for the later checks.
 * Residual, as for CAMT: a write made elsewhere during the run and dated
 * outside the window is not seen.
 *
 * Some Wise checks rely on a record being gone (an acknowledged journal, the
 * created row, the unchanged ledger of a file-less import), so a record that
 * left the window is never assumed to be still there: the whole list is read
 * again. A whole read that contradicts the window read stops the run.
 */
export function createWiseLedgerRecheck(
  api: ApiContext,
  window: { start_date: string; end_date: string } | undefined,
  whole: { readonly transactions: readonly Transaction[]; readonly journals: readonly Journal[] | undefined },
  ownTransactionIds: () => ReadonlySet<number>,
): WiseLedgerRecheck {
  let disagreement: WiseLedgerReadsDisagreeError | undefined;

  const reader = <T extends { id?: number }>(list: RecheckList<T>) => {
    let base = list.whole;
    const inWindow = (record: T) => {
      const day = list.dayOf(record);
      return window !== undefined && day !== undefined && day >= window.start_date && day <= window.end_date;
    };
    const conflict = (earlier: readonly T[], fresh: readonly T[]) => readsConflictOnState(
      earlier, fresh, list.stateOf, new Set([...earlier, ...fresh].filter(list.isOwn).map(record => record.id)));
    const missing = (listed: readonly T[], read: readonly T[]) => {
      const ids = new Set(read.map(record => record.id));
      return listed.filter(record => record.id !== undefined && !ids.has(record.id));
    };
    const stop = (): never => {
      disagreement = new WiseLedgerReadsDisagreeError(list.name);
      throw disagreement;
    };
    return async (): Promise<T[]> => {
      // Once two reads disagreed, no later command of the run is written.
      if (disagreement !== undefined) throw disagreement;
      if (window === undefined || base === undefined) {
        const read = await list.read();
        base = read;
        return [...read];
      }
      const fresh = (await list.read(window)).filter(inWindow);
      if (conflict(base, fresh)) stop();
      let current = mergeRecheckWindow(base, fresh, inWindow);
      if (missing(base.filter(inWindow), fresh).length > 0) {
        const all = await list.read();
        if (conflict(current, all) || missing(fresh, all).some(record => !list.isOwn(record))) stop();
        current = all;
      }
      base = current;
      return [...current];
    };
  };

  return {
    readTransactions: reader<Transaction>({
      name: "transactions",
      whole: whole.transactions,
      dayOf: row => row.date,
      stateOf: row => `${row.status ?? ""}|${row.is_deleted === true}`,
      isOwn: row => row.id !== undefined && ownTransactionIds().has(row.id),
      read: range => {
        api.transactions.invalidateListCache();
        return api.transactions.listAll(range);
      },
    }),
    readJournals: reader<Journal>({
      name: "journals",
      whole: whole.journals,
      dayOf: journal => journal.effective_date,
      stateOf: journal => `${journal.registered === true}|${journal.is_deleted === true}`,
      isOwn: journal => journal.operation_type === "TRANSACTION" && journal.operations_id != null && ownTransactionIds().has(journal.operations_id),
      read: range => {
        api.journals.invalidateListCache();
        return api.journals.listAllWithPostings(range);
      },
    }),
  };
}
