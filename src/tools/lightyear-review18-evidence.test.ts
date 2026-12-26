import { seeds } from "../__fixtures__/lightyear-seeds.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setupPoolTool } from "../__fixtures__/lightyear-pool-harness.js";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { files, forgetBooks, input, start, TODAY, tool, type Payload, type Source } from "../__fixtures__/lightyear-books.js";
import { twinDeposit, twinIncome, twinOrder, type Twin } from "../__fixtures__/lightyear-twin.js";
import { at, basis, hand, generate, trials, history, mar, order as makeOrder, posting, reading, apr } from "../__fixtures__/lightyear-property-history.js";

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

const identify = (dry: Payload, journal_id: number, ...books: string[]) => {
  const q = dry.needs_decision?.find(q => q.journal_id === journal_id);
  expect(q, JSON.stringify(dry)).toBeDefined();
  for (const key of books) expect(q?.rows?.some(row => row.reference.includes(key))).toBe(true);
  return { journal_id, question_id: q!.question_id, books };
};

const deposit = (first: string, cash: number, id = 8901) => ({ ...hand(id, first, posting(1120, cash), posting(1020, -cash, 71)), operation_type: "TRANSACTION" });
const opening = { mode: "opening", expected_usd_holding: 0, carrying_eur: 0 };


const row = (t: Twin, ref: string) => { t.rows[0]![1] = ref; return t; };
const balance = (env: ReturnType<typeof tool>, account: number) => [...env.ledger.values()].flatMap(j => j.postings ?? [])
  .reduce((sum, p) => p.accounts_id === account ? sum + (p.type === "C" ? -1 : 1) * Number(p.amount) : sum, 0);
const first = "2026-03-01";
async function advance(source: Source, cash: number, price = 100, named = true, monthly = false) {
  const day = cash === 5000 ? "2026-03-05" : first, paid = "2026-04-01", sameDay = cash === 5000;
  const entry = { ...hand(9991, mar, posting(1550, price), posting(1020, -price, 71)), title: named ? "Lightyear SAP purchase" : "Lightyear" };
  const base = start("fifo", null, [entry, ...cash ? [deposit(day, cash)] : []]), env = tool("revaluation", base);
  const rows = cash ? [row(twinDeposit(at(day), cash), "DT-2QK3KV7YQS")] : [];
  rows.push(row(twinDeposit(at(paid), price), "DT-3UK6KS4QSX"),
    row(twinOrder(sameDay ? paid + "T10:00:00Z" : at("2026-04-02"), "Buy", "SAP", 1, price), "OR-9SLK3PQ7RT"));
  const saved = await env.book({ ...reading(rows, mar, "csv"), ...opening, as_of: mar });
  expect(saved.exec.payload, JSON.stringify(saved.dry.payload)).toMatchObject({ status: "opening_stored", carrying_value_difference: 0 });
  const trades = tool("trades", { ...base, env });
  const args = { ...input({ source, from: source === "csv" ? first : paid, through: apr, ...monthly ? { month: "2026-04" } : {} }, [], rows),
    reporting_method: "efs_fair_value", ...monthly ? { monthly_mixed: { complete_statement_confirmed: true, balances_and_fees_reconciled: true, reconciliation_id: "APR", month: "2026-04" } } : {} };
  const held = await trades.book(args);
  expect(trades.created, JSON.stringify(held.dry.payload)).toEqual([]);
  const answer = identify(held.dry.payload, 9991, "DT-20260401T090000-DEPOSIT-EUR", "OR-" + (sameDay ? "20260401T100000" : "20260402T090000") + "-BUY-EUR-SAP-1");
  const done = await trades.book({ ...args, own_entries: [answer] });
  expect(done.exec.payload.duplicates_skipped, JSON.stringify(done)).toBe(1);
  expect(trades.created).toEqual([]);
  expect(balance(trades, 1550)).toBe(price);
  expect(balance(trades, 1120)).toBe(cash);
}
it.each([false, true])("a2: purchase in transit at a funded start, monthly %s", monthly => advance("mcp", 500, 100, true, monthly));
it.each(["csv", "mcp"] as const)("b1: a bank purchase before the first %s deposit", source => advance(source, 0));
it.each(["csv", "mcp"] as const)("c2: a deposit and order on the same day after the %s start", source => advance(source, 5000));
it(`Y1: the bank debit covers a later purchase in ${trials} histories`, async () => {
  for (const seed of seeds) {
    const { cost, pick, source } = generate(seed);
    await advance(source, pick(5, 4000), cost, !!pick(0, 2));
  }
}, 300_000);

async function collect(env: ReturnType<typeof tool>, data: Record<string, unknown>, paid: string, value: number, id = 9991) {
  const key = "IN-" + paid.replaceAll("-", "") + "T090000-INTEREST-EUR";
  const held = await env.book(data);
  expect(env.created, JSON.stringify(held.dry.payload)).toEqual([]);
  identify(held.dry.payload, id, key);
  env.ledger.set(9992, { ...hand(9992, paid, posting(1120, value), posting(1390, -value)), title: "Lightyear collection" });
  const dry = (await env.run({ ...data, dry_run: true })).payload;
  const result = await env.book({ ...data, own_entries: [identify(dry, id, key), identify(dry, 9992, key)] });
  expect(result.exec.payload.duplicates_skipped, JSON.stringify(result)).toBe(1);
  expect(env.created).toEqual([]);
  expect(balance(env, 1390)).toBe(0);
  expect(balance(env, 8400)).toBe(-value);
}
async function accrued(source: Source, paid: string, value: number, mixed = false, number?: string) {
  const annual = paid === "2026-01-01", from = annual ? "2025-11-10" : first, cash = annual ? 5000 : 40000;
  const as_of = annual ? "2025-12-31" : mar, ref = annual ? "IN-0KZJLK1WM4" : "IN-9SLK3PQ7RT";
  const entry = { ...hand(9991, as_of, posting(1390, value), posting(8400, -value),
    ...mixed ? [posting(1120, 50), posting(8320, -50)] : []), title: "Lightyear interest", document_number: number ?? ref };
  const base = start("fifo", null, [deposit(from, cash), entry]), open = tool("revaluation", base);
  const rows = [row(twinDeposit(at(from), cash), "DT-2QK3KV7YQS")];
  if (mixed) rows.push(row(twinIncome(at("2026-03-25"), "Dividend", "EUR", 50), ref));
  rows.push(row(twinIncome(at(paid), "Interest", "EUR", value), mixed ? "IN-9SLK3PQ7RU" : ref));
  const saved = await open.book({ ...input({ source: annual ? source : "csv", from, through: as_of, readFrom: from }, [], rows), ...opening, as_of });
  expect(saved.exec.payload, JSON.stringify(saved.dry.payload)).toMatchObject({ status: "opening_stored", carrying_value_difference: 0 });
  const income = tool("distributions", { ...base, env: open });
  await collect(income, input({ source, from, through: apr, readFrom: from }, [], rows), paid, value);
  expect(balance(income, 1120)).toBe(cash + value + (mixed ? 50 : 0));
}
it("a3: the broker reference does not settle a receivable", () => accrued("mcp", "2026-04-10", 50));
it("b2: a March receivable with the April reference", () => accrued("mcp", "2026-04-02", 100));
it.each(["csv", "mcp"] as const)("c1: year-end accrual with the original %s reference", source => accrued(source, "2026-01-01", 12));
it.each(["csv", "mcp"] as const)("b rare: a %s accrual under the earlier dividend reference", source => accrued(source, "2026-04-02", 100, true));
it(`Y2: journal numbers do not collect interest in ${trials} histories`, async () => {
  for (const seed of seeds) {
    const { cost, pick, source } = generate(seed);
    await accrued(source, "2026-04-0" + pick(1, 8), cost, !!pick(0, 2), seed % 3 ? undefined : "LY:IN-MARCH");
  }
}, 300_000);

it.each(["before", "after"])("b2: interest added to an own journal %s moving the start", async phase => {
  const from = "2026-02-01", paid = "2026-04-02";
  const rows = [row(twinDeposit(at(from), 1000), "DT-3UK6KS4QSX"), row(makeOrder(mar, "SAP", 150), "OR-9SLK3PQ7RT")];
  const base = start("fifo", null, [deposit(from, 1000)]), open = tool("revaluation", base);
  const moveTo = (as_of: string) => ({ ...input({ source: "csv", from, through: as_of }, [], rows), ...opening, as_of });
  expect((await open.book(moveTo(basis.as_of))).exec.payload.status).toBe("opening_stored");
  const buy = tool("trades", { ...base, env: open });
  await buy.book({ ...reading(rows, mar, "csv"), reporting_method: "efs_fair_value", cost_basis: basis });
  expect(buy.created[0]?.postings).toContainEqual(posting(1550, 150));
  const edit = (env: typeof buy) => {
    const j = env.ledger.get(9001)!;
    j.postings!.push({ accounts_id: 1390, type: "D", amount: 25 }, { accounts_id: 8400, type: "C", amount: 25 });
    j.title = "Lightyear SAP and interest";
  };
  if (phase === "before") edit(buy);
  const move = tool("revaluation", { ...base, env: buy });
  expect((await move.book(moveTo(mar))).exec.payload.status).toBe("opening_stored");
  if (phase === "after") edit(move);
  rows.push(row(twinIncome(at(paid), "Interest", "EUR", 25), "IN-9SLK3PQ7RT"));
  const income = tool("distributions", { ...base, env: move });
  await collect(income, input({ source: "mcp", from: "2026-04-01", through: apr, readFrom: from }, [], rows), paid, 25, 9001);
  expect(balance(income, 1550)).toBe(150);
  expect(balance(income, 1120)).toBe(875);
});

it("a rare 2: confirming lots keeps a direct USD dividend and its withdrawal together", async () => {
  const day = "2026-03-10", h = history(1, 10000, 9000), rows = [row(makeOrder(day, "AMD", 100), "OR-9SLK3PQ7RT")];
  await h.call({ ...reading(rows, mar, "csv"), cost_basis: basis });
  h.ledger().set(8961, { ...hand(8961, mar, posting(1550, 10), posting(8500, -10), posting(1020, 80, 71), posting(8320, -80)),
    title: "Lightyear AMD correction and direct dividend" });
  rows.push(row(twinIncome(at("2026-03-25"), "Dividend", "USD", 100), "IN-0KZJLK1WM4"),
    row(twinDeposit(at("2026-03-26"), -100, "USD"), "WL-3UK6KS4QSX"), row(makeOrder("2026-04-15", "AMD", 120, "Sell"), "OR-9SLK3PQ7RU"));
  const data = reading(rows), lot = { isin: "US0079031078", acquired_on: day, quantity: "1", carrying_cents: 9000, reference: "OR-9SLK3PQ7RT" };
  const sold = await h.call({ ...data, cost_basis: { ...basis, as_of: mar, lots: [lot] } });
  expect(sold.created[0]?.postings, sold.text).toEqual(expect.arrayContaining([posting(1120, 96), posting(1550, -90), posting(8330, -6)]));
  const done = await h.call(data, "distributions", { 8961: ["IN-20260325T090000-DIVIDEND-USD-AMD", "WL-20260326T090000-WITHDRAWAL-USD"] });
  expect(done.result.duplicates_skipped, done.text).toBe(1);
  expect(done.created).toEqual([]);
});

it.each([5, 50])("Y5 a b: the owner can say a hand summary with €%i income is already in the start", async value => {
  const rows = [row(twinDeposit(at(first), 500), "DT-2QK3KV7YQS"), row(makeOrder("2026-03-20", "SAP", 100), "OR-9SLK3PQ7RT"),
    row(twinIncome(at("2026-03-25"), value === 5 ? "Interest" : "Dividend", "EUR", value), "IN-0KZJLK1WM4")];
  const entry = { ...hand(9991, mar, posting(1550, 100), posting(1120, -100), posting(1120, value), posting(value === 5 ? 8400 : 8320, -value)), title: "Lightyear March summary" };
  const base = start("fifo", null, [entry, deposit(first, 500)]), env = tool("revaluation", base);
  expect((await env.book({ ...reading(rows, mar, "csv"), ...opening, as_of: mar })).exec.payload.carrying_value_difference).toBe(0);
  const amount = value === 5 ? 7 : 100;
  rows.push(row(twinIncome(at(value === 5 ? apr : "2026-04-02"), "Interest", "EUR", amount), "IN-9SLK3PQ7RT"));
  const income = tool("distributions", { ...base, env }), data = reading(rows);
  const held = await income.book(data);
  expect(JSON.stringify(held.dry.payload.needs_decision)).toMatch(/already in the start/i);
  await income.book({ ...data, own_entries: [identify(held.dry.payload, 9991)] });
  expect(income.created[0]?.postings).toEqual([posting(1120, amount), posting(8400, -amount)]);
});

it("Y5 a: a supplier credit note is unrelated even with a valid-looking conversion number", async () => {
  start("fifo", 0);
  const entry = { ...hand(8901, "2026-03-16", posting(1510, -12), posting(5000, -50), posting(2110, 62)), document_number: "CN-2026030001", title: "Credit note" };
  const env = setupPoolTool<Payload>("save_lightyear_booking_frequency", { broker_account: 1120, lightyear_account: "TESTACCT1" }, { journals: [entry] });
  (await env.api.readonly.getAccounts()).push({ id: 2110, account_type_est: "Kohustised" }, { id: 5000, account_type_est: "Kulud" }, { id: 1510, account_type_est: "Varad" });
  expect((await env.run({ frequency: "monthly", effective_from: first })).result.isError).toBeFalsy();
});

it.each(["csv", "mcp"] as const)("Y1: an earlier %s purchase at a different price cannot explain the bank debit", async source => {
  const prior = "2026-03-30";
  const bank = { ...hand(9991, mar, posting(1550, 100), posting(1020, -100, 71)), title: "Lightyear SAP" };
  const paid = { ...hand(9990, prior, posting(1550, 120), posting(1120, -120)), title: "Lightyear SAP" };
  const base = start("fifo", null, [bank, paid, deposit(first, 500)]), env = tool("revaluation", base);
  const rows = [row(twinDeposit(at(first), 500), "DT-2QK3KV7YQS"), row(makeOrder(prior, "SAP", 120), "OR-9SLK3PQ7RT")];
  const saved = await env.book({ ...reading(rows, mar, source), ...opening, as_of: mar });
  expect(saved.exec.payload.carrying_value_difference).toBe(0);
  rows.push(row(twinDeposit(at("2026-04-01"), 100), "DT-3UK6KS4QSX"), row(makeOrder("2026-04-02", "SAP", 100), "OR-9SLK3PQ7RU"));
  const trades = tool("trades", { ...base, env }), args = { ...reading(rows, apr, source), reporting_method: "efs_fair_value" };
  const held = await trades.book(args);
  expect(trades.created).toEqual([]);
  const answer = identify(held.dry.payload, 9991, "DT-20260401T090000-DEPOSIT-EUR", "OR-20260402T090000-BUY-EUR-SAP-1");
  const result = await trades.book({ ...args, own_entries: [answer] });
  expect(result.exec.payload.duplicates_skipped).toBe(1);
  expect(balance(trades, 1550)).toBe(220);
  expect(balance(trades, 1120)).toBe(380);
});

it.each(["csv", "mcp"] as const)("Y1: an earlier %s purchase already explains the bank debit", async source => {
  const prior = "2026-03-30", paid = "2026-04-02";
  const entry = { ...hand(9991, mar, posting(1550, 100), posting(1020, -100, 71)), title: "Lightyear SAP" };
  const base = start("fifo", null, [entry, deposit(first, 500)]), env = tool("revaluation", base);
  const rows = [row(twinDeposit(at(first), 500), "DT-2QK3KV7YQS"), row(twinDeposit(at("2026-03-29"), 100), "DT-3UK6KS4QSX"),
    row(makeOrder(prior, "SAP", 100), "OR-9SLK3PQ7RT")];
  const saved = await env.book({ ...reading(rows, mar, source), ...opening, as_of: mar });
  expect(saved.exec.payload.carrying_value_difference).toBe(0);
  rows.push(row(makeOrder(paid, "SAP", 120), "OR-9SLK3PQ7RU"));
  const trades = tool("trades", { ...base, env });
  const result = await trades.book({ ...reading(rows, apr, source), reporting_method: "efs_fair_value" });
  expect(result.dry.payload.needs_decision ?? []).toEqual([]);
  expect(trades.created[0]?.postings).toEqual(expect.arrayContaining([posting(1120, -120), posting(1550, 120)]));
  expect(balance(trades, 1550)).toBe(220);
  expect(balance(trades, 1120)).toBe(380);
});
