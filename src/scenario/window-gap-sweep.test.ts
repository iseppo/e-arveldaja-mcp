import { readFileSync } from "node:fs";
import { afterAll, describe, expect, it, vi } from "vitest";
import { assertBoundaryReached, BOUNDARY_REGISTRY, type BoundaryProbe } from "../__fixtures__/boundary-mutation.js";
import { MovementGolden, stableJson } from "../__fixtures__/scenario-movements.js";
import { addDays } from "../__fixtures__/bank-scenario-world.js";
import {
  closingBalanceFlags, EXPECTED, GAPS, KNOWN_GAPS, MONDAY, OUTSIDE_THREAT_MODEL, PROBES, restoreAllowedPathsAfterEach, type Probe,
} from "../__fixtures__/window-gap-sweep-probes.js";
import { EVIDENCE_POLICIES, type EvidencePolicyName } from "../ledger-evidence/windows.js";
import { interAccountLaneBDates } from "../booking-guard.js";
import { moduleFiles } from "../../scripts/architecture-ast.js";

// The scenario gap sweep's checks that need the whole probe list: the meta checks
// (every swept policy is probed at every gap 0..8, KNOWN_GAPS / OUTSIDE_THREAT_MODEL
// consistency, the expected decisions name the probes), the boundary moves
// (each harnessed policy widened and narrowed one unit; the reconcile_wide_leg_exact_date
// floor proof; R3) and the closing-balance check. The sweep itself, its probes and its
// header comment are in __fixtures__/window-gap-sweep-probes.ts; the cells run in
// window-gap-sweep-{pair-wise,pair-lhv,journal,other}.test.ts.

vi.mock("../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));

// Each cell's per-movement outcome (window-gap-sweep.movements.json), stated
// before the run; the boundary checks compare it.
const golden = new MovementGolden(new URL("./window-gap-sweep.movements.json", import.meta.url));
afterAll(() => golden.flush());

// The window table, with every named window export a getter that honours an
// override (empty except inside the boundary checks below) and records its
// reads, so a test can move one policy's window and see which probe's decision
// changes because of it. The production sites read the exports at each call.
const windows = vi.hoisted(() => ({ overrides: new Map<string, number>(), reads: new Set<string>() }));
vi.mock("../ledger-evidence/windows.js", async importOriginal =>
  (await import("../__fixtures__/boundary-mutation.js")).trackedWindows(await importOriginal(), windows));

restoreAllowedPathsAfterEach();

/** The policies this file moves both ways (the boundary registry's entries for it). */
const HARNESSED = (Object.keys(BOUNDARY_REGISTRY) as EvidencePolicyName[])
  .filter(policy => (BOUNDARY_REGISTRY[policy] as { harness?: string }).harness === "scenario/window-gap-sweep.test.ts").sort();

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
});
