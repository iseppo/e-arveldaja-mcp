import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vitest";
import { resetAccountingRulesCache } from "../accounting-rules.js";
import { parseAccountStatement } from "../lightyear/csv.js";
import { factsOf } from "../lightyear/account-facts.js";
import { earlierTradeStore, type EarlierPoolRecord, type EarlierTrade } from "../lightyear/earlier-records.js";
import type { StartFact, SavedLot } from "../lightyear/account-facts.js";
import { baseNumber, claimOf } from "../lightyear/numbers.js";
import { memberHash } from "../lightyear/movement-key.js";
import { replayPositions } from "../lightyear/positions.js";
import { dollarExchanges } from "../lightyear/exchange-fees.js";
import { exchangeFees } from "../lightyear/trade-planner.js";
import { extractPoolConversions } from "../lightyear/trade-valuation.js";
import { extractTrades } from "../lightyear/trade-extraction.js";
import { openRun } from "../lightyear/run.js";
import { STATE_STORE_FILES } from "../tools/accounting-data-transfer.js";
import type { Journal } from "../types/api.js";
import { lightyearStatementCsv } from "./lightyear-rows.js";
import { valued, type Held } from "./lightyear-ledger-model.js";
import { movement, type Row, type Spec } from "./lightyear-moves.js";
import { BANK_JOURNAL, poolOpening, rateFetch, setupPoolTool, type PoolToolEnv } from "./lightyear-pool-harness.js";
import { useMovementKeys } from "./lightyear-names.js";
import { twinDeposit, twinPages, twinRows, type Twin } from "./lightyear-twin.js";

/**
 * Books that the three Lightyear tools fill from synthetic movements, over the rules bundle of a temporary folder. The test file
 * mocks bounded-read, file-validation, progress and audit-log, and hands out {@link files}.
 */
useMovementKeys();
export const files = new Map<string, string>();
export const TODAY = "2026-10-31", MARCH_FIRST = "2026-03-01", MARCH_LAST = "2026-03-31";
const ORIGINAL_RULES_DIR = process.env.EARVELDAJA_RULES_DIR;
export function freshBooks(): void {
  process.env.EARVELDAJA_RULES_DIR = join(mkdtempSync(join(tmpdir(), "ly-books-")), "accounting-rules");
  resetAccountingRulesCache();
}
/** A new installation that has only what the export of the company's data carries. */
export function moveBooks(): void {
  const from = process.env.EARVELDAJA_RULES_DIR!;
  freshBooks();
  const to = process.env.EARVELDAJA_RULES_DIR!;
  mkdirSync(to, { recursive: true });
  for (const file of STATE_STORE_FILES) if (existsSync(join(from, file))) copyFileSync(join(from, file), join(to, file));
}
export function forgetBooks(): void {
  vi.useRealTimers();
  if (ORIGINAL_RULES_DIR === undefined) delete process.env.EARVELDAJA_RULES_DIR;
  else process.env.EARVELDAJA_RULES_DIR = ORIGINAL_RULES_DIR;
  resetAccountingRulesCache();
}

// ---- the tools -----------------------------------------------------------------
export type Payload = Record<string, unknown> & {
  plan_handle?: string; error?: string; status?: string; cost_basis?: { closing_lots?: Array<{ carrying_cents: number }> };
  needs_decision?: Array<{ code?: string; journal_id?: number; question_id?: string; rows?: Array<{ reference: string }>; as_of: string; meaning?: string; statement_usd: number | null; next_action: { tool: string; args: Record<string, unknown> }; in_doubt?: string[] }>;
};
type Env = PoolToolEnv<Payload>;
type Name = "trades" | "distributions" | "revaluation" | "parse";
export type Source = "csv" | "mcp";
export type Order = readonly Exclude<Name, "revaluation" | "parse">[];
export type Method = "fifo" | "weighted_average";
export interface Books {
  opening?: StartFact;
  method: Method; env?: Env; lots: unknown[]; text: string;
  /** The answers of every round; `text` holds the last one. */
  log?: string; refused?: boolean;
  /** USD cents of an approved opening at the end of February. Null: the company has no USD pool yet. */
  usd: number | null;
  /** The USD held then, when no pool and no reading shows it, and what an older statement shows of it. */
  unseen?: number;
  past?: readonly Twin[];
  journals?: readonly Journal[]; earlier?: EarlierPoolRecord[];
  /** The list of journals has no postings, as in e-arveldaja. */
  bareList?: true;
  /** Another answer of the ECB. */
  fetch?: ReturnType<typeof rateFetch>;
  settled?: Settled;
  /** How often the owner confirmed a starting balance. */
  confirmed?: number;
  /** A day that a tool asked an opening for, although the opening tool does not show the USD that is there. */
  unopened?: string;
}
const account = { lightyear_account: "TESTACCT1", broker_account: 1120, file_path: undefined };
/** Journals that have nothing to do with Lightyear, or are gone. None may change anything. */
export const NOISE = [null, "", "  ", "KD-15"].map((document_number, index) => ({ ...BANK_JOURNAL, id: 8900 + index, document_number }) as Journal);
/** A Lightyear entry that somebody made by hand on that day. */
export const byHand = (day: string): Journal => ({ id: 8950, document_number: null, title: "Lightyear", operation_type: "ENTRY", effective_date: day, registered: true, is_deleted: false,
  postings: [{ accounts_id: 1550, type: "D", amount: 7.77 }, { accounts_id: 1120, type: "C", amount: 7.77 }] } as unknown as Journal);
const foreign = (id: number | null | undefined) => typeof id === "number" && id >= 8900 && id <= BANK_JOURNAL.id!;
const DEFAULTS = {
  trades: ["book_lightyear_trades", { investment_account: 1550, fee_account: 8335, gain_loss_account: 8330, loss_account: 8335, fx_account: 8500 }],
  distributions: ["book_lightyear_distributions", { income_account: 8320, tax_account: 8610 }],
  revaluation: ["book_lightyear_fx_revaluation", { fx_account: 8500 }],
  parse: ["parse_lightyear_statement", {}],
} as const;
const RATES: Record<string, string> = { "2026-03-11": "1.20", "2026-04-11": "1.20" };
export const rateOf = (day: string) => Number(RATES[day] ?? "1.25");
export function tool(name: Name, { env, ...books }: Books): Env {
  return setupPoolTool<Payload>(DEFAULTS[name][0], { ...account, ...DEFAULTS[name][1] }, {
    fetch: books.fetch ?? rateFetch("1.25", RATES), ...(books.bareList ? { bareList: true } : {}),
    ...(env ? { store: env.store, journals: [...env.ledger.values()].filter(journal => journal.id !== BANK_JOURNAL.id).map(journal => ({ ...journal, registered: true })) }
      : { journals: [...books.journals ?? []], ...(books.earlier ? { earlier: books.earlier } : {}), pool: books.opening ? [books.opening] : books.usd === null || books.earlier ? [] : [poolOpening(books.usd, books.usd * 0.9, "1.111111", "2026-02-28")] }) });
}
export const dayBefore = (day: string) => new Date(Date.parse(day) - 86400000).toISOString().slice(0, 10);
export const dayAfter = (day: string) => new Date(Date.parse(day) + 86400000).toISOString().slice(0, 10);
const LOTS = [["AMD", "US0079031078"], ["MSFT", "US5949181045"]].map(([name, isin]) => ({ isin, reference: `LOT-${name}`, acquired_on: "2026-01-05", quantity: "100", carrying_cents: 300000 }));
export const LOT_CENTS = 600000;
export const start = (method: Method, usd: number | null, journals: readonly Journal[] = []): Books => { freshBooks(); return { method, lots: LOTS, text: "", usd, journals }; };

/** Books that version 0.64.0 made from its own synthetic movements. */
export interface OldBooks { opening: number | null; monthly?: true; through?: string; specs: Array<Omit<Spec, "id">>; lots: unknown[]; journals: Journal[]; pool: EarlierPoolRecord[]; history: EarlierTrade[] }
export const OLD_BOOKS = JSON.parse(readFileSync(new URL("./lightyear-books-0-64.json", import.meta.url), "utf8")) as Record<string, OldBooks>;
export function oldBooks(name: string): Books {
  const { opening, lots, journals, pool, history } = structuredClone(OLD_BOOKS[name]!);
  freshBooks();
  if (history.length) earlierTradeStore.upsert(history);
  return { method: "fifo", lots, text: "", usd: opening, journals, earlier: pool };
}

/** The same books with one more sale of March that 0.64.0 booked and logged after everything else: 100 USD at 80 EUR. */
export function withLaterSale(books: Books): { books: Books; sale: Row } {
  const sale = movement({ id: 50, at: "2026-03-12T15:00:00Z", kind: "sell", usd: 10000 }), day = "2026-03-12", document_number = `LY:${sale.ref}`, id = 9050;
  const postings = [[1120, "D"], [1550, "C"]].map(([accounts_id, type]) => ({ accounts_id, type, amount: 80 }));
  const event = { record: "event", pool_key: books.earlier![0]!.pool_key, ref: sale.ref, ts: Date.parse(sale.at) / 1000, kind: "sell_in", usd_cents: 10000, eur_cents: 8000, document_number, journal_id: id, journal_broker_net_cents: 8000,
    state: "committed", postings: postings.map(({ accounts_id, type, amount }) => ({ accounts_id, accounts_dimensions_id: null, type, amount_cents: amount * 100 })), effective_date: day,
    recorded_at: "" } as unknown as EarlierPoolRecord;
  const journal = { id, document_number, title: "Lightyear Sell: 1.000000 MSFT", operation_type: "ENTRY", effective_date: day, registered: true, is_deleted: false, postings } as unknown as Journal;
  return { books: { ...books, journals: [...books.journals!, journal], earlier: [...books.earlier!, event] }, sale };
}

export interface Part {
  source: Source; from: string; through: string;
  /** MCP: the first day read, and the last. A CSV shows what had settled by `readTo`, when it is given. */
  readFrom?: string; readTo?: string;
  monthly?: boolean;
  /** MCP: ask for a calendar month instead of a window. */
  month?: string;
  /** Without opening lots: purchases, conversions and income only. Sales are held. */
  withoutLots?: boolean;
  skip?: string;
  /** MCP: another id for the same Lightyear account. */
  account?: string;
  /** What an entry made by hand books, as the owner answers when a tool asks about it. Without it the question stays open. */
  own?: ReadonlyMap<number, readonly Row[]>;
  /** More arguments of the tools. */
  more?: Record<string, unknown>;
}
/** The first deposit of an account. */
export const deposit = (at: string): Twin => twinDeposit(at, 1_000_000);
export function input({ source, from, through, readFrom = "2026-02-15", readTo = new Date().toISOString().slice(0, 10), month, account: id = "acct-example" }: Part, rows: readonly Row[], first: readonly Twin[] = []): Record<string, unknown> {
  const twins = [...first, ...rows.map(row => row.twin)];
  if (source === "mcp") {
    return { mcp_activity: { account_id: id, booked_through: readTo, reconciled: true, ...(month ? { month } : { from, through }), read_from: readFrom,
      pages: twinPages(twins.filter(({ item }) => item.bookedTime.slice(0, 10) >= readFrom && item.bookedTime.slice(0, 10) <= readTo)) } };
  }
  const path = `/tmp/AccountStatement-LY-TESTACCT1-${from}_${through}_en.csv`, day = ({ item }: Twin) => String(item.time).slice(0, 10);
  files.set(path, lightyearStatementCsv(twinRows(twins.filter(twin => day(twin) >= from && day(twin) <= through && twin.item.bookedTime.slice(0, 10) <= readTo))));
  // The owner says when the file was exported: it shows what had settled by then.
  return { file_path: path, statement_exported_on: readTo };
}
const sign = (from: string) => ({ complete_statement_confirmed: true, balances_and_fees_reconciled: true, reconciliation_id: `OPEN-${from}` });
/** The USD at Lightyear at the end of a day. */
export const usdOn = (rows: readonly Row[], before: Pick<Books, "usd" | "unseen">, as_of: string) => rows.filter(row => row.at.slice(0, 10) <= as_of).reduce((sum, row) => sum + row.usd, before.unseen ?? before.usd ?? 0);
/** Runs both tools until neither has anything new. Every draft is confirmed before the next call, and a starting balance that the tools ask for. */
export async function book(rows: readonly Row[], part: Part, order: Order, begin: Books, { first = [] as readonly Twin[] } = {}): Promise<Books> {
  let now: Books = { ...begin, text: "" };
  // A reading that starts too late is read again from the day that the tool names.
  let needed: string | undefined;
  const given = () => input(needed === undefined ? part : { ...part, ...(part.source === "mcp" ? { readFrom: needed } : { from: needed }) }, rows, first), answers = new Map<number, { question_id: string; books: string[] }>(), saved = () => JSON.stringify([factsOf("start"), factsOf("reading"), factsOf("answer"), factsOf("valuation"), factsOf("lots")]);
  for (let round = 0; round < 6; round++) {
    let isAgain = false;
    const before = [saved(), now.env?.ledger.size ?? 0], confirmed = now.confirmed ?? 0;
    now.text = "";
    for (const name of order) {
      const env = tool(name, now);
      const own_entries = answers.size ? { own_entries: [...answers].map(([journal_id, answer]) => ({ journal_id, ...answer })) } : {};
      const args = name === "distributions" ? { ...given(), ...own_entries, ...part.more } : { ...own_entries, ...given(), ...part.more, ...(part.skip ? { skip_tickers: part.skip } : {}),
        ...(part.monthly ? { monthly_mixed: { ...sign(part.from), month: part.from.slice(0, 7) } } : {}),
        reporting_method: "efs_fair_value", ...(part.withoutLots ? {} : { cost_basis: { ...sign(part.from), method: begin.method, as_of: dayBefore(part.from), lots: begin.lots } }) };
      const { dry, exec } = await env.book(args), error = dry.payload.error;
      // A saved answer is not given again. A new one is given at once, before anything else is decided.
      answers.clear();
      const asked = (dry.payload.needs_decision ?? []).filter(entry => entry.code === "lightyear_own_entry"), known = asked.filter(entry => part.own?.has(entry.journal_id!));
      for (const { journal_id, question_id, rows: shown } of known) {
        const planned = part.own!.get(journal_id!)!;
        const books = planned.map(row => refsOf(row).find(ref => shown!.some(entry => entry.reference.includes(ref)))).filter(ref => ref !== undefined);
        // An empty answer now excludes the entire entry. Wait for every assigned movement to settle.
        if (books.length === planned.length) answers.set(journal_id!, { question_id: question_id!, books });
      }
      if (exec.payload.category === "plan_drift") throw new Error(`${name}: a plan is refused right after its own preview`);
      const said = JSON.stringify([dry.payload, exec.payload]);
      now = { ...now, env, text: now.text + said, log: (now.log ?? "") + said };
      // Once everything is booked, positions cannot start from the same opening again.
      if (name === "trades") now = { ...now, refused: !!error && !/contains earlier bookings|overlaps an earlier booking/.test(error), lots: dry.payload.cost_basis?.closing_lots ?? now.lots };
      const asOf = error && /mode "opening" and as_of (\d{4}-\d\d-\d\d)/.exec(error)?.[1];
      const day = error && /It has to start on (\d{4}-\d\d-\d\d) or earlier/.exec(error)?.[1];
      if (day && day !== needed) { needed = day; isAgain = true; }
      if (asOf && now.confirmed === (begin.confirmed ?? undefined)) now = await open(rows, part, now, asOf, first);
    }
    if (round > 0 && saved() === before[0] && now.env!.ledger.size === before[1] && (now.confirmed ?? 0) === confirmed && !answers.size && !isAgain) break;
  }
  now.settled = await settled(now.env!, rows);
  // A held order prevents a closing certificate. Check the actual booked lots even then.
  if (!part.withoutLots && now.settled.positions && !now.text.includes('"closing_lots"')) now.lots = now.settled.positions;
  if (process.env.LY_SEED) console.log(JSON.stringify(part), order.join(), content(now), [...now.text.matchAll(/"(?:error|skip_reason)":"[^"]{0,420}|FX review.{0,200}/g)].map(match => match[0]));
  return now;
}
/** The owner compares the previewed USD at the end of a day with Lightyear, and approves it only when it is the same. Otherwise the owner gives the amount. */
export async function open(rows: readonly Row[], part: Part, before: Books, as_of: string, first: readonly Twin[] = []): Promise<Books> {
  const env = tool("revaluation", before), usd = usdOn(rows, before, as_of) / 100;
  let args: Record<string, unknown> = { ...input(part, rows, first), mode: "opening", as_of }, { payload } = await env.run({ ...args, dry_run: true });
  if (payload.usd_amount !== usd) {
    args = { ...args, expected_usd_holding: usd };
    ({ payload } = await env.run({ ...args, dry_run: true }));
  }
  const done = payload.usd_amount === usd ? [(await env.run({ ...args, dry_run: false, plan_handle: payload.plan_handle })).payload] : [];
  return { ...before, env, settled: await settled(env, rows), confirmed: (before.confirmed ?? 0) + 1, ...(done.length ? {} : { unopened: as_of }), text: before.text + JSON.stringify([payload, ...done]) };
}
/** The USD held at the end of a part, at the rate of its last day: the next part starts there. */
export async function revalue(rows: readonly Row[], part: Part, before: Books, usd: number, first: readonly Twin[] = []): Promise<Books> {
  const env = tool("revaluation", before), { dry, exec } = await env.book({ ...input(part, rows, first), mode: "revalue", as_of: part.through, expected_usd_holding: usd / 100 });
  return { ...before, env, settled: await settled(env, rows), text: JSON.stringify([dry.payload, exec.payload]) };
}

// ---- the books -------------------------------------------------------------------
export const records = (books: Books) => books.env!.store.read();
/** The valuations of the USD that the owner approved. */
export const valuations = (_: Books) => factsOf("valuation");
export const journals = (books: Books) => [...books.env!.ledger.values()].filter(journal => !foreign(journal.id));
// Creation counts exclude fixture entries. Balance and equality checks must see hand entries too.
const ledger = (books: Books) => [...books.env!.ledger.values()].filter(j => !j.is_deleted &&
  !(j.title === BANK_JOURNAL.title && j.operation_type === "TRANSACTION" && j.postings?.every(p => p.accounts_id === 5000 || p.accounts_id === 1020)));
type Line = { type?: string; amount?: number; base_amount?: number; is_deleted?: boolean; cl_currencies_id?: string };
// A foreign amount without a EUR value must fail the equality, even if the nominal happens to match.
const euros = (p: Line, currency = "EUR") => p.base_amount ?? ((p.cl_currencies_id || currency) === "EUR" ? p.amount! : NaN);
export const signed = (postings: readonly Line[] | undefined, currency?: string) => (postings ?? []).filter(p => !p.is_deleted)
  .reduce((sum, p) => sum + (p.type === "D" ? 1 : -1) * Math.round(euros(p, currency) * 100), 0);
const journalCents = (j: Journal, id: number) => signed(j.postings?.filter(p => p.accounts_id === id), j.cl_currencies_id);
export const onAccount = (books: Books, id: number) => ledger(books).reduce((sum, j) => sum + journalCents(j, id), 0);
export const sums = (books: Books) => JSON.stringify([1120, 1550, 8320, 8330, 8335, 8400, 8500, 8610].map(id => onAccount(books, id)));
/** The confirmed start, when there is one. */
export const openings = (_: Books) => factsOf("start");
/** The USD and its EUR value as the tools work them out, and the conversions that need no entry. */
export interface Settled { positions?: SavedLot[]; held: Held; free: ReadonlySet<string>; answers: ReturnType<typeof factsOf<"answer">> }
export async function settled(env: Env, rows: readonly Row[], brokerDimension?: number, micro = false): Promise<Settled> {
  const { lightyear_account, broker_account } = account, scope = { lightyear_account, broker_account, broker_dimension_id: brokerDimension ?? null };
  const run = await openRun({ api: env.api as unknown as Parameters<typeof openRun>[0]["api"], scope, ecb: { fetch: env.fetch, today: () => TODAY, now: () => new Date(`${TODAY}T08:00:00Z`), cache: new Map() } });
  if ("code" in run) return { held: EMPTY, free: new Set(), answers: [] };
  const replay = run.replay(new Set()), { usd_cents: usd, eur_cents: eur } = replay.at("9999-12-31");
  const isFree = (row: Row) => { if (row.kind !== "in" && row.kind !== "out") return false; const key = keyOf(row), value = run.coverage.of(key).state === "open" ? replay.of(key) : undefined; return value?.ok === true && value.eur === -row.eur && row.fee === 0; };
  const opening = factsOf("lots", scope)[0];
  const trades = extractTrades(run.rows).trades.filter(trade => !trade.cash_equivalent);
  const { debitOf, exchangeFeeOf } = exchangeFees({ entries: run.coverage.groups, isInvestment: id => id === 1550 }, trades, dollarExchanges(trades, extractPoolConversions(run.rows)), run.rates, micro ? "efs_micro_abridged_cost" : "efs_fair_value");
  const positions = opening && replayPositions({
    opening, coverage: run.coverage, investment_account: 1550, through: run.covered, planned: new Set(), held: new Map(),
    orders: trades.map(trade => ({ trade, row: run.rows[trade.row_index]! })),
    debitOf, exchangeFeeOf, failed: replay.failed,
  }).lots;
  return { ...(positions ? { positions } : {}), held: { usd, eur }, answers: factsOf("answer"), free: new Set(rows.filter(isFree).map(keyOf)) };
}
export const held = (books: Books): Held => books.settled!.held;
// Lots for different securities can be interleaved. Within a security their order determines FIFO, even on one day.
const perSecurity = (lots: SavedLot[]) => [...lots].sort((a, b) => a.isin.localeCompare(b.isin));
/** Everything the books hold, without references: the two sources have their own. */
export const content = (books: Books) => [
  ...ledger(books).map(journal => JSON.stringify([journal.document_number?.startsWith("LY:MONTH:") ? journal.document_number : baseNumber(String(journal.document_number)), journal.effective_date, journal.title,
    (journal.postings ?? []).filter(p => !p.is_deleted).map(p => [p.accounts_id, p.accounts_dimensions_id ?? null, p.type, euros(p, journal.cl_currencies_id)]).sort()])),
  JSON.stringify(held(books)),
  JSON.stringify(perSecurity(books.lots as SavedLot[]).map(({ isin, reference, acquired_on, quantity, carrying_cents }) => [isin, reference, acquired_on, Number(quantity), carrying_cents])),
].sort();
export const same = (one: Books, other: Books) => JSON.stringify(content(one)) === JSON.stringify(content(other));
/** Another id of the same Lightyear account. */
export const OTHER_ID = "acct-other";
/** What the tools call the row, whichever source it comes from. */
export const keyOf = (row: Row): string => parseAccountStatement(lightyearStatementCsv(twinRows([row.twin])))[0]!.reference;
/** Movements to book that share their key with another one, such as two conversions of one second. */
export const sharedKeys = (rows: readonly Row[]) => rows.filter(row => row.kind !== "fund" && rows.some(other => other.id !== row.id && keyOf(other) === keyOf(row)));
/** Its key, and the broker's reference that earlier versions wrote. */
export const refsOf = (row: Row) => [keyOf(row), row.ref];
/** How often a row is in the books, from either source: in an entry of these tools, in one that the owner made, or as a conversion that needs none. */
export const times = (books: Books, row: Row) => {
  const refs = refsOf(row), hashes = refs.map(memberHash), live = new Set([...books.env!.ledger.values()].filter(journal => !journal.is_deleted).map(journal => journal.id));
  const isIn = (journal: Journal) => { const number = baseNumber(String(journal.document_number ?? "")), claim = claimOf(number); return !journal.is_deleted && (claim?.kind === "month" ? hashes.some(hash => claim.members.includes(hash)) : refs.some(ref => number === `LY:${ref}`)); };
  const answers = (books.settled?.answers ?? factsOf("answer")).filter(answer => live.has(answer.journal_id) && answer.books.some(key => refs.includes(key)));
  return new Set([...journals(books).filter(isIn).map(journal => journal.id), ...answers.map(answer => answer.journal_id)]).size + (books.settled?.free.has(keyOf(row)) ? 1 : 0);
};
/** Whether the last answers of the tools name the row. */
export const named = (books: Books, row: Row) => refsOf(row).some(ref => books.text.includes(ref));

export const EMPTY = { usd: 0, eur: 0 };
/** What `skip_tickers: "MSFT"` leaves out (lightyear-moves.ts). The owner asked for it, so it is not named. */
const isSkipped = (row: Row) => (row.kind === "buy" || row.kind === "sell") && row.id % 2 === 0;

// The fixture chart leaves account types unset, so every posting contributes to the digest.
function checkMonth(journal: Journal, found: string[]) {
  const [base, digest] = journal.document_number!.split(" #");
  const [prefix, count, ...members] = base!.split(" ");
  if (!count) return; // 0.64 had no member list.
  const [year, month] = prefix!.split(":")[3]!.split("-");
  const end = new Date(Date.UTC(Number(year), Number(month), 0));
  if (end.toISOString().slice(0, 10) !== journal.effective_date) found.push("2 monthly date");
  const lines = (journal.postings ?? []).filter(p => !p.is_deleted).sort((a, b) => a.accounts_id - b.accounts_id ||
    (a.accounts_dimensions_id ?? -1) - (b.accounts_dimensions_id ?? -1) || String(a.type).localeCompare(String(b.type)) || a.amount - b.amount)
    .map(p => [p.accounts_id, p.accounts_dimensions_id ?? null, p.type, Math.round(euros(p) * 100)]);
  const expected = createHash("sha256").update(JSON.stringify([base, journal.effective_date, lines])).digest("hex").slice(0, 12);
  if (digest !== expected || Number(count) !== members.length) found.push("2 monthly digest");
}

/**
 * What must hold for books whatever way they were made: `rows` are all that were read, `before` the USD held at the start.
 * The EUR value of the USD, the exchange result and the broker account come from the model, row by row. `seen`: booked from an
 * earlier reading, which could not show what settled later.
 */
export function conserved(books: Books, rows: readonly Row[], before = EMPTY, already = (_: number): number => 0, { lots = true, skip = false, seen = (_: Row): boolean => false, investmentDimension = null as number | null, brokerDimension = null as number | null } = {}): string[] {
  const found: string[] = [], booked = rows.filter(row => times(books, row) > 0), after = held(books);
  if (rows.some(row => times(books, row) > 1)) found.push("1 booked twice");
  if (!books.refused && rows.some(row => row.kind !== "fund" && !(skip && isSkipped(row)) && !booked.includes(row) && !named(books, row))) found.push("1 missing");
  // The average cost of what leaves depends on every earlier movement. Income and a purchase of USD have a value of their own.
  const place = (row: Row) => row.at + (row.usd < 0 ? 1 : 0), first = rows.filter(row => row.kind !== "fund" && row.usd !== 0 && !booked.includes(row)).map(place).sort()[0];
  if (first !== undefined && booked.some(row => !seen(row) && row.usd < 0 && place(row) > first)) found.push("2 booked behind a held row");
  const prior = valued(booked.filter(seen), before, rateOf);
  const live = ledger(books);
  const model = valued(booked.map(row => {
    // A settled outflow keeps the EUR it took before a late inflow appeared.
    const step = prior.steps.get(row.id);
    return step && row.usd < 0 ? { ...row, entered: step.broker - row.eur } : row;
  }), before, rateOf), moved = (id: number) => onAccount(books, id) - already(id);
  if (after.usd !== model.usd) found.push("2 pool USD is not the USD of the booked rows");
  if (after.eur !== model.eur) found.push("2 EUR value of the USD");
  if (moved(8500) !== model.fx) found.push("2 exchange result");
  if (after.usd < 0) found.push("2 USD below zero");
  if (moved(1120) !== model.broker) found.push("2 broker account");
  if (moved(1120) - booked.reduce((cash, row) => cash + row.eur, 0) !== after.eur - before.eur) found.push("2 carrying value from journal postings");
  const steps = new Map(booked.map(row => [`LY:${keyOf(row)}`, { step: model.steps.get(row.id)!, income: row.twin.item.type === "INTEREST" ? 8400 : 8320 }]));
  for (const journal of live) {
    if (journal.document_number?.startsWith("LY:MONTH:")) checkMonth(journal, found);
    if (journal.postings?.some(p => !p.is_deleted && [8330, 8335, 8500].includes(p.accounts_id) && p.accounts_dimensions_id != null)) found.push("2 result dimension");
    if (journal.postings?.some(p => !p.is_deleted && p.accounts_id === 8610 && p.accounts_dimensions_id != null)) found.push("2 tax dimension");
    if (journal.postings?.some(p => !p.is_deleted && (p.accounts_id === 8320 || p.accounts_id === 8400) && p.accounts_dimensions_id != null)) found.push("2 income dimension");
    if (journal.postings?.some(p => !p.is_deleted && p.accounts_id === 1120 && (p.accounts_dimensions_id ?? null) !== brokerDimension)) found.push("2 broker dimension");
    if (journal.postings?.some(p => !p.is_deleted && p.accounts_id === 1550 && (p.accounts_dimensions_id ?? null) !== investmentDimension)) found.push("2 investment dimension");
    const expected = steps.get(baseNumber(String(journal.document_number)));
    if (!expected) continue;
    const { step, income } = expected;
    const cents = (account: number) => journalCents(journal, account);
    if (cents(1120) !== step.broker) found.push("2 broker by movement");
    if (cents(8500) !== step.fx) found.push("2 exchange result by movement");
    if (step.tax !== undefined && (cents(8610) !== step.tax || cents(income) !== -step.broker - step.tax || cents(income === 8400 ? 8320 : 8400))) found.push("2 income or tax by movement");
  }
  if (moved(8320) + moved(8400) !== -model.income) found.push("2 income");
  if (moved(8610) !== model.tax) found.push("2 withheld tax");
  // Each synthetic order is for one share. Work out its cost independently, including each residual cent.
  const positions = LOTS.map(row => ({ ...row })), amounts = new Map<string, number>(), results = new Map<string, { expense: number; gain: number }>();
  let gains = 0, losses = 0;
  for (const row of booked.slice().sort((a, b) => a.at.localeCompare(b.at))) {
    if (!["sell", "buy", "eurbuy"].includes(row.kind)) continue;
    const isin = String(row.twin.rows[0]![3]), first = positions.find(lot => lot.isin === isin);
    const convert = (cents: number) => Math.round(cents * 100 / Math.round(rateOf(row.at.slice(0, 10)) * 100));
    const amount = row.usd ? convert(Math.abs(row.usd)) : -row.eur, fee = convert(row.cost ?? 0);
    if (row.kind === "sell") {
      if (!first) { found.push("2 sale without holdings"); continue; }
      const cost = Math.round(first.carrying_cents / Number(first.quantity)), gain = amount + fee - cost;
      first.carrying_cents -= cost;
      first.quantity = String(Number(first.quantity) - 1);
      if (first.quantity === "0") positions.splice(positions.indexOf(first), 1);
      gains += Math.max(0, gain);
      losses += Math.max(0, -gain);
      amounts.set(keyOf(row), -cost);
      results.set(keyOf(row), { expense: fee + Math.max(0, -gain), gain: Math.max(0, gain) });
    } else {
      amounts.set(keyOf(row), amount - fee);
      results.set(keyOf(row), { expense: fee, gain: 0 });
      if (books.method === "weighted_average" && first) {
        first.quantity = String(Number(first.quantity) + 1);
        first.carrying_cents += amount - fee;
      } else positions.push({ isin, reference: keyOf(row), acquired_on: row.at.slice(0, 10), quantity: "1", carrying_cents: amount - fee });
    }
  }
  if (lots) {
    for (const journal of live) {
      const key = baseNumber(String(journal.document_number)).slice(3), expected = amounts.get(key), result = results.get(key);
      const amount = (id: number) => journalCents(journal, id);
      if (expected !== undefined && amount(1550) !== expected) found.push("2 investment by security");
      if (result && (amount(8335) !== result.expense || amount(8330) !== -result.gain)) found.push("2 fees or realised gains by movement");
    }
    const detail = (items: SavedLot[]) => JSON.stringify(perSecurity(items).map(({ isin, acquired_on, quantity, carrying_cents }) => [isin, acquired_on, Number(quantity), carrying_cents]));
    if (!books.refused && detail(positions) !== detail(books.lots as SavedLot[])) found.push("2 lot detail");
  }
  if (moved(8335) !== model.fees + losses || moved(8330) !== -gains) found.push("2 fees or realised gains");
  if (live.some(j => signed(j.postings, j.cl_currencies_id) !== 0)) found.push("2 unbalanced journal");
  if (lots && !books.refused && onAccount(books, 1550) !== books.lots.reduce<number>((sum, lot) => sum + (lot as { carrying_cents: number }).carrying_cents, 0) - LOT_CENTS) found.push("2 lots");
  if (books.unopened) found.push("6 an opening that is asked for is refused");
  if ((books.confirmed ?? 0) > 1) found.push("6 more than one confirmation");
  return found;
}
