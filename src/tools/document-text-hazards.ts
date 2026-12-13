// Tool-side adapter of the reading checker's text-hazard producer (P2 E0). The
// heuristic intake paths (receipt_batch, extract_pdf_invoice /
// create_purchase_invoice_from_pdf, process_accounting_document prepare) call it
// on the parse they already made, so the hazards are never computed from a
// second parse and are the same ones the checker holds on.

import type { ParsedDocument } from "../document-parser.js";
import { documentTextHazards, ocrDominantPages } from "../document-reading-check.js";
import { buildReadingPacket, type PacketBuildInput, type ReadingPacket } from "../document-reading-packet.js";
import type { ExtractionConfidenceSignals, PageCoverageGap } from "../invoice-extraction-fallback.js";
import { blankLeaderLines, type BlankLeaderProof } from "../documents/lost-value-ocr.js";

/** An OCR logo on an otherwise digital invoice does not warrant sending the whole document. */
export function isInvoiceImage(parsed: ParsedDocument, fileName: string): boolean {
  return /\.(?:png|jpe?g)$/i.test(fileName) ||
    !!parsed.complexity?.pages.some(page => page.fullPageImage) ||
    !!parsed.result?.pages.some(page => {
      const items = page.textItems ?? [];
      return items.filter(item => item.confidence !== undefined).length > items.length / 2;
    });
}

/** The packet input of one parse, the same mapping the reading harness uses (OCR item = one with a confidence). */
export function packetInputFromParse(parsed: ParsedDocument, sourceSha256: string, parserVersion: string): PacketBuildInput {
  const complexityByPage = new Map((parsed.complexity?.pages ?? []).map((page) => [page.pageNumber, page]));
  const pages = parsed.result?.pages ?? [];
  return {
    sourceSha256,
    parserVersion,
    pages: pages.map((page) => {
      const complexity = complexityByPage.get(page.pageNum);
      return {
        pageNum: page.pageNum,
        text: page.text ?? "",
        items: (page.textItems ?? []).map((item) => ({
          text: item.text, ocr: item.confidence !== undefined,
          ...([item.x, item.y, item.width, item.height].every((value) => typeof value === "number" && Number.isFinite(value))
            ? { box: { x: item.x, y: item.y, width: item.width, height: item.height } } : {}),
        })),
        fullPageImage: complexity?.fullPageImage ?? false,
        reasons: complexity?.reasons ?? [],
        isGarbled: complexity?.isGarbled ?? false,
      };
    }),
    totalPages: parsed.result?.totalPages ?? pages.length,
    pageErrors: parsed.result?.pageErrors ?? [],
    parseConfig: {
      maxPagesSet: process.env.EARVELDAJA_LITEPARSE_MAX_PAGES !== undefined,
      targetPagesSet: Boolean(process.env.EARVELDAJA_LITEPARSE_TARGET_PAGES),
    },
  };
}

/**
 * The reading packet of one parse. When it holds text_layer_value_lost, the leader lines the page image proves blank
 * (signature lines; `blankLeaderLines`) are passed to the builder, so they are not lost values. Any failure of that
 * proof leaves the packet as built.
 */
export async function readingPacketOf(
  parsed: ParsedDocument, filePath: string, sourceSha256: string, parserVersion: string,
  proveBlank: BlankLeaderProof = (path, source, built) => blankLeaderLines(path, source, built),
): Promise<ReadingPacket> {
  const input = packetInputFromParse(parsed, sourceSha256, parserVersion);
  const packet = buildReadingPacket(input);
  if (!packet.holds.some((hold) => hold.code === "text_layer_value_lost")) return packet;
  const blank = await Promise.resolve().then(() => proveBlank(filePath, parsed, packet)).catch((): string[] => []);
  return blank.length > 0 ? buildReadingPacket({ ...input, blankLeaderLines: blank }) : packet;
}

export function buyerEvidenceUnreadable(parsed: ParsedDocument) {
  return parsed.ocrPartialFailure || !parsed.result?.pages?.some(page => page.textItems?.some(item => item.text.trim()));
}

/**
 * The checker's text hazards on the caller's parse of `filePath`, as extraction confidence signals (only the raised
 * ones). `currency` is the extracted currency: a foreign-currency marker counts only on a reading that is, or
 * defaults to, EUR (a non-EUR reading already stops at booking).
 */
export async function textHazardSignals(parsed: ParsedDocument, currency: string | undefined, filePath: string): Promise<ExtractionConfidenceSignals> {
  // The digest is never read here: the packet only normalizes the lines exactly as the checker sees them.
  const packet = await readingPacketOf(parsed, filePath, "", "");
  const hazards = documentTextHazards(packet.lines, undefined, ocrDominantPages(packet));
  const signals: ExtractionConfidenceSignals = {};
  if (buyerEvidenceUnreadable(parsed)) signals.buyer_ownership_unverified = true;
  if (hazards.credit_word_present) signals.credit_word_present = true;
  if (hazards.signed_amount_present) signals.signed_amount_present = true;
  if (hazards.foreign_currency_marker && (currency ?? "EUR").toUpperCase() === "EUR") signals.foreign_currency_marker = true;
  if (packet.holds.some((hold) => hold.code === "text_layer_value_lost")) signals.text_layer_value_lost = true;
  const gap = pageCoverageGap(parsed);
  if (gap) {
    signals.page_coverage_incomplete = true;
    signals.page_coverage = gap;
  }
  return signals;
}

/**
 * #65: the source pages the parse did not cover, or undefined when it covers all of them. Decided on what the parse
 * returned, not on the page-selection settings: a selection that still returns every page is complete. A parse
 * without a result (nothing parsed) has no coverage to report. `failed_pages` is defensive: the parser runs without
 * liteparse's continueOnPageError, so a page failure today fails the whole parse instead of reaching pageErrors.
 */
export function pageCoverageGap(parsed: ParsedDocument): PageCoverageGap | undefined {
  const result = parsed.result;
  if (!result) return undefined;
  const pages = result.pages ?? [];
  const returned = new Set(pages.map((page) => page.pageNum));
  const failed = [...new Set((result.pageErrors ?? []).map((error) => error.pageNum))].sort((a, b) => a - b);
  // liteparse counts the source pages before page selection; without that count, the highest page seen bounds it.
  const totalPages = Number.isInteger(result.totalPages) && result.totalPages > 0
    ? result.totalPages
    : Math.max(pages.length, ...pages.map((page) => page.pageNum), ...failed);
  const missing: number[] = [];
  for (let pageNum = 1; pageNum <= totalPages; pageNum += 1) {
    if (!returned.has(pageNum) && !failed.includes(pageNum)) missing.push(pageNum);
  }
  if (failed.length === 0 && missing.length === 0 && pages.length === totalPages) return undefined;
  return { total_pages: totalPages, failed_pages: failed, missing_pages: missing };
}
