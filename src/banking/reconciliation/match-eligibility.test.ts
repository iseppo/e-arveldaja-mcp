import { describe, expect, it } from "vitest";
import { getInvoiceMatchEligibility } from "./match-score.js";

describe("getInvoiceMatchEligibility by stored type (API returns it since 2026-12-17)", () => {
  it("never offers a purchase invoice to an unsigned row stored as money in", () => {
    expect(getInvoiceMatchEligibility({ type: "D", description: "Refund" }))
      .toEqual({ allowSaleInvoices: true, allowPurchaseInvoices: false });
  });

  it("keeps an unsigned C row open to both kinds, because an old row may carry it wrongly", () => {
    expect(getInvoiceMatchEligibility({ type: "C", description: "Payment" }))
      .toEqual({ allowSaleInvoices: true, allowPurchaseInvoices: true });
  });

  it("lets a signed marker win over the stored type", () => {
    expect(getInvoiceMatchEligibility({ type: "D", description: "WISE:T1 Payment [source_direction=OUT]" }))
      .toEqual({ allowSaleInvoices: false, allowPurchaseInvoices: true });
    expect(getInvoiceMatchEligibility({ type: "C", description: "WISE:T2 Payment [source_direction=IN]" }))
      .toEqual({ allowSaleInvoices: true, allowPurchaseInvoices: false });
  });
});
