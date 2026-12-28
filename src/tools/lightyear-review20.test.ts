import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import * as targetDays from "../fx/target-days.js";
import { earlierTradeStore, type EarlierTrade } from "../lightyear/earlier-records.js";
import type { Journal } from "../types/api.js";
import { files, forgetBooks, input, start, TODAY, tool, type Books, type Source } from "../__fixtures__/lightyear-books.js";
import { ecbResponse, rateFetch, setupPoolTool } from "../__fixtures__/lightyear-pool-harness.js";
import { at, hand, mar, posting } from "../__fixtures__/lightyear-property-history.js";
import { twinConversion, twinDeposit, twinIncome, twinOrder, type Twin } from "../__fixtures__/lightyear-twin.js";

vi.mock("../bounded-read.js", async () => ({ ...await vi.importActual<typeof import("../bounded-read.js")>("../bounded-read.js"), readFileCapped: vi.fn() }));
vi.mock("../file-validation.js", () => ({ resolveFileInput: vi.fn() }));
vi.mock("../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(TODAY + "T12:00:00Z"));
  vi.mocked(resolveFileInput).mockImplementation(async path => ({ path }));
  vi.mocked(readFileCapped).mockImplementation(async path => Buffer.from(files.get(String(path)) ?? ""));
});
afterEach(forgetBooks);

const SOURCES = ["csv", "mcp"] as const, begin = "2020-01-01", first = "2026-02-20", day = "2026-03-11", lightyear_account = "TESTACCT1";
const refs = ["TESTTRADE1", "TESTTRADE2"], when = (i: number) => `${day}T1${i}:15:01Z`;
const transfer = (date: string, amount: number, id = 8910): Journal => ({ ...hand(id, date, posting(1120, amount), posting(1020, -amount, 71)), operation_type: "TRANSACTION" });
const reading = (source: Source, rows: Twin[], through = mar, from = begin) => input({ source, from, readFrom: from, through }, [], rows);
const named = (row: Twin, reference: string) => { for (const line of row.rows) line[1] = reference; return row; };
/** The opening preview over journals and records of version 0.64. */
async function opening(source: Source, rows: Twin[], journals: Journal[], history: EarlierTrade[], earlier: NonNullable<Books["earlier"]>, usd: number) {
  const books = start("fifo", null, [transfer(first, 500), ...journals]);
  earlierTradeStore.upsert(history);
  const { payload } = await tool("revaluation", { ...books, earlier }).run({ ...reading(source, [twinDeposit(at(first), 500), ...rows]), mode: "opening", as_of: mar, expected_usd_holding: usd });
  return payload;
}

it.each(SOURCES)("Z2: an INITIAL balance from before the reading makes the difference unavailable in %s", async source => {
  const jan = "2026-01-31", initial = { ...hand(8901, "2026-01-01", posting(1120, 1000), posting(2910, -1000)), operation_type: "INITIAL" };
  const rows = [twinDeposit(at("2025-12-10"), 1000), twinDeposit(at("2026-01-10"), 500)];
  const env = tool("revaluation", start("fifo", null, [initial, transfer("2026-01-10", 500)]));
  const ask = async (from: string) => (await env.run({ ...reading(source, rows, jan, from), mode: "opening", as_of: jan, expected_usd_holding: 0 })).payload;
  expect(await ask(begin)).toMatchObject({ carrying_value_basis: { lightyear_eur_cash: 1500 }, carrying_value_difference: 0 });
  const partial = await ask("2026-01-01");
  expect(partial).toHaveProperty("carrying_value_unavailable");
  expect(partial).not.toHaveProperty("carrying_value_difference");
});

it.each(SOURCES)("Z3: two equal USD receipts of one day are both booked in %s", async source => {
  const rows = [named(twinIncome(when(0), "Dividend", "USD", 30), "DD-" + refs[0]), named(twinIncome(when(1), "Interest", "USD", 30), "IN-" + refs[1])];
  const journals = rows.map((row, i) => ({ ...hand(9001 + i, day, posting(1120, 25), posting(i ? 8400 : 8320, -25)), document_number: "LY:" + row.rows[0]![1], title: "Lightyear tulu: " + (i ? "intress" : "AMD (US0079031078)") }));
  const earlier = rows.map((row, i) => ({ record: "event", ts: Date.parse(when(i)) / 1000, state: "committed", journal_id: 9001 + i, pool_key: { lightyear_account, broker_account: 1120, broker_dimension_id: null },
    effective_date: day, ref: row.rows[0]![1], kind: "distribution_in", usd_cents: 3000, eur_cents: 2500 }));
  expect(await opening(source, rows, journals, [], earlier as never, 60)).toMatchObject({ not_booked_count: 0, target_eur: 50 });
});

for (const kind of ["Monthly", "Mixed"] as const) it.each(SOURCES)(`Z3: two equal purchases of one day in a ${kind} entry are both booked in %s`, async source => {
  const rows = refs.map((ref, i) => named(twinOrder(when(i), "Buy", "SAP", 1, 100), "OR-" + ref)), reference = "MONTH:TESTACCT1:2026-03";
  const common = { reference, lightyear_account, journal_id: 9001, date: mar, kind };
  const members = refs.map((ref, i) => ({ reference: "OR-" + ref, date: day, quantity: 1, ticker: "SAP", time: `1${i}:15:01` }));
  const record = kind === "Monthly" ? { ...common, monthly_summary: { rows: members.map(({ time, ...row }) => ({ ...row, datetime: `11/03/2026 ${time}`, cash_eur: 100 })) } }
    : { ...common, mixed_summary: { rows: members.map(row => ({ ...row, tradeType: "Buy", postings: [[1120, null, "C", 10_000], [1550, null, "D", 10_000]] })) } };
  const journal = { ...hand(9001, mar, posting(1120, -200), posting(1550, 200)), document_number: "LY:" + reference, title: "Lightyear 2026-03 trades (2) efs_fair_value 5ecf2253440933da" };
  expect(await opening(source, rows, [journal], [record as never], [], 0)).toMatchObject({ not_booked_count: 0 });
});

it.each(SOURCES)("Z3: two equal EUR conversions with fees of one day are both booked in %s", async source => {
  const rows: Twin[] = [], journals: Journal[] = [], history: unknown[] = [];
  for (const [i, ref] of refs.entries()) {
    const ticker = i ? "MSFT" : "AMD", usd = 120 + i, conversion = named(twinConversion(when(i), "EUR", 100, usd, 0.35), "CN-" + ref);
    rows.push(conversion, named(twinOrder(when(i), "Buy", ticker, 1, usd), "OR-" + ref));
    journals.push({ ...hand(9001 + i, day, posting(1550, 99.65), posting(8335, 0.35), posting(1120, -100)), document_number: "LY:OR-" + ref, title: `Lightyear Buy: 1.000000 ${ticker} (USD FX ${conversion.rows[0]![9]}) [efs_fair_value]` });
    history.push({ kind: "Buy", date: day, reference: "OR-" + ref, lightyear_account, journal_id: 9001 + i, conversion_reference: "CN-" + ref, ticker });
  }
  expect(await opening(source, rows, journals, history as never, [], 0)).toMatchObject({ not_booked_count: 0 });
});

it("Z3: only the receipt of the recorded second is booked, the other equal one stays open through MCP", async () => {
  const rows = [named(twinIncome(when(0), "Dividend", "USD", 30), "DD-" + refs[0]), named(twinIncome(when(1), "Interest", "USD", 30), "IN-" + refs[1])];
  const journal = { ...hand(9001, day, posting(1120, 25), posting(8320, -25)), document_number: "LY:DD-" + refs[0], title: "Lightyear tulu: AMD (US0079031078)" };
  const record = { record: "event", ts: Date.parse(when(0)) / 1000, state: "committed", journal_id: 9001, pool_key: { lightyear_account, broker_account: 1120, broker_dimension_id: null }, effective_date: day, ref: "DD-" + refs[0], kind: "distribution_in", usd_cents: 3000, eur_cents: 2500 };
  const payload = await opening("mcp", rows, [journal], [], [record] as never, 60);
  expect(payload.not_booked_count).toBe(1);
  expect(JSON.stringify(payload.not_booked)).toContain("Interest 30.00 USD");
  // A second that belongs to neither decides nothing.
  expect(await opening("mcp", rows, [journal], [], [{ ...record, ts: record.ts + 1 }] as never, 60)).toMatchObject({ not_booked_count: 2 });
});

it.each([[121, 2], [120, 4]])("Z3: of equal EUR conversions only the one that paid the purchase is booked through MCP (USD %i)", async (spare, open) => {
  const conversion = (i: number, usd: number) => named(twinConversion(when(i), "EUR", 100, usd, 0.35), "CN-" + refs[i]);
  // One journal books AMD with its exchange. The second exchange and its purchase have none.
  const rows = [conversion(0, 120), named(twinOrder(when(0), "Buy", "AMD", 1, 120), "OR-" + refs[0]), conversion(1, spare), named(twinOrder(when(1), "Buy", "MSFT", 1, spare), "OR-" + refs[1])];
  const journal = { ...hand(9001, day, posting(1550, 99.65), posting(8335, 0.35), posting(1120, -100)), document_number: "LY:OR-" + refs[0], title: "Lightyear Buy: 1.000000 AMD (USD FX 1.2042) [efs_fair_value]" };
  const payload = await opening("mcp", rows, [journal], [{ kind: "Buy", date: day, reference: "OR-" + refs[0], lightyear_account, journal_id: 9001, conversion_reference: "CN-" + refs[0], ticker: "AMD" }] as never, [], 0);
  expect(payload.not_booked_count).toBe(open);
});

it.each(["OR-2026030001", "CN-2026030001"])("Z4: supplier invoice %s without listed postings does not move the first start", async document_number => {
  const supplier = { ...hand(8901, "2026-03-16", posting(1510, 12), posting(5000, 50), posting(2110, -62)), document_number, title: "Supplier invoice", operation_type: "PURCHASE_INVOICE" };
  const books: Books = { ...start("fifo", null, [transfer("2026-03-03", 500), supplier]), bareList: true };
  const { payload } = await tool("trades", books).run({ ...reading("csv", [twinDeposit(at("2026-03-03"), 500), twinOrder(at("2026-03-10"), "Buy", "SAP", 1, 100)]), reporting_method: "efs_fair_value" });
  expect(payload.category).toBe("lightyear_start_missing");
  expect(payload.error).not.toContain("2026-03-16");
});

/** Monthly booking, a start on March 15, one purchase in March and one in April. */
const midMonthRows = [twinDeposit(at("2026-03-16"), 500), twinOrder(at("2026-03-20"), "Buy", "SAP", 1, 100), twinOrder(at("2026-04-15"), "Buy", "SAP", 1, 125)];
async function midMonth(source: Source) {
  const rows = midMonthRows;
  const books: Books = start("fifo", null, [transfer("2026-03-16", 500)]);
  const save = async (frequency: string, effective_from: string) => (await setupPoolTool<{ saved?: boolean; error_code?: string }>("save_lightyear_booking_frequency", { broker_account: 1120, lightyear_account },
    { store: books.env?.store, journals: [...books.env?.ledger.values() ?? books.journals ?? []] }).run({ frequency, effective_from })).payload;
  expect((await save("monthly", "2026-03-01")).saved).toBe(true);
  const data = (month: string) => ({ ...input({ source, from: begin, readFrom: begin, through: source === "csv" ? TODAY : month === "2026-03" ? mar : "2026-04-30", month }, [], rows), reporting_method: "efs_fair_value" });
  const monthly = (month: string) => ({ ...data(month), monthly_mixed: { month, reconciliation_id: "REC", complete_statement_confirmed: true, balances_and_fees_reconciled: true } });
  const { reporting_method: _method, ...read } = data("2026-04");
  books.env = tool("revaluation", books);
  expect((await books.env.book({ ...read, mode: "opening", as_of: "2026-03-15", expected_usd_holding: 0 })).exec.payload.status).toBe("opening_stored");
  books.env = tool("trades", books);
  return { books, save, data, monthly, env: books.env };
}
it.each(SOURCES)("Z4: after a mid-month start the instructions book the rest of March in %s", async source => {
  const { save, data, monthly, env } = await midMonth(source);
  const { error } = (await env.run(monthly("2026-03"))).payload;
  expect(error).toMatch(/per_trade from 2026-03-01 and monthly from 2026-04-01.*ends on 2026-03-31.*statement_exported_on/);
  expect((await save("per_trade", "2026-03-01")).saved).toBe(true);
  expect((await save("monthly", "2026-04-01")).saved).toBe(true);
  // The CSV through today shows April as well, which is booked by the month. The instructions name the reading that works.
  if (source === "csv") expect((await env.run(data("2026-03"))).payload.category).toBe("lightyear_booking_frequency_mismatch");
  const march = source === "mcp" ? data("2026-03")
    : { ...input({ source, from: begin, readFrom: begin, through: mar }, [], midMonthRows), statement_exported_on: TODAY, reporting_method: "efs_fair_value" };
  const { exec } = await env.book(march);
  expect(env.created.map(j => j.postings), JSON.stringify(exec.payload)).toEqual([[posting(1550, 100), posting(1120, -100)]]);
});
/** ECB answers without the rates of some days. */
const without = (...gone: string[]) => {
  const all = rateFetch("1.25", { "2026-03-10": "1.10", "2026-04-02": "1.10" });
  return vi.fn(async (...args: Parameters<typeof all>) => {
    const text = await (await all(...args)).text();
    return ecbResponse(text.split("\n").filter(line => !gone.some(date => line.includes(`,${date},`))).join("\n"));
  }) as unknown as ReturnType<typeof rateFetch>;
};
const usdBuy = (date: string) => [twinOrder(at(date), "Buy", "AMD", 1, 110)];
const bookUsd = (date: string, fetch: ReturnType<typeof rateFetch>, env?: Books["env"], rows = usdBuy(date)) => {
  // A confirmed start stays when the books go on.
  const books: Books = env ? { method: "fifo", lots: [], text: "", usd: 50_000, env, fetch } : { ...start("fifo", 50_000), fetch }, trades = tool("trades", books);
  return trades.book({ ...input({ source: "mcp", from: "2026-03-01", readFrom: begin, through: "2026-04-30" }, [], rows), reporting_method: "efs_fair_value" }).then(result => ({ ...result, env: trades }));
};
it("H: a trade waits when the ECB answer lacks the rate of its working day, and is booked once the rate is there", async () => {
  const { dry, env } = await bookUsd(day, without(day));
  expect(env.created).toHaveLength(0);
  expect(JSON.stringify(dry.payload)).toContain("no rate for this working day");
  // The incomplete answer must not keep the trade waiting after publication.
  const later = await bookUsd(day, without(), env);
  expect(later.env.created.map(j => j.postings!.find(p => p.accounts_id === 1550)?.amount)).toEqual([88]);
});
it("H: an earlier day's rate that income saved does not value or hold the trade for good", async () => {
  const rows = [twinIncome(when(0), "Dividend", "USD", 30), ...usdBuy(day)], books: Books = { ...start("fifo", 50_000), fetch: without(day) };
  const args = input({ source: "mcp", from: "2026-03-01", readFrom: begin, through: "2026-04-30" }, [], rows);
  const income = tool("distributions", books);
  // The earlier version actually posted this income at Tuesday's rate and saved it for Wednesday.
  const previous = vi.spyOn(targetDays, "isRateDayFor").mockReturnValue(true);
  try { await income.book(args); } finally { previous.mockRestore(); }
  expect(income.created).toHaveLength(1);
  expect(income.store.read()).toContainEqual(expect.objectContaining({ kind: "rate", day, rate_date: "2026-03-10" }));
  const replay = tool("distributions", { ...books, env: income });
  const { dry } = await replay.book(args);
  expect(dry.payload).toMatchObject({ duplicates_skipped: 1, review_required: 0 });
  expect(JSON.stringify(dry.payload)).not.toContain("ecb_rate_day_missing");
  expect(replay.created).toHaveLength(0);
  const held = await bookUsd(day, without(day), income, rows);
  expect(held.env.created).toHaveLength(0);
  const later = await bookUsd(day, without(), held.env, rows);
  expect(later.env.created.map(j => j.postings!.find(p => p.accounts_id === 1550)?.amount)).toEqual([88]);
});
it.each([["a Saturday", "2026-03-14", ["2026-03-14", "2026-03-15"]], ["Good Friday", "2026-04-03", ["2026-04-03", "2026-04-04", "2026-04-05", "2026-04-06"]], ["Easter Monday", "2026-04-06", ["2026-04-03", "2026-04-04", "2026-04-05", "2026-04-06"]]])("H: %s takes the last published rate", async (_name, date, gone) => {
  const { dry, env } = await bookUsd(date, without(...gone));
  expect(env.created.map(j => j.postings!.find(p => p.accounts_id === 1550)?.amount), JSON.stringify(dry.payload)).toEqual([date < "2026-04" ? 88 : 100]);
});
