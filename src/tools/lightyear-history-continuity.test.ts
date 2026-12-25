import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileCapped } from "../bounded-read.js";
import { resolveFileInput } from "../file-validation.js";
import { lightyearStatementCsv } from "../__fixtures__/lightyear-rows.js";
import { poolOpening, rateFetch, setupPoolTool } from "../__fixtures__/lightyear-pool-harness.js";
import type { LightyearTradesPayload } from "./lightyear-investments.js";

vi.mock("../bounded-read.js", async () => ({ ...await vi.importActual<typeof import("../bounded-read.js")>("../bounded-read.js"), readFileCapped: vi.fn() }));
vi.mock("../file-validation.js", () => ({ resolveFileInput: vi.fn() }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));

const signoff = { reconciliation_id: "LY-202601", complete_statement_confirmed: true, balances_and_fees_reconciled: true };
const monthly_mixed = { month: "2026-02", ...signoff };
const basis = (method: string) => ({ method, ...signoff, as_of: "2026-01-31", lots: [] });
const defaults = { investment_account: 1550, broker_account: 1120, fee_account: 8335, gain_loss_account: 8330,
  loss_account: 8335, fx_account: 8500, lightyear_account: "TESTACCT1", reporting_method: "efs_micro_abridged_cost",
  file_path: "/tmp/AccountStatement-LY-TESTACCT1-2026-02-01_2026-02-28_en.csv" };
const env = () => setupPoolTool<LightyearTradesPayload>("book_lightyear_trades", defaults,
  { pool: [poolOpening(12000, 10000, "1.2", "2026-01-31")], fetch: rateFetch("1.2") });
const first = ["10/02/2026 11:15:16", "OR-FIRST", "AMD", "US0079031078", "Buy", "1", "EUR", "10", "10.50", "", "0.50", "10", "0"];
const next = ["12/02/2026 11:15:16", "OR-NEXT", "AMD", "US0079031078", "Buy", "1", "EUR", "30", "30.50", "", "0.50", "30", "0"];
const sale = ["20/02/2026 12:00:00", "OR-SALE", "AMD", "US0079031078", "Sell", "1", "EUR", "40", "40", "", "0", "40", "0"];
function load(...rows: string[][]) {
  vi.mocked(readFileCapped).mockResolvedValue(Buffer.from(lightyearStatementCsv(rows)));
}
beforeEach(() => {
  vi.mocked(resolveFileInput).mockImplementation(async input => ({ path: input }));
  load(sale, next, first);
});

const march = "/tmp/AccountStatement-LY-TESTACCT1-2026-03-01_2026-03-31_en.csv";
const marchBuy = ["01/03/2026 10:00:00", "OR-MARCH", ...first.slice(2)];
function mcpMonth(month: string, account_id: string, lots: unknown[] = []) {
  const as_of = month === "2026-02" ? "2026-01-31" : "2026-02-28";
  const time = month + "-10T10:00:00Z";
  const eur = (amount: number) => ({ amount, currency: "EUR" });
  const response = {
    hasMore: false, instruments: { X: { symbol: "AMD", isin: first[3], currency: "EUR", type: "COMMON_STOCK" } },
    items: [{ type: "ORDER", state: "COMPLETE", instrumentId: "X", time, bookedTime: time, amount: eur(-10),
      details: { side: "BUY", filledQuantity: 1, fillTime: time, averagePrice: eur(10),
        valueExcludingFees: eur(10), totalCostOrProceeds: eur(10), fees: {}, conversions: [] } }],
  };
  return { file_path: undefined, monthly_mixed: { ...monthly_mixed, month }, cost_basis: { ...basis("fifo"), as_of, lots },
    mcp_activity: { account_id, month, booked_through: new Date().toISOString().slice(0, 10), reconciled: true, pages: [{ page: 0, response }] } };
}
const eur = (month: string) => ({ reporting_method: undefined,
  monthly_eur_buys: {month, reporting_method: defaults.reporting_method, complete_statement_confirmed: true, listed_equities_confirmed: true} });
describe("Lightyear history across methods, periods and transaction types", () => {
  it.each(["fifo", "weighted_average"])("requires %s continuity even on intermediate purchases", async method => {
    const tool = env();
    load(first);
    const { exec } = await tool.book({ cost_basis: basis(method), monthly_mixed });
    tool.ledger.get(9001)!.registered = true;
    load(["01/03/2026 10:00:00", ...next.slice(1)]);
    for (const options of [{}, { monthly_register: true }, { monthly_mixed: { ...monthly_mixed, month: "2026-03" } }]) {
      expect((await tool.run({ file_path: march, ...options })).payload.plan_handle).toBeUndefined();
    }
    const second = await tool.book({ file_path: march, cost_basis: {
      ...basis(method), as_of: "2026-02-28", lots: exec.payload.cost_basis!.closing_lots,
    } });
    const lots = second.exec.payload.cost_basis!.closing_lots;
    expect(lots.reduce((sum, lot) => sum + lot.carrying_cents, 0)).toEqual(4100);
    tool.ledger.get(9002)!.registered = true;
    load(["01/04/2026 10:00:00", ...sale.slice(1)]);
    const third = await tool.book({ file_path: "/tmp/AccountStatement-LY-TESTACCT1-2026-04-01_2026-04-30_en.csv",
      cost_basis: { ...basis(method), as_of: "2026-03-31", lots } });
    expect(third.exec.payload.cost_basis?.closing_lots).toMatchObject([
      { quantity: "1", carrying_cents: method === "fifo" ? 3050 : 2050 },
    ]);
  });

  it("binds the investment ledger to the closing lots until a documented transfer", async () => {
    const tool = env();
    load(first);
    const { exec } = await tool.book({ cost_basis: basis("fifo") });
    tool.ledger.get(9001)!.registered = true;
    load(["01/03/2026 10:00:00", ...sale.slice(1)]);
    const opening = { ...basis("fifo"), as_of: "2026-02-28", lots: exec.payload.cost_basis!.closing_lots };
    const args = { file_path: march, investment_account: 8320, cost_basis: opening };
    expect((await tool.run(args)).payload.plan_handle).toBeUndefined();
    expect((await tool.run({ ...args, cost_basis: { ...opening, reconciliation_id: "NEW" } })).payload.plan_handle).toBeUndefined();
    expect((await tool.run({ ...args, cost_basis: {
      ...opening, reconciliation_id: "NEW", adjustment_id: "TRANSFER",
    } })).payload.plan_handle).toBeDefined();
  });

  it("binds the resolved investment dimension even when a single dimension was selected automatically", async () => {
    const tool = env();
    load(first);
    const setDimension = (id: number) => tool.api.readonly.getAccountDimensions.mockResolvedValue([{ accounts_id: 1550, id }]);
    const accounts = await tool.api.readonly.getAccounts();
    accounts.find((account: { id: number }) => account.id === 1550).allows_dimensions = true;
    setDimension(33);
    const { exec } = await tool.book({ cost_basis: basis("fifo") });
    tool.ledger.get(9001)!.registered = true;
    expect(tool.ledger.get(9001)!.postings![0]!.accounts_dimensions_id).toBe(33);
    load(marchBuy);
    const args = { file_path: march, cost_basis: {
      ...basis("fifo"), as_of: "2026-02-28", lots: exec.payload.cost_basis!.closing_lots,
    } };
    expect((await tool.run(args)).payload.plan_handle).toBeDefined();
    setDimension(34);
    expect((await tool.run(args)).payload.plan_handle).toBeUndefined();
  });

  it("requires a fresh reconciliation for orders outside the previous checkpoint", async () => {
    const tool = env();
    load(first);
    const { exec } = await tool.book({ cost_basis: basis("weighted_average") });
    tool.ledger.get(9001)!.registered = true;
    tool.ledger.set(9010, { id: 9010, effective_date: "2026-03-10", registered: true, document_number: "LY:OR-LEGACY",
      postings: [{ type: "D", accounts_id: 1550, amount: 30.50 }, { type: "C", accounts_id: 1120, amount: 30.50 }] });
    load(["01/04/2026 10:00:00", ...sale.slice(1)]);
    const lots = exec.payload.cost_basis!.closing_lots;
    const args = { file_path: "/tmp/AccountStatement-LY-TESTACCT1-2026-04-01_2026-04-30_en.csv",
      cost_basis: { ...basis("weighted_average"), as_of: "2026-03-31", lots } };
    expect((await tool.run(args)).payload.plan_handle).toBeUndefined();
    const recovered = await tool.book({ ...args, cost_basis: { ...args.cost_basis,
      lots: [{ ...lots[0], quantity: "2", carrying_cents: 4100 }], adjustment_id: "LEGACY", reconciliation_id: "MARCH",
    } });
    expect(recovered.exec.payload.cost_basis?.closing_lots).toMatchObject([{ quantity: "1", carrying_cents: 2050 }]);
  });

  it.each(["EUR", "USD"])("withholds contradictory %s orders even without opening lots", async ccy => {
    const tool = env();
    for (const [price, tax] of [["1000", "0"], ["10", "4"]]) {
      load([...first.slice(0, 6), ccy, price!, ...first.slice(8, 12), tax!]);
      for (const options of [{}, { monthly_register: true }, { reporting_method: undefined }]) {
        const { dry } = await tool.book(options);
        expect(dry.payload.results).toMatchObject([{ status: "skipped" }]);
      }
    }
    expect(tool.create).not.toHaveBeenCalled();
  });

  it.each(["changed", "deleted", "draft", "after-preview"])("requires registration and exact readback of prior monthly EUR journals (%s)", async mode => {
    const tool = env();
    load(first);
    await tool.book(eur("2026-02"));
    const j = tool.ledger.get(9001)!;
    j.registered = mode !== "draft";
    load(marchBuy);
    const args = { ...eur("2026-03"), file_path: march };
    if (mode === "after-preview") {
      const dry = await tool.run(args);
      expect(dry.payload.plan_handle).toBeDefined();
      for (const p of j.postings!) p.amount = 99;
      await tool.run({ ...args, plan_handle: dry.payload.plan_handle, dry_run: false });
    } else {
      if (mode === "deleted") j.is_deleted = true;
      if (mode === "changed") j.postings![0]!.amount = 999;
      await tool.book(args);
    }
    expect(tool.created).toHaveLength(1);
  });

  it("allows mixed to EUR monthly continuation with a registered journal and the same method", async () => {
    const tool = env();
    load(first);
    await tool.book({ monthly_mixed });
    tool.ledger.get(9001)!.registered = true;
    load(marchBuy);
    const args = eur("2026-03");
    const result = await tool.book({ ...args, file_path: march, monthly_eur_buys: {
      ...args.monthly_eur_buys, transition: { through: "2026-02-28", reconciliation_id: "TEST", balances_and_fees_reconciled: true },
    } });
    expect(result.exec.payload.created).toBe(1);
  });

  it.each(["fifo", "weighted_average"])("refuses a stale opening after a full %s disposal", async method => {
    const tool = env();
    load(sale, first);
    const firstPlan = await tool.book({ cost_basis: basis(method) });
    expect(firstPlan.exec.payload.cost_basis?.closing_lots).toEqual([]);
    for (const j of tool.ledger.values()) j.registered = true;
    load(["01/03/2026 10:00:00", "OR-SECOND-SALE", ...sale.slice(2)]);
    const dry = await tool.run({ file_path: march, cost_basis: {
      ...basis(method), as_of: "2026-02-28",
      lots: [{ reference: "OR-FIRST", acquired_on: "2026-02-10", isin: first[3], quantity: "1", carrying_cents: 1050 }],
    } });
    expect(dry.payload.plan_handle).toBeUndefined();
  });

  it("accepts unchanged holdings or a documented correction with a fresh reconciliation", async () => {
    const tool = env();
    load(first);
    const { exec } = await tool.book({ cost_basis: basis("fifo"), monthly_mixed });
    tool.ledger.get(9001)!.registered = true;
    load(marchBuy);
    const lots = exec.payload.cost_basis!.closing_lots;
    const opening = { ...basis("fifo"), as_of: "2026-02-28", lots };
    const preview = async (changes: object) => (await tool.run({
      file_path: march, cost_basis: { ...opening, ...changes },
    })).payload.plan_handle;
    expect(await preview({})).toBeDefined();
    const change = { lots: [{ ...lots[0], carrying_cents: 900 }], adjustment_id: "LY-ADJUSTMENT-1" };
    expect(await preview(change)).toBeUndefined();
    expect(await preview({ ...change, reconciliation_id: "LY-202602" })).toBeDefined();
  });

  it.each(["12/02/2026 11:15:16", "20/02/2026 09:00:00"])("blocks an earlier buy on %s after a recorded disposal", async date => {
    const tool = env();
    load(sale, first);
    const reporting_method = "efs_fair_value";
    await tool.book({ reporting_method, cost_basis: basis("weighted_average") });
    for (const j of tool.ledger.values()) j.registered = true;
    load([date, ...next.slice(1)]);
    const dry = await tool.run({ reporting_method });
    expect(dry.payload.plan_handle).toBeUndefined();
    expect(tool.created).toHaveLength(2);
  });

  it.each([undefined, "efs_fair_value", "efs_micro_abridged_cost"])("withholds the confirmation of an ordinary purchase on mismatched readback (%s)", async reporting_method => {
    const tool = env();
    load(first);
    tool.api.journals.get.mockImplementation(async id => {
      const entry = structuredClone(tool.ledger.get(id)!);
      for (const p of entry.postings!) p.amount = 999;
      return entry;
    });
    const { exec } = await tool.book({ reporting_method });
    expect(exec.payload.unconfirmed_journal_ids ?? []).toEqual([]);
    expect(exec.payload.results[0]).toMatchObject({ status: "indeterminate", confirmation_blocked: true });
    expect(tool.created).toHaveLength(1);
  });

  it("binds the MCP account to the saved statement code between months", async () => {
    const tool = env();
    const { exec } = await tool.book(mcpMonth("2026-02", "first-account"));
    expect(exec.payload.created).toBe(1);
    tool.ledger.get(9001)!.registered = true;
    const preview = async (id: string) => (await tool.run(mcpMonth("2026-03", id, exec.payload.cost_basis!.closing_lots))).payload;
    expect((await preview("second-account")).plan_handle).toBeUndefined();
    expect((await preview("first-account")).plan_handle).toBeDefined();
  });

  it.each([[true, false], [false, false], [true, true], [false, true]])("claims a conversion once across distributions and monthly trades (distribution first %s, MCP %s)", async (distributionFirst, mcp) => {
    const trades = env();
    const dist = setupPoolTool<LightyearTradesPayload>("book_lightyear_distributions", {
      file_path: defaults.file_path, broker_account: 1120, income_account: 8330, tax_account: 8610, fee_account: 8610,
    }, {store: trades.store});
    const legs = [
      ["18/02/2026 10:00:00", "CN-SHARED", "", "", "Conversion", "0", "USD", "0", "-60", "0.85", "0", "-60", "0"],
      ["18/02/2026 10:00:00", "CN-SHARED", "", "", "Conversion", "0", "EUR", "0", "51", "1.17647", "0", "51", "0"],
    ];
    const dividend = ["18/02/2026 09:59:58", "DD-NEW", "AMD", "US0079031078", "Dividend", "0", "USD", "0", "60", "0", "0", "60", "0"];
    const [before, after] = distributionFirst ? [dist, trades] : [trades, dist];
    load(distributionFirst ? dividend : first, ...legs);
    const tradesArgs = mcp ? mcpMonth("2026-02", "first-account") : { monthly_mixed };
    await before.book(distributionFirst ? {} : tradesArgs);
    expect(before.created).toHaveLength(1);
    after.ledger.set(9001, { ...before.ledger.get(9001)!, registered: true });
    load(distributionFirst ? first : dividend, ...legs);
    const { dry } = await after.book(distributionFirst ? tradesArgs : {});
    expect(dry.payload.results?.filter(row => row.status !== "manual_review") ?? []).toEqual([]);
    expect(after.created).toHaveLength(0);
  });
});
