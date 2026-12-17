import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  checkStatementClosingBalance,
  STATEMENT_BALANCE_TOLERANCE_EUR,
} from "./statement-balance-check.js";
import { createAccountingWorkflowApi as baseCreateAccountingWorkflowApi, fixtureTransaction } from "./__fixtures__/accounting-workflow.js";
import type { Journal } from "./types/api.js";

// API-only fixture: the values below become normalized rows returned by the mock server.
let apiOpeningFixture: Journal | null = null;
function resetApiOpening() { apiOpeningFixture = null; }
beforeEach(resetApiOpening);
function seedApiOpening(data: { openingDate: string; accounts: Array<{ code: string; debit: number; credit: number; [key: string]: unknown }>; [key: string]: unknown }, _timestamp?: string) {
  apiOpeningFixture = {
    id: 88001, operation_type: "INITIAL", effective_date: data.openingDate,
    registered: true, is_deleted: false, clients_id: null,
    postings: data.accounts.flatMap(row => [
      ...(row.debit ? [{ accounts_id: Number(row.code), type: "D", amount: row.debit, base_amount: row.debit, accounts_dimensions_id: null }] : []),
      ...(row.credit ? [{ accounts_id: Number(row.code), type: "C", amount: row.credit, base_amount: row.credit, accounts_dimensions_id: null }] : []),
    ]) as Journal["postings"],
  };
}
function withApiOpening(journals: Journal[]): Journal[] {
  return apiOpeningFixture && !journals.some(j => j.operation_type === "INITIAL") ? [apiOpeningFixture, ...journals] : journals;
}

function createAccountingWorkflowApi(options: Parameters<typeof baseCreateAccountingWorkflowApi>[0]) {
  const context = baseCreateAccountingWorkflowApi(options);
  const original = context.journals.listAllWithPostings.bind(context.journals);
  context.journals.listAllWithPostings = vi.fn(async () => withApiOpening(await original()));
  return context;
}

const ACCOUNT_ID = 1020;
const DIMENSION_ID = 101;
const BALANCE_DATE = "2026-02-28";

function confirmedJournal(type: "D" | "C", amount: number, overrides: Partial<Journal> = {}): Journal {
  return {
    id: 500,
    clients_id: null,
    title: "Bank posting",
    effective_date: "2026-02-15",
    registered: true,
    is_deleted: false,
    postings: [
      { accounts_id: ACCOUNT_ID, accounts_dimensions_id: DIMENSION_ID, type, amount, base_amount: amount, is_deleted: false },
    ],
    ...overrides,
  };
}

// Isolate the opening-balance store to an empty bundle dir so this suite never
// picks up a real opening-balances.json from the developer's config dir.
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sb-check-"));
  process.env.EARVELDAJA_RULES_DIR = dir;
  resetApiOpening();
});
afterEach(() => { delete process.env.EARVELDAJA_RULES_DIR; rmSync(dir, { recursive: true, force: true }); });

describe("checkStatementClosingBalance", () => {
  it("uses verified EUR amounts in the selected dimension and ignores foreign postings elsewhere", async () => {
    const journal = confirmedJournal("D", 100, { cl_currencies_id: "USD", postings: [
      { accounts_id: ACCOUNT_ID, accounts_dimensions_id: DIMENSION_ID, type: "D", amount: 100, base_amount: 80 },
      { accounts_id: ACCOUNT_ID, accounts_dimensions_id: DIMENSION_ID, type: "D", amount: 10, cl_currencies_id: "EUR" },
      { accounts_id: ACCOUNT_ID, accounts_dimensions_id: 999, type: "D", amount: 100 },
    ] });
    const api = createAccountingWorkflowApi({
      journals: { listAllWithPostings: vi.fn().mockResolvedValue([journal]) },
      transactionRows: [fixtureTransaction({ id: 501, amount: 25, base_amount: 20, cl_currencies_id: "USD",
        date: BALANCE_DATE, accounts_dimensions_id: DIMENSION_ID, description: "Laekumine\n[e-arveldaja-mcp:camt dir=CRDT sig=abc123abc123abcd]" })],
    });
    const result = await checkStatementClosingBalance(api, {
      dimensionId: DIMENSION_ID, accountId: ACCOUNT_ID,
      closing: { amount: 110, currency: "EUR" }, fallbackDate: BALANCE_DATE,
    });
    expect(result).toMatchObject({ booked_balance: 90, unconfirmed_amount: 20, within_tolerance: true });
  });

  it.each([true, false])("cannot reconcile USD without EUR valuation (booked %s)", async booked => {
    const journal = confirmedJournal("D", 100, { cl_currencies_id: "USD", postings: [
      { accounts_id: ACCOUNT_ID, accounts_dimensions_id: DIMENSION_ID, type: "D", amount: 100 },
    ] });
    const api = createAccountingWorkflowApi({
      journals: { listAllWithPostings: vi.fn().mockResolvedValue(booked ? [journal] : []) },
      transactionRows: booked ? [] : [fixtureTransaction({ id: 501, amount: 100, cl_currencies_id: "USD",
        date: BALANCE_DATE, accounts_dimensions_id: DIMENSION_ID, description: "Laekumine\n[e-arveldaja-mcp:camt dir=CRDT sig=abc123abc123abcd]" })],
    });
    await expect(checkStatementClosingBalance(api, {
      dimensionId: DIMENSION_ID, accountId: ACCOUNT_ID,
      closing: { amount: 100, currency: "EUR" }, fallbackDate: BALANCE_DATE,
    })).rejects.toThrow("eur_amount_unverified");
  });

  it.each([101, null])("uses API INITIAL once with dimension %s and discloses incomplete dimension coverage", async (dimension) => {
    const initial = confirmedJournal("D", 1000, { id: 800, effective_date: "2026-01-01", operation_type: "INITIAL", postings: [
      { accounts_id: ACCOUNT_ID, accounts_dimensions_id: dimension, type: "D", amount: 1000, base_amount: 1000, is_deleted: false },
    ] });
    const api = createAccountingWorkflowApi({ journals: { listAllWithPostings: vi.fn().mockResolvedValue([initial, confirmedJournal("D", 170)]) } });
    const result = await checkStatementClosingBalance(api, {
      dimensionId: DIMENSION_ID, accountId: ACCOUNT_ID,
      closing: { amount: 1170, direction: "CRDT", date: BALANCE_DATE, currency: "EUR" }, fallbackDate: BALANCE_DATE,
    });
    expect(result.booked_balance).toBe(dimension === null ? 170 : 1170);
    expect(result.expected_balance).toBe(dimension === null ? 170 : 1170);
    if (dimension === null) {
      expect(result.within_tolerance).toBeNull();
      expect(result.notes.join(" ")).toMatch(/dimension.*skipped|skipped.*dimension/is);
      expect(result.notes.join(" ")).toContain("INITIAL");
      expect(result.notes.join(" ")).not.toMatch(/re-import|paste/i);
      expect(result.warnings.join(" ")).not.toMatch(/exceeds.*tolerance/i);
    } else {
      expect(result.difference).toBe(0);
      expect(result.within_tolerance).toBe(true);
    }
  });

  it("exports the locked 0.10 EUR tolerance", () => {
    expect(STATEMENT_BALANCE_TOLERANCE_EUR).toBe(0.10);
  });

  // Evidence-checks plan S8: the locked literal at its boundary (it is not a
  // window of the table, so it is pinned input-side, both ways round).
  it.each([
    [170.10, true], [169.90, true], [170.11, false], [169.89, false],
  ])("S8: a statement closing %s against 170.00 booked is within the 0.10 EUR tolerance: %s", async (closing, within) => {
    const api = createAccountingWorkflowApi({
      journals: { listAllWithPostings: vi.fn().mockResolvedValue([confirmedJournal("D", 170.00)]) },
    });
    const result = await checkStatementClosingBalance(api, {
      dimensionId: DIMENSION_ID, accountId: ACCOUNT_ID,
      closing: { amount: closing, direction: "CRDT", date: BALANCE_DATE, currency: "EUR" }, fallbackDate: BALANCE_DATE,
    });
    expect(result.within_tolerance).toBe(within);
    expect(result.warnings).toHaveLength(within ? 0 : 1);
  });

  it("reports within-tolerance (0.03 EUR drift) with no warning flag", async () => {
    const api = createAccountingWorkflowApi({
      journals: { listAllWithPostings: vi.fn().mockResolvedValue([confirmedJournal("D", 170.00)]) },
    });
    const result = await checkStatementClosingBalance(api, {
      dimensionId: DIMENSION_ID,
      accountId: ACCOUNT_ID,
      closing: { amount: 170.03, direction: "CRDT", date: BALANCE_DATE, currency: "EUR" },
      fallbackDate: BALANCE_DATE,
    });
    expect(result.booked_balance).toBe(170.00);
    expect(result.unconfirmed_amount).toBe(0);
    expect(result.expected_balance).toBe(170.00);
    expect(result.statement_closing_balance).toBe(170.03);
    expect(result.difference).toBe(-0.03);
    expect(result.within_tolerance).toBe(true);
    expect(result.warnings).toEqual([]);
  });

  it("flags out-of-tolerance with a warning naming the statement figure, expected balance, and difference", async () => {
    const api = createAccountingWorkflowApi({
      journals: { listAllWithPostings: vi.fn().mockResolvedValue([confirmedJournal("D", 170.00)]) },
    });
    const result = await checkStatementClosingBalance(api, {
      dimensionId: DIMENSION_ID,
      accountId: ACCOUNT_ID,
      closing: { amount: 175.00, direction: "CRDT", date: BALANCE_DATE, currency: "EUR" },
      fallbackDate: BALANCE_DATE,
    });
    expect(result.within_tolerance).toBe(false);
    expect(result.difference).toBe(-5.00);
    expect(result.warnings).toHaveLength(1);
    const warning = result.warnings[0]!;
    expect(warning).toContain("175.00");   // statement figure
    expect(warning).toContain("170.00");   // expected balance
    expect(warning).toContain("-5.00");    // difference
  });

  it("closes the gap with unconfirmed PROJECT rows in the dimension", async () => {
    // A signed marker proves direction; the stored type alone does not (the
    // live API reads every type back as "C").
    const SIGNED_INCOMING = "Laekumine\n[e-arveldaja-mcp:camt dir=CRDT sig=abc123abc123abcd]";
    const api = createAccountingWorkflowApi({
      journals: { listAllWithPostings: vi.fn().mockResolvedValue([confirmedJournal("D", 100.00)]) },
      transactionRows: [
        // signed incoming (CAMT CRDT) PROJECT row, in-dimension, on or before the balance date
        fixtureTransaction({ id: 1, amount: 50.00, date: "2026-02-20", type: "D", description: SIGNED_INCOMING, accounts_dimensions_id: DIMENSION_ID }),
        // out-of-dimension row must be ignored
        fixtureTransaction({ id: 2, amount: 999.00, date: "2026-02-20", type: "D", description: SIGNED_INCOMING, accounts_dimensions_id: 999 }),
        // after the balance date must be ignored
        fixtureTransaction({ id: 3, amount: 999.00, date: "2026-03-05", type: "D", description: SIGNED_INCOMING, accounts_dimensions_id: DIMENSION_ID }),
      ],
    });
    const result = await checkStatementClosingBalance(api, {
      dimensionId: DIMENSION_ID,
      accountId: ACCOUNT_ID,
      closing: { amount: 150.00, direction: "CRDT", date: BALANCE_DATE, currency: "EUR" },
      fallbackDate: BALANCE_DATE,
    });
    expect(result.booked_balance).toBe(100.00);
    expect(result.unconfirmed_amount).toBe(50.00);
    expect(result.expected_balance).toBe(150.00);
    expect(result.within_tolerance).toBe(true);
    expect(result.warnings).toEqual([]);
  });

  it("notes in-scope unconfirmed rows excluded for an indeterminate direction and omits them from unconfirmed_amount", async () => {
    const api = createAccountingWorkflowApi({
      journals: { listAllWithPostings: vi.fn().mockResolvedValue([confirmedJournal("D", 100.00)]) },
      transactionRows: [
        // Direction unknown: the live readback type "C" carries no direction and
        // there is no source-direction marker; in-dimension, dated on or before
        // the balance date. It skews the expected balance silently unless surfaced.
        fixtureTransaction({ id: 1, amount: 50.00, date: "2026-02-20", type: "C", description: "", accounts_dimensions_id: DIMENSION_ID }),
      ],
    });
    const result = await checkStatementClosingBalance(api, {
      dimensionId: DIMENSION_ID,
      accountId: ACCOUNT_ID,
      closing: { amount: 100.00, direction: "CRDT", date: BALANCE_DATE, currency: "EUR" },
      fallbackDate: BALANCE_DATE,
    });
    // The indeterminate row is not summed into the unconfirmed total...
    expect(result.unconfirmed_amount).toBe(0);
    // ...and its exclusion is surfaced as a note (no guessed sign).
    expect(result.notes.some(note => /indeterminate direction/.test(note) && /excluded/.test(note))).toBe(true);
  });

  it("skips the mismatch warning when an indeterminate row makes the expected balance partial", async () => {
    const api = createAccountingWorkflowApi({
      journals: { listAllWithPostings: vi.fn().mockResolvedValue([confirmedJournal("D", 100.00)]) },
      transactionRows: [
        fixtureTransaction({ id: 1, amount: 50.00, date: "2026-02-20", type: "C", description: "manual row", accounts_dimensions_id: DIMENSION_ID }),
      ],
    });
    const result = await checkStatementClosingBalance(api, {
      dimensionId: DIMENSION_ID,
      accountId: ACCOUNT_ID,
      closing: { amount: 150.00, direction: "CRDT", date: BALANCE_DATE, currency: "EUR" },
      fallbackDate: BALANCE_DATE,
    });
    expect(result.warnings).toEqual([]);
    expect(result.notes.some(note => /tolerance check is skipped/.test(note))).toBe(true);
    expect(result.within_tolerance).toBeNull();
  });

  it("treats a DBIT closing balance as a negative balance", async () => {
    const api = createAccountingWorkflowApi({
      journals: { listAllWithPostings: vi.fn().mockResolvedValue([confirmedJournal("C", 40.00)]) },
    });
    const result = await checkStatementClosingBalance(api, {
      dimensionId: DIMENSION_ID,
      accountId: ACCOUNT_ID,
      closing: { amount: 40.00, direction: "DBIT", date: BALANCE_DATE, currency: "EUR" },
      fallbackDate: BALANCE_DATE,
    });
    expect(result.statement_closing_balance).toBe(-40.00);
    expect(result.booked_balance).toBe(-40.00);
    expect(result.expected_balance).toBe(-40.00);
    expect(result.difference).toBe(0);
    expect(result.within_tolerance).toBe(true);
  });

  it("skips FX reconciliation for a non-EUR closing balance instead of a false-positive warning", async () => {
    const api = createAccountingWorkflowApi({
      // booked_balance is in EUR base; a USD statement figure would trip the
      // tolerance if naively compared.
      journals: { listAllWithPostings: vi.fn().mockResolvedValue([confirmedJournal("D", 170.00)]) },
    });
    const result = await checkStatementClosingBalance(api, {
      dimensionId: DIMENSION_ID,
      accountId: ACCOUNT_ID,
      closing: { amount: 200.00, direction: "CRDT", date: BALANCE_DATE, currency: "USD" },
      fallbackDate: BALANCE_DATE,
    });
    // Figures are still returned...
    expect(result.booked_balance).toBe(170.00);
    expect(result.statement_closing_balance).toBe(200.00);
    // ...but no false-positive warning is raised for the currency mismatch.
    expect(result.warnings).toEqual([]);
    expect(result.within_tolerance).toBeNull();
    expect(result.notes.some(note => /USD/.test(note) && /EUR/.test(note))).toBe(true);
  });

  it("suppresses the mismatch warning when this account's opening balance has an unresolved dimension", async () => {
    // Opening balance for account 1020 whose dimension label matches none of the
    // account's two dimensions → the fold posts it under a null dimension, so the
    // per-dimension booked balance omits it. Comparing that partial booked side
    // to a statement that DOES include the opening amount would trip the
    // tolerance — a spurious warning the tripwire must suppress.
    seedApiOpening({
      openingDate: "2025-12-31",
      accounts: [{ code: String(ACCOUNT_ID), name: "Pank", debit: 500, credit: 0, dimension: ["Nonexistent label"] }],
      totals: { debit: 500, credit: 0 },
      rawText: "",
    }, "2026-07-20T00:00:00Z");
    const api = createAccountingWorkflowApi({
      accounts: [{ id: ACCOUNT_ID, balance_type: "D", name_est: "Pank" }],
      accountDimensions: [
        { id: DIMENSION_ID, accounts_id: ACCOUNT_ID, title_est: "LHV", is_deleted: false },
        { id: 102, accounts_id: ACCOUNT_ID, title_est: "Wise", is_deleted: false },
      ],
      journals: { listAllWithPostings: vi.fn().mockResolvedValue([confirmedJournal("D", 170.00)]) },
    });
    const result = await checkStatementClosingBalance(api, {
      dimensionId: DIMENSION_ID,
      accountId: ACCOUNT_ID,
      // Booked side sees only the 170 dimension posting (opening 500 is under
      // null), so it would mismatch by exactly the 500 opening amount.
      closing: { amount: 670.00, direction: "CRDT", date: BALANCE_DATE, currency: "EUR" },
      fallbackDate: BALANCE_DATE,
    });
    expect(result.booked_balance).toBe(170.00);
    expect(result.difference).toBe(-500.00);      // figures still reported
    expect(result.within_tolerance).toBeNull();   // the comparison was skipped
    expect(result.warnings).toEqual([]);
    expect(result.notes.some(n => /opening balance/i.test(n) && /dimension/i.test(n))).toBe(true);
  });

  it("falls back to the statement period date when the balance node has no date", async () => {
    const api = createAccountingWorkflowApi({
      journals: { listAllWithPostings: vi.fn().mockResolvedValue([confirmedJournal("D", 170.00)]) },
    });
    const result = await checkStatementClosingBalance(api, {
      dimensionId: DIMENSION_ID,
      accountId: ACCOUNT_ID,
      closing: { amount: 170.00, direction: "CRDT", currency: "EUR" },
      fallbackDate: BALANCE_DATE,
    });
    expect(result.balance_date).toBe(BALANCE_DATE);
  });
});

describe("checkStatementClosingBalance sums observed amounts exactly (Astra EV4)", () => {
  // Booked EUR 100 plus two incoming drafts of EUR 0.004: the exact expected balance is 100.008. Rounding the draft
  // sum to cents first (0.01) put it on the cent of the statement and passed a zero-tolerance gate.
  async function check(drafts: readonly number[], closing: number, tolerance?: number) {
    const api = createAccountingWorkflowApi({
      journals: { listAllWithPostings: vi.fn().mockResolvedValue([confirmedJournal("D", 100)]) },
      transactionRows: drafts.map((amount, index) => fixtureTransaction({ id: 600 + index, amount, cl_currencies_id: "EUR", date: BALANCE_DATE,
        accounts_dimensions_id: DIMENSION_ID, description: "Laekumine\n[e-arveldaja-mcp:camt dir=CRDT sig=abc123abc123abcd]" })),
    });
    return checkStatementClosingBalance(api, { dimensionId: DIMENSION_ID, accountId: ACCOUNT_ID, closing: { amount: closing, currency: "EUR" }, fallbackDate: BALANCE_DATE },
      tolerance === undefined ? undefined : { tolerance, strict: true });
  }

  it("two EUR 0.004 drafts against a closing of 100.01 fail the zero-tolerance gate; two EUR 0.005 drafts pass", async () => {
    expect((await check([0.004, 0.004], 100.01, 0)).within_tolerance).toBe(false);
    expect((await check([0.005, 0.005], 100.01, 0)).within_tolerance).toBe(true);
  });

  it("at the EUR 0.10 tolerance the exact 100.008 is 0.102 from 100.11: outside (rounded to 100.01 it was inside); 100.10 is inside", async () => {
    expect((await check([0.004, 0.004], 100.11)).within_tolerance).toBe(false);
    expect((await check([0.004, 0.004], 100.10)).within_tolerance).toBe(true);
  });
});

describe("checkStatementClosingBalance: a draft confirmed between the transaction and journal reads (owner run 2026-12-17, O-S2)", () => {
  // The transaction list was read while row 601 was a draft; the journal list,
  // read a moment later, already holds the journal its confirmation booked.
  const draft = () => fixtureTransaction({ id: 601, status: "PROJECT", amount: 30, date: "2026-02-10", accounts_dimensions_id: DIMENSION_ID,
    description: "Payment\n[e-arveldaja-mcp:camt dir=DBIT sig=abc123abc123abcd]" });
  const registration = (overrides: Partial<Journal> = {}) =>
    confirmedJournal("C", 30, { id: 701, operation_type: "TRANSACTION", operations_id: 601, effective_date: "2026-02-10", ...overrides });
  const run = (journals: Journal[]) => {
    const api = createAccountingWorkflowApi({ journals: { listAllWithPostings: vi.fn().mockResolvedValue(journals) }, transactionRows: [draft()] });
    return checkStatementClosingBalance(api, {
      dimensionId: DIMENSION_ID, accountId: ACCOUNT_ID,
      closing: { amount: 30, direction: "DBIT", currency: "EUR", date: BALANCE_DATE }, fallbackDate: BALANCE_DATE,
    }, { tolerance: 0, strict: true });
  };

  it("counts the movement once: its registration journal, not the stale draft as well", async () => {
    const result = await run([registration()]);
    expect(result.expected_balance).toBe(-30);
    expect(result.within_tolerance).toBe(true);
  });

  it("still counts the draft when its journal is deleted, unregistered or books another row", async () => {
    // A registration journal dated after the balance date is outside the booked sum, so the draft row still counts.
    for (const journal of [registration({ is_deleted: true }), registration({ registered: false }), registration({ operations_id: 602 }),
      registration({ effective_date: "2099-01-01" })]) {
      const result = await run([journal]);
      expect(result.unconfirmed_amount).toBe(-30);
    }
  });
});
