import { afterAll, describe, expect, it, vi } from "vitest";
import { createMockToolServer, getRegisteredToolHandler } from "../__fixtures__/accounting-workflow.js";
import { ScenarioRun } from "../__fixtures__/bank-scenario-runner.js";
import { addDays, COMPANY, createWorld, FEE_ACCOUNT, FEE_DIMENSION, LHV_A, LHV_B, WISE, type Leg, type WorldBank } from "../__fixtures__/bank-scenario-world.js";
import { restoreAllowedPathsAfterEach } from "../__fixtures__/bank-transfer-scenarios.js";
import { createTestRuntimeSafetyContext } from "../__fixtures__/runtime-safety.js";
import { MovementGolden } from "../__fixtures__/scenario-movements.js";
import { desandboxAllStrings } from "../external-text-renderer.js";
import { parseMcpResponse } from "../mcp-json.js";
import { registerAnalyzeUnconfirmedTools } from "../tools/analyze-unconfirmed.js";
import { registerTransactionTools } from "../tools/crud/transactions.js";

vi.mock("../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));
restoreAllowedPathsAfterEach();

const golden = new MovementGolden(new URL("./fee-transfer-legs-apart.movements.json", import.meta.url));
afterAll(() => golden.flush());

// One own transfer with a fee taken on the way: 100.00 leaves the first bank,
// 97.00 reaches the second. When the first side is already booked at its own
// amount, the second side must wait for review; booking it too makes the
// ledger move 197.00.
const DAY = "2026-01-20"; // a Tuesday
let nextId = 1; // restarted for every world

interface Setup { from: WorldBank; to: WorldBank; nameOnly?: boolean }

function world({ from, to }: Setup): ScenarioRun {
  const created = createWorld([from, to]);
  process.env.EARVELDAJA_ALLOWED_PATHS = created.folder;
  nextId = 1;
  return new ScenarioRun(created, expect.getState().currentTestName!, { golden });
}

/** The booked totals per account, and every movement as the golden states it. */
function expectBooked(run: ScenarioRun, setup: Setup, totals: [number, number]): void {
  expect(booked(run, setup)).toEqual(totals);
  run.checkMovements();
  expect(run.violations).toEqual([]);
}

function leg(setup: Setup, bank: WorldBank, amount: number, gap = 0, counterparty?: Leg["counterparty"]): Leg {
  const other = bank === setup.from ? setup.to : setup.from;
  return {
    id: nextId++, bank, date: addDays(DAY, gap), amount, text: "Oma kontode vaheline ülekanne",
    counterparty: counterparty ?? { name: COMPANY, ...(setup.nameOnly ? {} : { iban: other.iban }) },
  };
}

const bring = (run: ScenarioRun, ...legs: Leg[]) =>
  run.importStatement(legs[0]!.bank, legs, { from: legs.map(l => l.date).sort()[0]!, to: legs.map(l => l.date).sort().at(-1)! });

const booked = (run: ScenarioRun, { from, to }: Setup) =>
  [from, to].map(bank => run.world.ledger.bookedCents(bank.dimensionId) / 100);

function bookByHand(run: ScenarioRun, { from, to }: Setup, amount: number, date = DAY): void {
  const posting = (bank: WorldBank, type: "D" | "C") => ({ accounts_id: 1020, accounts_dimensions_id: bank.dimensionId, type, amount });
  run.world.ledger.seedManualJournal({ date, postings: [posting(from, "C"), posting(to, "D")] });
  run.world.ledger.api.journals.invalidateListCache();
}

const reflessCodes = (run: ScenarioRun) => run.lastReconDry!.ambiguous_refless.map(row => (row as { code?: string }).code);

interface ToolAnswer {
  category?: string;
  conflicting_journal_ids?: number[];
  suggestions?: Array<{ suggested_action: string; reason: string; distribution?: unknown }>;
}

async function call(run: ScenarioRun, name: string, args: Record<string, unknown>): Promise<ToolAnswer> {
  const server = createMockToolServer();
  registerAnalyzeUnconfirmedTools(server, run.world.ledger.api);
  registerTransactionTools(server, run.world.ledger.api, createTestRuntimeSafetyContext());
  const response = await getRegisteredToolHandler(server, name)(args);
  return desandboxAllStrings(parseMcpResponse(response.content[0]!.text)) as ToolAnswer;
}

const LHV: Setup = { from: LHV_A, to: LHV_B };
const ROUTES: Array<[string, Setup]> = [
  ["LHV to LHV", LHV],
  ["LHV to LHV, company name only", { ...LHV, nameOnly: true }],
  ["LHV to Wise", { from: LHV_A, to: WISE }],
  ["Wise to LHV", { from: WISE, to: LHV_A }],
];

describe("a fee-reduced own transfer whose legs arrive apart", { timeout: 60_000 }, () => {
  describe.each(ROUTES)("%s", (_name, setup) => {
    describe.each([0, 3])("%i days apart", gap => {
      it.each(["out", "in"] as const)("holds the second leg when the %s leg was imported and booked first", async first => {
        const run = world(setup);
        const out = leg(setup, setup.from, -100);
        const inc = leg(setup, setup.to, 97, gap);
        const [one, two] = first === "out" ? [out, inc] : [inc, out];
        await bring(run, one);
        await run.reconcile();
        const amount = first === "out" ? 100 : 97;
        expect(booked(run, setup)).toEqual([-amount, amount]);
        await bring(run, two);
        await run.reconcile();
        expectBooked(run, setup, [-amount, amount]);
      });

      it.each([["out", 100], ["in", 97]] as const)("holds the other leg of a journal made by hand from the %s statement (%i)", async (first, amount) => {
        const run = world(setup);
        bookByHand(run, setup, amount, first === "out" ? DAY : addDays(DAY, gap));
        await bring(run, first === "out" ? leg(setup, setup.to, 97, gap) : leg(setup, setup.from, -100));
        await run.reconcile();
        expectBooked(run, setup, [-amount, amount]);
      });

      it("books neither leg twice when both wait unconfirmed", async () => {
        const run = world(setup);
        await bring(run, leg(setup, setup.from, -100));
        await bring(run, leg(setup, setup.to, 97, gap));
        await run.reconcile();
        // The Wise import books its own leg at once; the other one then waits.
        const first = setup.from === WISE ? 100 : setup.to === WISE ? 97 : 0;
        expectBooked(run, setup, [first && -first, first]);
      });
    });
  });

  it("names the journal, both ways to settle it, and never offers to book the fee", async () => {
    const run = world(LHV);
    bookByHand(run, LHV, 100);
    await bring(run, leg(LHV, LHV_B, 97));
    await run.reconcile();
    expect(reflessCodes(run)).toEqual(["possible_fee_deducted_transfer"]);
    const reason = run.lastReconDry!.ambiguous_refless[0]!.reason;
    expect(reason).toMatch(/Journal\(s\) #\d+ already move/);
    expect(reason).toContain("never confirm this row");
    expect(reason).toContain("confirm it inline after the owner approves");
  });

  it("analyze and confirm_transaction point at the journal instead of booking", async () => {
    const run = world(LHV);
    bookByHand(run, LHV, 100);
    await bring(run, leg(LHV, LHV_B, 97));
    const row = run.world.ledger.liveTransactions().find(tx => tx.status === "PROJECT")!;
    const [suggestion] = (await call(run, "analyze_unconfirmed_transactions", {})).suggestions!;
    expect(suggestion!.suggested_action).toBe("manual_review");
    expect(suggestion!.distribution).toBeUndefined();
    expect(suggestion!.reason).toContain("after a fee was taken on the way");
    const refused = await call(run, "confirm_transaction", {
      id: row.id, block_on_duplicate: true,
      distributions: [{ related_table: "accounts", related_id: 1020, related_sub_id: LHV_A.dimensionId, amount: 97 }],
    });
    expect(refused.category).toBe("possible_duplicate_posting");
    expect(refused.conflicting_journal_ids).toHaveLength(1);
    expectBooked(run, LHV, [-100, 100]);
  });

  it("the owner can still confirm it as a separate transfer, with a warning that names the journal", async () => {
    const run = world(LHV);
    bookByHand(run, LHV, 100);
    await bring(run, leg(LHV, LHV_B, 97));
    const row = run.world.ledger.liveTransactions().find(tx => tx.status === "PROJECT")!;
    await run.world.ledger.api.transactions.update(row.id!, { clients_id: run.world.ledger.companyClientId } as never);
    const confirmed = await call(run, "confirm_transaction", {
      id: row.id,
      distributions: [{ related_table: "accounts", related_id: 1020, related_sub_id: LHV_A.dimensionId, amount: 97 }],
    });
    expect(JSON.stringify(confirmed)).toMatch(/already move a slightly different amount between these bank accounts/);
    expect(booked(run, LHV)).toEqual([-197, 197]);
  });

  it("recognises the second leg once the booking is corrected to carry the fee", async () => {
    const run = world(LHV);
    const posting = (dim: number, type: "D" | "C", amount: number, account = 1020) => ({ accounts_id: account, accounts_dimensions_id: dim, type, amount });
    await bring(run, leg(LHV, LHV_B, 97));
    run.world.ledger.seedManualJournal({ date: DAY, postings: [
      posting(LHV_A.dimensionId, "C", 100), posting(LHV_B.dimensionId, "D", 97), posting(FEE_DIMENSION, "D", 3, FEE_ACCOUNT),
    ] });
    run.world.ledger.api.journals.invalidateListCache();
    await run.reconcile();
    expect(run.lastReconDry!.already_handled).toHaveLength(1);
    expectBooked(run, LHV, [-100, 97]);
  });

  describe("a separate transfer is still booked", () => {
    it.each([
      ["the difference is larger than a fee", 100, 90, 0],
      ["more arrives than the journal moved", 100, 103, 0],
      ["the journal is more than a week away", 100, 97, 8],
    ])("when %s", async (_why, journal, amount, gap) => {
      const run = world(LHV);
      bookByHand(run, LHV, journal);
      await bring(run, leg(LHV, LHV_B, amount, gap));
      await run.reconcile();
      expectBooked(run, LHV, [-journal - amount, journal + amount]);
    });

    it("when the journal books an earlier row of the same account", async () => {
      const run = world(LHV);
      await bring(run, leg(LHV, LHV_A, -100));
      await run.reconcile();
      await bring(run, leg(LHV, LHV_A, -103, 1));
      await run.reconcile();
      expectBooked(run, LHV, [-203, 203]);
    });

    it("when the journal's own other leg is waiting beside it", async () => {
      const run = world(LHV);
      await bring(run, leg(LHV, LHV_B, 100), leg(LHV, LHV_B, 97, 1));
      bookByHand(run, LHV, 100);
      await run.reconcile();
      expectBooked(run, LHV, [-197, 197]);
    });

    it("and a customer's receipt is not taken for a transfer", async () => {
      const run = world(LHV);
      bookByHand(run, LHV, 100);
      await bring(run, leg(LHV, LHV_B, 97, 0, { name: "Klient OÜ", iban: "EE382200221020145685" }));
      await run.reconcile();
      expect(run.lastReconDry!.ambiguous_refless).toEqual([]);
      const [suggestion] = (await call(run, "analyze_unconfirmed_transactions", {})).suggestions!;
      expect(suggestion?.reason ?? "").not.toContain("fee was taken");
    });
  });
});
