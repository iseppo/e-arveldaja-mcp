import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import {
  assertDryRunCases,
  diffDecisions,
  dryRunProblem,
  normalizeDecisions,
  payloadProblems,
} from "../scripts/replay/decisions.js";
import { assertCaseIds, assertGitPrivate, assertNoSymlinks, assertWritableOutputs, resolveArgs } from "../scripts/replay/corpus.js";
import { renderCamtImportPayload, renderCamtImportSlim, type CamtImportRenderData } from "./camt/presenter.js";
import type { CamtImportProjection, CamtSkippedRow } from "./camt/types.js";
import { summarizeWiseSkippedEntries } from "./wise/preflight.js";
import { buildInterAccountPayload, renderExactMatchPayload } from "./banking/reconciliation/presenter.js";
import type { ExactMatchProjection, InterAccountMatchResult, SkippedAlreadyHandledRow } from "./banking/reconciliation/types.js";
import { distributionManualResult } from "./lightyear/distribution-projection.js";
import type { LightyearDistribution } from "./lightyear/distribution-extraction.js";
import { desandboxAllStrings } from "./external-text-renderer.js";
import { parseMcpResponse, toMcpJson } from "./mcp-json.js";

// Replay decision normalisation (scripts/replay) against the real presenters'
// output: SYNTHETIC data only. Each changed decision must produce a diff.

/** The payload as the replay session sees it: JSON text, parsed and desandboxed. */
const wire = (payload: unknown): unknown => desandboxAllStrings(parseMcpResponse(toMcpJson(payload)));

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
  return { projection, results: [], possibleDuplicates: [], createdCount: 0, errorCount: 0, workflowArgs: {}, planHandle: "PLAN" };
}

const duplicateOf = (id: number): CamtSkippedRow => ({
  date: "2026-01-02", amount: 12, bank_reference: "AB", duplicate_transaction_ids: [id], reason: "Existing transaction matched by bank reference",
});

function camtBoth(skipped: CamtSkippedRow[]) {
  const data = camtData(skipped);
  return {
    full: normalizeDecisions("process_camt053", "dry_run", false, wire({ delegated_tool: "import_camt053", result: renderCamtImportPayload({ ...data, mode: "DRY_RUN" }) })),
    slim: normalizeDecisions("process_camt053", "dry_run", false, wire({ delegated_tool: "import_camt053", result: renderCamtImportSlim({ ...data, mode: "DRY_RUN" }) })),
  };
}

describe("CAMT decisions keep the duplicate and journal ids (M2)", () => {
  it("a skip matched to transaction 7 instead of 8 is a row difference, in the full and the slim envelope", () => {
    const seven = camtBoth([duplicateOf(7)]);
    const eight = camtBoth([duplicateOf(8)]);
    for (const envelope of ["full", "slim"] as const) {
      expect(seven[envelope].counts).toEqual({ create: 0, skip: 1, hold: 0 });
      expect(seven[envelope].skips).toHaveLength(1);
      expect(seven[envelope].skips[0]).toContain("2026-01-02 12 AB :: duplicate dup=[7]");
      expect(diffDecisions(seven[envelope], eight[envelope])).toEqual(expect.arrayContaining([expect.stringMatching(/^- skip .*dup=\[7\]/), expect.stringMatching(/^\+ skip .*dup=\[8\]/)]));
    }
  });

  it("a journal review against journal 70 instead of 71 differs in the skip and the hold", () => {
    const review = (journal: number): CamtSkippedRow => ({
      date: "2026-01-02", amount: 12, bank_reference: "AB", duplicate_transaction_ids: [], reason: "Existing journal may book this",
      review_code: "camt_journal_posting_review", review_note: "Check the journal", journal_ids: [journal],
    });
    const before = camtBoth([review(70)]);
    const after = camtBoth([review(71)]);
    for (const envelope of ["full", "slim"] as const) {
      expect(before[envelope].holds).toEqual([{ row: "2026-01-02 12 AB", code: "camt_journal_review:camt_journal_posting_review", detail: "journals=[70]" }]);
      const diff = diffDecisions(before[envelope], after[envelope]);
      expect(diff).toContain("- hold 2026-01-02 12 AB [camt_journal_review:camt_journal_posting_review] journals=[70]");
      expect(diff.some(line => line.startsWith("+ skip") && line.includes("journals=[71]"))).toBe(true);
    }
  });
});

describe("Wise decisions keep grouped skip records (M2)", () => {
  function wisePayload(recordId: number) {
    const skipped_details = summarizeWiseSkippedEntries([
      { wise_id: "TRANSFER-2", reason: `Already imported as transaction ${recordId}`, kind: "already_imported", record_id: recordId },
    ]);
    const summary = { created: 0, skipped: 1, needs_review: 0, error_count: 0 };
    // Dry run: already-imported rows are only in skipped_details (src/wise/presenter.ts).
    return wire({ mode: "DRY_RUN", summary, skipped_details, results: [], execution: { mode: "DRY_RUN", summary, results: [], skipped: [], errors: [], needs_review: [], commands: [] } });
  }

  it("TRANSFER-2 matched to transaction 7 instead of 8 is a row difference", () => {
    const seven = normalizeDecisions("import_wise_transactions", undefined, false, wisePayload(7));
    const eight = normalizeDecisions("import_wise_transactions", undefined, false, wisePayload(8));
    expect(payloadProblems("import_wise_transactions", wisePayload(7))).toEqual([]);
    expect(seven.skips).toEqual(["TRANSFER-2 :: Already imported as transaction (see records) → 7"]);
    expect(diffDecisions(seven, eight)).toEqual([
      "- skip TRANSFER-2 :: Already imported as transaction (see records) → 7",
      "+ skip TRANSFER-2 :: Already imported as transaction (see records) → 8",
    ]);
  });
});

function interAccount(extra: Partial<InterAccountMatchResult>): InterAccountMatchResult {
  return {
    totalUnconfirmed: 2,
    invoiceInfo: { invoice_company_name: "Näidis OÜ" },
    dimensionToIban: new Map([[7, "EE001"], [8, "EE002"]]),
    dimensionToTitle: new Map([[7, "LHV"], [8, "Wise"]]),
    dimensionToAccountsId: new Map([[7, 1020], [8, 1020]]),
    matchedPairs: [], matchedOneSided: [], ambiguousPairs: [], skippedAlreadyHandled: [], ambiguousRefless: [], crossCurrencyPairs: [], errors: [],
    confirmActions: [], companyClientsId: null, normalizedArgs: {}, fingerprint: "fp",
    ...extra,
  } as InterAccountMatchResult;
}

describe("reconciliation decisions keep proposals, planned deletions and legs (M2)", () => {
  const mirror = (planned: boolean): SkippedAlreadyHandledRow => ({
    transaction_id: 7, amount: 100, date: "2026-10-20", source_account: "LHV", source_dimension_id: 7,
    target_account: "Wise", target_dimension_id: 8, existing_journal_id: 9, reason: "Already journalized",
    mirror_proposal: { counterpart_transaction_id: 5, journal_id: 9, evidence: ["journal_is_counterpart_transaction"] },
    ...(planned ? {} : { next_action: { tool: "reconcile_bank_transactions", args: { mode: "inter_account_dry_run", delete_proposed_mirrors: true }, approval_required: false } }),
  });
  const run = (match: InterAccountMatchResult) => {
    const payload = wire(buildInterAccountPayload({ mode: "DRY_RUN", match, planHandle: "P" }));
    expect(payloadProblems("reconcile_bank_transactions", payload)).toEqual([]);
    return normalizeDecisions("reconcile_bank_transactions", "inter_account_dry_run", false, payload);
  };

  it("PROJECT 7 against journal 9 going from a skip to a planned mirror deletion is a difference", () => {
    const skip = run(interAccount({ skippedAlreadyHandled: [mirror(false)] }));
    const planned = run(interAccount({
      skippedAlreadyHandled: [mirror(true)],
      mirrorDeleteActions: [{ transactionId: 7, journalId: 9, counterpartTransactionId: 5, targetDimensionId: 8, material: {} as never }],
    }));
    expect(skip.counts).toEqual({ create: 0, skip: 1, hold: 0 });
    expect(skip.skips[0]).toContain("mirror_proposal counterpart=5 journal=9");
    expect(planned.counts).toEqual({ create: 1, skip: 1, hold: 0 });
    expect(planned.creates).toEqual([expect.stringMatching(/^delete_mirror transaction_id=7 .*existing_journal_id=9 counterpart=5 journal=9$/)]);
    expect(diffDecisions(skip, planned).length).toBeGreaterThan(0);
  });

  it("which leg of a pair is kept is part of the decision", () => {
    const pair = {
      outgoing_transaction_id: 1, incoming_transaction_id: 2, amount: 50, date_out: "2026-10-01", date_in: "2026-10-01",
      from_account: "LHV", to_account: "Wise", from_dimension_id: 7, to_dimension_id: 8, confidence: 100, match_reasons: [], status: "would_confirm",
    };
    const outgoingKept = run(interAccount({ matchedPairs: [{ ...pair, incoming_action: "would_delete_duplicate" }] }));
    const incomingKept = run(interAccount({ matchedPairs: [{ ...pair, kept_side: "incoming", incoming_action: "would_confirm", outgoing_action: "would_delete_duplicate" }] }));
    expect(diffDecisions(outgoingKept, incomingKept).length).toBe(2);
  });
});

function exactProjection(extra: Partial<ExactMatchProjection>): ExactMatchProjection {
  return { totalUnconfirmed: 1, confirms: [], skipped: [], thirdPartyPayerReviews: [], blockedDuplicateSuspects: [], ...extra };
}

describe("exact-match and Lightyear decisions classify by status (M3)", () => {
  const exact = (projection: ExactMatchProjection) => {
    const payload = wire(renderExactMatchPayload({ mode: "DRY_RUN", projection, planHandle: "P" }));
    expect(payloadProblems("reconcile_bank_transactions", payload)).toEqual([]);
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
        fx_review_reason: { code, message: "review" },
      } as unknown as LightyearDistribution)],
    });
    expect(payloadProblems("book_lightyear_distributions", payload("invalid_date"))).toEqual([]);
    const invalid = normalizeDecisions("book_lightyear_distributions", undefined, false, payload("invalid_date"));
    const legacy = normalizeDecisions("book_lightyear_distributions", undefined, false, payload("legacy_check_incomplete"));
    expect(invalid.counts).toEqual({ create: 0, skip: 0, hold: 1 });
    expect(invalid.holds).toEqual([expect.objectContaining({ row: "R1 ABC  2026-03-01", code: "manual_review:invalid_date" })]);
    expect(diffDecisions(invalid, legacy)).toEqual(expect.arrayContaining([expect.stringMatching(/^- hold .*manual_review:invalid_date/)]));
  });
});

describe("cases must be explicit dry runs and payloads must have the dry-run shape (M4)", () => {
  it("refuses a process_camt053 case without mode, and any execute", () => {
    expect(dryRunProblem("process_camt053", {})).toMatch(/dry_run/);
    expect(dryRunProblem("process_camt053", { mode: "execute" })).toMatch(/dry_run/);
    expect(dryRunProblem("process_camt053", { mode: "dry_run" })).toBeNull();
    expect(dryRunProblem("reconcile_bank_transactions", {})).toMatch(/must be/);
    expect(dryRunProblem("reconcile_bank_transactions", { mode: "execute_auto_confirm" })).toMatch(/must be/);
    expect(dryRunProblem("import_wise_transactions", { execute: true })).toMatch(/execute/);
    expect(dryRunProblem("book_lightyear_trades", { dry_run: false })).toMatch(/dry_run/);
    expect(() => assertDryRunCases([{ id: "a", tool: "import_camt053", args: { execute: true } }])).toThrow(/not explicit dry runs/);
  });

  it("an unrelated or executed answer fails the shape check instead of normalising to zeros", () => {
    expect(payloadProblems("process_camt053", { mode: "parse", entries: [] }).length).toBeGreaterThan(0);
    const executed = wire({ delegated_tool: "import_camt053", result: renderCamtImportPayload({ ...camtData([duplicateOf(7)]), mode: "EXECUTED" }) });
    expect(payloadProblems("process_camt053", executed)).toContain("mode is \"EXECUTED\", not DRY_RUN");
    const dry = wire({ delegated_tool: "import_camt053", result: renderCamtImportPayload({ ...camtData([duplicateOf(7)]), mode: "DRY_RUN" }) });
    expect(payloadProblems("process_camt053", dry)).toEqual([]);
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
