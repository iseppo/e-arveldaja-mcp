import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ScenarioRun } from "../__fixtures__/bank-scenario-runner.js";
import { assertBoundaryReached, BOUNDARY_REGISTRY, type BoundaryProbe } from "../__fixtures__/boundary-mutation.js";
import { MovementGolden, stableJson, type MovementOutcome } from "../__fixtures__/scenario-movements.js";
import { addDays, COMPANY, createWorld, LHV_A, LHV_B, truthBalance, WISE, type Leg, type LhvFormat, type World, type WorldBank } from "../__fixtures__/bank-scenario-world.js";
import { checkStatementClosingBalance } from "../statement-balance-check.js";
import { EVIDENCE_POLICIES, type EvidencePolicyName } from "../ledger-evidence/windows.js";
import { interAccountLaneBDates } from "../booking-guard.js";
import { moduleFiles } from "../../scripts/architecture-ast.js";

// Scenario gap sweep by policy name (refactor milestone 1, step D1; PLAN §6
// criterion 5). Each probe moves one date apart by 0..8 calendar days and runs
// the real import / reconcile tools against the fake ledger, checking the
// scenario invariants I1–I4 (bank-scenario-runner.ts) and the decisions of
// every cell (each dry run's creates, skips and codes, each reconcile round,
// the final ledger) against window-gap-sweep.expected.json. Result table and
// verdicts: .omc/research/root-cause-2026-12-15/gap-sweep-2026-12-15.md.
//
// Every policy the boundary registry (BOUNDARY_REGISTRY, __fixtures__/
// boundary-mutation.ts) assigns to this file is probed at each gap 0..8 and
// moved one unit wider and one unit narrower through assertBoundaryReached;
// the other policies are probed module-level in window-boundary-probes.test.ts
// or exempt there with a proof (window-boundary-registry.test.ts).
//
// A cell listed in KNOWN_GAPS is expected to break an invariant today; the
// test asserts that it still does, so a fix that closes it must also move it
// out of the list (and the findings file). Every other cell must be clean.

vi.mock("../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));

// Each cell's per-movement outcome (window-gap-sweep.movements.json), stated
// before the run; the cell test compares it and runs the checker mutants.
const golden = new MovementGolden(new URL("./window-gap-sweep.movements.json", import.meta.url));
afterAll(() => golden.flush());

// The window table, with every named window export a getter that honours an
// override (empty except inside the boundary checks below) and records its
// reads, so a test can move one policy's window and see which probe's decision
// changes because of it. The production sites read the exports at each call.
const windows = vi.hoisted(() => ({ overrides: new Map<string, number>(), reads: new Set<string>() }));
vi.mock("../ledger-evidence/windows.js", async importOriginal =>
  (await import("../__fixtures__/boundary-mutation.js")).trackedWindows(await importOriginal(), windows));

let previousAllowed: string | undefined;
beforeEach(() => { previousAllowed = process.env.EARVELDAJA_ALLOWED_PATHS; });
afterEach(() => {
  if (previousAllowed === undefined) delete process.env.EARVELDAJA_ALLOWED_PATHS;
  else process.env.EARVELDAJA_ALLOWED_PATHS = previousAllowed;
});

const FINDINGS = ".omc/research/root-cause-2026-12-15/gap-sweep-2026-12-15.md";

/** Cell id → the finding it is (see FINDINGS). */
// Empty since 0.52.1: G1a (a reciprocal GENERAL journal booking the Wise leg
// more than 2 business days away) and G1b (the registration journal of an
// untagged row on the Wise dimension itself, beyond ±1 day) are held by the
// Wise import's ±7-day bank-posting duplicate scan (wiseTransferPostedNearby).
const KNOWN_GAPS: Record<string, string> = {};

// Outside the threat model (owner decision 2026-12-16; docs/review-threat-model.md):
// one day past the 7-day windows nothing ties the records of one movement, and
// the movement is booked twice. Two own-transfer legs 8 calendar days apart are
// each booked one-sided by reconcile; a hand-booked transfer journal 8 days
// from a leg is booked again; a Wise leg 8 days from its hand-entered row is
// created again; one LHV movement reported by LHV MCP and CAMT 8 days apart is
// created twice. Not fixed. Each cell asserts today's decisions and that the
// statement closing-balance check (the only signal for these) flags the
// difference on at least one bank.
const OUTSIDE_THREAT_MODEL = new Set([
  ...["lhvA->wise", "wise->lhvA", "lhvA->lhvB", "lhvB->lhvA"].flatMap(route => ["Mon", "Thu", "Fri"].map(day => `pair ${route} ${day}+8`)),
  ...["lhvA->wise", "wise->lhvA"].flatMap(route => ["Mon", "Fri"].map(day => `manual-wise-row ${route} ${day}+8`)),
  "cross-source lhvB lhv_mcp_first skew 8", "cross-source lhvB camt_first skew 8",
  // Except lhvA->lhvB with the journal on the out leg, which the CAMT import of lhvB holds.
  ...["lhvA->wise", "wise->lhvA", "lhvA->lhvB", "lhvB->lhvA"].flatMap(route => ["Mon", "Fri"].flatMap(day => ["out", "in"]
    .filter(on => !(route === "lhvA->lhvB" && on === "out")).map(on => `journal ${route} ${day}+8 on ${on}`))),
]);

const GAPS = [0, 1, 2, 3, 4, 5, 6, 7, 8];
const MONDAY = "2026-01-19";
const THURSDAY = "2026-01-22";
const FRIDAY = "2026-01-23";
const DAY_NAME: Record<string, string> = { [MONDAY]: "Mon", [THURSDAY]: "Thu", [FRIDAY]: "Fri" };
const ROUTES: Array<[WorldBank, WorldBank]> = [[LHV_A, WISE], [WISE, LHV_A], [LHV_A, LHV_B], [LHV_B, LHV_A]];
const hasWise = (...banks: WorldBank[]) => banks.some(bank => bank.key === WISE.key);
/** The Wise account as the activity import accepts it (an explicit EUR label). */
const WISE_EUR: WorldBank = { ...WISE, name: "Wise EUR" };

/** The policies this file moves both ways (the boundary registry's entries for it). */
const HARNESSED = (Object.keys(BOUNDARY_REGISTRY) as EvidencePolicyName[])
  .filter(policy => (BOUNDARY_REGISTRY[policy] as { harness?: string }).harness === "scenario/window-gap-sweep.test.ts").sort();
const TEXT = "Oma kontode vaheline ülekanne";

let nextLegId = 1;
function leg(bank: WorldBank, date: string, amount: number, other: WorldBank): Leg {
  return { id: nextLegId++, bank, date, amount, counterparty: { name: COMPANY, iban: other.iban }, text: TEXT };
}

const lhvFormatOf = (bank: WorldBank): LhvFormat => bank.key === LHV_B.key ? "lhv_mcp" : "camt";
const single = (one: Leg) => ({ from: one.date, to: one.date });

/** The golden of the cell being run (unset in the boundary checks, whose runs move a window). */
let cellGolden: MovementGolden | undefined;

function newRun(label: string, banks: WorldBank[]): ScenarioRun {
  const world = createWorld(banks);
  process.env.EARVELDAJA_ALLOWED_PATHS = world.folder;
  return new ScenarioRun(world, label, cellGolden ? { golden: cellGolden } : {});
}

interface ProbeResult {
  readonly world: World;
  readonly violations: readonly string[];
  readonly decisions: readonly string[];
  /** The per-movement outcome (the S6 decision of every leg). */
  readonly outcome: MovementOutcome;
}

interface Probe {
  id: string;
  /** The calendar-day gap this cell sets. */
  gap: number;
  policies: EvidencePolicyName[];
  run(): Promise<ProbeResult>;
}

const resultOf = (run: ScenarioRun): ProbeResult => ({ world: run.world, violations: run.violations, decisions: run.decisions, outcome: run.movements() });

const LEG_PAIRING: EvidencePolicyName[] = ["transfer_leg_business_days", "reconcile_default_max_date_gap", "bank_posting_duplicate_scan", "camt_lane_b"];

// A. One own transfer, legs `gap` days apart, imported out leg first; then
//    reconcile, re-import every source twice, reconcile again (runner.finish).
const pairProbes: Probe[] = ROUTES.flatMap(([from, to]) => [MONDAY, THURSDAY, FRIDAY].flatMap(start => GAPS.map(gap => ({
  id: `pair ${from.key}->${to.key} ${DAY_NAME[start]}+${gap}`,
  gap,
  policies: [...LEG_PAIRING, ...(hasWise(from, to) ? ["wise_lane_b_gap", "wise_same_movement"] as const : [])],
  async run() {
    const run = newRun(this.id, [from, to]);
    const out = leg(from, start, -500, to);
    const inc = leg(to, addDays(start, gap), 500, from);
    await run.importStatement(from, [out], single(out), lhvFormatOf(from));
    await run.importStatement(to, [inc], single(inc), lhvFormatOf(to));
    await run.finish();
    return resultOf(run);
  },
}))));

// B. The same transfer booked by hand first (a GENERAL journal dated on one
//    leg); the other leg lies `gap` days from the journal. A wide pair looks
//    for that journal on the other leg's exact date (reconcile_wide_leg_exact_date).
const journalProbes: Probe[] = ROUTES.flatMap(([from, to]) => [MONDAY, FRIDAY].flatMap(start => (["out", "in"] as const).flatMap(journalOn => GAPS.map(gap => ({
  id: `journal ${from.key}->${to.key} ${DAY_NAME[start]}+${gap} on ${journalOn}`,
  gap,
  policies: [...LEG_PAIRING, "camt_posting_scan", "reconcile_wide_leg_exact_date", ...(hasWise(from, to) ? ["wise_lane_b_gap"] as const : [])],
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
    return resultOf(run);
  },
})))));

// C. One LHV movement reported by both LHV sources with booking dates `gap`
//    days apart (LHV MCP JSON and a CAMT file of the same account).
const crossSourceProbes: Probe[] = (["lhv_mcp_first", "camt_first"] as const).flatMap(order => GAPS.map(gap => ({
  id: `cross-source lhvB ${order} skew ${gap}`,
  gap,
  policies: ["cross_source_settlement", "camt_lane_b", "camt_posting_scan"],
  async run() {
    const run = newRun(this.id, [LHV_B, LHV_A]);
    const out = leg(LHV_B, FRIDAY, -300, LHV_A);
    const skewed: Leg = { ...out, date: addDays(FRIDAY, gap) };
    const inc = leg(LHV_A, FRIDAY, 300, LHV_B);
    const reports: Array<[Leg, LhvFormat]> = order === "lhv_mcp_first" ? [[out, "lhv_mcp"], [skewed, "camt"]] : [[skewed, "camt"], [out, "lhv_mcp"]];
    for (const [report, format] of reports) await run.importStatement(LHV_B, [report], single(report), format);
    await run.importStatement(LHV_A, [inc], single(inc));
    await run.finish();
    return resultOf(run);
  },
})));

// D. The Wise side entered by hand as a bank row (no WISE: tag) dated on the
//    other leg's date and confirmed against LHV; the Wise CSV row is `gap`
//    days away from it.
const manualWiseRowProbes: Probe[] = ([[LHV_A, WISE], [WISE, LHV_A]] as Array<[WorldBank, WorldBank]>).flatMap(([from, to]) => [MONDAY, FRIDAY].flatMap(start => GAPS.map(gap => ({
  id: `manual-wise-row ${from.key}->${to.key} ${DAY_NAME[start]}+${gap}`,
  gap,
  policies: ["wise_same_movement", "wise_lane_b_gap", "camt_lane_b", "camt_posting_scan"],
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
    return resultOf(run);
  },
}))));

// E. A Wise activity card payment (fileless import_wise_transactions) with an
//    untagged hand-entered row of the same EUR amount on the Wise account,
//    `gap` days before or after the booking date (wise/executor.ts
//    manualLookalikes: ±WISE_MANUAL_LOOKALIKE_WINDOW_DAYS → wise_possible_manual_duplicate).
const ACTIVITY_DATE = "2026-01-21";
const wiseActivityProbes: Probe[] = (["before", "after"] as const).flatMap(side => GAPS.map(gap => ({
  id: `wise-activity lookalike ${side} ${gap}`,
  gap,
  policies: ["wise_manual_lookalike"],
  async run() {
    const run = newRun(this.id, [WISE_EUR, LHV_A]);
    const world = run.world;
    // The card payment is the movement; its Wise ID names it in the import's answer.
    const card: Leg = { id: 125, wisePrefix: "CARD_TRANSACTION", bank: WISE_EUR, date: ACTIVITY_DATE, amount: -45, counterparty: { name: "Shop" }, text: "Card payment" };
    world.truth.set(card.id, card);
    const rowDate = addDays(ACTIVITY_DATE, side === "before" ? -gap : gap);
    world.ledger.seedManualBankRow({ dimensionId: WISE_EUR.dimensionId, date: rowDate, amount: -45, counterDimensionId: LHV_A.dimensionId, description: "Card payment" });
    const response = await world.wise({ accounts_dimensions_id: WISE_EUR.dimensionId, wise_activity: {
      companyName: COMPANY, profileId: 1, balanceId: 2, date_from: "2026-01-01", date_to: "2026-01-31", incomingIds: [], outgoingIds: ["paid="],
      activities: [{
        id: "paid=", status: "COMPLETED", type: "CARD_PAYMENT", title: "Paid <strong>Shop</strong>", resource: { type: "CARD_TRANSACTION", id: "125" },
        visibleOn: `${ACTIVITY_DATE}T10:00:00Z`, primaryAmount: "45 EUR",
        verified: { wise_id: "CARD_TRANSACTION-125", amount_eur: "45.00", booking_date: ACTIVITY_DATE, counterparty: "Shop", direction: "OUT",
          fee_free_third_party_settled_on_balance: true },
      }],
    } });
    const text = response.content[0]!.text;
    const decision = response.isError
      ? `error ${/^code: (\S+)$/m.exec(text)?.[1] ?? "uncoded"}: ${/\((wise_[a-z_]+)\) of CARD_TRANSACTION-125/.exec(text)?.[1] ?? "no hold code"}`
      : `drafts ${/^drafts\[(\d+)\]/m.exec(text)?.[1] ?? "0"}, plan ${/^plan_handle: /m.test(text) ? "issued" : "none"}`;
    run.decisions.push(`wise activity, row ${rowDate}: ${decision}`);
    run.checkMovements();
    return resultOf(run);
  },
})));

// F. An independent outgoing CAMT payment (not an own transfer) and a manual
//    bank-to-expense GENERAL journal of the same amount on the same bank
//    dimension, `gap` days before or after it: only the CAMT posting scan
//    (±CAMT_POSTING_SCAN_WINDOW_DAYS) can hold the row (Astra round 3, D1).
//    Reconcile never names a non-transfer row, so the runner's "PROJECT row
//    left unbooked but not named by reconcile" check (an own-transfer rule)
//    does not apply to it; every other invariant does.
const RECONCILE_UNNAMED = /\bI3: PROJECT row \d+ \(.*\) is left unbooked but the reconcile dry run does not name it$/;
const postingScanProbes: Probe[] = (["before", "after"] as const).flatMap(side => GAPS.map(gap => ({
  id: `posting-scan payment lhvA expense journal ${side} ${gap}`,
  gap,
  policies: ["camt_posting_scan"],
  async run() {
    const run = newRun(this.id, [LHV_A, LHV_B]);
    const payment: Leg = { id: nextLegId++, bank: LHV_A, date: MONDAY, amount: -400, counterparty: { name: "Tarnija OÜ", iban: "EE382200221020145685" }, text: "Arve 123 tasumine" };
    run.world.ledger.seedManualJournal({
      date: addDays(MONDAY, side === "before" ? -gap : gap),
      title: "Kontorikulu",
      postings: [
        { accounts_id: 5000, accounts_dimensions_id: null, type: "D", amount: 400 },
        { accounts_id: 1020, accounts_dimensions_id: LHV_A.dimensionId, type: "C", amount: 400 },
      ],
    });
    await run.importStatement(LHV_A, [payment], single(payment));
    await run.finish();
    return { ...resultOf(run), violations: run.violations.filter(violation => !RECONCILE_UNNAMED.test(violation)) };
  },
})));

const PROBES = [...pairProbes, ...journalProbes, ...crossSourceProbes, ...manualWiseRowProbes, ...wiseActivityProbes, ...postingScanProbes];

/** Cell id → its decisions (window-gap-sweep.expected.json; regenerate only for a reviewed behaviour change). */
const EXPECTED_FILE = new URL("./window-gap-sweep.expected.json", import.meta.url);
const EXPECTED = JSON.parse(readFileSync(EXPECTED_FILE, "utf8")) as Record<string, string[]>;
// SCENARIO_GOLDEN_UPDATE=1 adds the decisions of a new cell (never rewrites an existing one).
const UPDATE = process.env.SCENARIO_GOLDEN_UPDATE === "1";
afterAll(() => {
  if (!UPDATE) return;
  const lines = Object.entries(EXPECTED).map(([id, decisions]) => `  ${JSON.stringify(id)}: [${decisions.map(decision => JSON.stringify(decision)).join(", ")}]`);
  writeFileSync(EXPECTED_FILE, `{\n${lines.join(",\n")}\n}\n`);
});

/** The banks whose statement closing balance (the truth through February) the production check reports out of tolerance. */
async function closingBalanceFlags(world: World): Promise<string[]> {
  const rulesDir = mkdtempSync(join(tmpdir(), "sweep-balance-"));
  const previous = process.env.EARVELDAJA_RULES_DIR;
  process.env.EARVELDAJA_RULES_DIR = rulesDir;
  try {
    world.ledger.api.journals.invalidateListCache();
    world.ledger.api.transactions.invalidateListCache();
    const flagged: string[] = [];
    for (const bank of world.banks) {
      const closing = truthBalance(world, bank, "2026-02-28");
      const check = await checkStatementClosingBalance(world.ledger.api, {
        dimensionId: bank.dimensionId, accountId: 1020, fallbackDate: "2026-02-28",
        closing: { amount: Math.abs(closing), direction: closing < 0 ? "DBIT" : "CRDT", date: "2026-02-28", currency: "EUR" },
      });
      if (check.within_tolerance === false) flagged.push(bank.key);
    }
    return flagged;
  } finally {
    if (previous === undefined) delete process.env.EARVELDAJA_RULES_DIR;
    else process.env.EARVELDAJA_RULES_DIR = previous;
    rmSync(rulesDir, { recursive: true, force: true });
  }
}

describe("window gap sweep (gaps 0..8 per policy)", () => {
  it("every probe names only policies of the window table, and every known gap is a probe", () => {
    for (const probe of PROBES) for (const policy of probe.policies) expect(EVIDENCE_POLICIES).toHaveProperty(policy);
    const ids = new Set(PROBES.map(probe => probe.id));
    expect(ids.size).toBe(PROBES.length);
    expect(Object.keys(KNOWN_GAPS).filter(id => !ids.has(id))).toEqual([]);
    expect([...OUTSIDE_THREAT_MODEL].filter(id => !ids.has(id))).toEqual([]);
    expect(OUTSIDE_THREAT_MODEL.size).toBe(32);
    // Only gap-8 cells (beyond every 7-day window) are outside the threat model.
    for (const id of OUTSIDE_THREAT_MODEL) expect(PROBES.find(probe => probe.id === id)!.gap, id).toBe(8);
  });

  it("the probes sweep exactly the policies the boundary registry assigns to this file", () => {
    expect([...new Set(PROBES.flatMap(probe => probe.policies))].sort()).toEqual(HARNESSED);
  });

  it("every swept policy is probed at every gap 0..8", () => {
    const gaps = new Map<EvidencePolicyName, Set<number>>();
    for (const probe of PROBES) for (const policy of probe.policies) (gaps.get(policy) ?? gaps.set(policy, new Set()).get(policy)!).add(probe.gap);
    for (const [policy, seen] of gaps) expect([...seen].sort((a, b) => a - b), policy).toEqual(GAPS);
  });

  it("the Wise policies are probed only on routes with a Wise account", () => {
    for (const probe of PROBES) {
      if (probe.policies.some(policy => policy.startsWith("wise_"))) expect(probe.id, probe.id).toMatch(/wise/);
    }
  });

  it("the expected decisions name exactly the probes", () => {
    expect(Object.keys(EXPECTED).sort()).toEqual(PROBES.map(probe => probe.id).sort());
  });

  // S8: each policy moved one unit wider and one unit narrower must change the
  // decisions or the per-movement outcome of some probe tagged with it, and that
  // probe's moved run must read the policy's export (assertBoundaryReached).
  // A cell's unmoved result is its expected decisions and its stated outcome.
  const asBoundaryProbe = (probe: Probe, direction: "widen" | "narrow"): BoundaryProbe => ({
    id: probe.id,
    direction,
    expected: { decisions: EXPECTED[probe.id], outcome: stableJson(golden.expectedOutcome(probe.id)) },
    async run() {
      const result = await probe.run();
      return { decisions: result.decisions, outcome: stableJson(result.outcome) };
    },
  });
  it.each(HARNESSED)("policy %s: widened and narrowed one unit, a probe's decision changes through it", async policy => {
    const { value, unit } = EVIDENCE_POLICIES[policy];
    const tagged = PROBES.filter(probe => probe.policies.includes(policy));
    for (const probe of tagged) {
      expect(Object.hasOwn(EXPECTED, probe.id), `${probe.id} has no expected decisions`).toBe(true);
      expect(golden.expectedOutcome(probe.id), `${probe.id} has no stated per-movement outcome`).toBeDefined();
    }
    // Cells nearest the gap the move flips run first (a business-day window
    // flips up to two weekend days further out in calendar days).
    const slack = unit === "business_days" ? 1 : 0;
    const nearest = (target: number, direction: "widen" | "narrow") => [...tagged]
      .sort((left, right) => Math.abs(left.gap - target) - Math.abs(right.gap - target))
      .map(probe => asBoundaryProbe(probe, direction));
    const reach = await assertBoundaryReached(EVIDENCE_POLICIES, windows, policy, [
      ...nearest(value + 1 + slack, "widen"),
      ...nearest(value + slack, "narrow"),
    ]);
    expect(reach.widened.to).toBeGreaterThan(value);
    if (reach.narrowed === "floor") expect(value).toBe(0);
    else expect(reach.narrowed.to).toBeLessThan(value);
  }, 600_000);

  // The zero-day floor (BOUNDARY_REGISTRY.reconcile_wide_leg_exact_date.floor):
  // the narrow move would be −1, which the harness skips only with this proof
  // that −1 decides exactly as 0.
  it("reconcile_wide_leg_exact_date: narrowed to −1 it decides exactly as 0 (the booking-guard clamp)", async () => {
    const policy = "reconcile_wide_leg_exact_date";
    const exportName = "RECONCILE_WIDE_LEG_EXACT_DATE_GAP_DAYS";
    expect(EVIDENCE_POLICIES[policy].value).toBe(0);
    // 1. Its one read site hands it to the booking guard as maxGapDays.
    const src = new URL("../", import.meta.url);
    const readers = moduleFiles(src.pathname, ".ts").filter(file => file !== "ledger-evidence/windows.ts" &&
      readFileSync(new URL(file, src), "utf8").includes(exportName));
    expect(readers).toEqual(["banking/reconciliation/executor.ts"]);
    const executor = readFileSync(new URL("banking/reconciliation/executor.ts", src), "utf8");
    expect(executor.match(new RegExp(`\\b${exportName}\\b`, "g"))).toHaveLength(2); // the import and the one use
    expect(executor).toContain(`maxGapDays: ${exportName},`);
    // 2. The guard's date windows (every read of maxGapDays goes through them) are the same at −1 and 0.
    for (let day = 0; day < 14; day++) {
      for (const transferLegWindow of [false, true]) {
        const query = (maxGapDays: number) => ({ sourceDim: 100, targetDim: 110, amount: 400, date: addDays(MONDAY, day), maxGapDays, transferLegWindow, reference: null });
        expect(interAccountLaneBDates(new Map(), query(-1))).toEqual(interAccountLaneBDates(new Map(), query(0)));
      }
    }
    // 3. Every probe tagged with it decides at −1 as stated for 0 (decisions and per-movement outcome); the −1 reaches the site.
    const tagged = PROBES.filter(probe => probe.policies.includes(policy));
    expect(tagged.length).toBeGreaterThan(100);
    const reading: string[] = [];
    for (const probe of tagged) {
      windows.reads.clear();
      windows.overrides.set(exportName, -1);
      const result = await probe.run().finally(() => windows.overrides.clear());
      if (windows.reads.has(exportName)) reading.push(probe.id);
      expect(result.decisions, probe.id).toEqual(EXPECTED[probe.id]);
      expect(stableJson(result.outcome), probe.id).toBe(stableJson(golden.expectedOutcome(probe.id)));
    }
    // The wide-pair search reads it (50 of the 144 cells today): the −1 did reach the site.
    expect(reading.length, "no probe reads the moved value").toBeGreaterThan(0);
  }, 600_000);

  // Astra round 3 (R3): a non-transfer CAMT payment beside a same-amount
  // expense journal is held at gaps 0–1 and created at 2; widening
  // camt_posting_scan to 2 holds the gap-2 cell (and so fails the cell test).
  it("R3: the posting-scan probe holds at gaps 0-1, creates at 2, and a scan widened to 2 holds the gap-2 cell", async () => {
    const firstImport = (id: string) => EXPECTED[id]![0];
    for (const side of ["before", "after"]) {
      for (const gap of [0, 1]) expect(firstImport(`posting-scan payment lhvA expense journal ${side} ${gap}`)).toBe("first lhvA: create 0, skip [camt_journal_posting_review], errors 0");
      expect(firstImport(`posting-scan payment lhvA expense journal ${side} 2`)).toBe("first lhvA: create 1, skip [], errors 0");
    }
    const gapTwo = PROBES.filter(probe => /^posting-scan .* 2$/.test(probe.id));
    expect(gapTwo).toHaveLength(2);
    expect(EVIDENCE_POLICIES.camt_posting_scan.value).toBe(1);
    for (const probe of gapTwo) {
      windows.overrides.set("CAMT_POSTING_SCAN_WINDOW_DAYS", 2);
      const widened = await probe.run().finally(() => windows.overrides.clear());
      expect(widened.decisions[0]).toBe("first lhvA: create 0, skip [camt_journal_posting_review], errors 0");
      expect(widened.decisions).not.toEqual(EXPECTED[probe.id]);
    }
  }, 120_000);

  it("the closing-balance check is quiet on a clean cell and flags its gap-8 neighbour", async () => {
    const run = async (id: string) => PROBES.find(probe => probe.id === id)!.run();
    expect(await closingBalanceFlags((await run("pair lhvA->lhvB Mon+7")).world)).toEqual([]);
    expect(await closingBalanceFlags((await run("pair lhvA->lhvB Mon+8")).world)).toEqual(["lhvA", "lhvB"]);
  }, 60_000);

  it.each(PROBES.map(probe => [probe.id, probe] as const))("%s", async (id, probe) => {
    cellGolden = golden;
    const run = await probe.run().finally(() => { cellGolden = undefined; });
    if (UPDATE && !Object.hasOwn(EXPECTED, id)) EXPECTED[id] = [...run.decisions];
    const known = KNOWN_GAPS[id];
    if (OUTSIDE_THREAT_MODEL.has(id)) {
      // Booked twice: only the balance invariant breaks, and the statement closing-balance check sees it.
      expect(run.violations.length, `${id} is listed outside the threat model but books correctly now: drop it from OUTSIDE_THREAT_MODEL`).toBeGreaterThan(0);
      for (const violation of run.violations) expect(violation).toMatch(/\] I1: \w+: booked -?[\d.]+ EUR, true movements -?[\d.]+ EUR/);
      expect(await closingBalanceFlags(run.world), `${id}: the statement closing-balance check does not flag the double booking`).not.toEqual([]);
    } else if (known === undefined) expect(run.violations.join("\n")).toBe("");
    else expect(run.violations, `known gap ${known} (${FINDINGS}) no longer breaks an invariant: move it out of KNOWN_GAPS`).not.toEqual([]);
    expect(run.decisions).toEqual(EXPECTED[id]);
  });
});
