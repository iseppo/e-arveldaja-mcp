import { afterEach, describe, expect, it, vi } from "vitest";
import * as purchase from "../api/purchase-invoices.api.js";
import { runCase } from "../__fixtures__/document-reading/invoice.js";
import { readingApi, SUPPLIER_ID } from "../__fixtures__/document-reading/verified-draft.js";
import { draftReadbackMismatches } from "./purchase-draft-verification.js";
import { buildReadingBooking } from "./reading-operations.js";

afterEach(() => vi.restoreAllMocks());

describe("reading and draft predictions", () => {
  it.each([
    { form: "registered +1 cent", registered: true, vat: 3.31, gross: 23.31, rates: ["24", "9"], rowVat: [2.4, 0.91], overrides: [undefined, 10.91] },
    { form: "registered -1 cent", registered: true, vat: 3.29, gross: 23.29, rates: ["24", "9"], rowVat: [2.4, 0.89], overrides: [undefined, 10.89] },
    { form: "folded", registered: false, vat: 0, gross: 20, rates: ["-", "-"], rowVat: [0, 0], overrides: [10, 10] },
    { form: "non-deductible", registered: false, vat: 4.8, gross: 24.8, rates: ["24", "24"], rowVat: [2.4, 2.4], overrides: [undefined, undefined] },
  ])("$form uses the same rows and cents in both paths", async ({ registered, vat, gross, rates, rowVat, overrides }) => {
    const api = readingApi();
    if (!registered) api.readonly.getVatInfo.mockResolvedValue({ vat_number: null });
    const predict = vi.spyOn(purchase, "predictPurchaseItemAmounts");
    const items = rates.map((rate, index) => ({
      custom_title: "Line " + index, cl_purchase_articles_id: 1, purchase_accounts_id: 5000, total_net_price: 10,
      vat_rate_dropdown: registered ? rate : "-", ...(registered ? { vat_accounts_id: 1510 } : {}),
    }));
    const values = { ...runCase().accepted!, invoice_date: "2026-03-15", net: 20, vat, gross };
    const booking = await buildReadingBooking(api, values, SUPPLIER_ID, { items }, undefined,
      { source_sha256: "a".repeat(64), fileName: "invoice.pdf" }, registered, undefined, undefined);
    if (!booking.effective) throw new Error(JSON.stringify(booking.failure));
    const { invoiceData: model, accounts } = booking.effective;
    const rows = predict.mock.calls.at(-1)![0];
    expect(rows.map(row => row.project_no_vat_gross_price)).toEqual(overrides);
    expect(rows.map(row => row.vat_rate_dropdown)).toEqual(rates);
    if (!registered && vat) expect(rows.map(row => row.vat_accounts_id)).toEqual([5000, 5000]);
    expect(booking.view?.effective).toEqual({ itemNet: 20, itemGross: gross });
    expect(model.items.map(row => row.project_no_vat_gross_price)).toEqual([undefined, undefined]);

    const draft = {
      ...model, client_name: model.client_name!, term_days: model.term_days!, cl_currencies_id: "EUR",
      net_price: 20, vat_price: vat, gross_price: gross, base_net_price: 20, base_vat_price: vat, base_gross_price: gross,
      items: model.items.map((row, i) => ({
        ...row, amount: 1, cl_fringe_benefits_id: 1, base_total_net_price: 10, vat_rate: Number(rates[i]) || 0,
        vat_amount: rowVat[i], project_no_vat_gross_price: overrides[i],
      })),
    };
    const check = () => draftReadbackMismatches(draft, model, booking, registered, accounts);
    predict.mockClear();
    expect(check()).toEqual([]);
    expect(predict.mock.calls.at(-1)![0]).toEqual(rows);
    draft.items[0]!.vat_amount = 1;
    expect(check()).toEqual(["items[0].vat_amount"]);
  });
});
