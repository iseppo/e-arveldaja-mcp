import { describe, expect, it } from "vitest";
import type { Account, Journal, Transaction } from "../types/api.js";
import { withSignedCamtMarker } from "../__fixtures__/camt-marker.js";
import { payrollRemainderRoutes } from "./payroll-remainder-route.js";

// Synthetic chart, journals and rows (owner run 2026-12-17 shape: November salary declared, a
// 0.01 net-pay remainder paid in December from the bank).
const accounts = [
  { id: 1020, name_est: "Arvelduskonto", is_valid: true },
  { id: 2610, name_est: "Võlad töövõtjatele", is_valid: true },
] as unknown as Account[];

const journal = (id: number, date: string, postings: Array<[number, "D" | "C", number]>, extra: Partial<Journal> = {}): Journal => ({
  id, effective_date: date, registered: true, is_deleted: false, cl_currencies_id: "EUR",
  postings: postings.map(([accounts_id, type, amount]) => ({ accounts_id, type, amount, base_amount: amount, cl_currencies_id: "EUR" })),
  ...extra,
});

// Salary 1000 net declared 30.11 (C 2610), 999.99 paid 30.11 (D 2610) → 0.01 open.
const payroll = [
  journal(501, "2026-11-30", [[5000, "D", 1000], [2610, "C", 1000]], { clients_id: 77 }),
  journal(502, "2026-11-30", [[2610, "D", 999.99], [1020, "C", 999.99]], { clients_id: 77 }),
];

const row = (overrides: Partial<Transaction> = {}): Transaction => withSignedCamtMarker({
  id: 14000010, status: "PROJECT", type: "C", date: "2026-12-10", amount: 0.01, cl_currencies_id: "EUR",
  accounts_dimensions_id: 900001, bank_ref_number: "LHVT0000000001", ref_number: null, bank_account_no: null,
  bank_account_name: "Näidis Töötaja", description: "Palk", ...overrides,
} as Transaction, "DBIT", "LHVT0000000001");

describe("payroll payment guidance", () => {
  it("tells the owner to link a remainder equal to the open 2610 balance to the payroll calculation, never to book it", () => {
    const routes = payrollRemainderRoutes({ transactions: [row()], journals: payroll, accounts });
    const route = routes.get(14000010)!;
    expect(route).toMatchObject({
      code: "payroll_payment_link_in_e_arveldaja", account_number: "2610", open_balance_eur: 0.01, basis: "amount_equals_open_balance",
    });
    expect(route.owner_sentence_et).toContain("Märgi makstuks");
    expect(route.owner_sentence_et).toContain("kontole 2521, mitte 2520");
    expect(route.owner_sentence_et).not.toContain("broneeri");
    expect(route.next_action).toContain("Do not book it straight to 2610");
    expect(route.next_action).toContain("\"Märgi makstuks\"");
    expect(route.next_action).toContain("2521");
    expect(route.next_action).toContain("nothing is held or written");
    // The old journal recipe is gone: no journal, no row deletion.
    expect(route).not.toHaveProperty("journal_recipe");
    expect(route.next_action).not.toContain("create_journal");
    expect(route.next_action).not.toContain("BANK:");
  });

  it("gives a Wise row the same guidance", () => {
    const wise = { ...row(), description: "WISE:TRANSFER-2552083977 Palk [source_direction=OUT]", bank_ref_number: null };
    const route = payrollRemainderRoutes({ transactions: [wise], journals: payroll, accounts }).get(14000010)!;
    expect(route.next_action).toContain("1360 aruandev isik");
    expect(route).not.toHaveProperty("journal_recipe");
  });

  it("matches a part of the open balance only with payroll text or the client's own open balance", () => {
    // Open 2610: 0.01 (client 77) + 500 (client 88).
    const journals = [...payroll, journal(503, "2026-11-30", [[5000, "D", 500], [2610, "C", 500]], { clients_id: 88 })];
    const plain = row({ description: "Ülekanne" });
    expect(payrollRemainderRoutes({ transactions: [plain], journals, accounts }).size).toBe(0);
    expect(payrollRemainderRoutes({ transactions: [row()], journals, accounts }).get(14000010)?.basis).toBe("payroll_text");
    expect(payrollRemainderRoutes({ transactions: [{ ...plain, clients_id: 77 }], journals, accounts }).get(14000010)?.basis)
      .toBe("amount_equals_client_open_balance");
  });

  it("offers nothing without an open balance covering the row", () => {
    const settled = [...payroll, journal(504, "2026-12-01", [[2610, "D", 0.01], [1020, "C", 0.01]])];
    expect(payrollRemainderRoutes({ transactions: [row()], journals: settled, accounts }).size).toBe(0);
    // A balance declared after the row's date does not count.
    expect(payrollRemainderRoutes({ transactions: [row({ date: "2026-11-29" })], journals: payroll, accounts }).size).toBe(0);
    // Larger than what is open.
    expect(payrollRemainderRoutes({ transactions: [row({ amount: 5 })], journals: payroll, accounts }).size).toBe(0);
    // Draft and deleted journals do not open a balance.
    const drafts = payroll.map(j => ({ ...j, registered: j.id === 502 }));
    expect(payrollRemainderRoutes({ transactions: [row()], journals: drafts, accounts }).size).toBe(0);
  });

  it("offers nothing for incoming, confirmed or unvalued rows, or without a payroll account", () => {
    expect(payrollRemainderRoutes({ transactions: [withSignedCamtMarker(row(), "CRDT", "LHVT0000000001")], journals: payroll, accounts }).size).toBe(0);
    expect(payrollRemainderRoutes({ transactions: [row({ status: "CONFIRMED" })], journals: payroll, accounts }).size).toBe(0);
    expect(payrollRemainderRoutes({ transactions: [row({ cl_currencies_id: "USD", base_amount: undefined })], journals: payroll, accounts }).size).toBe(0);
    expect(payrollRemainderRoutes({ transactions: [row()], journals: payroll, accounts: accounts.filter(a => a.id !== 2610) }).size).toBe(0);
  });

  it("offers nothing when a payroll posting has no verified EUR amount", () => {
    const foreign = [...payroll, journal(505, "2026-11-30", [[2610, "C", 10]], { cl_currencies_id: "USD" })];
    foreign[2]!.postings[0]!.base_amount = undefined;
    foreign[2]!.postings[0]!.cl_currencies_id = "USD";
    expect(payrollRemainderRoutes({ transactions: [row()], journals: foreign, accounts }).size).toBe(0);
  });
});
