import { describe, expect, it } from "vitest";
import { documentFieldMismatches, reverseChargeRowCheck } from "./direct-create-checks.js";
import type { ExtractedReceiptFields } from "../tools/receipt-extraction.js";

const TEXT = ["Supplier OÜ", "Invoice no AB-1234", "Invoice date 03/04/2026", "Net 100.00", "VAT 24.00", "Total 124.00 EUR", "Paid 50.00"].join("\n");
const READ: ExtractedReceiptFields = { invoice_number: "AB-1234", invoice_date: "2026-04-03", total_gross: 124, total_vat: 24, vat_explicit: true };
const check = (given: Parameters<typeof documentFieldMismatches>[2], extracted: ExtractedReceiptFields = READ, ocrDominant = false) =>
  documentFieldMismatches(extracted, TEXT, given, { ocrDominant }).map(m => m.field);

describe("documentFieldMismatches (A-S2)", () => {
  it("matching values pass", () => {
    expect(check({ gross_price: 124, vat_price: 24, invoice_number: "AB-1234", invoice_date: "2026-04-03" })).toEqual([]);
  });

  it("a value printed elsewhere in the document is no mismatch (gross 50, US-order date 2026-03-04)", () => {
    expect(check({ gross_price: 50, invoice_date: "2026-03-04" })).toEqual([]);
  });

  it("refuses values the document shows nowhere", () => {
    expect(check({ gross_price: 130, vat_price: 30, invoice_number: "ZZ-9876", invoice_date: "2026-05-01" }))
      .toEqual(["gross_price", "vat_price", "invoice_number", "invoice_date"]);
  });

  it("one-glyph invoice-number differences never refuse (I/1, O/0, S/5, one edit)", () => {
    for (const invoice_number of ["AB-I234", "ab 1234", "AB-1235", "AB-12345", "AB-234"]) {
      expect(check({ invoice_number }), invoice_number).toEqual([]);
    }
    expect(check({ invoice_number: "AB-9934" })).toEqual(["invoice_number"]);
  });

  it("VAT 0 is a booking choice, never a mismatch", () => {
    expect(check({ vat_price: 0 })).toEqual([]);
  });

  it("a held or missing reading compares nothing", () => {
    const given = { gross_price: 130, vat_price: 30, invoice_number: "ZZ-9876", invoice_date: "2026-05-01" };
    expect(check(given, {})).toEqual([]);
    expect(check(given, { ...READ, total_gross_conflict: true, invoice_number_ambiguous: true, invoice_date_ambiguous: true })).toEqual([]);
    expect(check(given, { ...READ, amount_consistency_issues: ["x"], invoice_number: "AUTO-20260404-RC", invoice_date_unlabelled: true })).toEqual([]);
    expect(check({ vat_price: 30 }, { ...READ, vat_explicit: false })).toEqual([]);
  });

  it("an OCR document is not cross-checked", () => {
    expect(check({ gross_price: 130, invoice_number: "ZZ-9876" }, READ, true)).toEqual([]);
  });
});

describe("reverseChargeRowCheck (A-S2)", () => {
  it("maps 1/2/3 ↔ 7/8/9 by region and ignores non-reverse-charge items", () => {
    const usa = { cl_code_country: "USA" };
    expect(reverseChargeRowCheck([{ reversed_vat_id: 1 }, {}, { reversed_vat_id: null }, { reversed_vat_id: 7 }], usa, undefined).mismatches)
      .toEqual([expect.objectContaining({ item: 1, given_reversed_vat_id: 1, suggested_reversed_vat_id: 7 })]);
    expect(reverseChargeRowCheck([{ reversed_vat_id: 9 }], { cl_code_country: "DEU" }, undefined).mismatches)
      .toEqual([expect.objectContaining({ suggested_reversed_vat_id: 3 })]);
    // A document EU VAT prefix makes it EU.
    expect(reverseChargeRowCheck([{ reversed_vat_id: 1 }], usa, "IE1234567T").mismatches).toEqual([]);
  });

  it("an unknown region never disagrees; it returns the verify note once", () => {
    const result = reverseChargeRowCheck([{ reversed_vat_id: 1 }, { reversed_vat_id: 1 }], {}, undefined);
    expect(result.mismatches).toEqual([]);
    expect(result.notes).toHaveLength(1);
    expect(result.notes[0]).toContain("region is unknown");
  });
});
