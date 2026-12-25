import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vitest";
import { resetAccountingRulesCache } from "../accounting-rules.js";
import { parseAccountStatement } from "../lightyear/csv.js";
import { poolSourceDigest } from "../lightyear/pool-statement.js";
import { statementPool } from "../lightyear/statement-events.js";
import type { UsdPoolRecord } from "../lightyear/usd-pool.js";
import { tradeHistory, type TradeHistoryRow } from "../lightyear/trade-history.js";
import { STATE_STORE_FILES } from "../tools/accounting-data-transfer.js";
import type { Journal } from "../types/api.js";
import { lightyearStatementCsv } from "./lightyear-rows.js";
import { valued, type Held } from "./lightyear-ledger-model.js";
import { parseActivity } from "../lightyear/mcp-activity.js";
import { movement, type Row, type Spec } from "./lightyear-moves.js";
import { BANK_JOURNAL, poolOpening, rateFetch, setupPoolTool, type PoolToolEnv } from "./lightyear-pool-harness.js";
import { twinDeposit, twinPages, twinRows, type Twin } from "./lightyear-twin.js";

/**
 * Books that the three Lightyear tools fill from synthetic movements, over the rules bundle of a temporary folder. The test file
 * mocks bounded-read, file-validation, progress and audit-log, and hands out {@link files}.
 */
export const files = new Map<string, string>();
export const TODAY = "2026-10-31", MARCH_FIRST = "2026-03-01", MARCH_LAST = "2026-03-31";
const ORIGINAL_RULES_DIR = process.env.EARVELDAJA_RULES_DIR;
export function freshBooks(): void {
  process.env.EARVELDAJA_RULES_DIR = join(mkdtempSync(join(tmpdir(), "ly-books-")), "accounting-rules");
  resetAccountingRulesCache();
}
/** A new installation that has only what the export of the company's data carries. The USD pool of the tests is in memory and stays. */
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
  needs_decision?: Array<{ code?: string; journal_id?: number; rows?: Array<{ reference: string }>; as_of: string; meaning?: string; statement_usd: number | null; next_action: { tool: string; args: Record<string, unknown> }; in_doubt?: string[] }>;
};
type Env = PoolToolEnv<Payload>;
type Name = "trades" | "distributions" | "revaluation" | "parse";
export type Source = "csv" | "mcp";
export type Order = readonly Exclude<Name, "revaluation" | "parse">[];
export type Method = "fifo" | "weighted_average";
export interface Books {
  method: Method; env?: Env; lots: unknown[]; text: string;
  /** The answers of every round; `text` holds the last one. */
  log?: string; refused?: boolean;
  /** USD cents of an approved opening at the end of February. Null: the company has no USD pool yet. */
  usd: number | null;
  /** The USD held then, when no pool and no reading shows it, and what an older statement shows of it. */
  unseen?: number;
  past?: readonly Twin[];
  journals?: readonly Journal[]; pool?: UsdPoolRecord[];
  /** How often the owner confirmed a starting balance. */
  confirmed?: number;
  /** A day that a tool asked an opening for, although the opening tool does not show the USD that is there. */
  unopened?: string;
  /** The USD that Lightyear shows, once the tools have asked for it. */
  balance?: { usd: number; as_of: string };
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
    fetch: rateFetch("1.25", RATES),
    ...(env ? { store: env.store, journals: [...env.ledger.values()].filter(journal => journal.id !== BANK_JOURNAL.id).map(journal => ({ ...journal, registered: true })) }
      : { journals: [...books.journals ?? []], pool: books.pool ?? (books.usd === null ? [] : [poolOpening(books.usd, books.usd * 0.9, "1.111111", "2026-02-28")]) }) });
}
export const dayBefore = (day: string) => new Date(Date.parse(day) - 86400000).toISOString().slice(0, 10);
export const dayAfter = (day: string) => new Date(Date.parse(day) + 86400000).toISOString().slice(0, 10);
const LOTS = [["AMD", "US0079031078"], ["MSFT", "US5949181045"]].map(([name, isin]) => ({ isin, reference: `LOT-${name}`, acquired_on: "2026-01-05", quantity: "100", carrying_cents: 300000 }));
export const LOT_CENTS = 600000;
export const start = (method: Method, usd: number | null, journals: readonly Journal[] = []): Books => { freshBooks(); return { method, lots: LOTS, text: "", usd, journals }; };

/** Books that version 0.64.0 made from its own synthetic movements. */
export interface OldBooks { opening: number | null; monthly?: true; through?: string; specs: Array<Omit<Spec, "id">>; lots: unknown[]; journals: Journal[]; pool: UsdPoolRecord[]; history: TradeHistoryRow[] }
export const OLD_BOOKS = JSON.parse(readFileSync(new URL("./lightyear-books-0-64.json", import.meta.url), "utf8")) as Record<string, OldBooks>;
export function oldBooks(name: string): Books {
  const { opening, lots, journals, pool, history } = structuredClone(OLD_BOOKS[name]!);
  freshBooks();
  if (history.length) tradeHistory.upsert(history);
  return { method: "fifo", lots, text: "", usd: opening, journals, pool };
}

/** The same books with one more sale of March that 0.64.0 booked and logged after everything else: 100 USD at 80 EUR. */
export function withLaterSale(books: Books): { books: Books; sale: Row } {
  const sale = movement({ id: 50, at: "2026-03-12T15:00:00Z", kind: "sell", usd: 10000 }), day = "2026-03-12", document_number = `LY:${sale.ref}`, id = 9050;
  const postings = [[1120, "D"], [1550, "C"]].map(([accounts_id, type]) => ({ accounts_id, type, amount: 80 }));
  const event = { record: "event", pool_key: books.pool![0]!.pool_key, ref: sale.ref, ts: Date.parse(sale.at) / 1000, kind: "sell_in", usd_cents: 10000, eur_cents: 8000, document_number, journal_id: id, journal_broker_net_cents: 8000,
    state: "committed", postings: postings.map(({ accounts_id, type, amount }) => ({ accounts_id, accounts_dimensions_id: null, type, amount_cents: amount * 100 })), effective_date: day,
    source_digest: poolSourceDigest(statementPool(parseAccountStatement(lightyearStatementCsv(twinRows([sale.twin])))).rows, sale.ref), recorded_at: "" } as unknown as UsdPoolRecord;
  const journal = { id, document_number, title: "Lightyear Sell: 1.000000 MSFT", operation_type: "ENTRY", effective_date: day, registered: true, is_deleted: false, postings } as unknown as Journal;
  return { books: { ...books, journals: [...books.journals!, journal], pool: [...books.pool!, event] }, sale };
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
  return { file_path: path };
}
const sign = (from: string) => ({ complete_statement_confirmed: true, balances_and_fees_reconciled: true, reconciliation_id: `OPEN-${from}` });
/** The USD at Lightyear at the end of a day. */
export const usdOn = (rows: readonly Row[], before: Pick<Books, "usd" | "unseen">, as_of: string) => rows.filter(row => row.at.slice(0, 10) <= as_of).reduce((sum, row) => sum + row.usd, before.unseen ?? before.usd ?? 0);
/** Runs both tools until neither has anything new. Every draft is confirmed before the next call, and a starting balance that the tools ask for. */
export async function book(rows: readonly Row[], part: Part, order: Order, begin: Books, { first = [] as readonly Twin[], shows = (as_of: string) => usdOn(rows, begin, as_of) } = {}): Promise<Books> {
  let now: Books = { ...begin, text: "" };
  // After a change of source the tools may ask for an earlier start. A file for one monthly journal cannot have one: then the owner compares.
  let since: string | undefined;
  const isCompared = () => since !== undefined && part.source === "csv" && part.monthly;
  const given = () => ({ ...input(since === undefined || isCompared() ? part : { ...part, [part.source === "mcp" ? "readFrom" : "from"]: since }, rows, first), ...(isCompared() ? { source_switch_boundary_confirmed: true } : {}) }), answers = new Map<number, string[]>();
  for (let round = 0; round < 6; round++) {
    const reach = since, before = [now.env?.store.read()?.length ?? 0, now.env?.ledger.size ?? 0], confirmed = now.confirmed ?? 0, { balance } = now;
    now.text = "";
    for (const name of order) {
      const env = tool(name, now);
      const own_entries = answers.size ? { own_entries: [...answers].map(([journal_id, books]) => ({ journal_id, books })) } : {};
      const args = name === "distributions" ? { ...given(), ...own_entries, ...part.more } : { ...own_entries, ...given(), ...part.more, ...(part.skip ? { skip_tickers: part.skip } : {}), ...(now.balance ? { usd_balance: now.balance } : {}),
        ...(part.monthly ? { monthly_mixed: { ...sign(part.from), month: part.from.slice(0, 7) } } : {}),
        reporting_method: "efs_fair_value", ...(part.withoutLots ? {} : { cost_basis: { ...sign(part.from), method: begin.method, as_of: dayBefore(part.from), lots: begin.lots } }) };
      const { dry, exec } = await env.book(args), error = dry.payload.error;
      // A saved answer is not given again. A new one is given at once, before anything else is decided.
      answers.clear();
      const asked = (dry.payload.needs_decision ?? []).filter(entry => entry.code === "lightyear_own_entry"), known = asked.filter(entry => part.own?.has(entry.journal_id!));
      for (const { journal_id, rows: shown } of known) answers.set(journal_id!, part.own!.get(journal_id!)!.map(row => refsOf(row).find(ref => shown!.some(entry => entry.reference.includes(ref)))).filter(ref => ref !== undefined));
      if (dry.payload.category === "lightyear_source_switch_boundary") since ??= /(?:with from|Statement from) (\d{4}-\d\d-\d\d)/.exec(error!)![1];
      if (exec.payload.category === "plan_drift") throw new Error(`${name}: a plan is refused right after its own preview`);
      const said = JSON.stringify([dry.payload, exec.payload]);
      now = { ...now, env, text: now.text + said, log: (now.log ?? "") + said };
      // Once everything is booked, positions cannot start from the same opening again.
      if (name === "trades") now = { ...now, refused: !!error && !/contains earlier bookings|overlaps an earlier booking/.test(error), lots: dry.payload.cost_basis?.closing_lots ?? now.lots };
      const decision = dry.payload.needs_decision?.find(entry => entry.code === "usd_pool_checkpoint_missing"), shownFor = /with usd_balance: .*?as_of (\d{4}-\d\d-\d\d)/.exec(decision ? String(decision.meaning) : error ?? "")?.[1];
      if (shownFor && !now.balance) { now = { ...now, balance: { usd: shows(shownFor) / 100, as_of: shownFor } }; continue; }
      const asOf = decision?.as_of ?? (error && /mode "opening" and as_of (\d{4}-\d\d-\d\d)/.exec(error)?.[1]);
      if (asOf && !asked.length && now.confirmed === (begin.confirmed ?? undefined)) now = await open(rows, part, now, asOf, first);
    }
    if (round > 0 && now.env!.store.read()!.length === before[0] && now.env!.ledger.size === before[1] && (now.confirmed ?? 0) === confirmed && !answers.size && since === reach && now.balance === balance) break;
  }
  if (process.env.LY_SEED) console.log(JSON.stringify(part), order.join(), content(now), [...now.text.matchAll(/"(?:error|skip_reason)":"[^"]{0,420}|FX review.{0,200}/g)].map(match => match[0]));
  return now;
}
/** The owner compares the previewed USD at the end of a day with Lightyear, and approves it only when it is the same. Otherwise the owner gives the amount, and then the older statement that the answer asks for. */
export async function open(rows: readonly Row[], part: Part, before: Books, as_of: string, first: readonly Twin[] = []): Promise<Books> {
  const env = tool("revaluation", before), usd = usdOn(rows, before, as_of) / 100;
  let args: Record<string, unknown> = { ...input(part, rows, first), mode: "opening", as_of }, { payload } = await env.run({ ...args, dry_run: true });
  if (payload.usd_amount !== usd) {
    args = { ...args, expected_usd_holding: usd };
    ({ payload } = await env.run({ ...args, dry_run: true }));
  }
  if (payload.usd_amount !== usd && before.past && /use a statement from the account's first day/.test(JSON.stringify(payload))) {
    args = { ...args, ...input({ ...part, from: "2026-01-01", readFrom: "2020-01-01" }, rows, [...before.past, ...first]) };
    ({ payload } = await env.run({ ...args, dry_run: true }));
  }
  const done = payload.usd_amount === usd ? [(await env.run({ ...args, dry_run: false, plan_handle: payload.plan_handle })).payload] : [];
  return { ...before, env, confirmed: (before.confirmed ?? 0) + 1, ...(done.length ? {} : { unopened: as_of }), text: before.text + JSON.stringify([payload, ...done]) };
}
/** The USD held at the end of a part, at the rate of its last day: the next part starts there. */
export async function revalue(rows: readonly Row[], part: Part, before: Books, usd: number, first: readonly Twin[] = []): Promise<Books> {
  const env = tool("revaluation", before), { dry, exec } = await env.book({ ...input(part, rows, first), mode: "revalue", as_of: part.through, expected_usd_holding: usd / 100 });
  return { ...before, env, text: JSON.stringify([dry.payload, exec.payload]) };
}

// ---- the books -------------------------------------------------------------------
export const records = (books: Books) => books.env!.store.read() ?? [];
export const events = (books: Books) => records(books).flatMap(record => record.record === "event" ? [record] : []);
export const journals = (books: Books) => [...books.env!.ledger.values()].filter(journal => !foreign(journal.id));
export const signed = (postings: ReadonlyArray<{ type?: string; amount?: number }> | undefined) => (postings ?? []).reduce((sum, { type, amount }) => sum + (type === "D" ? 1 : -1) * Math.round(amount! * 100), 0);
export const onAccount = (books: Books, id: number) => signed(journals(books).flatMap(journal => (journal.postings ?? []).filter(posting => posting.accounts_id === id)));
export const sums = (books: Books) => JSON.stringify([1120, 1550, 8320, 8330, 8335, 8400, 8500, 8610].map(id => onAccount(books, id)));
export const openings = (books: Books) => records(books).flatMap(record => record.record === "checkpoint" && record.kind === "opening" ? [record] : []).sort((a, b) => a.as_of.localeCompare(b.as_of));
/** The pool from its latest opening on. A valuation of the same day comes after it. */
export const held = (books: Books): Held => {
  const from = openings(books).at(-1);
  return records(books).filter(record => !from || record.ts > from.ts || (record.record === "checkpoint" && record.kind === "revaluation" && record.as_of === from.as_of)).reduce<Held>((sum, record) => record.record === "event" ? { usd: sum.usd + record.usd_cents, eur: sum.eur + record.eur_cents }
    : record.kind === "revaluation" ? { ...sum, eur: sum.eur + record.fx_cents } : sum, { usd: from?.usd_cents ?? 0, eur: from?.eur_cents ?? 0 });
};
/** Everything the books hold, without references: the two sources have their own. */
export const content = (books: Books) => [
  ...journals(books).map(journal => JSON.stringify([journal.effective_date, (journal.postings ?? []).map(({ accounts_id, type, amount }) => [accounts_id, type, amount]).sort()])),
  ...events(books).map(event => JSON.stringify([event.kind, event.ts, event.usd_cents, event.eur_cents])),
].sort();
export const same = (one: Books, other: Books) => JSON.stringify(content(one)) === JSON.stringify(content(other));
const mcpRefs = new Map<string, string>();
/** Another id of the same Lightyear account. */
export const OTHER_ID = "acct-other";
/** The reference that the tools give the row when it comes from Lightyear MCP. */
export function mcpRef(row: Row, account_id = "acct-example"): string {
  const key = JSON.stringify([account_id, row.twin.item]), known = mcpRefs.get(key);
  if (known) return known;
  // Also a movement that settles only after the day of the test has a reference already.
  const settled = row.twin.item.bookedTime.slice(0, 10), clock = new Date(), isEarly = vi.isFakeTimers() && clock.toISOString().slice(0, 10) <= settled;
  if (isEarly) vi.setSystemTime(Date.parse(settled) + 2 * 86_400_000);
  const reading = parseActivity({ account_id, booked_through: new Date().toISOString().slice(0, 10), reconciled: true, from: "2026-01-01", through: settled, read_from: "2026-01-01", pages: twinPages([row.twin]) })!;
  if (isEarly) vi.setSystemTime(clock);
  const ref = [...reading.earlyRows, ...reading.rows][0]!.reference;
  mcpRefs.set(key, ref);
  return ref;
}
export const refsOf = (row: Row) => [row.ref, mcpRef(row), mcpRef(row, OTHER_ID)];
/** How often a row is in the books, from either source: by its own entry or its pool event. */
export const times = (books: Books, row: Row) => {
  const refs = refsOf(row);
  return Math.max(journals(books).filter(journal => refs.some(ref => journal.document_number === `LY:${ref}`)).length, events(books).filter(event => refs.includes(event.ref)).length);
};
/** Whether the last answers of the tools name the row. */
export const named = (books: Books, row: Row) => refsOf(row).some(ref => books.text.includes(ref));

export const EMPTY = { usd: 0, eur: 0 };
/** What `skip_tickers: "MSFT"` leaves out (lightyear-moves.ts). The owner asked for it, so it is not named. */
const isSkipped = (row: Row) => (row.kind === "buy" || row.kind === "sell") && row.id % 2 === 0;

/**
 * What must hold for books whatever way they were made: `rows` are all that were read, `before` the USD held at the start.
 * The EUR value of the USD, the exchange result and the broker account come from the model, row by row. `seen`: booked from an
 * earlier reading, which could not show what settled later.
 */
export function conserved(books: Books, rows: readonly Row[], before = EMPTY, already = (_: number): number => 0, { lots = true, skip = false, seen = (_: Row): boolean => false } = {}): string[] {
  const found: string[] = [], booked = rows.filter(row => times(books, row) > 0), after = held(books);
  if (rows.some(row => times(books, row) > 1)) found.push("1 booked twice");
  if (!books.refused && rows.some(row => row.kind !== "fund" && !(skip && isSkipped(row)) && !booked.includes(row) && !named(books, row))) found.push("1 missing");
  // The average cost of what leaves depends on every earlier movement.
  const place = (row: Row) => row.at + (row.usd < 0 ? 1 : 0), first = rows.filter(row => row.kind !== "fund" && row.usd !== 0 && !booked.includes(row)).map(place).sort()[0];
  if (first !== undefined && booked.some(row => !seen(row) && !["fund", "income"].includes(row.kind) && row.usd !== 0 && place(row) > first)) found.push("2 booked behind a held row");
  const model = valued(booked, before, rateOf), moved = (id: number) => onAccount(books, id) - already(id);
  if (after.usd !== model.usd) found.push("2 pool USD is not the USD of the booked rows");
  if (after.eur !== model.eur) found.push("2 EUR value of the USD");
  if (moved(8500) !== model.fx) found.push("2 exchange result");
  if (after.usd < 0) found.push("2 USD below zero");
  if (after.usd === 0 && after.eur !== 0) found.push("2 EUR left without USD");
  if (moved(1120) !== model.broker) found.push("2 broker account");
  if (moved(8320) + moved(8400) !== -model.income) found.push("2 income");
  if (moved(8610) !== model.tax) found.push("2 withheld tax");
  // Only a sale has a result. What is not a fee on these accounts then belongs to it, and the lots show whether it is right.
  if (!booked.some(row => row.kind === "sell") && (moved(8335) !== model.fees || moved(8330) !== 0)) found.push("2 fees");
  if (journals(books).some(journal => signed(journal.postings) !== 0)) found.push("2 unbalanced journal");
  if (lots && !books.refused && onAccount(books, 1550) !== books.lots.reduce<number>((sum, lot) => sum + (lot as { carrying_cents: number }).carrying_cents, 0) - LOT_CENTS) found.push("2 lots");
  if (books.unopened) found.push("6 an opening that is asked for is refused");
  if ((books.confirmed ?? 0) > 1) found.push("6 more than one confirmation");
  return found;
}
