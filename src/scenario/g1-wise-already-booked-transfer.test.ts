// Regression test for gap G1 (2026-12-15 window gap sweep,
// .omc/research/root-cause-2026-12-15/gap-sweep-2026-12-15.md): the Wise import
// created and confirmed an own transfer whose other leg was already booked by
// hand more than 2 business days (but at most 7 days) away, double-booking it.
// G1a: a hand GENERAL journal dated on the LHV leg (probe B).
// G1b: a hand-entered, untagged, confirmed row on the Wise account itself,
//      dated on the LHV leg (probe D).
// Each probe steps the gap 0..7 from a Monday and a Friday, runs both imports,
// reconcile, two re-imports and reconcile again, and checks invariants I1–I4.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ScenarioRun } from "../__fixtures__/bank-scenario-runner.js";
import { addDays, COMPANY, createWorld, LHV_A, WISE, wiseId, type Leg, type WorldBank } from "../__fixtures__/bank-scenario-world.js";
import { parseToolPayload } from "../__fixtures__/mcp-response.js";
import type { WiseImportFullPayload } from "../wise/presenter.js";
import { booked, checkerMutants, diffOutcome, diffSummaries, movement, movementOutcome, MovementGolden, summarizeMovements, survivingMutants, type ScenarioRecording } from "../__fixtures__/scenario-movements.js";

vi.mock("../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));

let previousAllowed: string | undefined;
beforeEach(() => { previousAllowed = process.env.EARVELDAJA_ALLOWED_PATHS; });
afterEach(() => {
  if (previousAllowed === undefined) delete process.env.EARVELDAJA_ALLOWED_PATHS;
  else process.env.EARVELDAJA_ALLOWED_PATHS = previousAllowed;
});

const golden = new MovementGolden(new URL("./g1-wise-already-booked-transfer.movements.json", import.meta.url));
afterAll(() => golden.flush());

const GAPS = [0, 1, 2, 3, 4, 5, 6, 7];
const MONDAY = "2026-01-19";
const FRIDAY = "2026-01-23";
const DAY_NAME: Record<string, string> = { [MONDAY]: "Mon", [FRIDAY]: "Fri" };
const ROUTES: Array<[WorldBank, WorldBank]> = [[LHV_A, WISE], [WISE, LHV_A]];
const TEXT = "Oma kontode vaheline ülekanne";

let nextLegId = 1;
function leg(bank: WorldBank, date: string, amount: number, other: WorldBank): Leg {
  return { id: nextLegId++, bank, date, amount, counterparty: { name: COMPANY, iban: other.iban }, text: TEXT };
}
const single = (one: Leg) => ({ from: one.date, to: one.date });

function newRun(label: string): ScenarioRun {
  const world = createWorld([LHV_A, WISE]);
  process.env.EARVELDAJA_ALLOWED_PATHS = world.folder;
  return new ScenarioRun(world, label, { golden });
}

/** The probe's legs, with the existing hand booking seeded on the LHV leg's date. */
function seed(run: ScenarioRun, kind: "journal" | "manual-wise-row", from: WorldBank, to: WorldBank, start: string, gap: number) {
  const amount = kind === "journal" ? 400 : 200;
  const out = leg(from, start, -amount, to);
  const inc = leg(to, addDays(start, gap), amount, from);
  const wiseLeg = from.key === WISE.key ? out : inc;
  const lhvLeg = from.key === WISE.key ? inc : out;
  if (kind === "journal") {
    run.world.ledger.seedManualJournal({ date: lhvLeg.date, postings: [
      { accounts_id: 1020, accounts_dimensions_id: to.dimensionId, type: "D", amount },
      { accounts_id: 1020, accounts_dimensions_id: from.dimensionId, type: "C", amount },
    ] });
  } else {
    run.world.ledger.seedManualBankRow({ dimensionId: WISE.dimensionId, date: lhvLeg.date, amount: wiseLeg.amount, counterDimensionId: LHV_A.dimensionId });
  }
  return { out, inc, wiseLeg, lhvLeg };
}

const probes = (["journal", "manual-wise-row"] as const).flatMap(kind => ROUTES.flatMap(([from, to]) =>
  [MONDAY, FRIDAY].flatMap(start => GAPS.map(gap => [`${kind} ${from.key}->${to.key} ${DAY_NAME[start]}+${gap}`, kind, from, to, start, gap] as const))));

describe("G1: the Wise import never books again an own transfer already booked within 7 days", () => {
  it.each(probes)("%s", async (id, kind, from, to, start, gap) => {
    const run = newRun(id);
    const { out, inc } = seed(run, kind, from, to, start, gap);
    await run.importStatement(from, [out], single(out));
    await run.importStatement(to, [inc], single(inc));
    await run.finish();
    expect(run.violations.join("\n")).toBe("");
  });
});

/** Wise dry run of `wiseLeg` with extra arguments. */
async function wiseDryRun(run: ScenarioRun, file: string, extra: Record<string, unknown> = {}) {
  const args = { file_path: file, accounts_dimensions_id: WISE.dimensionId, fee_account_dimensions_id: 999, ...extra };
  const response = await run.world.wise(args);
  return { args, payload: parseToolPayload<WiseImportFullPayload>(response.content[0]!.text) };
}

/** The G1 owner exit, LHV → Wise Mon+5: held, then released by acknowledged_journal_holds; `text` replaces the leg text. */
async function ownerExit(run: ScenarioRun, kind: "journal" | "manual-wise-row", text?: string) {
  const { inc } = seed(run, kind, LHV_A, WISE, MONDAY, 5);
  if (text !== undefined) inc.text = text;
  // Released by the acknowledgement: created once and confirmed against LHV, the acknowledged journal named.
  const acknowledged = kind === "journal" ? "J:seed1" : "J:reg(tx:seed1)";
  run.declare([inc, [booked(LHV_A.dimensionId)], ["inter_account", `journal_ids ${acknowledged}`, "main_create", "would_create"]]);
  const source = await run.importStatement(WISE, [inc], single(inc));
  const { payload: held } = await wiseDryRun(run, source.file);
  const review = (held.ownership_reviews ?? []).find(candidate => candidate.code === "wise_transfer_journal_ambiguous");
  expect(review, JSON.stringify(held.ownership_reviews)).toBeDefined();
  const journalIds = review!.required_acknowledgement_ids ?? review!.candidate_journal_ids ?? [];
  expect(journalIds.length).toBeGreaterThan(0);

  const registersBefore = run.world.ledger.mutations.filter(m => m.method === "PATCH" && m.path.endsWith("/register")).length;
  const rowsBefore = run.world.ledger.liveTransactions().length;
  const { args, payload: released } = await wiseDryRun(run, source.file, {
    acknowledged_journal_holds: [{ wise_id: review!.wise_id, journal_ids: journalIds }],
  });
  expect((released.ownership_reviews ?? []).some(candidate => candidate.wise_id === review!.wise_id)).toBe(false);
  const executed = await run.world.wise({ ...args, execute: true, approved_command_digest: released.approved_command_digest, plan_handle: released.plan_handle });
  expect(executed.isError, executed.content[0]!.text.slice(0, 400)).toBeFalsy();
  const registers = run.world.ledger.mutations.filter(m => m.method === "PATCH" && m.path.endsWith("/register")).length - registersBefore;
  expect(run.world.ledger.liveTransactions().length - rowsBefore).toBe(1);
  expect(registers).toBe(1);
  return inc;
}

describe("G1 owner exit: acknowledged_journal_holds books the held transfer once", () => {
  it.each([["journal" as const], ["manual-wise-row" as const]])("%s, LHV → Wise Mon+5", async kind => {
    const run = newRun(`exit ${kind}`);
    await ownerExit(run, kind);
    run.checkMovements();
    expect(run.violations).toEqual([]);
  });
});

describe("G1 owner exit with an all-digit Wise reference: one changed digit of ref_number shows (Astra EV3 E2, EV4 E2)", { timeout: 120_000 }, () => {
  // The reference is capped to 20 characters in ref_number and kept whole in the description. Before, any 16+ hex-digit
  // run was named as an ordinal digest, so a changed last digit of ref_number alone left both comparisons empty; then
  // (EV4) a reference starting `s=` still was, read as a marker signature.
  const DIGITS = "123456789012345678901234";
  it.each([
    ["journal" as const, 400, "", "7"],
    ["manual-wise-row" as const, 200, "", "7"],
    ["journal" as const, 400, "s=", "5"],
    ["manual-wise-row" as const, 200, "s=", "5"],
  ])("%s (EUR %s), LHV → Wise Mon+5, reference prefix '%s'", async (kind, amount, prefix, lastDigit) => {
    const reference = `${prefix}${DIGITS}`;
    const label = `exit ${kind} ${prefix}digit reference`;
    const run = newRun(label);
    const inc = await ownerExit(run, kind, reference);
    run.checkMovements();
    expect(run.violations).toEqual([]);
    const rec = run.recording();
    const posts = rec.mutations.flatMap((mutation, index) => mutation.method === "POST" && mutation.path === "/transactions" &&
      (mutation.body as { amount?: unknown; ref_number?: unknown }).amount === amount ? [index] : []);
    expect(posts).toHaveLength(1);
    const at = posts[0]!;
    const body = rec.mutations[at]!.body as Record<string, unknown>;
    const stored = reference.slice(0, 20);
    expect(body.ref_number).toBe(stored);
    expect(String(body.description)).toContain(reference);
    // Only this POST's ref_number changes, its last digit; the description keeps the whole reference.
    const changedReference = `${stored.slice(0, -1)}${lastDigit}`;
    const mutations = rec.mutations.map((mutation, index) => index === at ? { ...structuredClone(mutation), body: { ...body, ref_number: changedReference } } : mutation);
    const mutated: ScenarioRecording = { ...rec, mutations };
    const stated = golden.expectedOutcome(label);
    expect(stated).toBeDefined();
    const declared = { [run.legName(inc)]: movement(inc, run.legName(inc), [booked(LHV_A.dimensionId)],
      ["inter_account", `journal_ids ${kind === "journal" ? "J:seed1" : "J:reg(tx:seed1)"}`, "main_create", "would_create"]) };
    expect(diffSummaries(declared, summarizeMovements(rec))).toEqual([]);
    expect(diffOutcome(stated!, movementOutcome(rec))).toEqual([]);
    // The golden comparison names the changed reference literally; the declarations do not pin ref_number.
    const changed = diffOutcome(stated!, movementOutcome(mutated));
    expect(changed.length).toBeGreaterThan(0);
    expect(changed.join("\n")).toContain(changedReference);
    expect(diffSummaries(declared, summarizeMovements(mutated))).toEqual([]);
    // The generated checker mutants, each compared as a new recording, include this change and kill it.
    const lastDigitMutant = checkerMutants(rec).filter(mutant => mutant.name.includes(`"${stored}" → "${stored.slice(0, -1)}`));
    expect(lastDigitMutant.length).toBeGreaterThan(0);
    expect(survivingMutants(rec, stated!, undefined, ["direct G1", label])).toEqual([]);
  });

});

describe("G1 owner exit: the approval decision of the released dry run is part of the movement comparison (Astra EV5 MAJOR 7)", { timeout: 120_000 }, () => {
  // The released dry run names the movement only through the nested acknowledgement; its parent action's
  // approval flag and execution target are call-level decisions that must not drop out of the comparison.
  type Workflow = { recommended_next_action: { approval_required: boolean }; approval_previews: Array<{ execute_args: { accounts_dimensions_id: number } }> };
  const CHANGES: Array<[string, (workflow: Workflow) => void]> = [
    ["recommended_next_action.approval_required true → false", workflow => {
      expect(workflow.recommended_next_action.approval_required).toBe(true);
      workflow.recommended_next_action.approval_required = false;
    }],
    [`approval_previews[0].execute_args.accounts_dimensions_id ${WISE.dimensionId} → ${LHV_A.dimensionId}`, workflow => {
      expect(workflow.approval_previews[0]!.execute_args.accounts_dimensions_id).toBe(WISE.dimensionId);
      workflow.approval_previews[0]!.execute_args.accounts_dimensions_id = LHV_A.dimensionId;
    }],
  ];
  it.each(CHANGES)("journal (EUR 400) s= reference, LHV → Wise Mon+5: %s fails", async (name, change) => {
    const label = `exit journal s=digit reference, ${name.split(" ")[0]!}`;
    const run = newRun(label);
    await ownerExit(run, "journal", "s=123456789012345678901234");
    run.checkMovements();
    expect(run.violations).toEqual([]);
    const rec = run.recording();
    const stated = golden.expectedOutcome(label);
    expect(stated).toBeDefined();
    expect(diffOutcome(stated!, movementOutcome(rec))).toEqual([]);
    const at = rec.calls.findIndex(call => call.label === "direct#2 wise:dry_run");
    expect(at).toBeGreaterThanOrEqual(0);
    const response = structuredClone(rec.calls[at]!.response) as { workflow: Workflow };
    change(response.workflow);
    const mutated: ScenarioRecording = { ...rec, calls: rec.calls.map((call, index) => index === at ? { ...call, response } : call) };
    expect(diffOutcome(stated!, movementOutcome(mutated))).not.toEqual([]);
    // The generated checker mutants change the action's decision too, and each is killed (run.checkMovements above).
    const names = checkerMutants(rec).map(mutant => mutant.name);
    expect(names).toContain("direct#2 wise:dry_run workflow.recommended_next_action.approval_required: true → false");
    expect(names).toContain(`direct#2 wise:dry_run workflow.approval_previews.0.execute_args.accounts_dimensions_id: ${WISE.dimensionId} → ${WISE.dimensionId + 0.01}`);
    expect(survivingMutants(rec, stated!, undefined, ["direct G1", label])).toEqual([]);
  });
});

describe("G1 recording route: journalized_transfer_ids records the held transfer, later imports skip it", () => {
  it("held → journal labelled with the Wise ID and mapped → skipped, and re-imports without the mapping skip it too", async () => {
    const run = newRun("record");
    const { out, inc } = seed(run, "journal", LHV_A, WISE, MONDAY, 5);
    // Nothing is created on either side: the Wise row is recorded as booked by the journal, the LHV row stays held.
    run.declare(
      [out, [], ["hold:camt_journal_conflict", "camt_journal_review", "journal_ids J:seed1", "skipped"]],
      [inc, [], ["existing_journal_id J:seed1", "record_id J:seed1", "skipped"]],
    );
    const journalId = [...run.world.ledger.journals.keys()][0]!;
    await run.importStatement(LHV_A, [out], single(out));
    const source = await run.importStatement(WISE, [inc], single(inc));
    const { payload: held } = await wiseDryRun(run, source.file);
    expect(held.ownership_reviews?.map(review => review.code)).toEqual(["wise_transfer_journal_ambiguous"]);
    expect(held.ownership_reviews?.[0]?.reason).toContain("journalized_transfer_ids");

    // The owner confirms it is this transfer: gives the journal the Wise ID as document number and records it.
    run.world.ledger.journals.get(journalId)!.document_number = wiseId(inc);
    const rowsBefore = run.world.ledger.liveTransactions().length;
    const writesBefore = run.world.ledger.writeCount();
    const { payload: mapped } = await wiseDryRun(run, source.file, { journalized_transfer_ids: [{ wise_id: wiseId(inc), journal_id: journalId }] });
    expect(mapped.ownership_reviews ?? []).toEqual([]);
    expect(mapped.execution.already_journalized_rows?.map(row => [row.wise_id, row.existing_journal_id])).toEqual([[wiseId(inc), journalId]]);
    // Nothing to write: the plan has no command, so there is nothing to execute.
    expect(mapped.execution.commands).toEqual([]);
    expect(mapped.plan_handle).toBeUndefined();
    expect(run.world.ledger.liveTransactions().length).toBe(rowsBefore);
    expect(run.world.ledger.writeCount()).toBe(writesBefore);

    // Later imports, without the mapping: skipped as already booked, nothing held or created.
    const { payload: later } = await wiseDryRun(run, source.file);
    expect(later.ownership_reviews ?? []).toEqual([]);
    expect(later.execution.already_journalized_rows?.map(row => [row.wise_id, row.existing_journal_id])).toEqual([[wiseId(inc), journalId]]);
    await run.finish();
    expect(run.violations.join("\n")).toBe("");
    expect(run.world.ledger.liveTransactions().length).toBe(rowsBefore);
  });
});
