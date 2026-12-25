import { LIGHTYEAR_SETTLEMENT_WINDOW_DAYS } from "../ledger-evidence/windows.js";
import type { Journal } from "../types/api.js";
import { resolveExistingRefs } from "./journal-matching.js";
import type { ClosedDay } from "./cross-source.js";
import { isMcpReference } from "./day-source.js";
import { firstQuestions, ownEntryMessage, ownEntryQuestion, type MovementIdentity, type OwnEntry, type OwnEntryQuestion } from "./own-entries.js";
import type { TradeHistoryRow } from "./trade-history.js";
import type { UsdPoolEvent } from "./usd-pool.js";
import { wrapUntrustedOcr } from "../mcp-json.js";

/**
 * What became of one movement that Lightyear shows. Every row of a reading has exactly one outcome, and every tool, warning
 * and refusal reads it from here.
 *
 * - `booked`: `id` names the journal that holds it, null when only the USD pool does.
 * - `broken`: the USD pool holds it, but its journal was deleted.
 * - `held`: this source may not book its day, or an entry made by hand may hold it (`own`: the owner has to say so, or the entry could not be read).
 * - `none`: these tools never book it (deposits, withdrawals, moves between USD cash and the USD cash fund).
 * - `open`: nothing shows that it is booked. The planner makes it a planned row, a held one, or one before the opening of the
 *   USD pool.
 */
export type RowOutcome =
  | { state: "booked"; by: "reference" | "together" | "month" | "pool" | "other_source" | "owner"; id: number | null }
  | { state: "broken"; id: number }
  | { state: "held"; ids: number[]; message: string; own?: "asked" | "unread" }
  | { state: "none" }
  | { state: "open" };

export interface RowOutcomes {
  of(reference: string): RowOutcome;
  /** USD movements whose whole effect earlier versions booked: a trade or an income together with its conversion. */
  settled: ReadonlySet<string>;
  /** Entries made by hand that book more than the row they name, or may do so: their amount is not that of the row. */
  shared: ReadonlySet<number>;
  /** What the owner has to say about entries made by hand. */
  questions: OwnEntryQuestion[];
  /** Entries made by hand that the owner's answer explains. */
  answered: ReadonlySet<number>;
  /** Why an answer that was passed cannot be right. */
  issue?: string;
}

/** One movement of the reading, by reference. `usd` and `eur` are signed cents. */
export interface ReadingRow {
  reference: string;
  date: string;
  kind: "trade" | "income" | "conversion" | "none" | "other";
  /** Side, quantity and security, or the title of an income. */
  title?: string;
  usd?: number;
  /** The EUR cash it moves. Missing when the reading does not value it. */
  eur?: number;
  /** Signed EUR cents that it moves on the broker account when it has an entry of its own. Missing when the reading cannot tell. */
  cash?: number;
  /** Not every movement of its day was read, so only its own reference shows that it is booked. */
  alone?: true;
}

/** A journal of either source, or one order inside a monthly journal. */
export interface BookedEntry {
  id: number;
  reference: string;
  date: string;
  title: string;
  /** Signed cents on the broker account. */
  eur: () => Promise<number | undefined>;
  /** One order inside a monthly journal. */
  member?: true;
  /** Its title or its saved record shows that an earlier version booked it together with a conversion. */
  paired?: true;
  /** What the USD pool holds of it. */
  pool?: { usd_cents: number; eur_cents: number };
}

export interface OutcomeInput {
  rows: readonly ReadingRow[];
  journals: readonly Journal[];
  history: readonly TradeHistoryRow[];
  events: readonly UsdPoolEvent[];
  entries: readonly BookedEntry[];
  /** Why this source may not book a day. Undefined when it may. */
  closed(day: string): Promise<ClosedDay | undefined>;
  /** Entries made by hand that the owner has answered for. */
  answered: ReadonlyArray<{ entry: OwnEntry; books: readonly MovementIdentity[]; given?: true }>;
  /** Entries made by hand near these rows, without an answer. */
  own(rows: readonly ReadingRow[], unanswered: ReadonlySet<number>): Promise<OwnEntry[]>;
}

const day = (date: string) => date.slice(0, 10);
/** An entry can be dated on the day of the movement, one before (another time zone) or up to the last settlement. */
export const isNear = (row: { date: string }, entry: { date: string }) => {
  const distance = (Date.parse(day(entry.date)) - Date.parse(day(row.date))) / 86_400_000;
  return distance >= -1 && distance <= LIGHTYEAR_SETTLEMENT_WINDOW_DAYS;
};
const isMovement = (row: ReadingRow) => row.kind === "trade" || row.kind === "income";
const isDifferent = (row: { reference: string }, entry: { reference: string }) => isMcpReference(row.reference) !== isMcpReference(entry.reference);
/** Whether an entry of `eur` can hold a USD row that the reading does not value in EUR: the pool shows its USD, else only the size is compared. */
function fits(row: ReadingRow, { pool }: BookedEntry, eur: number): boolean {
  const usd = row.usd!, part = pool?.usd_cents;
  // Earlier versions logged only the part of a trade that no conversion paid.
  if (part !== undefined && part !== usd && !(row.kind === "trade" && Math.sign(part) === Math.sign(usd) && Math.abs(part) < Math.abs(usd))) return false;
  return part === usd || (Math.sign(usd) === Math.sign(eur) && Math.abs(eur) * 2 >= Math.abs(usd) && Math.abs(eur) * 2 <= Math.abs(usd) * 3);
}

/**
 * The one pass over a whole reading. One entry is evidence for one row only:
 *
 * 1. What names a row reserves its entry: the reference, the saved history, the USD pool, the owner's answer about an entry
 *    made by hand.
 * 2. Versions up to 0.64 booked a trade or an income together with "its" conversion. The saved record names that conversion.
 *    Without a record the title that they wrote shows that there was one, and the cents of the journal show which.
 * 3. A journal of the other source, for rows of days that are closed anyway: the same day and title, and the same amount.
 *    Between equal rows nothing shows which one is booked, so with fewer entries than equal rows none of them is.
 *    It only decides what is named as missing. It is never a reason to book anything.
 * 4. An entry made by hand holds the rows near it that nothing else explains, whatever its amount, until the owner has said
 *    which of them it books. Its own reference names one row, and only that row.
 */
export async function rowOutcomes(input: OutcomeInput): Promise<RowOutcomes> {
  const { rows, journals, history, events, entries } = input;
  const outcomes = new Map<string, RowOutcome>(), settled = new Set<string>(), matched = new Set<string>(), used = new Set<BookedEntry>();
  const unique = [...new Map(rows.map(row => [row.reference, row])).values()], present = new Set(unique.map(row => row.reference));
  const set = (reference: string, outcome: RowOutcome) => { if (!outcomes.has(reference)) outcomes.set(reference, outcome); };
  const live = new Set(journals.flatMap(journal => journal.is_deleted || typeof journal.id !== "number" ? [] : [journal.id]));

  for (const row of unique) if (row.kind === "none") set(row.reference, { state: "none" });
  const named = resolveExistingRefs(journals, rows.map(row => ({ reference: row.reference, date: day(row.date) })));
  for (const [reference, ids] of named.idsByRef) set(reference, { state: "booked", by: "reference", id: ids[0]! });
  for (const { reference, journal_id: id, conversion_reference, mixed_summary, monthly_summary } of history) {
    if (id === null || !live.has(id)) continue;
    const members = mixed_summary?.rows ?? monthly_summary?.rows;
    for (const member of (members ?? [{ reference, conversion_reference }]) as ReadonlyArray<{ reference: string; conversion_reference?: string }>) {
      set(member.reference, { state: "booked", by: members ? "month" : "reference", id });
      if (!member.conversion_reference) continue;
      set(member.conversion_reference, { state: "booked", by: members ? "month" : "together", id });
      settled.add(member.reference).add(member.conversion_reference);
      // The other source has another name for the conversion: then it is still to be found.
      if (present.has(member.conversion_reference)) matched.add(member.reference);
    }
  }
  const held = new Map(events.map(event => [event.ref, event]));
  for (const { ref, journal_id: id } of held.values()) set(ref, id === null || live.has(id) ? { state: "booked", by: "pool", id } : { state: "broken", id });
  // The owner's answers. Another source has other references for the same movements.
  const reopened = new Set<number>(), issues: string[] = [], identity = (row: MovementIdentity) => JSON.stringify([day(row.date), row.kind, row.title ?? null, row.usd ?? null, row.eur ?? null]);
  const elsewhere = new Map<string, Array<{ id: number }>>();
  for (const { entry, books, given } of input.answered) {
    const here = books.filter(book => present.has(book.reference));
    for (const { reference } of here) {
      const outcome = outcomes.get(reference);
      if (outcome === undefined) set(reference, { state: "booked", by: "owner", id: entry.id });
      else if (given && !(outcome.state === "booked" && outcome.id === entry.id)) issues.push(`own_entries: entry ${entry.id} cannot book ${wrapUntrustedOcr(reference)}, because ${"id" in outcome && outcome.id !== null ? `entry ${outcome.id} already does` : "these tools never book it or it is in the USD pool already"}.`);
    }
    if (here.length === books.length && here.reduce((sum, { reference }) => sum + (unique.find(row => row.reference === reference)!.usd ?? 0), 0) === 0) for (const { reference } of here) settled.add(reference);
    for (const book of books) if (!present.has(book.reference)) elsewhere.set(identity(book), [...(elsewhere.get(identity(book)) ?? []), { id: entry.id }]);
  }
  for (const [key, claims] of elsewhere) {
    const date = (JSON.parse(key) as string[])[0]!, alike = unique.filter(row => identity(row) === key && !outcomes.has(row.reference));
    if (alike.length === claims.length) alike.forEach((row, index) => set(row.reference, { state: "booked", by: "owner", id: claims[index]!.id }));
    // The day was read, but the movement cannot be told from others. Then the answer does not help here.
    else if (unique.some(row => day(row.date) === date && !row.alone)) for (const { id } of claims) reopened.add(id);
  }
  const claimed = new Set([...present].flatMap(reference => { const outcome = outcomes.get(reference); return outcome?.state === "booked" && outcome.by !== "month" && outcome.id !== null ? [outcome.id] : []; }));
  for (const entry of entries) if (present.has(entry.reference) || (!entry.member && claimed.has(entry.id))) used.add(entry);

  const closed = new Map<string, ClosedDay | undefined>();
  for (const date of new Set(unique.filter(row => !outcomes.has(row.reference) && !row.alone).map(row => day(row.date)))) closed.set(date, await input.closed(date));
  const foreign = (row: ReadingRow) => { const state = closed.get(day(row.date))?.state; return state === "other" || state === "both" || state === "rebound"; };
  // After a change of the MCP account id the same movement has another MCP reference as well.
  const opposite = (row: ReadingRow, entry: BookedEntry) => isDifferent(row, entry) || (closed.get(day(row.date))?.state === "rebound" && isMcpReference(entry.reference));

  // 2. A trade or an income with its conversion.
  type Pair = { row: ReadingRow; conversion: ReadingRow; entry: BookedEntry };
  let pairs: Pair[] = [];
  const conversions = unique.filter(row => row.kind === "conversion" && !row.alone && !outcomes.has(row.reference));
  for (const row of unique) {
    const outcome = outcomes.get(row.reference), booked = outcome?.state === "booked";
    if (!isMovement(row) || !row.usd || row.alone || matched.has(row.reference) || (outcome && !booked) || (!booked && !foreign(row))) continue;
    const beside = conversions.filter(conversion => day(conversion.date) === day(row.date));
    if (!beside.length) continue;
    for (const entry of entries) {
      if (!entry.paired) continue;
      if (booked ? entry.reference !== row.reference : used.has(entry) || !opposite(row, entry) || entry.title !== row.title || day(entry.date) !== day(row.date)) continue;
      const { usd_cents, eur_cents } = entry.pool ?? { usd_cents: 0, eur_cents: 0 };
      if (usd_cents === row.usd) continue;
      const near = beside.filter(conversion => Math.abs(row.usd! + conversion.usd! - usd_cents) <= (entry.pool ? 0 : 1));
      const eur = near.length ? await entry.eur() : undefined;
      for (const conversion of near) if (eur === conversion.eur! + eur_cents) pairs.push({ row, conversion, entry });
    }
  }
  while (pairs.length) {
    const alike = (pair: Pair) => JSON.stringify([day(pair.row.date), pair.conversion.usd, pair.conversion.eur]);
    // Conversions of equal amounts cannot be told apart. They are all booked, or it is not known which one is.
    const group = pairs.filter(pair => alike(pair) === alike(pairs[0]!)), equal = new Set(group.map(pair => pair.conversion));
    const taken: Pair[] = [];
    for (const pair of group) if (!taken.some(other => other.row === pair.row || other.entry === pair.entry || other.conversion === pair.conversion)) taken.push(pair);
    for (const { row, conversion, entry } of taken.length < equal.size ? [] : taken) {
      used.add(entry);
      set(row.reference, { state: "booked", by: "other_source", id: entry.id });
      set(conversion.reference, { state: "booked", by: "together", id: entry.id });
      settled.add(row.reference).add(conversion.reference);
      matched.add(row.reference);
    }
    // The entry that a row names is in use from the start, but only by that row.
    pairs = pairs.filter(pair => !group.includes(pair) && !matched.has(pair.row.reference) && !outcomes.has(pair.conversion.reference) && !taken.some(other => other.entry === pair.entry));
  }

  // 3. Journals of the other source, by day, title and amount.
  const groups = new Map<string, ReadingRow[]>();
  for (const row of unique) {
    if (!isMovement(row) || row.alone || outcomes.has(row.reference) || !foreign(row)) continue;
    const key = JSON.stringify([day(row.date), row.title, isMcpReference(row.reference)]);
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  for (const group of groups.values()) {
    const first = group[0]!, options: Array<{ entry: BookedEntry; eur: number }> = [];
    for (const entry of entries) {
      if (used.has(entry) || !opposite(first, entry) || entry.title !== first.title || day(entry.date) !== day(first.date)) continue;
      const eur = await entry.eur();
      if (eur !== undefined) options.push({ entry, eur });
    }
    const take = (equal: readonly ReadingRow[], from: ReadonlyArray<{ entry: BookedEntry }>) => equal.forEach((row, index) => {
      used.add(from[index]!.entry); set(row.reference, { state: "booked", by: "other_source", id: from[index]!.entry.id });
    });
    // What the pool holds has its USD, so it is no EUR payment.
    const valued = group.filter(row => row.eur !== undefined), unvalued = group.filter(row => row.eur === undefined && row.usd !== undefined);
    const inEur = options.filter(option => option.entry.pool === undefined);
    const rest = options.filter(({ entry, eur }) => entry.pool ? true : !valued.some(row => row.eur === eur));
    const fitting = rest.filter(option => unvalued.some(row => fits(row, option.entry, option.eur)));
    const waiting = Math.max(0, unvalued.length - fitting.length);
    for (const eur of new Set(valued.map(row => row.eur!))) {
      const equal = valued.filter(row => row.eur === eur), same = inEur.filter(option => option.eur === eur);
      // A USD row without a EUR amount may be the one that such a journal holds.
      if (same.length >= equal.length + waiting) take(equal, same);
    }
    const left = [...fitting, ...inEur.filter(option => !fitting.includes(option))].filter(option => !used.has(option.entry) && unvalued.some(row => fits(row, option.entry, option.eur)));
    const claimants = valued.filter(row => !outcomes.has(row.reference) && left.some(option => !option.entry.pool && option.eur === row.eur)).length;
    if (unvalued.length && left.length >= unvalued.length + claimants) take(unvalued, left);
  }

  for (const row of unique) {
    const issue = closed.get(day(row.date));
    if (issue) set(row.reference, { state: "held", ids: issue.ids, message: issue.message });
  }

  // 4. Entries made by hand.
  // A row that no tool can book needs no question: it has no value, or its reference stands for different movements.
  const content = new Map<string, Set<string>>();
  for (const row of rows) content.set(row.reference, (content.get(row.reference) ?? new Set()).add(identity(row)));
  const open = unique.filter(row => !outcomes.has(row.reference) && row.kind !== "other" && (row.usd !== undefined || row.eur !== undefined) && content.get(row.reference)!.size === 1), questions: OwnEntryQuestion[] = [];
  const holds = new Map<string, OwnEntry[]>();
  const shared = new Set(input.answered.flatMap(({ entry, books }) => books.some(book => book.reference !== entry.reference) ? [entry.id] : []));
  for (const entry of open.length ? await input.own(open, reopened) : []) {
    const named = unique.find(row => row.reference === entry.reference);
    // Its amount is that of the one row it names.
    if (named && entry.eur !== undefined && named.cash === entry.eur) continue;
    const near = open.filter(row => row !== named && isNear(row, entry));
    if (!near.length) continue;
    shared.add(entry.id);
    if (entry.digest !== undefined) questions.push(ownEntryQuestion(entry, near));
    for (const row of near) holds.set(row.reference, [...(holds.get(row.reference) ?? []), entry]);
  }
  for (const [reference, found] of holds) set(reference, { state: "held", own: found.some(entry => entry.digest !== undefined) ? "asked" : "unread", ids: found.map(entry => entry.id), message: found.slice(0, 3).map(ownEntryMessage).join(" ") });
  for (const row of unique) set(row.reference, { state: "open" });
  return { of: reference => outcomes.get(reference) ?? { state: "open" }, settled, shared, questions: firstQuestions(questions), answered: new Set(input.answered.flatMap(({ entry }) => reopened.has(entry.id) ? [] : [entry.id])), ...(issues.length ? { issue: issues.join(" ") } : {}) };
}
