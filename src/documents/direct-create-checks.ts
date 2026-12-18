import { reverseChargeSuggestion } from "../reverse-charge.js";
import type { SupplierFacts } from "../limited-vat.js";
import { CREDIT_WORDS } from "../document-reading-check.js";
import { creditWordHits } from "../document-reading-tokens.js";
import { wrapUntrustedOcr } from "../mcp-json.js";
import { INVOICE_NUMBER_LABEL_SOURCE, paymentOnlyDateValues, printedAmountValues, printedDateValues, type ExtractedReceiptFields } from "../tools/receipt-extraction.js";

/**
 * Checks for `create_purchase_invoice_from_pdf` called with caller-typed
 * values (owner run 2026-12-17, A-S2): the direct path must not skip the KMD
 * row selection the suggestion paths make, nor book values the uploaded
 * document clearly does not carry.
 */

export interface ReverseChargeRowMismatch {
  /** 1-based item position in the caller's items. */
  item: number;
  /** The option the caller sent. */
  given_reversed_vat_id: number;
  /** The option that would be written (the legacy 9% rate moves 1 → 2 and 7 → 8); present only when it differs. */
  effective_reversed_vat_id?: number;
  suggested_reversed_vat_id: number;
  reason: string;
}

/**
 * The VAT numbers on the document that the KMD-row region may use: every
 * number attributable to the supplier (own numbers excluded at extraction), never a
 * number read only from the buyer section.
 */
export function attributableSupplierVatNumbers(extracted: ExtractedReceiptFields | undefined): string[] {
  if (!extracted) return [];
  if (extracted.supplier_vat_candidates && extracted.supplier_vat_candidates.length > 0) return extracted.supplier_vat_candidates;
  return extracted.supplier_vat_no && extracted.vat_no_rationale !== "buyer_section_only" ? [extracted.supplier_vat_no] : [];
}

/**
 * Items whose reverse-charge option disagrees with the supplier region the
 * suggestion paths use (EU → 1/2/3, KMD row 6; non-EU → 7/8/9, KMD row 7).
 * `items` are the rows exactly as they will be written (after the purchase VAT
 * defaults); `givenItems`, the caller's rows in the same order, name what the
 * caller sent when the defaults changed the option. An unknown region never
 * disagrees; its note is returned for the caller, as is a note for every
 * option the defaults changed.
 */
export function reverseChargeRowCheck(
  items: ReadonlyArray<{ reversed_vat_id?: number | null }>,
  supplier: SupplierFacts | null | undefined,
  documentVatNos: string | readonly string[] | undefined,
  givenItems: ReadonlyArray<{ reversed_vat_id?: number | null }> = items,
): { mismatches: ReverseChargeRowMismatch[]; notes: string[] } {
  const mismatches: ReverseChargeRowMismatch[] = [];
  const notes = new Set<string>();
  items.forEach((item, index) => {
    const effective = item.reversed_vat_id;
    if (effective === undefined || effective === null) return;
    const given = givenItems[index]?.reversed_vat_id ?? effective;
    const changed = given !== effective
      ? `reversed_vat_id ${given} is written as ${effective} (vat_rate_dropdown 9 keeps the reduced rate)`
      : undefined;
    const documentVatList = typeof documentVatNos === "string" ? [documentVatNos] : documentVatNos ?? [];
    const suggestion = reverseChargeSuggestion(effective, supplier, documentVatList);
    if (suggestion.id !== effective) {
      const several = documentVatList.length > 1
        ? ` The document shows the supplier VAT numbers ${documentVatList.join(", ")}; an EU number decides — if the supplier's other registration applies, the owner confirms the given row.`
        : "";
      mismatches.push({
        item: index + 1, given_reversed_vat_id: given, ...(changed ? { effective_reversed_vat_id: effective } : {}),
        suggested_reversed_vat_id: suggestion.id, reason: `${changed ? `${changed}. ` : ""}${suggestion.note}${several}`,
      });
      return;
    }
    if (changed) notes.add(`Item ${index + 1}: ${changed}.`);
    if (suggestion.note.includes("region is unknown")) notes.add(suggestion.note);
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

const sameSignedAmount = (a: number, b: number) => Math.abs(a - b) < 0.005;
const sameMagnitude = (a: number, b: number) => sameSignedAmount(Math.abs(a), Math.abs(b));

// An invoice-number label whose value ends its line with a delimiter ("Invoice no CLOUD-2026-03-"):
// every label the extractor reads, plus the bare "Invoice" / "Arve" / "Receipt" / "Dokumendi" heading.
const CUT_INVOICE_NUMBER_RE = new RegExp(
  String.raw`(?:${INVOICE_NUMBER_LABEL_SOURCE}|(?<![\p{L}\d])(?:(?:sularaha|kassa|müügi|ostu)?arve|invoice|receipt|dokumendi)(?:\s*(?:nr|number|no)\.?)?(?![\p{L}\d]))[:#\t .-]+([A-Z0-9][A-Z0-9/._-]*[-/._])$`, "iu");
const numberCore = (value: string) => value.replace(/[-/._]+$/, "").toUpperCase();

/**
 * The invoice number printed at its label and cut at a line break after a
 * delimiter ("Invoice no CLOUD-2026-03-" / "123456789"), as printed. Only the
 * labelled number counts, never another line ending alike.
 */
function labelledInvoiceNumberCut(text: string): string | undefined {
  const lines = text.split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    const value = CUT_INVOICE_NUMBER_RE.exec(line.trimEnd())?.[1];
    if (value && numberCore(value) !== "" && lines.slice(index + 1).some(next => next.trim() !== "")) return value;
  }
  return undefined;
}

/** `read` is the labelled number cut at a line break (the reading stops at the cut). */
function invoiceNumberCutAtLineBreak(read: string, text: string): boolean {
  const cut = labelledInvoiceNumberCut(text);
  return cut !== undefined && numberCore(read) !== "" && numberCore(read) === numberCore(cut);
}

/**
 * The lines up to the last one printing the gross total (all lines when it is
 * not read or not found): a credit word in the footer below the totals
 * ("Refund policy applies") does not make the document a credit note.
 */
function beforeFooter(text: string, gross: number | undefined): string[] {
  const lines = text.split(/\r?\n/);
  if (gross === undefined) return lines;
  let last = -1;
  lines.forEach((line, index) => {
    if (printedAmountValues(line).some(amount => sameMagnitude(amount, gross))) last = index;
  });
  return last < 0 ? lines : lines.slice(0, last + 1);
}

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
 * number difference, a number cut at a line break, a date read only from a
 * payment-date line) is no mismatch.
 *
 * `given` carries the effective totals (the caller's headers, else the totals
 * the items produce). Amounts keep their sign: a negative total against a
 * document without a credit word is a mismatch unless that negative amount is
 * printed; on a credit note (a credit word above the footer) only the magnitude
 * counts, so an unsigned credit note can be booked with negative totals. A
 * reading held for consistency still refuses the opposite sign of its amount.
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
  const creditDocument = creditWordHits(beforeFooter(text, extracted.total_gross).map((line, index) => ({ id: String(index), text: line })), CREDIT_WORDS).length > 0;
  const sameAmount = creditDocument ? sameMagnitude : sameSignedAmount;
  let printedAmounts: number[] | undefined;
  const amountPrinted = (value: number) => (printedAmounts ??= printedAmountValues(text, { signed: !creditDocument }))
    .some(amount => sameAmount(amount, value));
  // A reading held only for its consistency (a negative document is held) still decides the
  // sign of an amount it agrees with in magnitude: never book a printed −124 as +124.
  const differs = (value: number, read: number) => amountsTrusted
    ? !sameAmount(value, read)
    : !creditDocument && !extracted.total_gross_conflict && sameMagnitude(value, read) && !sameSignedAmount(value, read);

  if (given.gross_price !== undefined && extracted.total_gross !== undefined &&
    differs(given.gross_price, extracted.total_gross) && !amountPrinted(given.gross_price)) {
    mismatches.push({ field: "gross_price", given: given.gross_price, document: extracted.total_gross });
  }
  // A VAT of 0 is a booking choice (folded VAT, gross-cost entertainment, reverse charge), never a reading.
  if (given.vat_price !== undefined && !sameAmount(given.vat_price, 0) &&
    extracted.total_vat !== undefined && extracted.vat_explicit === true &&
    differs(given.vat_price, extracted.total_vat) && !amountPrinted(given.vat_price)) {
    mismatches.push({ field: "vat_price", given: given.vat_price, document: extracted.total_vat });
  }

  const read = extracted.invoice_number?.trim();
  const givenNumber = given.invoice_number?.trim();
  if (givenNumber && read && !/^AUTO-/i.test(read) && extracted.invoice_number_ambiguous !== true &&
    !invoiceNumberCutAtLineBreak(read, text)) {
    const foldedGiven = foldInvoiceNumber(givenNumber);
    const foldedRead = foldInvoiceNumber(read);
    const printed = foldedGiven.length > 0 && text.split(/\r?\n/).some(line => foldInvoiceNumber(line).includes(foldedGiven));
    if (foldedGiven.length > 0 && !withinOneEdit(foldedGiven, foldedRead) && !printed) {
      mismatches.push({ field: "invoice_number", given: givenNumber, document: read });
    }
  }

  if (given.invoice_date && extracted.invoice_date && extracted.invoice_date_unlabelled !== true &&
    extracted.invoice_date_ambiguous !== true && given.invoice_date !== extracted.invoice_date &&
    !paymentOnlyDateValues(text).has(extracted.invoice_date) &&
    !printedDateValues(text).has(given.invoice_date)) {
    mismatches.push({ field: "invoice_date", given: given.invoice_date, document: extracted.invoice_date });
  }
  return mismatches;
}

/**
 * Warnings for the owner where the document check cannot decide: an invoice
 * number printed cut at a line break after a delimiter (the full number is
 * not read; owner decision 2026-12-17: warn, never join lines), and an
 * invoice date that the document prints only as its payment date.
 */
export function documentFieldWarnings(
  extracted: ExtractedReceiptFields,
  text: string,
  given: { invoice_number?: string; invoice_date?: string },
  options: { ocrDominant: boolean },
): string[] {
  if (options.ocrDominant) return [];
  const warnings: string[] = [];
  const read = extracted.invoice_number?.trim();
  const cut = labelledInvoiceNumberCut(text);
  if (cut !== undefined && (!read || /^AUTO-/i.test(read) || invoiceNumberCutAtLineBreak(read, text))) {
    warnings.push(`The document prints the invoice number ${wrapUntrustedOcr(cut) ?? ""} ending with a delimiter at a line break, so the server could not read the full number. Check the full invoice number on the document before booking (given: "${given.invoice_number ?? ""}").`);
  }
  const paymentOnly = paymentOnlyDateValues(text);
  if (given.invoice_date && paymentOnly.has(given.invoice_date)) {
    const issued = extracted.invoice_date && extracted.invoice_date !== given.invoice_date && !paymentOnly.has(extracted.invoice_date)
      ? ` The document's invoice date reads ${extracted.invoice_date}.` : "";
    warnings.push(`invoice_date ${given.invoice_date} is printed on the document only as the payment date (e.g. "Date paid"), not as the invoice date.${issued} Verify the invoice date before booking.`);
  }
  return warnings;
}
