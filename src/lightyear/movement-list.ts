import { createConnectionScopedBundleStore } from "../connection-scoped-bundle-store.js";
import { addUtcDays } from "../date-utils.js";
import { isStrictDate } from "../strict-date.js";
import { accountFacts, factsOf, isOfAccount, type AccountScope } from "./account-facts.js";
import { parseLightyearDate, type AccountStatementRow } from "./csv.js";
import { isMovementKey } from "./movement-key.js";
import { completeThroughOf, SETTLES_WITHIN } from "./settlement.js";

/**
 * Every movement that a reading has shown from two weeks before the start on, whether it came from a file or from Lightyear MCP.
 * A reading only adds to it. So every run works with all movements since the start, whatever part of them it was given.
 */
type StatementRow = Omit<AccountStatementRow, "row_index" | "file_row">;
/** `count`: how many movements have this key; two cannot be told apart. `changed`: what a later reading showed instead. */
export interface ListedMovement { rows: StatementRow[]; count: number; changed?: StatementRow[] | "gone" }
export type MovementList = Map<string, ListedMovement>;

// A row takes one line in the file, so that years of movements fit.
const FIELDS = ["date", "reference", "broker_reference", "ticker", "isin", "type", "quantity", "quantity_text", "ccy", "price_per_share", "gross_amount", "fx_rate", "fee", "net_amount", "tax_amount", "rate_from_amounts"] as const satisfies ReadonlyArray<keyof StatementRow>;
const pack = (row: StatementRow) => JSON.stringify(FIELDS.map(field => row[field] ?? null));
const unpack = (line: string) => Object.fromEntries((JSON.parse(line) as unknown[]).flatMap((value, index) => value === null ? [] : [[FIELDS[index]!, value]])) as unknown as StatementRow;
interface MovementMonth extends AccountScope { month: string; movements: Record<string, { rows: string[]; count: number; changed?: string[] | "gone" }> }
const isPacked = (lines: unknown): lines is string[] => Array.isArray(lines) && lines.length > 0 && lines.every(line => { try { const row = unpack(line); return typeof row.date === "string" && typeof row.reference === "string" && typeof row.type === "string" && Number.isFinite(row.net_amount); } catch { return false; } });
export const isMovementMonth = (row: MovementMonth) => typeof row.lightyear_account === "string" && Number.isSafeInteger(row.broker_account) && (row.broker_dimension_id === null || Number.isSafeInteger(row.broker_dimension_id)) && /^\d{4}-\d{2}$/.test(row.month) &&
  typeof row.movements === "object" && row.movements !== null && Object.values(row.movements).every(entry => isPacked(entry.rows) && Number.isSafeInteger(entry.count) && entry.count > 0 && (entry.changed === undefined || entry.changed === "gone" || isPacked(entry.changed)));
const monthKey = (row: AccountScope & { month: string }) => [row.lightyear_account, row.broker_account, row.broker_dimension_id, row.month].join("|");
export const movementStore = createConnectionScopedBundleStore<MovementMonth>({
  besideRulesFile: true,
  fileName: "lightyear-movement-list.json", label: "Lightyear movements that were read",
  keyOf: monthKey, maxEntries: Number.MAX_SAFE_INTEGER,
  normalizeOwn: rows => {
    if (!rows.every(isMovementMonth)) throw new Error("Invalid Lightyear movements.");
    return [...rows];
  },
});

export const dayOf = (movement: Pick<ListedMovement, "rows">) => parseLightyearDate(movement.rows[0]!.date);
export function savedMovements(scope: AccountScope): MovementList {
  movementStore.reset();
  return new Map((movementStore.read() ?? []).filter(row => isOfAccount(row, scope)).flatMap(({ movements }) => Object.entries(movements).map(([key, entry]) =>
    [key, { rows: entry.rows.map(unpack), count: entry.count, ...(entry.changed === undefined ? {} : { changed: entry.changed === "gone" ? entry.changed : entry.changed.map(unpack) }) }] as const)));
}

/** What an entry is made from, and both sources show. The printed rate and price have other decimals in each of them. */
const factsShown = (rows: readonly StatementRow[]) => JSON.stringify(rows.map(row => [row.type, row.ccy, row.ticker, row.quantity.toFixed(9), ...[row.gross_amount, row.fee, row.tax_amount, row.net_amount].map(amount => Math.round(amount * 100))].join("|")).sort());
export const showsTheSame = (one: readonly StatementRow[], other: readonly StatementRow[]) => factsShown(one) === factsShown(other);

/** The first day that a reading has to show, when everything up to `covered` is known: movements can appear for two weeks. */
const OVERLAP = 14;
export const neededFrom = (covered: string) => addUtcDays(covered, 1 - OVERLAP);

/** `from`: the first day read. `through`: the last day on which nothing can appear any more. */
export interface Reading { rows: readonly AccountStatementRow[]; from: string; through: string }
/** The last complete day of a file: Lightyear shows a movement up to a week late, and only the owner knows when the file was made. */
export function fileThrough(last: string, exported_on?: string): string {
  if (exported_on === undefined) return addUtcDays(last, -SETTLES_WITHIN);
  const complete = completeThroughOf(exported_on);
  return complete < last ? complete : last;
}

/** The list with one more reading. `added`: movements that are new although their day was known already. */
export function withReading(list: MovementList, reading: Reading, since: string, covered: string): { list: MovementList; covered: string; added: string[] } {
  const next = new Map(list), first = neededFrom(since), groups = new Map<string, AccountStatementRow[]>(), added: string[] = [];
  for (const row of reading.rows) groups.set(row.reference, [...groups.get(row.reference) ?? [], row]);
  for (const [key, group] of groups) {
    const day = parseLightyearDate(group[0]!.date);
    if (key.trim() === "" || !isStrictDate(day) || day < first || day > reading.through) continue;
    const rows = group.map(({ row_index: _, file_row: __, ...row }): StatementRow => row), count = Math.max(1, new Set(rows.flatMap(row => row.broker_reference ?? [])).size), known = next.get(key);
    if (!known) { next.set(key, { rows, count }); if (day <= covered) added.push(key); continue; }
    const { changed: _, ...entry } = known;
    // A key that two movements share says nothing about one of them.
    next.set(key, { ...entry, count: Math.max(count, known.count), ...(count > 1 || known.count > 1 || showsTheSame(known.rows, rows) ? {} : { changed: rows }) });
  }
  for (const [key, entry] of list) {
    const day = dayOf(entry);
    if (day >= reading.from && day <= reading.through && !groups.has(key) && isMovementKey(key)) next.set(key, { ...entry, changed: "gone" });
  }
  return { list: next, covered: reading.from <= neededFrom(covered) && reading.through > covered ? reading.through : covered, added };
}

export const coveredThrough = (scope: AccountScope, since: string) => { const saved = factsOf("reading", scope)[0]?.covered_through; return saved !== undefined && saved > since ? saved : since; };
/** Months that lie wholly more than two weeks before the start are not needed. */
export function saveMovements(scope: AccountScope, list: MovementList, since: string, covered_through: string): void {
  const months = new Map<string, MovementMonth["movements"]>(), first = neededFrom(since);
  for (const [key, entry] of list) {
    const day = dayOf(entry);
    if (day < first) continue;
    const month = months.get(day.slice(0, 7)) ?? {};
    month[key] = { rows: entry.rows.map(pack), count: entry.count, ...(entry.changed === undefined ? {} : { changed: entry.changed === "gone" ? entry.changed : entry.changed.map(pack) }) };
    months.set(day.slice(0, 7), month);
  }
  const others = (movementStore.read() ?? []).filter(row => !isOfAccount(row, scope));
  movementStore.replace([...others, ...[...months].sort(([a], [b]) => a.localeCompare(b)).map(([month, movements]) => ({ ...scope, month, movements }))]);
  // Last: without the movements the days are not known.
  accountFacts.upsert([{ ...scope, kind: "reading", covered_through }]);
}

/** Why a reading that starts later is refused. */
export const startsTooLate = (from: string, covered: string, isFile: boolean) => `This reading starts on ${from}, so nothing is booked. It has to start on ${neededFrom(covered)} or earlier, because everything is known only up to ${covered} and a movement can appear up to two weeks late.` +
  (isFile ? " Use an Account Statement with its original file name that covers those days as well." : " Set read_from to that day and fetch the pages from there. The period to book can stay the same.");
