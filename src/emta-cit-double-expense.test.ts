import { describe, expect, it } from "vitest";
import { makeAccount, makeJournal, makePosting } from "./__fixtures__/accounting.js";
import { detectEmtaCitDoubleExpense, emtaCitDoubleExpenseWarning, resolveEmtaCitAccounts } from "./emta-cit-double-expense.js";
import type { Journal } from "./types/api.js";

const CHART = [
  makeAccount(1020, "D", "Varad", "Pank"),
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
// The dividend paid out on 20 May: 400 × 22/78 = 112.82 is the JTM EMTA charges on 10 June.
const payout = makeJournal("2026-05-20", [makePosting(2650, "D", 400), makePosting(1020, "C", 400)], { id: 503 });

const detect = (journals: Journal[], dateFrom = "2026-01-01", dateTo = "2026-12-31") =>
  detectEmtaCitDoubleExpense({ journals, accounts: ACCOUNTS, dateFrom, dateTo });

describe("detectEmtaCitDoubleExpense", () => {
  it("uses each correction credit once even with two equal liability debits in one journal", () => {
    const accrual = makeJournal("2026-04-30", [makePosting(8900, "D", 66), makePosting(2655, "C", 66)]);
    const journals = [accrual, ...[5, 6].flatMap(month => [
      makeJournal(`2026-0${month}-20`, [makePosting(2650, "D", 78), makePosting(1020, "C", 78)], { id: month }),
      makeJournal(`2026-0${month + 1}-10`, [makePosting(5830, "D", 22), makePosting(1516, "C", 22)],
        { id: month + 10, operation_type: "EMTA_PREPAYMENT" }),
    ])];
    const correction = (account: number) => [makePosting(2655, "D", 22), makePosting(account, "C", 22)];
    const grouped = (other: number) => makeJournal("2026-07-12", [...correction(5830), ...correction(other)], { id: 33 });
    const separate = [5830, 1516].map((account, i) => makeJournal("2026-07-12", correction(account), { id: 33 + i }));
    const findings = detect([...journals, ...separate]);
    expect(findings).toMatchObject([{ emta_journal_id: 15, confidence: "matched_dividend_tax" }]);
    expect(detect([...journals, grouped(1516)])).toEqual(findings);
    expect(detect([...journals, grouped(5830)])).toEqual([]);
  });

  it("resolves the JTM expense and both dividend tax liability accounts from the chart", () => {
    expect(ACCOUNTS).toEqual({ jtmExpense: [5830], citLiability: [2655, 2656], dividendPayable: [2650] });
    expect(resolveEmtaCitAccounts([])).toEqual({ jtmExpense: [], citLiability: [], dividendPayable: [] });
  });

  it("flags the EMTA JTM on 5830 when 2655 is still open and proposes an unbooked D 2655 / C 5830", () => {
    const [finding, ...rest] = detect([dividend, payout, emta]);
    expect(rest).toEqual([]);
    expect(finding).toEqual({
      emta_journal_id: 502,
      emta_date: "2026-06-10",
      amount: 112.82,
      jtm_expense_account: 5830,
      cit_liability_account: 2655,
      open_liability_credit: 112.82,
      dividend_tax_journal_ids: [501],
      dividend_payout_journal_ids: [503],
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

  it("keeps draft corrections pending until registration", () => {
    const correction = makeJournal("2026-11-30", [makePosting(2655, "D", 112.82), makePosting(5830, "C", 112.82)], { id: 504, registered: false });
    const pending = detect([dividend, emta, correction]);
    expect(pending).toMatchObject([{ confidence: "correction_pending_registration", correction_draft_id: 504 }]);
    expect(pending[0]).not.toHaveProperty("proposed_correction");
    expect(detect([dividend, emta, { ...correction, registered: true }])).toEqual([]);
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
    // Also with the December payout booked: its tax (1 772.73 × 22/78 = 500.00) is not the 40 EUR JTM.
    const decemberPayout = makeJournal("2025-12-20", [makePosting(2650, "D", 1772.73), makePosting(1020, "C", 1772.73)], { id: 703 });
    expect(detect([december, decemberPayout, fringe], "2026-01-01", "2026-01-31")).toEqual([]);
  });

  it("does not flag a combined JTM larger than the dividend tax (dividend tax plus other income tax in one line)", () => {
    const combined = { ...emta, postings: [makePosting(5830, "D", 152.82), makePosting(1516, "C", 152.82)] };
    expect(detect([dividend, combined])).toEqual([]);
  });

  it("matches two dividend tax journals that sum to the JTM amount", () => {
    const a = { ...dividend, id: 601, postings: [makePosting(8900, "D", 100), makePosting(2655, "C", 100)] };
    const b = { ...dividend, id: 602, effective_date: "2026-06-03", postings: [makePosting(8900, "D", 12.82), makePosting(2655, "C", 12.82)] };
    expect(detect([a, b, payout, emta])[0]).toMatchObject({ confidence: "matched_dividend_tax", dividend_tax_journal_ids: [601, 602] });
  });

  it("uses the open credit once: a second equal JTM line is not flagged again", () => {
    const second = { ...emta, id: 506, effective_date: "2026-07-10" };
    expect(detect([dividend, payout, emta, second]).map(f => f.emta_journal_id)).toEqual([502]);
  });

  it("does not re-propose a JTM already fixed another way when a later unrelated dividend tax of the same amount is open", () => {
    // June JTM fixed by hand with D 2655 / C 8900 (not recognised as a correction); October dividend tax of the same amount still open.
    const handFix = makeJournal("2026-06-20", [makePosting(2655, "D", 112.82), makePosting(8900, "C", 112.82)], { id: 801 });
    const october = makeJournal("2026-10-12", [makePosting(8900, "D", 112.82), makePosting(2655, "C", 112.82)], { id: 802 });
    expect(detect([dividend, emta, handFix, october])).toEqual([]);
    // Without the hand fix the June JTM is still flagged.
    expect(detect([dividend, payout, emta, october]).map(f => f.emta_journal_id)).toEqual([502]);
  });

  it("lets one dividend tax journal back only one proposal", () => {
    const opening = makeJournal("2026-01-01", [makePosting(2655, "C", 112.82), makePosting(2960, "D", 112.82)], { id: 803, operation_type: "INITIAL" });
    const second = { ...emta, id: 804, effective_date: "2026-06-20" };
    const [first, other] = detect([opening, dividend, payout, emta, second]);
    expect(first).toMatchObject({ emta_journal_id: 502, confidence: "matched_dividend_tax", dividend_tax_journal_ids: [501] });
    expect(other).toMatchObject({ emta_journal_id: 804, confidence: "open_liability_only", dividend_tax_journal_ids: [] });
    expect(other!.proposed_correction).toBeUndefined();
  });

  it("never reports a fake journal id for a dividend tax journal without an id", () => {
    const [finding] = detect([{ ...dividend, id: undefined }, payout, emta]);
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

    it("a later candidate's correction does not use up an earlier candidate's liability in the same window", () => {
      // December 2025 dividend: CIT 220 accrued on 2656 and paid out; January's JTM 220 on 5830 is never corrected.
      const decAccrual = makeJournal("2025-12-12", [
        makePosting(2960, "D", 780), makePosting(8900, "D", 220),
        makePosting(2650, "C", 780), makePosting(2656, "C", 220),
      ], { id: 930 });
      const decPayout = makeJournal("2025-12-20", [makePosting(2650, "D", 780), makePosting(1516, "C", 780)], { id: 931 });
      const janEmta = makeJournal("2026-01-10", [makePosting(5830, "D", 220), makePosting(1516, "C", 220)], { id: 932, operation_type: "EMTA_PREPAYMENT" });
      // May repeats it; June's JTM gets its own correction.
      const journals = [decAccrual, decPayout, janEmta, y26.accrual, y26.payout, y26.emta, y26.correction];
      const findings = detect(journals, "2025-12-01", "2026-11-30");
      expect(findings).toHaveLength(1);
      expect(findings[0]).toMatchObject({
        emta_journal_id: 932,
        confidence: "matched_dividend_tax",
        cit_liability_account: 2656,
        open_liability_credit: 220,
        dividend_payout_journal_ids: [931],
      });
      // Through January alone the answer is the same.
      expect(detect(journals, "2025-12-01", "2026-01-31").map(f => f.emta_journal_id)).toEqual([932]);
    });
  });

  describe("payout linkage (B7, B8)", () => {
    it("matches instalment payouts: each JTM is the tax on the previous month's payout", () => {
      const accrual = makeJournal("2026-05-12", [
        makePosting(2960, "D", 7800), makePosting(8900, "D", 2200),
        makePosting(2650, "C", 7800), makePosting(2656, "C", 2200),
      ], { id: 1001 });
      const payMay = makeJournal("2026-05-20", [makePosting(2650, "D", 3900), makePosting(1020, "C", 3900)], { id: 1002 });
      const payJune = makeJournal("2026-06-15", [makePosting(2650, "D", 3900), makePosting(1020, "C", 3900)], { id: 1003 });
      const emtaJune = makeJournal("2026-06-10", [makePosting(5830, "D", 1100), makePosting(1516, "C", 1100)], { id: 1004, operation_type: "EMTA_PREPAYMENT" });
      const emtaJuly = makeJournal("2026-07-10", [makePosting(5830, "D", 1100), makePosting(1516, "C", 1100)], { id: 1005, operation_type: "EMTA_PREPAYMENT" });
      const findings = detect([accrual, payMay, payJune, emtaJune, emtaJuly]);
      expect(findings).toHaveLength(2);
      expect(findings[0]).toMatchObject({
        emta_journal_id: 1004, confidence: "matched_dividend_tax", cit_liability_account: 2656,
        open_liability_credit: 2200, dividend_payout_journal_ids: [1002],
        proposed_correction: { postings: [{ accounts_id: 2656, type: "D", amount: 1100 }, { accounts_id: 5830, type: "C", amount: 1100 }] },
      });
      expect(findings[1]).toMatchObject({
        emta_journal_id: 1005, confidence: "matched_dividend_tax", cit_liability_account: 2656,
        open_liability_credit: 1100, dividend_payout_journal_ids: [1003],
        proposed_correction: { postings: [{ accounts_id: 2656, type: "D", amount: 1100 }, { accounts_id: 5830, type: "C", amount: 1100 }] },
      });
      expect(emtaCitDoubleExpenseWarning(findings[0]!)).toContain("1002");
    });

    it("matches a payout whose accrual is older than a month", () => {
      const oldAccrual = { ...dividend, id: 1011, effective_date: "2026-03-10" };
      const latePayout = makeJournal("2026-06-05", [makePosting(2650, "D", 400), makePosting(1020, "C", 400)], { id: 1012 });
      const emtaJuly = { ...emta, id: 1013, effective_date: "2026-07-10" };
      const [finding, ...rest] = detect([oldAccrual, latePayout, emtaJuly]);
      expect(rest).toEqual([]);
      expect(finding).toMatchObject({
        confidence: "matched_dividend_tax", dividend_tax_journal_ids: [], dividend_payout_journal_ids: [1012],
      });
      expect(finding!.proposed_correction).toBeDefined();
    });

    it("without an 89xx expense journal the warning asserts no prior expense and asks to verify the accrual (Astra T4)", () => {
      // Erroneous accrual on equity (D 2960 / C 2656), payout of 780 in May, JTM 220 on 5830 in June.
      const equityAccrual = makeJournal("2026-05-12", [makePosting(2960, "D", 220), makePosting(2656, "C", 220)], { id: 1061 });
      const mayPayout = makeJournal("2026-05-20", [makePosting(2650, "D", 780), makePosting(1020, "C", 780)], { id: 1062 });
      const juneEmta = makeJournal("2026-06-10", [makePosting(5830, "D", 220), makePosting(1516, "C", 220)], { id: 1063, operation_type: "EMTA_PREPAYMENT" });
      const [finding] = detect([equityAccrual, mayPayout, juneEmta]);
      expect(finding).toMatchObject({ confidence: "matched_dividend_tax", dividend_tax_journal_ids: [], dividend_payout_journal_ids: [1062] });
      const warning = emtaCitDoubleExpenseWarning(finding!);
      expect(warning).not.toContain("already expensed");
      expect(warning).toContain("no journal expensing this dividend tax on 89xx was found");
      expect(warning).toContain("find the journal that credited 2656");
      expect(warning).not.toContain("Suggested correction");
    });

    it("an accrual of the same amount without a payout keeps the warning but proposes no correction", () => {
      const accrual = makeJournal("2026-05-12", [
        makePosting(2960, "D", 780), makePosting(8900, "D", 220),
        makePosting(2650, "C", 780), makePosting(2656, "C", 220),
      ], { id: 1021 });
      const emtaJune = makeJournal("2026-06-10", [makePosting(5830, "D", 220), makePosting(1516, "C", 220)], { id: 1022, operation_type: "EMTA_PREPAYMENT" });
      const [finding, ...rest] = detect([accrual, emtaJune]);
      expect(rest).toEqual([]);
      expect(finding).toMatchObject({ confidence: "accrual_without_payout", dividend_tax_journal_ids: [1021], dividend_payout_journal_ids: [] });
      expect(finding!.proposed_correction).toBeUndefined();
      const warning = emtaCitDoubleExpenseWarning(finding!);
      expect(warning).toContain("no correction is proposed");
      expect(warning).toContain("2026-05");
      expect(warning).not.toContain("Suggested correction");
    });

    it("proposes no correction when the payout's tax could sit on more than one open liability account", () => {
      // Unrelated 300 open on 2655; March accrues the dividend CIT 220 on 2656 (outside the accrual window).
      const unrelated = makeJournal("2026-01-05", [makePosting(2960, "D", 300), makePosting(2655, "C", 300)], { id: 1031 });
      const marchAccrual = makeJournal("2026-03-12", [
        makePosting(2960, "D", 780), makePosting(8900, "D", 220),
        makePosting(2650, "C", 780), makePosting(2656, "C", 220),
      ], { id: 1032 });
      const mayPayout = makeJournal("2026-05-20", [makePosting(2650, "D", 780), makePosting(1020, "C", 780)], { id: 1033 });
      const juneEmta = makeJournal("2026-06-10", [makePosting(5830, "D", 220), makePosting(1516, "C", 220)], { id: 1034, operation_type: "EMTA_PREPAYMENT" });
      const [finding, ...rest] = detect([unrelated, marchAccrual, mayPayout, juneEmta]);
      expect(rest).toEqual([]);
      expect(finding).toMatchObject({
        emta_journal_id: 1034,
        confidence: "liability_ambiguous",
        cit_liability_account: 2656,
        ambiguous_liability_accounts: [2655, 2656],
        dividend_payout_journal_ids: [1033],
      });
      expect(finding!.proposed_correction).toBeUndefined();
      const warning = emtaCitDoubleExpenseWarning(finding!);
      expect(warning).toContain("2655 or 2656");
      expect(warning).toContain("no correction is proposed");
      expect(warning).not.toContain("Suggested correction");
    });

    it("an ambiguous allocation consumes no guessed account, so a later dependent JTM stays ambiguous too (Astra rr2)", () => {
      // 300 open on 2655, 220 on 2656; May and June payouts of 780 each (CIT 220 each) → June and July JTM 220.
      // Which account June's JTM used is unknown, so July's liability is unknown as well: no D 2655 proposal.
      const unrelated = makeJournal("2026-01-05", [makePosting(2960, "D", 300), makePosting(2655, "C", 300)], { id: 1041 });
      const marchAccrual = makeJournal("2026-03-12", [
        makePosting(2960, "D", 780), makePosting(8900, "D", 220),
        makePosting(2650, "C", 780), makePosting(2656, "C", 220),
      ], { id: 1042 });
      const mayPayout = makeJournal("2026-05-20", [makePosting(2650, "D", 780), makePosting(1020, "C", 780)], { id: 1043 });
      const junePayout = makeJournal("2026-06-20", [makePosting(2650, "D", 780), makePosting(1020, "C", 780)], { id: 1044 });
      const juneEmta = makeJournal("2026-06-10", [makePosting(5830, "D", 220), makePosting(1516, "C", 220)], { id: 1045, operation_type: "EMTA_PREPAYMENT" });
      const julyEmta = makeJournal("2026-07-10", [makePosting(5830, "D", 220), makePosting(1516, "C", 220)], { id: 1046, operation_type: "EMTA_PREPAYMENT" });
      const findings = detect([unrelated, marchAccrual, mayPayout, junePayout, juneEmta, julyEmta]);
      expect(findings).toHaveLength(2);
      expect(findings[0]).toMatchObject({ emta_journal_id: 1045, confidence: "liability_ambiguous", dividend_payout_journal_ids: [1043] });
      expect(findings[1]).toMatchObject({ emta_journal_id: 1046, confidence: "liability_ambiguous", dividend_payout_journal_ids: [1044] });
      expect(findings.map(f => f.proposed_correction)).toEqual([undefined, undefined]);
    });
  });

  it("a corrected JTM keeps its payout: a second unrelated same-month JTM gets no proposal (Astra full2 B)", () => {
    // 440 accrued; the May payout of 780 carries 780 × 22/78 = 220 tax, charged by EMTA in June
    // and already corrected D 2656 / C 5830. Another, legitimate 220 JTM arrives in June too.
    const accrual = makeJournal("2026-04-30", [makePosting(8900, "D", 440), makePosting(2656, "C", 440)], { id: 601 });
    const mayPayout = makeJournal("2026-05-20", [makePosting(2650, "D", 780), makePosting(1020, "C", 780)], { id: 602 });
    const dividendJtm = makeJournal("2026-06-10", [makePosting(5830, "D", 220), makePosting(1516, "C", 220)], { id: 603, operation_type: "EMTA_PREPAYMENT" });
    const fixed = makeJournal("2026-06-11", [makePosting(2656, "D", 220), makePosting(5830, "C", 220)], { id: 604 });
    const otherJtm = makeJournal("2026-06-20", [makePosting(5830, "D", 220), makePosting(1516, "C", 220)], { id: 605, operation_type: "EMTA_PREPAYMENT" });
    const findings = detect([accrual, mayPayout, dividendJtm, fixed, otherJtm]);
    expect(findings.filter(f => f.proposed_correction !== undefined)).toEqual([]);
    expect(findings.every(f => f.dividend_payout_journal_ids.length === 0)).toBe(true);
  });

  it("a corrected JTM without an exact payout match leaves that month's payouts to no later proposal (Astra full2 verify B)", () => {
    // 880 accrued; May payouts 390 + 390 + 1560 (no single payout or the month sums to 220 tax);
    // the June 220 JTM is already corrected. A later 660 JTM must not reuse the May payouts.
    const accrual = makeJournal("2026-04-30", [makePosting(8900, "D", 880), makePosting(2656, "C", 880)], { id: 701 });
    const payouts = [390, 390, 1560].map((net, i) =>
      makeJournal(`2026-05-${10 + i}`, [makePosting(2650, "D", net), makePosting(1020, "C", net)], { id: 702 + i }));
    const dividendJtm = makeJournal("2026-06-10", [makePosting(5830, "D", 220), makePosting(1516, "C", 220)], { id: 710, operation_type: "EMTA_PREPAYMENT" });
    const fixed = makeJournal("2026-06-11", [makePosting(2656, "D", 220), makePosting(5830, "C", 220)], { id: 711 });
    const laterJtm = makeJournal("2026-06-20", [makePosting(5830, "D", 660), makePosting(1516, "C", 660)], { id: 712, operation_type: "EMTA_PREPAYMENT" });
    const findings = detect([accrual, ...payouts, dividendJtm, fixed, laterJtm]);
    expect(findings.filter(f => f.proposed_correction !== undefined)).toEqual([]);
    expect(findings.every(f => f.dividend_payout_journal_ids.length === 0)).toBe(true);
  });

  it("prefers the liability account that has the matching dividend tax journal", () => {
    const other = makeJournal("2026-01-05", [makePosting(2960, "D", 300), makePosting(2655, "C", 300)], { id: 507 });
    const on2656 = { ...dividend, postings: [makePosting(8900, "D", 112.82), makePosting(2656, "C", 112.82)] };
    expect(detect([other, on2656, payout, emta])[0]).toMatchObject({ cit_liability_account: 2656, confidence: "matched_dividend_tax" });
  });
});
