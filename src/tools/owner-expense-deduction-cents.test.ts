import { describe, expect, it, vi } from "vitest";
import { loadMutant } from "../__fixtures__/boundary-mutation.js";

type EstonianTax = typeof import("./estonian-tax.js");

// Owner decision 2026-12-16 (EV3 float-edge sweep, class (a)): an owner expense's deductible VAT equal to the
// gross VAT to the cent is a full deduction, a cent less is partial, decided in integer cents (before, a
// cent less was taken as full for some amounts: |23.99 − 24| is above 0.01, |0.29 − 0.3| below).
const api = () => ({
  readonly: {
    getVatInfo: vi.fn().mockResolvedValue({ vat_number: "EE123456789" }),
    getPurchaseArticles: vi.fn().mockResolvedValue([]),
    getAccounts: vi.fn().mockResolvedValue([
      { id: 5000, is_valid: true, is_vat_account: false, allows_dimensions: false, account_type_est: "Kulud" },
      { id: 1510, is_valid: true, is_vat_account: true, allows_dimensions: false, account_type_est: "Varad" },
      { id: 2110, is_valid: true, is_vat_account: false, allows_dimensions: false, account_type_est: "Kohustused" },
    ]),
    getAccountDimensions: vi.fn().mockResolvedValue([]),
  },
  clients: { get: vi.fn().mockResolvedValue({ id: 1, name: "Owner" }) },
});

describe("owner expense deduction mode in integer cents", () => {
  // VAT EUR 0.03–999.99 in 2,000 steps; the deductible amount the VAT itself (full) or a cent less (partial).
  const VATS = Array.from({ length: 2_000 }, (_, i) => 3 + Math.floor(i * 99_996 / 1_999));
  const mode = async (module: EstonianTax, vatCents: number, less: number) => {
    const projection = await module.computeOwnerExpenseJournalProjection(api() as never, {
      owner_client_id: 1, effective_date: "2026-11-02", description: "Expense", net_amount: 1000, vat_rate: 0.24,
      vat_amount: vatCents / 100, deductible_vat_amount: (vatCents - less) / 100, expense_account: 5000,
    });
    if (!projection.ok) throw new Error(JSON.stringify(projection).slice(0, 300));
    return (projection as unknown as { projection: { vat_deduction_mode: string } }).projection.vat_deduction_mode;
  };
  const misjudged = async (module: EstonianTax, limit = Infinity) => {
    const wrong: string[] = [];
    for (const vat of VATS) {
      if (await mode(module, vat, 0) !== "full") wrong.push(`${vat} full`);
      if (await mode(module, vat, 1) !== "partial") wrong.push(`${vat} partial`);
      if (wrong.length >= limit) break;
    }
    return wrong.slice(0, 10);
  };

  it("equal to the cent is full, a cent less is partial, for every swept VAT", async () => {
    expect(await misjudged(await import("./estonian-tax.js"))).toEqual([]);
  });

  it("the sweep kills the float comparison it replaced", async () => {
    const reverted = await loadMutant<EstonianTax>("tools/estonian-tax.ts",
      "eurosWithinTolerance(deductible_vat_amount, grossVat, 0)", "Math.abs(deductible_vat_amount - grossVat) < 0.01");
    expect((await misjudged(reverted, 1)).length).toBeGreaterThan(0);
  });
});
