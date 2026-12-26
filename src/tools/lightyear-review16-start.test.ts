import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { seeds } from "../__fixtures__/lightyear-seeds.js";
import { factsOf } from "../lightyear/account-facts.js";
import { setupPoolTool } from "../__fixtures__/lightyear-pool-harness.js";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { files, forgetBooks, input, start, TODAY, tool, type Payload } from "../__fixtures__/lightyear-books.js";
import { twinConversion, twinDeposit, twinIncome } from "../__fixtures__/lightyear-twin.js";
import { at, basis, generate, hand, history, mar, order, posting, reading, trials } from "../__fixtures__/lightyear-property-history.js";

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

const day = (month: number, date: number) => new Date(Date.UTC(2026, month - 1, date)).toISOString().slice(0, 10);
const deposit = (first: string, cash: number, id = 8901) => ({ ...hand(id, first, posting(1120, cash), posting(1020, -cash, 71)), operation_type: "TRANSACTION" });
const opening = { mode: "opening", expected_usd_holding: 0, carrying_eur: 0 };

it(`W4 a R1 b R1 c R3 hand accruals with LY numbers across the start in ${trials} histories`, async () => {
  for (const seed of seeds) {
    const { cost, pick, source } = generate(seed);
    const document_number = ["LY-2026-02", "LY:2025-12", "LY:ACCRUAL", "LY:IN-1234567", "LY-12-2025"][seed % 5]!;
    const month = pick(1, 8), first = day(month, 1), last = day(month + 1, 0), paid = day(month + 1, seed % 2 ? 2 : 20);
    const tax = seed % 3 ? 0 : 2;
    const entry = { ...hand(9991, last, posting(1390, cost), posting(tax ? 8320 : 8400, -cost)), title: "Lightyear accrual", document_number };
    const base = start("fifo", null, [deposit(first, 40000), entry]), open = tool("revaluation", base);
    const rows = [twinDeposit(at(first), 40000), twinIncome(at(paid), tax ? "Dividend" : "Interest", "EUR", cost, tax)];
    const saved = await open.book({ ...input({ source: "csv", from: first, through: last }, [], rows), ...opening, as_of: last });
    expect(saved.exec.payload, JSON.stringify(saved)).toMatchObject({ status: "opening_stored", carrying_value_difference: 0 });
    const data = input({ source, from: source === "csv" ? first : day(month + 1, 1), through: day(month + 2, 0), readFrom: first }, [], rows);
    const env = tool("distributions", { ...base, env: open }), held = await env.book(data);
    expect(env.created, JSON.stringify([seed, held])).toEqual([]);
    const ref = "IN-" + paid.replaceAll("-", "") + "T090000-" + (tax ? "DIVIDEND-EUR-SAP" : "INTEREST-EUR");
    identify(held.dry.payload, 9991, ref);
    env.ledger.set(9992, { ...hand(9992, paid, posting(1120, cost - tax), posting(1390, -cost), ...tax ? [posting(8610, tax)] : []), title: "Lightyear receipt" });
    const next = (await env.run({ ...data, dry_run: true })).payload;
    const done = await env.book({ ...data, own_entries: [identify(next, 9991, ref), identify(next, 9992, ref)] });
    expect(done.exec.payload.duplicates_skipped, JSON.stringify(done)).toBe(1);
    expect(env.created).toEqual([]);
  }
}, 300_000);

it(`W5 a b c ordinary adoption asks nothing in ${trials} histories`, async () => {
  for (const seed of seeds) {
    const { cost, pick, source } = generate(seed);
    const month = pick(1, 8), first = day(month, 1), purchase = day(month + 1, -1), last = day(month + 1, 0), next = day(month + 1, 2);
    const entry = { ...hand(8902, purchase, posting(1550, cost), posting(1120, -cost)), title: "Lightyear SAP purchase" };
    const base = start("fifo", null, [deposit(first, 500), entry]), open = tool("revaluation", base);
    const sell = seed % 3 === 0;
    const rows = [twinDeposit(at(first), 500), order(purchase, "SAP", cost), sell ? order(next, "SAP", cost + 5, "Sell") : twinIncome(at(next), "Interest", "EUR", 5)];
    const saved = await open.book({ ...input({ source: "csv", from: first, through: last }, [], rows), ...opening, as_of: last });
    expect(saved.exec.payload, JSON.stringify(saved)).toMatchObject({ status: "opening_stored", carrying_value_difference: 0 });
    expect(saved.dry.payload.needs_decision ?? []).toEqual([]);
    const data = input({ source, from: source === "csv" ? first : day(month + 1, 1), through: day(month + 2, 0), readFrom: first }, [], rows);
    const env = tool(sell ? "trades" : "distributions", { ...base, env: open });
    const lot = { isin: "DE0007164600", acquired_on: purchase, reference: "SAP", quantity: "1", carrying_cents: cost * 100 };
    const done = await env.book(sell ? { ...data, reporting_method: "efs_fair_value", cost_basis: { ...basis, as_of: last, lots: [lot] } } : data);
    expect(done.dry.payload.needs_decision ?? [], JSON.stringify(done)).toEqual([]);
    expect(env.created[0]?.postings, JSON.stringify(done)).toEqual(expect.arrayContaining(sell
      ? [posting(1120, cost + 5), posting(1550, -cost), posting(8330, -5)] : [posting(1120, 5), posting(8400, -5)]));
  }
}, 300_000);

it("W5 a b c a draft at another broker can be excluded from a first opening", async () => {
  const draft = { ...hand(8902, "2026-02-20", posting(1550, 420), posting(1020, -420, 71)), title: "Other SAP", registered: false };
  const buy = hand(8903, "2026-02-23", posting(1550, 100), posting(1120, -100));
  const env = tool("revaluation", start("fifo", null, [draft, deposit("2026-02-19", 500), buy]));
  const data = input({ source: "csv", from: "2026-02-15", through: basis.as_of }, [], [twinDeposit(at("2026-02-19"), 500), order("2026-02-23", "SAP", 100)]);
  const args = { ...data, ...opening, as_of: basis.as_of };
  const held = await env.book(args);
  expect(held.dry.payload.plan_handle).toBeUndefined();
  const answered = await env.book({ ...args, own_entries: [identify(held.dry.payload, 8902)] });
  expect(answered.exec.payload.status, JSON.stringify(answered)).toBe("opening_stored");
  expect((await env.book(args)).dry.payload.review_reason).toBeUndefined();
});

it("W5 b partial history at the next opening preserves the USD previously confirmed", async () => {
  const env = tool("revaluation", start("fifo", null, [deposit("2026-01-15", 90), deposit("2026-03-03", 500, 8902)]));
  const rows = [twinDeposit(at("2026-01-15"), 90), twinConversion(at("2026-01-16"), "EUR", 90, 100), twinDeposit(at("2026-03-03"), 500)];
  for (const [from, through] of [["2026-01-01", basis.as_of], ["2026-02-15", mar]] as const) {
    const result = await env.book({ ...input({ source: "csv", from, through }, [], rows), mode: "opening", as_of: through, expected_usd_holding: 100, carrying_eur: 90 });
    expect(result.exec.payload, JSON.stringify(result)).toMatchObject({ status: "opening_stored", usd_amount: 100 });
  }
});

it("W5 a a new ticker alone cannot invalidate confirmed earlier lots", async () => {
  const h = history(1, 10000, 9000, [{ ...hand(8960, "2026-01-20", posting(1550, 420), posting(1020, -420, 71)), title: "Other SAP" }]);
  const rows = [order("2026-03-10", "AMD", 100)];
  expect((await h.call({ ...reading(rows, mar, "csv"), cost_basis: basis })).created).toHaveLength(1);
  const next = await h.call(reading([...rows, order("2026-04-15", "SAP", 100)]));
  expect(next.created, next.text).toHaveLength(1);
});

it("W5 a ordinary input VAT is silent on a supplier invoice naming Lightyear", async () => {
  const entry = { ...hand(8901, "2026-03-16", posting(5000, 50), posting(1510, 12), posting(2110, -62)), title: "Lightyear software" };
  const env = tool("distributions", start("fifo", 0, [entry]));
  (await env.api.readonly.getAccounts()).push({ id: 2110, account_type_est: "Kohustised" }, { id: 5000, account_type_est: "Kulud" }, { id: 1510, account_type_est: "Varad", name_est: "Sisendkäibemaks" });
  const result = await env.book(reading([twinIncome(at("2026-03-14"), "Interest", "EUR", 5)], mar));
  expect(result.dry.payload.needs_decision ?? []).toEqual([]);
  expect(env.created[0]?.postings).toEqual([posting(1120, 5), posting(8400, -5)]);
});

it("a minor 7: frequency gives a working retry after the valuation already reached the books", async () => {
  const base = start("fifo", 10000), env = tool("revaluation", base), data = reading([], mar);
  const args = { ...data, mode: "revalue", as_of: mar, expected_usd_holding: 100 };
  env.api.journals.get.mockRejectedValueOnce(new Error("timeout"));
  await env.book(args);
  expect(factsOf("unfinished")).toHaveLength(1);
  expect(env.created[0]!.postings).toEqual(expect.arrayContaining([posting(1120, -10), posting(8500, 10)]));
  env.ledger.get(9001)!.registered = true;
  const freq = setupPoolTool<Payload>("save_lightyear_booking_frequency", { broker_account: 1120, lightyear_account: "TESTACCT1" },
    { journals: [...env.ledger.values()], store: env.store });
  const save = () => freq.run({ frequency: "monthly", effective_from: "2026-04-01" });
  const retry = await env.run({ ...args, dry_run: true });
  expect(retry.payload.status).toBe("already_booked");
  expect(retry.payload.plan_handle).toBeUndefined();
  const held = await save();
  expect(held.payload.error_code).toBe("lightyear_write_unfinished");
  expect(held.payload.error).toContain("book_lightyear_distributions");
  const before = structuredClone(env.ledger), income = tool("distributions", { ...base, env });
  await income.book(data);
  expect(income.ledger).toEqual(before);
  expect(factsOf("unfinished")).toHaveLength(0);
  expect((await save()).result.isError).toBeFalsy();
});

it.each([1510, 1200])("W5 a credit note with asset %i is no conversion", async account => {
  start("fifo", 0);
  const entry = { ...hand(8901, "2026-03-16", posting(account, -12), posting(5000, -50), posting(2110, 62)), document_number: "CN-2026-03", title: "Credit note" };
  const env = setupPoolTool<Payload>("save_lightyear_booking_frequency", { broker_account: 1120, lightyear_account: "TESTACCT1" }, { journals: [entry] });
  (await env.api.readonly.getAccounts()).push({ id: 2110, account_type_est: "Kohustised" }, { id: 5000, account_type_est: "Kulud" }, { id: account, account_type_est: "Varad" });
  expect((await env.run({ frequency: "monthly", effective_from: "2026-03-01" })).result.isError).toBeFalsy();
});
