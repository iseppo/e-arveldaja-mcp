import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileCapped } from "../bounded-read.js";
import { resolveFileInput } from "../file-validation.js";
import { lightyearStatementCsv } from "../__fixtures__/lightyear-rows.js";
import { poolOpening, rateFetch, setupPoolTool } from "../__fixtures__/lightyear-pool-harness.js";
import type { CostBasisInput } from "../lightyear/cost-basis.js";
import { movementStore } from "../lightyear/movement-list.js";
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
function tool() {
  return setupPoolTool<LightyearTradesPayload>("book_lightyear_trades", {
    investment_account: 1550, broker_account: 1120, fee_account: 8335, gain_loss_account: 8330,
    loss_account: 8335, fx_account: 8500, statement_exported_on: "2026-12-01", reporting_method: micro, cost_basis: cost,
  }, { pool: [poolOpening(12000, 10800, "1.1111")], fetch: rateFetch("1.2500") });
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
