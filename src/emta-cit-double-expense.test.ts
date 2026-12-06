import { describe, expect, it } from "vitest";
import { makeAccount, makeJournal, makePosting } from "./__fixtures__/accounting.js";
import { detectEmtaCitDoubleExpense, emtaCitDoubleExpenseWarning, resolveEmtaCitAccounts } from "./emta-cit-double-expense.js";
import type { Journal } from "./types/api.js";

const CHART = [
  makeAccount(1516, "D", "Varad", "Ettemaksukonto"),
  makeAccount(2655, "C", "Kohustused", "Dividenditulumaksu viitvõlg"),
  makeAccount(2656, "C", "Kohustused", "Dividenditulumaksu võlg"),
  makeAccount(2960, "C", "Omakapital", "Eelmiste perioodide jaotamata kasum"),
  makeAccount(2650, "C", "Kohustused", "Dividendivõlad"),
  makeAccount(5830, "D", "Kulud", "Tulumaks ettevõtlusega mitteseotud kuludelt"),
  makeAccount(8900, "D", "Kulud", "Tulumaks"),
];
const ACCOUNTS = resolveEmtaCitAccounts(CHART);

// Fictional company: dividend declared 12 May, EMTA import 10 June.
const dividend = makeJournal("2026-05-12", [
  makePosting(2960, "D", 400), makePosting(8900, "D", 112.82),
  makePosting(2650, "C", 400), makePosting(2655, "C", 112.82),
], { id: 501 });
const emta = makeJournal("2026-06-10", [
  makePosting(5830, "D", 112.82), makePosting(1516, "C", 112.82),
], { id: 502, number: 777, operation_type: "EMTA_PREPAYMENT" });

const detect = (journals: Journal[], dateFrom = "2026-01-01", dateTo = "2026-12-31") =>
  detectEmtaCitDoubleExpense({ journals, accounts: ACCOUNTS, dateFrom, dateTo });

describe("detectEmtaCitDoubleExpense", () => {
  it("resolves the JTM expense and both dividend tax liability accounts from the chart", () => {
    expect(ACCOUNTS).toEqual({ jtmExpense: [5830], citLiability: [2655, 2656] });
    expect(resolveEmtaCitAccounts([])).toEqual({ jtmExpense: [], citLiability: [] });
  });

  it("flags the EMTA JTM on 5830 when 2655 is still open and proposes an unbooked D 2655 / C 5830", () => {
    const [finding, ...rest] = detect([dividend, emta]);
    expect(rest).toEqual([]);
    expect(finding).toEqual({
      emta_journal_id: 502,
      emta_date: "2026-06-10",
      amount: 112.82,
      jtm_expense_account: 5830,
      cit_liability_account: 2655,
      open_liability_credit: 112.82,
      dividend_tax_journal_ids: [501],
      confidence: "matched_dividend_tax",
      proposed_correction: {
        booked: false,
        effective_date: "2026-06-10",
        title: "Parandus: dividendi tulumaks 5830 → 2655 (EMTA kanne 777)",
        postings: [
          { accounts_id: 2655, type: "D", amount: 112.82 },
          { accounts_id: 5830, type: "C", amount: 112.82 },
        ],
      },
    });
    const warning = emtaCitDoubleExpenseWarning(finding!);
    expect(warning).toContain("D 2655 / C 5830 112.82 EUR on 2026-06-10");
    expect(warning).toContain("not booked");
  });

  it("does not flag when the liability has no open credit (tax paid correctly)", () => {
    const paidRight = makeJournal("2026-06-10", [makePosting(2655, "D", 112.82), makePosting(1516, "C", 112.82)], { id: 503, operation_type: "EMTA_PREPAYMENT" });
    expect(detect([dividend, paidRight])).toEqual([]);
    // A matching dividend tax journal alone is not enough once the liability is settled.
    expect(detect([dividend, paidRight, emta])).toEqual([]);
    expect(detect([emta])).toEqual([]);
  });

  it("does not flag when the open credit is smaller than the JTM amount", () => {
    const small = { ...dividend, postings: [makePosting(8900, "D", 50), makePosting(2655, "C", 50)] };
    expect(detect([small, emta])).toEqual([]);
  });

  it("does not flag once a correction D 2655 / C 5830 of the amount exists (draft or registered, any date)", () => {
    const correction = makeJournal("2026-11-30", [makePosting(2655, "D", 112.82), makePosting(5830, "C", 112.82)], { id: 504, registered: false });
    expect(detect([dividend, emta, correction])).toEqual([]);
    expect(detect([dividend, emta, { ...correction, is_deleted: true }])).toHaveLength(1);
  });

  it("ignores drafts, deleted journals, other operation types and journals outside the date range", () => {
    expect(detect([dividend, { ...emta, registered: false }])).toEqual([]);
    expect(detect([dividend, { ...emta, is_deleted: true }])).toEqual([]);
    expect(detect([dividend, { ...emta, operation_type: "TRANSACTION" }])).toEqual([]);
    expect(detect([dividend, emta], "2026-07-01")).toEqual([]);
    expect(detect([{ ...dividend, registered: false }, emta])).toEqual([]);
  });

  it("without a matching dividend tax journal flags only an open credit equal to the JTM, as a warning with no proposed correction", () => {
    const opening = makeJournal("2026-01-01", [makePosting(2655, "C", 112.82), makePosting(2960, "D", 112.82)], { id: 505, operation_type: "INITIAL" });
    const [finding, ...rest] = detect([opening, emta]);
    expect(rest).toEqual([]);
    expect(finding).toMatchObject({ confidence: "open_liability_only", dividend_tax_journal_ids: [], cit_liability_account: 2655 });
    expect(finding!.proposed_correction).toBeUndefined();
    const warning = emtaCitDoubleExpenseWarning(finding!);
    expect(warning).toContain("Ask the owner whether this JTM was dividend tax");
    expect(warning).toContain("No correction is proposed");
    expect(warning).not.toContain("Suggested correction");
    const tooEarly = { ...dividend, effective_date: "2026-04-12" };
    expect(detect([tooEarly, emta])[0]).toMatchObject({ confidence: "open_liability_only" });
    expect(detect([tooEarly, emta])[0]!.proposed_correction).toBeUndefined();
    // A larger unrelated open credit is not enough without the matching journal.
    const larger = makeJournal("2026-01-01", [makePosting(2655, "C", 300), makePosting(2960, "D", 300)], { id: 508, operation_type: "INITIAL" });
    expect(detect([larger, emta])).toEqual([]);
  });

  it("does not flag a legitimate JTM while an unrelated December dividend tax is still open", () => {
    // 500 EUR dividend tax declared in December, due 10 January; a 40 EUR fringe-benefit JTM on 5830 in January.
    const december = makeJournal("2025-12-15", [makePosting(2960, "D", 1772.73), makePosting(8900, "D", 500), makePosting(2650, "C", 1772.73), makePosting(2655, "C", 500)], { id: 701 });
    const fringe = makeJournal("2026-01-10", [makePosting(5830, "D", 40), makePosting(1516, "C", 40)], { id: 702, operation_type: "EMTA_PREPAYMENT" });
    expect(detect([december, fringe], "2026-01-01", "2026-01-31")).toEqual([]);
  });

  it("does not flag a combined JTM larger than the dividend tax (dividend tax plus other income tax in one line)", () => {
    const combined = { ...emta, postings: [makePosting(5830, "D", 152.82), makePosting(1516, "C", 152.82)] };
    expect(detect([dividend, combined])).toEqual([]);
  });

  it("matches two dividend tax journals that sum to the JTM amount", () => {
    const a = { ...dividend, id: 601, postings: [makePosting(8900, "D", 100), makePosting(2655, "C", 100)] };
    const b = { ...dividend, id: 602, effective_date: "2026-06-03", postings: [makePosting(8900, "D", 12.82), makePosting(2655, "C", 12.82)] };
    expect(detect([a, b, emta])[0]).toMatchObject({ confidence: "matched_dividend_tax", dividend_tax_journal_ids: [601, 602] });
  });

  it("uses the open credit once: a second equal JTM line is not flagged again", () => {
    const second = { ...emta, id: 506, effective_date: "2026-07-10" };
    expect(detect([dividend, emta, second]).map(f => f.emta_journal_id)).toEqual([502]);
  });

  it("does not re-propose a JTM already fixed another way when a later unrelated dividend tax of the same amount is open", () => {
    // June JTM fixed by hand with D 2655 / C 8900 (not recognised as a correction); October dividend tax of the same amount still open.
    const handFix = makeJournal("2026-06-20", [makePosting(2655, "D", 112.82), makePosting(8900, "C", 112.82)], { id: 801 });
    const october = makeJournal("2026-10-12", [makePosting(8900, "D", 112.82), makePosting(2655, "C", 112.82)], { id: 802 });
    expect(detect([dividend, emta, handFix, october])).toEqual([]);
    // Without the hand fix the June JTM is still flagged.
    expect(detect([dividend, emta, october]).map(f => f.emta_journal_id)).toEqual([502]);
  });

  it("lets one dividend tax journal back only one proposal", () => {
    const opening = makeJournal("2026-01-01", [makePosting(2655, "C", 112.82), makePosting(2960, "D", 112.82)], { id: 803, operation_type: "INITIAL" });
    const second = { ...emta, id: 804, effective_date: "2026-06-20" };
    const [first, other] = detect([opening, dividend, emta, second]);
    expect(first).toMatchObject({ emta_journal_id: 502, confidence: "matched_dividend_tax", dividend_tax_journal_ids: [501] });
    expect(other).toMatchObject({ emta_journal_id: 804, confidence: "open_liability_only", dividend_tax_journal_ids: [] });
    expect(other!.proposed_correction).toBeUndefined();
  });

  it("never reports a fake journal id for a dividend tax journal without an id", () => {
    const [finding] = detect([{ ...dividend, id: undefined }, emta]);
    expect(finding).toMatchObject({ confidence: "matched_dividend_tax", dividend_tax_journal_ids: [] });
    expect(finding!.proposed_correction).toBeDefined();
  });

  describe("an old correction does not cancel a new candidate (B6)", () => {
    // Same four-step pattern each year: accrual CIT 220 (net 780), payout, EMTA JTM 220 on 5830.
    const year = (y: number, id: number) => ({
      accrual: makeJournal(`${y}-05-12`, [
        makePosting(2960, "D", 780), makePosting(8900, "D", 220),
        makePosting(2650, "C", 780), makePosting(2656, "C", 220),
      ], { id }),
      payout: makeJournal(`${y}-05-20`, [makePosting(2650, "D", 780), makePosting(1516, "C", 780)], { id: id + 1 }),
      emta: makeJournal(`${y}-06-10`, [makePosting(5830, "D", 220), makePosting(1516, "C", 220)], { id: id + 2, operation_type: "EMTA_PREPAYMENT" }),
      correction: makeJournal(`${y}-06-10`, [makePosting(2656, "D", 220), makePosting(5830, "C", 220)], { id: id + 3 }),
    });
    const y25 = year(2025, 910);
    const y26 = year(2026, 920);

    it("a 2025 correction does not hide the uncorrected 2026 JTM", () => {
      const journals = [y25.accrual, y25.payout, y25.emta, y25.correction, y26.accrual, y26.payout, y26.emta];
      const findings = detect(journals, "2026-01-01", "2026-12-31");
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({
        emta_journal_id: 922,
        confidence: "matched_dividend_tax",
        cit_liability_account: 2656,
        open_liability_credit: 220,
      });
    });

    it("a 2026 correction does not hide the uncorrected 2025 JTM", () => {
      const journals = [y25.accrual, y25.payout, y25.emta, y26.accrual, y26.payout, y26.emta, y26.correction];
      expect(detect(journals, "2026-01-01", "2026-12-31")).toEqual([]);
      const findings = detect(journals, "2025-01-01", "2025-12-31");
      expect(findings.map(f => f.emta_journal_id)).toEqual([912]);
    });
  });

  it("prefers the liability account that has the matching dividend tax journal", () => {
    const other = makeJournal("2026-01-05", [makePosting(2960, "D", 300), makePosting(2655, "C", 300)], { id: 507 });
    const on2656 = { ...dividend, postings: [makePosting(8900, "D", 112.82), makePosting(2656, "C", 112.82)] };
    expect(detect([other, on2656, emta])[0]).toMatchObject({ cit_liability_account: 2656, confidence: "matched_dividend_tax" });
  });
});
