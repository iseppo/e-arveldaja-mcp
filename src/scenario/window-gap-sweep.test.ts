import { readFileSync } from "node:fs";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ScenarioRun } from "../__fixtures__/bank-scenario-runner.js";
import { diffOutcome, MovementGolden, type MovementOutcome } from "../__fixtures__/scenario-movements.js";
import { addDays, COMPANY, createWorld, LHV_A, LHV_B, WISE, type Leg, type LhvFormat, type WorldBank } from "../__fixtures__/bank-scenario-world.js";
import { EVIDENCE_POLICIES, type EvidencePolicyName } from "../ledger-evidence/windows.js";

// Scenario gap sweep by policy name (refactor milestone 1, step D1; PLAN §6
// criterion 5). Each probe moves one date apart by 0..7 calendar days and runs
// the real import / reconcile tools against the fake ledger, checking the
// scenario invariants I1–I4 (bank-scenario-runner.ts) and the decisions of
// every cell (each dry run's creates, skips and codes, each reconcile round,
// the final ledger) against window-gap-sweep.expected.json. Result table and
// verdicts: .omc/research/root-cause-2026-12-15/gap-sweep-2026-12-15.md.
//
// Every policy of the window table is either probed at each gap 0..7 or
// listed in NOT_SWEPT with the reason; a policy added to the table without
// either fails.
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

// The window table, with every named window export readable through an
// override (empty except inside the reach check below), so a test can move one
// policy's window and see whether any probe's decision changes. The exports
// are getters: the production sites read them at each call.
const windowOverrides = vi.hoisted(() => new Map<string, number>());
vi.mock("../ledger-evidence/windows.js", async importOriginal => {
  const actual = await importOriginal<Record<string, unknown>>();
  const mocked: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(actual)) {
    Object.defineProperty(mocked, name, { enumerable: true, get: () => windowOverrides.has(name) ? windowOverrides.get(name) : value });
  }
  return mocked;
});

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

const GAPS = [0, 1, 2, 3, 4, 5, 6, 7];
const MONDAY = "2026-01-19";
const THURSDAY = "2026-01-22";
const FRIDAY = "2026-01-23";
const DAY_NAME: Record<string, string> = { [MONDAY]: "Mon", [THURSDAY]: "Thu", [FRIDAY]: "Fri" };
const ROUTES: Array<[WorldBank, WorldBank]> = [[LHV_A, WISE], [WISE, LHV_A], [LHV_A, LHV_B], [LHV_B, LHV_A]];
const hasWise = (...banks: WorldBank[]) => banks.some(bank => bank.key === WISE.key);
/** The Wise account as the activity import accepts it (an explicit EUR label). */
const WISE_EUR: WorldBank = { ...WISE, name: "Wise EUR" };

/** Policies no probe sweeps, with the reason (gap-sweep-2026-12-15.md, "Policies the sweep does not run"). */
const NOT_SWEPT: Partial<Record<EvidencePolicyName, string>> = {
  camt_identity_marker: "a journal carrying the row's own identity sits more than 1 day from it only if re-dated by hand: contrived, out of the threat model (PLAN §3.1); camt/journal-coverage.test.ts 19/19b pin the ±3 days",
  camt_own_transfer_settlement: "gates an owner acknowledgement, not an import decision (scenario/transfer-leg-acknowledgement.test.ts)",
  transfer_leg_ack_filter_neighbour: "gates an owner acknowledgement, not an import decision (scenario/transfer-leg-acknowledgement.test.ts)",
  confirm_transaction_lane_b_gap: "advisory (a warning or the opt-in block_on_duplicate of confirm_transaction): cannot break I1–I4 on its own",
  unconfirmed_duplicate: "advisory (a read-only suggestion): cannot break I1–I4 on its own",
  reconcile_max_date_gap_cap: "an input bound on max_date_gap, not a window",
  transfer_leg_calendar_bound: "a cap behind the business-day rule (booking-guard.ts): no date 7 calendar days away is within 2 business days, so the cap's value decides nothing; the reach check (narrowed to 6) changed no decision in the 224 transfer probes",
  wise_side_journal: "the world has no Wise fee legs and no probe moves a side journal on its own; the indexed side-journal check runs inside the A, B and D cells",
  bank_posting_amount_tolerance: "an amount window; the sweep moves dates",
  wise_invoice_payment: "invoice identity, not a cash movement (PLAN §1.1); the bank world has no invoices",
  purchase_prepayment: "invoice identity, not a cash movement (PLAN §1.1); the bank world has no invoices",
  purchase_invoice_same_amount: "invoice identity, not a cash movement (PLAN §1.1); the bank world has no invoices",
  purchase_invoice_same_amount_gross: "an amount window of invoice identity; the sweep moves dates",
  reading_indeterminate_marker: "document identity, not a cash movement (PLAN §1.1); the bank world has no documents",
  reading_indeterminate_marker_gross: "an amount window of document identity; the sweep moves dates",
  receipt_same_gross: "receipt identity, not a cash movement (PLAN §1.1); the bank world has no receipts",
  receipt_attachment_priority: "receipt identity, not a cash movement (PLAN §1.1); the bank world has no receipts",
  lightyear_legacy_distribution: "broker-order identity (PLAN §1.1); the bank world has no Lightyear statements",
  lightyear_cross_source_trade: "broker-order identity (PLAN §1.1); the bank world has no Lightyear statements",
  lightyear_cross_source_income_month: "broker-order identity (PLAN §1.1); the bank world has no Lightyear statements",
};
const TEXT = "Oma kontode vaheline ülekanne";

let nextLegId = 1;
function leg(bank: WorldBank, date: string, amount: number, other: WorldBank): Leg {
  return { id: nextLegId++, bank, date, amount, counterparty: { name: COMPANY, iban: other.iban }, text: TEXT };
}

const lhvFormatOf = (bank: WorldBank): LhvFormat => bank.key === LHV_B.key ? "lhv_mcp" : "camt";
const single = (one: Leg) => ({ from: one.date, to: one.date });

/** The golden of the cell being run (unset in the reach check, whose runs move a window). */
let cellGolden: MovementGolden | undefined;

function newRun(label: string, banks: WorldBank[]): ScenarioRun {
  const world = createWorld(banks);
  process.env.EARVELDAJA_ALLOWED_PATHS = world.folder;
  return new ScenarioRun(world, label, cellGolden ? { golden: cellGolden } : {});
}

interface ProbeResult {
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

const resultOf = (run: ScenarioRun): ProbeResult => ({ violations: run.violations, decisions: run.decisions, outcome: run.movements() });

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

/** Policy → the named window exports that carry its value (windows.ts `export const X = EVIDENCE_POLICIES.<policy>.value`). */
const WINDOW_EXPORTS = new Map<string, string[]>();
for (const match of readFileSync(new URL("../ledger-evidence/windows.ts", import.meta.url), "utf8")
  .matchAll(/^export const ([A-Z][A-Z0-9_]*) = EVIDENCE_POLICIES\.([a-z_]+)\.value;$/gm)) {
  WINDOW_EXPORTS.set(match[2]!, [...(WINDOW_EXPORTS.get(match[2]!) ?? []), match[1]!]);
}
/** Cell id → its decisions (window-gap-sweep.expected.json; regenerate only for a reviewed behaviour change). */
const EXPECTED = JSON.parse(readFileSync(new URL("./window-gap-sweep.expected.json", import.meta.url), "utf8")) as Record<string, string[]>;

describe("window gap sweep (gaps 0..7 per policy)", () => {
  it("every probe names only policies of the window table, and every known gap is a probe", () => {
    for (const probe of PROBES) for (const policy of probe.policies) expect(EVIDENCE_POLICIES).toHaveProperty(policy);
    const ids = new Set(PROBES.map(probe => probe.id));
    expect(ids.size).toBe(PROBES.length);
    expect(Object.keys(KNOWN_GAPS).filter(id => !ids.has(id))).toEqual([]);
  });

  it("every window policy is swept or listed as not swept with a reason, never both", () => {
    const swept = new Set(PROBES.flatMap(probe => probe.policies));
    for (const [policy, reason] of Object.entries(NOT_SWEPT)) {
      expect(swept.has(policy as EvidencePolicyName), `${policy} is swept and listed as not swept`).toBe(false);
      expect(reason.length, policy).toBeGreaterThan(0);
    }
    expect(Object.keys(EVIDENCE_POLICIES).filter(policy => !swept.has(policy as EvidencePolicyName) && !Object.hasOwn(NOT_SWEPT, policy))).toEqual([]);
  });

  it("every swept policy is probed at every gap 0..7", () => {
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

  // A policy tagged on a probe is covered only if some probe's candidate
  // reaches its check: moving the window one unit at its boundary (narrowed by
  // one, or widened from 0) must change some tagged probe's decisions. Probes
  // at the boundary gap run first; the first change ends the search.
  const SWEPT = [...new Set(PROBES.flatMap(probe => probe.policies))].sort();
  it.each(SWEPT)("policy %s: moving its window at the boundary changes a probe's decisions", async policy => {
    const { value } = EVIDENCE_POLICIES[policy];
    const exports = WINDOW_EXPORTS.get(policy) ?? [];
    expect(exports.length, `${policy} has no named window export to move`).toBeGreaterThan(0);
    const moved = value > 0 ? value - 1 : value + 1;
    const tagged = PROBES.filter(probe => probe.policies.includes(policy))
      .sort((left, right) => Math.abs(left.gap - value) - Math.abs(right.gap - value));
    let changed: string | undefined;
    for (const name of exports) windowOverrides.set(name, moved);
    try {
      for (const probe of tagged) {
        expect(Object.hasOwn(EXPECTED, probe.id), `${probe.id} has no expected decisions`).toBe(true);
        const result = await probe.run().catch((error: unknown) => ({ decisions: [`threw ${String(error)}`], outcome: undefined }));
        const stated = golden.expectedOutcome(probe.id);
        expect(stated, `${probe.id} has no stated per-movement outcome`).toBeDefined();
        const outcomeChanged = result.outcome === undefined || diffOutcome(stated!, result.outcome).length > 0;
        if (JSON.stringify(result.decisions) !== JSON.stringify(EXPECTED[probe.id]) || outcomeChanged) { changed = probe.id; break; }
      }
    } finally {
      windowOverrides.clear();
    }
    expect(changed, `${policy} ${value} → ${moved} changed no decision in ${tagged.length} probe(s): no candidate reaches its check`).toBeDefined();
  }, 120_000);

  it.each(PROBES.map(probe => [probe.id, probe] as const))("%s", async (id, probe) => {
    cellGolden = golden;
    const run = await probe.run().finally(() => { cellGolden = undefined; });
    const known = KNOWN_GAPS[id];
    if (known === undefined) expect(run.violations.join("\n")).toBe("");
    else expect(run.violations, `known gap ${known} (${FINDINGS}) no longer breaks an invariant: move it out of KNOWN_GAPS`).not.toEqual([]);
    expect(run.decisions).toEqual(EXPECTED[id]);
  });
});
