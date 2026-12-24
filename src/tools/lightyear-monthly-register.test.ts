import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileCapped } from "../bounded-read.js";
import { resolveFileInput } from "../file-validation.js";
import { lightyearStatementCsv } from "../__fixtures__/lightyear-rows.js";
import { poolOpening, rateFetch, setupPoolTool } from "../__fixtures__/lightyear-pool-harness.js";
import { HttpError } from "../http-client.js";
import { tradeHistory } from "../lightyear/trade-history.js";
import type { LightyearTradesPayload } from "./lightyear-investments.js";

vi.mock("../bounded-read.js", async () => ({ ...await vi.importActual<typeof import("../bounded-read.js")>("../bounded-read.js"), readFileCapped: vi.fn() }));
vi.mock("../file-validation.js", () => ({ resolveFileInput: vi.fn() }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));

const options = { monthly_register: true, reporting_method: "efs_fair_value" };
const defaults = { investment_account: 1550, broker_account: 1120, fee_account: 8335, gain_loss_account: 8330, loss_account: 8335, fx_account: 8500 };
const env = (opening = false) => setupPoolTool<LightyearTradesPayload>("book_lightyear_trades", defaults,
  { pool: opening ? [poolOpening(12000, 10000, "1.2")] : [], fetch: rateFetch("1.2") });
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
    const dry = (await tool.run(args)).payload;
    const months = dry.monthly_register!.months;
    expect(months).toHaveLength(2);
    expect(months[0]).toMatchObject({ month: "2026-02", other_flows: { deposits: [5], distributions: [6], cash_sweeps: [7] },
      events: [{ result_index: 0, status: "would_create" }, { result_index: 1, status: "would_create" }] });
    expect(months[0]!.planned_postings_eur).toContainEqual({ accounts_id: 1550, debit: 25, credit: 30 });
    expect(months[0]!.planned_postings_eur).toContainEqual({ accounts_id: 1120, debit: 40, credit: 25.5 });
    expect(months[1]!.planned_postings_eur).toContainEqual({ accounts_id: 1550, debit: 49.5, credit: 0 });
    expect(tool.context.planStore.inspect(dry.plan_handle!).totals.monthly_register).toMatchObject({ months });
    const executed = (await tool.run({ ...args, dry_run: false, plan_handle: dry.plan_handle })).payload;
    expect(tool.created).toHaveLength(3);
    expect(executed.monthly_register!.months[1]!.events).toEqual([{ result_index: 2, status: "created", journal_id: 9003 }]);
    expect(tradeHistory.read()).toContainEqual(expect.objectContaining({ reference: "OR-USD", reporting_method: "efs_fair_value", journal_id: 9003 }));
  });

  it("shows duplicates and unresolved events without counting them in totals", async () => {
    load(first, first, sale, second);
    const dry = (await env().run(options)).payload;
    expect(dry.monthly_register!.months[0]).toMatchObject({ duplicate_indexes: [0], events: [{ status: "would_create" }, { status: "skipped" }] });
    expect(dry.monthly_register!.months[1]).toMatchObject({ planned_postings_eur: [], events: [{ status: "skipped" }] });
    expect(dry.needs_decision).toBeDefined();
  });

  it("includes the automatically selected dimension and keeps planned totals after a stopped execution", async () => {
    load(first, [first[0]!, "OR-TWO", ...first.slice(2)]);
    const tool = env();
    const accounts = await tool.api.readonly.getAccounts();
    accounts.find((account: { id: number }) => account.id === 1550).allows_dimensions = true;
    tool.api.readonly.getAccountDimensions.mockResolvedValue([{ accounts_id: 1550, id: 33 }]);
    tool.create.mockRejectedValueOnce(new HttpError("invalid", 400, "POST", "/journals"));
    const { dry, exec } = await tool.book(options);
    const month = exec.payload.monthly_register!.months[0]!;
    expect(month.planned_postings_eur).toContainEqual({ accounts_id: 1550, accounts_dimensions_id: 33, debit: 50, credit: 0 });
    expect(month.planned_postings_eur).toEqual(dry.payload.monthly_register!.months[0]!.planned_postings_eur);
    expect(month.events.map(row => row.status)).toEqual(["failed", "not_created"]);
    expect(tool.create).toHaveBeenCalledOnce();
  });

  it("frees explicit-method pool purchase history on a definitive rejection", async () => {
    load(second);
    const tool = env(true);
    tool.create.mockRejectedValueOnce(new HttpError("invalid", 400, "POST", "/journals"));
    const { exec } = await tool.book(options);
    expect(exec.payload.monthly_register!.months[0]!.events[0]!.status).toBe("failed");
    expect(tradeHistory.read()).toEqual([]);
    expect(tool.store.records).toHaveLength(1);
    expect((await tool.book(options)).exec.payload.created).toBe(1);
  });

  it("binds the mode, method and statement to execution", async () => {
    const tool = env();
    for (const change of [{ monthly_register: undefined }, { reporting_method: "efs_micro_abridged_cost" }, {}]) {
      const dry = (await tool.run(options)).payload;
      if (!Object.keys(change).length) load(first, sale);
      const result = await tool.run({ ...options, ...change, dry_run: false, plan_handle: dry.plan_handle });
      expect(result.result.isError).toBe(true);
    }
    expect(tool.create).not.toHaveBeenCalled();
  });

  it("rejects implicit methods, incompatible modes, malformed dates and oversized reviews", async () => {
    const tool = env();
    for (const args of [{ monthly_register: true }, { ...options, monthly_eur_buys: {} }]) {
      expect((await tool.run(args)).result.isError).toBe(true);
    }
    load(["31/02/2026", ...first.slice(1)]);
    expect((await tool.run(options)).result.isError).toBe(true);
    load(...Array.from({ length: 5000 }, (_, i) => [first[0]!, "DT-" + i, "", "", "Deposit", "", "EUR", "", "1", "", "", "1", ""]));
    expect((await tool.run(options)).payload.plan_handle).toBeUndefined();
  });
});
