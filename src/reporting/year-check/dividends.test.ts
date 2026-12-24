import { describe, expect, it } from "vitest";
import type { Journal } from "../../types/api.js";
import { checkDividends } from "./dividends.js";
import { account, ledger } from "../../__fixtures__/year-check.js";
import type { YearLedger } from "./types.js";

const bank = 1167, profit = 2887, payable = 2507, tax = 2517, expense = 8983;
const jtm = 5767, prepayment = 1497, loan = 2707, reserve = 2837, revenue = 3767;
const accounts = [
  account(bank, "Pank", "Varad"), account(profit, "Jaotamata kasum", "Omakapital"),
  account(payable, "Dividendivõlad", "Kohustused"), account(tax, "Dividenditulumaksu võlg", "Kohustused"),
  account(expense, "Tulumaks", "Kulud"), account(jtm, "Tulumaks ettevõtlusega mitteseotud kuludelt", "Kulud"),
  account(prepayment, "Maksude ettemaks", "Varad"), account(loan, "Saadud laenud", "Kohustused"),
  account(reserve, "Kohustuslik reservkapital", "Omakapital"), account(revenue, "Dividenditulu", "Tulud"),
];

function entry(id: number, date: string, dr: number, cr: number, amount: number, operation_type?: string): Journal {
  return { id, effective_date: date, registered: true, operation_type, postings: [
    { type: "D", accounts_id: dr, amount }, { type: "C", accounts_id: cr, amount },
  ] };
}
const opening = entry(401, "2025-07-01", bank, profit, 300, "INITIAL");
const decision = entry(402, "2025-08-03", profit, payable, 234);
const accrual = entry(403, "2025-08-03", expense, tax, 66);
const paid = entry(404, "2025-08-18", payable, bank, 234);
const emta = entry(405, "2025-09-10", jtm, prepayment, 66, "EMTA_PREPAYMENT");
const approved = { reportYear: 2025, reportEnd: "2025-06-30", retainedEarnings: 268, profitForYear: 32,
  netAssets: 479, shareCapital: 128, restrictedReserves: 51 };

function check(journals: Journal[], overrides?: Partial<YearLedger>) {
  return checkDividends(ledger({ year: 2026, legalForm: "OU", accounts, journals,
    period: { from: "2025-07-01", to: "2026-06-30", source: "period_end" },
    end: "2026-06-30", asOf: "2026-08-25", ...overrides }));
}

describe("year check 9 — distributions", () => {
  it("counts net decisions once, excluding current profit, tax, settlement and the next year", () => {
    const result = check([opening, decision, accrual, paid,
      entry(406, "2026-01-19", bank, revenue, 809),
      entry(407, "2026-05-04", profit, payable, 78),
      entry(408, "2026-05-04", expense, tax, 22),
      entry(409, "2026-07-10", profit, payable, 81),
    ]);
    expect(result.findings).toContainEqual(expect.objectContaining({
      code: "dividend_capacity", level: "question", journal_ids: [402, 407],
      amounts: expect.objectContaining({ net_dividends: 312, opening_profit: 300, excess: 12 }),
      message: expect.stringMatching(/pearaamat/i),
    }));
    expect(result.gaps?.join(" ")).toMatch(/kinnitatud/i);
    expect(result.findings.some(f => f.level === "error" || f.code === "dividend_tax")).toBe(false);
  });

  it("compares the approved net assets with capital and restricted reserves, not a gross ledger forecast", () => {
    const result = check([opening, decision, accrual], { approved: { ...approved, netAssets: 412.99 } });
    expect(result.findings).toContainEqual(expect.objectContaining({
      code: "dividend_capacity", level: "question",
      amounts: expect.objectContaining({ approved_profit: 300, approved_headroom: 233.99, excess: 0.01 }),
    }));
    expect(check([opening, decision, accrual], { approved: { ...approved, netAssets: 413 } })
      .findings.map(f => f.code)).toEqual(["dividend_decision"]);
  });

  it("asks about an approved profit discrepancy and rejects a different year as the basis", () => {
    const small = { ...approved, retainedEarnings: 183 };
    const result = check([opening, decision, accrual], { approved: small });
    expect(result.findings.find(f => f.code === "dividend_capacity")?.amounts).toMatchObject({
      approved_profit: 215, excess: 19,
    });
    expect(result.gaps?.join(" ")).toMatch(/erine/i);
    const other = check([opening, decision], { approved: { ...small, reportEnd: "2025-05-31" } });
    expect(other.gaps?.join(" ")).toMatch(/2025-06-30/);
    expect(other.findings.some(f => f.code === "dividend_capacity")).toBe(false);
  });

  it("does not pass off a missing or mid-year opening as zero available profit", () => {
    for (const prefix of [[], [{ ...opening, effective_date: "2025-07-08" }]]) {
      const result = check([...prefix, decision]);
      expect(result.gaps?.join(" ")).toMatch(/algsaldo|algseis/i);
      expect(result.findings.some(f => f.code === "dividend_capacity")).toBe(false);
    }
  });

  it("excludes receipts, reserve transfers, drafts, cancelled distributions and nonprofit profiles", () => {
    for (const result of [
      check([opening, entry(406, "2025-08-03", bank, revenue, 234),
        entry(407, "2025-08-09", profit, reserve, 234), { ...decision, registered: false }]),
      check([opening, decision, entry(408, "2025-08-05", payable, profit, 234)]),
      check([opening, decision, entry(409, "2025-08-05", profit, payable, -234)]),
      check([opening, decision], { legalForm: "nonprofit" }),
    ]) {
      expect(result.findings).toEqual([]);
      expect(result.notApplicable).toBeTruthy();
    }
  });

  it("treats a direct payment and conversion to a loan as possible payouts, allowing for exemptions", () => {
    for (const journals of [
      [opening, { ...entry(407, "2025-08-18", profit, bank, 234), title: "Dividend" }],
      [opening, decision, entry(408, "2025-08-18", payable, loan, 234)],
    ]) {
      const result = check(journals);
      expect(result.findings).toContainEqual(expect.objectContaining({
        code: "dividend_tax", level: "question", action: expect.stringMatching(/maksuvabast/i),
        amounts: expect.objectContaining({ expected_tax: 66, booked_tax: 0 }),
      }));
      expect(new Set(result.findings.map(f => f.group)).size).toBe(1);
    }
  });

  it("includes earlier accruals for a split payout and does not count settlement as tax expense", () => {
    const journals = [
      { ...opening, effective_date: "2024-07-01" },
      { ...decision, effective_date: "2025-06-12" }, { ...accrual, effective_date: "2025-06-12" },
      entry(410, "2025-06-14", payable, bank, 78), entry(411, "2025-07-03", payable, bank, 156),
      entry(412, "2025-08-09", tax, prepayment, 44),
    ];
    expect(check(journals).findings.map(f => f.code)).toEqual(["dividend_decision"]);
    expect(check(journals.filter(j => j.id !== accrual.id)).findings.map(f => f.code)).toContain("dividend_tax");
  });

  it("recognises tax posted in another journal and a later reversal of that tax", () => {
    const result = check([opening, decision, accrual, paid, entry(410, "2026-02-02", tax, expense, 66)]);
    expect(result.findings.find(f => f.code === "dividend_tax")?.amounts?.booked_tax).toBe(0);
    expect(check([opening, decision, { ...accrual, effective_date: "2025-08-11" }, paid], { approved })
      .findings.map(f => f.code)).toEqual(["dividend_decision"]);
  });

  it("uses the payment-date rate when a non-calendar period crosses a rate change", () => {
    const result = check([
      { ...opening, effective_date: "2024-07-01" },
      { ...decision, effective_date: "2024-11-18" },
      { ...paid, effective_date: "2025-03-08" },
    ], { year: 2025, period: { from: "2024-07-01", to: "2025-06-30", source: "period_end" }, end: "2025-06-30" });
    expect(result.findings.find(f => f.code === "dividend_tax")?.amounts?.expected_tax).toBe(66);
  });

  it("shows a later matching accrual without backdating it or presuming it proves the link", () => {
    const later = { ...accrual, effective_date: "2026-07-04" };
    const result = check([opening, decision, paid, later]);
    expect(result.findings.find(f => f.code === "dividend_tax")).toMatchObject({
      amounts: { booked_tax: 0, later_tax_candidate: 66 }, journal_ids: expect.arrayContaining([later.id]),
      message: expect.stringMatching(/hiljem/i),
    });
  });

  it("recognises a partial decision reversal without inventing a payout", () => {
    const result = check([opening, decision, accrual, entry(413, "2025-08-06", payable, profit, 78),
      entry(414, "2025-08-06", tax, expense, 22)]);
    expect(result.findings.find(f => f.code === "dividend_decision")?.amounts)
      .toMatchObject({ net_dividends: 156, payouts: 0 });
    expect(result.findings.some(f => f.code === "dividend_tax")).toBe(false);
  });

  it("shows a later reversal separately and retains the actual position at year-end", () => {
    const result = check([opening, decision, entry(415, "2026-07-10", payable, profit, 234)]);
    expect(result.findings.find(f => f.code === "dividend_decision")?.amounts?.net_dividends).toBe(234);
    expect(result.findings.find(f => f.code === "dividend_reversed_later")?.journal_ids).toEqual([402, 415]);
  });

  it("does not mistake an unrelated cost or an unmapped liability for dividend evidence", () => {
    const result = check([opening, decision, { ...entry(416, "2025-08-04", expense, loan, 66), title: "Teine kulu" }]);
    expect(result.findings.find(f => f.code === "dividend_tax")?.amounts?.booked_tax).toBe(0);
    const unknown = check([opening, decision], { accounts: accounts.map(a =>
      a.id === payable ? account(a.id, "Muud võlad", "Kohustused") : a) });
    expect(unknown.gaps?.length).toBeTruthy();
    expect(unknown.findings).toEqual([]);
    const unrelated = check([opening, decision, accrual], { accounts: accounts.map(a =>
      a.id === expense ? account(a.id, "Kütus", "Kulud") : a) });
    expect(unrelated.findings.find(f => f.code === "dividend_tax")?.amounts?.booked_tax).toBe(0);
    const custom = check([entry(422, "2025-08-03", 2960, 2650, 254)], {
      accounts: [account(2960, "Kaubakulu", "Kulud"), account(2650, "Muud võlad", "Kohustused")],
    });
    expect(custom.findings).toEqual([]);
  });

  it("raises development-cost evidence only for an outstanding amount at the decision", () => {
    const asset = entry(417, "2025-07-14", 1917, bank, 489);
    const amortisation = entry(418, "2025-07-19", 6517, 1918, 489);
    const options = { accounts: [...accounts, account(1917, "Arendusväljaminekud", "Varad"),
      account(1918, "Arendusväljaminekute kulum", "Varad", "C"), account(6517, "Kulum", "Kulud")] };
    const result = check([opening, asset, decision], options);
    expect(result.findings.find(f => f.code === "dividend_development")).toMatchObject({
      level: "question", amounts: { development_costs: 489 },
    });
    expect(check([opening, asset, amortisation, decision], options)
      .findings.some(f => f.code === "dividend_development")).toBe(false);
  });

  it("matches an EMTA charge to a payout and accrual from the previous period", () => {
    const result = check([
      { ...opening, effective_date: "2024-07-01" },
      { ...decision, effective_date: "2025-06-08" }, { ...accrual, effective_date: "2025-06-08" },
      { ...paid, effective_date: "2025-06-14" }, { ...emta, effective_date: "2025-07-10" },
    ]);
    expect(result.findings.find(f => f.code === "dividend_tax_double")?.journal_ids).toEqual([403, 404, 405]);
  });

  it("preserves the tax expense evidence for a custom account and a settlement in the next year", () => {
    const newExpense = 66817;
    const js = [opening, { ...decision, effective_date: "2026-06-02" },
      entry(469, "2026-06-02", newExpense, tax, 66), { ...paid, effective_date: "2026-06-03" },
      { ...emta, effective_date: "2026-07-10" }];
    const options = { accounts: [...accounts, account(newExpense, "Tulumaks", "Kulud")] };
    const result = check(js, options);
    expect(result.findings.find(f => f.code === "dividend_tax_double")).toMatchObject({
      journal_ids: [404, 405, 469], level: "question", date: "2026-07-10",
    });
    const corrected = check([...js, entry(477, "2026-07-15", tax, jtm, 66)], options);
    expect(corrected.findings.map(f => f.code)).toEqual(["dividend_decision"]);
  });

  it("uses the EMTA detector with earlier evidence, draft and out-of-year corrections", () => {
    const correction = entry(410, "2025-09-19", tax, jtm, 66);
    const journals = [opening, decision, accrual, paid, emta];
    expect(check(journals).findings.find(f => f.code === "dividend_tax_double")).toMatchObject({
      level: "question", journal_ids: [403, 404, 405], amounts: { amount: 66 },
    });
    expect(check([...journals, correction]).findings.map(f => f.code)).toEqual(["dividend_decision"]);
    for (const later of [{ ...correction, registered: false }, { ...correction, effective_date: "2026-07-12" }]) {
      const result = check([...journals, later]);
      expect(result.findings.find(f => f.code === "dividend_tax_correction")?.journal_ids).toContain(410);
      expect(result.findings.some(f => f.code === "dividend_tax_double")).toBe(false);
    }
  });
});
