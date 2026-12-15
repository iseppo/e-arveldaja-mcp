// Regression test for scenario finding F2 (2026-12-15, .omc/research/root-cause-2026-12-15/
// scenario-findings/FINDINGS.md): one transfer-leg window of 2 business days.
import { afterAll, expect, it, vi } from "vitest";
import { ScenarioRun } from "../__fixtures__/bank-scenario-runner.js";
import { COMPANY, createWorld, LHV_A, WISE, type Leg } from "../__fixtures__/bank-scenario-world.js";
import { MovementGolden } from "../__fixtures__/scenario-movements.js";

vi.mock("../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));

const golden = new MovementGolden(new URL("./f2-wise-confirms-leg-already-booked-by-friday-manual-journal.movements.json", import.meta.url));
afterAll(() => golden.flush());

it("a Fri → Mon LHV → Wise transfer booked by hand on Friday is not booked again by the Wise import", async () => {
  const world = createWorld([LHV_A, WISE]);
  process.env.EARVELDAJA_ALLOWED_PATHS = world.folder;
  const run = new ScenarioRun(world, "F2", { golden });
  // The owner booked the transfer by hand on the day the money left LHV.
  world.ledger.seedManualJournal({ date: "2026-01-23", postings: [
    { accounts_id: 1020, accounts_dimensions_id: WISE.dimensionId, type: "D", amount: 400 },
    { accounts_id: 1020, accounts_dimensions_id: LHV_A.dimensionId, type: "C", amount: 400 },
  ] });
  const out: Leg = { id: 1, bank: LHV_A, date: "2026-01-23", amount: -400, counterparty: { name: COMPANY, iban: WISE.iban }, text: "Oma kontode vaheline ülekanne" };
  const inc: Leg = { id: 2, bank: WISE, date: "2026-01-26", amount: 400, counterparty: { name: COMPANY, iban: LHV_A.iban }, text: "Oma kontode vaheline ülekanne" };
  run.declare(
    [out, [], ["journal_ids J:seed1", "skipped"]],
    [inc, [], ["candidate_journal_ids J:seed1", "required_acknowledgement_ids J:seed1", "skipped", "wise_transfer_journal_ambiguous"]],
  );
  await run.importStatement(LHV_A, [out], { from: out.date, to: out.date }); // CAMT: skipped, the journal covers it
  await run.importStatement(WISE, [inc], { from: inc.date, to: inc.date }); // Wise: the Monday leg is held for review (the Friday journal may be it), not booked again
  await run.finish();
  expect(run.violations).toEqual([]);
});
