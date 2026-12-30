import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { files, forgetBooks, input, start, TODAY, tool, type Source } from "../__fixtures__/lightyear-books.js";
import { apr, at, basis, mar } from "../__fixtures__/lightyear-property-history.js";
import { twinDeposit, twinOrder } from "../__fixtures__/lightyear-twin.js";
import { readFileCapped } from "../bounded-read.js";
import { resolveFileInput } from "../file-validation.js";

vi.mock("../bounded-read.js", async () => ({ ...await vi.importActual<typeof import("../bounded-read.js")>("../bounded-read.js"), readFileCapped: vi.fn() }));
vi.mock("../file-validation.js", () => ({ resolveFileInput: vi.fn() }));
vi.mock("../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-04-10T12:00:00Z"));
  vi.mocked(resolveFileInput).mockImplementation(async path => ({ path }));
  vi.mocked(readFileCapped).mockImplementation(async path => Buffer.from(files.get(String(path)) ?? ""));
});
afterEach(forgetBooks);

const reporting_method = "efs_fair_value";
const mixed = (month: string) => ({ monthly_mixed: {
  month, reconciliation_id: basis.reconciliation_id, complete_statement_confirmed: true, balances_and_fees_reconciled: true,
} });
async function saved(source: Source, monthly: boolean, closed = false) {
  const base = start("fifo", 0), buy = tool("trades", base);
  const rows = [twinDeposit(at("2026-03-01"), 1000), twinOrder(at("2026-03-08"), "Buy", "SAP", 2, 100)];
  if (closed) rows.push(twinOrder(at("2026-03-09"), "Sell", "SAP", 2, 100));
  const march = input({ source, from: source === "csv" ? "2026-02-15" : "2026-03-01", through: mar,
    ...(monthly && { month: "2026-03" }) }, [], rows);
  await buy.book({ ...march, reporting_method, cost_basis: basis, ...(monthly && mixed("2026-03")) });
  expect(buy.created).toHaveLength(closed && !monthly ? 2 : 1);
  vi.setSystemTime(new Date(TODAY + "T12:00:00Z"));
  const sale = tool("trades", { ...base, env: buy });
  // The April reading starts after the March purchase. Its price survives only in saved movements.
  const args = (price: number, intermediate = false, sell = true) => ({
    ...input({ source, from: source === "csv" ? "2026-03-18" : "2026-04-01", through: apr, readFrom: "2026-03-18",
      ...(monthly && { month: "2026-04" }) }, [], [...rows,
      ...(intermediate ? [twinOrder(at("2026-04-15"), "Buy", "SAP", 2, 50)] : []),
      ...(sell ? [twinOrder(at("2026-04-20"), "Sell", "SAP", 1, price)] : [])]),
    reporting_method, ...(monthly && mixed("2026-04")),
  });
  return { sale, args, resume: () => tool("trades", { ...base, env: sale }) };
}

it.each(["2", "4"])("uses a retained purchase price only for an unchanged opening lot (%s shares)", async quantity => {
  const { sale, args, resume } = await saved("mcp", false);
  const lot = { isin: "DE0007164600", reference: "OR-20260308T090000-BUY-EUR-SAP-2", acquired_on: "2026-03-08", quantity, carrying_cents: 20000 };
  const reset = await sale.book({ ...args(50, false, false), cost_basis: { ...basis, as_of: mar, reconciliation_id: "MAR", lots: [lot] } });
  expect(reset.dry.payload.plan_handle, JSON.stringify(reset.dry.payload)).toBeDefined();
  const { payload } = await resume().run(args(50));
  if (quantity === "2") {
    expect(payload).toMatchObject({ category: "lightyear_cost_basis_review", error: expect.stringMatching(/100 EUR.*50 EUR.*split/) });
    expect(payload.plan_handle).toBeUndefined();
  } else {
    expect(payload).toMatchObject({ plan_handle: expect.any(String), cost_basis: { as_of: mar, closing_lots: [{ quantity: "3", carrying_cents: 15000 }] } });
  }
});

for (const source of ["csv", "mcp"] as const) {
  it.each([false, true])(`${source} saved lots check a price jump before a partial sale (monthly %s)`, async monthly => {
    const { sale, args } = await saved(source, monthly);
    const data = args(50);
    const held = await sale.run(data);
    expect(held.payload).toMatchObject({ category: "lightyear_cost_basis_review", error: expect.stringMatching(/100 EUR.*50 EUR.*split/) });
    expect(held.payload.plan_handle).toBeUndefined();
    expect(sale.created).toEqual([]);
    // A real price drop can be confirmed on this reading.
    const drop = await sale.run({ ...data, cost_basis: basis });
    expect(drop.payload).toMatchObject({ plan_handle: expect.any(String), cost_basis: { closing_lots: [{ quantity: "1", carrying_cents: 10000 }] } });
    // For a split, reconcile the doubled quantity without changing total cost.
    const reset = { ...basis, as_of: mar, lots: [{ isin: "DE0007164600", reference: "LOT-A", acquired_on: "2026-03-08", quantity: "4", carrying_cents: 20000 }] };
    const adjusted = await sale.book({ ...data, cost_basis: reset });
    expect(adjusted.dry.payload).toMatchObject({ cost_basis: { closing_lots: [{ quantity: "3", carrying_cents: 15000 }] } });
    expect(sale.created[0]?.postings).toContainEqual(expect.objectContaining({ accounts_id: 1550, type: "C", amount: 50 }));
  });
}

it("checks both directions at the exact 1.8 threshold", async () => {
  const { sale, args } = await saved("mcp", false);
  for (const price of [55.56, 179.99]) expect((await sale.run(args(price))).payload.plan_handle).toBeDefined();
  for (const price of [55.55, 180]) expect((await sale.run(args(price))).payload.category).toBe("lightyear_cost_basis_review");
});

it("a jump on an intervening purchase holds the subsequent sale, not the purchase", async () => {
  const { sale, args } = await saved("mcp", false);
  expect((await sale.run(args(51, true, false))).payload.plan_handle).toBeDefined();
  expect((await sale.run(args(51, true))).payload.category).toBe("lightyear_cost_basis_review");
});

it("does not carry a price check across a full exit", async () => {
  const { sale, args } = await saved("mcp", false, true);
  expect((await sale.run(args(51, true))).payload.plan_handle).toBeDefined();
});
