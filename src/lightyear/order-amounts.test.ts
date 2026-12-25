import { describe, expect, it } from "vitest";
import type { AccountStatementRow } from "./csv.js";
import { validOrderAmounts } from "./cost-basis.js";

const buy = (quantity: number, price_per_share: number, amount: number) =>
  ({ type: "Buy", quantity, price_per_share, gross_amount: amount, net_amount: amount, fee: 0, tax_amount: 0 }) as AccountStatementRow;

describe("order amount against quantity and price", () => {
  it("accepts either cent when the exact product ends in half a cent", () => {
    expect(validOrderAmounts(buy(737, 3.775, 2782.18))).toBe(true); // 2782.175
    expect(validOrderAmounts(buy(737, 3.775, 2782.17))).toBe(true);
    expect(validOrderAmounts(buy(1_000_000_001, 3.775, 3775000003.78))).toBe(true);
  });
  it("accepts an amount whose fraction of a cent was cut off, but no other cent", () => {
    expect(validOrderAmounts(buy(0.25, 1000.35, 250.08))).toBe(true); // 250.0875
    expect(validOrderAmounts(buy(0.25, 1000.35, 250.09))).toBe(true);
    expect(validOrderAmounts(buy(0.25, 1000.35, 250.07))).toBe(false);
    expect(validOrderAmounts(buy(0.25, 1000.33, 250.09))).toBe(false); // 250.0825
  });
  it("still refuses an amount more than half a cent away", () => {
    expect(validOrderAmounts(buy(737, 3.775, 2782.19))).toBe(false);
    expect(validOrderAmounts(buy(737, 3.775, 2782.16))).toBe(false);
    expect(validOrderAmounts(buy(1, 100.004, 100.01))).toBe(false);
    expect(validOrderAmounts(buy(1, 0.004, 0))).toBe(false);
  });
});
