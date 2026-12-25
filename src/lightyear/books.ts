import type { Journal } from "../types/api.js";
import type { ApiContext } from "../tools/crud-tools.js";
import { addUtcDays } from "../date-utils.js";
import { HttpError } from "../http-client.js";
import { wrapUntrustedOcr } from "../mcp-json.js";
import { canonicalPoolPostings } from "./journal-evidence.js";
import { CostBasisError } from "./cost-basis.js";
import { parseLightyearDate, type AccountStatementRow } from "./csv.js";
import { extractDistributions } from "./distribution-extraction.js";
import { distributionTitle } from "./distribution-projection.js";
import { normalizedCurrency } from "./fx.js";
import { monthEnd } from "./monthly-buys.js";
import { isMovementKey, keyDay, memberHash, MONTH_NUMBER } from "./movement-key.js";
import { entryDigest, firstQuestions, isNear, ownEntryMessage, ownEntryOf, ownEntryQuestion, type GivenAnswer, type Movement, type OwnEntry, type OwnEntryAnswer, type OwnEntryQuestion } from "./own-entries.js";
import { extractTrades, tradeCashEur, tradeReservedConversionRefs } from "./trade-extraction.js";
import { extractPoolConversions } from "./trade-valuation.js";
import type { TradeHistoryRow } from "./trade-history.js";
import type { TradesProjection } from "./trade-projection.js";
import type { UsdPoolRecord } from "./usd-pool.js";

/**
 * What became of one movement that Lightyear shows. Every row of a reading has exactly one outcome, and every tool, warning
 * and refusal reads it from here.
 *
 * - `booked`: `id` names the journal that holds it, null when only the USD pool does (a conversion without fee or difference).
 * - `broken`: the USD pool holds it, but its journal was deleted.
 * - `held`: an entry made by hand may hold it. The owner has to say so (`asked`), or the entry could not be read.
 * - `none`: these tools never book it (deposits, withdrawals, moves between USD cash and the USD cash fund).
 * - `open`: nothing shows that it is booked. The planner makes it a planned row or a held one.
 */
export type RowOutcome =
  | { state: "booked"; by: "key" | "month" | "pool" | "earlier" | "owner"; id: number | null }
  | { state: "broken"; id: number; message?: string }
  | { state: "held"; ids: number[]; message: string; own: "asked" | "unread" }
  | { state: "none" }
  | { state: "open" };

export interface RowOutcomes {
  of(key: string): RowOutcome;
  /** What the owner has to say about entries made by hand. */
  questions: OwnEntryQuestion[];
  /** Entries made by hand that the owner's answers explain. */
  answered: ReadonlySet<number>;
  /** The answers in force, with their entries: the passed ones and the saved ones that still hold. */
  answers: ReadonlyArray<{ entry: OwnEntry; answer: OwnEntryAnswer }>;
  /** Journals of these tools that the owner should look at: two with one key, or one whose movement Lightyear does not show. */
  notes: string[];
  /** Why an answer that was passed cannot be right. */
  issue?: string;
}

/** The broker account in the books. */
export interface BookScope {
  /** Undefined when the statement does not name it. */
  lightyear_account: string | undefined;
  /** Undefined when it is not known: then a journal of any account counts. */
  broker_account: number | undefined;
  broker_dimension_id?: number;
}

export interface Books {
  outcomes(): Promise<RowOutcomes>;
  /** The owner's answers that were passed, as they are saved. After `outcomes()`. */
  answers(): Promise<OwnEntryAnswer[]>;
  /** Monthly journals that cover this day. */
  monthly(day: string): Promise<number[]>;
}

/** Whether postings touch the broker account (and its dimension) of the scope. Undefined without postings. */
export function onBroker(postings: Journal["postings"] | undefined, scope: BookScope): boolean | undefined {
  if (!postings?.length) return undefined;
  return postings.some(posting => posting.is_deleted !== true && (scope.broker_account === undefined || posting.accounts_id === scope.broker_account) &&
    (scope.broker_dimension_id === undefined || posting.accounts_dimensions_id === scope.broker_dimension_id));
}
const inScope = ({ pool_key: key }: UsdPoolRecord, scope: BookScope) => (scope.broker_account === undefined || key.broker_account === scope.broker_account) &&
  (scope.broker_dimension_id === undefined || key.broker_dimension_id === scope.broker_dimension_id) && (scope.lightyear_account === undefined || key.lightyear_account === scope.lightyear_account);
const numberOf = (journal: Journal) => String(journal.document_number ?? "").trim();

/**
 * The books compared with one reading. The journals themselves say what they book: the key in the document number, or a hash of
 * each key of a monthly journal. What an entry made by hand books, the owner says once. Nothing is worked out from amounts.
 */
export function booksOf(params: {
  api: ApiContext;
  journals: readonly Journal[];
  history: readonly TradeHistoryRow[];
  records: readonly UsdPoolRecord[];
  scope: BookScope;
  /** Everything that was read, also what is not booked in this run. */
  reading: readonly AccountStatementRow[];
  /** The days that were read, for journals whose movement Lightyear does not show. */
  span?: { from: string; to: string };
  /** The start line: earlier entries and movements are history. */
  since?: string;
  /** Only a bank transfer (own-entries.ts). */
  isTransfer: (journal: Journal) => Promise<boolean>;
  given?: readonly GivenAnswer[];
  saved?: readonly OwnEntryAnswer[];
}): Books {
  const { api, scope } = params, listed = new Map(params.journals.map(journal => [journal.id, journal]));
  /** The journal with its postings. Undefined when it cannot be read. */
  const detail = async (id: number): Promise<Journal | undefined> => {
    let journal = listed.get(id);
    if (!journal?.postings?.length) {
      try { journal = await api.journals.get(id); }
      catch (error) { if (!(error instanceof HttpError)) throw error; return undefined; }
      if (journal?.postings) listed.set(id, journal);
    }
    return journal?.postings ? journal : undefined;
  };
  const alive = new Set(params.journals.flatMap(journal => journal.is_deleted ? [] : [journal.id]));
  const live = params.journals.filter(journal => !journal.is_deleted && typeof journal.id === "number" && onBroker(journal.postings, scope) !== false);
  const months = live.flatMap(journal => { const [, , month] = MONTH_NUMBER.exec(numberOf(journal)) ?? []; return month ? [{ id: journal.id!, month }] : []; });
  let outcomes: Promise<RowOutcomes> | undefined;
  const answers: OwnEntryAnswer[] = [];

  const compare = async (): Promise<RowOutcomes> => {
    const rows = [...new Map(movements(params.reading).map(row => [row.reference, row])).values()], present = new Map(rows.map(row => [row.reference, row]));
    const result = new Map<string, RowOutcome>(), set = (key: string, outcome: RowOutcome) => { if (!result.has(key)) result.set(key, outcome); };
    const notes: string[] = [], issues: string[] = [];
    // Where earlier versions put the broker's own reference.
    const earlier = new Map(params.reading.flatMap(row => row.broker_reference === undefined ? [] : [[row.broker_reference, row.reference] as const]));

    // 1. What a journal, or the record of a movement that needs none, says itself.
    for (const row of rows) if (row.kind === "none") set(row.reference, { state: "none" });
    const hashes = new Map(rows.map(row => [memberHash(row.reference), row.reference])), byId = new Map(live.map(journal => [journal.id!, journal]));
    const byKey = new Map<string, number[]>(), claimed = new Set<number>(), stray: Journal[] = [];
    for (const journal of [...live].sort((a, b) => a.id! - b.id!)) {
      const number = numberOf(journal), key = number.startsWith("LY:") ? number.slice(3) : undefined;
      const members = MONTH_NUMBER.exec(number)?.[3]?.trim().split(" ");
      for (const member of members ?? []) { const found = hashes.get(member); if (found) set(found, { state: "booked", by: "month", id: journal.id! }); }
      if (members || number.startsWith("LY-FX:")) { claimed.add(journal.id!); continue; }
      if (key !== undefined && isMovementKey(key)) {
        const known = byKey.get(key);
        byKey.set(key, [...known ?? [], journal.id!]);
        if (known) { notes.push(`Journals ${[...known, journal.id!].join(" and ")} carry the same number (${wrapUntrustedOcr(number)}). One of them may be there twice. Show the owner both.`); stray.push(journal); continue; }
        const day = keyDay(key);
        if (!present.has(key) && params.span && day >= params.span.from && day <= params.span.to) { stray.push(journal); continue; }
        claimed.add(journal.id!);
        if (present.has(key)) set(key, { state: "booked", by: "key", id: journal.id! });
        continue;
      }
      // The start line lies after every entry of an earlier version, so a later one with a broker's reference was made by hand.
      const row = params.since !== undefined && !(journal.effective_date! <= params.since) ? undefined : earlier.get(key ?? number);
      if (row !== undefined && (key !== undefined || present.get(row)?.date === journal.effective_date?.slice(0, 10))) { claimed.add(journal.id!); set(row, { state: "booked", by: "earlier", id: journal.id! }); }
    }
    for (const { reference, journal_id: id, conversion_reference, mixed_summary, monthly_summary } of params.history) {
      if (id === null) continue;
      if (!byId.has(id)) {
        if (!alive.has(id)) set(earlier.get(reference) ?? reference, { state: "broken", id, message: `Its entry, journal ${id}, is not in e-arveldaja any more, or could not be read.` });
        continue;
      }
      claimed.add(id);
      const members = mixed_summary?.rows ?? monthly_summary?.rows;
      for (const member of (members ?? [{ reference, conversion_reference }]) as ReadonlyArray<{ reference: string; conversion_reference?: string }>) {
        for (const name of [member.reference, member.conversion_reference]) if (name) set(earlier.get(name) ?? name, { state: "booked", by: members ? "month" : "earlier", id });
      }
    }
    for (const record of params.records) {
      if (record.record !== "event" || record.state !== "committed" || !inScope(record, scope) || record.covered_by) continue;
      const { journal_id: id } = record;
      if (id !== null) claimed.add(id);
      set(earlier.get(record.ref) ?? record.ref, id === null || byId.has(id) ? { state: "booked", by: "pool", id } : { state: "broken", id });
    }

    // 2. Entries made by hand, and journals of ours that no movement explains.
    // What an earlier version booked up to the start line holds nothing after it. An entry made by hand can.
    const own = new Map([...live.filter(journal => !claimed.has(journal.id!) && !stray.includes(journal)), ...stray]
      .filter(journal => journal.effective_date).map(ownEntryOf).filter(entry => params.since === undefined || entry.date > params.since || (!entry.number.startsWith("LY:") && isNear({ date: addUtcDays(params.since, 1) }, entry))).map(entry => [entry.id, entry] as const));
    const strays = new Set(stray.map(journal => journal.id!)), read = new Map<number, Promise<OwnEntry | undefined>>();
    /** Undefined when it is not on this account or only a bank transfer. Without a digest it could not be read. */
    const entryOf = (id: number) => {
      const known = read.get(id) ?? (async (): Promise<OwnEntry | undefined> => {
        const entry = own.get(id);
        if (!entry) return undefined;
        const journal = await detail(id);
        if (!journal) return entry;
        if (!onBroker(journal.postings, scope) || await params.isTransfer(journal)) return undefined;
        const eur = brokerCents(journal, scope);
        return { ...entry, digest: entryDigest(journal), ...(eur === undefined ? {} : { eur }) };
      })();
      read.set(id, known);
      return known;
    };
    const holds: Array<{ entry: OwnEntry; answer: OwnEntryAnswer }> = [];
    for (const { journal_id, books } of params.given ?? []) {
      const entry = await entryOf(journal_id), chosen = [...new Set(books.map(name => present.get(name) ?? present.get(earlier.get(name) ?? "")))];
      const fault = !own.has(journal_id) ? "is not an entry made by hand on this account, so it needs no answer" : entry === undefined ? "is only a transfer, so it needs no answer"
        : entry.digest === undefined ? "could not be read. Try again later" : params.given!.filter(other => other.journal_id === journal_id).length > 1 ? "is there more than once"
        : books.some(name => { const row = present.get(name) ?? present.get(earlier.get(name) ?? ""); return row === undefined || row.kind === "none"; }) ? "names a reference that this reading does not show as a trade, a conversion or income" : undefined;
      const taken = chosen.find(row => row && result.has(row.reference));
      if (fault) issues.push(`own_entries: entry ${journal_id} ${fault}.`);
      else if (taken) {
        const outcome = result.get(taken.reference)!;
        issues.push(`own_entries: entry ${journal_id} cannot book ${wrapUntrustedOcr(taken.reference)}, because ${"id" in outcome && outcome.id !== null ? `entry ${outcome.id} already does` : "the USD pool already holds it"}.`);
      } else holds.push({ entry: entry!, answer: { journal_id, date: entry!.date, digest: entry!.digest!, books: chosen.map(row => ({ key: row!.reference, date: row!.date })), shown: [] } });
    }
    const answeredNow = new Set(holds.map(({ entry }) => entry.id));
    for (const answer of params.saved ?? []) {
      if (answeredNow.has(answer.journal_id) || params.given?.some(({ journal_id }) => journal_id === answer.journal_id)) continue;
      const entry = await entryOf(answer.journal_id);
      // A changed or deleted entry is not the one that the owner looked at.
      if (entry?.digest === answer.digest) holds.push({ entry, answer });
    }
    const isOpen = (row: Movement) => !result.has(row.reference) && row.part_of === undefined;
    const candidates = (entry: Pick<OwnEntry, "date">) => rows.filter(row => isOpen(row) && isNear(row, entry));
    const near = new Map([...own.values()].map(entry => [entry.id, candidates(entry)] as const).filter(([, found]) => found.length));
    // An answer is about the movements that the owner saw. One more, and the owner has to look again.
    const answersInForce = holds.filter(({ entry, answer }) => answeredNow.has(entry.id) || (near.get(entry.id) ?? []).every(row => answer.shown.includes(row.reference) || answer.books.some(book => book.key === row.reference)));
    const inForce = new Set(answersInForce.map(({ entry }) => entry.id));
    for (const { entry, answer } of answersInForce) {
      if (answeredNow.has(entry.id)) { answer.shown = (near.get(entry.id) ?? []).map(row => row.reference); answers.push(answer); }
      for (const { key } of answer.books) if (present.has(key)) set(key, { state: "booked", by: "owner", id: entry.id });
    }
    const questions: OwnEntryQuestion[] = [], waiting = new Map<string, OwnEntry[]>();
    const ids = [...near.keys()].filter(id => !inForce.has(id));
    for (let index = 0; index < ids.length; index += 5) await Promise.all(ids.slice(index, index + 5).map(entryOf));
    for (const id of ids) {
      const entry = await entryOf(id), shown = near.get(id)!.filter(isOpen);
      if (!entry || !shown.length) continue;
      if (entry.digest !== undefined) questions.push(ownEntryQuestion(entry, shown, strays.has(id)));
      for (const row of shown) waiting.set(row.reference, [...(waiting.get(row.reference) ?? []), entry]);
    }
    for (const [key, found] of waiting) set(key, { state: "held", own: found.some(entry => entry.digest !== undefined) ? "asked" : "unread", ids: found.map(entry => entry.id), message: found.slice(0, 3).map(ownEntryMessage).join(" ") });
    // A conversion that a trade or income takes with it shares its outcome.
    for (const { reference, part_of } of rows) if (part_of !== undefined && result.has(part_of)) set(reference, result.get(part_of)!);
    return { of: key => result.get(key) ?? { state: "open" }, questions: firstQuestions(questions), answered: inForce, answers: answersInForce, notes, ...(issues.length ? { issue: issues.join(" ") } : {}) };
  };
  return {
    outcomes: () => outcomes ??= compare(),
    answers: async () => { await (outcomes ??= compare()); return answers; },
    monthly: async day => {
      const found: number[] = [];
      for (const { id, month } of months) if (day.startsWith(month) && (scope.broker_account === undefined || onBroker((await detail(id))?.postings, scope) !== false)) found.push(id);
      return found;
    },
  };
}

/** A monthly journal that names its movements and is not closed at the end of `day`. */
export const monthOf = (journals: readonly Journal[], day: string) => journals.find(journal => !journal.is_deleted && MONTH_NUMBER.exec(numberOf(journal))?.[3] && MONTH_NUMBER.exec(numberOf(journal))![2] === day.slice(0, 7) && day < monthEnd(day.slice(0, 7)))?.id;

/** Signed EUR cents that the journal moves on the broker account. Undefined when it is not in EUR. */
export function brokerCents(journal: Journal, scope: Pick<BookScope, "broker_account" | "broker_dimension_id">): number | undefined {
  try {
    return canonicalPoolPostings(journal.postings ?? [], journal).reduce((net, posting) => (scope.broker_account !== undefined && posting.accounts_id !== scope.broker_account) ||
      (scope.broker_dimension_id !== undefined && posting.accounts_dimensions_id !== scope.broker_dimension_id) ? net : net + (posting.type === "D" ? posting.amount_cents : -posting.amount_cents), 0);
  } catch {
    // An amount without a EUR value.
    return undefined;
  }
}

/** Every movement of a reading, with the cash it moves in signed cents. */
export function movements(reading: readonly AccountStatementRow[]): Movement[] {
  const rows = reading.map((row, row_index) => ({ ...row, row_index }));
  const extraction = extractTrades(rows);
  const { distributions: income } = extractDistributions(rows, tradeReservedConversionRefs(rows, extraction));
  const cents = (amount: number | null) => amount === null ? undefined : Math.round(amount * 100);
  const isUsd = (currency: string) => normalizedCurrency(currency) === "USD";
  const known = [
    ...extraction.trades.map((trade): Movement => ({ reference: trade.reference, date: trade.date, kind: trade.cash_equivalent && isUsd(trade.ccy) ? "none" : "trade", ...(trade.cash_equivalent ? { is_cash_fund: true as const } : {}),
      title: `${trade.type} ${trade.quantity} ${trade.ticker}`, eur: cents(tradeCashEur(trade)), ...(trade.pool ? { usd: trade.type === "Buy" ? -trade.pool.pool_usd_cents : trade.pool.pool_usd_cents } : {}) })),
    ...income.map((row): Movement => ({ reference: row.reference, date: row.date, kind: "income", title: distributionTitle(row), eur: cents(row.net_eur), ...(isUsd(row.currency) ? { usd: cents(rows[row.row_index]!.net_amount) } : {}) })),
    ...extractPoolConversions(rows).map(({ reference, date, usd_cents, eur_cents, review_reason }): Movement => ({ reference, date, ...(review_reason ? { kind: "other" } : { kind: "conversion", usd: usd_cents, eur: eur_cents }) })),
  ];
  const seen = new Set(known.map(row => row.reference));
  const parts = new Map([...extraction.trades.map(trade => [trade.conversion_ref, trade.reference] as const), ...income.map(row => [row.fx_provenance?.source === "statement_conversion" ? row.fx_provenance.conversion_reference : undefined, row.reference] as const)]);
  return [...known, ...rows.filter(row => !seen.has(row.reference)).map((row): Movement => ({ ...(parts.has(row.reference) ? { part_of: parts.get(row.reference)! } : {}), reference: row.reference, date: parseLightyearDate(row.date), kind: (row.type === "Deposit" || row.type === "Withdrawal") && !isUsd(row.ccy) ? "none" : "other" }))];
}

const FETCH_BUDGET = 200;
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
    const number = numberOf(journal);
    if (number.startsWith(prefix)) {
      const month = number.slice(prefix.length, prefix.length + 7);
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
    const onBroker = (detail.postings ?? []).filter(posting => posting.is_deleted !== true && posting.accounts_id === params.target.broker_account);
    const touches = onBroker.some(posting => params.target.broker_dimension_id === undefined || posting.accounts_dimensions_id === params.target.broker_dimension_id);
    if (touches || (params.byNumber && onBroker.length === 0)) add(perTrade, month, journal.id);
  }
  return { monthly, per_trade: perTrade, unverified };
}
