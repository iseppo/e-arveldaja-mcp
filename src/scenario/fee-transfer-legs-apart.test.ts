import { afterAll, describe, expect, it, vi } from "vitest";
import { createMockToolServer, getRegisteredToolHandler } from "../__fixtures__/accounting-workflow.js";
import { ScenarioRun } from "../__fixtures__/bank-scenario-runner.js";
import { addDays, camtRef, COMPANY, createWorld, FEE_ACCOUNT, FEE_DIMENSION, LHV_A, LHV_B, WISE, wiseId, type Leg, type WorldBank } from "../__fixtures__/bank-scenario-world.js";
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
  suggestions?: Array<{ transaction_id: number; suggested_action: string; reason: string; distribution?: unknown }>;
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

  describe("the steps the hold names settle it for good", () => {
    const FEE = { related_table: "accounts", related_id: FEE_ACCOUNT, related_sub_id: FEE_DIMENSION, amount: 3 };
    const posting = (bank: WorldBank, type: "D" | "C", amount: number) => ({ accounts_id: 1020, accounts_dimensions_id: bank.dimensionId, type, amount });
    const feePosting = { accounts_id: FEE_ACCOUNT, accounts_dimensions_id: FEE_DIMENSION, type: "D" as const, amount: 3 };
    const live = (run: ScenarioRun, amount: number) => run.world.ledger.liveTransactions().find(tx => tx.amount === amount)!.id!;

    /**
     * Imports every statement again. A deleted row may come back, but then no
     * tool offers or accepts to book it, and the totals stay the statements'.
     */
    async function expectSettled(run: ScenarioRun, setup: Setup, totals = [-100, 97]): Promise<void> {
      expect(booked(run, setup)).toEqual(totals);
      for (const source of [...run.sources]) await run.reimport(source);
      const waiting = run.world.ledger.liveTransactions().filter(tx => tx.status === "PROJECT");
      const { suggestions } = await call(run, "analyze_unconfirmed_transactions", {});
      for (const row of waiting) {
        expect(suggestions!.find(s => s.transaction_id === row.id)!.suggested_action).toMatch(/^(manual_review|likely_duplicate)$/);
        const other = row.accounts_dimensions_id === setup.from.dimensionId ? setup.to : setup.from;
        const refused = await call(run, "confirm_transaction", { id: row.id, block_on_duplicate: true, distributions: [
          { related_table: "accounts", related_id: 1020, related_sub_id: other.dimensionId, amount: row.amount },
        ] });
        expect(refused.category).toBe("possible_duplicate_posting");
      }
      await run.reconcile();
      expect(run.lastReconDry!.one_sided).toEqual([]);
      expect(booked(run, setup)).toEqual(totals);
    }

    describe.each([0, 1, 2, 3, 6])("legs %i days apart", gap => {
      it.each(["out", "in"])("bank rows, the %s leg booked first: the outgoing row carries the fee split", async first => {
        const run = world(LHV);
        const legs = [leg(LHV, LHV_A, -100), leg(LHV, LHV_B, 97, gap)];
        if (first === "in") legs.reverse();
        await bring(run, legs[0]!);
        await run.reconcile();
        await bring(run, legs[1]!);
        const { api } = run.world.ledger;
        const [outRow, inRow] = [live(run, 100), live(run, 97)];
        await api.transactions.invalidate(first === "out" ? outRow : inRow);
        await api.transactions.update(outRow, { clients_id: run.world.ledger.companyClientId } as never);
        await call(run, "confirm_transaction", { id: outRow, block_on_duplicate: true, distributions: [
          { related_table: "accounts", related_id: 1020, related_sub_id: LHV_B.dimensionId, amount: 97 }, FEE,
        ] });
        await api.transactions.delete(inRow);
        await expectSettled(run, LHV);
      });

      it.each([["out", 100], ["in", 97]] as const)("a hand journal from the %s statement is corrected", async (first, amount) => {
        const run = world(LHV);
        bookByHand(run, LHV, amount, first === "out" ? DAY : addDays(DAY, gap));
        await bring(run, leg(LHV, LHV_A, -100));
        await bring(run, leg(LHV, LHV_B, 97, gap));
        await run.reconcile();
        const { api } = run.world.ledger;
        const [journal] = await api.journals.listAllWithPostings();
        await api.journals.invalidate(journal!.id!);
        await api.journals.update(journal!.id!, { postings: [posting(LHV_A, "C", 100), posting(LHV_B, "D", 97), feePosting] } as never);
        await api.journals.confirm(journal!.id!);
        for (const row of run.world.ledger.liveTransactions()) await api.transactions.delete(row.id!);
        await expectSettled(run, LHV);
      });

      const WISE_WAYS = [["into Wise", { from: LHV_A, to: WISE }], ["out of Wise", { from: WISE, to: LHV_A }]] as Array<[string, Setup]>;
      it.each(WISE_WAYS)("a held Wise row %s: one journal labelled with the Wise ID", async (_way, setup) => {
        const run = world(setup);
        const legs = [leg(setup, setup.from, -100), leg(setup, setup.to, 97, gap)];
        const [bankLeg, wiseLeg] = setup.from === WISE ? [legs[1]!, legs[0]!] : [legs[0]!, legs[1]!];
        await bring(run, bankLeg);
        await run.reconcile();
        await bring(run, wiseLeg);
        const { api } = run.world.ledger;
        const bankRow = live(run, Math.abs(bankLeg.amount));
        await api.transactions.invalidate(bankRow);
        run.world.ledger.seedManualJournal({ date: wiseLeg.date, document_number: wiseId(wiseLeg), postings: [
          posting(setup.from, "C", 100), posting(setup.to, "D", 97), feePosting,
        ] });
        api.journals.invalidateListCache();
        await api.transactions.delete(bankRow);
        await expectSettled(run, setup);
      });

      it.each(WISE_WAYS)("a transfer %s without a fee, one journal labelled with the Wise ID", async (_way, setup) => {
        const run = world(setup);
        const legs = [leg(setup, setup.from, -100), leg(setup, setup.to, 100, gap)];
        const [bankLeg, wiseLeg] = setup.from === WISE ? [legs[1]!, legs[0]!] : [legs[0]!, legs[1]!];
        run.world.ledger.seedManualJournal({ date: wiseLeg.date, document_number: wiseId(wiseLeg), postings: [
          posting(setup.from, "C", 100), posting(setup.to, "D", 100),
        ] });
        await bring(run, bankLeg);
        await expectSettled(run, setup, [-100, 100]);
      });
    });
  });

  describe("ordinary repeated transfers with labelled journals stay automatic", () => {
    const labelled = (run: ScenarioRun, label: string, date: string) => {
      run.world.ledger.seedManualJournal({ date, document_number: label, postings: [
        { accounts_id: 1020, accounts_dimensions_id: LHV_A.dimensionId, type: "C", amount: 100 },
        { accounts_id: 1020, accounts_dimensions_id: LHV_B.dimensionId, type: "D", amount: 100 },
      ] });
      run.world.ledger.api.journals.invalidateListCache();
    };

    it.each([3, 6])("when the earlier journal carries the reference of an earlier row, %i days before", async days => {
      const run = world(LHV);
      const earlier = leg(LHV, LHV_B, 100);
      await bring(run, earlier, leg(LHV, LHV_B, 100, days));
      labelled(run, camtRef(earlier), DAY);
      await run.reconcile();
      expect(run.lastReconDry!.ambiguous_refless).toEqual([]);
      expectBooked(run, LHV, [-200, 200]);
    });

    it.each([3, 6])("when both legs of the new transfer are there, %i days after a journal with another label", async days => {
      const run = world(LHV);
      await bring(run, leg(LHV, LHV_A, -100, days));
      await bring(run, leg(LHV, LHV_B, 100, days));
      labelled(run, "ULEKANNE-1", DAY);
      await run.reconcile();
      expect(run.lastReconDry!.ambiguous_refless).toEqual([]);
      expectBooked(run, LHV, [-200, 200]);
    });

    it("when the journal is more than a week away", async () => {
      const run = world(LHV);
      await bring(run, leg(LHV, LHV_B, 100, 8));
      labelled(run, "ULEKANNE-1", DAY);
      await run.reconcile();
      expectBooked(run, LHV, [-200, 200]);
    });

    it("but one new leg alone, within a week of a journal nobody accounts for, waits", async () => {
      const run = world(LHV);
      await bring(run, leg(LHV, LHV_B, 100, 6));
      labelled(run, "ULEKANNE-1", DAY);
      await run.reconcile();
      expect(reflessCodes(run)).toEqual(["transfer_leg_outside_date_gap"]);
      expectBooked(run, LHV, [-100, 100]);
    });
  });

  describe("a waiting row of the journal's amount releases only the journal it is the other leg of", () => {
    /** The analyze answer for the waiting 97.00 row. */
    const analyzed97 = async (run: ScenarioRun) => {
      const row = run.world.ledger.liveTransactions().find(tx => tx.status === "PROJECT" && tx.amount === 97)!;
      return (await call(run, "analyze_unconfirmed_transactions", {})).suggestions!.find(s => s.transaction_id === row.id)!;
    };
    const inOrder = (legs: Leg[], order: string) => order === "the 97 first" ? [...legs].reverse() : legs;

    describe.each(["the 100 first", "the 97 first"])("%s", order => {
      it.each([3, 6, 7])("A: a second transfer of 100, %i days later, does not hide the first one's journal", async days => {
        const run = world(LHV);
        await bring(run, leg(LHV, LHV_A, -100));
        await run.reconcile();
        await bring(run, leg(LHV, LHV_A, -100, days));
        await bring(run, ...inOrder([leg(LHV, LHV_B, 100, days), leg(LHV, LHV_B, 97, 1)], order));
        expect((await analyzed97(run)).suggested_action).toBe("manual_review");
        await run.reconcile();
        expect(run.world.ledger.liveTransactions().find(tx => tx.amount === 97)!.status).toBe("PROJECT");
        expectBooked(run, LHV, [-200, 200]);
      });

      it("B: a 100 row that is the other leg of one journal is not the other leg of the next", async () => {
        const run = world(LHV);
        await bring(run, ...inOrder([leg(LHV, LHV_B, 100, 1), leg(LHV, LHV_B, 97, 8)], order));
        bookByHand(run, LHV, 100);
        bookByHand(run, LHV, 100, addDays(DAY, 7));
        expect((await analyzed97(run)).suggested_action).toBe("manual_review");
        await run.reconcile();
        expect(run.lastReconDry!.already_handled).toHaveLength(1);
        expectBooked(run, LHV, [-200, 200]);
      });

      it("the journal's own other leg waiting beside it releases the row", async () => {
        const run = world(LHV);
        await bring(run, ...inOrder([leg(LHV, LHV_B, 100), leg(LHV, LHV_B, 97, 1)], order));
        bookByHand(run, LHV, 100);
        expect((await analyzed97(run)).suggested_action).toBe("confirm_inter_account");
        await run.reconcile();
        expectBooked(run, LHV, [-197, 197]);
      });

      it("two journals and two waiting legs release it too", async () => {
        const run = world(LHV);
        await bring(run, ...inOrder([leg(LHV, LHV_B, 100), leg(LHV, LHV_B, 100, 3), leg(LHV, LHV_B, 97, 4)], order));
        bookByHand(run, LHV, 100);
        bookByHand(run, LHV, 100, addDays(DAY, 3));
        await run.reconcile();
        expectBooked(run, LHV, [-297, 297]);
      });
    });

    it.each(["out first", "in first"])("three close transfers of 100, 98 and 102 with exact legs are not held (%s)", async order => {
      const run = world(LHV);
      const outs = [leg(LHV, LHV_A, -100), leg(LHV, LHV_A, -98, 2), leg(LHV, LHV_A, -102, 4)];
      const ins = [leg(LHV, LHV_B, 100), leg(LHV, LHV_B, 98, 2), leg(LHV, LHV_B, 102, 4)];
      for (const legs of order === "out first" ? [outs, ins] : [ins, outs]) await bring(run, ...legs);
      await run.reconcile();
      expect(run.lastReconDry!.ambiguous_refless).toEqual([]);
      expectBooked(run, LHV, [-300, 300]);
    });

    it("the same three, one account reconciled before the other's statement comes", async () => {
      const run = world(LHV);
      await bring(run, leg(LHV, LHV_A, -100), leg(LHV, LHV_A, -98, 2), leg(LHV, LHV_A, -102, 4));
      await run.reconcile();
      await bring(run, leg(LHV, LHV_B, 100), leg(LHV, LHV_B, 98, 2), leg(LHV, LHV_B, 102, 4));
      await run.reconcile();
      expect(run.lastReconDry!.ambiguous_refless).toEqual([]);
      expectBooked(run, LHV, [-300, 300]);
    });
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
