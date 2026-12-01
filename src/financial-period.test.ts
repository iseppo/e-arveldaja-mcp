import { describe, expect, it } from "vitest";
import { makeJournal, makePosting } from "./__fixtures__/accounting.js";
import { FinancialPeriodError, dayBefore, nativePeriodEvidence, resolveFinancialPeriod } from "./financial-period.js";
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
