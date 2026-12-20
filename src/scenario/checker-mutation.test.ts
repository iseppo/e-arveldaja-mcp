import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isTrustedCamtDescriptionMetadata } from "../camt/duplicate-identity.js";
import { ScenarioRun, type DeclaredDecision } from "../__fixtures__/bank-scenario-runner.js";
import { COMPANY, createWorld, LHV_A, LHV_B, WISE, type Leg, type WorldBank } from "../__fixtures__/bank-scenario-world.js";
import {
  booked,
  checkerMutants,
  deletedMirror,
  diffOutcome,
  diffSummaries,
  draft,
  movement,
  movementOutcome,
  MovementGolden,
  summarizeMovements,
  type CheckerMutant,
  type MovementOutcome,
  type MovementSummary,
  type RowDeclaration,
  type ScenarioRecording,
} from "../__fixtures__/scenario-movements.js";

// Evidence-checks plan S7: the per-movement comparison of S6 is itself
// mutation-tested. After a clean run, checkerMutants() changes the recording
// one fact at a time (every body field of every write by the S5 operators, a
// swapped client, a DELETE on the other mirror, a dropped or skipped hold, a
// write repeated on a re-import, every reported fact); each mutant must make
// the comparison fail. Every scenario file runs this through
// ScenarioRun.finish() (0 survivors over src/scenario/); this file names the
// classes the plan requires, proves each is generated and killed, and proves
// that a weakened comparison lets them survive.

vi.mock("../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));

let previousAllowed: string | undefined;
beforeEach(() => { previousAllowed = process.env.EARVELDAJA_ALLOWED_PATHS; });
afterEach(() => {
  if (previousAllowed === undefined) delete process.env.EARVELDAJA_ALLOWED_PATHS;
  else process.env.EARVELDAJA_ALLOWED_PATHS = previousAllowed;
});

const golden = new MovementGolden(new URL("./checker-mutation.movements.json", import.meta.url));
afterAll(() => golden.flush());

const TEXT = "Oma kontode vaheline ülekanne";
const transferLeg = (id: number, bank: WorldBank, other: WorldBank, date: string, amount: number): Leg =>
  ({ id, bank, date, amount, counterparty: { name: COMPANY, iban: other.iban }, text: TEXT });
const duplicateOf = (leg: Leg): DeclaredDecision => name => [`duplicate_transaction_ids tx:${name(leg)}`, "skipped"];

interface Clean {
  run: ScenarioRun;
  rec: ScenarioRecording;
  stated: MovementOutcome;
  declared: Record<string, MovementSummary>;
}

/** Runs a scenario with its declarations, checks it is clean, and returns its recording. */
async function clean(label: string, banks: WorldBank[], declare: Array<[Leg, RowDeclaration[], DeclaredDecision]>, body: (run: ScenarioRun) => Promise<void>): Promise<Clean> {
  const world = createWorld(banks);
  process.env.EARVELDAJA_ALLOWED_PATHS = world.folder;
  const run = new ScenarioRun(world, label, { golden });
  run.declare(...declare);
  await body(run);
  await run.finish();
  expect(run.violations).toEqual([]);
  const rec = run.recording();
  const declared = Object.fromEntries(declare.map(([leg, rows, decision]) =>
    [run.legName(leg), movement(leg, run.legName(leg), rows, typeof decision === "function" ? decision(other => run.legName(other)) : decision)]));
  return { run, rec, stated: golden.expectedOutcome(label) ?? movementOutcome(rec), declared };
}

/** Mutants of `kind` (optionally whose name matches `name`); at least one must exist. */
function mutantsOf(rec: ScenarioRecording, kind: CheckerMutant["kind"], name?: RegExp): CheckerMutant[] {
  const found = checkerMutants(rec).filter(mutant => mutant.kind === kind && (name === undefined || name.test(mutant.name)));
  expect(found.length, `no ${kind} mutant${name ? ` matching ${String(name)}` : ""} was generated`).toBeGreaterThan(0);
  return found;
}

/** Mutants the golden comparison does not reject. */
const survivorsOfGolden = (scenario: Clean, mutants: CheckerMutant[]) =>
  mutants.filter(mutant => diffOutcome(scenario.stated, movementOutcome(mutant.rec())).length === 0).map(mutant => mutant.name);
/** Mutants the in-code declarations alone do not reject. */
const survivorsOfDeclarations = (scenario: Clean, mutants: CheckerMutant[]) =>
  mutants.filter(mutant => diffSummaries(scenario.declared, summarizeMovements(mutant.rec())).length === 0).map(mutant => mutant.name);

const counts: Record<string, Record<string, number>> = {};
function count(label: string, rec: ScenarioRecording): void {
  const byKind: Record<string, number> = {};
  for (const mutant of checkerMutants(rec)) byKind[mutant.kind] = (byKind[mutant.kind] ?? 0) + 1;
  counts[label] = byKind;
}
afterAll(() => {
  // The mutant counts per scenario and kind (plan S7: the test prints them).
  console.info(`checker mutants per scenario:\n${Object.entries(counts).map(([label, byKind]) => `  ${label}: ${JSON.stringify(byKind)}`).join("\n")}`);
});

describe("S7: one-fact changes of a clean run fail the per-movement comparison", { timeout: 120_000 }, () => {
  it("swapping the clients of two equal payments from two payers", async () => {
    const first: Leg = { id: 1, bank: LHV_A, date: "2026-01-21", amount: 150, counterparty: { name: "Maksja Üks OÜ", iban: "EE382200221020145685" }, text: "Arve 101" };
    const second: Leg = { id: 2, bank: LHV_A, date: "2026-01-21", amount: 150, counterparty: { name: "Maksja Kaks OÜ", iban: "EE342200221020145686" }, text: "Arve 102" };
    const scenario = await clean("two payers", [LHV_A], [
      [first, [draft("Maksja Üks OÜ")], duplicateOf(first)],
      [second, [draft("Maksja Kaks OÜ")], duplicateOf(second)],
    ], async run => {
      run.world.ledger.addClient("Maksja Üks OÜ");
      run.world.ledger.addClient("Maksja Kaks OÜ");
      await run.importStatement(LHV_A, [first, second], { from: first.date, to: first.date });
      run.seedBankIbans(first, second);
      // Astra EV2 A: a third client named like the first, written nowhere.
      run.world.ledger.addClient("Maksja Üks OÜ", "99999999");
    });
    count("two payers", scenario.rec);
    const swaps = mutantsOf(scenario.rec, "client-swap");
    expect(survivorsOfGolden(scenario, swaps)).toEqual([]);
    expect(survivorsOfDeclarations(scenario, swaps)).toEqual([]);
    // Every client write pointed at every known client (the unwritten namesake included) and at a fresh twin.
    const namesake = Math.max(...scenario.rec.clients.keys());
    const substitutes = mutantsOf(scenario.rec, "id-substitute", /clients_id \d+ → (client \d+|a same-name twin)$/);
    expect(substitutes.some(mutant => mutant.name.endsWith(`→ client ${namesake}`))).toBe(true);
    expect(survivorsOfGolden(scenario, substitutes)).toEqual([]);
    expect(survivorsOfDeclarations(scenario, substitutes)).toEqual([]);
  });

  it("a literal look-alike of the verified CAMT marker in a stored description (Astra EV5 MAJOR 6)", async () => {
    const first: Leg = { id: 1, bank: LHV_A, date: "2026-01-21", amount: 150, counterparty: { name: "Maksja Üks OÜ", iban: "EE382200221020145685" }, text: "Arve 101" };
    const second: Leg = { id: 2, bank: LHV_A, date: "2026-01-21", amount: 150, counterparty: { name: "Maksja Kaks OÜ", iban: "EE342200221020145686" }, text: "Arve 102" };
    const scenario = await clean("two payers, literal marker", [LHV_A], [
      [first, [draft("Maksja Üks OÜ")], duplicateOf(first)],
      [second, [draft("Maksja Kaks OÜ")], duplicateOf(second)],
    ], async run => {
      run.world.ledger.addClient("Maksja Üks OÜ");
      run.world.ledger.addClient("Maksja Kaks OÜ");
      await run.importStatement(LHV_A, [first, second], { from: first.date, to: first.date });
      run.seedBankIbans(first, second);
    });
    const { rec, stated, declared } = scenario;
    // The first EUR 150 POST /transactions: only its description's marker is replaced by literal text.
    const at = rec.mutations.findIndex(mutation => mutation.method === "POST" && mutation.path === "/transactions" &&
      String((mutation.body as { description?: unknown }).description).startsWith("Arve 101\n"));
    expect(at).toBeGreaterThanOrEqual(0);
    const body = rec.mutations[at]!.body as Record<string, unknown>;
    const description = String(body.description);
    const marker = /^Arve 101\n\[e-arveldaja-mcp:camt (br=\S+) (iban=EE382200221020145685 dir=CRDT t=35sww0) sig=[0-9a-f]+\]$/.exec(description);
    expect(marker, description).not.toBeNull();
    const trusted = (text: string) => isTrustedCamtDescriptionMetadata({ ...body, description: text } as unknown as Parameters<typeof isTrustedCamtDescriptionMetadata>[0]);
    expect(trusted(description)).toBe(true);
    const withDescription = (text: string): ScenarioRecording => ({
      ...rec, mutations: rec.mutations.map((mutation, index) => index === at ? { ...structuredClone(mutation), body: { ...body, description: text } } : mutation),
    });
    // The look-alike with ✓ (Astra's case), with ✗ (control), and in the escaped form the checker writes for a literal.
    for (const [mark, open] of [["✓", "[camt"], ["✗", "[camt"], ["✓", "[\\camt"]] as const) {
      const literal = `Arve 101\n${open} ${marker![1]!} ${marker![2]!} ${mark}]`;
      // The production metadata check no longer trusts the row.
      expect(trusted(literal)).toBe(false);
      const mutated = withDescription(literal);
      expect(diffOutcome(stated, movementOutcome(mutated)), `literal ${open} ${mark}`).not.toEqual([]);
      // The declarations do not pin the description; the golden comparison must.
      expect(diffSummaries(declared, summarizeMovements(mutated))).toEqual([]);
    }
  });

  it("deleting the other mirror; one cent, the account or the dimension of a distribution; a write repeated on a re-import", async () => {
    const out = transferLeg(1, LHV_A, LHV_B, "2026-01-21", -300);
    const inc = transferLeg(2, LHV_B, LHV_A, "2026-01-21", 300);
    const rival: Leg = { id: 3, bank: LHV_B, date: "2026-01-21", amount: 300, counterparty: { name: "Võõras AS", iban: "EE382200221020145685" }, text: "Arve 9" };
    const scenario = await clean("two mirrors", [LHV_A, LHV_B], [
      [out, [booked(LHV_B.dimensionId)], duplicateOf(out)],
      [rival, [draft()], duplicateOf(rival)],
      [inc, [deletedMirror("own")], name => [`journal_ids J:reg(tx:${name(out)})`, "skipped"]],
    ], async run => {
      await run.importStatement(LHV_A, [out], { from: out.date, to: out.date });
      await run.importStatement(LHV_B, [rival, inc], { from: inc.date, to: inc.date });
      run.seedBankIbans(rival);
    });
    count("two mirrors", scenario.rec);
    const otherMirror = mutantsOf(scenario.rec, "other-mirror");
    const distribution = [
      ...mutantsOf(scenario.rec, "body-field", /\/register: 0\.amount 300 → 300\.01$/),
      ...mutantsOf(scenario.rec, "body-field", /\/register: 0\.related_id 1020 → 1021$/),
      ...mutantsOf(scenario.rec, "body-field", /\/register: 0\.related_sub_id 110 → 111$/),
    ];
    const extraOnReimport = mutantsOf(scenario.rec, "extra-write", / repeated in re-import \w+#\d+ /);
    for (const mutants of [otherMirror, distribution, extraOnReimport]) expect(survivorsOfGolden(scenario, mutants)).toEqual([]);
    // The material facts alone (rows, state, distribution) already tell the wrong mirror and a changed distribution.
    expect(survivorsOfDeclarations(scenario, [...otherMirror, ...distribution])).toEqual([]);
  });

  it("dropping a hold, or turning it into a skip", async () => {
    const out = transferLeg(1, LHV_B, LHV_A, "2026-01-23", -500);
    const inc = transferLeg(2, LHV_A, LHV_B, "2026-01-26", 500);
    const heldOnRegistration: DeclaredDecision = name =>
      ["camt_journal_review", "hold:camt_journal_transfer_leg_review", `journal_ids J:reg(tx:${name(out)})`, "skipped"];
    const scenario = await clean("held mirror", [LHV_B, LHV_A], [
      [out, [booked(LHV_A.dimensionId)], duplicateOf(out)],
      [inc, [deletedMirror("own")], heldOnRegistration],
    ], async run => {
      await run.importStatement(LHV_B, [out], { from: out.date, to: out.date }, "lhv_mcp");
      await run.importStatement(LHV_A, [inc], { from: inc.date, to: inc.date });
    });
    count("held mirror", scenario.rec);
    const holdRows = /re-import \w+#\d+ camt:dry_run result\.execution\.skipped\.\d+/;
    const dropped = mutantsOf(scenario.rec, "drop-hold", holdRows);
    const skipped = mutantsOf(scenario.rec, "hold-to-skip", holdRows);
    const lostEntirely = mutantsOf(scenario.rec, "drop-hold", /^re-import \w+#\d+ camt:dry_run: every report of L2 dropped$/);
    expect(survivorsOfGolden(scenario, [...dropped, ...skipped, ...lostEntirely])).toEqual([]);
    // The last re-import's hold is a declared fact: turning it into a skip, or losing every report of it, fails
    // the declarations too. (Dropping one of its several reports is left to the golden: the other lists still hold it.)
    const lastReimport = Math.max(...scenario.rec.calls.flatMap(call => /^re-import lhvA#(\d+) camt:dry_run$/.exec(call.label)?.[1] ?? []).map(Number));
    const last = (mutant: CheckerMutant) => mutant.name.startsWith(`re-import lhvA#${lastReimport} camt:dry_run`);
    const lastOnes = [...skipped, ...lostEntirely].filter(last);
    expect(lastOnes.length).toBe(2);
    expect(survivorsOfDeclarations(scenario, lastOnes)).toEqual([]);

    // Astra EV #3: the evidence nested in the hold (transfer_leg_acknowledgement) is generated from the raw
    // answer and belongs to the held row's leg. Its journal moved to the next id, its identity changed or the
    // whole acknowledgement removed each fails the golden; a journal or identity that no longer agrees with
    // the held row also fails the declarations.
    const ack = /^re-import \w+#\d+ camt:dry_run result\.execution\.skipped\.\d+\.transfer_leg_acknowledgement/;
    const journalMoved = mutantsOf(scenario.rec, "fact-field", new RegExp(`${ack.source}\\.journal_id: 50001 → 50002$`));
    const identityChanged = mutantsOf(scenario.rec, "fact-field", new RegExp(`${ack.source}\\.movement_identity: "[0-9a-f]+" → "[0-9A-F]+"$`));
    const removed = mutantsOf(scenario.rec, "fact-removed", /^re-import \w+#\d+ camt:dry_run result\.execution\.skipped\.\d+\.transfer_leg_acknowledgement: removed$/);
    const nested = mutantsOf(scenario.rec, "fact-removed", new RegExp(`${ack.source}\\.(journal_id|movement_identity): removed$`));
    expect(survivorsOfGolden(scenario, [...journalMoved, ...identityChanged, ...removed, ...nested])).toEqual([]);
    expect(survivorsOfDeclarations(scenario, [...journalMoved.filter(last), ...identityChanged.filter(last)])).toEqual([]);
    // Astra EV MINOR (S7 write operators): the method and the path are one operation.
    const operations = [
      ...mutantsOf(scenario.rec, "operation", /PATCH \/transactions\/\d+\/register: method → POST$/),
      ...mutantsOf(scenario.rec, "operation", /PATCH \/transactions\/\d+\/register: path → \/transactions\/\d+\/invalidate$/),
      ...mutantsOf(scenario.rec, "operation", /DELETE \/transactions\/\d+: method → PATCH$/),
    ];
    expect(survivorsOfGolden(scenario, operations)).toEqual([]);
    expect(survivorsOfDeclarations(scenario, operations)).toEqual([]);
  });

  it("a leg reference written in another source format (Astra EV #2: WISE:TRANSFER-2 → WISE:LHVT2)", async () => {
    const out = transferLeg(1, LHV_A, WISE, "2026-01-21", -200);
    const inc = transferLeg(2, WISE, LHV_A, "2026-01-21", 200);
    const scenario = await clean("wise reference", [LHV_A, WISE], [], async run => {
      await run.importStatement(LHV_A, [out], { from: out.date, to: out.date });
      await run.importStatement(WISE, [inc], { from: inc.date, to: inc.date });
    });
    count("wise reference", scenario.rec);
    // Generated for every stored reference in every source format, leg number and surrounding text kept.
    const astra = mutantsOf(scenario.rec, "source-swap", /POST \/transactions: description TRANSFER-2 → LHVT2$/);
    const all = mutantsOf(scenario.rec, "source-swap");
    expect(all.length).toBeGreaterThan(astra.length);
    expect(survivorsOfGolden(scenario, all)).toEqual([]);
    // The stored Wise ID now reads as an LHV reference no source of this call rendered.
    const line = JSON.stringify(movementOutcome(astra[0]!.rec()).movements);
    expect(line).toContain("WISE:{L2:lhv}");
    expect(line).toMatch(/✗source\{L2:lhv\}/);
    // Astra EV5B MAJOR 7: the Wise dry run's action holds no acknowledgement or leg row, so its decision is recorded
    // at call level. One change at a time to `import wise#2 wise:dry_run`, the golden kept.
    type DryRun = {
      workflow: { recommended_next_action: { approval_required: boolean }; approval_previews: Array<{ execute_args: { accounts_dimensions_id: number } }> };
      execution: { commands: Array<{ create_payload: { amount: number } }> };
    };
    const at = scenario.rec.calls.findIndex(call => call.label === "import wise#2 wise:dry_run");
    expect(at).toBeGreaterThanOrEqual(0);
    const changed = (change: (response: DryRun) => void): ScenarioRecording => {
      const response = structuredClone(scenario.rec.calls[at]!.response) as DryRun;
      change(response);
      return { ...scenario.rec, calls: scenario.rec.calls.map((call, index) => index === at ? { ...call, response } : call) };
    };
    const changes: Array<[string, (response: DryRun) => void]> = [
      ["recommended_next_action.approval_required true → false", response => {
        expect(response.workflow.recommended_next_action.approval_required).toBe(true);
        response.workflow.recommended_next_action.approval_required = false;
      }],
      [`approval_previews[0].execute_args.accounts_dimensions_id ${WISE.dimensionId} → ${LHV_A.dimensionId}`, response => {
        expect(response.workflow.approval_previews[0]!.execute_args.accounts_dimensions_id).toBe(WISE.dimensionId);
        response.workflow.approval_previews[0]!.execute_args.accounts_dimensions_id = LHV_A.dimensionId;
      }],
      // Control (caught before this fix too): EUR 1 more in the create payload.
      ["execution.commands[0].create_payload.amount + 1", response => { response.execution.commands[0]!.create_payload.amount += 1; }],
    ];
    for (const [name, change] of changes) expect(diffOutcome(scenario.stated, movementOutcome(changed(change))), name).not.toEqual([]);
    // The generated checker mutants make the same changes (each killed: survivorsOfGolden, and finish() above).
    const decisions = [
      ...mutantsOf(scenario.rec, "fact-field", /^import wise#2 wise:dry_run workflow\.recommended_next_action\.approval_required: true → false$/),
      ...mutantsOf(scenario.rec, "fact-field", new RegExp(`^import wise#2 wise:dry_run workflow\\.approval_previews\\.0\\.execute_args\\.accounts_dimensions_id: ${WISE.dimensionId} → `)),
    ];
    expect(survivorsOfGolden(scenario, decisions)).toEqual([]);
  });

  it("one digit of an all-digit payment reference, capped or not, changed apart from the description (Astra EV3 E2)", async () => {
    // The Wise rows: a 24-digit reference is capped to 20 digits in ref_number and kept whole in the description; an
    // 18-digit one is stored whole in ref_number. Neither is a digest, so a one-digit change of ref_number alone must
    // show (before, any 16+ hex-digit run became a digest alias and the change vanished).
    const cappedText = "123456789012345678901234";
    const uncappedText = "987654321098765432";
    const out1 = { ...transferLeg(1, LHV_A, WISE, "2026-01-21", -400), text: cappedText };
    const inc1 = { ...transferLeg(2, WISE, LHV_A, "2026-01-21", 400), text: cappedText };
    const out2 = { ...transferLeg(3, LHV_A, WISE, "2026-01-22", -200), text: uncappedText };
    const inc2 = { ...transferLeg(4, WISE, LHV_A, "2026-01-22", 200), text: uncappedText };
    const scenario = await clean("digit references", [LHV_A, WISE], [], async run => {
      await run.importStatement(LHV_A, [out1, out2], { from: out1.date, to: out2.date });
      await run.importStatement(WISE, [inc1, inc2], { from: inc1.date, to: inc2.date });
    });
    count("digit references", scenario.rec);
    const references = [
      ...mutantsOf(scenario.rec, "body-field", /POST \/transactions: ref_number "12345678901234567890" → "12345678901234567897"$/),
      ...mutantsOf(scenario.rec, "body-field", /POST \/transactions: ref_number "987654321098765432" → "987654321098765439"$/),
    ];
    expect(survivorsOfGolden(scenario, references)).toEqual([]);
    // The changed reference is named literally in the outcome (never a digest alias), the description untouched.
    for (const mutant of references) {
      const changed = /→ "(\d+)"$/.exec(mutant.name)![1]!;
      const writes = Object.values(movementOutcome(mutant.rec()).movements).flatMap(record => record.writes).join("\n");
      expect(writes, mutant.name).toContain(`"ref_number":"${changed}"`);
      expect(writes, mutant.name).toContain(`Synthetic Own OÜ ${cappedText} [source_direction=IN]`);
    }
    // A real source-marker signature stays volatile (Astra EV4 E2: only the marker's sig= is a digest): a recording
    // whose responses differ only in it compares equal, as a new recording would.
    const responses = JSON.stringify(scenario.rec.calls.map(call => call.response));
    const signature = /\[e-arveldaja-mcp:camt [^\]]*?\ssig=([0-9a-f]{16,})\]/.exec(responses)?.[1];
    expect(signature).toBeDefined();
    const other = signature!.replace(/[0-9a-f]/g, digit => ((parseInt(digit, 16) + 1) % 16).toString(16));
    const calls = scenario.rec.calls.map(call => ({ ...call, response: JSON.parse(JSON.stringify(call.response).split(signature!).join(other)) as unknown }));
    expect(JSON.stringify(calls)).not.toContain(signature!);
    expect(diffOutcome(scenario.stated, movementOutcome({ ...scenario.rec, calls }))).toEqual([]);
  });

  it("an extra write is inserted inside the call it is advertised in, which is extended (later calls shift)", async () => {
    const out = transferLeg(1, LHV_A, LHV_B, "2026-01-21", -300);
    const inc = transferLeg(2, LHV_B, LHV_A, "2026-01-21", 300);
    const world = createWorld([LHV_A, LHV_B]);
    process.env.EARVELDAJA_ALLOWED_PATHS = world.folder;
    const run = new ScenarioRun(world, "extra write placement");
    await run.importStatement(LHV_A, [out], { from: out.date, to: out.date });
    await run.importStatement(LHV_B, [inc], { from: inc.date, to: inc.date });
    await run.reconcile();
    const rec = run.recording();
    const extra = checkerMutants(rec).filter(mutant => mutant.kind === "extra-write");
    expect(extra.length).toBeGreaterThan(5);
    for (const mutant of extra) {
      const mutated = mutant.rec();
      const { index, call } = mutant.inserted!;
      const original = rec.mutations[Number(/^write (\d+) /.exec(mutant.name)![1])]!;
      expect(mutated.mutations[index], mutant.name).toEqual(original);
      expect(mutated.mutations).toHaveLength(rec.mutations.length + 1);
      // The copy lies in the advertised call's window, and that call is the first (the outcome's) owner of it.
      expect(mutated.calls.find(other => index >= other.from && index < other.to)?.label, mutant.name).toBe(call);
      // Every other write keeps its call.
      const callOf = (calls: ScenarioRecording["calls"], at: number) => calls.find(other => at >= other.from && at < other.to)?.label;
      rec.mutations.forEach((_, at) => expect(callOf(mutated.calls, at < index ? at : at + 1), mutant.name).toBe(callOf(rec.calls, at)));
    }
  });

  it("every mutant of every class is killed in the scenarios above", async () => {
    // The finish() of each clean run above already required 0 survivors; this states it per class.
    expect(Object.keys(counts).sort()).toEqual(["digit references", "held mirror", "two mirrors", "two payers", "wise reference"]);
    const kinds = new Set(Object.values(counts).flatMap(byKind => Object.keys(byKind)));
    expect([...kinds].sort()).toEqual(["body-field", "client-swap", "drop-hold", "drop-write", "extra-write", "fact-field", "fact-removed", "hold-to-skip", "id-substitute", "operation", "other-mirror", "source-swap"]);
  });
});

describe("S7: the mutants notice a weakened comparison", () => {
  // A checker that ignores a fact must let that fact's mutants survive; otherwise the
  // mutation test proves nothing about the comparison.
  const weaken = (outcome: MovementOutcome, pattern: RegExp, replacement: string): MovementOutcome => ({
    ...outcome,
    movements: Object.fromEntries(Object.entries(outcome.movements).map(([leg, record]) =>
      [leg, { ...record, writes: record.writes.map(line => line.replace(pattern, replacement)), facts: record.facts.map(line => line.replace(pattern, replacement)) }])),
  });

  it("a comparison that drops the client lets a client swap survive", async () => {
    const first: Leg = { id: 1, bank: LHV_A, date: "2026-01-21", amount: 150, counterparty: { name: "Maksja Üks OÜ", iban: "EE382200221020145685" }, text: "Arve 101" };
    const second: Leg = { id: 2, bank: LHV_A, date: "2026-01-21", amount: 150, counterparty: { name: "Maksja Kaks OÜ", iban: "EE342200221020145686" }, text: "Arve 102" };
    const world = createWorld([LHV_A]);
    process.env.EARVELDAJA_ALLOWED_PATHS = world.folder;
    const run = new ScenarioRun(world, "weakened client");
    world.ledger.addClient("Maksja Üks OÜ");
    world.ledger.addClient("Maksja Kaks OÜ");
    await run.importStatement(LHV_A, [first, second], { from: first.date, to: first.date });
    const rec = run.recording();
    const noClient = /"clients?_id":"client:[^"]*"/g;
    const stated = weaken(movementOutcome(rec), noClient, "");
    const swaps = checkerMutants(rec).filter(mutant => mutant.kind === "client-swap");
    expect(swaps.length).toBeGreaterThan(0);
    expect(swaps.filter(mutant => diffOutcome(stated, weaken(movementOutcome(mutant.rec()), noClient, "")).length === 0).length).toBe(swaps.length);
  });

  it("a comparison that names clients by name alone lets a same-name substitution survive (Astra EV2 A)", async () => {
    const first: Leg = { id: 1, bank: LHV_A, date: "2026-01-21", amount: 150, counterparty: { name: "Maksja Üks OÜ", iban: "EE382200221020145685" }, text: "Arve 101" };
    const world = createWorld([LHV_A]);
    process.env.EARVELDAJA_ALLOWED_PATHS = world.folder;
    const run = new ScenarioRun(world, "weakened client key");
    world.ledger.addClient("Maksja Üks OÜ");
    await run.importStatement(LHV_A, [first], { from: first.date, to: first.date });
    world.ledger.addClient("Maksja Üks OÜ");
    const rec = run.recording();
    const byName = (outcome: MovementOutcome) => weaken(outcome, /("client:[^"#]*)#\d+"/g, '$1"');
    const sameName = checkerMutants(rec).filter(mutant => mutant.kind === "id-substitute" && /clients_id \d+ → (client \d+|a same-name twin)$/.test(mutant.name) &&
      JSON.stringify(movementOutcome(mutant.rec())).includes("client:Maksja Üks OÜ#"));
    expect(sameName.length).toBeGreaterThan(1);
    for (const mutant of sameName) {
      expect(diffOutcome(byName(movementOutcome(rec)), byName(movementOutcome(mutant.rec()))), mutant.name).toEqual([]);
      expect(diffOutcome(movementOutcome(rec), movementOutcome(mutant.rec())), mutant.name).not.toEqual([]);
    }
  });

  it("a comparison that drops the source format lets a source swap survive", async () => {
    const out = transferLeg(1, LHV_A, WISE, "2026-01-21", -200);
    const inc = transferLeg(2, WISE, LHV_A, "2026-01-21", 200);
    const world = createWorld([LHV_A, WISE]);
    process.env.EARVELDAJA_ALLOWED_PATHS = world.folder;
    const run = new ScenarioRun(world, "weakened source");
    await run.importStatement(LHV_A, [out], { from: out.date, to: out.date });
    await run.importStatement(WISE, [inc], { from: inc.date, to: inc.date });
    const rec = run.recording();
    const blind = (outcome: MovementOutcome) => weaken(weaken(outcome, / ✗source\{[^}]*\}/g, ""), /\{(L\d+):\w+\}/g, "{$1}");
    const swap = checkerMutants(rec).filter(mutant => /POST \/transactions: description TRANSFER-2 → LHVT2$/.test(mutant.name));
    expect(swap.length).toBe(1);
    expect(diffOutcome(blind(movementOutcome(rec)), blind(movementOutcome(swap[0]!.rec())))).toEqual([]);
    expect(diffOutcome(movementOutcome(rec), movementOutcome(swap[0]!.rec()))).not.toEqual([]);
  });

  it("a comparison that drops a distribution's amount lets the one-cent change survive", async () => {
    const out = transferLeg(1, LHV_A, LHV_B, "2026-01-21", -300);
    const inc = transferLeg(2, LHV_B, LHV_A, "2026-01-21", 300);
    const world = createWorld([LHV_A, LHV_B]);
    process.env.EARVELDAJA_ALLOWED_PATHS = world.folder;
    const run = new ScenarioRun(world, "weakened amount");
    await run.importStatement(LHV_A, [out], { from: out.date, to: out.date });
    await run.importStatement(LHV_B, [inc], { from: inc.date, to: inc.date });
    await run.reconcile();
    const rec = run.recording();
    const registerAmount = /(register tx:\S+ \[\{)"amount":[\d.]+,/g;
    const stated = weaken(movementOutcome(rec), registerAmount, "$1");
    const cent = checkerMutants(rec).filter(mutant => /\/register: 0\.amount 300 → 300\.01$/.test(mutant.name));
    expect(cent.length).toBe(1);
    expect(diffOutcome(stated, weaken(movementOutcome(cent[0]!.rec()), registerAmount, "$1"))).toEqual([]);
    expect(diffOutcome(movementOutcome(rec), movementOutcome(cent[0]!.rec()))).not.toEqual([]);
  });
});
