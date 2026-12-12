import { describe, expect, it } from "vitest";
import { PROOF_QUESTIONS } from "./document-reading-check.js";
import { PROOF_MAX_BYTES } from "./document-reading-schemas.js";
import { buildWorkflowPromptSourceText as render } from "./workflow-prompt-source.js";

describe("workflow evidence limits", () => {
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
