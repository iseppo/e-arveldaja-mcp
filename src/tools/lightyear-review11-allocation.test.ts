import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { files, forgetBooks, input, start, TODAY, tool, type Books } from "../__fixtures__/lightyear-books.js";
import { poolOpening } from "../__fixtures__/lightyear-pool-harness.js";
import { twinDeposit, twinIncome, twinOrder, type Twin } from "../__fixtures__/lightyear-twin.js";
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

const march = "2026-03-31", april = "2026-04-30", may = "2026-05-31";
const at = (day: string) => "2026-" + day + "T09:00:00Z";
const buy = (day: string, price: number, ticker: "AMD" | "SAP" = "SAP", quantity = 1, fee = 0) => twinOrder(at(day), "Buy", ticker, quantity, price, fee);
const sale = (day: string, price: number, ticker: "AMD" | "SAP" = "SAP", quantity = 1, fee = 0) => twinOrder(at(day), "Sell", ticker, quantity, price, fee);
const signed = { reconciliation_id: "BASIS", complete_statement_confirmed: true, balances_and_fees_reconciled: true };
const basis = (lots: unknown[] = [], as_of = "2026-02-28", method = "fifo") => ({ cost_basis: { ...signed, method, as_of, lots } });
const monthly = (day: string) => ({ monthly_mixed: { ...signed, month: day.slice(0, 7) } });
const hand = (amounts: Record<number, number>, effective_date = march, id = 8960): Journal => ({ id, document_number: "K-" + id, effective_date, operation_type: "ENTRY", registered: true, is_deleted: false,
  postings: Object.entries(amounts).map(([id, amount]) => ({ accounts_id: Number(id), type: amount < 0 ? "C" : "D", amount: Math.abs(amount) })) } as unknown as Journal);
const reading = (twins: Twin[], through: string, month = false) => input({ from: "2026-03-01", through, source: "mcp", ...(month ? { month: through.slice(0, 7) } : {}) }, [], twins);
async function call(books: Books, rows: Twin[], through: string, extra: Record<string, unknown> = {}, name: "trades" | "distributions" | "revaluation" = "trades", assign?: (key: string, id: number) => boolean) {
  const env = tool(name, books), args = { ...reading(rows, through, !!extra.monthly_mixed), ...(name === "trades" ? { reporting_method: "efs_fair_value" } : {}), ...extra };
  const questions = assign && (await env.run({ ...args, dry_run: true })).payload.needs_decision;
  const answers = questions?.filter(q => q.code === "lightyear_own_entry").map(q => ({ journal_id: q.journal_id, question_id: q.question_id,
    books: q.rows!.flatMap(row => row.reference.match(/(?:OR|IN|DT)-[\w.-]+/)?.[0] ?? []).filter(key => assign!(key, q.journal_id!)) }));
  if (assign) expect(answers?.length, JSON.stringify(questions)).toBeGreaterThan(0);
  const { dry, exec } = await env.book({ ...args, ...(answers ? { own_entries: answers } : {}) });
  return { ...books, env, text: JSON.stringify([dry.payload, exec.payload]), payload: exec.payload };
}
type Result = Awaited<ReturnType<typeof call>>;
function postings(result: Result, amounts: Record<number, number>) {
  expect(result.env.created, result.text).toHaveLength(1);
  const actual = result.env.created[0]!.postings!.map(p => [p.accounts_id, (p.type === "D" ? 1 : -1) * p.amount!]);
  expect(actual.sort()).toEqual(Object.entries(amounts).map(([id, amount]) => [Number(id), amount]).sort());
}
function waits(result: Result, why: RegExp) {
  expect(result.env.created, result.text).toHaveLength(0);
  expect(result.text).toMatch(why);
}
const buys = (key: string) => key.includes("-BUY-");
const lot = (date: string, value: number, reference: string, isin = "DE0007164600") =>
  ({ isin, acquired_on: "2026-" + date, quantity: "1", reference, carrying_cents: value * 100 });

it.each(["2026-03-12", march])("a2: a later purchase shares the same journal even for a run to %s", async through => {
  const rows = [buy("03-10", 151), sale("03-12", 160), buy("03-20", 171)];
  const saved = await call(start("fifo", 0, [hand({ 1550: 322, 1120: -322 })]), rows, march, {}, "distributions", buys);
  const held = await call(saved, rows, through, basis());
  waits(held, /confirm.*lots.*2026-03-10/i);
  postings(await call(held, rows, through, basis([lot("03-10", 151, "SAP")], "2026-03-10")), { 1120: 160, 1550: -151, 8330: -9 });
});

it("a3: the deposit in a dividend journal stays in EUR cash", async () => {
  const rows = [twinDeposit(at("03-09"), 100), twinIncome(at("03-10"), "Dividend", "USD", 100), twinOrder(at("04-15"), "Buy", "MSFT", 1, 150)];
  const first = start("fifo", 20000, [hand({ 1120: 180, 1020: -100, 8320: -80 }, "2026-03-10")]);
  const saved = await call(first, rows, march, {}, "distributions", key => /^(IN|DT)-/.test(key));
  postings(await call(saved, rows, april, basis()), { 1550: 120, 8500: 10, 1120: -130 });
});

it("c1: selling both AMD shares closes the entire hand-booked cost", async () => {
  const rows = [buy("03-02", 100, "AMD"), buy("03-13", 100, "AMD"), sale("04-14", 110, "AMD", 2)];
  const saved = await call(start("fifo", 20000, [hand({ 1550: 180, 1120: -180 })]), rows, march, basis(), "trades", buys);
  const held = await call(saved, rows, april);
  waits(held, /confirm.*lots/i);
  const confirmed = await call(held, rows, march, basis(["03-02", "03-13"].map(d => lot(d, 90, d, "US0079031078")), march));
  expect(confirmed.payload.cost_basis?.closing_lots?.map(lot => lot.carrying_cents)).toEqual([9000, 9000]);
  const sold = await call(confirmed, rows, april);
  postings(sold, { 1120: 176, 1550: -180, 8335: 4 });
  expect(sold.payload.cost_basis?.closing_lots).toEqual([]);
});

it("c2: a deleted purchase leaves a mixed monthly journal unallocated until restored", async () => {
  const rows = [buy("03-05", 100), sale("04-02", 120), buy("04-13", 125, "AMD", 2), sale("05-14", 130, "AMD", 2)];
  const first = await call({ ...start("fifo", 25000), opening: poolOpening(25000, 20000, "1.25", "2026-02-28") }, rows, march, { ...basis(), ...monthly(march) });
  postings(first, { 1120: -100, 1550: 100 });
  const later = await call(first, rows, april, monthly(april));
  expect(later.env.created, later.text).toHaveLength(1);
  const id = [...later.env.ledger.values()].find(j => j.effective_date === march)!.id!;
  later.env.ledger.get(id)!.is_deleted = true;
  const missing = await call(later, rows, may, monthly(may));
  waits(missing, /restore|confirm.*lots/i);
  missing.env.ledger.get(id)!.is_deleted = false;
  postings(await call(missing, rows, may, monthly(may)), { 1120: 208, 1550: -200, 8330: -8 });
});

it("c6: open interest does not conceal a discrepancy in two hand-booked dividends", async () => {
  const rows = [twinIncome(at("03-02"), "Dividend", "USD", 100), buy("03-10", 100, "AMD", 2), twinIncome(at("03-17"), "Interest", "USD", 5), twinIncome(at("03-25"), "Dividend", "USD", 100)];
  const first = start("fifo", 20000, [hand({ 1120: 180, 8320: -180 })]), dividends = (key: string) => key.includes("-DIVIDEND-");
  const saved = await call(first, rows, "2026-03-10", {}, "distributions", dividends);
  const held = await call(saved, rows, "2026-03-10", basis());
  waits(held, /difference 20\.00 EUR.*correct/i);
  held.env.ledger.set(8960, hand({ 1120: 160, 8320: -160 }));
  postings(await call(held, rows, "2026-03-10", basis(), "trades", dividends), { 1550: 160, 1120: -173.33, 8500: 13.33 });
});

it.each(["a4", "c3"])("%s: disputed SAP never transfers its EUR cost to USD", async scenario => {
  const rows = scenario === "a4" ? [buy("03-10", 151), buy("03-20", 100, "AMD")] : [buy("03-02", 100, "AMD"), buy("03-13", 150)];
  const first = await call(start("fifo", 20000), rows, march, { ...basis(), ...monthly(march) });
  const value = scenario === "a4" ? 241 : 240;
  postings(first, { 1550: value - 10, 8500: 10, 1120: -value });
  const corrected = scenario === "a4" ? [buy("03-10", 152), rows[1]!] : [rows[0]!, buy("03-13", 150, "SAP", 1, 1)];
  const purchase = buy("04-14", 100, "AMD");
  const next = (books: Books, reading: Twin[]) => scenario === "a4" ? call(books, reading, march, { mode: "revalue", as_of: march, expected_usd_holding: 100 }, "revaluation") : call(books, [...reading, purchase], april, monthly(april));
  const held = await next(first, corrected);
  waits(held, /confirm.*start|restore/i);
  postings(await next(held, rows), scenario === "a4" ? { 8500: 10, 1120: -10 } : { 1550: 80, 8500: 10, 1120: -90 });
});

it("b1: a disputed ASML purchase holds the SAP sale from the same journal", async () => {
  const other = (price: number) => {
    const row = buy("03-20", price);
    row.rows[0]![2] = "ASML";
    row.rows[0]![3] = "NL0010273215";
    return row;
  };
  const args = (price: number, readTo = "2026-10-30") => input({ source: "csv", from: "2026-02-15", through: april, readTo }, [], [buy("03-10", 150), other(price), sale("04-10", 200)]);
  const first = await call(start("fifo", 0), [], march, { ...basis(), ...monthly(march), mcp_activity: undefined, ...args(170) });
  postings(first, { 1550: 320, 1120: -320 });
  const held = await call(first, [], april, { mcp_activity: undefined, ...args(175) });
  waits(held, /confirm.*lots|restore/i);
  const repeated = await call(held, [], april, { mcp_activity: undefined, ...args(170) });
  waits(repeated, /confirm.*lots|restore/i);
  postings(await call(repeated, [], april, { mcp_activity: undefined, ...args(170, TODAY) }), { 1120: 200, 1550: -150, 8330: -50 });
});

it.each(["a9", "b3"])("%s: confirm ordered lots before taking only part of tied FIFO purchases", async scenario => {
  const same = scenario === "a9", fee = same ? 0 : 1, quantity = same ? 1 : 2, price = same ? 152 : 151;
  const first = twinOrder("2026-03-10T09:00:00.001Z", "Buy", "SAP", quantity, 150, fee);
  const second = twinOrder("2026-03-10T09:00:00.900Z", "Buy", "SAP", 1, price, fee);
  const rows = [first, second, sale("04-15", same ? 160 : 170, "SAP", 1, fee)];
  const entries = [150 * quantity, price].map((value, i) => {
    const amounts: Record<number, number> = { 1120: -value - fee, 1550: value };
    if (fee) amounts[8335] = fee;
    return hand(amounts, "2026-03-10", 8960 + i);
  });
  const saved = await call(start("fifo", 0, entries), rows, march, basis(), "trades", (key, id) => buys(key) && (same || key.endsWith(id === 8960 ? "-2" : "-1")));
  const held = await call(saved, rows, april);
  waits(held, same ? /8960.*8961.*confirm.*lots/i : /same second.*confirm.*lots/i);
  const lots = [150 * quantity, price].map((amount, i) => ({ isin: "DE0007164600", acquired_on: "2026-03-10", quantity: i ? "1" : String(quantity), reference: "SAP-" + i, carrying_cents: amount * 100 }));
  const sold = await call(held, rows, april, basis(lots, march));
  postings(sold, same ? { 1120: 160, 1550: -150, 8330: -10 } : { 1120: 169, 1550: -150, 8335: 1, 8330: -20 });
});

it.each(["weighted_average", "fifo"] as const)("one hand journal for tied purchases requires lots before a sale (%s)", async method => {
  const all = method === "fifo";
  const rows = [buy("03-10", 150), buy("03-10", 152), sale("04-15", 160, "SAP", all ? 2 : 1)];
  const saved = await call(start(method, 0, [hand({ 1120: -302, 1550: 302 })]), rows, march, basis([], "2026-02-28", method), "trades", buys);
  const held = await call(saved, rows, april);
  waits(held, /8960.*confirm.*lots/i);
  const confirmation = basis([lot("03-10", 150, "SAP-1"), lot("03-10", 152, "SAP-2")], march, method);
  postings(await call(held, rows, april, confirmation), all ? { 1120: 320, 1550: -302, 8330: -18 } : { 1120: 160, 1550: -151, 8330: -9 });
});

it("c1: a difference across securities holds both sales until reconciliation", async () => {
  const rows = [buy("03-02", 100, "AMD"), buy("03-13", 150), sale("04-14", 110, "AMD"), sale("04-15", 160)];
  const initial = start("fifo", 10000, [hand({ 1120: -240, 1550: 240 })]);
  const saved = await call(initial, rows, march, basis(), "trades", buys);
  const held = await call(saved, rows, april);
  waits(held, /8960.*confirm.*lots.*1550.*240\.00/i);
  const confirmed = await call(held, rows, april, basis([
    { isin: "US0079031078", acquired_on: "2026-03-02", quantity: "1", reference: "AMD", carrying_cents: 9000 },
    { isin: "DE0007164600", acquired_on: "2026-03-13", quantity: "1", reference: "SAP", carrying_cents: 15000 },
  ], march));
  expect(confirmed.env.created, confirmed.text).toHaveLength(2);
  expect(confirmed.env.created.map(journal => journal.postings?.find(posting => posting.accounts_id === 1550)?.amount)).toEqual([90, 150]);
  expect(confirmed.payload.cost_basis?.closing_lots).toEqual([]);
});
