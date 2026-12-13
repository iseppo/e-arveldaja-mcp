import { normalizeVatValue } from "../document-identifiers.js";
import { CREATION_GATING_EXTRACTION_SIGNALS, TEXT_HAZARD_GATING_SIGNALS, type ExtractionConfidenceSignals } from "../invoice-extraction-fallback.js";
import { LOW_OCR_CONFIDENCE_THRESHOLD, type ExtractedReceiptFields } from "../tools/receipt-extraction.js";

/**
 * True when the document text contains the active company's own VAT and the
 * deterministic extractor (called with own-VAT excluded) did NOT recover a
 * different supplier VAT. Indicates the only VAT on the page was the
 * buyer's own (#14): supplier resolution must not silently proceed to
 * creating a duplicate of the active company.
 *
 * The check is a normalized-substring scan rather than a full re-run of
 * extractVatNumber: extraction already ran once with `ownCompanyVat`
 * excluded, so the only thing left to determine is whether ownVat appears
 * anywhere in the page at all.
 */
export function detectSelfVatOnly(extracted: ExtractedReceiptFields, ownCompanyVat: string | undefined): boolean {
  if (!ownCompanyVat || !extracted.raw_text) return false;
  if (extracted.supplier_vat_no) return false;
  const ownNormalized = normalizeVatValue(ownCompanyVat);
  if (!ownNormalized) return false;
  const normalizedText = extracted.raw_text.replace(/\s+/g, "").toUpperCase();
  return normalizedText.includes(ownNormalized);
}

/**
 * Symmetric to `detectSelfVatOnly` for the registry code (#22): true when
 * the document text contains the active company's own registrikood and the
 * deterministic extractor (called with own-reg excluded) did NOT recover a
 * different supplier reg code. Indicates the only 8-digit code on the page
 * was the buyer's own — supplier resolution must not silently proceed to
 * creating a duplicate of the active company.
 */
export function detectSelfRegCodeOnly(extracted: ExtractedReceiptFields, ownCompanyRegistryCode: string | undefined): boolean {
  if (!ownCompanyRegistryCode || !extracted.raw_text) return false;
  if (extracted.supplier_reg_code) return false;
  const own = ownCompanyRegistryCode.trim();
  if (!own) return false;
  const normalizedText = extracted.raw_text.replace(/\s+/g, "");
  // Check EVERY occurrence, not just the first: the own reg code could appear
  // first as a substring of a longer digit run (failing the boundary check) and
  // again later as a standalone code. Return true if ANY occurrence stands
  // alone (no adjacent digit on either side).
  for (let idx = normalizedText.indexOf(own); idx >= 0; idx = normalizedText.indexOf(own, idx + 1)) {
    const before = idx > 0 ? normalizedText[idx - 1]! : "";
    const after = idx + own.length < normalizedText.length ? normalizedText[idx + own.length]! : "";
    if (!/\d/.test(before) && !/\d/.test(after)) return true;
  }
  return false;
}

/**
 * The extraction-quality confidence signals shared by every document intake
 * flow (extract_pdf_invoice, process_accounting_document, receipt batch):
 * parser OCR quality, buyer-own identifiers as the only ones on the page, a
 * layout/text gross-total conflict, an unconfirmed echo-only supplier
 * identifier (#1), and the extraction holds (several documents in one file,
 * buyer block, unlabelled / over-max / zero-total amounts). Callers add their
 * flow-specific signals afterwards.
 */
export function buildExtractionConfidenceSignals(
  extracted: ExtractedReceiptFields,
  quality: {
    partialOcrFailure?: boolean;
    minOcrConfidence?: number;
    ownCompanyVat?: string;
    ownCompanyRegistryCode?: string;
  },
): ExtractionConfidenceSignals {
  const signals: ExtractionConfidenceSignals = {};
  if (quality.partialOcrFailure) signals.partial_ocr_failure = true;
  if (quality.minOcrConfidence !== undefined && quality.minOcrConfidence < LOW_OCR_CONFIDENCE_THRESHOLD) {
    signals.low_ocr_confidence = true;
  }
  if (detectSelfVatOnly(extracted, quality.ownCompanyVat)) signals.self_vat_detected = true;
  if (detectSelfRegCodeOnly(extracted, quality.ownCompanyRegistryCode)) signals.self_reg_code_detected = true;
  if (extracted.total_gross_conflict) signals.total_gross_conflict = true;
  const amountIssues = extracted.amount_consistency_issues ?? [];
  if (amountIssues.some(code => code !== "vat_rate_implausible")) signals.amounts_inconsistent = true;
  if (amountIssues.includes("vat_rate_implausible")) signals.vat_rate_implausible = true;
  for (const signal of CREATION_GATING_EXTRACTION_SIGNALS) {
    // The text hazards come from the caller's textHazardSignals, not from the extraction.
    if (!(TEXT_HAZARD_GATING_SIGNALS as readonly string[]).includes(signal) && extracted[signal as keyof typeof extracted]) signals[signal] = true;
  }
  if (signals.low_field_ocr_confidence && extracted.low_field_ocr_confidence_fields) {
    signals.low_field_ocr_confidence_fields = [...extracted.low_field_ocr_confidence_fields];
  }
  if (
    extracted.reg_code_rationale === "coordinate_confirmed_echo" ||
    extracted.vat_no_rationale === "coordinate_confirmed_echo"
  ) {
    signals.supplier_identifier_echo_unconfirmed = true;
  }
  return signals;
}
