import { describe, it, expect } from "vitest";
import type { LayoutTextItem } from "../document-identifiers.js";
import { documentTextHazards, ocrDominantPages } from "../document-reading-check.js";
import { makePacket } from "../__fixtures__/document-reading/make-packet.js";
import { decimalShiftNotes } from "../ocr-decimal-shift.js";
import { CREATION_GATING_EXTRACTION_SIGNALS, creationGatingSignalWarning, summarizeInvoiceExtraction } from "../invoice-extraction-fallback.js";
import { LOW_FIELD_OCR_CONFIDENCE_THRESHOLD, LOW_INVOICE_NUMBER_OCR_CONFIDENCE_THRESHOLD, extractAmountsFromLine, extractReceiptFieldsFromText } from "./receipt-extraction.js";
import { buildExtractionConfidenceSignals } from "../receipts/extraction-signals.js";
import { shouldGateCreation } from "../receipts/booking-policy.js";

// #65 part 3: the amount-picking error patterns seen on scanned / photographed
// invoices (OCR text), as SYNTHETIC fixtures (invented suppliers and numbers).
// Each row is one OCR line: label item(s) on the left, the amount item in the
// value column, every item carrying an OCR confidence. The safety contract: a
// pick that differs from the printed truth is always held, never written.

describe("receipt numeric context", () => {
  it.each(["Tax Invoice 123", "VAT Invoice 123", "Tax date 2026-01-15"])("ignores header %s when selecting VAT", header => {
    const text = [header, "Subtotal 100.00", "VAT 24.00", "Total 124.00"].join("\n");
    expect(extractReceiptFieldsFromText(text, "invoice.pdf")).toMatchObject({ total_net: 100, total_vat: 24, total_gross: 124 });
  });

  it("does not turn a zero-led month into negative VAT on an OCR date", () => {
    const { fields } = read([
      { label: "Tax date", value: "2026-01-15" },
      { label: "Subtotal", value: "100.00" },
      { label: "VAT", value: "24.00" },
      { label: "Total", value: "124.00" },
    ]);
    expect(fields.total_vat).toBe(24);
    expect(fields.amount_consistency_issues ?? []).not.toContain("explicit_vat_negative");
  });

  it("uses the weak repeated amount when no layout row can be bound", () => {
    const { text, items } = ocrDocument([{ label: "Item", value: "12.00" }, { label: "Summa", value: "12.00" }]);
    items[3] = { ...items[3]!, confidence: 0.4 };
    const fields = extractReceiptFieldsFromText(text, "scan.pdf", { textItems: items });
    expect(fields.total_gross).toBe(12);
    expect(fields.low_field_ocr_confidence_fields).toContain("total_gross");
  });

  it("does not use a weak unrelated quantity for a clearly located strong amount", () => {
    // The label and number share an OCR item, with the currency separate.
    // Neither the standalone layout value nor the whole-line match applies.
    const { text, items } = ocrDocument([{ label: "Kogus", value: "12.00" }, { label: "Käibemaks 12.00", value: "EUR" }, { label: "Kokku", value: "62.00" }]);
    items[1] = { ...items[1]!, confidence: 0.4 };
    const fields = extractReceiptFieldsFromText(text, "scan.pdf", { textItems: items });
    expect(fields.total_vat).toBe(12);
    expect(fields.low_field_ocr_confidence_fields ?? []).not.toContain("total_vat");
  });

  it("distinguishes unit rates from thousands", () => {
    expect(extractAmountsFromLine("Diesel 1,659 EUR/l", "Total 12.50")).toEqual([1.66]);
    expect(extractAmountsFromLine("Diesel 1.659 €/L")).toEqual([1.66]);
    expect(extractAmountsFromLine("2.500 kg")).toEqual([2.5]);
    expect(extractAmountsFromLine("Diesel 35.120 l 1.659 EUR/l 58.26")).toEqual([35.12, 1.66, 58.26]);
    expect(extractAmountsFromLine("12.500 kg")).toEqual([12.5]);
    expect(extractAmountsFromLine("Total 35.120 EUR")).toEqual([35120]);
    expect(extractAmountsFromLine("Diesel 1.659 EUR/l")).toEqual([1.66]);
    expect(extractAmountsFromLine("Total 1.659 EUR")).toContain(1659);
  });
});

interface Row { label?: string; value?: string; extra?: string }

/** `confidence: null` builds the same layout as a text layer (no OCR confidences). */
function ocrDocument(rows: readonly Row[], confidence: number | null = 0.93): { text: string; items: LayoutTextItem[] } {
  const items: LayoutTextItem[] = [];
  const lines: string[] = [];
  rows.forEach((row, index) => {
    const y = 100 + index * 14;
    const parts: string[] = [];
    if (row.label !== undefined) {
      items.push({ text: row.label, x: 300, y, width: 120, height: 9, pageNum: 1, ...(confidence !== null ? { confidence } : {}) });
      parts.push(row.label);
    }
    if (row.value !== undefined) {
      items.push({ text: row.value, x: 500, y, width: 45, height: 9, pageNum: 1, ...(confidence !== null ? { confidence } : {}) });
      parts.push(row.value);
    }
    if (row.extra !== undefined) {
      items.push({ text: row.extra, x: 40, y, width: 200, height: 9, pageNum: 1, ...(confidence !== null ? { confidence } : {}) });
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

/** Extraction + holding signals of an OCR document (`native`: the same layout as a text layer, no confidences). */
function read(rows: readonly Row[], { native = false }: { native?: boolean } = {}) {
  const { text, items } = ocrDocument(rows, native ? null : 0.93);
  const fields = extractReceiptFieldsFromText(text, "scan.pdf", { textItems: items });
  const signals = Object.keys(buildExtractionConfidenceSignals(fields, { minOcrConfidence: fields.min_ocr_confidence }))
    .filter(signal => HOLDING_SIGNALS.has(signal));
  // The text hazards are computed on the caller's parse (textHazardSignals); the same lines here.
  const lines = text.split("\n");
  const packet = makePacket(lines, { items: lines.map(line => ({ text: line, ocr: !native })) });
  const hazards = documentTextHazards(packet.lines, undefined, ocrDominantPages(packet));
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

const LOST_DECIMAL_GROSS: Row[] = [
  ...HEADER,
  { label: "Summa käibemaksuta:", value: "5,00 €" },
  { label: "Käibemaks 24%:", value: "1,20 €" },
  { label: "Arve summa:", value: "620 €" },
  { label: "Tasumisele kuulub:", value: "6,20 €" },
];
const LOST_DECIMAL_NET: Row[] = [
  ...HEADER,
  { label: "Brutosumma", value: "8,72 €" },
  { label: "Netosumma", value: "800 €" },
  { label: "Käibemaks 9%", value: "0,72 €" },
];
const TENFOLD_VAT: Row[] = [
  ...HEADER,
  { label: "Subtotal", value: "245,50" },
  { label: "VAT 24%", value: "589,2" },
  { label: "Total", value: "304,42" },
];

describe("OCR amount picking: a lost decimal point confirmed by net + VAT = gross (#65 part 3)", () => {
  it.each([
    ["the gross (another total label prints net + VAT)", LOST_DECIMAL_GROSS, { net: 5, vat: 1.2, gross: 6.2 }],
    ["the net (gross and VAT printed)", LOST_DECIMAL_NET, { net: 8, vat: 0.72, gross: 8.72 }],
    ["the VAT, ten times too large (net and gross printed)", TENFOLD_VAT, { net: 245.5, vat: 58.92, gross: 304.42 }],
  ])("%s: the right trio, no hold, a note", (_name, rows, trio) => {
    const { fields, signals } = read(rows);
    expect({ net: fields.total_net, vat: fields.total_vat, gross: fields.total_gross }).toEqual(trio);
    expect(signals).toEqual([]);
    const repairs = fields.extraction_notes?.filter(note => note.startsWith("ocr_decimal_shift_"));
    expect(repairs?.length).toBeGreaterThan(0);
    expect(decimalShiftNotes(fields)).toEqual(repairs);
  });

  it.each([
    ["the gross", LOST_DECIMAL_GROSS],
    ["the net", LOST_DECIMAL_NET],
    ["the VAT", TENFOLD_VAT],
  ])("a text-layer document with the same figures for %s stays held (native extraction unchanged)", (_name, rows) => {
    const { signals } = read(rows, { native: true });
    expect(signals).not.toEqual([]);
  });

  it("two shifted amounts are not repaired: one printed amount cannot confirm two", () => {
    expectNeverWrittenWrong([
      ...HEADER,
      { label: "Subtotal", value: "2455" },
      { label: "VAT 24%", value: "589,2" },
      { label: "Total", value: "304,42" },
    ], { gross: 304.42, vat: 58.92 });
    const { signals } = read([
      ...HEADER,
      { label: "Subtotal", value: "2455" },
      { label: "VAT 24%", value: "589,2" },
      { label: "Total", value: "304,42" },
    ]);
    expect(signals).not.toEqual([]);
  });

  it("a total that is not a decimal shift of net + VAT keeps the conflict", () => {
    const { signals } = read([
      ...HEADER,
      { label: "Summa käibemaksuta:", value: "5,00 €" },
      { label: "Käibemaks 24%:", value: "1,20 €" },
      { label: "Arve summa:", value: "621 €" },
      { label: "Tasumisele kuulub:", value: "6,20 €" },
    ]);
    expect(signals).not.toEqual([]);
  });
});

describe("OCR identifier fragments and table rules (#65 part 3)", () => {
  const PREPAID_TRIO: Row[] = [
    ...HEADER,
    { label: "Net Amount:", value: "30.00 EUR" },
    { label: "VAT (24.0%)", value: "7.20 EUR" },
    { label: "TOTAL AMOUNT", value: "37.20 EUR" },
  ];

  it("a zero-led digit word (an IBAN group split by OCR) under a payment label is not an amount", () => {
    const rows: Row[] = [...PREPAID_TRIO, { extra: "Use these details to pay EUR from" }, { extra: "0041" }];
    expect(read(rows).signals).toEqual([]);
    expect(read(rows).fields.total_gross).toBe(37.2);
  });

  it("an em dash between a line item and its amount on an OCR page is a table rule, not a minus sign", () => {
    const rows: Row[] = [...PREPAID_TRIO, { extra: "1 aasta — 30.00 EUR" }];
    expect(read(rows).signals).toEqual([]);
  });

  it("the same em dash on a text-layer page, or next to a credit word, stays a sign", () => {
    expect(read([...PREPAID_TRIO, { extra: "1 aasta — 30.00 EUR" }], { native: true }).signals).toContain("signed_amount_present");
    expect(read([...PREPAID_TRIO, { extra: "Kreeditarve 1 aasta — 30.00 EUR" }]).signals).toContain("signed_amount_present");
  });

  it("a zero-led OCR word on a total line is never read as the gross; the value goes missing and is held", () => {
    const { fields, signals } = read([...HEADER, { label: "Kokku:", value: "050" }]);
    expect(fields.total_gross).not.toBe(50);
    expect(signals).not.toEqual([]);
    expect(read([...HEADER, { label: "Summa km-ta:", value: "0,40" }, { label: "KM 24%:", value: "0,10" }, { label: "Kokku:", value: "050" }]).signals).not.toEqual([]);
  });

  it.each([
    ["Kokku: 2 000 EUR", 2000], ["Kokku: 1 050 EUR", 1050], ["Kokku: 1\u00A0050 EUR", 1050], ["Kokku: 2\u202F000 EUR", 2000],
    ["Kokku: 1 050,00 EUR", 1050], ["Kokku: 0,50 EUR", 0.5],
  ] as const)("a thousands group on a one-item OCR line is part of the amount, never blanked: %s", (line, gross) => {
    const { fields, signals } = read([...HEADER, { extra: line }]);
    if (fields.total_gross !== gross) expect(signals, `gross ${fields.total_gross} must be held`).not.toEqual([]);
    expect([2, 1]).not.toContain(fields.total_gross);
    expect(fields.total_gross).toBe(gross);
  });

  it("a thousands-group trio on one-item OCR lines reads and reconciles", () => {
    const { fields, signals } = read([...HEADER, { extra: "Summa km-ta: 1 612,90" }, { extra: "KM 24%: 387,10" }, { extra: "Tasuda: 2 000 EUR" }]);
    expect(fields).toMatchObject({ total_net: 1612.9, total_vat: 387.1, total_gross: 2000 });
    expect(signals).toEqual([]);
  });

  it.each(["Kokku — 51,09", "Summa kokku — 51,09", "Käibemaks 24% — 9,89", "Total — 51,09",
    "Gross amount EUR — 62,00", "Balance due — 62,00"])(
    "an em dash before a total or VAT amount stays a sign on an OCR page: %s",
    (line) => {
      expect(read([...HEADER, { extra: line }]).signals).toContain("signed_amount_present");
    },
  );

  it.each(["1 aasta - 30.00 EUR", "1 aasta −30.00 EUR", "1 aasta – 30.00 EUR", "1 aasta (30.00) EUR"])(
    "a hyphen, minus, en dash or parentheses stay signs on an OCR page: %s",
    (line) => {
      expect(read([...PREPAID_TRIO, { extra: line }]).signals).toContain("signed_amount_present");
    },
  );
});

describe("field-level OCR confidence gate (#65 part 3 B)", () => {
  // One OCR word per value; `conf` overrides the confidence of the named word only. The document minimum stays high
  // (most words read well), so only the field gate can see the weak word.
  /** `dateWords`: the printed date as one or more OCR words on the date row (`undefined` confidence = 0.95). */
  function readWithWeakWord(
    weak: Partial<Record<"number" | "date" | "gross" | "vat", number>>,
    { dateWords = [["12.05.2026", weak.date]] }: { dateWords?: Array<[string, number | undefined]> } = {},
  ) {
    const word = (text: string, x: number, y: number, confidence = 0.95): LayoutTextItem =>
      ({ text, x, y, width: text.length * 6, height: 9, pageNum: 1, confidence });
    let dateX = 120;
    const dateItems = dateWords.map(([text, confidence]) => {
      const item = word(text, dateX, 74, confidence);
      dateX += item.width + 4;
      return item;
    });
    const dateText = dateWords.map(([text]) => text).join(dateWords.length > 1 && dateWords[0]![0].endsWith(".") ? "" : " ");
    const items = [
      word("Näidis Kaubandus OÜ", 40, 40),
      word("Arve nr", 40, 60), word("KX-5521", 120, 60, weak.number),
      word("Kuupäev", 40, 74), ...dateItems,
      word("Summa km-ta", 300, 120), word("50,00", 500, 120),
      word("Käibemaks 24%", 300, 134), word("12,00", 500, 134, weak.vat),
      word("Kokku EUR", 300, 148), word("62,00", 500, 148, weak.gross),
      ...Array.from({ length: 12 }, (_, index) => word(`Rida ${index + 1} kaup`, 40, 200 + index * 12)),
    ];
    const text = ["Näidis Kaubandus OÜ", "Arve nr    KX-5521", `Kuupäev    ${dateText}`, "Summa km-ta    50,00",
      "Käibemaks 24%    12,00", "Kokku EUR    62,00", ...Array.from({ length: 12 }, (_, index) => `Rida ${index + 1} kaup`)].join("\n");
    const fields = extractReceiptFieldsFromText(text, "scan.jpg", { textItems: items });
    const signals = buildExtractionConfidenceSignals(fields, { minOcrConfidence: fields.min_ocr_confidence });
    return { fields, signals, summary: summarizeInvoiceExtraction(fields, signals) };
  }

  it("a clean read has no field hold, no number note, and creates", () => {
    const { fields, signals, summary } = readWithWeakWord({});
    expect(fields).toMatchObject({ invoice_number: "KX-5521", invoice_date: "2026-05-12", total_gross: 62, total_vat: 12 });
    expect(signals.low_field_ocr_confidence).toBeUndefined();
    expect(fields.extraction_notes ?? []).not.toEqual(expect.arrayContaining([expect.stringContaining("invoice_number_low_ocr_confidence")]));
    expect(shouldGateCreation(summary, "create").gate).toBe(false);
  });

  it.each([
    ["gross", { gross: 0.6 }, ["total_gross"], "gross was read with low confidence"],
    ["VAT", { vat: 0.5 }, ["total_vat"], "VAT was read with low confidence"],
    ["gross and VAT", { gross: 0.6, vat: 0.5 }, ["total_vat", "total_gross"], "VAT, gross were read with low confidence"],
  ] as const)("a weak %s word holds creation in plain create mode, while the document minimum stays above 0.6", (_name, weak, fieldsHeld, message) => {
    const { fields, signals, summary } = readWithWeakWord(weak);
    expect(fields.min_ocr_confidence).toBeGreaterThanOrEqual(0.6);
    expect(signals.low_ocr_confidence).toBeUndefined();
    expect(signals.low_field_ocr_confidence).toBe(true);
    expect([...(signals.low_field_ocr_confidence_fields ?? [])].sort()).toEqual([...fieldsHeld].sort());
    const gate = shouldGateCreation(summary, "create");
    expect(gate.gate).toBe(true);
    expect(gate.reason).toContain("low_field_ocr_confidence");
    expect(creationGatingSignalWarning("low_field_ocr_confidence", signals)).toContain(message);
  });

  it.each(["12.05.2026", "12/05/2026", "May 12, 2026"])("a weak printed date %s holds, a confident one does not", (printed) => {
    const weakRead = readWithWeakWord({}, { dateWords: [[printed, 0.3]] });
    expect(weakRead.fields.invoice_date).toBe("2026-05-12");
    expect(weakRead.signals.low_field_ocr_confidence_fields).toEqual(["invoice_date"]);
    expect(shouldGateCreation(weakRead.summary, "create").gate).toBe(true);
    const sureRead = readWithWeakWord({}, { dateWords: [[printed, 0.95]] });
    expect(sureRead.fields.invoice_date).toBe("2026-05-12");
    expect(sureRead.signals.low_field_ocr_confidence).toBeUndefined();
    // E-M3: 12/05 could also be month-first, so the slash date holds on its own.
    expect(sureRead.signals.invoice_date_ambiguous).toBe(printed.includes("/") ? true : undefined);
    expect(shouldGateCreation(sureRead.summary, "create").gate).toBe(printed.includes("/"));
  });

  it.each([
    ["12.", "05.2026"],
    ["May", "12, 2026"],
  ])("a date split over OCR words (%s + %s) takes its weakest word's confidence", (first, second) => {
    const weakRead = readWithWeakWord({}, { dateWords: [[first, 0.95], [second, 0.3]] });
    expect(weakRead.fields.invoice_date).toBe("2026-05-12");
    expect(weakRead.signals.low_field_ocr_confidence_fields).toEqual(["invoice_date"]);
    expect(readWithWeakWord({}, { dateWords: [[first, 0.95], [second, 0.95]] }).signals.low_field_ocr_confidence).toBeUndefined();
  });

  it.each([
    "single", "split", "separators", "attached comma", "detached comma", "year leading comma", "split year", "split digits",
    "compact comma", "label and split year", "Estonian split year", "Estonian split month",
    "Estonian weak month fragment", "label with month", "split month first",
    "Estonian joined label", "joined label and partial month",
  ])("when the date is printed twice, the weaker copy is used (%s)", (format) => {
    const word = (text: string, x: number, y: number, confidence = 0.95): LayoutTextItem => ({ text, x, y, width: text.length * 6, height: 9, pageNum: 1, confidence });
    const invoiceDate = format === "single" ? [word("12.05.2026", 120, 74)]
      : format === "attached comma" ? [word("May", 120, 74), word("12,", 144, 74, 0.3), word("2026", 168, 74)]
      : format === "detached comma" ? [word("May", 120, 74), word("12", 144, 74, 0.3), word(",", 156, 74), word("2026", 168, 74)]
      : format === "year leading comma" ? [word("May", 120, 74), word("12", 144, 74, 0.3), word(",2026", 156, 74)]
      : format === "compact comma" ? [word("May 12,2026", 120, 74, 0.3)]
      : format === "label and split year" ? [word("Date: May 12, 20", 120, 74), word("26", 216, 74, 0.3)]
      : format === "Estonian split year" ? [word("12.", 120, 74), word("mai", 144, 74), word("20", 168, 74), word("26", 180, 74, 0.3)]
      : format === "Estonian split month" ? [word("12.", 120, 74), word("ma", 144, 74), word("i", 156, 74), word("2026", 168, 74, 0.3)]
      : format === "Estonian weak month fragment" ? [word("12.", 120, 74), word("m", 144, 74), word("ai", 150, 74, 0.3), word("2026", 168, 74)]
      : format === "label with month" ? [word("Date: May", 120, 74), word("12,", 180, 74), word("2026", 204, 74, 0.3)]
      : format === "split month first" ? [word("Ma", 120, 74), word("y", 132, 74, 0.3), word("12,", 144, 74), word("2026", 168, 74)]
      : format === "Estonian joined label" ? [word("Kuupäev 12.", 40, 74), word("ma", 112, 74), word("i", 124, 74), word("2026", 136, 74, 0.3)]
      : format === "joined label and partial month" ? [word("Date: Ma", 40, 74), word("y", 88, 74), word("12,", 100, 74), word("2026", 124, 74, 0.3)]
      : format === "split year" ? [word("May", 120, 74), word("12,", 144, 74, 0.3), word("20", 168, 74), word("26", 180, 74)]
      : format === "split digits" ? [word("May", 120, 74), word("1", 144, 74), word("2", 150, 74), word(",", 156, 74), word("2", 168, 74), word("0", 174, 74), word("2", 180, 74), word("6", 186, 74, 0.3)]
      : format === "split" ? [word("12.", 120, 74), word("05.2026", 142, 74, 0.3)]
      : [word("12", 120, 74), word(".", 132, 74), word("05", 138, 74, 0.3), word(".", 150, 74), word("2026", 156, 74)];
    const items = [
      word("Näidis Kaubandus OÜ", 40, 40), word("Arve nr KX-5521", 40, 60),
      ...(format.includes("joined label") ? [] : [word("Kuupäev", 40, 74)]),
      ...invoiceDate,
      word("Summa km-ta", 300, 120), word("50,00", 500, 120), word("Käibemaks 24%", 300, 134), word("12,00", 500, 134),
      word("Kokku EUR", 300, 148), word("62,00", 500, 148), word("Tarne 12.05.2026", 40, 170, format === "single" ? 0.3 : 0.95),
      ...Array.from({ length: 12 }, (_, index) => word(`Rida ${index + 1} kaup`, 40, 200 + index * 12)),
    ];
    const printed = format === "single" || format === "split" || format === "separators" ? "12.05.2026"
      : format.startsWith("Estonian") ? "12. mai 2026" : "May 12, 2026";
    const text = ["Näidis Kaubandus OÜ", "Arve nr KX-5521", `Kuupäev    ${printed}`, "Summa km-ta    50,00", "Käibemaks 24%    12,00",
      "Kokku EUR    62,00", "Tarne 12.05.2026", ...Array.from({ length: 12 }, (_, index) => `Rida ${index + 1} kaup`)].join("\n");
    const fields = extractReceiptFieldsFromText(text, "scan.jpg", { textItems: items });
    expect(fields.invoice_date).toBe("2026-05-12");
    expect(fields.field_provenance?.find(entry => entry.field === "invoice_date")?.confidence).toBe(0.3);
    expect(fields.low_field_ocr_confidence_fields).toEqual(["invoice_date"]);
    const signals = buildExtractionConfidenceSignals(fields, { minOcrConfidence: fields.min_ocr_confidence });
    expect(shouldGateCreation(summarizeInvoiceExtraction(fields, signals), "create").gate).toBe(true);
  });

  it.each([
    ["Arve kuupäev", "Tarnekuupäev"],
    ["Invoice date", "Delivery date"],
  ])("separates a clearly labelled %s from a weaker %s with the same value", (invoice, delivery) => {
    const { text, items } = ocrDocument([
      { label: "Näidis Kaubandus OÜ" }, { label: "Arve nr KX-5521" },
      { label: invoice + ": 12.05.2026" }, { label: delivery + ": 12.05.2026" },
      { label: "Summa km-ta", value: "50,00" }, { label: "Käibemaks 24%", value: "12,00" }, { label: "Kokku EUR", value: "62,00" },
    ]);
    const readDate = (weakIndex: number) => extractReceiptFieldsFromText(text, "scan.jpg", {
      textItems: items.map((item, index) => index === weakIndex ? { ...item, confidence: 0.3 } : item),
    });
    const weakDelivery = readDate(3);
    expect(weakDelivery.invoice_date).toBe("2026-05-12");
    expect(weakDelivery.field_provenance?.find(field => field.field === "invoice_date")?.confidence).toBe(0.93);
    expect(weakDelivery.low_field_ocr_confidence).toBeUndefined();
    expect(readDate(2).low_field_ocr_confidence_fields).toEqual(["invoice_date"]);
    const ambiguous = extractReceiptFieldsFromText(text + "\n12.05.2026", "scan.jpg", {
      textItems: [...items, { ...items[3]!, y: 240, text: "12.05.2026", confidence: 0.3 }],
    });
    expect(ambiguous.low_field_ocr_confidence_fields).toEqual(["invoice_date"]);
  });

  it.each([["12.05.20", "20"], ["12.", "05.", "20", "20"]])("does not stop at a two-digit year in a split 2020 date (%s)", (...parts) => {
    let x = 120;
    const textItems = parts.map((text, index) => {
      const item = { text, x, y: 74, width: text.length * 6, height: 9, pageNum: 1, confidence: index === parts.length - 1 ? 0.3 : 0.95 };
      x += item.width;
      return item;
    });
    const fields = extractReceiptFieldsFromText("Kuupäev 12.05.2020", "scan.jpg", { textItems });
    expect(fields.field_provenance?.find(entry => entry.field === "invoice_date")?.confidence).toBe(0.3);
  });

  it("a split date joins only date-like words close together: a weak label or a far column word is left out", () => {
    // "Kuupäev:" (weak, no digit) before the split date is not part of it.
    const near = readWithWeakWord({}, { dateWords: [["12.", 0.95], ["05.2026", 0.95]] });
    expect(near.signals.low_field_ocr_confidence).toBeUndefined();
    const word = (text: string, x: number, confidence = 0.95): LayoutTextItem => ({ text, x, y: 74, width: text.length * 6, height: 9, pageNum: 1, confidence });
    const items = [word("Kuupäev:", 40, 0.2), word("12.", 100), word("05.2026", 120), word("2026", 400, 0.2)];
    const text = "Kuupäev:    12.05.2026";
    const fields = extractReceiptFieldsFromText(text, "scan.jpg", { textItems: items });
    const date = (fields.field_provenance ?? []).find(entry => entry.field === "invoice_date");
    expect(date?.confidence).toBe(0.95);
  });

  it("a gross whose OCR word is not located (split over two words) is reported in a note, not held", () => {
    const word = (text: string, x: number, y: number): LayoutTextItem => ({ text, x, y, width: text.length * 6, height: 9, pageNum: 1, confidence: 0.95 });
    const items = [
      word("Näidis Kaubandus OÜ", 40, 40), word("Arve nr KX-5521", 40, 60), word("Kuupäev 12.05.2026", 40, 74),
      word("Summa km-ta", 300, 120), word("50,00", 500, 120),
      word("Käibemaks 24%", 300, 134), word("12,00", 500, 134),
      word("Kokku EUR", 300, 148), word("6", 500, 148), word("2,00", 508, 148),
      ...Array.from({ length: 12 }, (_, index) => word(`Rida ${index + 1} kaup`, 40, 200 + index * 12)),
    ];
    const text = ["Näidis Kaubandus OÜ", "Arve nr KX-5521", "Kuupäev 12.05.2026", "Summa km-ta    50,00", "Käibemaks 24%    12,00",
      "Kokku EUR    62,00", ...Array.from({ length: 12 }, (_, index) => `Rida ${index + 1} kaup`)].join("\n");
    const fields = extractReceiptFieldsFromText(text, "scan.jpg", { textItems: items });
    const signals = buildExtractionConfidenceSignals(fields, { minOcrConfidence: fields.min_ocr_confidence });
    expect(fields.total_gross).toBe(62);
    expect(fields.extraction_notes ?? []).toEqual(expect.arrayContaining([expect.stringContaining("ocr_field_word_not_located: the gross 62")]));
    expect(fields.extraction_notes ?? []).not.toEqual(expect.arrayContaining([expect.stringContaining("the VAT 12 was not found")]));
    expect(signals.low_field_ocr_confidence).toBeUndefined();
    // Here the layout reading of the split words already conflicts with the text total and holds; the note
    // itself never adds a hold.
    expect(signals.total_gross_conflict).toBe(true);
  });

  it("a word at the threshold does not hold", () => {
    const { signals } = readWithWeakWord({ gross: LOW_FIELD_OCR_CONFIDENCE_THRESHOLD, vat: LOW_FIELD_OCR_CONFIDENCE_THRESHOLD });
    expect(signals.low_field_ocr_confidence).toBeUndefined();
  });

  it("a weak invoice-number word is reported in a note, never held (owner rule: one-glyph slips)", () => {
    const { fields, signals, summary } = readWithWeakWord({ number: 0.45 });
    expect(signals.low_field_ocr_confidence).toBeUndefined();
    expect(fields.extraction_notes).toEqual(expect.arrayContaining([expect.stringMatching(/^invoice_number_low_ocr_confidence: .*\(0\.45\).*kept/)]));
    expect(shouldGateCreation(summary, "create").gate).toBe(false);
  });

  it("an invoice-number word at the note threshold is not reported", () => {
    const { fields } = readWithWeakWord({ number: LOW_INVOICE_NUMBER_OCR_CONFIDENCE_THRESHOLD });
    expect(fields.extraction_notes ?? []).not.toEqual(expect.arrayContaining([expect.stringContaining("invoice_number_low_ocr_confidence")]));
  });

  it("a text-layer document (no OCR confidences) never takes the field gate", () => {
    const { fields } = read([...HEADER, { label: "Summa km-ta", value: "50,00" }, { label: "Käibemaks 24%", value: "12,00" }, { label: "Kokku", value: "62,00" }], { native: true });
    expect(fields.low_field_ocr_confidence).toBeUndefined();
  });
});
