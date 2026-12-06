import { describe, expect, it } from "vitest";
import type { Account, Journal } from "./types/api.js";
import { makeAccount, makeJournal, makePosting } from "./__fixtures__/accounting.js";
import { approvedReportEndProblem, computeDividendCapacity, dividendCit, maxNetDividend, resolveDividendRoles } from "./dividend-capacity.js";

const chart: Account[] = [
  makeAccount(1000, "D", "Varad", "Pangakonto"),
  makeAccount(2110, "C", "Kohustused", "Võlg omanikule"),
  makeAccount(2650, "C", "Kohustused", "Dividendivõlad"),
  makeAccount(2656, "C", "Kohustused", "Dividenditulumaksu võlg"),
  makeAccount(2900, "C", "Omakapital", "Osakapital või aktsiakapital nimiväärtuses"),
  makeAccount(2940, "C", "Omakapital", "Kohustuslik reservkapital"),
  makeAccount(2950, "C", "Omakapital", "Vabatahtlik reservkapital"),
  makeAccount(2960, "C", "Omakapital", "Eelmiste perioodide jaotamata kasum (kahjum)"),
  makeAccount(2970, "C", "Omakapital", "Aruandeaasta kasum (kahjum)"),
  makeAccount(4000, "C", "Tulud", "Müügitulu"),
  makeAccount(5000, "D", "Kulud", "Kulud"),
  makeAccount(8900, "D", "Kulud", "Tulumaks"),
  makeAccount(9000, "D", "Tulud", "Arvestuslik koondtulemus"),
];
const books: Journal[] = [
  makeJournal("2023-01-01", [makePosting(1000, "D", 2500), makePosting(2900, "C", 2500)], { id: 1 }),
  makeJournal("2024-01-01", [makePosting(1000, "D", 5000), makePosting(2960, "C", 5000)], { id: 2 }),
  makeJournal("2025-06-01", [makePosting(1000, "D", 20000), makePosting(4000, "C", 20000)], { id: 3 }),
];
const roles = resolveDividendRoles(chart);
const capacity = (journals: Journal[]) => computeDividendCapacity({
  accounts: chart,
  journals,
  effectiveDate: "2026-06-01",
  approved: { reportYear: 2025, reportEnd: "2025-12-31", retainedEarnings: 5000, profitForYear: 20000 },
  roles,
  shareCapitalAccount: 2900,
  restrictedReserveAccounts: [2940],
});

function prng(seed: number) {
  let x = seed >>> 0;
  return () => {
    x = (x * 1664525 + 1013904223) >>> 0;
    return x / 2 ** 32;
  };
}

/** A random balanced journal after the report date, registered or draft. */
function randomJournal(rand: () => number, id: number): Journal {
  const ids = chart.map(a => a.id);
  const legs = 2 + Math.floor(rand() * 3);
  const postings = [];
  let balance = 0;
  for (let k = 0; k < legs - 1; k++) {
    const amount = Math.round(rand() * 1_000_000) / 100;
    const side = rand() < 0.5 ? "D" : "C";
    balance += side === "D" ? amount : -amount;
    postings.push(makePosting(ids[Math.floor(rand() * ids.length)]!, side, amount));
  }
  const last = Math.round(balance * 100) / 100;
  postings.push(makePosting(ids[Math.floor(rand() * ids.length)]!, last >= 0 ? "C" : "D", Math.abs(last)));
  const month = String(1 + Math.floor(rand() * 12)).padStart(2, "0");
  const day = String(1 + Math.floor(rand() * 28)).padStart(2, "0");
  return makeJournal(`2026-${month}-${day}`, postings, { id, registered: rand() < 0.5 });
}

describe("dividend capacity properties", () => {
  it("lg 1 never exceeds the approved figure and adding any journal after the report never raises it", () => {
    const rand = prng(20261105);
    const approvedCents = 2_500_000;
    for (let run = 0; run < 200; run++) {
      let journals = [...books];
      let previous = capacity(journals).lg1Cents;
      expect(previous).toBe(approvedCents);
      for (let step = 0; step < 6; step++) {
        journals = [...journals, randomJournal(rand, 1000 + run * 10 + step)];
        const result = capacity(journals);
        expect(result.holds).toEqual([]);
        expect(result.lg1Cents).toBeLessThanOrEqual(approvedCents);
        expect(result.lg1Cents).toBeLessThanOrEqual(previous);
        previous = result.lg1Cents;
      }
    }
  });

  it("the maximum is the largest cent that fits, with the CIT rounded as booked", () => {
    const rate = { num: 22, den: 78 };
    const rand = prng(78);
    for (let run = 0; run < 500; run++) {
      const headroom = Math.floor(rand() * 10_000_000);
      const lg1 = Math.floor(rand() * 10_000_000);
      const { max_net_dividend: max } = maxNetDividend(lg1, headroom, rate);
      const cents = Math.round(max * 100);
      const gross = (n: number) => n + Math.round(dividendCit(n / 100, rate) * 100);
      expect(cents).toBeLessThanOrEqual(lg1);
      expect(gross(cents)).toBeLessThanOrEqual(headroom);
      if (cents < lg1) expect(gross(cents + 1)).toBeGreaterThan(headroom);
    }
    expect(maxNetDividend(-100, 5000, rate).max_net_dividend).toBe(0);
    expect(maxNetDividend(5000, -1, rate).max_net_dividend).toBe(0);
  });
});

describe("dividend capacity inputs", () => {
  it("share capital named again among the restricted reserves is counted once in the lg 2 floor", () => {
    const withReserveList = (restrictedReserveAccounts: number[]) => computeDividendCapacity({
      accounts: chart, journals: books, effectiveDate: "2026-06-01",
      approved: { reportYear: 2025, reportEnd: "2025-12-31", retainedEarnings: 5000, profitForYear: 20000 },
      roles, shareCapitalAccount: 2900, restrictedReserveAccounts,
    });
    expect(withReserveList([2900, 2940]).lg2.minimum_net_assets).toBe(2500);
    expect(withReserveList([2900, 2940]).headroomCents).toBe(withReserveList([2940]).headroomCents);
  });

  it("an unvalued foreign posting on asset/liability accounts only is a dividend_amount_unverified hold", () => {
    const foreign = makeJournal("2026-02-01", [
      makePosting(1000, "D", 100, undefined, { cl_currencies_id: "USD" }),
      makePosting(2110, "C", 100, undefined, { cl_currencies_id: "USD" }),
    ], { id: 50 });
    const result = capacity([...books, foreign]);
    expect(result.holds).toEqual([expect.objectContaining({
      code: "dividend_amount_unverified",
      postings: expect.arrayContaining([expect.objectContaining({ journal_id: 50, account: 1000, currency: "USD" })]),
    })]);
  });

  it.each(["", "eur"])("posting currency %j without base_amount is EUR, not an unverified hold", (currency) => {
    const eur = makeJournal("2026-02-01", [
      makePosting(1000, "D", 100, undefined, { cl_currencies_id: currency }),
      makePosting(4000, "C", 100, undefined, { cl_currencies_id: currency }),
    ], { id: 51 });
    expect(capacity([...books, eur]).holds).toEqual([]);
  });
});

describe("non-calendar approved report (B1)", () => {
  const run = (journals: Journal[], reportEnd: string, retainedEarnings = 4000, profitForYear = 6000) => computeDividendCapacity({
    accounts: chart, journals, effectiveDate: "2026-02-01",
    approved: { reportYear: Number(reportEnd.slice(0, 4)), reportEnd, retainedEarnings, profitForYear },
    roles, shareCapitalAccount: 2900, restrictedReserveAccounts: [2940],
  });

  it("cuts at the report's real last day: a December payout after a 30.11 year end is subtracted", () => {
    const journals = [
      makeJournal("2025-06-01", [makePosting(1000, "D", 10000), makePosting(4000, "C", 10000)], { id: 11 }),
      makeJournal("2025-12-10", [
        makePosting(2960, "D", 2000), makePosting(8900, "D", 564.10), makePosting(2650, "C", 2000), makePosting(2656, "C", 564.10),
      ], { id: 12 }),
      makeJournal("2025-12-15", [makePosting(1000, "D", 2564.10), makePosting(4000, "C", 2564.10)], { id: 13 }),
      makeJournal("2026-01-15", [makePosting(1000, "D", 5000), makePosting(4000, "C", 5000)], { id: 14 }),
    ];
    const result = run(journals, "2025-11-30");
    expect(result.holds).toEqual([]);
    expect(result.lg1.ledger_position_at_report_end).toBe(10000);
    expect(result.lg1.approved_report_period_end).toBe("2025-11-30");
    expect(result.lg1.distributions_since_report).toEqual([expect.objectContaining({ journal_id: 12, d: 2000 })]);
    expect(result.lg1.distributable_profit).toBe(8000);
    // The same books cut at 31 December hide the payout inside the report year.
    const calendar = run(journals, "2025-12-31");
    expect(calendar.lg1.ledger_position_at_report_end).toBe(10000);
    expect(calendar.lg1.distributable_profit).toBe(10000);
  });

  it("the boundary opening is the day after the report end", () => {
    const opening = (date: string) => makeJournal(date, [makePosting(1000, "D", 10000), makePosting(2960, "C", 10000)],
      { id: 21, operation_type: "INITIAL" });
    const onBoundary = run([opening("2025-12-01")], "2025-11-30", 10000, 0);
    expect(onBoundary.holds).toEqual([]);
    expect(onBoundary.lg1.ledger_position_at_report_end).toBe(10000);
    expect(onBoundary.lg1.distributions_since_report).toEqual([]);
    const late = run([opening("2026-01-01")], "2025-11-30", 10000, 0);
    expect(late.holds).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "distribution_history_incomplete", boundary_opening_date: "2025-12-01" }),
    ]));
  });

  it("approvedReportEndProblem accepts a report ending before the dividend, at most two calendar years back", () => {
    expect(approvedReportEndProblem("2026-11-30", "2026-12-10")).toBeUndefined();
    expect(approvedReportEndProblem("2026-12-10", "2026-12-10")).toBeDefined();
    expect(approvedReportEndProblem("2024-12-31", "2026-06-01")).toBeUndefined();
    expect(approvedReportEndProblem("2023-12-31", "2026-06-01")).toBeDefined();
    expect(approvedReportEndProblem("2025-12-31", "2026-06-01")).toBeUndefined();
    expect(approvedReportEndProblem("2026-12-31", "2026-06-01")).toBeDefined();
  });
});
