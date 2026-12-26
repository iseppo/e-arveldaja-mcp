import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { files, forgetBooks, input, journals, onAccount, settled, start, TODAY, tool, type Books, type Payload, type Source } from "../__fixtures__/lightyear-books.js";
import { movement, type Row } from "../__fixtures__/lightyear-moves.js";
import { poolOpening } from "../__fixtures__/lightyear-pool-harness.js";
import { twinConversion } from "../__fixtures__/lightyear-twin.js";

vi.mock("../bounded-read.js", async () => {
  const actual = await vi.importActual<typeof import("../bounded-read.js")>("../bounded-read.js");
  return { ...actual, readFileCapped: vi.fn() };
});
vi.mock("../file-validation.js", () => ({ resolveFileInput: vi.fn() }));
vi.mock("../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(`${TODAY}T12:00:00Z`));
  vi.mocked(resolveFileInput).mockImplementation(async (path: string) => ({ path }));
  vi.mocked(readFileCapped).mockImplementation(async (path: unknown) => Buffer.from(files.get(String(path)) ?? "", "utf8"));
});
afterEach(forgetBooks);

const at = "2026-03-10T09:00:00Z";
const conversion: Row = { ...movement({ id: 2, at, kind: "in", usd: 10000 }), eur: -7000, twin: twinConversion(at, "EUR", 70, 100) };
const day = "2026-03-13", monthEnd = "2026-03-31";
const rows = [
  movement({ id: 1, at: "2026-03-06T09:00:00Z", kind: "buy", usd: 10000, days: 40 }),
  conversion,
  movement({ id: 3, at: `${day}T09:00:00Z`, kind: "buy", usd: 10000 }),
];
const trade = { reporting_method: "efs_fair_value" };
const monthly_mixed = { month: "2026-03", complete_statement_confirmed: true, balances_and_fees_reconciled: true, reconciliation_id: "MARCH" };
const holding = async (books: Books, movements = rows) => (await settled(books.env!, movements)).held;
const reading = (source: Source, movements = rows, readTo = TODAY) =>
  input({ source, from: source === "csv" ? "2026-02-15" : "2026-03-01", through: monthEnd, readTo }, movements);

function showsResidual(payload: Payload) {
  expect(payload.error).toBeUndefined();
  const warnings = JSON.stringify(payload.warnings ?? []);
  expect(warnings, JSON.stringify(payload)).toContain("-10.00 EUR");
  expect(warnings).toMatch(/valuation of that day clears/i);
}

async function afterLatePurchase(source: Source): Promise<Books> {
  const before = start("fifo", 10000), first = tool("trades", before);
  // The earlier purchase settles after the first reading. The other purchase took half of EUR 90 + 70.
  vi.setSystemTime(new Date("2026-04-09T12:00:00Z"));
  const { exec } = await first.book({ ...reading(source, rows, "2026-04-09"), ...trade });
  vi.setSystemTime(new Date(`${TODAY}T12:00:00Z`));
  expect(first.created, JSON.stringify(exec.payload)).toHaveLength(1);
  expect(first.created[0]).toMatchObject({ effective_date: day, postings: expect.arrayContaining([{ accounts_id: 1120, type: "C", amount: 80 }]) });
  const original = { ...before, env: first };
  expect(await holding(original)).toEqual({ usd: 10000, eur: 8000 });
  const late = tool("trades", original), args = { ...reading(source), ...trade };
  const result = await late.book(args);
  expect(late.created, JSON.stringify(result.exec.payload)).toHaveLength(1);
  expect(late.created[0]).toMatchObject({ effective_date: "2026-03-06", postings: expect.arrayContaining([{ accounts_id: 1120, type: "C", amount: 90 }]) });
  const books = { ...before, env: late };
  expect(onAccount(books, 1120)).toBe(-17000);
  expect(onAccount(books, 8500)).toBe(1000);
  expect(await holding(books)).toEqual({ usd: 0, eur: -1000 });
  showsResidual(result.dry.payload);
  expect(result.dry.payload.warnings).toContainEqual(expect.stringContaining(day));
  showsResidual(result.exec.payload);
  const repeat = tool("trades", books), again = await repeat.book(args);
  expect(repeat.created).toHaveLength(0);
  showsResidual(again.dry.payload);
  expect(journals({ ...books, env: repeat }).map(entry => entry.postings)).toEqual(journals(books).map(entry => entry.postings));
  return books;
}

async function clearResidual(source: Source, books: Books, movements: Row[], as_of: string, usd = 0, target = 0) {
  const valuation = tool("revaluation", books), args = { ...reading(source, movements), mode: "revalue", as_of, expected_usd_holding: usd };
  const { dry, exec } = await valuation.book(args);
  showsResidual(dry.payload);
  expect(dry.payload).toMatchObject({ status: "would_create", usd_amount: usd, carrying_eur: target - 10, target_eur: target, fx_amount: 10 });
  expect(valuation.created, JSON.stringify(exec.payload)).toMatchObject([{ effective_date: as_of, postings: [
    { accounts_id: 1120, type: "D", amount: 10 }, { accounts_id: 8500, type: "C", amount: 10 },
  ] }]);
  const after = { ...books, env: valuation };
  expect(onAccount(after, 8500)).toBe(0);
  expect(await holding(after, movements)).toEqual({ usd: usd * 100, eur: target * 100 });
  const again = tool("revaluation", after), { payload } = await again.run({ ...args, dry_run: true });
  expect(payload.status).toBe("already_booked");
  expect(JSON.stringify(payload)).not.toContain("-10.00 EUR");
  expect(again.created).toHaveLength(0);
}

describe.each(["csv", "mcp"] as const)("EUR left when the last USD leaves (%s)", source => {
  it("uses a debit when the confirmed average carrying value is negative", async () => {
    const books = { ...start("fifo", 500), opening: poolOpening(500, -600, "1.25", "2026-02-28") };
    const buy = movement({ id: 1, at, kind: "buy", usd: 250 });
    const trades = tool("trades", books), args = { ...reading(source, [buy]), ...trade };
    const bought = await trades.book(args);
    expect(trades.created, JSON.stringify(bought.exec.payload)).toMatchObject([{ postings: expect.arrayContaining([
      { accounts_id: 1120, type: "D", amount: 3 }, { accounts_id: 1550, type: "D", amount: 2 },
      { accounts_id: 8500, type: "C", amount: 5 },
    ]) }]);
    const after = { ...books, env: trades };
    expect(await holding(after, [buy])).toEqual({ usd: 250, eur: -300 });
    const again = tool("trades", after);
    await again.book(args);
    expect(again.created).toHaveLength(0);
  });

  it("keeps the residual separate when the owner confirms a new start after more income", async () => {
    const books = await afterLatePurchase(source), income = tool("distributions", books);
    const more = [...rows, movement({ id: 4, at: "2026-03-16T09:00:00Z", kind: "income", usd: 500, interest: true })];
    await income.book(reading(source, more));
    const opening = tool("revaluation", { ...books, env: income });
    const stored = await opening.book({ ...reading(source, more), mode: "opening", as_of: "2026-03-16", expected_usd_holding: 5 });
    expect(stored.exec.payload).toMatchObject({ status: "opening_stored", target_eur: -6 });
    showsResidual(stored.exec.payload);
    const trades = tool("trades", { ...books, env: opening });
    const all = [...more, movement({ id: 5, at: "2026-03-17T09:00:00Z", kind: "buy", usd: 500 })];
    await trades.book({ ...reading(source, all), ...trade });
    expect(trades.created).toMatchObject([{ postings: expect.arrayContaining([{ accounts_id: 1120, type: "C", amount: 4 }]) }]);
    await clearResidual(source, { ...books, env: trades }, all, monthEnd);
  });
  it.each([day, monthEnd])("keeps both purchases and clears the difference by valuation on %s", async as_of => {
    const books = await afterLatePurchase(source);
    await clearResidual(source, books, rows, as_of);
  });
  it("names the difference in the statement, income and monthly previews", async () => {
    const books = await afterLatePurchase(source);
    for (const name of ["parse", "distributions"] as const) {
      showsResidual((await tool(name, books).run({ ...reading(source), dry_run: true })).payload);
    }
    const month = input({ source, from: "2026-03-01", through: monthEnd, month: monthly_mixed.month }, rows);
    showsResidual((await tool("trades", books).run({ ...month, ...trade, monthly_mixed, dry_run: true })).payload);
  });
  it.each([[5, 4], [2.50, 2]] as const)("keeps the full difference through USD 5 income and a USD %s purchase", async (usd, eur) => {
    const books = await afterLatePurchase(source);
    const income = tool("distributions", books), more = [...rows, movement({ id: 4, at: "2026-03-16T09:00:00Z", kind: "income", usd: 500, interest: true })];
    const paid = await income.book(reading(source, more));
    showsResidual(paid.dry.payload);
    expect(income.created, JSON.stringify(paid.exec.payload)).toHaveLength(1);
    const funded = { ...books, env: income };
    expect(await holding(funded, more)).toEqual({ usd: 500, eur: -600 });
    const trades = tool("trades", funded), all = [...more, movement({ id: 5, at: "2026-03-17T09:00:00Z", kind: "buy", usd: usd * 100 })];
    const bought = await trades.book({ ...reading(source, all), ...trade });
    showsResidual(bought.dry.payload);
    expect(trades.created, JSON.stringify(bought.exec.payload)).toMatchObject([{ postings: expect.arrayContaining([
      { accounts_id: 1120, type: "C", amount: eur }, { accounts_id: 1550, type: "D", amount: eur },
    ]) }]);
    const spent = { ...books, env: trades };
    expect(await holding(spent, all)).toEqual({ usd: 500 - usd * 100, eur: -600 - eur * 100 });
    expect(onAccount(spent, 8500)).toBe(1000);
    await clearResidual(source, spent, all, monthEnd, 5 - usd, 4 - eur);
  });
});
