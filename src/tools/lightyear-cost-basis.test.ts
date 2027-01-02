import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileCapped } from "../bounded-read.js";
import { resolveFileInput } from "../file-validation.js";
import { lightyearStatementCsv } from "../__fixtures__/lightyear-rows.js";
import { poolOpening, rateFetch, setupPoolTool } from "../__fixtures__/lightyear-pool-harness.js";
import { accountFacts, ledgerDigest } from "../lightyear/account-facts.js";
import type { CostBasisInput } from "../lightyear/cost-basis.js";
import { savePeriods } from "../lightyear/cost-method-periods.js";
import { reviewedLedgerDigest } from "../lightyear/coverage.js";
import { movementStore } from "../lightyear/movement-list.js";
import { positionsDigest } from "../lightyear/positions.js";
import type { LightyearTradesPayload } from "./lightyear-investments.js";

vi.mock("../bounded-read.js", async () => ({ ...await vi.importActual<typeof import("../bounded-read.js")>("../bounded-read.js"), readFileCapped: vi.fn() }));
vi.mock("../file-validation.js", () => ({ resolveFileInput: vi.fn() }));
vi.mock("../progress.js", () => ({ reportProgress: vi.fn() }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));

const micro = "efs_micro_abridged_cost";
const fair = "efs_fair_value";
const isin = "US0079031078";
const opening = { isin, reference: "OPEN-A", acquired_on: "2025-11-30", quantity: "1", carrying_cents: 5000 };
const cost: CostBasisInput = {
  method: "fifo", as_of: "2025-12-31", reconciliation_id: "TEST-OPEN", lots: [opening],
  complete_statement_confirmed: true, balances_and_fees_reconciled: true,
};
function tool(start = poolOpening(12000, 10800, "1.1111")) {
  return setupPoolTool<LightyearTradesPayload>("book_lightyear_trades", {
    investment_account: 1550, broker_account: 1120, fee_account: 8335, gain_loss_account: 8330,
    loss_account: 8335, fx_account: 8500, statement_exported_on: "2026-12-01", reporting_method: micro, cost_basis: cost,
  }, { pool: [start], fetch: rateFetch("1.2500") });
}
function reviewedStart(lots = cost.lots) {
  const start = poolOpening(12000, 10800, "1.1111");
  const investment = { investment_account: 1550, investment_dimension_id: null };
  start.historical_review = { ...investment, as_of: start.as_of, review_id: "a".repeat(64), links: [],
    account_digest: "b".repeat(64), reporting_method: micro,
    ledger_sha256: reviewedLedgerDigest([], start, start.as_of, investment), positions_sha256: positionsDigest(lots, "fifo") };
  return start;
}
function trade(day: string, type: "Buy" | "Sell", currency = "EUR", qty = "1", price = "100") {
  const net = type === "Buy" ? "100" : "99";
  return [day + "/03/2026 10:00:00", "OR-" + day, "AMD", isin, type, qty, currency, price, type === "Buy" ? "101" : "100", "0", "1", net, "0"];
}
function load(...rows: string[][]) {
  vi.mocked(readFileCapped).mockImplementation(async () => Buffer.from(lightyearStatementCsv(rows)));
}
beforeEach(() => {
  vi.mocked(resolveFileInput).mockImplementation(async input => ({ path: input }));
});

describe("Lightyear reconciled security cost", () => {
  it("binds the reviewed FIFO opening across sources while accepting renamed lots and decimal padding", async () => {
    load(trade("10", "Sell"));
    const env = tool(reviewedStart());
    const change = { from: "fifo", reason: "Reflect actual performance", comparatives_considered: true };
    for (const changes of [
      { method: "weighted_average" }, { lots: [] }, { lots: [{ ...opening, carrying_cents: 5001 }] },
      { lots: [{ ...opening, quantity: "1.000000001" }] }, { lots: [{ ...opening, acquired_on: "2025-11-29" }] },
      { method: "weighted_average", method_change: { ...change, restore_from: "2025-01-01" } },
      { method: "weighted_average", method_change: change, lots: [] },
    ]) {
      const { payload } = await env.run({ cost_basis: { ...cost, ...changes } });
      expect(payload).toMatchObject({ category: "lightyear_cost_basis_review", mutation_occurred: false });
      expect(payload.plan_handle).toBeUndefined();
    }
    for (const changes of [{ investment_account: 1390 }, { investment_account: 1390, cost_basis: undefined },
      { investment_dimension_id: 71, cost_basis: undefined }, { cost_basis: undefined },
      { cost_basis: { ...cost, as_of: "2026-01-01", lots: [{ ...opening, carrying_cents: 5001 }] } }]) {
      const { payload } = await env.run(changes);
      expect(payload).toMatchObject({ category: "lightyear_cost_basis_review", mutation_occurred: false });
      expect(payload.plan_handle).toBeUndefined();
    }
    const differs = await env.run({ reporting_method: fair });
    expect(differs.payload).toMatchObject({ category: "lightyear_reporting_method", mutation_occurred: false });
    expect(differs.payload.plan_handle).toBeUndefined();
    const same = await env.run({ cost_basis: { ...cost, lots: [{ ...opening, reference: "CSV", quantity: "1.000" }] } });
    expect(same.payload.plan_handle).toBeDefined();
    expect(env.create).not.toHaveBeenCalled();
    const switched = await env.book({ cost_basis: { ...cost, method: "weighted_average", method_change: change } });
    expect(switched.exec.payload, JSON.stringify(switched.exec.payload)).toMatchObject({ created: 1,
      method_change: { status: "recorded", to: "weighted_average", financial_year: { from: "2026-01-01" } } });
    expect((await env.run({ cost_basis: undefined })).payload).toMatchObject({ duplicates_skipped: 1, cost_basis: { method: "weighted_average" } });
  });

  it("holds same-day FIFO order across quiet days and follows a company-wide year change", async () => {
    const lots = [opening, { ...opening, reference: "OPEN-B", carrying_cents: 5200 }];
    const start = reviewedStart(lots), env = tool(start);
    const saved = { kind: "lots", lightyear_account: start.lightyear_account, broker_account: 1120, broker_dimension_id: null,
      method: "fifo", as_of: start.as_of, lots, reconciliation_id: cost.reconciliation_id, ledger_sha256: ledgerDigest([], 1550, null, []) } as const;
    accountFacts.upsert([saved]);
    load(trade("10", "Sell"));
    const later = { ...cost, as_of: "2026-01-02", lots };
    expect((await env.run({ cost_basis: later })).payload.results[0]?.cost_basis).toBe(50);
    expect((await env.run({ cost_basis: { ...later, lots: [...lots].reverse() } })).payload.plan_handle).toBeUndefined();
    const other = { ...later, method: "weighted_average" };
    expect((await env.run({ cost_basis: other })).payload.plan_handle).toBeUndefined();
    savePeriods([{ method: "fifo", from: null }, { from: "2026-01-01", method: "weighted_average",
      reason: "Confirmed in the company's other portfolio", comparatives_considered: true }], "2026-02-01");
    const switched = await env.run({ cost_basis: other });
    expect(switched.payload, JSON.stringify(switched.payload)).toMatchObject({ results: [{ cost_basis: 51 }] });
    expect((await env.run({ cost_basis: { ...other, lots: [...lots].reverse() } })).payload.plan_handle).toBeUndefined();
    accountFacts.upsert([{ ...saved, lots: [...lots].reverse() }]);
    expect((await env.run({ cost_basis: undefined })).payload).toMatchObject({ category: "lightyear_cost_basis_review" });
    expect(env.create).not.toHaveBeenCalled();
  });

  it("cannot bypass a reviewed opening with a gains report or ticker filter", async () => {
    const start = reviewedStart();
    start.historical_review!.reporting_method = fair;
    const env = tool(start);
    const gains = ["Date,Ticker,Name,ISIN,Country,Asset Class,Fees (EUR),Quantity,Cost Basis (EUR),Proceeds (EUR),Capital Gains (EUR)",
      `10/03/2026 10:00:00,AMD,AMD,${isin},United States,equity,1,1,51.00,100.00,49.00`].join("\n");
    vi.mocked(readFileCapped).mockImplementation(async path => Buffer.from(/gains/i.test(JSON.stringify(path))
      ? gains : lightyearStatementCsv([trade("10", "Sell")])));
    const capital_gains_file = "/tmp/CapitalGainsStatement-gains,FIFO.csv";
    for (const extra of [{ capital_gains_file }, { capital_gains_file, investment_account: 1390 }, { skip_tickers: "none" }]) {
      const { payload } = await env.run({ ...extra, cost_basis: undefined, reporting_method: fair });
      expect(payload).toMatchObject({ category: "lightyear_cost_basis_review", mutation_occurred: false });
      expect(payload.plan_handle).toBeUndefined();
    }
    expect(env.create).not.toHaveBeenCalled();
  });

  it.each([
    [micro, "fifo", 5000, 10100], [fair, "fifo", 5000, 10000],
    [micro, "weighted_average", 7550, 7550], [fair, "weighted_average", 7500, 7500],
  ] as const)("executes chronological %s %s sales with exact remaining balances", async (reporting_method, method, sold, remaining) => {
    load(trade("12", "Sell"), trade("10", "Buy"));
    const env = tool();
    const { dry, exec } = await env.book({ reporting_method, cost_basis: { ...cost, method } });
    expect(dry.payload.cost_basis?.closing_lots).toMatchObject([{ isin, quantity: "1", carrying_cents: remaining }]);
    expect(exec.payload.created).toBe(2);
    expect(env.created[1]!.postings).toContainEqual({ accounts_id: 1550, type: "C", amount: sold / 100 });
    expect(exec.payload.cost_basis).toEqual(dry.payload.cost_basis);
    expect((await env.run({ reporting_method, cost_basis: { ...cost, method } })).payload).toMatchObject({ created: 0, duplicates_skipped: 2, cost_basis: dry.payload.cost_basis });
    expect(env.create).toHaveBeenCalledTimes(2);
  });

  it.each(["fifo", "weighted_average"])("releases a pooled USD sale and its following USD purchase for %s", async method => {
    load(trade("12", "Buy", "USD"), trade("10", "Sell", "USD"));
    const env = tool();
    const { dry, exec } = await env.book({ cost_basis: { ...cost, method } });
    expect(dry.payload.cost_basis?.closing_lots).toMatchObject([{ isin, quantity: "1", carrying_cents: 8080 }]);
    expect(exec.payload.created).toBe(2);
    expect(exec.payload.results[0]!.cost_basis).toBe(50);
    expect(env.created[0]!.postings).toContainEqual({ accounts_id: 1550, type: "C", amount: 50 });
  });

  it("uses the supplied same-day FIFO order, carries fractional cents and closes the final share", async () => {
    const lots = [{ ...opening, reference: "Z", quantity: "0.5", carrying_cents: 100 },
      { ...opening, reference: "A", quantity: "1.5", carrying_cents: 101 }];
    load(trade("10", "Sell"), trade("11", "Sell"));
    const dry = await tool().run({ cost_basis: { ...cost, lots } });
    expect(dry.payload.results.map(r => r.cost_basis)).toEqual([1.34, 0.67]);
    expect(dry.payload.cost_basis!.closing_lots).toEqual([]);
  });

  it("moves the weighted average only after the next purchase", async () => {
    load(trade("10", "Sell"), trade("11", "Buy"), trade("12", "Sell"));
    const lots = [{ ...opening, quantity: "2", carrying_cents: 10000 }];
    const dry = await tool().run({ cost_basis: { ...cost, lots, method: "weighted_average" } });
    expect(dry.payload.results.map(r => r.cost_basis)).toEqual([50, undefined, 75.5]);
    expect(dry.payload.cost_basis!.closing_lots[0]!.carrying_cents).toBe(7550);
  });

  it("supports a fully impaired lot without a zero posting", async () => {
    load(trade("10", "Sell"));
    const { exec } = await tool().book({ cost_basis: { ...cost, lots: [{ ...opening, carrying_cents: 0 }] } });
    expect(exec.payload.results[0]).toMatchObject({ cost_basis: 0, gain_loss: 100, status: "created" });
  });

  it.each(["fifo", "weighted_average"])("carries nanoshare residuals through a reconciled cutover (%s)", async method => {
    load(trade("10", "Sell"));
    const env = tool();
    const lots = [{ ...opening, quantity: "1.000000001" }];
    const first = await env.book({ file_path: "/tmp/AccountStatement-LY-TESTACCT1-2025-12-18_2026-03-10_en.csv", cost_basis: { ...cost, lots, method } });
    expect(first.exec.payload.cost_basis?.closing_lots).toMatchObject([{ quantity: "0.000000001", carrying_cents: 0 }]);
    env.ledger.get(9001)!.registered = true;
    load(trade("10", "Sell"), trade("12", "Buy"), trade("13", "Sell"));
    const carry = { ...cost, as_of: "2026-03-10", lots: first.exec.payload.cost_basis!.closing_lots };
    const file_path = "/tmp/AccountStatement-LY-TESTACCT1-2026-02-25_2026-03-31_en.csv";
    const switched = await env.run({ file_path, cost_basis: { ...carry, method: method === "fifo" ? "weighted_average" : "fifo" } });
    expect(switched.result.isError).toBe(true);
    const second = await env.book({ file_path, cost_basis: { ...carry, method } });
    expect(second.exec.payload.created).toBe(2);
    expect(second.exec.payload.cost_basis?.closing_lots).toMatchObject([{ quantity: "0.000000001", carrying_cents: 0 }]);
  });

  it.each(["missing", "ambiguous", "precision", "duplicate", "price", "filtered", "unknown", "changed-isin", "historical"])(
    "holds the full batch on %s evidence, including dependent USD buys", async issue => {
      const row = trade("10", "Sell", "USD");
      const next = trade("12", "Buy", "USD");
      const rows = [row, next];
      const input = structuredClone(cost);
      if (issue === "missing") input.lots = [];
      if (issue === "ambiguous") next[0] = row[0]!;
      if (issue === "precision") row[5] = "1.00000000000000001";
      if (issue === "duplicate") rows.push(row);
      if (issue === "price") row[7] = "90";
      if (issue === "unknown") next[4] = "Split";
      if (issue === "changed-isin") row[3] = "US67066G1040";
      if (issue === "historical") input.lots[0]!.acquired_on = "2026-01-10";
      load(...rows);
      const env = tool();
      const dry = await env.run({ cost_basis: issue === "filtered" ? { ...input, complete_statement_confirmed: false } : input });
      if (["historical", "filtered", "unknown"].includes(issue)) {
        expect(dry.result.isError).toBe(true);
        expect(dry.payload.plan_handle).toBeUndefined();
      } else {
        expect(dry.payload, JSON.stringify(dry.payload)).toMatchObject({ created: 0, skipped: rows.length });
        expect(dry.payload.results.every(row => !!row.skip_reason)).toBe(true);
        const exec = await env.run({ cost_basis: input, dry_run: false, plan_handle: dry.payload.plan_handle });
        expect(exec.payload).toMatchObject({ created: 0, skipped: rows.length });
      }
      expect(env.create).not.toHaveBeenCalled();
    });

  it("stops a dependent sale when the earlier order fails and suppresses projected closing lots", async () => {
    load(trade("10", "Buy"), trade("12", "Sell"));
    const env = tool();
    env.create.mockRejectedValueOnce(new Error("Cannot verify the order"));
    const { dry, exec } = await env.book({ cost_basis: { ...cost, lots: [] } });
    expect(dry.payload.cost_basis?.closing_lots).toEqual([]);
    expect(exec.payload.cost_basis).toBeUndefined();
    expect(env.create).toHaveBeenCalledOnce();
  });

  it("detects lost history for a sale even after registration", async () => {
    load(trade("10", "Sell"));
    const env = tool();
    const { exec } = await env.book();
    expect(exec.payload.created).toBe(1);
    env.ledger.get(9001)!.registered = true;
    movementStore.replace([]);
    load(trade("12", "Buy"));
    const retry = await env.run({
      file_path: "/tmp/AccountStatement-LY-TESTACCT1-2026-02-25_2026-03-31_en.csv",
      cost_basis: { ...cost, as_of: "2026-03-10", lots: [] },
    });
    expect(retry.result.isError).toBe(true);
    expect(env.create).toHaveBeenCalledOnce();
  });

  it("binds the opening lot and method to the reviewed plan", async () => {
    load(trade("10", "Sell"));
    const env = tool();
    const dry = await env.run();
    expect(dry.payload.plan_handle).toBeTruthy();
    const attempt = await env.run({ dry_run: false, plan_handle: dry.payload.plan_handle,
      cost_basis: { ...cost, method: "weighted_average" } });
    expect(attempt.result.isError).toBe(true);
    expect(env.create).not.toHaveBeenCalled();
  });
});
