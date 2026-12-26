import { describe, expect, it } from "vitest";
import { z } from "zod";
import { PROMPT_REGISTRY } from "./prompt-registry.js";
import { buildWorkflowPromptSourceText } from "./workflow-prompt-source.js";
import { MAXIMUM_VALID_PROMPT_ARGUMENTS } from "../scripts/prompt-surface-files.js";
import type { ToolProfile } from "./tool-profile.js";
import type { ToolExposureConfig } from "./config.js";

const NORMAL_EXPOSURE: ToolExposureConfig = {
  enableLightyear: true, enableTaxTools: true, enableReferenceAdmin: true,
  enableAnnualReport: true, enableSales: true, enableProducts: true,
  exposeGranularTools: false, exposeSetupTools: false,
};
const LEAN_EXPOSURE: ToolExposureConfig = {
  enableLightyear: false, enableTaxTools: false, enableReferenceAdmin: false,
  enableAnnualReport: false, enableSales: false, enableProducts: false,
  exposeGranularTools: false, exposeSetupTools: false,
};
const SURFACES: readonly { name: string; profile: ToolProfile; exposure: ToolExposureConfig }[] = [
  ...(["standard", "full", "guided", "guided-sales"] as const).map(profile => ({ name: profile, profile, exposure: NORMAL_EXPOSURE })),
  { name: "custom-sales-disabled", profile: "custom", exposure: { ...NORMAL_EXPOSURE, enableSales: false } },
  { name: "custom-lean", profile: "custom", exposure: LEAN_EXPOSURE },
];

function render(name: string, profile: ToolProfile, exposure: ToolExposureConfig = NORMAL_EXPOSURE) {
  const entry = PROMPT_REGISTRY.find(item => item.name === name)!;
  const args = z.object(entry.argsSchema ?? {}).parse(MAXIMUM_VALID_PROMPT_ARGUMENTS[name as keyof typeof MAXIMUM_VALID_PROMPT_ARGUMENTS] ?? {});
  return buildWorkflowPromptSourceText(entry.slug, args, entry.variants, { toolProfile: profile, toolExposure: exposure }).split("Canonical workflow source:")[1]!;
}

describe("P01/P03-P08 rendered business instructions", () => {
  for (const { name, profile, exposure } of SURFACES) {
    it(`${name}: selected historical ranges and honest aging`, () => {
      const body = render("company-overview", profile, exposure);
      expect(body).toContain("2025-01-01..2025-12-31");
      expect(body).toContain("2025-10-01..2025-12-31");
      expect(body).toContain("January 1 of that selected reporting date's year");
      expect(body).toContain("current payment status");
      expect(body).toContain("paid after the cutoff may be absent");
    });
    it(`${name}: month-end coverage and blockers remain independent of mutation capability`, () => {
      const body = render("month-end-close", profile, exposure);
      expect(body).toContain("PRESENCE of `unconfirmed_sale_invoices`, even when its count is zero");
      expect(body).toContain("`ready_to_close: false` always means HAS BLOCKERS");
      expect(body).toContain("Coverage:");
      // Only the guided report façade takes `fresh` (cleared on its first call after UI edits).
      if (profile === "guided" || profile === "guided-sales") expect(body).toContain("pass `fresh: true` on the first `run_accounting_report` call");
      else expect(body).not.toContain("`fresh: true`");
      if (profile === "standard" || profile === "full") {
        expect(body).toContain("offer `confirm_sale_invoice`");
        expect(body).not.toContain("`manage_sale_invoice`");
      } else if (profile === "guided-sales") {
        expect(body).toContain('`manage_sale_invoice` (`action: "confirm"`');
        expect(body).not.toContain("`confirm_sale_invoice`");
      } else {
        expect(body).not.toContain("`confirm_sale_invoice`");
        expect(body).not.toContain("`manage_sale_invoice`");
      }
      if (profile === "guided") {
        expect(body).toContain("still show their IDs, dates and amounts");
        expect(body).toContain("a new review on `guided-sales`, `standard` or `full`");
      }
    });
  }
  it("foreign invoices stay at the ECB rate and an exchange gain goes through the Auto plan (Neon #5, #6)", () => {
    for (const profile of ["standard", "guided"] as const) {
      const book = render("book-invoice", profile);
      expect(book, profile).not.toContain("actual EUR settlement total");
      if (profile === "standard") expect(book, profile).toContain("Never the EUR the bank or Wise actually debited");
      const reconcile = render("reconcile-bank", profile);
      expect(reconcile, profile).not.toContain("negative for a gain (it paid less). Confirm with both rows.");
      expect(reconcile, profile).toContain("book it only through the Auto-mode exact-match plan");
    }
  });
  it("guided single-ID reconciliation checks all Auto mutations", () => {
    const body = render("reconcile-bank", "guided");
    // Neon #9: the single-ID task filters suggest and the Auto plan by transaction_ids.
    expect(body).toContain("`transaction_ids: [<transaction_id>]`");
    expect(body).toContain("with the same `transaction_ids`");
    expect(body).not.toContain("cannot be filtered or paged by transaction ID");
    expect(body).toContain("ALL mutation commands on ALL pages");
    expect(body).toContain("do not execute the batch or broaden approval");
  });
  for (const profile of ["standard", "guided"] as const) {
    it(`${profile}: receipt approval covers the complete public effects`, () => {
      const body = render("receipt-batch", profile);
      expect(body).toContain("EVERY `next_cursor` until null");
      expect(body).toContain("Approval of invoice confirmation alone does not authorize bank confirmation");
      expect(body).toContain("client reassignments");
      if (profile === "guided") expect(body).toContain('`detail: "full"`');
    });
  }
  it("separates prompt inputs from later approval choices", () => {
    const schema = (name: string) => z.object(PROMPT_REGISTRY.find(p => p.name === name)!.argsSchema!);
    expect(schema("lightyear-booking").safeParse({ source: "lightyear_mcp" }).success).toBe(true);
    const ref = "A".repeat(43);
    expect(schema("receipt-batch").parse({ file_ref: ref })).toEqual({ file_ref: ref });
  });
  it("distinguishes monthly exports and final USD previews", () => {
    expect(render("accounting-inbox", "standard")).toContain("export through today with the requested overlap");
    const ly = render("lightyear-booking", "standard");
    expect(ly).toContain("final trade preview");
    expect(ly).toContain("TSD lisa 7");
    expect(ly).toContain("USD movements are booked one by one from the USD held at Lightyear");
  });
  it("keeps the approved effects consistent with the guided profile", () => {
    const receipts = render("receipt-batch", "guided");
    expect(receipts).not.toContain("- `mode`: `create`\n");
    expect(receipts).toContain("approved mode");
    const bank = render("reconcile-bank", "guided");
    expect(bank).not.toContain("If approved, confirm the transaction with exactly those distributions.");
    expect(bank).toContain("Show the proposed split");
    expect(render("reconcile-bank", "standard")).toContain("If approved, confirm the transaction with exactly those distributions.");
  });
  it("distinguishes reference candidates from manual decisions", () => {
    expect(render("reconcile-bank", "standard")).toContain("For candidates excluded from that plan");
  });
  it("resolves CSV warnings within each import workflow", () => {
    const wise = render("import-wise", "standard").split("# Import Wise Transactions")[1]!;
    expect(wise).toContain("For `wise_activity_csv_conflict`");
    expect(wise).not.toContain("Only the last three");
    expect(wise).toContain("Tool-only");
    expect(render("import-camt", "standard")).toContain("Tool-only");
  });

  it("names the cross-source holds on the approval card as held, not created (R2-F3)", () => {
    for (const profile of ["standard", "guided"] as const) {
      const body = render("import-camt", profile);
      expect(body).toContain("`cross_source_possible_duplicate` with the transaction it may duplicate");
      expect(body).toContain("The row is held, not created, whatever the closing balance.");
      expect(body).toContain("offer to confirm that existing draft instead");
      expect(body).toContain("`quiet_cross_source: true`");
    }
  });

  it("asks only for missing Lightyear reports and distinguishes calculated from broker costs", () => {
    const body = render("lightyear-booking", "standard");
    for (const phrase of ["listAccounts", "listActivity", "bookedTime", "mcp_activity", "eligible_for_mixed_draft", "confirm a new start with reconciled lots", "statement_exported_on", "No download", "AccountStatement-LY-", "LightyearCapitalGainsStatement-",
      "only for sales at the broker's cost", "AVERAGE_COST", "earlier_gains_method", "Start line.** Its preview compares the books", "weighted_average", "closing_lots", "Do not trim", "superseded"]) {
      expect(body).toContain(phrase);
    }
  });

  it("asks once for the Lightyear booking frequency and explains a switch", () => {
    const body = render("lightyear-booking", "standard");
    for (const phrase of ["save_lightyear_booking_frequency", "ask the owner once", "Earlier entries stay", "A partly booked month is finished with its old frequency",
      "one-time opening-holdings reconciliation", "best started at the start of a financial year", "Never offer to rebook months in a closed or locked period",
      "only if the owner explicitly asks", "Start line: confirmed once by the owner", "The source can change at any time", "mcp_held", "own_entries"]) {
      expect(body).toContain(phrase);
    }
  });

  it("Lightyear WAC is analytical, not FIFO control", () => {
    const body = render("lightyear-booking", "standard");
    expect(body).toContain("WAC EUR 20 but FIFO EUR 30");
    expect(body).toContain("do not use WAC as a ledger control total");
  });
});
