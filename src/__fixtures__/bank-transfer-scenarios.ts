import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ScenarioRun } from "./bank-scenario-runner.js";
import type { MovementGolden } from "./scenario-movements.js";
import { addDays, COMPANY, createWorld, LHV_B, type Leg, type LhvFormat, type WorldBank } from "./bank-scenario-world.js";

// Shared by the bank-transfer scenario files in src/scenario/: bank-transfer-scenarios.test.ts
// (the fee, twin, hand-journal, overlap, invariant-check and same-amount groups) and
// bank-transfer-pair-<from>-to-<to>.test.ts (one file per route of the one-pair matrix). They were one
// file; the tests of a file run one after another, so it was split to let vitest run the parts in
// parallel. Every file keeps its own `new MovementGolden(...)` on the one bank-transfer-scenarios.movements.json
// (movement-coverage.test.ts reads it from the file's source).

/** Restores EARVELDAJA_ALLOWED_PATHS after each test of the calling file (newScenarioRun points it at the run's folder). */
export function restoreAllowedPathsAfterEach(): void {
  let previousAllowed: string | undefined;
  beforeEach(() => { previousAllowed = process.env.EARVELDAJA_ALLOWED_PATHS; });
  afterEach(() => {
    if (previousAllowed === undefined) delete process.env.EARVELDAJA_ALLOWED_PATHS;
    else process.env.EARVELDAJA_ALLOWED_PATHS = previousAllowed;
  });
}

// Last-import decisions, as the tests declare them.
export const SKIPPED = ["skipped"];
export const duplicateOf = (leg: Leg) => (name: (leg: Leg) => string) => [`duplicate_transaction_ids tx:${name(leg)}`, "skipped"];
export const coveredByRegistrationOf = (leg: Leg, ...codes: string[]) => (name: (leg: Leg) => string) =>
  [...codes, `journal_ids J:reg(tx:${name(leg)})`, "skipped"];

let nextLegId = 1;
export const newLegId = () => nextLegId++;
export function transfer(from: WorldBank, to: WorldBank, outDate: string, inDate: string, amount: number, options: { inFee?: number; outFee?: number } = {}): [Leg, Leg] {
  const out: Leg = { id: nextLegId++, bank: from, date: outDate, amount: -amount, ...(options.outFee ? { fee: options.outFee } : {}), counterparty: { name: COMPANY, iban: to.iban }, text: "Oma kontode vaheline ülekanne" };
  const incoming: Leg = { id: nextLegId++, bank: to, date: inDate, amount: amount - (options.inFee ?? 0), ...(options.inFee ? { fee: options.inFee } : {}), counterparty: { name: COMPANY, iban: from.iban }, text: "Oma kontode vaheline ülekanne" };
  return [out, incoming];
}

export function newScenarioRun(golden: MovementGolden, label: string, banks: WorldBank[]) {
  const world = createWorld(banks);
  process.env.EARVELDAJA_ALLOWED_PATHS = world.folder;
  return new ScenarioRun(world, label, { golden });
}

export const period = (legs: Leg[]) => {
  const dates = legs.map(leg => leg.date).sort();
  return { from: dates[0]!, to: dates[dates.length - 1]! };
};

export const lhvFormatOf = (bank: WorldBank): LhvFormat => bank.key === LHV_B.key ? "lhv_mcp" : "camt";

export async function importLeg(run: ScenarioRun, leg: Leg) {
  await run.importStatement(leg.bank, [leg], period([leg]), lhvFormatOf(leg.bank));
}

// Monday, Thursday and Friday starts: gaps 0..7 cross one or two weekends.
const START_DATES = ["2026-01-19", "2026-01-22", "2026-01-23"];
const GAPS = [0, 1, 2, 3, 4, 5, 6, 7];

/** The one-pair matrix of one route (3 starts × 8 gaps × 2 import orders), one file per route. */
export function definePairMatrix(golden: MovementGolden, from: WorldBank, to: WorldBank): void {
  const pairCases = START_DATES.flatMap(start => GAPS.flatMap(gap =>
    (["out_first", "in_first"] as const).map(order => ({ from, to, start, gap, order }))));

  describe("own-account transfer, one pair, leg gap 0..7 days", () => {
    it.each(pairCases)("$from.key → $to.key, out $start, gap $gap, $order", async ({ from, to, start, gap, order }) => {
      const run = newScenarioRun(golden, `${from.key}->${to.key} ${start}+${gap} ${order}`, [from, to]);
      const [out, inc] = transfer(from, to, start, addDays(start, gap), 500);
      for (const leg of order === "out_first" ? [out, inc] : [inc, out]) await importLeg(run, leg);
      await run.finish();
      expect(run.violations).toEqual([]);
    });
  });
}
