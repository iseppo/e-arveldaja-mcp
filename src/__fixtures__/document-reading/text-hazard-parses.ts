// Synthetic parse results, one per text hazard (P2 E0 parity tests). No corpus text.
import type { ParsedDocument } from "../../document-parser.js";
import type { ExtractionConfidenceSignals } from "../../invoice-extraction-fallback.js";

export type TextHazardFixture = "credit_word" | "signed_amount" | "foreign_marker";

const LINES: Record<TextHazardFixture, string[]> = {
  credit_word: ["Näidis OÜ", "Kreeditarve nr K-17", "Kuupäev 03.03.2026", "Kokku 10,00 €"],
  signed_amount: ["Näidis OÜ", "Arve nr A-17", "Kuupäev 03.03.2026", "Allahindlus -5,00 €", "Kokku 10,00 €"],
  foreign_marker: ["Exempel AB", "Faktura nr F-17", "Datum 03.03.2026", "Att betala 1 250,00 kr"],
};

/** The signal set each fixture must raise, on every intake path. */
export const TEXT_HAZARD_EXPECTED: Record<TextHazardFixture, ExtractionConfidenceSignals> = {
  credit_word: { credit_word_present: true },
  signed_amount: { signed_amount_present: true },
  foreign_marker: { foreign_currency_marker: true },
};

/** P2 E2: a Google-shape page whose date cell is only a dot leader (C1's text_layer_value_lost). */
export const LEADER_CELL_LINES = ["Näidis OÜ", "Arve kuupäev    ....................    Kogusumma (EUR)    10,00 €", "Kokku 10,00 €"];

export function textHazardParse(kind: TextHazardFixture): ParsedDocument {
  return parseOfLines(LINES[kind]);
}

/**
 * #65: a two-page parse whose first page alone is a plausible, complete invoice. `page2` decides the second page:
 * `ok` (parsed), `error` (in pageErrors, no page returned) or `missing` (neither returned nor reported: an omitted
 * page, e.g. a page selection). `totalPages` is always the source's 2.
 */
export type PageCoverageCase = "ok" | "error" | "missing";
export function twoPageParse(page2: PageCoverageCase, page1Lines: string[] = COMPLETE_INVOICE_LINES): ParsedDocument {
  const page = (pageNum: number, lines: string[]) => ({
    pageNum, width: 595, height: 842, text: lines.join("\n"),
    textItems: lines.map((line, index) => ({ text: line, x: 40, y: 40 + 20 * index, width: 200, height: 12 })),
  });
  const pages = [page(1, page1Lines), ...(page2 === "ok" ? [page(2, ["Lisa", "Tingimused"])] : [])];
  const text = pages.map((entry) => entry.text).join("\n\n");
  return {
    text,
    pageCount: pages.length,
    ocrPartialFailure: false,
    result: {
      text,
      totalPages: 2,
      pageErrors: page2 === "error" ? [{ pageNum: 2, message: "synthetic page failure" }] : [],
      pages,
    },
  } as unknown as ParsedDocument;
}

/** A page that alone carries supplier, number, date and closing totals. */
export const COMPLETE_INVOICE_LINES = ["Supplier OÜ", "Arve nr AB1234", "Kuupäev 20.03.2026", "Summa km-ta 100,00", "Käibemaks 24,00", "Kokku 124,00 EUR"];

/**
 * A page whose invoice number, date and totals the reader does not find: for
 * direct-create tests whose arguments do not model the document (the A-S2
 * document cross-check then has nothing to compare).
 */
export const UNREAD_FIELDS_LINES = ["Supplier OÜ", "Teenus"];

/** The signals each two-page case must raise, on every intake path. */
export const PAGE_COVERAGE_EXPECTED: Record<PageCoverageCase, ExtractionConfidenceSignals> = {
  ok: {},
  error: { page_coverage_incomplete: true, page_coverage: { total_pages: 2, failed_pages: [2], missing_pages: [] } },
  missing: { page_coverage_incomplete: true, page_coverage: { total_pages: 2, failed_pages: [], missing_pages: [2] } },
};

export function parseOfLines(lines: string[]): ParsedDocument {
  const text = lines.join("\n");
  return {
    text,
    pageCount: 1,
    ocrPartialFailure: false,
    result: {
      text,
      totalPages: 1,
      pageErrors: [],
      pages: [{
        pageNum: 1,
        width: 595,
        height: 842,
        text,
        textItems: lines.map((line, index) => ({ text: line, x: 40, y: 40 + 20 * index, width: 200, height: 12 })),
      }],
    },
  } as unknown as ParsedDocument;
}
