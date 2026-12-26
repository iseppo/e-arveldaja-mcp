import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { files, forgetBooks, input, start, tool } from "../__fixtures__/lightyear-books.js";
import { createHash } from "node:crypto";
import { setupPoolTool } from "../__fixtures__/lightyear-pool-harness.js";
import { movementStore } from "../lightyear/movement-list.js";
import { seeds } from "../__fixtures__/lightyear-seeds.js";
import { at, basis, generate, hand, monthly, posting } from "../__fixtures__/lightyear-property-history.js";
import { twinConversion, twinDeposit, twinIncome, twinOrder } from "../__fixtures__/lightyear-twin.js";

vi.mock("../bounded-read.js", async () => ({ ...await vi.importActual<typeof import("../bounded-read.js")>("../bounded-read.js"), readFileCapped: vi.fn() }));
vi.mock("../file-validation.js", () => ({ resolveFileInput: vi.fn() }));
vi.mock("../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-10-31T12:00:00Z"));
  vi.mocked(resolveFileInput).mockImplementation(async path => ({ path }));
  vi.mocked(readFileCapped).mockImplementation(async path => Buffer.from(files.get(String(path)) ?? ""));
});
afterEach(forgetBooks);

const trades = { reporting_method: "efs_fair_value" };
const bank = (day: string, value = 500) => ({ ...hand(8899, day, posting(1120, value), posting(1020, -value, 71)), operation_type: "TRANSACTION" });
const buy = (day: string, eur: number, settled = day) => twinOrder(at(day), "Buy", "SAP", 1, eur, 0, at(settled));
const windowOf = (from: string, through: string) => ({ source: "mcp" as const, from, through, readFrom: "2020-01-01" });

it("c major: an April settlement does not authorise the intervening March purchase", async () => {
  const b = start("fifo", null, [bank("2026-03-01")]);
  const rows = [twinDeposit(at("2026-03-01"), 500), buy("2026-03-27", 100, "2026-04-01"), buy("2026-03-30", 110, "2026-03-31"), buy("2026-04-07", 120)];
  const args = input(windowOf("2026-04-01", "2026-04-30"), [], rows);
  expect((await tool("parse", b).run(args)).payload.trades).toMatchObject({ count: 2, by_ticker: { SAP: { total_invested_eur: 220 } } });
  b.env = tool("revaluation", b);
  expect((await b.env.book({ ...args, mode: "opening", as_of: basis.as_of, expected_usd_holding: 0 })).exec.payload.status).toBe("opening_stored");
  b.env = tool("trades", b);
  const { dry, exec } = await b.env.book({ ...args, ...trades, cost_basis: basis });
  expect(b.env.created.map(j => [j.effective_date, j.postings])).toEqual([["2026-03-27", [posting(1550, 100), posting(1120, -100)]], ["2026-04-07", [posting(1550, 120), posting(1120, -120)]]]);
  for (const result of [dry, exec]) {
    expect(result.payload.new_entries).toBe(2);
    expect(JSON.stringify(result.payload.warnings)).toMatch(/20260330/);
  }
  b.env = tool("trades", b);
  await b.env.book({ ...input(windowOf("2026-03-01", "2026-03-31"), [], rows), ...trades });
  expect(b.env.created.map(j => j.postings)).toEqual([[posting(1550, 110), posting(1120, -110)]]);
});

it("c major: a December fill settled in January cannot bring December interest into January", async () => {
  const b = start("fifo", null, [bank("2025-11-28")]);
  const rows = [twinDeposit(at("2025-11-28"), 500), twinConversion(at("2025-11-29"), "EUR", 80.28, 100, .28),
    buy("2025-12-30", 100, "2026-01-02"), twinIncome(at("2025-12-31"), "Interest", "USD", 1), twinIncome(at("2026-01-04"), "Interest", "EUR", 2)];
  const nov = input(windowOf("2025-11-01", "2025-11-30"), [], rows);
  const as_of = "2025-10-31";
  b.env = tool("revaluation", b);
  expect((await b.env.book({ ...nov, mode: "opening", as_of, expected_usd_holding: 0 })).exec.payload.status).toBe("opening_stored");
  b.env = tool("trades", b);
  await b.env.book({ ...nov, ...trades, cost_basis: { ...basis, as_of } });
  expect(b.env.created).toHaveLength(1);
  b.env = tool("distributions", b);
  const { dry, exec } = await b.env.book({ ...input(windowOf("2026-01-01", "2026-01-31"), [], rows), interest_account: 8400 });
  expect(b.env.created.map(j => [j.effective_date, j.postings])).toEqual([["2026-01-04", [posting(1120, 2), posting(8400, -2)]]]);
  for (const result of [dry, exec]) expect(JSON.stringify(result.payload.warnings)).toMatch(/20251231/);
  b.env = tool("distributions", b);
  await b.env.book({ ...input(windowOf("2025-12-01", "2025-12-31"), [], rows), interest_account: 8400 });
  expect(b.env.created.map(j => j.postings)).toEqual([[posting(1120, .8), posting(8400, -.8)]]);
});

it("a window leaves an earlier fill that settles after it to the window of its settlement", async () => {
  const b = start("fifo", null, [bank("2026-03-01")]);
  const rows = [twinDeposit(at("2026-03-01"), 500), buy("2026-03-31", 101, "2026-04-02"),
    twinIncome(at("2026-03-31"), "Interest", "EUR", 3, 0, at("2026-04-02")), buy("2026-04-01", 104, "2026-04-07")];
  const args = (day: string) => input(windowOf(day, day), [], rows);
  b.env = tool("revaluation", b);
  expect((await b.env.book({ ...args("2026-04-01"), mode: "opening", as_of: basis.as_of, expected_usd_holding: 0 })).exec.payload.status).toBe("opening_stored");
  const booked: unknown[] = [];
  for (const day of ["2026-04-01", "2026-04-01", "2026-04-02", "2026-03-31"]) {
    b.env = tool("distributions", b);
    await b.env.book({ ...args(day), interest_account: 8400 });
    const income = b.env.created.map(j => j.effective_date);
    b.env = tool("trades", b);
    await b.env.book({ ...args(day), ...trades, cost_basis: basis });
    booked.push([day, income, b.env.created.map(j => j.effective_date)]);
  }
  expect(booked).toEqual([["2026-04-01", [], ["2026-04-01"]], ["2026-04-01", [], []], ["2026-04-02", ["2026-03-31"], ["2026-03-31"]], ["2026-03-31", [], []]]);
});

it("b rare: a pending conversion in an older list cannot prove a complete reading", async () => {
  const b = start("fifo", null, [bank("2026-02-01", 170)]);
  const rows = [twinDeposit(at("2026-02-01"), 170), twinConversion(at("2026-02-02"), "EUR", 90, 100),
    twinConversion(at("2026-03-10"), "EUR", 80, 100), twinOrder(at("2026-04-14"), "Buy", "AMD", 1, 100)];
  const csv = (from: string, through: string, readTo: string) => input({ source: "csv", from, through, readTo }, [], rows);
  b.env = tool("revaluation", b);
  await b.env.book({ ...csv("2026-02-01", basis.as_of, "2026-03-08"), mode: "opening", as_of: basis.as_of, expected_usd_holding: 100, carrying_eur: 90 });
  const t = tool("trades", b);
  await t.book({ ...csv("2026-02-15", "2026-03-12", "2026-03-12"), ...trades });
  const backup = structuredClone(movementStore.read()!);
  await t.book({ ...csv("2026-02-15", "2026-03-31", "2026-04-08"), ...trades });
  movementStore.replace(backup);
  const read = (from: string) => ({ ...csv(from, "2026-04-30", "2026-05-08"), ...trades });
  expect((await t.run(read("2026-03-18"))).payload.category).toBe("lightyear_reading_start");
  expect(t.created).toHaveLength(0);
  await t.book(read("2026-02-15"));
  expect(t.created).toHaveLength(1);
  expect(t.created[0]!.postings).toEqual(expect.arrayContaining([posting(1550, 80), posting(8500, 5), posting(1120, -85)]));
});

// A short reading with the whole history already on disk. Neither the parser nor the planner supplies the expected set.
it(`Z1: both booking tools write exactly the requested movements in ${seeds.length} windows`, async () => {
  for (const seed of seeds) {
    const { pick, source } = generate(seed), grouped = !!(seed & 2), month = pick(4, 6);
    const date = (d: number) => new Date(Date.UTC(2026, month - 1, d)).toISOString().slice(0, 10);
    const first = grouped ? 1 : pick(1, 12), from = date(first), last = first + pick(5, 12);
    const end = grouped ? new Date(Date.UTC(2026, month, 0)).toISOString().slice(0, 10) : date(last);
    const period = from.slice(0, 7), deposit = "2026-03-01", b = start("fifo", null, [bank(deposit)]);
    const events = [-5, -3, -2, 0, 1, 4, pick(5, 27), 32].flatMap((offset, i) => [false, true].map(income => {
      const day = date(first + offset), settled = date(first + offset + (i === 0 ? 6 : i === 1 ? 1 : pick(0, 8)));
      const amount = i * 5 + pick(1, 5);
      const twin = income ? twinIncome(at(day), "Interest", "EUR", amount, 0, at(settled)) : buy(day, amount, settled);
      return { day, amount, income, twin, selected: day <= end && (day >= from || source === "mcp" && !grouped && settled >= from) };
    }));
    const rows = [twinDeposit(at(deposit), 500), ...events.map(e => e.twin)];
    b.env = tool("revaluation", b);
    const full = input({ ...windowOf(deposit, "2026-10-24"), source, from: "2026-02-01" }, [], rows);
    const opened = await b.env.book({ ...full, mode: "opening", as_of: basis.as_of, expected_usd_holding: 0 });
    expect(opened.exec.payload.status).toBe("opening_stored");
    const args = input({ source, from, through: end, readFrom: "2020-01-01", ...(grouped ? { month: period } : {}) }, [], rows);
    let cash = 500, invested = 0;
    for (const income of [true, false]) {
      const name = income ? "distributions" : "trades", summary = grouped && !income;
      const request = income ? { ...args, interest_account: 8400 } : { ...args, ...trades, cost_basis: basis, ...(grouped ? { monthly_mixed: monthly(period, []).monthly_mixed } : {}) };
      b.env = tool(name, b);
      const { dry, exec } = await b.env.book(request);
      const why = JSON.stringify({ seed, dry: dry.payload, exec: exec.payload });
      const wanted = events.filter(e => e.selected && e.income === income);
      const sum = wanted.reduce((s, e) => s + e.amount, 0);
      cash += income ? sum : -sum;
      if (!income) invested += sum;
      const expected = summary ? [[end, sum]] : wanted.map(e => [e.day, e.amount]);
      const actual = b.env.created.map(j => [j.effective_date, j.postings!.find(p => p.accounts_id === 1120)!.amount]);
      expect(actual.sort(), why).toEqual(expected.sort());
      if (summary) {
        const members = wanted.map(e => createHash("sha256").update("OR-" + e.day.replaceAll("-", "") + "T090000-BUY-EUR-SAP-1").digest("hex").slice(0, 12));
        for (const hash of members) expect(b.env.created[0]!.document_number).toContain(hash);
      }
      const net = (id: number) => [...b.env!.ledger.values()].flatMap(j => j.postings ?? []).reduce((s, p) => s + (p.accounts_id === id ? p.amount! * (p.type === "D" ? 1 : -1) : 0), 0);
      expect([net(1120), net(1550)], why).toEqual([cash, invested]);
      b.env = tool(name, b);
      await b.env.book(request);
      expect(b.env.created, why).toEqual([]);
    }
  }
}, 120_000);

for (const upgrade of [false, true]) it.each(["csv", "mcp"] as const)("b: first monthly start %s, upgrade " + upgrade, async source => {
  const deposit = upgrade ? "2026-02-20" : "2026-03-04", amount = upgrade ? 120 : 100;
  const old = { ...hand(8880, "2026-03-12", posting(1120, 12), posting(8400, -12)), document_number: "LY:IN-9SLK3PQ7RT" };
  const b = start("fifo", null, [bank(deposit), ...upgrade ? [old] : []]);
  const frequency = async (frequency: string, effective_from: string) => {
    const env = setupPoolTool<{ saved: boolean }>("save_lightyear_booking_frequency", { broker_account: 1120, lightyear_account: "TESTACCT1" }, { journals: [...b.journals!], store: b.env?.store });
    expect((await env.run({ frequency, effective_from })).payload.saved).toBe(true);
  };
  await frequency("monthly", upgrade ? "2026-01-01" : "2026-03-01");
  const interest = twinIncome(at("2026-03-12"), "Interest", "EUR", 12);
  interest.rows[0]![1] = "IN-9SLK3PQ7RT";
  const rows = [twinDeposit(at(deposit), 500), ...upgrade ? [interest] : [], buy("2026-03-20", amount)];
  const args = input({ ...windowOf("2026-02-01", "2026-03-31"), source, month: "2026-03" }, [], rows);
  const as_of = upgrade ? "2026-03-12" : "2026-02-28", monthly_mixed = monthly("2026-03", []).monthly_mixed;
  const request = { ...args, ...trades, monthly_mixed };
  expect((await tool("trades", b).run(request)).payload.error).toContain("as_of " + as_of);
  b.env = tool("revaluation", b);
  expect((await b.env.book({ ...args, mode: "opening", as_of, expected_usd_holding: 0 })).exec.payload.status).toBe("opening_stored");
  b.env = tool("trades", b);
  if (upgrade) {
    expect((await b.env.run(request)).payload.error).toMatch(/save_lightyear_booking_frequency.*per_trade.*2026-03-01.*monthly.*2026-04-01/);
    await frequency("per_trade", "2026-03-01");
    await frequency("monthly", "2026-04-01");
  }
  const done = await b.env.book(upgrade ? { ...args, ...trades } : request);
  expect(b.env.created, JSON.stringify(done.dry.payload)).toHaveLength(1);
  expect(b.env.created[0]!.postings).toEqual(expect.arrayContaining([posting(1550, amount), posting(1120, -amount)]));
});

it("Z1: an April sale waits for an intervening March purchase without booking it", async () => {
  const b = start("fifo", 0);
  const rows = [buy("2026-03-27", 100, "2026-04-01"), buy("2026-03-30", 110),
    twinOrder(at("2026-04-07"), "Sell", "SAP", 2, 120)];
  const data = (month: string, last: string) => ({ ...input(windowOf(month + "-01", month + "-" + last), [], rows), ...trades });
  const april = data("2026-04", "30");
  b.env = tool("trades", b);
  const held = await b.env.book({ ...april, cost_basis: basis });
  expect(b.env.created.map(j => j.postings)).toEqual([[posting(1550, 100), posting(1120, -100)]]);
  expect(JSON.stringify(held.dry.payload)).toMatch(/20260330.*Book it first/);
  b.env = tool("trades", b);
  await b.env.book(data("2026-03", "31"));
  expect(b.env.created.map(j => j.postings)).toEqual([[posting(1550, 110), posting(1120, -110)]]);
  b.env = tool("trades", b);
  const done = await b.env.book(april);
  expect(b.env.created.map(j => j.postings), JSON.stringify(done.dry.payload)).toEqual([
    expect.arrayContaining([posting(1120, 240), posting(1550, -210), posting(8330, -30)]),
  ]);
});

it("Z4 a: save the overlapping CSV before a gains report changes method on 1 January", async () => {
  const sale = (day: string, amount: number) => twinOrder(day + "T14:00:00Z", "Sell", "AMD", 1, amount);
  const gains = (date: string, cost: number, proceeds: number) => {
    const capital_gains_file = "/tmp/gains.csv";
    files.set(capital_gains_file, "Date,Ticker,Name,ISIN,Country,Fees (EUR),Quantity,Cost Basis (EUR),Proceeds (EUR),Capital Gains (EUR)\n" +
      `${date} 14:00:00,AMD,AMD,US0079031078,US,0,1,${cost},${proceeds},${proceeds - cost}`);
    return { ...trades, capital_gains_file };
  };
  const b = start("fifo", null), rows = [sale("2025-12-10", 125), sale("2026-01-21", 150)];
  const csv = (from: string, through = "2026-01-31") => input({ from, through, source: "csv" }, [], rows);
  const december = csv("2025-11-16", "2025-12-31");
  b.env = tool("revaluation", b);
  await b.env.book({ ...december, mode: "opening", as_of: "2025-11-30", expected_usd_holding: 0, carrying_eur: 0 });
  b.env = tool("trades", b);
  await b.env.book({ ...december, ...gains("10/12/2025", 91, 100), capital_gains_method: "fifo" });
  expect(b.env.created.map(j => j.postings)).toEqual([expect.arrayContaining([posting(1120, 100), posting(1550, -91), posting(8330, -9)])]);
  const january = { ...csv("2026-01-01"), ...gains("21/01/2026", 99, 120), capital_gains_method: "weighted_average",
    capital_gains_method_change: { from: "fifo", reason: "Better reflects annual performance", comparatives_considered: true } };
  expect((await tool("trades", b).run(january)).payload.category).toBe("lightyear_reading_start");
  b.env = tool("distributions", b);
  await b.env.book(csv("2025-12-18"));
  expect(b.env.created).toHaveLength(0);
  b.env = tool("trades", b);
  const done = await b.env.book(january);
  expect(b.env.created.map(j => j.postings), JSON.stringify(done.dry.payload)).toEqual([
    expect.arrayContaining([posting(1120, 120), posting(1550, -99), posting(8330, -21)]),
  ]);
});
