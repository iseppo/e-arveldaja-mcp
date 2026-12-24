import { describe, expect, it, vi } from "vitest";
import { createMockToolServer, getRegisteredToolHandler } from "../__fixtures__/accounting-workflow.js";
import { ConnectionSwitchInterruptedError } from "../connection-safety.js";
import { HttpError } from "../http-client.js";
import { ScenarioRun } from "../__fixtures__/bank-scenario-runner.js";
import { addDays, camtRef, COMPANY, createWorld, LHV_A, LHV_B, WISE, FEE_ACCOUNT, FEE_DIMENSION, type Leg, type World, type WorldBank } from "../__fixtures__/bank-scenario-world.js";
import { period, restoreAllowedPathsAfterEach } from "../__fixtures__/bank-transfer-scenarios.js";
import { parseToolPayload } from "../__fixtures__/mcp-response.js";
import type { ReconInterAccountPayload } from "../banking/reconciliation/presenter.js";
import { registerAnalyzeUnconfirmedTools, type AnalyzeUnconfirmedPayload } from "../tools/analyze-unconfirmed.js";

vi.mock("../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));
restoreAllowedPathsAfterEach();

// analyze_unconfirmed_transactions and the reconcile dry run read the same
// ledger: what reconcile books without asking is never called manual_review,
// and what reconcile holds is never offered for confirmation.
const DAY = "2026-01-20"; // a Tuesday
const UNREGISTERED = "BE68539007547034"; // no own account
let nextId = 1;

/** A journal by hand from LHV_A to LHV_B, on DAY. */
type Journal = { amount: number; label?: string };
interface Fixture {
  company?: string;
  banks?: WorldBank[];
  legs?: Leg[];
  /** Rows without a signed statement direction, as typed in by hand. */
  unsigned?: Array<[WorldBank, number]>;
  /** A row on LHV_B already confirmed as a transfer from LHV_A. */
  confirmed?: Leg;
  journals?: Journal[];
  /** A 100 EUR expense booked from this account on DAY. */
  expense?: WorldBank;
}

const leg = (bank: WorldBank, amount: number, gap = 0, counterparty: Leg["counterparty"] = { name: COMPANY, iban: (bank === LHV_A ? LHV_B : LHV_A).iban }): Leg =>
  ({ id: nextId++, bank, amount, date: addDays(DAY, gap), counterparty, text: "Oma kontode vaheline ülekanne" });
const out = (gap = 0, amount = 100) => leg(LHV_A, -amount, gap);
const inc = (gap = 0, amount = 100) => leg(LHV_B, amount, gap);

/** Books the fixture into a ledger, where only the pending rows wait. */
async function build(fixture: Fixture) {
  const world = createWorld(fixture.banks ?? [LHV_A, LHV_B], fixture.company);
  process.env.EARVELDAJA_ALLOWED_PATHS = world.folder;
  const run = new ScenarioRun(world, expect.getState().currentTestName!);
  for (const bank of world.banks) {
    const legs = (fixture.legs ?? []).filter(row => row.bank === bank);
    if (legs.length > 0) await run.importStatement(bank, legs, period(legs));
  }
  const { transactions, journals } = world.ledger.api;
  if (fixture.confirmed) {
    await run.importStatement(LHV_B, [fixture.confirmed], period([fixture.confirmed]));
    const { id } = world.ledger.liveTransactions().find(row => row.accounts_dimensions_id === LHV_B.dimensionId)!;
    await transactions.update(id!, { clients_id: world.ledger.companyClientId } as never);
    await transactions.confirm(id!, [{ related_table: "accounts", related_id: 1020, related_sub_id: LHV_A.dimensionId, amount: fixture.confirmed.amount }]);
  }
  for (const [bank, amount] of fixture.unsigned ?? []) {
    await transactions.create({
      accounts_dimensions_id: bank.dimensionId, type: amount > 0 ? "D" : "C", amount: Math.abs(amount), cl_currencies_id: "EUR",
      date: DAY, description: "Oma kontode vaheline ülekanne", bank_account_name: COMPANY,
    } as never);
  }
  for (const { amount, label = null } of fixture.journals ?? []) {
    const posting = (bank: WorldBank, type: "D" | "C") => ({ accounts_id: 1020, accounts_dimensions_id: bank.dimensionId, type, amount });
    world.ledger.seedManualJournal({ date: DAY, document_number: label, postings: [posting(LHV_A, "C"), posting(LHV_B, "D")] });
  }
  if (fixture.expense) {
    const { dimensionId } = fixture.expense;
    world.ledger.seedManualJournal({ date: DAY, title: "Kontoritarbed", postings: [
      { accounts_id: 1020, accounts_dimensions_id: dimensionId, type: "C", amount: 100 },
      { accounts_id: FEE_ACCOUNT, accounts_dimensions_id: FEE_DIMENSION, type: "D", amount: 100 },
    ] });
  }
  journals.invalidateListCache();
  transactions.invalidateListCache();
  return world;
}

async function analyze(world: World, args: Record<string, unknown> = {}): Promise<AnalyzeUnconfirmedPayload> {
  const server = createMockToolServer();
  registerAnalyzeUnconfirmedTools(server, world.ledger.api);
  return parseToolPayload<AnalyzeUnconfirmedPayload>((await getRegisteredToolHandler(server, "analyze_unconfirmed_transactions")(args)).content[0]!.text);
}

const waiting = (world: World) => world.ledger.liveTransactions().filter(row => row.status === "PROJECT");

async function answers(fixture: Fixture, args: Record<string, unknown> = {}) {
  const world = await build(fixture);
  const before = world.ledger.mutations.length;
  const dry = parseToolPayload<ReconInterAccountPayload>((await world.recon({})).content[0]!.text);
  const analyzed = await analyze(world, args);
  expect(world.ledger.mutations).toHaveLength(before);
  return { dry, analyzed, rows: waiting(world) };
}

type Answer = "pair" | "alone" | "held";
/** A pair by the ids of its two rows. */
const pairName = (outId: number, inId: number) => `pair ${outId}+${inId}`;

/** What reconcile does with each waiting row. */
function reconcileAnswers({ dry, rows }: Awaited<ReturnType<typeof answers>>): string[] {
  const alone = new Set(dry.one_sided.map(row => row.transaction_id));
  return rows.map(row => {
    const pair = dry.pairs.find(p => p.outgoing_transaction_id === row.id || p.incoming_transaction_id === row.id);
    return pair ? pairName(pair.outgoing_transaction_id, pair.incoming_transaction_id) : alone.has(row.id!) ? "alone" : "held";
  });
}

/** What analyze advises for each waiting row; every advice that is neither a transfer nor a review fails the comparison. */
function analyzeAnswers({ analyzed, rows }: Awaited<ReturnType<typeof answers>>) {
  return rows.map(row => {
    const suggestion = analyzed.suggestions.find(s => s.transaction_id === row.id)!;
    if (suggestion.suggested_action === "manual_review") return suggestion.distribution ? "review with a distribution" : "held";
    if (suggestion.suggested_action !== "confirm_inter_account") return suggestion.suggested_action;
    if (suggestion.distribution) return "alone";
    const ids = suggestion.reason.match(/^Transactions (\d+) and (\d+) are the two sides of one own-account transfer\. .*confirms \1, deletes the duplicate row \2\)/);
    return ids ? pairName(Number(ids[1]), Number(ids[2])) : "a transfer without a distribution or a named pair";
  });
}

const oldJournal = (amount = 100): Journal[] => [{ amount, label: "ULEKANNE-1" }];

const CASES: Array<[string, () => Fixture, Answer[]]> = [
  // Reconcile books these pairs itself.
  ["a pair", () => ({ legs: [out(), inc()] }), ["pair", "pair"]],
  ["a pair three days after a labelled journal of its amount", () => ({ legs: [out(3), inc(3)], journals: oldJournal() }), ["pair", "pair"]],
  ["a pair three days after a journal without a label", () => ({ legs: [out(3), inc(3)], journals: [{ amount: 100 }] }), ["pair", "pair"]],
  ["a pair beside a slightly larger journal", () => ({ legs: [out(1), inc(1)], journals: [{ amount: 102 }] }), ["pair", "pair"]],
  ["a pair beside a slightly smaller journal", () => ({ legs: [out(1), inc(1)], journals: [{ amount: 98 }] }), ["pair", "pair"]],
  ["a pair over a weekend near an old journal", () => ({ legs: [out(3), inc(6)], journals: oldJournal() }), ["pair", "pair"]],
  ["a pair by company name only near an old journal", () => ({
    legs: [leg(LHV_A, -100, 3, { name: COMPANY }), leg(LHV_B, 100, 3, { name: COMPANY })], journals: oldJournal(),
  }), ["pair", "pair"]],
  ["a pair whose outgoing row names an unregistered IBAN", () => ({ legs: [leg(LHV_A, -100, 0, { name: COMPANY, iban: UNREGISTERED }), inc()] }), ["pair", "pair"]],
  ["a pair whose outgoing row could go to several accounts", () => ({ banks: [LHV_A, LHV_B, WISE], legs: [leg(LHV_A, -100, 0, { name: COMPANY }), inc()] }), ["pair", "pair"]],
  ["a pair and a separate transfer beside it", () => ({ legs: [out(3), inc(3), inc(4, 50)], journals: oldJournal() }), ["pair", "pair", "alone"]],
  ["a pair of a company with a three-letter name, one row naming only the company", () => ({
    company: "XYZ OÜ", legs: [leg(LHV_A, -100, 0, { name: "XYZ OÜ", iban: LHV_B.iban }), leg(LHV_B, 100, 0, { name: "XYZ OÜ" })],
  }), ["pair", "pair"]],
  ["the same with the incoming row naming the account", () => ({
    company: "XYZ OÜ", legs: [leg(LHV_A, -100, 0, { name: "XYZ OÜ" }), leg(LHV_B, 100, 0, { name: "XYZ OÜ", iban: LHV_A.iban })],
  }), ["pair", "pair"]],
  ["a pair beside an unrelated expense of its amount from the sending account", () => ({ legs: [out(), inc()], expense: LHV_A }), ["pair", "pair"]],
  ["the same a day later", () => ({ legs: [out(1), inc(1)], expense: LHV_A }), ["pair", "pair"]],
  // One waiting row alone.
  ["one row", () => ({ legs: [inc()] }), ["alone"]],
  ["one row near a journal of its amount", () => ({ legs: [inc(6)], journals: oldJournal() }), ["held"]],
  ["one row near a journal that differs by a fee", () => ({ legs: [inc(0, 97)], journals: [{ amount: 100 }] }), ["held"]],
  ["one row whose booked other side names a third account", () => ({
    banks: [LHV_A, LHV_B, WISE], legs: [out()], confirmed: leg(LHV_B, 100, 0, { name: COMPANY, iban: WISE.iban }),
  }), ["held"]],
  // Two or more waiting rows that reconcile leaves for the owner.
  ["one outgoing and two equal incoming rows", () => ({ legs: [out(), inc(), inc()] }), ["held", "held", "held"]],
  ["both rows of a company with a three-letter name naming only the company", () => ({
    company: "XYZ OÜ", legs: [leg(LHV_A, -100, 0, { name: "XYZ OÜ" }), leg(LHV_B, 100, 0, { name: "XYZ OÜ" })],
  }), ["held", "held"]],
  ["two candidates when the company has three accounts and the outgoing row names none", () => ({
    banks: [LHV_A, LHV_B, WISE], legs: [leg(LHV_A, -100, 0, { name: COMPANY }), inc(), inc()],
  }), ["held", "held", "held"]],
  ["the same near an old journal", () => ({ legs: [out(3), inc(3), inc(3)], journals: oldJournal() }), ["held", "held", "held"]],
  ["two equal outgoing and one incoming row", () => ({ legs: [out(), out(), inc()] }), ["held", "held", "held"]],
  ["two equal pairs on one day", () => ({ legs: [out(), out(), inc(), inc()] }), ["held", "held", "held", "held"]],
  ["two rows without a proven direction", () => ({ unsigned: [[LHV_A, -100], [LHV_B, 100]] }), ["held", "held"]],
  ["a mirror row without a proven direction", () => ({ legs: [out()], unsigned: [[LHV_B, 100]] }), ["alone", "held"]],
  ["two outgoing rows naming each other's account", () => ({ legs: [out(), leg(LHV_B, -100)] }), ["held", "held"]],
  ["a pair without own-origin evidence", () => ({
    legs: [leg(LHV_A, -100, 0, { name: COMPANY, iban: UNREGISTERED }), leg(LHV_B, 100, 0, { name: COMPANY, iban: "BE71096123456769" })],
  }), ["held", "held"]],
  ["rows that differ by a fee", () => ({ legs: [out(), inc(0, 97)] }), ["held", "held"]],
  ["rows that differ by a fee, three days apart", () => ({ legs: [out(), inc(3, 97)] }), ["held", "held"]],
  ["equal rows six days apart", () => ({ legs: [out(), inc(6)] }), ["held", "held"]],
  ["a pair already booked under its own bank reference on another date", () => {
    const outgoing = out(20);
    return { legs: [outgoing, inc(20)], journals: [{ amount: 100, label: camtRef(outgoing) }] };
  }, ["held", "held"]],
];

describe("analyze_unconfirmed_transactions agrees with the reconcile dry run", () => {
  it.each(CASES)("%s", async (_name, fixture, expected) => {
    nextId = 1;
    const result = await answers(fixture());
    const reconciled = reconcileAnswers(result);
    expect(reconciled.map(answer => answer.replace(/ \d.*/, ""))).toEqual(expected);
    expect(analyzeAnswers(result)).toEqual(reconciled);
  });

  it("names both rows of a pair and warns against confirming either alone, also when only one account is analyzed", async () => {
    nextId = 1;
    const { dry, analyzed, rows } = await answers({ legs: [out(3), inc(3)], journals: oldJournal() }, { accounts_dimensions_id: LHV_B.dimensionId });
    const { outgoing_transaction_id: outId, incoming_transaction_id: inId } = dry.pairs[0]!;
    expect(rows).toHaveLength(2);
    expect(analyzed.suggestions).toHaveLength(1);
    expect(analyzed.suggestions[0]!.transaction_id).toBe(inId);
    expect(analyzed.suggestions[0]!.reason).toContain(`confirms ${outId}, deletes the duplicate row ${inId}`);
    expect(analyzed.suggestions[0]!.reason).toContain("Do not confirm either row on its own");
  });

  it("keeps likely_duplicate for a row beside an unrelated expense of its amount when reconcile books no pair", async () => {
    nextId = 1;
    const { analyzed } = await answers({ legs: [out()], expense: LHV_A });
    expect(analyzed.suggestions.map(s => s.suggested_action)).toEqual(["likely_duplicate"]);
  });

  it("keeps the code of a transfer to an unregistered IBAN when another account has a waiting transfer", async () => {
    nextId = 1;
    const { analyzed, rows } = await answers({ legs: [leg(LHV_A, -100, 0, { name: COMPANY, iban: UNREGISTERED }), inc(0, 40)] });
    expect(analyzed.suggestions.find(s => s.transaction_id === rows[0]!.id)).toMatchObject({ suggested_action: "manual_review", code: "unregistered_iban_needs_mirror" });
  });

  describe("when a waiting row cannot be read", () => {
    const stranger = { name: "Klient AS", iban: "EE382200221020145685" };
    /** The analysis of `legs` plus an unrelated waiting receipt whose detail read fails with `error`. */
    async function analyzeWithFailedRead(legs: Leg[], error: Error, args: Record<string, unknown> = {}, banks?: WorldBank[]) {
      const receipt = leg(LHV_A, 33, 0, stranger);
      const world = await build({ legs: [...legs, receipt], ...(banks ? { banks } : {}) });
      const unread = waiting(world).find(row => row.amount === 33)!.id!;
      const { transactions } = world.ledger.api;
      const get = transactions.get.bind(transactions);
      const read = vi.spyOn(transactions, "get").mockImplementation(async id => { if (id === unread) throw error; return get(id); });
      return { unread, result: analyze(world, args), failedReads: () => read.mock.calls.filter(([id]) => id === unread).length };
    }
    const outage = () => new HttpError("upstream says no", 500, "GET", "/transactions/1");

    it.each([[{}, 3], [{ accounts_dimensions_id: LHV_B.dimensionId }, 1]] as const)("holds the transfer rows and answers the others as before (%j)", async (args, count) => {
      nextId = 1;
      const { unread, result, failedReads } = await analyzeWithFailedRead([out(), inc()], outage(), args);
      const { suggestions } = await result;
      expect(suggestions).toHaveLength(count);
      for (const suggestion of suggestions) {
        expect(suggestion.suggested_action).toBe("manual_review");
        expect(suggestion.distribution).toBeUndefined();
        expect(suggestion.reason).not.toContain("upstream says no");
        if (suggestion.transaction_id === unread) expect(suggestion.reason).toBe("No automatic match found");
        else expect(suggestion.reason).toContain("could not be checked");
      }
      expect(failedReads()).toBe(1);
    });

    it("holds a row that could go to several own accounts too", async () => {
      nextId = 1;
      const { unread, result } = await analyzeWithFailedRead([leg(LHV_A, -100, 0, { name: COMPANY }), inc()], outage(), {}, [LHV_A, LHV_B, WISE]);
      for (const suggestion of (await result).suggestions) {
        if (suggestion.transaction_id !== unread) expect(suggestion.reason).toContain("could not be checked");
        expect(suggestion.suggested_action).toBe("manual_review");
      }
    });

    it("still suggests a lone transfer, which needs no pair check", async () => {
      nextId = 1;
      const { unread, result, failedReads } = await analyzeWithFailedRead([inc()], outage());
      const transfer = (await result).suggestions.find(s => s.transaction_id !== unread)!;
      expect(transfer.suggested_action).toBe("confirm_inter_account");
      expect(transfer.distribution).toBeDefined();
      expect(failedReads()).toBe(0);
    });

    it.each([
      ["a refused key", () => new HttpError("Unauthorized", 401, "GET", "/transactions/1")],
      ["a company switch", () => new ConnectionSwitchInterruptedError("analyze_unconfirmed_transactions", true, 0)],
    ])("still fails on %s", async (_name, error) => {
      nextId = 1;
      const thrown = error();
      const { result } = await analyzeWithFailedRead([out(), inc()], thrown);
      await expect(result).rejects.toBe(thrown);
    });
  });
});
