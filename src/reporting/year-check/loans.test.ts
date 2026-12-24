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

  it("does not apply another person's interest, a draft or an interest receivable balance as principal", () => {
    const loan = row(711, 102, 101, 183, 14);
    const interest = row(712, 109, 105, 13, 14);
    expect(check(loan, interest).findings).toEqual([]);
    const result = check(loan, { ...interest, registered: false }, { ...interest, id: 713, clients_id: 12 });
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
});
