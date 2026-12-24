import { describe, expect, it } from "vitest";
import { exactEuroAmount, readAmountsWithinCents, sumExactAmounts, exactAmountsWithinCents } from "./money-cents.js";
import { positiveEurAmount } from "./banking/eur-amount-proof.js";
import { confirmedDistributionEvidence } from "./banking/reconciliation/confirmed-transfer-proof.js";
import { checkReceiptLedger } from "./banking/receipt-ledger-check.js";
import type { Transaction } from "./types/api.js";
import { extractTrades } from "./lightyear/trade-extraction.js";
import { matchSellsToCapitalGains } from "./lightyear/trade-projection.js";
import type { AccountStatementRow, CapitalGainsRow } from "./lightyear/csv.js";

// Astra EV3 P2–P4: the EV3 float-edge fixes rounded each operand to cents before comparing, so excess precision
// read back from the API (EUR 500.014, five postings of EUR 20.004) fell inside a one-cent bound. Comparisons are
// now exact: float noise around a whole cent snaps to it, a genuine sub-cent part is kept.

describe("exact amount comparison (Astra EV3 P2)", () => {
  it("keeps a genuine sub-cent part and snaps float noise", () => {
    expect(readAmountsWithinCents(500.014, 500, 1)).toBe(false);
    expect(readAmountsWithinCents(500.01, 500, 1)).toBe(true);
    expect(readAmountsWithinCents(500.0100001, 500, 1)).toBe(false);
    expect(readAmountsWithinCents(0.1 + 0.2, 0.31, 1)).toBe(true);
    expect(readAmountsWithinCents(10.01 - 0.00000000000001, 10, 1)).toBe(true);
    expect(readAmountsWithinCents(100.02, 100, 1)).toBe(false);
    expect(readAmountsWithinCents(1e-7, 0, 0)).toBe(false);
    expect(readAmountsWithinCents(1e21, 1e21, 0)).toBe(false);
    expect(readAmountsWithinCents(Number.NaN, 1, 1)).toBe(false);
  });

  it("sums exactly and refuses an unproved addend", () => {
    const sum = sumExactAmounts(Array.from({ length: 5 }, () => exactEuroAmount(20.004)));
    expect(sum && exactAmountsWithinCents(sum, exactEuroAmount(100)!, 1)).toBe(false);
    expect(sum && exactAmountsWithinCents(sum, exactEuroAmount(100.02)!, 0)).toBe(true);
    expect(sumExactAmounts([exactEuroAmount(1), exactEuroAmount(Number.POSITIVE_INFINITY)])).toBeUndefined();
  });

  it("a EUR row whose nominal carries 1.4 cents of drift over its base is a conflict", () => {
    expect(positiveEurAmount({ amount: 100.014, base_amount: 100, cl_currencies_id: "EUR" })).toEqual({ ok: false, reason: "eur_nominal_base_conflict" });
    expect(positiveEurAmount({ amount: 100.01, base_amount: 100, cl_currencies_id: "EUR" }).ok).toBe(true);
  });

  it("a confirmed distribution read back as EUR 500.014 against a reviewed EUR 500 is drift", () => {
    const evidence = (amount: number) => confirmedDistributionEvidence(
      { id: 1, cl_currencies_id: "EUR", items: [{ relation_table: "accounts", accounts_id: 1360, amount, base_amount: amount }] } as unknown as Transaction,
      [{ related_table: "accounts", related_id: 1360, amount: 500 }]);
    expect(evidence(500.014)).toEqual({ ok: false, reason: "distribution_material_drift" });
    expect(evidence(500.01).ok).toBe(true);
  });
});

describe("exact nominal / rate check (Astra EV3 P3)", () => {
  const row = (nominal: number, base: number, rate: number) =>
    positiveEurAmount({ amount: nominal, base_amount: base, currency_rate: rate, cl_currencies_id: "JPY" });

  it("JPY 18,422 at 160.010423 is 0.01 + 1/(100 × rate) from EUR 115.12: a conflict; one rate unit up agrees", () => {
    expect(row(18_422, 115.12, 160.010423)).toEqual({ ok: false, reason: "nominal_rate_base_conflict" });
    expect(row(18_422, 115.12, 160.010422).ok).toBe(false);
    expect(row(18_422, 115.12, 160.010424).ok).toBe(true);
  });

  it("JPY 15,141 against EUR 100.46 at 150.701702 is a conflict; one rate unit up agrees", () => {
    expect(row(15_141, 100.46, 150.701702).ok).toBe(false);
    expect(row(15_141, 100.46, 150.701701).ok).toBe(false);
    expect(row(15_141, 100.46, 150.701703).ok).toBe(true);
  });

  it("exactly one cent is inside at a rate of 2, two cents outside", () => {
    expect(positiveEurAmount({ amount: 200.02, base_amount: 100, currency_rate: 2, cl_currencies_id: "USD" }).ok).toBe(true);
    expect(positiveEurAmount({ amount: 200.04, base_amount: 100, currency_rate: 2, cl_currencies_id: "USD" }).ok).toBe(false);
    expect(positiveEurAmount({ amount: 199.98, base_amount: 100, currency_rate: 2, cl_currencies_id: "USD" }).ok).toBe(true);
    expect(positiveEurAmount({ amount: 199.96, base_amount: 100, currency_rate: 2, cl_currencies_id: "USD" }).ok).toBe(false);
  });
});

describe("exact receipt-ledger sums (Astra EV3 P4)", () => {
  const decide = (bank: readonly number[], contra: readonly number[]) => checkReceiptLedger({
    tx: { id: 4001, accounts_id: 1020, accounts_dimensions_id: 500, status: "CONFIRMED", type: "D", clients_id: 7, amount: 100, cl_currencies_id: "EUR", date: "2026-09-10" } as Transaction,
    expectedBankDirection: "D",
    invoices: [{ gross_price: 100, sale_invoice_type: "INVOICE", table: "sale_invoices", id: 77, clients_id: 7, ledger_accounts_id: 1210, amount: 100 }],
    journals: [{ id: 28013080, clients_id: 7, operation_type: "TRANSACTION", operations_id: 4001, registered: true, is_deleted: false, cl_currencies_id: "EUR", postings: [
      ...bank.map(amount => ({ accounts_id: 1020, accounts_dimensions_id: 500, type: "D", amount })),
      ...contra.map(amount => ({ accounts_id: 1210, type: "C", amount })),
    ] } as never],
  });

  it("five EUR 20.004 legs on each side total EUR 100.02: a mismatch, never ok", () => {
    const result = decide(Array(5).fill(20.004), Array(5).fill(20.004));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("ledger_posting_mismatch");
  });

  it("four EUR 25 legs on each side agree; a single EUR 1e15 pair fails as a mismatch, not a thrown error", () => {
    expect(decide(Array(4).fill(25), Array(4).fill(25)).ok).toBe(true);
    expect(() => decide([1e15], [1e15])).not.toThrow();
    expect(decide([1e15], [1e15]).ok).toBe(false);
  });
});

describe("exact Lightyear FIFO proceeds bounds (Astra EV3 P5)", () => {
  const sale = (cents: number): AccountStatementRow[] => [{
    row_index: 0, date: "13/07/2026 13:41:07", reference: "OR-EURSELL01", ticker: "AAPL", isin: "US0378331005", type: "Sell",
    quantity: 10, ccy: "EUR", price_per_share: cents / 1000, gross_amount: cents / 100, fx_rate: 0, fee: 0, net_amount: cents / 100, tax_amount: 0,
  }];
  const gain = (proceeds: number, basis: number): CapitalGainsRow => ({
    date: "13/07/2026 13:41:07", ticker: "AAPL", name: "Apple", isin: "US0378331005", country: "United States",
    fees_eur: 0, quantity: 10, cost_basis_eur: basis, proceeds_eur: proceeds, capital_gains_eur: Math.round((proceeds - basis) * 100) / 100,
  });

  it.each([
    [102, 1.00, 1.02],
    [2997, 30.00, 29.97],
    [998, 10.00, 9.98],
    [9990, 100.00, 99.90],
  ])("a %i-cent sale with two same-identity gains rows (%f at the bound, %f exact) is ambiguous: no basis is chosen", (cents, boundary, exact) => {
    const warnings: string[] = [];
    const matched = matchSellsToCapitalGains(extractTrades(sale(cents)).trades, [gain(boundary, 0.5), gain(exact, 0.25)], warnings);
    expect(matched.has("OR-EURSELL01")).toBe(false);
    expect(warnings.some(warning => warning.startsWith("Ambiguous gains report match"))).toBe(true);
  });

  it("the same sale with only the exact row matches it", () => {
    const warnings: string[] = [];
    const matched = matchSellsToCapitalGains(extractTrades(sale(102)).trades, [gain(1.02, 0.25)], warnings);
    expect(matched.get("OR-EURSELL01")?.cost_basis_eur).toBe(0.25);
  });
});
