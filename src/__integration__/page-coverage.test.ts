import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

// #65 end to end through the real liteparse entry point: a page selection that drops a page is reported as
// incomplete coverage naming the page; the same selection over every page, or no selection, is complete.
const SLOW = 120_000;

/** A synthetic two-page PDF: page 1 alone reads as a complete invoice, page 2 carries further lines. */
function twoPagePdf(): Buffer {
  const pageText = (lines: string[]) =>
    `BT /F1 12 Tf 50 780 Td 16 TL ${lines.map((line) => `(${line}) Tj T*`).join(" ")} ET`;
  const streams = [
    pageText(["Supplier OU", "Arve nr AB1234", "Kuupaev 20.03.2026", "Summa km-ta 100,00", "Kaibemaks 24,00", "Kokku 124,00 EUR"]),
    pageText(["Lisa", "Tingimused"]),
  ].map((text) => Buffer.from(text, "latin1"));
  const objects: Buffer[] = [
    Buffer.from("<< /Type /Catalog /Pages 2 0 R >>", "latin1"),
    Buffer.from("<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>", "latin1"),
    Buffer.from("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>", "latin1"),
    Buffer.from("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 5 0 R >> >> /Contents 7 0 R >>", "latin1"),
    Buffer.from("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>", "latin1"),
    ...streams.map((stream) => Buffer.concat([
      Buffer.from(`<< /Length ${stream.length} >>\nstream\n`, "latin1"), stream, Buffer.from("\nendstream", "latin1"),
    ])),
  ];
  const parts: Buffer[] = [Buffer.from("%PDF-1.4\n", "latin1")];
  let length = parts[0]!.length;
  const offsets: number[] = [];
  objects.forEach((body, index) => {
    offsets.push(length);
    const chunk = Buffer.concat([Buffer.from(`${index + 1} 0 obj\n`, "latin1"), body, Buffer.from("\nendobj\n", "latin1")]);
    parts.push(chunk);
    length += chunk.length;
  });
  parts.push(Buffer.from(
    `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` +
    offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("") +
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${length}\n%%EOF\n`,
    "latin1",
  ));
  return Buffer.concat(parts);
}

async function coverageWith(targetPages: string | undefined) {
  vi.resetModules();
  if (targetPages === undefined) delete process.env.EARVELDAJA_LITEPARSE_TARGET_PAGES;
  else process.env.EARVELDAJA_LITEPARSE_TARGET_PAGES = targetPages;
  const { parseDocument } = await import("../document-parser.js");
  const { pageCoverageGap, textHazardSignals } = await import("../tools/document-text-hazards.js");
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "page-coverage-")));
  const path = join(dir, "two.pdf");
  writeFileSync(path, twoPagePdf());
  const parsed = await parseDocument(path);
  return { parsed, gap: pageCoverageGap(parsed), signals: await textHazardSignals(parsed, "EUR", path) };
}

describe("#65 page coverage through the real liteparse entry point", () => {
  afterEach(() => { delete process.env.EARVELDAJA_LITEPARSE_TARGET_PAGES; vi.resetModules(); });

  it("no page selection: both pages, no signal", async () => {
    const { parsed, gap, signals } = await coverageWith(undefined);
    expect(parsed.result.totalPages).toBe(2);
    expect(parsed.result.pages.map((page) => page.pageNum)).toEqual([1, 2]);
    expect(gap).toBeUndefined();
    expect(signals.page_coverage_incomplete).toBeUndefined();
  }, SLOW);

  it("a selection of page 1 only: page 2 named as not returned", async () => {
    const { parsed, gap, signals } = await coverageWith("1");
    expect(parsed.text).toContain("AB1234");
    expect(gap).toEqual({ total_pages: 2, failed_pages: [], missing_pages: [2] });
    expect(signals).toMatchObject({ page_coverage_incomplete: true, page_coverage: { missing_pages: [2] } });
  }, SLOW);

  it("a selection that still covers every page is complete", async () => {
    const { gap } = await coverageWith("1-2");
    expect(gap).toBeUndefined();
  }, SLOW);
});
