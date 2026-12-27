import { isPosting } from "./journal-evidence.js";
import { addUtcDays } from "../date-utils.js";
import { sandboxExternalText } from "../external-text-renderer.js";
import { isStrictDate } from "../strict-date.js";
import type { Journal } from "../types/api.js";
import { factsOf, type AccountScope, type StartFact } from "./account-facts.js";
import { parseLightyearDate, unknownLightyearTypes, type AccountStatementRow } from "./csv.js";
import { earlierDays } from "./earlier-records.js";
import { historyGap } from "./mcp-activity.js";
import { claimOf, legacyNumber, numberDigest } from "./numbers.js";
import { completeFrom, SETTLES_WITHIN } from "./settlement.js";

/**
 * The start line of a Lightyear account: the end of a day at which the owner has confirmed the USD held and its EUR value. These
 * tools never book a movement up to it, and everything before it is history. It is never worked out. A later one can always be
 * confirmed, which is the way out of anything that these tools cannot settle.
 */
export type AnyScope = Omit<AccountScope, "lightyear_account"> & { lightyear_account: string | undefined };

/** The start of the account. A file without the account's name belongs to the only account that has one here. */
export function startOf(scope: AnyScope): StartFact | undefined {
  const own = factsOf("start").filter(row => row.broker_account === scope.broker_account && row.broker_dimension_id === scope.broker_dimension_id && (scope.lightyear_account === undefined || row.lightyear_account === scope.lightyear_account));
  return own.length === 1 ? own[0] : undefined;
}

/**
 * The last day on which an entry of these tools, or a record of an earlier version, stands. `earlier`: only what does not say
 * itself what it books, as everything up to version 0.64. The start can never be before that day.
 */
export function lastEntryDay(journals: readonly Journal[], scope: AnyScope, only?: "earlier"): string | undefined {
  const isOn = (journal: Journal) => !journal.postings?.length || journal.postings.some(posting => isPosting(posting, scope.broker_account, scope.broker_dimension_id));
  return [...earlierDays(scope), ...journals.flatMap(journal => {
    const number = String(journal.document_number ?? "").trim();
    return !journal.is_deleted && journal.effective_date && (claimOf(number) || legacyNumber(number)) && !(only && numberDigest(number)) && isOn(journal) ? [journal.effective_date.slice(0, 10)] : [];
  })].sort().at(-1);
}

const money = (cents: number, currency: string) => `${(cents / 100).toFixed(2)} ${currency}`;

/** Why nothing is booked yet, and what the owner has to do. */
export function startMissing(rows: readonly AccountStatementRow[], last: string | undefined, through: string, monthly = false): string {
  const first = rows.map(row => parseLightyearDate(row.date)).sort()[0];
  const before = first === undefined ? through : addUtcDays(monthly ? first.slice(0, 7) + "-01" : first, -1);
  const as_of = last ?? (before < through ? before : through);
  return `This Lightyear account has no confirmed start yet, so nothing is booked. ` + (as_of > through
    ? `These tools booked entries dated up to ${as_of}, and the start has to be on that day or later. It can be confirmed from ${completeFrom(as_of)} on, when everything of that day has settled.`
    : `The owner confirms once what Lightyear held at the end of a day${last === undefined ? "" : ", here the last one with entries of these tools"}: run book_lightyear_fx_revaluation with mode "opening" and as_of ${as_of}, then repeat this preview. Movements up to that day are never booked by these tools.`);
}

export function rowName(row: AccountStatementRow): string {
  const date = parseLightyearDate(row.date);
  const type = unknownLightyearTypes([row]).count ? sandboxExternalText(row.type) : row.type;
  const ticker = /^[A-Z0-9][A-Z0-9._+:/-]{0,31}$/.test(row.ticker) ? row.ticker : sandboxExternalText(row.ticker);
  const currency = /^[A-Z]{3}$/.test(row.ccy) ? row.ccy : sandboxExternalText(row.ccy);
  const parts = [isStrictDate(date) ? date : sandboxExternalText(date), type, row.type === "Conversion" ? "" : ticker, money(Math.round(row.net_amount * 100), currency)];
  return `${sandboxExternalText(row.reference)} (${parts.filter(Boolean).join(" ")})`;
}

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
