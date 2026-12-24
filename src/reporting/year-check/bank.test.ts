import { describe, expect, it } from "vitest";
import { makeJournal, makePosting, makeTransaction } from "../../__fixtures__/accounting.js";
import { account, ledger } from "../../__fixtures__/year-check.js";
import type { StatementBalanceRecord } from "../../statement-balance-store.js";
import { checkBank, statementAgrees } from "./bank.js";
import { projectYearCheck } from "./grouping.js";
import { runYearCheck } from "./report.js";

const end = "2032-12-31";
const start = "2031-02-14";
const bank = 78504, dim = 75024;
const statement: StatementBalanceRecord = { dimensionId: dim, date: end, currency: "EUR", closingBalance: 39.62,
  recordedAt: "2033-01-03T11:00:00Z", source: "camt" };
function row(id: number, date: string, value: number, dimension: number | null = dim) {
  return makeJournal(date, [
    makePosting(bank, value < 0 ? "C" : "D", Math.abs(value), undefined, { accounts_dimensions_id: dimension }),
    makePosting(78505, value < 0 ? "D" : "C", Math.abs(value)),
  ], { id, operation_type: date === start ? "INITIAL" : "ENTRY" });
}
function sample() {
  return ledger({ accounts: [account(bank, "Arvelduskonto", "Varad"), account(78505, "Saadud laenud", "Kohustused")],
    dimensions: [{ id: dim, accounts_id: bank, title_est: "Väljamõeldud" }],
    journals: [row(3451, start, 31.32), row(3452, end, 8.3), row(3453, "2033-01-01", -2.31)],
    statements: [statement] });
}
const tx = makeTransaction({ id: 75510, date: end, amount: 8.3, type: "D", accounts_id: bank,
  accounts_dimensions_id: dim, clients_id: 85220 });

describe("year check – bank and cash", () => {
  it("marks unavailable bank mappings even when the visible EUR balance agrees", () => {
    const result = runYearCheck({ ...sample(), bankAccounts: null });
    expect(result.checks.find(c => c.id === 1)).toMatchObject({ status: "could_not_check" });
  });
  it("keeps a long balance list under one question with bounded evidence rows", () => {
    const data = sample();
    data.statements = [];
    data.journals = Array.from({ length: 83 }, (_, n) => row(3800 + n, end, 10, dim + n));
    const result = runYearCheck(data);
    const page = projectYearCheck({ ...result, findings: result.findings.filter(f => f.check_id === 1) }, "compact", 0);
    expect(page.questions).toHaveLength(1);
    expect(page.questions[0].count).toBe(83);
    expect(page.questions[0].balances!.length).toBeLessThanOrEqual(25);
    expect(page.findings.flatMap(r => r.balances ?? [])).toHaveLength(83);
  });
  it("does not clear a transaction merely because its id appears on an unrelated bank leg", () => {
    const data = sample();
    data.transactions = [{ ...tx, status: "CONFIRMED" }];
    data.journals.push({ ...row(3491, end, 8.3, dim + 1), operation_type: "TRANSACTION", operations_id: tx.id });
    expect(checkBank(data).gaps?.join()).toMatch(/75510.*3491/);
  });
  it("recognises the supported investment broker by dimension and still requests its closing statement", () => {
    const data = sample();
    data.dimensions![0].title_est = "Lightyear EUR";
    data.journals.push(row(3483, end, -70));
    expect(checkBank(data).findings.map(f => f.code)).toEqual(["bank_balance"]);
  });
  it("does not use a stored C alone to clear an unposted row against a manual credit", () => {
    const data = sample();
    data.journals.push({ ...row(3484, end, -8.3), clients_id: tx.clients_id });
    data.transactions = [{ ...tx, type: "C" }];
    const result = checkBank(data);
    expect(result.gaps?.join()).toContain(String(tx.id));
    expect(result.findings.some(f => f.code === "unposted_bank_rows")).toBe(false);
  });
  it("keeps all negative days under the same confirmation as the corresponding balances", () => {
    const data = sample();
    data.statements = [];
    data.journals.push(row(3487, end, -60), row(3488, end, -17, dim + 1));
    const result = runYearCheck(data);
    const page = projectYearCheck({ ...result, findings: result.findings.filter(f => f.check_id === 1) }, "compact", 0);
    expect(page.questions).toHaveLength(1);
    expect(page.questions[0].balances).toHaveLength(2);
    expect(page.questions[0].question).toContain("arvelduskrediit");
    expect(page.findings.filter(f => f.code === "negative_cash")).toHaveLength(2);
  });
  it("does not misread a missing opening dimension as a statement match", () => {
    const data = sample();
    data.dimensions![0].id = dim + 1;
    data.dimensions![0].accounts_id = bank;
    data.journals = [row(3451, start, 31.32, null)];
    expect(checkBank(data).gaps?.join()).toContain("3451");
    expect(checkBank(data).findings[0].balances).toMatchObject([{ balance: 31.32 }]);
  });
  it("does not drop a nonzero statement balance on a dormant dimension", () => {
    const data = sample();
    data.journals = [];
    expect(checkBank(data).findings[0]?.balances).toMatchObject([{ balance: 0, statement: 39.62 }]);
  });
  it("uses the bank mapping and its credit limit even when the asset role has been renamed", () => {
    const data = sample();
    data.accounts[0] = account(bank, "Kohandatud raha", "Varad");
    data.journals.push(row(3481, end, -55));
    data.bankAccounts = [{ accounts_dimensions_id: dim, account_name_est: "Väljamõeldud", account_no: "", credit_limit: 20 }];
    expect(checkBank(data).findings.map(f => f.code)).toEqual(["bank_balance"]);
  });
  it("uses only the exact closing date, dimension and EUR value, including opening but excluding later movements", () => {
    const data = sample();
    expect(statementAgrees(data, tx)).toBe(true);
    expect(checkBank(data).findings.filter(f => f.level !== "info")).toEqual([]);
    data.statements = [{ ...statement, closingBalance: 39.61 }];
    expect(statementAgrees(data, tx)).toBe(false);
    expect(checkBank(data).findings).toMatchObject([{ level: "question", code: "bank_balance",
      balances: [{ account_id: bank, dimension_id: dim, balance: 39.62, statement: 39.61, difference: 0.01 }] }]);
    for (const bad of [{ date: start }, { dimensionId: dim + 1 }, { currency: "USD" }]) {
      data.statements = [{ ...statement, ...bad }];
      expect(statementAgrees(data, tx)).toBe(false);
      expect(checkBank(data).findings[0].balances![0].statement).toBeUndefined();
    }
  });
  it("asks once with every unmatched balance, including idle accounts with an opening", () => {
    const data = sample();
    data.statements = [];
    data.journals.push(row(3454, start, 61, dim + 1));
    expect(checkBank(data).findings).toMatchObject([{ code: "bank_balance", level: "question",
      balances: [{ balance: 39.62 }, { balance: 61 }] }]);
    expect(checkBank(ledger()).notApplicable).toBeTruthy();
    expect(checkBank({ ...data, transactions: null }).gaps?.length).toBeGreaterThan(0);
  });
  it("does not certify conflicting statements, an unassigned opening or a preliminary year-end", () => {
    const data = sample();
    data.statements!.push({ ...statement, closingBalance: 30 });
    expect(checkBank(data).gaps?.length).toBeGreaterThan(0);
    expect(statementAgrees(data, tx)).toBe(false);
    data.statements!.pop();
    expect(statementAgrees({ ...data, end: "2032-12-30" }, tx)).toBe(false);
    data.journals[0] = row(3451, start, 31.32, null);
    expect(checkBank(data).gaps?.join()).toContain("3451");
    expect(checkBank(data).findings[0].balances).toMatchObject([{ balance: 39.62 }]);
    expect(statementAgrees(data, tx)).toBe(false);
  });
  it("uses daily closing minima by role, separating physical cash from credit lines and brokers", () => {
    const data = sample();
    data.journals.push(row(3455, "2032-03-16", -42), row(3456, "2032-03-17", 42));
    for (const name of ["Kassa", "Pangakonto"]) {
      data.accounts[0].name_est = name;
      expect(checkBank(data).findings.find(f => f.code === "negative_cash")).toMatchObject({
        level: "question", date: "2032-03-16", amounts: { amount: 10.68 } });
    }
    for (const name of ["Maaklerikonto", "Arvelduskrediit"]) {
      data.dimensions![0].title_est = name;
      expect(checkBank(data).findings.some(f => f.code === "negative_cash")).toBe(false);
    }
    data.dimensions![0].title_est = "Pank";
    data.journals.at(-1)!.effective_date = "2032-03-16";
    expect(checkBank(data).findings.some(f => f.code === "negative_cash")).toBe(false);
  });
  it("counts unposted rows once, excluding deleted, void, linked, manual split and transfer counterpart postings", () => {
    const data = sample();
    const manual = data.journals[1];
    manual.clients_id = tx.clients_id;
    manual.postings[0].amount = 2;
    manual.postings.push({ ...manual.postings[0], amount: 6.3 });
    data.journals.push({ ...row(3455, end, 11), operation_type: "TRANSACTION", operations_id: 75513 },
      { ...row(3456, end, 13), operation_type: "TRANSACTION", operations_id: 75515,
        postings: [makePosting(bank, "D", 13, undefined, { accounts_dimensions_id: dim }),
          makePosting(bank, "C", 13, undefined, { accounts_dimensions_id: dim+1 })] });
    data.transactions = [tx, { ...tx, id: 75511, is_deleted: true }, { ...tx, id: 75512, status: "VOID" },
      { ...tx, id: 75513, amount: 11 }, { ...tx, id: 75514, amount: 13 },
      { ...tx, id: 75515, amount: 13, accounts_dimensions_id: dim+1, type: "C" },
      { ...tx, id: 75516, amount: 7.19, date: "2032-03-11" }, { ...tx, id: 75517, amount: 29, status: "CONFIRMED" }];
    expect(checkBank(data).findings.find(f => f.code === "unposted_bank_rows")).toMatchObject({
      count: 2, date: "2032-03-11", amounts: { total_absolute: 36.19, largest: 29 }, transaction_ids: [75517, 75516] });
  });
  it("does not reuse a single posting or substitute foreign nominal amounts", () => {
    const data = sample();
    data.journals[1].clients_id = tx.clients_id;
    data.transactions = [tx, { ...tx, id: 75511 }, { ...tx, id: 75512, cl_currencies_id: "JPY" }];
    const result = checkBank(data);
    expect(result.gaps?.join()).toContain("75512");
    expect(result.findings.find(f => f.code === "unposted_bank_rows")?.amounts?.total_absolute).toBe(8.3);
  });
});
