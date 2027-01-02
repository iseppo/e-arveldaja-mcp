import { HttpError } from "../http-client.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileCapped } from "../bounded-read.js";
import { resolveFileInput } from "../file-validation.js";
import { lightyearStatementCsv } from "../__fixtures__/lightyear-rows.js";
import { poolOpening, POOL_KEY, rateFetch, setupPoolTool } from "../__fixtures__/lightyear-pool-harness.js";
import { twinConversion, twinDeposit, twinOrder, twinPages, twinRows } from "../__fixtures__/lightyear-twin.js";
import { factsOf, type AccountFact } from "../lightyear/account-facts.js";
import { planFeeMethod } from "../lightyear/fee-method.js";
import { baseNumber, withDigest } from "../lightyear/numbers.js";
import { compareWithBooks, simulateLightyearYear } from "../lightyear/rebuild.js";
import { savedShareMethods, shareMethodCheck } from "../reporting/share-method.js";
import { account } from "../__fixtures__/year-check.js";
import type { LightyearTradesPayload } from "./lightyear-investments.js";

vi.mock("../bounded-read.js", async () => ({ ...await vi.importActual<typeof import("../bounded-read.js")>("../bounded-read.js"), readFileCapped: vi.fn() }));
vi.mock("../file-validation.js", () => ({ resolveFileInput: vi.fn() }));
vi.mock("../progress.js", () => ({ reportProgress: vi.fn() }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));

const micro = "efs_micro_abridged_cost", fair = "efs_fair_value", isin = "US0079031078";
const scope = { lightyear_account: POOL_KEY.lightyear_account, broker_account: 1120, broker_dimension_id: null };
const basis = { method: "fifo", as_of: "2025-12-31", reconciliation_id: "OPEN", lots: [] as object[], complete_statement_confirmed: true, balances_and_fees_reconciled: true };
const change = (first_day: string, from = fair) => ({ from, first_day, reason: "The abridged report requires cost", owner_confirmed: true });
const gains = { capital_gains_file: "/tmp/CapitalGainsStatement-gains,FIFO.csv" };
type Refusal = LightyearTradesPayload & { error?: string; category?: string };

const tool = (facts: AccountFact[] = [poolOpening(0, 0, "1.25")]) => setupPoolTool<Refusal>("book_lightyear_trades", {
  investment_account: 1550, broker_account: 1120, fee_account: 8335, gain_loss_account: 8330, loss_account: 8335, fx_account: 8500, statement_exported_on: "2026-10-31",
}, { pool: facts, fetch: rateFetch("1.2500") });
/** Of `quantity` shares at 100 each, with a fee. */
const buy = (day: string, quantity = 1, fee = 1, currency = "EUR") => {
  const net = quantity * 100;
  return [`${day.slice(8)}/${day.slice(5, 7)}/2026 10:00:00`, "OR-B" + day.slice(5).replace("-", ""), "AMD", isin, "Buy", String(quantity), currency, "100", String(net + fee), "0", String(fee), String(net), "0"];
};
const sell = (day: string, quantity = 1, price = 120) =>
  [`${day.slice(8)}/${day.slice(5, 7)}/2026 10:00:00`, "OR-S" + day.slice(5).replace("-", ""), "AMD", isin, "Sell", String(quantity), "EUR", String(price), String(quantity * price), "0", "0", String(quantity * price), "0"];
const conversion = (day: string, currency: string, amount: number) => ["EUR", currency].map((ccy, index) => [
  `${day.slice(8)}/${day.slice(5, 7)}/2026 10:00:00`, "CN-" + day.slice(5).replace("-", ""), "", "", "Conversion", "0", ccy, "0",
  ...index ? [String(amount), "0.8", "0", String(amount)] : [(-amount * 0.8 - 0.3).toFixed(2), "1.25", "0.3", (-amount * 0.8).toFixed(2)], "0"]);
function load(...rows: string[][]) {
  vi.mocked(readFileCapped).mockImplementation(async path => Buffer.from(String(path).includes("CapitalGains")
    ? "Date,Ticker,Name,ISIN,Country,Fees (EUR),Quantity,Cost Basis (EUR),Proceeds (EUR),Capital Gains (EUR)\n" +
      `20/06/2026 10:00:00,AMD,AMD,${isin},US,0,1,100,120,20\n` : lightyearStatementCsv(rows)));
}
const line = (accounts_id: number, type: string, amount: number) => ({ accounts_id, type, amount });
const periods = () => factsOf("fee_method", scope)[0]?.periods;
const total = (env: ReturnType<typeof tool>, account: number) =>
  Math.round(env.created.flatMap(j => j.postings!).filter(p => p.accounts_id === account).reduce((sum, p) => sum + (p.type === "D" ? p.amount : -p.amount), 0) * 100) / 100;

beforeEach(() => { vi.mocked(resolveFileInput).mockImplementation(async input => ({ path: input })); });

describe("the owner's choice for purchase fees", () => {
  it.each([
    [micro, [line(1550, "D", 101), line(1120, "C", 101)], "purchase fee into the share's cost"],
    [fair, [line(1550, "D", 100), line(8335, "D", 1), line(1120, "C", 101)], "purchase fee into expenses"],
  ] as const)("books a fee with %s, and saves the choice only with the approved plan", async (reporting_method, postings, treatment) => {
    const env = tool();
    load(buy("2026-06-10"));
    const dry = await env.run({ reporting_method });
    expect(dry.payload.purchase_fee_method).toMatchObject({ status: "saved_on_execution", periods: [{ treatment, applies_from: "2026-01-01" }] });
    expect(periods()).toBeUndefined();
    const exec = await env.run({ reporting_method, dry_run: false, plan_handle: dry.payload.plan_handle });
    expect(exec.payload.purchase_fee_method?.status).toBe("saved");
    expect(env.created.map(j => j.postings)).toEqual([postings.map(p => expect.objectContaining(p))]);
    expect(periods()).toEqual([{ method: reporting_method, from: "2026-01-01" }]);

    // The next call need not repeat it, and says what it uses.
    load(buy("2026-06-10"), buy("2026-07-10"));
    const next = await env.book();
    expect(next.dry.payload).toMatchObject({ created: 1, reporting_method, purchase_fee_method: { status: "already_saved", note: expect.stringContaining(treatment) } });
    expect(env.created[1]!.postings).toEqual(postings.map(p => expect.objectContaining(p)));
  });

  it.each([[micro, 100.5, 19.5], [fair, 100, 20]])("a partial sale takes its share of the fee with %s", async (reporting_method, cost, gain) => {
    const env = tool();
    load(buy("2026-06-10", 2), sell("2026-06-20"));
    const { exec } = await env.book({ reporting_method, cost_basis: basis });
    expect(exec.payload.created, JSON.stringify(exec.payload)).toBe(2);
    expect(env.created[1]!.postings).toEqual([line(1120, "D", 120), line(1550, "C", cost), line(8330, "C", gain)].map(p => expect.objectContaining(p)));
    expect(exec.payload.cost_basis?.closing_lots).toMatchObject([{ quantity: "1", carrying_cents: reporting_method === micro ? 10050 : 10000 }]);
  });

  it("asks instead of assuming, and books nothing", async () => {
    const env = tool();
    load(buy("2026-06-10"), buy("2026-06-11", 1, 0));
    for (const args of [{}, { dry_run: false, plan_handle: "x" }]) {
      const { result, payload } = await env.run(args);
      expect(result.isError).toBe(true);
      expect(payload.plan_handle).toBeUndefined();
    }
    const { payload } = await env.run();
    expect(payload.category).toBe("lightyear_reporting_method");
    expect(payload.error).toMatch(/which annual report.*micro-enterprise abridged report.*into the share's price.*full report.*into expenses/);
    load(sell("2026-06-20"));
    expect((await env.run(gains)).payload.category).toBe("lightyear_reporting_method");
    expect((await env.run({ cost_basis: basis })).payload.category).toBe("lightyear_reporting_method");
    expect(env.create).not.toHaveBeenCalled();
    expect(periods()).toBeUndefined();
  });

  it("does not ask for what has no purchase fee, and such an entry decides nothing later", async () => {
    const env = tool();
    const sweep = (type: string, day: string, ticker: string, currency: string) => [`${day}/06/2026 10:00:00`, `OR-${type}${ticker}`, ticker, "IE00B3L10356", type, "50", currency, "1", "50", "0", "0", "50", "0"];
    load(...conversion("2026-06-09", "USD", 100), sweep("Buy", "10", "ICSUSSDP", "USD"), sweep("Buy", "10", "BRICEKSP", "EUR"), sweep("Sell", "11", "BRICEKSP", "EUR"), buy("2026-06-12", 1, 0));
    const { dry, exec } = await env.book({ skip_tickers: "none" });
    expect(dry.payload.fee_policy).toMatchObject({ trade_fee: "undecided" });
    expect(exec.payload.created, JSON.stringify(exec.payload)).toBe(4);
    expect(periods()).toBeUndefined();
    // Nor is a choice saved by a plan that does not use it.
    load(...conversion("2026-06-20", "USD", 100));
    const unused = await env.book({ reporting_method: fair });
    expect(unused.exec.payload.created, JSON.stringify(unused.exec.payload)).toBe(1);
    expect([unused.dry.payload.purchase_fee_method, periods()]).toEqual([undefined, undefined]);
    load(buy("2026-06-12", 1, 0), buy("2026-07-10"));
    const next = await env.book({ reporting_method: micro });
    expect(next.exec.payload.created, JSON.stringify(next.dry.payload)).toBe(1);
  });

  it("refuses a call that differs from the saved choice, naming both and the day", async () => {
    const env = tool();
    load(buy("2026-06-10"));
    await env.book({ reporting_method: micro });
    load(buy("2026-06-10"), buy("2026-07-10"));
    const { payload } = await env.run({ reporting_method: fair });
    expect(payload).toMatchObject({ category: "lightyear_reporting_method", mutation_occurred: false });
    for (const text of [micro, fair, "2026-01-01", "reporting_method_change"]) expect(payload.error).toContain(text);
    expect(payload.error).toContain("has used the choice yet, first_day is 2026-01-01");
    expect(env.create).toHaveBeenCalledOnce();
  });

  it("drops an approval when the choice was saved meanwhile", async () => {
    const env = tool();
    load(buy("2026-06-10"));
    const first = await env.run({ reporting_method: fair }), second = await env.run({ reporting_method: fair });
    await env.run({ reporting_method: fair, dry_run: false, plan_handle: first.payload.plan_handle });
    const late = await env.run({ reporting_method: fair, dry_run: false, plan_handle: second.payload.plan_handle });
    expect(JSON.stringify(late.payload)).toContain("plan_drift");
    expect(env.create).toHaveBeenCalledOnce();
  });

  it("an opening saved without the choice is asked once, and its lots keep their cost", async () => {
    const lot = { isin, reference: "OLD", acquired_on: "2025-11-30", quantity: "1", carrying_cents: 9000 };
    const env = tool([poolOpening(0, 0, "1.25"), { ...scope, kind: "lots", as_of: "2025-12-31", method: "fifo", reconciliation_id: "OPEN", lots: [lot] }]);
    load(sell("2026-06-20"));
    // The lots were approved without evidence here, so they are confirmed again below.
    const asked = await env.run();
    expect(asked.payload, JSON.stringify(asked.payload)).toMatchObject({ category: "lightyear_reporting_method" });
    load(buy("2026-06-10"), sell("2026-06-20"));
    const { exec } = await env.book({ reporting_method: micro, cost_basis: { ...basis, lots: [lot] } });
    expect(exec.payload.created, JSON.stringify(exec.payload)).toBe(2);
    expect(env.created[1]!.postings).toContainEqual(expect.objectContaining(line(1550, "C", 90)));
    expect(periods()).toEqual([{ method: micro, from: "2026-01-01" }]);
    expect(exec.payload.cost_basis?.closing_lots).toMatchObject([{ carrying_cents: 10100 }]);
  });
});

describe("a change of the choice", () => {
  const booked = async () => {
    const env = tool();
    load(buy("2026-06-10", 2));
    await env.book({ reporting_method: fair, cost_basis: basis });
    return env;
  };

  it("applies from its day, and sales use the cost of each lot", async () => {
    const env = await booked();
    load(buy("2026-06-10", 2), buy("2026-06-25"), buy("2026-07-10"), sell("2026-07-20", 4));
    const args = { reporting_method: micro, reporting_method_change: change("2026-07-01") };
    const dry = await env.run(args);
    expect(dry.payload.purchase_fee_method, JSON.stringify(dry.payload)).toMatchObject({ status: "saved_on_execution", periods: [{ reporting_method: fair }, { reporting_method: micro, applies_from: "2026-07-01", changed_from: fair }] });
    expect(periods()).toEqual([{ method: fair, from: "2026-01-01" }]);
    const exec = await env.run({ ...args, dry_run: false, plan_handle: dry.payload.plan_handle });
    expect(exec.payload.created, JSON.stringify(exec.payload)).toBe(3);
    // The late purchase of June still has the treatment of its day.
    expect(env.created[1]).toMatchObject({ title: expect.stringContaining(fair), postings: [line(1550, "D", 100), line(8335, "D", 1), line(1120, "C", 101)] });
    expect(env.created[2]).toMatchObject({ title: expect.stringContaining(micro), postings: [line(1550, "D", 101), line(1120, "C", 101)] });
    expect(env.created[3]!.postings).toContainEqual(expect.objectContaining(line(1550, "C", 401)));
    expect(total(env, 1550)).toBe(0);
    expect(periods()).toMatchObject([{ method: fair }, { method: micro, from: "2026-07-01", changed_from: fair }]);

    // The title check accepts the recorded change afterwards.
    load(buy("2026-06-10", 2), buy("2026-06-25"), buy("2026-07-10"), sell("2026-07-20", 4), buy("2026-08-10"));
    expect((await env.run()).payload).toMatchObject({ created: 1, reporting_method: micro });
    expect((await env.run(args)).payload.error).toContain("already saved");
    // The broker's report knows nothing of the capitalised fees.
    load(buy("2026-06-10", 2), buy("2026-06-25"), buy("2026-07-10"), sell("2026-07-20", 4), sell("2026-08-20"));
    expect((await env.run(gains)).payload.created ?? 0).toBe(0);
  });

  it("is refused over an entry with the earlier treatment, or without the owner's words", async () => {
    const env = await booked();
    load(buy("2026-06-10", 2), buy("2026-07-10"));
    const early = await env.run({ reporting_method: micro, reporting_method_change: change("2026-06-01") });
    expect(early.payload).toMatchObject({ category: "lightyear_cost_basis_review", error: expect.stringContaining("9001") });
    for (const reporting_method_change of [change("2026-07-01", micro), { ...change("2026-07-01"), owner_confirmed: false }, { ...change("2026-07-01"), reason: "" }, change("2026-02-30")])
      expect((await env.run({ reporting_method: micro, reporting_method_change })).payload.category).toBe("lightyear_reporting_method");
    expect((await env.run({ reporting_method_change: change("2026-07-01") })).payload.category).toBe("lightyear_reporting_method");
    expect(env.create).toHaveBeenCalledOnce();
  });

  it("warns when it starts inside a financial year, and only then", async () => {
    const closing = (from: string, to: string, effective_date: string) => ({ id: 800, title: `Tulemus (periood: ${from}-${to})`, document_number: "", effective_date, operation_type: "YEAR_CLOSING", registered: true, cl_currencies_id: "EUR",
      postings: [line(9000, "D", 1), line(2970, "C", 1)] });
    for (const [first_day, closes, isInside] of [["2026-07-01", false, true], ["2026-01-02", false, true], ["2026-01-01", false, false], ["2026-07-01", true, false], ["2026-08-01", true, true]] as const) {
      const env = tool();
      if (closes) env.ledger.set(800, closing("01.07.2025", "30.06.2026", "2026-06-30") as never);
      load(buy("2026-08-10"));
      const { payload } = await env.run({ reporting_method: micro, reporting_method_change: change(first_day) });
      expect(payload.created, JSON.stringify(payload)).toBe(1);
      expect((payload.warnings ?? []).some(warning => /One annual report uses one method/.test(warning)), `${first_day} ${closes}`).toBe(isInside);
    }
  });

  it("covers entries that were booked before the choice was saved", async () => {
    const env = await booked();
    // As an earlier version left it: booked, but nothing remembered.
    env.ledger.get(9001)!.title = env.ledger.get(9001)!.title!.replace(/ \(FIFO\).*/, "");
    const { accountFacts } = await import("../lightyear/account-facts.js");
    accountFacts.replace(accountFacts.read()!.filter(fact => fact.kind !== "fee_method"));
    load(buy("2026-06-10", 2), buy("2026-07-10"));
    expect((await env.run()).payload.category).toBe("lightyear_reporting_method");
    const unrecorded = await env.run({ reporting_method: micro });
    expect(unrecorded.payload).toMatchObject({ category: "lightyear_cost_basis_review", error: expect.stringContaining("reporting_method_change") });
    const { exec } = await env.book({ reporting_method: micro, reporting_method_change: change("2026-07-01") });
    expect(exec.payload.created, JSON.stringify(exec.payload)).toBe(1);
    expect(env.created[1]!.postings).toContainEqual(expect.objectContaining(line(1550, "D", 101)));
    expect(periods()).toMatchObject([{ method: micro, from: "2026-07-01", changed_from: fair }]);
    expect(exec.payload.purchase_fee_method?.note).toMatch(/stay as they are.*RTJ 1 p 69-73, 84.*immaterial or that this is agreed with the accountant/);
  });

  it("cannot fall inside a monthly entry", async () => {
    const env = await booked();
    load(buy("2026-06-10", 2), buy("2026-07-10"), buy("2026-07-20"));
    const monthly_mixed = { month: "2026-07", reconciliation_id: "JUL", complete_statement_confirmed: true, balances_and_fees_reconciled: true };
    expect((await env.run({ monthly_mixed, reporting_method: micro, reporting_method_change: change("2026-07-15") })).payload).toMatchObject({ category: "lightyear_monthly_review", error: expect.stringContaining("2026-07-15") });
    const whole = await env.run({ monthly_mixed, reporting_method: micro, reporting_method_change: change("2026-07-01") });
    expect(whole.payload.month, JSON.stringify(whole.payload)).toMatchObject({ month: "2026-07", reporting_method: micro });
  });

  it("can be taken back on its own day, but not moved before it", () => {
    const saved = [{ method: fair, from: "2026-01-01" }, { method: micro, from: "2026-07-01", changed_from: fair, reason: "Abridged report" }] as const;
    const back = (first_day: string) => planFeeMethod([...saved], "2025-12-31", "2026-07-31", fair, { from: micro, first_day, reason: "Entered by mistake", owner_confirmed: true });
    expect(back("2026-07-01")).toMatchObject({ source: "change", periods: [saved[0]] });
    expect(back("2026-06-01")).toHaveProperty("refused");
    expect(back("2026-08-01")).toMatchObject({ periods: [...saved, { method: fair, from: "2026-08-01", changed_from: micro }] });
  });
});

/** As versions up to 0.82.1 booked it: the fee of the exchange in expenses, whatever the treatment of the order fee. */
function expense(env: ReturnType<typeof tool>, id: number, fee: number) {
  const journal = env.ledger.get(id)!, postings = journal.postings!.map(p => ({ ...p })), share = postings.find(p => p.accounts_id === 1550 && p.type === "D")!;
  share.amount = Math.round((share.amount - fee) * 100) / 100;
  const spent = postings.find(p => p.accounts_id === 8335 && p.type === "D");
  if (spent) spent.amount = Math.round((spent.amount + fee) * 100) / 100;
  else postings.push({ ...share, accounts_id: 8335, amount: fee });
  if (!share.amount) postings.splice(postings.indexOf(share), 1);
  env.ledger.set(id, { ...journal, postings, document_number: withDigest(baseNumber(journal.document_number!), journal.effective_date, postings, () => true) });
}
/** Shares for pounds, which were exchanged for this order only with a fee of 0.30 EUR. */
const paired = (day: string, quantity = 1) => [...conversion(day, "GBP", quantity * 100 + 1), buy(day, quantity, 1, "GBP")];
const month = (name: string, number: string) => ({ monthly_mixed: { month: name, reconciliation_id: number, complete_statement_confirmed: true, balances_and_fees_reconciled: true } });

describe("the fee of a currency exchange", () => {
  it.each([
    // 101 GBP cost 80.80 EUR and a fee of 0.30. The order fee of 1 GBP is 0.80 EUR of it.
    [micro, [line(1550, "D", 81.1), line(1120, "C", 81.1)], "share_cost"],
    [fair, [line(1550, "D", 80), line(8335, "D", 0.3), line(8335, "D", 0.8), line(1120, "C", 81.1)], "expenses"],
  ] as const)("made for one purchase follows the order fee (%s)", async (reporting_method, postings, goes_to) => {
    const env = tool();
    load(...paired("2026-06-10"));
    const { dry, exec } = await env.book({ reporting_method });
    expect(exec.payload.created, JSON.stringify(exec.payload)).toBe(1);
    expect(env.created.map(j => j.postings)).toEqual([postings.map(p => expect.objectContaining(p))]);
    expect(dry.payload.results[0]).toMatchObject({ purchase_fees: { order_fee_eur: 0.8, order_fee_to: goes_to, exchange_fee_eur: 0.3, exchange_fee_to: goes_to } });
    expect(dry.payload.fee_policy).toMatchObject({ paired_fx_conversion_fee: reporting_method === micro ? "capitalized" : "expensed", fx_conversion_fee: "expensed" });
  });

  it("is asked about even when the order itself was free", async () => {
    const env = tool();
    load(...conversion("2026-06-10", "GBP", 100), buy("2026-06-10", 1, 0, "GBP"));
    expect((await env.run()).payload.category).toBe("lightyear_reporting_method");
    await env.book({ reporting_method: micro });
    expect(total(env, 1550)).toBe(80.3);
    expect(periods()).toEqual([{ method: micro, from: "2026-01-01" }]);
  });

  it.each(["fifo", "weighted_average"])("leaves with the sold part of the holding, as the order fee does (%s)", async method => {
    const env = tool();
    load(...paired("2026-06-10", 2), sell("2026-06-20"));
    const { exec } = await env.book({ reporting_method: micro, cost_basis: { ...basis, method } });
    expect(exec.payload.created, JSON.stringify(exec.payload)).toBe(2);
    // 160.80 with the order fee, and 0.30.
    expect(env.created[0]!.postings).toContainEqual(expect.objectContaining(line(1550, "D", 161.1)));
    expect(env.created[1]!.postings).toEqual([line(1120, "D", 120), line(1550, "C", 80.55), line(8330, "C", 39.45)].map(p => expect.objectContaining(p)));
    expect(exec.payload.cost_basis?.closing_lots).toMatchObject([{ quantity: "1", carrying_cents: 8055 }]);
  });

  it("stays in expenses in an earlier entry, and the sale uses what that entry holds", async () => {
    const env = tool();
    load(...paired("2026-06-10"));
    await env.book({ reporting_method: micro, cost_basis: basis });
    expense(env, 9001, 0.3);
    load(...paired("2026-06-10"), ...paired("2026-07-10"), sell("2026-07-20", 2));
    const { dry, exec } = await env.book();
    expect(exec.payload.created, JSON.stringify(exec.payload)).toBe(2);
    expect(env.created[1]!.postings).toContainEqual(expect.objectContaining(line(1550, "D", 81.1)));
    expect(env.created[2]!.postings).toContainEqual(expect.objectContaining(line(1550, "C", 161.9)));
    expect(JSON.stringify(dry.payload.warnings ?? [])).not.toMatch(/another cost|Restore/);
    expect(total(env, 8335)).toBe(0);
    expect(exec.payload.cost_basis?.closing_lots).toEqual([]);
  });

  it("is the same in a monthly entry, also in one from before", async () => {
    const rows = [...paired("2026-06-10"), buy("2026-06-12", 1, 1)], monthly = { reporting_method: micro, cost_basis: basis, ...month("2026-06", "OPEN") };
    const single = tool();
    load(...rows);
    await single.book({ reporting_method: micro, cost_basis: basis });
    const env = tool();
    load(...rows);
    const { dry, exec } = await env.book(monthly);
    expect(exec.payload.created, JSON.stringify(exec.payload)).toBe(1);
    expect(env.created[0]!.postings).toEqual([line(1550, "D", 182.1), line(1120, "C", 182.1)].map(p => expect.objectContaining(p)));
    for (const account of [1120, 1550, 8335]) expect(total(env, account)).toBe(total(single, account));
    expect(dry.payload.month).toMatchObject({ purchase_fees: { order_fee_eur: 1.8, order_fee_to: "share_cost", exchange_fee_eur: 0.3, exchange_fee_to: "share_cost" } });

    for (const [held, carrying] of [["new", 182.1], ["old", 181.8]] as const) {
      if (held === "old") expense(env, 9001, 0.3);
      load(...rows, sell("2026-07-20", 2));
      const sale = await env.run();
      expect(sale.payload.created, JSON.stringify(sale.payload)).toBe(1);
      expect(sale.payload.results.find(row => row.type === "Sell")).toMatchObject({ cost_basis: carrying });
    }
  });

  it("is in the cost comparison as the books hold it", async () => {
    const env = tool(), statement = { file_path: "/tmp/AccountStatement-LY-TESTACCT1-2026-01-01_2026-10-30_en.csv", compare_cost_methods: {
      to: "fifo", through: "2026-06-30", reporting_method: micro, complete_history_confirmed: true, no_valuation_adjustments_confirmed: true } };
    load(...paired("2026-06-10"));
    await env.book({ reporting_method: micro });
    for (const [held, carrying] of [["new", 81.1], ["old", 80.8]] as const) {
      if (held === "old") expense(env, 9001, 0.3);
      const { payload } = await setupPoolTool<{ total_carrying_amount?: object }>("lightyear_portfolio_summary", {}, { journals: [...env.ledger.values()], fetch: rateFetch("1.2500") }).run(statement);
      expect(payload.total_carrying_amount, JSON.stringify(payload)).toMatchObject({ fifo_eur: carrying, weighted_average_eur: carrying });
    }
  });

  it("is compared with the books as each entry holds it", async () => {
    const env = tool();
    load(...paired("2026-06-10"), ...paired("2026-07-10"));
    await env.book({ reporting_method: micro });
    expense(env, 9001, 0.3);
    const accounts = { broker_account: 1120, investment_account: 1550, income_account: 8320, interest_account: 8400, fund_distribution_account: 8320, reward_account: 8600,
      tax_account: 8610, trade_fee_account: 8335, distribution_fee_account: 8610, gain_account: 8330, loss_account: 8335, fx_account: 8500 }, books = [...env.ledger.values()];
    const simulated = await simulateLightyearYear({ statementCsv: lightyearStatementCsv([...paired("2026-06-10"), ...paired("2026-07-10")]), gainsCsv: null, from: "2026-01-01", to: "2026-07-31",
      lightyearAccount: "TESTACCT1", opening: { as_of: "2025-12-31", usd_cents: 0, eur_cents: 0, rate: "1.25" }, accounts, ecb: {}, statementPeriod: { from: "2025-12-31", to: "2026-07-31" }, reportingMethod: micro, books });
    expect(simulated.reviews).toEqual([]);
    expect(compareWithBooks(simulated.journals, books, { from: "2026-01-01", to: "2026-07-31", accounts: [1120, 1550, 8335], broker_account: 1120, investment_account: 1550 }).byRef)
      .toMatchObject({ matched_equal: [expect.any(String), expect.any(String)], matched_different: [], proposed_only: [] });
  });
});

/** A row at another second of its day, or under another number. */
const at = (row: string[], time: string, ref = row[1]!) => [row[0]!.slice(0, 11) + time, ref, ...row.slice(2)];
/** Shares for dollars, bought `time` after an exchange at 10:00:00 that had a fee of 0.30 EUR. */
const dollars = (day: string, { quantity = 1, fee = 1, converted = quantity * 100 + fee, time = "10:00:00" }: { quantity?: number; fee?: number; converted?: number; time?: string } = {}) =>
  [...conversion(day, "USD", converted), at(buy(day, quantity, fee, "USD"), time)];
const sums = (env: ReturnType<typeof tool>) => [1120, 1550, 8335].map(id => total(env, id));
const books = (env: ReturnType<typeof tool>) => [1120, 1550, 8335].map(id => Math.round([...env.ledger.values()].flatMap(j => j.postings!)
  .filter(p => p.accounts_id === id).reduce((sum, p) => sum + (p.type === "D" ? p.amount : -p.amount), 0) * 100) / 100 + 0);
const entryOf = (env: ReturnType<typeof tool>, kind: string) => [...env.ledger.values()].find(j => j.title!.startsWith(`Lightyear ${kind}`))!;
/** 200 USD at 1.25 are there from the start. */
const funded = () => tool([poolOpening(20000, 16000, "1.25")]);

describe("the fee of an exchange into dollars", () => {
  it.each(["10:00:00", "10:00:01"])("goes into the cost of the one purchase right after it (%s)", async time => {
    const env = tool();
    load(...dollars("2026-06-10", { time }));
    const { dry, exec } = await env.book({ reporting_method: micro });
    expect(exec.payload.created, JSON.stringify(exec.payload)).toBe(2);
    // The purchase keeps its own value. Only the account of the fee changes, in the entry of the exchange.
    expect(entryOf(env, "Conversion").postings).toEqual([line(1550, "D", 0.3), line(1120, "C", 0.3)].map(p => expect.objectContaining(p)));
    expect(entryOf(env, "Buy").postings).toEqual([line(1550, "D", 80.8), line(1120, "C", 80.8)].map(p => expect.objectContaining(p)));
    expect(dry.payload.results.find(row => row.type === "Buy")).toMatchObject({ purchase_fees: { order_fee_eur: 0.8, order_fee_to: "share_cost", exchange_fee_eur: 0.3, exchange_fee_to: "share_cost" } });
    expect(dry.payload.results.find(row => row.type === "Conversion")).toMatchObject({ conversion_fee: { share_cost_eur: 0.3, purchase_reference: expect.stringContaining("OR-20260610T") } });
  });

  it("stays an expense at fair value, and the preview says so", async () => {
    const env = tool();
    load(...dollars("2026-06-10"));
    const { dry } = await env.book({ reporting_method: fair });
    expect(sums(env)).toEqual([-81.1, 80, 1.1]);
    expect(dry.payload.results.find(row => row.type === "Buy")).toMatchObject({ purchase_fees: { order_fee_to: "expenses", exchange_fee_eur: 0.3, exchange_fee_to: "expenses" } });
    expect(dry.payload.results.find(row => row.type === "Conversion")).toMatchObject({ conversion_fee: { expenses_eur: 0.3 } });
  });

  it.each([
    ["two seconds later", dollars("2026-06-10", { time: "10:00:02" })],
    ["a second before the exchange", dollars("2026-06-10", { time: "09:59:59" })],
    ["of a cash fund", [...conversion("2026-06-10", "USD", 101), ["10/06/2026 10:00:00", "OR-FUND", "ICSUSSDP", "IE00B44BQ083", "Buy", "101", "USD", "1", "101", "0", "0", "101", "0"]]],
  ])("is an expense beside a purchase %s", async (_, rows) => {
    const env = funded();
    load(...rows);
    const { dry, exec } = await env.book({ reporting_method: micro });
    expect(exec.payload.skipped, JSON.stringify(exec.payload)).toBe(0);
    expect(entryOf(env, "Conversion").postings).toEqual([line(8335, "D", 0.3), line(1120, "C", 0.3)].map(p => expect.objectContaining(p)));
    expect(JSON.stringify(dry.payload.results)).not.toContain("exchange_fee_eur");
  });

  it("is an expense when dollars are sold", async () => {
    const env = funded();
    load(at(["10/06/2026 10:00:00", "CN-OUT", "", "", "Conversion", "0", "USD", "0", "-50", "0.8", "0", "-50", "0"], "10:00:00"), at(["10/06/2026 10:00:00", "CN-OUT", "", "", "Conversion", "0", "EUR", "0", "40", "1.25", "0.3", "39.7", "0"], "10:00:00"),
      buy("2026-06-10", 1, 1, "USD"));
    const { exec } = await env.book({ reporting_method: micro });
    expect(exec.payload.skipped, JSON.stringify(exec.payload)).toBe(0);
    expect(sums(env).slice(1)).toEqual([80.8, 0.3]);
  });

  it.each([
    // Only the missing dollars were bought: the whole fee arose from the purchase.
    [1, 81.1, 0], [101, 81.1, 0], [202, 80.95, 0.15],
    // 0.30 x 101 / 300 is 0.101.
    [300, 80.9, 0.2],
  ])("of %d dollars is divided by the amount of the purchase", async (converted, cost, expense) => {
    const env = funded();
    load(...dollars("2026-06-10", { converted }));
    const { dry } = await env.book({ reporting_method: micro });
    expect(sums(env).slice(1)).toEqual([cost, expense]);
    expect(dry.payload.results.find(row => row.type === "Conversion")).toMatchObject({ conversion_fee: { share_cost_eur: Math.round((cost - 80.8) * 100) / 100, ...(expense ? { expenses_eur: expense } : {}) } });
  });

  it.each([
    ["two purchases", [...dollars("2026-06-10"), at(buy("2026-06-10", 1, 0, "USD"), "10:00:01", "OR-SECOND")]],
    ["two exchanges", [...dollars("2026-06-10", { time: "10:00:01" }), ...conversion("2026-06-10", "USD", 50).map(row => at(row, "10:00:01", "CN-SECOND"))]],
    ["a purchase of the next day", [...conversion("2026-06-30", "USD", 101).map(row => at(row, "23:59:59")), at(buy("2026-07-01", 1, 1, "USD"), "00:00:00")]],
  ])("is an expense with a note when there are %s, and holds nothing", async (_, rows) => {
    const env = funded();
    load(...rows);
    const { dry, exec } = await env.book({ reporting_method: micro });
    expect(exec.payload.skipped, JSON.stringify(exec.payload)).toBe(0);
    expect(total(env, 8335)).toBe(rows.filter(row => row[10] === "0.3").length * 0.3);
    expect(JSON.stringify(dry.payload.warnings)).toMatch(/exchange fee.*into expenses/i);
  });

  it("is asked about even when the order itself was free", async () => {
    const env = tool();
    load(...dollars("2026-06-10", { fee: 0 }));
    expect((await env.run()).payload.category).toBe("lightyear_reporting_method");
    await env.book({ reporting_method: micro });
    expect(sums(env)).toEqual([-80.3, 80.3, 0]);
    expect(periods()).toEqual([{ method: micro, from: "2026-01-01" }]);
  });

  it.each(["fifo", "weighted_average"])("leaves with the sold part of the holding (%s)", async method => {
    const env = tool();
    load(...dollars("2026-06-10", { quantity: 2 }), sell("2026-06-20"));
    const { dry, exec } = await env.book({ reporting_method: micro, cost_basis: { ...basis, method } });
    expect(exec.payload.created, JSON.stringify(exec.payload)).toBe(3);
    expect(entryOf(env, "Sell").postings).toEqual([line(1120, "D", 120), line(1550, "C", 80.55), line(8330, "C", 39.45)].map(p => expect.objectContaining(p)));
    expect(exec.payload.cost_basis?.closing_lots).toMatchObject([{ quantity: "1", carrying_cents: 8055 }]);
    expect(dry.payload.results.find(row => row.type === "Buy")).toMatchObject({ cost_basis_detail: { carrying_cents: 16110 } });
    expect(total(env, 1550)).toBe(80.55);
  });

  it.each([
    ["the exchange holds it", "Buy", false, 81.1, 0], ["an earlier exchange expensed it", "Buy", true, 80.8, 0.3],
    ["the purchase is booked already", "Conversion", false, 80.8, 0.3],
  ] as const)("is counted once when one of the two entries is there: %s", async (_, missing, old, cost, spent) => {
    const env = tool();
    load(...dollars("2026-06-10"));
    await env.book({ reporting_method: micro, cost_basis: basis });
    if (old) expense(env, entryOf(env, "Conversion").id!, 0.3);
    env.ledger.delete(entryOf(env, missing).id!);
    load(...dollars("2026-06-10"), sell("2026-06-20"));
    const { dry, exec } = await env.book();
    expect(exec.payload, JSON.stringify(exec.payload)).toMatchObject({ created: 2, skipped: 0 });
    expect(books(env)).toEqual([38.9, 0, spent]);
    expect(entryOf(env, "Sell").postings).toContainEqual(expect.objectContaining(line(1550, "C", cost)));
    if (missing === "Conversion") expect(JSON.stringify(dry.payload.warnings)).toMatch(/exchange fee.*already booked/i);
    else expect(dry.payload.results.find(row => row.type === "Buy")).toMatchObject({ purchase_fees: { exchange_fee_to: old ? "expenses" : "share_cost" } });
  });

  it("stays in expenses in earlier entries, and the sale uses what they hold", async () => {
    const env = tool();
    load(...dollars("2026-06-10"));
    await env.book({ reporting_method: micro, cost_basis: basis });
    expense(env, entryOf(env, "Conversion").id!, 0.3);
    load(...dollars("2026-06-10"), ...dollars("2026-07-10"), sell("2026-07-20", 2));
    const { dry, exec } = await env.book();
    expect(exec.payload.created, JSON.stringify(exec.payload)).toBe(3);
    expect(env.created.at(-1)!.postings).toContainEqual(expect.objectContaining(line(1550, "C", 161.9)));
    expect(JSON.stringify(dry.payload.warnings ?? [])).not.toMatch(/another cost|Restore|exchange fee/i);
    expect(books(env).slice(1)).toEqual([0, 0.3]);
    expect(exec.payload.cost_basis?.closing_lots).toEqual([]);
  });

  it.each([["more than the fee", 0.5], ["less than the fee", 0.2]])("keeps a later sale back when the exchange holds %s in the investment account", async (_, held) => {
    const env = tool();
    load(...dollars("2026-06-10"));
    await env.book({ reporting_method: micro, cost_basis: basis });
    const entry = entryOf(env, "Conversion"), postings = [line(1550, "D", held), ...held < 0.3 ? [line(8335, "D", 0.1)] : [], line(1120, "C", Math.max(held, 0.3))];
    env.ledger.set(entry.id!, { ...entry, postings, document_number: withDigest(baseNumber(entry.document_number!), entry.effective_date, postings, () => true) } as typeof entry);
    load(...dollars("2026-06-10"), sell("2026-07-20"));
    const { payload } = await env.run();
    if (held < 0.3) expect(payload.results.find(row => row.type === "Sell"), JSON.stringify(payload)).toMatchObject({ status: "would_create", cost_basis: 81 });
    else expect(payload.created + payload.new_entries, JSON.stringify(payload)).toBe(0);
  });

  it("is recognised when the file is read again, also with two equal exchanges on one day", async () => {
    const env = tool(), second = [...conversion("2026-06-10", "USD", 101).map(row => at(row, "11:00:00", "CN-LATER")), at(buy("2026-06-10", 1, 1, "USD"), "11:00:01", "OR-LATER")];
    load(...dollars("2026-06-10"), ...second);
    expect((await env.book({ reporting_method: micro })).exec.payload).toMatchObject({ created: 4, skipped: 0 });
    expect(sums(env)).toEqual([-162.2, 162.2, 0]);
    const { payload } = await env.run();
    expect(payload, JSON.stringify(payload)).toMatchObject({ new_entries: 0, duplicates_skipped: 4 });
    expect((payload.warnings ?? []).filter(warning => !warning.includes("unconfirmed draft"))).toEqual([]);
    expect(payload).not.toHaveProperty("needs_decision");
  });

  it("is in the opening holdings computed from the history, as the books hold it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-31T12:00:00Z"));
    try {
      const twins = [twinDeposit("2026-06-01T10:00:00Z", 200), twinConversion("2026-06-10T10:00:00.4Z", "EUR", 81.1, 101, 0.3), twinOrder("2026-06-10T10:00:01.2Z", "Buy", "AMD", 1, 100, 1)];
      const activity = (from: string, through: string, rows = twins) => ({ file_path: undefined, statement_exported_on: undefined, lightyear_account: scope.lightyear_account, mcp_activity: { account_id: "acct-example", booked_through: "2026-10-31", reconciled: true, read_from: "2020-01-01", from, through, pages: twinPages(rows) } });
      const env = tool([poolOpening(0, 0, "1.25", "2026-05-31")]);
      const { exec } = await env.book({ ...activity("2026-06-01", "2026-06-30"), reporting_method: micro });
      expect(exec.payload.created, JSON.stringify(exec.payload)).toBe(2);
      const opening = () => env.run({ ...activity("2026-07-01", "2026-07-31", [...twins, twinOrder("2026-07-20T10:00:00Z", "Sell", "AMD", 1, 120)]),
        cost_basis: { method: "fifo", as_of: "2026-06-30", reconciliation_id: "JUNE", complete_statement_confirmed: true, opening_from_history: {} } });
      for (const [held, cost] of [["new", 81.1], ["old", 80.8]] as const) {
        if (held === "old") expense(env, entryOf(env, "Conversion").id!, 0.3);
        const { payload } = await opening();
        expect(payload, JSON.stringify(payload)).toMatchObject({ status: "opening_confirmation_required", total_carrying_eur: cost });
      }
      // Neither office supplies of the same amount nor the month of another Lightyear account is the entry of this purchase.
      for (const entry of [...env.ledger.values()].filter(journal => journal.title!.startsWith("Lightyear"))) env.ledger.delete(entry.id!);
      for (const [document_number, ...postings] of [["A-7", line(8335, "D", 80.8), line(1020, "C", 80.8)], ["A-8", line(1550, "D", 80.8), line(1020, "C", 80.8)],
        ["A-9", { ...line(1550, "D", 80.8), accounts_dimensions_id: 5 }, line(1120, "C", 80.8)], ["LY:MONTH:OTHER:2026-06", line(1550, "D", 500), line(1120, "C", 500)]] as const) {
        env.ledger.set(9100, { id: 9100, title: "Muu kanne", document_number, effective_date: "2026-06-10", registered: true, is_deleted: false, postings } as never);
        const { payload } = await opening();
        expect(payload, `${document_number} ${JSON.stringify(payload)}`).toMatchObject({ total_carrying_eur: 81.1 });
      }
    } finally { vi.useRealTimers(); }
  });

  it("leaves with the shares when a later history shows a second purchase right after the exchange", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-31T12:00:00Z"));
    try {
      const twins = [twinConversion("2026-06-10T10:00:00.4Z", "EUR", 81.1, 101, 0.3), twinOrder("2026-06-10T10:00:01.2Z", "Buy", "AMD", 1, 100, 1)], msft = twinOrder("2026-06-10T10:00:01.7Z", "Buy", "MSFT", 0.5, 100);
      const activity = (from: string, through: string, rows: typeof twins) => ({ file_path: undefined, statement_exported_on: undefined, lightyear_account: scope.lightyear_account, mcp_activity: { account_id: "acct-example", booked_through: "2026-10-31", reconciled: true, read_from: "2020-01-01", from, through,
        pages: twinPages([twinDeposit("2026-06-01T10:00:00Z", 200), twinConversion("2026-06-02T10:00:00Z", "EUR", 40, 50), ...rows]) } });
      const env = tool([poolOpening(0, 0, "1.25", "2026-05-31")]);
      await env.book({ ...activity("2026-06-01", "2026-06-30", twins), reporting_method: micro });
      const late = await env.book(activity("2026-06-01", "2026-06-30", [...twins, msft]));
      expect(late.exec.payload.created, JSON.stringify(late.exec.payload)).toBe(1);
      expect(books(env)[1]).toBe(121.1);
      const july = (opening_from_history: object) => ({ ...activity("2026-07-01", "2026-07-31", [...twins, msft, twinOrder("2026-07-20T10:00:00Z", "Sell", "AMD", 1, 120), twinOrder("2026-07-21T10:00:00Z", "Sell", "MSFT", 0.5, 120)]),
        cost_basis: { method: "fifo", as_of: "2026-06-30", reconciliation_id: "JUNE", complete_statement_confirmed: true, opening_from_history } });
      const shown = (await env.run(july({}))).payload as { opening_confirmation?: string };
      expect(shown, JSON.stringify(shown)).toMatchObject({ status: "opening_confirmation_required", total_carrying_eur: 121.1 });
      const sold = await env.book(july({ confirmed_opening: shown.opening_confirmation }));
      expect(sold.exec.payload.created, JSON.stringify(sold.exec.payload)).toBe(2);
      expect(books(env)[1]).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it.each([["two exchanges", "10:00:00", "09:59:59"], ["midnight", "00:00:00", ""]])("stays an expense beside a linked purchase in a monthly entry (%s)", async (name, time, second) => {
    const env = tool(), unclear = name === "midnight" ? [...conversion("2026-06-12", "USD", 101).map(row => at(row, "23:59:59")), at(buy("2026-06-13", 1, 1, "USD"), time)]
      : [...dollars("2026-06-12"), ...conversion("2026-06-12", "USD", 10).map(row => at(row, second, "CN-SECOND"))];
    load(...dollars("2026-06-10"), ...unclear);
    const { exec } = await env.book({ reporting_method: micro, cost_basis: basis, ...month("2026-06", "OPEN") });
    expect(exec.payload.created, JSON.stringify(exec.payload)).toBe(1);
    expect(books(env)[1]).toBe(161.9);
    for (const [day, cost] of [["2026-07-20", 81.1], ["2026-07-21", 80.8]] as const) {
      load(...dollars("2026-06-10"), ...unclear, sell("2026-07-20"), ...(day === "2026-07-21" ? [sell(day)] : []));
      const sale = await env.book();
      expect(sale.exec.payload.created, JSON.stringify(sale.exec.payload)).toBe(1);
      expect(sale.dry.payload.results.find(row => row.status === "would_create")).toMatchObject({ cost_basis: cost });
    }
    expect(books(env)[1]).toBe(0);
  });

  it("waits with its purchase when that cannot be booked", async () => {
    const env = tool();
    load(...dollars("2026-06-10", { quantity: 5, converted: 101 }));
    const { dry } = await env.book({ reporting_method: micro });
    expect(env.create).not.toHaveBeenCalled();
    expect(dry.payload.results.find(row => row.type === "Conversion")).toMatchObject({ status: "skipped", skip_reason: expect.stringMatching(/together with its purchase/) });
    // At fair value nothing ties the two.
    expect((await tool().run({ reporting_method: fair })).payload.results.find(row => row.type === "Conversion")).toMatchObject({ status: "would_create" });
  });

  it.each([["too few dollars", { quantity: 5, converted: 101 }, false], ["no ECB rate", {}, true]] as const)("is not expensed before the owner has answered when its purchase is held (%s)", async (_, rows, isDown) => {
    const env = tool(), working = rateFetch("1.2500");
    if (isDown) env.fetch.mockImplementation(async () => { throw new Error("network"); });
    load(...dollars("2026-06-10", rows));
    const { payload } = await env.run();
    expect(payload, JSON.stringify(payload)).toMatchObject({ category: "lightyear_reporting_method", error: expect.stringContaining("Nothing is booked") });
    expect(env.create).not.toHaveBeenCalled();
    if (!isDown) return;
    env.fetch.mockImplementation(working);
    env.ecbCache.clear();
    await env.book({ reporting_method: micro });
    expect(sums(env)).toEqual([-81.1, 81.1, 0]);
  });

  it.each([["the whole sale", 1, 1], ["a sale of a part", 2, 1]])("is not booked again when its entry is gone but %s has counted it", async (_, quantity, sold) => {
    const env = tool();
    load(...dollars("2026-06-10", { quantity }), sell("2026-06-20", sold));
    await env.book({ reporting_method: micro, cost_basis: basis });
    const lost = entryOf(env, "Conversion");
    env.ledger.delete(lost.id!);
    const { payload } = await env.run();
    expect(payload.new_entries, JSON.stringify(payload)).toBe(0);
    expect(payload.results.find(row => row.type === "Conversion")).toMatchObject({ status: "skipped", skip_reason: expect.stringMatching(/already counted[^]*Restore[^]*own_entries/) });
    env.ledger.set(lost.id!, lost);
    expect((await env.run()).payload).toMatchObject({ new_entries: 0, skipped: 0 });
  });

  it("is an expense when its entry is gone and nothing has counted it", async () => {
    const env = tool();
    load(...dollars("2026-06-10"));
    await env.book({ reporting_method: micro, cost_basis: basis });
    env.ledger.delete(entryOf(env, "Conversion").id!);
    const { exec } = await env.book();
    expect(exec.payload, JSON.stringify(exec.payload)).toMatchObject({ created: 1, skipped: 0 });
    expect(books(env)).toEqual([-81.1, 80.8, 0.3]);
  });

  it("is in the cost of a sale that is read from a later file", async () => {
    const env = tool();
    load(...dollars("2026-06-10"));
    await env.book({ reporting_method: micro, cost_basis: basis });
    load(sell("2026-07-20"));
    const { exec } = await env.book({ file_path: "/tmp/AccountStatement-LY-TESTACCT1-2026-07-01_2026-10-30_en.csv" });
    expect(exec.payload.created, JSON.stringify(exec.payload)).toBe(1);
    expect(env.created.at(-1)!.postings).toContainEqual(expect.objectContaining(line(1550, "C", 81.1)));
  });

  it("is the same in a monthly entry, also in one from before", async () => {
    const rows = [...dollars("2026-06-10"), ...paired("2026-06-11"), buy("2026-06-12", 1, 1)];
    const env = tool();
    load(...rows);
    const { dry, exec } = await env.book({ reporting_method: micro, cost_basis: basis, ...month("2026-06", "OPEN") });
    expect(exec.payload.created, JSON.stringify(exec.payload)).toBe(1);
    expect(env.created[0]!.postings).toEqual([line(1550, "D", 263.2), line(1120, "C", 263.2)].map(p => expect.objectContaining(p)));
    expect(dry.payload.month).toMatchObject({ purchase_fees: { order_fee_eur: 2.6, exchange_fee_eur: 0.6, exchange_fee_to: "share_cost" } });
    for (const [held, carrying] of [["new", 263.2], ["old", 262.6]] as const) {
      if (held === "old") expense(env, 9001, 0.6);
      load(...rows, sell("2026-07-20", 3));
      const sale = await env.run();
      expect(sale.payload.created, JSON.stringify(sale.payload)).toBe(1);
      expect(sale.payload.results.find(row => row.type === "Sell")).toMatchObject({ cost_basis: carrying });
    }
  });

  it("is in the cost comparison as the books hold it", async () => {
    const env = tool(), statement = { file_path: "/tmp/AccountStatement-LY-TESTACCT1-2026-01-01_2026-10-30_en.csv", compare_cost_methods: {
      to: "fifo", through: "2026-06-30", reporting_method: micro, complete_history_confirmed: true, no_valuation_adjustments_confirmed: true } };
    load(...dollars("2026-06-10"));
    await env.book({ reporting_method: micro });
    const chart = [1120, 1550].map(id => account(id, `Konto ${id}`, "Varad")).concat(account(8335, "Kulu", "Kulud"));
    for (const [held, carrying] of [["none", 81.1], ["new", 81.1], ["old", 80.8]] as const) {
      if (held === "old") expense(env, entryOf(env, "Conversion").id!, 0.3);
      const summary = setupPoolTool<{ total_carrying_amount?: object }>("lightyear_portfolio_summary", {}, { journals: held === "none" ? [] : [...env.ledger.values()], fetch: rateFetch("1.2500") });
      summary.api.readonly.getAccounts.mockResolvedValue(chart);
      const { payload } = await summary.run(statement);
      expect(payload.total_carrying_amount, JSON.stringify(payload)).toMatchObject({ fifo_eur: carrying, weighted_average_eur: carrying });
    }
  });

  it("is compared with the books as each entry holds it", async () => {
    const env = tool(), rows = [...dollars("2026-06-10"), ...dollars("2026-07-10")];
    load(...rows);
    await env.book({ reporting_method: micro });
    expense(env, entryOf(env, "Conversion").id!, 0.3);
    const accounts = { broker_account: 1120, investment_account: 1550, income_account: 8320, interest_account: 8400, fund_distribution_account: 8320, reward_account: 8600,
      tax_account: 8610, trade_fee_account: 8335, distribution_fee_account: 8610, gain_account: 8330, loss_account: 8335, fx_account: 8500 }, journals = [...env.ledger.values()];
    const params = { statementCsv: lightyearStatementCsv(rows), gainsCsv: null, from: "2026-01-01", to: "2026-07-31", lightyearAccount: "TESTACCT1", opening: { as_of: "2025-12-31", usd_cents: 0, eur_cents: 0, rate: "1.25" },
      accounts, ecb: { fetch: rateFetch("1.2500"), today: () => "2026-10-31" }, statementPeriod: { from: "2025-12-31", to: "2026-07-31" }, books: journals };
    const simulated = await simulateLightyearYear({ ...params, reportingMethod: micro });
    expect(simulated.reviews).toEqual([]);
    expect(compareWithBooks(simulated.journals, journals, { from: "2026-01-01", to: "2026-07-31", accounts: [1120, 1550, 8335], broker_account: 1120, investment_account: 1550 }).byRef)
      .toMatchObject({ matched_equal: [1, 2, 3, 4].map(() => expect.any(String)), matched_different: [], proposed_only: [] });
    await expect(simulateLightyearYear({ ...params, statementCsv: lightyearStatementCsv(dollars("2026-06-10", { fee: 0 })) })).rejects.toThrow("--reporting-method");
  });
});

describe("an exchange whose entry has the fee in the cost of a share", () => {
  /** Half a share of another company, for 50 USD. */
  const other = (day: string, time: string) => { const row = at(buy(day, 0.5, 0, "USD"), time, "OR-M" + day.slice(5).replace("-", "")); row[2] = "MSFT"; row[3] = "US5949181045"; return row; };
  const rowOf = (payload: LightyearTradesPayload, type: string) => payload.results?.find(row => row.type === type);
  const plain = (env: ReturnType<typeof tool>) => { const entry = entryOf(env, "Conversion"); entry.title = entry.title!.replace(/, .*$/, ""); return entry; };

  it.each([["fifo", 1, 81.1], ["fifo", 0.5, 40.55], ["weighted_average", 0.5, 40.55]])("keeps it there when a later reading shows a second purchase right after it (%s, %s)", async (method, sold, cost) => {
    const env = funded();
    load(...dollars("2026-06-10"));
    await env.book({ reporting_method: micro, cost_basis: { ...basis, method } });
    load(...dollars("2026-06-10"), other("2026-06-10", "10:00:01"), sell("2026-06-20", sold));
    const { dry, exec } = await env.book();
    expect(exec.payload, JSON.stringify(exec.payload)).toMatchObject({ created: 2, skipped: 0 });
    expect(rowOf(dry.payload, "Sell")).toMatchObject({ cost_basis: cost });
  });

  it("holds the sales when the entry does not say which purchase it was", async () => {
    const env = funded();
    load(...dollars("2026-06-10"));
    await env.book({ reporting_method: micro, cost_basis: basis });
    const entry = plain(env);
    load(...dollars("2026-06-10"), other("2026-06-10", "10:00:01"), sell("2026-06-20"));
    expect(rowOf((await env.run()).payload, "Sell")).toMatchObject({ status: "skipped", skip_reason: expect.stringMatching(new RegExp(`Entry ${entry.id}[^]*which purchase`)) });
    // The entry of the other purchase does not depend on this fee. Once it is there, the lots can be confirmed.
    expect((await env.book()).exec.payload.created).toBe(1);
    expect(books(env)[1]).toBe(121.1);
    load(...dollars("2026-06-10"), other("2026-06-10", "10:00:01"), sell("2026-06-20"));
    const lots = [[isin, "1", 8110], ["US5949181045", "0.5", 4000]].map(([isin, quantity, carrying_cents], index) => ({ isin, quantity, carrying_cents, acquired_on: "2026-06-10", reference: "LOT" + index }));
    expect(rowOf((await env.run({ cost_basis: { ...basis, as_of: "2026-06-15", lots } })).payload, "Sell")).toMatchObject({ status: "would_create", cost_basis: 81.1 });
  });

  it("keeps the fee in a monthly entry when a later reading shows a second purchase right after it", async () => {
    const env = funded();
    load(...dollars("2026-06-10"));
    await env.book({ reporting_method: micro, cost_basis: basis, ...month("2026-06", "OPEN") });
    load(...dollars("2026-06-10"), other("2026-06-10", "10:00:01"), sell("2026-07-20"));
    const { dry } = await env.book();
    expect(rowOf(dry.payload, "Sell"), JSON.stringify(dry.payload)).toMatchObject({ status: "would_create", cost_basis: 81.1 });
  });

  it.each([["in one monthly entry", {}], ["by itself", { skip_tickers: "none" }], ["by itself", { skip_tickers: "AAPL" }]])("is not booked again when the entry is gone after a sale %s has counted it (%j)", async (how, args) => {
    const env = tool(), june = dollars("2026-06-10");
    load(...june);
    await env.book({ reporting_method: micro, cost_basis: basis });
    load(...june, sell("2026-07-20"));
    const { exec } = await env.book(how === "by itself" ? {} : month("2026-07", "OPEN"));
    expect(exec.payload.created, JSON.stringify(exec.payload)).toBe(1);
    expect(books(env)[1]).toBe(0);
    env.ledger.delete(entryOf(env, "Conversion").id!);
    const { payload } = await env.run(args);
    expect(payload.new_entries, JSON.stringify(payload)).toBe(0);
    expect(rowOf(payload, "Conversion")).toMatchObject({ status: "skipped", skip_reason: expect.stringMatching(/already counted[^]*own_entries/) });
  });

  it("judges two lost entries one by one", async () => {
    const env = funded(), rows = [...dollars("2026-06-10"), ...dollars("2026-06-15").map(row => row[2] ? [row[0]!, row[1]!, "MSFT", "US5949181045", ...row.slice(4)] : row)];
    load(...rows, sell("2026-06-20"));
    await env.book({ reporting_method: micro, cost_basis: basis });
    for (const entry of [...env.ledger.values()].filter(journal => journal.title!.startsWith("Lightyear Conversion"))) env.ledger.delete(entry.id!);
    const { payload } = await env.run(), exchanges = payload.results.filter(row => row.type === "Conversion");
    expect(exchanges.map(row => row.status), JSON.stringify(exchanges)).toEqual(["skipped", "would_create"]);
    expect(exchanges[1]).toMatchObject({ conversion_fee: { expenses_eur: 0.3 } });
  });

  it("does not claim that average lots hold it", async () => {
    const env = tool();
    load(...dollars("2026-06-10"));
    await env.book({ reporting_method: micro });
    env.ledger.delete(entryOf(env, "Conversion").id!);
    const { payload } = await env.run({ cost_basis: { ...basis, method: "weighted_average", as_of: "2026-06-30", lots: [{ isin, quantity: "1", carrying_cents: 8080, acquired_on: "2026-06-10", reference: "AVG-" + isin }] } });
    expect(rowOf(payload, "Conversion"), JSON.stringify(payload)).toMatchObject({ status: "skipped", skip_reason: expect.stringMatching(/may have counted[^]*expense/) });
  });

  it("holds the purchase when a retry names another investment account", async () => {
    const env = tool(), create = env.create.getMockImplementation()!;
    load(...dollars("2026-06-10"));
    env.create.mockImplementation(async payload => { if (payload.title!.startsWith("Lightyear Buy")) throw new HttpError("The server refused it", 400, "POST", "/journals"); return create(payload); });
    await env.book({ reporting_method: micro });
    expect(books(env)).toEqual([-0.3, 0.3, 0]);
    env.create.mockImplementation(create);
    const { payload } = await env.run({ investment_account: 1551 });
    expect(rowOf(payload, "Buy"), JSON.stringify(payload)).toMatchObject({ status: "skipped", skip_reason: expect.stringMatching(/another investment account or dimension \(1550\)/) });
    expect((await env.book()).exec.payload.created).toBe(1);
    expect(books(env)).toEqual([-81.1, 81.1, 0]);
  });

  it("saves the choice when only the exchange can be booked", async () => {
    const env = tool();
    // The dollars are not enough for the purchase.
    load(...dollars("2026-06-10", { quantity: 5, converted: 101 }));
    const { exec } = await env.book({ reporting_method: fair });
    expect(exec.payload.created, JSON.stringify(exec.payload)).toBe(1);
    expect(periods()).toMatchObject([{ method: fair }]);
    expect((await env.run({ reporting_method: micro })).payload).toMatchObject({ category: "lightyear_reporting_method" });
  });
});

describe("a cash fund", () => {
  const fund = (time: string, ticker: string, currency: string) => at([`10/06/2026 ${time}`, `OR-F${currency}`, ticker, currency === "EUR" ? "IE000GWTNRJ7" : "IE00B44BQ083", "Buy", "50", currency, "1", "50", "0", "0", "50", "0"], time);

  it("is money, also when skip_tickers leaves nothing out", async () => {
    for (const args of [{}, { reporting_method: micro }, { reporting_method: fair }]) {
      const env = funded();
      load(fund("09:00:00", "BRICEKSP", "EUR"), fund("09:00:01", "ICSUSSDP", "USD"));
      const { dry, exec } = await env.book({ skip_tickers: "none", ...args });
      expect(exec.payload.created, JSON.stringify(dry.payload)).toBe(1);
      expect(books(env)).toEqual([-50, 50, 0]);
      expect(entryOf(env, "Buy").title).toMatch(/BRICEKSP(?!.*efs_)/);
      expect(JSON.stringify(dry.payload)).not.toMatch(/purchase_fees/);
      expect(periods()).toBeUndefined();
    }
  });
});

describe("an entry that does not show where the exchange fee went", () => {
  const entry = (id: number, title: string, document_number: string, effective_date: string, ...postings: ReturnType<typeof line>[]) =>
    ({ id, title, document_number, effective_date, operation_type: "ENTRY", registered: true, cl_currencies_id: "EUR", postings });
  const compare = async (rate: string, journals: object[]) => {
    const summary = setupPoolTool<{ total_carrying_amount?: object; note?: string }>("lightyear_portfolio_summary", {}, { journals: journals as never[], fetch: rateFetch(rate) });
    summary.api.readonly.getAccounts.mockResolvedValue([1120, 1550].map(id => account(id, `Konto ${id}`, "Varad")).concat(account(8335, "Kulu", "Kulud")));
    return (await summary.run({ file_path: "/tmp/AccountStatement-LY-TESTACCT1-2026-01-01_2026-10-30_en.csv", compare_cost_methods: {
      to: "fifo", through: "2026-06-30", reporting_method: micro, complete_history_confirmed: true, no_valuation_adjustments_confirmed: true } })).payload;
  };

  it.each([["1.2500", "USD", 80.8], ["1.2000", "USD", 84.17], ["1.2000", "GBP", 80.8]])("a month from before 0.65 had it in expenses (ECB %s, %s)", async (rate, currency, cost) => {
    load(...currency === "USD" ? dollars("2026-06-10") : paired("2026-06-10"));
    const old = entry(77, `Lightyear 2026-06 trades (2) ${micro}`, "LY:MONTH:TESTACCT1:2026-06", "2026-06-30", line(1550, "D", 80.79), line(8335, "D", 0.31), line(1120, "C", 81.1));
    expect((await compare(rate, [old])).total_carrying_amount).toMatchObject({ fifo_eur: cost });
  });

  it.each([["1.2500", 80.8, false], ["1.2000", 84.47, true]])("a hand entry at another rate is named with the fee (ECB %s)", async (rate, cost, isNamed) => {
    load(...dollars("2026-06-10"));
    const payload = await compare(rate, [entry(70, "AMD ost", "", "2026-06-10", line(1550, "D", 80.8), line(1120, "C", 80.8)), entry(71, "Vahetustasu", "", "2026-06-10", line(8335, "D", 0.3), line(1120, "C", 0.3))]);
    expect(payload.total_carrying_amount, JSON.stringify(payload)).toMatchObject({ fifo_eur: cost });
    if (isNamed) expect(payload.note).toMatch(/Entry 70 [^]*0\.30 EUR[^]*expenses/); else expect(payload.note).not.toContain("Entry 70");
    expect((await compare(rate, [])).note).not.toMatch(/Entry \d/);
  });
});

describe("a dollar purchase without an exchange", () => {
  const fundRow = (time: string, side: string, units: number) => at(["10/06/2026 10:00:00", `OR-F${side}`, "ICSUSSDP", "IE00B44BQ083", side, String(units), "USD", "1", String(units), "0", "0", String(units), "0"], time);
  /** 200 USD at 1.25, of which this much is cash. */
  const opened = (usd_cash_cents?: number) => tool([{ ...poolOpening(20000, 16000, "1.25"), ...usd_cash_cents === undefined ? {} : { usd_cash_cents } }]);
  const alone = at(buy("2026-06-10", 1, 1, "USD"), "12:00:00");
  const result = async (env: ReturnType<typeof tool>, reporting_method: string, ...rows: string[][]) => { load(...rows); return (await env.run({ reporting_method })).payload; };

  it.each([
    ["the cash is enough", 20000, []], ["the fund was sold first", 0, [fundRow("11:00:00", "Sell", 101)]], ["the cash is not known", undefined, [fundRow("11:00:00", "Buy", 200)]],
  ] as const)("is booked without an exchange fee or a question when %s", async (_, cash, before) => {
    const env = opened(cash);
    load(...before.map(row => [...row]), alone);
    const { dry, exec } = await env.book({ reporting_method: micro });
    expect(exec.payload, JSON.stringify(exec.payload)).toMatchObject({ created: 1, skipped: 0 });
    expect(dry.payload).not.toHaveProperty("needs_decision");
    expect(sums(env).slice(1)).toEqual([80.8, 0]);
    expect(JSON.stringify(dry.payload)).not.toMatch(/exchange_fee_eur|exchange is missing/i);
  });

  it("waits at cost when the cash is too small, and says what to do", async () => {
    // The pool has 200 USD, but all of it is in the cash fund.
    const payload = await result(opened(20000), micro, fundRow("11:00:00", "Buy", 200), alone), row = payload.results.find(row => row.type === "Buy");
    expect(row, JSON.stringify(payload)).toMatchObject({ status: "skipped", skip_reason: expect.stringMatching(/101\.00 USD.*exchange.*missing.*again.*own_entries.*opening/i) });
    expect(payload.new_entries).toBe(0);
    // At fair value the fee is an expense wherever the exchange is.
    expect((await result(opened(20000), fair, fundRow("11:00:00", "Buy", 200), alone)).results.find(row => row.type === "Buy")).toMatchObject({ status: "would_create" });
  });

  it("does not count income of a later day, and counts a fund sale that is a second late", async () => {
    const interest = (day: string) => [`${day.slice(8)}/06/2026 09:00:00`, "IN-1", "", "", "Interest", "0", "USD", "0", "2", "0", "0", "2", "0"];
    const held = await result(opened(9900), micro, alone, interest("2026-06-15"));
    expect(held.results.find(row => row.type === "Buy"), JSON.stringify(held)).toMatchObject({ status: "skipped", skip_reason: expect.stringMatching(/2\.00 USD[^]*income/i) });
    const sold = await result(opened(0), micro, alone, fundRow("12:00:01", "Sell", 101));
    expect(sold.results.find(row => row.type === "Buy"), JSON.stringify(sold)).toMatchObject({ status: "would_create" });
  });

  it("does not wait again once the purchase is in the books", async () => {
    const env = opened(20000);
    load(alone);
    await env.book({ reporting_method: micro });
    expect(env.created).toHaveLength(1);
    // The fund purchase was not in the first file.
    const payload = await result(env, micro, fundRow("11:00:00", "Buy", 200), alone, at(buy("2026-06-11", 0.5, 0, "USD"), "12:00:00"));
    expect(payload.results.filter(row => row.status === "skipped"), JSON.stringify(payload.results)).toEqual([]);
  });

  describe("at the edge of a reading", () => {
    beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); });
    afterEach(() => { vi.useRealTimers(); });
    // Executed together, but the order settles a day before its exchange.
    const order = twinOrder("2026-10-13T14:24:10.45Z", "Buy", "AMD", 1, 100, 1, "2026-10-14T06:24:00Z"), exchange = twinConversion("2026-10-13T14:24:10.3Z", "EUR", 81.1, 101, 0.3, "2026-10-15T03:00:00Z");
    const deposit = twinDeposit("2026-10-01T10:00:00Z", 200);
    const reading = (today: string, through: string, twins: typeof order[]) => {
      vi.setSystemTime(new Date(today + "T12:00:00Z"));
      return { file_path: undefined, statement_exported_on: undefined, lightyear_account: scope.lightyear_account, reporting_method: micro,
        mcp_activity: { account_id: "acct-example", booked_through: today, reconciled: true, read_from: "2026-09-10", from: "2026-10-01", through, pages: twinPages(twins) } };
    };
    const start = () => tool([poolOpening(0, 0, "1.25", "2026-09-30")]);

    it("is not booked before its exchange can have arrived, and then gets the fee", async () => {
      const env = start(), early = (await env.run(reading("2026-10-14", "2026-10-13", [deposit, order]))).payload;
      expect(early.new_entries, JSON.stringify(early)).toBe(0);
      expect(JSON.stringify(early)).toContain("2026-10-20");
      const { exec } = await env.book(reading("2026-10-21", "2026-10-14", [deposit, order, exchange]));
      expect(exec.payload.created, JSON.stringify(exec.payload)).toBe(2);
      expect(sums(env)).toEqual([-81.1, 81.1, 0]);
    });

    it("waits when the exchange is missing from a complete reading, until one shows it", async () => {
      const env = start(), held = (await env.run(reading("2026-10-21", "2026-10-14", [deposit, order]))).payload;
      expect(held.results.find(row => row.type === "Buy"), JSON.stringify(held)).toMatchObject({ status: "skipped", skip_reason: expect.stringMatching(/exchange.*missing/i) });
      const { exec } = await env.book(reading("2026-10-22", "2026-10-14", [deposit, order, exchange]));
      expect(exec.payload.created, JSON.stringify(exec.payload)).toBe(2);
      expect(sums(env)).toEqual([-81.1, 81.1, 0]);
    });
  });
});

describe("the same link from a file and from Lightyear itself", () => {
  // A file cuts the time to the second, so both compare whole seconds.
  it.each([
    ["10:00:00.3Z", "10:00:00.45Z", true], ["10:00:00.9Z", "10:00:01.1Z", true], ["10:00:00.01Z", "10:00:01.99Z", true],
    ["10:00:00.99Z", "10:00:02.01Z", false], ["10:00:00.9Z", "10:00:00.1Z", true], ["10:00:01.1Z", "10:00:00.9Z", false],
  ])("exchange at %s, purchase at %s", async (exchanged, bought, isLinked) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-31T12:00:00Z"));
    try {
      const twins = [twinDeposit("2026-06-01T10:00:00Z", 200), twinConversion("2026-06-10T" + exchanged, "EUR", 81.1, 101, 0.3), twinOrder("2026-06-10T" + bought, "Buy", "AMD", 1, 100, 1)];
      const from = (source: "file" | "mcp") => source === "file" ? {} : { file_path: undefined, statement_exported_on: undefined, lightyear_account: scope.lightyear_account,
        mcp_activity: { account_id: "acct-example", booked_through: "2026-10-31", reconciled: true, read_from: "2025-12-01", from: "2026-01-01", through: "2026-10-30", pages: twinPages(twins) } };
      for (const source of ["file", "mcp"] as const) {
        const env = funded();
        load(...twinRows(twins));
        const { exec } = await env.book({ ...from(source), reporting_method: micro });
        expect(exec.payload.created, JSON.stringify(exec.payload)).toBe(2);
        expect(sums(env).slice(1), source).toEqual(isLinked ? [81.1, 0] : [80.8, 0.3]);
      }
    } finally { vi.useRealTimers(); }
  });
});

describe("the yearly check of the report type", () => {
  const chart = [account(1120, "Maaklerikonto", "Varad"), account(1550, "Finantsinvesteeringud", "Varad"), account(8330, "Tulu", "Tulud"), account(8335, "Kulu", "Kulud"), account(8500, "Valuutakursi kahjum", "Kulud")];
  const check = (env: ReturnType<typeof tool>) => shareMethodCheck({ reportType: "micro", period: { from: "2026-01-01", to: "2026-12-31" }, accounts: chart,
    journals: [...env.ledger.values()].map(journal => ({ ...journal, registered: true })), facts: savedShareMethods() });
  const rows = [buy("2026-06-10", 2), ...paired("2026-06-11"), ...conversion("2026-06-12", "USD", 101), buy("2026-06-12", 1, 1, "USD"), sell("2026-06-20")];

  it("reads the entries that these tools write", async () => {
    const atCost = tool();
    load(...rows);
    expect((await atCost.book({ reporting_method: micro, cost_basis: basis })).exec.payload.created).toBe(5);
    expect(check(atCost)).toMatchObject({ status: "compatible", purchases: { count: 3, at_cost: 3, with_expensed_fee: 0 } });
    expect(check(atCost)).not.toHaveProperty("dollar_exchanges");
    // As versions up to 0.82.1 booked the pounds.
    expense(atCost, 9002, 0.3);
    expect(check(atCost)).toMatchObject({ status: "conflict", purchases: { with_expensed_fee: 1, order_fees_eur: 0, exchange_fees_eur: 0.3, journal_ids: [9002] } });
    // And the dollars.
    const { id } = entryOf(atCost, "Conversion");
    expense(atCost, id!, 0.3);
    expect(check(atCost)).toMatchObject({ purchases: { exchange_fees_eur: 0.3, journal_ids: [9002, id] }, dollar_exchanges: { count: 1, fees_eur: 0, of_one_purchase: { count: 1, fees_eur: 0.3 }, entries_that_cannot_show_it: 0 } });
  });

  it("adds up what was expensed at fair value", async () => {
    const env = tool();
    load(...rows);
    await env.book({ reporting_method: fair, cost_basis: basis });
    // 1 EUR and 1 USD of order fees. The pounds have 0.80 and 0.30 in one entry.
    expect(check(env)).toMatchObject({ status: "conflict", saved_methods: [{ reporting_method: fair }],
      purchases: { count: 3, at_cost: 0, with_expensed_fee: 3, order_fees_eur: 1.8, order_and_exchange_fees_eur: 1.1, entries_with_unknown_fee: 0 } });
  });

  it("reads a monthly entry", async () => {
    const env = tool();
    load(buy("2026-06-10", 2), ...paired("2026-06-11"), buy("2026-07-10", 1, 0));
    await env.book({ reporting_method: fair, ...month("2026-06", "OPEN"), cost_basis: basis });
    expect(check(env), JSON.stringify(env.created)).toMatchObject({ status: "conflict", purchases: { count: 1, order_and_exchange_fees_eur: 2.1, entries_with_unknown_fee: 0 } });
  });
});
