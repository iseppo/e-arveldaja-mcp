import { describe, expect, it } from "vitest";
import { PROOF_QUESTIONS } from "./document-reading-check.js";
import { PROOF_MAX_BYTES } from "./document-reading-schemas.js";
import { buildWorkflowPromptSourceText as render } from "./workflow-prompt-source.js";

describe("workflow evidence limits", () => {
  it("keeps historical balance gaps and refused account rules open", () => {
    const month = render("month-end", { month: "2026-12" }, undefined, { toolProfile: "full" });
    expect(month).toContain('summary.balance_verification="not_performed"');
    expect(month).toContain("positive status_conflicts or positive prepayment_gap_partners");
    expect(month).toContain("Never bypass a refusal by editing the rules file");
    for (const body of [month, render("company-overview", {})]) {
      expect(body).toContain("latest balance_progress.balance_handle as balance_handle");
      expect(body).toContain("restart_required");
    }
    expect(month).not.toContain("Edit the rules file by hand");
    expect(render("company-overview", {})).toContain("prepayment_gap_partners separately");
    expect(render("company-overview", {})).toContain("With control_account_gap=true");
  });

  it("distinguishes review input from returned evidence and separate schedule pages", () => {
    const year = render("year-end-check", { year: "2026" }, undefined, { toolProfile: "full" });
    expect(year).toContain("annual_review.schedules.next_offset");
    expect(year).toContain("annual_review.finding_changes.next_offset");
    expect(year).toContain("Copy only review_id from the item");
    expect(year).toContain("omit differences_only");
    expect(year).toContain("set worksheet.postings.offset to movements.page.next_offset");
    expect(year).toContain("worksheet.report_contents.parts");
    expect(year).toContain("Never say that a note is not needed");
    expect(render("vat-registration-threshold", {})).toContain("For every status, including");
  });

  it("distinguishes partial reporting periods and mixed turnover inputs", () => {
    expect(render("company-overview", {})).toContain("label counts as full-month checks");
    const vat = render("vat-registration-threshold", {});
    expect(vat).toContain("Never combine mixed sources under one flag");
    expect(vat).toContain("report historical turnover as evidence only");
  });

  it("requires company verification before continuing after restart", () => {
    expect(render("setup-credentials", {})).toContain("confirm the intended company in an authenticated read before continuing");
  });

  it("sends oversized proofs to review", () => {
    expect(PROOF_QUESTIONS).toContain(`${PROOF_MAX_BYTES / 1024} KiB`);
    expect(PROOF_QUESTIONS).toMatch(/32 competitors[\s\S]*verdict problem[\s\S]*manual review/);
  });

  it("uses the guided CAMT warning codes", () => {
    const guided = render("import-camt", {}, undefined, { toolProfile: "guided" });
    expect(guided).toContain("camt_description_truncated");
    expect(guided).toContain("camt_counterparty_iban_omitted");
    expect(guided).not.toContain("description_truncated_count");
  });
});
