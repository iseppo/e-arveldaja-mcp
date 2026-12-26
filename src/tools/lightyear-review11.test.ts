import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { saveLightyearBookingFrequency } from "../accounting-rules.js";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { forgetBooks, freshBooks, type Payload } from "../__fixtures__/lightyear-books.js";
import { poolOpening, rateFetch, setupPoolTool, type PoolToolEnv } from "../__fixtures__/lightyear-pool-harness.js";
import { twinConversion, twinIncome, twinOrder, twinRows, type Twin } from "../__fixtures__/lightyear-twin.js";
import { lightyearStatementCsv } from "../__fixtures__/lightyear-rows.js";
import { accountFacts, factsOf } from "../lightyear/account-facts.js";
import { withDigest } from "../lightyear/numbers.js";
import { monthReference } from "../lightyear/movement-key.js";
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
const monthly = (month: string) => ({ monthly_mixed: { month, ...sign } });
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

it("a5 asks about a copied number from another account before booking the monthly purchase", async () => {
  const old = hand(mar, { 1550: 151, 1121: -151 });
  const number = withDigest("LY:" + monthReference("OTHER", "2026-03", ["OR-20260310T100000-BUY-EUR-SAP-1"]), mar, old.postings!, () => true);
  const call = books(0, [hand(apr, { 1550: 171, 1120: -171 }, { document_number: number })]);
  const rows = [twinOrder(time("04-15"), "Buy", "SAP", 1, 171)], args = monthly("2026-04");
  const first = await call("trades", rows, args);
  expect(first.created).toEqual([]);
  const second = await call("trades", rows, { ...args, ...answer(first.dry, "OR-20260415T100000-BUY-EUR-SAP-1") });
  expect(second.created).toEqual([]);
  expect(factsOf("answer")[0]?.books).toEqual(["OR-20260415T100000-BUY-EUR-SAP-1"]);
});

it.each([false, true])("a5 c4 keeps a monthly conversion with zero broker net after a late order or valuation (%s)", async retro => {
  saveLightyearBookingFrequency({ lightyear_account: "TESTACCT1", frequency: "monthly", effective_from: "2026-03-01" });
  const call = retro ? books(10100) : books(20000, [], poolOpening(20000, 17000, "1.17647", "2026-02-28"));
  const rows = retro ? [twinConversion(time("04-14"), "USD", 100, 90, .35), twinConversion(time("04-16"), "USD", 1, .9)]
    : [twinConversion(time("03-30"), "USD", 100, 85, .35)];
  const args = monthly(retro ? "2026-04" : "2026-03"), fee = retro ? .32 : .30;
  const first = await call("trades", rows, args);
  expect(first.created, JSON.stringify(first.dry)).toMatchObject([{ postings: expect.arrayContaining([posting(8335, fee), posting(8500, -fee)]) }]);
  if (retro) expect((await call("fx_revaluation", rows, fx(mar, 101))).created).toMatchObject([{ postings: expect.arrayContaining([posting(1120, -10.1), posting(8500, 10.1)]) }]);
  else rows.push(twinOrder(time("03-31"), "Buy", "SAP", 1, 151, 0, time("04-10")));
  const again = await call("trades", rows, args);
  expect(again.created).toEqual([]);
  expect(JSON.stringify(again.dry)).toMatch(/partly booked.*own_entries/i);
  const missing = retro ? "CN-20260416T100000-CONVERSION-USD-EUR" : "OR-20260331T100000-BUY-EUR-SAP-1";
  again.journals.push(retro ? hand("2026-04-16", { 1120: 10.1, 8500: -10.1 }) : hand(mar, { 1550: 151, 1120: -151 }));
  const ask = await call("distributions", rows, {});
  await call("distributions", rows, answer(ask.dry, missing));
  expect(factsOf("answer")[0]?.books).toEqual([missing]);
  const closed = await call("trades", rows, args);
  expect(closed.created).toEqual([]);
  expect(closed.dry.error).toBeUndefined();
  expect(closed.dry.duplicates_skipped).toBe(2);
});

it("b7 matches the broker reference of a journal already present at the start", async () => {
  const call = books(0, [hand(mar, { 1120: 8, 8400: -8 }, { document_number: "LY:IN-1234567" })], poolOpening(0, 0, "1", mar));
  const interest = twinIncome(time("04-01"), "Interest", "EUR", 8);
  interest.rows[0]![1] = "IN-1234567";
  const first = await call("distributions", [interest], {});
  expect(first.created).toEqual([]);
  const second = await call("distributions", [interest], answer(first.dry, "IN-20260401T100000-INTEREST-EUR"));
  expect(second.created).toEqual([]);
  expect(factsOf("answer")[0]?.books).toEqual(["IN-20260401T100000-INTEREST-EUR"]);
});

it("b6 includes a hand valuation across two asset accounts", async () => {
  const call = books(10000, [hand(mar, { 1120: -10, 1020: -20, 8500: 30 })]);
  const first = await call("fx_revaluation", [], fx(apr, 100));
  expect(first.created).toEqual([]);
  const after = await call("fx_revaluation", [], { ...fx(apr, 100), ...answer(first.dry, "FX:" + mar) });
  expect(after.result).toMatchObject({ status: "checkpoint_recorded", carrying_eur: 80, fx_amount: 0 });
});

it("a10 waits for a deleted hand valuation and uses it after restoration", async () => {
  const call = books(10000, [hand(mar, { 1120: -10, 8500: 10 })]);
  const first = await call("distributions", [], {}, mar);
  const saved = await call("distributions", [], answer(first.dry, "FX:" + mar), mar);
  expect(factsOf("answer")[0]?.books).toEqual(["FX:" + mar]);
  saved.journals.find(j => j.id === 8960)!.is_deleted = true;
  const rows = [twinOrder(time("04-15"), "Buy", "MSFT", 1, 100)];
  const held = await call("trades", rows, {});
  expect(held.created).toEqual([]);
  expect(JSON.stringify(held.dry)).toMatch(/restore|revalue|drop/i);
  held.journals.find(j => j.id === 8960)!.is_deleted = false;
  expect((await call("trades", rows, {})).created).toMatchObject([{ postings: [posting(1550, 80), posting(1120, -80)] }]);
});

it.each([100, 200])("a10 c5 reopens an April checkpoint after dropping March on USD %i", async usd => {
  const call = books(usd * 100, [], undefined, usd === 200 ? { [apr]: "1.20" } : {});
  const rows = usd === 200 ? [twinConversion(time("04-14"), "EUR", 90.32, 100, .32)] : [];
  const first = await call("fx_revaluation", [], fx(mar, usd), mar);
  expect(first.created).toHaveLength(1);
  if (rows.length) await call("trades", rows, {});
  const args = fx(apr, rows.length ? 300 : 100);
  const check = await call("fx_revaluation", rows, args);
  expect(check.result).toMatchObject({ status: "checkpoint_recorded" });
  check.journals.find(j => j.effective_date === mar)!.is_deleted = true;
  expect((await call("fx_revaluation", [], drop(mar))).result.status).toBe("dropped");
  const again = await call("fx_revaluation", rows, args);
  expect(again.created, JSON.stringify(again.dry)).toMatchObject([{ postings: [posting(8500, usd / 10), posting(1120, -usd / 10)] }]);
  expect((await call("fx_revaluation", rows, args)).dry.status).toBe("already_booked");
});

it("c5 a zero valuation can itself be withdrawn", async () => {
  const call = books(0);
  expect((await call("fx_revaluation", [], fx(mar, 0))).result.status).toBe("checkpoint_recorded");
  expect((await call("fx_revaluation", [], drop(mar))).result.status).toBe("dropped");
  expect(factsOf("valuation")).toEqual([]);
});

it.each([true, false])("a/c minor drop follows the owner's answer, not the document number (renamed %s)", async renamed => {
  const call = books();
  const created = await call("fx_revaluation", [], fx(mar, 100), mar);
  const journal = created.journals.find(j => j.effective_date === mar)!;
  if (renamed) journal.document_number = "Manual";
  else {
    journal.is_deleted = true;
    created.journals.push({ ...journal, id: 9500, is_deleted: false, effective_date: apr });
  }
  const first = await call("distributions", [], {});
  const key = "FX:" + (renamed ? mar : apr);
  await call("distributions", [], answer(first.dry, key));
  expect(factsOf("answer")[0]?.books).toEqual([key]);
  const withdrawn = await call("fx_revaluation", [], drop(mar));
  expect(withdrawn.dry.status).toBe(renamed ? "review" : "would_drop");
  if (renamed) expect(JSON.stringify(withdrawn.dry)).toMatch(/delete/i);
  else expect(withdrawn.result.status).toBe("dropped");
  expect((await call("fx_revaluation", [], fx(renamed ? mar : apr, 100))).dry.status).toBe("already_booked");
});

it("a/c minor an answered dividend leaves no phantom valuation", async () => {
  const call = books(10000, [hand("2026-03-02", { 1120: 8, 8320: -8 })]);
  const rows = [twinIncome(time("03-02"), "Dividend", "USD", 10)];
  const first = await call("distributions", rows, {});
  const saved = await call("distributions", rows, answer(first.dry, "IN-20260302T100000-DIVIDEND-USD-AMD"));
  expect(saved.created).toEqual([]);
  expect(JSON.stringify(saved.dry)).not.toContain("FX:2026-03-02");
  expect((await call("fx_revaluation", rows, fx(mar, 110))).result).toMatchObject({ carrying_eur: 98, target_eur: 88 });
});

it("a minor even an empty income reading needs a reviewed plan to save it", async () => {
  const env = setupPoolTool<Payload>("book_lightyear_distributions", { ...scope, ...defaults.distributions }, { pool: [poolOpening(0, 0, "1", "2026-02-28")] });
  vi.mocked(readFileCapped).mockResolvedValue(Buffer.from(lightyearStatementCsv([])));
  const args = { file_path: "/tmp/AccountStatement-LY-TESTACCT1-2026-02-15_2026-03-31_en.csv", statement_exported_on: "2026-10-31" };
  expect((await env.run({ ...args, dry_run: false })).payload.category).toBe("plan_handle_required");
  expect(factsOf("reading")).toEqual([]);
  const { dry } = await env.book(args);
  expect(dry.payload.plan_handle).toBeDefined();
  expect(factsOf("reading")).toMatchObject([{ covered_through: mar }]);
});

it("b8 recovers weighted average after a FIFO purchase from the journals alone", async () => {
  const journal = (date: string, title: string, amounts: Record<number, number>, id: number) =>
    hand(date, amounts, { id, title, document_number: "LY:OR-" + id });
  const call = books(0, [
    journal("2025-12-10", "Lightyear Buy: 2 SAP (FIFO) [efs_fair_value]", { 1550: 300, 8335: 1, 1120: -301 }, 12),
    journal("2026-03-16", "Lightyear Sell: 1 SAP (kaalutud keskmine)", { 1120: 159, 8335: 1, 1550: -150, 8330: -10 }, 13),
  ]);
  const as_of = "2026-03-16";
  expect((await call("fx_revaluation", [], opening(as_of))).result.status).toBe("opening_stored");
  const sale = twinOrder(time("04-15"), "Sell", "SAP", 1, 170, 1);
  const sold = await call("trades", [sale], { cost_basis: { ...sign, method: "weighted_average", as_of,
    lots: [{ acquired_on: "2025-12-10", reference: "OPEN", isin: "DE0007164600", quantity: "1", carrying_cents: 15000 }] } });
  expect(sold.created, JSON.stringify(sold.dry)).toMatchObject([{ postings: expect.arrayContaining([posting(1120, 169), posting(8335, 1), posting(1550, -150), posting(8330, -20)]) }]);
});

it("b9a binds 4500 journals to one opening plan", async () => {
  const journals = Array.from({ length: 4500 }, (_, id) => hand("2026-03-01", { 1550: 150, 1120: -150 }, {
    id: id + 1, document_number: "LY:OR-20260301T" + String(100000 + id) + "-BUY-EUR-VWCE-1 #0123456789ab",
  }));
  const call = books(0, journals);
  const stored = await call("fx_revaluation", [], opening(mar));
  expect(stored.result, JSON.stringify(stored.dry).slice(0, 500)).toMatchObject({ status: "opening_stored", usd_amount: 0 });
});

it.each([
  { count: 2984, lightyear_account: "TEST01", ticker: "SAP", proceeds: 170 },
  { count: 2950, lightyear_account: "TESTACCT1", ticker: "VWCE", proceeds: 155 },
])("a11 b9b a new start frees $count prior report costs and the next sale can reserve a write", async ({ count, lightyear_account, ticker, proceeds }) => {
  const account = { ...scope, lightyear_account, broker_dimension_id: null };
  const call = books(0, [], poolOpening(0, 0, "1", "2026-02-28", account));
  await call("distributions", [], {});
  accountFacts.upsert(Array.from({ length: count }, (_, i) => ({ ...account, kind: "sale_cost" as const, day: "2026-03-01",
    key: "OR-20260301T" + String(100000 + i) + "-SELL-EUR-" + ticker + "-1", method: "fifo" as const, cost_cents: 15000 })));
  expect(factsOf("sale_cost")).toHaveLength(count);
  const stored = await call("fx_revaluation", [], opening(mar));
  expect(stored.result.status, JSON.stringify(stored.dry)).toBe("opening_stored");
  expect(factsOf("sale_cost")).toHaveLength(0);
  const order = twinOrder(ticker === "SAP" ? time("04-10") : "2026-04-13T14:01:00Z", "Sell", "SAP", 1, proceeds);
  if (ticker === "VWCE") order.rows[0]!.splice(2, 2, ticker, "IE00BK5BQT80");
  const sale = await call("trades", [order], { capital_gains_file: gains });
  expect(sale.created, JSON.stringify(sale.dry)).toMatchObject([{ postings: expect.arrayContaining([posting(1120, proceeds), posting(1550, -150), posting(8330, 150 - proceeds)]) }]);
});
