import { describe, it, expect } from "vitest";
import type { LayoutTextItem } from "../document-identifiers.js";
import { documentTextHazards } from "../document-reading-check.js";
import { makePacket } from "../__fixtures__/document-reading/make-packet.js";
import { CREATION_GATING_EXTRACTION_SIGNALS } from "../invoice-extraction-fallback.js";
import { extractReceiptFieldsFromText } from "./receipt-extraction.js";
import { buildExtractionConfidenceSignals } from "./receipt-inbox.js";

// #65 part 3: the amount-picking error patterns seen on scanned / photographed
// invoices (OCR text), as SYNTHETIC fixtures (invented suppliers and numbers).
// Each row is one OCR line: label item(s) on the left, the amount item in the
// value column, every item carrying an OCR confidence. The safety contract: a
// pick that differs from the printed truth is always held, never written.

interface Row { label?: string; value?: string; extra?: string }

function ocrDocument(rows: readonly Row[], confidence = 0.93): { text: string; items: LayoutTextItem[] } {
  const items: LayoutTextItem[] = [];
  const lines: string[] = [];
  rows.forEach((row, index) => {
    const y = 100 + index * 14;
    const parts: string[] = [];
    if (row.label !== undefined) {
      items.push({ text: row.label, x: 300, y, width: 120, height: 9, pageNum: 1, confidence });
      parts.push(row.label);
    }
    if (row.value !== undefined) {
      items.push({ text: row.value, x: 500, y, width: 45, height: 9, pageNum: 1, confidence });
      parts.push(row.value);
    }
    if (row.extra !== undefined) {
      items.push({ text: row.extra, x: 40, y, width: 200, height: 9, pageNum: 1, confidence });
      parts.unshift(row.extra);
    }
    lines.push(parts.join("    "));
  });
  return { text: lines.join("\n"), items };
}

const HOLDING_SIGNALS: ReadonlySet<string> = new Set([
  ...CREATION_GATING_EXTRACTION_SIGNALS,
  "total_gross_conflict", "amounts_inconsistent", "vat_rate_implausible", "low_ocr_confidence",
]);

function read(rows: readonly Row[]) {
  const { text, items } = ocrDocument(rows);
  const fields = extractReceiptFieldsFromText(text, "scan.pdf", { textItems: items });
  const signals = Object.keys(buildExtractionConfidenceSignals(fields, { minOcrConfidence: fields.min_ocr_confidence }))
    .filter(signal => HOLDING_SIGNALS.has(signal));
  // The text hazards are computed on the caller's parse (textHazardSignals); the same lines here.
  const hazards = documentTextHazards(makePacket(text.split("\n")).lines);
  if (hazards.signed_amount_present) signals.push("signed_amount_present");
  return { fields, signals };
}

/** A gross or VAT that differs from the printed truth must come with a holding signal. */
function expectNeverWrittenWrong(rows: readonly Row[], truth: { gross: number; vat: number }) {
  const { fields, signals } = read(rows);
  const right = fields.total_gross === truth.gross && fields.total_vat === truth.vat;
  if (!right) expect(signals, `wrong pick ${fields.total_gross} / ${fields.total_vat} must be held`).not.toEqual([]);
  return { fields, signals, right };
}

const HEADER: Row[] = [
  { extra: "Arve nr KX-5521" },
  { extra: "Arve kuupäev: 12.05.2026" },
  { extra: "Müüja: Näidis Kaubandus OÜ" },
];

describe("OCR amount picking: error patterns stay held (#65 part 3)", () => {
  it("the VAT row value read as the gross (row shift: net on the VAT row, VAT on the total row)", () => {
    const { fields } = expectNeverWrittenWrong([
      ...HEADER,
      { label: "Summa käibemaksuta:" },
      { label: "KM 24% :", value: "50,00" },
      { label: "Kokku käibemaksuga:", value: "12,00" },
      { label: "Summa sõnadega: kuuskümmend kaks eurot", value: "62,00" },
    ], { gross: 62, vat: 12 });
    expect(fields.total_gross).not.toBe(62);
  });

  it("a dash read as a minus sign on the total", () => {
    expectNeverWrittenWrong([
      ...HEADER,
      { label: "Summa km-ta", value: "41,20" },
      { label: "Käibemaks 24%", value: "9,89" },
      { label: "Arve summa", value: "-51,09" },
    ], { gross: 51.09, vat: 9.89 });
  });

  it("a dash read as a minus sign on the VAT", () => {
    expectNeverWrittenWrong([
      ...HEADER,
      { label: "Summa km-ta", value: "70,00" },
      { label: "Käibemaks 24%", value: "-16,80" },
      { label: "Kokku", value: "86,80" },
    ], { gross: 86.8, vat: 16.8 });
  });

  it("a lost decimal point on one of two total labels", () => {
    expectNeverWrittenWrong([
      ...HEADER,
      { label: "Summa käibemaksuta:", value: "5,00 €" },
      { label: "Käibemaks 24%:", value: "1,20 €" },
      { label: "Arve summa:", value: "620 €" },
      { label: "Tasumisele kuulub:", value: "6,20 €" },
    ], { gross: 6.2, vat: 1.2 });
  });

  it("a lost decimal point on the net", () => {
    expectNeverWrittenWrong([
      ...HEADER,
      { label: "Brutosumma", value: "8,72 €" },
      { label: "Netosumma", value: "800 €" },
      { label: "Käibemaks 9%", value: "0,72 €" },
    ], { gross: 8.72, vat: 0.72 });
  });

  it("a VAT read ten times too large (a lost decimal point)", () => {
    expectNeverWrittenWrong([
      ...HEADER,
      { label: "Subtotal", value: "245,50" },
      { label: "VAT 24%", value: "589,2" },
      { label: "Total", value: "304,42" },
    ], { gross: 304.42, vat: 58.92 });
  });

  it("a lost decimal point with no consistent triple to confirm it", () => {
    expectNeverWrittenWrong([
      ...HEADER,
      { label: "Summa käibemaksuta:", value: "5,00 €" },
      { label: "Käibemaks 24%:", value: "1,30 €" },
      { label: "Arve summa:", value: "620 €" },
      { label: "Tasumisele kuulub:", value: "6,20 €" },
    ], { gross: 6.2, vat: 1.2 });
  });

  it("the net-label value shifted onto the VAT row (line-item VAT instead of the total VAT)", () => {
    expectNeverWrittenWrong([
      ...HEADER,
      { label: "Pileti hind (KM 24%):" },
      { label: "KM (24%):", value: "15,00 EUR" },
      { value: "3,60 EUR" },
      { label: "Kokku:", value: "18,60 EUR" },
    ], { gross: 18.6, vat: 3.6 });
  });

  it("a VAT-rate column glued to an amount gives a garbage gross", () => {
    expectNeverWrittenWrong([
      ...HEADER,
      { label: "Summa EUR KM-ta", value: "81,25" },
      { label: "24% KM 81,25", value: "19,50" },
      { label: "Summa EUR KM-ga", value: "100,75" },
      { extra: "KARP 20X20 1 PC KM-ta 24 14,30" },
    ], { gross: 100.75, vat: 19.5 });
  });
});
