import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ScenarioRun } from "../__fixtures__/bank-scenario-runner.js";
import { addDays, COMPANY, createWorld, LHV_A, LHV_B, WISE, type Leg, type LhvFormat, type WorldBank } from "../__fixtures__/bank-scenario-world.js";

vi.mock("../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));

let previousAllowed: string | undefined;
beforeEach(() => { previousAllowed = process.env.EARVELDAJA_ALLOWED_PATHS; });
afterEach(() => {
  if (previousAllowed === undefined) delete process.env.EARVELDAJA_ALLOWED_PATHS;
  else process.env.EARVELDAJA_ALLOWED_PATHS = previousAllowed;
});

let nextLegId = 1;
function transfer(from: WorldBank, to: WorldBank, outDate: string, inDate: string, amount: number, options: { inFee?: number; outFee?: number } = {}): [Leg, Leg] {
  const out: Leg = { id: nextLegId++, bank: from, date: outDate, amount: -amount, ...(options.outFee ? { fee: options.outFee } : {}), counterparty: { name: COMPANY, iban: to.iban }, text: "Oma kontode vaheline ülekanne" };
  const incoming: Leg = { id: nextLegId++, bank: to, date: inDate, amount: amount - (options.inFee ?? 0), ...(options.inFee ? { fee: options.inFee } : {}), counterparty: { name: COMPANY, iban: from.iban }, text: "Oma kontode vaheline ülekanne" };
  return [out, incoming];
}

function newRun(label: string, banks: WorldBank[]) {
  const world = createWorld(banks);
  process.env.EARVELDAJA_ALLOWED_PATHS = world.folder;
  return new ScenarioRun(world, label);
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
    await run.importStatement(LHV_A, [monOut], period([monOut]));
    await run.importStatement(LHV_B, [monIn], period([monIn]), "lhv_mcp");
    await run.reconcile(); // pairs Monday, deletes one mirror
    await run.importStatement(LHV_A, [tueOut], period([tueOut]));
    await run.importStatement(LHV_B, [monIn, tueIn], period([monIn, tueIn]), "lhv_mcp");
    await run.finish();
    expect(run.violations).toEqual([]);
  });
});
