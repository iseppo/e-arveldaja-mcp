import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { resetAccountingRulesCache } from "../accounting-rules.js";
import { lightyearStatementCsv } from "../__fixtures__/lightyear-rows.js";
import { poolOpening, rateFetch, setupPoolTool, type PoolToolEnv } from "../__fixtures__/lightyear-pool-harness.js";
import { twinConversion, twinIncome, twinOrder, twinPages, twinRows, type Twin } from "../__fixtures__/lightyear-twin.js";
import { tradeHistory } from "../lightyear/trade-history.js";
import type { Journal } from "../types/api.js";
import * as ledger from "../__fixtures__/lightyear-books.js";
import { movement, type Spec } from "../__fixtures__/lightyear-moves.js";

vi.mock("../bounded-read.js", async () => {
  const actual = await vi.importActual<typeof import("../bounded-read.js")>("../bounded-read.js");
  return { ...actual, readFileCapped: vi.fn() };
});
vi.mock("../file-validation.js", () => ({ resolveFileInput: vi.fn() }));
vi.mock("../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));
const TODAY = "2026-10-31";
const ORIGINAL_RULES_DIR = process.env.EARVELDAJA_RULES_DIR;
const { files } = ledger;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(`${TODAY}T12:00:00Z`));
  process.env.EARVELDAJA_RULES_DIR = join(mkdtempSync(join(tmpdir(), "ly-owner-")), "accounting-rules");
  resetAccountingRulesCache();
  files.clear();
  vi.mocked(resolveFileInput).mockImplementation(async (input: string) => ({ path: input }));
  vi.mocked(readFileCapped).mockImplementation(async (path: unknown) => Buffer.from(files.get(String(path)) ?? "", "utf8"));
});
afterEach(() => {
  vi.useRealTimers();
  if (ORIGINAL_RULES_DIR === undefined) delete process.env.EARVELDAJA_RULES_DIR;
  else process.env.EARVELDAJA_RULES_DIR = ORIGINAL_RULES_DIR;
  resetAccountingRulesCache();
});

type Source = "csv" | "mcp";
type Payload = Record<string, unknown> & { plan_handle?: string };
type Env = PoolToolEnv<Payload>;
const account = { lightyear_account: "TESTACCT1", broker_account: 1120 };
const TOOLS = {
  trades: ["book_lightyear_trades", { ...account, investment_account: 1550, fee_account: 8335, gain_loss_account: 8330, loss_account: 8335, fx_account: 8500 }],
  distributions: ["book_lightyear_distributions", { ...account, income_account: 8320, tax_account: 8610, fx_source: "ecb" }],
} as const;
function tool(name: keyof typeof TOOLS, before?: Env): Env {
  const [toolName, defaults] = TOOLS[name];
  return setupPoolTool<Payload>(toolName, { ...defaults, file_path: undefined }, { fetch: rateFetch("1.25", { "2026-03-10": "1.20" }),
    ...(before ? { store: before.store, journals: [...before.ledger.values()].map(journal => ({ ...journal, registered: true })) } : { pool: [poolOpening(100000, 90000, "1.111111", "2026-02-28")] }) });
}
const sign = { complete_statement_confirmed: true, balances_and_fees_reconciled: true, reconciliation_id: "OPEN" };
const lot = (ticker: string, isin: string) => ({ isin, reference: `LOT-${ticker}`, acquired_on: "2026-01-05", quantity: "1", carrying_cents: 8000 });
const costs = { reporting_method: "efs_fair_value", cost_basis: { ...sign, method: "fifo", as_of: "2026-02-28", lots: [lot("AMD", "US0079031078"), lot("MSFT", "US5949181045")] } };
const isSale = ({ rows: [row] }: Twin) => row![4] === "Sell";
/** Lightyear's own cost of the sales: only the CSV can be booked with it. */
function gains(twins: readonly Twin[]): string {
  const path = "/tmp/CapitalGainsStatement-gains,FIFO.csv";
  files.set(path, ["Date,Ticker,Name,ISIN,Country,Asset Class,Fees (EUR),Quantity,Cost Basis (EUR),Proceeds (EUR),Capital Gains (EUR)",
    ...twins.filter(isSale).map(({ rows: [row] }) => [row![0], row![2], row![2], row![3], "United States", "equity", "0.80", row![5], "20", "29.17", "9.17"].join(","))].join("\n") + "\n");
  return path;
}
function args(name: keyof typeof TOOLS, source: Source, twins: readonly Twin[], monthly: boolean): Record<string, unknown> {
  const path = "/tmp/AccountStatement-LY-TESTACCT1-2026-03-01_2026-03-31_en.csv";
  files.set(path, lightyearStatementCsv(twinRows(twins)));
  return { ...(source === "csv" ? { file_path: path } : { mcp_activity: { account_id: "acct-example", booked_through: TODAY, reconciled: true, ...(monthly ? { month: "2026-03" } : { from: "2026-03-01", through: "2026-03-31" }), pages: twinPages(twins) } }),
    ...(name === "trades" ? monthly || (source === "mcp" && twins.some(isSale)) ? costs : source === "csv" ? { capital_gains_file: gains(twins) } : {} : {}), ...(monthly ? { monthly_mixed: { ...sign, month: "2026-03" } } : {}) };
}
const events = (env: Env) => (env.store.read() ?? []).filter(record => record.record === "event");
const pool = (env: Env) => 100000 + events(env).reduce((sum, event) => sum + event.usd_cents, 0);
const text = (...payloads: unknown[]) => JSON.stringify(payloads);
const MORNING = "2026-03-10T09:00:00Z", NEXT = "2026-03-10T09:00:15Z";

/**
 * The examples of the reviews: movements whose amounts and times left open which conversion belonged to which purchase, sale or
 * income. USD in cents. No answer to that question is needed any more, so each of them is simply booked, once.
 */
const on = (time: string, kind: Spec["kind"], usd: number, more: Partial<Spec> = {}): Omit<Spec, "id"> => ({ at: `2026-03-10T${time}Z`, kind, usd, ...more });
const EXAMPLES: Record<string, Array<Omit<Spec, "id">>> = {
  "two purchases, each with a conversion of its own second": [on("14:29:35", "in", 11496, { fee: 35 }), on("14:29:35", "buy", 11496, { fee: 11 }), on("15:37:20", "in", 11496, { fee: 35 }), on("15:37:20", "buy", 11496, { fee: 11 })],
  "two conversions within a minute of two purchases": [on("10:00:10", "in", 10000), on("10:00:20", "in", 10000), on("10:00:25", "buy", 10000), on("10:00:30", "buy", 10000)],
  "a conversion between two purchases, another in the afternoon": [on("10:00:00", "buy", 10000), on("10:00:20", "in", 10000), on("10:00:30", "buy", 10000), on("17:00:00", "in", 10000)],
  "amounts a cent apart that fit both ways": [on("10:00:10", "in", 11506), on("10:00:20", "in", 11505), on("10:00:50", "buy", 11506), on("10:00:55", "buy", 11505), on("17:00:20", "in", 11505), on("17:00:40", "buy", 11505)],
  "one conversion for two purchases of its second": [on("16:21:12", "in", 11506), on("16:21:12", "buy", 11506), on("16:21:12", "buy", 11506, { sold: true }), on("16:29:09", "in", 11505), on("16:29:09", "buy", 11505)],
  "one earlier conversion and two purchases": [on("09:55:00", "in", 5000), on("10:00:00", "buy", 5000), on("10:00:05", "buy", 5000)],
  "a conversion hours before its purchase": [on("07:00:00", "in", 7000), on("09:00:00", "buy", 7000)],
  "one conversion more than purchases": [on("08:00:00", "in", 7000), on("10:00:00", "in", 7000), on("10:00:00", "buy", 7000), on("11:00:00", "in", 7000), on("11:00:00", "buy", 7000)],
  "two equal sales, one conversion between them": [on("13:40:58", "sell", 9990, { fee: 10 }), on("13:41:27", "out", 9990), on("16:39:20", "sell", 9990, { fee: 10 })],
  "a cash fund sale just before a conversion": [on("20:34:12", "fund", 20018, { sold: true }), on("20:35:07", "out", 20018, { fee: 70 })],
  "a dividend, a conversion a cent off, a later sale": [on("09:00:00", "income", 3399, { tax: 600 }), on("09:00:15", "out", 3399), on("15:00:00", "sell", 3400, { fee: 100 })],
  "a dividend, a conversion and two sales": [on("09:00:00", "income", 3400, { tax: 600 }), on("09:00:15", "out", 3400), on("09:00:30", "sell", 3400, { fee: 100 }), on("10:00:00", "sell", 3400, { fee: 100 })],
  "a conversion of a part of the interest": [on("09:00:00", "income", 4000), on("09:00:15", "out", 3400), on("15:00:00", "sell", 3400, { fee: 100 })],
  "income that was kept and changed in the afternoon": [on("09:00:00", "income", 3400, { tax: 600 }), on("09:00:15", "out", 3400), on("10:00:00", "income", 3400), on("16:00:00", "out", 3400)],
  "interest before a conversion that another income used": [on("08:30:00", "income", 3400), on("09:00:00", "income", 3400, { tax: 600 }), on("09:00:15", "out", 3400)],
  "a conversion a cent off, before the income": [on("08:00:00", "out", 3399), on("09:00:00", "income", 3400, { tax: 600 })],
  "a sale and two conversions of its amount": [on("09:00:00", "sell", 3400, { fee: 100 }), on("09:00:15", "out", 3400), on("16:00:00", "out", 3400)],
  "a purchase after a sale's conversion": [on("09:00:00", "sell", 3400, { fee: 100 }), on("09:00:15", "out", 3400), on("09:00:20", "buy", 3400, { fee: 100 })],
  "a conversion before midnight and its purchase after it": [on("23:59:50", "in", 3400, { fee: 10 }), { at: "2026-03-11T00:00:05Z", kind: "buy", usd: 3400, fee: 100 }],
  "a purchase paid from three sources": [on("09:00:00", "income", 1000), on("09:30:00", "in", 1000), on("09:30:20", "in", 1000), on("09:30:30", "buy", 5000)],
};
const FORWARD = ["distributions", "trades"] as const, BACK = ["trades", "distributions"] as const, WHOLE = { from: ledger.MARCH_FIRST, through: ledger.MARCH_LAST };

it.each(Object.entries(EXAMPLES))("books every movement once, from both sources and in any order: %s", async (_name, specs) => {
  const rows = specs.map((spec, index) => movement({ ...spec, id: index + 1 })), before = { usd: 100000, eur: 90000 };
  const csv = await ledger.book(rows, { source: "csv", ...WHOLE }, FORWARD, ledger.start("fifo", 100000));
  expect(ledger.conserved(csv, rows, before)).toEqual([]);
  expect(rows.filter(row => row.kind !== "fund" && ledger.times(csv, row) !== 1), csv.text).toEqual([]);
  expect(csv.confirmed).toBeUndefined();
  for (const [source, order] of [["csv", BACK], ["mcp", FORWARD], ["mcp", BACK]] as const) {
    const other = await ledger.book(rows, { source, ...WHOLE }, order, ledger.start("fifo", 100000));
    expect(ledger.content(other), other.text).toEqual(ledger.content(csv));
  }
  const monthly = await ledger.book(rows, { source: "csv", ...WHOLE, monthly: true }, FORWARD, ledger.start("fifo", 100000));
  expect([ledger.sums(monthly), ledger.held(monthly)], monthly.text).toEqual([ledger.sums(csv), ledger.held(csv)]);
});

type Kind = "income" | "buy" | "sale" | "standalone";
const conversion = twinConversion(NEXT, "USD", 34, 27.2);
/** A booked day: a movement of USD 34 with a conversion, and what it leaves in the pool. */
const owner: Record<Kind, { twins: Twin[]; pool: number }> = {
  income: { twins: [twinIncome(MORNING, "Dividend", "USD", 40, 6), conversion], pool: 0 },
  buy: { twins: [twinConversion(NEXT, "EUR", 27.3, 34, 0.1), twinOrder("2026-03-10T09:00:16Z", "Buy", "AMD", 0.25, 132, 1)], pool: 0 },
  sale: { twins: [twinOrder(MORNING, "Sell", "AMD", 0.25, 140, 1), conversion], pool: 0 },
  standalone: { twins: [conversion], pool: -3400 },
};
/** Another movement of USD 34. */
const user = {
  income: { twin: twinIncome("2026-03-10T08:30:00Z", "Interest", "USD", 34), tool: "distributions" },
  buy: { twin: twinOrder("2026-03-10T09:00:20Z", "Buy", "MSFT", 0.5, 66, 1), tool: "trades" },
  sale: { twin: twinOrder("2026-03-10T15:00:00Z", "Sell", "MSFT", 0.5, 70, 1), tool: "trades" },
} as const;
async function bookOwner(first: Kind, source: Source) {
  const { twins, pool: left } = owner[first], income = tool("distributions"), incomes = await income.book(args("distributions", source, twins, false));
  const start = tool("trades", income), trades = await start.book(args("trades", source, twins, false));
  expect(pool(start), text(incomes.exec.payload, trades.dry.payload, trades.exec.payload)).toBe(100000 + left);
  expect(events(start)).toHaveLength(twins.length);
  return { start, twins };
}

describe.each([["csv", "mcp"], ["mcp", "csv"]] as const)("a day belongs to one source (%s, then %s)", (before, after) => {
  const later = (kind: "income" | "sale" | "buy") => ({ income: twinIncome("2026-03-12T08:30:00Z", "Interest", "USD", 34), sale: twinOrder("2026-03-12T15:00:00Z", "Sell", "MSFT", 0.5, 70, 1), buy: twinOrder("2026-03-12T09:00:20Z", "Buy", "MSFT", 0.5, 66, 1) })[kind];
  const saved = ["saved", "journal only"] as const;
  const cases = (["income", "buy", "sale", "standalone"] as const).flatMap(first => (["income", "buy", "sale"] as const).flatMap(second => saved.map(books => ({ first, second, books }))));

  it.each(cases)("$first, then $second: the same day is only listed, the next one booked ($books)", async ({ first, second, books: kept }) => {
    const { start, twins } = await bookOwner(first, before), next = user[second];
    if (kept === "journal only") tradeHistory.replace([]);
    const logged = text(events(start)), all = [...twins, next.twin!];
    const same = tool(next.tool, start), { dry, exec } = await same.book(args(next.tool, after, all, false));
    const shown = text(dry.payload, exec.payload);
    expect(same.created, shown).toHaveLength(0);
    expect(text(events(same))).toBe(logged);
    // Without the saved history nothing goes on from a sale with lots.
    if (first === "sale" && kept === "journal only" && before === "mcp" && second !== "income") return expect(shown).toMatch(/trade history is incomplete/);
    expect(shown).toMatch(before === "csv" ? /2026-03-10 belongs to the Account Statement CSV.*Book this day from the Account Statement CSV/ : /2026-03-10 belongs to Lightyear MCP activity.*Book this day from Lightyear MCP activity/);

    const own = tool(next.tool, start), balance = pool(start);
    // Sales from MCP need lots, and lots go on from the last closing day.
    if (second === "sale" || (first === "sale" && (second === "buy" || (kept === "journal only" && before === "mcp")))) return;
    const booking = await own.book(args(next.tool, after, [...twins, later(second)], false));
    expect(own.created, text(booking.dry.payload)).toHaveLength(1);
    expect(own.created[0]).toHaveProperty("effective_date", "2026-03-12");
    expect(pool(own)).toBe(balance + (second === "buy" ? -3400 : 3400));
  });
});

it("a day that both sources booked, and a month mixed under 0.64, belong to neither", async () => {
  const journal = (id: number, document_number: string, effective_date: string) => [id, { id, title: "Lightyear", document_number, effective_date, registered: true, is_deleted: false,
    postings: [{ accounts_id: 1120, type: "C", amount: 10 }, { accounts_id: 1550, type: "D", amount: 10 }] } as Journal] as const;
  const day = [journal(50, "LY:OR-CSV1", "2026-03-10"), journal(51, "LY:OR-MCP-0123456789ABCDEF0123456789ABCDEF", "2026-03-10")];
  const month = [journal(60, "LY:MONTH:TESTACCT1:2026-03", "2026-03-31"), journal(51, "LY:OR-MCP-0123456789ABCDEF0123456789ABCDEF", "2026-03-20")];
  for (const [ledger, named] of [[day, /2026-03-10 belongs to neither Lightyear source.*journal\(s\) 50, 51.*Compare this row with those journals.*book it by hand with create_journal and document_number LY:/], [month, /2026-03-10 belongs to neither Lightyear source.*journal\(s\) 51, 60.*book it by hand/]] as const) {
    for (const source of ["csv", "mcp"] as const) {
      const env = tool("trades", { store: tool("trades").store, ledger: new Map(ledger) } as unknown as Env);
      const { payload } = await env.run(args("trades", source, [user.buy.twin!], false));
      expect(payload.new_entries, text(payload)).toBe(0);
      expect(text(payload)).toMatch(named);
    }
  }
});

it("a journal made by hand is one question about the movements near it, from both sources", async () => {
  const ledger = new Map([[50, { id: 50, title: "aktsiad", document_number: "KD-7", effective_date: "2026-03-10", registered: true, is_deleted: false,
    postings: [{ accounts_id: 1120, type: "C", amount: 10 }, { accounts_id: 1550, type: "D", amount: 10 }] } as Journal]]);
  const twins = [twinOrder("2026-03-09T10:00:00Z", "Buy", "AMD", 0.25, 132, 1), user.buy.twin!];
  const from = async (source: Source) => { const env = tool("trades", { store: tool("trades").store, ledger } as unknown as Env); return (await env.run(args("trades", source, twins, false))).payload; };
  const mcp = await from("mcp");
  for (const payload of [mcp, await from("csv")]) {
    expect(payload.new_entries, text(payload)).toBe(0);
    expect(payload.needs_decision).toEqual([expect.objectContaining({ code: "lightyear_own_entry", journal_id: 50, rows: [expect.objectContaining({ date: "2026-03-09" }), expect.objectContaining({ date: "2026-03-10" })] })]);
  }
});

describe("income that an older version booked at the EUR of its conversion", () => {
  it.each([["", "Dividend"], ["LY:", "Dividend"], ["LY:", "Lightyear tulu: Interest"]])("the pool starts again after that day, and nothing of the day is booked by itself (journal number %sIN-..., %s)", async (prefix, title) => {
    const income = twinIncome(MORNING, "Interest", "USD", 34), all = [income, conversion, user.sale.twin];
    const old = { id: 50, title, document_number: `${prefix}${income.rows[0]![1]}`, effective_date: "2026-03-10", registered: true, is_deleted: false,
      postings: [{ accounts_id: 1120, type: "D", amount: 27.2 }, { accounts_id: 8320, type: "C", amount: 27.2 }] } as Journal;
    for (const name of ["trades", "distributions"] as const) {
      const env = tool(name); env.ledger.set(50, old);
      const { dry, exec } = await env.book(args(name, "csv", all, false)), shown = text(dry.payload, exec.payload);
      expect(env.created, shown).toHaveLength(0);
      expect(events(env)).toEqual([]);
      if (name === "trades") {
        expect(shown).toContain(user.sale.twin.rows[0]![1]);
        // The title shows an entry of an earlier version, and its cents prove that the conversion is in it. About one made by hand the owner is asked.
        if (title !== "Dividend") { expect(shown).toContain("usd_pool_before_opening"); expect(shown).not.toContain("have no entry of their own"); }
        else expect(dry.payload.needs_decision).toEqual(expect.arrayContaining([expect.objectContaining({ code: "lightyear_own_entry", journal_id: 50 })]));
      }
    }
  });
});

it.each(["buy", "standalone"] as const)("another run that books the same conversion in between stops this one (%s)", async second => {
  let refused = 0;
  for (let moment = 0; moment < 8; moment++) {
    ledger.freshBooks();
    const { twins } = owner[second], other = tool("trades"), env = tool("trades"), call = args("trades", "mcp", twins, false);
    await other.book(call);
    const { payload } = await env.run(call);
    expect(payload.plan_handle, text(payload)).toBeDefined();
    let reads = 0, late = false;
    const list = env.api.journals.listAll;
    env.api.journals.listAll = vi.fn(async (...given: Parameters<typeof list>) => {
      if (reads++ === moment && !(late = env.created.length > 0)) { for (const [id, journal] of other.ledger) env.ledger.set(id, journal); env.store.upsert(other.store.read()!); }
      return list(...given);
    }) as typeof list;
    const exec = await env.run({ ...call, dry_run: false, plan_handle: payload.plan_handle });
    // From its first write on, this run holds the lock of the pool.
    if (reads <= moment || late) break;
    refused++;
    expect(env.created, text(moment, exec.payload)).toHaveLength(0);
    expect(pool(env)).toBe(100000 + owner[second].pool);
  }
  expect(refused).toBeGreaterThan(0);
});

it("two equal conversions of one second in one source stay two conversions", async () => {
  const rows = (reference: string) => twinConversion("2026-03-10T09:00:15Z", "USD", 34, 27.2).rows.map(row => [row[0]!, reference, ...row.slice(2)]);
  const trades = tool("trades"), call = args("trades", "csv", [], false);
  files.set(call.file_path as string, lightyearStatementCsv([...rows("CN-FIRST"), ...rows("CN-SECOND")]));
  const { dry } = await trades.book(call);
  expect(trades.created, JSON.stringify(dry.payload)).toHaveLength(2);
  expect(pool(trades)).toBe(93200);
});

describe("round 5, BLOCKER 1: bookings of the same broker account under another Lightyear code", () => {
  const held = /2026-03-10.*journal\(s\) 9001.*TESTACCT1.*TESTACT1.*(?:lightyear_account TESTACCT1).*separate broker dimension/;
  it.each(["trades", "distributions"] as const)("are named and hold the same day (%s)", async name => {
    const twins = [name === "trades" ? twinOrder("2026-03-10T09:00:00Z", "Buy", "SAP", 1, 100) : twinIncome(MORNING, "Interest", "USD", 34)];
    const first = tool(name), booked = await first.book(args(name, "csv", twins, false));
    expect(first.created, text(booked.dry.payload)).toHaveLength(1);
    const env = tool(name, first), { dry, exec } = await env.book({ ...args(name, "mcp", twins, false), lightyear_account: "TESTACT1" });
    expect(env.created, text(dry.payload)).toHaveLength(0);
    expect(text(dry.payload, exec.payload)).toMatch(held);
  });
});

describe("round 5, BLOCKER 2: a late settlement counts as booked only by a journal of its own amount", () => {
  const buy = (time: string, price: number, booked?: string) => twinOrder(`2026-03-30T${time}Z`, "Buy", "SAP", 1, price, 0, booked);
  const csv = (twins: readonly Twin[]) => args("trades", "csv", twins, false);
  /** April from MCP, read from 1 March. */
  const april = (name: keyof typeof TOOLS, twins: readonly Twin[], extra: object = {}) => ({ ...args(name, "mcp", twins, false), reporting_method: undefined, cost_basis: undefined, ...(name === "trades" ? { source_switch_boundary_confirmed: true } : {}), ...extra,
    mcp_activity: { account_id: "acct-example", booked_through: TODAY, reconciled: true, from: "2026-04-01", through: "2026-04-30", read_from: "2026-03-01", pages: twinPages(twins) } });
  const late = "2026-04-01T09:00:00Z";
  const lots = { reporting_method: "efs_fair_value", cost_basis: { ...sign, method: "weighted_average", as_of: "2026-03-31", lots: [{ isin: "DE0007164600", reference: "LOT-SAP", acquired_on: "2026-03-30", quantity: "1", carrying_cents: 10000 }] } };

  it.each([104, 100])("two purchases of one day, one booked (second at EUR %d)", async price => {
    const first = buy("09:00:00", 100), second = buy("14:00:00", price, late), sale = twinOrder("2026-04-10T10:00:00Z", "Sell", "SAP", 1, 107);
    const march = tool("trades"), booked = await march.book(csv([first]));
    expect(march.created, text(booked.dry.payload)).toHaveLength(1);
    const env = tool("trades", march), { dry, exec } = await env.book(april("trades", [first, second, sale], lots));
    expect(env.created, text(dry.payload)).toHaveLength(0);
    expect(text(dry.payload, exec.payload)).toMatch(/2026-03-30 Buy .*SAP.*2026-03-30 belongs to the Account Statement CSV/);
  });

  it.each(["trades", "distributions"] as const)("round 6: asks for a reading that covers the whole day of a late settlement (%s)", async name => {
    const [first, second] = name === "trades" ? [buy("09:00:00", 100), buy("14:00:00", 100, late)]
      : [twinIncome("2026-03-30T09:00:00Z", "Interest", "EUR", 3), twinIncome("2026-03-30T14:00:00Z", "Interest", "EUR", 3, 0, late)];
    const sale = twinOrder("2026-04-10T10:00:00Z", "Sell", "SAP", 1, 107), more = name === "trades" ? lots : {};
    const march = tool(name); await march.book(args(name, "csv", [first], false));
    // Read from 1 April, the pages hold only what settled from then on.
    const from = (day: string, twins: readonly Twin[]) => { const given = april(name, twins, more); return { ...given, mcp_activity: { ...given.mcp_activity, read_from: day } }; };
    for (const period of [{}, { month: "2026-04", from: undefined, through: undefined }]) {
      const env = tool(name, march), given = from("2026-04-01", [second, sale]), { dry, exec } = await env.book({ ...given, mcp_activity: { ...given.mcp_activity, ...period } });
      expect(env.created, text(dry.payload)).toHaveLength(0);
      expect(text(dry.payload, exec.payload)).toMatch(/listActivity with from 2026-03-30.*read_from 2026-03-30/);
    }
    const again = tool(name, march), { dry, exec } = await again.book(from("2026-03-30", [first, second, sale]));
    expect(again.created, text(dry.payload)).toHaveLength(0);
    expect(text(dry.payload, exec.payload)).toMatch(/2026-03-30 belongs to the Account Statement CSV/);
  });

  it("the purchase that the journal does hold does not stop the next month", async () => {
    const first = buy("09:00:00", 100, late), sale = twinOrder("2026-04-10T10:00:00Z", "Sell", "SAP", 1, 107);
    const march = tool("trades"); await march.book(csv([first]));
    const env = tool("trades", march), { dry } = await env.book(april("trades", [first, sale], lots));
    expect(env.created, text(dry.payload)).toHaveLength(1);
  });

  it("interest of another amount beside a booked one is named", async () => {
    const three = twinIncome("2026-03-30T09:00:00Z", "Interest", "EUR", 3), ten = twinIncome("2026-03-30T14:00:00Z", "Interest", "EUR", 10, 0, late);
    const march = tool("distributions"); await march.book(args("distributions", "csv", [three], false));
    expect(march.created).toHaveLength(1);
    const env = tool("distributions", march), { dry, exec } = await env.book(april("distributions", [three, ten]));
    expect(env.created, text(dry.payload)).toHaveLength(0);
    expect(text(dry.payload, exec.payload)).toMatch(/2026-03-30 belongs to the Account Statement CSV/);
  });
});

it("round 5, BLOCKER 4: a journal made by hand on the day of a conversion stops the monthly journal from MCP", async () => {
  const month = async (effective_date: string, amount: number) => {
    ledger.freshBooks();
    const journal = { id: 50, title: "valuutakahjum", document_number: "KD-15", effective_date, registered: true, is_deleted: false,
      postings: [{ accounts_id: 8500, type: "D", amount }, { accounts_id: 1120, type: "C", amount }] } as Journal;
    const env = tool("trades", { store: tool("trades").store, ledger: new Map([[50, journal]]) } as unknown as Env);
    const { dry } = await env.book(args("trades", "mcp", [twinConversion(NEXT, "USD", 34, 27.2)], true));
    return { created: env.created.length, events: events(env).length, shown: text(dry.payload) };
  };
  for (const day of ["2026-03-10", "2026-03-11", "2026-03-17"]) for (const amount of [3.4, 3.5]) expect(await month(day, amount)).toMatchObject({ created: 0, events: 0, shown: expect.stringMatching(/Entry 50 of .* was made by hand.*partly booked by hand/) });
  // Too early or too late to hold a movement of the month.
  for (const day of ["2026-03-08", "2026-03-18"]) expect(await month(day, 3.4)).toMatchObject({ created: 1 });
});

/** March booked from one source, then April from MCP with everything read since March. */
const nextFrom = (twins: readonly Twin[], first: "csv" | "mcp") => ({ ...args("trades", "mcp", twins, false), ...(first === "csv" ? { source_switch_boundary_confirmed: true } : {}),
  mcp_activity: { account_id: "acct-example", booked_through: TODAY, reconciled: true, from: "2026-04-01", through: "2026-04-30", read_from: "2026-03-01", pages: twinPages(twins) } });

it.each(["csv", "mcp"] as const)("round 6, MAJOR 2: a conversion that settled after its purchase was paid from the pool is named (first %s)", async first => {
  const purchase = twinOrder("2026-03-31T09:00:15Z", "Buy", "AMD", 1, 34), conversion = twinConversion("2026-03-31T09:00:00Z", "EUR", 27.2, 34, 0, "2026-04-01T09:00:00Z");
  const march = tool("trades"); await march.book(args("trades", first, [purchase], false));
  expect(events(march)).toEqual([expect.objectContaining({ kind: "buy_relief", usd_cents: -3400 })]);
  const { payload } = await tool("trades", march).run(nextFrom([purchase, conversion, twinOrder("2026-04-10T10:00:00Z", "Buy", "SAP", 1, 100)], first));
  // After a CSV its day is closed, and April goes on. MCP asks for a period that holds that day.
  expect(text(payload)).toMatch(first === "csv" ? /\(2026-03-31 Conversion 34\.00 USD\): 2026-03-31 belongs to the Account Statement CSV.*Book this day from the Account Statement CSV/ : /\(2026-03-31 Conversion 34\.00 USD\): dated before 2026-04-01, settled inside this period and not booked yet.*starts on or before 2026-03-31/);
  expect(payload.new_entries).toBe(first === "csv" ? 1 : undefined);
});

it("round 5, MAJOR 2: a conversion that settled after the CSV kept its income in USD is named", async () => {
  const interest = twinIncome("2026-03-31T09:00:00Z", "Interest", "USD", 34), conversion = twinConversion("2026-03-31T09:00:15Z", "USD", 34, 27.2, 0, "2026-04-01T09:00:00Z");
  const march = tool("distributions"); await march.book(args("distributions", "csv", [interest], false));
  expect(events(march)).toEqual([expect.objectContaining({ kind: "distribution_in" })]);
  const twins = [interest, conversion, twinOrder("2026-04-10T10:00:00Z", "Buy", "SAP", 1, 100)];
  const { payload } = await tool("trades", march).run(nextFrom(twins, "csv"));
  expect(text(payload)).toMatch(/\(2026-03-31 Conversion -34\.00 USD\): 2026-03-31 belongs to the Account Statement CSV.*Book this day from the Account Statement CSV/);
  expect(payload.new_entries).toBe(1);
});
