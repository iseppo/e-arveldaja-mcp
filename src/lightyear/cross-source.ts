import type { Journal } from "../types/api.js";
import type { ApiContext } from "../tools/crud-tools.js";
import { HttpError } from "../http-client.js";
import { canonicalPoolPostings } from "./journal-evidence.js";
import { CostBasisError } from "./cost-basis.js";
import { dayDecision, isMcpReference, lightyearBookings, onBroker, SOURCE_NAMES, type BookingScope, type LightyearBooking, type LightyearSource } from "./day-source.js";
import type { TradeHistoryRow } from "./trade-history.js";
import type { TradesProjection } from "./trade-projection.js";
import type { UsdPoolRecord } from "./usd-pool.js";

const TITLE = /^Lightyear (Buy|Sell|Cash-Equivalent Sell): (\d+\.\d{6}) (\S+)/;
const FETCH_BUDGET = 200;

/** Why a source may not book a day (day-source.ts), with the way out. */
export interface ClosedDay { state: "other" | "both" | "hand"; ids: number[]; message: string }

/** A movement as this tool would name it in a journal title. */
export interface NamedRow { reference: string; date: string; title: string }

export interface DayRule {
  /** Undefined when the current source may book this day. `byHand` false leaves out journals made by hand, for a day without rows. */
  closed(day: string, byHand?: boolean): Promise<ClosedDay | undefined>;
  /** Monthly journals that cover this day, whatever their source. */
  monthly(day: string): Promise<number[]>;
  /** Rows that the other source clearly booked, in a journal of their own or in a monthly journal. */
  booked(rows: ReadonlyArray<NamedRow>): Map<string, number>;
}

/** The day rule over the books as they are now. A journal is read only when it decides a day and its number alone does not show the account. */
export function dayRule(params: {
  api: ApiContext;
  journals: readonly Journal[];
  history: readonly TradeHistoryRow[];
  records: readonly UsdPoolRecord[];
  scope: BookingScope;
  current: LightyearSource;
  /** A journal that only moves money between the company's own accounts. */
  isTransfer: (journal: Journal) => Promise<boolean>;
}): DayRule {
  const { api, scope, current } = params;
  const listed = new Map(params.journals.map(journal => [journal.id, journal]));
  let bookings = lightyearBookings(params.journals, params.history, params.records, scope);
  const checked = new Set<LightyearBooking>();
  /** Reads one journal. It stays when it books on this account or cannot be read. */
  const check = async (booking: LightyearBooking) => {
    checked.add(booking);
    let journal = listed.get(booking.id!);
    if (!journal?.postings?.length) {
      try { journal = await api.journals.get(booking.id!); }
      catch (error) { if (!(error instanceof HttpError)) throw error; }
    }
    if (onBroker(journal?.postings, scope) === false || (booking.source === "hand" && journal?.postings?.length && await params.isTransfer(journal))) bookings = bookings.filter(other => other !== booking);
  };
  const certain = (booking: LightyearBooking) => checked.has(booking) || (!booking.unverified && booking.source !== "hand");
  const decide = async (day: string, byHand: boolean): Promise<ClosedDay | undefined> => {
    for (;;) {
      const { state, by } = dayDecision(day, current, byHand ? bookings : bookings.filter(booking => booking.source !== "hand"));
      const sources = [...new Set(by.map(booking => booking.source))];
      const doubt = sources.filter(source => !by.some(booking => booking.source === source && certain(booking))).map(source => by.find(booking => booking.source === source)!);
      if (doubt.length) { for (const booking of doubt) await check(booking); continue; }
      if (state === "open") return undefined;
      const sure = by.filter(certain), ids = [...new Set(sure.flatMap(booking => booking.id === null ? [] : [booking.id]))].sort((a, b) => a - b);
      const named = ids.length ? `journal(s) ${ids.slice(0, 10).join(", ")}` : `saved booking LY:${sure[0]!.reference}`;
      const exit = "If it is missing there, book it by hand with create_journal and document_number LY: followed by its reference.";
      return { state, ids, message: state === "other"
        ? `${day} belongs to ${SOURCE_NAMES[current === "csv" ? "mcp" : "csv"]}: ${named} came from it and book this or a later day. Nothing of ${day} is booked from ${SOURCE_NAMES[current]}. Book this day from ${SOURCE_NAMES[current === "csv" ? "mcp" : "csv"]}.`
        : state === "both"
          ? `${day} belongs to neither Lightyear source, because both have booked on ${[...new Set(sure.map(booking => booking.from === booking.to ? booking.from : booking.from.slice(0, 7)))].sort().join(", ")} (${named}). Compare this row with those journals. ${exit}`
          : `On ${day} ${named} on the Lightyear broker account has no Lightyear reference, so it may already book this row. Compare the two. ${exit}` };
    }
  };
  const days = new Map<string, Promise<ClosedDay | undefined>>();
  return {
    closed: (day, byHand = true) => { const key = day + byHand, known = days.get(key) ?? decide(day, byHand); days.set(key, known); return known; },
    monthly: async day => {
      const months = () => bookings.filter(booking => booking.from !== booking.to && booking.from <= day && booking.to >= day);
      for (const booking of months()) if (!certain(booking)) await check(booking);
      return months().flatMap(booking => booking.id === null ? [] : [booking.id]);
    },
    booked: rows => bookedByOtherSource([...params.journals, ...monthOrders(params.history, listed)], rows),
  };
}

function brokerCents(postings: Journal["postings"], journal: Pick<Journal, "id" | "cl_currencies_id">, scope: { broker_account: number; broker_dimension_id?: number }): number {
  let net = 0;
  for (const posting of canonicalPoolPostings(postings, journal)) {
    if (posting.accounts_id !== scope.broker_account) continue;
    if (scope.broker_dimension_id !== undefined && posting.accounts_dimensions_id !== scope.broker_dimension_id) continue;
    net += posting.type === "D" ? posting.amount_cents : -posting.amount_cents;
  }
  return net;
}

/** Broker cash the journal moves; undefined when it cannot be read. */
export async function journalBrokerCents(api: ApiContext, journal: Journal, scope: { broker_account: number; broker_dimension_id?: number }): Promise<number | undefined> {
  try {
    const detail = journal.postings?.length ? journal : await api.journals.get(journal.id!);
    return detail?.postings?.length ? brokerCents(detail.postings, detail, scope) : undefined;
  } catch (error) {
    if (!(error instanceof HttpError || error instanceof CostBasisError)) throw error;
    return undefined;
  }
}

/** The closed days among these, by day. */
export async function closedDays(rule: DayRule, dates: Iterable<string>): Promise<Map<string, ClosedDay>> {
  const closed = new Map<string, ClosedDay>();
  for (const date of new Set(dates)) { const day = await rule.closed(date); if (day) closed.set(date, day); }
  return closed;
}

/** Side, quantity and ticker of a trade title this tool writes; any other title as it is. */
function titleKey(title: string): string {
  const match = TITLE.exec(title);
  return match ? [match[1] === "Buy" ? "Buy" : "Sell", match[2], match[3]].join("|") : title.trim();
}

/** The orders inside live monthly journals, each as if it had its own journal. */
function monthOrders(history: readonly TradeHistoryRow[], live: ReadonlyMap<number | undefined, Journal>) {
  return history.flatMap(({ journal_id, mixed_summary, monthly_summary }) => {
    const journal = journal_id === null ? undefined : live.get(journal_id);
    if (!journal || journal.is_deleted) return [];
    const orders = mixed_summary?.rows ?? monthly_summary?.rows.map(row => ({ ...row, tradeType: "Buy" })) ?? [];
    return orders.map(({ reference, date, tradeType, quantity, ticker }) => ({ id: journal.id, document_number: `LY:${reference}`, effective_date: date, title: `Lightyear ${tradeType}: ${quantity.toFixed(6)} ${ticker}` }));
  });
}

/**
 * Rows that the other source clearly booked: on that day it has as many entries with this title as there are rows. It only
 * decides whether a row of a day that is closed anyway is named as missing. Never a reason to book or to pair anything.
 */
export function bookedByOtherSource(journals: ReadonlyArray<Pick<Journal, "id" | "document_number" | "effective_date" | "title" | "is_deleted">>, rows: ReadonlyArray<NamedRow>): Map<string, number> {
  const found = new Map<string, number>(), groups = new Map<string, Array<{ reference: string }>>();
  const keyOf = (mcp: boolean, date: string, title: string) => JSON.stringify([mcp, date.slice(0, 10), titleKey(title)]);
  for (const row of rows) {
    const key = keyOf(!isMcpReference(row.reference), row.date, row.title);
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  const ids = new Map<string, number[]>();
  for (const journal of journals) {
    const number = String(journal.document_number ?? "").trim();
    if (journal.is_deleted || typeof journal.id !== "number" || !journal.effective_date || !journal.title || !/^(?:LY:|[A-Z]{2}-)/.test(number)) continue;
    const key = keyOf(isMcpReference(number), journal.effective_date, journal.title);
    if (groups.has(key)) ids.set(key, [...(ids.get(key) ?? []), journal.id]);
  }
  for (const [key, group] of groups) {
    const same = ids.get(key) ?? [];
    if (same.length === group.length) group.forEach((row, index) => found.set(row.reference, same[index]!));
  }
  return found;
}

/**
 * Turn commands into rows held for review. A cost_basis plan or a USD-pool command cannot drop one order without
 * changing later positions, so those refuse.
 */
export function holdTradeCommands(projection: TradesProjection, holds: ReadonlyMap<string, { message: string; ids: number[] }>): void {
  if (!holds.size) return;
  const touched = projection.commands.find(command => holds.has(command.reference) && (projection.cost_basis || command.poolEvent || command.pool));
  if (touched) throw new CostBasisError(`${holds.get(touched.reference)!.message} Positions or the USD pool cannot be carried past it. Start the period after the trades already booked, or reconcile them first.`);
  projection.planned = projection.planned.map(entry => {
    const hold = entry.kind === "command" ? holds.get(entry.command.reference) : undefined;
    return entry.kind === "command" && hold
      ? { kind: "result" as const, row: { ...entry.command.resultRow, status: "skipped", skip_reason: hold.message, candidate_journal_ids: hold.ids } } : entry;
  });
  projection.commands = projection.commands.filter(command => !holds.has(command.reference));
  projection.newEntries -= holds.size;
  projection.warnings.push(`${holds.size} trade(s) held. See skip_reason and candidate_journal_ids.`);
}

/**
 * Journals that show which frequency a month of one Lightyear account was
 * booked with: monthly = `LY:MONTH:<account>:<YYYY-MM>`; per trade = order or
 * conversion journals (`LY:OR-…`, `OR-…`, `LY:CN-…`) dated in the month that
 * post to the broker account (and dimension when given). A journal whose
 * postings cannot be read is reported as unverified, never assumed absent.
 * `byNumber` counts every such numbered journal as per trade (also unreadable
 * ones and ones without a broker posting) unless it posts to the broker
 * account under another dimension, i.e. clearly another Lightyear account.
 */
export async function frequencyJournals(params: {
  api: ApiContext;
  journals: readonly Journal[];
  lightyearAccount: string;
  target: { broker_account: number; broker_dimension_id?: number };
  /** Inclusive month range (YYYY-MM). */
  fromMonth: string;
  throughMonth: string;
  byNumber?: boolean;
}): Promise<{ monthly: Map<string, number[]>; per_trade: Map<string, number[]>; unverified: number[] }> {
  const monthly = new Map<string, number[]>();
  const perTrade = new Map<string, number[]>();
  const unverified: number[] = [];
  const add = (map: Map<string, number[]>, month: string, id: number) => map.set(month, [...(map.get(month) ?? []), id]);
  const prefix = `LY:MONTH:${params.lightyearAccount.toUpperCase()}:`;
  let budget = FETCH_BUDGET;
  for (const journal of params.journals) {
    if (journal.is_deleted || typeof journal.id !== "number") continue;
    const number = String(journal.document_number ?? "").trim();
    if (number.startsWith(prefix)) {
      const month = number.slice(prefix.length);
      if (month >= params.fromMonth && month <= params.throughMonth) add(monthly, month, journal.id);
      continue;
    }
    const month = journal.effective_date?.slice(0, 7) ?? "";
    if (!/^(?:LY:)?(?:OR|CN)-/.test(number) || month < params.fromMonth || month > params.throughMonth) continue;
    let detail: Journal | undefined = journal.postings?.length ? journal : undefined;
    if (!detail && budget-- > 0) {
      try {
        const fetched = await params.api.journals.get(journal.id);
        if (fetched?.id === journal.id && fetched.postings?.length) detail = fetched;
      } catch (error) {
        if (!(error instanceof HttpError)) throw error;
      }
    }
    if (!detail) {
      if (params.byNumber) add(perTrade, month, journal.id);
      else unverified.push(journal.id);
      continue;
    }
    const onBroker = detail.postings.filter(posting => posting.is_deleted !== true && posting.accounts_id === params.target.broker_account);
    const touches = onBroker.some(posting => params.target.broker_dimension_id === undefined || posting.accounts_dimensions_id === params.target.broker_dimension_id);
    if (touches || (params.byNumber && onBroker.length === 0)) add(perTrade, month, journal.id);
  }
  return { monthly, per_trade: perTrade, unverified };
}
