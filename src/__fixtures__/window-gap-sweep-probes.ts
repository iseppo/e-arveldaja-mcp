import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ScenarioRun } from "./bank-scenario-runner.js";
import type { MovementGolden, MovementOutcome } from "./scenario-movements.js";
import { addDays, COMPANY, createWorld, LHV_A, LHV_B, truthBalance, WISE, type Leg, type LhvFormat, type World, type WorldBank } from "./bank-scenario-world.js";
import { checkStatementClosingBalance } from "../statement-balance-check.js";
import type { EvidencePolicyName } from "../ledger-evidence/windows.js";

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
//
// The sweep is split over files so vitest runs the parts in parallel (the tests
// of one file run one after another): this module holds the probes and their
// shared checks; window-gap-sweep.test.ts the checks that need the whole probe
// list (and the boundary moves); window-gap-sweep-{pair-wise,pair-lhv,journal,other}.test.ts
// run the cells of one probe family each (defineCellTests). Each file keeps its
// own `new MovementGolden(...)` on window-gap-sweep.movements.json.

/** Restores EARVELDAJA_ALLOWED_PATHS after each test of the calling file (newRun points it at the run's folder). */
export function restoreAllowedPathsAfterEach(): void {
  let previousAllowed: string | undefined;
  beforeEach(() => { previousAllowed = process.env.EARVELDAJA_ALLOWED_PATHS; });
  afterEach(() => {
    if (previousAllowed === undefined) delete process.env.EARVELDAJA_ALLOWED_PATHS;
    else process.env.EARVELDAJA_ALLOWED_PATHS = previousAllowed;
  });
}

const FINDINGS = ".omc/research/root-cause-2026-12-15/gap-sweep-2026-12-15.md";

/** Cell id → the finding it is (see FINDINGS). */
// Empty since 0.52.1: G1a (a reciprocal GENERAL journal booking the Wise leg
// more than 2 business days away) and G1b (the registration journal of an
// untagged row on the Wise dimension itself, beyond ±1 day) are held by the
// Wise import's ±7-day bank-posting duplicate scan (wiseTransferPostedNearby).
export const KNOWN_GAPS: Record<string, string> = {};

// Outside the threat model (owner decision 2026-12-16; docs/review-threat-model.md):
// one day past the 7-day windows nothing ties the records of one movement, and
// the movement is booked twice. Two own-transfer legs 8 calendar days apart are
// each booked one-sided by reconcile; a hand-booked transfer journal 8 days
// from a leg is booked again; a Wise leg 8 days from its hand-entered row is
// created again; one LHV movement reported by LHV MCP and CAMT 8 days apart is
// created twice. Not fixed. Each cell asserts today's decisions and that the
// statement closing-balance check (the only signal for these) flags the
// difference on at least one bank.
export const OUTSIDE_THREAT_MODEL = new Set([
  ...["lhvA->wise", "wise->lhvA", "lhvA->lhvB", "lhvB->lhvA"].flatMap(route => ["Mon", "Thu", "Fri"].map(day => `pair ${route} ${day}+8`)),
  ...["lhvA->wise", "wise->lhvA"].flatMap(route => ["Mon", "Fri"].map(day => `manual-wise-row ${route} ${day}+8`)),
  "cross-source lhvB lhv_mcp_first skew 8", "cross-source lhvB camt_first skew 8",
  // Except lhvA->lhvB with the journal on the out leg, which the CAMT import of lhvB holds.
  ...["lhvA->wise", "wise->lhvA", "lhvA->lhvB", "lhvB->lhvA"].flatMap(route => ["Mon", "Fri"].flatMap(day => ["out", "in"]
    .filter(on => !(route === "lhvA->lhvB" && on === "out")).map(on => `journal ${route} ${day}+8 on ${on}`))),
]);

export const GAPS = [0, 1, 2, 3, 4, 5, 6, 7, 8];
export const MONDAY = "2026-01-19";
const THURSDAY = "2026-01-22";
const FRIDAY = "2026-01-23";
const DAY_NAME: Record<string, string> = { [MONDAY]: "Mon", [THURSDAY]: "Thu", [FRIDAY]: "Fri" };
const ROUTES: Array<[WorldBank, WorldBank]> = [[LHV_A, WISE], [WISE, LHV_A], [LHV_A, LHV_B], [LHV_B, LHV_A]];
const hasWise = (...banks: WorldBank[]) => banks.some(bank => bank.key === WISE.key);
/** The Wise account as the activity import accepts it (an explicit EUR label). */
const WISE_EUR: WorldBank = { ...WISE, name: "Wise EUR" };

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

export interface ProbeResult {
  readonly world: World;
  readonly violations: readonly string[];
  readonly decisions: readonly string[];
  /** The per-movement outcome (the S6 decision of every leg). */
  readonly outcome: MovementOutcome;
}

export interface Probe {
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
const pairProbesOf = (routes: Array<[WorldBank, WorldBank]>): Probe[] => routes.flatMap(([from, to]) => [MONDAY, THURSDAY, FRIDAY].flatMap(start => GAPS.map(gap => ({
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
// The Wise routes and the LHV routes of the pair sweep run in separate files (window-gap-sweep-pair-*.test.ts).
export const pairWiseProbes = pairProbesOf(ROUTES.filter(([from, to]) => hasWise(from, to)));
export const pairLhvProbes = pairProbesOf(ROUTES.filter(([from, to]) => !hasWise(from, to)));

// B. The same transfer booked by hand first (a GENERAL journal dated on one
//    leg); the other leg lies `gap` days from the journal. A wide pair looks
//    for that journal on the other leg's exact date (reconcile_wide_leg_exact_date).
export const journalProbes: Probe[] = ROUTES.flatMap(([from, to]) => [MONDAY, FRIDAY].flatMap(start => (["out", "in"] as const).flatMap(journalOn => GAPS.map(gap => ({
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
export const crossSourceProbes: Probe[] = (["lhv_mcp_first", "camt_first"] as const).flatMap(order => GAPS.map(gap => ({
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
export const manualWiseRowProbes: Probe[] = ([[LHV_A, WISE], [WISE, LHV_A]] as Array<[WorldBank, WorldBank]>).flatMap(([from, to]) => [MONDAY, FRIDAY].flatMap(start => GAPS.map(gap => ({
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
export const wiseActivityProbes: Probe[] = (["before", "after"] as const).flatMap(side => GAPS.map(gap => ({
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
export const postingScanProbes: Probe[] = (["before", "after"] as const).flatMap(side => GAPS.map(gap => ({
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


export const PROBES = [...pairWiseProbes, ...pairLhvProbes, ...journalProbes, ...crossSourceProbes, ...manualWiseRowProbes, ...wiseActivityProbes, ...postingScanProbes];

/** Cell id → its decisions (window-gap-sweep.expected.json; regenerate only for a reviewed behaviour change). */
const EXPECTED_FILE = new URL("../scenario/window-gap-sweep.expected.json", import.meta.url);
export const EXPECTED = JSON.parse(readFileSync(EXPECTED_FILE, "utf8")) as Record<string, string[]>;
// SCENARIO_GOLDEN_UPDATE=1 adds the decisions of a new cell (never rewrites an existing one).
const UPDATE = process.env.SCENARIO_GOLDEN_UPDATE === "1";
/** In update mode, writes the cells this file added (call from afterAll of a file that runs cells); the cells other files added meanwhile are kept. */
export function flushExpectedDecisions(): void {
  if (!UPDATE) return;
  const merged = { ...JSON.parse(readFileSync(EXPECTED_FILE, "utf8")) as Record<string, string[]>, ...EXPECTED };
  const lines = Object.entries(merged).map(([id, decisions]) => `  ${JSON.stringify(id)}: [${decisions.map(decision => JSON.stringify(decision)).join(", ")}]`);
  writeFileSync(EXPECTED_FILE, `{\n${lines.join(",\n")}\n}\n`);
}

/** The banks whose statement closing balance (the truth through February) the production check reports out of tolerance. */
export async function closingBalanceFlags(world: World): Promise<string[]> {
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

/** The cell tests of `probes`: each runs its probe against `golden` and checks the invariants and the expected decisions. */
export function defineCellTests(golden: MovementGolden, probes: readonly Probe[]): void {
  describe("window gap sweep (gaps 0..8 per policy)", () => {
    it.each(probes.map(probe => [probe.id, probe] as const))("%s", async (id, probe) => {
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
}
