import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ScenarioRun } from "../__fixtures__/bank-scenario-runner.js";
import { booked, deletedMirror, draft, MovementGolden } from "../__fixtures__/scenario-movements.js";
import { addDays, COMPANY, createWorld, LHV_A, LHV_B, WISE, type Leg, type LhvFormat, type WorldBank } from "../__fixtures__/bank-scenario-world.js";

vi.mock("../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));

let previousAllowed: string | undefined;
beforeEach(() => { previousAllowed = process.env.EARVELDAJA_ALLOWED_PATHS; });
afterEach(() => {
  if (previousAllowed === undefined) delete process.env.EARVELDAJA_ALLOWED_PATHS;
  else process.env.EARVELDAJA_ALLOWED_PATHS = previousAllowed;
});

// Every scenario's per-movement outcome (writes and reported facts per leg),
// stated before the runs; finish() compares it and runs the checker mutants.
const golden = new MovementGolden(new URL("./bank-transfer-scenarios.movements.json", import.meta.url));
afterAll(() => golden.flush());

// Last-import decisions, as the tests declare them.
const SKIPPED = ["skipped"];
const duplicateOf = (leg: Leg) => (name: (leg: Leg) => string) => [`duplicate_transaction_ids tx:${name(leg)}`, "skipped"];
const coveredByRegistrationOf = (leg: Leg, ...codes: string[]) => (name: (leg: Leg) => string) =>
  [...codes, `journal_ids J:reg(tx:${name(leg)})`, "skipped"];

let nextLegId = 1;
function transfer(from: WorldBank, to: WorldBank, outDate: string, inDate: string, amount: number, options: { inFee?: number; outFee?: number } = {}): [Leg, Leg] {
  const out: Leg = { id: nextLegId++, bank: from, date: outDate, amount: -amount, ...(options.outFee ? { fee: options.outFee } : {}), counterparty: { name: COMPANY, iban: to.iban }, text: "Oma kontode vaheline ülekanne" };
  const incoming: Leg = { id: nextLegId++, bank: to, date: inDate, amount: amount - (options.inFee ?? 0), ...(options.inFee ? { fee: options.inFee } : {}), counterparty: { name: COMPANY, iban: from.iban }, text: "Oma kontode vaheline ülekanne" };
  return [out, incoming];
}

function newRun(label: string, banks: WorldBank[]) {
  const world = createWorld(banks);
  process.env.EARVELDAJA_ALLOWED_PATHS = world.folder;
  return new ScenarioRun(world, label, { golden });
}

const period = (legs: Leg[]) => {
  const dates = legs.map(leg => leg.date).sort();
  return { from: dates[0]!, to: dates[dates.length - 1]! };
};

const lhvFormatOf = (bank: WorldBank): LhvFormat => bank.key === LHV_B.key ? "lhv_mcp" : "camt";

async function importLeg(run: ScenarioRun, leg: Leg) {
  await run.importStatement(leg.bank, [leg], period([leg]), lhvFormatOf(leg.bank));
}

// Monday, Thursday and Friday starts: gaps 0..7 cross one or two weekends.
const START_DATES = ["2026-01-19", "2026-01-22", "2026-01-23"];
const GAPS = [0, 1, 2, 3, 4, 5, 6, 7];
const ROUTES: Array<[WorldBank, WorldBank]> = [[LHV_A, WISE], [WISE, LHV_A], [LHV_A, LHV_B], [LHV_B, LHV_A]];

const pairCases = ROUTES.flatMap(([from, to]) => START_DATES.flatMap(start => GAPS.flatMap(gap =>
  (["out_first", "in_first"] as const).map(order => ({ from, to, start, gap, order })))));

describe("own-account transfer, one pair, leg gap 0..7 days", () => {
  it.each(pairCases)("$from.key → $to.key, out $start, gap $gap, $order", async ({ from, to, start, gap, order }) => {
    const run = newRun(`${from.key}->${to.key} ${start}+${gap} ${order}`, [from, to]);
    const [out, inc] = transfer(from, to, start, addDays(start, gap), 500);
    for (const leg of order === "out_first" ? [out, inc] : [inc, out]) await importLeg(run, leg);
    await run.finish();
    expect(run.violations).toEqual([]);
  });
});

const feeCases = [0, 1, 2, 3].flatMap(gap => [
  { label: "LHV → Wise, Wise deducts 0.50 from the incoming leg", from: LHV_A, to: WISE, gap, fee: { inFee: 0.5 } },
  { label: "Wise → LHV, Wise charges 0.50 on top of the outgoing leg", from: WISE, to: LHV_A, gap, fee: { outFee: 0.5 } },
]);

describe("own-account transfer with a fee difference", () => {
  it.each(feeCases)("$label, gap $gap", async ({ from, to, gap, fee }) => {
    const run = newRun(`fee ${from.key}->${to.key} +${gap}`, [from, to]);
    const [out, inc] = transfer(from, to, "2026-01-23", addDays("2026-01-23", gap), 500, fee);
    await importLeg(run, out);
    await importLeg(run, inc);
    await run.finish();
    expect(run.violations).toEqual([]);
  });
});

const twinCases = [LHV_B, WISE].flatMap(to => [0, 1, 2, 3].flatMap(gap => [0, 1].map(spacing => ({ to, gap, spacing }))));

describe("two same-amount transfers inside the window", () => {
  it.each(twinCases)("LHV → $to.key, legs $gap day(s) apart, transfers $spacing day(s) apart", async ({ to, gap, spacing }) => {
    const run = newRun(`twins lhvA->${to.key} gap ${gap} spacing ${spacing}`, [LHV_A, to]);
    const first = transfer(LHV_A, to, "2026-01-22", addDays("2026-01-22", gap), 300);
    const second = transfer(LHV_A, to, addDays("2026-01-22", spacing), addDays("2026-01-22", spacing + gap), 300);
    const outs = [first[0], second[0]];
    const ins = [first[1], second[1]];
    await run.importStatement(LHV_A, outs, period(outs));
    await run.importStatement(to, ins, period(ins), lhvFormatOf(to));
    await run.finish();
    expect(run.violations).toEqual([]);
  });
});

const prebookedCases = [LHV_B, WISE].flatMap(to => [0, 1, 3].flatMap(gap => (["out", "in"] as const).map(journalOn => ({ to, gap, journalOn }))));

describe("one transfer already booked by a manual journal", () => {
  it.each(prebookedCases)("LHV → $to.key, gap $gap, manual journal dated on the $journalOn leg", async ({ to, gap, journalOn }) => {
    const run = newRun(`manual lhvA->${to.key} gap ${gap} on ${journalOn}`, [LHV_A, to]);
    const [out, inc] = transfer(LHV_A, to, "2026-01-23", addDays("2026-01-23", gap), 400);
    run.world.ledger.seedManualJournal({
      date: journalOn === "out" ? out.date : inc.date,
      postings: [
        { accounts_id: 1020, accounts_dimensions_id: to.dimensionId, type: "D", amount: 400 },
        { accounts_id: 1020, accounts_dimensions_id: LHV_A.dimensionId, type: "C", amount: 400 },
      ],
    });
    await importLeg(run, out);
    await importLeg(run, inc);
    await run.finish();
    expect(run.violations).toEqual([]);
  });
});

describe("overlapping statement periods", () => {
  it("two CAMT files of one account overlap by two days; the Wise side arrives in between", async () => {
    const run = newRun("overlap camt", [LHV_A, WISE]);
    const t1 = transfer(LHV_A, WISE, "2026-01-19", "2026-01-20", 120);
    const t2 = transfer(LHV_A, WISE, "2026-01-21", "2026-01-21", 80);
    const t3 = transfer(WISE, LHV_A, "2026-01-22", "2026-01-23", 50);
    // The Wise import confirms each Wise leg against LHV; the LHV rows of t1 and t2 stay drafts
    // (reconcile names them), t3's LHV leg is covered by the Wise leg's registration.
    run.declare(
      [t1[0], [draft("own")], duplicateOf(t1[0])],
      [t2[0], [draft("own")], duplicateOf(t2[0])],
      [t1[1], [booked(LHV_A.dimensionId)], SKIPPED],
      [t2[1], [booked(LHV_A.dimensionId)], SKIPPED],
      [t3[0], [booked(LHV_A.dimensionId)], SKIPPED],
      [t3[1], [], coveredByRegistrationOf(t3[0])],
    );
    await run.importStatement(LHV_A, [t1[0], t2[0]], { from: "2026-01-19", to: "2026-01-21" });
    await run.importStatement(WISE, [t1[1], t2[1], t3[0]], { from: "2026-01-19", to: "2026-01-22" });
    await run.reconcile();
    await run.importStatement(LHV_A, [t2[0], t3[1]], { from: "2026-01-21", to: "2026-01-23" });
    await run.finish();
    expect(run.violations).toEqual([]);
  });

  it("an LHV MCP statement overlaps the CAMT file of the same account", async () => {
    const run = newRun("overlap mcp", [LHV_B, WISE]);
    const t1 = transfer(LHV_B, WISE, "2026-01-19", "2026-01-19", 70);
    const t2 = transfer(WISE, LHV_B, "2026-01-20", "2026-01-21", 30);
    run.declare(
      [t1[0], [draft("own")], duplicateOf(t1[0])],
      [t1[1], [booked(LHV_B.dimensionId)], SKIPPED],
      [t2[0], [booked(LHV_B.dimensionId)], SKIPPED],
      [t2[1], [], coveredByRegistrationOf(t2[0])],
    );
    await run.importStatement(LHV_B, [t1[0]], { from: "2026-01-19", to: "2026-01-20" }, "camt");
    await run.importStatement(WISE, [t1[1], t2[0]], { from: "2026-01-19", to: "2026-01-20" });
    await run.reconcile();
    await run.importStatement(LHV_B, [t1[0], t2[1]], { from: "2026-01-19", to: "2026-01-21" }, "lhv_mcp");
    await run.finish();
    expect(run.violations).toEqual([]);
  });
});

describe("the invariant check itself", () => {
  it("flags a transfer booked twice (a second journal for the same movement)", async () => {
    const run = newRun("sanity double booking", [LHV_A, WISE]);
    const [out, inc] = transfer(LHV_A, WISE, "2026-01-21", "2026-01-21", 250);
    await importLeg(run, out);
    await importLeg(run, inc);
    await run.reconcile();
    run.world.ledger.seedManualJournal({
      date: "2026-01-21",
      postings: [
        { accounts_id: 1020, accounts_dimensions_id: WISE.dimensionId, type: "D", amount: 250 },
        { accounts_id: 1020, accounts_dimensions_id: LHV_A.dimensionId, type: "C", amount: 250 },
      ],
    });
    run.checkLedger();
    run.checkMovements();
    expect(run.violations).toEqual([
      expect.stringContaining("I1: lhvA: booked -500 EUR, true movements -250 EUR"),
      expect.stringContaining("I1: wise: booked 500 EUR, true movements 250 EUR"),
    ]);
  });

  it("flags a re-import that creates a row", async () => {
    const run = newRun("sanity reimport", [LHV_A, WISE]);
    const [out] = transfer(LHV_A, WISE, "2026-01-21", "2026-01-21", 90);
    const source = await run.importStatement(LHV_A, [out], period([out]));
    const created = run.world.ledger.liveTransactions()[0]!;
    await run.world.ledger.api.transactions.delete(created.id);
    await run.reimport(source);
    run.checkMovements();
    expect(run.violations).toEqual([expect.stringContaining("I2: re-import of lhvA created 1 row(s)")]);
  });
});

// Review 2026-12-15 (transfer-leg window): a journal found only beyond ±1 day,
// or the registration journal of another stored row, must never silently
// cover a genuinely new row; it ends booked or held, never missing (I1).
describe("a new same-amount transfer next to an already booked one", () => {
  it("Wise: Monday imported and confirmed, then a CSV with Monday again and a new Wednesday transfer", async () => {
    const run = newRun("wise mon then mon+wed", [LHV_A, WISE]);
    const [monOut, monIn] = transfer(LHV_A, WISE, "2026-01-26", "2026-01-26", 400);
    const [wedOut, wedIn] = transfer(LHV_A, WISE, "2026-01-28", "2026-01-28", 400);
    run.declare(
      [monIn, [booked(LHV_A.dimensionId)], SKIPPED],
      [wedIn, [booked(LHV_A.dimensionId)], SKIPPED],
      [monOut, [], coveredByRegistrationOf(monIn)],
      [wedOut, [], coveredByRegistrationOf(wedIn)],
    );
    await run.importStatement(WISE, [monIn], period([monIn]));
    await run.importStatement(WISE, [monIn, wedIn], period([monIn, wedIn]));
    await run.importStatement(LHV_A, [monOut, wedOut], period([monOut, wedOut]));
    await run.finish();
    expect(run.violations).toEqual([]);
  });

  it("Wise: Monday imported and confirmed, then a CSV with Monday again and a new Tuesday transfer (inside ±1 day)", async () => {
    const run = newRun("wise mon then mon+tue", [LHV_A, WISE]);
    const [monOut, monIn] = transfer(LHV_A, WISE, "2026-01-26", "2026-01-26", 400);
    const [tueOut, tueIn] = transfer(LHV_A, WISE, "2026-01-27", "2026-01-27", 400);
    run.declare(
      [monIn, [booked(LHV_A.dimensionId)], SKIPPED],
      [tueIn, [booked(LHV_A.dimensionId)], SKIPPED],
      [monOut, [], coveredByRegistrationOf(monIn)],
      [tueOut, [], coveredByRegistrationOf(tueIn)],
    );
    await run.importStatement(WISE, [monIn], period([monIn]));
    await run.importStatement(WISE, [monIn, tueIn], period([monIn, tueIn]));
    await run.importStatement(LHV_A, [monOut, tueOut], period([monOut, tueOut]));
    await run.finish();
    expect(run.violations).toEqual([]);
  });

  it("Wise: a Friday transfer booked by hand, then a new Monday Wise transfer of the same amount", async () => {
    const run = newRun("wise fri manual then new mon", [LHV_A, WISE]);
    const [friOut, friIn] = transfer(LHV_A, WISE, "2026-01-23", "2026-01-23", 400);
    const [monOut, monIn] = transfer(LHV_A, WISE, "2026-01-26", "2026-01-26", 400);
    // Friday is covered by the hand journal (J:seed1) on both sides; Monday is held on both sides.
    run.declare(
      [friIn, [], ["existing_journal_id J:seed1", "record_id J:seed1", "skipped"]],
      [monIn, [], ["candidate_journal_ids J:seed1", "required_acknowledgement_ids J:seed1", "skipped", "wise_transfer_journal_ambiguous"]],
      [friOut, [], ["journal_ids J:seed1", "skipped"]],
      [monOut, [], ["hold:camt_journal_conflict", "camt_journal_review", "journal_ids J:seed1", "skipped"]],
    );
    run.world.ledger.seedManualJournal({ date: "2026-01-23", postings: [
      { accounts_id: 1020, accounts_dimensions_id: WISE.dimensionId, type: "D", amount: 400 },
      { accounts_id: 1020, accounts_dimensions_id: LHV_A.dimensionId, type: "C", amount: 400 },
    ] });
    await run.importStatement(WISE, [friIn], period([friIn])); // covered by the Friday journal
    await run.importStatement(WISE, [monIn], period([monIn])); // a new transfer: booked or held, never skipped
    await run.importStatement(LHV_A, [friOut, monOut], period([friOut, monOut]));
    await run.finish();
    expect(run.violations).toEqual([]);
  });

  it("CAMT: a Tuesday-only statement with a new incoming transfer after a reconciled Friday → Monday pair", async () => {
    const run = newRun("camt tue after fri-mon pair", [LHV_B, LHV_A]);
    const [friOut, monIn] = transfer(LHV_B, LHV_A, "2026-01-23", "2026-01-26", 500);
    const [, tueIn] = transfer(LHV_B, LHV_A, "2026-01-27", "2026-01-27", 500);
    // Friday confirmed against LHV A, the Monday CAMT mirror deleted; the new Tuesday row is held.
    run.declare(
      [friOut, [booked(LHV_A.dimensionId)], duplicateOf(friOut)],
      [monIn, [deletedMirror("own")], coveredByRegistrationOf(friOut, "camt_journal_review", "hold:camt_journal_transfer_leg_review")],
      [tueIn, [], coveredByRegistrationOf(friOut, "camt_journal_review", "hold:camt_journal_transfer_leg_review")],
    );
    await run.importStatement(LHV_B, [friOut], period([friOut]), "lhv_mcp");
    await run.importStatement(LHV_A, [monIn], period([monIn]));
    await run.reconcile(); // pairs Fri → Mon, deletes the CAMT Monday mirror
    await run.importStatement(LHV_A, [tueIn], period([tueIn]));
    await run.finish();
    expect(run.violations).toEqual([]);
  });

  it("CAMT: a reconciled Friday → Monday pair, the same statement re-imported twice, then a new Tuesday row", async () => {
    const run = newRun("camt fri-mon pair reimported twice then tue", [LHV_B, LHV_A]);
    const [friOut, monIn] = transfer(LHV_B, LHV_A, "2026-01-23", "2026-01-26", 500);
    const [, tueIn] = transfer(LHV_B, LHV_A, "2026-01-27", "2026-01-27", 500);
    run.declare(
      [friOut, [booked(LHV_A.dimensionId)], duplicateOf(friOut)],
      [monIn, [deletedMirror("own")], coveredByRegistrationOf(friOut, "camt_journal_review", "hold:camt_journal_transfer_leg_review")],
      [tueIn, [], coveredByRegistrationOf(friOut, "hold:camt_journal_conflict", "camt_journal_review")],
    );
    await run.importStatement(LHV_B, [friOut], period([friOut]), "lhv_mcp");
    const camt = await run.importStatement(LHV_A, [monIn], period([monIn]));
    await run.reconcile(); // pairs Fri → Mon, deletes the CAMT Monday mirror
    await run.reimport(camt); // the deleted mirror is held (journal-only proof), never created again
    await run.reimport(camt);
    await run.importStatement(LHV_A, [monIn, tueIn], period([monIn, tueIn])); // Tuesday is new: held or created
    await run.finish();
    expect(run.violations).toEqual([]);
  });

  it("LHV MCP: a reconciled Monday A → B pair, a new Tuesday A → B, then a B statement with Monday and Tuesday", async () => {
    const run = newRun("lhv_mcp mon pair then tue", [LHV_A, LHV_B]);
    const [monOut, monIn] = transfer(LHV_A, LHV_B, "2026-01-26", "2026-01-26", 500);
    const [tueOut, tueIn] = transfer(LHV_A, LHV_B, "2026-01-27", "2026-01-27", 500);
    // Monday confirmed against LHV B, its LHV MCP mirror deleted; Tuesday held on both sides.
    run.declare(
      [monOut, [booked(LHV_B.dimensionId)], duplicateOf(monOut)],
      [monIn, [deletedMirror()], coveredByRegistrationOf(monOut, "camt_held_row", "skip:cross_source_ambiguous")],
      [tueOut, [], coveredByRegistrationOf(monOut, "hold:camt_journal_conflict", "camt_journal_review")],
      [tueIn, [], coveredByRegistrationOf(monOut, "hold:camt_journal_conflict", "camt_journal_review")],
    );
    await run.importStatement(LHV_A, [monOut], period([monOut]));
    await run.importStatement(LHV_B, [monIn], period([monIn]), "lhv_mcp");
    await run.reconcile(); // pairs Monday, deletes one mirror
    await run.importStatement(LHV_A, [tueOut], period([tueOut]));
    await run.importStatement(LHV_B, [monIn, tueIn], period([monIn, tueIn]), "lhv_mcp");
    await run.finish();
    expect(run.violations).toEqual([]);
  });
});

// Evidence-checks plan S6: equal movements that only their payer or their
// mirror tells apart. A swapped client or a deleted wrong mirror keeps every
// balance right, so only the per-movement outcome can tell.
describe("equal movements told apart only by payer or mirror", () => {
  it.each(["camt", "lhv_mcp"] as const)("two equal same-day payments from two payers (%s)", async format => {
    const run = newRun(`two payers ${format}`, [LHV_B, LHV_A]);
    const bank = format === "camt" ? LHV_A : LHV_B;
    run.world.ledger.addClient("Maksja Üks OÜ");
    run.world.ledger.addClient("Maksja Kaks OÜ");
    const first: Leg = { id: nextLegId++, bank, date: "2026-01-21", amount: 150, counterparty: { name: "Maksja Üks OÜ", iban: "EE382200221020145685" }, text: "Arve 101" };
    const second: Leg = { id: nextLegId++, bank, date: "2026-01-21", amount: 150, counterparty: { name: "Maksja Kaks OÜ", iban: "EE342200221020145686" }, text: "Arve 102" };
    // Each payment is its own draft with its own payer (CAMT matches the client by name; LHV MCP leaves it to
    // invoice matching), and a re-import names each one's own row, never the other's.
    const payer = (name: string) => format === "camt" ? name : null;
    run.declare(
      [first, [draft(payer("Maksja Üks OÜ"))], duplicateOf(first)],
      [second, [draft(payer("Maksja Kaks OÜ"))], duplicateOf(second)],
    );
    await run.importStatement(bank, [first, second], period([first, second]), format);
    await run.finish();
    expect(run.violations).toEqual([]);
  });

  it.each(["third_party", "own_iban"] as const)("a fee-free transfer with two candidate mirrors on the receiving account (%s)", async other => {
    const run = newRun(`two mirrors ${other}`, [LHV_A, LHV_B]);
    const [out, inc] = transfer(LHV_A, LHV_B, "2026-01-21", "2026-01-21", 300);
    const rival: Leg = { id: nextLegId++, bank: LHV_B, date: "2026-01-21", amount: 300,
      counterparty: other === "own_iban" ? { name: COMPANY, iban: LHV_A.iban } : { name: "Võõras AS", iban: "EE382200221020145685" }, text: other === "own_iban" ? "Oma kontode vaheline ülekanne" : "Arve 9" };
    if (other === "third_party") {
      // Only the row naming LHV A is the mirror: it is deleted, the third party's payment stays a draft.
      run.declare(
        [out, [booked(LHV_B.dimensionId)], duplicateOf(out)],
        [rival, [draft()], duplicateOf(rival)],
        [inc, [deletedMirror("own")], coveredByRegistrationOf(out)],
      );
    } else {
      // Two rows naming LHV A: which one is the mirror cannot be told, so nothing is paired or deleted.
      run.declare(
        [out, [draft("own")], duplicateOf(out)],
        [rival, [draft("own")], duplicateOf(rival)],
        [inc, [draft("own")], duplicateOf(inc)],
      );
    }
    await run.importStatement(LHV_A, [out], period([out]));
    await run.importStatement(LHV_B, [rival, inc], period([rival, inc]));
    await run.finish();
    expect(run.violations).toEqual([]);
  });
});
