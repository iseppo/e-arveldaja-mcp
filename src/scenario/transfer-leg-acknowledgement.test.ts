// Owner exit for the `camt_journal_transfer_leg_review` hold (round 4, 2026-12-15):
// acknowledged_transfer_legs skips a held entry the owner confirmed is the
// transfer its one named journal already books. Per run, bound into the plan.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ScenarioRun, type DeclaredDecision } from "../__fixtures__/bank-scenario-runner.js";
import { COMPANY, createWorld, LHV_A, LHV_B, renderStatement, type Leg, type LhvFormat, type WorldBank } from "../__fixtures__/bank-scenario-world.js";
import { parseToolPayload } from "../__fixtures__/mcp-response.js";
import type { CamtImportFullPayload } from "../camt/presenter.js";
import type { CamtSkippedRow } from "../camt/types.js";
import type { ProcessCamt053Payload } from "../tools/camt-import.js";
import { booked, checkerMutants, deletedMirror, draft, MovementGolden, type RowDeclaration } from "../__fixtures__/scenario-movements.js";

vi.mock("../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));

let previousAllowed: string | undefined;
beforeEach(() => { previousAllowed = process.env.EARVELDAJA_ALLOWED_PATHS; });
afterEach(() => {
  if (previousAllowed === undefined) delete process.env.EARVELDAJA_ALLOWED_PATHS;
  else process.env.EARVELDAJA_ALLOWED_PATHS = previousAllowed;
});

const golden = new MovementGolden(new URL("./transfer-leg-acknowledgement.movements.json", import.meta.url));
afterAll(() => golden.flush());

const TEXT = "Oma kontode vaheline ülekanne";
function leg(id: number, bank: WorldBank, other: WorldBank, date: string, amount: number): Leg {
  return { id, bank, date, amount, counterparty: { name: COMPANY, iban: other.iban }, text: TEXT };
}

type Imported = Awaited<ReturnType<ScenarioRun["importStatement"]>>;

/** A full dry run of `source`, with optional extra arguments: its skipped rows. */
async function dryRunSkipped(run: ScenarioRun, source: Imported, extra: Record<string, unknown> = {}): Promise<CamtImportFullPayload> {
  const response = await run.world.camt({
    mode: "dry_run", file_path: source.file, accounts_dimensions_id: source.bank.dimensionId, detail: "full",
    ...(source.statementPeriod ? { statement_period: source.statementPeriod } : {}),
    ...extra,
  });
  expect(response.isError).toBeFalsy();
  return parseToolPayload<ProcessCamt053Payload<CamtImportFullPayload>>(response.content[0]!.text).result;
}

const rowOn = (payload: CamtImportFullPayload, date: string): CamtSkippedRow | undefined =>
  payload.execution.skipped.find(row => row.date === date);

type Declared = Array<[Leg, RowDeclaration[], DeclaredDecision]>;

/** The Friday leg confirmed against LHV A; its last import a duplicate of it (re-imported) or its only create. */
const friBooked = (fri: Leg, reimported = true): [Leg, RowDeclaration[], DeclaredDecision] =>
  [fri, [booked(LHV_A.dimensionId)], reimported ? name => [`duplicate_transaction_ids tx:${name(fri)}`, "skipped"] : ["would_create"]];
/** Held against the Friday leg's registration journal with `codes`. */
const heldOn = (fri: Leg, ...codes: string[]): DeclaredDecision => name => [...codes, `journal_ids J:reg(tx:${name(fri)})`, "skipped"];
const TRANSFER_LEG_HOLD = ["camt_journal_review", "hold:camt_journal_transfer_leg_review"];
const JOURNAL_CONFLICT = ["hold:camt_journal_conflict", "camt_journal_review"];

/**
 * Fri → Mon own transfer, out on B, in on A; reconcile keeps one leg and deletes the other statement's mirror.
 * `declared` states every leg's outcome before the tools run.
 */
async function reconciledWeekendPair(label: string, outFormat: LhvFormat, inFormat: LhvFormat, declared: (fri: Leg, mon: Leg) => Declared) {
  const world = createWorld([LHV_B, LHV_A]);
  process.env.EARVELDAJA_ALLOWED_PATHS = world.folder;
  const run = new ScenarioRun(world, label, { golden });
  const fri = leg(1, LHV_B, LHV_A, "2026-01-23", -500);
  const mon = leg(2, LHV_A, LHV_B, "2026-01-26", 500);
  run.declare(...declared(fri, mon));
  const outSource = await run.importStatement(LHV_B, [fri], { from: fri.date, to: fri.date }, outFormat);
  const inSource = await run.importStatement(LHV_A, [mon], { from: mon.date, to: mon.date }, inFormat);
  await run.reconcile();
  expect(world.ledger.liveTransactions().map(row => row.status)).toEqual(["CONFIRMED"]);
  return { run, world, fri, mon, outSource, inSource };
}

describe("acknowledged_transfer_legs", { timeout: 120_000 }, () => {
  it("a reconciled weekend pair: re-import holds the deleted mirror; with the acknowledgement it is skipped, nothing created", async () => {
    const { run, world, inSource } = await reconciledWeekendPair("ack weekend pair", "lhv_mcp", "camt", (fri, mon) => [
      friBooked(fri), [mon, [deletedMirror("own")], heldOn(fri, ...TRANSFER_LEG_HOLD)],
    ]);
    const held = await dryRunSkipped(run, inSource);
    const hold = rowOn(held, "2026-01-26")!;
    expect(hold.review_code).toBe("camt_journal_transfer_leg_review");
    const candidate = hold.transfer_leg_acknowledgement!;
    expect(candidate).toEqual({ movement_identity: hold.movement_identity, journal_id: hold.journal_ids![0] });
    expect(hold.review_note).toContain(`acknowledged_transfer_legs: [{ "movement_identity": "${candidate.movement_identity}", "journal_id": ${candidate.journal_id} }]`);

    await run.reimport(inSource); // held, nothing created
    const writes = world.ledger.writeCount();
    const ack = { acknowledged_transfer_legs: [candidate] };
    const acknowledged = await dryRunSkipped(run, inSource, ack);
    expect(rowOn(acknowledged, "2026-01-26")).toMatchObject({
      skip_code: "camt_transfer_leg_acknowledged", journal_ids: [candidate.journal_id], duplicate_transaction_ids: [],
    });
    expect(rowOn(acknowledged, "2026-01-26")!.review_code).toBeUndefined();
    expect(acknowledged.workflow.needs_review).toEqual([]);
    await run.reimport(inSource, ack); // I2: nothing created
    expect(world.ledger.writeCount()).toBe(writes);
    await run.finish();
    expect(run.violations).toEqual([]);
  });

  it("an LHV MCP mirror deleted by reconcile is acknowledged the same way", async () => {
    const { run, world, inSource } = await reconciledWeekendPair("ack lhv mcp mirror", "camt", "lhv_mcp", (fri, mon) => [
      friBooked(fri), [mon, [deletedMirror()], heldOn(fri, ...TRANSFER_LEG_HOLD)],
    ]);
    const held = await dryRunSkipped(run, inSource);
    const hold = rowOn(held, "2026-01-26")!;
    expect(hold.review_code).toBe("camt_journal_transfer_leg_review");
    const acknowledged = await dryRunSkipped(run, inSource, { acknowledged_transfer_legs: [hold.transfer_leg_acknowledgement!] });
    expect(rowOn(acknowledged, "2026-01-26")!.skip_code).toBe("camt_transfer_leg_acknowledged");
    const before = world.ledger.writeCount();
    await run.reimport(inSource, { acknowledged_transfer_legs: [hold.transfer_leg_acknowledgement!] });
    expect(world.ledger.writeCount()).toBe(before);
    await run.finish();
    expect(run.violations).toEqual([]);
  });

  it("with a new row to create, execute skips the acknowledged entry too, and the plan binds the acknowledgement", async () => {
    const rent: Leg = { id: 4, bank: LHV_A, date: "2026-01-27", amount: -120, counterparty: { name: "Landlord OÜ", iban: "EE382200221020145685" }, text: "Rent" };
    const { run, world, mon } = await reconciledWeekendPair("ack execute", "lhv_mcp", "camt", (fri, monday) => [
      friBooked(fri, false), [monday, [deletedMirror("own")], heldOn(fri, "skip:camt_transfer_leg_acknowledged")], [rent, [draft()], ["would_create"]],
    ]);
    const file = renderStatement(world, LHV_A, [mon, rent], { from: mon.date, to: rent.date }).file;
    const call = (extra: Record<string, unknown>) => world.camt({ file_path: file, accounts_dimensions_id: LHV_A.dimensionId, detail: "full", ...extra });
    const result = async (extra: Record<string, unknown>) =>
      parseToolPayload<ProcessCamt053Payload<CamtImportFullPayload>>((await call(extra)).content[0]!.text).result;
    const held = await result({ mode: "dry_run" });
    const ack = { acknowledged_transfer_legs: [rowOn(held, "2026-01-26")!.transfer_leg_acknowledgement!] };
    const planned = await result({ mode: "dry_run", ...ack });
    expect(planned.created_count).toBe(1);
    expect(rowOn(planned, "2026-01-26")!.skip_code).toBe("camt_transfer_leg_acknowledged");
    const before = world.ledger.liveTransactions().length;
    // The acknowledgement is bound into the plan: execute without it is refused, nothing written.
    const unbound = await call({ mode: "execute", plan_handle: planned.plan_handle });
    expect(unbound.content[0]!.text).toContain("plan_drift");
    expect(world.ledger.liveTransactions().length).toBe(before);
    const replanned = await result({ mode: "dry_run", ...ack });
    const executed = await result({ mode: "execute", plan_handle: replanned.plan_handle, ...ack });
    expect(executed.created_count).toBe(1);
    expect(rowOn(executed, "2026-01-26")!.skip_code).toBe("camt_transfer_leg_acknowledged");
    expect(world.ledger.liveTransactions().length).toBe(before + 1);
    run.checkMovements();
    expect(run.violations).toEqual([]);
  });

  it("an acknowledgement naming another journal leaves the entry held and says why", async () => {
    const { run, inSource } = await reconciledWeekendPair("ack wrong journal", "lhv_mcp", "camt", (fri, mon) => [
      friBooked(fri), [mon, [deletedMirror("own")], heldOn(fri, ...TRANSFER_LEG_HOLD)],
    ]);
    const hold = rowOn(await dryRunSkipped(run, inSource), "2026-01-26")!;
    const wrong = { movement_identity: hold.movement_identity!, journal_id: hold.journal_ids![0]! + 1 };
    const result = await dryRunSkipped(run, inSource, { acknowledged_transfer_legs: [wrong] });
    const row = rowOn(result, "2026-01-26")!;
    expect(row.review_code).toBe("camt_journal_transfer_leg_review");
    expect(row.transfer_leg_acknowledgement?.refused).toBe("transfer_leg_ack_journal_mismatch");
    expect(row.review_note).toContain("transfer_leg_ack_journal_mismatch");
    await run.reimport(inSource, { acknowledged_transfer_legs: [wrong] });
    await run.finish();
    expect(run.violations).toEqual([]);
  });

  it("two entries naming one journal: the acknowledgement is refused and both stay held", async () => {
    const tue = leg(3, LHV_A, LHV_B, "2026-01-27", 500); // a genuinely new transfer, no other leg imported
    const { run, world, mon } = await reconciledWeekendPair("ack two entries one journal", "lhv_mcp", "camt", (fri, monday) => [
      friBooked(fri), [monday, [deletedMirror("own")], heldOn(fri, ...TRANSFER_LEG_HOLD)], [tue, [], heldOn(fri, ...JOURNAL_CONFLICT)],
    ]);
    const both = await run.importStatement(LHV_A, [mon, tue], { from: mon.date, to: tue.date });
    const held = await dryRunSkipped(run, both);
    const monHold = rowOn(held, "2026-01-26")!;
    const tueHold = rowOn(held, "2026-01-27")!;
    expect(monHold.journal_ids).toEqual(tueHold.journal_ids);
    expect(monHold.transfer_leg_acknowledgement?.refused).toBe("transfer_leg_ack_journal_already_claimed");
    expect(monHold.review_note).toContain("cannot be acknowledged");
    const ack = { movement_identity: monHold.movement_identity!, journal_id: monHold.journal_ids![0]! };
    const result = await dryRunSkipped(run, both, { acknowledged_transfer_legs: [ack] });
    expect(rowOn(result, "2026-01-26")!.review_code).toBe("camt_journal_transfer_leg_review");
    expect(rowOn(result, "2026-01-27")!.review_code).toBeDefined();
    const before = world.ledger.liveTransactions().length;
    await run.reimport(both, { acknowledged_transfer_legs: [ack] });
    expect(world.ledger.liveTransactions().length).toBe(before);
    await run.finish();
    expect(run.violations).toEqual([]);
  });

  it("a date filter that leaves out a second entry naming the same journal refuses the acknowledgement", async () => {
    const tue = leg(3, LHV_A, LHV_B, "2026-01-27", 500);
    const { run, world, mon } = await reconciledWeekendPair("ack date filter", "lhv_mcp", "camt", (fri, monday) => [
      friBooked(fri, false), [monday, [deletedMirror("own")], heldOn(fri, ...TRANSFER_LEG_HOLD)], [tue, [], heldOn(fri, ...JOURNAL_CONFLICT)],
    ]);
    const file = renderStatement(world, LHV_A, [mon, tue], { from: mon.date, to: tue.date }).file;
    const result = async (extra: Record<string, unknown>) => parseToolPayload<ProcessCamt053Payload<CamtImportFullPayload>>((await world.camt({
      mode: "dry_run", file_path: file, accounts_dimensions_id: LHV_A.dimensionId, detail: "full", ...extra,
    })).content[0]!.text).result;
    const monOnly = { date_from: "2026-01-26", date_to: "2026-01-26" };
    const hold = rowOn(await result(monOnly), "2026-01-26")!;
    expect(hold.review_code).toBe("camt_journal_transfer_leg_review");
    expect(hold.transfer_leg_acknowledgement?.refused).toBe("transfer_leg_ack_date_filter_neighbour");
    expect(hold.review_note).toContain("cannot be acknowledged");
    const acked = await result({ ...monOnly, acknowledged_transfer_legs: [{ movement_identity: hold.movement_identity!, journal_id: hold.journal_ids![0]! }] });
    expect(rowOn(acked, "2026-01-26")!.review_code).toBe("camt_journal_transfer_leg_review");
    expect(acked.execution.skipped.some(row => row.skip_code === "camt_transfer_leg_acknowledged")).toBe(false);
    // The Tuesday entry alone still names the same journal: neither side may be quietly dropped.
    const tueOnly = await result({ date_from: "2026-01-27", date_to: "2026-01-27" });
    expect(rowOn(tueOnly, "2026-01-27")!.journal_ids).toEqual(hold.journal_ids);
    run.checkMovements();
    expect(run.violations).toEqual([]);
  });

  it("an acknowledgement for the Monday mirror does not touch a new Tuesday-only statement", async () => {
    const tue = leg(3, LHV_A, LHV_B, "2026-01-27", 500);
    const { run, world, inSource } = await reconciledWeekendPair("ack mon then new tue", "lhv_mcp", "camt", (fri, mon) => [
      friBooked(fri), [mon, [deletedMirror("own")], heldOn(fri, ...TRANSFER_LEG_HOLD)], [tue, [], heldOn(fri, ...TRANSFER_LEG_HOLD)],
    ]);
    const hold = rowOn(await dryRunSkipped(run, inSource), "2026-01-26")!;
    const ack = { acknowledged_transfer_legs: [hold.transfer_leg_acknowledgement!] };
    const tueSource = await run.importStatement(LHV_A, [tue], { from: tue.date, to: tue.date });
    const result = await dryRunSkipped(run, tueSource, ack);
    expect(result.execution.skipped.some(row => row.skip_code === "camt_transfer_leg_acknowledged")).toBe(false);
    expect(result.unused_transfer_leg_acknowledgements).toEqual([{ ...hold.transfer_leg_acknowledgement!, refused: "transfer_leg_ack_not_held" }]);
    const before = world.ledger.liveTransactions().length;
    await run.reimport(tueSource, ack); // Tuesday: held or created exactly as without the acknowledgement
    expect(world.ledger.liveTransactions().length).toBe(before);
    await run.finish();
    expect(run.violations).toEqual([]);
    // Astra EV2 MINOR: the unused acknowledgement names no row; it is kept as evidence of the leg whose movement
    // identity it carries, and finish() above required its mutants (journal moved, element dropped) to be killed.
    const standalone = checkerMutants(run.recording()).map(mutant => mutant.name).filter(name => /result\.unused_transfer_leg_acknowledgements\.0/.test(name));
    expect(standalone.some(name => /\.journal_id: 50001 → 50002$/.test(name))).toBe(true);
    expect(standalone.some(name => /unused_transfer_leg_acknowledgements\.0: dropped$/.test(name))).toBe(true);
  });
});
