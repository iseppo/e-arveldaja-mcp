import { describe, expect, it } from "vitest";
import { MAX_UNAMBIGUOUS_MONEY_CENTS } from "../money.js";
import { closedCashDifferences } from "./closed-cash.js";
import { CostBasisError } from "./cost-basis.js";
import type { AccountStatementRow } from "./csv.js";

function row(day: number, net: number, fields: Partial<AccountStatementRow> = {}): AccountStatementRow {
  return {
    row_index: 0, date: `0${day}/03/2025 12:00:00`, reference: "TEST", ticker: "", isin: "",
    type: net > 0 ? "Deposit" : "Withdrawal", ccy: "EUR", gross_amount: net, net_amount: net,
    quantity: 0, price_per_share: 0, fee: 0, tax_amount: 0, fx_rate: 0, ...fields,
  };
}
const posted = (day: number, broker_cents: number) => ({ day: `2025-03-0${day}`, broker_cents });
const usd = { ccy: "USD" };
const sweep = { ticker: "ICSUSSDP", ...usd, price_per_share: 1, quantity: 10 };

describe("cash evidence at zero USD including savings", () => {
  it("uses the union of days, keeps opposite differences separate and allows a temporary EUR shortfall", () => {
    const rows = [row(3, 10), row(1, -2), row(3, 0.1), row(4, 1)];
    expect([...closedCashDifferences(rows, [posted(4, 100), posted(3, 810), posted(2, 200), posted(3, -1)])])
      .toEqual([["2025-03-01", -200], ["2025-03-02", -200], ["2025-03-03", 201]]);
  });

  it("waits while USD is in savings, includes distributions and counts conversion fees once", () => {
    const rows = [
      row(1, -8.97, { type: "Conversion", gross_amount: -9, fee: 0.03 }),
      row(1, 10, { ...usd, type: "Conversion" }),
      row(1, 10, { ...sweep, type: "Buy" }),
      row(2, 0.1, { ...usd, type: "Distribution", ticker: sweep.ticker, gross_amount: 0.11, fee: 0.01 }),
      row(3, 10, { ...sweep, type: "Sell" }),
      row(3, -10.1, { ...usd, type: "Conversion" }),
      row(3, 9.18, { type: "Conversion" }),
    ];
    expect([...closedCashDifferences(rows.reverse(), [posted(2, 20)])]).toEqual([["2025-03-03", -2]]);
  });

  it("excludes only neutral sweeps in the correct currency", () => {
    const buy = row(1, 10, { ...sweep, type: "Buy", ccy: "EUR", ticker: "BRICEKSP" });
    expect(closedCashDifferences([buy], []).size).toBe(0);
    for (const change of [{ quantity: 10.001 }, { price_per_share: 1.0001 }, { fee: 0.01, gross_amount: 10.01 },
      { ticker: "ICSUSSDP" }, { quantity_text: "10.000000001" }])
      expect(() => closedCashDifferences([{ ...buy, ...change }], [])).toThrow(CostBasisError);
  });

  it("rejects negative USD at any time and outstanding cash or savings at close", () => {
    for (const rows of [[row(1, -1, usd), row(2, 1, usd)], [row(1, 1, usd)],
      [row(1, 10, usd), row(1, 10, { ...sweep, type: "Buy" })],
      [row(1, 10, { ...sweep, type: "Sell" }), row(2, 10, { ...sweep, type: "Buy" })]])
      expect(() => closedCashDifferences(rows, [])).toThrow(CostBasisError);
  });

  it("requires a real EUR receipt and exact deductions to explain zero net cash", () => {
    const fullyWithheld = row(1, 0, { type: "Dividend", gross_amount: 12, tax_amount: 12 });
    expect(closedCashDifferences([fullyWithheld], [])).toEqual(new Map());
    for (const change of [{ type: "Deposit" }, { type: "Sell" }, { tax_amount: 11.99 }, { gross_amount: -12 },
      { tax_amount: 0, gross_amount: 0 }, { ccy: "USD" }, { tax_amount: 13, fee: -1 }] satisfies Partial<AccountStatementRow>[])
      expect(() => closedCashDifferences([{ ...fullyWithheld, ...change }], [])).toThrow(CostBasisError);
  });

  it("rejects missing, invalid or imprecise input even if it would otherwise cancel", () => {
    for (const fields of [{ ccy: "" }, { ccy: "GBP" }, { date: "31/02/2025 10:00:00" }, { gross_amount: 1.001 },
      { net_amount: NaN }, { net_amount: 0 }, { net_amount: -1 }, { fee: -1 }, { tax_amount: 0.001 }])
      expect(() => closedCashDifferences([row(1, 1, fields)], [posted(1, 100)])).toThrow(CostBasisError);
    for (const entries of [[posted(1, 0.1)], [posted(1, Number.MAX_SAFE_INTEGER)], [posted(1, NaN)],
      [posted(1, MAX_UNAMBIGUOUS_MONEY_CENTS), posted(1, 1)], [{ day: "2025-02-29", broker_cents: 0 }]])
      expect(() => closedCashDifferences([], entries)).toThrow(CostBasisError);
  });
});
