import { isDeepStrictEqual } from "node:util";
import { LockBusyError } from "../file-lock.js";
import { sandboxExternalText } from "../external-text-renderer.js";
import type { Journal } from "../types/api.js";
import { AVERAGE_COST_TITLE } from "./cost-basis.js";
import { checkJournalDetail, type PoolPosting } from "./journal-evidence.js";
import { mixedTitle } from "./monthly-mixed.js";
import { monthlyTitle } from "./monthly-buys.js";
import { entryDigest, type OwnEntryAnswer } from "./own-entries.js";
import { statementDayOf } from "./pool-order.js";
import { provenDeleted, samePortfolio, tradeHistory, type TradeHistoryRow } from "./trade-history.js";
import { poolKeyId, usdPoolRecordKey, withUsdPoolLock, type UsdPoolEvent, type UsdPoolRecord, type UsdPoolStore } from "./usd-pool.js";

/**
 * An entry of these tools that was deleted in e-arveldaja. What the records here hold of it goes too, so that its movements are
 * open again. When later entries were calculated from it, nothing is withdrawn, and the owner sees which ones they are.
 */
interface Entry {
  id: number;
  /** The day of the entry, and the second of its first USD movement. */
  date: string;
  ts?: number;
  row?: TradeHistoryRow;
  events: UsdPoolEvent[];
  /** Entries made by hand that hold these movements. */
  covered_by?: number[];
}
/** What leaves the USD pool, and a valuation, depend on every earlier movement. Income, sales and conversions into it do not. */
const DEPENDS: ReadonlySet<string> = new Set(["buy_relief", "conversion_out", "revaluation"]);
const summaryOf = (row: TradeHistoryRow | undefined) => row?.mixed_summary ?? row?.monthly_summary;
const nameOf = ({ row, events }: Entry) => summaryOf(row)?.month ?? sandboxExternalText("LY:" + (row?.reference ?? events[0]!.ref));
const numberOf = ({ row, events }: Entry) => row ? "LY:" + row.reference : events[0]!.document_number;
const titleOf = ({ row, events }: Entry) => row?.mixed_summary ? mixedTitle(row.mixed_summary) : row?.monthly_summary ? monthlyTitle(row.monthly_summary) : events[0]?.trade_title;
const postingsOf = ({ row, events }: Entry): readonly PoolPosting[] | undefined => row?.postings ?? events[0]?.postings;

function read(pool: UsdPoolStore): { history: TradeHistoryRow[]; records: UsdPoolRecord[] } | undefined {
  try {
    tradeHistory.reset();
    pool.reset();
    const history = tradeHistory.read(), records = pool.read();
    return history && records ? { history, records } : undefined;
  } catch (error) {
    if (error instanceof LockBusyError) throw error;
    // The planner's own checks refuse unreadable records.
    return undefined;
  }
}
function entriesOf({ history, records }: { history: readonly TradeHistoryRow[]; records: readonly UsdPoolRecord[] }, account: string | undefined): Entry[] {
  const entries = new Map<number, Entry>();
  for (const row of history) {
    if (row.journal_id !== null && samePortfolio(summaryOf(row)?.lightyear_account ?? row.lightyear_account, account)) entries.set(row.journal_id, { id: row.journal_id, date: row.date, row, events: [] });
  }
  for (const record of records) {
    // A valuation has its own way back (usd-pool.ts).
    if (record.record !== "event" || record.kind === "revaluation" || (account !== undefined && record.pool_key.lightyear_account !== account)) continue;
    const id = record.covered_by?.[0] ?? record.journal_id;
    if (id === null) continue;
    const entry: Entry = entries.get(id) ?? { id, date: record.effective_date ?? statementDayOf(record.ts), events: [], ...(record.covered_by ? { covered_by: record.covered_by } : {}) };
    entry.events.push(record);
    entry.ts = Math.min(entry.ts ?? record.ts, record.ts);
    entries.set(entry.id, entry);
  }
  return [...entries.values()].sort((a, b) => a.date.localeCompare(b.date) || (a.ts ?? 0) - (b.ts ?? 0) || a.id - b.id);
}

export async function releaseDeleted(account: string | undefined, since: string, pool: UsdPoolStore, list: () => Promise<readonly Journal[]>, get: (id: number) => Promise<Journal>, answered: () => readonly OwnEntryAnswer[]): Promise<{ notes: string[]; holds: string[] }> {
  const notes: string[] = [], holds: string[] = [], saved = read(pool);
  if (!saved) return { notes, holds };
  // What lies before the start line is history.
  let standing = entriesOf(saved, account).filter(entry => entry.date > since), records = saved.records;
  if (!standing.length) return { notes, holds };
  const journals = await list(), byId = new Map(journals.map(journal => [journal.id, journal])), listed = new Set(journals.flatMap(journal => journal.is_deleted ? [] : [journal.id]));
  /** Every movement is still covered by exactly the entries whose EUR were compared with it, and those are unchanged. */
  const stands = async ({ events }: Entry): Promise<boolean> => {
    const answers = answered();
    for (const { ref, covered_by } of events) {
      const about = answers.filter(answer => answer.books.some(({ key }) => key === ref));
      if (about.length !== covered_by!.length || about.some(({ journal_id }) => !covered_by!.includes(journal_id))) return false;
      for (const { journal_id, digest } of about) {
        if (!listed.has(journal_id)) return !await provenDeleted(journal_id, get);
        // An entry that cannot be read now is not proven to have changed.
        const journal = byId.get(journal_id)?.postings?.length ? byId.get(journal_id) : await get(journal_id).catch(() => undefined);
        if (journal && entryDigest(journal) !== digest) return false;
      }
    }
    return true;
  };
  // The latest first: once it is withdrawn, nothing depends on the one before it.
  for (const entry of [...standing].reverse()) {
    if (entry.covered_by ? await stands(entry) : listed.has(entry.id) || !await provenDeleted(entry.id, get)) continue;
    const name = entry.covered_by ? `The owner's answer about entry ${entry.covered_by.join(", ")} (${nameOf(entry)}) does not hold any more, because the entry or the answer changed` : `The entry of ${nameOf(entry)} (journal ${entry.id}) was deleted in e-arveldaja`;
    const change = (apply: (now: Entry) => void) => {
      const guarded = async () => {
        // Only unchanged records may go: another run keeps its new claim.
        const current = read(pool), now = current && entriesOf(current, account).find(({ id }) => id === entry.id);
        if (!now || !isDeepStrictEqual(now, entry)) return false;
        apply(now);
        return true;
      };
      return entry.events[0] ? withUsdPoolLock(entry.events[0].pool_key, pool, guarded) : guarded();
    };

    // The same entry made again takes its place.
    const again = entry.covered_by ? [] : journals.filter(journal => !journal.is_deleted && journal.document_number?.trim() === numberOf(entry));
    if (again.length) {
      const id = again[0]!.id!, detail = again.length > 1 ? undefined : await get(id).catch(() => undefined), title = titleOf(entry);
      // The title of a sale names the cost method.
      const method = entry.row?.gains_method ?? entry.events[0]?.gains_method;
      if (detail && (method === undefined || String(detail.title ?? "").includes(AVERAGE_COST_TITLE) === (method === "weighted_average")) && checkJournalDetail(detail, { journal_id: id, document_number: numberOf(entry), effective_date: entry.date, ...(title === undefined ? {} : { title }), postings: postingsOf(entry), broker: null, registration: "either" }) === "ok") {
        if (await change(({ row, events }) => {
          if (events.length) pool.upsert(events.map(event => ({ ...event, journal_id: id })));
          if (row) tradeHistory.upsert([{ ...row, journal_id: id }]);
        })) notes.push(`${name}, and journal ${id} with the same number, title and postings takes its place.`);
      } else holds.push(`${name}, and journal ${again.map(journal => journal.id).join(", ")} carries its number but is not the same entry. Compare them with the owner and delete the one that is wrong, then preview again.`);
      continue;
    }

    const later = standing.slice(standing.indexOf(entry) + 1), key = entry.events[0] && poolKeyId(entry.events[0].pool_key);
    const dependents = [
      ...(entry.row && entry.row.kind !== "Distribution" ? later.filter(({ row }) => row && (summaryOf(row) || row.cost_basis || row.position_checkpoint)).map(({ id }) => `journal ${id}`) : []),
      ...(key === undefined ? [] : records.flatMap(record => poolKeyId(record.pool_key) === key && record.ts >= entry.ts! && !entry.events.some(event => usdPoolRecordKey(event) === usdPoolRecordKey(record)) && DEPENDS.has(record.kind)
        ? [record.journal_id === null ? sandboxExternalText(record.record === "event" ? "LY:" + record.ref : `the valuation of ${record.as_of}`) : `journal ${record.journal_id}`] : [])),
    ];
    const names = [...new Set(dependents)];
    if (names.length) {
      holds.push(`${name}, but later entries were calculated from it: ${names.slice(0, 20).join(", ")}${names.length > 20 ? ` and ${names.length - 20} more` : ""}. ` +
        `Show the owner. ${entry.covered_by ? "Either restore the entry and the answer" : "Either enter the same journal again with the same number, title and postings"}, or delete those entries too and book them all again.`);
      continue;
    }
    if (await change(({ row, events }) => {
      if (events.length) pool.remove(events.map(usdPoolRecordKey));
      if (row) tradeHistory.remove([row.reference]);
    })) {
      const gone = new Set(entry.events.map(usdPoolRecordKey));
      records = records.filter(record => !gone.has(usdPoolRecordKey(record)));
      standing = standing.filter(other => other !== entry);
      notes.push(`${name}, so what these tools kept of it is withdrawn and it can be booked again.`);
    }
  }
  return { notes: notes.reverse(), holds: holds.reverse() };
}
