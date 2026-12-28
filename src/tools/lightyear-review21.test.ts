import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import type { Journal } from "../types/api.js";
import { files, forgetBooks, input, start, TODAY, tool, type Books } from "../__fixtures__/lightyear-books.js";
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

const begin = "2020-01-01", day = "2026-03-11";
/** What Lightyear showed on `readOn`. A CSV without `readOn` is one whose export day the owner did not say. */
const shown = (source: "csv" | "mcp", rows: Twin[], through: string, readOn?: string, from = "2026-02-15") =>
  ({ ...input({ source, from: source === "csv" ? from : "2026-03-01", readFrom: from, through, readTo: readOn }, [], rows), ...(readOn ? {} : { statement_exported_on: undefined }) });

/** ECB answers without the rate of that day. The day before has 1.10. */
const ecb = (...gone: string[]) => {
  const all = rateFetch("1.25", { "2026-03-10": "1.10" });
  return vi.fn(async (...args: Parameters<typeof all>) => ecbResponse((await (await all(...args)).text()).split("\n").filter(line => !gone.some(date => line.includes(`,${date},`))).join("\n"))) as unknown as ReturnType<typeof rateFetch>;
};
it("5: an approved income plan is refused when the rate of its day was saved after the preview", async () => {
  const args = shown("mcp", [twinIncome(at(day), "Dividend", "USD", 110)], mar, TODAY);
  const income = tool("distributions", { ...start("fifo", 0), fetch: ecb(day) });
  const { payload: preview } = await income.run({ ...args, dry_run: true });
  expect(JSON.stringify(preview)).toContain("1.10");
  // Another tool saves the reading and the rate that the ECB has published by now.
  const trades = tool("trades", { method: "fifo", lots: [], text: "", usd: 0, env: income, fetch: ecb() });
  await trades.book({ ...args, reporting_method: "efs_fair_value" });
  expect(trades.created).toHaveLength(0);
  const rate = () => income.store.read().flatMap(fact => fact.kind === "rate" && fact.day === day ? [fact.rate] : []);
  expect(rate()).toEqual(["1.25"]);
  const { payload } = await income.run({ ...args, dry_run: false, plan_handle: preview.plan_handle });
  expect(payload.category).toBe("plan_drift");
  expect(income.created).toHaveLength(0);
  expect(rate()).toEqual(["1.25"]);
  const again = tool("distributions", { method: "fifo", lots: [], text: "", usd: 0, env: trades, fetch: ecb() });
  await again.book(args);
  expect(again.created.map(j => j.postings![0]!.amount)).toEqual([88]);
});

const interest = (second: number, amount = 10) => twinIncome(`2026-03-10T09:00:0${second}Z`, "Interest", "EUR", amount);
const next = (env: NonNullable<Books["env"]>): Books => ({ method: "fifo", lots: [], text: "", usd: 0, env });
it.each([true, false])("a correction to time and amount is not a second payment (newer first: %s)", async newerFirst => {
  const first = tool("distributions", start("fifo", 0));
  const original = () => shown("csv", [interest(2, 17)], mar, "2026-04-10");
  const corrected = () => shown("mcp", [interest(3, 23)], mar, TODAY);
  await first.book(newerFirst ? corrected() : original());
  expect(first.created.map(j => j.postings![0]!.amount)).toEqual([newerFirst ? 23 : 17]);
  const second = tool("distributions", next(first));
  const { dry } = await second.book(newerFirst ? original() : corrected());
  expect(second.created).toHaveLength(0);
  expect(JSON.stringify(dry.payload)).toMatch(newerFirst ? /left out.*IN-20260310T090002/ : /own_entries/);
  if (!newerFirst) {
    // The owner corrects the entry, then identifies the replacement in the new preview.
    const id = dry.payload.needs_decision![0]!.journal_id!;
    for (const posting of second.ledger.get(id)!.postings!) posting.amount = 23;
    const fixed = tool("distributions", next(second));
    const question = (await fixed.run(corrected())).payload.needs_decision!.find(q => q.journal_id === id)!;
    const own_entries = [{ journal_id: id, question_id: question.question_id, books: ["IN-20260310T090003-INTEREST-EUR"] }];
    const { exec } = await fixed.book({ ...corrected(), own_entries });
    expect(exec.payload.duplicates_skipped).toBe(1);
    expect(fixed.created).toHaveLength(0);
  }
});

it.each([
  ["Dividend", "csv"],
  ["Dividend", "mcp"],
  ["Distribution", "mcp"],
  ["Interest", "csv"],
  ["Interest", "mcp"],
] as const)("%s moved across midnight stays under review beside a different same-day payment (%s)", async (kind, source) => {
  const original = twinIncome("2026-03-10T23:59:59Z", kind, "EUR", 10);
  const shifted = twinIncome("2026-03-11T00:00:01Z", kind, "EUR", 10);
  original.rows[0]![1] = shifted.rows[0]![1] = "IN-ABCDEFGHIJ";
  // The other payment is closer. With MCP we cannot even compare broker references.
  const other = twinIncome("2026-03-10T23:59:58Z", kind, "EUR", 12);
  const first = tool("distributions", start("fifo", 0));
  await first.book(shown("csv", [original], mar, "2026-04-10"));
  expect(first.created.map(j => j.postings![0]!.amount)).toEqual([10]);
  const later = tool("distributions", next(first));
  const { dry } = await later.book(shown(source, [other, shifted], mar, TODAY));
  expect(later.created).toHaveLength(0);
  const rows = dry.payload.needs_decision?.[0]?.rows;
  for (const time of ["20260310T235958", "20260311T000001"]) {
    expect(rows).toContainEqual(expect.objectContaining({ reference: expect.stringContaining(time) }));
  }
});

const daily = (date: string, second: number, amount: number) => twinIncome(`${date}T09:00:0${second}Z`, "Interest", "EUR", amount);
it.each([
  ["with a corrected time", [daily("2026-03-10", 3, 10)], 12],
  ["without its replacement", [], 12],
])("a vanished interest payment %s does not hold the ordinary interest of the next day", async (_name, twin, amount) => {
  const first = tool("distributions", start("fifo", 0));
  await first.book(shown("csv", [daily("2026-03-10", 2, 10)], mar, "2026-04-10"));
  const later = tool("distributions", next(first));
  await later.book(shown("mcp", [...twin, daily("2026-03-11", 1, amount)], mar, TODAY));
  expect(later.created.map(j => j.postings![0]!.amount)).toEqual([amount]);
});
it.each([10, 12])("interest of €%i on the original day cannot rule out a correction on the next day", async amount => {
  const first = tool("distributions", start("fifo", 0));
  await first.book(shown("csv", [daily("2026-03-10", 2, 10)], mar, "2026-04-10"));
  const later = tool("distributions", next(first));
  const { dry } = await later.book(shown("mcp", [daily("2026-03-10", 3, amount), daily("2026-03-11", 1, 10)], mar, TODAY));
  expect(later.created).toHaveLength(0);
  for (const time of ["20260310T090003", "20260311T090001"]) {
    expect(dry.payload.needs_decision?.[0]?.rows).toContainEqual(expect.objectContaining({ reference: expect.stringContaining(time) }));
  }
});
it("a corrected purchase is not booked beside the original when the next day has an order like the original", async () => {
  const buy = (date: string, quantity: number) => twinOrder(at(date), "Buy", "SAP", quantity, 5);
  const first = tool("trades", start("fifo", 0));
  await first.book({ ...shown("csv", [buy("2026-03-10", 1)], mar, "2026-04-10"), reporting_method: "efs_fair_value" });
  expect(first.created).toHaveLength(1);
  const later = tool("trades", next(first));
  await later.book({ ...shown("mcp", [buy("2026-03-10", 2), buy("2026-03-11", 1)], mar, TODAY), reporting_method: "efs_fair_value" });
  expect(later.created).toHaveLength(0);
});
it("an old export with unsettled last days does not reopen days that a newer reading completed", async () => {
  const first = tool("distributions", start("fifo", 0));
  await first.book(shown("mcp", [interest(3, 23)], mar, TODAY));
  const unsettled = tool("distributions", next(first));
  const { dry } = await unsettled.book(shown("csv", [interest(2, 17)], "2026-03-12", "2026-03-12"));
  expect(JSON.stringify(dry.payload.warnings)).toMatch(/1 row\(s\) in it were left out/);
  const older = tool("distributions", next(unsettled));
  await older.book(shown("csv", [interest(2, 17)], mar, "2026-04-10"));
  expect([...unsettled.created, ...older.created]).toHaveLength(0);
});
const near = (date: string) => twinDeposit(at(date), 61);
it.each([
  ["the same day", [interest(3, 23)]],
  ["the days before and after", [near("2026-03-05"), near("2026-03-20")]],
])("an older export does not bring back a removed payment when a newer reading shows %s", async (_name, rows) => {
  const first = tool("distributions", start("fifo", 0));
  await first.book(shown("mcp", rows, mar, TODAY));
  const before = first.created.length, older = tool("distributions", next(first));
  const { dry } = await older.book(shown("csv", [...rows, interest(2, 23)], mar, "2026-04-10"));
  expect(older.created).toHaveLength(0);
  expect(JSON.stringify(dry.payload.warnings)).toMatch(/1 row\(s\) in it were left out.*IN-20260310T090002-INTEREST-EUR/);
  // If Lightyear does show it, reading the period again through today books it.
  const fresh = tool("distributions", next(older));
  await fresh.book(shown("mcp", [...rows, interest(2, 23)], mar, TODAY));
  expect(before + fresh.created.length).toBe(rows.length === 1 ? 2 : 1);
  expect(fresh.created.map(j => j.postings![0]!.amount)).toEqual([23]);
});
it("an older export still adds a payment when newer readings only show later days", async () => {
  const first = tool("distributions", start("fifo", 0));
  await first.book(shown("mcp", [near("2026-03-20")], mar, TODAY));
  const older = tool("distributions", next(first));
  await older.book(shown("csv", [near("2026-03-20"), interest(2, 23)], mar, "2026-04-10"));
  expect(older.created.map(j => j.postings![0]!.amount)).toEqual([23]);
});

it("books two nearby payments once, including a new one in the overlap", async () => {
  const first = tool("distributions", start("fifo", 0));
  await first.book(shown("csv", [interest(2, 17)], mar, "2026-04-10"));
  expect(first.created).toHaveLength(1);
  const both = [interest(2, 17), interest(3, 23)];
  const second = tool("distributions", next(first));
  await second.book(shown("csv", both, "2026-04-05", "2026-04-15", "2026-03-05"));
  expect(second.created.map(j => j.postings![0]!.amount)).toEqual([23]);
  const reread = tool("distributions", next(second));
  const { dry } = await reread.book(shown("mcp", both, mar, TODAY));
  expect(reread.created).toHaveLength(0);
  expect(dry.payload.duplicates_skipped).toBe(2);
});

it.each(["changed", "missing"])("an intervening export cannot settle an undated CSV dispute (%s)", async scenario => {
  vi.setSystemTime(new Date("2026-06-15T12:00:00Z"));
  const save = async (books: Books, rows: Twin[], date?: string) => {
    const trades = tool("trades", books);
    await trades.book({ ...shown("csv", [...rows, twinDeposit(at("2026-03-29"), 61)], mar, date), reporting_method: "efs_fair_value" });
    return trades;
  };
  const original = [interest(2, 17)];
  const first = await save(start("fifo", 0), original, "2026-04-09");
  const dispute = await save(next(first), scenario === "changed" ? [interest(2, 23)] : []);
  const intervening = tool("distributions", next(dispute));
  const { dry } = await intervening.book(shown("csv", original, mar, "2026-05-07"));
  expect(intervening.created).toHaveLength(0);
  expect(JSON.stringify(dry.payload)).toMatch(/after 2026-06-15 with statement_exported_on/);
  vi.setSystemTime(new Date("2026-06-16T12:00:00Z"));
  const restored = tool("distributions", next(intervening));
  await restored.book(shown("csv", original, mar, "2026-06-16"));
  expect(restored.created.map(j => j.postings![0]!.amount)).toEqual([17]);
});

it("1: an older export does not book a payment again whose time Lightyear has corrected since", async () => {
  vi.setSystemTime(new Date("2026-04-20T12:00:00Z"));
  const income = tool("distributions", start("fifo", 0)), rows = [interest(1), twinOrder(at("2026-03-12"), "Buy", "SAP", 1, 5)];
  await income.book(shown("mcp", rows, mar, "2026-04-20"));
  expect(income.created).toHaveLength(1);
  const older = tool("distributions", next(income));
  const { dry } = await older.book(shown("csv", [interest(0), rows[1]!], mar, "2026-04-10"));
  expect(older.created, JSON.stringify(dry.payload)).toHaveLength(0);
  expect(JSON.stringify(dry.payload.warnings)).toMatch(/1 row\(s\) in it were left out.*IN-20260310T090000-INTEREST-EUR/);
  // Nothing else waits for the row of the older file.
  const trades = tool("trades", next(older));
  await trades.book({ ...shown("mcp", rows, mar, "2026-04-20"), reporting_method: "efs_fair_value" });
  expect(trades.created).toHaveLength(1);
});
it("1: an older export whose day nobody knows does not book the payment again either", async () => {
  vi.setSystemTime(new Date("2026-04-20T12:00:00Z"));
  const income = tool("distributions", start("fifo", 0));
  await income.book(shown("mcp", [interest(1)], mar, "2026-04-20"));
  const older = tool("distributions", next(income));
  await older.book(shown("csv", [interest(0)], "2026-04-10"));
  expect(older.created).toHaveLength(0);
});
it("1: no tool counts a payment twice when an older export shows it at the time before the correction", async () => {
  vi.setSystemTime(new Date("2026-04-20T12:00:00Z"));
  const dollars = (second: number) => { const row = twinIncome(`2026-03-10T09:00:0${second}Z`, "Interest", "USD", 10); row.rows[0]![1] = "IN-TESTUSD01"; return row; };
  const first = tool("distributions", start("fifo", 10_000));
  await first.book(shown("csv", [dollars(1)], mar, "2026-04-20"));
  // Both files have the same name, so the older one is written after the newer one was read.
  const older = shown("csv", [dollars(0)], mar, "2026-04-10");
  expect(first.created).toHaveLength(1);
  const opening = tool("revaluation", next(first)), ask = async (more = {}) => (await opening.run({ ...older, mode: "opening", as_of: mar, ...more })).payload;
  const payload = await ask();
  expect(payload).toMatchObject({ status: "would_store_opening", usd_amount: 110, not_booked_count: 0 });
  expect(JSON.stringify(payload.warnings)).toMatch(/1 row\(s\) in it were left out.*IN-20260310T090000-INTEREST-USD/);
  expect(await ask({ expected_usd_holding: 110 })).toMatchObject({ status: "would_store_opening", usd_amount: 110 });
  expect(await ask({ expected_usd_holding: 120 })).toMatchObject({ status: "review", review_reason: { code: "usd_pool_quantity_mismatch" } });
  expect((await opening.run({ ...older, mode: "revalue", as_of: mar, expected_usd_holding: 110 })).payload.status).toBe("would_create");
  for (const name of ["distributions", "trades"] as const) {
    const env = tool(name, next(first));
    await env.book({ ...older, ...(name === "trades" ? { reporting_method: "efs_fair_value" } : {}) });
    expect(env.created).toHaveLength(0);
  }
  // The parser lists what the file itself holds.
  const parsed = await tool("parse", next(first)).text({ ...older, statement_exported_on: undefined, broker_account: undefined, include_rows: true });
  expect(parsed).toContain("## Distributions (1)");
});

it.each([["shows another amount", [interest(0, 12)]], ["does not show the payment", []]])("2: a dispute stays when a CSV without its export day %s and an older export is read again", async (_name, corrected) => {
  const end = [twinDeposit(at("2026-04-20"), 5)], save = async (env: Books, args: Record<string, unknown>) => { const trades = tool("trades", env); await trades.book({ ...args, reporting_method: "efs_fair_value" }); return trades; };
  const first = await save(start("fifo", 0), shown("csv", [interest(0)], mar, "2026-04-10"));
  const second = await save(next(first), shown("csv", [...corrected, ...end], "2026-04-20"));
  const older = tool("distributions", next(second));
  const { dry } = await older.book(shown("csv", [interest(0)], "2026-04-02", "2026-04-11"));
  expect(older.created, JSON.stringify(dry.payload)).toHaveLength(0);
  // A newer reading that shows the first amount settles it.
  const later = tool("distributions", next(older));
  await later.book(shown("mcp", [interest(0), ...end], mar, TODAY));
  expect(later.created.map(j => j.postings![0]!.amount)).toEqual([10]);
});

it.each([["on the first day read", "2026-01-01", true], ["after the first day read", "2025-12-01", false]])("3: an INITIAL balance without a dimension %s counts as earlier history", async (_name, from, isEarlier) => {
  const jan = "2026-01-31", initial = { ...hand(8901, "2026-01-01", posting(1120, 800), posting(2910, -800)), operation_type: "INITIAL" };
  const env = tool("revaluation", start("fifo", null, [initial, { ...hand(8910, "2026-01-10", posting(1120, 500, 77), posting(1020, -500, 71)), operation_type: "TRANSACTION" }]));
  (await env.api.readonly.getAccounts()).find((account: { id: number }) => account.id === 1120)!.allows_dimensions = true;
  env.api.readonly.getAccountDimensions.mockResolvedValue([...await env.api.readonly.getAccountDimensions(), { accounts_id: 1120, id: 77, is_deleted: false, title_est: "Lightyear" }]);
  const ask = async (more = {}) => (await env.run({ ...shown("csv", [twinDeposit(at("2026-01-10"), 500)], jan, TODAY, from), broker_dimension_id: 77, mode: "opening", as_of: jan, ...more })).payload;
  const [open, given] = [await ask(), await ask({ expected_usd_holding: 1000 })];
  if (isEarlier) {
    expect(open).toMatchObject({ status: "review", review_reason: { code: "usd_pool_opening_day" } });
    expect(given).toMatchObject({ status: "would_store_opening", usd_amount: 1000 });
  } else {
    // The balance can belong to another broker on the same account. The whole history of this one is read.
    expect(open).toMatchObject({ status: "would_store_opening", usd_amount: 0 });
    expect(given).toMatchObject({ status: "review", review_reason: { code: "usd_pool_quantity_mismatch" } });
  }
});

// The exchange lies more than two months before the valuation, so the entry of the valuation cannot book it.
const january = "2026-01-05", paid = "2026-01-02";
it.each([["is there", {}, 850], ["was deleted", { is_deleted: true }, undefined], ["was changed", { postings: [posting(1120, 40), posting(8500, -40)] }, undefined]])("4: a valuation of version 0.64 whose entry %s", async (_name, change, carried) => {
  const pool_key = { lightyear_account: "TESTACCT1", broker_account: 1120, broker_dimension_id: null }, ts = (iso: string) => Date.parse(iso) / 1000;
  const journal = { ...hand(9001, mar, posting(1120, 50), posting(8500, -50)), document_number: "LY-FX:TESTACCT1:USD:" + mar, ...change } as Journal;
  const earlier = [{ record: "event", pool_key, ref: "CN-TESTFX1", ts: ts(at(january)), kind: "conversion_in", usd_cents: 100_000, eur_cents: 80_000, state: "committed", journal_id: null },
    { record: "checkpoint", pool_key, as_of: mar, ts: ts(mar + "T23:59:59Z"), kind: "revaluation", usd_cents: 100_000, eur_cents: 85_000, journal_id: 9001, fx_cents: 5000 }] as unknown as Books["earlier"];
  const deposit = { ...hand(8910, paid, posting(1120, 800), posting(1020, -800, 71)), operation_type: "TRANSACTION" };
  const env = tool("revaluation", { ...start("fifo", null, [deposit, journal]), earlier });
  const args = { ...shown("csv", [twinDeposit(at(paid), 800), twinConversion(at(january), "EUR", 800, 1000)], mar, TODAY, begin), mode: "opening", as_of: mar };
  const { payload } = await env.run({ ...args, dry_run: true });
  if (carried) return expect(payload).toMatchObject({ status: "would_store_opening", target_eur: carried, carrying_value_difference: 0 });
  expect(payload).toMatchObject({ status: "review" });
  expect(payload.plan_handle).toBeUndefined();
  expect(payload.review_reason).toMatchObject({ detail: expect.stringContaining("carrying_eur") });
  expect((await env.run({ ...args, carrying_eur: 800, dry_run: true })).payload).toMatchObject({ status: "would_store_opening", target_eur: 800 });
});

it("6: tax and fees booked on the recommended 8610 can both be checked", async () => {
  const check = async (cells: [fee: string, net: string, tax: string], ...lines: ReturnType<typeof posting>[]) => {
    const row = twinIncome(at(day), "Dividend", "EUR", 12);
    row.rows[0]![1] = "DD-TESTDIV001";
    row.rows[0]!.splice(10, 3, ...cells);
    const env = tool("revaluation", start("fifo", null, [{ ...hand(9001, day, ...lines), document_number: "LY:DD-TESTDIV001" }]));
    (await env.api.readonly.getAccounts()).find((account: { id: number }) => account.id === 8320)!.account_type_est = "Tulud";
    const { payload } = await env.run({ ...shown("csv", [row], mar, TODAY), mode: "opening", as_of: mar, expected_usd_holding: 0, not_booked_kind: "income", income_tax_account: 8610 });
    return payload.income_deduction_summary ?? payload;
  };
  expect(await check(["0", "10.00", "2.00"], posting(1120, 10), posting(8610, 2), posting(8320, -12))).toMatchObject({ checked: 1, matched_eur: 1 });
  expect(await check(["2.00", "10.00", "0"], posting(1120, 10), posting(8610, 2), posting(8320, -12))).toMatchObject({ checked: 1, matched_eur: 1 });
  // One account cannot tell tax from a fee.
  expect(await check(["1.00", "9.00", "2.00"], posting(1120, 9), posting(8610, 2), posting(8610, 1), posting(8320, -12))).toMatchObject({ checked: 1, matched_eur: 0, review: 1 });
});

it("7: a report shows no value for a trade that booking holds because the rate of its day is missing", async () => {
  const rows = [twinOrder(at(day), "Buy", "AMD", 1, 110), twinOrder(at("2026-03-14"), "Buy", "AMD", 1, 110)], books = { ...start("fifo", 50_000), fetch: ecb(day) };
  const args: Record<string, unknown> = { ...shown("csv", rows, mar, TODAY), broker_account: undefined, statement_exported_on: undefined };
  const parsed = await tool("parse", books).text({ ...args, include_rows: true });
  expect(parsed).toContain("no rate for this working day");
  // Saturday takes the rate of Friday, as in the books.
  expect(parsed).toMatch(/total_invested_eur"?: 88\b/);
  expect(parsed).not.toMatch(/eur_amount"?: 100\b/);
  const summary = await setupPoolTool<Record<string, unknown>>("lightyear_portfolio_summary", {}, { fetch: ecb(day) }).text({ file_path: args.file_path });
  expect(summary).toContain("no rate for this working day");
  expect(summary).not.toMatch(/: (?:100|188)\b/);
});
