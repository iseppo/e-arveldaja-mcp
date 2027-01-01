import { describe, expect, it } from "vitest";
import { buildWorkflowPromptSourceText } from "./workflow-prompt-source.js";

describe.each(["standard", "guided", "guided-sales", "full"] as const)("inbox and close on %s", toolProfile => {
  const render = (slug: Parameters<typeof buildWorkflowPromptSourceText>[0], month = "2026-04") =>
    buildWorkflowPromptSourceText(slug, slug === "month-end" ? { month } : {}, undefined, {
      toolProfile, setupMode: false,
      toolExposure: {
        enableLightyear: true, enableTaxTools: true, enableReferenceAdmin: true,
        enableAnnualReport: true, enableSales: true, enableProducts: true,
        exposeGranularTools: false, exposeSetupTools: false,
      },
    });

  it("checks incomplete scans, review coverage and overlap limits before proceeding", () => {
    const body = render("accounting-inbox");
    for (const field of ["prepared_inbox.scan.truncated", "autopilot.review_page.complete",
      "autopilot.review_page.total", "prepared_inbox.camt_overlap.budget_exceeded"]) {
      expect(body).toContain(field);
    }
    expect(body).toContain("Keep affected bookings on hold");
    expect(body).toMatch(/workflow_action_v1. without a handle.*workflow\.recommended_next_action/);
  });

  it("preserves resolver input and checks weak OCR even for a ready plan", () => {
    const prepare = render("prepare-accounting-review-action");
    for (const prompt of [prepare, render("resolve-accounting-review")]) {
      expect(prompt).toContain("resolver_input");
      expect(prompt).toMatch(/review_type.*group.*classification_group.*item/);
      expect(prompt).not.toContain("or a direct review item payload");
    }
    expect(prepare).toMatch(/ready_for_approval.*low_field_ocr_confidence_warning.*original receipt image.*discard the plan.*prepare_action.*booking_preview/);
  });

  it("discloses destructive review effects and uses the standalone tools", () => {
    const body = render("prepare-accounting-review-action");
    expect(body).toMatch(/keep_transaction_id.*delete_transaction_id.*metadata_not_kept.*before approval/);
    expect(body).toMatch(/partial: true.*applied_patch.*inspect both IDs/);
    expect(body).toMatch(/whole rule.*explicitly approves losing.*replace_existing/);
    expect(body).toMatch(/proposed_action.tool.*directly.*Do not use .execute_review_action/);
  });

  it("reopens invoice approval for a newly computed booking and checks e-invoices", () => {
    const body = render("book-invoice");
    expect(body).toMatch(/einvoice_supplier.owner_sentence_et.*before booking or confirming/);
    if (toolProfile.startsWith("guided")) {
      expect(body).toMatch(/booking_computed_at_create.*fresh explicit approval before confirmation/);
      expect(body).toMatch(/reading_create_indeterminate.*Never switch to prepare/);
    }
  });

  it("blocks earlier drafts even if the single month passed and uses the fiscal start", () => {
    const body = render("month-end", "2026-01");
    const checklist = body.split("## Step 1:")[1]!.split("## Step 2:")[0]!;
    expect(checklist).toMatch(/each earlier month back to the last close.*previous calendar year.*drafts_before_last_close.*block the close too/);
    expect(body).toMatch(/earlier_draft_records.*drafts_before_last_close.*open_from.*HAS BLOCKERS.*ready_to_close: true/);
    expect(body).toContain("the verified fiscal-year start");
    expect(body).not.toContain("`date_from`: YYYY-01-01");
    if (toolProfile.startsWith("guided")) {
      expect(checklist).not.toContain("repeat `month_end`");
    } else {
      expect(checklist).not.toContain("repeat `month_end_close_checklist`");
      expect(body).toMatch(/earlier_unconfirmed_in_year\.count.*HAS BLOCKERS.*ready_to_close: true/);
      expect(body).toMatch(/accrual_without_payout.*liability_ambiguous.*Withhold any proposal/);
      expect(body).toMatch(/period_end.*initial preview.*profit_and_loss_before_year_start.*actual cutoff/);
    }
  });

  it("uses the combined month-end findings and withholds incomplete requests", () => {
    const body = render("month-end");
    for (const field of ["close_checklist.first_action", "earlier_draft_records", "document_review",
      "document_source", "document_offset", "request_draft"]) expect(body).toContain(field);
    expect(body).toContain("Purchase-side only means HAS BLOCKERS");
    expect(body).toContain("incomplete_day");
    expect(body).toContain("within the checked coverage");
    expect(body).toContain("Stay with the tool that returned the document page");
    expect(body).toContain("invalid_records");
    expect(body).toContain("Never use a row number as an ID");
    expect(body).toContain("Withhold all document requests until the month ends");
    expect(body).toContain("After edits, restart at the first page");
    expect(body).toContain("No message goes out without separate approval");
    expect(render("accounting-inbox")).toContain("document_review");
  });
});
