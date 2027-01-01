import { describe, expect, it } from "vitest";
import { buildWorkflowPromptSourceText } from "./workflow-prompt-source.js";
import type { ToolProfile } from "./tool-profile.js";

function render(slug: "import-camt" | "import-wise" | "reconcile-bank" | "lightyear-booking", toolProfile: ToolProfile) {
  return buildWorkflowPromptSourceText(slug, {}, undefined, { toolProfile });
}

describe("bank workflow approval and execution checks", () => {
  it.each(["standard", "full", "guided", "guided-sales"] as const)("checks statement coverage and the scope of mirror approval on %s", profile => {
    const bank = render("reconcile-bank", profile);
    const camt = render("import-camt", profile);
    expect(camt).toMatch(/metadata_not_kept.*partial=true or cleaned=false inspect both rows/);
    const wise = buildWorkflowPromptSourceText("import-wise", { source: "csv_file" }, undefined, { toolProfile: profile });
    for (const prompt of [bank, wise]) {
      expect(prompt).toContain("Both inter-account modes reject `transaction_ids`");
      expect(prompt).toMatch(/review every command on every page.*Approval for one mirror never authorises a wider plan/);
    }
    expect(bank).toMatch(/transfer_leg_outside_date_gap.*verified PROJECT rows/);
    if (profile.startsWith("guided")) {
      expect(bank).toMatch(/summary.next_action.args.mode.*inter_account_dry_run.*preview only.*keep_side/);
      expect(bank).toContain("Hand off all inline confirmations and deletions to standard/full");
      expect(camt).toMatch(/summary.warnings.*camt_incomplete_day/);
    } else {
      expect(camt).toMatch(/result.statement_metadata.incomplete_day.*incomplete_from/);
    }
  });

  it.each(["standard", "full", "guided", "guided-sales"] as const)("separates Wise MCP review from CSV import on %s", profile => {
    const review = buildWorkflowPromptSourceText("import-wise", { source: "wise_mcp" }, undefined, { toolProfile: profile });
    const csv = buildWorkflowPromptSourceText("import-wise", { source: "csv_file" }, undefined, { toolProfile: profile });
    expect(review).toContain("# Review Wise activity");
    expect(review).toMatch(/wise_list_profiles.*profileId/);
    expect(review).toMatch(/wise_list_activities.*90 days/);
    expect(review).toMatch(/Europe\/Tallinn.*UTC/);
    expect(review).toMatch(/hasMore.*nextCursor.*notice/);
    expect(review).toMatch(/wise_list_multi_currency_accounts.*visible.*unavailable/);
    expect(review).toMatch(/activityType.*TRANSFER.*resource\.id.*transferId/);
    expect(review).toMatch(/wise_list_transfer_payments.*chargebacks.*payout/);
    expect(review).toMatch(/wise_get_transfer_delivery_estimate.*stale.*cancelled/);
    expect(review).toMatch(/display strings.*Never.*CSV/);
    expect(review).toContain("Stop after the review");
    expect(review).not.toMatch(/import_wise_transactions|process_bank_input|execute: true/);
    expect(csv).toContain("transaction-history.csv");
    expect(csv).toContain("wise_activity_csv_conflict");
    expect(csv.replaceAll("wise_activity_csv_conflict", "")).not.toContain("wise_activity");
    expect(review).not.toContain("wise_activity");
  });

  it.each(["standard", "full", "guided", "guided-sales"] as const)("limits Wise drafts to verified payments on %s", profile => {
    const draft = buildWorkflowPromptSourceText("import-wise", { source: "wise_drafts" }, undefined, { toolProfile: profile });
    expect(draft).toContain("# Draft verified Wise payments");
    expect(draft).not.toMatch(/# Import Wise Transactions|# Review Wise activity|confirm_own_transfer_ids/);
    expect(draft).toMatch(/wise_list_activities.*INCOMING.*OUTGOING/);
    expect(draft).toMatch(/incomingIds.*outgoingIds/);
    expect(draft).toMatch(/independently.*original Wise record/);
    expect(draft).toContain("fee_free_third_party_settled_on_balance");
    expect(draft).toMatch(/wise_activity.*accounts_dimensions_id/);
    expect(draft).toMatch(/zero-based.*index/);
    expect(draft).toMatch(/explicit owner approval.*draft/i);
    expect(draft).toMatch(/plan_handle.*approved_command_digest.*approved_wise_ids.*order/);
    expect(draft).toContain("Never confirm");
    if (profile.startsWith("guided")) {
      expect(draft).toMatch(/process_bank_input.*mode: "prepare".*mode: "execute"/);
      expect(draft).not.toContain("import_wise_transactions");
    } else {
      expect(draft).toMatch(/import_wise_transactions.*execute: false.*execute: true/);
      expect(draft).not.toContain("process_bank_input");
    }
  });

  it.each(["standard", "full", "guided", "guided-sales"] as const)("retires superseded Wise approvals on %s", profile => {
    const wise = render("import-wise", profile);
    expect(wise).toContain("discard the superseded handle and digest");
    expect(wise).not.toContain("previous pair is rejected");
    if (profile.startsWith("guided")) {
      expect(wise).toContain("restore the identical original `file_path`");
      expect(wise).not.toContain("already carries this exact call");
    }
  });

  it.each(["standard", "full", "guided", "guided-sales"] as const)("requires confirmation evidence per rule match on %s", profile => {
    const bank = render("reconcile-bank", profile);
    expect(bank).toContain('per-row `status: "confirmed"`');
    if (profile.startsWith("guided")) {
      expect(bank).toContain("Match each detail `id` to the reviewed transaction ID");
      expect(bank).toContain("`summary.counts.matched` exceeds `summary.samples.length`");
      expect(bank).toContain("absent from both plan commands and exclusions");
      expect(bank).toContain("`blocked_duplicate_suspect_more`, `warnings_truncated`");
    } else {
      expect(bank).toContain("`best_match` and `other_candidate_count` do not identify all tied invoices");
      expect(bank).toContain("leave the transaction unresolved");
    }
  });

  it.each(["standard", "full"] as const)("refreshes and checks every Lightyear batch after approval on %s", profile => {
    const broker = render("lightyear-booking", profile);
    expect(broker).toMatch(/After approval and immediately before each batch.*clear_cache.*get_journal.*approved postings/);
    expect(broker).toContain("Hold the batch if a read fails");
    expect(broker).toMatch(/pending_duplicate_journals.*draft check above/);
    expect(broker).toMatch(/revaluation journal is a draft.*draft check above/);
  });

  it.each(["standard", "full", "guided", "guided-sales"] as const)("checks a named journal before a transfer leg is confirmed on %s", profile => {
    const bank = render("reconcile-bank", profile);
    const rule = bank.split("\n").find(line => line.includes("- `transfer_leg_outside_date_gap`"))!;
    expect(rule).toMatch(/names a journal, first check whether it already books this transfer: if so, never confirm its rows; after approval delete each row whose account it moves/);
    expect(rule).toMatch(/unbooked: .*separate transfers → confirm each; inline, with `block_on_duplicate: true`/);
  });

  it.each(["standard", "full"] as const)("applies a tax note only when its conditions fit the cost on %s", profile => {
    const invoice = buildWorkflowPromptSourceText("book-invoice", {}, undefined, { toolProfile: profile });
    expect(invoice).toMatch(/first establish what this document's cost is for/);
    expect(invoice).toMatch(/`KMS § 30` note, when the cost is confirmed as hosting guests/);
    expect(invoice).not.toContain("an entertainment note means input VAT is non-deductible");
  });

  it.each(["standard", "guided"] as const)("leaves a payment on a partly paid invoice to the web interface on %s", profile => {
    const classify = buildWorkflowPromptSourceText("classify-unmatched", {}, undefined, { toolProfile: profile });
    expect(classify).toMatch(/\*\*Reconcile Bank\*\*, except a residual payment on a partly paid invoice .*web interface/);
  });
});
