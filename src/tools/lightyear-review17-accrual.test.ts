import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { seeds } from "../__fixtures__/lightyear-seeds.js";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { book, conserved, files, forgetBooks, input, journals, same, start, TODAY, tool, type Payload, type Source } from "../__fixtures__/lightyear-books.js";
import { movement } from "../__fixtures__/lightyear-moves.js";
import { type Twin, twinDeposit, twinIncome } from "../__fixtures__/lightyear-twin.js";
import { apr, at, basis, generate, hand, mar, order, posting, reading, trials } from "../__fixtures__/lightyear-property-history.js";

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

function statement(rows: Twin[]) {
  for (const [i, row] of rows.entries()) row.rows[0]![1] = row.rows[0]![1]!.slice(0, 3) + "9SLK3PQ7R" + i;
  return rows;
}

function answer(dry: Payload, journal_id: number, ...books: string[]) {
  const q = dry.needs_decision?.find(q => q.journal_id === journal_id);
  for (const ref of books) expect(q?.rows?.some(row => row.reference.includes(ref)), JSON.stringify(dry)).toBe(true);
  return { journal_id, question_id: q!.question_id, books };
}

function balance(env: ReturnType<typeof tool>, account: number) {
  const postings = [...env.ledger.values()].flatMap(j => j.postings ?? []);
  return postings.filter(p => p.accounts_id === account).reduce((cents, p) =>
    cents + Math.round((p.base_amount ?? p.amount!) * 100) * (p.type === "D" ? 1 : -1), 0);
}

async function collect(env: ReturnType<typeof tool>, data: Record<string, unknown>, paid: string, value: number, currency: string, accrued = value) {
  const ref = "IN-" + paid.replaceAll("-", "") + "T090000-INTEREST-" + currency;
  const held = await env.book(data);
  expect(env.created, JSON.stringify(held.dry.payload)).toEqual([]);
  answer(held.dry.payload, 8961, ref);
  const receipt = { ...hand(8962, paid, posting(1120, value), posting(1390, -accrued),
    ...value === accrued ? [] : [posting(8400, Number((accrued - value).toFixed(2)))]), title: "Lightyear receipt" };
  if (currency === "USD") {
    const inherit = Number(paid.slice(-2)) % 2;
    receipt.cl_currencies_id = inherit ? currency : "EUR";
    receipt.postings = receipt.postings!.map(p => ({ ...p, ...inherit ? {} : { cl_currencies_id: currency },
      base_amount: p.amount, amount: p.amount * 1.25 }));
  }
  env.ledger.set(8962, receipt);
  const next = (await env.run({ ...data, dry_run: true })).payload;
  const done = await env.book({ ...data, own_entries: [answer(next, 8961, ref), answer(next, 8962, ref)] });
  expect(done.exec.payload.duplicates_skipped, JSON.stringify(done)).toBe(1);
  expect(balance(env, 1390)).toBe(0);
  expect(balance(env, 8400)).toBe(-Math.round(value * 100));
  expect(env.created).toEqual([]);
}

const cases = [
  { title: "a2", cash: 40000, paid: "2026-04-10", amount: 100, usd: true, spent: 0 },
  { title: "b2", cash: 40000, paid: "2026-04-01", amount: 100, usd: false, spent: 50, withdrawal: true },
  { title: "c2", cash: 500, paid: "2026-04-02", amount: 5, usd: false, spent: 100 },
  { title: "a rare 1", cash: 40000, paid: "2026-04-02", amount: 25, usd: false, spent: 150 },
];

const date = (month: number, day: number) => new Date(Date.UTC(2026, month - 1, day)).toISOString().slice(0, 10);
async function adoption({ cash, paid, amount, usd, spent, withdrawal }: typeof cases[number], month: number, source: Source) {
  const currency = usd ? "USD" : "EUR", first = date(month, 1), last = date(month + 1, 0), value = usd ? amount * .8 : amount;
  const deposit = { ...hand(8901, first, posting(1120, cash), posting(1020, -cash, 71)), operation_type: "TRANSACTION" };
  const entry = { ...hand(8961, last, posting(1390, amount), posting(8400, -amount),
    ...spent ? [posting(1120, -spent), withdrawal ? posting(1020, spent, 71) : posting(1550, spent)] : []),
    title: "Lightyear March interest", cl_currencies_id: currency };
  if (usd) entry.postings = entry.postings!.map(p => ({ ...p, cl_currencies_id: currency, base_amount: value }));
  const base = start("fifo", null, [deposit, entry]), open = tool("revaluation", base);
  const rows = statement([twinDeposit(at(first), usd ? 50000 : cash, currency),
    ...spent ? [withdrawal ? twinDeposit(at(date(month, 25)), -spent) : order(date(month, 27), "SAP", spent)] : [],
    twinIncome(at(paid), "Interest", currency, amount)]);
  const saved = await open.book({ ...input({ source: "csv", from: first, through: last }, [], rows), mode: "opening",
    as_of: last, expected_usd_holding: usd ? 50000 : 0, carrying_eur: usd ? cash : 0 });
  expect(saved.exec.payload, JSON.stringify(saved)).toMatchObject({ status: "opening_stored", carrying_value_difference: 0 });
  const data = input({ source, from: source === "csv" ? first : date(month + 1, 1), through: date(month + 2, 0), readFrom: first }, [], rows);
  const env = tool("distributions", { ...base, env: open });
  await collect(env, data, paid, value, currency);
  expect(balance(env, 1120)).toBe((cash - spent + value) * 100);
  expect(balance(env, 1550)).toBe(withdrawal ? 0 : spent * 100);
}

it("X2: a gross dividend accrued on 8330 needs only collection and withholding", async () => {
  const first = "2026-03-01", paid = "2026-04-10";
  const deposit = { ...hand(8901, first, posting(1120, 1000), posting(1020, -1000, 71)), operation_type: "TRANSACTION" };
  const accrued = { ...hand(8961, mar, posting(1390, 80), posting(8330, -80)), title: "Lightyear dividend receivable" };
  const base = start("fifo", null, [deposit, accrued]), open = tool("revaluation", base);
  const rows = statement([twinDeposit(at(first), 1000), twinIncome(at(paid), "Dividend", "USD", 100, 15)]);
  const saved = await open.book({ ...reading(rows, mar, "csv"), mode: "opening", as_of: mar, expected_usd_holding: 0, carrying_eur: 0 });
  expect(saved.exec.payload.carrying_value_difference).toBe(0);
  const env = tool("distributions", { ...base, env: open }), data = { ...reading(rows), income_account: 8330 };
  const held = await env.book(data);
  expect(env.created, JSON.stringify(held.dry.payload)).toEqual([]);
  const key = "IN-20260410T090000-DIVIDEND-USD-AMD";
  answer(held.dry.payload, 8961, key);
  env.ledger.set(8962, { ...hand(8962, paid, posting(1120, 68), posting(8610, 12), posting(1390, -80)), title: "Lightyear collection" });
  const next = (await env.run({ ...data, dry_run: true })).payload;
  const result = await env.book({ ...data, own_entries: [answer(next, 8961, key), answer(next, 8962, key)] });
  expect(result.exec.payload.duplicates_skipped, JSON.stringify(result)).toBe(1);
  expect(balance(env, 1390)).toBe(0);
  expect(balance(env, 8330)).toBe(-8000);
  expect(balance(env, 1120)).toBe(106800);
});

it.each(cases)("$title: the opening cannot settle an independent accrual", trial => adoption(trial, 3, "mcp"));

it("X2 X5: moving the start preserves a purchase answer without settling its independent interest accrual", async () => {
  const first = "2026-02-01", paid = "2026-04-02", rows = statement([twinDeposit(at(first), 1000), order("2026-03-30", "SAP", 150)]);
  const deposit = { ...hand(8901, first, posting(1120, 1000), posting(1020, -1000, 71)), operation_type: "TRANSACTION" };
  const mixed = { ...hand(8961, mar, posting(1550, 150), posting(1120, -150), posting(1390, 25), posting(8400, -25)), title: "Lightyear SAP and interest" };
  const base = start("fifo", null, [deposit, mixed]), open = tool("revaluation", base);
  const opening = (as_of: string) => ({ ...input({ source: "csv", from: first, through: as_of }, [], rows),
    mode: "opening", as_of, expected_usd_holding: 0, carrying_eur: 0 });
  expect((await open.book(opening(basis.as_of))).exec.payload.status).toBe("opening_stored");
  const buy = tool("trades", { ...base, env: open }), args = { ...reading(rows, mar, "csv"), reporting_method: "efs_fair_value", cost_basis: basis };
  const question = await buy.run({ ...args, dry_run: true });
  const existing = answer(question.payload, 8961, "OR-20260330T090000-BUY-EUR-SAP-1");
  const booked = await buy.book({ ...args, own_entries: [existing] });
  expect(booked.exec.payload.duplicates_skipped, JSON.stringify(booked)).toBe(1);
  const move = tool("revaluation", { ...base, env: buy });
  const saved = await move.book(opening(mar));
  expect(saved.exec.payload, JSON.stringify(saved)).toMatchObject({ status: "opening_stored", carrying_value_difference: 0 });
  rows.push(twinIncome(at(paid), "Interest", "EUR", 25));
  const data = input({ source: "mcp", from: "2026-04-01", through: apr, readFrom: first }, [], rows);
  const env = tool("distributions", { ...base, env: move });
  await collect(env, data, paid, 25, "EUR");
  expect(balance(env, 1120)).toBe(87500);
  expect(balance(env, 1550)).toBe(15000);
});

it.each(["a rare 2", "c rare 3"])("%s: settled lots leave the accrual open", async title => {
  const first = title === "a rare 2", acquired_on = first ? "2026-03-10" : "2026-03-03", paid = "2026-04-02";
  const accrued = first ? 50 : 5, receipt = first ? 50.1 : 5, correction = first ? 10 : 1;
  const base = start("fifo", 10000), buy = tool("trades", base), rows = statement([order(acquired_on, "AMD", 100)]);
  const reporting_method = "efs_fair_value";
  await buy.book({ ...reading(rows, mar, "csv"), reporting_method, cost_basis: basis });
  expect(buy.created[0]?.postings).toContainEqual(posting(1550, 80));
  buy.ledger.set(8961, { ...hand(8961, mar, posting(1550, correction), posting(8500, -correction),
    posting(1390, accrued), posting(8400, -accrued)), title: "Lightyear AMD correction and accrued March interest" });
  rows.push(twinIncome(at(paid), "Interest", "EUR", receipt));
  if (!first) rows.push(order("2026-04-15", "AMD", 120, "Sell"));
  const lot = { isin: "US0079031078", acquired_on, reference: "OR-9SLK3PQ7R0", quantity: "1", carrying_cents: (80 + correction) * 100 };
  const confirm = tool("trades", { ...base, env: buy });
  const data = first ? reading(rows, mar, "csv") : input({ source: "mcp", from: "2026-04-03", through: apr }, [], rows);
  const saved = await confirm.book({ ...data, reporting_method, cost_basis: { ...basis, as_of: first ? mar : paid, lots: [lot] } });
  expect(saved.exec.payload.cost_basis?.closing_lots, JSON.stringify(saved)).toEqual(first ? [lot] : []);
  if (!first) expect(confirm.created[0]?.postings).toEqual(expect.arrayContaining([posting(1120, 96), posting(1550, -81), posting(8330, -15)]));
  const env = tool("distributions", { ...base, env: confirm });
  await collect(env, reading(statement(rows), apr, first ? "mcp" : "csv"), paid, receipt, "EUR", accrued);
  expect(balance(env, 1550)).toBe(first ? 9000 : 0);
});

async function payout(cost: number, adjustment: number, income: number, day: number, source: Source) {
  const acquired_on = "2026-01-03", old = { ...hand(8902, acquired_on, posting(1550, cost), posting(1120, -cost)), title: "Lightyear SAP" };
  const entry = { ...hand(8961, mar, posting(1550, adjustment), posting(8500, -adjustment), posting(1020, income, 71), posting(8400, -income)),
    title: "Lightyear SAP correction and direct interest payout" };
  const deposit = { ...hand(8901, "2026-01-02", posting(1120, cost), posting(1020, -cost, 71)), operation_type: "TRANSACTION" };
  const base = start("fifo", 0, [deposit, old, entry]), sale = tool("trades", base);
  const corrected = cost + adjustment, price = corrected + 10;
  const rows = statement([twinIncome(at(date(3, day)), "Interest", "EUR", income), twinDeposit(at(date(3, day + 1)), -income), order("2026-04-04", "SAP", price, "Sell")]);
  const lot = { isin: "DE0007164600", acquired_on, reference: "OR-MK4293A2BX", quantity: "1", carrying_cents: corrected * 100 };
  await sale.book({ ...input({ source: "mcp", from: "2026-04-01", through: apr }, [], rows), reporting_method: "efs_fair_value",
    cost_basis: { ...basis, as_of: mar, lots: [lot] } });
  expect(sale.created[0]?.postings).toEqual(expect.arrayContaining([posting(1120, price), posting(1550, -corrected), posting(8330, -10)]));
  const env = tool("distributions", { ...base, env: sale }), data = reading(rows, source === "csv" ? apr : mar, source);
  const held = await env.book(data);
  expect(env.created, JSON.stringify(held)).toEqual([]);
  const own = answer(held.dry.payload, 8961, "IN-202603" + day + "T090000-INTEREST-EUR", "WL-202603" + (day + 1) + "T090000-WITHDRAWAL-EUR");
  const done = await env.book({ ...data, own_entries: [own] });
  expect(done.exec.payload.duplicates_skipped, JSON.stringify(done)).toBe(1);
  expect(balance(env, 8400)).toBe(-income * 100);
  expect(balance(env, 1120)).toBe(price * 100);
  expect(balance(env, 1550)).toBe(0);
  expect(env.created).toEqual([]);
}

it("b rare 1: a bank payout remains identified as income and withdrawal after confirming lots", () => payout(90, 10, 50, 25, "mcp"));

it(`X2: the bank payout does not affect a confirmed sale cost in ${trials} histories`, async () => {
  for (const seed of seeds) {
    const { cost, pick } = generate(seed);
    const adjustment = pick(1, 25), income = pick(5, 95), day = pick(10, 20);
    for (const source of ["mcp", "csv"] as const) await payout(cost, adjustment, income, day, source);
  }
}, 300_000);

it(`X1 X2: two brokers and an accrual in the same journal over ${trials} histories`, async () => {
  for (const seed of seeds) {
    const { cost, pick, source } = generate(seed);
    const month = pick(1, 8), first = date(month, 1), last = date(month + 1, 0), purchase = date(month, pick(5, 16));
    const paid = date(month + 1, pick(1, 12)), sale = date(month + 1, 20), end = date(month + 2, 0);
    const other = pick(10, 200), accrued = pick(2, 40), received = accrued + .10;
    const deposit = { ...hand(8901, first, posting(1120, 1000), posting(1020, -1000, 71)), operation_type: "TRANSACTION" };
    const mixed = { ...hand(8961, last, posting(1550, cost + other), posting(1120, -cost), posting(1020, -other, 71),
      posting(1390, accrued), posting(8400, -accrued)), title: "Lightyear SAP, other investment and interest" };
    const base = start("fifo", null, [deposit, mixed]), open = tool("revaluation", base);
    const rows = statement([twinDeposit(at(first), 1000), order(purchase, "SAP", cost),
      twinIncome(at(paid), "Interest", "EUR", received), order(sale, "SAP", cost + 10, "Sell")]);
    const saved = await open.book({ ...input({ source: "csv", from: first, through: last }, [], rows), mode: "opening",
      as_of: last, expected_usd_holding: 0, carrying_eur: 0 });
    expect(saved.exec.payload.carrying_value_difference).toBe(0);
    const data = input({ source, from: source === "csv" ? first : date(month + 1, 1), through: end, readFrom: first }, [], rows);
    const income = tool("distributions", { ...base, env: open });
    await collect(income, data, paid, received, "EUR", accrued);
    const lots = [{ acquired_on: purchase, reference: "OR-9SLK3PQ7R1", isin: "DE0007164600", quantity: "1", carrying_cents: cost * 100 }];
    const env = tool("trades", { ...base, env: income });
    const args = { ...data, reporting_method: "efs_fair_value", cost_basis: { ...basis, method: seed % 4 < 2 ? "fifo" : "weighted_average", as_of: last, lots } };
    const sold = await env.book(args);
    expect(env.created[0]?.postings, JSON.stringify(sold.dry.payload)).toEqual(expect.arrayContaining([posting(1120, cost + 10), posting(1550, -cost), posting(8330, -10)]));
    expect(sold.exec.payload.cost_basis?.closing_lots).toEqual([]);
    expect(balance(env, 1550)).toBe(other * 100);
    expect(balance(env, 1120)).toBe(Math.round((1010 + received) * 100));
    expect(balance(env, 8400)).toBe(-Math.round(received * 100));
    expect(env.created).toHaveLength(1);
  }
}, 300_000);

it.each(["X2", "X3"])("%s: a balanced opening and confirmed income are independent in " + trials + " histories", async rule => {
  for (const seed of seeds) {
    const { cost, pick, source } = generate(seed);
    const month = pick(1, 8), paid = date(month + 1, pick(1, 16)), usd = rule === "X3";
    await adoption({ title: rule, paid, usd, cash: 40000, spent: usd ? 0 : pick(10, 200), amount: cost, withdrawal: !!pick(0, 2) }, month, source);
  }
}, 300_000);

it.each(["income dimension", "foreign amount", "missing base"])("b minor 9: both independent checks catch a changed %s", async change => {
  const rows = [movement({ id: 1, kind: "income", at: at("2026-03-10"), usd: 5000, tax: 500 })];
  const load = () => book(rows, { source: "mcp", from: "2026-03-01", through: mar }, ["distributions"], start("fifo", 0));
  const a = await load(), b = await load(), entry = journals(b)[0]!;
  expect(conserved(b, rows)).toEqual([]);
  expect(same(a, b)).toBe(true);
  if (change === "income dimension") entry.postings!.find(p => p.accounts_id === 8320)!.accounts_dimensions_id = 34;
  else {
    entry.cl_currencies_id = "USD";
    if (change === "foreign amount") for (const p of entry.postings!) p.base_amount = p.amount / 1.25;
  }
  expect(conserved(b, rows)).toContain(change === "income dimension" ? "2 income dimension" : "2 income");
  expect(same(a, b)).toBe(false);
});
