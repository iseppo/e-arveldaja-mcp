import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { files, forgetBooks, input, start, TODAY, tool } from "../__fixtures__/lightyear-books.js";
import { apr, at, basis, hand, history, mar, monthly, order, posting, purchaseKey, reading } from "../__fixtures__/lightyear-property-history.js";
import { twinDeposit, twinOrder } from "../__fixtures__/lightyear-twin.js";
import { factsOf } from "../lightyear/account-facts.js";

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

const day = "2026-03-10", key = purchaseKey(day);
const lots = (method: string, cost: number) => ({ ...basis, method, as_of: mar, reconciliation_id: "MARCH",
  lots: [{ isin: "US0079031078", acquired_on: day, quantity: "1", carrying_cents: cost * 100, reference: "P" }] });

it.each(["fifo", "weighted_average", "monthly", "reconcile"])("a2: a later adjustment requires reconciled purchase costs (%s)", async mode => {
  const h = history(1, 10000, 9000, [{ ...hand(8960, day, posting(1550, 90), posting(1120, -90)), title: "Lightyear AMD 10.03" }]);
  const method = mode === "weighted_average" ? mode : "fifo";
  const rows = [order(day, "AMD", 100)];
  const saved = await h.call({ ...reading(rows, mar, "csv"), cost_basis: { ...basis, method } }, "trades", { 8960: [key] });
  expect(saved.result.cost_basis?.closing_lots, saved.text).toMatchObject([{ carrying_cents: 9000 }]);
  h.ledger().set(8961, { ...hand(8961, day, posting(8500, 10), posting(1550, -10)), title: "Lightyear AMD 10.03 ECB parandus" });
  rows.push(order("2026-04-15", "AMD", 120, "Sell"));
  const args = mode === "monthly" ? { ...input({ month: "2026-04", from: "2026-04-01", through: apr, source: "mcp" }, [], rows),
    monthly_mixed: { month: "2026-04", reconciliation_id: "APR", complete_statement_confirmed: true, balances_and_fees_reconciled: true } } : reading(rows);
  const held = await h.call(args);
  expect(held.created, held.text).toEqual([]);
  expect(held.dry.needs_decision?.find(q => q.journal_id === 8961)?.rows, held.text).toContainEqual(expect.objectContaining({ reference: expect.stringContaining(key) }));
  if (mode !== "reconcile") {
    const assigned = await h.call(args, "trades", { 8961: [key] });
    expect(assigned.created, assigned.text).toEqual([]);
    expect(assigned.text).toMatch(/confirm.*lots/i);
  }
  const sold = await h.call({ ...args, cost_basis: { ...lots(method, 80), reconciliation_id: mode === "monthly" ? "APR" : "MARCH" } });
  expect(sold.created, sold.text).toHaveLength(1);
  expect(sold.created[0]!.postings).toEqual(expect.arrayContaining([posting(1120, 96), posting(1550, -80), posting(8330, -16)]));
  await h.check(3, 0, 12000, 9600, []);
});

it("V2: a separate adjustment can name a purchase claimed by a tool journal", async () => {
  const h = history(1, 10000, 9000), rows = [order(day, "AMD", 100)];
  const saved = await h.call({ ...reading(rows, mar, "csv"), cost_basis: basis });
  expect(saved.created, saved.text).toHaveLength(1);
  expect(saved.created[0]!.postings).toEqual(expect.arrayContaining([posting(1120, -90), posting(1550, 80), posting(8500, 10)]));
  h.ledger().set(8961, { ...hand(8961, mar, posting(1550, 10), posting(8500, -10)), title: "Lightyear AMD 10.03" });
  rows.push(order("2026-04-15", "AMD", 120, "Sell"));
  const held = await h.call(reading(rows));
  expect(held.created, held.text).toEqual([]);
  expect(held.dry.needs_decision?.find(q => q.journal_id === 8961)?.rows, held.text).toContainEqual(expect.objectContaining({ reference: expect.stringContaining(key) }));
  const assigned = await h.call(reading(rows), "trades", { 8961: [key] });
  expect(assigned.created, assigned.text).toEqual([]);
  expect(assigned.text).toMatch(/confirm.*lots/i);
  const sold = await h.call({ ...reading(rows), cost_basis: lots("fifo", 90) });
  expect(sold.created, sold.text).toHaveLength(1);
  expect(sold.created[0]!.postings).toEqual(expect.arrayContaining([posting(1120, 96), posting(1550, -90), posting(8330, -6)]));
  const replay = await h.call(reading(rows));
  expect(replay.created, replay.text).toEqual([]);
  await h.check(3, 0, 12000, 9600, []);
});

it("V2: a correction to one purchase in a tool-made monthly entry stays on that purchase", async () => {
  const h = history(1, 20000, 18000);
  const rows = [order(day, "AMD", 100), order("2026-03-19", "AMD", 100)];
  const bought = await h.call({ ...monthly("2026-03", rows), cost_basis: basis });
  expect(bought.created, bought.text).toHaveLength(1);
  h.ledger().set(8961, { ...hand(8961, mar, posting(1550, 10), posting(8500, -10)), title: "Lightyear AMD 10.03" });
  rows.push(order("2026-04-15", "AMD", 120, "Sell"));
  const args = monthly("2026-04", rows);
  expect((await h.call(args)).created).toHaveLength(0);
  const assigned = await h.call(args, "trades", { 8961: [key] });
  expect(assigned.created, assigned.text).toEqual([]);
  expect(assigned.text).toMatch(/confirm.*lots/i);
  const cost_basis = { ...lots("fifo", 90), reconciliation_id: args.monthly_mixed.reconciliation_id };
  cost_basis.lots.push({ ...cost_basis.lots[0]!, acquired_on: "2026-03-19", reference: "Q", carrying_cents: 8000 });
  const sold = await h.call({ ...args, cost_basis });
  expect(sold.created, sold.text).toHaveLength(1);
  expect(sold.created[0]!.postings).toEqual(expect.arrayContaining([posting(1120, 96), posting(1550, -90), posting(8330, -6)]));
  await h.check(3, 0, 12000, 9600, [8000]);
});

it.each(["fifo", "weighted_average"])("b2: confirming unchanged %s lots advances the evidence date", async method => {
  const h = history(1, 10000, 9000, [hand(8960, day, posting(1550, 90), posting(1120, -90))]);
  const rows = [order(day, "AMD", 100)], first = reading(rows, mar, "csv");
  await h.call({ ...first, cost_basis: { ...basis, method } }, "trades", { 8960: [key] });
  const advanced = await h.call({ ...first, cost_basis: lots(method, 90) });
  expect(advanced.result.cost_basis?.closing_lots, advanced.text).toMatchObject([{ carrying_cents: 9000 }]);
  expect(factsOf("lots")[0]?.as_of).toBe(mar);
  h.ledger().set(8961, { ...hand(8961, mar, posting(8500, 10), posting(1550, -10)), title: "Lightyear AMD 10.03" });
  rows.push(order("2026-04-15", "AMD", 120, "Sell"));
  const held = await h.call(reading(rows));
  expect(held.created, held.text).toEqual([]);
  expect(held.text).toMatch(/confirm.*lots|8961/i);
  const sold = await h.call({ ...reading(rows), cost_basis: lots(method, 80) });
  expect(sold.created, sold.text).toHaveLength(1);
  expect(sold.created[0]!.postings).toEqual(expect.arrayContaining([posting(1120, 96), posting(1550, -80), posting(8330, -16)]));
  await h.check(3, 0, 12000, 9600, []);
});

it("c1: a hand purchase identified through distributions includes a separately capitalised fee", async () => {
  const deposit = { ...hand(8901, "2025-12-23", posting(1120, 101), posting(1020, -101, 71)), operation_type: "TRANSACTION" };
  const base = start("fifo", null, [deposit]), fx = tool("revaluation", base);
  const rows = [twinDeposit(at("2025-12-23"), 101), twinOrder(at("2026-01-05"), "Buy", "SAP", 1, 100, 1)];
  const source = (through: string) => input({ from: "2025-12-15", through, source: "csv" }, [], rows);
  const as_of = "2025-12-31", jan = source("2026-01-31");
  const startRun = await fx.book({ ...jan, mode: "opening", as_of, expected_usd_holding: 0, carrying_eur: 0 });
  expect(startRun.exec.payload.status, JSON.stringify(startRun)).toBe("opening_stored");
  fx.ledger.set(8960, { ...hand(8960, "2026-01-05", posting(1550, 100), posting(8335, 1), posting(1120, -101)), title: "Lightyear SAP" });
  const income = tool("distributions", { ...base, env: fx });
  const ref = "OR-20260105T090000-BUY-EUR-SAP-1";
  const own = async (env: typeof fx, args: Record<string, unknown>, journal_id: number) => {
    const dry = (await env.run({ ...args, dry_run: true })).payload;
    const q = dry.needs_decision?.find(q => q.journal_id === journal_id);
    expect(q?.rows, JSON.stringify(dry)).toContainEqual(expect.objectContaining({ reference: expect.stringContaining(ref) }));
    return env.book({ ...args, own_entries: [{ journal_id, question_id: q!.question_id, books: [ref] }] });
  };
  await own(income, jan, 8960);
  expect(factsOf("answer")[0]?.books).toEqual([ref]);
  income.ledger.set(8961, { ...hand(8961, "2026-01-31", posting(1550, 1), posting(8335, -1)), title: "Lightyear SAP fee" });
  rows.push(order("2026-02-20", "SAP", 120, "Sell"));
  const trades = tool("trades", { ...base, env: income });
  const args = { ...source("2026-02-28"), cost_basis: { ...basis, as_of }, reporting_method: "efs_micro_abridged_cost" };
  const held = await trades.book(args);
  expect(trades.created, JSON.stringify(held.dry.payload)).toEqual([]);
  const assigned = await own(trades, args, 8961);
  expect(trades.created).toEqual([]);
  expect(JSON.stringify(assigned.dry.payload)).toMatch(/confirm.*lots/i);
  const lot = { isin: "DE0007164600", acquired_on: "2026-01-05", quantity: "1", carrying_cents: 10100, reference: "SAP" };
  const sold = await trades.book({ ...args, cost_basis: { ...basis, as_of: "2026-01-31", lots: [lot] } });
  expect(trades.created, JSON.stringify(sold.exec.payload)).toHaveLength(1);
  expect(trades.created[0]!.postings).toEqual(expect.arrayContaining([posting(1120, 120), posting(1550, -101), posting(8330, -19)]));
  expect(sold.exec.payload.cost_basis?.closing_lots).toEqual([]);
});
