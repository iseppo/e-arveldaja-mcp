// #65 parts 2-3 baseline: per frozen document with booked truth, what the heuristic extraction selects for the
// invoice number, invoice date and due date, and what evidence it carries for that choice:
//   - value: right / wrong / missing against the truth record (due date: the printed due date when recorded);
//   - location: does provenance name a page + box at all, and the label it is bound to (label_text; absent before part 2);
//   - label proxy: does the text row at that box carry a label of the field's kind (automatic proxy, not a manual
//     label check: a row with both "Kuupäev" and "Maksetähtaeg" counts for both);
//   - OCR (part 3): the OCR item covering most of the located box, its confidence, and the document's minimum OCR
//     confidence. Note: "ocr_document" means any OCR item at all; the 2026-12 corpus has no scans (0 of 62 documents
//     are >= 50% OCR text), so part 3 needs scanned documents before it can be measured.
// Real parses (no frozen-parse cache), so it measures the installed liteparse. Nothing is written anywhere but the
// private data dir.
// Usage: npx tsx scripts/reading-p2/field-evidence-baseline.ts --out <name> [--scan-variant <variant>]
//          → <data>/p2-batch/<name>.fields.json
// --scan-variant reads <data>/scans/<variant>/<id>.{pdf,jpg,png} in place of each document (a document without one
// is skipped), to measure the OCR path. Totals (total_gross, total_vat) are scored too, to the cent.

import { existsSync } from "node:fs";
import { parseDocument } from "../../src/document-parser.js";
import { computeMinOcrConfidence, extractReceiptFieldsFromText, type FieldProvenance } from "../../src/tools/receipt-extraction.js";
import { normalizeInvoiceNumberForComparison } from "../../src/purchase-invoice-status.js";
import { SCOPES, argValue, dataPath, manifest, readJson, writeJson } from "../reading-p1/common.js";
import type { OwnIds } from "../reading-p1/build-packets.js";
import type { TruthRecord } from "../reading-p1/truth.js";

type Field = "invoice_number" | "invoice_date" | "due_date" | "total_gross" | "total_vat";
const AMOUNT_TRUTH: Partial<Record<Field, "gross" | "vat">> = { total_gross: "gross", total_vat: "vat" };
const LABELS: Record<Field, RegExp> = {
  invoice_number: /\b(arve|invoice|faktura|rechnung|nr\.?|no\.?|number|number:)\b/i,
  invoice_date: /(kuupäev|kuup\.|\bkp\b|date|datum|väljastamise|issued)/i,
  due_date: /(tähtaeg|tähtpäev|maksta|due|payable by|fällig|förfallo)/i,
  total_gross: /(kokku|tasuda|summa|total|amount due|gesamt|brutto)/i,
  total_vat: /(käibemaks|km\b|\bvat\b|\btax\b|mwst|ust|moms|pvn)/i,
};

interface Item { text: string; x: number; y: number; width: number; height: number; confidence?: number; pageNum: number }

function rowOf(items: Item[], page: number | undefined, box: FieldProvenance["bbox"]): Item[] {
  if (page === undefined || !box) return [];
  const mid = box.y + box.height / 2;
  return items.filter((item) => item.pageNum === page && Math.abs(item.y + item.height / 2 - mid) <= Math.max(box.height, item.height) * 0.6);
}

// The item covering most of the provenance box on its page (OCR boxes differ from the merged provenance box, so
// exact x/y equality never matches).
function overlapping(items: Item[], page: number | undefined, box: FieldProvenance["bbox"]): Item | undefined {
  if (page === undefined || !box) return undefined;
  let best: Item | undefined;
  let bestArea = 0;
  for (const item of items) {
    if (item.pageNum !== page) continue;
    const w = Math.min(item.x + item.width, box.x + box.width) - Math.max(item.x, box.x);
    const h = Math.min(item.y + item.height, box.y + box.height) - Math.max(item.y, box.y);
    if (w <= 0 || h <= 0) continue;
    if (w * h > bestArea) { bestArea = w * h; best = item; }
  }
  return best;
}

const out = argValue(process.argv, "--out");
if (!out) throw new Error("--out <name> required");
const scanVariant = argValue(process.argv, "--scan-variant");
if (scanVariant !== undefined && !/^[a-z0-9][a-z0-9-]{0,40}$/.test(scanVariant)) throw new Error("--scan-variant <name>: lower-case, digits, -");
/** The scan of a document in the variant, or undefined when the variant has none. */
function scanPath(id: string): string | undefined {
  if (scanVariant === undefined) return undefined;
  return ["pdf", "jpg", "jpeg", "png"].map((ext) => dataPath("scans", scanVariant, `${id}.${ext}`)).find((path) => existsSync(path));
}

// The invoice number printed on the document where the booking used another (owner; as batch-report.ts).
const printedPath = dataPath("p2-batch", "printed-invoice-numbers.json");
const printed = existsSync(printedPath) ? readJson<Record<string, string>>(printedPath) : {};

const rows: unknown[] = [];
for (const scope of SCOPES) {
  const truthPath = dataPath(scope, "truth.json");
  if (!existsSync(truthPath)) continue;
  const truths = readJson<Record<string, TruthRecord>>(truthPath);
  const owns = readJson<Record<string, OwnIds>>(dataPath(scope, "own.json"));
  for (const entry of manifest(scope)) {
    const truth = truths[entry.id];
    if (!truth || truth.status !== "available") continue;
    const path = scanVariant === undefined ? entry.path : scanPath(entry.id);
    if (path === undefined) continue;
    try {
      const parsed = await parseDocument(path);
      const items: Item[] = (parsed.result?.pages ?? []).flatMap((page) => (page.textItems ?? []).map((item) => ({ ...item, pageNum: page.pageNum }) as Item));
      const own = owns[entry.id];
      const extracted = extractReceiptFieldsFromText(parsed.text, path.split("/").pop()!, {
        textItems: items, minOcrConfidence: computeMinOcrConfidence(items), partialOcrFailure: parsed.ocrPartialFailure,
        ownCompanyVat: own?.vat ?? undefined, ownCompanyRegistryCode: own?.reg ?? undefined,
      });
      const expected: Record<Field, string | number | undefined> = {
        invoice_number: printed[entry.id] ?? truth.invoice_number,
        invoice_date: truth.invoice_date,
        due_date: truth.due_date_printed ?? undefined,
        total_gross: truth.gross ?? undefined,
        total_vat: truth.vat ?? undefined,
      };
      const unscored = new Set(truth.unscored_fields ?? []);
      const fields = (["invoice_number", "invoice_date", "due_date", "total_gross", "total_vat"] as Field[]).map((field) => {
        const got = extracted[field] as string | number | undefined;
        const want = unscored.has(field) || unscored.has(AMOUNT_TRUTH[field] ?? field) || (field === "due_date" && truth.due_date_printed === undefined) ? undefined : expected[field];
        const same = (a: string | number, b: string | number) => field === "invoice_number"
          ? normalizeInvoiceNumberForComparison(String(a)) === normalizeInvoiceNumberForComparison(String(b))
          : AMOUNT_TRUTH[field] ? Math.abs(Number(a) - Number(b)) < 0.005 : a === b;
        const value = want === undefined ? (got === undefined ? "unscored_missing" : "unscored")
          : got === undefined ? (want === null ? "right" : "missing") : same(got, want) ? "right" : "wrong";
        const prov = (extracted.field_provenance ?? []).find((entry) => entry.field === field);
        const row = rowOf(items, prov?.pageNum, prov?.bbox);
        const rowText = row.map((item) => item.text).join(" ");
        const located = overlapping(items, prov?.pageNum, prov?.bbox);
        return {
          field, value, got: got ?? null,
          source: prov?.source ?? null, rationale: prov?.rationale ?? null,
          label_text: prov?.label?.text ?? null, text_origin: prov?.text_origin ?? null, fallback: prov?.fallback ?? false,
          located: Boolean(prov?.pageNum !== undefined && prov?.bbox),
          label_on_row: row.length > 0 ? LABELS[field].test(rowText) : null,
          other_label_on_row: row.length > 0 ? (Object.keys(LABELS) as Field[]).filter((other) => other !== field && LABELS[other].test(rowText)) : null,
          ocr_item: located ? located.confidence !== undefined : null,
          ocr_confidence: located?.confidence ?? null,
        };
      });
      rows.push({
        doc: entry.id, scope, variant: scanVariant ?? "native", pages: parsed.pageCount,
        ocr_document: items.some((item) => item.confidence !== undefined),
        min_ocr_confidence: computeMinOcrConfidence(items) ?? null,
        partial_ocr_failure: parsed.ocrPartialFailure,
        fields,
      });
    } catch (error) {
      rows.push({ doc: entry.id, scope, error: String(error).slice(0, 200) });
    }
  }
}
writeJson(dataPath("p2-batch", `${out}.fields.json`), rows);
console.log(`wrote ${rows.length} documents`);
