import { describe, expect, it, vi } from "vitest";
import type { ApiContext } from "../tools/crud/shared.js";
import { loadOwnCompanyIdentity } from "./own-company-read.js";

describe("own company invoice name", () => {
  it("allows an absent endpoint without a name", async () => {
    expect(await loadOwnCompanyIdentity({ readonly: {} } as ApiContext)).toStrictEqual({ status: "available" });
  });

  it.each([true, false])("retries a failed lookup once with fresh data (retry succeeds: %s)", async succeeds => {
    const getInvoiceInfo = vi.fn().mockRejectedValueOnce(new Error("first"));
    if (succeeds) getInvoiceInfo.mockResolvedValueOnce({ invoice_company_name: " Example OÜ " });
    else getInvoiceInfo.mockRejectedValueOnce(new Error("fresh failed"));
    const api = { readonly: { getInvoiceInfo } } as unknown as ApiContext;
    expect(await loadOwnCompanyIdentity(api)).toStrictEqual(succeeds
      ? { status: "available", invoiceCompanyName: "Example OÜ" }
      : { status: "retryable_error", reason: "fresh failed" });
    expect(getInvoiceInfo.mock.calls).toEqual([[], [{ fresh: true }]]);
  });
});
