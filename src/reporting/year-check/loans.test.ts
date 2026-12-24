import { describe, expect, it } from "vitest";
import { makeJournal, makePosting } from "../../__fixtures__/accounting.js";
import { account, ledger } from "../../__fixtures__/year-check.js";
import type { Client, Journal } from "../../types/api.js";
import { checkLoans, loanAccountIds } from "./loans.js";
import { runYearCheck } from "./report.js";
import { projectYearCheck } from "./grouping.js";

const accounts = [
  account(101, "Raha", "Varad"), account(102, "Laenunõuded", "Varad"),
  account(103, "Lühiajalised saadud laenud", "Kohustused"), account(104, "Pikaajalised laenud", "Kohustused"),
  account(105, "Intressitulud laenudelt", "Tulud"), account(106, "Intressikulu", "Kulud"),
  account(107, "Arveldused aruandvate isikutega", "Varad"), account(108, "Materjal", "Kulud"),
  account(109, "Intressinõue", "Varad"),
];
const person = (id: number, name: string, extra: Partial<Client> = {}): Client => ({
  id, name, is_client: true, is_supplier: false, is_member: false, cl_code_country: "EST",
  send_invoice_to_email: false, send_invoice_to_accounting_email: false, ...extra,
});
const clients = [person(11, "Näidis Koit", { code: "X11", is_related_party: true }),
  person(12, "Näidis Kaste", { is_physical_entity: true }), person(13, "Näidis Koit", { code: "X11" }),
  person(14, "Näidispood OÜ", { is_juridical_entity: true })];
const dimensions = [
  { id: 21, accounts_id: 107, title_est: clients[0].name }, { id: 22, accounts_id: 102, title_est: clients[0].name },
  { id: 23, accounts_id: 103, title_est: accounts[2].name_est },
  { id: 24, accounts_id: 107, title_est: accounts[6].name_est },
];
const date = "2032-05-21";
function row(id: number, dr: number, cr: number, amount: number, client: number | null, day = date, dimension?: number) {
  return makeJournal(day, [makePosting(dr, "D", amount, undefined, { accounts_dimensions_id: dimension }),
    makePosting(cr, "C", amount)], { id, clients_id: client });
}
const check = (...journals: Journal[]) => checkLoans(ledger({ accounts, clients, journals, dimensions }));

describe("year check 10 — loans and advances", () => {
  it("asks once when a single repayment causes both a reversed loan and a wrong-side balance", () => {
    const result = runYearCheck(ledger({ accounts, clients, journals: [row(777, 101, 102, 143, 12)] }));
    const page = projectYearCheck(result, "compact", 0);
    expect(page.questions).toHaveLength(1);
    expect(page.questions[0].symptoms).toBe(2);
  });
  it("discloses missing related-party evidence and preserves flags from aliases of one client", () => {
    const loan = row(775, 102, 101, 182, 11, date, 22);
    const interest = row(776, 101, 105, 13, 11);
    const earned = { ...dimensions[1], id: 25, accounts_id: 105 };
    interest.postings[1].accounts_dimensions_id = earned.id;
    const data = ledger({ accounts, dimensions: [...dimensions, earned], clients: null, journals: [loan, interest] });
    expect(checkLoans(data).gaps?.join()).toContain("775");
    data.clients = [clients[2], clients[0]];
    expect(checkLoans(data).findings[0]?.message).toContain("seotud");
  });
  it("does not let an unvalued later loan block principal at year end", () => {
    const later = row(774, 102, 101, 173, 12, "2033-01-03");
    later.postings[0].cl_currencies_id = "JPY";
    const result = runYearCheck(ledger({ accounts, clients, dimensions, journals: [row(773, 102, 101, 147, 12), later] }));
    expect(result.checks.find(c => c.id === 10)).toMatchObject({ status: "found", gaps: [] });
  });
  it("uses named dimensions first, recognises aliases and groups all concerns for one holder", () => {
    const advance = row(701, 107, 101, 31, 14, date, 21);
    const result = check(advance, row(702, 102, 101, 215, 14, date, 22), row(703, 101, 102, 19, 13));
    expect(result.findings).toMatchObject([{ code: "loan_review", level: "question", client_id: 11,
      amounts: { lent: 196, advance: 31 }, dimension_ids: [21, 22] }]);
    expect(result.findings[0].message).toMatch(/seotud/i);
    expect(result.findings[0].message).toMatch(/intress/i);
    expect(result.findings[0].message).not.toContain(clients[0].name);
    expect(result.findings[0].party).toBe(clients[0].name);
  });

  it("checks daily direction across maturities and carries the opening once, ignoring same-day order", () => {
    const opening = { ...row(705, 101, 104, 170, 12, "2031-02-01"), operation_type: "INITIAL" };
    const move = row(706, 104, 103, 170, 12);
    const pay = row(707, 103, 101, 192, 12, date, 23);
    const back = row(708, 101, 103, 22, 12);
    expect(check(pay, opening, back, move).findings).toEqual([]);
    const later = { ...back, effective_date: "2032-05-22" };
    const result = check(pay, opening, move, later);
    expect(result.findings).toMatchObject([{ client_id: 12, date, amounts: { peak_reversed: 22, borrowed: 0 },
      cause_ids: ["journal:707"] }]);
    expect(result.findings[0].message).toMatch(/suund/i);
    expect(result.findings[0].journal_ids?.[0]).toBe(707);
    expect(check(pay, opening, move, { ...later, parent_id: pay.id, postings: [
      makePosting(101, "D", 192), makePosting(103, "C", 192),
    ] }, row(709, 103, 101, 170, 12, "2032-05-23")).findings).toEqual([]);
  });

  it("notes a temporary reversal without a question only when every balance ends at zero", () => {
    const borrow = row(740, 101, 103, 45, 11);
    const over = row(741, 103, 101, 70, 11, "2032-05-22");
    const back = row(742, 101, 103, 25, 11, "2032-06-03");
    const settled = check(borrow, over, back).findings;
    expect(settled).toMatchObject([{ code: "loan_direction_settled", level: "info", amounts: { peak_reversed: 25 } }]);
    expect(settled[0].question).toBeUndefined();
    expect(settled[0].message).toMatch(/null.*seotud/u);
    const asked = { code: "loan_review", level: "question", question: expect.any(String) };
    expect(check(borrow, over).findings).toMatchObject([asked]);
    expect(check(borrow, over, { ...back, effective_date: "2033-01-02" }).findings).toMatchObject([asked]);
    expect(check(borrow, over, back, row(743, 107, 101, 9, 11)).findings).toMatchObject([asked]);
    // Opposite balances on two accounts are still open, also within one direction.
    expect(check(borrow, over, row(742, 101, 104, 25, 11, "2032-06-03")).findings).toMatchObject([asked]);
    expect(check(borrow, over, back, row(744, 102, 101, 8, 11)).findings).toMatchObject([asked]);
    // A settlement that was itself reversed does not close an advance.
    expect(check(borrow, over, back, row(743, 107, 101, 9, 11), row(745, 101, 107, 9, 11, "2033-01-03"),
      row(746, 107, 101, 9, 11, "2033-01-04")).findings).toMatchObject([asked]);
    const reopened = [row(743, 107, 101, 9, 12), row(745, 101, 107, 9, 12, "2033-01-03")];
    const undo = row(746, 107, 101, 9, 12, "2033-01-04");
    expect(check(...reopened).findings).toEqual([]);
    expect(check(...reopened, { ...undo, parent_id: 745 }).findings).toMatchObject([{ ...asked, amounts: { advance: 9 } }]);
    // A separate later advance does not reopen the settled one.
    expect(check(...reopened, undo).findings).toEqual([]);
    const result = runYearCheck(ledger({ accounts, clients, dimensions, journals: [borrow, over, back] }));
    for (const detail of ["compact", "full"] as const) {
      const page = projectYearCheck(result, detail, 0);
      expect(page.questions.filter(q => q.code.startsWith("loan"))).toEqual([]);
      expect(page.findings.find(f => f.code === "loan_direction_settled")).toMatchObject({ level: "info",
        amounts: { peak_reversed: 25 }, message: expect.stringContaining("seotud") });
    }
  });

  it("does not apply another person's interest, a draft or an interest receivable balance as principal", () => {
    const loan = row(711, 102, 101, 183, 14);
    const interest = row(712, 109, 105, 13, 14);
    expect(check(loan, interest).findings).toEqual([]);
    const other = { ...interest, id: 713, clients_id: 12 };
    const unclaimed = check(loan, { ...interest, registered: false }, other);
    expect(unclaimed.findings).toEqual([]);
    expect(unclaimed.gaps?.join()).toContain("intress");
    const result = check(loan, { ...interest, registered: false }, other, row(726, 102, 101, 57, 12));
    expect(result.findings).toMatchObject([{ client_id: 14, amounts: { lent: 183 } }]);
    expect(check(loan, interest, row(714, 105, 109, 13, 14)).findings).toHaveLength(1);
    expect(check(row(715, 101, 103, 99, 14), row(716, 106, 101, 9, 14)).findings).toEqual([]);
    expect(loanAccountIds(ledger({ accounts }))).toEqual(new Set([102, 103, 104, 105, 106, 107, 109]));
  });

  it("retains a related-party question with interest and does not infer a statutory breach", () => {
    const result = check(row(717, 102, 101, 91, 11), row(718, 109, 105, 3, 11));
    expect(result.findings).toMatchObject([{ level: "question", client_id: 11 }]);
    expect(result.findings[0].message).not.toMatch(/intress|keelatud|tühine/i);
  });

  it("checks open advances without treating expense reimbursement as a loan, including later settlement", () => {
    const advance = row(719, 107, 101, 113, 12);
    const costs = row(720, 108, 107, 113, 12, "2033-01-03");
    expect(check(advance).findings).toMatchObject([{ amounts: { advance: 113 } }]);
    expect(check(advance, costs).findings).toEqual([]);
    expect(check({ ...costs, effective_date: date }).findings).toEqual([]);
    expect(check(row(721, 107, 101, 113, 12, date, 24),
      { ...costs, clients_id: 14, effective_date: date, postings: [costs.postings[0],
        { ...costs.postings[1], accounts_dimensions_id: 24 }] }).findings).toEqual([]);
  });

  it("discloses missing holders and does not treat an unused chart as activity", () => {
    expect(check(row(722, 102, 101, 90, null)).gaps?.join(" ")).toContain("722");
    expect(check(row(723, 102, 101, 66, 12, "2033-04-04")).notApplicable).toBeTruthy();
    expect(check(row(724, 108, 101, 51, 14)).notApplicable).toBeTruthy();
  });

  it("uses a historical card with the same full name and no conflicting identity", () => {
    const retired = person(17, clients[1].name, { is_deleted: true, is_physical_entity: true });
    const journals = [row(726, 101, 103, 82, 17), row(727, 103, 101, 82, 12, "2032-05-22")];
    expect(checkLoans(ledger({ accounts, clients: [...clients, retired], journals }))).toEqual({ findings: [], gaps: [] });
  });

  it("does not infer a reversed opening when unassigned principal covers old repayments", () => {
    const opening = row(728, 102, 101, 83, null, "2028-07-07");
    const payments = [row(729, 101, 102, 52, 12, "2029-03-07"), row(730, 101, 102, 31, 14, "2029-04-04")];
    const gap = check(opening, ...payments);
    expect(gap.findings).toEqual([]);
    expect(gap.gaps?.join(" ")).toContain("728");
    expect(gap.gapClientIds).toEqual([12, 14]);
    expect(check(...payments).findings).toHaveLength(2);
  });

  const initial = { ...row(801, 101, 104, 8436, null, "2032-01-01"), operation_type: "INITIAL" };
  it.each([2032, 2033])("identifies the payment on another maturity that exhausted shared principal in the %i check", year => {
    const opening = { ...row(883, 101, 104, 500, null, "2032-01-01"), operation_type: "INITIAL" };
    const own = row(884, 101, 103, 1000, 12, "2032-02-02");
    const first = row(885, 104, 101, 600, 12, "2032-03-03");
    const second = row(886, 103, 101, 1000, 12, "2032-04-04");
    const reversed = row(887, 104, 101, 55, 12, "2032-04-06");
    const undo = { ...row(888, 101, 104, 55, 12, "2032-04-07"), parent_id: reversed.id };
    const otherDirection = [row(889, 102, 101, 39, 12, "2032-04-08"), row(890, 101, 102, 39, 12, "2032-04-09")];
    const run = (payment: Journal) => checkLoans(ledger({ year, accounts, clients,
      journals: [opening, own, first, payment, reversed, undo, ...otherDirection] })).findings;
    const result = run(second);
    expect(result).toMatchObject([{ date: second.effective_date, cause_ids: ["journal:886"],
      holders: [{ date: second.effective_date, journal_id: 886, repaid_above_own_loans: 600 }],
      amounts: { opening: 500, peak_reversed: 100 } }]);
    expect(result[0].journal_ids).toEqual([886, 885, 883]);
    const tied = run({ ...second, effective_date: first.effective_date });
    expect(tied[0]?.holders?.[0]).toMatchObject({ date: first.effective_date, journal_id: 885 });
  });

  it("shows each holder's peak above own principal and the shared opening on the grouped question", () => {
    const advance = row(850, 101, 104, 213, 12, "2032-02-01");
    const first = row(851, 104, 101, 7324, 12, "2032-03-19");
    const second = row(852, 104, 101, 1438, 14, "2032-08-03");
    const journals = [initial, second, first, advance];
    const result = runYearCheck(ledger({ accounts, clients, journals }));
    const holders = [
      { party: clients[1].name, client_id: 12, repaid_above_own_loans: 7111, date: first.effective_date, journal_id: 851 },
      { party: clients[3].name, client_id: 14, repaid_above_own_loans: 1438, date: second.effective_date, journal_id: 852 },
    ];
    for (const detail of ["compact", "full"] as const) {
      const page = projectYearCheck(result, detail, 0);
      expect(page.questions.find(q => q.code === "loan_review"))
        .toMatchObject({ holders, amounts: { opening: 8436, peak_reversed: 113 } });
      const finding = page.findings.find(f => f.code === "loan_review");
      expect(finding?.holders).toEqual(holders);
      expect(finding?.journal_ids?.slice(0, 2)).toEqual([851, 852]);
    }
  });
  it("keeps the largest ten repayments ahead of newer journals when evidence is capped", () => {
    const cards = Array.from({ length: 12 }, (_, i) => person(41 + i, "Näidislaen " + i));
    const payments = cards.map((c, i) => row(870 + i, 104, 101, 990 - i, c.id!, `2032-04-${10 + i}`));
    const report = runYearCheck(ledger({ accounts, clients: cards, journals: [initial, ...payments] }));
    const page = projectYearCheck(report, "compact", 0);
    const finding = page.findings.find(f => f.code === "loan_review");
    expect(finding?.holders?.map(h => h.party)).toEqual(cards.slice(0, 10).map(c => c.name));
    expect(finding?.journal_ids).toEqual(payments.slice(0, 10).map(j => j.id));
    expect(finding?.reference_counts?.journal_ids).toBe(13);
    expect(page.questions.find(q => q.code === "loan_review")).toMatchObject({ count: 12, holders: finding?.holders });
  });
  it("keeps the dimension name and date of an earlier payment without attributing it to the journal client", () => {
    const dim = { id: 33, accounts_id: 104, title_est: "Näidislaen X" };
    const payment = row(882, 104, 101, 8512, 14, date, dim.id);
    const data = ledger({ year: 2033, accounts, clients, dimensions: [dim], journals: [initial, payment] });
    expect(checkLoans(data).findings[0]?.holders).toEqual([
      { party: dim.title_est, dimension_id: 33, date, journal_id: 882, repaid_above_own_loans: 8512 },
    ]);
  });
  const instalments = (year: number, dimension?: number) => Array.from({ length: 12 }, (_, i) =>
    makeJournal(`${year}-${String(i + 1).padStart(2, "0")}-17`, [
      makePosting(104, "D", 407, undefined, { accounts_dimensions_id: dimension }),
      makePosting(106, "D", 31), makePosting(101, "C", 438),
    ], { id: year * 100 + i, clients_id: 14, operation_type: "TRANSACTION" }));

  it.each([[2032, false], [2033, false], [2033, true]] as const)(
    "checks migrated bank instalments against the opening in %i (prior payments %s)", (year, history) => {
      const journals = [initial, ...(history ? instalments(2032) : []),
        ...instalments(year).slice(0, history ? 1 : 12)];
      const result = runYearCheck(ledger({ year, accounts, clients, journals }));
      const summary = result.checks.find(c => c.id === 10);
      expect(summary).toMatchObject({ status: "could_not_check", count: 0, gap_client_ids: [14] });
      expect(summary?.gaps.join()).toMatch(/algsaldo|algbilans/i);
    });

  it("allows partial owner repayment and full repayment of a loan given to a group company", () => {
    const opening = { ...initial, postings: [makePosting(101, "D", 3137), makePosting(104, "C", 3137)] };
    const owner = check(opening, row(802, 104, 101, 1193, 11));
    expect(owner).toMatchObject({ findings: [], gapClientIds: [11] });
    const lent = { ...row(803, 102, 101, 5327, null, "2032-01-01"), operation_type: "INITIAL" };
    const group = check(lent, row(804, 101, 102, 5327, 11));
    expect(group).toMatchObject({ findings: [], gapClientIds: [11] });
  });

  it("spends one opening once across clients and years and asks only about the excess", () => {
    const previous = row(805, 104, 101, 4713, 12, "2032-08-15");
    const current = row(806, 104, 101, 3723, 14, "2033-04-15");
    const excess = row(807, 104, 101, 0.01, 14, "2033-04-16");
    const run = (...extra: Journal[]) => checkLoans(ledger({ year: 2033, accounts, clients,
      journals: [current, initial, previous, ...extra] }));
    expect(run()).toMatchObject({ findings: [], gapClientIds: [12, 14] });
    expect(run(excess).findings).toMatchObject([{ level: "question", account_ids: [104],
      date: excess.effective_date, amounts: { peak_reversed: 0.01 }, cause_ids: ["journal:807"] }]);
    const correction = { ...row(808, 101, 104, 0.01, 14, "2033-04-19"), parent_id: excess.id };
    expect(run(excess, correction).findings).toEqual([]);
  });

  it("preserves temporary excess, another account's reversal and the holder's open advance", () => {
    const pay = row(809, 104, 101, 8457, 12);
    const back = row(810, 101, 104, 21, 12, "2032-05-22");
    expect(check(initial, pay, back).findings).toMatchObject([{ date, amounts: { peak_reversed: 21 } }]);
    expect(check(initial, pay, { ...back, effective_date: date }).findings).toEqual([]);
    const other = row(811, 103, 101, 129, 12);
    const advance = row(812, 107, 101, 23, 12);
    expect(check(initial, row(813, 104, 101, 180, 12), other, advance).findings)
      .toMatchObject([{ client_id: 12, amounts: { peak_reversed: 129, advance: 23 } }]);
  });

  it("counts anonymous repayments too, without using a named lender's principal twice", () => {
    const repayment = row(814, 104, 101, 230, null);
    const named = row(815, 101, 104, 47, 12);
    const payment = row(816, 104, 101, 8291, 12, "2032-06-08");
    expect(check(initial, repayment, named, payment).findings).toMatchObject([{ amounts: { peak_reversed: 38 } }]);
    const later = row(831, 101, 104, 386, null, "2032-07-07");
    expect(check(initial, repayment, named, payment, later).findings).toMatchObject([{ amounts: { peak_reversed: 38 } }]);
    expect(check(initial, row(832, 104, 101, 8532, null)).findings).toMatchObject([{ amounts: { peak_reversed: 96 } }]);
  });

  it("gives one gap for a loan dimension with interest on the journal client", () => {
    const loan = row(817, 101, 104, 6931, 14, "2032-01-02");
    loan.postings[1].accounts_dimensions_id = 81;
    const result = checkLoans(ledger({ accounts, clients, journals: [loan, ...instalments(2032, 81)],
      dimensions: [{ id: 81, accounts_id: 104, title_est: "Näidisprojekti laen" }] }));
    expect(result.findings).toEqual([]);
    expect(result.gaps).toHaveLength(1);
    expect(result.gaps?.[0]).toMatch(/intress/i);
  });

  it("does not use interest claimed by another loan to excuse missing interest on a dimension", () => {
    const loan = row(833, 101, 104, 489, 14);
    loan.postings[1].accounts_dimensions_id = 82;
    const journals = [loan, row(834, 101, 103, 289, 14), row(835, 106, 101, 7, 14)];
    const result = checkLoans(ledger({ accounts, clients, journals,
      dimensions: [{ id: 82, accounts_id: 104, title_est: "Teine näidislaen" }] }));
    expect(result.findings).toMatchObject([{ dimension_ids: [82] }]);
    expect(result.findings[0].message).toContain("intress");
  });

  it("discloses unattributed interest of the right year and direction without inferring the contract", () => {
    const loan = row(818, 101, 104, 4327, 12);
    const accrual = row(819, 106, 101, 79, null, "2032-12-31");
    const result = check(loan, accrual);
    expect(result.findings).toEqual([]);
    expect(result.gaps?.join()).toMatch(/intress/i);
    const related = check({ ...loan, clients_id: 11 }, accrual);
    expect(related.findings[0].message).toContain("seotud");
    expect(related.findings[0].message).not.toContain("intress");
    for (const other of [{ ...accrual, registered: false }, { ...accrual, effective_date: "2031-12-31" },
      row(820, 101, 105, 79, null)]) {
      expect(check(loan, other).findings[0].message).toContain("intress");
    }
    expect(check(loan, accrual, row(821, 101, 106, 79, null, "2032-12-31")).findings[0].message)
      .toContain("intress");
    expect(check(row(822, 102, 101, 123, 12), row(823, 101, 105, 9, null)).findings).toEqual([]);
  });

  it("keeps overpayment visible with or without client cards, one gap per unresolved holder", () => {
    const journals = [row(824, 101, 104, 817, 11), row(825, 104, 101, 1324, 11)];
    expect(check(...journals).findings).toMatchObject([{ amounts: { peak_reversed: 507 } }]);
    const result = checkLoans(ledger({ accounts, clients: null, journals }));
    expect(result.findings).toMatchObject([{ amounts: { peak_reversed: 507 } }]);
    expect(result.gaps).toHaveLength(1);
    expect(result.gapClientIds).toEqual([11]);
  });

  it("keeps anonymous maturity transfers uncertain and dividend receipts separate from interest", () => {
    const result = check(row(826, 101, 104, 8251, 14), row(827, 104, 103, 3167, null),
      row(828, 106, 101, 21, 14));
    expect(result.findings).toEqual([]);
    expect(result.gaps?.length).toBeGreaterThan(0);
    const holding = checkLoans(ledger({ accounts: [...accounts, account(110, "Saadud dividendid", "Tulud")],
      clients, journals: [row(829, 102, 101, 5217, 11), row(830, 101, 110, 347, 11)] }));
    expect(holding.findings[0].message).toContain("intress");
  });
});
