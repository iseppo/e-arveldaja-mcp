import { describe, expect, it } from "vitest";
import { account, ledger } from "../../__fixtures__/year-check.js";
import type { Journal } from "../../types/api.js";
import { checkClosing } from "./closing.js";

const accounts = [
  account(81, "Hoius", "Varad", "D"),
  account(82, "Teenuse tulu", "Tulud", "C"),
  account(83, "Teenuse kulu", "Kulud", "D"),
  account(84, "Arvestuslik koondtulemus", "Tulud", "C"),
  account(85, "Aruandeaasta kasum (kahjum)", "Omakapital", "C"),
  account(86, "Jaotamata kasum", "Omakapital", "C"),
  account(87, "Kohustuslik reservkapital", "Omakapital", "C"),
  account(88, "Selgitamata laekumised", "Kohustused", "C"),
  account(89, "Arveldused aruandvate isikutega", "Varad", "D"),
];
const end = "2032-12-31";
function row(id: number, date: string, debit: number, credit: number, amount: number): Journal {
  return { id, effective_date: date, registered: true, postings: [
    { accounts_id: debit, type: "D", amount },
    { accounts_id: credit, type: "C", amount },
  ] };
}
const opening = { ...row(411, "2032-01-01", 81, 85, 37.14), operation_type: "INITIAL" };
const earned = row(412, "2032-06-02", 81, 82, 71.13);
const close = row(413, end, 84, 85, 71.13);
const transfer = row(414, "2033-01-01", 85, 86, 71.13);
const check = (...journals: Journal[]) => checkClosing(ledger({ accounts, journals }));

describe("year check: closing", () => {
  it("does not divide a general bank balance by payer and beneficiary", () => {
    const bank = { ...accounts[0]!, requires_positive_balance: true };
    const journals = [{ ...earned, clients_id: 8431 }, { ...row(485, end, 83, 81, 24.62), clients_id: 8432 }];
    const result = checkClosing(ledger({ accounts: [bank, ...accounts.slice(1)], journals }));
    expect(result.findings.some(f => f.code === "wrong_side_balance")).toBe(false);
  });
  it("reports cent imbalances even when the opening and subsequent journal cancel, ignoring drafts and deleted postings", () => {
    const broken = structuredClone(opening);
    broken.postings[0].amount += 0.01;
    const other = row(415, "2032-01-02", 81, 86, 22.09);
    other.postings[0].amount -= 0.01;
    other.postings.push({ accounts_id: 81, type: "D", amount: 0.01, is_deleted: true });
    const errors = check(broken, other, { ...other, registered: false, id: 416 }).findings.filter(f => f.level === "error");
    expect(errors).toMatchObject([
      { code: "opening_imbalance", journal_ids: [411], amounts: { difference: 0.01 } },
      { code: "journal_imbalance", journal_ids: [415], amounts: { difference: -0.01 } },
    ]);
    expect(check(other).findings).toContainEqual(expect.objectContaining({
      code: "balance_sheet_imbalance", level: "error", amounts: expect.objectContaining({ difference: -0.01 }),
    }));
  });

  it("uses only period movements, confirmed EUR valuations, corrected results and a split transfer including a reserve", () => {
    const earlier = row(417, "2031-07-07", 81, 82, 18.37);
    const foreign = { ...earned, cl_currencies_id: "USD", postings: earned.postings.map(p => ({ ...p, amount: 93.56, base_amount: 71.13 })) };
    const result = check(earlier, row(418, "2031-12-31", 84, 85, 18.37),
      row(419, "2032-04-04", 85, 87, 18.37), foreign, row(420, "2032-07-15", 84, 85, 90.13),
      row(421, end, 85, 84, 19), row(422, "2033-01-01", 85, 86, 70), row(423, "2033-02-01", 85, 87, 1.13));
    expect(result.findings).toEqual([]);
    expect(result.gaps ?? []).toEqual([]);
  });

  it("identifies an untransferred opening result and accepts a later transfer to reserve", () => {
    expect(check(opening).findings).toMatchObject([
      { code: "prior_result_residual", level: "question", amounts: { residual: 37.14 }, journal_ids: [411] },
    ]);
    expect(check(opening, row(424, "2032-09-11", 85, 87, 37.14)).findings).toEqual([]);
  });

  it("compares the registered close set and identifies duplicated results, including the underlying journals", () => {
    const duplicate = { ...close, id: 425 };
    expect(check(earned, close, duplicate).findings).toContainEqual(expect.objectContaining({
      code: "closing_result_mismatch", level: "error", journal_ids: [413, 425], amounts: { expected: 71.13, booked: 142.26 },
    }));
    expect(check(earned, close, duplicate, row(426, end, 85, 84, 71.13), transfer).findings).toEqual([]);
  });

  it("distinguishes a pending close from an inconsistent transfer and a draft", () => {
    expect(check(earned, { ...close, registered: false }).findings).toMatchObject([{ code: "closing_pending", level: "info" }]);
    expect(check(earned, close).findings).toMatchObject([{ code: "transfer_pending", level: "info" }]);
    expect(check(earned, close, row(427, "2033-01-01", 86, 85, 71.13)).findings).toMatchObject([
      { code: "transfer_mismatch", level: "question", amounts: { expected: 71.13, transferred: -71.13 } },
    ]);
  });

  it("accepts a legacy close, a loss in a short non-calendar year and zero activity", () => {
    expect(check(earned, { ...row(428, end, 82, 85, 71.13), document_number: "YECL-2032" }, transfer).findings).toEqual([]);
    const period = { from: "2032-04-01", to: "2032-09-30", source: "native_close" } as const;
    expect(checkClosing(ledger({ period, end: period.to, accounts, journals: [
      row(429, "2032-05-04", 83, 81, 16.77), row(430, period.to, 85, 84, 16.77), row(431, "2032-10-01", 86, 85, 16.77),
    ] })).findings).toEqual([]);
    expect(check().findings).toEqual([]);
  });

  it("withholds the final close verdict before year-end or when the chart or opening is incomplete", () => {
    const today = "2032-07-01";
    const preliminary = checkClosing(ledger({ end: today, asOf: today, accounts, journals: [earned] }));
    expect(preliminary.findings).toEqual([]);
    expect(preliminary.gaps?.length).toBeGreaterThan(0);
    expect(checkClosing(ledger({ accounts: accounts.slice(0, 3), journals: [earned] })).gaps?.length).toBeGreaterThan(0);
    const midyear = check({ ...opening, effective_date: today }, close);
    expect(midyear.gaps?.length).toBeGreaterThan(0);
    expect(midyear.findings.some(f => f.level === "error")).toBe(false);
  });

  it("does not claim a contradictory close with ambiguous accounts or an intervening correction", () => {
    const duplicate = account(92, "Arvestuslik koondtulemus", "Tulud");
    const ambiguous = checkClosing(ledger({ accounts: [...accounts, duplicate], journals: [earned, close] }));
    expect(ambiguous.findings).toEqual([]);
    expect(ambiguous.gaps?.length).toBeGreaterThan(0);
    const adjusted = check(earned, close, { ...close, id: 451 },
      { ...row(452, "2033-01-03", 85, 84, 71.13), parent_id: 451 }, transfer);
    expect(adjusted.findings).toMatchObject([{ code: "closing_result_mismatch", level: "question", journal_ids: [413, 451, 452] }]);
  });

  it("still asks if an unrelated later receipt happens to offset a wrong-side balance", () => {
    const wrong = { ...row(453, end, 81, 89, 49.91), clients_id: 840 };
    const offset = { ...row(454, "2033-04-04", 89, 81, 49.91), clients_id: 841 };
    expect(check(wrong, offset).findings).toMatchObject([{ code: "wrong_side_balance", journal_ids: [453] }]);
    expect(check(row(456, end, 81, 88, 19.16), row(457, "2033-02-10", 88, 86, 19.16)).findings)
      .toMatchObject([{ code: "suspense_balance", journal_ids: [456] }]);
  });

  it("does not treat an explicitly numbered late transfer of a prior result as a current-year transfer", () => {
    const late = { ...row(455, "2033-02-08", 85, 86, 37.14), document_number: "YEC-RETAINED-2031" };
    expect(check(opening, earned, close, transfer, late).findings).toEqual([]);
    const premature = { ...transfer, effective_date: end, document_number: "YEC-RETAINED-2032" };
    expect(check(earned, close, premature).findings).toMatchObject([{ code: "transfer_mismatch", level: "question" }]);
  });

  it("does not call an unrelated transaction with a legacy number a ledger-proven error", () => {
    const unrelated = { ...row(458, end, 81, 82, 71.13), document_number: "YECL-2032" };
    expect(check(unrelated, close, transfer).findings).toMatchObject([{ code: "closing_result_mismatch", level: "question" }]);
  });

  it("asks by dimension for suspense and abnormal signs, skipping normal contra-assets, losses and settled balances", () => {
    const chart = [...accounts, account(90, "Akumuleeritud kulum", "Varad", "C")];
    const issue = row(432, "2032-01-07", 81, 89, 49.91);
    issue.postings[1].accounts_dimensions_id = 711;
    const other = row(433, "2032-01-10", 89, 81, 49.91);
    other.postings[0].accounts_dimensions_id = 712;
    const journals = [issue, other, row(434, "2032-11-20", 86, 90, 43), row(435, end, 81, 88, 17.45)];
    expect(checkClosing(ledger({ accounts: chart, journals })).findings).toMatchObject([
      { code: "wrong_side_balance", level: "question", account_ids: [89], dimension_ids: [711], journal_ids: [432] },
      { code: "suspense_balance", level: "question", account_ids: [88], journal_ids: [435] },
    ]);
    const settled = [...journals, row(436, "2033-01-06", 88, 81, 17.45), { ...other, id: 437, postings: [
      { ...other.postings[0], accounts_dimensions_id: 711 }, other.postings[1],
    ] }];
    expect(checkClosing(ledger({ accounts: chart, journals: settled })).findings).toEqual([]);
  });
});
