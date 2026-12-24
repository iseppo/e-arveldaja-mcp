import { describe, expect, it } from "vitest";
import { makeJournal, makePosting, makeTransaction } from "../../__fixtures__/accounting.js";
import { account, ledger } from "../../__fixtures__/year-check.js";
import type { Client, Journal } from "../../types/api.js";
import { projectYearCheck } from "./grouping.js";
import { checkPayments, paymentAccountIds } from "./payments.js";
import { runYearCheck } from "./report.js";

const accounts = [
  account(201, "Pank", "Varad"), account(202, "Võlad töövõtjatele", "Kohustused"),
  account(203, "Dividendivõlad", "Kohustused"), account(204, "Saadud laenud", "Kohustused"),
  account(205, "Tööruumide üür", "Kulud"), account(206, "Kaubakulu", "Kulud"),
  account(207, "Palgakulu", "Kulud"), account(208, "Jaotamata kasum", "Omakapital"),
  account(209, "Arveldused aruandvate isikutega", "Varad"),
  account(210, "Kontorikulud", "Kulud"), account(211, "Võlad tarnijatele", "Kohustused"),
  account(212, "Transpordikulud", "Kulud"), account(213, "Sõidukite ülalpidamine", "Kulud"),
  account(214, "Sularaha kassas", "Varad"),
];
const clients: Client[] = ["Näidis Härm", "Näidis Udu"].map((name, i) => ({
  id: 41 + i, name, is_client: true, is_supplier: false, is_physical_entity: true,
  is_member: false, cl_code_country: "EST", send_invoice_to_email: false, send_invoice_to_accounting_email: false,
}));
const dimensions = [{ id: 77, accounts_id: 203, title_est: clients[0].name }];
const date = "2032-05-21";
const row = (id: number, dr: number, cr: number, client = 41, day = date) =>
  makeJournal(day, [makePosting(dr, "D", 67), makePosting(cr, "C", 67)], { id, clients_id: client });
const payment = (account: number, client = 41) =>
  ({ ...row(971, account, 201, client), operation_type: "TRANSACTION", operations_id: 81 });
const tx = makeTransaction({ id: 81, accounts_id: 201, amount: 67, status: "CONFIRMED", date,
  clients_id: 41, bank_account_name: clients[0].name });
function check(description: string, journals: Journal[], bank_account_name = clients[0].name) {
  return checkPayments(ledger({ accounts, clients, journals, dimensions, transactions: [{ ...tx, description, bank_account_name }] }));
}

describe("year check 3 — bank payment", () => {
  function monthly(dr: number, purpose: string) {
    const d = ledger({ accounts, clients, dimensions });
    for (let month = 1; month <= 12; month++) {
      const day = "2032-" + String(month).padStart(2, "0") + "-05";
      d.transactions!.push({ ...tx, id: 700 + month, date: day, description: purpose + " " + month });
      d.journals.push({ ...payment(dr), id: 800 + month, effective_date: day, operations_id: 700 + month,
        base_document_files_id: 300 + month });
    }
    return d;
  }

  it("accepts office and vehicle rent on other expense accounts and rent settled through a supplier payable", () => {
    for (const [id, description] of [[210, "Kontori üür"], [212, "Autorent"], [213, "Auto rent"], [211, "Üür arve"]] as const) {
      const d = monthly(id, description);
      if (id === 211) for (const t of d.transactions!) {
        d.purchases!.push({ id: t.id, number: "T-" + t.id, clients_id: 41, client_name: clients[0].name,
          create_date: t.date, journal_date: t.date, term_days: 10, payment_status: "PAID",
          cl_currencies_id: "EUR", status: "CONFIRMED", gross_price: t.amount, liability_accounts_id: 211 });
        d.journals.push({ ...row(1000 + t.id!, 205, 211, 41, t.date), operation_type: "PURCHASE_INVOICE", operations_id: t.id });
      }
      expect(runYearCheck(d).checks.find(c => c.id === 3)).toMatchObject({ status: "clean", gaps: [] });
    }
    expect(check("Üür", [payment(211)])).toEqual({ findings: [], gaps: [] });
  });

  it("keeps a negative till, overpaid loan and wrong salary beneficiary visible despite twelve rent payments", () => {
    const d = monthly(210, "Kontori üür");
    d.journals.push(makeJournal("2032-01-01", [makePosting(201, "D", 1200), makePosting(208, "C", 1200)],
      { id: 620, operation_type: "INITIAL" }),
      row(621, 207, 202, 41, "2032-05-01"), { ...row(622, 206, 214), base_document_files_id: 91 },
      makeJournal("2032-03-15", [makePosting(201, "D", 19), makePosting(204, "C", 19)], { id: 623, clients_id: 42 }),
      payment(202, 42), { ...payment(204, 42), id: 972, operations_id: 82 });
    d.transactions!.push({ ...tx, clients_id: 42, bank_account_name: clients[1].name, description: "Palk" },
      { ...tx, id: 82, clients_id: 42, bank_account_name: clients[1].name, description: "Laenu tagasimakse" });
    const report = projectYearCheck(runYearCheck(d), "compact", 0);
    expect(report.questions.map(q => q.code)).toEqual(expect.arrayContaining(["negative_cash", "loan_review", "payment_holder_mismatch"]));
    expect(report.totals.remaining).toBe(0);
    expect(report.findings.some(f => f.code === "payment_purpose_mismatch")).toBe(false);
  });

  it("combines only unresolved payments of the same purpose, payee and account with exact totals", () => {
    const d = monthly(204, "Üür");
    d.transactions![0].description = "Palk";
    d.transactions![1].bank_account_name = clients[1].name;
    d.journals[2].postings[0].accounts_id = 203;
    d.journals.push({ ...row(905, 205, 204, 41, "2033-01-18"), parent_id: 804, clients_id: null });
    const result = checkPayments(d);
    expect(result.findings).toHaveLength(4);
    const repeated = result.findings.find(f => f.count === 8);
    expect(repeated).toMatchObject({ code: "payment_purpose_mismatch", amounts: { amount: 536 }, account_ids: [204] });
    expect(repeated!.transaction_ids).toHaveLength(8);
    expect(repeated!.cause_ids).toContain("journal:812");
    expect(repeated!.cause_ids).not.toContain("journal:804");
    expect(projectYearCheck(runYearCheck(d), "compact", 0).questions).toContainEqual(
      expect.objectContaining({ code: "payment_purpose_mismatch", count: 8, amounts: { amount: 536 } }));
  });

  it("combines repeated wrong beneficiaries for the same holder and keeps missing identities uncertain", () => {
    const d = monthly(202, "Palk");
    for (const t of d.transactions!) t.bank_account_name = clients[1].name;
    expect(checkPayments(d).findings).toMatchObject([{ code: "payment_holder_mismatch", count: 12, amounts: { amount: 804 } }]);
    expect(checkPayments({ ...d, clients: null }).gaps?.join()).toContain("801");
    expect(check("Laen", [payment(206)]).findings).toMatchObject([{ code: "payment_purpose_mismatch" }]);
    expect(check("Laen", [payment(208)]).gaps?.join()).toContain("971");
  });

  it("handles opening payroll without a holder and accented names on a dividend settlement", () => {
    const opening = makeJournal("2032-01-01", [makePosting(201, "D", 134), makePosting(202, "C", 134)],
      { id: 882, operation_type: "INITIAL" });
    const salaries = ledger({ accounts, clients, journals: [opening, payment(202), { ...payment(202, 42), id: 972, operations_id: 82 }],
      transactions: [{ ...tx, description: "Palk", bank_account_name: "HÄRM NÄIDIS" },
        { ...tx, id: 82, description: "Palk", clients_id: 42, bank_account_name: "Udu Näidis" }] });
    expect(checkPayments(salaries).findings).toEqual([]);
    const company = { ...clients[0], name: "Näidisettevõte OÜ", is_physical_entity: false };
    expect(checkPayments(ledger({ accounts, clients: [company], journals: [row(882, 208, 203), payment(203)],
      transactions: [{ ...tx, description: "Dividendid", bank_account_name: "Naidisettevote OU" }] })).findings).toEqual([]);
  });

  it.each([["Töötasu", 204], ["Üürimakse", 204], ["Dividendid", 205], ["Laenu tagastus", 202]] as const)(
    "compares explicit %s with the actual journal and keeps the raw narrative out", (purpose, account) => {
      const result = check(purpose + " KONTROLLTEKST", [payment(account)]);
      expect(result.findings).toMatchObject([{ level: "question", code: "payment_purpose_mismatch",
        transaction_ids: [81], journal_ids: [971], account_ids: [account], amounts: { amount: 67 } }]);
      expect(result.findings[0].cause_ids).toEqual(expect.arrayContaining(["transaction:81", "journal:971"]));
      expect(JSON.stringify(result.findings)).not.toContain("KONTROLLTEKST");
    });

  it("accepts a payroll rent payment, a proper loan, incoming money and a reclassification", () => {
    expect(check("Üür", [payment(202)]).findings).toEqual([]);
    expect(check("Laen", [payment(204)]).findings).toEqual([]);
    expect(check("Palk", [{ ...payment(204), postings: row(972, 201, 204).postings }]).findings).toEqual([]);
    const correction = row(973, 202, 204, 41, "2033-01-03");
    expect(check("Palk", [payment(204), correction]).findings).toEqual([]);
    expect(check("Palk", [payment(204), { ...correction, clients_id: 42 }]).findings).toHaveLength(1);
    expect(check("Palk", [payment(204), { ...correction, registered: false }]).findings).toHaveLength(1);
    const refund = row(974, 201, 204, 41, "2033-01-03");
    refund.postings[0].accounts_dimensions_id = tx.accounts_dimensions_id;
    expect(check("Palk", [payment(204), { ...refund, parent_id: 971 }]).findings).toEqual([]);
    expect(check("Palk", [payment(204), refund]).findings).toHaveLength(1);
    const ids = paymentAccountIds(ledger({ accounts, transactions: [tx], journals: [payment(204)] }));
    for (const id of [201, 202, 203, 204, 205]) expect(ids.has(id)).toBe(true);
  });

  it("does not mistake another loan for a refund without a link and the original bank dimension", () => {
    const original = payment(204);
    original.postings[1].accounts_dimensions_id = tx.accounts_dimensions_id;
    const receipt = { ...row(989, 201, 204, 41, "2032-08-03"), operation_type: "TRANSACTION", operations_id: 83 };
    for (const [dimension, parent_id] of [[tx.accounts_dimensions_id, undefined], [101, undefined], [101, 971]] as const) {
      receipt.postings[0].accounts_dimensions_id = dimension;
      const result = check("Palk", [original, { ...receipt, parent_id }], clients[1].name);
      expect(result.findings).toMatchObject([{ code: "payment_purpose_mismatch", journal_ids: [971] }]);
    }
    receipt.postings[0].accounts_dimensions_id = tx.accounts_dimensions_id;
    expect(check("Palk", [original, { ...receipt, parent_id: original.id }], clients[1].name).findings).toEqual([]);
  });

  it("asks on salary paid to another bank beneficiary, accepts reversed names and authorised channels", () => {
    const pay = payment(202);
    expect(check("Palk", [pay], clients[1].name).findings).toMatchObject([{ code: "payment_holder_mismatch",
      level: "question", client_id: 41, party: expect.stringContaining(clients[1].name) }]);
    for (const payee of ["Härm, Näidis", "Maksu- ja Tolliamet", "Riigikassa", "Rahandusministeerium", "Maksekeskus AS", "Wise Europe SA"]) {
      expect(check("Palk", [pay], payee).findings).toEqual([]);
    }
  });

  it("prefers the liability dimension or a uniquely outstanding holder over the payee", () => {
    const pay = payment(203, 42);
    const decision = row(975, 208, 203, 41, "2032-05-03");
    expect(check("Dividend", [decision, pay], clients[1].name).findings)
      .toMatchObject([{ code: "payment_holder_mismatch", client_id: 41, journal_ids: expect.arrayContaining([971, 975]) }]);
    expect(check("Dividend", [decision, { ...decision, id: 976, clients_id: 42 }, pay], clients[1].name).findings).toEqual([]);
    pay.postings[0].accounts_dimensions_id = 77;
    expect(check("Dividend", [pay], clients[1].name).findings).toMatchObject([{ code: "payment_holder_mismatch", client_id: 41 }]);
    expect(check("Dividend", [pay]).findings).toEqual([]);
  });

  it("does not turn a missing list, an unlinked row or an unreadable payee into a clean result", () => {
    expect(checkPayments(ledger({ transactions: null })).gaps?.length).toBeTruthy();
    expect(check("Palk", []).gaps?.join(" ")).toContain("81");
    expect(check("Palk", [payment(202)], "").gaps?.join(" ")).toContain("81");
    expect(checkPayments(ledger({ accounts, journals: [payment(204)], transactions: [{ ...tx, status: "PROJECT" }] }))
      .findings).toEqual([]);
  });

  it("reads bank movements by dimension and does not refute a mismatch with next month's payroll", () => {
    const transfer = payment(201);
    transfer.postings[0].accounts_dimensions_id = 99;
    transfer.postings[1].accounts_dimensions_id = tx.accounts_dimensions_id;
    expect(check("", [transfer])).toEqual({ findings: [], gaps: [] });
    const later = { ...row(987, 207, 202, 41, "2032-06-01"), operation_type: "SALARY_PAYMENT" };
    expect(check("Palk", [payment(202), later], clients[1].name).findings).toHaveLength(1);
  });

  it("names the journal when a payment purpose cannot be checked and accepts a known collection channel", () => {
    expect(check("Töötasu", [payment(208)]).gaps?.join(" ")).toContain("971");
    const journal = payment(202);
    const treasury = { ...clients[1], name: "Riigikassa" };
    const result = checkPayments(ledger({ clients: [clients[0], treasury], accounts, journals: [journal],
      transactions: [{ ...tx, clients_id: treasury.id, bank_account_name: null }] }));
    expect(result.findings).toEqual([]);
  });

  it("follows a payroll advance into a matching liability and groups unresolved destinations", () => {
    const advance = payment(209);
    expect(check("Palk", [advance, row(981, 202, 209)])).toEqual({ findings: [], gaps: [] });
    const other = { ...advance, id: 982, operations_id: 82 };
    const transfer = { ...tx, description: "Palk" };
    const result = checkPayments(ledger({ clients, accounts, journals: [advance, other],
      transactions: [transfer, { ...transfer, id: 82 }] }));
    expect(result.gaps).toHaveLength(1);
    expect(result.gaps?.join(" ")).toMatch(/971.*982/);
  });
});
