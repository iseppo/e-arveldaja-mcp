import { describe, expect, it } from "vitest";
import { makeJournal, makePosting } from "./__fixtures__/accounting.js";
import {
  FinancialPeriodError, anniversary, dayAfter, dayBefore, defaultStartFor, earliestStartFor, isMonthEnd, nativeClosePeriods,
  nativePeriodEvidence, nonCalendarPeriods, resolveFinancialPeriod, shiftMonths,
} from "./financial-period.js";
import type { Journal } from "./types/api.js";

const accounts = { calculatedResult: 9000, currentYearProfit: 2970, retainedEarnings: 2960, reserves: [2940], profitAndLoss: new Set([3100, 5990]) };
const dec2024Expense = makeJournal("2024-12-20", [makePosting(5990, "D", 333.86), makePosting(1020, "C", 333.86)], { id: 1 });
const titled = (title: string, overrides: Partial<Journal> = {}) =>
  makeJournal("2025-12-31", [makePosting(9000, "D", 1), makePosting(2970, "C", 1)], { id: 2, title, ...overrides });
const resolve = (journals: Journal[], periodStart?: string, year = 2025) =>
  resolveFinancialPeriod({ year, periodStart, journals, accounts });
const codeOf = (fn: () => unknown) => {
  try { fn(); } catch (error) { return error instanceof FinancialPeriodError ? error.error_code : String(error); }
  return null;
};

describe("resolveFinancialPeriod", () => {
  it("parses native period titles strictly and only from registered, non-deleted journals", () => {
    expect(nativePeriodEvidence([titled("Tulemus (periood: 12.12.2024-31.12.2025)")], accounts)).toEqual([{ journal_id: 2, from: "2024-12-12", to: "2025-12-31" }]);
    expect(nativePeriodEvidence([titled("Tulemus (periood: 31.02.2024-31.12.2025)")], accounts)).toEqual([]);
    expect(nativePeriodEvidence([titled("Tulemus (periood: 12.12.2026-31.12.2025)")], accounts)).toEqual([]);
    expect(nativePeriodEvidence([titled("Tulemus (periood: 12.12.2024-31.12.2025)", { registered: false })], accounts)).toEqual([]);
    expect(nativePeriodEvidence([titled("Tulemus (periood: 12.12.2024-31.12.2025)", { is_deleted: true })], accounts)).toEqual([]);
  });

  it("only close-shaped journals with a possible financial-year period are evidence", () => {
    const accrual = makeJournal("2025-12-31", [makePosting(5990, "D", 1), makePosting(1020, "C", 1)],
      { id: 5, title: "Viitvõlg (periood: 12.12.2024-31.12.2025)" });
    expect(nativePeriodEvidence([accrual], accounts)).toEqual([]);
    const transfer = makeJournal("2026-01-01", [makePosting(2970, "D", 1), makePosting(2960, "C", 1)],
      { id: 6, title: "Tulemuse sulgemiskanne (periood: 12.12.2024-31.12.2025)" });
    expect(nativePeriodEvidence([transfer], accounts)).toEqual([{ journal_id: 6, from: "2024-12-12", to: "2025-12-31" }]);
    // Not ending 31.12, or more than 18 months: ignored. 18 months and a short first year count.
    for (const period of ["01.07.2025-30.06.2026", "30.06.2024-31.12.2025"]) {
      expect(nativePeriodEvidence([titled(`Tulemus (periood: ${period})`)], accounts)).toEqual([]);
    }
    expect(nativePeriodEvidence([titled("Tulemus (periood: 01.07.2024-31.12.2025)")], accounts)).toHaveLength(1);
    expect(resolve([titled("Tulemus (periood: 15.03.2025-31.12.2025)")])).toEqual({ from: "2025-03-15", to: "2025-12-31", source: "native_close" });
  });

  it("an earlier year's 2970 → 2960 transfer on any day of the following year counts as an earlier close", () => {
    const lateTransfer = makeJournal("2025-06-30", [makePosting(2970, "D", 5), makePosting(2960, "C", 5)], { id: 7 });
    expect(resolve([dec2024Expense, lateTransfer]).source).toBe("calendar");
  });

  it("a draft native title is no evidence: the long first year still needs period_start", () => {
    expect(codeOf(() => resolve([dec2024Expense, titled("Tulemus (periood: 12.12.2024-31.12.2025)", { registered: false })])))
      .toBe("financial_period_start_required");
    expect(resolve([dec2024Expense, titled("Tulemus (periood: 12.12.2024-31.12.2025)")])).toEqual({ from: "2024-12-12", to: "2025-12-31", source: "native_close" });
  });

  it("calendar when no P&L precedes the year; draft or INITIAL P&L before 1 January does not prompt", () => {
    expect(resolve([])).toEqual({ from: "2025-01-01", to: "2025-12-31", source: "calendar" });
    expect(resolve([{ ...dec2024Expense, registered: false }]).source).toBe("calendar");
    expect(resolve([{ ...dec2024Expense, operation_type: "INITIAL" }]).source).toBe("calendar");
  });

  it("an earlier native period or an MCP-numbered earlier close means the earlier year is closed", () => {
    // Result-entry shaped but off-date, so only the native title says 2024 was closed.
    const earlierNative = makeJournal("2025-01-15", [makePosting(9000, "D", 1), makePosting(2970, "C", 1)],
      { id: 3, title: "Aruandeperioodi tulemuse kinnitamine (periood: 01.07.2024-31.12.2024)" });
    expect(resolve([dec2024Expense, earlierNative]).source).toBe("calendar");
    const numbered = makeJournal("2025-03-01", [makePosting(2970, "D", 1), makePosting(2960, "C", 1)], { id: 4, document_number: "YEC-RETAINED-2024" });
    expect(resolve([dec2024Expense, numbered]).source).toBe("calendar");
  });

  it("accepts period_start 18 months back (1 July) and on 1 January, not one day outside", () => {
    expect(resolve([dec2024Expense], "2024-07-01")).toEqual({ from: "2024-07-01", to: "2025-12-31", source: "period_start" });
    expect(resolve([dec2024Expense], "2025-01-01").from).toBe("2025-01-01");
    expect(codeOf(() => resolve([], "2024-06-30"))).toBe("period_start_out_of_range");
    expect(codeOf(() => resolve([], "2025-01-02"))).toBe("period_start_out_of_range");
  });

  it("dayBefore crosses month and year boundaries", () => {
    expect(dayBefore("2024-12-12")).toBe("2024-12-11");
    expect(dayBefore("2025-01-01")).toBe("2024-12-31");
    expect(dayBefore("2024-03-01")).toBe("2024-02-29");
  });
});

describe("non-calendar financial year helpers (B2.1)", () => {
  it("shifts months with the day clamped, and moves a year end to another year", () => {
    expect(shiftMonths("2026-12-01", -18)).toBe("2025-06-01");
    expect(shiftMonths("2025-03-31", -1)).toBe("2025-02-28");
    expect(shiftMonths("2025-12-01", 12)).toBe("2026-12-01");
    expect(anniversary("2024-02-29", 2025)).toBe("2025-02-28");
    expect(anniversary("2025-02-28", 2024)).toBe("2024-02-29");
    expect(anniversary("2025-11-30", 2026)).toBe("2026-11-30");
    expect(anniversary("2025-06-15", 2026)).toBe("2026-06-15");
    expect(isMonthEnd("2025-11-30")).toBe(true);
    expect(isMonthEnd("2025-12-01")).toBe(false);
    expect(dayAfter("2025-11-30")).toBe("2025-12-01");
    expect(dayAfter("2025-12-31")).toBe("2026-01-01");
  });

  it("gives the present 31 December bounds for a calendar year end", () => {
    expect(earliestStartFor("2025-12-31")).toBe("2024-07-01");
    expect(defaultStartFor("2025-12-31")).toBe("2025-01-01");
    expect(earliestStartFor("2025-11-30")).toBe("2024-06-01");
    expect(defaultStartFor("2025-11-30")).toBe("2024-12-01");
  });

  it("reads non-calendar periods from close titles, at most 18 months long", () => {
    const close = (title: string, overrides: Partial<Journal> = {}) =>
      makeJournal("2025-11-30", [makePosting(9000, "D", 1), makePosting(2970, "C", 1)], { id: 9, title, ...overrides });
    expect(nativeClosePeriods([close("Majandusaasta lõpetamine (periood: 01.12.2024-30.11.2025)")], accounts))
      .toEqual([{ journal_id: 9, from: "2024-12-01", to: "2025-11-30" }]);
    expect(nativeClosePeriods([close("Majandusaasta lõpetamine (periood: 01.05.2024-30.11.2025)")], accounts)).toEqual([]);
    expect(nativeClosePeriods([close("Majandusaasta lõpetamine (periood: 01.06.2024-30.11.2025)")], accounts)).toHaveLength(1);
    expect(nonCalendarPeriods([close("Majandusaasta lõpetamine (periood: 01.12.2024-30.11.2025)")], accounts)).toHaveLength(1);
    expect(nativePeriodEvidence([close("Majandusaasta lõpetamine (periood: 01.12.2024-30.11.2025)")], accounts)).toEqual([]);
  });

  it("counts e-arveldaja's own YEAR_CLOSING journal whatever its postings, never an accrual with the same title", () => {
    const title = "Aruandeperioodi tulemuse parandamine (periood: 01.12.2025-30.11.2026)";
    const reversed = makeJournal("2026-11-30", [makePosting(2970, "D", 96447.37), makePosting(9000, "C", 96447.37)],
      { id: 30108074, title, operation_type: "YEAR_CLOSING" });
    const otherAccounts = makeJournal("2026-11-30", [makePosting(5990, "D", 1), makePosting(1020, "C", 1)],
      { id: 11, title, operation_type: "YEAR_CLOSING" });
    const accrual = makeJournal("2026-11-30", [makePosting(5990, "D", 1), makePosting(1020, "C", 1)],
      { id: 12, title, operation_type: "ENTRY" });
    expect(nonCalendarPeriods([reversed], accounts)).toEqual([{ journal_id: 30108074, from: "2025-12-01", to: "2026-11-30" }]);
    expect(nonCalendarPeriods([otherAccounts], accounts)).toHaveLength(1);
    expect(nonCalendarPeriods([accrual], accounts)).toEqual([]);
    expect(nonCalendarPeriods([{ ...reversed, registered: false }], accounts)).toEqual([]);
  });
});
