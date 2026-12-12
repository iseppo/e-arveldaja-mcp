import { createHash } from "node:crypto";
import { LiteParse } from "@llamaindex/liteparse";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildLeaderOverlayPdf } from "./__fixtures__/document-reading/leader-overlay-pdf.js";
import { FILE_INPUT_IDENTITY_SCHEMA, FileInputSnapshot } from "./file-input-snapshot.js";
import { pngSize } from "./png-crop.js";
import { renderVisionPages } from "./vision-pages.js";

function snapshot(bytes: Buffer, extension = ".pdf"): FileInputSnapshot {
  return new FileInputSnapshot({
    schema: FILE_INPUT_IDENTITY_SCHEMA,
    source_kind: "local_path",
    digest_sha256: createHash("sha256").update(bytes).digest("hex"),
    extension,
    size_bytes: bytes.length,
  }, bytes, "/nonexistent/private.pdf");
}

// Different page widths make order and completeness observable even on blank pages.
function multiPage(count: number): Buffer {
  const pages = Array.from({ length: count }, (_, n) =>
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${100 + 50 * n} 400] /Resources << >> >>`);
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${pages.map((_, n) => `${3 + n} 0 R`).join(" ")}] /Count ${count} >>`,
    ...pages,
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = objects.map((body, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
    return String(offset).padStart(10, "0") + " 00000 n \n";
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.join("")}`;
  return Buffer.from(pdf + `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
}

// An 8x8 grey JPEG with one constant block and a private comment.
const jpeg = Buffer.from("ffd8fffe000970726976617465ffdb004300" + "01".repeat(64)
  + "ffc0000b080008000801011100ffc400140001" + "00".repeat(16)
  + "ffc400141001" + "00".repeat(16) + "ffda0008010100003f003fffd9", "hex");

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("renderVisionPages", () => {
  it("uses captured bytes and returns all four pages in order regardless of application page filters", async () => {
    vi.stubEnv("EARVELDAJA_LITEPARSE_TARGET_PAGES", "2");
    vi.stubEnv("EARVELDAJA_LITEPARSE_MAX_PAGES", "1");
    vi.stubEnv("EARVELDAJA_LITEPARSE_OCR_SERVER_URL", "not a URL");
    const bytes = multiPage(4);
    const source = snapshot(bytes);
    bytes.fill(0);
    const pages = await renderVisionPages(source);
    expect(pages).toHaveLength(4);
    expect(pages.map(page => page.width)).toEqual([400, 600, 800, 1000]);
    for (const page of pages) {
      expect(page.mimeType).toBe("image/png");
      expect(pngSize(Buffer.from(page.data, "base64"))).toEqual({ width: page.width, height: 1600 });
    }
  });

  it("refuses a fifth page or oversized geometry before rendering any page", async () => {
    const screenshot = vi.spyOn(LiteParse.prototype, "screenshot");
    for (const bytes of [multiPage(5), buildLeaderOverlayPdf({ mediaBox: [0, 0, 5000, 5000] })]) {
      await expect(renderVisionPages(snapshot(bytes))).rejects.toThrow("Cannot safely render");
    }
    expect(screenshot).not.toHaveBeenCalled();
  });

  it("rasterizes real invoice text and accepts the resulting PNG as a standalone receipt", async () => {
    const [page] = await renderVisionPages(snapshot(buildLeaderOverlayPdf()));
    expect(page.height).toBeGreaterThan(1580);
    const [image] = await renderVisionPages(snapshot(Buffer.from(page.data, "base64"), ".png"));
    expect(image.height).toBeGreaterThan(1880);
    expect(image.data).not.toEqual(page.data);
  });

  it.each([".jpg", ".jpeg"])("converts %s to PNG without forwarding metadata", async extension => {
    expect(jpeg.includes("private")).toBe(true);
    const [page] = await renderVisionPages(snapshot(jpeg, extension));
    const bytes = Buffer.from(page.data, "base64");
    expect(pngSize(bytes)).toEqual({ width: page.width, height: page.height });
    expect(bytes.includes("private")).toBe(false);
  });

  it("rejects malformed or oversized source images before handing them to the native parser", async () => {
    const parse = vi.spyOn(LiteParse.prototype, "parse");
    const huge = Buffer.from(jpeg);
    huge.writeUInt32BE(0x20002000, huge.indexOf(Buffer.from("ffc0", "hex")) + 5);
    for (const source of [snapshot(huge, ".jpg"), snapshot(jpeg, ".png"), snapshot(jpeg, ".txt"), snapshot(jpeg)]) {
      await expect(renderVisionPages(source)).rejects.toThrow("Cannot safely render");
    }
    expect(parse).not.toHaveBeenCalled();
  });

  it("does not return a partial set or leak raw parser errors", async () => {
    const screenshot = vi.spyOn(LiteParse.prototype, "screenshot");
    screenshot.mockResolvedValueOnce([]);
    await expect(renderVisionPages(snapshot(multiPage(2)))).rejects.toThrow("Cannot safely render");
    screenshot.mockRejectedValueOnce(new Error("/private/source.pdf"));
    await expect(renderVisionPages(snapshot(multiPage(2)))).rejects.toThrow(/^Cannot safely render[^/]*$/);
  });

  it("does not queue further native work after a timeout until the old render has settled", async () => {
    vi.useFakeTimers();
    let release!: () => void;
    const parse = vi.spyOn(LiteParse.prototype, "parse").mockImplementationOnce(() =>
      new Promise((_, reject) => { release = () => reject(new Error("late failure")); }));
    const source = snapshot(multiPage(1));
    const timeout = expect(renderVisionPages(source)).rejects.toThrow("Cannot safely render");
    await vi.advanceTimersByTimeAsync(30_001);
    await timeout;
    await expect(renderVisionPages(source)).rejects.toThrow("Cannot safely render");
    expect(parse).toHaveBeenCalledTimes(1);
    release();
    await vi.advanceTimersByTimeAsync(0);
    vi.useRealTimers();
    await expect(renderVisionPages(source)).resolves.toHaveLength(1);
  });
});
