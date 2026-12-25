import type { Journal } from "../types/api.js";
import type { ApiContext } from "../tools/crud-tools.js";
import { HttpError } from "../http-client.js";
import { findDuplicatePostingsInJournals } from "../bank-posting-duplicate-guard.js";
import { canonicalPoolPostings } from "./journal-evidence.js";
import { CostBasisError } from "./cost-basis.js";
import { dayDecision, lightyearBookings, onBroker, SOURCE_NAMES, type BookingScope, type LightyearBooking, type LightyearSource } from "./day-source.js";
import { parseLightyearDate, type AccountStatementRow } from "./csv.js";
import { extractDistributions } from "./distribution-extraction.js";
import { distributionTitle } from "./distribution-projection.js";
import { normalizedCurrency } from "./fx.js";
import { SETTLEMENT_DAYS } from "./mcp-activity.js";
import { extractTrades, tradeCashEur, tradeReservedConversionRefs } from "./trade-extraction.js";
import { rowOutcomes, type BookedEntry, type ReadingRow, type RowOutcomes } from "./row-outcomes.js";
import { withLoggedReferences } from "./statement-events.js";
import type { TradeHistoryRow } from "./trade-history.js";
import { extractPoolConversions } from "./trade-valuation.js";
import type { TradesProjection } from "./trade-projection.js";
import type { UsdPoolRecord } from "./usd-pool.js";

const TITLE = /^Lightyear (Buy|Sell|Cash-Equivalent Sell): (\d+\.\d{6}) (\S+)/;
const FETCH_BUDGET = 200;

/** Why a source may not book a day (day-source.ts), with the way out. */
export interface ClosedDay { state: "code" | "other" | "both" | "hand"; ids: number[]; message: string }

/** A planned row and the signed cents that a journal made by hand could show for it on the broker account. */
export interface HandCandidate { reference: string; date: string; cents: readonly number[] }
/** `ids` is empty when the journals could not all be read. */
export interface HeldByHand { ids: number[]; message: string }

export interface DayRule {
  /** Undefined when the current source may book this day. `byHand` false leaves out journals made by hand, for a day without rows. */
  closed(day: string, byHand?: boolean): Promise<ClosedDay | undefined>;
  /** Monthly journals that cover this day, whatever their source. */
  monthly(day: string): Promise<number[]>;
  /** Journals made by hand that may book these planned rows, by reference. Between rows of one amount nothing shows which one it is, so it holds them all. */
  byHand(rows: readonly HandCandidate[]): Promise<Map<string, HeldByHand>>;
  /** What became of every row of the reading (row-outcomes.ts). */
  outcomes(): Promise<RowOutcomes>;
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
  /** The first day of which every movement was read. Undefined when that is so for all of them. */
  readFrom?: string;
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
      if (journal?.postings?.length) listed.set(booking.id!, journal);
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
        ? `${day} belongs to ${SOURCE_NAMES[current === "csv" ? "mcp" : "csv"]}: ${named} came from it and book this or a later day. Nothing of ${day} is booked from ${SOURCE_NAMES[current]}. Book this day from ${SOURCE_NAMES[current === "csv" ? "mcp" : "csv"]}. ${exit}`
        : state === "both"
          ? `${day} belongs to neither Lightyear source, because both have booked on ${[...new Set(sure.map(booking => booking.from === booking.to ? booking.from : booking.from.slice(0, 7)))].sort().join(", ")} (${named}). Compare this row with those journals. ${exit}`
          : `On ${day} ${named} on the Lightyear broker account has no Lightyear reference, so it may already book this row. Compare the two. ${exit}` };
    }
  };
  const days = new Map<string, Promise<ClosedDay | undefined>>();
  let outcomes: Promise<RowOutcomes> | undefined;
  const result: DayRule = {
    closed: (day, byHand = true) => { const key = day + byHand, known = days.get(key) ?? decide(day, byHand); days.set(key, known); return known; },
    monthly: async day => {
      const months = () => bookings.filter(booking => booking.code === undefined && booking.from !== booking.to && booking.from <= day && booking.to >= day);
      for (const booking of months()) if (!certain(booking)) await check(booking);
      return months().flatMap(booking => booking.id === null ? [] : [booking.id]);
    },
    byHand: async rows => {
      const found = new Map<string, HeldByHand>(), { broker_account } = scope;
      if (broker_account === undefined) return found;
      const distance = (row: HandCandidate, booking: LightyearBooking) => (Date.parse(booking.from) - Date.parse(row.date)) / 86_400_000;
      const isNear = (row: HandCandidate, booking: LightyearBooking) => distance(row, booking) >= -1 && distance(row, booking) <= SETTLEMENT_DAYS;
      const near = bookings.filter(booking => booking.source === "hand" && rows.some(row => isNear(row, booking)));
      let budget = FETCH_BUDGET;
      for (const booking of near) if (!checked.has(booking) && (listed.get(booking.id!)?.postings?.length || budget-- > 0)) await check(booking);
      for (const row of rows) {
        const moves: LightyearBooking[] = [], unread: LightyearBooking[] = [];
        for (const booking of near) {
          if (!bookings.includes(booking) || !isNear(row, booking)) continue;
          const journal = listed.get(booking.id!), suspects = journal?.postings?.length ? row.cents.flatMap(cents => findDuplicatePostingsInJournals([journal],
            { accountId: broker_account, dimensionId: scope.broker_dimension_id ?? null, amount: Math.abs(cents) / 100, direction: cents < 0 ? "C" : "D", date: row.date },
            { windowDays: SETTLEMENT_DAYS, amountTolerance: 0.005, includeUnregistered: true })) : [];
          if (suspects.some(suspect => suspect.amount !== null)) moves.push(booking);
          else if (!journal?.postings?.length || suspects.length) unread.push(booking);
        }
        const named = (list: readonly LightyearBooking[]) => list.slice(0, 10).map(booking => `${booking.id} (${booking.from})`).join(", ");
        const ids = (list: readonly LightyearBooking[]) => list.map(booking => booking.id!).sort((x, y) => x - y);
        if (moves.length) found.set(row.reference, { ids: ids(moves), message: `Journal ${named(moves)} has no Lightyear reference, but moves the same amount on the broker account, so it may already book this row. If it does, set its document_number to LY: followed by this row's reference. If it books another row, set that row's reference. If it is unrelated, book this row by hand with create_journal and that document_number.` });
        else if (unread.length) found.set(row.reference, { ids: ids(unread), message: `Journal ${named(unread)} on or near this day has no Lightyear reference and its amounts could not be read, so it is not known whether it books this row. Compare the two, or try again later.` });
      }
      return found;
    },
    outcomes: () => outcomes ??= (async () => {
      const coded = new Set(bookings.flatMap(booking => booking.code !== undefined && booking.id !== null ? [booking.id] : []));
      const events = params.records.flatMap(record => record.record === "event" && poolOf(record, scope) ? [record] : []), pool = new Map(events.map(event => [event.ref, event]));
      const entries = params.journals.flatMap((journal): BookedEntry[] => journal.is_deleted || typeof journal.id !== "number" || !journal.effective_date || !journal.title || onBroker(journal.postings, scope) === false ? []
        : [{ id: journal.id, reference: String(journal.document_number ?? "").trim().replace(/^LY:/, ""), date: journal.effective_date, title: titleKey(journal.title), eur: once(() => journalBrokerCents(api, journal, scope)) }]);
      // The USD pool names the same movement as the source that booked it.
      const renamed = withLoggedReferences([...params.reading], params.records, scope.lightyear_account);
      const names = new Map(params.reading.map((row, index) => [row.reference, renamed[index]!.reference]));
      const found = await rowOutcomes({
        rows: readingRows(renamed).map(row => params.readFrom !== undefined && row.date < params.readFrom ? { ...row, alone: true } : row),
        journals: params.journals, history: params.history, events: events.filter(event => event.state === "committed"), closed: result.closed,
        entries: [...entries, ...monthOrders(params.history, listed, scope)].filter(entry => !coded.has(entry.id) && /^[A-Z]{2}-/.test(entry.reference))
          .map(entry => { const event = pool.get(entry.reference); return event ? { ...entry, pool: event } : entry; }),
      });
      return { ...found, of: reference => found.of(names.get(reference) ?? reference) };
    })(),
  };
  return result;
}

const once = <T>(read: () => Promise<T>) => { let value: Promise<T> | undefined; return () => value ??= read(); };
const poolOf = ({ pool_key: key }: UsdPoolRecord, scope: BookingScope) => (scope.broker_account === undefined || key.broker_account === scope.broker_account) &&
  (scope.broker_dimension_id === undefined || key.broker_dimension_id === scope.broker_dimension_id) && (scope.lightyear_account === undefined || key.lightyear_account === scope.lightyear_account);

function brokerCents(postings: Journal["postings"], journal: Pick<Journal, "id" | "cl_currencies_id">, scope: Pick<BookingScope, "broker_account" | "broker_dimension_id">): number {
  let net = 0;
  for (const posting of canonicalPoolPostings(postings, journal)) {
    if (scope.broker_account !== undefined && posting.accounts_id !== scope.broker_account) continue;
    if (scope.broker_dimension_id !== undefined && posting.accounts_dimensions_id !== scope.broker_dimension_id) continue;
    net += posting.type === "D" ? posting.amount_cents : -posting.amount_cents;
  }
  return net;
}

/** Broker cash the journal moves; undefined when it cannot be read. */
export async function journalBrokerCents(api: ApiContext, journal: Journal, scope: Pick<BookingScope, "broker_account" | "broker_dimension_id">): Promise<number | undefined> {
  try {
    const detail = journal.postings?.length ? journal : await api.journals.get(journal.id!);
    return detail?.postings?.length ? brokerCents(detail.postings, detail, scope) : undefined;
  } catch (error) {
    if (!(error instanceof HttpError || error instanceof CostBasisError)) throw error;
    return undefined;
  }
}

/** Side, quantity and ticker of a trade title this tool writes; any other title as it is. */
function titleKey(title: string): string {
  const match = TITLE.exec(title);
  return match ? [match[1] === "Buy" ? "Buy" : "Sell", match[2], match[3]].join("|") : title.trim();
}

/** The orders inside live monthly journals, each as if it had its own journal. */
function monthOrders(history: readonly TradeHistoryRow[], live: ReadonlyMap<number | undefined, Journal>, scope: BookingScope): BookedEntry[] {
  return history.flatMap(row => {
    const { journal_id, mixed_summary, monthly_summary } = row, journal = journal_id === null ? undefined : live.get(journal_id);
    if (!journal || journal.is_deleted || onBroker(row.postings, scope) === false) return [];
    const order = (member: { reference: string; date: string; quantity: number; ticker: string }, side: string, eur: number): BookedEntry =>
      ({ id: journal.id!, reference: member.reference, date: member.date, title: titleKey(`Lightyear ${side}: ${member.quantity.toFixed(6)} ${member.ticker}`), eur: async () => eur, member: true });
    return mixed_summary?.rows.map(member => order(member, member.tradeType, member.postings.reduce((sum, [account, dimension, side, cents]) =>
      (scope.broker_account !== undefined && account !== scope.broker_account) || (scope.broker_dimension_id !== undefined && dimension !== scope.broker_dimension_id) ? sum : side === "D" ? sum + cents : sum - cents, 0)))
      ?? monthly_summary?.rows.map(member => order(member, "Buy", -Math.round(member.cash_eur * 100))) ?? [];
  });
}

/** Every movement of a reading once, with the cash it moves. */
function readingRows(reading: readonly AccountStatementRow[]): ReadingRow[] {
  const rows = reading.map((row, row_index) => ({ ...row, row_index }));
  const extraction = extractTrades(rows);
  const income = extractDistributions(rows, tradeReservedConversionRefs(rows, extraction)).distributions;
  const cents = (amount: number | null) => amount === null ? undefined : Math.round(amount * 100);
  const isUsd = (currency: string) => normalizedCurrency(currency) === "USD";
  const known = [
    ...extraction.trades.map((trade): ReadingRow => ({ reference: trade.reference, date: trade.date, kind: trade.cash_equivalent && isUsd(trade.ccy) ? "none" : "trade",
      title: titleKey(`Lightyear ${trade.type}: ${trade.quantity.toFixed(6)} ${trade.ticker}`), eur: cents(tradeCashEur(trade)),
      ...(trade.pool ? { usd: trade.type === "Buy" ? -trade.pool.pool_usd_cents : trade.pool.pool_usd_cents } : {}) })),
    ...income.map((row): ReadingRow => ({ reference: row.reference, date: row.date, kind: "income", title: distributionTitle(row), eur: cents(row.net_eur), ...(isUsd(row.currency) ? { usd: cents(rows[row.row_index]!.net_amount) } : {}) })),
    ...extractPoolConversions(rows).map(({ reference, date, usd_cents, eur_cents, review_reason }): ReadingRow => ({ reference, date, ...(review_reason ? { kind: "other" } : { kind: "conversion", usd: usd_cents, eur: eur_cents }) })),
  ];
  const seen = new Set(known.map(row => row.reference));
  return [...known, ...rows.filter(row => !seen.has(row.reference)).map((row): ReadingRow => ({ reference: row.reference, date: parseLightyearDate(row.date), kind: (row.type === "Deposit" || row.type === "Withdrawal") && !isUsd(row.ccy) ? "none" : "other" }))];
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
