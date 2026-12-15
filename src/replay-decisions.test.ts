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
import { camtResultRow, renderCamtImportPayload, renderCamtImportSlim, type CamtImportRenderData } from "./camt/presenter.js";
import type { CamtCreateDescriptor, CamtImportProjection, CamtSkippedRow } from "./camt/types.js";
import { projectWiseCommand } from "./wise/command-presentation.js";
import type { WiseImportCommand, WiseRow, WiseTransferReview } from "./wise/types.js";
import { wiseCounterpartHoldReview } from "./wise/counterpart.js";
import { summarizeWiseSkippedEntries } from "./wise/preflight.js";
import { buildInterAccountPayload, renderExactMatchPayload } from "./banking/reconciliation/presenter.js";
import type { ExactMatchProjection, InterAccountMatchResult, SkippedAlreadyHandledRow } from "./banking/reconciliation/types.js";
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
  return { projection, results: [], possibleDuplicates: [], createdCount: 0, errorCount: 0, workflowArgs: {}, planHandle: "PLAN" };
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

describe("CAMT decisions keep the duplicate and journal ids (M2)", () => {
  it("a skip matched to transaction 7 instead of 8 is a row difference", () => {
    const seven = camtFullOf([duplicateOf(7)]);
    const eight = camtFullOf([duplicateOf(8)]);
    expect(seven.counts).toEqual({ create: 0, skip: 1, hold: 0 });
    expect(seven.skips).toHaveLength(1);
    expect(seven.skips[0]).toContain("2026-01-02 12 AB :: duplicate dup=[7]");
    expect(diffDecisions(seven, eight)).toEqual(expect.arrayContaining([expect.stringMatching(/^- skip .*dup=\[7\]/), expect.stringMatching(/^\+ skip .*dup=\[8\]/)]));
  });

  it("the compact envelope, which drops a proven journal match, fails the shape check and its case is refused", () => {
    const matched = { ...duplicateOf(7), journal_ids: [7] };
    const slim = wire(camtWrapper(renderCamtImportSlim({ ...camtData([matched]), mode: "DRY_RUN" })));
    expect(payloadProblems("process_camt053", "dry_run", slim)).toEqual(expect.arrayContaining([
      "process_camt053/dry_run: result.execution.skipped: Invalid input: expected array, received undefined",
    ]));
    expect(routeFor("process_camt053", { mode: "dry_run" })).toBeNull();
    expect(routeFor("import_camt053", { detail: "compact" })).toBeNull();
    expect(dryRunProblem("process_camt053", { mode: "dry_run" })).toMatch(/detail must be "full"/);
    expect(dryRunProblem("import_camt053", { detail: "compact" })).toMatch(/detail must be "full"/);
    // Full detail keeps the journal id: journal 7 → 8 is a difference.
    const before = camtFullOf([matched]);
    const after = camtFullOf([{ ...matched, journal_ids: [8] }]);
    expect(diffDecisions(before, after)).toEqual(expect.arrayContaining([expect.stringMatching(/^- skip .*journals=\[7\]/)]));
  });

  it("a journal review against journal 70 instead of 71 differs in the skip and the hold", () => {
    const review = (journal: number): CamtSkippedRow => ({
      date: "2026-01-02", amount: 12, bank_reference: "AB", duplicate_transaction_ids: [], reason: "Existing journal may book this",
      review_code: "camt_journal_posting_review", review_note: "Check the journal", journal_ids: [journal],
    });
    const before = camtFullOf([review(70)]);
    const after = camtFullOf([review(71)]);
    expect(before.holds).toEqual([{ row: "2026-01-02 12 AB", code: "camt_journal_review:camt_journal_posting_review", detail: "journals=[70]" }]);
    const diff = diffDecisions(before, after);
    expect(diff).toContain("- hold 2026-01-02 12 AB [camt_journal_review:camt_journal_posting_review] journals=[70]");
    expect(diff.some(line => line.startsWith("+ skip") && line.includes("journals=[71]"))).toBe(true);
  });
});

describe("CAMT creates compare what the executor writes (M2, Astra round 2)", () => {
  type Change = { direction?: "CRDT" | "DBIT"; clients_id?: number; stored?: string };
  function create({ direction = "DBIT", clients_id = 1, stored }: Change) {
    const descriptor = {
      entry: { date: "2026-01-02", amount: 12, currency: "EUR", direction, description: "Payment for goods", counterparty_name: "Supplier OÜ", bank_reference: "AB", reference_number: undefined },
      clientResolution: { clients_id, match_type: "exact" },
      storedDescription: stored ?? "Payment for goods",
    } as unknown as CamtCreateDescriptor;
    const data = camtData([]);
    return camtFull({ ...data, results: [camtResultRow(descriptor, "would_create")], createdCount: 1 });
  }

  it("a DBIT payment turned into a CRDT receipt differs", () => {
    const debit = create({ direction: "DBIT" });
    expect(debit.creates).toHaveLength(1);
    expect(debit.creates[0]).toContain("type=C source_direction=DBIT");
    expect(diffDecisions(debit, create({ direction: "CRDT" })).length).toBe(2);
  });

  it("client 1 → 2 and a changed stored description differ", () => {
    const base = create({});
    expect(diffDecisions(base, create({ clients_id: 2 })).length).toBe(2);
    expect(diffDecisions(base, create({ stored: "Payment for goods (changed)" })).length).toBe(2);
  });
});

describe("Wise confirmations compare allocations and the counterparty dimension (M2, Astra round 2)", () => {
  function interAccount(dimension: number) {
    const command = {
      version: 4, action: "inter_account", row_index: 0, row_key: "row:0:inter_account", identity_hash: "h", wise_id: "TRANSFER-1",
      date: "2026-01-02", transaction_type: "C", source_direction: "OUT", booked_amount: 50, booked_currency: "EUR",
      source_amount: 50, source_currency: "EUR", target_amount: 50, target_currency: "EUR", exchange_rate: 1, exchange_rate_orientation: "source_to_target",
      wise_dimension_id: 5, depends_on: [], counterpart_dimension_id: dimension, flow_source_dimension_id: 5, flow_target_dimension_id: dimension,
      posting_account_id: 1020, posting_dimension_id: dimension, ownership_basis: "own_iban", client_update: null,
      confirmation_distribution: [{ related_table: "accounts", related_id: 1020, related_sub_id: dimension, amount: 50 }],
    } as unknown as WiseImportCommand;
    const summary = { created: 1, skipped: 0, needs_review: 0, error_count: 0 };
    const payload = wire({ mode: "DRY_RUN", summary, skipped_details: [], results: [],
      execution: { mode: "DRY_RUN", summary, results: [], skipped: [], errors: [], needs_review: [], commands: [projectWiseCommand(command)] } });
    return normalizeDecisions("import_wise_transactions", undefined, false, payload);
  }

  it("dimension 8 → 9 (counterparty, flow target, posting dimension, allocation sub id) differs", () => {
    const eight = interAccount(8);
    expect(eight.creates[0]).toContain("allocate=related_table=accounts related_id=1020 related_sub_id=8 amount=50");
    expect(eight.creates[0]).toContain("counterpart_dimension_id=8 flow_source_dimension_id=5 flow_target_dimension_id=8");
    expect(diffDecisions(eight, interAccount(9)).length).toBe(2);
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
    const payload = wire(reconWrapper("inter_account_dry_run", buildInterAccountPayload({ mode: "DRY_RUN", match, planHandle: "P" })));
    expect(payloadProblems("reconcile_bank_transactions", "inter_account_dry_run", payload)).toEqual([]);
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
        fx_review_reason: { code, message: "review" },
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

describe("cases must be explicit dry runs and payloads must have the dry-run shape (M4)", () => {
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

  it("an unrelated or executed answer fails the shape check instead of normalising to zeros", () => {
    expect(payloadProblems("process_camt053", "dry_run", { mode: "parse", entries: [] }).length).toBeGreaterThan(0);
    const executed = wire(camtWrapper(renderCamtImportPayload({ ...camtData([duplicateOf(7)]), mode: "EXECUTED" })));
    expect(payloadProblems("process_camt053", "dry_run", executed)).toContain("process_camt053/dry_run: result.mode: Invalid input: expected \"DRY_RUN\"");
    const dry = wire(camtWrapper(renderCamtImportPayload({ ...camtData([duplicateOf(7)]), mode: "DRY_RUN" })));
    expect(payloadProblems("process_camt053", "dry_run", dry)).toEqual([]);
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
      result: { summary: Record<string, number> };
    };
    payload.result.summary.journal_review_count = 1;
    expect(payloadProblems("process_camt053", "dry_run", payload)).toEqual([expect.stringMatching(/summary\.journal_review_count 1 ≠ 0 listed/)]);
  });

  it("a refused non-GET is an attempted write unless it is the EMTA identity lookup", () => {
    expect(refusedWrites(["POST https://apps.emta.ee/saqu/public/kmkrnr/query"])).toEqual([]);
    expect(refusedWrites(["PATCH https://rmp-api.rik.ee/v1/transactions/1", "POST https://example.test/x", "garbage"])).toHaveLength(3);
  });
});

describe("Astra round 3: replay route, evidence and held-row checks (M4)", () => {
  const exactPayload = () => renderExactMatchPayload({ mode: "DRY_RUN", projection: exactProjection({}), planHandle: "P" });
  const pairOf500 = interAccount({
    matchedPairs: [{
      outgoing_transaction_id: 1, incoming_transaction_id: 2, amount: 500, date_out: "2026-10-01", date_in: "2026-10-01",
      from_account: "LHV", to_account: "Wise", from_dimension_id: 7, to_dimension_id: 8, confidence: 100, match_reasons: [], status: "would_confirm",
      incoming_action: "would_delete_duplicate",
    }],
  });

  it("an inter_account_dry_run recording for a dry_run_auto_confirm case fails the route check", () => {
    const wrong = wire(reconWrapper("inter_account_dry_run", buildInterAccountPayload({ mode: "DRY_RUN", match: pairOf500, planHandle: "P" })));
    const problems = payloadProblems("reconcile_bank_transactions", "dry_run_auto_confirm", wrong);
    expect(problems).toEqual(expect.arrayContaining([
      "reconcile_bank_transactions/dry_run_auto_confirm: mode: Invalid input: expected \"dry_run_auto_confirm\"",
      "reconcile_bank_transactions/dry_run_auto_confirm: delegated_tool: Invalid input: expected \"auto_confirm_exact_matches\"",
      expect.stringMatching(/^reconcile_bank_transactions\/dry_run_auto_confirm: result\.summary: /),
    ]));
    // The right wrapper around the wrong delegate's payload, and a granular payload in a merged case, fail too.
    const mislabelled = wire(reconWrapper("dry_run_auto_confirm", buildInterAccountPayload({ mode: "DRY_RUN", match: pairOf500, planHandle: "P" })));
    expect(payloadProblems("reconcile_bank_transactions", "dry_run_auto_confirm", mislabelled)).toEqual(expect.arrayContaining([expect.stringMatching(/: result\.summary: /)]));
    expect(payloadProblems("reconcile_bank_transactions", "dry_run_auto_confirm", wire(exactPayload())).length).toBeGreaterThan(0);
    expect(payloadProblems("auto_confirm_exact_matches", undefined, wire(reconWrapper("dry_run_auto_confirm", exactPayload()))))
      .toEqual(expect.arrayContaining([expect.stringMatching(/^auto_confirm_exact_matches: \(root\): Unrecognized keys: "recommended_entry_point"/)]));
    expect(payloadProblems("reconcile_bank_transactions", "dry_run_auto_confirm", wire(reconWrapper("dry_run_auto_confirm", exactPayload())))).toEqual([]);
  });

  it("a recorded file of another route fails the run's recorded evidence (savedAnswer)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "replay-route-"));
    try {
      const file = join(dir, "recorded.json");
      writeFileSync(file, JSON.stringify({ isError: false, result: reconWrapper("inter_account_dry_run",
        buildInterAccountPayload({ mode: "DRY_RUN", match: pairOf500, planHandle: "P" })) }));
      const saved = await savedAnswer({ id: "exact", tool: "reconcile_bank_transactions", args: { mode: "dry_run_auto_confirm" } }, file);
      expect(saved).toEqual(expect.stringMatching(/^shape: .*delegated_tool: Invalid input: expected "auto_confirm_exact_matches"/));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("held_new_row_count must equal the nonquiet held rows of execution.skipped", async () => {
    const held: CamtSkippedRow = { ...duplicateOf(7), duplicate_transaction_ids: [], skip_code: "camt_booking_date_mismatch", reason: "Booking date differs" };
    const payload = wire(camtWrapper(renderCamtImportPayload({ ...camtData([held]), mode: "DRY_RUN" }))) as { result: { summary: Record<string, unknown> } };
    expect(payload.result.summary.held_new_row_count).toBe(1);
    expect(payloadProblems("process_camt053", "dry_run", payload)).toEqual([]);
    payload.result.summary.held_new_row_count = 0;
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
    const quietPayload = wire(camtWrapper(renderCamtImportPayload({ ...camtData([quiet]), mode: "DRY_RUN" }))) as { result: { summary: Record<string, unknown> } };
    expect(payloadProblems("process_camt053", "dry_run", quietPayload)).toEqual([]);
    quietPayload.result.summary.held_new_row_count = 1;
    expect(payloadProblems("process_camt053", "dry_run", quietPayload)).toEqual([expect.stringMatching(/summary\.held_new_row_count 1 ≠ 0/)]);
  });
});

describe("Astra round 3: replay compares confirmation amounts, Wise hold evidence and exact text (M2)", () => {
  const confirm = (amount: number) => {
    const descriptor = {
      transactionId: 1, date: "2026-01-02", amount, currency: "EUR", clientsId: 5, invoiceType: "sale_invoice", invoiceTable: "sale_invoices",
      invoiceId: 77, invoiceNumber: "A1", invoiceClientsId: 5, confidence: 100, clientResolution: "unchanged", needsClientUpdate: false,
    } as unknown as ExactMatchProjection["confirms"][number];
    const payload = wire(reconWrapper("dry_run_auto_confirm", renderExactMatchPayload({ mode: "DRY_RUN", projection: exactProjection({ confirms: [descriptor] }), planHandle: "P" })));
    return normalizeDecisions("reconcile_bank_transactions", "dry_run_auto_confirm", false, payload);
  };

  it("transaction 1 confirming sale invoice 77 at 12 instead of 120 differs", () => {
    const twelve = confirm(12);
    expect(twelve.creates).toEqual(["1 would_confirm sale_invoice:77 amount=12 date=2026-01-02 number=A1"]);
    expect(diffDecisions(twelve, confirm(120))).toEqual([
      "- create 1 would_confirm sale_invoice:77 amount=12 date=2026-01-02 number=A1",
      "+ create 1 would_confirm sale_invoice:77 amount=120 date=2026-01-02 number=A1",
    ]);
  });

  function wiseHold(review: WiseTransferReview) {
    const summary = { created: 0, skipped: 0, needs_review: 1, error_count: 0 };
    const payload = wire({ mode: "DRY_RUN", summary, skipped_details: [], results: [],
      execution: { mode: "DRY_RUN", summary, results: [], skipped: [], errors: [], needs_review: [review], commands: [] } });
    return normalizeDecisions("import_wise_transactions", undefined, false, payload);
  }

  it("a Wise counterpart conflict with other candidate dimensions or evidence transactions differs", () => {
    const conflict = (dimensions: number[], evidence: number[]) => wiseHold(wiseCounterpartHoldReview(
      { id: "TRANSFER-2" } as WiseRow,
      { code: "wise_transfer_counterpart_conflict", candidate_dimension_ids: dimensions, evidence_transaction_ids: evidence } as never,
      false, false,
    ));
    const before = conflict([12, 13], [7]);
    expect(before.holds[0]!.detail).toContain("counterpart_candidate_dimension_ids=[12,13] evidence_transaction_ids=[7]");
    expect(diffDecisions(before, conflict([13, 14], [7])).length).toBe(2);
    expect(diffDecisions(before, conflict([12, 13], [8])).length).toBe(2);
  });

  it("a Wise journal hold with other candidate, acknowledgement or fee journals differs", () => {
    const hold = (extra: Partial<WiseTransferReview>) => wiseHold({
      wise_id: "TRANSFER-3", code: "wise_transfer_journal_existing_elsewhere", reason: "Held", source_verified: true, target_verified: true,
      approval_required: false, candidate_journal_ids: [7], required_acknowledgement_ids: [7], ...extra,
    });
    const before = hold({});
    expect(before.holds[0]!.detail).toContain("candidate_journal_ids=[7] required_acknowledgement_ids=[7]");
    expect(diffDecisions(before, hold({ candidate_journal_ids: [8], required_acknowledgement_ids: [8] })).length).toBe(2);
    expect(diffDecisions(before, hold({ required_acknowledgement_ids: [7, 8] })).length).toBe(2);
    // Fee disposition: which journals book the fee leg, or the fee left unbooked.
    expect(diffDecisions(before, hold({ fee_leg_journal_ids: [9] })).length).toBe(2);
    expect(diffDecisions(hold({ unbooked_fee: { wise_id: "FEE:3", amount: 1, currency: "EUR", document_number: "WISE-FEE:3" } }),
      hold({ unbooked_fee: { wise_id: "FEE:3", amount: 2, currency: "EUR", document_number: "WISE-FEE:3" } })).length).toBe(2);
  });

  it("a leading-space-only change of a stored description differs", () => {
    const descriptor = (stored: string) => ({
      entry: { date: "2026-01-02", amount: 12, currency: "EUR", direction: "DBIT", description: "Payment", counterparty_name: "Supplier OÜ", bank_reference: "AB" },
      clientResolution: { clients_id: 1, match_type: "exact" },
      storedDescription: stored,
    } as unknown as CamtCreateDescriptor);
    const run = (stored: string) => camtFull({ ...camtData([]), results: [camtResultRow(descriptor(stored), "would_create")], createdCount: 1 });
    expect(diffDecisions(run("Payment"), run(" Payment")).length).toBe(2);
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
