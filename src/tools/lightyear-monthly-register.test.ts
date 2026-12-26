import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileCapped } from "../bounded-read.js";
import { resolveFileInput } from "../file-validation.js";
import { lightyearStatementCsv } from "../__fixtures__/lightyear-rows.js";
import { poolOpening, rateFetch, setupPoolTool } from "../__fixtures__/lightyear-pool-harness.js";
import { HttpError } from "../http-client.js";
import { factsOf } from "../lightyear/account-facts.js";
import { savedRun } from "../__fixtures__/lightyear-pool-view.js";
import type { LightyearTradesPayload } from "./lightyear-investments.js";

vi.mock("../bounded-read.js", async () => ({ ...await vi.importActual<typeof import("../bounded-read.js")>("../bounded-read.js"), readFileCapped: vi.fn() }));
vi.mock("../file-validation.js", () => ({ resolveFileInput: vi.fn() }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));

const feb = { month: "2026-02", complete_statement_confirmed: true, balances_and_fees_reconciled: true, reconciliation_id: "FEB" };
const options = { monthly_mixed: feb, reporting_method: "efs_fair_value" };
const defaults = { investment_account: 1550, broker_account: 1120, fee_account: 8335, gain_loss_account: 8330, loss_account: 8335, fx_account: 8500 };
const env = (opening = false) => setupPoolTool<LightyearTradesPayload>("book_lightyear_trades", defaults,
  { pool: [opening ? poolOpening(12000, 10000, "1.2") : poolOpening(0, 0, "1.2")], fetch: rateFetch("1.2") });
const first = ["10/02/2026 11:15:16", "OR-ETF", "VWCE", "IE00BK5BQT80", "Buy", "1", "EUR", "25", "25.50", "", "0.50", "25", "0"];
const second = ["18/03/2026 12:15:16", "OR-USD", "AMD", "US0079031078", "Buy", "1", "USD", "59.40", "60", "", "0.60", "59.40", "0"];
const sale = ["20/02/2026 12:00:00", "OR-SALE", "AMD", "US0079031078", "Sell", "1", "EUR", "40", "40", "", "0", "40", "0"];
function load(...rows: string[][]) {
  vi.mocked(readFileCapped).mockImplementation(async path => Buffer.from(path === "/tmp/CapitalGainsStatement-gains,FIFO.csv"
    ? "Date,Ticker,Name,ISIN,Country,Fees (EUR),Quantity,Cost Basis (EUR),Proceeds (EUR),Capital Gains (EUR)\n20/02/2026 12:00:00,AMD,AMD,US0079031078,US,0,1,30,40,10\n"
    : lightyearStatementCsv(rows)));
}
beforeEach(() => {
  vi.mocked(resolveFileInput).mockImplementation(async input => ({ path: input }));
  load(first);
});

describe("Lightyear mixed monthly register", () => {
  it("binds two months of actual event postings and keeps other flows separate", async () => {
    load(first, second, sale,
      ["01/02/2026 09:00:00", "DT-1", "", "", "Deposit", "", "EUR", "", "1000", "", "", "1000", ""],
      ["11/02/2026 09:00:00", "DD-1", "AMD", "US0079031078", "Dividend", "", "EUR", "", "3", "", "", "3", ""],
      ["11/02/2026 10:00:00", "OR-CASH", "BRICEKSP", "", "Buy", "1", "EUR", "1", "1", "", "", "1", ""]);
    const tool = env(true);
    const args = { ...options, capital_gains_file: "/tmp/CapitalGainsStatement-gains,FIFO.csv" };
    const { dry, exec } = await tool.book(args);
    const month = dry.payload.month!;
    expect(month, JSON.stringify(dry.payload)).toMatchObject({ month: "2026-02", rows: [{ type: "Buy" }, { type: "Sell" }] });
    expect(month.postings).toEqual(expect.arrayContaining([
      { accounts_id: 1550, type: "D", amount: 25 }, { accounts_id: 1550, type: "C", amount: 30 },
      { accounts_id: 1120, type: "D", amount: 40 }, { accounts_id: 1120, type: "C", amount: 25.5 },
    ]));
    expect(exec.payload.month).toEqual({ ...month, rows: expect.any(Array), journal_id: 9001 });
    const march = await tool.book({ ...args, monthly_mixed: { ...feb, month: "2026-03" } });
    expect(march.dry.payload.month?.postings).toContainEqual({ accounts_id: 1550, type: "D", amount: 49.5 });
    expect(march.exec.payload.month).toMatchObject({ rows: [{ usd: -60 }], journal_id: 9002 });
    expect(tool.created).toHaveLength(2);
    expect((await savedRun(tool)).coverage.groups).toMatchObject([{ ids: [9001] }, { ids: [9002] }]);
  });

  it("approves all 63 purchases, shows pages of 40, and refuses a change off the first page", async () => {
    const orders = Array.from({ length: 63 }, (_, i) => [
      `10/02/2026 11:${15 + Math.floor(i / 60)}:${String(i % 60).padStart(2, "0")}`, "OR-ETF" + i, ...first.slice(2),
    ]);
    const tool = env();
    load(...orders);
    const one = (await tool.run(options)).payload;
    const two = (await tool.run({ ...options, monthly_page: 2 })).payload;
    expect(one.month).toMatchObject({ buys: 63, pages: 2, page: 1 });
    expect(one.month!.rows).toHaveLength(40);
    expect(two.month!.rows).toHaveLength(23);
    expect(new Set([...one.month!.rows, ...two.month!.rows].map(row => String(row.reference).split("\n")[1])).size).toBe(63);
    expect(two.month!.details_sha256).toBe(one.month!.details_sha256);
    expect(two.month!.postings).toContainEqual({ accounts_id: 1120, type: "C", amount: 1606.5 });
    orders[62]![0] = "10/02/2026 12:00:00";
    load(...orders);
    const changed = (await tool.run(options)).payload;
    expect(changed.month!.postings).toEqual(one.month!.postings);
    expect(changed.month!.details_sha256).not.toBe(one.month!.details_sha256);
    const refused = await tool.run({ ...options, dry_run: false, plan_handle: one.plan_handle });
    expect(refused.result.isError).toBe(true);
    expect(tool.create).not.toHaveBeenCalled();
  });

  it("shows duplicates and unresolved events without counting them in totals", async () => {
    load(first, first, sale, second);
    const tool = env();
    const dry = await tool.run({ reporting_method: options.reporting_method });
    expect(dry.payload).toMatchObject({ created: 0, skipped: 4 });
    expect((await tool.run(options)).result.isError).toBe(true);
    expect((await tool.run({ ...options, monthly_mixed: { ...feb, month: "2026-03" } })).result.isError).toBe(true);
    expect(tool.create).not.toHaveBeenCalled();
  });

  it("includes the automatically selected dimension and keeps planned totals after a stopped execution", async () => {
    load(first, ["10/02/2026 11:15:17", "OR-TWO", ...first.slice(2)]);
    const tool = env();
    const accounts = await tool.api.readonly.getAccounts();
    accounts.find((account: { id: number }) => account.id === 1550).allows_dimensions = true;
    tool.api.readonly.getAccountDimensions.mockResolvedValue([{ accounts_id: 1550, id: 33 }]);
    tool.create.mockRejectedValueOnce(new HttpError("invalid", 400, "POST", "/journals"));
    const { dry, exec } = await tool.book(options);
    const month = exec.payload.month!;
    expect(month.postings).toContainEqual({ accounts_id: 1550, accounts_dimensions_id: 33, type: "D", amount: 50 });
    expect(month.postings).toEqual(dry.payload.month!.postings);
    expect(exec.payload.results.map(row => row.status)).toEqual(["failed"]);
    expect(tool.create).toHaveBeenCalledOnce();
  });

  it("frees explicit-method pool purchase history on a definitive rejection", async () => {
    load(second);
    const tool = env(true);
    tool.create.mockRejectedValueOnce(new HttpError("invalid", 400, "POST", "/journals"));
    const args = { ...options, monthly_mixed: { ...feb, month: "2026-03" } };
    const { exec } = await tool.book(args);
    expect(exec.payload.results[0]!.status).toBe("failed");
    expect(factsOf("unfinished")).toEqual([]);
    expect((await tool.book(args)).exec.payload.created).toBe(1);
  });

  it("binds the mode, method and statement to execution", async () => {
    const tool = env();
    for (const change of [{ monthly_mixed: undefined }, { reporting_method: "efs_micro_abridged_cost" }, {}]) {
      const dry = (await tool.run(options)).payload;
      if (!Object.keys(change).length) load(first, sale);
      const result = await tool.run({ ...options, ...change, dry_run: false, plan_handle: dry.plan_handle });
      expect(result.result.isError).toBe(true);
    }
    expect(tool.create).not.toHaveBeenCalled();
  });

  it("rejects implicit methods, incompatible modes, malformed dates and oversized reviews of incomplete data", async () => {
    const tool = env();
    for (const args of [{ monthly_mixed: feb }, { ...options, skip_tickers: "AMD" }]) {
      expect((await tool.run(args)).result.isError).toBe(true);
    }
    load(["31/02/2026", ...first.slice(1)]);
    expect((await tool.run(options)).result.isError).toBe(true);
    load(...Array.from({ length: 5000 }, (_, i) => [first[0]!, "DT-" + i, "", "", "Deposit", "", "EUR", "", "1", "", "", "1", ""]));
    expect((await tool.run(options)).payload.created).toBe(0);
    expect(tool.create).not.toHaveBeenCalled();
  });
});
