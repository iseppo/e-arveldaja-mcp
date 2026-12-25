import type { Journal } from "../types/api.js";
import type { ApiContext } from "../tools/crud-tools.js";
import { HttpError } from "../http-client.js";
import { canonicalPoolPostings } from "./journal-evidence.js";
import { CostBasisError } from "./cost-basis.js";
import { dayDecision, isMcpReference, lightyearBookings, onBroker, SOURCE_NAMES, type BookingScope, type LightyearBooking, type LightyearSource } from "./day-source.js";
import type { AccountStatementRow } from "./csv.js";
import { extractDistributions } from "./distribution-extraction.js";
import { distributionTitle } from "./distribution-projection.js";
import { KNOWN_CASH_EQUIVALENT_TICKERS, normalizedCurrency } from "./fx.js";
import { extractTrades, tradeCashEur, tradeReservedConversionRefsWithFunding } from "./trade-extraction.js";
import type { TradeHistoryRow } from "./trade-history.js";
import type { TradesProjection } from "./trade-projection.js";
import type { UsdPoolRecord } from "./usd-pool.js";

const TITLE = /^Lightyear (Buy|Sell|Cash-Equivalent Sell): (\d+\.\d{6}) (\S+)/;
const FETCH_BUDGET = 200;

/** Why a source may not book a day (day-source.ts), with the way out. */
export interface ClosedDay { state: "code" | "other" | "both" | "hand"; ids: number[]; message: string }

/** A movement of the reading as this tool would book it: its journal title and signed cash in cents, in EUR and, when it stays in USD, in USD. */
export interface NamedRow { reference: string; date: string; title: string; eur?: number; usd?: number }
/** A journal, or one order inside a monthly journal, that may have booked such a movement. `eur`: signed cents on the broker account. */
export interface BookedCandidate { id: number; document_number: string; date: string; title: string; eur: () => Promise<number | undefined>; usd?: number }

export interface DayRule {
  /** Undefined when the current source may book this day. `byHand` false leaves out journals made by hand, for a day without rows. */
  closed(day: string, byHand?: boolean): Promise<ClosedDay | undefined>;
  /** Monthly journals that cover this day, whatever their source. */
  monthly(day: string): Promise<number[]>;
  /** Movements of the reading that the other source clearly booked, in a journal of their own or in a monthly journal. `valued`: EUR cents of movements that the reading itself does not value. */
  booked(valued?: ReadonlyMap<string, number>): Promise<Map<string, number>>;
}

/** The day rule over the books as they are now. A journal is read only when it decides a day and its number alone does not show the account. */
export function dayRule(params: {
  api: ApiContext;
  journals: readonly Journal[];
  history: readonly TradeHistoryRow[];
  records: readonly UsdPoolRecord[];
  scope: BookingScope;
  current: LightyearSource;
  /** Everything that was read, also what is not booked in this run. */
  reading: readonly AccountStatementRow[];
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
      const codes = [...new Set(sure.flatMap(booking => booking.code ?? []))].join(", ");
      return { state, ids, message: state === "code"
        ? `${day} is not booked: ${named} on the same broker account ${sure.length > 1 ? "were" : "was"} booked under Lightyear account ${codes}, not ${scope.lightyear_account}, and may already hold this movement. If it is the same account, pass lightyear_account ${codes}. If ${scope.lightyear_account} really is a second account, give it a separate broker dimension (broker_dimension_id).`
        : state === "other"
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
      const months = () => bookings.filter(booking => booking.code === undefined && booking.from !== booking.to && booking.from <= day && booking.to >= day);
      for (const booking of months()) if (!certain(booking)) await check(booking);
      return months().flatMap(booking => booking.id === null ? [] : [booking.id]);
    },
    booked: async (valued = new Map()) => {
      const coded = new Set(bookings.flatMap(booking => booking.code !== undefined && booking.id !== null ? [booking.id] : []));
      const usd = new Map(params.records.flatMap(record => record.record === "event" && record.journal_id !== null && !record.mixed_title ? [[record.journal_id, record.usd_cents] as const] : []));
      const candidates = params.journals.flatMap((journal): BookedCandidate[] => journal.is_deleted || typeof journal.id !== "number" || !journal.effective_date || !journal.title ? []
        : [{ id: journal.id, document_number: String(journal.document_number ?? "").trim(), date: journal.effective_date, title: journal.title, eur: () => journalBrokerCents(api, journal, scope), usd: usd.get(journal.id) }]);
      return bookedByOtherSource([...candidates, ...monthOrders(params.history, listed, scope)].filter(candidate => !coded.has(candidate.id)),
        movements(params.reading).map(row => ({ ...row, eur: valued.get(row.reference) ?? row.eur })));
    },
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
function monthOrders(history: readonly TradeHistoryRow[], live: ReadonlyMap<number | undefined, Journal>, scope: BookingScope): BookedCandidate[] {
  return history.flatMap(row => {
    const { journal_id, mixed_summary, monthly_summary } = row, journal = journal_id === null ? undefined : live.get(journal_id);
    if (!journal || journal.is_deleted || onBroker(row.postings, scope) === false) return [];
    const order = (member: { reference: string; date: string; quantity: number; ticker: string }, side: string, eur: number, usd?: number): BookedCandidate =>
      ({ id: journal.id!, document_number: `LY:${member.reference}`, date: member.date, title: `Lightyear ${side}: ${member.quantity.toFixed(6)} ${member.ticker}`, eur: async () => eur, usd });
    return mixed_summary?.rows.map(member => order(member, member.tradeType, member.postings.reduce((sum, [account, dimension, side, cents]) =>
      account !== scope.broker_account || (scope.broker_dimension_id !== undefined && dimension !== scope.broker_dimension_id) ? sum : side === "D" ? sum + cents : sum - cents, 0), member.pool?.usd_cents))
      ?? monthly_summary?.rows.map(member => order(member, "Buy", -Math.round(member.cash_eur * 100))) ?? [];
  });
}

/** Orders and income of a reading with the cash they move, paired as if nothing were booked yet. */
export function movements(reading: readonly AccountStatementRow[]): NamedRow[] {
  const rows = reading.map(({ used_by: _used, held_by: _held, kept_usd: _kept, ...row }, row_index) => ({ ...row, row_index }));
  const extraction = extractTrades(rows, { fundingTickers: KNOWN_CASH_EQUIVALENT_TICKERS });
  const income = extractDistributions(rows, tradeReservedConversionRefsWithFunding(rows, KNOWN_CASH_EQUIVALENT_TICKERS, extraction)).distributions;
  const cents = (amount: number | null) => amount === null ? undefined : Math.round(amount * 100);
  return [
    ...extraction.trades.map(trade => ({ reference: trade.reference, date: trade.date, title: `Lightyear ${trade.type}: ${trade.quantity.toFixed(6)} ${trade.ticker}`, eur: cents(tradeCashEur(trade)),
      ...(trade.pool ? { usd: trade.type === "Buy" ? -trade.pool.pool_usd_cents : trade.pool.pool_usd_cents } : {}) })),
    ...income.map(row => ({ reference: row.reference, date: row.date, title: distributionTitle(row), eur: cents(row.net_eur), ...(normalizedCurrency(row.currency) === "USD" ? { usd: cents(rows[row.row_index]!.net_amount) } : {}) })),
  ];
}

/**
 * Movements that the other source clearly booked: a journal of that day with the same title and the same cash. One journal
 * covers one movement. With fewer journals than equal movements none is recognised, because nothing shows which one is booked.
 * It only decides whether a row of a day that is closed anyway is named as missing. Never a reason to book or to pair anything.
 */
export async function bookedByOtherSource(candidates: readonly BookedCandidate[], rows: readonly NamedRow[]): Promise<Map<string, number>> {
  const found = new Map<string, number>(), used = new Set<BookedCandidate>();
  const keyOf = (mcp: boolean, date: string, title: string) => JSON.stringify([mcp, date.slice(0, 10), titleKey(title)]);
  const groups = new Map<string, { key: string; rows: NamedRow[] }>(), byKey = new Map<string, BookedCandidate[]>();
  for (const row of rows) {
    const key = keyOf(!isMcpReference(row.reference), row.date, row.title), group = JSON.stringify([key, row.eur ?? null, row.usd ?? null]);
    groups.set(group, { key, rows: [...(groups.get(group)?.rows ?? []), row] });
    byKey.set(key, []);
  }
  for (const candidate of candidates) {
    if (/^(?:LY:|[A-Z]{2}-)/.test(candidate.document_number)) byKey.get(keyOf(isMcpReference(candidate.document_number), candidate.date, candidate.title))?.push(candidate);
  }
  for (const { key, rows: equal } of groups.values()) {
    const { eur, usd } = equal[0]!, same: BookedCandidate[] = [];
    for (const candidate of byKey.get(key)!) {
      if (!used.has(candidate) && ((usd !== undefined && candidate.usd === usd) || (eur !== undefined && await candidate.eur() === eur))) same.push(candidate);
    }
    if (same.length < equal.length) continue;
    equal.forEach((row, index) => { found.set(row.reference, same[index]!.id); used.add(same[index]!); });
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
