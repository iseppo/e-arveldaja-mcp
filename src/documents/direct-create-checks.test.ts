import { describe, expect, it } from "vitest";
import { attributableSupplierVatNumbers, documentFieldMismatches, documentFieldWarnings, reverseChargeRowCheck } from "./direct-create-checks.js";
import type { ExtractedReceiptFields } from "../tools/receipt-extraction.js";
import { UNTRUSTED_OCR_START_PREFIX } from "../mcp-json.js";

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

describe("package D (Astra high 2026-12-17): effective KMD option, region evidence, signed totals, cut numbers, payment dates", () => {
  it("M4: GR folds to EL and any attributable EU number decides the region", () => {
    const usa = { cl_code_country: "USA" };
    const grc = { cl_code_country: "GRC" };
    expect(reverseChargeRowCheck([{ reversed_vat_id: 1 }], grc, ["GR123456789"]).mismatches).toEqual([]);
    expect(reverseChargeRowCheck([{ reversed_vat_id: 7 }], grc, ["GR123456789"]).mismatches)
      .toEqual([expect.objectContaining({ suggested_reversed_vat_id: 1 })]);
    for (const vats of [["GB123456789", "IE1234567T"], ["IE1234567T", "GB123456789"]]) {
      expect(reverseChargeRowCheck([{ reversed_vat_id: 1 }], usa, vats).mismatches, vats.join()).toEqual([]);
      const wrong = reverseChargeRowCheck([{ reversed_vat_id: 7 }], usa, vats).mismatches;
      expect(wrong).toEqual([expect.objectContaining({ suggested_reversed_vat_id: 1 })]);
      // Several numbers: the reason names them and the owner's exit.
      expect(wrong[0]!.reason).toContain("GB123456789");
    }
    // Only non-EU numbers: non-EU. XI stays EU.
    expect(reverseChargeRowCheck([{ reversed_vat_id: 1 }], usa, ["GB123456789"]).mismatches)
      .toEqual([expect.objectContaining({ suggested_reversed_vat_id: 7 })]);
    expect(reverseChargeRowCheck([{ reversed_vat_id: 1 }], usa, ["XI123456789"]).mismatches).toEqual([]);
    // 2 ↔ 8 and 3 ↔ 9 follow the same rule; 4-6 are kept.
    expect(reverseChargeRowCheck([{ reversed_vat_id: 2 }], usa, []).mismatches).toEqual([expect.objectContaining({ suggested_reversed_vat_id: 8 })]);
    expect(reverseChargeRowCheck([{ reversed_vat_id: 9 }], grc, []).mismatches).toEqual([expect.objectContaining({ suggested_reversed_vat_id: 3 })]);
    expect(reverseChargeRowCheck([{ reversed_vat_id: 4 }, { reversed_vat_id: 5 }, { reversed_vat_id: 6 }], usa, ["IE1234567T"]).mismatches).toEqual([]);
  });

  it("M4: a VAT number read only from the buyer section never sets the region; supplier candidates do", () => {
    expect(attributableSupplierVatNumbers({ supplier_vat_no: "IE1234567T", vat_no_rationale: "buyer_section_only" })).toEqual([]);
    expect(attributableSupplierVatNumbers({ supplier_vat_no: "IE1234567T", vat_no_rationale: "labeled" })).toEqual(["IE1234567T"]);
    expect(attributableSupplierVatNumbers({ supplier_vat_no: "GB123456789", supplier_vat_candidates: ["GB123456789", "IE1234567T"] }))
      .toEqual(["GB123456789", "IE1234567T"]);
    expect(attributableSupplierVatNumbers(undefined)).toEqual([]);
  });

  it("M5: the check reads the option that will be written and names the caller's option", () => {
    const result = reverseChargeRowCheck([{ reversed_vat_id: 2 }, { reversed_vat_id: 8 }], { cl_code_country: "USA" }, [],
      [{ reversed_vat_id: 1 }, { reversed_vat_id: 7 }]);
    expect(result.mismatches).toEqual([{
      item: 1, given_reversed_vat_id: 1, effective_reversed_vat_id: 2, suggested_reversed_vat_id: 8,
      reason: expect.stringContaining("reversed_vat_id 1 is written as 2"),
    }]);
    expect(result.notes).toEqual(["Item 2: reversed_vat_id 7 is written as 8 (vat_rate_dropdown 9 keeps the reduced rate)."]);
  });

  it("M6: amounts keep their sign unless the document is a credit note", () => {
    expect(check({ gross_price: -124, vat_price: -24 })).toEqual(["gross_price", "vat_price"]);
    const credit = ["Credit note", ...TEXT.split("\n")].join("\n");
    expect(documentFieldMismatches(READ, credit, { gross_price: -124, vat_price: -24 }, { ocrDominant: false })).toEqual([]);
    // A printed negative amount is evidence in its own direction.
    const discount = `${TEXT}\nDiscount -50.00`;
    expect(documentFieldMismatches(READ, discount, { gross_price: -50 }, { ocrDominant: false })).toEqual([]);
    expect(documentFieldMismatches(READ, TEXT, { gross_price: -50 }, { ocrDominant: false }).map(m => m.field)).toEqual(["gross_price"]);
  });

  it("M6: one cent off is a mismatch at the document check; the exact printed value passes", () => {
    expect(check({ gross_price: 124.01 })).toEqual(["gross_price"]);
    expect(check({ vat_price: 23.99 })).toEqual(["vat_price"]);
    expect(check({ gross_price: 124.004, vat_price: 24.004 })).toEqual([]);
  });

  const SPLIT = ["Cloud Inc", "Invoice no CLOUD-2026-03-", "123456789", "Invoice date 20.03.2026", "Total 124.00 EUR"].join("\n");
  const SPLIT_READ: ExtractedReceiptFields = { invoice_number: "CLOUD-2026-03-", invoice_date: "2026-03-20", total_gross: 124 };

  it("N6: a number cut at a line break after a delimiter is never refused; it gets a warning instead", () => {
    for (const invoice_number of ["CLOUD-2026-03-123456789", "CLOUD-2026-03-"]) {
      expect(documentFieldMismatches(SPLIT_READ, SPLIT, { invoice_number }, { ocrDominant: false }), invoice_number).toEqual([]);
      const warnings = documentFieldWarnings(SPLIT_READ, SPLIT, { invoice_number }, { ocrDominant: false });
      expect(warnings).toEqual([expect.stringContaining("Check the full invoice number")]);
      expect(warnings[0]).toContain(UNTRUSTED_OCR_START_PREFIX);
    }
    // A complete printed number keeps the refusal and gets no warning.
    expect(check({ invoice_number: "ZZ-9876" })).toEqual(["invoice_number"]);
    expect(documentFieldWarnings(READ, TEXT, { invoice_number: "AB-1234" }, { ocrDominant: false })).toEqual([]);
  });

  const US = ["Cloud Inc", "Invoice no AB1234", "Invoice date March 20th, 2026", "Date paid March 24, 2026", "Total 124.00 EUR"].join("\n");

  it("N6: a date printed only as the payment date is warned about and never backs a refusal", () => {
    const read: ExtractedReceiptFields = { invoice_number: "AB1234", invoice_date: "2026-03-20", total_gross: 124 };
    expect(documentFieldMismatches(read, US, { invoice_date: "2026-03-20" }, { ocrDominant: false })).toEqual([]);
    expect(documentFieldWarnings(read, US, { invoice_date: "2026-03-20" }, { ocrDominant: false })).toEqual([]);
    expect(documentFieldMismatches(read, US, { invoice_date: "2026-03-24" }, { ocrDominant: false })).toEqual([]);
    expect(documentFieldWarnings(read, US, { invoice_date: "2026-03-24" }, { ocrDominant: false }))
      .toEqual([expect.stringMatching(/2026-03-24 is printed on the document only as the payment date.*reads 2026-03-20/)]);
    // A reading taken from the payment date alone cannot refuse the caller's date.
    const paidOnly = ["Cloud Inc", "Invoice no AB1234", "Date paid March 24, 2026", "Total 124.00 EUR"].join("\n");
    expect(documentFieldMismatches({ ...read, invoice_date: "2026-03-24" }, paidOnly, { invoice_date: "2026-03-21" }, { ocrDominant: false })).toEqual([]);
    // A genuine mismatch still refuses.
    expect(documentFieldMismatches(read, US, { invoice_date: "2026-03-21" }, { ocrDominant: false }).map(m => m.field)).toEqual(["invoice_date"]);
  });
});

describe("package D r2 (astra r2 2026-12-18)", () => {
  it("N6: a complete labelled number is not cut by another line ending alike; a dotted cut warns from the label", () => {
    const text = ["Cloud Inc", "Invoice no AB1234", "Total 124.00 EUR", "Please quote payment reference PAY-AB1234."].join("\n");
    const read: ExtractedReceiptFields = { invoice_number: "AB1234", total_gross: 124 };
    expect(documentFieldMismatches(read, text, { invoice_number: "CD9876" }, { ocrDominant: false }).map(m => m.field)).toEqual(["invoice_number"]);
    expect(documentFieldWarnings(read, text, { invoice_number: "AB1234" }, { ocrDominant: false })).toEqual([]);
    // The cut needs a line break after it: the last line is never cut.
    expect(documentFieldWarnings({ invoice_number: "CLOUD-2026-03-" }, "Invoice no CLOUD-2026-03-", {}, { ocrDominant: false })).toEqual([]);
    const dotted = ["Invoice no CLOUD.2026.", "123456789", "Total 124.00 EUR"].join("\n");
    expect(documentFieldWarnings({ invoice_number: "AUTO-20260320-CL" }, dotted, { invoice_number: "CLOUD.2026.123456789" }, { ocrDominant: false }))
      .toEqual([expect.stringContaining("Check the full invoice number")]);
  });

  it("M6: a negative reading held for consistency still refuses the opposite sign; the same sign passes", () => {
    const text = ["Invoice no AB1234", "Net -100.00", "VAT -24.00", "Total -124.00 EUR"].join("\n");
    const read: ExtractedReceiptFields = { total_gross: -124, total_vat: -24, vat_explicit: true, amount_consistency_issues: ["net_negative"] };
    expect(documentFieldMismatches(read, text, { gross_price: 124, vat_price: 24 }, { ocrDominant: false }).map(m => m.field)).toEqual(["gross_price", "vat_price"]);
    expect(documentFieldMismatches(read, text, { gross_price: -124, vat_price: -24 }, { ocrDominant: false })).toEqual([]);
    // A different magnitude on a held reading still compares nothing.
    expect(documentFieldMismatches(read, text, { gross_price: 300 }, { ocrDominant: false })).toEqual([]);
  });

  it("M6: a credit word only below the totals is a footer, not a credit note", () => {
    const footer = [...TEXT.split("\n"), "Refund policy applies"].join("\n");
    expect(documentFieldMismatches(READ, footer, { gross_price: -124, vat_price: -24 }, { ocrDominant: false }).map(m => m.field)).toEqual(["gross_price", "vat_price"]);
    const heading = ["Refund", ...TEXT.split("\n")].join("\n");
    expect(documentFieldMismatches(READ, heading, { gross_price: -124, vat_price: -24 }, { ocrDominant: false })).toEqual([]);
  });
});
