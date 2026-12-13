import { describe, expect, it } from "vitest";
import { chargedVatAgrees, purchaseItemPricesConflict, verifiedPurchaseNets } from "./purchase-invoice-readback-numbers.js";
import { validateInvoiceData } from "./documents/invoice-validation.js";

describe("purchase line evidence", () => {
  it.each([1, -1])("rounds exact decimal quantity extensions symmetrically (%i)", sign => {
    const row = { amount: sign * 3, unit_net_price: 1.005 };
    expect(verifiedPurchaseNets([row], sign * 3.02)?.total).toBe(sign * 3.02);
    expect(purchaseItemPricesConflict({ ...row, total_net_price: sign * 3.01 })).toBe(true);
  });
  const display = { total_net_price: 100, amount: 3, unit_net_price: 33.33 };
  const options = { allowDerivedUnit: true };
  it("only tolerates a single cent of display rounding against an independently matching header", () => {
    expect(purchaseItemPricesConflict(display)).toBe(true);
    expect(purchaseItemPricesConflict({ ...display, unit_net_price: 33.33333 })).toBe(false);
    expect(verifiedPurchaseNets([display], 100)).toBeUndefined();
    expect(verifiedPurchaseNets([display], 100, options)).toEqual({ nets: [100], total: 100 });
    expect(verifiedPurchaseNets([display], undefined, options)).toBeUndefined();
    expect(verifiedPurchaseNets([display, display], 200, options)).toBeUndefined();
    expect(verifiedPurchaseNets([{ ...display, total_net_price: -100, unit_net_price: -33.33 }], -100, options)?.total).toBe(-100);
    expect(verifiedPurchaseNets([{ amount: 200, unit_net_price: 1, total_net_price: 200.99 }], 200.99, options)).toBeUndefined();
  });

  it("requires a provable rate when a line charges VAT", () => {
    const row = { custom_title: "A", total_net_price: 100, vat_amount: 24 };
    expect(chargedVatAgrees([row], 24)).toBe(false);
    expect(chargedVatAgrees([{ ...row, vat_amount: 0.01 }], 0.01)).toBe(false);
    expect(chargedVatAgrees([{ ...row, vat_rate: 24 }], 24)).toBe(true);
    expect(chargedVatAgrees([{ ...row, vat_rate: 24, vat_rate_dropdown: "0" }], 24)).toBe(false);
  });

  it("bounds header residue by the charged rows and verifies the last row", () => {
    const row = { custom_title: "A", total_net_price: 100, vat_amount: 24, vat_rate_dropdown: "24" };
    const reverse = { ...row, reversed_vat_id: 1 };
    expect(chargedVatAgrees([row, row], 47.98)).toBe(true);
    expect(chargedVatAgrees([row, row], 47.97)).toBe(false);
    expect(chargedVatAgrees([row, { ...row, vat_amount: 23.99 }], 47.98)).toBe(false);
    expect(chargedVatAgrees([reverse, row], 23.99)).toBe(true);
    expect(chargedVatAgrees([reverse, row], 23.98)).toBe(false);
    expect(chargedVatAgrees([row, reverse], 23.99)).toBe(false);
    // RIK JSON can include null for an optional numeric field.
    expect(chargedVatAgrees([{ ...row, vat_amount: null as unknown as undefined }], 0)).toBe(false);
    expect(chargedVatAgrees([{ ...row, total_net_price: 0.01, vat_amount: -0.01 }], -0.01)).toBe(false);
    expect(chargedVatAgrees([{ ...row, total_net_price: 0.01, vat_amount: 0 }], -0.01)).toBe(false);
  });

  it("uses decimal strings as numbers and rejects malformed numeric input during validation", () => {
    const validate = (unit: string) => validateInvoiceData({ total_net: 10, total_vat: 2.4, total_gross: 12.4,
      items: [{ total_net_price: "4.00", amount: "2", unit_net_price: unit, vat_rate_dropdown: "24" },
        { total_net_price: "6.00", vat_rate_dropdown: "24" }] });
    expect(validate("2.00")).toMatchObject({ valid: true, errors: [] });
    expect(validate("2.1").valid).toBe(false);
    expect(validate("1x").valid).toBe(false);
  });
});
