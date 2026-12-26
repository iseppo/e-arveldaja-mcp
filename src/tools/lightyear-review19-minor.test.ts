import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { book, conserved, files, forgetBooks, input, journals, same, start, TODAY, tool } from "../__fixtures__/lightyear-books.js";
import { movement } from "../__fixtures__/lightyear-moves.js";
import { ecbResponse, rateFetch, setupPoolTool } from "../__fixtures__/lightyear-pool-harness.js";
import { apr, at, hand, history, mar, posting, reading } from "../__fixtures__/lightyear-property-history.js";
import { twinConversion, twinDeposit, twinIncome, twinOrder } from "../__fixtures__/lightyear-twin.js";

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

it.each([true, false])("Z4 a/b: each sale has one exact gains row, converted %s", async converted => {
  const env = tool("trades", start("fifo", 0));
  const rows = [twinOrder("2026-03-10T14:00:00Z", "Sell", "AMD", 1, 125), twinOrder("2026-03-10T15:00:00Z", "Sell", "AMD", 1, converted ? 150 : 130)];
  if (converted) rows.push(twinConversion("2026-03-10T14:00:02Z", "USD", 125, 99.60, .5), twinConversion("2026-03-10T15:00:02Z", "USD", 150, 119.52, .6));
  const capital_gains_file = "/tmp/CapitalGainsStatement-gains,FIFO.csv";
  const sales: [number, number][] = converted ? [[91, 100], [99, 120]] : [[80, 100], [85, 104]];
  files.set(capital_gains_file, ["Date,Ticker,Name,ISIN,Country,Fees (EUR),Quantity,Cost Basis (EUR),Proceeds (EUR),Capital Gains (EUR)",
    ...sales.map(([cost, price], i) => `10/03/2026 ${14 + i}:00:00,AMD,AMD,US0079031078,US,0,1,${cost},${price},${price - cost}`).reverse()].join("\n"));
  const args = { ...reading(rows, mar, "csv"), reporting_method: "efs_fair_value", capital_gains_file };
  const { dry } = await env.book(args);
  expect(env.created, JSON.stringify(dry.payload)).toHaveLength(converted ? 4 : 2);
  for (const [cost, price] of sales) expect(env.created.map(j => j.postings)).toContainEqual(expect.arrayContaining([
    posting(1120, price), posting(1550, -cost), posting(8330, cost - price),
  ]));
  if (converted) for (const fee of [.4, .48]) expect(env.created.map(j => j.postings)).toContainEqual(expect.arrayContaining([posting(8335, fee)]));
  expect((await env.run(args)).payload.new_entries).toBe(0);
});

it("Z4: two exact gains rows also identify sales with a GBP exchange spread", async () => {
  const env = tool("trades", start("fifo", 0));
  const rows = [twinOrder("2026-03-10T14:00:00Z", "Sell", "AMD", 1, 1100), twinOrder("2026-03-10T15:00:00Z", "Sell", "AMD", 1, 1320),
    twinConversion("2026-03-10T14:00:02Z", "USD", 1100, 1000), twinConversion("2026-03-10T15:00:02Z", "USD", 1320, 1200)];
  for (const row of rows.flatMap(t => t.rows)) {
    if (row[2] === "USD") row[2] = "GBP";
    if (row[6] === "USD") row[6] = "GBP";
  }
  const capital_gains_file = "/tmp/CapitalGainsStatement-gains,FIFO.csv";
  files.set(capital_gains_file, ["Date,Ticker,Name,ISIN,Country,Fees (EUR),Quantity,Cost Basis (EUR),Proceeds (EUR),Capital Gains (EUR)",
    "10/03/2026 15:00:00,AMD,AMD,US0079031078,US,0,1,990,1206,216",
    "10/03/2026 14:00:00,AMD,AMD,US0079031078,US,0,1,910,1005,95"].join("\n"));
  const { dry } = await env.book({ ...reading(rows, mar, "csv"), reporting_method: "efs_fair_value", capital_gains_file });
  expect(env.created, JSON.stringify(dry.payload)).toHaveLength(2);
  expect(env.created[0]?.postings).toEqual(expect.arrayContaining([posting(1120, 1000), posting(1550, -910), posting(8330, -90)]));
  expect(env.created[1]?.postings).toEqual(expect.arrayContaining([posting(1120, 1200), posting(1550, -990), posting(8330, -210)]));
});

it("Z4 a: GBP interest does not prevent confirming lots from history", async () => {
  const payout = twinIncome(at("2026-03-10"), "Interest", "EUR", 8.5);
  payout.item = JSON.parse(JSON.stringify(payout.item).replaceAll('"EUR"', '"GBP"'));
  payout.rows[0]![6] = "GBP";
  const rows = [twinDeposit(at("2026-03-01"), 500), twinOrder(at("2026-03-04"), "Buy", "SAP", 2, 100), payout];
  const books = start("fifo", 0, [{ ...hand(8910, "2026-03-01", posting(1120, 500), posting(1020, -500, 71)), operation_type: "TRANSACTION" }]);
  function next(name: "distributions" | "trades") {
    const env = tool(name, books);
    env.fetch.mockImplementation(async (url, init) => ecbResponse((await (await rateFetch("0.85")(url, init)).text()).replaceAll("USD", "GBP")));
    books.env = env;
    return env;
  }
  const income = next("distributions");
  await income.book({ ...reading(rows, mar, "csv"), interest_account: 8400 });
  expect(income.created[0]?.postings).toContainEqual(posting(8400, -10));
  const purchases = next("trades");
  await purchases.book({ ...reading(rows, mar, "csv"), reporting_method: "efs_fair_value" });
  expect(purchases.created[0]?.postings).toContainEqual(posting(1550, 200));
  rows.push(twinOrder(at("2026-04-04"), "Sell", "SAP", 1, 120));
  const source = input({ source: "mcp", from: "2026-04-01", through: apr, readFrom: "2020-01-01" }, [], rows);
  const args = (opening_from_history: object) => ({ ...source, reporting_method: "efs_fair_value", cost_basis: {
    method: "fifo", as_of: mar, complete_statement_confirmed: true, reconciliation_id: "MAR", opening_from_history,
  } });
  const sale = next("trades"), asked = (await sale.run(args({}))).payload;
  expect(asked, JSON.stringify(asked)).toMatchObject({ status: "opening_confirmation_required", total_carrying_eur: 200 });
  await sale.book(args({ confirmed_opening: asked.opening_confirmation }));
  expect(sale.created[0]?.postings).toEqual(expect.arrayContaining([posting(1120, 120), posting(1550, -100), posting(8330, -20)]));
});

it.each(["CN-2026030001", "OR-2026030001", "OR-2026-0001"])("Z4 a: supplier %s allows monthly booking and micro cost", async document_number => {
  start("fifo", 0);
  const entry = { ...hand(8901, "2026-03-16", posting(1510, 12), posting(5000, 50), posting(2110, -62)), document_number, title: "Supplier order" };
  const env = setupPoolTool("save_lightyear_booking_frequency", { broker_account: 1120, lightyear_account: "TESTACCT1" }, { journals: [entry] });
  (await env.api.readonly.getAccounts()).push({ id: 2110, account_type_est: "Kohustised" }, { id: 5000, account_type_est: "Kulud" }, { id: 1510, account_type_est: "Varad" });
  expect((await env.run({ frequency: "monthly", effective_from: "2026-03-01" })).payload).toMatchObject({ saved: true });
  const h = history(1, 0, 0, [entry]);
  const res = await h.call({ ...reading([twinOrder(at("2026-03-10"), "Buy", "SAP", 1, 100)], mar), reporting_method: "efs_micro_abridged_cost" });
  expect(res.created).toHaveLength(1);
  expect(res.dry.warnings ?? []).not.toContainEqual(expect.stringContaining("Earlier Lightyear orders"));
});

it.each(["digest", "date"])("Z4 b: both ledger checks detect a wrong monthly %s", async change => {
  const rows = [movement({ id: 1, at: at("2026-03-10"), kind: "buy", usd: 10000, fee: 100 })];
  const load = () => book(rows, { source: "mcp", from: "2026-03-01", through: mar, month: "2026-03", monthly: true }, ["trades"], start("fifo", 10000));
  const a = await load(), b = await load(), entry = journals(b)[0]!;
  const check = () => conserved(b, rows, { usd: 10000, eur: 9000 });
  expect(check()).toEqual([]);
  expect(same(a, b)).toBe(true);
  if (change === "digest") entry.document_number = entry.document_number!.replace(/#.{12}/, "#000000000000");
  else entry.effective_date = apr;
  expect(check()).toContain("2 monthly " + change);
  expect(same(a, b)).toBe(false);
});
