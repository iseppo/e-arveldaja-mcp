import { describe, expect, it, vi } from "vitest";
import { describeAvailableDimensions, dimensionLookupHint } from "./account-validation.js";
import { interAccountHeldNote } from "./banking/reconciliation/presenter.js";
import { CONFIRM_ONE_LEG_INLINE, INTER_ACCOUNT_REVIEW_SPECS, ONE_TRANSFER_ONE_LEG } from "./banking/reconciliation/hold-registry.js";
import { ensureAccountDimensionExists } from "./camt/executor.js";
import { buildPossibleDuplicateRecommendationNote } from "./camt/duplicate-identity.js";
import type { PlanExecutionReport } from "./plan-execution.js";
import { noBankDimensionHint } from "./resolution/bank-account-resolution.js";
import { TOOL_CATALOG } from "./tool-catalog.js";
import { isToolVisibleForProfile, NEEDS_STANDARD_PROFILE, runWithToolProfile } from "./tool-profile.js";
import { reconItemOutcome } from "./tools/bank-reconciliation-plan.js";
import type { AccountDimension } from "./types/api.js";
import { buildAccountDistributionFromDimension, resolveWiseFeeAccountDimensionId } from "./wise/preflight.js";
import { interAccountOrphanHint } from "./wise/executor.js";
import { workflowActionFromBlockedDryRunStep } from "./workflow-response.js";

const dimension = (id: number, accounts_id: number, title_est: string, is_deleted = false) =>
  ({ id, accounts_id, title_est, is_deleted }) as AccountDimension;

const thrown = (run: () => unknown): string => {
  try { run(); } catch (error) { return (error as Error).message; }
  throw new Error("expected a refusal");
};
const cause = async (run: () => Promise<unknown>): Promise<string> => run().then(
  () => { throw new Error("expected a refusal"); }, (error: Error) => error.message);

describe("bank hints on the guided profile", () => {
  const hidden = TOOL_CATALOG.map(entry => entry.name).filter(name => !isToolVisibleForProfile(name, "guided"));
  const camt = (dimensions: AccountDimension[], banks: number[] = []) => () => cause(() => ensureAccountDimensionExists(
    { readonly: { getAccountDimensions: vi.fn().mockResolvedValue(dimensions),
      getBankAccounts: vi.fn().mockResolvedValue(banks.map(accounts_dimensions_id => ({ accounts_dimensions_id }))) } } as never, 99));
  const TEXTS: Array<[string, () => string | Promise<string>]> = [
    ["no bank dimension", noBankDimensionHint],
    ["no dimension to list", dimensionLookupHint],
    ["unknown CAMT dimension", camt([dimension(42, 1020, "LHV")])],
    ["unknown CAMT dimension, none active", camt([])],
    ["no Wise fee dimension", () => thrown(() => resolveWiseFeeAccountDimensionId([], undefined, undefined))],
    ["unknown Wise fee dimension", () => thrown(() => buildAccountDistributionFromDimension([], 99, 1))],
  ];

  it.each(TEXTS)("%s: a tool guided lacks is named only with the profile that has it", async (_label, build) => {
    const guided = await runWithToolProfile("guided", build);
    const named = hidden.filter(name => new RegExp(`\\b${name}\\b`).test(guided));
    if (named.length > 0) expect(guided, named.join(", ")).toContain(NEEDS_STANDARD_PROFILE);
    expect(await runWithToolProfile("standard", build)).not.toContain("EARVELDAJA_PROFILE");
  });

  it("lists the active dimensions already read instead of naming a tool", async () => {
    const text = await runWithToolProfile("guided", camt([dimension(42, 1020, "LHV"), dimension(43, 1020, "Wise"), dimension(44, 1020, "Vana", true)]));
    expect(text).toContain("Available dimensions: 42 (LHV), 43 (Wise).");
    expect(text).not.toContain("list_account_dimensions");
    expect(await runWithToolProfile("guided", camt([dimension(1, 5000, "Kulu"), dimension(42, 1020, "LHV")], [42])))
      .toContain("Available dimensions: 42 (LHV).");
    const fee = thrown(() => buildAccountDistributionFromDimension([dimension(9, 8610, "Teenustasud"), dimension(42, 1020, "LHV")], 99, 1));
    expect(fee).toContain("Available dimensions: 9 (Teenustasud).");
    expect(thrown(() => resolveWiseFeeAccountDimensionId([dimension(9, 8610, "Teenustasud"), dimension(10, 8610, "Muu")], undefined, undefined)))
      .toContain("9 (Teenustasud), 10 (Muu)");
  });

  it("a Wise transfer left unconfirmed by a check: no second confirm, and the single-row tools only with their profile", () => {
    const held = () => interAccountOrphanHint(8830, true, false);
    expect(held()).toContain("If a journal already books it, delete the row after the owner approves (delete_transaction(8830)).");
    expect(held()).toContain("mode 'inter_account_dry_run'");
    expect(held()).not.toContain("confirm_transaction");
    for (const blocked of [true, false]) {
      expect(runWithToolProfile("guided", () => interAccountOrphanHint(8830, blocked, false))).toContain("(8830) on the standard or full profile");
    }
  });

  it("caps a long list and then says where the rest is", () => {
    const many = Array.from({ length: 23 }, (_, index) => dimension(index + 1, 1360, `Isik ${index + 1}`));
    const text = runWithToolProfile("guided", () => describeAvailableDimensions(many));
    expect(text).toContain("20 (Isik 20), and 3 more.");
    expect(text).not.toContain("21 (Isik 21)");
    expect(text).toContain(NEEDS_STANDARD_PROFILE);
  });
});

describe("a held transfer is confirmed on one leg only", () => {
  it("no hold text asks for the pair or for each leg of one transfer", () => {
    for (const spec of Object.values(INTER_ACCOUNT_REVIEW_SPECS)) {
      const text = JSON.stringify(spec.exit);
      expect(text, spec.code).not.toMatch(/confirm the (right )?pair|confirm each leg/i);
    }
    expect(JSON.stringify(INTER_ACCOUNT_REVIEW_SPECS.ambiguous_pair.exit)).toContain(CONFIRM_ONE_LEG_INLINE);
    expect(JSON.stringify(INTER_ACCOUNT_REVIEW_SPECS.cross_currency_review.exit)).toContain(ONE_TRANSFER_ONE_LEG);
    for (const text of [CONFIRM_ONE_LEG_INLINE, ONE_TRANSFER_ONE_LEG]) expect(text).toContain("block_on_duplicate: true");
    expect(ONE_TRANSFER_ONE_LEG).toContain("Never confirm both legs. Delete the other row only after the owner approves.");
  });
});

describe("a preview that gets no ready-made approval says what to do", () => {
  const why = (tool: string, preview: Record<string, unknown>) =>
    workflowActionFromBlockedDryRunStep({ tool, summary: "Preview.", suggested_args: {}, preview })?.why;

  it("exact match: skipped rows stay out of the plan", () => {
    // The preview counts its skipped rows as errors too.
    expect(why("auto_confirm_exact_matches", { auto_confirmed: 3, skipped: 2, error_count: 2 })).toBe(
      "Preview. 2 skipped rows stay unconfirmed; review them first. The plan covers only the listed rows; approve it or narrow with transaction_ids.");
    expect(why("auto_confirm_exact_matches", { auto_confirmed: 0, skipped: 1, error_count: 1 })).toBe("Preview. 1 skipped row stays unconfirmed; review it first.");
    expect(why("auto_confirm_exact_matches", { auto_confirmed: 1, skipped: 0, error_count: 1 })).toBe("Preview. Blocked by 1 confirmation error.");
  });

  it("CAMT: approval creates the possible duplicates too", () => {
    const text = why("import_camt053", { created_count: 4, possible_duplicate_count: 2, error_count: 0 });
    expect(text).toContain("2 rows may duplicate existing ones; review them first, because approving the plan creates them too.");
    expect(text).toContain("cleanup_camt_possible_duplicate");
    expect(text).not.toContain("Blocked by");
    expect(why("import_camt053", { created_count: 4, possible_duplicate_count: 1, error_count: 1 })).toContain("Blocked by 1 import error. 1 row may duplicate");
  });

  it("own transfers: ambiguous ones stay out of the plan", () => {
    expect(why("reconcile_inter_account_transfers", { matched_pairs: 1, skipped_ambiguous: 1, error_count: 0 })).toBe(
      "Preview. 1 ambiguous transfer stays unconfirmed; check both bank statements first. The plan covers only the listed transfers.");
  });
});

describe("reconcile outcomes", () => {
  const report = (category: "plan_drift" | "mutation_failed", code: string): PlanExecutionReport => ({
    contract: "plan_execution_report_v1", status: category,
    command_partitions: { completed: [], skipped: [], failed: [{ command_id: "confirm:7", category: "confirm", code }], indeterminate: [], not_attempted: [] },
    known_object_ids: [], mutation_may_have_occurred: false, automatic_retry_forbidden: true, fresh_preview_required: true,
    stop_reason: { command_id: "confirm:7", category, code },
  });

  it("a drifted row is not called unconfirmed: it may have changed elsewhere", () => {
    const outcome = reconItemOutcome(report("plan_drift", "transaction_not_project"), 7, ["confirm:7"]);
    expect(outcome).toMatchObject({ status: "failed", code: "transaction_not_project" });
    expect(outcome.reason).toContain("This run did not book it. Re-read it: it may have been confirmed or changed elsewhere, and its client may already be updated.");
    expect(outcome.reason).not.toContain("still unconfirmed");
  });

  it("a failed step keeps its reason", () => {
    expect(reconItemOutcome(report("mutation_failed", "confirm_failed"), 7, ["confirm:7"]).reason).toContain("It is still unconfirmed");
  });

  it("the approval card counts the rows left out of an inter-account plan", () => {
    expect(interAccountHeldNote(2, 1)).toBe(" 2 held for review, 1 cross-currency; not in this plan.");
    expect(interAccountHeldNote(0, 1)).toBe(" 1 cross-currency; not in this plan.");
    expect(interAccountHeldNote(0, 0)).toBe("");
  });
});

it("the CAMT duplicate note promises no bank reference the API cannot store", () => {
  expect(buildPossibleDuplicateRecommendationNote("link_confirmed_transaction_then_delete_new_project_transaction"))
    .toContain("(the bank reference cannot be copied), then, after approval, delete");
});
