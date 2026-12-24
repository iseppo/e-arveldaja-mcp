import { describe, expect, it } from "vitest";
import {
  buildCamtDuplicateReviewGuidance,
  buildClassificationReviewGuidance,
  buildOwnerExpenseVatReviewGuidance,
  buildReceiptReviewGuidance,
  inputVatQuestion,
} from "./estonian-accounting-guidance.js";
import { reviewInputVatDeduction } from "./receipts/booking-policy.js";
import type { BookingSuggestion } from "./tools/receipt-extraction.js";

describe("estonian accounting guidance", () => {
  it("still protects a prior half-deduction hold after correcting the statutory reference", () => {
    const old = "half deductible (KMS § 30 lg 4, passenger car)";
    const notes = ["Held (input_vat_deduction_unclear): " + old];
    const guidance = buildReceiptReviewGuidance({ classification: "purchase_invoice", notes })!;
    expect(guidance.follow_up_questions.join()).toContain("half deductible (KMS § 30 lg 3, passenger car)");
    expect(inputVatQuestion(guidance.follow_up_questions)?.ruleAnswers).toBe(false);
    expect(inputVatQuestion(["Is the VAT on this document " + old + "?"])?.ruleAnswers).toBe(false);
  });

  it("uses a conservative 50% default for owner-paid vehicle costs", () => {
    const guidance = buildOwnerExpenseVatReviewGuidance({
      description: "Fuel and parking for company car",
      accountName: "Transport expenses",
    });

    expect(guidance.recommendation).toContain("50%");
    expect(guidance.compliance_basis).toEqual(expect.arrayContaining([
      expect.stringContaining("KMS § 32"),
      expect.stringContaining("EMTA passenger-car guidance"),
    ]));
    expect(guidance.follow_up_questions).toEqual(expect.arrayContaining([
      expect.stringContaining("M1-category"),
      expect.stringContaining("private driving"),
    ]));
  });

  it("recommends attaching a receipt to the journal that already references its invoice number", () => {
    const guidance = buildReceiptReviewGuidance({
      classification: "purchase_invoice",
      notes: [],
      referencingJournalIds: [29551084],
      possibleDuplicateJournalIds: [28427570],
    });

    expect(guidance!.recommendation).toContain("Journal(s) 29551084 already reference");
    expect(guidance!.recommendation).toContain("attach_document entity_type=journal");
    expect(guidance!.recommendation).toContain("journal(s) 28427570");
    expect(guidance!.follow_up_questions).toEqual(["Is journal 29551084 this document's booking?"]);
  });

  it.each([false, true])("asks the owner for the VAT treatment of a held receipt (half deducted before: %s)", half => {
    const { note } = reviewInputVatDeduction(
      { item: { cl_purchase_articles_id: 1, purchase_accounts_id: 5000, vat_rate_dropdown: "-" }, past_input_vat: half ? "partly_deducted" : "not_deducted_unclear", matched_invoice_id: 7, source: "supplier_history" } as unknown as BookingSuggestion,
      { total_net: 100, total_vat: 24, total_gross: 124 },
      { savedRule: () => undefined },
    );
    const guidance = buildReceiptReviewGuidance({ classification: "purchase_invoice", notes: [note!], extracted: { supplier_name: "Näidis OÜ" } })!;
    expect(guidance.follow_up_questions).toEqual([expect.stringMatching(/^Is the VAT on this document not deductible .* or deductible\?$/)]);
    expect(guidance.follow_up_questions[0]!.includes("half deductible")).toBe(half);
    expect(guidance.recommendation).toContain("Held (input_vat_deduction_unclear):");
    const incomplete = buildReceiptReviewGuidance({ classification: "purchase_invoice", notes: [note!, "Missing supplier name"] })!;
    expect(incomplete.follow_up_questions).toContain(guidance.follow_up_questions[0]);
    // A second open question is asked beside it, not hidden by it.
    for (const [other, question] of [
      ["Could not find a purchase article / account suggestion", "What is the actual economic substance"],
      ["Supplier could not be resolved", "What is the supplier's official name"],
    ] as const) {
      const both = buildReceiptReviewGuidance({ classification: "purchase_invoice", notes: [note!, other], extracted: { supplier_name: "Näidis OÜ" } })!;
      expect(both.follow_up_questions).toEqual(expect.arrayContaining([expect.stringContaining(question), guidance.follow_up_questions[0]]));
      expect(both.recommendation).toContain("Held (input_vat_deduction_unclear):");
      expect(both.compliance_basis).toEqual(expect.arrayContaining(guidance.compliance_basis));
    }
  });

  it("asks for source-document fields before auto-booking an incomplete receipt", () => {
    const guidance = buildReceiptReviewGuidance({
      classification: "purchase_invoice",
      notes: ["Missing supplier name, confident invoice number, invoice date, or gross total required for auto-booking."],
      llmFallback: {
        raw_text_available: true,
        recommended: true,
        confidence: "low",
        confidence_signals: ["missing_required_fields"],
        reason: "Deterministic extraction left required invoice fields unresolved.",
        missing_required_fields: ["supplier_name", "invoice_number", "invoice_date", "total_gross"],
        missing_optional_fields: [],
        guidance: "Use raw text.",
      },
      extracted: {
        description: "Office supplies",
      },
    });

    expect(guidance).toBeDefined();
    expect(guidance!.recommendation).toContain("supplier name");
    expect(guidance!.compliance_basis).toEqual(expect.arrayContaining([
      expect.stringContaining("RPS § 6–7"),
      expect.stringContaining("KMS § 31"),
    ]));
    expect(guidance!.follow_up_questions).toEqual(expect.arrayContaining([
      expect.stringContaining("supplier"),
      expect.stringContaining("invoice number"),
    ]));
  });

  it("gives owner-transfer review guidance instead of purchase-invoice advice", () => {
    const guidance = buildClassificationReviewGuidance({
      category: "owner_transfers",
      displayCounterparty: "Seppo Sepp",
    });

    expect(guidance).toBeDefined();
    expect(guidance!.recommendation).toContain("do not create a purchase invoice");
    expect(guidance!.follow_up_questions).toEqual(expect.arrayContaining([
      expect.stringContaining("loan"),
      expect.stringContaining("expense reimbursement"),
      expect.stringContaining("dividend"),
    ]));
  });

  it("gives history guidance instead of the sales-invoice text for a history-suggested incoming loan (F6)", () => {
    const guidance = buildClassificationReviewGuidance({
      category: "revenue_without_invoice",
      displayCounterparty: "Laenaja OÜ",
      history: { accountId: 2110, dimensionId: 900, streak: 3, historyTotal: 8 },
    });

    expect(guidance).toBeDefined();
    expect(guidance!.recommendation).toContain("confirm_transaction");
    expect(guidance!.recommendation).toContain("related_id: 2110");
    expect(guidance!.recommendation).toContain("related_sub_id: 900");
    expect(guidance!.recommendation).toContain("last 3");
    expect(JSON.stringify(guidance)).not.toMatch(/sale invoice/i);
  });

  it("gives accountless substance guidance when unresolved bank history withheld the account guess", () => {
    const reason = "3 earlier confirmed bank rows of this counterparty in this direction do not establish a stable booking; direct bookings (up to 3 treatments shown): 2× 1010/391, 1× 1360/323. No account is suggested: choose it by the transaction's substance and source document.";
    const guidance = buildClassificationReviewGuidance({
      category: "unknown",
      displayCounterparty: "Mari Maasikas",
      historyReviewReason: reason,
    });

    expect(guidance!.recommendation).toBe(`Recommendation: ${reason} Do not book it until the substance and source document of the transaction are clear.`);
    expect(guidance!.follow_up_questions).toEqual(["What is this transaction's substance, and which source document supports it?"]);
    expect(JSON.stringify(guidance)).not.toMatch(/confirm_transaction|related_id|purchase invoice/i);
  });

  it("does not ask extra questions for CAMT duplicates when the payload already determines the default", () => {
    const guidance = buildCamtDuplicateReviewGuidance({ hasConfirmedMatch: true });

    expect(guidance.follow_up_questions).toEqual([]);
    expect(guidance.recommendation).toContain("already confirmed");
  });
});
