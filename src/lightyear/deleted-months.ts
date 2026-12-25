import { isDeepStrictEqual } from "node:util";
import { sandboxExternalText } from "../external-text-renderer.js";
import type { Journal } from "../types/api.js";
import { checkJournalDetail } from "./journal-evidence.js";
import { mixedTitle } from "./monthly-mixed.js";
import { monthlyTitle } from "./monthly-buys.js";
import { historyRefs, provenDeleted, samePortfolio, tradeHistory, type TradeHistoryRow } from "./trade-history.js";
import { poolKeyId, poolRecordsFor, usdPoolRecordKey, withUsdPoolLock, type UsdPoolEvent, type UsdPoolRecord, type UsdPoolStore } from "./usd-pool.js";

/**
 * A monthly draft that was deleted in e-arveldaja before it was confirmed. Its saved orders, closing positions and USD records go
 * together, and only when nothing that still stands was calculated from them. The month can then be booked again, and only then
 * later months.
 */
export interface MonthRun {
  lightyear_account: string | undefined;
  period: { from: string; to: string } | null;
  references: ReadonlySet<string>;
  /** The owner reconciled the positions anew, without this journal. */
  reconciled: boolean;
}

/** What leaves the USD pool, and a valuation, depend on every earlier movement. Income, sales and conversions into it do not. */
const DEPENDS: ReadonlySet<string> = new Set(["buy_relief", "conversion_out", "revaluation"]);
const summaryOf = (row: TradeHistoryRow) => row.mixed_summary ?? row.monthly_summary;
const titleOf = (row: TradeHistoryRow) => row.mixed_summary ? mixedTitle(row.mixed_summary) : monthlyTitle(row.monthly_summary!);
const eventsOf = (row: TradeHistoryRow, records: readonly UsdPoolRecord[]) => {
  const refs = new Set(historyRefs(row)), number = summaryOf(row)!.document_number;
  return records.flatMap(record => record.record === "event" && record.mixed_title !== undefined && record.document_number === number && refs.has(record.ref) ? [record] : []);
};

function read(pool: UsdPoolStore): { history: TradeHistoryRow[]; records: UsdPoolRecord[] } | undefined {
  try {
    tradeHistory.reset();
    pool.reset();
    const history = tradeHistory.read(), records = pool.read();
    return history && records ? { history, records } : undefined;
  } catch {
    return undefined;
  }
}

/** Records after these movements that were calculated from them. Records before the pool's latest opening count for nothing. */
function dependentRecords(events: readonly UsdPoolEvent[], records: readonly UsdPoolRecord[]): UsdPoolRecord[] {
  const key = events[0]?.pool_key;
  if (!key) return [];
  const opening = poolRecordsFor(records, key).opening, from = Math.min(...events.map(event => event.ts)), own = new Set(events);
  if (opening && opening.ts >= from) return [];
  return records.filter(record => poolKeyId(record.pool_key) === poolKeyId(key) && record.ts >= from && !own.has(record as UsdPoolEvent) && record.kind !== "opening" && DEPENDS.has(record.kind));
}

export async function releaseDeletedMonths(run: MonthRun, pool: UsdPoolStore, list: () => Promise<readonly Journal[]>, get: (id: number) => Promise<Journal>): Promise<{ notes: string[]; hold?: string }> {
  const notes: string[] = [];
  try {
    tradeHistory.reset();
    if (!tradeHistory.read()?.some(summaryOf)) return { notes };
  } catch {
    // The planner's own checks refuse an unreadable history.
    return { notes };
  }
  const saved = read(pool), journals = await list();
  if (!saved) return { notes };
  const listed = new Set(journals.flatMap(journal => journal.id !== undefined && !journal.is_deleted ? [journal.id] : []));
  const known = new Map<number, boolean>();
  const isGone = async (id: number) => {
    if (listed.has(id)) return false;
    if (!known.has(id)) known.set(id, await provenDeleted(id, get));
    return known.get(id)!;
  };
  const own = saved.history.filter(row => samePortfolio(summaryOf(row)?.lightyear_account ?? row.lightyear_account, run.lightyear_account)).sort((a, b) => a.date.localeCompare(b.date));
  const gone: TradeHistoryRow[] = [];
  for (const row of own) if (summaryOf(row) && row.journal_id !== null && await isGone(row.journal_id)) gone.push(row);
  const first = gone[0];
  if (!first) return { notes };
  const { month, document_number } = summaryOf(first)!, name = `The journal of ${month} (${first.journal_id}) was deleted in e-arveldaja`;
  const write = <T>(change: () => T) => {
    const key = eventsOf(first, saved.records)[0]?.pool_key;
    // Only the unchanged row may go: another run keeps its new claim.
    const guarded = async () => {
      const now = read(pool);
      if (!now || !isDeepStrictEqual(now.history.find(row => row.reference === first.reference), first)) return undefined;
      return change();
    };
    return key ? withUsdPoolLock(key, pool, guarded) : guarded();
  };

  // The same journal entered again: it takes the place of the deleted one.
  const entered = journals.filter(journal => !journal.is_deleted && journal.document_number?.trim() === document_number);
  if (entered.length === 1 && !run.reconciled) {
    const { id } = entered[0]!, detail = await get(id!).catch(() => undefined);
    if (!detail || checkJournalDetail(detail, { journal_id: id!, document_number, effective_date: first.date, title: titleOf(first), postings: first.postings, broker: null, registration: "either" }) !== "ok") {
      return { notes, hold: `${name}, and journal ${id} carries its number but is not the same entry. Compare them with the owner and delete journal ${id}, then preview ${month} again.` };
    }
    await write(() => {
      const events = eventsOf(first, saved.records);
      if (events.length) pool.upsert(events.map(event => ({ ...event, journal_id: id! })));
      tradeHistory.upsert([{ ...first, journal_id: id! }]);
    });
    return { notes: [`${name}, and journal ${id} with the same number, title and postings takes its place.`] };
  }

  // Everything that was calculated from the month goes with it, but only when none of it is in the books.
  const later = own.filter(row => row !== first && row.date > first.date && (summaryOf(row) || row.cost_basis || row.position_checkpoint));
  const records = dependentRecords(eventsOf(first, saved.records), saved.records), standing = new Set<string>();
  for (const { journal_id, reference } of later) if (journal_id === null || !await isGone(journal_id)) standing.add(journal_id === null ? sandboxExternalText("LY:" + reference) : `journal ${journal_id}`);
  for (const record of records) {
    if (record.journal_id !== null ? !await isGone(record.journal_id) : record.record === "event" && record.state === "intent") standing.add(record.journal_id === null ? sandboxExternalText("LY:" + (record as UsdPoolEvent).ref) : `journal ${record.journal_id}`);
  }
  const covers = run.period !== null && run.period.from <= `${month}-01` && run.period.to >= first.date;
  const isReplayed = covers || historyRefs(first).slice(1).every(reference => run.references.has(reference));
  if (standing.size) {
    return { notes, hold: `${name}, but later entries were calculated from it: ${[...standing].slice(0, 20).join(", ")}${standing.size > 20 ? ` and ${standing.size - 20} more` : ""}. ` +
      `Show the owner. Either enter the same journal again with the same number, title and postings, or delete those entries too, newest first, and then book ${month} again.` };
  }
  if (!isReplayed && !run.reconciled) {
    return { notes, hold: `${name}. Book ${month} again first, from a statement or reading of the whole month. Only then continue with later movements.` };
  }
  await write(() => {
    const now = read(pool)!, rows = [first, ...later], drop = new Set([...rows.flatMap(row => summaryOf(row) ? eventsOf(row, now.records) : []), ...records].map(usdPoolRecordKey));
    if (drop.size) pool.remove([...drop]);
    tradeHistory.remove(rows.map(row => row.reference));
  });
  const months = [...new Set(later.map(row => row.date.slice(0, 7)))];
  return { notes: [`${name}, so its saved orders, positions and USD records are withdrawn and ${month} can be booked again.` +
    (months.length ? ` The deleted entries of ${months.join(", ")} were calculated from it and are withdrawn too: book them again after ${month}.` : "")] };
}
