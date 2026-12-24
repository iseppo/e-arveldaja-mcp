import { describe, expect, it } from "vitest";
import { makeJournal, makePosting } from "../../__fixtures__/accounting.js";
import { account, ledger } from "../../__fixtures__/year-check.js";
import type { Journal } from "../../types/api.js";
import { checkPayroll, payrollAccountIds } from "./payroll.js";

const accounts = [
  account(101, "Pank", "Varad"), account(102, "Palgakulu", "Kulud"),
  account(103, "Võlad töövõtjatele", "Kohustused"), account(104, "Puhkusereserv", "Kohustused"),
  account(105, "Sotsiaalmaksukulu", "Kulud"), account(106, "Sotsiaalmaks", "Kohustused"),
  account(107, "EMTA ettemaksukonto", "Varad"), account(108, "Käibemaksu võlg", "Kohustused"),
  account(109, "Rent", "Kulud"), account(110, "Ettemaksed tarnijatele", "Varad"),
  account(2610, "Dividendivõlad", "Kohustused"), account(111, "Juhatuse liikme tasu", "Kulud"),
];
function row(id: number, date: string, dr: number, cr: number, amount = 317, extra: Partial<Journal> = {}) {
  return makeJournal(date, [makePosting(dr, "D", amount), makePosting(cr, "C", amount)], { id, ...extra });
}
const run = (...journals: Journal[]) => checkPayroll(ledger({ accounts, journals }));
const date = "2032-12-31";
const salary = row(71, date, 102, 103);
const tax = row(72, date, 105, 106, 84);
const leave = row(73, date, 102, 104, 51);
const paid = row(74, "2033-01-05", 103, 101);
const deposit = row(75, "2033-01-09", 107, 101, 84);
const cleared = row(76, "2033-01-10", 106, 107, 84);

describe("year check 13 — payroll and tax balances", () => {
  it("waits through the 10th for wages and TSD taxes and through the 20th for VAT", () => {
    const chart = [...accounts, account(112, "Kinnipeetud tulumaks", "Kohustused")];
    const journals = [salary, tax, leave, row(310, date, 101, 112, 33), row(311, date, 101, 108, 65)];
    const review = (asOf: string) => checkPayroll(ledger({ accounts: chart, journals, asOf })).findings;
    expect(review("2033-01-04")).toEqual([]);
    expect(review("2033-01-10")).toEqual([]);
    for (const day of ["2033-01-11", "2033-01-20"]) {
      expect(review(day)).toMatchObject([
        { code: "payroll_review", amounts: { salary_payable: 317 } },
        { code: "tax_balance_review", amounts: { tax_payable: 117 } },
      ]);
    }
    expect(review("2033-01-21")[1].amounts?.tax_payable).toBe(182);
  });
  it("keeps older residuals and does not infer a deadline for other taxes or deposits", () => {
    const chart = [...accounts, account(113, "Maamaks", "Kohustused")];
    const journals = [salary, tax, leave, row(312, date, 101, 108, 65),
      row(313, "2032-11-30", 101, 108, 46), row(314, "2032-12-15", 108, 101, 17),
      row(315, date, 101, 113, 12), row(316, date, 107, 101, 32)];
    expect(checkPayroll(ledger({ accounts: chart, journals, asOf: "2033-01-04" })).findings).toMatchObject([
      { code: "tax_balance_review", amounts: { tax_payable: 41, prepayment: 32 } },
    ]);
  });
  it("counts a payment against older VAT on either side of year-end during the grace period", () => {
    const old = row(317, "2032-11-30", 101, 108, 46);
    const recent = row(318, date, 101, 108, 65);
    const review = (day: string, amount: number) => checkPayroll(ledger({ accounts, asOf: "2033-01-04",
      journals: [old, recent, row(319, day, 108, 101, amount)] })).findings;
    for (const day of [date, "2033-01-02"]) {
      expect(review(day, 46)).toEqual([]);
      expect(review(day, 17)).toMatchObject([{ amounts: { tax_payable: 29 } }]);
    }
  });
  it("does not let a zero-net VAT journal hide an older balance", () => {
    const journals = [row(320, "2032-11-30", 101, 108, 46), row(321, date, 108, 108, 65)];
    expect(checkPayroll(ledger({ accounts, journals, asOf: "2033-01-04" })).findings)
      .toMatchObject([{ code: "tax_balance_review", amounts: { tax_payable: 46 } }]);
  });
  it.each([
    ["VAT", 108, 6, 240, "tax_balance_review", "tax_payable"],
    ["social tax", 106, 3, 84, "tax_balance_review", "tax_payable"],
    ["net salary", 103, 3, 317, "payroll_review", "salary_payable"],
  ] as const)("retains one missing %s settlement after later months are paid", (_, accountId, missed, amount, code, field) => {
    const journals: Journal[] = accountId === 108 ? [] : [leave];
    const period = (i: number) => `${2032 + Math.floor(i / 12)}-${String(i % 12 + 1).padStart(2, "0")}`;
    for (let i = 0; i < 14; i++) {
      const charge = period(i) + "-28";
      const payment = period(i + 1) + "-09";
      const id = 200 + 4 * i;
      if (accountId === 108) {
        journals.push(row(id, charge, 101, 108, amount), row(id + 1, payment, 108, 101, amount));
      } else {
        journals.push(row(id, charge, 102, 103), row(id + 1, payment, 103, 101),
          row(id + 2, charge, 105, 106, 84), row(id + 3, payment, 106, 101, 84));
      }
    }
    const missing = (missed - 1) * 4 + 200 + (accountId === 106 ? 3 : 1);
    const unpaid = journals.filter(j => j.id !== missing);
    for (const asOf of ["2033-01-25", "2033-03-31"]) {
      expect(checkPayroll(ledger({ accounts, journals, asOf })).findings).toEqual([]);
      expect(checkPayroll(ledger({ accounts, journals: unpaid, asOf })).findings)
        .toMatchObject([{ code, amounts: { [field]: amount } }]);
    }
  });
  it("uses the lowest subsequent balance even if a fresh liability is open by the review date", () => {
    const old = row(301, date, 101, 108, 543);
    const newTax = row(302, "2033-01-26", 101, 108, 389);
    const settled = row(303, "2033-02-13", 108, 101, 832);
    const latest = row(304, "2033-02-27", 101, 108, 169);
    expect(run(latest, old, settled, newTax).findings[0]?.amounts?.tax_payable).toBe(100);
    expect(run(old, newTax, settled, latest, row(305, "2033-02-19", 108, 101, 100)).findings).toEqual([]);
  });
  it("recognises a board fee on the ordinary wage account without hiding employee pay", () => {
    const wages = account(6010, "Palgakulu", "Kulud");
    const fee = row(306, date, 6010, 103, 317, { title: "Juhatuse liikme tasu" });
    const review = (...journals: Journal[]) => checkPayroll(ledger({ accounts: [...accounts, wages], journals }));
    expect(review(fee, paid, tax, cleared).findings).toEqual([]);
    const uncovered = review(fee, paid).findings[0];
    expect(uncovered.message).toMatch(/maks/i);
    expect(uncovered.question).not.toMatch(/puhkus/i);
    expect(review(fee, paid, tax, cleared, salary, { ...paid, id: 307 }).findings[0].message).toMatch(/puhkus/i);
  });
  it("keeps an unknown posting side and an unfinished payroll year visible as evidence gaps", () => {
    const unknown = row(96, date, 101, 108);
    delete unknown.postings[1].type;
    expect(run(unknown)).toMatchObject({ findings: [], gaps: [expect.stringContaining("96")] });
    const asOf = "2032-03-19";
    const partial = checkPayroll(ledger({ accounts, asOf,
      journals: [salary, tax].map(j => ({ ...j, effective_date: asOf })) }));
    expect(partial).toMatchObject({ findings: [], gaps: [expect.stringMatching(/puhkus/i)] });
    const taxesOnly = checkPayroll(ledger({ accounts, asOf, journals: [row(97, asOf, 101, 108)] }));
    expect(taxesOnly.gaps).toBeUndefined();
  });
  it("uses roles on custom charts and ignores dormant accounts and supplier prepayments", () => {
    expect(payrollAccountIds(ledger({ accounts }))).toEqual(new Set([102, 103, 104, 105, 106, 107, 108, 111]));
    expect(run(row(70, date, 110, 101), { ...salary, registered: false }, { ...tax, is_deleted: true }).notApplicable).toBeTruthy();
  });
  it("accepts January settlement, an open holiday provision and RIK tax allocation", () => {
    const result = run(cleared, deposit, salary, tax, leave, paid);
    expect(result.findings).toEqual([]);
    expect(result.notApplicable).toBeUndefined();
    expect(run(salary, tax, leave, paid, deposit).findings.map(f => f.code)).toEqual(["tax_balance_review"]);
  });
  it("reviews old taxes without employment, net of refunds, offsets and partial subsequent clearance", () => {
    const opening = row(77, "2032-01-01", 101, 108, 476, { operation_type: "INITIAL" });
    const prepaid = row(78, "2032-07-14", 107, 101, 326);
    const offset = row(79, "2033-02-11", 108, 107, 279);
    const result = run(opening, prepaid, offset);
    expect(result.findings).toMatchObject([{ code: "tax_balance_review", level: "question",
      amounts: { tax_payable: 197, prepayment: 47 } }]);
    expect(run(opening, prepaid, offset, row(80, "2033-02-12", 101, 107, 47),
      row(81, "2033-02-13", 108, 101, 197)).findings).toEqual([]);
  });
  it("separates the open month from older balances and rejects future, draft and reversed settlements", () => {
    const old = row(82, "2032-07-02", 101, 108, 143);
    const current = row(83, "2032-12-08", 101, 108, 476);
    const payment = row(84, "2033-01-01", 108, 101, 143);
    const asOf = (...journals: Journal[]) => checkPayroll(ledger({ accounts, journals, asOf: "2032-12-17" }));
    expect(asOf(current).findings).toEqual([]);
    expect(asOf(old, current, payment).findings[0].amounts?.tax_payable).toBe(143);
    expect(asOf(old, current, { ...payment, effective_date: "2032-12-16" }).findings).toEqual([]);
    expect(run(old, { ...payment, registered: false }).findings).toHaveLength(1);
    expect(run(old, payment, row(85, "2033-01-07", 101, 108, 143, { parent_id: payment.id })).findings).toHaveLength(1);
  });
  it("asks once about missing counterparts, unpaid salary and holiday accrual evidence", () => {
    const result = run(salary, row(86, "2032-06-30", 102, 101));
    expect(result.findings).toMatchObject([{ code: "payroll_review", level: "question", amounts: { salary_payable: 317 } }]);
    expect(result.findings[0].message).toMatch(/puhkus/i);
    expect(result.findings[0].message).toMatch(/maks/i);
    expect(result.findings[0].message).not.toMatch(/33%|alammäär/);
  });
  it("checks employee liability and payroll taxes even when wage expense is missing", () => {
    expect(run(row(87, date, 109, 103), tax, paid, cleared).findings).toMatchObject([{ code: "payroll_review" }]);
    expect(run(row(88, "2032-08-03", 103, 101)).findings).toMatchObject([{ code: "payroll_review" }]);
    expect(run(row(89, "2032-08-03", 106, 101)).findings).toMatchObject([{ code: "payroll_review" }]);
    expect(run(row(93, "2032-08-03", 105, 101)).findings).toMatchObject([{ code: "payroll_review" }]);
    expect(run(salary, tax, leave, paid, cleared,
      row(94, "2032-08-03", 102, 103), row(95, "2032-08-08", 103, 101)).findings[0].message).toMatch(/maks/i);
  });
  it("does not mistake opening settlements, board fees, corrections or reclassified wages for missing salary", () => {
    expect(run({ ...salary, operation_type: "INITIAL", effective_date: "2032-01-01" },
      { ...paid, effective_date: "2032-01-02" }).findings).toEqual([]);
    expect(run(row(90, date, 111, 103), paid, tax, cleared).findings).toEqual([]);
    expect(run(salary, row(91, date, 109, 102), paid).findings).toEqual([]);
    expect(run(salary, row(92, "2033-01-02", 103, 102, 317, { parent_id: salary.id })).findings).toEqual([]);
  });
  it("asks about a missing last month after a regular payroll cycle, not an ordinary final accrual", () => {
    const months = ["09", "10", "11"].flatMap((month, i) => [
      row(110 + i, `2032-${month}-27`, 102, 103), row(120 + i, `2032-${month}-28`, 103, 101),
      row(130 + i, `2032-${month}-27`, 105, 106, 84), row(140 + i, `2032-${month}-28`, 106, 101, 84),
    ]);
    expect(run(...months, leave).findings[0].message).toMatch(/viimase kuu/i);
    expect(run(...months, leave, salary, tax, paid, cleared).findings).toEqual([]);
  });
});
