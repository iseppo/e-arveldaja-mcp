import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMockToolServer, getRegisteredToolHandler } from "../../__fixtures__/accounting-workflow.js";
import { FakeRikLedger } from "../../__fixtures__/fake-rik-ledger.js";
import { createTestRuntimeSafetyContext } from "../../__fixtures__/runtime-safety.js";
import { logAudit } from "../../audit-log.js";
import { addDays } from "../../__fixtures__/bank-scenario-world.js";
import { parseMcpResponse } from "../../mcp-json.js";
import { registerTransactionTools } from "./transactions.js";

vi.mock("../../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../audit-log.js", () => ({ logAudit: vi.fn() }));
beforeEach(() => vi.mocked(logAudit).mockClear());

// One own transfer is two bank rows but one journal: confirming either row against the other bank books both
// accounts. The real API classes run over the fake ledger. A row or journal made through `ledger` directly is
// made outside this server (the e-arveldaja UI), so the server's caches do not know about it.
const DAY = "2026-03-18"; // a Wednesday
const LHV = 100;
const SEB = 200;
const WISE = 300;
const EXPENSE = 5000;

interface Answer {
  category?: string;
  message?: string;
  conflicting_journal_ids?: number[];
  unacknowledged_journal_ids?: number[];
  next_action?: string;
  owner_sentence_et?: string;
  mutation_occurred?: boolean;
  automatic_retry_forbidden?: boolean;
  existing_inter_account_journal_ids?: number[];
  fee_differing_journal_ids?: number[];
  acknowledged_duplicate_journal_ids?: number[];
  warnings?: string[];
}
type Target = { dim: number; amount: number } | { account: number; amount: number };

function world() {
  const bank = (dimensionId: number, iban: string, name: string) => ({ dimensionId, accountsId: 1020, iban, name });
  const ledger = new FakeRikLedger({
    companyName: "Näidis OÜ", omitJournalPostings: true,
    bankAccounts: [bank(LHV, "EE997700000000000001", "LHV"), bank(SEB, "EE551010000000000002", "SEB"), bank(WISE, "BE08905767222113", "Wise")],
    accounts: [{ id: EXPENSE, name: "Muud kulud" }],
  });
  const server = createMockToolServer();
  registerTransactionTools(server, ledger.api, createTestRuntimeSafetyContext());
  const confirmTool = getRegisteredToolHandler(server, "confirm_transaction");
  const gets: string[] = [];
  const realGet = ledger.client.get.bind(ledger.client);
  ledger.client.get = ((path: string, params?: Record<string, string | number>) => {
    gets.push(path + (params ? "?" + new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)])).toString() : ""));
    return realGet(path, params);
  }) as typeof ledger.client.get;

  /** A PROJECT bank row: negative = money out. `signed: false` leaves the importer's direction marker off. */
  const row = async (dim: number, amount: number, date = DAY, { signed = true, type = undefined as "C" | "D" | undefined, ref = undefined as string | undefined } = {}) => {
    const created = await ledger.client.post<{ created_object_id: number }>("/transactions", {
      accounts_dimensions_id: dim, type: type ?? (amount > 0 ? "D" : "C"), amount: Math.abs(amount), cl_currencies_id: "EUR", date,
      description: "Oma kontode vaheline ülekanne" + (signed ? ` [source_direction=${amount > 0 ? "IN" : "OUT"}]` : ""),
      clients_id: ledger.companyClientId, ...(ref ? { ref_number: ref } : {}),
    });
    return created.created_object_id!;
  };
  const distributionOf = (target: Target) => "dim" in target
    ? { related_table: "accounts", related_id: 1020, related_sub_id: target.dim, amount: target.amount }
    : { related_table: "accounts", related_id: target.account, amount: target.amount };
  const confirm = async (id: number, targets: Target[], extra: Record<string, unknown> = {}): Promise<Answer> => {
    const response = await confirmTool({ id, distributions: targets.map(distributionOf), ...extra });
    return parseMcpResponse(response.content[0]!.text) as Answer;
  };
  /** Confirmed outside this server, past its caches. */
  const confirmInUi = (id: number, target: Target) => ledger.client.patch(`/transactions/${id}/register`, [distributionOf(target)]);
  const byHand = (from: number, to: number, amount: number, date = DAY, document_number: string | null = null) => ledger.seedManualJournal({
    date, document_number, postings: [
      { accounts_id: 1020, accounts_dimensions_id: from, type: "C", amount }, { accounts_id: 1020, accounts_dimensions_id: to, type: "D", amount },
    ],
  });
  const journalOf = (id: number) => [...ledger.journals.values()].find(journal => journal.operation_type === "TRANSACTION" && journal.operations_id === id)?.id;
  const booked = () => [LHV, SEB].map(dim => ledger.bookedCents(dim) / 100);
  const status = (id: number) => ledger.transactions.get(id)!.status;
  return { ledger, gets, row, confirm, confirmInUi, byHand, journalOf, booked, status };
}

describe("the second bank row of an own transfer", () => {
  it.each([
    ["the outgoing row first", "out"], ["the incoming row first", "in"],
  ] as const)("is refused once the first is confirmed: %s", async (_label, first) => {
    const w = world();
    const out = await w.row(LHV, -500);
    const inn = await w.row(SEB, 500);
    const [one, two] = first === "out" ? [out, inn] : [inn, out];
    const to = (id: number) => [{ dim: id === out ? SEB : LHV, amount: 500 }];
    await w.confirm(one, to(one));
    expect(w.booked()).toEqual([-500, 500]);
    const refused = await w.confirm(two, to(two));
    expect(refused).toMatchObject({
      category: "possible_duplicate_posting", conflicting_journal_ids: [w.journalOf(one)], mutation_occurred: false, automatic_retry_forbidden: true,
    });
    expect(w.booked()).toEqual([-500, 500]);
    expect(w.status(two)).toBe("PROJECT");
  });

  it.each([
    [0, true], [-1, true], [1, true], [-2, false], [2, false],
  ])("the other bank's row %i day(s) apart: refused %s, beyond the window only a warning", async (gap, refused) => {
    const w = world();
    const out = await w.row(LHV, -500);
    const inn = await w.row(SEB, 500, addDays(DAY, gap));
    await w.confirm(out, [{ dim: SEB, amount: 500 }]);
    const answer = await w.confirm(inn, [{ dim: LHV, amount: 500 }]);
    expect(answer.category).toBe(refused ? "possible_duplicate_posting" : undefined);
    if (!refused) expect(answer.warnings?.join(" ")).toContain("POSSIBLE duplicate");
    expect(w.booked()).toEqual(refused ? [-500, 500] : [-1000, 1000]);
  });

  it("is refused also when the first booking is a hand-made journal that registers no row", async () => {
    const w = world();
    const journal = w.byHand(LHV, SEB, 500);
    const out = await w.row(LHV, -500);
    const inn = await w.row(SEB, 500);
    expect((await w.confirm(out, [{ dim: SEB, amount: 500 }])).conflicting_journal_ids).toEqual([journal]);
    expect((await w.confirm(inn, [{ dim: LHV, amount: 500 }])).conflicting_journal_ids).toEqual([journal]);
    expect(w.booked()).toEqual([-500, 500]);
  });

  it("is refused when the outgoing row was booked with its fee split", async () => {
    const w = world();
    const out = await w.row(LHV, -100);
    const inn = await w.row(SEB, 97);
    await w.confirm(out, [{ dim: SEB, amount: 97 }, { account: EXPENSE, amount: 3 }]);
    expect((await w.confirm(inn, [{ dim: LHV, amount: 97 }])).category).toBe("possible_duplicate_posting");
    expect(w.booked()).toEqual([-100, 97]);
  });

  it("says what to do, in English and for the owner in Estonian", async () => {
    const w = world();
    const out = await w.row(LHV, -500);
    const inn = await w.row(SEB, 500);
    await w.confirm(out, [{ dim: SEB, amount: 500 }]);
    const journal = w.journalOf(out)!;
    const refused = await w.confirm(inn, [{ dim: LHV, amount: 500 }]);
    expect(refused.next_action).toContain(`Journal ${journal} already moves this amount`);
    expect(refused.next_action).toContain(`leave transaction ${inn} unconfirmed, or delete it after the owner approves`);
    expect(refused.next_action).toContain(`acknowledged_duplicate_journal_ids: [${journal}]`);
    expect(refused.next_action).not.toContain("does not prove");
    expect(refused.owner_sentence_et).toContain(`juba kirjendatud (kanne ${journal})`);
    expect(refused.owner_sentence_et).not.toMatch(/broneeri/i);
  });
});

describe("what still passes", () => {
  it.each([["signed", true], ["with only the stored type D", false]])("a real transfer back the same day, %s", async (_label, signed) => {
    const w = world();
    await w.confirm(await w.row(LHV, -500), [{ dim: SEB, amount: 500 }]);
    // The money comes back: LHV receives it.
    const back = await w.row(LHV, 500, DAY, { signed });
    // The first journal registers a row of LHV, so use the SEB side as well, where only the direction tells them apart.
    const w2 = world();
    await w2.confirm(await w2.row(SEB, 500, DAY, { signed }), [{ dim: LHV, amount: 500 }]);
    const back2 = await w2.row(LHV, 500, DAY, { signed });
    expect((await w.confirm(back, [{ dim: SEB, amount: 500 }])).category).toBeUndefined();
    expect((await w2.confirm(back2, [{ dim: SEB, amount: 500 }])).category).toBeUndefined();
    expect(w.booked()).toEqual([0, 0]);
    expect(w2.booked()).toEqual([0, 0]);
  });

  it("an unsigned row stored as money out is refused for either direction, and the text says the direction is unproven", async () => {
    const w = world();
    await w.confirm(await w.row(LHV, -500), [{ dim: SEB, amount: 500 }]);
    const unsigned = await w.row(SEB, -500, DAY, { signed: false });
    const refused = await w.confirm(unsigned, [{ dim: LHV, amount: 500 }]);
    expect(refused.category).toBe("possible_duplicate_posting");
    expect(refused.next_action).toContain("does not prove whether money came in or went out");
    expect((await w.confirm(unsigned, [{ dim: LHV, amount: 500 }], { acknowledged_duplicate_journal_ids: refused.conflicting_journal_ids })).category).toBeUndefined();
    expect(w.booked()).toEqual([0, 0]);
  });

  it("a second transfer from the same account, whose journal registers the first row", async () => {
    const w = world();
    const first = await w.row(LHV, -500);
    const second = await w.row(LHV, -500);
    await w.confirm(first, [{ dim: SEB, amount: 500 }]);
    expect((await w.confirm(second, [{ dim: SEB, amount: 500 }])).category).toBeUndefined();
    expect(w.booked()).toEqual([-1000, 1000]);
  });

  it("a hand-made journal labelled with another row's bank reference or another Wise ID", async () => {
    const w = world();
    await w.row(LHV, -500, DAY, { ref: "REF-ONE" });
    const second = await w.row(LHV, -500, DAY, { ref: "REF-TWO" });
    for (const other of w.ledger.transactions.values()) Object.assign(other, { bank_ref_number: other.ref_number });
    w.byHand(LHV, SEB, 500, DAY, "BANK:REF-ONE");
    expect((await w.confirm(second, [{ dim: SEB, amount: 500 }])).category).toBeUndefined();

    const wise = await w.row(WISE, -70);
    w.ledger.transactions.get(wise)!.description = "WISE:TRANSFER-2 to LHV [source_direction=OUT]";
    w.byHand(WISE, LHV, 70, DAY, "WISE:TRANSFER-1");
    expect((await w.confirm(wise, [{ dim: LHV, amount: 70 }])).category).toBeUndefined();
  });

  it("a hand-made journal that is only a draft", async () => {
    const w = world();
    w.ledger.journals.get(w.byHand(LHV, SEB, 500))!.registered = false;
    expect((await w.confirm(await w.row(LHV, -500), [{ dim: SEB, amount: 500 }])).category).toBeUndefined();
    expect(w.booked()).toEqual([-500, 500]);
  });

  it("a fee difference is a warning as before", async () => {
    const w = world();
    await w.confirm(await w.row(LHV, -500), [{ dim: SEB, amount: 500 }]);
    const answer = await w.confirm(await w.row(SEB, 497), [{ dim: LHV, amount: 497 }]);
    expect(answer.category).toBeUndefined();
    expect(answer.fee_differing_journal_ids).toHaveLength(1);
  });

  it("block_on_duplicate still refuses that fee difference, and the exception does not lift it", async () => {
    const w = world();
    const out = await w.row(LHV, -500);
    await w.confirm(out, [{ dim: SEB, amount: 500 }]);
    const near = await w.row(SEB, 497);
    expect((await w.confirm(near, [{ dim: LHV, amount: 497 }], { block_on_duplicate: true })).category).toBe("possible_duplicate_posting");
    const same = await w.row(SEB, 500);
    const journal = w.journalOf(out)!;
    const refused = await w.confirm(same, [{ dim: LHV, amount: 500 }], { block_on_duplicate: true, acknowledged_duplicate_journal_ids: [journal] });
    expect(refused).toMatchObject({ category: "possible_duplicate_posting", conflicting_journal_ids: [journal] });
    expect(refused.next_action).toContain(`also pass acknowledged_duplicate_journal_ids: [${journal}]`);
  });
});

describe("the owner's exception", () => {
  /** Two real transfers, both booked from LHV; their two SEB rows and a third, unbooked one are left. */
  async function twoBookedFromLhv() {
    const w = world();
    const journals: number[] = [];
    for (const date of [DAY, addDays(DAY, 1)]) {
      const out = await w.row(LHV, -500, date);
      await w.confirm(out, [{ dim: SEB, amount: 500 }]);
      journals.push(w.journalOf(out)!);
    }
    const rest = [await w.row(SEB, 500), await w.row(SEB, 500, addDays(DAY, 1)), await w.row(SEB, 500, addDays(DAY, 1))];
    return { ...w, journals, rest };
  }
  const TO_LHV = [{ dim: LHV, amount: 500 }];

  it("each remaining second row is refused; the third transfer needs every journal named", async () => {
    const w = await twoBookedFromLhv();
    for (const id of w.rest) expect((await w.confirm(id, TO_LHV)).conflicting_journal_ids).toEqual(w.journals);
    const third = w.rest[2]!;
    expect((await w.confirm(third, TO_LHV, { acknowledged_duplicate_journal_ids: [w.journals[0]] })).category).toBe("possible_duplicate_posting");
    expect(w.booked()).toEqual([-1000, 1000]);
    vi.mocked(logAudit).mockClear();
    const done = await w.confirm(third, TO_LHV, { acknowledged_duplicate_journal_ids: w.journals });
    expect(done.acknowledged_duplicate_journal_ids).toEqual(w.journals);
    expect(w.booked()).toEqual([-1500, 1500]);
    expect(vi.mocked(logAudit).mock.calls.at(-1)![0]).toMatchObject({
      tool: "confirm_transaction", entity_id: third, details: { acknowledged_duplicate_journal_ids: w.journals },
    });
    // That third journal registers a SEB row, so it is no reason against the other two, which stay refused.
    expect((await w.confirm(w.rest[0]!, TO_LHV)).conflicting_journal_ids).toEqual(w.journals);
  });

  it("an extra id does no harm and is not recorded", async () => {
    const w = await twoBookedFromLhv();
    await w.confirm(w.rest[0]!, TO_LHV, { acknowledged_duplicate_journal_ids: [...w.journals, 999] });
    expect(w.booked()).toEqual([-1500, 1500]);
    expect(vi.mocked(logAudit).mock.calls.at(-1)![0].details).toMatchObject({ acknowledged_duplicate_journal_ids: w.journals });
  });

  it("a journal that appeared after the review refuses again", async () => {
    const w = await twoBookedFromLhv();
    const later = w.byHand(LHV, SEB, 500);
    const refused = await w.confirm(w.rest[2]!, TO_LHV, { acknowledged_duplicate_journal_ids: w.journals });
    expect(refused.conflicting_journal_ids).toEqual([...w.journals, later].sort((a, b) => a - b));
    expect(w.booked()).toEqual([-1500, 1500]); // the two rows and the hand-made journal
  });
});

describe("split distributions", () => {
  it.each([
    ["one booking of the whole amount", [500]], ["a booking per part", [200, 300]],
  ])("the same bank twice: %s is found", async (_label, parts) => {
    const w = world();
    for (const amount of parts) await w.confirm(await w.row(SEB, amount), [{ dim: LHV, amount }]);
    const before = w.booked();
    const out = await w.row(LHV, -500);
    const refused = await w.confirm(out, [{ dim: SEB, amount: 200 }, { dim: SEB, amount: 300 }]);
    expect(refused.category).toBe("possible_duplicate_posting");
    expect(refused.conflicting_journal_ids).toHaveLength(parts.length);
    expect(w.booked()).toEqual(before);
  });

  it("the parts add up to the booked amount beside a fee", async () => {
    const w = world();
    await w.confirm(await w.row(SEB, 497), [{ dim: LHV, amount: 497 }]);
    const refused = await w.confirm(await w.row(LHV, -500), [{ dim: SEB, amount: 200 }, { dim: SEB, amount: 297 }, { account: EXPENSE, amount: 3 }]);
    expect(refused.category).toBe("possible_duplicate_posting");
  });
});

describe("the check reads the books live", () => {
  it("finds a first row confirmed elsewhere after this server cached the lists", async () => {
    const w = world();
    const out = await w.row(LHV, -500);
    const inn = await w.row(SEB, 500);
    await w.ledger.api.journals.listAllWithPostings();
    await w.ledger.api.transactions.listAll();
    await w.confirmInUi(out, { dim: SEB, amount: 500 });
    expect((await w.confirm(inn, [{ dim: LHV, amount: 500 }])).category).toBe("possible_duplicate_posting");
    expect(w.booked()).toEqual([-500, 500]);
  });

  it("does not refuse on a booking invalidated elsewhere a moment ago", async () => {
    const w = world();
    const out = await w.row(LHV, -500);
    const inn = await w.row(SEB, 500);
    await w.confirm(out, [{ dim: SEB, amount: 500 }]);
    expect((await w.confirm(inn, [{ dim: LHV, amount: 500 }])).category).toBe("possible_duplicate_posting");
    await w.ledger.client.patch(`/transactions/${out}/invalidate`, {});
    expect((await w.confirm(inn, [{ dim: LHV, amount: 500 }])).category).toBeUndefined();
    expect(w.booked()).toEqual([-500, 500]);
  });

  it("does not refuse a second transfer whose first row was created and confirmed elsewhere after the lists were cached", async () => {
    const w = world();
    const second = await w.row(LHV, -500);
    await w.ledger.api.transactions.listAll();
    await w.confirmInUi(await w.row(LHV, -500), { dim: SEB, amount: 500 });
    expect((await w.confirm(second, [{ dim: SEB, amount: 500 }])).category).toBeUndefined();
    expect(w.booked()).toEqual([-1000, 1000]);
  });

  it("reads the bank rows again on the next try: the journal now registers a row made elsewhere", async () => {
    const w = world();
    const second = await w.row(LHV, -500);
    const byHand = w.byHand(LHV, SEB, 500);
    expect((await w.confirm(second, [{ dim: SEB, amount: 500 }])).conflicting_journal_ids).toEqual([byHand]);
    w.ledger.journals.get(byHand)!.is_deleted = true;
    await w.confirmInUi(await w.row(LHV, -500), { dim: SEB, amount: 500 });
    expect((await w.confirm(second, [{ dim: SEB, amount: 500 }])).category).toBeUndefined();
  });

  it("both rows confirmed at the same time book the transfer once", async () => {
    const w = world();
    const out = await w.row(LHV, -500);
    const inn = await w.row(SEB, 500);
    const answers = await Promise.all([w.confirm(out, [{ dim: SEB, amount: 500 }]), w.confirm(inn, [{ dim: LHV, amount: 500 }])]);
    expect(answers.map(answer => answer.category)).toEqual([undefined, "possible_duplicate_posting"]);
    expect(w.booked()).toEqual([-500, 500]);
  });

  it("only warns when the journals cannot be read, and refuses when only the bank rows cannot", async () => {
    const w = world();
    const out = await w.row(LHV, -500);
    const inn = await w.row(SEB, 500);
    await w.confirm(out, [{ dim: SEB, amount: 500 }]);
    w.ledger.faults.push({ method: "GET", path: "/transactions", status: "timeout" });
    const refused = await w.confirm(inn, [{ dim: LHV, amount: 500 }]);
    expect(refused.category).toBe("possible_duplicate_posting");
    expect(refused.warnings?.join(" ")).toContain("The bank rows could not be read");
    w.ledger.faults.push({ method: "GET", path: "/journals", status: "timeout" });
    const answer = await w.confirm(inn, [{ dim: LHV, amount: 500 }]);
    expect(answer.category).toBeUndefined();
    expect(answer.warnings?.join(" ")).toContain("Inter-account duplicate check unavailable");
  });
});

describe("requests", () => {
  it("one page of journals and the row; the bank rows once more only when a journal is in question", async () => {
    const w = world();
    const range = `start_date=${addDays(DAY, -7)}&end_date=${addDays(DAY, 7)}`;
    const checks = () => w.gets.filter(path => path.includes(range));
    const out = await w.row(LHV, -500);
    w.gets.length = 0;
    await w.confirm(out, [{ dim: SEB, amount: 500 }]);
    expect(checks()).toEqual([`/journals?${range}&page=1`]);
    expect(w.gets.filter(path => path === `/transactions/${out}`)).toHaveLength(3); // the check, the registration, the readback
    const inn = await w.row(SEB, 500);
    w.gets.length = 0;
    await w.confirm(inn, [{ dim: LHV, amount: 500 }]);
    expect(w.gets).toEqual([`/transactions/${inn}`, `/journals?${range}&page=1`, `/journals/${w.journalOf(out)}`, `/transactions?${range}&page=1`]);
  });

  it("nothing for a confirm that goes to no other own bank account", async () => {
    const w = world();
    const id = await w.row(LHV, -20);
    w.gets.length = 0;
    await w.confirm(id, [{ account: EXPENSE, amount: 20 }]);
    expect(w.gets.filter(path => /^\/(journals|transactions)\?/.test(path))).toEqual([`/journals?start_date=${DAY}&end_date=${DAY}&page=1`]); // the readback
    expect(w.gets.filter(path => path === `/transactions/${id}`)).toHaveLength(2); // the registration, the readback
  });
});
