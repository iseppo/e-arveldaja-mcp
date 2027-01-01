import { describe, expect, it, vi } from "vitest";
import { executeInterAccount, prepareInterAccount } from "./executor.js";
import { businessDaysApart } from "./inter-account-matcher.js";
import { createTestRuntimeSafetyContext } from "../../__fixtures__/runtime-safety.js";
import type { ApiContext } from "../../tools/crud/shared.js";
import type { Journal, Transaction } from "../../types/api.js";

vi.mock("../../audit-log.js", () => ({ logAudit: vi.fn() }));
vi.mock("../../progress.js", () => ({ reportProgress: vi.fn() }));

// Banking M1 (fable review 2026-12-15): own-account transfer legs dated
// further apart than max_date_gap must not each be booked one-sided.
const LHV_IBAN = "EE123456789012345678";
const WISE_IBAN = "EE987654321098765432";
const LHV = 100;
const WISE = 200;

let nextId = 1;
function lhvOut(date: string, overrides: Partial<Transaction> = {}): Transaction {
  return {
    id: nextId++, status: "PROJECT", is_deleted: false, type: "C", amount: 500, cl_currencies_id: "EUR", date,
    accounts_id: 1020, accounts_dimensions_id: LHV, clients_id: 5,
    bank_account_name: "Test OÜ", bank_account_no: WISE_IBAN, description: "Top-up",
    ...overrides,
  } as Transaction;
}
function wiseIn(date: string, overrides: Partial<Transaction> = {}): Transaction {
  const id = nextId++;
  return {
    id, status: "PROJECT", is_deleted: false, type: "D", amount: 500, cl_currencies_id: "EUR", date,
    accounts_id: 1021, accounts_dimensions_id: WISE, clients_id: 5,
    bank_account_name: "Test OÜ", bank_account_no: LHV_IBAN,
    description: `WISE:TRANSFER-${id} top-up [source_direction=IN]`,
    ...overrides,
  } as Transaction;
}

function setup(rows: Transaction[], journals: Journal[] = []) {
  const byId = () => new Map(rows.map(row => [row.id!, row]));
  const api = {
    transactions: {
      listAll: vi.fn(async () => rows.map(row => ({ ...row }))),
      invalidateListCache: vi.fn(),
      get: vi.fn(async (id: number) => ({ ...byId().get(id)! })),
      update: vi.fn(),
      withConfirmLock: async (_key: unknown, run: () => Promise<unknown>) => run(), confirm: vi.fn(async (_id: number, _distribution: unknown) => ({})),
      delete: vi.fn(),
    },
    saleInvoices: { listAll: vi.fn().mockResolvedValue([]), get: vi.fn(), invalidateListCache: vi.fn() },
    purchaseInvoices: { listAll: vi.fn().mockResolvedValue([]), get: vi.fn(), invalidateListCache: vi.fn() },
    journals: {
      listAll: vi.fn(async () => journals),
      listAllWithPostings: vi.fn(async () => journals),
      get: vi.fn(async (id: number) => journals.find(journal => journal.id === id)),
      invalidateListCache: vi.fn(),
    },
    clients: { findByName: vi.fn().mockResolvedValue([]), listAllCached: vi.fn(async () => []) },
    readonly: {
      getBankAccounts: vi.fn(async () => [
        { id: 1, account_name_est: "LHV", account_no: LHV_IBAN, iban_code: LHV_IBAN, accounts_dimensions_id: LHV },
        { id: 2, account_name_est: "Wise", account_no: WISE_IBAN, iban_code: WISE_IBAN, accounts_dimensions_id: WISE },
      ]),
      getAccountDimensions: vi.fn().mockResolvedValue([{ id: LHV, accounts_id: 1020 }, { id: WISE, accounts_id: 1021 }]),
      getInvoiceInfo: vi.fn().mockResolvedValue({ invoice_company_name: "Test OÜ" }),
    },
  };
  return { api: api as unknown as ApiContext, mocks: api };
}

const input = { maxDateGap: undefined, targetAccountsDimensionsId: undefined };

async function dryRun(rows: Transaction[], journals: Journal[] = []) {
  const { api } = setup(rows, journals);
  return (await prepareInterAccount(api, createTestRuntimeSafetyContext(), input)).match;
}

/** A ref-less registration journal of `source`: C on its account, D on the other. */
function registrationJournal(id: number, source: Transaction, date: string): Journal {
  return {
    id, registered: true, is_deleted: false, effective_date: date, document_number: null,
    operation_type: "TRANSACTION", operations_id: source.id, cl_currencies_id: "EUR",
    postings: [
      { accounts_id: 1020, accounts_dimensions_id: LHV, type: "C", amount: 500, base_amount: 500, is_deleted: false },
      { accounts_id: 1021, accounts_dimensions_id: WISE, type: "D", amount: 500, base_amount: 500, is_deleted: false },
    ],
  } as unknown as Journal;
}

/** A hand-made (GENERAL) journal moving 500 EUR from LHV to Wise; it registers no bank row. */
function manualTransferJournal(id: number, date: string): Journal {
  return {
    id, registered: true, is_deleted: false, effective_date: date, document_number: null,
    operation_type: "GENERAL", operations_id: null, cl_currencies_id: "EUR",
    postings: [
      { accounts_id: 1020, accounts_dimensions_id: LHV, type: "C", amount: 500, base_amount: 500, is_deleted: false },
      { accounts_id: 1021, accounts_dimensions_id: WISE, type: "D", amount: 500, base_amount: 500, is_deleted: false },
    ],
  } as unknown as Journal;
}

describe("businessDaysApart", () => {
  it("counts weekdays only, in either order", () => {
    expect(businessDaysApart("2026-01-23", "2026-01-26")).toBe(1); // Fri → Mon
    expect(businessDaysApart("2026-01-26", "2026-01-23")).toBe(1);
    expect(businessDaysApart("2026-01-23", "2026-01-25")).toBe(0); // Fri → Sun
    expect(businessDaysApart("2026-01-23", "2026-01-27")).toBe(2); // Fri → Tue
    expect(businessDaysApart("2026-01-23", "2026-01-28")).toBe(3); // Fri → Wed
  });
});

describe("inter-account legs beyond max_date_gap", () => {
  it("control: legs one day apart pair within max_date_gap, as before", async () => {
    const out = lhvOut("2026-01-23");
    const inc = wiseIn("2026-01-24");
    const match = await dryRun([out, inc]);
    expect(match.matchedPairs.map(pair => [pair.outgoing_transaction_id, pair.incoming_transaction_id])).toEqual([[out.id, inc.id]]);
    expect(match.matchedPairs[0]!.match_reasons.some(reason => reason.startsWith("business_day_gap_"))).toBe(false);
    expect(match.confirmActions[0]!.pairEvidence?.maxDateGap).toBe(1);
  });

  it("pairs a Friday → Monday transfer (1 business day) instead of booking both legs one-sided", async () => {
    const out = lhvOut("2026-01-23");
    const inc = wiseIn("2026-01-26");
    const match = await dryRun([out, inc]);
    expect(match.matchedOneSided).toEqual([]);
    expect(match.matchedPairs.map(pair => [pair.outgoing_transaction_id, pair.incoming_transaction_id])).toEqual([[out.id, inc.id]]);
    expect(match.matchedPairs[0]!.match_reasons).toContain("business_day_gap_1");
    expect(match.confirmActions).toHaveLength(1);
    expect(match.confirmActions[0]).toMatchObject({ confirmedTxId: out.id, deleteTxId: inc.id, targetDimensionId: WISE });
    expect(match.confirmActions[0]!.pairEvidence?.maxDateGap).toBe(3);
  });

  it("execute confirms the Friday → Monday pair once and refuses a plan whose candidates changed", async () => {
    const out = lhvOut("2026-01-23");
    const inc = wiseIn("2026-01-26");
    const rows = [out, inc];
    const { api, mocks } = setup(rows);
    const context = createTestRuntimeSafetyContext();
    const preview = await prepareInterAccount(api, context, input);
    await executeInterAccount(api, context, { ...input, planHandle: preview.planHandle });
    expect(mocks.transactions.confirm).toHaveBeenCalledTimes(1);
    expect(mocks.transactions.confirm.mock.calls[0]![0]).toBe(out.id);

    // A second same-amount candidate appears after the dry run: the decision
    // changes (review), so execute refuses the reviewed plan.
    const out2 = lhvOut("2026-01-23");
    const inc2 = wiseIn("2026-01-26");
    const drifting = [out2, inc2];
    const second = setup(drifting);
    const plan = await prepareInterAccount(second.api, context, input);
    drifting.push(wiseIn("2026-01-25"));
    const result = await executeInterAccount(second.api, context, { ...input, planHandle: plan.planHandle });
    expect(result.ok).toBe(false);
    expect(!result.ok && result.failure.kind).toBe("plan_drift");
    expect(second.mocks.transactions.confirm).not.toHaveBeenCalled();
  });

  it("holds a Friday → Wednesday transfer (3 business days) for review, booking neither leg", async () => {
    const out = lhvOut("2026-01-23");
    const inc = wiseIn("2026-01-28");
    const match = await dryRun([out, inc]);
    expect(match.confirmActions).toEqual([]);
    expect(match.matchedOneSided).toEqual([]);
    expect(match.ambiguousPairs).toEqual([expect.objectContaining({
      code: "transfer_leg_outside_date_gap",
      candidate_incoming_transaction_ids: [expect.any(Number)],
    })]);
    const held = match.ambiguousPairs[0]!;
    expect(held.reason).toContain("confirm one of them inline, never both");
    expect([held.outgoing_transaction_id, ...held.candidate_incoming_transaction_ids].sort()).toEqual([out.id, inc.id].sort());
  });

  it("holds two same-amount candidates within two business days for review", async () => {
    const out = lhvOut("2026-01-23");
    const sunday = wiseIn("2026-01-25");
    const monday = wiseIn("2026-01-26");
    const match = await dryRun([out, sunday, monday]);
    expect(match.confirmActions).toEqual([]);
    expect(match.matchedPairs).toEqual([]);
    expect(match.ambiguousPairs).toEqual([expect.objectContaining({
      outgoing_transaction_id: out.id,
      code: "transfer_leg_outside_date_gap",
      candidate_incoming_transaction_ids: [sunday.id, monday.id],
    })]);
  });

  it("holds unsigned Friday → Monday legs for review instead of booking each one-sided", async () => {
    const out = lhvOut("2026-01-23");
    const inc = wiseIn("2026-01-26", { description: "Top-up from LHV" });
    const match = await dryRun([out, inc]);
    expect(match.confirmActions).toEqual([]);
    expect(match.ambiguousPairs).toEqual([expect.objectContaining({ code: "transfer_leg_outside_date_gap" })]);
  });

  it("pairs each leg of a weekly recurring Friday → Monday series with its nearest counterpart", async () => {
    const rows = [
      lhvOut("2026-01-09"), wiseIn("2026-01-12"),
      lhvOut("2026-01-16"), wiseIn("2026-01-19"),
      lhvOut("2026-01-23"), wiseIn("2026-01-26"),
    ];
    const match = await dryRun(rows);
    expect(match.ambiguousPairs).toEqual([]);
    expect(match.ambiguousRefless).toEqual([]);
    expect(match.matchedOneSided).toEqual([]);
    expect(match.matchedPairs.map(pair => [pair.outgoing_transaction_id, pair.incoming_transaction_id])).toEqual([
      [rows[0]!.id, rows[1]!.id], [rows[2]!.id, rows[3]!.id], [rows[4]!.id, rows[5]!.id],
    ]);
  });

  it("books a weekly series' last Friday one-sided when its Monday is not imported yet", async () => {
    const rows = [lhvOut("2026-01-16"), wiseIn("2026-01-19"), lhvOut("2026-01-23")];
    const match = await dryRun(rows);
    expect(match.ambiguousPairs).toEqual([]);
    expect(match.matchedPairs).toHaveLength(1);
    expect(match.matchedOneSided.map(row => row.transaction_id)).toEqual([rows[2]!.id]);
  });

  it("holds the possible mirror for review when leg 1 was confirmed on an earlier run with a ref-less journal 3 days earlier", async () => {
    const leg1 = lhvOut("2026-01-23", { status: "CONFIRMED" });
    const mirror = wiseIn("2026-01-26");
    const match = await dryRun([leg1, mirror], [registrationJournal(900, leg1, "2026-01-23")]);
    expect(match.confirmActions).toEqual([]);
    expect(match.matchedOneSided).toEqual([]);
    // Found only beyond max_date_gap, a registration journal cannot be told
    // apart from a separate transfer whose other leg is not imported: review.
    expect(match.skippedAlreadyHandled).toEqual([]);
    expect(match.ambiguousRefless).toEqual([expect.objectContaining({
      transaction_ids: [mirror.id], code: "transfer_leg_outside_date_gap",
      reason: expect.stringContaining("Journal #900"),
    })]);
  });

  it("control: a registration journal within max_date_gap is still a quiet already-journalized skip", async () => {
    const leg1 = lhvOut("2026-01-23", { status: "CONFIRMED" });
    const mirror = wiseIn("2026-01-24");
    const match = await dryRun([leg1, mirror], [registrationJournal(905, leg1, "2026-01-23")]);
    expect(match.confirmActions).toEqual([]);
    expect(match.ambiguousRefless).toEqual([]);
    expect(match.skippedAlreadyHandled).toEqual([expect.objectContaining({ transaction_id: mirror.id, existing_journal_id: 905 })]);
  });

  // Friday 01-23 → Monday 01-26 with max_date_gap 1: the already-booked
  // window is [01-22, 01-27].
  it("skips both legs of a Friday → Monday pair already booked by a manual journal inside the window", async () => {
    const out = lhvOut("2026-01-23");
    const inc = wiseIn("2026-01-26");
    const match = await dryRun([out, inc], [manualTransferJournal(9010, "2026-01-24")]);
    expect(match.confirmActions).toEqual([]);
    expect(match.matchedOneSided).toEqual([]);
    expect(match.ambiguousPairs).toEqual([]);
    expect(match.skippedAlreadyHandled.map(row => [row.transaction_id, row.existing_journal_id]).sort())
      .toEqual([[out.id, 9010], [inc.id, 9010]].sort());
  });

  it.each([
    ["2026-01-22", "the earlier leg − max_date_gap"],
    ["2026-01-27", "the later leg + max_date_gap"],
  ])("treats a manual journal exactly on the window bound (%s, %s) as booking the pair", async (date) => {
    const out = lhvOut("2026-01-23");
    const inc = wiseIn("2026-01-26");
    const match = await dryRun([out, inc], [manualTransferJournal(9011, date)]);
    expect(match.confirmActions).toEqual([]);
    expect(match.skippedAlreadyHandled.map(row => row.existing_journal_id)).toEqual([9011, 9011]);
  });

  it.each(["2026-01-21", "2026-01-28"])(
    "window bound alone: a manual journal one day outside the window (%s) does not book the pair",
    async (date) => {
      const out = lhvOut("2026-01-23");
      const inc = wiseIn("2026-01-26");
      // A GENERAL journal registers no bank row, so only the window excludes it.
      const match = await dryRun([out, inc], [manualTransferJournal(9012, date)]);
      expect(match.skippedAlreadyHandled).toEqual([]);
      expect(match.confirmActions).toHaveLength(1);
      expect(match.confirmActions[0]).toMatchObject({ confirmedTxId: out.id, deleteTxId: inc.id, targetDimensionId: WISE });
    },
  );

  it("pairs a Friday → Monday transfer despite an older journal registering a confirmed LHV row of the same amount", async () => {
    // Outside the window AND registering a row of a leg's own account: both
    // exclusions apply. The two cases below take each on its own.
    const earlier = lhvOut("2026-01-20", { status: "CONFIRMED" });
    const out = lhvOut("2026-01-23");
    const inc = wiseIn("2026-01-26");
    const match = await dryRun([earlier, out, inc], [registrationJournal(9001, earlier, "2026-01-20")]);
    expect(match.skippedAlreadyHandled).toEqual([]);
    expect(match.confirmActions).toHaveLength(1);
    expect(match.confirmActions[0]).toMatchObject({ confirmedTxId: out.id, deleteTxId: inc.id, targetDimensionId: WISE });
  });

  it("same-account exclusion alone: a journal on the window bound registering a confirmed LHV row does not book the pair", async () => {
    // Same date as the bound case above that IS treated as booked; only the
    // registered-row exclusion differs.
    const earlier = lhvOut("2026-01-22", { status: "CONFIRMED" });
    const out = lhvOut("2026-01-23");
    const inc = wiseIn("2026-01-26");
    const match = await dryRun([earlier, out, inc], [registrationJournal(9004, earlier, "2026-01-22")]);
    expect(match.skippedAlreadyHandled).toEqual([]);
    expect(match.confirmActions).toHaveLength(1);
    expect(match.confirmActions[0]).toMatchObject({ confirmedTxId: out.id, deleteTxId: inc.id, targetDimensionId: WISE });
  });

  it("ignores a journal between the wide legs that registers a confirmed row of one leg's own account", async () => {
    const other = lhvOut("2026-01-24", { status: "CONFIRMED" });
    const out = lhvOut("2026-01-23");
    const inc = wiseIn("2026-01-26");
    const match = await dryRun([other, out, inc], [registrationJournal(9002, other, "2026-01-24")]);
    expect(match.skippedAlreadyHandled).toEqual([]);
    expect(match.confirmActions).toHaveLength(1);
    expect(match.confirmActions[0]).toMatchObject({ confirmedTxId: out.id, deleteTxId: inc.id });
  });

  it("control: an in-window pair still skips on an older journal within max_date_gap", async () => {
    const earlier = lhvOut("2026-01-22", { status: "CONFIRMED" });
    const out = lhvOut("2026-01-23");
    const inc = wiseIn("2026-01-23");
    const match = await dryRun([earlier, out, inc], [registrationJournal(9003, earlier, "2026-01-22")]);
    expect(match.confirmActions).toEqual([]);
    expect(match.skippedAlreadyHandled.map(row => row.existing_journal_id)).toEqual([9003, 9003]);
  });

  it("holds fee-deducted Friday → Monday legs for review instead of booking each one-sided", async () => {
    const out = lhvOut("2026-01-23");
    const inc = wiseIn("2026-01-26", { amount: 499 });
    const match = await dryRun([out, inc]);
    expect(match.confirmActions).toEqual([]);
    expect(match.matchedOneSided).toEqual([]);
    expect(match.ambiguousPairs).toEqual([expect.objectContaining({
      code: "transfer_leg_outside_date_gap", reason: expect.stringContaining("possible fee"),
    })]);
    const held = match.ambiguousPairs[0]!;
    expect([held.outgoing_transaction_id, ...held.candidate_incoming_transaction_ids].sort()).toEqual([out.id, inc.id].sort());
  });

  it("control: a wide leg differing by more than the fee tolerance is not held as the same transfer", async () => {
    const out = lhvOut("2026-01-23");
    const inc = wiseIn("2026-01-26", { amount: 450 });
    const match = await dryRun([out, inc]);
    expect(match.ambiguousPairs).toEqual([]);
    expect(match.matchedOneSided.map(row => row.transaction_id).sort()).toEqual([out.id, inc.id].sort());
  });

  it("holds the mirror for review when the earlier journal is more than two business days away", async () => {
    const leg1 = lhvOut("2026-01-21", { status: "CONFIRMED" });
    const mirror = wiseIn("2026-01-26");
    const match = await dryRun([leg1, mirror], [registrationJournal(901, leg1, "2026-01-21")]);
    expect(match.confirmActions).toEqual([]);
    expect(match.ambiguousRefless).toEqual([expect.objectContaining({
      transaction_ids: [mirror.id], code: "transfer_leg_outside_date_gap",
    })]);
    // The journal may already book this transfer: it is checked before any confirmation, which must block duplicates.
    const { reason } = match.ambiguousRefless[0]!;
    expect(reason).toContain("First check whether existing journal(s) #901 already move this money");
    expect(reason.indexOf("never confirm this row")).toBeGreaterThan(-1);
    expect(reason.indexOf("never confirm this row")).toBeLessThan(reason.indexOf("confirmed inline, with block_on_duplicate: true"));
    expect(reason).not.toMatch(/raise max_date_gap|confirm it once/);
  });

  it.each(["2026-01-20", "2026-01-26", "2026-01-19"])("names the journal of %s that already books a wide pair, and never offers to confirm one of its rows", async date => {
    const out = lhvOut("2026-01-19");
    const inc = wiseIn("2026-01-26");
    const match = await dryRun([out, inc], [manualTransferJournal(905, date)]);
    expect(match.confirmActions).toEqual([]);
    const reasons = match.ambiguousPairs.map(row => row.reason);
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toContain("existing journal(s) #905 already move this money");
    expect(reasons[0]).toContain("never confirm this row or the other one(s)");
    expect(reasons[0]).toContain("delete every draft row of this transfer whose bank account the journal already moves");
    expect(reasons[0]).not.toContain("confirm one of them inline");
  });

  it("ignores a same-account journal a week earlier (a previous transfer, not this row's other leg)", async () => {
    const previous = lhvOut("2026-01-16", { status: "CONFIRMED" });
    const out = lhvOut("2026-01-23");
    const match = await dryRun([previous, out], [registrationJournal(902, previous, "2026-01-16")]);
    expect(match.matchedOneSided.map(row => row.transaction_id)).toEqual([out.id]);
    expect(match.ambiguousRefless).toEqual([]);
  });
});
