import { describe, expect, it } from "vitest";
import { extractReceiptFieldsFromText, extractAmountsWithMetadata } from "../tools/receipt-extraction.js";

describe("receipt amount evidence order", () => {
  const ocr = [{ text: "Invoice", x: 10, y: 10, width: 40, height: 10, pageNum: 1, confidence: 0.81 }];

  it("uses the printed Estonian total matching net plus VAT before reconciling an OCR decimal shift", () => {
    const text = "Arve nr 77\nKuupäev 01.03.2026\nMaksetähtaeg 15.03.2026\nVahesumma 5,00\nKäibemaks 24% 1,20\nArve summa 620\nTasumisele kuulub 6,20";
    const fields = extractReceiptFieldsFromText(text, "arve.pdf", { textItems: ocr });
    expect(fields).toMatchObject({
      invoice_date: "2026-03-01", due_date: "2026-03-15", total_gross: 6.2, total_vat: 1.2, total_net: 5,
    });
    expect(fields.extraction_notes).toContain("ocr_decimal_shift_gross_620_set_aside_for_labelled_total_6.2_equal_to_net_plus_vat");
  });

  it("retains contradictory English labels before deriving a balanced trio", () => {
    const text = "Invoice 0041\nSubtotal 180.00\nVAT 24% 48.00\nTotal 248.00 EUR";
    expect(extractAmountsWithMetadata(text, ocr)).toMatchObject({
      total_net: 200, total_vat: 48, total_gross: 248,
      explicit_amount_conflicts: expect.arrayContaining(["explicit_trio_mismatch", "explicit_net_overridden"]),
    });
  });

  it("keeps the document currency ahead of the cardholder conversion", () => {
    const text = "Invoice USD\nSubtotal 80.00 USD\nVAT 20.00 USD\nTotal 100.00 USD\nTotal cardholder amount EUR 90.00";
    expect(extractAmountsWithMetadata(text, ocr).total_gross).toBe(100);
  });
});
