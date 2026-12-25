import { createConnectionScopedBundleStore } from "../connection-scoped-bundle-store.js";
import { addUtcDays } from "../date-utils.js";
import { isStrictDate } from "../strict-date.js";
import { wrapUntrustedOcr } from "../mcp-json.js";
import type { Journal } from "../types/api.js";
import { onBroker, movements, type BookScope, type RowOutcomes } from "./books.js";
import type { AccountStatementRow } from "./csv.js";
import { MONTH_NUMBER, memberHash } from "./movement-key.js";
import { entryDigest, type Movement, type OwnEntryAnswer } from "./own-entries.js";
import { SETTLES_WITHIN } from "./settlement.js";
import { historyRefs, type TradeHistoryRow } from "./trade-history.js";
import type { UsdPoolRecord } from "./usd-pool.js";

/**
 * Every movement after the start line that a reading has shown to these tools, whichever of them ran. It says only that the movement
 * exists. Whether it is booked is looked up in the live books each time, so an entry that is deleted or changed opens its movements
 * again. A later reading has to start early enough to show every movement that is still open.
 */
export interface MovementMonth {
  lightyear_account: string; broker_account: number; broker_dimension_id: number | null;
  month: string;
  /** Up to this day everything that can still appear has been read. */
  through: string;
  /** The day of each movement by its key, and the broker's own reference when a file showed it. */
  rows: Record<string, string>;
}
type Scope = BookScope & { lightyear_account: string; broker_account: number };
/** A movement can take up to two weeks to settle. What is later than that is an accepted limit. */
const SETTLES_AT_LATEST = 14;
const isOf = (record: MovementMonth, scope: Scope) => record.lightyear_account === scope.lightyear_account && record.broker_account === scope.broker_account && record.broker_dimension_id === (scope.broker_dimension_id ?? null);

export const isMovementMonth = (row: MovementMonth) => typeof row.lightyear_account === "string" && Number.isSafeInteger(row.broker_account) && (row.broker_dimension_id === null || Number.isSafeInteger(row.broker_dimension_id)) &&
  /^\d{4}-\d{2}$/.test(row.month) && isStrictDate(row.through) && typeof row.rows === "object" && row.rows !== null && !Array.isArray(row.rows) &&
  Object.values(row.rows).every(value => typeof value === "string" && isStrictDate(value.slice(0, 10)));
export const movementRegister = createConnectionScopedBundleStore<MovementMonth>({
  besideRulesFile: true,
  fileName: "lightyear-movements.json", label: "Lightyear movements that were read",
  keyOf: row => [row.lightyear_account, row.broker_account, row.broker_dimension_id, row.month].join("|"), maxEntries: Number.MAX_SAFE_INTEGER,
  // Months before the start line go when it moves. The rest is needed.
  isHistory: () => false,
  normalizeOwn: rows => {
    if (!rows.every(isMovementMonth)) throw new Error("Invalid Lightyear movements.");
    return [...rows];
  },
});

/** The live books, asked for a movement that this reading may not show. */
function bookedIn(books: { journals: readonly Journal[]; history: readonly TradeHistoryRow[]; records: readonly UsdPoolRecord[]; answers: readonly OwnEntryAnswer[] }, scope: Scope): (key: string, reference: string | undefined) => boolean {
  const live = new Map(books.journals.flatMap(journal => journal.is_deleted || typeof journal.id !== "number" || onBroker(journal.postings, scope) === false ? [] : [[journal.id, journal] as const]));
  const numbers = new Set<string>(), hashes = new Set<string>(), names = new Set<string>();
  for (const journal of live.values()) {
    const number = String(journal.document_number ?? "").trim();
    numbers.add(number);
    for (const hash of MONTH_NUMBER.exec(number)?.[3]?.trim().split(" ") ?? []) hashes.add(hash);
  }
  for (const row of books.history) if (row.journal_id !== null && live.has(row.journal_id)) for (const ref of historyRefs(row)) names.add(ref);
  for (const record of books.records) if (record.record === "event" && record.state === "committed" && (record.journal_id === null || live.has(record.journal_id))) names.add(record.ref);
  for (const answer of books.answers) {
    const journal = live.get(answer.journal_id);
    if (journal && (!journal.postings?.length || entryDigest(journal) === answer.digest)) for (const book of answer.books) names.add(book.key);
  }
  return (key, reference) => numbers.has(`LY:${key}`) || hashes.has(memberHash(key)) || names.has(key) || (reference !== undefined && (names.has(reference) || numbers.has(`LY:${reference}`) || numbers.has(reference)));
}

/** The day on which a reading has to start at the latest, and the movements that keep it there. */
export async function readingStart(scope: Scope, since: string, live: () => Promise<Parameters<typeof bookedIn>[0]>): Promise<{ from: string; open: Array<{ key: string; date: string }> }> {
  movementRegister.reset();
  const months = (movementRegister.read() ?? []).filter(record => isOf(record, scope) && record.month >= since.slice(0, 7)), isBooked = months.length ? bookedIn(await live(), scope) : () => false, first = addUtcDays(since, 1);
  const open = months.flatMap(record => Object.entries(record.rows).flatMap(([key, value]) => {
    const [date, reference] = value.split(" ") as [string, string | undefined];
    return date <= since || isBooked(key, reference) ? [] : [{ key, date }];
  })).sort((a, b) => a.date.localeCompare(b.date));
  const read = months.map(record => record.through).sort().at(-1), next = read === undefined || read < since ? first : addUtcDays(read, 1);
  const from = open[0] && open[0].date < next ? open[0].date : next;
  return { from: from > first ? from : first, open };
}

/** Why a reading that starts later is refused. */
export function startsTooLate(from: string, needed: Awaited<ReturnType<typeof readingStart>>, isFile: boolean): string {
  const early = needed.open.filter(row => row.date < from);
  return `This reading starts on ${from}, so nothing is booked. It has to start on ${needed.from} or earlier, ` + (early.length
    ? `because ${early.length} earlier movement(s) are not booked: ${early.slice(0, 20).map(row => `${wrapUntrustedOcr(row.key)} (${row.date})`).join("; ")}${early.length > 20 ? ` and ${early.length - 20} more` : ""}.`
    : "because no reading so far shows everything of the days before it.") +
    (isFile ? " Use an Account Statement with its original file name that covers those days as well." : " Set read_from to that day and fetch the pages from there. The period to book can stay the same.");
}

/** Movements of a reading that nothing books, up to the last day that is complete. */
export const openMovements = (reading: readonly AccountStatementRow[], through: string, outcomes: RowOutcomes): Movement[] => movements(reading)
  .filter(row => row.kind !== "none" && row.part_of === undefined && !(row.date > through) && !["booked", "none"].includes(outcomes.of(row.reference).state));

/** Saves what a reading has shown. `through`: its last complete day. */
export function recordMovements(scope: Scope, reading: readonly AccountStatementRow[], span: { from: string; to: string }, through: string): void {
  // Read when `through` was the last day that is complete after a week. This one is complete after two.
  const settled = addUtcDays(through, SETTLES_WITHIN - SETTLES_AT_LATEST), end = span.to < settled ? span.to : settled;
  const references = new Map(reading.map(row => [row.reference, row.broker_reference])), months = new Map<string, Record<string, string>>();
  for (let day = `${span.from.slice(0, 7)}-01`; day <= span.to; day = addUtcDays(day, 32).slice(0, 8) + "01") months.set(day.slice(0, 7), {});
  for (const row of movements(reading)) {
    if (row.kind === "none" || row.part_of !== undefined) continue;
    const date = isStrictDate(row.date) ? row.date : span.from, reference = references.get(row.reference), month = months.get(date.slice(0, 7));
    if (month && date >= span.from && date <= span.to) month[row.reference] = reference === undefined ? date : `${date} ${reference}`;
  }
  const saved = new Map((movementRegister.read() ?? []).filter(record => isOf(record, scope)).map(record => [record.month, record]));
  movementRegister.upsert([...months].map(([month, rows]) => {
    const before = saved.get(month), outside = Object.entries(before?.rows ?? {}).filter(([, value]) => value.slice(0, 10) < span.from || value.slice(0, 10) > span.to);
    return { lightyear_account: scope.lightyear_account, broker_account: scope.broker_account, broker_dimension_id: scope.broker_dimension_id ?? null, month,
      through: before && before.through > end ? before.through : end, rows: { ...Object.fromEntries(outside), ...rows } };
  }));
}

/** Months that lie wholly up to a new start line are history. */
export function forgetMovements(scope: Scope, since: string): void {
  const gone = (movementRegister.read() ?? []).filter(record => isOf(record, scope) && addUtcDays(`${record.month}-01`, 32).slice(0, 8) + "01" <= addUtcDays(since, 1));
  if (gone.length) movementRegister.remove(gone.map(row => [row.lightyear_account, row.broker_account, row.broker_dimension_id, row.month].join("|")));
}
