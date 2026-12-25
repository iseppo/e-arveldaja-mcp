import type { Journal } from "../types/api.js";
import { addUtcDays } from "../date-utils.js";
import { monthEnd } from "./monthly-buys.js";
import type { TradeHistoryRow } from "./trade-history.js";
import type { UsdPoolRecord } from "./usd-pool.js";

export type LightyearSource = "csv" | "mcp";
export const SOURCE_NAMES: Record<LightyearSource, string> = { csv: "the Account Statement CSV", mcp: "Lightyear MCP activity" };

const MCP_REF = /^(?:LY:)?[A-Z]{2}-MCP-/;
export function isMcpReference(reference: string): boolean {
  return MCP_REF.test(reference);
}

/** A live booking of Lightyear movements. `from` to `to` are the UTC days it covers: one day, or the whole month of a monthly journal. */
export interface LightyearBooking {
  /** Null when only a saved record shows it. */
  id: number | null;
  reference: string;
  /** `hand`: a journal on the broker account that carries no Lightyear reference. */
  source: LightyearSource | "hand";
  from: string;
  to: string;
  /** Only its number says that it belongs to this account. Its postings must be read before it decides anything. */
  unverified?: true;
}

export interface BookingScope {
  /** Lightyear account code. Undefined when the statement does not name it. */
  lightyear_account: string | undefined;
  broker_account: number;
  broker_dimension_id?: number;
}

const MONTH_REF = /^MONTH:([A-Za-z0-9]+):(\d{4}-\d{2})$/;
/** Deposits and withdrawals say nothing about the source. */
const NEUTRAL_REF = /^(?:DT|WL)-/;
const LEGACY_REF = /^(?:OR|CN|IN|RW|DD|DT|WL)-/;
/** Journals that other documents make: a bank transfer to Lightyear, an invoice, the opening balance, the year-end close. */
const OTHER_OPERATIONS: ReadonlySet<string> = new Set(["TRANSACTION", "INITIAL", "YEAR_CLOSING", "SALE_INVOICE", "PURCHASE_INVOICE"]);

/** Whether postings touch the broker account (and its dimension) of the scope. Undefined without postings. */
export function onBroker(postings: ReadonlyArray<{ accounts_id: number; accounts_dimensions_id?: number | null; is_deleted?: boolean }> | undefined, scope: BookingScope): boolean | undefined {
  if (!postings?.length) return undefined;
  return postings.some(posting => posting.is_deleted !== true && posting.accounts_id === scope.broker_account &&
    (scope.broker_dimension_id === undefined || posting.accounts_dimensions_id === scope.broker_dimension_id));
}

/**
 * Live bookings of one Lightyear account, from the journals (registered or draft), the saved claims and the USD pool log.
 * A deleted journal does not count, nor does what was saved with it. A reference in Lightyear's own form without `-MCP-`
 * comes from the CSV. A monthly journal's source is known from its claim, else it is the CSV.
 */
export function lightyearBookings(journals: readonly Journal[], history: readonly TradeHistoryRow[], records: readonly UsdPoolRecord[], scope: BookingScope): LightyearBooking[] {
  const live = new Map(journals.flatMap(journal => !journal.is_deleted && typeof journal.id === "number" ? [[journal.id, journal] as const] : []));
  const bookings: LightyearBooking[] = [];
  const known = new Set<number>();
  const ofAccount = (account: string | undefined) => !account || scope.lightyear_account === undefined || account.toUpperCase() === scope.lightyear_account;
  const add = (id: number | null, reference: string, source: LightyearSource, from: string, to = from) => {
    if (id !== null) known.add(id);
    if (!NEUTRAL_REF.test(reference)) bookings.push({ id, reference, source, from, to });
  };
  const source = (reference: string): LightyearSource => isMcpReference(reference) ? "mcp" : "csv";
  for (const row of history) {
    if (row.journal_id !== null && !live.has(row.journal_id)) continue;
    if (!ofAccount(row.lightyear_account ?? row.mixed_summary?.lightyear_account ?? row.monthly_summary?.lightyear_account) || onBroker(row.postings, scope) === false) {
      if (row.journal_id !== null) known.add(row.journal_id);
      continue;
    }
    if (row.kind === "Mixed") add(row.journal_id, row.reference, row.mixed_summary?.source === "lightyear_mcp" ? "mcp" : "csv", `${row.date.slice(0, 7)}-01`, row.date);
    else if (row.kind === "Monthly") add(row.journal_id, row.reference, "csv", `${row.date.slice(0, 7)}-01`, row.date);
    else add(row.journal_id, row.reference, source(row.reference), row.date);
  }
  for (const record of records) {
    if (record.record !== "event" || (record.journal_id !== null && (known.has(record.journal_id) || !live.has(record.journal_id)))) continue;
    const key = record.pool_key;
    if (!ofAccount(key.lightyear_account) || key.broker_account !== scope.broker_account || (scope.broker_dimension_id !== undefined && key.broker_dimension_id !== scope.broker_dimension_id)) {
      if (record.journal_id !== null) known.add(record.journal_id);
      continue;
    }
    const day = record.effective_date ?? addUtcDays("1970-01-01", Math.floor(record.ts / 86_400)), month = day.slice(0, 7);
    // A member of a month whose claim cannot be read still shows the month's source.
    if (record.mixed_title) add(record.journal_id, record.document_number.replace(/^LY:/, ""), source(record.ref), `${month}-01`, monthEnd(month));
    else add(record.journal_id, record.ref, source(record.ref), day);
  }
  for (const journal of live.values()) {
    if (known.has(journal.id!) || !journal.effective_date) continue;
    const number = String(journal.document_number ?? "").trim(), reference = number.replace(/^LY:/, ""), day = journal.effective_date.slice(0, 10);
    const here = onBroker(journal.postings, scope);
    if (here === false || number.startsWith("LY-FX:") || NEUTRAL_REF.test(reference)) continue;
    const booking = { id: journal.id!, reference: reference || String(journal.id), ...(here ? {} : { unverified: true as const }) };
    const month = number.startsWith("LY:") ? MONTH_REF.exec(reference) : null;
    if (month) {
      if (scope.lightyear_account !== undefined && month[1]!.toUpperCase() !== scope.lightyear_account) continue;
      bookings.push({ ...booking, source: "csv", from: `${month[2]}-01`, to: monthEnd(month[2]!) });
    } else if (number.startsWith("LY:") || LEGACY_REF.test(number)) {
      bookings.push({ ...booking, source: source(number), from: day, to: day });
    } else if (!OTHER_OPERATIONS.has(journal.operation_type ?? "")) {
      bookings.push({ ...booking, source: "hand", from: day, to: day });
    }
  }
  return bookings;
}

export interface DayDecision {
  /** `open`: the source may book this day. `other`: the day belongs to the other source. `both`: both have booked on it. `hand`: a journal without a Lightyear reference is on it. */
  state: "open" | "other" | "both" | "hand";
  /** The bookings that decided it. */
  by: LightyearBooking[];
}

/**
 * The one rule for two sources of the same movements: a day belongs to the source of the first live booking on or after it, and
 * without one either source may book it. A day with bookings of both belongs to neither, and so does a month that has a
 * monthly journal of one source and any booking of the other. A journal made by hand closes only its own day, and only for
 * MCP: the CSV compares its rows with such journals itself.
 */
export function dayDecision(day: string, current: LightyearSource, bookings: readonly LightyearBooking[]): DayDecision {
  const later = bookings.filter(booking => booking.source !== "hand" && booking.to >= day);
  let owner: LightyearBooking[] = [];
  if (later.some(booking => booking.source !== current)) {
    const on = later.filter(booking => booking.from <= day);
    const months = on.filter(booking => booking.from !== booking.to);
    const beside = bookings.filter(booking => booking.source !== "hand" && months.some(month => month.source !== booking.source && booking.to >= month.from && booking.from <= month.to));
    const first = later.reduce((min, booking) => booking.from < min ? booking.from : min, later[0]!.from);
    const by = beside.length ? [...months, ...beside] : on.length ? on : later.filter(booking => booking.from === first);
    if (new Set(by.map(booking => booking.source)).size > 1) return { state: "both", by };
    if (by[0]!.source !== current) return { state: "other", by };
    owner = by;
  }
  const hand = current === "mcp" ? bookings.filter(booking => booking.source === "hand" && booking.from === day) : [];
  return hand.length ? { state: "hand", by: hand } : { state: "open", by: owner };
}
