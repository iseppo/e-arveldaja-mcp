import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ScenarioRun } from "../__fixtures__/bank-scenario-runner.js";
import { addDays, COMPANY, createWorld, LHV_A, LHV_B, WISE, type Leg, type LhvFormat, type WorldBank } from "../__fixtures__/bank-scenario-world.js";
import { EVIDENCE_POLICIES, type EvidencePolicyName } from "../ledger-evidence/windows.js";

// Scenario gap sweep by policy name (refactor milestone 1, step D1; PLAN §6
// criterion 5). Each probe moves one date apart by 0..7 calendar days and runs
// the real import / reconcile tools against the fake ledger, checking the
// scenario invariants I1–I4 (bank-scenario-runner.ts). Result table and
// verdicts: .omc/research/root-cause-2026-12-15/gap-sweep-2026-12-15.md.
//
// A cell listed in KNOWN_GAPS is expected to break an invariant today; the
// test asserts that it still does, so a fix that closes it must also move it
// out of the list (and the findings file). Every other cell must be clean.

vi.mock("../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));

let previousAllowed: string | undefined;
beforeEach(() => { previousAllowed = process.env.EARVELDAJA_ALLOWED_PATHS; });
afterEach(() => {
  if (previousAllowed === undefined) delete process.env.EARVELDAJA_ALLOWED_PATHS;
  else process.env.EARVELDAJA_ALLOWED_PATHS = previousAllowed;
});

const FINDINGS = ".omc/research/root-cause-2026-12-15/gap-sweep-2026-12-15.md";

/** Cell id → the finding it is (see FINDINGS). */
// G1a (journal probe): the Wise import confirms an own transfer that a hand-made
// reciprocal GENERAL journal dated on the LHV leg already books, when the Wise leg
// is more than 2 business days away; reconcile's ±7-day reciprocal-journal hold
// would catch it, the Wise confirm has no such check. Double booking (I1).
// G1b (manual-wise-row probe): the booking is the registration journal of a
// confirmed, untagged row on the Wise dimension itself (which reconcile's hold
// deliberately skips); the Wise import's same-dimension check is ±1 day only
// (withinOneDay) and it never runs the ±7-day bank-posting duplicate scan.
const KNOWN_GAPS: Record<string, string> = {
  "journal lhvA->wise Mon+3 on out": "G1a",
  "journal lhvA->wise Mon+4 on out": "G1a",
  "journal lhvA->wise Mon+5 on out": "G1a",
  "journal lhvA->wise Mon+6 on out": "G1a",
  "journal lhvA->wise Mon+7 on out": "G1a",
  "journal lhvA->wise Fri+5 on out": "G1a",
  "journal lhvA->wise Fri+6 on out": "G1a",
  "journal lhvA->wise Fri+7 on out": "G1a",
  "journal wise->lhvA Mon+3 on in": "G1a",
  "journal wise->lhvA Mon+4 on in": "G1a",
  "journal wise->lhvA Mon+5 on in": "G1a",
  "journal wise->lhvA Mon+6 on in": "G1a",
  "journal wise->lhvA Mon+7 on in": "G1a",
  "journal wise->lhvA Fri+5 on in": "G1a",
  "journal wise->lhvA Fri+6 on in": "G1a",
  "journal wise->lhvA Fri+7 on in": "G1a",
  "manual-wise-row lhvA->wise Mon+3": "G1b",
  "manual-wise-row lhvA->wise Mon+4": "G1b",
  "manual-wise-row lhvA->wise Mon+5": "G1b",
  "manual-wise-row lhvA->wise Mon+6": "G1b",
  "manual-wise-row lhvA->wise Mon+7": "G1b",
  "manual-wise-row lhvA->wise Fri+5": "G1b",
  "manual-wise-row lhvA->wise Fri+6": "G1b",
  "manual-wise-row lhvA->wise Fri+7": "G1b",
  "manual-wise-row wise->lhvA Mon+3": "G1b",
  "manual-wise-row wise->lhvA Mon+4": "G1b",
  "manual-wise-row wise->lhvA Mon+5": "G1b",
  "manual-wise-row wise->lhvA Mon+6": "G1b",
  "manual-wise-row wise->lhvA Mon+7": "G1b",
  "manual-wise-row wise->lhvA Fri+5": "G1b",
  "manual-wise-row wise->lhvA Fri+6": "G1b",
  "manual-wise-row wise->lhvA Fri+7": "G1b",
};

const GAPS = [0, 1, 2, 3, 4, 5, 6, 7];
const MONDAY = "2026-01-19";
const THURSDAY = "2026-01-22";
const FRIDAY = "2026-01-23";
const DAY_NAME: Record<string, string> = { [MONDAY]: "Mon", [THURSDAY]: "Thu", [FRIDAY]: "Fri" };
const ROUTES: Array<[WorldBank, WorldBank]> = [[LHV_A, WISE], [WISE, LHV_A], [LHV_A, LHV_B], [LHV_B, LHV_A]];
const TEXT = "Oma kontode vaheline ülekanne";

let nextLegId = 1;
function leg(bank: WorldBank, date: string, amount: number, other: WorldBank): Leg {
  return { id: nextLegId++, bank, date, amount, counterparty: { name: COMPANY, iban: other.iban }, text: TEXT };
}

const lhvFormatOf = (bank: WorldBank): LhvFormat => bank.key === LHV_B.key ? "lhv_mcp" : "camt";
const single = (one: Leg) => ({ from: one.date, to: one.date });

function newRun(label: string, banks: WorldBank[]): ScenarioRun {
  const world = createWorld(banks);
  process.env.EARVELDAJA_ALLOWED_PATHS = world.folder;
  return new ScenarioRun(world, label);
}

interface Probe {
  id: string;
  policies: EvidencePolicyName[];
  run(): Promise<ScenarioRun>;
}

// A. One own transfer, legs `gap` days apart, imported out leg first; then
//    reconcile, re-import every source twice, reconcile again (runner.finish).
const pairProbes: Probe[] = ROUTES.flatMap(([from, to]) => [MONDAY, THURSDAY, FRIDAY].flatMap(start => GAPS.map(gap => ({
  id: `pair ${from.key}->${to.key} ${DAY_NAME[start]}+${gap}`,
  policies: ["transfer_leg_business_days", "transfer_leg_calendar_bound", "reconcile_default_max_date_gap", "reconcile_wide_leg_exact_date",
    "bank_posting_duplicate_scan", "camt_lane_b", "wise_lane_b_gap", "wise_same_movement"] as EvidencePolicyName[],
  async run() {
    const run = newRun(this.id, [from, to]);
    const out = leg(from, start, -500, to);
    const inc = leg(to, addDays(start, gap), 500, from);
    await run.importStatement(from, [out], single(out), lhvFormatOf(from));
    await run.importStatement(to, [inc], single(inc), lhvFormatOf(to));
    await run.finish();
    return run;
  },
}))));

// B. The same transfer booked by hand first (a GENERAL journal dated on one
//    leg); the other leg lies `gap` days from the journal.
const journalProbes: Probe[] = ROUTES.flatMap(([from, to]) => [MONDAY, FRIDAY].flatMap(start => (["out", "in"] as const).flatMap(journalOn => GAPS.map(gap => ({
  id: `journal ${from.key}->${to.key} ${DAY_NAME[start]}+${gap} on ${journalOn}`,
  policies: ["camt_lane_b", "camt_posting_scan", "wise_lane_b_gap", "transfer_leg_business_days", "transfer_leg_calendar_bound",
    "reconcile_default_max_date_gap", "bank_posting_duplicate_scan"] as EvidencePolicyName[],
  async run() {
    const run = newRun(this.id, [from, to]);
    const out = leg(from, start, -400, to);
    const inc = leg(to, addDays(start, gap), 400, from);
    run.world.ledger.seedManualJournal({
      date: journalOn === "out" ? out.date : inc.date,
      postings: [
        { accounts_id: 1020, accounts_dimensions_id: to.dimensionId, type: "D", amount: 400 },
        { accounts_id: 1020, accounts_dimensions_id: from.dimensionId, type: "C", amount: 400 },
      ],
    });
    await run.importStatement(from, [out], single(out), lhvFormatOf(from));
    await run.importStatement(to, [inc], single(inc), lhvFormatOf(to));
    await run.finish();
    return run;
  },
})))));

// C. One LHV movement reported by both LHV sources with booking dates `gap`
//    days apart (LHV MCP JSON and a CAMT file of the same account).
const crossSourceProbes: Probe[] = (["lhv_mcp_first", "camt_first"] as const).flatMap(order => GAPS.map(gap => ({
  id: `cross-source lhvB ${order} skew ${gap}`,
  policies: ["cross_source_settlement", "camt_lane_b", "camt_posting_scan"] as EvidencePolicyName[],
  async run() {
    const run = newRun(this.id, [LHV_B, LHV_A]);
    const out = leg(LHV_B, FRIDAY, -300, LHV_A);
    const skewed: Leg = { ...out, date: addDays(FRIDAY, gap) };
    const inc = leg(LHV_A, FRIDAY, 300, LHV_B);
    const reports: Array<[Leg, LhvFormat]> = order === "lhv_mcp_first" ? [[out, "lhv_mcp"], [skewed, "camt"]] : [[skewed, "camt"], [out, "lhv_mcp"]];
    for (const [report, format] of reports) await run.importStatement(LHV_B, [report], single(report), format);
    await run.importStatement(LHV_A, [inc], single(inc));
    await run.finish();
    return run;
  },
})));

// D. The Wise side entered by hand as a bank row (no WISE: tag) dated on the
//    other leg's date and confirmed against LHV; the Wise CSV row is `gap`
//    days away from it.
const manualWiseRowProbes: Probe[] = ([[LHV_A, WISE], [WISE, LHV_A]] as Array<[WorldBank, WorldBank]>).flatMap(([from, to]) => [MONDAY, FRIDAY].flatMap(start => GAPS.map(gap => ({
  id: `manual-wise-row ${from.key}->${to.key} ${DAY_NAME[start]}+${gap}`,
  policies: ["wise_same_movement", "wise_lane_b_gap", "camt_lane_b", "camt_posting_scan"] as EvidencePolicyName[],
  async run() {
    const run = newRun(this.id, [from, to]);
    const out = leg(from, start, -200, to);
    const inc = leg(to, addDays(start, gap), 200, from);
    const wiseLeg = from.key === WISE.key ? out : inc;
    const lhvLeg = from.key === WISE.key ? inc : out;
    run.world.ledger.seedManualBankRow({ dimensionId: WISE.dimensionId, date: lhvLeg.date, amount: wiseLeg.amount, counterDimensionId: LHV_A.dimensionId });
    await run.importStatement(WISE, [wiseLeg], single(wiseLeg));
    await run.importStatement(LHV_A, [lhvLeg], single(lhvLeg));
    await run.finish();
    return run;
  },
}))));

const PROBES = [...pairProbes, ...journalProbes, ...crossSourceProbes, ...manualWiseRowProbes];

describe("window gap sweep (gaps 0..7 per policy)", () => {
  it("every probe names only policies of the window table, and every known gap is a probe", () => {
    for (const probe of PROBES) for (const policy of probe.policies) expect(EVIDENCE_POLICIES).toHaveProperty(policy);
    const ids = new Set(PROBES.map(probe => probe.id));
    expect(ids.size).toBe(PROBES.length);
    expect(Object.keys(KNOWN_GAPS).filter(id => !ids.has(id))).toEqual([]);
  });

  it.each(PROBES.map(probe => [probe.id, probe] as const))("%s", async (id, probe) => {
    const run = await probe.run();
    const known = KNOWN_GAPS[id];
    if (known === undefined) expect(run.violations.join("\n")).toBe("");
    else expect(run.violations, `known gap ${known} (${FINDINGS}) no longer breaks an invariant: move it out of KNOWN_GAPS`).not.toEqual([]);
  });
});
