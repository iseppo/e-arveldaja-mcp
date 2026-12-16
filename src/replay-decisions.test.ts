import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import {
  assertDryRunCases,
  diffCounts,
  diffDecisions,
  dryRunProblem,
  normalizeDecisions as normalizeRoute,
} from "../scripts/replay/decisions.js";
import { routeFor, validateRoute } from "../scripts/replay/routes.js";
import { assertCaseIds, assertGitPrivate, assertNoSymlinks, assertWritableOutputs, resolveArgs } from "../scripts/replay/corpus.js";
import { refusedWrites, savedAnswer } from "../scripts/replay/run.js";
import { remapHiddenGranularWorkflowResult } from "./workflow-response.js";
import { renderCamtImportPayload, type CamtImportRenderData } from "./camt/presenter.js";
import type { CamtImportProjection, CamtSkippedRow } from "./camt/types.js";
import { renderExactMatchPayload } from "./banking/reconciliation/presenter.js";
import type { ExactMatchProjection } from "./banking/reconciliation/types.js";
import { distributionManualResult } from "./lightyear/distribution-projection.js";
import type { LightyearDistribution } from "./lightyear/distribution-extraction.js";
import { desandboxAllStrings } from "./external-text-renderer.js";
import { parseMcpResponse, toMcpJson } from "./mcp-json.js";

// Replay decision normalisation (scripts/replay) against the real presenters'
// output: SYNTHETIC data only. Each changed decision must produce a diff.

/** The route a case with this tool and mode requests (CAMT cases ask for detail "full"). */
const routeOf = (tool: string, mode: string | undefined) => {
  const route = routeFor(tool, { ...(mode !== undefined ? { mode } : {}), detail: "full" });
  if (!route) throw new Error(`no route for ${tool} ${mode ?? ""}`);
  return route;
};
/** Route-schema problems of a payload (empty = accepted). */
const payloadProblems = (tool: string, mode: string | undefined, payload: unknown): string[] => {
  const valid = validateRoute(routeOf(tool, mode), payload);
  return valid.ok ? [] : valid.problems;
};
const normalizeDecisions = (tool: string, mode: string | undefined, isError: boolean, payload: unknown) => normalizeRoute(routeOf(tool, mode), isError, payload);

/** The payload as the replay session sees it: JSON text, parsed and desandboxed. */
const wire = (payload: unknown): unknown => desandboxAllStrings(parseMcpResponse(toMcpJson(payload)));

/** process_camt053 mode dry_run around the delegated import_camt053 payload (src/tools/camt-import.ts). */
const camtWrapper = (result: unknown) => ({
  recommended_entry_point: "process_camt053", mode: "dry_run", delegated_tool: "import_camt053", delegated_args: { execute: false, detail: "full" },
  result: remapHiddenGranularWorkflowResult(result as Record<string, unknown>),
});
/** reconcile_bank_transactions around its delegate's payload (src/tools/bank-reconciliation.ts). */
const reconWrapper = (mode: "dry_run_auto_confirm" | "inter_account_dry_run", result: unknown) => ({
  recommended_entry_point: "reconcile_bank_transactions", mode,
  delegated_tool: mode === "dry_run_auto_confirm" ? "auto_confirm_exact_matches" : "reconcile_inter_account_transfers",
  delegated_args: { execute: false }, result,
});

function camtData(skipped: CamtSkippedRow[]): CamtImportRenderData {
  const parsed = {
    statement_metadata: { statement_id: "stmt-1", iban: "EE637700771011212909", currency: "EUR", bank_name: "Test Bank", period: { from: "2026-01-01", to: "2026-01-31" } },
    entries: [],
    summary: { entry_count: skipped.length, credit_count: 0, credit_total: 0, debit_count: skipped.length, debit_total: 0, duplicate_count: 0 },
  };
  const projection: CamtImportProjection = {
    parsed,
    statementMetadata: parsed.statement_metadata,
    descriptors: [],
    skipped,
    crossSourceMode: false,
    repeatedBankReferences: new Set<string>(),
    totalStatementEntries: skipped.length,
    eligibleEntries: skipped.length,
    filteredOut: 0,
  };
  // No descriptors, so no plan (src/camt/operations.ts issues one only with rows to create).
  return { projection, results: [], possibleDuplicates: [], createdCount: 0, errorCount: 0, workflowArgs: {}, planHandle: undefined };
}

const duplicateOf = (id: number): CamtSkippedRow => ({
  date: "2026-01-02", amount: 12, bank_reference: "AB", duplicate_transaction_ids: [id], reason: "Existing transaction matched by bank reference",
});

/** The full CAMT envelope as the replay session sees it, shape-checked, and its decisions. */
function camtFull(data: CamtImportRenderData) {
  const payload = wire(camtWrapper(renderCamtImportPayload({ ...data, mode: "DRY_RUN" })));
  return normalizeDecisions("process_camt053", "dry_run", false, payload);
}

const camtFullOf = (skipped: CamtSkippedRow[]) => camtFull(camtData(skipped));

function exactProjection(extra: Partial<ExactMatchProjection>): ExactMatchProjection {
  return { totalUnconfirmed: 1, confirms: [], skipped: [], thirdPartyPayerReviews: [], blockedDuplicateSuspects: [], ...extra };
}

describe("exact-match and Lightyear decisions classify by status (M3)", () => {
  const exact = (projection: ExactMatchProjection) => {
    const payload = wire(reconWrapper("dry_run_auto_confirm", renderExactMatchPayload({ mode: "DRY_RUN", projection, planHandle: "P" })));
    return normalizeDecisions("reconcile_bank_transactions", "dry_run_auto_confirm", false, payload);
  };

  it("a blocked_duplicate_suspect row is a hold with its journals, not a create", () => {
    const decisions = exact(exactProjection({
      blockedDuplicateSuspects: [{ transaction_id: 1, reason: "Possible duplicate posting", conflicting_journal_ids: [30], suspects: [] }],
    }));
    expect(decisions.counts).toEqual({ create: 0, skip: 0, hold: 1 });
    expect(decisions.creates).toEqual([]);
    expect(decisions.holds).toEqual([{ row: "1", code: "blocked_duplicate_suspect", detail: "conflicting_journal_ids=[30]" }]);
  });

  it("a third-party payer review counts once and keeps its reason and client ids", () => {
    const review = (reason: "third_party_payer" | "invoice_client_missing") => ({
      transaction_id: 9, date: "2026-09-10", amount: 100, currency: "EUR", invoice_type: "sale_invoice" as const, invoice_id: 77, invoice_number: "A-1",
      transaction_clients_id: 9, invoice_clients_id: 8, confidence: 95, reason, next_action: "Review the payer",
    });
    const payer = exact(exactProjection({ thirdPartyPayerReviews: [review("third_party_payer")] }));
    const missing = exact(exactProjection({ thirdPartyPayerReviews: [review("invoice_client_missing")] }));
    expect(payer.counts.hold).toBe(1);
    expect(payer.holds).toHaveLength(1);
    expect(payer.holds[0]).toMatchObject({ row: "9", code: "third_party_payer_review:third_party_payer" });
    expect(payer.holds[0]!.detail).toContain("transaction_clients_id=9 invoice_clients_id=8");
    expect(diffDecisions(payer, missing).length).toBe(2);
  });

  it("a Lightyear distribution review counts once and keeps review_reason.code", () => {
    const payload = (code: string) => wire({
      mode: "DRY_RUN", total_distributions: 1, bookable_distributions: 0, review_required: 1, new_entries: 0, duplicates_skipped: 0,
      results: [distributionManualResult({
        row_index: 0, reference: "R1", ticker: "ABC", date: "2026-03-01", currency: "USD", gross_amount: 1, tax_amount: 0, fee: 0, net_amount: 1,
        gross_eur: null, tax_eur: null, fee_eur: null, net_eur: null, fx_provenance: null, fx_review_reason: { code, message: "review" },
      } as unknown as LightyearDistribution)],
    });
    expect(payloadProblems("book_lightyear_distributions", undefined, payload("invalid_date"))).toEqual([]);
    const invalid = normalizeDecisions("book_lightyear_distributions", undefined, false, payload("invalid_date"));
    const legacy = normalizeDecisions("book_lightyear_distributions", undefined, false, payload("legacy_check_incomplete"));
    expect(invalid.counts).toEqual({ create: 0, skip: 0, hold: 1 });
    expect(invalid.holds).toEqual([expect.objectContaining({ row: "R1 ABC  2026-03-01", code: "manual_review:invalid_date" })]);
    expect(diffDecisions(invalid, legacy)).toEqual(expect.arrayContaining([expect.stringMatching(/^- hold .*manual_review:invalid_date/)]));
  });
});

describe("dry-run cases, shape refinements and counts (the field and route checks are generated: src/replay-mutation.test.ts)", () => {
  it("refuses a process_camt053 case without mode, and any execute", () => {
    expect(dryRunProblem("process_camt053", {})).toMatch(/dry_run/);
    expect(dryRunProblem("process_camt053", { mode: "execute" })).toMatch(/dry_run/);
    expect(dryRunProblem("process_camt053", { mode: "dry_run", detail: "full" })).toBeNull();
    expect(dryRunProblem("reconcile_bank_transactions", {})).toMatch(/must be/);
    expect(dryRunProblem("reconcile_bank_transactions", { mode: "execute_auto_confirm" })).toMatch(/must be/);
    expect(dryRunProblem("import_wise_transactions", { execute: true })).toMatch(/execute/);
    expect(dryRunProblem("book_lightyear_trades", { dry_run: false })).toMatch(/dry_run/);
    expect(() => assertDryRunCases([{ id: "a", tool: "import_camt053", args: { execute: true } }])).toThrow(/not explicit dry runs/);
  });


  it("an error answer is never equal to recorded counts", () => {
    const error = normalizeDecisions("process_camt053", "dry_run", true, { error_code: "file_input_unavailable" });
    const zeros = { counts: { create: 0, skip: 0, hold: 0 }, creates: [], skips: [], holds: [] };
    expect(diffCounts(zeros, error)).toEqual(["error: none → file_input_unavailable"]);
    expect(diffDecisions(zeros, error)).toEqual(["error: none → file_input_unavailable"]);
  });

  it("a CAMT allocation_unverified review counts as a hold, so recorded zero holds differ", () => {
    const unverified = camtFullOf([{ ...duplicateOf(7), allocation_unverified: true }]);
    expect(unverified.counts).toEqual({ create: 0, skip: 1, hold: 1 });
    expect(unverified.holds).toEqual([expect.objectContaining({ code: "camt_allocation_unverified" })]);
    expect(diffCounts({ counts: { create: 0, skip: 1, hold: 0 }, creates: [], skips: [], holds: [] }, unverified)).toEqual(["count hold: 0 → 1"]);
  });

  it("a review list that disagrees with its summary category fails the shape check", () => {
    const payload = wire(camtWrapper(renderCamtImportPayload({ ...camtData([duplicateOf(7)]), mode: "DRY_RUN" }))) as {
      result: { summary: Record<string, number>; execution: { summary: Record<string, number> } };
    };
    // The producer's execution.summary is the same object as summary: change both copies.
    payload.result.summary.journal_review_count = payload.result.execution.summary.journal_review_count = 1;
    expect(payloadProblems("process_camt053", "dry_run", payload)).toEqual([expect.stringMatching(/summary\.journal_review_count 1 ≠ 0 listed/)]);
  });

  it("held_new_row_count must equal the nonquiet held rows of execution.skipped", async () => {
    const held: CamtSkippedRow = { ...duplicateOf(7), duplicate_transaction_ids: [], skip_code: "camt_booking_date_mismatch", reason: "Booking date differs" };
    const payload = wire(camtWrapper(renderCamtImportPayload({ ...camtData([held]), mode: "DRY_RUN" }))) as {
      result: { summary: Record<string, unknown>; execution: { summary: Record<string, unknown> } };
    };
    expect(payload.result.summary.held_new_row_count).toBe(1);
    expect(payloadProblems("process_camt053", "dry_run", payload)).toEqual([]);
    payload.result.summary.held_new_row_count = payload.result.execution.summary.held_new_row_count = 0;
    expect(payloadProblems("process_camt053", "dry_run", payload)).toEqual([expect.stringMatching(/summary\.held_new_row_count 0 ≠ 1 nonquiet held rows/)]);
    // The same file as recorded evidence fails the run.
    const dir = mkdtempSync(join(tmpdir(), "replay-held-"));
    try {
      const file = join(dir, "recorded.json");
      writeFileSync(file, JSON.stringify({ isError: false, result: payload }));
      const saved = await savedAnswer({ id: "camt", tool: "process_camt053", args: { mode: "dry_run", detail: "full" } }, file);
      expect(saved).toEqual(expect.stringMatching(/^shape: process_camt053\/dry_run: result\.summary\.held_new_row_count: summary\.held_new_row_count 0 ≠ 1/));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    // A quiet cross-source skip is not counted, and absent at zero.
    const quiet: CamtSkippedRow = { ...duplicateOf(7), duplicate_transaction_ids: [], skip_code: "cross_source_ambiguous", quiet_cross_source: true, reason: "Quiet" };
    const quietPayload = wire(camtWrapper(renderCamtImportPayload({ ...camtData([quiet]), mode: "DRY_RUN" }))) as {
      result: { summary: Record<string, unknown>; execution: { summary: Record<string, unknown> } };
    };
    expect(payloadProblems("process_camt053", "dry_run", quietPayload)).toEqual([]);
    quietPayload.result.summary.held_new_row_count = quietPayload.result.execution.summary.held_new_row_count = 1;
    expect(payloadProblems("process_camt053", "dry_run", quietPayload)).toEqual([expect.stringMatching(/summary\.held_new_row_count 1 ≠ 0/)]);
  });

  it("a refused non-GET is an attempted write unless it is the EMTA identity lookup", () => {
    expect(refusedWrites(["POST https://apps.emta.ee/saqu/public/kmkrnr/query"])).toEqual([]);
    expect(refusedWrites(["PATCH https://rmp-api.rik.ee/v1/transactions/1", "POST https://example.test/x", "garbage"])).toHaveLength(3);
  });
});

describe("corpus output paths (M1)", () => {
  const scratch = mkdtempSync(join(tmpdir(), "replay-paths-"));
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));
  const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");

  it("rejects case ids with path components, '..' or a case-insensitive duplicate", () => {
    expect(() => assertCaseIds([{ id: "../x" }])).toThrow(/Bad case id/);
    expect(() => assertCaseIds([{ id: "a/b" }])).toThrow(/Bad case id/);
    expect(() => assertCaseIds([{ id: "a..b" }])).toThrow(/Bad case id/);
    expect(() => assertCaseIds([{ id: "camt-1" }, { id: "CAMT-1" }])).toThrow(/Duplicate/);
    expect(() => assertCaseIds([{ id: "a" }, { id: "a.replay" }])).not.toThrow();
    expect(() => resolveArgs({ file_path: "input:../secret.xml" }, join(scratch, "inputs"))).toThrow(/Bad input name/);
    expect(resolveArgs({ file_path: "input:Väljavõte.xml" }, "/x/inputs")).toEqual({ file_path: "/x/inputs/Väljavõte.xml" });
  });

  it("rejects a corpus inside the git working tree unless git ignores it", () => {
    expect(() => assertGitPrivate(join(repo, "testdata", "replay", "acme", "2026-12-15"))).toThrow(/not git-ignored/);
    expect(() => assertGitPrivate(join(repo, "node_modules", "replay-probe"))).not.toThrow();
    expect(() => assertGitPrivate(join(scratch, "corpus"))).not.toThrow();
  });

  it("rejects an existing tracked file (git runs from its directory, not the file)", () => {
    expect(() => assertGitPrivate(join(repo, "package.json"))).toThrow(/not git-ignored/);
  });

  it("refuses when git cannot be run: privacy unknown is a refusal", () => {
    const path = process.env.PATH;
    process.env.PATH = join(scratch, "no-git-here");
    try {
      expect(() => assertGitPrivate(join(repo, "testdata", "replay", "acme"))).toThrow(/git could not be run/);
      expect(() => assertGitPrivate(join(scratch, "corpus"))).toThrow(/git could not be run/);
    } finally {
      process.env.PATH = path;
    }
  });

  it("checks each output in a corpus root that contains a company checkout", () => {
    const root = join(scratch, "checkout-corpus");
    const company = join(root, "acme");
    mkdirSync(join(company, "2026-12-15"), { recursive: true });
    expect(spawnSync("git", ["init", "-q", company]).status).toBe(0);
    writeFileSync(join(company, "2026-12-15", "snapshot.json"), "{}");
    writeFileSync(join(company, ".gitignore"), "/2026-12-15/expected/\n");
    // Existing visible file, new visible file: refused. An ignored path inside the checkout: accepted.
    expect(() => assertWritableOutputs(root, [join(company, "2026-12-15", "snapshot.json")])).toThrow(/not git-ignored/);
    expect(() => assertWritableOutputs(root, [join(company, "2026-12-15", "meta.json")])).toThrow(/not git-ignored/);
    expect(() => assertWritableOutputs(root, [join(company, "2026-12-15", "expected", "a.json")])).not.toThrow();
  });

  it("rejects symlinked destinations and colliding outputs", () => {
    const root = join(scratch, "corpus");
    const entry = join(root, "acme", "2026-12-15");
    mkdirSync(entry, { recursive: true });
    mkdirSync(join(scratch, "elsewhere"));
    symlinkSync(join(scratch, "elsewhere"), join(entry, "replay-out"));
    expect(() => assertNoSymlinks(root, join(entry, "replay-out", "a.json"))).toThrow(/symlink/);
    expect(() => assertWritableOutputs(root, [join(entry, "expected", "a.json")])).not.toThrow();
    expect(() => assertWritableOutputs(root, [join(entry, "expected", "a.json"), join(entry, "expected", "A.json")])).toThrow(/share the name/);
    expect(() => assertWritableOutputs(root, [join(root, "..", "outside.json")])).toThrow(/outside the corpus root/);
  });
});
