import { LIGHTYEAR_HAND_AMOUNT, LIGHTYEAR_ENTRY_AFTER_DAYS, LIGHTYEAR_ENTRY_BEFORE_DAYS, LIGHTYEAR_REPLACEMENT_DAYS } from "../ledger-evidence/windows.js";
import { replayFrozenFx, type FrozenFxOutcomes } from "../fx/ecb-rates.js";
import { usdCentsToEurCents } from "./usd-pool.js";
import type { ApiContext } from "../tools/crud-tools.js";
import type { Journal, Posting } from "../types/api.js";
import { addUtcDays } from "../date-utils.js";
import { HttpError } from "../http-client.js";
import { wrapUntrustedOcr } from "../mcp-json.js";
import { accountFacts, changed, evidenceDigest as sha, factsOf, isOfAccount, ledgerDigest, type AccountScope, type AnswerFact, type LotsFact, type StartFact, type ValuationFact } from "./account-facts.js";
import { canonicalPoolPostings, isPosting, journalBrokerNetCents, samePostings } from "./journal-evidence.js";
import { brokerReferences, factsShown, inOverlap, latestRows, neededFrom, type ListedMovement, type MovementList } from "./movement-list.js";
import { isMovementKey, keyDay, memberHash } from "./movement-key.js";
import { claimOf, isUnchanged, legacyIncome, legacyNumber, numberDigest, type IsCovered } from "./numbers.js";
import { earlierPool, earlierTrades, type EarlierPoolRecord } from "./earlier-records.js";
import { agreesToCent } from "./fx.js";
import { statementDayOf } from "./pool-order.js";
import { lightyearTimestampSeconds, type AccountStatementRow } from "./csv.js";
import type { Movement } from "./movements.js";
import { buyFeeCents, tradeFeeInEur, type InvestmentTrade } from "./trade-extraction.js";

/**
 * Whether a movement is booked. This is the only place that decides it, for every tool, warning and refusal, from the movements
 * that were read, the journals as they are now and what the owner has said about entries made by hand.
 *
 * - `booked`: by one unchanged journal of these tools, or by the entries that the owner named (`by: "owner"`).
 * - `disputed`: the journals or the readings contradict each other, or an entry made by hand may hold it (`asked`). It is never
 *   booked, and what depends on it waits. The way out is to correct the journal, to answer the question, or a new start line.
 * - `open`: nothing holds it.
 * - `none`: these tools never book it.
 */
export type State =
  | { state: "booked"; by: "tool" | "owner"; ids: number[] }
  | { state: "disputed"; ids: number[]; message: string; asked?: true }
  | { state: "open" }
  | { state: "none" };

/** A valuation of the USD at the end of a day stands among the movements under this name. */
export const VALUATION = "FX:";
export interface GivenAnswer { journal_id: number; question_id: string; books: string[] }

/** The question about one entry, for the owner. */
export interface EntryQuestion {
  code: "lightyear_own_entry";
  journal_id: number;
  /** The entry and the rows as they are shown here. The answer has to carry it. */
  question_id: string;
  date: string;
  document_number?: string;
  title?: string;
  /** EUR in (+) or out (-) of the broker account. */
  broker_eur?: number;
  /** Every movement dated from two months before the entry to a week after it. `entries`: what already books it. */
  rows: Array<{ reference: string; date: string; kind: string; title?: string; usd?: number; eur?: number; entries?: number[] }>;
  /** Rows that add up to the entry. Only a hint: nothing is booked or left out because of it. */
  adds_up?: string[];
  ask: string;
}

/** Journals that together book some movements, for the EUR value of the USD (replay.ts). */
export interface BookedGroup { ids: number[]; keys: string[]; by: "tool" | "owner"; broker_cents: number; journals: Journal[]; monthly?: true; incomplete?: string; changed?: number[] }

type JournalState = "assigned" | "excluded" | "confirmed" | "unresolved";
interface InvestmentAccounts { investment_account: number; investment_dimension_id?: number; feeAccount?: number; fxAccount?: number; gainAccount?: number; lossAccount?: number }
export interface Coverage {
  journalStates: ReadonlyMap<number, JournalState>;
  ledger: readonly Journal[];
  settledBy: ReadonlyMap<number, "start" | "lots">;
  sharedBankEntry(journal: Journal): boolean;
  explainsCost(group: BookedGroup, trade: InvestmentTrade, amount: number, accounts: InvestmentAccounts): boolean;
  monthlyOf(key: string): Journal | undefined;
  unsettled(isin: string, account: number, dimension: number | undefined, asOf: string): Entry[];
  journals: readonly Journal[];
  of(key: string): State;
  version(key: string): string;
  checkpoints?: ReadonlyMap<string, ValuationFact>;
  superseded: ReadonlySet<string>;
  groups: BookedGroup[];
  /** Movements after the start and late arrivals that the opening did not include. */
  movements: ReadonlyMap<string, Movement>;
  questions: EntryQuestion[];
  /** The answers of this call that are in force, as they are saved. */
  answers: AnswerFact[];
  /** What the owner should know, although it holds nothing. */
  notes: string[];
  /** Why an answer of this call cannot be right. */
  issue?: string;
}

// An entry assigned to a later movement belongs to replay, even if it was backdated under its original id.
export function startDigest(journals: readonly Journal[], scope: AccountScope, day: string, coverage: Coverage) {
  const later = new Set(coverage.groups.filter(g => g.by === "owner" && g.keys.every(k => (coverage.movements.get(k)?.date ?? "") > day)).flatMap(g => g.ids));
  return ledgerDigest(journals.filter(j => j.effective_date.slice(0, 10) <= day && (!later.has(j.id!) || coverage.settledBy.get(j.id!) === "start")), scope.broker_account, scope.broker_dimension_id);
}
export function ordersEvidence(coverage: Coverage, orders: Movement[], since: string, day: string, { account, dimension }: { account: number; dimension: number | null }) {
  const ids = new Set<number>();
  const members = orders.filter(row => row.date <= day).map(({ reference }) => {
    const state = coverage.of(reference);
    if (state.state === "booked") for (const id of state.ids) ids.add(id);
    return [reference, coverage.version(reference), state.state, state.state === "booked" ? state.by : "", "ids" in state ? [...state.ids].sort() : []];
  });
  const journals = coverage.journals.filter(j => coverage.journalStates.get(j.id!) !== "excluded" && (ids.has(j.id!) || j.effective_date.slice(0, 10) <= day));
  const supporting: [number, string][] = journals.flatMap(j => j.registered && j.effective_date.slice(0, 10) > since &&
    coverage.journalStates.get(j.id!) !== "assigned" && j.postings?.some(p => isPosting(p, account, dimension)) ? [[j.id!, entryDigest(j)]] : []);
  const partial = orders.some(row => {
    const state = coverage.of(row.reference);
    return row.date > day && state.state === "booked" && state.ids.some(id => ids.has(id));
  });
  return { ledger_sha256: ledgerDigest(journals, account, dimension, members.sort()), supporting, day, partial,
    changeFrom(previous: { day: string; partial: boolean }) {
      if (partial || previous.partial) return undefined;
      let change = 0;
      for (const journal of journals) {
        const date = journal.effective_date.slice(0, 10);
        if (date <= previous.day || date > day || !journal.postings?.some(p => isPosting(p, account, dimension))) continue;
        // A shared entry can include another broker's holdings. Only the owner can reconcile the split.
        if (coverage.sharedBankEntry(journal)) return undefined;
        for (const amount of accountCents(journal, account, dimension)) change += amount;
      }
      return change;
    } };
}

const wrap = (text: string) => wrapUntrustedOcr(text) ?? "", numberOf = (journal: Journal) => String(journal.document_number ?? "").trim();
/** What the owner looked at. A change of title alone does not reopen the question. */
export const entryDigest = (journal: Journal): string => sha([journal.id, journal.registered === true, journal.effective_date.slice(0, 10), journal.cl_currencies_id ?? "EUR", (journal.postings ?? []).filter(posting => posting.is_deleted !== true)
  .map(({ accounts_id, accounts_dimensions_id, type, amount, base_amount, cl_currencies_id }) => [accounts_id, accounts_dimensions_id ?? null, type, amount, base_amount ?? null, cl_currencies_id ?? null].join("|")).sort()]);

/** The exact evidence on which a plan was built, including the numbers that claim movements. */
export const brokerDigest = (journal: Journal | undefined) => journal ? JSON.stringify([journal.document_number, journal.title, journal.operation_type, entryDigest(journal)]) : "";
export const brokerSnapshot = ({ journals, unread }: { journals: readonly Journal[]; unread: readonly Journal[] }) =>
  new Map([...journals.map(journal => [journal.id!, brokerDigest(journal)] as const), ...unread.map(journal => [journal.id!, ""] as const)]);

export const possibleAmount = (posted: number, expected: number) => Math.abs(posted - expected) <= LIGHTYEAR_HAND_AMOUNT * 100;
type Direct = Pick<Parameters<typeof coverageOf>[0], "journals" | "unread" | "saved" | "brokerless">;
// A broker reference can be printed next to punctuation in either field.
export const journalWords = (journal: Journal) => ((journal.document_number ?? "") + " " + (journal.title ?? "")).toUpperCase().split(/[^A-Z0-9-]+/);
export type Hints = (journal: Journal, direct: Direct) => boolean | Promise<boolean>;

/** Select evidence once. A possible match can raise a question but is never a claim. `unread`: their postings could not be read. The list of e-arveldaja carries the postings, so a journal is seldom read alone. */
export async function brokerJournals(api: ApiContext, listed: readonly Journal[], scope: AccountScope, start: Pick<StartFact, "as_of" | "supporting">, hints: Hints) {
  const prior = new Set(start.supporting), possible = new Set<number>(), other: Journal[] = [];
  const journals: Journal[] = [], unread: Journal[] = [], drafts: Journal[] = [];
  const answers = factsOf("answer", scope), named = new Set(answers.map(f => f.journal_id));
  // Older assignments still identify the entries behind the opening lots.
  const first = neededFrom(start.as_of), saved = answers.filter(f => !f.books.length || f.date >= first || f.books.some(key => (key.startsWith(VALUATION) ? key.slice(3) : keyDay(key)) > start.as_of));
  const brokerless = new Map((accountFacts.read() ?? []).flatMap(f => f.kind === "brokerless" && isOfAccount(f, scope) ? [[f.id, f.number] as const] : []));
  const rows = listed.filter(journal => !journal.is_deleted && typeof journal.id === "number" && journal.effective_date);
  for (let index = 0; index < rows.length; index += 5) await Promise.all(rows.slice(index, index + 5).map(async row => {
    let journal: Journal | undefined = row;
    if (!row.postings?.length || row.registered === undefined) {
      try { journal = await api.journals.get(row.id!); }
      catch (error) { if (!(error instanceof HttpError)) throw error; journal = undefined; }
    }
    if (!journal?.postings?.length || journal.id !== row.id) { unread.push(row); return; }
    // A monthly journal can have zero broker net. Its number still names every member.
    const number = numberOf(journal), claim = claimOf(number);
    if (journal.is_deleted) return;
    const ours = onBroker(journal, scope) || named.has(row.id!) || brokerless.has(row.id!) ||
      (claim && claim.kind !== "movement" && claim.account.toUpperCase() === scope.lightyear_account);
    if (!ours && !claim) { other.push(journal); return; }
    if (!ours && claim?.kind !== "movement") return;
    journals.push(journal);
    if (ours && !journal.registered && !saved.some(f => f.journal_id === row.id && !f.books.length && f.digest === sha(brokerDigest(journal)))) drafts.push(journal);
  }));
  if (other.length) {
    const direct = { journals: [...journals], unread, saved, brokerless };
    for (const journal of other) {
      if (!prior.has(journal.id!) && !await hints(journal, direct)) continue;
      possible.add(journal.id!);
      journals.push(journal);
      if (!journal.registered) drafts.push(journal);
    }
  }
  const byId = (a: Journal, b: Journal) => a.id! - b.id!;
  return { journals: journals.sort(byId), unread: unread.sort(byId), drafts: drafts.sort(byId), possible, brokerless, saved };
}
const onBroker = (journal: Journal, scope: AccountScope) => journal.postings?.some(p => isPosting(p, scope.broker_account, scope.broker_dimension_id));

/** A net receipt alone cannot establish the gross income or its deductions. */
function legacyIncomeMatches(m: Movement, journal: Journal, scope: AccountScope, paid: number, held?: EarlierPoolRecord) {
  const { tax, fee } = m.incomeParts ?? {}, net = m.usd ?? m.eur;
  if (!net || net < 0 || tax === undefined || fee === undefined || tax < 0 || fee < 0 || m.gross !== net + tax + fee) return false;
  try {
    const live = canonicalPoolPostings(journal.postings ?? [], journal);
    if (held?.postings !== undefined && (!Array.isArray(held.postings) || !samePostings(live, held.postings))) return false;
    const other = live.filter(p => !isPosting(p, scope.broker_account, scope.broker_dimension_id));
    const credits = other.filter(p => p.type === "C"), debits = other.filter(p => p.type === "D").map(p => p.amount_cents).sort((a, b) => a - b);
    if (live.length !== other.length + 1 || credits.length !== 1 || credits[0]!.amount_cents !== paid + debits.reduce((a, b) => a + b, 0)) return false;
    const deductions = [tax, fee].filter(value => value > 0).sort((a, b) => a - b);
    if (debits.length !== deductions.length) return false;
    if (!m.usd) return deductions.every((value, i) => value === debits[i]);
    // Historical FX can differ from today's lookup. Each rounded amount must admit the same EUR per USD rate.
    let low = (paid - 0.5) / net, high = (paid + 0.5) / net;
    for (const [i, value] of deductions.entries()) {
      low = Math.max(low, (debits[i]! - 0.5) / value);
      high = Math.min(high, (debits[i]! + 0.5) / value);
    }
    return low < high;
  } catch { return false; }
}

/** An entry can book a movement dated up to two months before it (a monthly entry) or a week after it. */
export const isNear = (row: { date: string }, entry: { date: string }) => {
  const days = (Date.parse(row.date) - Date.parse(entry.date)) / 86_400_000;
  return days >= -LIGHTYEAR_ENTRY_BEFORE_DAYS && days <= LIGHTYEAR_ENTRY_AFTER_DAYS;
};
/** A confirmed bank row between the broker account and bank accounts: the bank shows that it is a deposit or a withdrawal. */
const isBankTransfer = (journal: Journal, scope: AccountScope, banks: ReadonlySet<string>) => journal.operation_type === "TRANSACTION" &&
  (journal.postings ?? []).every(p => p.is_deleted || isPosting(p, scope.broker_account, scope.broker_dimension_id) || banks.has(`${p.accounts_id}/${p.accounts_dimensions_id ?? ""}`));

interface Entry { journal: Journal; id: number; date: string; digest: string; eur?: number; /** Movements that its number, or an older answer, names. */ named: string[]; /** Its number says that these tools made it. */ ours: boolean; correction: boolean }

/** At most three rows whose EUR makes the entry and whose USD cancel out, when there is only one such choice. */
function addsUp(eur: number | undefined, rows: readonly Movement[]): string[] | undefined {
  if (!eur || rows.length > 40) return undefined;
  const found: Movement[][] = [];
  const search = (from: number, chosen: Movement[]) => {
    if (chosen.length && found.length < 2) {
      const sum = (name: "eur" | "usd") => chosen.reduce((total, row) => total + (row[name] ?? 0), 0);
      if (sum("eur") === eur && sum("usd") === 0 && chosen.every(row => row.eur !== undefined || row.usd !== undefined)) found.push([...chosen]);
    }
    if (chosen.length < 3) for (let index = from; index < rows.length && found.length < 2; index++) search(index + 1, [...chosen, rows[index]!]);
  };
  search(0, []);
  return found.length === 1 ? found[0]!.map(row => row.reference) : undefined;
}

/** Every question fits one answer up to this number: the earliest ones come first. */
const QUESTIONS_SHOWN = 20;

/** A correction can change the key itself. Neither source supplies a permanent identity. */
export function isReplacement(before: ListedMovement, after: ListedMovement): boolean {
  if ((after.sinceReading ?? 0) < (before.sinceReading ?? 0)) return false;
  const old = latestRows(before), next = latestRows(after), a = old[0]!, b = next[0]!;
  if (a.type !== b.type || a.type !== "Conversion" && (a.ticker !== b.ticker || a.ccy !== b.ccy)) return false;
  const first = lightyearTimestampSeconds(a.date), second = lightyearTimestampSeconds(b.date);
  return first !== null && second !== null && (first === second ||
    (Math.abs(first - second) <= LIGHTYEAR_REPLACEMENT_DAYS * 86_400 && factsShown(old) === factsShown(next)));
}

export function coverageOf(input: {
  scope: AccountScope;
  start: StartFact;
  /** Everything up to this day is known. */
  covered: string;
  list: MovementList;
  /** The movements of the list (movements()). */
  known: readonly Movement[];
  journals: readonly Journal[];
  unread: readonly Journal[];
  isCovered: IsCovered;
  banks: ReadonlySet<string>;
  valuations: readonly ValuationFact[];
  saved: readonly AnswerFact[];
  brokerless?: ReadonlyMap<number, string>;
  possible?: ReadonlySet<number>;
  lots?: LotsFact;
  ledger?: readonly Journal[];
  reconciliation?: { as_of: string; account: number; dimension: number | null };
  rates?: FrozenFxOutcomes;
  income?: ReadonlySet<number>;
  given?: readonly GivenAnswer[];
  /** Only the first opening preview can use references from before movement keys. */
  earlier?: readonly AccountStatementRow[];
}): Coverage {
  const { scope, start, covered } = input, since = start.as_of, broker = { broker_account: scope.broker_account, broker_dimension_id: scope.broker_dimension_id };
  const all = new Map(input.known.filter(row => row.date > since && row.part_of === undefined).map(row => [row.reference, row]));
  // The trade or income and its own conversion share a question. A correction to either changes the evidence.
  const list = new Map([...input.list].map(([key, entry]) => [key, { count: entry.count, changed: entry.changed, parts: [entry] }]));
  for (const { reference, part_of } of input.known) {
    if (part_of === undefined) continue;
    const parent = list.get(part_of), part = input.list.get(reference);
    if (!parent || !part || parent.parts.includes(part)) continue;
    parent.parts.push(part);
    parent.changed ??= part.changed;
  }
  // A repeated key is one question. Show every amount before the owner assigns the whole group.
  for (const [key, entry] of list) {
    const movement = all.get(key);
    if (!movement || (entry.count === 1 && !entry.changed)) continue;
    const amounts = (rows: ListedMovement["rows"]) => rows.map(row => `${row.type}${row.quantity ? ` ${row.quantity} ${row.ticker}` : ""} ${row.ccy} gross ${row.gross_amount}, fee ${row.fee}, tax ${row.tax_amount}, net ${row.net_amount}${row.isin ? `, ISIN ${row.isin}` : ""}`).join(" / ");
    const details = entry.parts.flatMap(({ rows, changed, last }) => [amounts(rows), last && amounts(last), changed === "gone" ? "no longer shown" : changed ? `now ${amounts(changed)}` : undefined]);
    const title = [movement.title, entry.count > 1 ? `${entry.count} movements` : undefined, ...details].filter(Boolean).join(" · ");
    const copies = input.known.filter(row => row.reference === key);
    const sumOf = (field: "eur" | "usd") => copies.every(row => row[field] !== undefined) ? copies.reduce((sum, row) => sum + row[field]!, 0) : undefined;
    all.set(key, { ...movement, title, usd: sumOf("usd"), eur: sumOf("eur") });
  }
  const moves = new Map([...all].filter(([, row]) => row.kind !== "none")), hashes = new Map([...moves.keys()].map(key => [memberHash(key), key]));
  const firstUsd = start.usd_cents > 0 || start.eur_cents !== 0 ? since : [...moves.values()].reduce((first, row) => row.usd && row.date < first ? row.date : first, "9999-12-31");
  const notes: string[] = [], issues: string[] = [];

  // 1. What an unchanged journal of these tools says itself.
  const claims = new Map<string, number[]>(), entries = new Map<number, Entry>(), byId = new Map(input.journals.map(journal => [journal.id!, journal])), ourKeys = new Map<number, string[]>();
  const push = <K, V>(map: Map<K, V[]>, key: K, value: V) => { map.set(key, [...map.get(key) ?? [], value]); };
  const earlier = new Map<string, number[]>();
  if (input.earlier) {
    const keys = new Map(input.earlier.map(row => [row.broker_reference ?? row.reference, row.reference]));
    // MCP generates local names because activity has no broker reference.
    // Only then may a dated amount bridge two different names.
    const localName = (ref: string) => /^(?:OR|CN|IN|RW|DD)-(?:MCP-[A-Za-z0-9-]+|[0-9a-f]{32}(?:-\d+)?)$/.test(ref);
    const localKeys = new Set(input.earlier.filter(row => localName(row.broker_reference ?? row.reference)).map(row => row.reference));
    const compatible = (ref: string, key: string) => keys.has(ref) ? keys.get(ref) === key : localName(ref) || localKeys.has(key);
    // A reference narrows the search but cannot prove an amount. Use the same
    // dated cash checks for CSV and MCP, one order per summary row.
    const byDay = new Map<string, Movement[]>(), matches = new Map<string, number[]>();
    for (const row of input.known) push(byDay, row.date, row);
    const pool = new Map(earlierPool(scope).filter(row => row.state === "committed" && row.ref && (row.journal_id == null || byId.get(row.journal_id)?.registered)).map(row => [row.ref!, row]));
    const journalRefs = new Map<string, number[]>();
    for (const journal of [...input.journals, ...input.unread]) push(journalRefs, numberOf(journal).replace(/^LY:/, ""), journal.id!);
    const uniqueJournal = (ref: string, id: number) => journalRefs.get(ref)?.length === 1 && journalRefs.get(ref)![0] === id;
    const conversionNet = new Map<string, { id: number; date: string; paid: number }>();
    const converted = new Map<string, string>();
    const times = new Map(input.earlier.map(row => [row.reference, lightyearTimestampSeconds(row.date)]));
    const match = (date: string, paid: number, id: number, ref: string, type: string, quantity?: number, ticker?: string, ts = pool.get(ref)?.ts) => {
      const day = byDay.get(date) ?? [];
      // Older versions could fund one order partly from USD and partly from a conversion.
      const held = pool.get(ref), exchanged = paid - (held?.eur_cents ?? 0);
      if (held?.journal_id != null && held.journal_id !== id) return;
      const conversion = converted.get(ref);
      const conversions = day.filter(c => c.kind === "conversion" && c.eur === exchanged && (!conversion || compatible(conversion, c.reference)));
      // Several exchanges of one day can cost the same EUR. Only one with the USD of the movement can have paid for it.
      const paidBy = new Map<Movement, Movement[]>();
      let candidates = day.filter(m => {
        if (!compatible(ref, m.reference)) return false;
        if (type === "income") {
          if (m.kind !== "income" || paid <= 0 || !legacyIncomeMatches(m, byId.get(id)!, scope, paid, held)) return false;
        } else if (m.trade?.type !== type || m.trade.quantity !== quantity || m.trade.ticker !== ticker) return false;
        if (type === "income" && held?.kind === "distribution_in")
          return held.journal_id === id && statementDayOf(held.ts) === date && held.usd_cents === m.usd && held.eur_cents === paid;
        if (!m.usd || (type === "income" && !converted.has(ref))) return m.eur === paid;
        if (exchanged === 0) return m.usd === held?.usd_cents;
        const paying = conversions.filter(({ usd }) => usd && agreesToCent(m.usd! / 100, ((held?.usd_cents ?? 0) - usd) / 100));
        if (paying.length) paidBy.set(m, paying);
        return paying.length > 0;
      });
      // Movements of one day can have the same amounts. The recorded second then tells them apart, and never replaces an amount.
      if (candidates.length > 1 && ts !== undefined) candidates = candidates.filter(m => times.get(m.reference) === ts);
      if (candidates.length !== 1) return;
      const paying = paidBy.get(candidates[0]!) ?? conversions;
      if (paidBy.has(candidates[0]!) && paying.length !== 1) return;
      const exchange = paying.length === 1 ? paying[0] : undefined;
      push(matches, candidates[0]!.reference, id);
      if (exchange && converted.has(ref)) push(matches, exchange.reference, id);
    };
    const summaries = new Set<number>();
    for (const trade of earlierTrades()) {
      const id = trade.journal_id;
      if (!id || (trade.lightyear_account && trade.lightyear_account !== scope.lightyear_account)) continue;
      const journal = byId.get(id);
      if (!journal?.registered || journal.effective_date.slice(0, 10) !== trade.date) continue;
      if (trade.conversion_reference) converted.set(trade.reference, trade.conversion_reference);
      const rows = trade.mixed_summary?.rows ?? trade.monthly_summary?.rows;
      if (!rows) continue;
      summaries.add(id);
      if (!uniqueJournal(trade.reference, id) || new Set(rows.map(row => row.reference)).size !== rows.length) continue;
      const members = rows.map(row => {
        const paid = "cash_eur" in row ? -Math.round(row.cash_eur * 100)
          : Array.isArray(row.postings) && row.postings.every(Array.isArray)
            ? row.postings.reduce((sum, [account, dimension, side, cents]) => account === scope.broker_account && dimension === scope.broker_dimension_id
              ? sum + (side === "D" ? cents : -cents) : sum, 0) : NaN;
        return { row, paid };
      });
      try {
        if (members.reduce((sum, member) => sum + member.paid, 0) !== journalBrokerNetCents(journal, broker)) continue;
      } catch { continue; }
      for (const { row, paid } of members) {
        const ts = lightyearTimestampSeconds("cash_eur" in row ? row.datetime ?? "" : `${row.date.split("-").reverse().join("/")} ${row.time}`) ?? undefined;
        if ("cash_eur" in row) match(row.date, paid, id, row.reference, "Buy", row.quantity, row.ticker, ts);
        else {
          if (row.conversion_reference) converted.set(row.reference, row.conversion_reference);
          if (row.tradeType === "Conversion") conversionNet.set(row.reference, { id, date: row.date, paid });
          else match(row.date, paid, id, row.reference, row.tradeType, row.quantity, row.ticker, ts);
        }
      }
    }
    for (const [ref, row] of pool) {
      if (row.kind === "conversion_out" || row.kind === "conversion_in") {
        // The saved broker amount describes the original write. A monthly
        // journal must also have a verified member for this particular event.
        const id = row.journal_id, date = statementDayOf(row.ts);
        if (id == null) continue;
        const journal = byId.get(id), member = conversionNet.get(ref);
        if (!journal?.registered || !onBroker(journal, scope) || journal.effective_date.slice(0, 10) !== row.effective_date) continue;
        if (summaries.has(id) || member) {
          if (member?.id !== id || member.date !== date) continue;
        } else if (row.effective_date !== date || !uniqueJournal(ref, id)) continue;
        let live: number;
        try { live = journalBrokerNetCents(journal, broker); } catch { continue; }
        if (live !== row.journal_broker_net_cents) continue;
        const net = member?.paid ?? live;
        const conversions = byDay.get(date)?.filter(m => compatible(ref, m.reference) && m.kind === "conversion" && m.usd === row.usd_cents && m.eur === net - row.eur_cents);
        if (conversions?.length === 1) push(matches, conversions[0]!.reference, id);
      }
    }
    for (const j of input.journals) {
      if (!j.registered || summaries.has(j.id!) || !legacyNumber(numberOf(j)) || !onBroker(j, scope)) continue;
      const income = legacyIncome(numberOf(j));
      const title = /^Lightyear (Buy|Sell): (\S+) (\S+)/.exec(j.title ?? "");
      if (!income && (!title || !/^(?:LY:)?OR-/.test(numberOf(j)))) continue;
      let paid: number;
      try { paid = journalBrokerNetCents(j, broker); } catch { continue; }
      const date = j.effective_date.slice(0, 10);
      match(date, paid, j.id!, numberOf(j).replace(/^LY:/, ""), income ? "income" : title![1]!, Number(title?.[2]), title?.[3]);
    }
    for (const [key, ids] of matches) if (ids.length === 1 && !earlier.has(key)) earlier.set(key, ids);
  }
  const brokerKeys = new Map<string, string[]>();
  for (const [key, entry] of input.list) if (!entry.pending) for (const ref of new Set(brokerReferences(entry))) push(brokerKeys, ref, key);
  const conflicting = new Set([...brokerKeys.values()].filter(keys => {
    if (keys.length === 1) return false;
    const versions = keys.map(key => input.list.get(key)!), current = versions.filter(v => v.changed !== "gone");
    return current.length !== 1 || versions.some(v => v !== current[0] &&
      (!isReplacement(v, current[0]!) || factsShown(latestRows(v)) !== factsShown(latestRows(current[0]!))));
  }).flat());
  const savedOf = new Map(input.saved.map(answer => [answer.journal_id, answer])), given = new Map((input.given ?? []).map(answer => [answer.journal_id, answer]));
  const displaced = new Set<string>(), replacements = new Map<string, string[]>();
  const originalNumbers = new Set(input.brokerless?.values());
  const usdTransfers = [...moves.values()].filter(row => row.kind === "other" && row.usd !== undefined);
  const journalStates = new Map<number, JournalState>(), elsewhere = new Set<number>();
  const historical = new Map(input.lots?.supporting);
  // A start settles broker cash, lots settle securities. Neither collects a receivable.
  const settledBy = new Map<number, "start" | "lots">(), accruals = new Set<number>();
  const isBank = (p: Posting) => p.accounts_dimensions_id == null
    ? [...input.banks].some(bank => bank.startsWith(p.accounts_id + "/")) : input.banks.has(`${p.accounts_id}/${p.accounts_dimensions_id}`);
  const isIncome = (account: number) => [8320, 8330, 8400, 8600].includes(account) || input.income?.has(account);
  const incomeMatches = (row: Movement, journal: Journal) => row.kind === "income" && accruals.has(journal.id!) && isNear({ date: journal.effective_date.slice(0, 10) }, row);
  const matchesPrice = (trade: InvestmentTrade, debit: number, paid?: number) => {
    const pool = trade.pool, rate = pool && replayFrozenFx(input.rates ?? {}, "USD", trade.date);
    const price = pool ? rate && rate.ok && usdCentsToEurCents(pool.pool_usd_cents, rate.rate.rate) : Math.round(trade.eur_amount * 100);
    return debit > 0 && [price, paid].some(total => !!total && total > 0 && (possibleAmount(debit, total) ||
      possibleAmount(debit, total - (pool ? buyFeeCents(pool, total) : Math.round((tradeFeeInEur(trade) ?? 0) * 100)))));
  };
  const securityNames = new Map<string, string[]>();
  for (const { trade } of input.known) if (trade) {
    push(securityNames, trade.ticker.toUpperCase(), trade.isin);
    securityNames.set(trade.isin.toUpperCase(), [trade.isin]);
  }
  const namedSecurities = (journal: Journal) => journalWords(journal).flatMap(word => securityNames.get(word) ?? []);
  function confirmation(journal: Journal, date: string, oldNumber: boolean, saved?: AnswerFact) {
    const id = journal.id!, postings = journal.postings!.filter(p => !p.is_deleted), cash = onBroker(journal, scope);
    const prior = date <= since && (input.possible?.has(id) || id <= start.last_journal_id);
    const lots = input.reconciliation;
    const holding = date > since && (!cash && lots && date <= lots.as_of && postings.some(p => isPosting(p, lots.account, lots.dimension)) ||
      historical.has(id) && historical.get(id) === entryDigest(journal));
    const income = postings.some(p => p.type === "C" && isIncome(p.accounts_id));
    // Older charts can omit the type of fee, withholding and exchange accounts.
    const disposal = postings.some(p => p.type === "C" && [1550, 1551].includes(p.accounts_id));
    const other = postings.some(p => p.type === "D" && !isPosting(p, scope.broker_account, scope.broker_dimension_id) &&
      input.isCovered(p.accounts_id) && ![8335, 8500, 8610].includes(p.accounts_id) && !(disposal && [1550, 1551].includes(p.accounts_id)));
    if (income && other) accruals.add(id);
    if (!journal.registered) return false;
    if (prior && cash && accruals.has(id)) settledBy.set(id, "start");
    if (holding && !cash) settledBy.set(id, "lots");
    if (accruals.has(id) && [...moves.values()].some(row => incomeMatches(row, journal) || row.kind === "income" && isNear(row, { date }))) return false;
    if (holding) return !cash || ![...moves.values()].some(row => isNear(row, { date }));
    if (!prior) return false;
    if (saved) return saved.books.length > 0 && !changed(saved, entryDigest(journal)) && saved.books.every(key => !moves.has(key));
    // Bank payment can precede both the deposit and the purchase.
    if (start.balanced && !cash && !income && postings.some(p => p.type === "C" && isBank(p))) {
      const debits = postings.filter(p => p.type === "D" && [1550, 1551].includes(p.accounts_id));
      if (debits.length) try {
        const named = namedSecurities(journal), amounts = canonicalPoolPostings(debits, journal);
        const buys = input.known.filter(({ trade }) => trade?.type === "Buy" && isNear(trade, { date }) &&
          (!named.length || named.includes(trade.isin)) && (named.length && trade.date > since || amounts.some(p => matchesPrice(trade, p.amount_cents))));
        return !buys.length || buys.some(row => row.date <= since);
      } catch { return false; }
    }
    if (oldNumber) return true;
    if (cash && start.balanced) return true;
    if (![...moves.values()].some(row => isNear(row, { date }))) return true;
    if (cash) try {
      const amount = journalBrokerNetCents(journal, broker);
      return input.known.some(row => row.date <= since && row.eur === amount && isNear(row, { date }));
    } catch { return false; }
    return false;
  }
  // Each selected journal either has a known purpose or goes through the owner decision below.
  const classify = (journal: Journal): JournalState | Entry => {
    const id = journal.id!, date = journal.effective_date.slice(0, 10), original = input.brokerless?.get(id), claim = claimOf(original ?? numberOf(journal));
    const foreign = claim && claim.kind !== "movement" && claim.account.toUpperCase() !== scope.lightyear_account;
    const names = foreign ? [] : claim === undefined ? [...(brokerKeys.get(numberOf(journal).replace(/^LY:/, "")) ?? [])] : claim.kind === "movement" ? [claim.key] : claim.kind === "valuation" ? [VALUATION + claim.day] : claim.members.map(member => hashes.get(member));
    const last = claim === undefined ? date : claim.kind === "movement" ? keyDay(claim.key) : claim.kind === "valuation" ? claim.day : addUtcDays(addUtcDays(`${claim.month}-01`, 32).slice(0, 8) + "01", -1);
    if (!claim && date <= since) for (const word of journalWords(journal)) {
      for (const key of brokerKeys.get(word) ?? []) if (moves.has(key) && !names.includes(key)) names.push(key);
    }
    const namesLater = names.some(key => key && (moves.has(key) || (key.startsWith(VALUATION) && key.slice(3) > since)));
    const saved = savedOf.get(id);
    const unchanged = claim && (original ? original === numberOf(journal) : !originalNumbers.has(numberOf(journal))) && isUnchanged(journal, input.isCovered);
    if (unchanged && !saved && !original && claim.kind === "movement" && !onBroker(journal, scope) &&
      journal.postings?.some(p => !p.is_deleted && input.isCovered(p.accounts_id))) {
      elsewhere.add(id);
      return "assigned";
    }
    const oldNumber = date <= since && id <= start.last_journal_id && (!!claim || legacyNumber(numberOf(journal)));
    if (unchanged && oldNumber && journal.registered && !namesLater) return "confirmed";
    if (!unchanged && confirmation(journal, date, oldNumber, saved) && (!claim && !saved || date <= since) && !namesLater && !given.has(id)) return "confirmed";
    if (unchanged && !saved && foreign) return "assigned";
    const named = new Set([...names, ...saved?.books ?? [], ...saved?.former ?? []].filter((key): key is string => !!key && (moves.has(key) || key.startsWith(VALUATION))));
    for (const key of named) if (input.list.get(key)?.changed === "gone" && !replacements.has(key)) {
      const peers = [...moves.keys()].filter(k => { const candidate = input.list.get(k); return candidate && candidate.changed !== "gone" && isReplacement(input.list.get(key)!, candidate); });
      replacements.set(key, peers);
      if (peers.length) for (const peer of [key, ...peers]) displaced.add(peer);
    }
    const correction = !!unchanged && names.some(key => key && list.get(key)?.changed);
    if (unchanged && !saved && !correction) {
      if (last <= since && id <= start.last_journal_id) return "confirmed";
      // Lightyear does not show the movement, although all of that day has been read.
      const isStray = last <= covered && claim.kind !== "valuation" && names.some(key => key === undefined || !moves.has(key));
      if (date > since && last > since && !isStray && !names.some(key => key && claims.has(key))) {
        for (const [i, key] of names.entries()) {
          if (key) push(claims, key, id);
          push(ourKeys, id, key ?? (claim.kind === "month" ? claim.members[i]! : ""));
        }
        return "assigned";
      }
    }
    if (!claim && !namesLater && !saved && isBankTransfer(journal, scope, input.banks) && !usdTransfers.some(row => isNear(row, { date }))) return "assigned";
    let eur: number | undefined;
    try { eur = settledBy.get(id) === "start" ? 0 : journalBrokerNetCents(journal, broker); } catch { /* An amount without a EUR value. */ }
    return { journal, id, date, digest: saved?.books.length === 0 ? sha(brokerDigest(journal)) : entryDigest(journal), ...(eur === undefined ? {} : { eur }), named: [...named], ours: claim !== undefined, correction };
  };
  for (const journal of input.journals) {
    const state = classify(journal);
    if (typeof state === "string") journalStates.set(journal.id!, state);
    else entries.set(state.id, state);
  }

  // 2. Valuations: days on which the USD was valued.
  for (const { day } of input.valuations) if (day > since) moves.set(VALUATION + day, { reference: VALUATION + day, date: day, kind: "valuation" });
  for (const key of [...claims.keys(), ...[...entries.values()].flatMap(entry => entry.named)]) if (key.startsWith(VALUATION) && key.slice(3) > since) moves.set(key, { reference: key, date: key.slice(3), kind: "valuation" });
  const isResult = (entry: Entry) => onBroker(entry.journal, scope) && entry.date >= firstUsd && entry.date > since && entry.journal.postings?.some(posting => !posting.is_deleted && !input.isCovered(posting.accounts_id));
  for (const entry of entries.values()) if (isResult(entry) && !moves.has(VALUATION + entry.date)) moves.set(VALUATION + entry.date, { reference: VALUATION + entry.date, date: entry.date, kind: "valuation" });
  const approved = new Map(input.valuations.map(row => [VALUATION + row.day, row]));
  // An owner can include plain cash in a combined entry. Bank transfers themselves never need booking here.
  for (const [key, row] of all) if (row.kind === "none" && row.eur !== undefined) moves.set(key, row);

  // 3. What the owner has said about the other entries.
  const concerns = (journal: Journal, isin: string) => {
    const named = namedSecurities(journal);
    return !named.length || named.includes(isin);
  };
  const candidates = (entry: Entry) => {
    const rows = [...moves.values()].filter(row => entry.named.includes(row.reference) || (!entry.correction && (!settledBy.has(entry.id) || row.kind === "income" || row.kind === "none" || row.transfer === "Withdrawal") &&
      (row.kind === "valuation" ? row.date === entry.date && isResult(entry) : isNear(row, entry) || incomeMatches(row, entry.journal))));
    if (!entry.named.length && rows.every(row => row.kind === "none")) return [];
    return rows.sort((a, b) => a.date.localeCompare(b.date) || a.reference.localeCompare(b.reference));
  };
  const supplement = (entry: Entry, key: string) => !entry.ours && !onBroker(entry.journal, scope) && moves.get(key)?.trade?.type === "Buy";
  const inForce = new Map<number, AnswerFact>(), answers: AnswerFact[] = [], asked = new Map<number, { entry: Entry; rows: Movement[] }>();
  const version = ({ reference }: Pick<Movement, "reference">) => {
    const parts = list.get(reference)?.parts;
    if (!parts) return "";
    const shown = ({ count, rows, changed, last }: ListedMovement) => [count, factsShown(rows), Array.isArray(changed) ? factsShown(changed) : changed, ...last ? [factsShown(last)] : []];
    return sha(parts.length === 1 ? shown(parts[0]!) : parts.map(part => [part.rows[0]!.reference, ...shown(part)]));
  };
  const priorOwners = new Map<string, number[]>();
  for (const answer of input.saved) for (const key of answer.books) push(priorOwners, key, answer.journal_id);
  const questionId = (entry: Entry, rows: readonly Movement[]) => sha([brokerDigest(entry.journal), rows.map(row => [row.reference, row.date, row.usd, row.eur, version(row),
    [...claims.get(row.reference) ?? [], ...priorOwners.get(row.reference) ?? []].filter(id => id !== entry.id).map(id => brokerDigest(byId.get(id)))])]).slice(0, 16);
  if (given.size !== (input.given ?? []).length) issues.push("own_entries: an entry is there more than once.");
  for (const id of given.keys()) if (!entries.has(id)) issues.push(`own_entries: entry ${id} is not an entry made by hand on this account, so it needs no answer.`);
  for (const entry of entries.values()) {
    const answer = given.get(entry.id), saved = savedOf.get(entry.id);
    entry.named.push(...entry.named.flatMap(key => replacements.get(key) ?? []));
    const rows = candidates(entry);
    if (answer && answer.question_id === questionId(entry, rows)) {
      const unknown = answer.books.find(key => !rows.some(row => row.reference === key)), taken = answer.books.find(key => claims.has(key) && (list.get(key)?.count ?? 1) === 1 && !supplement(entry, key));
      if (unknown !== undefined) issues.push(`own_entries: entry ${entry.id} names a reference that Lightyear does not show as a trade, a conversion or income.`);
      else if (taken !== undefined) issues.push(`own_entries: entry ${entry.id} cannot book ${wrap(taken)}, because entry ${claims.get(taken)!.join(" and ")} already does. If both are there, delete one of them.`);
      const fact: AnswerFact = { ...scope, kind: "answer", journal_id: entry.id, date: entry.date, digest: answer.books.length ? entryDigest(entry.journal) : sha(brokerDigest(entry.journal)), books: [...new Set(answer.books)], shown: rows.map(row => row.reference), versions: rows.map(version) };
      const former = [...new Set([...saved?.former ?? [], ...saved?.books.filter(key => saved.digest !== entry.digest || !fact.books.includes(key)) ?? []])];
      if (former.length) fact.former = former;
      const tools = fact.books.flatMap(key => (claims.get(key) ?? []).map((id): [string, number] => [key, id]));
      for (const [key, id] of saved?.claims ?? []) if (fact.books.includes(key) && !claims.get(key)?.includes(id)) tools.push([key, id]);
      if (tools.length) fact.claims = tools;
      inForce.set(entry.id, fact); answers.push(fact);
    } else {
      if (answer) notes.push(`The answer about entry ${entry.id} was not taken, because the entry or the rows are not the ones of its question any more. See needs_decision.`);
      if (!answer && saved && !changed(saved, entry.digest) && (!saved.books.length || rows.every(row => { const index = saved.shown.indexOf(row.reference); return index >= 0 && (saved.versions ? saved.versions[index] === version(row) : !list.get(row.reference)?.changed && (list.get(row.reference)?.count ?? 1) === 1); }))) inForce.set(entry.id, saved);
      else asked.set(entry.id, { entry, rows });
    }
  }
  const owners = new Map<string, number[]>(), lost = new Map<string, number[]>();
  for (const [id, { books }] of inForce) for (const key of books) push(owners, key, id);
  // Keep the former links even after an answer. The remaining postings still have to add up.
  for (const [id, saved] of savedOf) {
    const answer = inForce.get(id);
    for (const [key, tool] of (answer ?? saved).claims ?? []) if (!byId.has(tool)) push(lost, key, tool);
    for (const key of (answer ?? saved).former ?? []) if (!(answer ?? saved).books.includes(key)) push(lost, key, id);
    if (!answer && changed(saved, entries.get(id)?.digest)) for (const key of saved.books) push(lost, key, id);
  }
  for (const answer of answers) {
    // Re-answering the survivors alone cannot replace a deleted journal.
    const missing = answer.books.flatMap(key => (lost.get(key) ?? []).flatMap(id => {
      const link = `${key}|${id}`;
      return byId.has(id) || owners.get(key)?.some(owner => !savedOf.get(owner)?.books.includes(key) || savedOf.get(owner)?.missing?.includes(link)) ? [link] : [];
    }));
    if (missing.length) answer.missing = missing;
  }

  // 4. One state for every movement.
  const naming = new Map<string, number[]>(), near = new Map<string, number[]>();
  for (const { entry, rows } of asked.values()) for (const row of rows) {
    if (entry.named.includes(row.reference)) push(naming, row.reference, entry.id);
    else if (row.trade?.type !== "Sell" || onBroker(entry.journal, scope) || concerns(entry.journal, row.trade.isin)) push(near, row.reference, entry.id);
  }
  const names = (ids: readonly number[]) => ids.slice(0, 5).join(", ") + (ids.length > 5 ? ` and ${ids.length - 5} more` : "");
  const askText = (ids: readonly number[]) => `Entry ${names(ids)} on the Lightyear account may already book this row. The owner has to say which rows it books: see needs_decision.`;
  const states = new Map<string, State>();
  const occupied = new Map<string, number>(), superseded = new Set<string>();
  for (const [id, answer] of inForce) {
    const claim = claimOf(numberOf(entries.get(id)!.journal));
    if (claim?.kind === "movement" && !answer.books.includes(claim.key) && numberDigest(numberOf(entries.get(id)!.journal))) occupied.set(claim.key, id);
    for (const key of entries.get(id)!.named) {
      const peers = replacements.get(key);
      if (peers?.length === 1 && answer.books.includes(peers[0]!) && !conflicting.has(key) && !conflicting.has(peers[0]!) &&
        !claims.has(key) && !owners.has(key) && !naming.has(key)) {
        superseded.add(key);
        moves.delete(key);
      }
    }
  }
  const amountsOf = (rows: ListedMovement["rows"]) => rows.map(row =>
    [row.ccy, row.quantity, row.gross_amount, row.fee, row.tax_amount, row.net_amount].join("|")).sort().join("/");
  for (const [key, row] of moves) {
    const tool = claims.get(key) ?? [], own = owners.get(key) ?? [], listed = list.get(key), naming_ = naming.get(key) ?? [], near_ = near.get(key) ?? [];
    const changedAmounts = listed?.changed && listed.parts.some(part =>
      Array.isArray(part.changed) && amountsOf(part.rows) !== amountsOf(part.changed));
    const changeNotice = listed?.changed === "gone" ? "Lightyear does not show it any more"
      : changedAmounts ? "Lightyear now shows it with other amounts" : "the Lightyear readings disagree about this movement";
    const gone = (lost.get(key) ?? []).filter(id => own.length ? own.some(owner => !inForce.get(owner)?.missing?.includes(`${key}|${id}`))
      : !byId.has(id) && savedOf.get(id)?.claims?.some(([ref, journal]) => ref === key && tool.includes(journal)));
    const disputed = (ids: readonly number[], message: string, isAsked = naming_.length + near_.length > 0): State => ({ state: "disputed", ids: [...new Set([...ids, ...naming_, ...near_])], message: isAsked && !message ? askText([...naming_, ...near_]) : message, ...(isAsked ? { asked: true as const } : {}) });
    const open = (): State => {
      if (occupied.has(key)) return disputed([occupied.get(key)!], `Entry ${occupied.get(key)} still has this movement's number but books something else. Ask the owner to renumber it and preview again.`);
      if (listed?.changed) {
        const reason = listed.changed === "gone" ? "Lightyear showed this movement earlier and does not show it any more"
          : changedAmounts ? "Lightyear showed this movement earlier with other amounts" : "The Lightyear readings disagree about this movement";
        return disputed(tool, `${wrap(row.title ?? key)}. ${reason}. Compare it with Lightyear: book it by hand and answer the question about that entry, or confirm a later start.`);
      }
      const valuation = approved.get(key);
      if (valuation && !valuation.has_journal) return near_.length ? disputed([], "") : { state: "booked", by: "tool", ids: [] };
      const unread = input.unread.filter(journal => isNear(row, { date: journal.effective_date.slice(0, 10) }));
      return near_.length ? disputed([], "") : unread.length ? disputed(unread.map(journal => journal.id!), `Entry ${names(unread.map(journal => journal.id!))} may already book this row, but it could not be read. Repeat later.`) : { state: "open" };
    };
    const state: State = list.get(key)?.parts.some(part => conflicting.has(part.rows[0]!.reference))
      ? disputed([...tool, ...own], "The same broker reference identifies different movements. Check the original statement, correct the books and confirm a new start after them.")
      : displaced.has(key) && !own.length ? disputed(tool, "A movement disappeared and its time or quantity may have changed. Check both versions, correct the entry and answer own_entries, or confirm a later start.")
      : (listed?.count ?? 1) > 1 && !own.length ? disputed(tool, "Lightyear shows two movements that cannot be told apart. Book them by hand and answer the question about that entry with own_entries.")
      : listed && !isMovementKey(key) && !own.length ? disputed(tool, "The statement does not give a unique movement key. Check its time, ticker, currency and broker reference, or book it by hand and answer own_entries.")
      : listed?.changed && !own.length ? open()
      : earlier.has(key) && !tool.length && !own.length && !earlier.get(key)!.some(id => inForce.has(id)) &&
          naming_.every(id => earlier.get(key)!.includes(id)) ? { state: "booked", by: "tool", ids: earlier.get(key)! }
      : naming_.length ? disputed([...tool, ...own], "", true)
      : tool.length > 1 || (tool.length && own.some(id => !supplement(entries.get(id)!, key)) && (listed?.count ?? 1) === 1) ? disputed([...tool, ...own], `Entries ${names([...tool, ...own])} both book this movement. Show the owner both, and delete the one that is there twice.`)
      : gone.length ? disputed([...tool, ...own, ...gone], `Entry ${names([...tool, ...own])} booked this movement together with entry ${names(gone)}, which is gone or was changed. Restore it or confirm a new start.`)
      : tool.length + own.length ? { state: "booked", by: own.length ? "owner" : "tool", ids: [...own, ...tool] } : open();
    states.set(key, state);
    if (gone.length) for (const id of own) { const entry = entries.get(id)!; asked.set(id, { entry, rows: candidates(entry) }); }
    if ((row.kind === "none" && !own.length) || (row.kind === "valuation" && state.state === "open" && !approved.has(key) && !lost.has(key))) {
      moves.delete(key);
      if (row.kind === "none") states.set(key, { state: "none" });
    }
    if (listed?.changed) notes.push(`${wrap(key)}: ${wrap(row.title ?? key)}`);
    if (listed?.changed && tool.length + own.length) notes.push(`${wrap(key)} has entry ${names([...tool, ...own])}, but ${changeNotice}. Show the owner.`);
  }
  for (const key of all.keys()) if (!states.has(key)) states.set(key, { state: "none" });
  // A conversion that a trade or income takes with it shares its state.
  for (const { reference, part_of } of input.known) if (part_of !== undefined && states.has(part_of)) states.set(reference, states.get(part_of)!);
  // Dated up to the start, but not among what the owner confirmed.
  for (const row of input.known) {
    const { reference: key, date: day } = row;
    // USD sweeps have no journal but the confirmed cash-plus-units balance
    // depends on exactly the sweep evidence reviewed at the opening.
    const sweep = row.kind === "none" && row.is_cash_fund;
    if (day > since || row.kind === "none" && !row.transfer && !sweep || row.part_of) continue;
    if (day < start.seen_from && !input.list.get(key)?.rows.some(row => inOverlap(row, start.seen_from, since))) continue;
    const index = start.before.indexOf(key);
    if (index >= 0 && (start.versions ? start.versions[index] === version(row) : !sweep)) continue;
    const message = `It is dated ${day}, up to the start line (${since}), but ${index < 0 ? "appeared only" : "changed"} after the owner confirmed the start. Confirm the start of ${since} again with what Lightyear held then, or a later one.`;
    moves.set(key, row);
    states.set(key, { state: "disputed", ids: [], message });
    notes.push(`${wrap(key)}: ${message}`);
  }

  for (const id of entries.keys()) {
    const answer = inForce.get(id);
    journalStates.set(id, !answer || asked.has(id) ? "unresolved" : answer.books.length ? "assigned" : "excluded");
  }
  const journals = input.journals.filter(j => !elsewhere.has(j.id!) && (j.registered || journalStates.get(j.id!) !== "excluded"));

  // 5. Questions: an entry near a movement (including one already booked), that names a movement, or that came after the start was confirmed.
  const questions = [...asked.values()].filter(({ entry, rows }) => {
    if (entry.named.length || entry.ours || !entry.journal.registered || entry.journal.postings?.some(p => !p.is_deleted && input.isCovered(p.accounts_id) && !isPosting(p, scope.broker_account, scope.broker_dimension_id)) || (entry.date <= since && entry.id > start.last_journal_id) || rows.length) return true;
    notes.push(`Entry ${entry.id} has no matching movement. Check the dates and read the complete period, or confirm reconciled lots after it.`);
    return false;
  }).map(({ entry, rows }): EntryQuestion => {
    const number = numberOf(entry.journal), hint = addsUp(entry.eur, rows.filter(row => states.get(row.reference)!.state !== "booked"));
    const missing = new Set(entry.named.flatMap(key => lost.get(key) ?? []));
    return {
      code: "lightyear_own_entry", journal_id: entry.id, question_id: questionId(entry, rows), date: entry.date,
      ...(number ? { document_number: wrap(number) } : {}), ...(entry.journal.title ? { title: wrap(entry.journal.title) } : {}), ...(entry.eur === undefined ? {} : { broker_eur: entry.eur / 100 }),
      rows: rows.map(({ reference, date, kind, title, usd, eur }) => { const state = states.get(reference)!, ids = state.state === "booked" ? state.ids : [...claims.get(reference) ?? [], ...owners.get(reference) ?? []]; return { reference: wrap(reference), date, kind, ...(title ? { title: wrap(title.replaceAll("|", " ")) } : {}), ...(usd === undefined ? {} : { usd: usd / 100 }), ...(eur === undefined ? {} : { eur: eur / 100 }), ...(ids.length ? { entries: ids } : {}) }; }),
      ...(hint ? { adds_up: hint.map(wrap) } : {}),
      ask: `Entry ${entry.id} on the Lightyear account ${entry.ours ? "has a number of these tools, but it was changed or copied, or Lightyear does not show its movement" : "was made by hand"}. Show the owner the entry (get_journal) and these rows, and ask which of them it books. ` +
        (missing.size ? `Entry ${names([...missing])} is missing or changed. Restore it or confirm a new start. ` : "") +
        (rows.some(row => list.get(row.reference)?.changed) ? "If the reading was wrong, restore the correct statement and preview again. For a changed row you name, the latest reading supplies the amounts and quantity. Naming a row no longer shown confirms it exists with its last known amounts and quantity. " : "") +
        (rows.some(row => displaced.has(row.reference) && !conflicting.has(row.reference)) ? "For one replacement of a vanished movement, correct the original entry and name only the replacement. If unsure, reconcile and confirm a later start. " : "") +
        `Then repeat this preview with own_entries: [{ journal_id: ${entry.id}, question_id, books: [references] }], or books: [] when it books none of them${entry.date <= since ? " or only movements already in the start" : ""}. The answer is saved when the plan is executed. It is asked again if the entry or the rows change.`,
    };
  }).sort((a, b) => (input.earlier && Number(byId.get(a.journal_id)?.registered) - Number(byId.get(b.journal_id)?.registered)) || a.date.localeCompare(b.date) || a.journal_id - b.journal_id);
  const [first, ...rest] = questions.slice(0, QUESTIONS_SHOWN), left = questions.length - QUESTIONS_SHOWN;

  if (left > 0) notes.push(`More entries waiting for identification after these answers: ${questions.slice(QUESTIONS_SHOWN).map(q => q.journal_id).join(", ")}.`);

  // 6. Which entries belong together, for the EUR value of the USD.
  const groups: BookedGroup[] = [], grouped = new Set<string>();
  const keysOf = (id: number) => ourKeys.get(id) ?? inForce.get(id)?.books ?? [];
  for (const [key, state] of states) {
    if (state.state !== "booked" || grouped.has(key) || !moves.has(key) || !state.ids.length) continue;
    const keys = new Set([key]), ids = new Set(state.ids);
    for (const id of ids) for (const member of keysOf(id)) {
      keys.add(member);
      for (const other of [...claims.get(member) ?? [], ...owners.get(member) ?? []]) ids.add(other);
    }
    for (const member of keys) grouped.add(member);
    const journals = [...ids].map(id => byId.get(id)!);
    let broker_cents = 0, incomplete = [...keys].some(member => states.get(member)?.state !== "booked");
    try { for (const journal of journals) if (settledBy.get(journal.id!) !== "start") broker_cents += journalBrokerNetCents(journal, broker); } catch { incomplete = true; }
    const missing = new Set([...keys].flatMap(key => lost.get(key) ?? []));
    if (ids.size > 1) for (const id of ids) if (inForce.get(id)?.former?.some(key => keys.has(key))) missing.add(id);
    const monthly = journals.some(j => ourKeys.has(j.id!) && numberOf(j).startsWith("LY:MONTH:"));
    const deposit = keys.size === 1 && moves.get(key)?.transfer === "Deposit" && moves.get(key)?.usd;
    if (deposit && (broker_cents <= 0 || !journals.some(j => j.postings?.some(p => !p.is_deleted && p.type === "C" && isBank(p))))) incomplete = true;
    groups.push({ ids: [...ids], keys: [...keys], by: [...keys].every(k => claims.has(k)) ? "tool" : "owner", broker_cents, journals, ...(missing.size ? { changed: [...missing] } : {}),
      ...(monthly ? { monthly: true as const } : {}),
      ...(incomplete ? { incomplete: `Entry ${names([...ids])} cannot be allocated in full. ${deposit ? "Check the USD deposit debits the broker and credits the bank. " : ""}Restore or correct the disputed movements and entry, or confirm a new start and lots after them.` } : {}) });
  }
  for (const { ids, journals } of groups) if (journals.some(journal => !journal.registered)) notes.push(`Entry ${ids.join(" and ")} includes an unconfirmed draft. Check and register it in e-arveldaja.`);
  for (const [key, row] of moves) if (row.kind === "valuation" && states.get(key)?.state === "open") notes.push(`The valuation for ${row.date} has lost its entry. Restore it, revalue that day or withdraw it with mode "drop".`);
  const ledger = input.ledger ?? journals, unresolved = [...asked.values()].map(({ entry }) => entry);
  const unsettled: Coverage["unsettled"] = (isin, account, dimension, asOf) => unresolved.filter(({ journal, date }) =>
    (date > asOf || !journal.registered) && journal.postings?.some(p => isPosting(p, account, dimension)) && concerns(journal, isin));
  const sharedBankEntry = (journal: Journal) => !!onBroker(journal, scope) && !!journal.postings?.some(p =>
    !p.is_deleted && !isPosting(p, scope.broker_account, scope.broker_dimension_id) &&
    (p.accounts_id === scope.broker_account || isBank(p)));
  const explainsCost: Coverage["explainsCost"] = (group, trade, debit, { investment_account: account, investment_dimension_id: dimension, feeAccount = 8335, fxAccount = 8500, gainAccount = 8330, lossAccount = 8335 }) => {
    const funding = group.keys.map(k => moves.get(k));
    const deposit = funding.some(m => m?.transfer === "Deposit"), income = funding.some(m => m?.kind === "income");
    for (const p of group.journals[0]!.postings ?? []) {
      if (p.is_deleted || isPosting(p, account, dimension) || isPosting(p, scope.broker_account, scope.broker_dimension_id)) continue;
      if (p.accounts_id === account || p.accounts_id === scope.broker_account) return false;
      if (p.accounts_id === feeAccount || p.accounts_id === fxAccount) continue;
      if (trade.type === "Sell") {
        if (p.accounts_id !== (p.type === "C" ? gainAccount : lossAccount)) return false;
      } else if (!(deposit && p.type === "C" && isBank(p)) && !(income && (isIncome(p.accounts_id) || p.accounts_id === 8610))) return false;
    }
    if (trade.type === "Sell") return debit < 0 && group.keys.length === 1;
    return matchesPrice(trade, debit, -group.broker_cents);
  };
  const monthlyOf = (key: string) => {
    const journal = byId.get(claims.get(key)?.[0]!);
    return journal && numberOf(journal).startsWith("LY:MONTH:") ? journal : undefined;
  };
  return { journalStates, ledger, settledBy, sharedBankEntry, explainsCost, monthlyOf, unsettled, of: key => states.get(key) ?? { state: "open" }, version: reference => version({ reference }), checkpoints: approved, superseded, groups, movements: moves, answers, journals, notes, ...(issues.length ? { issue: issues.join(" ") } : {}),
    questions: first === undefined ? [] : [left > 0 ? { ...first, ask: `${first.ask} After these ${QUESTIONS_SHOWN} entries ${left} more wait for an answer. Give all answers so far each time.` } : first, ...rest] };
}

/** Signed EUR cents that a journal moves on an account. */
export const accountCents = (journal: Journal, account: number, dimension: number | null = null) => canonicalPoolPostings(journal.postings ?? [], journal)
  .filter(posting => isPosting(posting, account, dimension)).map(posting => posting.type === "D" ? posting.amount_cents : -posting.amount_cents);

function confirmLots(journals: readonly Journal[], account: number, dimension: number | undefined, isin: string, date: string) {
  let balance = 0;
  for (const j of journals) if (!j.is_deleted && j.effective_date.slice(0, 10) <= date && j.postings?.some(p => isPosting(p, account, dimension)))
    for (const amount of accountCents(j, account, dimension)) balance += amount;
  return `For ${isin}, confirm reconciled lots with cost_basis, as_of ${date} or later and before selling. Account ${account} on ${date}: ${(balance / 100).toFixed(2)} EUR. If there is no such day, book the sale by hand and reconcile after it.`;
}

/** A broker group establishes cash, not individual purchase prices. */
export function investmentAmounts(coverage: Pick<Coverage, "of" | "groups"> & Partial<Coverage>,
  orders: ReadonlyArray<{ trade: InvestmentTrade }>, accounts: InvestmentAccounts, asOf: string, failed?: ReadonlyMap<BookedGroup, string>) {
  const { investment_account: account, investment_dimension_id: dimension } = accounts;
  const groups = new Map(coverage.groups.flatMap(g => g.keys.map(k => [k, g] as const)));
  const trades = new Map<string, InvestmentTrade[]>(), monthly = new Map<Journal, { group: BookedGroup; difference: number; pending: Set<InvestmentTrade> }>();
  for (const { trade } of orders) trades.set(trade.reference, [...trades.get(trade.reference) ?? [], trade]);
  const next = new Map<string, string>(), disposals = new Map<InvestmentTrade, string>();
  for (const { trade } of [...orders].reverse()) {
    if (trade.type === "Sell") next.set(trade.isin, trade.date);
    else if (next.has(trade.isin)) disposals.set(trade, next.get(trade.isin)!);
  }
  const pending = new Map<string, { id: number; date: string }[]>();
  const hold = (isin: string) => {
    const waiting = coverage.unsettled?.(isin, account, dimension, asOf) ?? [];
    const all = [...waiting, ...pending.get(isin) ?? []];
    if (all.length) return `Check investment entry ${[...new Set(all.map(e => e.id))].join(", ")}. ${waiting.length ? "Use books: [] if unrelated. " : ""}${confirmLots(coverage.ledger ?? [], account, dimension, isin, all.map(e => e.date).sort().at(-1)!)}`;
  };
  const amount = (trade: InvestmentTrade, calculated?: number) => {
    const group = groups.get(trade.reference);
    if (!group) return "Restore the missing investment journal or confirm a new start.";
    const issue = failed?.get(group) ?? group.incomplete;
    if (issue) return issue;
    const [journal] = group.journals;
    const members = group.keys.flatMap(key => trades.get(key) ?? []);
    // A correction to one order leaves the original monthly total and the other orders intact.
    const summary = group.monthly && (group.journals.length === 1 ? journal : coverage.monthlyOf?.(trade.reference));
    if (summary) {
      if (!monthly.has(summary) && members.every(t => t.date > asOf))
        monthly.set(summary, { group, difference: accountCents(summary, account, dimension).reduce((a, b) => a + b, 0), pending: new Set() });
      const total = monthly.get(summary);
      if (total && calculated === undefined) total.pending.add(trade);
      else if (total) { total.pending.delete(trade); total.difference -= calculated!; }
      const state = coverage.of(trade.reference);
      if (state.state === "booked" && state.by === "tool" && !group.changed) return calculated;
    } else if (journal && group.journals.length === 1 && members.length === 1 && !group.changed) {
      const amounts = accountCents(journal, account, dimension);
      if (trade.type === "Sell" && group.by === "tool" && !amounts.length) return 0;
      if (amounts.length === 1 && (group.by === "tool" || coverage.explainsCost?.(group, trade, amounts[0]!, accounts))) return amounts[0];
    }
    // A summary may cover purchases on both sides of the very sale we need to cost.
    const sale = disposals.get(trade);
    const dates = members.filter(t => t.type === "Buy" && (!sale || t.date < sale)).map(t => t.date);
    for (const j of group.journals) {
      if (sale && members.some(t => {
        const owner = coverage.of(t.reference);
        return t.type === "Buy" && t.date > sale && owner.state === "booked" && owner.ids.includes(j.id!);
      })) continue;
      if (j.postings?.some(p => isPosting(p, account, dimension))) dates.push(j.effective_date.slice(0, 10));
    }
    const day = [...dates, trade.date].sort().at(-1)!;
    if (day > asOf) {
      pending.set(trade.isin, [...pending.get(trade.isin) ?? [], ...group.ids.map(id => ({ id, date: day }))]);
      return hold(trade.isin);
    }
  };
  return { amount, hold, verify: () => {
    const invalid = new Map(failed);
    // A known correction can hold one security. A missing order invalidates the monthly total.
    for (const { group, difference, pending: missing } of monthly.values()) {
      if (difference && (!missing.size || [...missing].some(t => !pending.has(t.isin))))
        invalid.set(group, `Restore the orders behind entry ${group.ids.join(", ")} or confirm reconciled lots after it.`);
    }
    return invalid.size > (failed?.size ?? 0) ? invalid : undefined;
  } };
}
