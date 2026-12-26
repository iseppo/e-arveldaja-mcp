import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { files, forgetBooks, input, start, TODAY, tool } from "../__fixtures__/lightyear-books.js";
import { twinDeposit, twinOrder } from "../__fixtures__/lightyear-twin.js";
import { storedPeriods } from "../lightyear/cost-method-periods.js";
import type { Journal } from "../types/api.js";

vi.mock("../bounded-read.js", async () => ({ ...await vi.importActual<typeof import("../bounded-read.js")>("../bounded-read.js"), readFileCapped: vi.fn() }));
vi.mock("../file-validation.js", () => ({ resolveFileInput: vi.fn() }));
vi.mock("../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(TODAY + "T12:00:00Z"));
  vi.mocked(resolveFileInput).mockImplementation(async path => ({ path }));
  vi.mocked(readFileCapped).mockImplementation(async (path: unknown) => Buffer.from(files.get(String(path)) ?? ""));
});
afterEach(forgetBooks);

const march = "2026-03-31", april = "2026-04-30", january = "2026-01-01";
const posting = (accounts_id: number, net: number) => ({ accounts_id, amount: Math.abs(net), type: net > 0 ? "D" : "C" });
const entry = (id: number, effective_date: string, lines: Record<number, number>, title: string, operation_type = "ENTRY"): Journal => ({
  id, effective_date, title, registered: true, is_deleted: false, operation_type,
  document_number: operation_type === "ENTRY" ? "LY:OR-" + effective_date.replaceAll("-", "") + "100000" : "K-" + id,
  postings: Object.entries(lines).map(([id, net]) => posting(Number(id), net)),
} as unknown as Journal);
const sale = { 1550: -150, 8330: -20, 8335: 1, 1120: 169 }, title = "Lightyear Sell: 1.000000 SAP kasum/kahjum +20 EUR";
const order = (day: string) => twinOrder(day + "T10:00:00Z", "Sell", "SAP", 1, 170, 1);
const basis = { method: "fifo", as_of: march, complete_statement_confirmed: true, balances_and_fees_reconciled: true, reconciliation_id: "TEST",
  lots: [{ isin: "DE0007164600", acquired_on: "2025-12-01", quantity: "1", carrying_cents: 15000, reference: "OPEN" }] };

it.each(["report", "lots"])("b6 restore a documented 0.64.0 switch to FIFO before the start, using %s", async source => {
  const books = start("fifo", null, [
    entry(2, "2025-11-29", { 1120: 451, 1020: -451 }, "Deposit", "TRANSACTION"),
    entry(3, "2025-12-01", { 1550: 450, 8335: 1, 1120: -451 }, "Lightyear Buy: 3.000000 SAP [efs_fair_value]"),
    entry(4, "2025-12-10", sale, title + " (kaalutud keskmine)"),
    entry(5, "2025-12-31", { 8400: 5, 2970: -5 }, "Aruandeperioodi tulemuse kinnitamine (periood: 01.01.2025-31.12.2025)", "YEAR_CLOSING"),
    entry(6, "2026-03-10", sale, title),
  ]);
  const opening = tool("revaluation", books), first = order("2026-03-10"), next = order("2026-04-10");
  const rows = [twinDeposit("2025-11-29T10:00:00Z", 451), twinOrder("2025-12-01T10:00:00Z", "Buy", "SAP", 3, 150, 1), order("2025-12-10"), first];
  const statement = input({ source: "csv", from: "2025-11-01", through: march }, [], rows);
  const open = (as_of: string) => opening.book({ ...statement, mode: "opening", as_of, expected_usd_holding: 0 });
  expect((await open("2025-12-31")).dry.payload).toMatchObject({ review_reason: { code: "usd_pool_opening_day" } });
  const confirmed = await open(march);
  expect(confirmed.exec.payload, JSON.stringify(confirmed.dry.payload)).toMatchObject({ status: "opening_stored", carrying_value_difference: 0 });
  expect(storedPeriods().map(p => p.method)).toEqual(["weighted_average"]);

  const trades = tool("trades", { ...books, env: opening });
  const report = "/tmp/CapitalGainsStatement-gains,FIFO.csv";
  files.set(report, ["Date,Ticker,Name,ISIN,Country,Asset Class,Fees (EUR),Quantity,Cost Basis (EUR),Proceeds (EUR),Capital Gains (EUR)",
    ...["04", "03"].map(month => `10/${month}/2026 10:00:00,SAP,SAP,DE0007164600,Germany,equity,1,1,150.00,170.00,20.00`)].join("\n"));
  const reading = input({ source: source === "report" ? "csv" : "mcp", from: january, readFrom: january, through: april }, [], [first, next]);
  const args = (restore_from?: string) => {
    const change = restore_from && { from: "weighted_average", reason: "Reflecting actual order of disposals", comparatives_considered: true, restore_from };
    return { ...reading, reporting_method: "efs_fair_value", ...(source === "report" ? { capital_gains_file: report, capital_gains_method_change: change }
      : { cost_basis: { ...basis, method_change: change } }) };
  };
  expect((await trades.run(args())).payload.error).toMatch(/weighted average.*restore_from/i);
  expect((await trades.run(args("2025-01-01"))).payload.error).toContain("2025-12-10");
  expect((await trades.run(args("2026-01-02"))).payload.error).toContain("not the last day of a financial year");
  expect((await trades.run(args("2026-04-01"))).payload.error).toContain("on or before the confirmed start");
  expect(trades.created).toHaveLength(0);
  const { dry, exec } = await trades.book(args(january));
  expect(trades.created, JSON.stringify([dry.payload, exec.payload])).toHaveLength(1);
  expect(exec.payload.method_change).toMatchObject({ status: "recorded", restore_from: january, financial_year: { from: january } });
  expect(trades.created[0]!.postings).toHaveLength(4);
  expect(trades.created[0]!.postings).toEqual(expect.arrayContaining(Object.entries(sale).map(([id, amount]) => posting(Number(id), amount))));
  expect(storedPeriods()).toMatchObject([{ method: "weighted_average", from: null }, { method: "fifo", from: january }]);
});
