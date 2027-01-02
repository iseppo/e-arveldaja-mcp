// Astra review 2027-01-01: reconciliation booked a currency exchange between two own accounts twice, because each
// bank states its own EUR value (92.10 left LHV, the 100 USD that reached Wise are worth 92.41). Also: a journal
// that appeared after the plan was matched, and the other row confirmed by hand at the same moment.
import { describe, expect, it, vi } from "vitest";
import { createMockToolServer, getRegisteredToolHandler } from "../../__fixtures__/accounting-workflow.js";
import { addDays, COMPANY, createWorld, LHV_A, LHV_B, WISE, type WorldBank } from "../../__fixtures__/bank-scenario-world.js";
import { parseToolPayload } from "../../__fixtures__/mcp-response.js";
import { createTestRuntimeSafetyContext } from "../../__fixtures__/runtime-safety.js";
import { registerAnalyzeUnconfirmedTools } from "../../tools/analyze-unconfirmed.js";
import { registerTransactionTools } from "../../tools/crud/transactions.js";
import type { ReconInterAccountPayload } from "./presenter.js";

vi.mock("../../audit-log.js", () => ({ logAudit: vi.fn() }));
vi.mock("../../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));

const DAY = "2026-03-18"; // a Wednesday

function setup() {
  const world = createWorld([LHV_A, LHV_B, WISE]);
  const { ledger } = world;
  const server = createMockToolServer();
  registerTransactionTools(server, ledger.api, createTestRuntimeSafetyContext());
  registerAnalyzeUnconfirmedTools(server, ledger.api);
  let serial = 0;
  /** A PROJECT row of `bank` naming `other`'s IBAN: negative = money out. `usd`: the foreign amount, `amount` its EUR value. */
  const row = async (bank: WorldBank, other: WorldBank, amount: number, { usd = undefined as number | undefined, date = DAY } = {}) => {
    const created = await ledger.client.post<{ created_object_id: number }>("/transactions", {
      accounts_dimensions_id: bank.dimensionId, type: amount > 0 ? "D" : "C", date,
      amount: usd ?? Math.abs(amount), cl_currencies_id: usd ? "USD" : "EUR", ...(usd ? { currency_rate: usd / Math.abs(amount) } : {}),
      description: `WISE:T${++serial} Oma kontode vahel [source_direction=${amount > 0 ? "IN" : "OUT"}]`,
      bank_account_name: COMPANY, bank_account_no: other.iban, clients_id: ledger.companyClientId,
    });
    const id = created.created_object_id!;
    ledger.transactions.get(id)!.bank_account_no = other.iban; // the API leaves it out of a create
    expect(ledger.transactions.get(id)!.base_amount ?? Math.abs(amount)).toBeCloseTo(Math.abs(amount), 2);
    return id;
  };
  const confirmBody = (to: WorldBank, amount: number) => [{ related_table: "accounts", related_id: 1020, related_sub_id: to.dimensionId, amount }];
  const byHand = (from: WorldBank, to: WorldBank, amount: number, date = DAY) => ledger.seedManualJournal({ date, document_number: null, postings: [
    { accounts_id: 1020, accounts_dimensions_id: from.dimensionId, type: "C", amount }, { accounts_id: 1020, accounts_dimensions_id: to.dimensionId, type: "D", amount },
  ] });
  return {
    world, ledger, row, byHand,
    confirmTool: (id: number, to: WorldBank, amount: number, args: Record<string, unknown> = {}) =>
      getRegisteredToolHandler(server, "confirm_transaction")({ id, distributions: confirmBody(to, amount), ...args }),
    analyze: async () => (await getRegisteredToolHandler(server, "analyze_unconfirmed_transactions")({})).content[0]!.text,
    confirmInUi: (id: number, to: WorldBank, amount: number) => ledger.client.patch(`/transactions/${id}/register`, confirmBody(to, amount)),
    dry: async () => parseToolPayload<ReconInterAccountPayload>((await world.recon({})).content[0]!.text),
    booked: (...banks: WorldBank[]) => banks.map(bank => ledger.bookedCents(bank.dimensionId) / 100),
  };
}

/** The journals appear right after execute matched the plan again (its first journal read). */
function afterRematch(w: ReturnType<typeof setup>, act: () => unknown) {
  const journals = w.ledger.api.journals;
  const list = journals.listAllWithPostings.bind(journals);
  let calls = 0;
  journals.listAllWithPostings = async (...args: Parameters<typeof list>) => {
    const result = await list(...args);
    if (++calls === 1) await act();
    return result;
  };
}

describe("a currency exchange between own accounts", () => {
  it.each([
    ["more arrives than left", -92.1, 92.41], ["less arrives than left", -92.5, 92.41], ["a day later", -92.1, 92.41, 1], ["5 days later", -92.1, 92.41, 5],
  ] as const)("holds both waiting rows when %s", async (_label, out, inc, gap: number = 0) => {
    const w = setup();
    const eur = await w.row(LHV_A, WISE, out);
    const usd = await w.row(WISE, LHV_A, inc, { usd: 100, date: addDays(DAY, gap) });
    const dry = await w.dry();
    expect(dry.matched_one_sided + dry.matched_pairs).toBe(0);
    const held = dry.ambiguous_pairs.flatMap(pair => [pair.outgoing_transaction_id, ...pair.candidate_incoming_transaction_ids]);
    expect([...new Set(held)].sort()).toEqual([eur, usd]);
  });

  it("books the one row that waits alone, and two rows too far apart in value", async () => {
    const w = setup();
    await w.row(LHV_A, WISE, -92.1);
    expect((await w.dry()).matched_one_sided).toBe(1);
    await w.row(WISE, LHV_A, 120, { usd: 130 });
    expect((await w.dry()).matched_one_sided).toBe(2);
  });

  it("two EUR rows stay separate when more arrives than left", async () => {
    const w = setup();
    await w.row(LHV_A, WISE, -92.1);
    await w.row(WISE, LHV_A, 92.41);
    expect((await w.dry()).matched_one_sided).toBe(2);
  });

  it.each([-92.5, -92.1])("holds the USD row when the EUR row (%d) is already booked", async out => {
    const w = setup();
    const eur = await w.row(LHV_A, WISE, out);
    await w.confirmInUi(eur, WISE, -out);
    const usd = await w.row(WISE, LHV_A, 92.41, { usd: 100 });
    const dry = await w.dry();
    expect(dry.matched_one_sided).toBe(0);
    expect(dry.ambiguous_refless).toEqual([expect.objectContaining({ transaction_ids: [usd], code: "conflicting_transfer_amounts" })]);
    expect(dry.ambiguous_refless[0]!.reason).toContain("one side is in another currency");
    expect(dry.ambiguous_refless[0]!.reason).toContain("never confirm this row, delete it after the owner approves");
    expect(await w.analyze()).toContain("one side is in another currency");
  });

  it("holds the EUR row when the USD row is already booked, but not a second exchange from the same account", async () => {
    const w = setup();
    await w.confirmInUi(await w.row(WISE, LHV_A, 92.41, { usd: 100 }), LHV_A, 92.41);
    const eur = await w.row(LHV_A, WISE, -92.45);
    const held = (await w.dry()).ambiguous_refless;
    expect(held.map(row => row.transaction_ids)).toEqual([[eur]]);
    // The EUR account must show what its bank shows: 92.45, not the 92.41 of the other bank.
    for (const text of [held[0]!.reason, await w.analyze()]) {
      expect(text).toContain(`invalidate that row, confirm transaction ${eur} (the EUR bank's own amount), then delete the foreign-currency row`);
      expect(text).not.toContain("delete it after the owner approves");
    }
    const again = setup();
    await again.confirmInUi(await again.row(WISE, LHV_A, 92.41, { usd: 100 }), LHV_A, 92.41);
    await again.row(WISE, LHV_A, 92.38, { usd: 100 });
    expect((await again.dry()).matched_one_sided).toBe(1);
  });
});

describe("equal transfers between the same accounts", () => {
  /** Two real transfers of 600, both booked: the first from its outgoing row, the second from its incoming row `gap` days later. */
  async function bothBooked(gap: number) {
    const w = setup();
    const journalOf = (row: number) => [...w.ledger.journals.values()].find(journal => journal.operations_id === row)!.id!;
    const out1 = await w.row(LHV_A, LHV_B, -600);
    await w.confirmInUi(out1, LHV_B, 600);
    const in2 = await w.row(LHV_B, LHV_A, 600, { date: addDays(DAY, gap) });
    await w.confirmInUi(in2, LHV_A, 600);
    return { w, j1: journalOf(out1), j2: journalOf(in2), out2: await w.row(LHV_A, LHV_B, -600) };
  }
  const nothingBooks = (dry: ReconInterAccountPayload) => expect(dry.matched_one_sided + dry.matched_pairs).toBe(0);

  it("the second outgoing row is booked by the journal of its own incoming row", async () => {
    const { w, j2, out2 } = await bothBooked(0);
    const dry = await w.dry();
    nothingBooks(dry);
    expect(dry.ambiguous_refless).toEqual([]);
    expect(dry.already_handled).toEqual([expect.objectContaining({ transaction_id: out2, existing_journal_id: j2 })]);
  });

  it("with the first incoming row waiting too, each row has the other row's journal", async () => {
    const { w, j1, j2, out2 } = await bothBooked(0);
    const in1 = await w.row(LHV_B, LHV_A, 600);
    const dry = await w.dry();
    nothingBooks(dry);
    expect([...dry.ambiguous_refless, ...dry.ambiguous_pairs]).toEqual([]);
    expect(dry.already_handled.map(row => [row.transaction_id, row.existing_journal_id]).sort()).toEqual([[out2, j2], [in1, j1]].sort());
    for (const row of dry.already_handled) expect(row.reason).toContain("count the equal transfers on both bank statements");
  });

  it.each([false, true])("a booking 4 days later is named, never called missing (first incoming row waiting: %s)", async waiting => {
    const { w, j2, out2 } = await bothBooked(4);
    if (waiting) await w.row(LHV_B, LHV_A, 600);
    const dry = await w.dry();
    nothingBooks(dry);
    const held = dry.ambiguous_refless.find(row => row.transaction_ids.includes(out2))!;
    expect(held.reason).toContain(`#${j2}`);
    expect(held.reason).toContain("may already be booked");
    expect(held.reason).not.toContain("not booked yet");
  });

  it("of three, the one that is not booked is held with the journal named, and can be confirmed", async () => {
    const { w, j2, out2 } = await bothBooked(0);
    const out3 = await w.row(LHV_A, LHV_B, -600);
    const dry = await w.dry();
    nothingBooks(dry);
    expect(dry.already_handled).toEqual([]);
    expect(dry.ambiguous_refless.flatMap(row => row.transaction_ids).sort()).toEqual([out2, out3].sort());
    for (const row of dry.ambiguous_refless) expect(row.reason).toContain(`#${j2}`);
    await w.confirmTool(out3, LHV_B, 600);
    expect(w.booked(LHV_A, LHV_B)).toEqual([-1200, 1200]);
    await w.confirmTool(out3, LHV_B, 600, { acknowledged_duplicate_journal_ids: [j2] });
    expect(w.booked(LHV_A, LHV_B)).toEqual([-1800, 1800]);
  });

  it("two rows, two journals from the other account: both are booked", async () => {
    const { w, out2 } = await bothBooked(0);
    await w.confirmInUi(await w.row(LHV_B, LHV_A, 600), LHV_A, 600);
    const out3 = await w.row(LHV_A, LHV_B, -600);
    const dry = await w.dry();
    nothingBooks(dry);
    expect([...dry.already_handled.map(row => row.transaction_id), ...dry.ambiguous_refless.flatMap(row => row.transaction_ids)].sort()).toEqual([out2, out3].sort());
    expect(JSON.stringify(dry.ambiguous_refless)).not.toContain("not booked yet");
  });

  const dryWithDeletes = async (w: ReturnType<typeof setup>) =>
    parseToolPayload<ReconInterAccountPayload>((await w.world.recon({ delete_proposed_mirrors: true })).content[0]!.text);

  it.each([true, false])("offers no deletion when two journals could be the row's booking (an own booked row beside them: %s)", async ownBooked => {
    // The other rows of the booked transfers were deleted earlier; this outgoing row is a transfer of its own.
    const w = setup();
    if (ownBooked) await w.confirmInUi(await w.row(LHV_A, LHV_B, -600), LHV_B, 600);
    for (let i = 0; i < 2; i++) await w.confirmInUi(await w.row(LHV_B, LHV_A, 600), LHV_A, 600);
    const out4 = await w.row(LHV_A, LHV_B, -600);
    const dry = await dryWithDeletes(w);
    expect(dry.already_handled).toEqual([expect.objectContaining({ transaction_id: out4, reason: expect.stringContaining("count the equal transfers on both bank statements") })]);
    expect(dry.already_handled[0]).not.toHaveProperty("mirror_proposal");
    expect(dry.already_handled[0]).not.toHaveProperty("next_action");
    await w.world.recon({ execute: true, delete_proposed_mirrors: true, plan_handle: dry.plan_handle });
    expect(w.ledger.transactions.get(out4)?.status).toBe("PROJECT");
  });

  it.each(["before", "while"])("a second possible booking made %s the approved deletion runs stops it", async when => {
    const { w, out2 } = await bothBooked(0);
    const dry = await dryWithDeletes(w);
    expect(dry.already_handled.find(row => row.transaction_id === out2)).toHaveProperty("mirror_proposal");
    const book = async () => { await w.confirmInUi(await w.row(LHV_B, LHV_A, 600), LHV_A, 600); };
    if (when === "before") { await book(); w.ledger.api.journals.invalidateListCache(); w.ledger.api.transactions.invalidateListCache(); } else afterRematch(w, book);
    const text = (await w.world.recon({ execute: true, delete_proposed_mirrors: true, plan_handle: dry.plan_handle })).content[0]!.text;
    expect(text).toContain(when === "before" ? "plan_drift" : "mirror_not_unique");
    expect(w.ledger.transactions.get(out2)?.status).toBe("PROJECT");
  });

  it("deleting the proposed mirrors leaves both transfers booked once", async () => {
    const { w, out2 } = await bothBooked(0);
    const dry = parseToolPayload<ReconInterAccountPayload>((await w.world.recon({ delete_proposed_mirrors: true })).content[0]!.text);
    await w.world.recon({ execute: true, delete_proposed_mirrors: true, plan_handle: dry.plan_handle });
    expect(w.booked(LHV_A, LHV_B)).toEqual([-1200, 1200]);
    expect(w.ledger.transactions.get(out2)?.status).not.toBe("CONFIRMED");
  });
});

describe("a transfer booked elsewhere while the approved plan runs", () => {
  async function pairPlan() {
    const w = setup();
    const out = await w.row(LHV_A, LHV_B, -500);
    const inn = await w.row(LHV_B, LHV_A, 500);
    const dry = await w.dry();
    expect(dry.matched_pairs).toBe(1);
    return { w, out, inn, plan_handle: dry.plan_handle };
  }

  it("a hand-made journal without a number stops it", async () => {
    const { w, inn, plan_handle } = await pairPlan();
    afterRematch(w, () => w.byHand(LHV_A, LHV_B, 500));
    expect((await w.world.recon({ execute: true, plan_handle })).content[0]!.text).toContain("transfer_journal_claimed");
    expect(w.booked(LHV_A, LHV_B)).toEqual([-500, 500]);
    expect(w.ledger.transactions.get(inn)!.status).toBe("PROJECT");
  });

  it("the USD row confirmed elsewhere stops the EUR row", async () => {
    const w = setup();
    await w.row(LHV_A, WISE, -92.45);
    const usd = await w.row(WISE, LHV_B, 92.41, { usd: 100 });
    w.ledger.transactions.get(usd)!.bank_account_no = null; // the two rows do not point at each other
    w.ledger.transactions.get(usd)!.bank_account_name = "Teadmata";
    const dry = await w.dry();
    expect(dry.matched_one_sided).toBe(1);
    afterRematch(w, () => w.confirmInUi(usd, LHV_A, 92.41));
    const text = (await w.world.recon({ execute: true, plan_handle: dry.plan_handle })).content[0]!.text;
    expect(text).toContain("transfer_journal_claimed");
    expect(w.booked(LHV_A)).toEqual([-92.41]);
  });

  it("an equal transfer of another row of the same account does not stop it", async () => {
    const w = setup();
    const other = await w.row(LHV_A, LHV_B, -500);
    await w.confirmInUi(other, LHV_B, 500);
    w.ledger.transactions.get(other)!.date = addDays(DAY, -20);
    for (const journal of w.ledger.journals.values()) journal.effective_date = addDays(DAY, -20);
    await w.row(LHV_A, LHV_B, -500);
    const dry = await w.dry();
    expect(dry.matched_one_sided).toBe(1);
    afterRematch(w, () => { for (const journal of w.ledger.journals.values()) journal.effective_date = DAY; });
    await w.world.recon({ execute: true, plan_handle: dry.plan_handle });
    expect(w.booked(LHV_A, LHV_B)).toEqual([-1000, 1000]);
  });

  it("the other row confirmed by hand at the same moment books the transfer once", async () => {
    const { w, out, inn, plan_handle } = await pairPlan();
    // The manual confirm holds the lock first, after the plan's own check of the journals.
    const { transactions } = w.ledger.api;
    const lock = transactions.withConfirmLock.bind(transactions);
    let started = false;
    transactions.withConfirmLock = async (key, run) => {
      if (key === "own_transfer" && !started) { started = true; await w.confirmTool(inn, LHV_A, 500); }
      return lock(key, run);
    };
    const text = (await w.world.recon({ execute: true, plan_handle })).content[0]!.text;
    expect(started).toBe(true);
    expect(text).toContain("transfer_journal_claimed");
    expect(w.booked(LHV_A, LHV_B)).toEqual([-500, 500]);
    expect([out, inn].map(id => w.ledger.transactions.get(id)!.status)).toEqual(["PROJECT", "CONFIRMED"]);
  });

  it("the check under the lock reads the journals again only for the first transfer of the run", async () => {
    const w = setup();
    for (const [date, amount] of [[DAY, 500], [addDays(DAY, 1), 700]] as const) {
      await w.row(LHV_A, LHV_B, -amount, { date });
      await w.row(LHV_B, LHV_A, amount, { date });
    }
    const dry = await w.dry();
    expect(dry.matched_pairs).toBe(2);
    const ranged: string[] = [];
    const get = w.ledger.client.get.bind(w.ledger.client);
    w.ledger.client.get = ((path: string, params?: Record<string, string | number>) => {
      if (path === "/journals" && params?.start_date) ranged.push(String(params.start_date));
      return get(path, params);
    }) as typeof w.ledger.client.get;
    await w.world.recon({ execute: true, plan_handle: dry.plan_handle });
    expect(w.booked(LHV_A, LHV_B)).toEqual([-1200, 1200]);
    // Before each delete, before the second confirm, and once under the lock of the first.
    expect(ranged).toHaveLength(4);
  });

  it("the plan and the manual confirm started together book the transfer once", async () => {
    const { w, inn, plan_handle } = await pairPlan();
    await Promise.all([w.world.recon({ execute: true, plan_handle }), w.confirmTool(inn, LHV_A, 500)]);
    expect(w.booked(LHV_A, LHV_B)).toEqual([-500, 500]);
  });
});
