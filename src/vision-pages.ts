import { LiteParse } from "@llamaindex/liteparse";
import type { FileInputSnapshot } from "./file-input-snapshot.js";
import { PNG_CROP_MAX_INPUT_PIXELS, pngSize } from "./png-crop.js";

const MAX_PAGES = 4;
const MAX_RENDER_BYTES = 16 * 1024 * 1024;
const MAX_SOURCE_BYTES = 50 * 1024 * 1024;
const TIMEOUT_MS = 30_000;
const REFUSAL = "Cannot safely render all pages for visual review. Use the existing document review workflow.";

export interface VisionPage {
  data: string;
  mimeType: "image/png";
  width: number;
  height: number;
}

function requireValid(condition: boolean): void {
  if (!condition) throw new Error(REFUSAL);
}

// Bound source pixels *before* LiteParse converts a raster to a PDF. Use the
// dimensions from the JPEG frame, never the EXIF thumbnail. Refuse animated PNGs.
function rasterDimensions(bytes: Buffer, ext: string): [number, number] {
  if (ext === ".png") {
    requireValid(bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))
      && bytes.toString("latin1", 12, 16) === "IHDR");
    for (let at = 8; at + 12 <= bytes.length; at += 12 + bytes.readUInt32BE(at)) {
      const name = bytes.toString("latin1", at + 4, at + 8);
      requireValid(name !== "acTL");
      if (name === "IDAT") return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
    }
  } else if (ext === ".jpg" || ext === ".jpeg") {
    requireValid(bytes.readUInt16BE(0) === 0xffd8);
    let at = 2;
    while (at < bytes.length) {
      requireValid(bytes[at] === 0xff);
      while (bytes[at] === 0xff) at++;
      const marker = bytes[at++];
      const length = bytes.readUInt16BE(at);
      requireValid(length >= 2 && at + length <= bytes.length && marker !== 0xda && marker !== 0xd9);
      if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
        requireValid(length >= 8);
        return [bytes.readUInt16BE(at + 5), bytes.readUInt16BE(at + 3)];
      }
      at += length;
    }
  }
  throw new Error(REFUSAL);
}

function localParser(dpi: number): LiteParse {
  // Deliberately independent of the application's OCR server and page filters.
  return new LiteParse({
    ocrEnabled: false, renderFormFields: false, quiet: true, imageMode: "off",
    maxPages: MAX_PAGES, continueOnPageError: false, numWorkers: 1, dpi,
  });
}

async function render(snapshot: FileInputSnapshot): Promise<VisionPage[]> {
  const { extension, size_bytes } = snapshot.identity;
  requireValid(size_bytes > 0 && size_bytes <= MAX_SOURCE_BYTES);
  const bytes = snapshot.bytes();
  requireValid(bytes.length === size_bytes);
  const pdf = extension === ".pdf";
  if (pdf) {
    requireValid(bytes.toString("latin1", 0, 5) === "%PDF-");
  } else {
    const [w, h] = rasterDimensions(bytes, extension);
    requireValid(w > 0 && h > 0 && w * h <= PNG_CROP_MAX_INPUT_PIXELS && Math.max(w, h) <= 16_384);
  }
  const { totalPages, pages, pageErrors } = await localParser(72).parse(bytes);
  requireValid(totalPages > 0 && totalPages <= (pdf ? MAX_PAGES : 1)
    && pages.length === totalPages && pageErrors.length === 0);
  const target = pdf ? 1600 : 1900;
  const output: VisionPage[] = [];
  let remaining = MAX_RENDER_BYTES;
  for (const [index, page] of pages.entries()) {
    const edge = Math.max(page.width, page.height);
    requireValid(page.pageNum === index + 1 && Math.min(page.width, page.height) > 0 && edge <= 4000);
    const dpi = Math.min(300, Math.floor(target * 72 / edge));
    const shots = await localParser(dpi).screenshot(bytes, [page.pageNum]);
    const [shot] = shots;
    if (shots.length !== 1 || !shot || shot.pageNum !== page.pageNum) throw new Error(REFUSAL);
    const png = shot.imageBuffer;
    remaining -= png.length;
    requireValid(remaining >= 0);
    const { width, height } = pngSize(png);
    requireValid(width === shot.width && height === shot.height && Math.max(width, height) <= target + 1);
    output.push({ data: png.toString("base64"), mimeType: "image/png", width, height });
  }
  return output;
}

// A JS timeout does not cancel native work. Keep the slot occupied until the
// actual job settles so repeated requests cannot stack up behind a stalled one.
let busy = false;
export async function renderVisionPages(snapshot: FileInputSnapshot): Promise<VisionPage[]> {
  if (busy) throw new Error(REFUSAL);
  busy = true;
  const work = render(snapshot).finally(() => { busy = false; });
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(REFUSAL)), TIMEOUT_MS);
    timer.unref();
  });
  try {
    return await Promise.race([work, timeout]);
  } catch {
    throw new Error(REFUSAL);
  } finally {
    clearTimeout(timer);
  }
}
