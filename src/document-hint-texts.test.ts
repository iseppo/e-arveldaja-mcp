import { describe, expect, it, vi } from "vitest";
import { companyVatStatusUnknownMessage, PurchaseVatHistoricalReviewError } from "./company-vat-status.js";
import { planConfirmDuplicateRefusal } from "./documents/purchase-invoice-lock.js";
import { validateInvoiceData } from "./documents/invoice-validation.js";
import { buildOwnerExpenseVatReviewGuidance } from "./estonian-accounting-guidance.js";
import { previewPurchaseInvoiceTotals } from "./purchase-invoice-totals.js";
import { resolveSupplierDefault } from "./resolution/supplier-default-resolution.js";
import { TOOL_CATALOG } from "./tool-catalog.js";
import { isToolVisibleForProfile, NEEDS_STANDARD_PROFILE, runWithToolProfile, type ToolProfile } from "./tool-profile.js";
import { resolveReceiptVatRateDropdown } from "./tools/receipt-inbox-booking.js";

const on = <T>(profile: ToolProfile, build: () => T): T => runWithToolProfile(profile, build);

/** A draft the duplicate check cannot clear: `gross` undefined = no comparison, else a same-amount match without a number. */
async function lockText(gross: number | undefined): Promise<string> {
  const api = { purchaseInvoices: { connectionFingerprint: "hints", invalidateListCache: vi.fn(), listAll: vi.fn().mockResolvedValue([
    { id: 7, clients_id: 1, number: "INV-7", gross_price: 124, create_date: "2026-03-15", cl_currencies_id: "EUR", status: "CONFIRMED" },
  ]) } };
  const mintHandle = vi.fn();
  const refusal = await planConfirmDuplicateRefusal(api as never,
    { id: 9, clients_id: 1, number: "", gross_price: gross, create_date: "2026-03-15", cl_currencies_id: "EUR" } as never,
    { accepted: [], acknowledgementRequired: [] }, undefined, { call: "process_accounting_document with mode='confirm'", mintHandle });
  expect(refusal).toBeDefined();
  expect(mintHandle).not.toHaveBeenCalled();
  return refusal!.next_action;
}

const supplierQuestion = () => {
  const resolution = resolveSupplierDefault([], { supplier_name: "Näidis OÜ" });
  if (resolution.status !== "not_found") throw new Error(resolution.status);
  return resolution.question;
};
const vatStatus = (store_available: boolean) => () => companyVatStatusUnknownMessage({
  reason: "company_vat_status_lookup_unavailable", vat_number: "EE100000000", store_available } as never);
const historicalVat = () => new PurchaseVatHistoricalReviewError("2026-01-01", "2026-06-01").message;
const reverseChargeHold = () => resolveReceiptVatRateDropdown(
  { invoice_date: "2026-03-01", total_vat: 24 } as never, 100, { reversed_vat_id: 1 } as never).review!;

const TEXTS: Array<[string, () => string | Promise<string>]> = [
  ["VAT status unknown", vatStatus(true)],
  ["VAT status unknown, single-file rules", vatStatus(false)],
  ["purchase before VAT registration", historicalVat],
  ["draft without a comparable gross", () => lockText(undefined)],
  ["draft without an invoice number", () => lockText(124)],
  ["no supplier matched", supplierQuestion],
  ["foreign invoice without a rate", () => JSON.stringify(validateInvoiceData({
    total_net: 100, total_vat: 0, total_gross: 100, items: [], invoice_date: "2026-03-01", cl_currencies_id: "USD" } as never))],
];

describe("document hints fit the tool profile", () => {
  const hidden = TOOL_CATALOG.map(entry => entry.name).filter(name => !isToolVisibleForProfile(name, "guided"));

  it.each(["guided", "guided-sales"] as const)("%s names a tool it lacks only together with the profile that has it", async profile => {
    for (const [label, build] of TEXTS) {
      const text = await on(profile, build);
      const named = hidden.filter(name => new RegExp(`\\b${name}\\b`).test(text));
      if (named.length > 0) expect(text, `${label}: ${named.join(", ")}`).toContain(NEEDS_STANDARD_PROFILE);
    }
  });

  it.each([["VAT status unknown", vatStatus(true)], ["purchase before VAT registration", historicalVat]])("%s: only guided asks for another profile", (_label, build) => {
    expect(on("guided", build)).toContain(NEEDS_STANDARD_PROFILE);
    expect(on("standard", build)).not.toContain("EARVELDAJA_PROFILE");
  });

  it.each([undefined, 124])("a draft to correct (gross %s): the UI on guided, the granular tools on standard", async gross => {
    const guided = await on("guided", () => lockText(gross));
    expect(guided).toContain("in the e-arveldaja UI");
    expect(guided).toContain("once the owner has ruled out a duplicate");
    expect(guided).toContain("standard or full profile");
    const standard = await on("standard", () => lockText(gross));
    expect(standard).toContain("with update_purchase_invoice and confirm it with confirm_purchase_invoice without plan_handle");
    expect(standard).not.toContain("profile");
  });

  it("no supplier matched: guided says where one can be created", () => {
    expect(on("guided", supplierQuestion)).toContain("in the e-arveldaja UI or on the standard profile");
    expect(on("standard", supplierQuestion)).toBe("No existing supplier matched; create the supplier or resolve manually.");
  });

  it("a reverse-charge hold names the single-document route of both surfaces", () => {
    expect(reverseChargeHold()).toContain("process_accounting_document, or create_purchase_invoice_from_pdf on the standard surface");
  });
});

describe("foreign invoices are booked at the ECB rate", () => {
  it("a missing rate never leads to the EUR the bank paid", () => {
    const { warnings } = validateInvoiceData({
      total_net: 100, total_vat: 0, total_gross: 100, items: [], invoice_date: "2026-03-01", cl_currencies_id: "USD" } as never) as { warnings: string[] };
    const warning = warnings.find(text => text.includes("currency_rate is required"));
    expect(warning).toContain("Use the ECB rate of the invoice date.");
    expect(warning).toContain("never the EUR the bank or Wise debited");
    expect(warning).not.toContain("settlement");
  });

  it("an EUR gross that does not follow the rate is refused with the same advice", () => {
    const totals = previewPurchaseInvoiceTotals({ cl_currencies_id: "USD", currency_rate: 1.25, base_gross_price: 79,
      items: [{ custom_title: "Teenus", total_net_price: 100, vat_rate_dropdown: "-" }] } as never, 0, 100, true);
    expect(totals).toMatchObject({ ok: false, code: "purchase_totals_mismatch",
      message: expect.stringContaining("Use the ECB rate of the invoice date and omit the base_* amounts") });
  });
});

it("owner-expense VAT guidance promises no rule that save_auto_booking_rule cannot store", () => {
  for (const description of ["Fuel for company car", "Restaurant dinner with clients", "Printer paper"]) {
    expect(buildOwnerExpenseVatReviewGuidance({ description })).not.toHaveProperty("policy_hint");
  }
});
