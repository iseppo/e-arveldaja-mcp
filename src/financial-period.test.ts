import { describe, expect, it } from "vitest";
import { makeJournal, makePosting } from "./__fixtures__/accounting.js";
import {
  FinancialPeriodError, anniversary, dayAfter, dayBefore, defaultStartFor, earliestStartFor, isMonthEnd, nativeClosePeriods,
  nativePeriodEvidence, nonCalendarPeriods, resolveFinancialPeriod, resolveReportFinancialPeriod, shiftMonths, unreadableCloses,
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
  it("distinguishes opening capital from prior activity in a short first year", () => {
    const first = (id: number) => resolveReportFinancialPeriod({ year: 2025, accounts,
      periodStart: "2025-05-01", periodEnd: "2025-12-31",
      journals: [makeJournal("2025-05-01", [makePosting(1020,"D",100),makePosting(id,"C",100)], {operation_type:"INITIAL"})] });
    for (const id of [2960,2970,3100,5990,9000]) expect(codeOf(()=>first(id))).toBe("short_first_period_conflict");
    expect(first(2900).from).toBe("2025-05-01");
  });
  it.each([undefined, "2026-12-31"])("refuses a calendar period overlapping a registered close (end %s)", periodEnd => {
    const closed = titled("Lõpetamine (periood: 01.01.2025-31.12.2025)", { operation_type: "YEAR_CLOSING" });
    const run = (journal: Journal, periodStart = "2025-10-01") =>
      resolveFinancialPeriod({ year: 2026, periodStart, periodEnd, journals: [journal], accounts });
    expect(codeOf(() => run(closed))).toBe("financial_period_overlaps_native_close");
    expect(codeOf(() => run(titled("")))).toBe("financial_period_contains_close");
    expect(codeOf(() => run(titled("", {
      document_number: "YECL-2025", postings: [makePosting(3100, "D", 10), makePosting(2970, "C", 10)],
    })))).toBe("financial_period_contains_close");
    expect(run(closed, "2026-01-01").from).toBe("2026-01-01");
    expect(run({ ...closed, registered: false }).from).toBe("2025-10-01");
  });

  it("only accepts a posted P&L close for a legacy YECL number", () => {
    const legacy = (account: number) => makeJournal("2024-12-31", [makePosting(account, "D", 10), makePosting(2970, "C", 10)], { document_number: "YECL-2024" });
    expect(codeOf(() => resolve([dec2024Expense, legacy(1020)]))).toBe("financial_period_start_required");
    expect(resolve([dec2024Expense, legacy(3100)]).source).toBe("calendar");
  });

  it.each([
    makeJournal("2024-12-31", [makePosting(9000, "D", 10), makePosting(2970, "C", 10)], { id: 2, registered: false, document_number: "YEC-RESULT-2024" }),
    makeJournal("2024-12-31", [], { id: 2, registered: true, document_number: "YEC-RESULT-2024" }),
    makeJournal("2025-01-03", [makePosting(2970, "D", 0), makePosting(2960, "C", 0)], { id: 2, registered: true }),
  ])("keeps the long first-year refusal for inconclusive calendar closes %j", journal => {
    expect(codeOf(() => resolve([dec2024Expense, journal]))).toBe("financial_period_start_required");
  });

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

  it("does not continue a pattern past a later close whose period it cannot read", () => {
    const native = (id: number, day: string, title: string) => makeJournal(day, [], { id, title, operation_type: "YEAR_CLOSING" });
    const june = native(1, "2024-06-30", "Lõpetamine (periood: 01.07.2023-30.06.2024)");
    const later = native(2, "2025-12-31", "Lõpetamine (periood: 01.07.2024 kuni 31.12.2025)");
    expect(resolve([june], undefined, 2026)).toEqual({ from: "2025-07-01", to: "2026-06-30", source: "native_pattern" });
    expect(codeOf(() => resolve([june, later], undefined, 2026))).toBe("financial_period_end_required");
    expect(resolveFinancialPeriod({ year: 2026, periodStart: "2026-01-01", periodEnd: "2026-12-31", journals: [june, later], accounts }))
      .toMatchObject({ from: "2026-01-01", to: "2026-12-31" });
    // An unreadable close on the pattern's own day does not contradict it.
    expect(resolve([june, native(2, "2025-06-30", "Lõpetamine")], undefined, 2026).from).toBe("2025-07-01");
    // The year before the unreadable close still follows the pattern, and a readable title settles it.
    expect(resolve([june, later]).to).toBe("2025-06-30");
    expect(resolve([june, { ...later, title: "Lõpetamine (periood: 01.07.2024-31.12.2025)" }], undefined, 2026).from).toBe("2026-01-01");
  });

  it("names only a later native or period-titled close as unreadable", () => {
    const native = (id: number, day: string, title: string) => makeJournal(day, [], { id, title, operation_type: "YEAR_CLOSING" });
    const closed = native(1, "2025-06-30", "Lõpetamine (periood: 01.07.2024-30.06.2025)");
    const ids = (journals: Journal[]) => unreadableCloses(journals, accounts).map(j => j.id);
    expect(ids([closed, native(2, "2024-06-30", "Lõpetamine")])).toEqual([]);
    expect(ids([closed, native(2, "2026-06-30", "Lõpetamine")])).toEqual([2]);
    expect(ids([titled("Tulemus (periood: 2025)")])).toEqual([2]);
    for (const title of ["Tulemus (periood 01.07.2024-30.06.2025)", "Tulemus (periood : 01.07.2024-30.06.2025)", "Tulemus (aruandeperiood: 1.07.2024-30.06.2025)"]) expect(ids([titled(title)])).toEqual([2]);
    expect(ids([titled("Aruandeaasta 2025 tulemuse kandmine eelmiste perioodide jaotamata kasumisse")])).toEqual([]);
    expect(ids([titled("Tulemus"), { ...native(3, "2025-06-30", "Lõpetamine"), registered: false }])).toEqual([]);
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

describe("resolveFinancialPeriod, non-calendar financial year (B2.2)", () => {
  it("protects adjacent dates but allows explicit periods after an intervening year-end change", () => {
    expect(codeOf(() => run([closeNov2025], 2026, { periodStart: "2026-01-01", periodEnd: "2026-12-31" })))
      .toBe("financial_period_gap_after_native_close");
    expect(run([closeNov2025], 2028, { periodEnd: "2028-11-30" }).from).toBe("2027-12-01");
    // The intervening 2026 year may already include December 2026.
    expect(run([closeNov2025], 2027, { periodStart: "2027-01-01", periodEnd: "2027-12-31" }))
      .toEqual({ from: "2027-01-01", to: "2027-12-31", source: "period_end" });
    expect(() => run([closeNov2025], 2027, { periodEnd: "2027-12-31" }))
      .toThrow(expect.objectContaining({ hint: expect.not.stringContaining("period_start=2026-12-01") }));
    expect(codeOf(() => run([closeNov2025], 2028, { periodEnd: "2028-12-31" })))
      .toBe("financial_period_gap_after_native_close");
  });

  const closeNov2025 = makeJournal("2025-11-30", [makePosting(9000, "D", 30000), makePosting(2970, "C", 30000)],
    { id: 20, title: "Majandusaasta lõpetamine (periood: 01.12.2024-30.11.2025)" });
  const run = (journals: Journal[], year: number, periods: { periodStart?: string; periodEnd?: string } = {}) =>
    resolveFinancialPeriod({ year, journals, accounts, ...periods });

  const priorRevenue = makeJournal("2025-10-10", [makePosting(1020, "D", 120), makePosting(3100, "C", 120)]);
  it("requires a real posted result on the prior non-calendar closing date", () => {
    const period = (amount: number) => run([priorRevenue,
      makeJournal("2025-11-30", [makePosting(9000, "D", amount), makePosting(2970, "C", amount)]),
    ], 2026, { periodEnd: "2026-11-30" });
    expect(codeOf(() => period(0))).toBe("financial_period_start_required");
    expect(period(120).from).toBe("2025-12-01");
  });
  const retained = makeJournal("2026-02-15", [makePosting(2970, "D", 120), makePosting(2960, "C", 120)],
    { document_number: "YEC-RETAINED-2025" });
  it.each([
    retained,
    { ...retained, document_number: undefined },
    { ...retained, effective_date: "2025-12-01", document_number: "manual", postings: [makePosting(2970, "D", 120), makePosting(2940, "C", 120)] },
  ])("recognizes a prior result transferred during a non-calendar year (%j)", transfer => {
    expect(run([priorRevenue, transfer], 2026, { periodEnd: "2026-11-30" }))
      .toEqual({ from: "2025-12-01", to: "2026-11-30", source: "period_end" });
  });

  it.each([
    { registered: false }, { is_deleted: true }, { operation_type: "INITIAL" },
    { document_number: "YEC-RETAINED-2026" }, { document_number: "YEC-RESULT-2025" },
    { effective_date: "2026-12-01" }, { effective_date: "2026-11-30", document_number: undefined },
    { postings: [makePosting(2970, "D", 120), makePosting(1020, "C", 120)] },
    { postings: [makePosting(2970, "D", 0), makePosting(2960, "C", 0)] },
    { postings: [makePosting(2970, "D", 120), makePosting(2960, "C", 12)] },
    { cl_currencies_id: "USD" },
  ] satisfies Partial<Journal>[])("keeps the first-year question for inconclusive transfers (%j)", override => {
    expect(codeOf(() => run([priorRevenue, { ...retained, ...override }], 2026, { periodEnd: "2026-11-30" })))
      .toBe("financial_period_start_required");
  });

  it("only values prior foreign postings when they could belong to a long first year", () => {
    const revenue = makeJournal("2025-10-10", [makePosting(1020, "D", 120), makePosting(3100, "C", 120)],
      { id: 21, cl_currencies_id: "USD" });
    const periods = { periodEnd: "2026-11-30" };
    const expected = { from: "2025-12-01", to: "2026-11-30", source: "period_end" };
    expect(() => run([revenue], 2026, periods)).toThrow(/posting_eur_amount_unverified/);
    expect(run([revenue, closeNov2025], 2026, periods)).toEqual(expected);
    expect(run([revenue, { ...closeNov2025, title: undefined }], 2026, periods)).toEqual(expected);
    expect(run([revenue, dec2024Expense], 2026, periods)).toEqual(expected);
  });

  it("takes the native period, then its pattern for later years", () => {
    expect(run([closeNov2025], 2025)).toEqual({ from: "2024-12-01", to: "2025-11-30", source: "native_close" });
    expect(run([closeNov2025], 2026)).toEqual({ from: "2025-12-01", to: "2026-11-30", source: "native_pattern" });
    expect(run([closeNov2025], 2027)).toEqual({ from: "2026-12-01", to: "2027-11-30", source: "native_pattern" });
  });

  it("continues calendar years after a latest native close ending 31.12 (Fable A3)", () => {
    const close = (id: number, date: string, period: string) => makeJournal(date, [makePosting(9000, "D", 1), makePosting(2970, "C", 1)],
      { id, title: `Aruandeperioodi tulemuse kinnitamine (periood: ${period})`, operation_type: "YEAR_CLOSING" } as Partial<Journal>);
    const journals = [
      close(31, "2020-06-30", "01.07.2019-30.06.2020"),
      close(32, "2021-12-31", "01.07.2020-31.12.2021"),
      close(33, "2022-12-31", "01.01.2022-31.12.2022"),
      close(34, "2023-12-31", "01.01.2023-31.12.2023"),
    ];
    expect(run(journals, 2023)).toEqual({ from: "2023-01-01", to: "2023-12-31", source: "native_close" });
    expect(run(journals, 2024)).toEqual({ from: "2024-01-01", to: "2024-12-31", source: "native_pattern" });
    expect(run(journals, 2025)).toEqual({ from: "2025-01-01", to: "2025-12-31", source: "native_pattern" });
    expect(codeOf(() => run(journals, 2024, { periodStart: "2023-07-01" }))).toBe("period_start_conflicts_native_close");
  });

  it("never guesses a year before the first non-calendar close", () => {
    expect(codeOf(() => run([closeNov2025], 2024))).toBe("financial_period_end_required");
    expect(run([closeNov2025], 2024, { periodEnd: "2024-11-30" })).toEqual({ from: "2023-12-01", to: "2024-11-30", source: "period_end" });
  });

  it("the native period wins over a different period_end or period_start", () => {
    expect(codeOf(() => run([closeNov2025], 2025, { periodEnd: "2025-12-31" }))).toBe("period_start_conflicts_native_close");
    expect(codeOf(() => run([closeNov2025], 2025, { periodStart: "2025-01-01" }))).toBe("period_start_conflicts_native_close");
    expect(codeOf(() => run([closeNov2025], 2026, { periodStart: "2026-01-01" }))).toBe("period_start_conflicts_native_close");
  });

  it("refuses an explicit period that overlaps a native one, or ends in another year", () => {
    expect(codeOf(() => run([closeNov2025], 2026, { periodEnd: "2026-06-30", periodStart: "2025-07-01" }))).toBe("financial_period_overlaps_native_close");
    expect(codeOf(() => run([closeNov2025], 2026, { periodEnd: "2027-11-30" }))).toBe("period_end_out_of_range");
    expect(codeOf(() => run([closeNov2025], 2026, { periodEnd: "2026-02-30" }))).toBe("period_end_invalid");
  });

  it("calendar books: a 31.12 period_end changes nothing", () => {
    expect(run([dec2024Expense], 2025, { periodEnd: "2025-12-31", periodStart: "2024-07-01" }))
      .toEqual(run([dec2024Expense], 2025, { periodStart: "2024-07-01" }));
    expect(run([], 2025, { periodEnd: "2025-12-31" })).toEqual({ from: "2025-01-01", to: "2025-12-31", source: "calendar" });
  });

  it("calendar books switching year end: a short year is refused, a hand close inside the stated year too", () => {
    expect(codeOf(() => run([], 2026, { periodEnd: "2026-06-30", periodStart: "2026-01-01" }))).toBe("period_start_out_of_range");
    const handClose = makeJournal("2025-12-31", [makePosting(9000, "D", 5), makePosting(2970, "C", 5)], { id: 21 });
    expect(codeOf(() => run([handClose], 2026, { periodEnd: "2026-06-30" }))).toBe("financial_period_contains_close");
    expect(run([], 2026, { periodEnd: "2026-06-30" })).toEqual({ from: "2025-07-01", to: "2026-06-30", source: "period_end" });
  });

  it("a draft, deleted or accrual-shaped journal with a non-calendar title leaves calendar behaviour", () => {
    const accrual = makeJournal("2025-11-30", [makePosting(5990, "D", 1), makePosting(1020, "C", 1)],
      { id: 22, title: closeNov2025.title });
    for (const journal of [{ ...closeNov2025, registered: false }, { ...closeNov2025, is_deleted: true }, accrual]) {
      expect(run([journal], 2025)).toEqual({ from: "2025-01-01", to: "2025-12-31", source: "calendar" });
    }
  });

  it("a calendar long first year from a native title keeps the calendar resolver (Seppo AI shape)", () => {
    const longFirst = titled("Aruandeperioodi tulemuse kinnitamine (periood: 12.12.2024-31.12.2025)", { operation_type: "YEAR_CLOSING" });
    expect(run([dec2024Expense, longFirst], 2025)).toEqual({ from: "2024-12-12", to: "2025-12-31", source: "native_close" });
    expect(codeOf(() => run([dec2024Expense, longFirst], 2024))).toBe("financial_period_year_inside_longer_period");
  });
});
