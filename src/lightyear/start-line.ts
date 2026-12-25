import { addUtcDays } from "../date-utils.js";
import { wrapUntrustedOcr } from "../mcp-json.js";
import type { Journal } from "../types/api.js";
import { onBroker, type BookScope, type RowOutcomes } from "./books.js";
import { parseLightyearDate, type AccountStatementRow } from "./csv.js";
import { historyGap } from "./mcp-activity.js";
import { isMovementKey } from "./movement-key.js";
import { statementDayOf } from "./pool-order.js";
import { completeFrom, SETTLES_WITHIN } from "./settlement.js";
import type { TradeHistoryRow } from "./trade-history.js";
import { isStartLine, type UsdPoolCheckpoint, type UsdPoolRecord } from "./usd-pool.js";

/**
 * The start line of a Lightyear account: the end of a day at which the owner has confirmed the USD held and its EUR value. These
 * tools never book a movement up to it, and records before it are history that nothing reads again. It is the approved opening of
 * the USD pool with the mark `start_line`; openings of versions up to 0.64 have no mark and do not count.
 *
 * It is never worked out. A later one can always be confirmed, which is the way out of anything that these tools cannot settle.
 */
type Scope = Pick<BookScope, "lightyear_account" | "broker_account" | "broker_dimension_id">;
const isOf = ({ pool_key: key }: UsdPoolRecord, { lightyear_account, broker_account, broker_dimension_id }: Scope) =>
  (lightyear_account === undefined || key.lightyear_account === lightyear_account) && key.broker_account === broker_account && key.broker_dimension_id === (broker_dimension_id ?? null);

/** The latest start line of the account. A file without the account's name belongs to the only account that has one here. */
export function startLineOf(records: readonly UsdPoolRecord[], scope: Scope): UsdPoolCheckpoint | undefined {
  const own = records.filter(isStartLine).filter(record => isOf(record, scope));
  return new Set(own.map(record => record.pool_key.lightyear_account)).size === 1 ? own.sort((a, b) => a.as_of.localeCompare(b.as_of)).at(-1) : undefined;
}

/**
 * The last day that anything made by a version up to 0.64 stands on: its journals name no movement by its key, so nothing after
 * the start line may be one of them. Without a start line, the last day of any entry of these tools.
 */
export function lastEarlierDay(journals: readonly Journal[], records: readonly UsdPoolRecord[], history: readonly TradeHistoryRow[], scope: Scope): string | undefined {
  // What stands after a start line is of this version.
  const started = records.filter(isStartLine).filter(record => isOf(record, scope)).map(record => record.as_of).sort()[0];
  // When this computer has lost the start line, it has lost what the entries did to the USD as well.
  const isNew = (reference: string) => started !== undefined && isMovementKey(reference);
  const days = [
    ...journals.flatMap(journal => {
      const number = String(journal.document_number ?? "").trim(), name = number.replace(/^LY:/, "");
      const isEarlier = (started === undefined && /^LY:/.test(number)) || /^LY:MONTH:\S+$/.test(number) || (/^LY:/.test(number) && !/^LY:MONTH:/.test(number) && !isNew(name)) || (/^(?:OR|CN|IN|RW|DD)-/.test(number) && !isNew(name));
      return isEarlier && !journal.is_deleted && journal.effective_date && onBroker(journal.postings, { lightyear_account: undefined, broker_account: scope.broker_account, ...(scope.broker_dimension_id === undefined ? {} : { broker_dimension_id: scope.broker_dimension_id }) }) !== false
        ? [journal.effective_date.slice(0, 10)] : [];
    }),
    ...records.flatMap(record => {
      const day = record.record === "checkpoint" ? record.as_of : statementDayOf(record.ts);
      return !isOf(record, scope) || day > (started ?? "9999") ? [] : started !== undefined && record.record === "checkpoint" && record.as_of === started && isStartLine(record) ? []
        : [day, ...(record.record === "event" && record.effective_date ? [record.effective_date] : [])];
    }),
    ...history.flatMap(row => row.lightyear_account === scope.lightyear_account && !isNew(row.reference) && !/^LY:MONTH:\S+ /.test((row.mixed_summary ?? row.monthly_summary)?.document_number ?? "") ? [row.date] : []),
  ];
  return days.sort().at(-1);
}

const money = (cents: number, currency: string) => `${(cents / 100).toFixed(2)} ${currency}`;

/** Why nothing is booked yet, and what the owner has to do. */
export function startLineMissing(rows: readonly AccountStatementRow[], earlier: string | undefined, through: string): string {
  const first = rows.map(row => parseLightyearDate(row.date)).sort()[0], as_of = earlier ?? (first === undefined ? through : addUtcDays(first, -1));
  return `This Lightyear account has no confirmed start yet, so nothing is booked. ` + (as_of > through
    ? `These tools booked entries dated up to ${as_of}, and the start has to be on that day or later. It can be confirmed from ${completeFrom(as_of)} on, when everything of that day has settled.`
    : `The owner confirms once what Lightyear held at the end of a day${earlier === undefined ? "" : ", here the last one with entries of these tools"}: run book_lightyear_fx_revaluation with mode "opening" and as_of ${as_of}, then repeat this preview. Movements up to that day are never booked by these tools.`);
}

/** Movements up to the end of a day that no entry known to these tools books, for the owner who confirms the start line. */
export function unknownUpTo(as_of: string, after: string | undefined, rows: readonly AccountStatementRow[], outcomes: RowOutcomes): AccountStatementRow[] {
  return [...new Map(rows.map(row => [row.reference, row] as const)).values()].filter(row => {
    const day = parseLightyearDate(row.date);
    return day <= as_of && (after === undefined || day > after) && ["open", "held", "broken"].includes(outcomes.of(row.reference).state);
  });
}
export const rowName = (row: AccountStatementRow) => `${wrapUntrustedOcr(row.reference)} (${[parseLightyearDate(row.date), row.type, row.type === "Conversion" ? "" : row.ticker, money(Math.round(row.net_amount * 100), row.ccy)].filter(Boolean).join(" ")})`;

/** A preview says how much of the reading it leaves alone: what lies before the start line, and what is not complete yet. */
export function outsideNotes(rows: readonly AccountStatementRow[], since: string, through: string): string[] {
  const once = [...new Map(rows.map(row => [row.reference, row] as const)).values()], before = once.filter(row => parseLightyearDate(row.date) <= since), waiting = once.filter(row => parseLightyearDate(row.date) > through);
  return [
    ...(before.length ? [`${before.length} movement(s) up to the start line (${since}) are left alone.`] : []),
    ...(waiting.length ? [`${waiting.length} movement(s) after ${through} wait, because an earlier one can take up to ${SETTLES_WITHIN} days to appear: ${waiting.slice(0, 20).map(row => `${rowName(row)} from ${completeFrom(parseLightyearDate(row.date))} on`).join("; ")}${waiting.length > 20 ? `; and ${waiting.length - 20} more` : ""}. Repeat then, with a period that includes them.`] : []),
  ];
}

/** From an empty account: it starts with a deposit, and no cash and no holding ever falls below zero. */
export function isWholeHistory(rows: readonly AccountStatementRow[]): boolean {
  const first = rows.reduce<string | undefined>((min, row) => { const day = parseLightyearDate(row.date); return min === undefined || day < min ? day : min; }, undefined);
  if (first === undefined || !rows.some(row => row.type === "Deposit" && parseLightyearDate(row.date) === first) || historyGap(rows) !== undefined) return false;
  const held = new Map<string, number>();
  for (const row of rows.filter(row => row.type === "Buy" || row.type === "Sell").map(row => ({ row, day: parseLightyearDate(row.date) }))
    .sort((a, b) => a.day.localeCompare(b.day) || (a.row.type === b.row.type ? 0 : a.row.type === "Buy" ? -1 : 1))) {
    const quantity = (held.get(row.row.isin) ?? 0) + (row.row.type === "Buy" ? row.row.quantity : -row.row.quantity);
    if (quantity < -1e-6) return false;
    held.set(row.row.isin, quantity);
  }
  return true;
}

/**
 * What the pool records hold at the end of a day, added up as they stand. Earlier records are history: nothing is checked, and the
 * owner compares the amounts. Undefined without records up to that day.
 */
export function recordedAt(records: readonly UsdPoolRecord[], scope: Scope, as_of: string): { usd_cents: number; eur_cents: number } | undefined {
  const own = records.filter(record => isOf(record, scope) && statementDayOf(record.ts) <= as_of && !(record.record === "checkpoint" && record.as_of === as_of && isStartLine(record))).sort((a, b) => a.ts - b.ts || Number(a.record === "checkpoint") - Number(b.record === "checkpoint"));
  if (!own.length) return undefined;
  const from = own.map(record => record.record).lastIndexOf("checkpoint"), base = own[from] as UsdPoolCheckpoint | undefined;
  return own.slice(from + 1).reduce((sum, record) => record.record === "event" && record.state === "committed" ? { usd_cents: sum.usd_cents + record.usd_cents, eur_cents: sum.eur_cents + record.eur_cents } : sum,
    { usd_cents: base?.usd_cents ?? 0, eur_cents: base?.eur_cents ?? 0 });
}
