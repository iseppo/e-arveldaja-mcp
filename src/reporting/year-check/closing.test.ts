import { describe, expect, it } from "vitest";
import { account, ledger } from "../../__fixtures__/year-check.js";
import type { Journal } from "../../types/api.js";
import { checkClosing, readsLaterClosing } from "./closing.js";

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
const chart = [...accounts, account(93, "Palgavõlad", "Kohustused"), account(94, "Dividendivõlad", "Kohustused"),
  account(95, "Antud laenud", "Varad"), account(96, "Vahekonto", "Varad")];
const balances = (...journals: Journal[]) => checkClosing(ledger({ accounts: chart, journals })).findings
  .filter(f => f.code !== "closing_pending");

function holder(journal: Journal, dimension: number, client: number): Journal {
  journal.postings[1].accounts_dimensions_id = dimension;
  return { ...journal, clients_id: client };
}

describe("year check: closing", () => {
  it("keeps a possible cost debt informational across a returned advance, until the holder balance clears", () => {
    const cost = row(688, "2032-05-04", 83, 89, 84);
    const returned = row(689, "2032-05-05", 81, 89, 11);
    const reimbursed = row(690, "2032-05-06", 89, 81, 20);
    expect(balances(cost, returned, reimbursed)).toMatchObject([
      { code: "accountable_person_debt", level: "info", amounts: { debit_minus_credit: -75 } },
    ]);
    expect(balances(cost, row(691, "2032-05-05", 89, 81, 84), row(692, end, 81, 89, 11)))
      .toMatchObject([{ code: "wrong_side_balance", level: "question" }]);
  });
  it("uses the holder dimension across shops and treats reimbursable costs as a single debt note", () => {
    const paid = row(611, end, 89, 81, 34.93);
    paid.postings[0].accounts_dimensions_id = 721;
    const costs = [holder(row(612, end, 83, 89, 10.77), 721, 301), holder(row(613, end, 83, 89, 24.16), 721, 302)];
    expect(balances(...costs, { ...paid, clients_id: 303 })).toEqual([]);
    const others = Array.from({ length: 45 }, (_, i) => holder(row(620 + i, end, 83, 89, 2), 750 + i, 330 + i));
    const result = balances(...costs, ...others);
    expect(result).toMatchObject([{ level: "info", account_ids: [89], count: 46, amounts: { debit_minus_credit: -124.93 } }]);
    expect(result[0].question).toBeUndefined();
    expect(result[0].largest?.[0]).toEqual({ dimension_id: 721, debit_minus_credit: -34.93 });
    expect(result[0].largest!.length).toBeLessThanOrEqual(5);
  });

  it("uses the whole account when a client is missing even on the last row or INITIAL", () => {
    const paid = (id: number, account: number, client: number) => ({ ...row(id, end, account, 81, 21), clients_id: client });
    expect(balances(paid(710, 93, 410), paid(711, 93, 411), row(712, end, 83, 93, 42))).toEqual([]);
    expect(balances(row(713, end, 86, 94, 42), paid(714, 94, 412), paid(715, 94, 413))).toEqual([]);
    expect(balances({ ...row(716, opening.effective_date, 81, 93, 21), operation_type: "INITIAL" },
      paid(717, 93, 414))).toEqual([]);
    expect(balances(row(718, end, 93, 81, 21), { ...row(719, "2033-01-03", 83, 93, 21), clients_id: 415 })).toEqual([]);
  });

  it("uses the account total for an opening without a dimension and a dimensioned repayment", () => {
    const loan = { ...row(831, opening.effective_date, 95, 81, 64), operation_type: "INITIAL", clients_id: 501 };
    const repayment = holder(row(832, end, 81, 95, 64), 890, 502);
    expect(balances(loan, repayment)).toEqual([]);
    const excess = holder(row(833, end, 81, 95, 69), 890, 502);
    expect(balances(loan, excess)).toMatchObject([{ code: "wrong_side_balance", count: 1,
      amounts: { debit_minus_credit: -5 }, largest: [{ debit_minus_credit: -5 }] }]);
  });

  it("checks a net-zero dividend account as a whole even with different holders", () => {
    const decision = { ...row(834, end, 86, 94, 58), clients_id: 503 };
    const payments = [{ ...row(835, end, 94, 81, 23), clients_id: 504 }, { ...row(836, end, 94, 81, 35), clients_id: 505 }];
    expect(balances(decision, ...payments)).toEqual([]);
    const partial = checkClosing(ledger({ accounts: chart, journals: [{ ...decision, clients_id: undefined }, ...payments, earned] }));
    expect(partial.findings).toMatchObject([{ code: "closing_pending" }]);
    expect(partial.gaps).toHaveLength(1);
    expect(partial.gaps![0]).toMatch(/94.*834.*klient/i);
    expect(partial.gapClientIds).toEqual([504, 505]);
    expect(checkClosing(ledger({ accounts: chart, journals: [{ ...decision, clients_id: undefined }, payments[0]] })).gaps)
      .toEqual([]);
  });

  it("asks once per account with a signed total and largest holders, never grouping on all account history", () => {
    const result = balances(holder(row(721, end, 81, 95, 22), 842, 421), holder(row(722, end, 81, 95, 58), 843, 422),
      holder(row(723, end, 81, 95, 13), 842, 423));
    expect(result).toMatchObject([{ code: "wrong_side_balance", level: "question", count: 2,
      amounts: { debit_minus_credit: -93 }, account_ids: [95],
      largest: [{ dimension_id: 843, debit_minus_credit: -58 }, { dimension_id: 842, debit_minus_credit: -35 }] }]);
    expect(result[0].cause_ids).toBeUndefined();
    expect(balances({ ...row(724, end, 81, 95, 11), clients_id: 424 }, { ...row(725, end, 81, 95, 21), clients_id: 425 }))
      .toMatchObject([{ count: 2, largest: [{ client_id: 425, debit_minus_credit: -21 }, { client_id: 424, debit_minus_credit: -11 }] }]);
  });

  it("groups small unchanged opening residuals as one note without hiding current-year or large amounts", () => {
    const date = "2031-07-12";
    const funds = row(746, date, 81, 86, 9103);
    const result = balances(funds, row(726, date, 81, 95, 2.37), row(727, date, 81, 88, 1.17));
    expect(result).toMatchObject([{ level: "info", count: 2, account_ids: [95, 88] }]);
    expect(result[0].question).toBeUndefined();
    expect(balances(funds, row(728, date, 81, 95, 367), row(729, end, 81, 88, 1.17)))
      .toMatchObject([{ level: "question" }, { level: "question" }]);
  });

  it("limits the combined absolute residuals by asset share, with a floor and a cap", () => {
    const date = "2031-06-11";
    const residuals = [holder(row(837, date, 81, 95, 6), 891, 511), holder(row(838, date, 81, 95, 6), 892, 512)];
    expect(balances(row(839, date, 81, 86, 10000), ...residuals))
      .toMatchObject([{ code: "wrong_side_balance", count: 2, amounts: { total_absolute: 12 } }]);
    expect(balances(row(840, date, 81, 86, 12000), ...residuals))
      .toMatchObject([{ code: "unchanged_residuals", count: 2 }]);
    expect(balances(row(841, date, 81, 86, 11), row(842, date, 81, 95, 2)))
      .toMatchObject([{ code: "unchanged_residuals" }]);
    expect(balances(row(843, date, 81, 86, 800000), row(844, date, 81, 95, 50.01)))
      .toMatchObject([{ code: "wrong_side_balance" }]);
  });

  it("never downgrades unresolved suspense balances above the small floor, even in aggregate", () => {
    const date = "2031-07-12";
    const funds = row(845, date, 81, 86, 760000);
    expect(balances(funds, row(846, date, 81, 88, 2.01))).toMatchObject([{ code: "suspense_balance" }]);
    expect(balances(funds, row(847, date, 81, 88, 1.10), row(848, date, 96, 81, 1.10)))
      .toMatchObject([{ code: "suspense_balance" }, { code: "suspense_balance" }]);
  });

  it("recognises an intervening cleared balance even when a new amount is now in transit", () => {
    for (const id of [88, 96]) {
      const start = row(730, end, 81, id, 42.11);
      const cleared = row(731, "2033-01-03", id, 81, 42.11);
      const next = row(732, "2033-02-05", 81, id, 19.65);
      expect(balances(next, start, cleared)).toEqual([]);
      expect(balances(start, { ...next, effective_date: "2033-01-02" }, cleared)).toEqual([]);
      expect(balances(start, next)).toMatchObject([{ code: "suspense_balance", level: "question" }]);
    }
    expect(balances(row(733, end, 81, 96, 42.11), row(734, "2033-01-02", 96, 86, 12.11),
      row(735, "2033-01-04", 96, 86, 30), row(736, "2033-01-21", 81, 96, 47))).toEqual([]);
  });

  it.each([true, false])("asks once if the same date closes this and the prior open year (split %s)", split => {
    const prior = row(737, "2031-08-03", 81, 82, 50);
    const now = row(738, end, 81, 82, 100);
    const entries = split ? [row(739, end, 84, 85, 50), row(740, end, 84, 85, 100)] : [row(741, end, 84, 85, 150)];
    const result = check(prior, now, ...entries).findings;
    expect(result).toMatchObject([{ level: "question", amounts: { expected: 100, booked: 150 } }]);
    expect(result[0].question).toBeTruthy();
    expect(result[0].cause_ids).toEqual(entries.map(j => "journal:" + j.id));
    expect(check(prior, row(742, "2031-12-31", 84, 85, 50), now, ...entries).findings)
      .toContainEqual(expect.objectContaining({ code: "closing_result_mismatch", level: "error" }));
  });

  it("marks the actual out-of-balance journal as the cause and never links by INITIAL", () => {
    const broken = row(743, end, 81, 82, 51);
    broken.postings[1].amount = 52;
    expect(check(broken).findings).toMatchObject([
      { code: "journal_imbalance", cause_ids: ["journal:743"] },
      { code: "balance_sheet_imbalance", cause_ids: ["journal:743"] },
    ]);
    expect(check({ ...broken, operation_type: "INITIAL" }).findings.every(f => !f.cause_ids)).toBe(true);
  });

  it("only needs post-period account amounts for monitored balances and relevant closing entries", () => {
    const data = ledger({ accounts: chart });
    expect(readsLaterClosing(data, transfer, accounts[4])).toBe(true);
    expect(readsLaterClosing(data, row(744, transfer.effective_date, 88, 81, 31), accounts[7])).toBe(true);
    expect(readsLaterClosing(data, row(745, transfer.effective_date, 81, 82, 31), accounts[1])).toBe(false);
    const farTransfer = { ...transfer, effective_date: "2035-02-01", cl_currencies_id: "USD" };
    const later = { ...row(762, transfer.effective_date, 81, 82, 31), cl_currencies_id: "USD" };
    expect(readsLaterClosing({ ...data, asOf: farTransfer.effective_date }, farTransfer, accounts[4])).toBe(false);
    expect(checkClosing({ ...data, asOf: farTransfer.effective_date, journals: [earned, close, transfer, later, farTransfer] }).findings)
      .toEqual([]);
    expect(check(earned).findings).toMatchObject([{ code: "closing_pending", level: "info" }]);
    expect(check(earned).findings[0].question).toBeUndefined();
  });

  it("accepts a saved profit rule even when the number matches an otherwise unverified fallback", () => {
    const accountsWithFallback = accounts.map(a => a.id === 85 ? account(2970, "Aastatulem", "Omakapital") : a);
    const data = ledger({ accounts: accountsWithFallback, journals: [earned, row(761, end, 84, 2970, 71.13)] });
    expect(checkClosing(data).gaps?.length).toBeGreaterThan(0);
    expect(checkClosing({ ...data, profitAccountRule: 2970 }).gaps).toEqual([]);
  });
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
    expect(midyear.gaps?.join(" ")).toContain(String(opening.id));
    expect(check(row(850, end, 81, 999, 13)).gaps?.join(" ")).toContain("850");
    expect(midyear.findings.some(f => f.level === "error")).toBe(false);
  });

  it("does not report missing holder data on an account used only after the cut-off", () => {
    const date = "2033-01-21";
    const later = [row(851, date, 81, 93, 93), { ...row(852, date, 93, 81, 45), clients_id: 515 },
      { ...row(853, date, 93, 81, 48), clients_id: 516 }];
    expect(checkClosing(ledger({ accounts: chart, journals: later })).gaps).toEqual([]);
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
    expect(checkClosing(ledger({ accounts: chart, journals: [issue, other] })).findings).toEqual([]);
    const extra = row(849, end, 89, 81, 3);
    extra.postings[0].accounts_dimensions_id = 712;
    const journals = [issue, other, extra, row(434, "2032-11-20", 86, 90, 43), row(435, end, 81, 88, 17.45)];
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
