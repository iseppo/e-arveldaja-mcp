import { describe, expect, it } from "vitest";
import { buildWorkflowPromptSourceText } from "./workflow-prompt-source.js";
import type { ToolProfile } from "./tool-profile.js";

function render(slug: "import-wise" | "reconcile-bank" | "lightyear-booking", toolProfile: ToolProfile) {
  return buildWorkflowPromptSourceText(slug, {}, undefined, { toolProfile });
}

describe("bank workflow approval and execution checks", () => {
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
});
