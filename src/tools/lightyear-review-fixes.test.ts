import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileCapped } from "../bounded-read.js";
import { resolveFileInput } from "../file-validation.js";
import { lightyearStatementCsv } from "../__fixtures__/lightyear-rows.js";
import { poolOpening, setupPoolTool } from "../__fixtures__/lightyear-pool-harness.js";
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
  return { account_id, read_from: "2025-12-18", from: "2026-03-01", through: "2026-03-19", booked_through: new Date().toISOString().slice(0, 10), reconciled: true,
    pages: [{ page: 0, response: { hasMore: false, items: [item].flat(),
      instruments: { asset: { type: "COMMON_STOCK", currency: "EUR", symbol: "AMD", isin: "US0079031078" } } } }] };
}
const tradeArgs = { file_path: undefined, investment_account: 1550, broker_account: 1120, fee_account: 8335, reporting_method: "efs_fair_value", gain_loss_account: 8330,
  loss_account: 8335, fx_account: 8500, lightyear_account: "TESTACCT1" };
const incomeArgs = { file_path: undefined, broker_account: 1120, income_account: 8330, tax_account: 8610, lightyear_account: "TESTACCT1" };
/** CSV runs: the harness supplies the statement path. */
const { file_path: _tradePath, lightyear_account: _tradeAccount, ...csvTradeArgs } = tradeArgs;
const { file_path: _incomePath, lightyear_account: _incomeAccount, ...csvIncomeArgs } = incomeArgs;

beforeEach(() => {
  vi.mocked(resolveFileInput).mockImplementation(async input => ({ path: input }));
});

describe("the Lightyear account id says nothing about what is booked", () => {
  it.each([
    ["trades", "book_lightyear_trades", tradeArgs, buy],
    ["income", "book_lightyear_distributions", incomeArgs, dividend],
  ] as const)("%s: the same movement read under another id is a duplicate, a later one is booked", async (_label, toolName, args, item) => {
    const tool = setupPoolTool<Trades & Income>(toolName, args, { pool: [poolOpening(0, 0, "1")] });
    await tool.book({ mcp_activity: window(item, "acct-example") });
    expect(tool.created).toHaveLength(1);
    tool.ledger.get(9001)!.registered = true;
    for (const id of ["acct-example", " acct-example ", "ACCT-EXAMPLE", "other"]) {
      expect((await tool.run({ mcp_activity: window(item, id) })).payload, id).toMatchObject({ new_entries: 0, duplicates_skipped: 1 });
    }
    const later = await tool.book({ mcp_activity: window([afterDays(item, 1), item], "other") });
    expect(tool.created, JSON.stringify(later.dry.payload)).toHaveLength(2);
  });
});

describe("Lightyear CSV rows the booking tools do not handle", () => {
  const validBuy = ["10/03/2026 10:00:00", "OR-AAA1111111", "AMD", "US0079031078", "Buy", "1", "EUR", "100", "101", "", "1", "100", ""];
  const fee = ["11/03/2026 10:00:00", "FE-1", "", "", "Fee", "", "EUR", "", "-5", "", "", "-5", ""];
  const upper = ["12/03/2026 10:00:00", "OR-BBB2222222", "AMD", "US0079031078", "BUY", "1", "EUR", "100", "100", "", "0", "100", ""];

  it("warns about unknown and mis-cased types in both booking tools (L-m1)", async () => {
    vi.mocked(readFileCapped).mockResolvedValue(Buffer.from(lightyearStatementCsv([validBuy, fee, upper])));
    const trades = await setupPoolTool<Trades>("book_lightyear_trades", csvTradeArgs, { pool: [poolOpening(0, 0, "1")] }).run();
    expect(trades.payload.new_entries).toBe(1);
    const warning = (trades.payload.warnings ?? []).find(w => w.includes("neither book_lightyear_trades nor book_lightyear_distributions"));
    expect(warning).toContain("2 statement row(s)");
    expect(warning).toContain("BUY");
    expect(warning).toContain("Fee");

    const income = await setupPoolTool<Income>("book_lightyear_distributions", csvIncomeArgs, { pool: [poolOpening(0, 0, "1")] }).run();
    expect((income.payload.warnings ?? []).some(w => w.includes("2 statement row(s)"))).toBe(true);
  });

  it("does not warn when every type is known", async () => {
    vi.mocked(readFileCapped).mockResolvedValue(Buffer.from(lightyearStatementCsv([validBuy])));
    const trades = await setupPoolTool<Trades>("book_lightyear_trades", csvTradeArgs, { pool: [poolOpening(0, 0, "1")] }).run();
    expect((trades.payload.warnings ?? []).some(w => w.includes("neither book_lightyear_trades"))).toBe(false);
  });

  it("routes a trade with an empty Reference to review instead of a create (L-m2)", async () => {
    const blank = [validBuy[0]!, "", ...validBuy.slice(2)];
    vi.mocked(readFileCapped).mockResolvedValue(Buffer.from(lightyearStatementCsv([blank, blank, validBuy])));
    const tool = setupPoolTool<Trades>("book_lightyear_trades", csvTradeArgs, { pool: [poolOpening(0, 0, "1")] });
    const { dry, exec } = await tool.book();
    expect(dry.payload.duplicates_skipped).toBe(0);
    expect(dry.payload.results.filter(row => row.status === "would_create")).toHaveLength(1);
    const held = dry.payload.results.filter(row => row.status === "skipped");
    expect(held).toHaveLength(2);
    expect(held.every(row => String(row.skip_reason).includes("empty Reference"))).toBe(true);
    expect((dry.payload.warnings ?? []).some(w => w.includes("[reference_missing]"))).toBe(true);
    expect(exec.payload.created).toBe(1);
    expect(exec.payload.execution_report?.status).not.toBe("partial_execution");
    expect(tool.created.map(j => j.document_number)).toEqual([expect.stringMatching(/^LY:OR-20260310T100000-BUY-EUR-AMD-1 #[a-f0-9]{12}$/)]);
  });
});
