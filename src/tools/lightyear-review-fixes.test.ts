import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileCapped } from "../bounded-read.js";
import { resolveFileInput } from "../file-validation.js";
import { lightyearStatementCsv } from "../__fixtures__/lightyear-rows.js";
import { setupPoolTool } from "../__fixtures__/lightyear-pool-harness.js";
import { mcpAccountBindings } from "../lightyear/mcp-account-binding.js";
import type { LightyearDistributionsPayload, LightyearTradesPayload } from "./lightyear-investments.js";

vi.mock("../bounded-read.js", async () => ({ ...await vi.importActual<typeof import("../bounded-read.js")>("../bounded-read.js"), readFileCapped: vi.fn() }));
vi.mock("../file-validation.js", () => ({ resolveFileInput: vi.fn() }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));

type Refusal = { category?: string; error?: string };
type Trades = LightyearTradesPayload & Refusal;
type Income = LightyearDistributionsPayload & Refusal;

const eur = (amount: number) => ({ amount, currency: "EUR" });
const fillTime = "2026-03-10T10:00:00Z";
const buy = {
  type: "ORDER", state: "COMPLETE", time: fillTime, bookedTime: fillTime, instrumentId: "asset", amount: eur(-101),
  details: { side: "BUY", filledQuantity: 1, fillTime, averagePrice: eur(100), totalCostOrProceeds: eur(101),
    valueExcludingFees: eur(100), fees: { EXECUTION_FEE: eur(1) }, conversions: [] },
};
const dividend = {
  type: "DIVIDEND", state: "COMPLETE", time: fillTime, bookedTime: fillTime, instrumentId: "asset", amount: eur(8.5),
  details: { grossAmount: eur(10), netAmount: eur(8.5), taxAmount: eur(1.5), originalCurrency: "EUR", payoutCurrency: "EUR" },
};
/** The same movement on a later day. */
const afterDays = <T extends typeof buy | typeof dividend>(item: T, days: number): T => {
  const at = new Date(Date.parse(fillTime) + days * 86_400_000).toISOString();
  return { ...item, time: at, bookedTime: at, details: { ...item.details, ...("fillTime" in item.details ? { fillTime: at } : {}) } };
};
function window(item: unknown, account_id: string) {
  return { account_id, from: "2026-03-01", through: "2026-03-19", booked_through: new Date().toISOString().slice(0, 10), reconciled: true,
    pages: [{ page: 0, response: { hasMore: false, items: [item],
      instruments: { asset: { type: "COMMON_STOCK", currency: "EUR", symbol: "AMD", isin: "US0079031078" } } } }] };
}
const tradeArgs = { file_path: undefined, investment_account: 1550, broker_account: 1120, fee_account: 8335, gain_loss_account: 8330,
  loss_account: 8335, fx_account: 8500, lightyear_account: "TESTACCT1" };
const incomeArgs = { file_path: undefined, broker_account: 1120, income_account: 8330, tax_account: 8610, lightyear_account: "TESTACCT1" };
/** CSV runs: the harness supplies the statement path. */
const { file_path: _tradePath, lightyear_account: _tradeAccount, ...csvTradeArgs } = tradeArgs;
const { file_path: _incomePath, lightyear_account: _incomeAccount, ...csvIncomeArgs } = incomeArgs;

beforeEach(() => {
  vi.mocked(resolveFileInput).mockImplementation(async input => ({ path: input }));
});

describe("Lightyear MCP account id binding (L-M1)", () => {
  it.each([
    ["trades", "book_lightyear_trades", tradeArgs, buy],
    ["income", "book_lightyear_distributions", incomeArgs, dividend],
  ] as const)("%s: same id is a duplicate, another spelling is refused, an owner re-bind books only later days", async (_label, toolName, args, item) => {
    const tool = setupPoolTool<Trades & Income>(toolName, args);
    const first = await tool.book({ mcp_activity: window(item, "acct-example") });
    expect(first.exec.payload.new_entries, JSON.stringify(first.exec.payload)).toBe(1);
    expect(tool.created).toHaveLength(1);
    tool.ledger.get(9001)!.registered = true;
    expect(mcpAccountBindings.read()).toEqual([expect.objectContaining({ lightyear_account: "TESTACCT1", broker_account: 1120, broker_dimension_id: null })]);

    const same = await tool.run({ mcp_activity: window(item, "acct-example") });
    expect(same.payload).toMatchObject({ new_entries: 0, duplicates_skipped: 1 });

    for (const spelling of ["ACCT-EXAMPLE", "acct_example"]) {
      const other = await tool.run({ mcp_activity: window(item, spelling) });
      expect(other.result.isError).toBe(true);
      expect(other.payload.category).toBe("mcp_account_id_mismatch");
      expect(other.payload.error).toContain("Nothing is written");
    }
    expect(tool.created).toHaveLength(1);

    const rebound = await tool.book({ mcp_activity: window(item, "ACCT-EXAMPLE"), rebind_mcp_account_id: true });
    expect(rebound.exec.result.isError, JSON.stringify(rebound.exec.payload)).toBeFalsy();
    // The references of the new id show nothing about what is booked under the old one.
    expect(tool.created).toHaveLength(1);
    expect(JSON.stringify(rebound.dry.payload)).toMatch(/journal(?:\(s\))? 9001/i);
    await tool.book({ mcp_activity: window(afterDays(item, 1), "ACCT-EXAMPLE"), rebind_mcp_account_id: true });
    expect(tool.created).toHaveLength(2);
    // The new id is now the bound one; the old spelling is refused.
    expect((await tool.run({ mcp_activity: window(item, "ACCT-EXAMPLE") })).payload.category).toBeUndefined();
    expect((await tool.run({ mcp_activity: window(item, "acct-example") })).payload.category).toBe("mcp_account_id_mismatch");
  });

  it("refuses on execute when another spelling was bound after the dry run", async () => {
    const tool = setupPoolTool<Trades>("book_lightyear_trades", tradeArgs);
    const dry = await tool.run({ mcp_activity: window(buy, "acct-example") });
    expect(dry.payload.plan_handle).toBeDefined();
    const other = setupPoolTool<Trades>("book_lightyear_trades", tradeArgs);
    await other.book({ mcp_activity: window({ ...buy, time: "2026-03-11T10:00:00Z", bookedTime: "2026-03-11T10:00:00Z",
      details: { ...buy.details, fillTime: "2026-03-11T10:00:00Z" } }, "ACCT-EXAMPLE") });
    expect(other.created).toHaveLength(1);
    const exec = await tool.run({ mcp_activity: window(buy, "acct-example"), dry_run: false, plan_handle: dry.payload.plan_handle });
    expect(exec.payload.category).toBe("mcp_account_id_mismatch");
    expect(tool.create).not.toHaveBeenCalled();
  });

  it("binds the resolved broker dimension, so omitting an auto-filled dimension does not bypass the check", async () => {
    const tool = setupPoolTool<Trades>("book_lightyear_trades", tradeArgs);
    const accounts = (await tool.api.readonly.getAccounts()) as Array<{ id: number }>;
    tool.api.readonly.getAccounts.mockResolvedValue(accounts.map(a => a.id === 1120 ? { ...a, allows_dimensions: true } : a));
    tool.api.readonly.getAccountDimensions.mockResolvedValue([{ id: 77, accounts_id: 1120, title_est: "Lightyear", is_deleted: false }]);
    const first = await tool.book({ mcp_activity: window(buy, "acct-example"), broker_dimension_id: 77 });
    expect(first.exec.payload.new_entries, JSON.stringify(first.exec.payload)).toBe(1);
    expect(mcpAccountBindings.read()).toEqual([expect.objectContaining({ broker_account: 1120, broker_dimension_id: 77 })]);
    const omitted = await tool.run({ mcp_activity: window(buy, "ACCT-EXAMPLE") });
    expect(omitted.payload.category).toBe("mcp_account_id_mismatch");
    expect(tool.created).toHaveLength(1);
  });

  it("trims the account id and refuses rebind without MCP activity", async () => {
    const tool = setupPoolTool<Trades>("book_lightyear_trades", tradeArgs);
    await tool.book({ mcp_activity: window(buy, "acct-example") });
    tool.ledger.get(9001)!.registered = true;
    expect((await tool.run({ mcp_activity: window(buy, " acct-example ") })).payload).toMatchObject({ duplicates_skipped: 1 });
    vi.mocked(readFileCapped).mockResolvedValue(Buffer.from(lightyearStatementCsv([])));
    const csv = await tool.run({ file_path: "/tmp/AccountStatement-LY-TESTACCT1-2026-03-01_2026-03-31_en.csv", rebind_mcp_account_id: true });
    expect(csv.payload.category).toBe("lightyear_activity_review");
  });
});

describe("Lightyear CSV rows the booking tools do not handle", () => {
  const validBuy = ["10/03/2026 10:00:00", "OR-AAA1111111", "AMD", "US0079031078", "Buy", "1", "EUR", "100", "101", "", "1", "100", ""];
  const fee = ["11/03/2026 10:00:00", "FE-1", "", "", "Fee", "", "EUR", "", "-5", "", "", "-5", ""];
  const upper = ["12/03/2026 10:00:00", "OR-BBB2222222", "AMD", "US0079031078", "BUY", "1", "EUR", "100", "100", "", "0", "100", ""];

  it("warns about unknown and mis-cased types in both booking tools (L-m1)", async () => {
    vi.mocked(readFileCapped).mockResolvedValue(Buffer.from(lightyearStatementCsv([validBuy, fee, upper])));
    const trades = await setupPoolTool<Trades>("book_lightyear_trades", csvTradeArgs).run();
    expect(trades.payload.new_entries).toBe(1);
    const warning = (trades.payload.warnings ?? []).find(w => w.includes("neither book_lightyear_trades nor book_lightyear_distributions"));
    expect(warning).toContain("2 statement row(s)");
    expect(warning).toContain("BUY");
    expect(warning).toContain("Fee");

    const income = await setupPoolTool<Income>("book_lightyear_distributions", csvIncomeArgs).run();
    expect((income.payload.warnings ?? []).some(w => w.includes("2 statement row(s)"))).toBe(true);
  });

  it("does not warn when every type is known", async () => {
    vi.mocked(readFileCapped).mockResolvedValue(Buffer.from(lightyearStatementCsv([validBuy])));
    const trades = await setupPoolTool<Trades>("book_lightyear_trades", csvTradeArgs).run();
    expect((trades.payload.warnings ?? []).some(w => w.includes("neither book_lightyear_trades"))).toBe(false);
  });

  it("routes a trade with an empty Reference to review instead of a create (L-m2)", async () => {
    const blank = [validBuy[0]!, "", ...validBuy.slice(2)];
    vi.mocked(readFileCapped).mockResolvedValue(Buffer.from(lightyearStatementCsv([blank, blank, validBuy])));
    const tool = setupPoolTool<Trades>("book_lightyear_trades", csvTradeArgs);
    const { dry, exec } = await tool.book();
    expect(dry.payload.duplicates_skipped).toBe(0);
    expect(dry.payload.results.filter(row => row.status === "would_create")).toHaveLength(1);
    const held = dry.payload.results.filter(row => row.status === "skipped");
    expect(held).toHaveLength(2);
    expect(held.every(row => String(row.skip_reason).includes("empty Reference"))).toBe(true);
    expect((dry.payload.warnings ?? []).some(w => w.includes("[reference_missing]"))).toBe(true);
    expect(exec.payload.created).toBe(1);
    expect(exec.payload.execution_report?.status).not.toBe("partial_execution");
    expect(tool.created.map(j => j.document_number)).toEqual(["LY:OR-AAA1111111"]);
  });
});
