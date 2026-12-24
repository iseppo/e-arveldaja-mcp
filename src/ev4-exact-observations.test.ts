import { describe, expect, it, vi } from "vitest";
import { exactAmountToNumber, exactEuroAmount, readAmountsWithinCents } from "./money-cents.js";
import { EUR_AMOUNT_OUT_OF_RANGE, positiveEurAmount } from "./banking/eur-amount-proof.js";
import { confirmedDistributionEvidence } from "./banking/reconciliation/confirmed-transfer-proof.js";
import { invoiceLinksFromTransaction, verifyInvoiceReceiptLedger, type ReceiptLedgerApi } from "./banking/receipt-ledger-check.js";
import { matchSellsToCapitalGains, withinProceedsTolerance, withinStrictTwoCents } from "./lightyear/trade-projection.js";
import { extractTrades, sellConsiderationEur, type InvestmentTrade } from "./lightyear/trade-extraction.js";
import { parseCapitalGains, type AccountStatementRow, type CapitalGainsRow } from "./lightyear/csv.js";
import type { Journal, Transaction } from "./types/api.js";

// Astra EV4 B2/B4/B5/M2: a read or stored amount is an observation and is compared exactly as its decimal
// spelling. Only float noise of a computed value (a 16- or 17-digit spelling) may snap onto its cent.

describe("observations are compared as spelled (Astra EV4 B2)", () => {
  it("12000000.010001 is not within one cent of 12000000; the float-noise sum 0.1 + 0.2 still is within a cent of 0.31", () => {
    expect(readAmountsWithinCents(12_000_000.010001, 12_000_000, 1)).toBe(false);
    expect(readAmountsWithinCents(12_000_000.01, 12_000_000, 1)).toBe(true);
    expect(readAmountsWithinCents(0.1 + 0.2, 0.31, 1)).toBe(true);
    expect(readAmountsWithinCents(0.1 + 0.2, 0.3, 0)).toBe(true);
    // FLOAT_NOISE_MIN_DIGITS both ways: a 15-digit spelling is literal, a 16-digit one (0.01 + 0.56 = 0.5700000000000001) is noise.
    expect(readAmountsWithinCents(12_000_000.0100001, 12_000_000, 1)).toBe(false);
    expect(readAmountsWithinCents(0.01 + 0.56, 0.56, 1)).toBe(true);
    expect(readAmountsWithinCents(10.01 - 0.00000000000001, 10, 1)).toBe(true);
    expect(exactEuroAmount(12_000_000.010001)).toEqual({ units: 12_000_000_010_001n, scale: 6 });
    expect(exactEuroAmount(120_000.00000001)).toEqual({ units: 12_000_000_000_001n, scale: 8 });
    expect(exactEuroAmount(0.1 + 0.2)).toEqual({ units: 30n, scale: 2 });
  });

  it("a EUR item of 12000000.010001 against a reviewed 12000000 is drift; 12000000.01 is not", () => {
    const evidence = (amount: number) => confirmedDistributionEvidence(
      { id: 40, cl_currencies_id: "EUR", items: [{ relation_table: "accounts", accounts_id: 1020, accounts_dimensions_id: 200, amount, base_amount: amount }] } as unknown as Transaction,
      [{ related_table: "accounts", related_id: 1020, related_sub_id: 200, amount: 12_000_000 }]);
    expect(evidence(12_000_000.010001)).toEqual({ ok: false, reason: "distribution_material_drift" });
    expect(evidence(12_000_000.01).ok).toBe(true);
  });

  it("USD 13,200,000 at 1.10: base 12000000.01 agrees, 12000000.010001 and 12000000.010002 conflict", () => {
    const row = (base: number) => positiveEurAmount({ amount: 13_200_000, base_amount: base, currency_rate: 1.1, cl_currencies_id: "USD" });
    expect(row(12_000_000.01).ok).toBe(true);
    expect(row(12_000_000.010001)).toEqual({ ok: false, reason: "nominal_rate_base_conflict" });
    expect(row(12_000_000.010002)).toEqual({ ok: false, reason: "nominal_rate_base_conflict" });
  });

  it("a single-sided amount beyond the safe cent range is no proof (EV4 P2 outlier)", () => {
    expect(positiveEurAmount({ amount: 1e15, cl_currencies_id: "EUR" })).toEqual({ ok: false, reason: EUR_AMOUNT_OUT_OF_RANGE });
    expect(positiveEurAmount({ base_amount: 1e15, cl_currencies_id: "USD" })).toEqual({ ok: false, reason: EUR_AMOUNT_OUT_OF_RANGE });
    expect(positiveEurAmount({ amount: 1e15, base_amount: 100, cl_currencies_id: "USD" })).toEqual({ ok: false, reason: EUR_AMOUNT_OUT_OF_RANGE });
    expect(positiveEurAmount({ amount: 90_000_000_000_000, cl_currencies_id: "EUR" }).ok).toBe(true);
  });

  it("an exact amount spells back unchanged", () => {
    expect(exactAmountToNumber({ units: 100_014n, scale: 3 })).toBe(100.014);
    expect(exactAmountToNumber({ units: 12_000_000_010_001n, scale: 6 })).toBe(12_000_000.010001);
  });
});

describe("receipt ledger keeps each observed posting through the sum (Astra EV4 B5, M2)", () => {
  const BANK = 1020, DIM = 500, RECEIVABLE = 1210;
  function api(tx: Transaction, postings: Journal["postings"], gross: number) {
    return {
      transactions: { get: vi.fn().mockResolvedValue(tx) },
      saleInvoices: { get: vi.fn().mockResolvedValue({ id: 77, clients_id: 7, receivable_accounts_id: RECEIVABLE, gross_price: gross, sale_invoice_type: "INVOICE" }) },
      purchaseInvoices: { get: vi.fn() },
      journals: {
        listAll: vi.fn().mockResolvedValue([{ id: 28013080, clients_id: 7, operation_type: "TRANSACTION", operations_id: tx.id, registered: true, is_deleted: false, cl_currencies_id: "EUR", postings }]),
        get: vi.fn(),
      },
    } as unknown as ReceiptLedgerApi;
  }

  it("a EUR 12m receipt whose registration pair reads 12000000.010001 is a bank mismatch; 12000000 is ok", async () => {
    const tx = { id: 4001, accounts_id: BANK, accounts_dimensions_id: DIM, status: "CONFIRMED", type: "D", clients_id: 7, amount: 12_000_000, cl_currencies_id: "EUR", date: "2026-09-10",
      items: [{ relation_table: "sale_invoices", relation_id: 77, amount: 12_000_000, base_amount: 12_000_000 }] } as unknown as Transaction;
    const decide = (posted: number) => verifyInvoiceReceiptLedger(api(tx, [
      { accounts_id: BANK, accounts_dimensions_id: DIM, type: "D", amount: posted },
      { accounts_id: RECEIVABLE, type: "C", amount: posted },
    ] as Journal["postings"], 12_000_000), 4001);
    expect(await decide(12_000_000.010001)).toMatchObject({ ok: false, code: "ledger_posting_mismatch", details: { leg: "bank" } });
    expect(await decide(12_000_000.010002)).toMatchObject({ ok: false, code: "ledger_posting_mismatch" });
    expect((await decide(12_000_000)).ok).toBe(true);
  });

  const m2 = (invoiceItems: readonly number[]) => {
    const tx = { id: 4001, accounts_id: BANK, accounts_dimensions_id: DIM, status: "CONFIRMED", type: "D", clients_id: 7, amount: 100.02, cl_currencies_id: "EUR", date: "2026-09-10",
      items: [
        ...invoiceItems.map(amount => ({ relation_table: "sale_invoices", relation_id: 77, amount, base_amount: amount })),
        { relation_table: "accounts", accounts_id: 8330, amount: 0.006, base_amount: 0.006 },
      ] } as unknown as Transaction;
    return { tx, run: () => verifyInvoiceReceiptLedger(api(tx, [
      { accounts_id: BANK, accounts_dimensions_id: DIM, type: "D", amount: 100.02 },
      { accounts_id: RECEIVABLE, type: "C", amount: 100.004 },
      { accounts_id: 8330, type: "C", amount: 0.016 },
    ] as Journal["postings"], 100.014), 4001) };
  };

  it.each([[[10.001, 90.013]], [[10.002, 90.012]], [[100.014]]])("the split %j of EUR 100.014 on sale 77 is summed exactly and passes", async items => {
    const { tx, run } = m2(items);
    expect(invoiceLinksFromTransaction(tx)).toEqual([{ table: "sale_invoices", id: 77, amount: 100.014 }]);
    expect((await run()).ok).toBe(true);
  });
});

describe("Lightyear gains proceeds are compared as spelled (Astra EV4 B4 P5)", () => {
  const sale = (quantity: number, price: number): AccountStatementRow[] => [{
    row_index: 0, date: "10/11/2025 08:51:32", reference: "OR-EV4SELL", ticker: "AAPL", isin: "US0378331005", type: "Sell",
    quantity, ccy: "EUR", price_per_share: price, gross_amount: quantity * price, fx_rate: 0, fee: 0, net_amount: quantity * price, tax_amount: 0,
  }];
  const gain = (proceeds: number, basis: number, quantity = 1000): CapitalGainsRow => ({
    date: "10/11/2025 08:51:32", ticker: "AAPL", name: "Apple", isin: "US0378331005", country: "United States",
    fees_eur: 0, quantity, cost_basis_eur: basis, proceeds_eur: proceeds, capital_gains_eur: proceeds - basis,
  });
  const decide = (rows: CapitalGainsRow[], quantity = 1000) => {
    const warnings: string[] = [];
    const matched = matchSellsToCapitalGains(extractTrades(sale(quantity, 119.88)).trades, rows, warnings);
    return { basis: matched.get("OR-EV4SELL")?.cost_basis_eur, warnings };
  };

  it("the 0.1 % bound decides on the spelled proceeds: 120000.00000001 is outside, 120000 inside", () => {
    expect(withinProceedsTolerance(119_880, 120_000.00000001)).toBe(false);
    expect(withinProceedsTolerance(119_880, 120_000.00000002)).toBe(false);
    expect(withinProceedsTolerance(119_880, 120_000)).toBe(true);
    expect(withinStrictTwoCents(100.02, 99.9999999999)).toBe(false);
    expect(withinStrictTwoCents(100.0199999999, 100)).toBe(true);
  });

  it("a sale of 1,000 at 119.88 against proceeds 120000.00000001 is skipped; at 120000 it matches with a warning", () => {
    expect(decide([gain(120_000.00000001, 100_000)]).basis).toBeUndefined();
    expect(decide([gain(120_000.00000002, 100_000)]).basis).toBeUndefined();
    const boundary = decide([gain(120_000, 100_000)]);
    expect(boundary.basis).toBe(100_000);
    expect(boundary.warnings.some(warning => warning.startsWith("Inexact gains report match"))).toBe(true);
  });

  it("with a second exact row the out-of-bound row is not a competitor: the exact row matches uniquely", () => {
    expect(decide([gain(120_000.00000001, 100_000), gain(119_880, 90_000)]).basis).toBe(90_000);
  });

  it("scaled by 100, proceeds 12000000.000001 is outside and 12000000 inside", () => {
    expect(decide([gain(12_000_000.000001, 10_000_000, 100_000)], 100_000).basis).toBeUndefined();
    expect(decide([gain(12_000_000.000002, 10_000_000, 100_000)], 100_000).basis).toBeUndefined();
    expect(decide([gain(12_000_000, 10_000_000, 100_000)], 100_000).basis).toBe(10_000_000);
  });

  it("a gains file's EUR figures keep the digits a number can hold: 120000.00000001 is read as spelled", () => {
    const header = "Date,Ticker,Name,ISIN,Country,Asset Class,Fees (EUR),Quantity,Cost Basis (EUR),Proceeds (EUR),Capital Gains (EUR)";
    const csv = (proceeds: string, profit: string) => `${header}\n10/11/2025 08:51:32,AAPL,Apple,US0378331005,United States,equity,0,1000,100000,${proceeds},${profit}\n`;
    expect(exactEuroAmount(parseCapitalGains(csv("120000.00000001", "20000.00000001"))[0]!.proceeds_eur)).toEqual({ units: 12_000_000_000_001n, scale: 8 });
  });
});

describe("a sell's EUR consideration is added exactly (Astra EV4)", () => {
  // EUR 10 received + FX fee 0.001 + a USD 0.02 trade fee at 1:1. The float sum is 10.020999999999999, which lies
  // beyond the inclusive EUR 0.02 bound from gains proceeds 10.041; the exact consideration 10.021 is at it.
  const trade = { ccy: "USD", eur_amount: 10, fx_fee_eur: 0.001, fee_eur: 0.02, fx_rate: 1, fx_orientation: "eur_per_foreign" } as unknown as InvestmentTrade;

  it("is 10.021, inside the bound from 10.041", () => {
    expect(10 + 0.001 + 0.02).not.toBe(10.021);
    expect(sellConsiderationEur(trade)).toBe(10.021);
    expect(withinProceedsTolerance(sellConsiderationEur(trade), 10.041)).toBe(true);
    expect(withinProceedsTolerance(10 + 0.001 + 0.02, 10.041)).toBe(false);
  });

  it("is NaN when an addend cannot be read exactly", () => {
    expect(sellConsiderationEur({ ...trade, eur_amount: 1e15 })).toBeNaN();
  });
});
