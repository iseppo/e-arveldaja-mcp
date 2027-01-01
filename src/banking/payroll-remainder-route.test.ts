import { describe, expect, it } from "vitest";
import type { Account, Journal, Transaction } from "../types/api.js";
import { withSignedCamtMarker } from "../__fixtures__/camt-marker.js";
import { PAYROLL_OTHER_MONTH_ROUTE_ET, payrollRemainderRoutes } from "./payroll-remainder-route.js";

const AMOUNT_ONLY_ET = "Summa kattub maksmata palgaga. Kontrolli saajat ja palgaarvestust. Kui see on palgamakse, jäta pangarida alles ja seo see " +
  "e-arveldajas palgaarvestusega (Personal → Väljamaksete arvestus). " + PAYROLL_OTHER_MONTH_ROUTE_ET + " Kui saaja on teine, kontrolli makse selgitust ja arvet.";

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

/** The same row without payroll wording: only the amount can route it. */
const plain = (overrides: Partial<Transaction> = {}) => row({ description: "Ülekanne", ...overrides });

describe("payroll payment guidance", () => {
  it("tells the owner to link a salary remainder equal to the open 2610 balance to the payroll calculation, never to book it", () => {
    const routes = payrollRemainderRoutes({ transactions: [row()], journals: payroll, accounts });
    const route = routes.get(14000010)!;
    expect(route).toMatchObject({
      code: "payroll_payment_link_in_e_arveldaja", account_number: "2610", open_balance_eur: 0.01, basis: "payroll_text",
    });
    expect(route.owner_sentence_et).toMatch(/^See on palgamakse/);
    expect(route.owner_sentence_et).toContain("Märgi makstuks");
    expect(route.owner_sentence_et).toContain("kontole 2521, mitte 2520");
    expect(route.owner_sentence_et).not.toContain("broneeri");
    expect(route.next_action).toContain("Do not book it straight to 2610");
    expect(route.next_action).toContain("\"Mark as paid\" („Märgi makstuks”)");
    expect(route.next_action).toContain("2521");
    expect(route.next_action).toContain("nothing is held or written");
    // Third route (owner run 2026-12-20): a payment in another month than the payout.
    expect(route.owner_sentence_et).toContain("„Lisa käsitsi”");
    expect(route.owner_sentence_et).toContain("kontolt 1360 (aruandev isik), kuupäevaga väljamakse kuus");
    expect(route.owner_sentence_et).toContain("kinnita pangarida kontole 1360 aruandva isiku dimensiooniga");
    expect(route.next_action).toContain("another month than the payout");
    expect(route.next_action).toContain("„Lisa käsitsi”");
    expect(route.next_action).toContain("dated within the payout month");
    expect(route.next_action).toContain("confirmed to 1360 with the reporting person's dimension");
    // The old journal recipe is gone: no journal, no row deletion.
    expect(route).not.toHaveProperty("journal_recipe");
    expect(route.next_action).not.toContain("create_journal");
    expect(route.next_action).not.toContain("BANK:");
  });

  it("gives a Wise row the same guidance", () => {
    const wise = { ...row(), description: "WISE:TRANSFER-2552083977 Palk [source_direction=OUT]", bank_ref_number: null };
    const route = payrollRemainderRoutes({ transactions: [wise], journals: payroll, accounts }).get(14000010)!;
    expect(route.next_action).toContain("booked to 1360");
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

  // Astra high M2: an amount coincidence is a conditional hint, never "See on palgamakse" or "Märgi makstuks".
  it("supplier amount coincidence: conditional guidance only", () => {
    const supplier = row({ clients_id: 88, description: "Invoice payment", bank_account_name: "Supplier OÜ" });
    const route = payrollRemainderRoutes({ transactions: [supplier], journals: payroll, accounts }).get(14000010)!;
    expect(route).toMatchObject({ basis: "amount_equals_open_balance", account_number: "2610" });
    expect(route.owner_sentence_et).toBe(AMOUNT_ONLY_ET);
    expect(route.owner_sentence_et).not.toContain("See on palgamakse");
    expect(route.owner_sentence_et).not.toMatch(/Märgi makstuks|Mark as paid/);
    expect(route.next_action).toMatch(/^Only the amount matches/);
    expect(route.next_action).toContain("Otherwise continue matching the payment");
    expect(route.next_action).not.toMatch(/Märgi makstuks|Mark as paid/);
  });

  it("advance_or_other suppresses: the owner's answer drops the amount route and defeats payroll wording", () => {
    const advance = (name: string, extra: Partial<Transaction> = {}) => ({
      ...row(), bank_ref_number: null, ...extra,
      description: `WISE:TRANSFER-101 [wise_reviewed] [wise_purpose=advance_or_other] ${name} [source_direction=OUT]`,
    });
    expect(payrollRemainderRoutes({ transactions: [advance("Mari Maasikas")], journals: payroll, accounts }).size).toBe(0);
    expect(payrollRemainderRoutes({ transactions: [advance("Palk OÜ")], journals: payroll, accounts }).size).toBe(0);
    expect(payrollRemainderRoutes({ transactions: [advance("Mari Maasikas", { ref_number: "palk" })], journals: payroll, accounts }).size).toBe(0);
    // Paired: the same draft answered "salary", and the tag outside its reserved place, still route.
    const salary = { ...row(), bank_ref_number: null, description: "WISE:TRANSFER-101 [wise_reviewed] palk Mari Maasikas [source_direction=OUT]" };
    expect(payrollRemainderRoutes({ transactions: [salary], journals: payroll, accounts }).get(14000010)?.basis).toBe("payroll_text");
    const misplaced = { ...row(), bank_ref_number: null, description: "WISE:TRANSFER-101 Mari [wise_purpose=advance_or_other] [source_direction=OUT]" };
    expect(payrollRemainderRoutes({ transactions: [misplaced], journals: payroll, accounts }).get(14000010)?.basis).toBe("amount_equals_open_balance");
  });

  it("a one-cent difference removes the equality hint; a real 0.01 remainder with salary text still routes", () => {
    // Open 0.02: a 0.01 row is not the whole balance.
    const wider = [payroll[0]!, journal(502, "2026-11-30", [[2610, "D", 999.98], [1020, "C", 999.98]], { clients_id: 77 })];
    expect(payrollRemainderRoutes({ transactions: [row({ description: "Ülekanne" })], journals: wider, accounts }).size).toBe(0);
    expect(payrollRemainderRoutes({ transactions: [row()], journals: wider, accounts }).get(14000010)).toMatchObject({
      basis: "payroll_text", open_balance_eur: 0.02,
    });
  });

  // Astra high M3 (reference part): the reference is read for payroll wording, the counterparty name never is.
  it("reference palk: payroll wording in ref_number or bank_ref_number routes", () => {
    const wider = [payroll[0]!, journal(502, "2026-11-30", [[2610, "D", 999.98], [1020, "C", 999.98]], { clients_id: 77 })];
    const viaRef = row({ description: "Ülekanne", ref_number: "palk" });
    expect(payrollRemainderRoutes({ transactions: [viaRef], journals: wider, accounts }).get(14000010)?.basis).toBe("payroll_text");
    const viaBankRef = { ...row({ description: "Ülekanne" }), bank_ref_number: "Palk november" };
    expect(payrollRemainderRoutes({ transactions: [viaBankRef], journals: wider, accounts }).get(14000010)?.basis).toBe("payroll_text");
  });

  it("name Palk negative control: a counterparty named Palk is not payroll wording", () => {
    const wider = [payroll[0]!, journal(502, "2026-11-30", [[2610, "D", 999.98], [1020, "C", 999.98]], { clients_id: 77 })];
    const named = row({ description: "Ülekanne", bank_account_name: "Palk Ltd" });
    expect(payrollRemainderRoutes({ transactions: [named], journals: wider, accounts }).size).toBe(0);
  });

  it("names the resolved account, not 2610, on a renumbered chart", () => {
    const renumbered = [
      { id: 1020, name_est: "Arvelduskonto", is_valid: true },
      { id: 2610, name_est: "Muud viitvõlad", is_valid: true },
      { id: 2625, name_est: "Võlad töövõtjatele", is_valid: true },
    ] as unknown as Account[];
    const journals = payroll.map(j => ({ ...j, postings: j.postings.map(p => p.accounts_id === 2610 ? { ...p, accounts_id: 2625 } : p) }));
    const route = payrollRemainderRoutes({ transactions: [row()], journals, accounts: renumbered }).get(14000010)!;
    expect(route).toMatchObject({ account_number: "2625", basis: "payroll_text" });
    expect(route.owner_sentence_et).toContain("kontole 2625");
    expect(route.next_action).toContain("Do not book it straight to 2625");
    // The unrelated 2610 opens no balance: the salary row still names 2625 (astra r2: explicit evidence routes
    // without an open accrual), an amount-only row gets nothing.
    expect(payrollRemainderRoutes({ transactions: [row()], journals: payroll, accounts: renumbered }).get(14000010))
      .toMatchObject({ account_number: "2625", basis: "payroll_text" });
    expect(payrollRemainderRoutes({ transactions: [plain()], journals: payroll, accounts: renumbered }).size).toBe(0);
  });

  it("offers no amount-only hint without an open balance covering the row; explicit salary evidence still routes", () => {
    const settled = [...payroll, journal(504, "2026-12-01", [[2610, "D", 0.01], [1020, "C", 0.01]])];
    expect(payrollRemainderRoutes({ transactions: [plain()], journals: settled, accounts }).size).toBe(0);
    // A balance declared after the row's date does not count.
    expect(payrollRemainderRoutes({ transactions: [plain({ date: "2026-11-29" })], journals: payroll, accounts }).size).toBe(0);
    // Larger than what is open.
    expect(payrollRemainderRoutes({ transactions: [plain({ amount: 5 })], journals: payroll, accounts }).size).toBe(0);
    // Draft and deleted journals do not open a balance.
    const drafts = payroll.map(j => ({ ...j, registered: j.id === 502 }));
    expect(payrollRemainderRoutes({ transactions: [plain()], journals: drafts, accounts }).size).toBe(0);
    // Astra r2: the salary row keeps the definite route in each case.
    for (const [transaction, journals] of [[row(), settled], [row({ date: "2026-11-29" }), payroll], [row({ amount: 5 }), payroll], [row(), drafts]] as const) {
      expect(payrollRemainderRoutes({ transactions: [transaction], journals, accounts }).get(14000010))
        .toMatchObject({ account_number: "2610", basis: "payroll_text" });
    }
  });

  it("offers nothing for incoming, confirmed or unvalued rows, or without a payroll account", () => {
    expect(payrollRemainderRoutes({ transactions: [withSignedCamtMarker(row(), "CRDT", "LHVT0000000001")], journals: payroll, accounts }).size).toBe(0);
    expect(payrollRemainderRoutes({ transactions: [row({ status: "CONFIRMED" })], journals: payroll, accounts }).size).toBe(0);
    expect(payrollRemainderRoutes({ transactions: [row({ cl_currencies_id: "USD", base_amount: undefined })], journals: payroll, accounts }).size).toBe(0);
    expect(payrollRemainderRoutes({ transactions: [plain()], journals: payroll, accounts: accounts.filter(a => a.id !== 2610) }).size).toBe(0);
    // Explicit salary evidence routes even without a resolvable liability (named as the standard 2610).
    expect(payrollRemainderRoutes({ transactions: [row()], journals: payroll, accounts: accounts.filter(a => a.id !== 2610) }).get(14000010))
      .toMatchObject({ account_number: "2610", basis: "payroll_text" });
  });

  it("offers nothing when a payroll posting has no verified EUR amount", () => {
    const foreign = [...payroll, journal(505, "2026-11-30", [[2610, "C", 10]], { cl_currencies_id: "USD" })];
    foreign[2]!.postings[0]!.base_amount = undefined;
    foreign[2]!.postings[0]!.cl_currencies_id = "USD";
    expect(payrollRemainderRoutes({ transactions: [plain()], journals: foreign, accounts }).size).toBe(0);
    const explicit = payrollRemainderRoutes({ transactions: [row()], journals: foreign, accounts }).get(14000010)!;
    expect(explicit).toMatchObject({ basis: "payroll_text" });
    expect(explicit).not.toHaveProperty("open_balance_eur");
  });
});
