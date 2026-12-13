import { mkdtemp, rm, writeFile } from "fs/promises";
import { readFileCapped } from "../bounded-read.js";
import { tmpdir } from "os";
import { extname, join } from "path";
import { sha256Hex } from "../tools/receipt-inbox-files.js";
import { contentMatchesExtension, resolveFileInput, sanitizeUploadFileName } from "../file-validation.js";

export const MAX_INVOICE_DOCUMENT_SIZE = 50 * 1024 * 1024; // 50 MB
export const INVOICE_DOCUMENT_EXTENSIONS = [".pdf", ".jpg", ".jpeg", ".png"];

async function resolveInvoiceDocumentInput(input: string): Promise<{ path: string; cleanup?: () => Promise<void> }> {
  return resolveFileInput(input, INVOICE_DOCUMENT_EXTENSIONS, MAX_INVOICE_DOCUMENT_SIZE);
}

/**
 * Snapshot the source document's bytes ONCE and bind the caller to their
 * SHA-256 digest. `extract_pdf_invoice` returns `source_sha256`;
 * `create_purchase_invoice_from_pdf` passes it back as `expectedSha256`, so a
 * file swapped between extraction and creation is rejected (`digest_mismatch`)
 * BEFORE any API mutation. Both the parser and the uploader read the immutable
 * snapshot, never the live path. `cleanup()` is always defined and removes the
 * temp snapshot plus any resolver-owned temp file. `fileName` (optional) names
 * the uploaded document instead of the source basename; it is sanitized and
 * forced to keep the source's extension.
 */
export async function prepareInvoiceDocumentUpload(filePath: string, expectedSha256?: string, fileName?: string): Promise<{
  snapshotPath: string;
  fileName: string;
  bytes: Buffer;
  contentsBase64: string;
  source_sha256: string;
  cleanup: () => Promise<void>;
}> {
  const resolved = await resolveInvoiceDocumentInput(filePath);
  let dir: string | undefined;
  // Best-effort: cleanup must never throw (it runs in the caller's `finally`
  // AFTER a possibly-successful create/upload — a failed temp removal must not
  // mask a completed accounting mutation). It also runs on every early-failure
  // path below, so the resolver's own temp file never leaks.
  const cleanup = async () => {
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
    if (resolved.cleanup) await resolved.cleanup().catch(() => {});
  };
  try {
    const bytes = await readFileCapped(resolved.path, MAX_INVOICE_DOCUMENT_SIZE);
    const extension = extname(resolved.path).toLowerCase();
    if (!contentMatchesExtension(bytes, extension)) {
      throw Object.assign(new Error(`Document content does not match its ${extension} extension.`), {
        category: "content_type_mismatch",
      });
    }
    const source_sha256 = sha256Hex(bytes);
    const uploadFileName = sanitizeUploadFileName(fileName ?? resolved.path, extension);
    dir = await mkdtemp(join(tmpdir(), "e-arveldaja-invoice-"));
    const snapshotPath = join(dir, uploadFileName);
    await writeFile(snapshotPath, bytes, { mode: 0o600 });
    if (expectedSha256 !== undefined && source_sha256 !== expectedSha256) {
      throw Object.assign(new Error("Document digest mismatch"), {
        category: "digest_mismatch",
        expected_sha256: expectedSha256,
        actual_sha256: source_sha256,
      });
    }
    return { snapshotPath, fileName: uploadFileName, bytes, contentsBase64: bytes.toString("base64"), source_sha256, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
