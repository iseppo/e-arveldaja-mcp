import { LIGHTYEAR_OVERLAP_DAYS, LIGHTYEAR_REPLACEMENT_DAYS } from "../ledger-evidence/windows.js";
import { createConnectionScopedBundleStore } from "../connection-scoped-bundle-store.js";
import { addUtcDays } from "../date-utils.js";
import { isStrictDate } from "../strict-date.js";
import { accountFacts, factsOf, isOfAccount, type AccountScope, type ReadingFact } from "./account-facts.js";
import { isCashEquivalentTicker, lightyearTimestampSeconds, parseLightyearDate, type AccountStatementRow } from "./csv.js";
import { isMovementKey } from "./movement-key.js";
import { completeThroughOf, SETTLES_WITHIN } from "./settlement.js";

/**
 * Every movement that a reading has shown from two weeks before the start on, whether it came from a file or from Lightyear MCP.
 * Unsettled rows can identify hand journals but cannot yet move cash or securities. So every run works with all movements since the start, whatever part of them it was given.
 */
type StatementRow = Omit<AccountStatementRow, "row_index" | "file_row">;
/** `count`: how many movements have this key. `changed`: what a later reading showed instead.
 * `observedOn` and `observedBy` bound an undated observation. Once disputed,
 * `undatedUntil` records the latest possible export day involved in the dispute. */
export interface ListedMovement { rows: StatementRow[]; count: number; changed?: StatementRow[] | "gone"; references?: string[]; last?: StatementRow[]; sinceReading?: number; pending?: true; observedOn?: string; observedBy?: string; undatedUntil?: string }
export type MovementList = Map<string, ListedMovement>;

// A row takes one line in the file, so that years of movements fit.
const FIELDS = ["date", "reference", "broker_reference", "ticker", "isin", "type", "quantity", "quantity_text", "ccy", "price_per_share", "gross_amount", "fx_rate", "fee", "net_amount", "tax_amount", "rate_from_amounts", "booked_on", "security_name"] as const satisfies ReadonlyArray<keyof StatementRow>;
const pack = (row: StatementRow) => JSON.stringify(FIELDS.map(field => row[field] ?? null));
const unpack = (line: string) => Object.fromEntries((JSON.parse(line) as unknown[]).flatMap((value, index) => value === null ? [] : [[FIELDS[index]!, value]])) as unknown as StatementRow;
export interface MovementMonth extends AccountScope { month: string; movements: Record<string, { rows: string[]; count: number; changed?: string[] | "gone"; references?: string[]; last?: string[]; sinceReading?: number; pending?: true; observedOn?: string; observedBy?: string; undatedUntil?: string }> }
function isPacked(lines: unknown, key: string, month: string, shiftedSweep = false): lines is string[] {
  return Array.isArray(lines) && lines.length > 0 && lines.every(line => {
    try {
      if (typeof line !== "string") return false;
      const row = unpack(line), day = parseLightyearDate(row.date);
      return isStrictDate(day) && (day.slice(0, 7) === month || shiftedSweep && dateOnlySweep(row)) && row.reference === key && key.trim() !== "" &&
        [row.type, row.ccy, row.ticker, row.isin].every(text => typeof text === "string") &&
        [row.broker_reference, row.quantity_text, row.security_name].every(text => text === undefined || typeof text === "string") &&
        [row.quantity, row.price_per_share, row.gross_amount, row.fee, row.fx_rate, row.net_amount, row.tax_amount].every(Number.isFinite) &&
        (row.rate_from_amounts === undefined || row.rate_from_amounts === true) && (row.booked_on === undefined || isStrictDate(row.booked_on));
    } catch { return false; }
  });
}
export const isMovementMonth = (row: MovementMonth) => !!row && typeof row.lightyear_account === "string" && Number.isSafeInteger(row.broker_account) && (row.broker_dimension_id === null || Number.isSafeInteger(row.broker_dimension_id)) && /^\d{4}-\d{2}$/.test(row.month) &&
  typeof row.movements === "object" && row.movements !== null && !Array.isArray(row.movements) && Object.entries(row.movements).every(([key, entry]) => entry &&
    (entry.pending === undefined || entry.pending === true) && (entry.sinceReading === undefined || Number.isSafeInteger(entry.sinceReading)) &&
    (entry.observedOn === undefined || isStrictDate(entry.observedOn)) &&
    (entry.observedBy === undefined || isStrictDate(entry.observedBy)) &&
    (entry.undatedUntil === undefined || (entry.changed !== undefined && isStrictDate(entry.undatedUntil))) &&
    (entry.references === undefined || (Array.isArray(entry.references) && entry.references.every(ref => typeof ref === "string"))) &&
    isPacked(entry.rows, key, row.month) &&
    (entry.last === undefined || (entry.changed === "gone" && isPacked(entry.last, key, row.month, entry.rows.every(line => dateOnlySweep(unpack(line)))))) &&
    Number.isSafeInteger(entry.count) && entry.count > 0 && (entry.changed === undefined || entry.changed === "gone" || isPacked(entry.changed, key, row.month, entry.rows.every(line => dateOnlySweep(unpack(line))))));
const monthKey = (row: AccountScope & { month: string }) => [row.lightyear_account, row.broker_account, row.broker_dimension_id, row.month].join("|");
export function validateMovementMonths(rows: readonly MovementMonth[]): MovementMonth[] {
  if (!rows.every(isMovementMonth) || new Set(rows.map(monthKey)).size !== rows.length) throw new Error("Invalid Lightyear movements.");
  return [...rows];
}
export const movementStore = createConnectionScopedBundleStore<MovementMonth>({
  besideRulesFile: true,
  fileName: "lightyear-movement-list.json", label: "Lightyear movements that were read",
  keyOf: monthKey, maxEntries: Number.MAX_SAFE_INTEGER,
  normalizeOwn: validateMovementMonths,
});

export const dayOf = (movement: ListedMovement) => parseLightyearDate(latestRows(movement)[0]!.date);
/** What the owner is asked to confirm. If the movement vanishes, keep its last known amounts. */
export const latestRows = (entry: ListedMovement) => Array.isArray(entry.changed) ? entry.changed : entry.last ?? entry.rows;
// Without a clock the CSV keeps the broker reference instead of a generated key.
// The confirmed opening still depends on this sweep being present on that day.
const dateOnlySweep = (row: StatementRow) => row.ccy.trim().toUpperCase() === "USD" &&
  (row.type === "Buy" || row.type === "Sell") && isCashEquivalentTicker(row.ticker) &&
  lightyearTimestampSeconds(row.date) === null && isStrictDate(parseLightyearDate(row.date));
const referencesOf = (rows: StatementRow[]) => rows.flatMap(row => row.broker_reference || []);
export const brokerReferences = (entry: ListedMovement) => entry.references ?? referencesOf(entry.rows);
export function savedMovements(scope: AccountScope): MovementList {
  movementStore.reset();
  return new Map((movementStore.read() ?? []).filter(row => isOfAccount(row, scope)).flatMap(({ movements }) => Object.entries(movements).map(([key, entry]) =>
    [key, { rows: entry.rows.map(unpack), count: entry.count, observedOn: entry.observedOn, observedBy: entry.observedBy, undatedUntil: entry.undatedUntil, sinceReading: entry.sinceReading, pending: entry.pending, references: entry.references, last: entry.last?.map(unpack), ...(entry.changed === undefined ? {} : { changed: entry.changed === "gone" ? entry.changed : entry.changed.map(unpack) }) }] as const)));
}

// Keep existing answers for valid quantities, but notice a correction within the same nine-place key.
function shownQuantity(quantity: number) {
  const fixed = quantity.toFixed(9);
  return Number(fixed) === quantity ? fixed : String(quantity);
}
/** What an entry is made from, and both sources show. The printed rate and price have other decimals in each of them. */
export const factsShown = (rows: readonly StatementRow[]) => JSON.stringify(rows.map(row => [row.type, row.ccy, row.ticker,
  row.type === "Buy" || row.type === "Sell" ? row.isin.trim().toUpperCase() : "", shownQuantity(row.quantity),
  // The raw broker reference does not encode the day as a normal movement key does.
  ...(dateOnlySweep(row) ? [`day=${parseLightyearDate(row.date)}`] : []),
  // A sweep is cash only at par. Preserve existing fingerprints for valid sweeps.
  ...(isCashEquivalentTicker(row.ticker) && (row.type === "Buy" || row.type === "Sell") && row.price_per_share !== 1 ? [`price=${row.price_per_share}`] : []),
  ...[row.gross_amount, row.fee, row.tax_amount, row.net_amount].map(amount => Math.round(amount * 100))].join("|")).sort());
export const showsTheSame = (one: readonly StatementRow[], other: readonly StatementRow[]) => factsShown(one) === factsShown(other);

const INCOME = new Set<StatementRow["type"]>(["Interest", "Dividend", "Distribution", "Reward"]);
export const isSameDayIncome = (one: StatementRow, other: StatementRow) => INCOME.has(one.type) && one.type === other.type && parseLightyearDate(one.date) === parseLightyearDate(other.date);

const isinOf = (row: StatementRow) => row.isin.trim().toUpperCase();
/** The sources can name one security differently (SAP.DE, SAP). Its ISIN stays the same. */
const isSameSecurity = (one: StatementRow, other: StatementRow) => one.ticker === other.ticker || isinOf(one) !== "" && isinOf(one) === isinOf(other);

/** A correction can change the key itself. Neither source supplies a permanent identity. */
export function isReplacement(before: ListedMovement, after: ListedMovement): boolean {
  if ((after.sinceReading ?? 0) < (before.sinceReading ?? 0)) return false;
  const old = latestRows(before), next = latestRows(after), a = old[0]!, b = next[0]!;
  // A receipt can change its name between CSV and activity (e.g. fund income
  // reported as interest). Only a disappeared receipt needs a replacement.
  if (INCOME.has(a.type) && INCOME.has(b.type) && a.ccy === b.ccy &&
      a.gross_amount === b.gross_amount && a.net_amount === b.net_amount &&
      a.tax_amount === b.tax_amount && a.fee === b.fee) {
    const time = lightyearTimestampSeconds(a.date);
    if (time !== null && time === lightyearTimestampSeconds(b.date)) return true;
  }
  if (a.type !== b.type || a.type !== "Conversion" && (!isSameSecurity(a, b) || a.ccy !== b.ccy)) return false;
  const first = lightyearTimestampSeconds(a.date), second = lightyearTimestampSeconds(b.date);
  // Income can change in amount as well as time. With another amount the day has to be the same: interest is paid daily.
  const payment = isSameDayIncome(a, b);
  return first !== null && second !== null && (first === second ||
    (Math.abs(first - second) <= LIGHTYEAR_REPLACEMENT_DAYS * 86_400 && (payment || factsShown(old) === factsShown(next))));
}

/** The first day that a reading has to show, when everything up to `covered` is known: movements can appear for two weeks. */
export const neededFrom = (covered: string) => addUtcDays(covered, 1 - LIGHTYEAR_OVERLAP_DAYS);
/** The overlap also keeps older fills that only settled after the start. */
export const inOverlap = (row: StatementRow, first: string, since: string) => parseLightyearDate(row.date) >= first || (row.booked_on ?? "") > since;

/** `from`: the first day read. `through`: the last day on which nothing can appear any more. */
/** `observedOn`: export day. `observedFrom`: earliest possible export day. `readOn`: when these tools saw the reading. */
export interface Reading {
  rows: readonly AccountStatementRow[]; from: string; through: string;
  observedOn?: string; observedFrom?: string; undatedUntil?: string; currentActivity?: boolean; readOn?: string;
  /** MCP only. The selected listAccounts ID is distinct from the short statement code. */
  accountDigest?: string;
  /** Recheck a closed period against the full source, outside the retained overlap. */
  closedActivityDigest?: (asOf: string) => string;
}
/** The last complete day of a file: Lightyear shows a movement up to a week late, and only the owner knows when the file was made. */
export function fileThrough(last: string, exported_on?: string): string {
  if (exported_on === undefined) return addUtcDays(last, -SETTLES_WITHIN);
  const complete = completeThroughOf(exported_on);
  return complete < last ? complete : last;
}

/**
 * The list with one more reading. `added`: movements that are new although their day was known already. `outdated`: rows of an
 * older reading that a newer one of the same days shows at another time or not at all. They are left out.
 */
export function withReading(list: MovementList, reading: Reading, since: string, covered: string): { list: MovementList; covered: string; added: string[]; outdated: AccountStatementRow[] } {
  const next = new Map(list), first = neededFrom(since), groups = new Map<string, AccountStatementRow[]>(), added: string[] = [], outdated: AccountStatementRow[] = [];
  // Remember when a key became present or absent. Two movements seen together cannot replace each other.
  const sequence = 1 + [...list.values()].reduce((max, entry) => Math.max(max, entry.sinceReading ?? 0), 0);
  // Keep the lower bound for rejecting older exports. To settle a dispute, clear the upper bound too.
  const observed = (known?: string) => reading.observedOn ?? (reading.observedFrom && (!known || reading.observedFrom > known) ? reading.observedFrom : known);
  const newerThan = (entry: ListedMovement) => {
    const earliest = reading.observedOn ?? reading.observedFrom;
    if (!earliest || entry.observedOn && (earliest < entry.observedOn || earliest === entry.observedOn && !reading.currentActivity)) return false;
    const until = entry.undatedUntil ?? entry.observedBy;
    if (!until) return !!entry.observedOn || !!reading.currentActivity;
    return earliest > until || (reading.currentActivity && earliest === until);
  };
  const undatedUntil = (entry: ListedMovement, disputed = true) => {
    // Older versions saved no dates for an undated CSV. In a dispute we
    // know only that this old observation already existed when we read it.
    const until = entry.undatedUntil ?? entry.observedBy ?? (disputed && !entry.observedOn ? reading.readOn : undefined);
    return until && !newerThan(entry) && (!reading.undatedUntil || reading.undatedUntil < until) ? until : reading.undatedUntil;
  };
  const appeared = new Map<string, ListedMovement[]>();
  for (const row of reading.rows) groups.set(row.reference, [...groups.get(row.reference) ?? [], row]);
  // What a newer reading showed on days that this one covers without it.
  const newer = () => replaced ??= [...list].flatMap(([key, entry]) => entry.observedOn && reading.observedOn && reading.observedOn < entry.observedOn &&
    !entry.pending && entry.changed !== "gone" && !groups.has(key) && dayOf(entry) >= reading.from && dayOf(entry) <= reading.through ? [entry] : []);
  let replaced: ListedMovement[] | undefined;
  // An old file cannot restore a payment on or between days observed later.
  // This evidence survives even when an unsettled clue resets coveredThrough.
  let span: { first: string; last: string } | undefined;
  const readAgain = (day: string) => {
    if (!reading.observedOn) return false;
    if (!span) {
      span = { first: "9999-12-31", last: "" };
      for (const entry of list.values()) {
        if (entry.pending || !entry.observedOn || reading.observedOn >= entry.observedOn) continue;
        const seen = dayOf(entry);
        if (seen < span.first) span.first = seen;
        if (seen > span.last) span.last = seen;
      }
    }
    return day >= span.first && day <= span.last;
  };
  // A late row of a day that this reading does not cover can be a known one under another ticker. Only the whole day shows whether both exist.
  const isLateName = (day: string, shown: ListedMovement) => day < reading.from && [...list].some(([other, entry]) => !groups.has(other) && !entry.pending && entry.changed !== "gone" &&
    latestRows(entry)[0]!.ticker !== shown.rows[0]!.ticker && isReplacement(entry, shown));
  for (const [key, group] of groups) {
    const day = parseLightyearDate(group[0]!.date);
    if (key.trim() === "" || !isStrictDate(day) || !group.some(row => inOverlap(row, first, since))) continue;
    const rows = group.map(({ row_index: _, file_row: __, ...row }): StatementRow => row), count = rows.every(row => row.type === "Conversion")
      ? Math.max(Math.ceil(rows.length / 2), new Set(rows.flatMap(row => row.broker_reference ?? [])).size) : rows.length, known = next.get(key);
    if ((!known || known.pending) && (readAgain(day) || newer().some(entry => isReplacement({ rows, count }, entry)))) {
      if (known?.pending && day <= reading.through) next.delete(key);
      outdated.push(...group);
      continue;
    }
    if (day > reading.through) {
      if (!known || known.pending) next.set(key, { rows, count, pending: true });
      continue;
    }
    if (!known || known.pending) {
      const fresh: ListedMovement = { rows, count, sinceReading: sequence, observedOn: observed(), observedBy: reading.undatedUntil };
      if (isLateName(day, fresh)) fresh.changed = rows;
      next.set(key, fresh);
      if (!appeared.has(day)) appeared.set(day, []);
      appeared.get(day)!.push(fresh);
      if (day <= covered) added.push(key);
      continue;
    }
    // Coverage is not export chronology. A file can cover the entire day and still
    // predate a correction. Only a strictly newer observation may undo a dispute.
    if (known.observedOn && reading.observedOn && reading.observedOn < known.observedOn) continue;
    const unresolved = known.changed !== undefined && (count === known.count || !!known.undatedUntil) && !newerThan(known);
    // A reappearance must reopen decisions that relied on absence, even if its
    // amounts match the original. It is present but still disputed.
    if (unresolved && known.changed !== "gone" && showsTheSame(known.rows, rows)) continue;
    // Held although all readings agree: it may have another name. Once its day is read, it counts as new, so it can replace the other one.
    const wasHeld = Array.isArray(known.changed) && showsTheSame(known.rows, known.changed);
    if (wasHeld && !unresolved && isLateName(day, known)) {
      next.set(key, { ...known, rows, count, changed: rows, observedOn: observed(known.observedOn) });
      continue;
    }
    // A later settlement can repeat just part of an earlier day. It cannot remove the other payments.
    if (day < reading.from && count < known.count) {
      const earlier = latestRows(known).map(row => factsShown([row]));
      if (rows.every(row => { const i = earlier.indexOf(factsShown([row])); return i >= 0 && earlier.splice(i, 1).length; })) continue;
    }
    // A complete day with fewer copies is a correction too. Show both versions until the owner answers.
    const before = [...(count < known.count ? latestRows(known) : known.rows)];
    // CSV omits the instrument name. Keep the name learnt from activity even when the amounts agree.
    if (rows[0]?.security_name && !before[0]?.security_name) before[0] = { ...before[0]!, security_name: rows[0].security_name };
    const references = [...new Set([...brokerReferences(known), ...referencesOf(rows)])];
    const disputed = unresolved || !showsTheSame(before, rows);
    const until = undatedUntil(known, disputed);
    next.set(key, { rows: before, count, references, observedOn: observed(known.observedOn), sinceReading: known.changed === "gone" || wasHeld ? sequence : known.sinceReading, ...(disputed ? { changed: rows, undatedUntil: until } : { observedBy: until }) });
  }
  for (const [key, entry] of list) {
    const day = dayOf(entry);
    if (entry.pending) {
      if (day >= reading.from && day <= reading.through && !groups.has(key)) next.delete(key);
      continue;
    }
    if (entry.observedOn && reading.observedOn && reading.observedOn < entry.observedOn) continue;
    if (day < reading.from || day > reading.through || next.get(key) !== entry) continue;
    // A row outside the retained overlap can still reuse the raw reference.
    // Its presence elsewhere does not confirm the original day's sweep.
    const absentSweep = key.trim() !== "" && entry.rows.every(dateOnlySweep) &&
      !groups.get(key)?.some(row => parseLightyearDate(row.date) === day);
    if (absentSweep || (!groups.has(key) && isMovementKey(key))) {
      const until = undatedUntil(entry);
      // When the readings cannot be ordered, a different key does not make
      // the replacement safe to book, even if the old key has no journal.
      if ((until || entry.observedOn && entry.observedOn === reading.observedOn) && !newerThan(entry)) {
        // A same-day payment cannot rule out a correction across midnight.
        for (let shift = -LIGHTYEAR_REPLACEMENT_DAYS; shift <= LIGHTYEAR_REPLACEMENT_DAYS; shift++) {
          for (const candidate of appeared.get(addUtcDays(day, shift)) ?? []) {
            if (!isReplacement(entry, candidate)) continue;
            candidate.changed = candidate.rows;
            if (until && (!candidate.undatedUntil || until > candidate.undatedUntil)) candidate.undatedUntil = until;
            candidate.observedBy = undefined;
          }
        }
      }
      next.set(key, { ...entry, observedOn: observed(entry.observedOn), observedBy: undefined, undatedUntil: until, ...(Array.isArray(entry.changed) ? { last: entry.changed } : {}), sinceReading: entry.changed === "gone" ? entry.sinceReading : sequence, changed: "gone" });
    }
  }
  return { list: next, covered: reading.from <= neededFrom(covered) && reading.through > covered ? reading.through : covered, added, outdated };
}

export function coveredThrough(scope: AccountScope, since: string, list?: MovementList): string {
  const saved = factsOf("reading", scope)[0];
  if (!saved || saved.covered_through <= since) return since;
  // A lost list cannot vouch for a day, even when the file of account facts survived.
  const known = list ?? savedMovements(scope);
  if (saved.movement_count !== undefined && saved.movement_count !== known.size) return since;
  // A stale copy can have the right count while a settled conversion still appears pending.
  for (const entry of known.values()) if (entry.pending && dayOf(entry) > since && dayOf(entry) <= saved.covered_through) return since;
  return saved.covered_through;
}
/** Months that lie wholly more than two weeks before the start are not needed. */
export function movementRecords(scope: AccountScope, list: MovementList, since: string, covered_through: string, existing: readonly MovementMonth[]) {
  const months = new Map<string, MovementMonth["movements"]>(), first = neededFrom(since);
  for (const [key, entry] of list) {
    // Keep the original month as the storage key even if a corrected sweep
    // crossed a month boundary. Both versions belong to one dispute.
    const day = parseLightyearDate(entry.rows[0]!.date);
    if (![...entry.rows, ...latestRows(entry)].some(row => inOverlap(row, first, since))) continue;
    const month = months.get(day.slice(0, 7)) ?? {};
    month[key] = { rows: entry.rows.map(pack), count: entry.count, observedOn: entry.observedOn, observedBy: entry.observedBy, undatedUntil: entry.undatedUntil, sinceReading: entry.sinceReading, pending: entry.pending, references: entry.references, last: entry.last?.map(pack), ...(entry.changed === undefined ? {} : { changed: entry.changed === "gone" ? entry.changed : entry.changed.map(pack) }) };
    months.set(day.slice(0, 7), month);
  }
  const others = existing.filter(row => !isOfAccount(row, scope));
  const records = [...others, ...[...months].sort(([a], [b]) => a.localeCompare(b)).map(([month, movements]) => ({ ...scope, month, movements }))];
  const reading: ReadingFact = { ...scope, kind: "reading", covered_through, movement_count: [...months.values()].reduce((count, month) => count + Object.keys(month).length, 0) };
  return { records, reading };
}

export function saveMovements(scope: AccountScope, list: MovementList, since: string, covered_through: string): void {
  const { records, reading } = movementRecords(scope, list, since, covered_through, movementStore.read() ?? []);
  movementStore.replace(records);
  // Last: without the movements the days are not known.
  accountFacts.upsert([reading]);
}

/** Why a reading that starts later is refused. */
export const startsTooLate = (from: string, covered: string, isFile: boolean) => `This reading starts on ${from}, so nothing is booked. It has to start on ${neededFrom(covered)} or earlier, because everything is known only up to ${covered} and a movement can appear up to two weeks late.` +
  (isFile ? " Use an Account Statement with its original file name that covers those days as well." : " Set read_from to that day and fetch the pages from there. The period to book can stay the same.");
