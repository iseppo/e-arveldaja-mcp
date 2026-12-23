import { roundMoney } from "../money.js";
import { INPUT_VAT_TREATMENTS } from "../estonian-tax-rules.js";
import { reverseChargeSuggestion } from "../reverse-charge.js";
import { predatesVatRegistration, withVatOnCostAccount, withoutUndeductedVatFields } from "../input-vat-history.js";
import { normalizeVatRate } from "../purchase-invoice-policy.js";
import { neverDeductRuleNote } from "./saved-supplier-rule.js";
import { CREATION_GATING_EXTRACTION_SIGNALS, type InvoiceExtractionFallback } from "../invoice-extraction-fallback.js";
import { detectReverseChargeFromText, type BookingSuggestion, type ExtractedReceiptFields } from "../tools/receipt-extraction.js";
import type { ReceiptBatchExecutionMode } from "../tools/receipt-inbox-types.js";
import type { SupplierResolution } from "../tools/supplier-resolution.js";

export function supplierCountryNeedsReview(supplierResolution: SupplierResolution): boolean {
  return !supplierResolution.client &&
    !!supplierResolution.preview_client &&
    !supplierResolution.preview_client.cl_code_country;
}

export function shouldGateCreation(
  summary: InvoiceExtractionFallback,
  executionMode: ReceiptBatchExecutionMode,
): { gate: boolean; reason: string } {
  const foreignDefaultUnverified = summary.confidence_signals.includes(
    "foreign_reverse_charge_default_unverified",
  );
  // E-M4: a reverse-charge phrase on an Estonian supplier's invoice is a
  // domestic § 41¹ purchase (KMD row 7), not the EU acquisition the phrase
  // applies: gate in every mode, like the foreign default.
  const domesticPhraseUnverified = summary.confidence_signals.includes(
    "domestic_reverse_charge_phrase_unverified",
  );
  // DOC-1: deducting VAT the earlier booking did not deduct is the owner's call.
  const inputVatUnclear = summary.confidence_signals.includes("input_vat_deduction_unclear");
  // #4: an echo-only supplier identifier may be a buyer code misread from a
  // supplier-column reference line — booking a purchase invoice against it would
  // book to the wrong (or the active) company. Gate creation in every mode (like
  // foreign_reverse_charge_default_unverified) so the operator verifies the
  // supplier first, matching the "route to review before booking" intent; a bare
  // medium signal would not block plain `create` mode.
  const supplierIdentifierEchoUnconfirmed = summary.confidence_signals.includes(
    "supplier_identifier_echo_unconfirmed",
  );
  // Layout and text gross disagreed: the payable amount itself is unverified, so
  // a note alone is not enough — gate creation in every mode.
  const totalGrossConflict = summary.confidence_signals.includes("total_gross_conflict");
  // Supplier history / a candidate payment contradicts the currency picked from
  // a two-currency document (F-CURRENCY-EQUIVALENT): never book either currency
  // automatically.
  const currencyEquivalentAmbiguity = summary.confidence_signals.includes("currency_equivalent_ambiguity");
  // The extracted VAT matches no rate in force on the invoice date (a misread,
  // or a mixed-rate document a single synthetic item cannot book): gate in every
  // mode, like total_gross_conflict.
  const vatRateImplausible = summary.confidence_signals.includes("vat_rate_implausible");
  // Several documents in one file, a document addressed to another company, or
  // an amount without positive label evidence (unlabelled / over-max / stated
  // zero total): gate in every mode.
  const extractionHold = CREATION_GATING_EXTRACTION_SIGNALS.some(signal => summary.confidence_signals.includes(signal));
  const confirmModeNeedsHighConfidence =
    executionMode === "create_and_confirm" && summary.confidence !== "high";
  const gate = summary.confidence === "low" ||
    foreignDefaultUnverified ||
    domesticPhraseUnverified ||
    inputVatUnclear ||
    supplierIdentifierEchoUnconfirmed ||
    totalGrossConflict ||
    currencyEquivalentAmbiguity ||
    vatRateImplausible ||
    extractionHold ||
    confirmModeNeedsHighConfidence;
  return {
    gate,
    reason: summary.confidence_signals.join(", ") || "low confidence",
  };
}

/**
 * E-M4: the reverse charge came from a phrase in the document while the
 * matched supplier record (not the document's VAT number, which is often the
 * buyer's) is Estonian: country EST or an EE VAT number.
 */
export function reverseChargePhraseOnEstonianSupplier(
  bookingSuggestion: Pick<BookingSuggestion, "reverse_charge_reason">,
  supplierResolution: SupplierResolution,
): boolean {
  const client = supplierResolution.client;
  if (bookingSuggestion.reverse_charge_reason !== "phrase_match" || !client) return false;
  return client.cl_code_country?.trim().toUpperCase() === "EST" ||
    /^EE/i.test(client.invoice_vat_no?.replace(/\s+/g, "") ?? "");
}

/**
 * Auto-detect reverse-charge VAT and apply it to a booking suggestion (#18).
 *
 * Precedence:
 *  1. Keep explicit local-rule options. Supplier history keeps its rate/asset
 *     class, while the supplier VAT prefix (then country) decides KMD row 6/7.
 *  2. Otherwise, an explicit reverse-charge phrase in OCR text wins
 *     (`reverse charge`, `pöördmaksustamine`, `Steuerschuldnerschaft des
 *     Leistungsempfängers`, …).
 *  3. Otherwise, when the active company is VAT-registered AND the
 *     resolved supplier is foreign (`cl_code_country !== "EST"`), apply
 *     reverse-charge as a service-invoice default. False positives push
 *     the result onto a reviewer; false negatives miscode VAT silently.
 *
 * The chosen reason is recorded on `bookingSuggestion.reverse_charge_reason`
 * and a human-readable note is appended for the review surface.
 */
export function applyReverseChargeAutoDetection(
  bookingSuggestion: BookingSuggestion,
  extracted: ExtractedReceiptFields,
  supplierResolution: SupplierResolution,
  isVatRegistered: boolean,
  notes: string[],
): void {
  const supplier = supplierResolution.client ?? supplierResolution.preview_client;
  const applyRegion = (id: number): string => {
    const reverse = reverseChargeSuggestion(id, supplier, extracted.supplier_vat_no);
    bookingSuggestion.item.reversed_vat_id = reverse.id;
    return reverse.note;
  };
  // Case 1: history / local rule already decided.
  if (bookingSuggestion.item.reversed_vat_id !== undefined &&
      bookingSuggestion.item.reversed_vat_id !== null) {
    if (!isVatRegistered) {
      // A company that is not fully VAT-registered (none / limited taxpayer)
      // never books a reverse-charge input leg, even when older bookings of
      // this supplier carried one.
      bookingSuggestion.item.reversed_vat_id = null;
      bookingSuggestion.reverse_charge_reason = "none";
      notes.push("Reverse charge from supplier history was not applied: the company is not fully VAT-registered (no input-VAT deduction).");
      return;
    }
    // Local-rule values are owner choices, not automatic suggestions.
    if (bookingSuggestion.source !== "local_rules") {
      notes.push(applyRegion(bookingSuggestion.item.reversed_vat_id));
    }
    bookingSuggestion.reverse_charge_reason = "supplier_history";
    return;
  }

  // Case 2: phrase match. Like the foreign default, only meaningful for a
  // VAT-registered company (reverse charge is self-assessed input/output VAT).
  if (isVatRegistered && detectReverseChargeFromText(extracted.raw_text)) {
    const regionNote = applyRegion(1);
    bookingSuggestion.reverse_charge_reason = "phrase_match";
    notes.push(
      `Reverse-charge VAT auto-applied from explicit phrase in invoice text (#18). ${regionNote} Verify the booking before confirming.`,
    );
    if (reverseChargePhraseOnEstonianSupplier(bookingSuggestion, supplierResolution)) {
      notes.push(
        "Held: the supplier is Estonian, so a reverse-charge phrase means a domestic purchase (KMS § 41¹, KMD row 7), not an EU acquisition (KMD row 6). Choose the reverse-charge option on the invoice by hand before booking.",
      );
    }
    return;
  }

  // Case 3: foreign-supplier default. Requires (a) a VAT-registered active
  // company — without VAT registration the field has no effect — and (b) a
  // supplier whose resolved country is not Estonia.
  const supplierCountry =
    supplierResolution.client?.cl_code_country ?? supplierResolution.preview_client?.cl_code_country;
  if (isVatRegistered && supplierCountry && supplierCountry !== "EST") {
    const regionNote = applyRegion(1);
    bookingSuggestion.reverse_charge_reason = "foreign_supplier_default";
    notes.push(
      `Reverse-charge VAT auto-applied as foreign-supplier default (supplier country: ${supplierCountry}). ${regionNote} Override if the invoice is for goods imports rather than services (#18).`,
    );
    return;
  }

  bookingSuggestion.reverse_charge_reason = "none";
}

/**
 * DOC-1: a VAT-registered company's document charges VAT, but the booking it
 * would copy has no input-VAT deduction. RIK keeps no trace of whether the
 * earlier bill had VAT that was left in the cost (hosting guests, private
 * use) or had no VAT at all (a supplier registered since), so the row is held
 * and both treatments are named. It is not held when something settles it:
 * - the supplier's saved rule states the owner's choice: the VAT rate "-" (never
 *   deduct: the VAT is booked on the cost account) or a rate above 0 (deduct).
 *   An explicit "-" also wins over history that deducted (owner decision
 *   2026-12-23), for the VAT only: account and other fields stay the history's.
 *   Neither settles a supplier whose last bill was booked in halves;
 * - the earlier invoice predates this company's full VAT registration;
 * - the earlier bill's VAT was booked on the cost account: this one follows it;
 * - only that one bill has no VAT, and the supplier's invoice before it deducted
 *   VAT on the same cost account.
 * `savedRuleVatRate` is read only when needed (the rules file may refuse).
 */
export function reviewInputVatDeduction(
  bookingSuggestion: BookingSuggestion,
  extracted: Pick<ExtractedReceiptFields, "total_vat" | "total_net" | "total_gross">,
  evidence: { matchedInvoiceDate?: string | null; fullVatRegistrationFrom?: string | null; savedRuleVatRate: () => string | undefined },
): { hold: boolean; note?: string } {
  const { item, past_input_vat: past, matched_invoice_id: invoiceId, deducted_on_invoice_id: deductedOn } = bookingSuggestion;
  const vat = extracted.total_vat ?? 0;
  if (vat <= 0 || (item.reversed_vat_id ?? null) !== null) return { hold: false };
  const predates = past !== undefined && predatesVatRegistration(evidence.matchedInvoiceDate, evidence.fullVatRegistrationFrom);
  // The rule cannot change these two: a bill in halves is asked about, and a VAT already on the cost account is followed.
  const settledWithoutRule = past === "partly_deducted" || (past === "vat_on_cost_account" && !predates);
  const ruleRate = !settledWithoutRule ? normalizeVatRate(evidence.savedRuleVatRate()) : undefined;
  if (!past && ruleRate !== "-") return { hold: false };
  const deduct = (note: string) => {
    bookingSuggestion.item = withoutUndeductedVatFields(item);
    return { hold: false, note };
  };
  const costForm = past === "partly_deducted" ? undefined : withVatOnCostAccount(item);
  if (costForm && (ruleRate === "-" || (past === "vat_on_cost_account" && !predates))) {
    bookingSuggestion.item = costForm;
    return { hold: false, note: ruleRate === "-"
      ? neverDeductRuleNote(vat, past === undefined && bookingSuggestion.source === "supplier_history" ? invoiceId : undefined)
      : `The VAT ${vat} is booked on the cost account without a deduction, like the supplier's earlier purchase invoice ${invoiceId}.` };
  }
  if (predates) {
    return deduct(`Input VAT ${vat} is deducted: the supplier's earlier purchase invoice ${invoiceId} has no deduction because it predates the company's VAT registration (${evidence.fullVatRegistrationFrom}).`);
  }
  if (past === "not_deducted_unclear" && Number(ruleRate) > 0) {
    return deduct(`Input VAT ${vat} is deducted: the supplier's saved booking rule has a VAT rate, although its earlier purchase invoice ${invoiceId} has no deduction.`);
  }
  if (past === "not_deducted_unclear" && deductedOn !== undefined) {
    return deduct(`Input VAT ${vat} is deducted, as on the supplier's purchase invoice ${deductedOn}; its purchase invoice ${invoiceId} has no VAT.`);
  }
  const reason = ruleRate === "-"
    ? 'the saved booking rule for this supplier has the VAT rate "-" and names no cost account to book the VAT on'
    : past === "partly_deducted"
      ? `the supplier's earlier purchase invoice ${invoiceId} deducted only half of the VAT`
      : `the supplier's earlier purchase invoice ${invoiceId} has no VAT deduction, and its record does not show whether that bill had VAT`;
  const net = extracted.total_net ?? (extracted.total_gross !== undefined ? roundMoney(extracted.total_gross - vat) : undefined);
  const treatments = [
    `(1) ${INPUT_VAT_TREATMENTS.not_deductible}: book net ${net ?? ""} at the document's VAT rate, with the VAT account and dimension equal to the cost account and dimension and VAT article 11, so VAT ${vat} stays in the cost`,
    ...(past === "partly_deducted" ? [`(2) ${INPUT_VAT_TREATMENTS.half_deductible}: two rows as on that invoice`] : []),
    `(${past === "partly_deducted" ? 3 : 2}) deductible: book net ${net ?? ""} and deduct VAT ${vat}`,
  ];
  return {
    hold: true,
    note: `Held (input_vat_deduction_unclear): this document charges VAT ${vat}, but ${reason}. Ask the owner which treatment is right: ${treatments.join("; ")}. ` +
      "Then book this one document on its own with that treatment (process_accounting_document, or create_purchase_invoice_from_pdf on the standard surface)." +
      (past === "partly_deducted" ? "" : " If the answer is the same for every bill of this supplier, save a booking rule for it (save_auto_booking_rule) with the VAT rate \"-\" (never deduct) or the document's VAT rate (always deduct), and run the batch again."),
  };
}
