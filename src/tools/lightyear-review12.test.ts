import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { forgetBooks, freshBooks, type Payload } from "../__fixtures__/lightyear-books.js";
import { poolOpening, rateFetch, setupPoolTool, type PoolToolEnv } from "../__fixtures__/lightyear-pool-harness.js";
import { twinDeposit, twinConversion, twinIncome, twinOrder, twinRows, type Twin } from "../__fixtures__/lightyear-twin.js";
import { lightyearStatementCsv } from "../__fixtures__/lightyear-rows.js";
import { factsOf } from "../lightyear/account-facts.js";
import { costMethodPeriods, storedPeriods } from "../lightyear/cost-method-periods.js";
import type { Journal } from "../types/api.js";

vi.mock("../bounded-read.js", async () => ({ ...await vi.importActual<typeof import("../bounded-read.js")>("../bounded-read.js"), readFileCapped: vi.fn() }));
vi.mock("../file-validation.js", () => ({ resolveFileInput: vi.fn() }));
vi.mock("../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));
beforeEach(() => {
  freshBooks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-10-31T12:00:00Z"));
  vi.mocked(resolveFileInput).mockImplementation(async path => ({ path }));
});
afterEach(forgetBooks);

const mar = "2026-03-31", apr = "2026-04-30", time = (day: string) => "2026-" + day + "T10:00:00Z";
const scope = { lightyear_account: "TESTACCT1", broker_account: 1120 };
const defaults = {
  trades: { investment_account: 1550, fee_account: 8335, gain_loss_account: 8330, loss_account: 8335, fx_account: 8500, reporting_method: "efs_fair_value" },
  distributions: { income_account: 8320, tax_account: 8610 }, fx_revaluation: { fx_account: 8500 },
};
const sign = { complete_statement_confirmed: true, balances_and_fees_reconciled: true, reconciliation_id: "TEST" };
const posting = (accounts_id: number, amount: number) => ({ accounts_id, amount: Math.abs(amount), type: amount < 0 ? "C" : "D" });
const hand = (effective_date: string, amounts: Record<number, number>, more: Partial<Journal> = {}): Journal => ({ id: 8960, document_number: "KD-7", operation_type: "ENTRY", effective_date, registered: true, is_deleted: false,
  postings: Object.entries(amounts).map(([id, amount]) => posting(+id, amount)), ...more } as unknown as Journal);
const fx = (as_of: string, expected_usd_holding: number) => ({ as_of, expected_usd_holding });
const opening = (as_of: string) => ({ ...fx(as_of, 0), mode: "opening" });
const drop = (as_of: string) => ({ as_of, mode: "drop", file_path: undefined, statement_exported_on: undefined });
const gains = "/tmp/CapitalGainsStatement-gains,FIFO.csv";

function books(usd = 10000, journals: Journal[] = [], start = poolOpening(usd, usd * .9, "1.111111", "2026-02-28"), rates = {}) {
  let env: PoolToolEnv<Payload> | undefined;
  async function call(name: keyof typeof defaults, rows: Twin[], args: Record<string, unknown>, through = apr) {
    vi.mocked(readFileCapped).mockImplementation(async path => Buffer.from(path === gains ? [
      "Date,Ticker,Name,ISIN,Country,Asset Class,Fees (EUR),Quantity,Cost Basis (EUR),Proceeds (EUR),Capital Gains (EUR)",
      "10/04/2026 10:00:00,SAP,SAP,DE0007164600,Germany,equity,0,1,150.00,170.00,20.00",
      "13/04/2026 14:01:00,VWCE,VWCE,IE00BK5BQT80,Ireland,equity,0,1,150.00,155.00,5.00",
    ].join("\n") : lightyearStatementCsv(twinRows(rows))));
    env = setupPoolTool<Payload>("book_lightyear_" + name, { ...scope, lightyear_account: start.lightyear_account, ...defaults[name] }, {
      fetch: rateFetch("1.25", rates), journals, ...(env ? { store: env.store } : { pool: [start] }),
    });
    for (const account of await env.api.readonly.getAccounts()) account.account_type_est = account.id < 2000 ? "Varad" : "Tulud";
    const { dry, exec } = await env.book({ file_path: "/tmp/AccountStatement-LY-" + start.lightyear_account + "-2026-02-15_" + through + "_en.csv", statement_exported_on: "2026-10-31", ...args });
    journals = [...env.ledger.values()].map(row => ({ ...row, registered: true }));
    return { dry: dry.payload, result: exec.payload, created: env.created, journals };
  }
  return call;
}
const answer = (dry: Payload, key: string) => {
  const q = dry.needs_decision?.find(q => q.code === "lightyear_own_entry");
  expect(q?.rows, JSON.stringify(dry)).toContainEqual(expect.objectContaining({ reference: expect.stringContaining(key) }));
  return { own_entries: [{ journal_id: q!.journal_id, question_id: q!.question_id, books: [key] }] };
};


const amd = (day: string, count = 1) => twinOrder(time(day), "Buy", "AMD", count, 100);
const lots = (quantity: number, cost: number) => ({ cost_basis: { ...sign, method: "fifo", as_of: mar,
  lots: [{ reference: "AMD", acquired_on: "2026-03-10", isin: "US0079031078", quantity: String(quantity), carrying_cents: cost * 100 }] } });
function postings(created: { postings?: unknown[] }[], expected: Record<number, number>) {
  const lines = Object.entries(expected).map(([id, value]) => posting(+id, value));
  expect(created).toHaveLength(1);
  expect(created[0]!.postings).toHaveLength(lines.length);
  expect(created[0]!.postings).toEqual(expect.arrayContaining(lines));
}

it.each([81, 90, 180])("a2 b2 c2 confirm lots again after a journal changes from EUR %i", async original => {
  const count = original === 180 ? 2 : 1, total = 90 * count, rows = [amd("03-10", count)];
  const entry = (cost: number) => hand("2026-03-10", cost === total ? { 1550: cost, 1120: -total } : { 1550: cost, 1120: -total, 8500: total - cost });
  const call = books(count * 10000, [entry(original)]), key = "OR-20260310T100000-BUY-USD-AMD-" + count;
  const ask = await call("trades", rows, {}, mar);
  const saved = await call("trades", rows, { ...answer(ask.dry, key), ...lots(count, original) }, mar);
  expect(factsOf("lots")[0]?.lots[0]?.carrying_cents, JSON.stringify(saved.dry)).toBe(original * 100);
  saved.journals.find(j => j.id === 8960)!.postings = entry(80 * count).postings;
  rows.push(twinOrder(time("04-15"), "Sell", "AMD", count, count === 1 ? 120 : 110));
  const owner = answer((await call("distributions", rows, {})).dry, key);
  if (original === 81) await call("distributions", rows, owner);
  const args = original === 81 ? {} : owner;
  const held = await call("trades", rows, args);
  expect(held.created).toEqual([]);
  expect(JSON.stringify(held.dry)).toMatch(/confirm.*lots/i);
  const result = await call("trades", rows, { ...args, ...lots(count, 80 * count) });
  postings(result.created, { 1120: 80 * count + 16, 1550: -80 * count, 8330: -16 });
  expect(result.result.cost_basis?.closing_lots).toEqual([]);
});

it.each(["03-02", "03-10"])("a3 b5 c4 replacement on %s invalidates the checkpoint within the plan", async day => {
  const call = books(20000, [hand("2026-" + day, { 1550: 80, 8500: 20, 1120: -100 })]), rows = [amd(day)];
  const ask = await call("trades", rows, {}, mar);
  const owner = answer(ask.dry, "OR-2026" + day.replace("-", "") + "T100000-BUY-USD-AMD-1");
  expect(JSON.stringify((await call("trades", rows, owner, mar)).dry)).toMatch(/payment/i);
  // The EUR 20 loss includes a EUR 10 revaluation of the USD left that day.
  owner.own_entries[0]!.books.push("FX:2026-" + day);
  await call("trades", rows, owner, mar);
  const saved = await call("fx_revaluation", rows, fx(mar, 100), mar);
  expect(saved.result.status).toBe("checkpoint_recorded");
  saved.journals.find(j => j.id === 8960)!.is_deleted = true;
  expect((await call("fx_revaluation", rows, drop("2026-" + day))).result.status).toBe("dropped");
  rows.push(amd(day === "03-02" ? "04-14" : "04-15"));
  const held = await call("trades", rows, {});
  postings(held.created, { 1550: 80, 8500: 10, 1120: -90 });
  expect(JSON.stringify(held.dry)).toMatch(/revalue|valuation.*changed/i);
  postings((await call("fx_revaluation", rows, fx(mar, 100))).created, { 8500: 10, 1120: -10 });
  postings((await call("trades", rows, {})).created, { 1550: 80, 1120: -80 });
});

it.each([true, false])("b3 backdated valuation requires renewed start even if answered (%s)", async respond => {
  const call = books(0, [hand("2026-03-01", { 1120: 90, 1020: -90 })]);
  const rows = [twinDeposit(time("03-01"), 90), twinConversion(time("03-02"), "EUR", 90, 100)];
  const start = { ...fx(mar, 100), mode: "opening", carrying_eur: 90 };
  const saved = await call("fx_revaluation", rows, start, mar);
  expect(saved.result.status).toBe("opening_stored");
  saved.journals.push(hand(mar, { 8500: 10, 1120: -10 }, { id: 9010 }));
  const probe = await call("fx_revaluation", rows, fx(apr, 100));
  expect(probe.created).toEqual([]);
  const q = probe.dry.needs_decision?.find(q => q.journal_id === 9010);
  expect(q).toBeDefined();
  if (respond) expect((await call("fx_revaluation", rows, { ...fx(apr, 100), own_entries: [{ journal_id: 9010, question_id: q!.question_id, books: [] }] })).created).toEqual([]);
  expect(JSON.stringify(probe.dry)).toMatch(/confirm.*start/i);
  expect((await call("fx_revaluation", rows, { ...start, carrying_eur: 80 })).result.status).toBe("opening_stored");
  expect((await call("fx_revaluation", rows, fx(apr, 100))).result).toMatchObject({ status: "checkpoint_recorded", carrying_eur: 80 });
});

it("S8 assigning a backdated journal to tomorrow's purchase removes it from the start", async () => {
  const call = books(20000, [hand("2026-04-01", { 1120: -90, 1550: 90 })]);
  const saved = await call("fx_revaluation", [], { ...fx(mar, 200), mode: "opening", carrying_eur: 180 }, mar);
  expect(saved.result.status).toBe("opening_stored");
  saved.journals.find(j => j.id === 8960)!.effective_date = mar;
  const rows = [amd("04-01"), amd("04-20")];
  const probe = await call("trades", rows, {});
  expect(probe.created).toEqual([]);
  const assigned = answer(probe.dry, "OR-20260401T100000-BUY-USD-AMD-1");
  postings((await call("trades", rows, assigned)).created, { 1550: 80, 8500: 10, 1120: -90 });
});

it("S8 a backdated draft assigned to a later purchase must register before valuation", async () => {
  const call = books(20000), args = fx(apr, 100), rows = [amd("04-01")];
  const saved = await call("fx_revaluation", [], { ...fx(mar, 200), mode: "opening", carrying_eur: 180 }, mar);
  saved.journals.push(hand(mar, { 1120: -90, 1550: 90 }, { id: 9010, registered: false }));
  const value = async (registered: boolean) => {
    const ask = await call("fx_revaluation", rows, args);
    ask.journals.find(j => j.id === 9010)!.registered = registered;
    return call("fx_revaluation", rows, { ...args, ...answer(ask.dry, "OR-20260401T100000-BUY-USD-AMD-1") });
  };
  const held = await value(false);
  expect(held.created).toEqual([]);
  expect(held.dry).toMatchObject({ review_reason: { code: "usd_pool_event_unregistered" } });
  postings((await value(true)).created, { 8500: 10, 1120: -10 });
});

it("b6 the owner can separate residual EUR when opening over hand entries", async () => {
  // The February USD 100 cost EUR 90. The March purchase uses EUR 80, leaving EUR 10 at zero USD.
  const call = books(10000, [
    hand("2026-02-16", { 1120: 90, 1020: -90 }, { id: 8959, operation_type: "TRANSACTION", document_number: "DEP-1" }),
    hand("2026-03-10", { 1120: -80, 1550: 80 }),
    hand("2026-03-13", { 1120: 80, 8320: -80 }, { id: 8961 }),
  ]);
  const rows = [twinDeposit(time("02-16"), 90), twinConversion(time("02-17"), "EUR", 90, 100),
    amd("03-10"), twinIncome(time("03-13"), "Dividend", "USD", 100)];
  const saved = await call("fx_revaluation", rows, { mode: "opening", ...fx(mar, 100), carrying_eur: 90, residual_eur: 10 }, mar);
  expect(saved.dry).toMatchObject({ books_carrying_value: 90, carrying_value_difference: 0 });
  expect(saved.result.status).toBe("opening_stored");
  expect(JSON.stringify(saved.dry)).toContain("10.00 EUR");
  postings((await call("trades", [...rows, amd("04-15")], {})).created, { 1550: 80, 1120: -80 });
});

it("a minor: revaluation saves the answer using the hand number", async () => {
  const call = books(10000, [hand(mar, { 8500: 10, 1120: -10 })]);
  const ask = await call("fx_revaluation", [], fx(mar, 100));
  const saved = await call("fx_revaluation", [], { ...fx(mar, 100), ...answer(ask.dry, "FX:" + mar) });
  expect(saved.result).toMatchObject({ status: "already_booked", document_number: expect.stringContaining("KD-7") });
  expect(factsOf("answer")[0]?.books).toEqual(["FX:" + mar]);
});

it.each([[1, true], [9.98, true], [9.99, false], [10, false]])("reports a hand valuation of EUR %s that misses the rate of its day", async (amount, isOff) => {
  const call = books(10000, [hand(mar, { 8500: amount, 1120: -amount })]), rows = [amd("04-15")];
  const ask = await call("fx_revaluation", [], fx(mar, 100));
  const saved = await call("fx_revaluation", [], { ...fx(mar, 100), ...answer(ask.dry, "FX:" + mar) });
  expect(saved.result.status).toBe("already_booked");
  const again = await call("fx_revaluation", [], fx(mar, 100)), text = JSON.stringify(again.dry.warnings ?? []);
  expect(again.dry).toMatchObject({ status: "already_booked", note: isOff ? expect.stringContaining("at another value") : "The USD is already valued for this date." });
  if (isOff) expect(text).toContain(`by -${amount.toFixed(2)} EUR on 2026-03-31, but the ECB rate of that day gives -10.00 EUR (difference -${(10 - amount).toFixed(2)} EUR)`);
  else expect(text).not.toContain("the ECB rate of that day gives");
  // The posted amount stays the basis of later purchases.
  const bought = await call("trades", rows, {});
  const miss = Number((10 - amount).toFixed(2));
  postings(bought.created, miss ? { 1550: 80, 8500: miss, 1120: -(80 + miss) } : { 1550: 80, 1120: -80 });
});

it("a minor: dropping a deleted hand valuation leaves the other answer for the day intact", async () => {
  const call = books(10000, [hand(mar, { 1120: -10, 8500: 10 }), hand(mar, { 1120: 5, 8400: -5 }, { id: 8961 })]);
  const rows = [twinIncome(time("03-31"), "Interest", "EUR", 5), amd("04-15")];
  const first = await call("distributions", rows, {});
  const own_entries = first.dry.needs_decision!.map(({ journal_id, question_id }) => ({
    journal_id, question_id, books: [journal_id === 8960 ? "FX:" + mar : "IN-20260331T100000-INTEREST-EUR"],
  }));
  const saved = await call("distributions", rows, { own_entries });
  saved.journals.find(j => j.id === 8960)!.is_deleted = true;
  expect((await call("fx_revaluation", [], drop(mar))).result.status).toBe("dropped");
  postings((await call("trades", rows, {})).created, { 1550: 80, 8500: 10, 1120: -90 });
});

it("b minor: register a monthly fee draft before a new start even without a broker posting", async () => {
  const call = books(20000, [], poolOpening(20000, 17000, "1.17647", "2026-02-28"));
  const rows = [twinConversion(time("03-30"), "USD", 100, 85, .35)];
  const first = await call("trades", rows, { monthly_mixed: { ...sign, month: "2026-03" } });
  postings(first.created, { 8335: .30, 8500: -.30 });
  first.journals.find(j => j.id === 9001)!.registered = false;
  const args = { mode: "opening", ...fx(mar, 100), carrying_eur: 85 };
  const held = await call("fx_revaluation", rows, args);
  expect(held.dry).toMatchObject({ status: "review", review_reason: { code: "usd_pool_event_unregistered" } });
  expect((await call("fx_revaluation", rows, args)).result.status).toBe("opening_stored");
});

it("b8 a FIFO report sale after weighted average establishes FIFO after local loss", async () => {
  const file = (days: string) => ({ file_path: "/tmp/AccountStatement-LY-TESTACCT1-" + days + "_en.csv" });
  const start = poolOpening(0, 0, "1", "2025-11-30");
  const call = books(0, [hand("2025-11-29", { 1120: 301, 1020: -301 }, { id: 2, operation_type: "TRANSACTION" }),
    hand("2025-12-31", { 8400: 5, 2970: -5 }, { id: 1, title: "Aruandeperioodi tulemuse kinnitamine (periood: 01.01.2025-31.12.2025)", operation_type: "YEAR_CLOSING" })], start);
  const buy = twinOrder("2025-12-10T10:00:00Z", "Buy", "SAP", 2, 150, 1);
  const first = await call("trades", [buy], { ...file("2025-11-15_2025-12-31"), cost_basis: { ...sign, method: "weighted_average", as_of: start.as_of, lots: [] } });
  expect(first.created).toHaveLength(1);
  await call("distributions", [], file("2025-12-15_2026-01-31"));
  const sale = twinOrder(time("04-10"), "Sell", "SAP", 1, 170);
  const second = await call("trades", [sale], { ...file("2026-01-01_2026-04-30"), capital_gains_file: gains,
    capital_gains_method_change: { from: "weighted_average", reason: "Reflect actual order of disposals", comparatives_considered: true } });
  expect(second.created, JSON.stringify(second.dry)).toHaveLength(1);
  expect(storedPeriods().map(x => x.method)).toEqual(["weighted_average", "fifo"]);
  costMethodPeriods.replace([]);
  const after = books(0, second.journals, start);
  const recovered = await after("fx_revaluation", [buy, sale], { ...opening("2026-04-10"), ...file("2025-11-15_2026-04-30") });
  expect(recovered.result.status).toBe("opening_stored");
  const next = twinOrder(time("04-15"), "Sell", "SAP", 1, 170, 1);
  const sold = await after("trades", [sale, next], { cost_basis: { ...sign, method: "fifo", as_of: "2026-04-10",
    lots: [{ isin: "DE0007164600", reference: "OPEN", acquired_on: "2025-12-10", quantity: "1", carrying_cents: 15000 }] } });
  postings(sold.created, { 1120: 169, 8335: 1, 1550: -150, 8330: -20 });
});
