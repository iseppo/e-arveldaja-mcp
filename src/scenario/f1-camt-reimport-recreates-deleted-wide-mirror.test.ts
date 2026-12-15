// Regression test for scenario finding F1 (2026-12-15, .omc/research/root-cause-2026-12-15/
// scenario-findings/FINDINGS.md): one transfer-leg window of 2 business days.
import { afterAll, expect, it, vi } from "vitest";
import { ScenarioRun } from "../__fixtures__/bank-scenario-runner.js";
import { COMPANY, createWorld, LHV_A, LHV_B, type Leg } from "../__fixtures__/bank-scenario-world.js";
import { booked, deletedMirror, MovementGolden } from "../__fixtures__/scenario-movements.js";

vi.mock("../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));

const golden = new MovementGolden(new URL("./f1-camt-reimport-recreates-deleted-wide-mirror.movements.json", import.meta.url));
afterAll(() => golden.flush());

it("re-importing a CAMT file after reconcile paired a Fri → Mon transfer creates nothing", async () => {
  const world = createWorld([LHV_B, LHV_A]);
  process.env.EARVELDAJA_ALLOWED_PATHS = world.folder;
  const run = new ScenarioRun(world, "F1", { golden });
  const out: Leg = { id: 1, bank: LHV_B, date: "2026-01-23", amount: -500, counterparty: { name: COMPANY, iban: LHV_A.iban }, text: "Oma kontode vaheline ülekanne" };
  const inc: Leg = { id: 2, bank: LHV_A, date: "2026-01-26", amount: 500, counterparty: { name: COMPANY, iban: LHV_B.iban }, text: "Oma kontode vaheline ülekanne" };
  run.declare(
    [out, [booked(LHV_A.dimensionId)], ["would_create"]],
    // Re-import: the deleted Monday mirror is held (its journal is the Friday leg's registration), not created again.
    [inc, [deletedMirror("own")], name => ["camt_journal_review", "hold:camt_journal_transfer_leg_review", `journal_ids J:reg(tx:${name(out)})`, "skipped"]],
  );
  await run.importStatement(LHV_B, [out], { from: out.date, to: out.date }, "lhv_mcp"); // LHV MCP JSON
  const camt = await run.importStatement(LHV_A, [inc], { from: inc.date, to: inc.date }, "camt");
  await run.reconcile(); // pairs (1 business day), confirms the outgoing leg, deletes the CAMT incoming mirror
  expect(world.ledger.liveTransactions().map(row => row.status)).toEqual(["CONFIRMED"]);
  await run.reimport(camt); // the same CAMT file again: the Monday row is held for review, not created
  run.checkMovements();
  expect(run.violations).toEqual([]);
});
