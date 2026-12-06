import { describe, expect, it } from "vitest";
import type { Account, Journal } from "./types/api.js";
import { detectDividendShape, retainedEarningsFloor, shareCapitalAccountsTouched } from "./equity-journal-guard.js";

const account = (id: number, name_est: string, account_type_est: string): Account =>
  ({ id, name_est, account_type_est } as Account);

const chart: Account[] = [
  account(1020, "Pank", "Varad"),
  account(2650, "Dividendivõlg", "Kohustused"),
  account(2655, "Dividendi tulumaksu võlg", "Kohustused"),
  account(2900, "Osakapital või aktsiakapital nimiväärtuses", "Omakapital"),
  account(2950, "Sissemaksmata osakapital", "Omakapital"),
  account(2960, "Eelmiste perioodide jaotamata kasum (kahjum)", "Omakapital"),
  account(2970, "Aruandeaasta kasum (kahjum)", "Omakapital"),
  account(3010, "Müügitulu", "Tulud"),
];

const journal = (id: number, date: string, postings: Array<[number, "D" | "C", number]>, extra: Partial<Journal> = {}): Journal => ({
  id, effective_date: date, registered: true, is_deleted: false,
  postings: postings.map(([accounts_id, type, amount]) => ({ accounts_id, type, amount })),
  ...extra,
} as Journal);

describe("shareCapitalAccountsTouched", () => {
  it("finds 2900 and 2950 by number", () => {
    expect(shareCapitalAccountsTouched([
      { accounts_id: 2950, type: "D", amount: 2500 },
      { accounts_id: 2900, type: "C", amount: 2500 },
    ], chart)).toEqual([2900, 2950]);
  });

  it("finds a renumbered share-capital account by name", () => {
    const custom = [...chart, account(2901, "Osakapital või aktsiakapital nimiväärtuses", "Omakapital")];
    expect(shareCapitalAccountsTouched([{ accounts_id: 2901, type: "C", amount: 1 }], custom)).toEqual([2901]);
  });

  it("ignores ordinary equity and bank postings", () => {
    expect(shareCapitalAccountsTouched([
      { accounts_id: 2970, type: "D", amount: 10 },
      { accounts_id: 2960, type: "C", amount: 10 },
      { accounts_id: 1020, type: "D", amount: 10 },
    ], chart)).toEqual([]);
  });
});

describe("detectDividendShape", () => {
  it("detects D retained earnings / C dividend payable", () => {
    expect(detectDividendShape([
      { accounts_id: 2960, type: "D", amount: 500 },
      { accounts_id: 2650, type: "C", amount: 500 },
    ], chart, "EUR")).toEqual({ equityAccounts: [2960], counterAccounts: [2650], amount: 500, netDecrease: 500, amountUnverified: false });
  });

  it("detects a dividend paid straight from the bank (D 2960 / C 1020)", () => {
    expect(detectDividendShape([
      { accounts_id: 2960, type: "D", amount: 500 },
      { accounts_id: 1020, type: "C", amount: 500 },
    ], chart, "EUR")?.counterAccounts).toEqual([1020]);
  });

  it("does not treat the RIK result entry D 9000 / C 2970 or a reserve transfer as a dividend", () => {
    const reserve = [...chart, { id: 2940, name_est: "Kohustuslik reservkapital", account_type_est: "Omakapital" } as Account];
    expect(detectDividendShape([
      { accounts_id: 9000, type: "D", amount: 1000 },
      { accounts_id: 2970, type: "C", amount: 1000 },
    ], reserve, "EUR")).toBeNull();
    expect(detectDividendShape([
      { accounts_id: 2970, type: "D", amount: 100 },
      { accounts_id: 2940, type: "C", amount: 100 },
    ], reserve, "EUR")).toBeNull();
  });

  it("does not treat the year-end transfer 2970 → 2960 as a dividend", () => {
    expect(detectDividendShape([
      { accounts_id: 2970, type: "D", amount: 1000 },
      { accounts_id: 2960, type: "C", amount: 1000 },
    ], chart, "EUR")).toBeNull();
  });

  it("does not treat a liability payment as a dividend", () => {
    expect(detectDividendShape([
      { accounts_id: 2650, type: "D", amount: 500 },
      { accounts_id: 1020, type: "C", amount: 500 },
    ], chart, "EUR")).toBeNull();
  });

  it("uses base_amount for a foreign journal and flags an unvalued amount", () => {
    expect(detectDividendShape([
      { accounts_id: 2960, type: "D", amount: 100, base_amount: 90 },
      { accounts_id: 2650, type: "C", amount: 100, base_amount: 90 },
    ], chart, "USD")).toMatchObject({ amount: 90, amountUnverified: false });
    expect(detectDividendShape([
      { accounts_id: 2960, type: "D", amount: 100 },
      { accounts_id: 2650, type: "C", amount: 100 },
    ], chart, "USD")).toMatchObject({ amount: 0, amountUnverified: true });
  });
});

describe("detectDividendShape: posting currency (A9)", () => {
  const registered = [journal(1, "2026-01-01", [[2960, "C", 110], [1020, "D", 110]])];
  const gbpDividend = (base_amount?: number) => [
    { accounts_id: 2960, type: "D" as const, amount: 100, cl_currencies_id: "GBP", ...(base_amount !== undefined ? { base_amount } : {}) },
    { accounts_id: 2650, type: "C" as const, amount: 100, cl_currencies_id: "GBP", ...(base_amount !== undefined ? { base_amount } : {}) },
  ];

  it("treats a GBP posting in a EUR journal without base_amount as unvalued", () => {
    expect(detectDividendShape(gbpDividend(), chart, "EUR")).toMatchObject({ amountUnverified: true, netDecrease: 0 });
  });

  it("uses the posting's base_amount: 120 EUR against 110 leaves -10.00", () => {
    const shape = detectDividendShape(gbpDividend(120), chart, "EUR")!;
    expect(shape).toMatchObject({ amount: 120, netDecrease: 120, amountUnverified: false });
    expect(retainedEarningsFloor(registered, chart, "2026-06-12", shape.netDecrease).balance_after).toBe(-10);
  });

  it("passes a GBP posting valued at 100 EUR against 110 (10.00 left)", () => {
    const shape = detectDividendShape(gbpDividend(100), chart, "EUR")!;
    expect(retainedEarningsFloor(registered, chart, "2026-06-12", shape.netDecrease).balance_after).toBe(10);
  });
});

describe("detectDividendShape: net decrease (A10)", () => {
  it("nets a 2970 → 2960 transfer booked with the dividend (500, not 1500)", () => {
    const shape = detectDividendShape([
      { accounts_id: 2970, type: "D", amount: 1000 },
      { accounts_id: 2960, type: "C", amount: 1000 },
      { accounts_id: 2960, type: "D", amount: 500 },
      { accounts_id: 2650, type: "C", amount: 500 },
    ], chart, "EUR")!;
    expect(shape).toMatchObject({ amount: 1500, netDecrease: 500 });
    const registered = [journal(1, "2025-12-31", [[9000, "D", 1000], [2970, "C", 1000]])];
    expect(retainedEarningsFloor(registered, chart, "2026-06-12", shape.netDecrease).balance_after).toBe(500);
  });

  it("keeps a plain 500 dividend at 500 (-84.81 against 415.19)", () => {
    const shape = detectDividendShape([
      { accounts_id: 2960, type: "D", amount: 500 },
      { accounts_id: 2650, type: "C", amount: 500 },
    ], chart, "EUR")!;
    expect(shape.netDecrease).toBe(500);
    const registered = [journal(1, "2025-12-01", [[2960, "C", 415.19], [1020, "D", 415.19]])];
    expect(retainedEarningsFloor(registered, chart, "2026-06-12", shape.netDecrease).balance_after).toBe(-84.81);
  });

  it("gives 0 when the journal also credits 2970 by the same amount", () => {
    expect(detectDividendShape([
      { accounts_id: 2960, type: "D", amount: 500 },
      { accounts_id: 2650, type: "C", amount: 500 },
      { accounts_id: 9000, type: "D", amount: 500 },
      { accounts_id: 2970, type: "C", amount: 500 },
    ], chart, "EUR")?.netDecrease).toBe(0);
  });
});

describe("detectDividendShape: signed (storno) postings (Astra full2 A1)", () => {
  it("reads C 2960 -500 / D 2650 -500 like D 2960 500 / C 2650 500", () => {
    const positive = detectDividendShape([
      { accounts_id: 2960, type: "D", amount: 500 },
      { accounts_id: 2650, type: "C", amount: 500 },
    ], chart, "EUR");
    const storno = detectDividendShape([
      { accounts_id: 2960, type: "C", amount: -500 },
      { accounts_id: 2650, type: "D", amount: -500 },
    ], chart, "EUR");
    expect(storno).toEqual(positive);
    expect(storno).toEqual({ equityAccounts: [2960], counterAccounts: [2650], amount: 500, netDecrease: 500, amountUnverified: false });
  });

  it("reads the side from base_amount's sign on a foreign posting", () => {
    expect(detectDividendShape([
      { accounts_id: 2960, type: "C", amount: -600, base_amount: -500, cl_currencies_id: "USD" },
      { accounts_id: 1020, type: "D", amount: -600, base_amount: -500, cl_currencies_id: "USD" },
    ], chart, "USD")).toMatchObject({ equityAccounts: [2960], counterAccounts: [1020], netDecrease: 500 });
  });

  it("does not match a negative-amount reversal of a dividend (D 2960 -500 / C 2650 -500)", () => {
    expect(detectDividendShape([
      { accounts_id: 2960, type: "D", amount: -500 },
      { accounts_id: 2650, type: "C", amount: -500 },
    ], chart, "EUR")).toBeNull();
  });

  it("still does not match the year-end close D 9000 / C 2970 or D 2970 / C 2960, signed or not", () => {
    for (const sign of [1, -1]) {
      const flip = (t: "D" | "C"): "D" | "C" => (sign < 0 ? (t === "D" ? "C" : "D") : t);
      expect(detectDividendShape([
        { accounts_id: 9000, type: flip("D"), amount: 1000 * sign },
        { accounts_id: 2970, type: flip("C"), amount: 1000 * sign },
      ], chart, "EUR")).toBeNull();
      expect(detectDividendShape([
        { accounts_id: 2970, type: flip("D"), amount: 1000 * sign },
        { accounts_id: 2960, type: flip("C"), amount: 1000 * sign },
      ], chart, "EUR")).toBeNull();
    }
  });

  it("the floor subtracts the storno payout the same as the positive one (-84.81)", () => {
    const shape = detectDividendShape([
      { accounts_id: 2960, type: "C", amount: -500 },
      { accounts_id: 2650, type: "D", amount: -500 },
    ], chart, "EUR")!;
    const registered = [journal(1, "2025-12-01", [[2960, "C", 415.19], [1020, "D", 415.19]])];
    expect(retainedEarningsFloor(registered, chart, "2026-06-12", shape.netDecrease).balance_after).toBe(-84.81);
  });

  it("still finds a negative share-capital posting", () => {
    expect(shareCapitalAccountsTouched([
      { accounts_id: 2900, type: "D", amount: -2500 },
      { accounts_id: 1020, type: "C", amount: -2500 },
    ], chart)).toEqual([2900]);
  });
});

describe("retainedEarningsFloor", () => {
  // Seppo OÜ 2026 shape: opening 21.74, close 11 393.45 (RIK method), dividends 11 000 then 500.
  const journals = [
    journal(1, "2024-12-01", [[2960, "C", 21.74], [1020, "D", 21.74]], { operation_type: "INITIAL" }),
    journal(7, "2025-11-30", [[9000, "D", 11393.45], [2970, "C", 11393.45]]),
    journal(2, "2025-12-01", [[2970, "D", 11393.45], [2960, "C", 11393.45]]),
    journal(3, "2025-12-03", [[2960, "D", 11000], [2650, "C", 11000]]),
    journal(4, "2026-01-01", [[2960, "D", 999], [2650, "C", 999]], { registered: false }),
    journal(5, "2026-01-02", [[2960, "D", 999], [2650, "C", 999]], { is_deleted: true }),
    journal(8, "2026-11-30", [[9000, "D", 15617.18], [2970, "C", 15617.18]]),
    journal(6, "2026-12-01", [[2970, "D", 15617.18], [2960, "C", 15617.18]]),
  ];

  it("reports the overrun of a 500 € dividend on 12.06.2026", () => {
    expect(retainedEarningsFloor(journals, chart, "2026-06-12", 500)).toEqual({
      balance_before: 415.19, dividend: 500, balance_after: -84.81, as_of: "2026-06-12", unverified_journal_ids: [],
    });
  });

  it("ignores drafts, deleted journals and later-dated journals", () => {
    expect(retainedEarningsFloor(journals, chart, "2026-06-12", 0).balance_before).toBe(415.19);
  });

  it("counts the closed year's result while it is still on 2970", () => {
    expect(retainedEarningsFloor(journals, chart, "2026-11-30", 0).balance_before).toBe(16032.37);
  });

  it("leaves out and names a historical foreign posting without base_amount", () => {
    const foreign = journal(9, "2026-01-05", [[2960, "C", 1000], [1020, "D", 1000]], { cl_currencies_id: "USD" });
    const floor = retainedEarningsFloor([...journals, foreign], chart, "2026-06-12", 0);
    expect(floor.balance_before).toBe(415.19);
    expect(floor.unverified_journal_ids).toEqual([9]);
  });

  it("passes a dividend within retained earnings", () => {
    expect(retainedEarningsFloor(journals, chart, "2026-12-04", 12000).balance_after).toBe(4032.37);
  });
});
