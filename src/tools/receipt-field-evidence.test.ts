import { describe, expect, it } from "vitest";
import type { LayoutTextItem } from "../document-identifiers.js";
import { extractReceiptFieldsFromText, type FieldProvenance } from "./receipt-extraction.js";

// #65 part 2: where the invoice number, invoice date and due date were read. All fixtures are synthetic.

type Word = [text: string, x: number];
const CHAR = 5;
const HEIGHT = 9;

/** One row per entry, 14 pt apart; the text keeps the columns the way the parser prints them. */
function layout(rows: readonly (readonly Word[])[], { confidence, page = 1 }: { confidence?: number; page?: number } = {}) {
  const items: LayoutTextItem[] = rows.flatMap((row, index) => row.map(([text, x]) => ({
    text, x, y: 100 + index * 14, width: text.length * CHAR, height: HEIGHT, pageNum: page,
    ...(confidence !== undefined ? { confidence } : {}),
  })));
  const text = rows.map(row => row.reduce((line, [word, x]) => line.padEnd(Math.round(x / CHAR)) + word, "")).join("\n");
  return { items, text };
}

function read({ items, text }: { items: LayoutTextItem[]; text: string }) {
  const fields = extractReceiptFieldsFromText(text, "arve.pdf", { textItems: items });
  const entry = (field: FieldProvenance["field"]) => fields.field_provenance?.find(candidate => candidate.field === field);
  return { fields, number: entry("invoice_number"), date: entry("invoice_date"), due: entry("due_date") };
}

const boxOf = (items: readonly LayoutTextItem[], text: string, copy = 0) => {
  const item = items.filter(candidate => candidate.text === text)[copy]!;
  return { x: item.x, y: item.y, width: item.width, height: item.height };
};

const TOTALS: Word[][] = [[["Kokku", 300], ["62,00", 500]]];

describe("field evidence of the selected label and value (#65 part 2)", () => {
  it.each([
    ["Estonian", "Arve nr", "Arve kuupäev:", "Maksetähtaeg:"],
    ["English", "Invoice number", "Invoice date:", "Due date:"],
  ])("binds each value to its own label in a two-column header (%s)", (_language, numberLabel, dateLabel, dueLabel) => {
    const doc = layout([
      [["Näidis Kaubandus OÜ", 40], [numberLabel, 300], ["KX-5521", 420]],
      [["Pikk 1, Tallinn", 40], [dateLabel, 300], ["12.05.2026", 420]],
      [["10123 Tallinn", 40], [dueLabel, 300], ["26.05.2026", 420]],
      ...TOTALS,
    ]);
    const { fields, number, date, due } = read(doc);
    expect(fields).toMatchObject({ invoice_number: "KX-5521", invoice_date: "2026-05-12", due_date: "2026-05-26" });
    expect(number).toMatchObject({ pageNum: 1, bbox: boxOf(doc.items, "KX-5521"), label: { text: numberLabel, bbox: boxOf(doc.items, numberLabel) }, text_origin: "native" });
    expect(date).toMatchObject({ bbox: boxOf(doc.items, "12.05.2026"), label: { text: dateLabel.slice(0, -1), bbox: boxOf(doc.items, dateLabel) }, text_origin: "native" });
    expect(due).toMatchObject({ source: "label", bbox: boxOf(doc.items, "26.05.2026"), label: { text: dueLabel.slice(0, -1), bbox: boxOf(doc.items, dueLabel) } });
    for (const entry of [number, date, due]) expect(entry).not.toHaveProperty("fallback");
  });

  it("keeps equal invoice and due dates under their own labels, on one row too", () => {
    const stacked = layout([
      [["Arve nr KX-5521", 40]], [["Arve kuupäev", 40], ["12.05.2026", 200]], [["Maksetähtaeg", 40], ["12.05.2026", 200]], ...TOTALS,
    ]);
    const sideBySide = layout([
      [["Invoice no KX-5521", 40]], [["Due date", 40], ["12.05.2026", 120], ["Invoice date", 300], ["12.05.2026", 400]], ...TOTALS,
    ]);
    const a = read(stacked);
    expect([a.date?.bbox, a.due?.bbox]).toEqual([boxOf(stacked.items, "12.05.2026", 0), boxOf(stacked.items, "12.05.2026", 1)]);
    const b = read(sideBySide);
    expect(b.fields).toMatchObject({ invoice_date: "2026-05-12", due_date: "2026-05-12" });
    expect([b.date?.bbox, b.due?.bbox]).toEqual([boxOf(sideBySide.items, "12.05.2026", 1), boxOf(sideBySide.items, "12.05.2026", 0)]);
    expect([b.date?.label?.text, b.due?.label?.text]).toEqual(["Invoice date", "Due date"]);
  });

  it("binds a value printed below its label in the same column", () => {
    const doc = layout([
      [["Invoice number", 40]], [["KX-5521", 40]], [["Date of issue", 40]], [["May 12, 2026", 40]], [["Due date", 40]], [["May 26, 2026", 40]], ...TOTALS,
    ]);
    const { date, due } = read(doc);
    expect(date).toMatchObject({ value: "2026-05-12", bbox: boxOf(doc.items, "May 12, 2026"), label: { text: "Date of issue" } });
    expect(due).toMatchObject({ value: "2026-05-26", bbox: boxOf(doc.items, "May 26, 2026"), label: { text: "Due date" } });
  });

  it("binds a heading row over a row of dates by column", () => {
    const doc = layout([
      [["Invoice no KX-5521", 40]], [["Invoice date", 40], ["Date paid", 200]], [["20.03.2026", 40], ["24.03.2026", 200]], ...TOTALS,
    ]);
    expect(read(doc).date).toMatchObject({ value: "2026-03-20", bbox: boxOf(doc.items, "20.03.2026"), label: { text: "Invoice date" } });
  });

  it("names no label when the date below the label's text is in another column", () => {
    // The text reads "Maksetähtaeg" + the next line's first date; the layout shows that date under "Arve kuupäev".
    const doc = layout([
      [["Arve nr KX-5521", 40]], [["Arve kuupäev", 40], ["Maksetähtaeg", 200]], [["12.05.2026", 40], ["26.05.2026", 200]], ...TOTALS,
    ]);
    const { fields, due } = read(doc);
    expect(fields.due_date).toBe("2026-05-12");
    expect(due).toMatchObject({ source: "label", bbox: boxOf(doc.items, "12.05.2026") });
    expect(due).not.toHaveProperty("label");
    // Printed twice, even the place is unknown.
    const twice = layout([
      [["Arve nr KX-5521", 40]], [["Arve kuupäev", 40], ["Maksetähtaeg", 200]], [["12.05.2026", 40], ["26.05.2026", 200]], ...TOTALS, [["Tarne 12.05.2026", 40]],
    ]);
    expect(read(twice).due).toEqual({ field: "due_date", value: "2026-05-12", source: "label", rationale: "labeled" });
  });

  it("points at the invoice number's label, not at the same number in an order or payment block", () => {
    const doc = layout([
      [["Tellimus 5521-77", 40]], [["Selgitus: 5521-77", 40]], [["Arve nr", 40], ["5521-77", 200]], [["Kuupäev", 40], ["12.05.2026", 200]],
      ...TOTALS, [["Makse selgitus: arve nr 5521-77", 40]],
    ]);
    const { fields, number } = read(doc);
    expect(fields.invoice_number).toBe("5521-77");
    expect(number).toMatchObject({ bbox: boxOf(doc.items, "5521-77"), label: { text: "Arve nr", bbox: boxOf(doc.items, "Arve nr") } });
  });

  it("leaves the place unknown when the layout does not show every copy the text reads", () => {
    const doc = layout([[["Arve nr", 40], ["KX-5521", 200]], [["Kuupäev", 40], ["12.05.2026", 200]], ...TOTALS]);
    doc.items.push({ ...doc.items[3]!, text: "Tarne 12.05.2026", y: 400 });
    const { fields, number, date } = read({ items: doc.items, text: `${doc.text}\nArve nr KX-5521\nKuupäev 12.05.2026` });
    expect(fields).toMatchObject({ invoice_number: "KX-5521", invoice_date: "2026-05-12" });
    for (const entry of [number, date]) {
      expect(entry?.source).toBe("label");
      for (const key of ["pageNum", "bbox", "label", "text_origin"]) expect(entry).not.toHaveProperty(key);
    }
  });

  it("marks unlabelled dates, a bare number label and the file-name number as fallbacks", () => {
    const unlabelled = layout([[["Näidis OÜ 12.05.2026", 40]], [["Nr", 40], ["KX-5521", 200]], [["26.05.2026", 40]], ...TOTALS]);
    const once = read(unlabelled);
    expect(once.number).toMatchObject({ value: "KX-5521", fallback: true, label: { text: "Nr" } });
    expect(once.date).toMatchObject({ value: "2026-05-12", fallback: true, bbox: boxOf(unlabelled.items, "Näidis OÜ 12.05.2026") });
    expect(once.date).not.toHaveProperty("label");
    expect(once.due).toMatchObject({ value: "2026-05-26", source: "regex", fallback: true });
    const twice = read(layout([[["12.05.2026", 40]], [["Tarne 12.05.2026", 40]], ...TOTALS]));
    expect(twice.date).toMatchObject({ value: "2026-05-12", fallback: true });
    expect(twice.date).not.toHaveProperty("bbox");
    expect(twice.number).toMatchObject({ source: "fallback", fallback: true });
  });

  it("on a scan marks OCR text and keeps the weakest copy's confidence for the hold", () => {
    const doc = layout([[["Arve nr", 40], ["KX-5521", 200]], [["Kuupäev", 40], ["12.05.2026", 200]], ...TOTALS, [["Tarne 12.05.2026", 40]]], { confidence: 0.95 });
    doc.items[doc.items.length - 1]!.confidence = 0.4;
    const { fields, date, number } = read(doc);
    expect(number).toMatchObject({ text_origin: "ocr", confidence: 0.95 });
    expect(date).toMatchObject({ bbox: boxOf(doc.items, "12.05.2026"), text_origin: "ocr", confidence: 0.4 });
    expect(fields.low_field_ocr_confidence_fields).toEqual(["invoice_date"]);
  });

  it("reports two different dates at the same explicit label in a note, without a hold", () => {
    const { fields } = read(layout([
      [["Arve nr KX-5521", 40]], [["Arve kuupäev 12.05.2026", 40]], [["Arve kuupäev 14.05.2026", 40]], [["Kuupäev 01.02.2026", 40]], ...TOTALS,
    ]));
    expect(fields.invoice_date).toBe("2026-05-12");
    expect(fields.extraction_notes).toEqual([expect.stringMatching(/^invoice_date_labels_disagree: .*2026-05-12, 2026-05-14\)/)]);
    expect(fields.invoice_date_ambiguous).toBeUndefined();
    const generic = read(layout([[["Arve nr KX-5521", 40]], [["Kuupäev 12.05.2026", 40]], [["Kuupäev 14.05.2026", 40]], ...TOTALS]));
    expect(generic.fields.extraction_notes).toBeUndefined();
  });

  it("on a tilted photo names no copy when an equal date above or below is about as close to the label", () => {
    const word = (text: string, x: number, y: number, height: number): LayoutTextItem => ({ text, x, y, width: text.length * CHAR, height, pageNum: 1, confidence: 0.95 });
    // The first date belongs to "Kuupäev" but the tilt puts it nearest to "Maksetähtaeg".
    const items = [
      word("Arve nr KX-5521", 40, 60, 9), word("Kuupäev:", 400, 182, 16), word("12.05.2026", 506, 197, 10),
      word("Maksetähtaeg:", 400, 199, 16), word("12.05.2026", 506, 210, 10),
    ];
    const { fields, due } = read({ items, text: "Arve nr KX-5521\nKuupäev:\nMaksetähtaeg:   12.05.2026" });
    expect(fields.due_date).toBe("2026-05-12");
    expect(due).toEqual({ field: "due_date", value: "2026-05-12", source: "label", rationale: "labeled" });
  });

  it("a tall logo beside the header does not join its lines", () => {
    const doc = layout([[["Arve nr", 300], ["KX-5521", 420]], [["Kuupäev", 300], ["12.05.2026", 420]], [["Tähtaeg", 300], ["26.05.2026", 420]], ...TOTALS]);
    doc.items.push({ text: "NÄIDIS", x: 40, y: 92, width: 180, height: 50, pageNum: 1 });
    const { date, due } = read(doc);
    expect([date?.bbox, due?.bbox]).toEqual([boxOf(doc.items, "12.05.2026"), boxOf(doc.items, "26.05.2026")]);
    expect([date?.label?.text, due?.label?.text]).toEqual(["Kuupäev", "Tähtaeg"]);
  });
});
