import { describe, expect, it } from "vitest";
import { makeJournal, makePosting, makeTransaction } from "../../__fixtures__/accounting.js";
import { account, ledger, yearScenario } from "../../__fixtures__/year-check.js";
import type { Journal, PurchaseInvoice, Transaction } from "../../types/api.js";
import { checkDuplicates } from "./duplicates.js";
import type { YearLedger } from "./types.js";

const day = "2032-12-27";
const number = "QZ-83109";
const amount = 83.71;
const supplier = 89222;
const bank = 89101;
const dimension = 89201;
const expense = 89102;
const payable = 89103;

function books() {
  return ledger({ accounts: [
    account(bank, "Pank", "Varad"), account(expense, "Töövahendid", "Kulud"),
    account(payable, "Võlad tarnijatele", "Kohustused"),
  ] });
}

function invoice(d: YearLedger, id: number, patch: Partial<PurchaseInvoice> = {}) {
  const inv: PurchaseInvoice = {
    id, create_date: day, journal_date: day, clients_id: supplier, client_name: "Näidis <tekst>",
    status: "CONFIRMED", cl_currencies_id: "EUR", gross_price: amount, number,
    liability_accounts_id: payable, term_days: 9, ...patch,
  };
  d.purchases!.push(inv);
  const sum = inv.gross_price!;
  d.journals.push(makeJournal(inv.journal_date, [
    makePosting(expense, sum < 0 ? "C" : "D", Math.abs(sum)),
    makePosting(payable, sum < 0 ? "D" : "C", Math.abs(sum)),
  ], { id: id + 300, clients_id: inv.clients_id, operation_type: "PURCHASE_INVOICE", operations_id: id }));
}

function pay(d: YearLedger, id: number, patch: Partial<Transaction> = {}, other = payable) {
  const row = makeTransaction({
    id, date: day, amount, status: "CONFIRMED", accounts_id: bank, accounts_dimensions_id: dimension,
    description: "Arve " + number, bank_account_name: "Näidis <tekst>", clients_id: supplier, ...patch,
  });
  d.transactions!.push(row);
  const incoming = row.type === "D";
  d.journals.push(makeJournal(row.date, [
    makePosting(bank, incoming ? "D" : "C", row.amount, undefined, { accounts_dimensions_id: dimension }),
    makePosting(other, incoming ? "C" : "D", row.amount),
  ], { id: id + 400, operation_type: "TRANSACTION", operations_id: id, clients_id: row.clients_id }));
}

function manual(id: number, patch: Partial<Journal> = {}) {
  return makeJournal(day, [
    makePosting(expense, "D", amount),
    makePosting(bank, "C", amount, undefined, { accounts_dimensions_id: dimension }),
  ], { id, operation_type: "ENTRY", clients_id: supplier, document_number: "74", title: "Arve 74", ...patch });
}

describe("year check 2 – manual and bank postings", () => {
  it("compares a manual expense even at zero business days, never the registration itself", () => {
    const d = books();
    const title = "Kontoritarbed";
    pay(d, 88201, { description: title }, expense);
    d.journals[0].title = title;
    expect(checkDuplicates(d)).toMatchObject({ findings: [], gaps: [] });
    const entry = manual(88911, { title, document_number: null });
    d.journals.push(entry);
    expect(checkDuplicates(d).findings).toMatchObject([{
      code: "duplicate_bank_row", level: "question", journal_ids: [88601, 88911], transaction_ids: [88201],
    }]);
    d.statements = [{ dimensionId: dimension, date: d.end, closingBalance: -2 * amount,
      currency: "EUR", source: "camt", recordedAt: "2033-01-03T08:30:00Z" }];
    expect(checkDuplicates(d).findings).toEqual([]);
    d.statements = [];
    d.journals.push(manual(88912, { parent_id: entry.id, effective_date: "2033-01-04",
      postings: entry.postings.map(p => ({ ...p, type: p.type === "D" ? "C" : "D" })) }));
    expect(checkDuplicates(d).findings).toEqual([]);
  });

  it("includes a weekend with zero business days but leaves generic ticket and card texts alone", () => {
    const d = books();
    pay(d, 88201, { date: "2032-12-26", description: "Kontoritarbed" }, expense);
    const entry = manual(88911, { effective_date: "2032-12-24", title: "Kontoritarbed", document_number: null });
    d.journals.push(entry);
    expect(checkDuplicates(d).findings).toHaveLength(1);
    for (const text of ["Pilet", "Kaardimakse", "Card purchase", "Kaarditehing", "Makse kaardiga", "Card transaction"]) {
      entry.title = d.transactions![0].description = text;
      expect(checkDuplicates(d).findings, text).toEqual([]);
    }
  });

  it.each([day, "2032-12-28"])("requires matching specific text without a manual client on %s", effective_date => {
    const d = books();
    pay(d, 88201, { description: "Kontoritarbed" }, expense);
    const entry = manual(88911, { effective_date, clients_id: null, document_number: null, title: " kontoritarbed " });
    d.journals.push(entry);
    expect(checkDuplicates(d)).toMatchObject({ findings: [{
      code: "duplicate_bank_row", level: "question", journal_ids: [88601, 88911],
    }], gaps: [] });
    entry.effective_date = "2032-12-29";
    expect(checkDuplicates(d)).toMatchObject({ findings: [], gaps: [] });
  });

  it.each([["Kaubavedu", "Kontoritarbed"], ["Makse", "Makse"], ["Kaardimakse", "Kaardimakse"],
    ["Kaarditehing", "Kaarditehing"], ["", ""]])(
    "reports a gap for a clientless entry with uncertain text '%s' / '%s'", (title, description) => {
      const d = books();
      pay(d, 88201, { description }, expense);
      d.journals.push(manual(88911, { clients_id: null, document_number: null, title }));
      expect(checkDuplicates(d)).toMatchObject({ findings: [], gaps: [expect.stringMatching(/88911.*partner/i)] });
      d.statements = [{ dimensionId: dimension, date: d.end, closingBalance: -2 * amount,
        currency: "EUR", source: "camt", recordedAt: "2033-01-03T08:30:00Z" }];
      expect(checkDuplicates(d)).toMatchObject({ findings: [], gaps: [] });
    });

  it("recognises short labelled invoice numbers and distinguishes other numbers, payees and dates", () => {
    const d = books();
    pay(d, 88201, { description: "Arve 74", bank_ref_number: "RX418" }, expense);
    d.journals.push(manual(88911, { operation_type: undefined }));
    expect(checkDuplicates(d).findings).toMatchObject([{
      code: "duplicate_bank_row", level: "question", count: 2, amounts: { amount },
      journal_ids: expect.arrayContaining([88601, 88911]), transaction_ids: [88201],
      cause_ids: expect.arrayContaining(["transaction:88201", "journal:88911"]),
    }]);
    d.transactions![0].description = "Arve 741";
    expect(checkDuplicates(d).findings).toEqual([]);
    d.transactions![0].description = "Arve 74";
    d.journals[1].clients_id = 89223;
    expect(checkDuplicates(d).findings).toEqual([]);
    d.journals[1] = manual(88911, { effective_date: "2032-12-28" });
    expect(checkDuplicates(d).findings).toHaveLength(1);
    d.journals[1].effective_date = "2032-12-30";
    expect(checkDuplicates(d).findings).toEqual([]);
    d.journals[1] = manual(88911, { title: "Pilet", document_number: null });
    d.transactions![0].description = "Pilet";
    expect(checkDuplicates(d).findings).toEqual([]);
  });

  it("checks manual postings up to two business days from the bank date with the same client and no invoice reference", () => {
    const d = books();
    pay(d, 88201, { description: "Töövahendid", bank_ref_number: "RX418" }, expense);
    const entry = manual(88911, { title: "Töövahendid", document_number: null });
    d.journals.push(entry);
    // Bank date is a Monday. Sunday → Monday, Thursday → Monday and Monday → Wednesday.
    for (const date of ["2032-12-26", "2032-12-23", "2032-12-29"]) {
      entry.effective_date = date;
      expect(checkDuplicates(d).findings).toMatchObject([{
        code: "duplicate_bank_row", level: "question", journal_ids: [88601, 88911], transaction_ids: [88201],
      }]);
    }
    entry.effective_date = "2032-12-22";
    expect(checkDuplicates(d).findings).toEqual([]);
    entry.effective_date = "2032-12-23";
    entry.clients_id = supplier + 1;
    expect(checkDuplicates(d).findings).toEqual([]);
    entry.clients_id = supplier;
    d.statements = [{ dimensionId: dimension, date: d.end, closingBalance: -2 * amount,
      currency: "EUR", source: "camt", recordedAt: "2033-01-03T08:30:00Z" }];
    expect(checkDuplicates(d).findings).toEqual([]);
  });

  it("requires a reference for a weekend gap with zero business days", () => {
    const d = books();
    pay(d, 88201, { date: "2032-12-26", description: "Pilet" }, expense);
    d.journals.push(manual(88911, { effective_date: "2032-12-24", title: "Pilet", document_number: null }));
    expect(checkDuplicates(d).findings).toEqual([]);
  });

  it("reports a gap when the manual or registered bank leg has no dimension", () => {
    const d = books();
    pay(d, 88201, { description: "Töövahendid" }, expense);
    const entry = manual(88911, { title: "Töövahendid", clients_id: null, document_number: null });
    d.journals.push(entry);
    delete entry.postings[1].accounts_dimensions_id;
    expect(checkDuplicates(d).findings).toEqual([]);
    expect(checkDuplicates(d).gaps?.join()).toMatch(/88911.*alamkonto/);
    entry.postings[1].accounts_dimensions_id = dimension;
    delete d.journals[0].postings[0].accounts_dimensions_id;
    expect(checkDuplicates(d).gaps?.join()).toMatch(/88601.*alamkonto/);
  });

  it("uses the booked leg's only dimension when the payment itself has none", () => {
    const d = books();
    pay(d, 88201, { description: "Töövahendid" }, expense);
    d.journals.push(manual(88911, { title: "Töövahendid", clients_id: null, document_number: null }));
    const expected = checkDuplicates(d);
    expect(expected).toMatchObject({ findings: [{ code: "duplicate_bank_row" }], gaps: [] });
    Reflect.set(d.transactions![0], "accounts_dimensions_id", null);
    expect(checkDuplicates(d)).toEqual(expected);
    const leg = d.journals[0].postings.find(p => p.accounts_id === d.transactions![0].accounts_id)!;
    leg.amount -= 1;
    d.journals[0].postings.push({ ...leg, amount: 1, accounts_dimensions_id: dimension + 1 });
    expect(d.transactions![0].accounts_dimensions_id).toBeNull();
    const ambiguous = checkDuplicates(d);
    expect(ambiguous.findings).toEqual([]);
    expect(ambiguous.gaps?.join()).toMatch(/88601.*mitmel alamkontol/);
  });

  it("recognises a bank reference alone, even on an earlier manual booking and split bank leg", () => {
    const d = books();
    pay(d, 88201, { description: "Makse", bank_ref_number: "RX418" });
    const entry = manual(88911, { clients_id: null, document_number: "RX418", effective_date: "2032-12-24" });
    d.journals.push(entry);
    expect(checkDuplicates(d).findings).toHaveLength(1);
    entry.document_number = "BANK:RX418";
    entry.postings[1].amount = 32;
    entry.postings.push({ ...entry.postings[1], amount: 51.71 });
    expect(checkDuplicates(d).findings).toHaveLength(1);
    entry.document_number = "BANK:RX4180";
    expect(checkDuplicates(d).findings).toEqual([]);
    entry.document_number = "RX418";
    entry.postings[1].accounts_dimensions_id = dimension + 1;
    expect(checkDuplicates(d).findings).toEqual([]);
  });

  it("finds incoming payments by exact bank reference across year-end even outside the proximity window", () => {
    const d = books();
    pay(d, 88201, { type: "D", bank_ref_number: "RX418" });
    const entry = manual(88911, { clients_id: null, document_number: "RX418", effective_date: "2033-01-11" });
    entry.postings[0].type = "C";
    entry.postings[1].type = "D";
    d.journals.push(entry);
    expect(checkDuplicates(d).findings).toMatchObject([{ transaction_ids: [88201] }]);
    d.asOf = d.end;
    expect(checkDuplicates(d).findings).toEqual([]);
  });

  it("also finds repeated manual bank payments, but not repeated daily cash sales", () => {
    const d = books();
    d.journals.push(manual(88911), manual(88912));
    expect(checkDuplicates(d).findings).toMatchObject([{ code: "duplicate_bank_row", count: 2, amounts: { amount } }]);
    d.journals[1].document_number = "75";
    d.journals[1].title = "Arve 75";
    expect(checkDuplicates(d).findings).toEqual([]);
    d.journals = Array.from({ length: 28 }, (_, i) => manual(88920 + i, {
      effective_date: "2032-03-" + String(i + 1).padStart(2, "0"), clients_id: null,
      title: "Kassa päevamüük", document_number: null,
    }));
    expect(checkDuplicates(d).findings).toEqual([]);
  });

  it("requires a live matching bank account, dimension, direction and cent-exact amount", () => {
    const d = books();
    pay(d, 88201, { bank_ref_number: "RX418" });
    const base = manual(88911, { document_number: "RX418" });
    for (const patch of [{ accounts_id: bank + 5 }, { accounts_dimensions_id: dimension + 1 },
      { type: "D" as const }, { amount: 83.72 }, { is_deleted: true }]) {
      d.journals[1] = { ...base, postings: [base.postings[0], { ...base.postings[1], ...patch }] };
      expect(checkDuplicates(d).findings).toEqual([]);
    }
    d.journals[1] = { ...base, registered: false };
    expect(checkDuplicates(d).findings).toEqual([]);
    d.journals[1] = base;
    d.transactions![0].status = "PROJECT";
    expect(checkDuplicates(d).findings).toEqual([]);
  });

  it("excludes paired transfers, matching statements, reversals and refunded transactions", () => {
    const d = books();
    pay(d, 88201, { bank_ref_number: "RX418" }, expense);
    const entry = manual(88911, { document_number: "RX418" });
    d.journals.push(entry);
    d.statements = [{ dimensionId: dimension, date: d.end, closingBalance: -2 * amount,
      currency: "EUR", source: "camt", recordedAt: "2033-01-03T08:30:00Z" }];
    expect(checkDuplicates(d).findings).toEqual([]);
    d.statements[0].dimensionId++;
    expect(checkDuplicates(d).findings).toHaveLength(1);
    entry.postings[0] = makePosting(bank, "D", amount, undefined, { accounts_dimensions_id: dimension + 1 });
    expect(checkDuplicates(d).findings).toEqual([]);
    entry.postings[0] = makePosting(expense, "D", amount);
    d.journals.push(manual(88912, { parent_id: entry.id, effective_date: "2033-01-04",
      postings: entry.postings.map(p => ({ ...p, type: p.type === "D" ? "C" : "D" })) }));
    expect(checkDuplicates(d).findings).toEqual([]);
    d.journals.pop();
    pay(d, 88202, { type: "D", description: "Tagasimakse", date: "2033-01-04" }, expense);
    expect(checkDuplicates(d).findings).toEqual([]);
  });

  it("keeps cheap same-day tickets and daily terminal payouts silent unless a bank reference repeats", () => {
    const d = books();
    const ticket = { description: "Pilet", amount: 2.37, bank_ref_number: null };
    pay(d, 88201, ticket, expense);
    pay(d, 88202, ticket, expense);
    for (let i = 1; i <= 4; i++) pay(d, 88210 + i, { date: "2032-06-0" + i, type: "D", description: "Kaardimaksed" });
    expect(checkDuplicates(d).findings).toEqual([]);
    d.transactions![0].bank_ref_number = d.transactions![1].bank_ref_number = "R-8317";
    expect(checkDuplicates(d).findings).toMatchObject([{ transaction_ids: [88201, 88202] }]);
  });

  it("keeps duplicate repayment narratives without a structured reference unless statement balances agree", () => {
    const d = books();
    const payment = { description: "Osaniku laenu tagasimakse", bank_ref_number: null };
    pay(d, 88201, payment);
    pay(d, 88202, payment);
    expect(checkDuplicates(d).findings).toMatchObject([{ transaction_ids: [88201, 88202] }]);
    d.statements = [{ dimensionId: dimension, date: d.end, closingBalance: -2 * amount,
      currency: "EUR", source: "camt", recordedAt: "2033-01-03T08:30:00Z" }];
    expect(checkDuplicates(d).findings).toEqual([]);
    d.transactions![0].bank_ref_number = d.transactions![1].bank_ref_number = "R-8317";
    expect(checkDuplicates(d).findings).toEqual([]);
  });
});

describe("year check 2", () => {
  it("uses the purchase guard across the boundary and counts one full credit only once", () => {
    const d = books();
    invoice(d, 88111);
    invoice(d, 88112, { number: "qz 83109", journal_date: "2033-01-03" });
    expect(checkDuplicates(d).findings).toMatchObject([{
      code: "duplicate_invoice", level: "question", purchase_ids: [88111, 88112],
      amounts: { amount }, party: "Näidis <tekst>",
    }]);
    invoice(d, 88113, { number: "CRED-59888", gross_price: -amount, notes: "Parandus " + number, journal_date: "2033-01-08" });
    expect(checkDuplicates(d).findings).toEqual([]);
    invoice(d, 88114);
    expect(checkDuplicates(d).findings).toHaveLength(1);
    d.asOf = day;
    expect(checkDuplicates(d).findings[0]?.purchase_ids).toEqual([88111, 88114]);
  });

  it("distinguishes supplier, currency, amount, voids, tickets and top-ups with their own numbers", () => {
    const d = books();
    invoice(d, 88111);
    invoice(d, 88112, { clients_id: 89223 });
    invoice(d, 88113, { cl_currencies_id: "GBP", base_gross_price: amount });
    invoice(d, 88114, { gross_price: 89.62 });
    invoice(d, 88115, { status: "VOID" });
    invoice(d, 88116, { number: "QZ-83110", notes: "Pilet" });
    invoice(d, 88117, { number: "QZ-83111", notes: "Kaardi laadimine" });
    expect(checkDuplicates(d).findings).toEqual([]);
  });

  it("counts a repeated sale stored as CREDIT_INVOICE as the ordinary sale e-arveldaja booked", () => {
    const d = yearScenario("planted");
    const inv = d.sales![0];
    d.sales!.push({ ...inv, id: 88121, sale_invoice_type: "CREDIT_INVOICE" });
    d.journals.push({ ...d.journals[1], id: 88421, operations_id: 88121 });
    expect(checkDuplicates(d).findings).toMatchObject([{ code: "duplicate_invoice", sale_ids: [inv.id, 88121] }]);
  });

  it("uses the complete sales number and its linked credit, ignoring reversed journals", () => {
    const d = yearScenario("planted");
    const inv = d.sales![0];
    const source = d.journals[1];
    d.sales!.push({ ...inv, id: 88121 }, { ...inv, id: 88122, number_prefix: "W" });
    d.journals.push({ ...source, id: 88421, operations_id: 88121 }, { ...source, id: 88422, operations_id: 88122 });
    expect(checkDuplicates(d).findings).toMatchObject([{ code: "duplicate_invoice", sale_ids: [inv.id, 88121] }]);
    d.sales!.push({ ...inv, id: 88123, credit_sale_invoices_id: 88121, sale_invoice_type: "CREDIT-INVOICE",
      gross_price: -inv.gross_price!, number_suffix: "M441K" });
    const reversal = { ...source, id: 88423, operations_id: 88123,
      postings: source.postings.map(p => ({ ...p, type: p.type === "D" ? "C" as const : "D" as const })) };
    d.journals.push(reversal);
    expect(checkDuplicates(d).findings).toEqual([]);
    d.sales!.pop();
    d.journals.pop();
    d.journals.push({ ...reversal, operation_type: "ENTRY", operations_id: undefined, parent_id: 88421 });
    expect(checkDuplicates(d).findings).toEqual([]);
  });

  it("compares only posted rows, respecting distinct bank references and split amounts", () => {
    const d = books();
    pay(d, 88201, { bank_ref_number: "BR-8888" });
    pay(d, 88202, { bank_ref_number: "BR-8889" });
    pay(d, 88203, { bank_ref_number: "BR-8889", amount: 11.37 });
    pay(d, 88204, { bank_ref_number: "BR-8889", status: "PROJECT" });
    expect(checkDuplicates(d).findings).toEqual([]);
    pay(d, 88205, { bank_ref_number: "BR-8889" });
    expect(checkDuplicates(d).findings).toMatchObject([{
      code: "duplicate_bank_row", transaction_ids: [88202, 88205], journal_ids: [88602, 88605],
    }]);
    d.journals.pop();
    expect(checkDuplicates(d).findings).toEqual([]);
    expect(checkDuplicates(d).gaps?.join()).toContain("88205");
  });

  it("asks once per identical set unless the matching dimension agrees with the statement", () => {
    const d = books();
    pay(d, 88201);
    pay(d, 88202);
    d.statements = [{ dimensionId: dimension, date: d.end, closingBalance: -amount, currency: "EUR",
      source: "camt", recordedAt: "2033-01-02T11:10:00Z" }];
    expect(checkDuplicates(d).findings).toMatchObject([{ code: "duplicate_bank_row", count: 2 }]);
    d.statements[0].closingBalance = -2 * amount;
    expect(checkDuplicates(d).findings).toEqual([]);
    d.statements[0].dimensionId++;
    expect(checkDuplicates(d).findings).toHaveLength(1);
    pay(d, 88203);
    expect(checkDuplicates(d).findings).toMatchObject([{ count: 3, amounts: { amount: 2 * amount } }]);
  });

  it("combines repeated unreferenced groups for one party, carrying each group's own excess", () => {
    const d = books();
    pay(d, 88201);
    pay(d, 88202);
    pay(d, 88203, { amount: 21.63, date: "2032-12-29" });
    pay(d, 88204, { amount: 21.63, date: "2032-12-29" });
    expect(checkDuplicates(d).findings).toMatchObject([{
      code: "duplicate_bank_row", count: 4, amounts: { amount: 105.34 },
      transaction_ids: [88201, 88202, 88203, 88204], journal_ids: [88601, 88602, 88603, 88604],
    }]);
  });

  it("checks duplicate payments on one numbered invoice even when the bank references differ", () => {
    const d = books();
    invoice(d, 88111);
    pay(d, 88201, { bank_ref_number: "RT-7331" });
    pay(d, 88202, { bank_ref_number: "RT-7332", date: "2033-01-06" }, expense);
    expect(checkDuplicates(d).findings).toMatchObject([{
      code: "duplicate_invoice_payment", purchase_ids: [88111], transaction_ids: [88201, 88202],
    }]);
    pay(d, 88203, { type: "D", description: "Refund", clients_id: 89288, date: "2033-01-08" }, expense);
    expect(checkDuplicates(d).findings).toHaveLength(1);
    pay(d, 88204, { type: "D", description: "Tagasimakse", date: "2033-01-09" }, expense);
    expect(checkDuplicates(d).findings).toEqual([]);
  });

  it("uses the invoice named by the refund and does not clear unrelated payments", () => {
    const d = books();
    invoice(d, 88111);
    pay(d, 88201, { bank_ref_number: "RT-7331" });
    pay(d, 88202, { bank_ref_number: "RT-7332" });
    pay(d, 88203, { type: "D", description: "Refund invoice ZZ-93822", date: "2033-01-08" });
    expect(checkDuplicates(d).findings).toMatchObject([{ code: "duplicate_invoice_payment" }]);
    d.transactions![2].description = "Refund invoice QZ-83109";
    expect(checkDuplicates(d).findings).toEqual([]);
    d.transactions!.reverse();
    expect(checkDuplicates(d).findings).toEqual([]);
  });

  it("counts a remaining partial overpayment and clears two partial refunds", () => {
    const d = books();
    invoice(d, 88111);
    pay(d, 88201, { bank_ref_number: "RT-7331" });
    pay(d, 88202, { bank_ref_number: "RT-7332" });
    pay(d, 88203, { type: "D", amount: 27.42, description: "Refund invoice QZ-83109", date: "2033-01-08" });
    expect(checkDuplicates(d).findings).toMatchObject([{ code: "duplicate_invoice_payment", amounts: { amount: 56.29 } }]);
    pay(d, 88204, { type: "D", amount: 56.29, description: "Refund invoice QZ-83109", date: "2033-01-09" });
    expect(checkDuplicates(d).findings).toEqual([]);
  });

  it("distinguishes one direct expense from a liability settlement and a later reclassification", () => {
    const d = books();
    invoice(d, 88111);
    pay(d, 88201, {}, expense);
    expect(checkDuplicates(d).findings).toMatchObject([{
      code: "duplicate_invoice_posting", journal_ids: [88411, 88601],
      cause_ids: expect.arrayContaining(["purchase:88111", "transaction:88201"]),
    }]);
    d.journals.push(makeJournal("2033-01-09", [makePosting(payable, "D", amount), makePosting(expense, "C", amount)],
      { id: 88990, clients_id: supplier, document_number: number }));
    expect(checkDuplicates(d).findings).toEqual([]);
    d.journals.pop();
    d.journals[1].postings[1].accounts_id = payable;
    expect(checkDuplicates(d).findings).toEqual([]);
  });

  it("requires more than the amount to link a direct income and never uses raw bank text in messages", () => {
    const d = yearScenario("clean");
    const sale = d.sales![0];
    sale.number_suffix = "HT-89335";
    pay(d, 88207, { type: "D", amount: sale.gross_price, description: "<external>" }, 81006);
    expect(checkDuplicates(d).findings).toEqual([]);
    d.transactions!.at(-1)!.clients_id = sale.clients_id;
    d.transactions!.at(-1)!.description = "<external> HT-89335";
    d.journals.at(-1)!.clients_id = sale.clients_id;
    const result = checkDuplicates(d);
    expect(result.findings).toMatchObject([{ code: "duplicate_invoice_posting", sale_ids: [sale.id] }]);
    expect(JSON.stringify(result)).not.toContain("<external>");
  });

  it("does not claim coverage when a list or valuation is unavailable", () => {
    const d = books();
    d.sales = d.purchases = d.transactions = null;
    expect(checkDuplicates(d).gaps).toHaveLength(3);
    const partial = books();
    pay(partial, 88201);
    pay(partial, 88202);
    partial.invalidEur = new Set([88602]);
    expect(checkDuplicates(partial).findings).toEqual([]);
    expect(checkDuplicates(partial).gaps?.join()).toContain("88602");
  });

  it("isolates unvalued counter-legs in corrections and leaves unrelated later rows alone", () => {
    const d = books();
    pay(d, 88201);
    pay(d, 88202);
    d.journals.push(makeJournal("2033-01-09", [makePosting(payable, "C", amount),
      makePosting(89811, "D", amount, undefined, { cl_currencies_id: "USD" })], { id: 88990 }));
    expect(checkDuplicates(d).gaps).toEqual([]);
    d.journals.at(-1)!.effective_date = day;
    expect(checkDuplicates(d).gaps?.join()).toContain("88990");
    expect(checkDuplicates(d).findings).toHaveLength(1);
  });

  it("recognises a unique same-day expense on the same account, but respects other invoice numbers and instalments", () => {
    const d = books();
    invoice(d, 88111);
    pay(d, 88201, { description: "Töövahendid" }, expense);
    expect(checkDuplicates(d).findings).toMatchObject([{ code: "duplicate_invoice_posting" }]);
    d.transactions![0].description = "Arve ZX-88333";
    expect(checkDuplicates(d).findings).toEqual([]);
    d.transactions![0].description = "Töövahendid";
    invoice(d, 88112, { number: "ZX-88333" });
    expect(checkDuplicates(d).findings).toEqual([]);
    const split = books();
    invoice(split, 88111, { gross_price: amount * 2 });
    pay(split, 88201, { bank_ref_number: "RT-7331" });
    pay(split, 88202, { bank_ref_number: "RT-7332" });
    expect(checkDuplicates(split).findings).toEqual([]);
  });
});
