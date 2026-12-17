import { reverseChargeSuggestion } from "../reverse-charge.js";
import type { SupplierFacts } from "../limited-vat.js";
import { printedAmountValues, printedDateValues, type ExtractedReceiptFields } from "../tools/receipt-extraction.js";

/**
 * Checks for `create_purchase_invoice_from_pdf` called with caller-typed
 * values (owner run 2026-12-17, A-S2): the direct path must not skip the KMD
 * row selection the suggestion paths make, nor book values the uploaded
 * document clearly does not carry.
 */

export interface ReverseChargeRowMismatch {
  /** 1-based item position in the caller's items. */
  item: number;
  given_reversed_vat_id: number;
  suggested_reversed_vat_id: number;
  reason: string;
}

/**
 * Items whose reverse-charge option disagrees with the supplier region the
 * suggestion paths use (EU → 1/2/3, KMD row 6; non-EU → 7/8/9, KMD row 7).
 * An unknown region never disagrees; its note is returned for the caller.
 */
export function reverseChargeRowCheck(
  items: ReadonlyArray<{ reversed_vat_id?: unknown }>,
  supplier: SupplierFacts | null | undefined,
  documentVatNo: string | undefined,
): { mismatches: ReverseChargeRowMismatch[]; notes: string[] } {
  const mismatches: ReverseChargeRowMismatch[] = [];
  const notes = new Set<string>();
  items.forEach((item, index) => {
    if (item.reversed_vat_id === undefined || item.reversed_vat_id === null || item.reversed_vat_id === "") return;
    const given = Number(item.reversed_vat_id);
    if (!Number.isInteger(given)) return;
    const suggestion = reverseChargeSuggestion(given, supplier, documentVatNo);
    if (suggestion.id !== given) {
      mismatches.push({ item: index + 1, given_reversed_vat_id: given, suggested_reversed_vat_id: suggestion.id, reason: suggestion.note });
    } else if (suggestion.note.includes("region is unknown")) {
      notes.add(suggestion.note);
    }
  });
  return { mismatches, notes: [...notes] };
}

export const DOCUMENT_CHECK_FIELDS = ["gross_price", "vat_price", "invoice_number", "invoice_date"] as const;
export type DocumentCheckField = typeof DOCUMENT_CHECK_FIELDS[number];

export interface DocumentFieldMismatch {
  field: DocumentCheckField;
  given: string | number;
  /** The value the server read from the uploaded document. */
  document: string | number;
}

const sameAmount = (a: number, b: number) => Math.abs(Math.abs(a) - Math.abs(b)) < 0.005;

/** Upper-case letters and digits only; I/L → 1, O → 0, S → 5 (owner rule: such glyph slips never refuse). */
function foldInvoiceNumber(value: string): string {
  return value.toUpperCase().replace(/[^A-Z0-9]/g, "").replace(/[IL]/g, "1").replace(/O/g, "0").replace(/S/g, "5");
}

/** At most one character inserted, removed or replaced. */
function withinOneEdit(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  if (a.length === b.length) return a.slice(i + 1) === b.slice(i + 1);
  return a.length > b.length ? a.slice(i + 1) === b.slice(i) : a.slice(i) === b.slice(i + 1);
}

/**
 * Fields the caller gave that clearly disagree with the uploaded document: the
 * server's reading has a confident value, it differs, and the caller's value
 * is printed nowhere in the document text. Anything less (no reading, a held
 * reading, a value printed elsewhere, an OCR document, a one-glyph invoice
 * number difference) is no mismatch.
 */
export function documentFieldMismatches(
  extracted: ExtractedReceiptFields,
  text: string,
  given: { gross_price?: number; vat_price?: number; invoice_number?: string; invoice_date?: string },
  options: { ocrDominant: boolean },
): DocumentFieldMismatch[] {
  if (options.ocrDominant) return [];
  const mismatches: DocumentFieldMismatch[] = [];
  const amountsTrusted = !extracted.total_gross_conflict && (extracted.amount_consistency_issues?.length ?? 0) === 0;
  let printedAmounts: number[] | undefined;
  const amountPrinted = (value: number) => (printedAmounts ??= printedAmountValues(text)).some(amount => sameAmount(amount, value));

  if (amountsTrusted && given.gross_price !== undefined && extracted.total_gross !== undefined &&
    !sameAmount(given.gross_price, extracted.total_gross) && !amountPrinted(given.gross_price)) {
    mismatches.push({ field: "gross_price", given: given.gross_price, document: extracted.total_gross });
  }
  // A VAT of 0 is a booking choice (folded VAT, gross-cost entertainment, reverse charge), never a reading.
  if (amountsTrusted && given.vat_price !== undefined && !sameAmount(given.vat_price, 0) &&
    extracted.total_vat !== undefined && extracted.vat_explicit === true &&
    !sameAmount(given.vat_price, extracted.total_vat) && !amountPrinted(given.vat_price)) {
    mismatches.push({ field: "vat_price", given: given.vat_price, document: extracted.total_vat });
  }

  const read = extracted.invoice_number?.trim();
  const givenNumber = given.invoice_number?.trim();
  if (givenNumber && read && !/^AUTO-/i.test(read) && extracted.invoice_number_ambiguous !== true) {
    const foldedGiven = foldInvoiceNumber(givenNumber);
    const foldedRead = foldInvoiceNumber(read);
    const printed = foldedGiven.length > 0 && text.split(/\r?\n/).some(line => foldInvoiceNumber(line).includes(foldedGiven));
    if (foldedGiven.length > 0 && !withinOneEdit(foldedGiven, foldedRead) && !printed) {
      mismatches.push({ field: "invoice_number", given: givenNumber, document: read });
    }
  }

  if (given.invoice_date && extracted.invoice_date && extracted.invoice_date_unlabelled !== true &&
    extracted.invoice_date_ambiguous !== true && given.invoice_date !== extracted.invoice_date &&
    !printedDateValues(text).has(given.invoice_date)) {
    mismatches.push({ field: "invoice_date", given: given.invoice_date, document: extracted.invoice_date });
  }
  return mismatches;
}
