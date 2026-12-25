import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vitest";
import { resetAccountingRulesCache } from "../accounting-rules.js";
import type { UsdPoolRecord } from "../lightyear/usd-pool.js";
import { tradeHistory, type TradeHistoryRow } from "../lightyear/trade-history.js";
import type { Journal } from "../types/api.js";
import { lightyearStatementCsv } from "./lightyear-rows.js";
import { brokerMoves, usdAfter, type Held } from "./lightyear-ledger-model.js";
import type { Row, Spec } from "./lightyear-moves.js";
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
export function forgetBooks(): void {
  vi.useRealTimers();
  if (ORIGINAL_RULES_DIR === undefined) delete process.env.EARVELDAJA_RULES_DIR;
  else process.env.EARVELDAJA_RULES_DIR = ORIGINAL_RULES_DIR;
  resetAccountingRulesCache();
}

// ---- the tools -----------------------------------------------------------------
export type Payload = Record<string, unknown> & {
  plan_handle?: string; error?: string; status?: string; cost_basis?: { closing_lots?: Array<{ carrying_cents: number }> };
  needs_decision?: Array<{ as_of: string; meaning?: string; statement_usd: number | null; next_action: { tool: string; args: Record<string, unknown> }; in_doubt?: string[] }>;
};
type Env = PoolToolEnv<Payload>;
type Name = "trades" | "distributions" | "revaluation";
export type Source = "csv" | "mcp";
export type Order = readonly Exclude<Name, "revaluation">[];
export type Method = "fifo" | "weighted_average";
export interface Books {
  method: Method; env?: Env; lots: unknown[]; text: string;
  /** The answers of every round; `text` holds the last one. */
  log?: string; refused?: boolean;
  /** USD cents of an approved opening at the end of February. Null: the company has no USD pool yet. */
  usd: number | null;
  journals?: readonly Journal[]; pool?: UsdPoolRecord[];
  /** How often the owner confirmed a starting balance. */
  confirmed?: number;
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
} as const;
export function tool(name: Name, { env, ...books }: Books): Env {
  return setupPoolTool<Payload>(DEFAULTS[name][0], { ...account, ...DEFAULTS[name][1] }, {
    fetch: rateFetch("1.25", { "2026-03-11": "1.20", "2026-04-11": "1.20" }),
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

export interface Part {
  source: Source; from: string; through: string;
  /** MCP: the first day read, and the last. */
  readFrom?: string; readTo?: string;
  monthly?: boolean;
  /** Without opening lots: purchases, conversions and income only. Sales are held. */
  withoutLots?: boolean;
  skip?: string;
}
/** The first deposit of an account. */
export const deposit = (at: string): Twin => twinDeposit(at, 1_000_000);
export function input({ source, from, through, readFrom = "2026-02-15", readTo = TODAY }: Part, rows: readonly Row[], first: readonly Twin[] = []): Record<string, unknown> {
  const twins = [...first, ...rows.map(row => row.twin)];
  if (source === "mcp") {
    return { mcp_activity: { account_id: "acct-example", booked_through: readTo, reconciled: true, from, through, read_from: readFrom,
      pages: twinPages(twins.filter(({ item }) => item.bookedTime.slice(0, 10) >= readFrom && item.bookedTime.slice(0, 10) <= readTo)) } };
  }
  const path = `/tmp/AccountStatement-LY-TESTACCT1-${from}_${through}_en.csv`, day = ({ item }: Twin) => String(item.time).slice(0, 10);
  files.set(path, lightyearStatementCsv(twinRows(twins.filter(twin => day(twin) >= from && day(twin) <= through))));
  return { file_path: path };
}
const sign = (from: string) => ({ complete_statement_confirmed: true, balances_and_fees_reconciled: true, reconciliation_id: `OPEN-${from}` });
/** The USD at Lightyear at the end of a day. */
export const usdOn = (rows: readonly Row[], before: Pick<Books, "usd">, as_of: string) => rows.filter(row => row.at.slice(0, 10) <= as_of).reduce((sum, row) => sum + row.usd, before.usd ?? 0);
/** Runs both tools until neither has anything new. Every draft is confirmed before the next call, and a starting balance that the tools ask for. */
export async function book(rows: readonly Row[], part: Part, order: Order, begin: Books, { changed = false, first = [] as readonly Twin[], shows = (as_of: string) => usdOn(rows, begin, as_of) } = {}): Promise<Books> {
  let now: Books = { ...begin, text: "" };
  const given = () => input(part, rows, first);
  for (let round = 0; round < 5; round++) {
    const before = [now.env?.store.read()?.length ?? 0, now.env?.ledger.size ?? 0], asked = now.confirmed ?? 0, { balance } = now;
    now.text = "";
    for (const name of order) {
      const env = tool(name, now);
      const args = name === "distributions" ? given() : { ...given(), ...(changed && part.source === "mcp" ? { source_switch_boundary_confirmed: true } : {}), ...(part.skip ? { skip_tickers: part.skip } : {}), ...(now.balance ? { usd_balance: now.balance } : {}),
        ...(part.monthly ? { monthly_mixed: { ...sign(part.from), month: part.from.slice(0, 7) } } : {}),
        reporting_method: "efs_fair_value", ...(part.withoutLots ? {} : { cost_basis: { ...sign(part.from), method: begin.method, as_of: dayBefore(part.from), lots: begin.lots } }) };
      const { dry, exec } = await env.book(args), error = dry.payload.error;
      if (exec.payload.category === "plan_drift") throw new Error(`${name}: a plan is refused right after its own preview`);
      const said = JSON.stringify([dry.payload, exec.payload]);
      now = { ...now, env, text: now.text + said, log: (now.log ?? "") + said };
      // Once everything is booked, positions cannot start from the same opening again.
      if (name === "trades") now = { ...now, refused: !!error && !/contains earlier bookings|overlaps an earlier booking/.test(error), lots: dry.payload.cost_basis?.closing_lots ?? now.lots };
      const decision = dry.payload.needs_decision?.[0], shownFor = /with usd_balance: .*?as_of (\d{4}-\d\d-\d\d)/.exec(decision ? String(decision.meaning) : error ?? "")?.[1];
      if (shownFor && !now.balance) { now = { ...now, balance: { usd: shows(shownFor) / 100, as_of: shownFor } }; continue; }
      const asOf = decision?.as_of ?? (error && /mode "opening" and as_of (\d{4}-\d\d-\d\d)/.exec(error)?.[1]);
      if (asOf && now.confirmed === (begin.confirmed ?? undefined)) now = await open(rows, part, now, asOf, first);
    }
    if (round > 0 && now.env!.store.read()!.length === before[0] && now.env!.ledger.size === before[1] && (now.confirmed ?? 0) === asked && now.balance === balance) break;
  }
  if (process.env.LY_SEED) console.log(JSON.stringify(part), order.join(), content(now), [...now.text.matchAll(/"(?:error|skip_reason)":"[^"]{0,420}|FX review.{0,200}/g)].map(match => match[0]));
  return now;
}
/** The owner confirms the USD at the end of a day. What the reading does not show is what Lightyear shows. */
export async function open(rows: readonly Row[], part: Part, before: Books, as_of: string, first: readonly Twin[] = []): Promise<Books> {
  const env = tool("revaluation", before), args = { ...input(part, rows, first), mode: "opening", as_of };
  let { dry, exec } = await env.book(args);
  if (dry.payload.status === "review" || dry.payload.error) {
    ({ dry, exec } = await env.book({ ...args, expected_usd_holding: usdOn(rows, before, as_of) / 100 }));
  }
  return { ...before, env, confirmed: (before.confirmed ?? 0) + 1, text: before.text + JSON.stringify([dry.payload, exec.payload]) };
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
export const sums = (books: Books) => JSON.stringify([1120, 1550, 8320, 8330, 8335, 8500, 8610].map(id => onAccount(books, id)));
export const openings = (books: Books) => records(books).flatMap(record => record.record === "checkpoint" && record.kind === "opening" ? [record] : []).sort((a, b) => a.as_of.localeCompare(b.as_of));
/** The pool from its latest opening on. */
export const held = (books: Books): Held => {
  const from = openings(books).at(-1);
  return records(books).filter(record => !from || record.ts > from.ts).reduce<Held>((sum, record) => record.record === "event" ? { usd: sum.usd + record.usd_cents, eur: sum.eur + record.eur_cents }
    : record.kind === "revaluation" ? { ...sum, eur: sum.eur + record.fx_cents } : sum, { usd: from?.usd_cents ?? 0, eur: from?.eur_cents ?? 0 });
};
/** Everything the books hold, without references: the two sources have their own. */
export const content = (books: Books) => [
  ...journals(books).map(journal => JSON.stringify([journal.effective_date, (journal.postings ?? []).map(({ accounts_id, type, amount }) => [accounts_id, type, amount]).sort()])),
  ...events(books).map(event => JSON.stringify([event.kind, event.ts, event.usd_cents, event.eur_cents])),
].sort();
export const same = (one: Books, other: Books) => JSON.stringify(content(one)) === JSON.stringify(content(other));
/** How often a row is in the books: by its own entry or its pool event. */
export const times = (books: Books, { ref }: Row) =>
  Math.max(journals(books).filter(journal => journal.document_number === `LY:${ref}`).length, events(books).filter(event => event.ref === ref).length);

export const EMPTY = { usd: 0, eur: 0 };
/** What `skip_tickers: "MSFT"` leaves out (lightyear-moves.ts). The owner asked for it, so it is not named. */
const isSkipped = (row: Row) => (row.kind === "buy" || row.kind === "sell") && row.id % 2 === 0;

/** What must hold for books whatever way they were made: `rows` are all that were read, `before` the USD held at the start. */
export function conserved(books: Books, rows: readonly Row[], before = EMPTY, brokerBefore = 0, { lots = true, skip = false } = {}): string[] {
  const found: string[] = [], booked = rows.filter(row => times(books, row) > 0), after = held(books);
  if (rows.some(row => times(books, row) > 1)) found.push("1 booked twice");
  if (!books.refused && rows.some(row => row.kind !== "fund" && !(skip && isSkipped(row)) && !booked.includes(row) && !books.text.includes(row.ref))) found.push("1 missing");
  // The average cost of what leaves depends on every earlier movement. Income has its own tool and is booked first.
  const place = (row: Row) => row.at + (row.usd < 0 ? 1 : 0), first = rows.filter(row => row.kind !== "fund" && row.usd !== 0 && !booked.includes(row)).map(place).sort()[0];
  if (first !== undefined && booked.some(row => !["fund", "income"].includes(row.kind) && row.usd !== 0 && place(row) > first)) found.push("2 booked behind a held row");
  if (after.usd !== usdAfter(booked, before.usd).usd) found.push("2 pool USD is not the USD of the booked rows");
  if (after.usd < 0) found.push("2 USD below zero");
  if (after.usd === 0 && after.eur !== 0) found.push("2 EUR left without USD");
  if (onAccount(books, 1120) - brokerBefore !== brokerMoves(booked, before, after)) found.push("2 broker account");
  if (journals(books).some(journal => signed(journal.postings) !== 0)) found.push("2 unbalanced journal");
  if (lots && !books.refused && onAccount(books, 1550) !== books.lots.reduce<number>((sum, lot) => sum + (lot as { carrying_cents: number }).carrying_cents, 0) - LOT_CENTS) found.push("2 lots");
  if ((books.confirmed ?? 0) > 1) found.push("6 more than one confirmation");
  return found;
}
