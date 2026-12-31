import type { Journal, Posting } from "./types/api.js";
import { eurGross, roundMoney } from "./money.js";
import { isOpeningBalanceJournal } from "./opening-balance-journal.js";
import { verifiedPostingEurAmount } from "./tools/financial-statements.js";
import {
  isResultEntryShape,
  isRetainedTransferShape,
  isYearEndClosingJournal,
  yearEndTransferDocumentNumber,
} from "./year-end-closing-journal.js";

// The financial year closed by `year` is named by the calendar year it ends in.
// Usually it is the calendar year; a company's FIRST financial year may be
// longer (ÄS / RPS: up to 18 months), e.g. 12.12.2024–31.12.2025. e-arveldaja's
// own year-end close names the period in its journal titles
// ("… (periood: 12.12.2024-31.12.2025)"), which is the native evidence. A
// financial year that does not end on 31 December (e.g. 1.12–30.11) is taken
// from those titles, the pattern of the latest such close, or `period_end`.

export type FinancialPeriodSource = "native_close" | "native_pattern" | "period_start" | "period_end" | "calendar";

export interface FinancialPeriod {
  from: string;
  to: string;
  source: FinancialPeriodSource;
}

export interface FinancialPeriodAccounts {
  calculatedResult: number;
  currentYearProfit: number;
  retainedEarnings: number;
  reserves: number[];
  /** Revenue/expense account ids except 9000. */
  profitAndLoss: ReadonlySet<number>;
}

/** Refusal raised when the period cannot be settled; fields become the tool error payload. */
export class FinancialPeriodError extends Error {
  readonly error_code: string;
  readonly details: Record<string, unknown>;
  readonly hint: string;
  readonly note = "Nothing was written.";

  constructor(errorCode: string, message: string, details: Record<string, unknown>, hint: string) {
    super(message);
    this.name = "FinancialPeriodError";
    this.error_code = errorCode;
    this.details = details;
    this.hint = hint;
  }
}

const MAX_PERIOD_MONTHS = 18;
const NATIVE_PERIOD = /periood:\s*(\d{2})\.(\d{2})\.(\d{4})\s*-\s*(\d{2})\.(\d{2})\.(\d{4})/giu;

function isoDate(day: string, month: string, year: string): string | null {
  const iso = `${year}-${month}-${day}`;
  const parsed = new Date(`${iso}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === iso ? iso : null;
}

/** Strict YYYY-MM-DD calendar date. */
export function isIsoCalendarDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  return match !== null && isoDate(match[3]!, match[2]!, match[1]!) !== null;
}

/** Earliest allowed start of an 18-month financial year ending 31.12.`year`. */
function earliestPeriodStart(year: number): string {
  return `${year - 1}-07-01`;
}

/** The day before an ISO date. */
export function dayBefore(iso: string): string {
  const date = new Date(`${iso}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() - 1);
  return date.toISOString().slice(0, 10);
}

/** The day after an ISO date. */
export function dayAfter(iso: string): string {
  const date = new Date(`${iso}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().slice(0, 10);
}

function lastDayOfMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** Shift an ISO date by `months` (UTC); the day is clamped to the target month's last day. */
export function shiftMonths(iso: string, months: number): string {
  const year = Number(iso.slice(0, 4));
  const month = Number(iso.slice(5, 7)) - 1 + months;
  const targetYear = year + Math.floor(month / 12);
  const targetMonth = ((month % 12) + 12) % 12 + 1;
  const day = Math.min(Number(iso.slice(8, 10)), lastDayOfMonth(targetYear, targetMonth));
  return `${targetYear}-${String(targetMonth).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** True when the ISO date is the last day of its month. */
export function isMonthEnd(iso: string): boolean {
  return Number(iso.slice(8, 10)) === lastDayOfMonth(Number(iso.slice(0, 4)), Number(iso.slice(5, 7)));
}

/** `end` moved to `year`: a month end stays a month end (29.02 → 28.02), any other day keeps its MM-DD. */
export function anniversary(end: string, year: number): string {
  const month = Number(end.slice(5, 7));
  const day = isMonthEnd(end) ? lastDayOfMonth(year, month) : Math.min(Number(end.slice(8, 10)), lastDayOfMonth(year, month));
  return `${year}-${end.slice(5, 7)}-${String(day).padStart(2, "0")}`;
}

/** Earliest allowed start of a financial year ending `end` (18 months). For YYYY-12-31: (YYYY−1)-07-01. */
export function earliestStartFor(end: string): string {
  return shiftMonths(dayAfter(end), -MAX_PERIOD_MONTHS);
}

/** Start of a 12-month financial year ending `end`. For YYYY-12-31: YYYY-01-01. */
export function defaultStartFor(end: string): string {
  return shiftMonths(dayAfter(end), -12);
}

interface NativePeriodEvidence {
  journal_id: number | null;
  from: string;
  to: string;
}

/**
 * Financial periods named by e-arveldaja's native year-end close: the title
 * "periood: DD.MM.YYYY-DD.MM.YYYY" of a registered, non-deleted journal that
 * is e-arveldaja's own `YEAR_CLOSING` operation (any postings: its correction
 * entry may run D 2970 / C 9000) or is itself close-shaped (9000 ↔ 2970 result
 * entry, 2970 → 2960/reserve transfer or a legacy YECL close). Other journals
 * (accruals, insurance, rent) name periods too and are never evidence. A
 * period longer than 18 months is ignored. A SHORT native first year (start
 * later than 12 months before the end, company founded mid-year) is
 * legitimate: it proves that earlier year closed.
 */
export function nativeClosePeriods(journals: Journal[], accounts: FinancialPeriodAccounts): NativePeriodEvidence[] {
  const evidence: NativePeriodEvidence[] = [];
  for (const journal of journals) {
    if (!isPostedClose(journal, accounts)) continue;
    for (const match of (journal.title ?? "").matchAll(NATIVE_PERIOD)) {
      const from = isoDate(match[1]!, match[2]!, match[3]!);
      const to = isoDate(match[4]!, match[5]!, match[6]!);
      if (from === null || to === null) continue;
      if (from > to || from < earliestStartFor(to)) continue;
      evidence.push({ journal_id: journal.id ?? null, from, to });
    }
  }
  return evidence;
}

function isPostedClose(journal: Journal, accounts: FinancialPeriodAccounts): boolean {
  if (journal.is_deleted || journal.registered !== true || isOpeningBalanceJournal(journal)) return false;
  // Only the native operation is authoritative by itself. A manual number
  // or title still needs a balanced, non-zero movement of the result.
  return journal.operation_type === "YEAR_CLOSING" ||
    (isResultEntryShape(journal, accounts) && movesPostedResult(journal, accounts)) ||
    isPostedResultTransfer(journal, accounts) ||
    isPostedLegacyClose(journal, Number(journal.effective_date?.slice(0, 4)), accounts);
}

/** Native closes, and closes titled with a "periood", later than every readable period: their financial years are unknown. */
export function unreadableCloses(journals: Journal[], accounts: FinancialPeriodAccounts): Journal[] {
  const readable = nativeClosePeriods(journals, accounts);
  const last = readable.map((period) => period.to).sort().at(-1) ?? "";
  return journals.filter((journal) => isPostedClose(journal, accounts) && !readable.some((period) => period.journal_id === journal.id) &&
    (journal.operation_type === "YEAR_CLOSING" || /periood\b/iu.test(journal.title ?? "")) && (journal.effective_date ?? "") > last);
}

/**
 * Native periods of a financial year ending 31 December. A period not ending
 * 31.12 is a non-calendar financial year (`nonCalendarPeriods`).
 */
export function nativePeriodEvidence(journals: Journal[], accounts: FinancialPeriodAccounts): NativePeriodEvidence[] {
  return nativeClosePeriods(journals, accounts).filter((period) => period.to.endsWith("-12-31"));
}

/**
 * Native periods whose financial year does NOT end on 31 December: the one
 * anchor for non-calendar financial years (year-end close, annual report and
 * the dividend report-end hold).
 */
export function nonCalendarPeriods(journals: Journal[], accounts: FinancialPeriodAccounts): NativePeriodEvidence[] {
  return nativeClosePeriods(journals, accounts).filter((period) => !period.to.endsWith("-12-31"));
}

function describeEvidence(evidence: NativePeriodEvidence[]): Array<{ journal_id: number | null; from: string; to: string }> {
  return evidence.map(({ journal_id, from, to }) => ({ journal_id, from, to }));
}

const YEC_NUMBER = /^YEC-(?:RESULT|RETAINED)-(\d{4})$/u;

/** True when the books show a year-end close (RIK entries, legacy YECL, MCP numbers) of a year before `year`. */
function hasEarlierYearClose(journals: Journal[], year: number, ids: FinancialPeriodAccounts): boolean {
  return journals.some((journal) => {
    if (journal.is_deleted || journal.registered !== true || isOpeningBalanceJournal(journal) || !isIsoCalendarDate(journal.effective_date)) return false;
    const numbered = YEC_NUMBER.exec(journal.document_number ?? "");
    if (numbered && Number(numbered[1]) >= year) return false;
    const journalYear = Number(journal.effective_date?.slice(0, 4));
    if (!Number.isInteger(journalYear)) return false;
    // An earlier year's 2970 → 2960/reserve transfer may be booked on any day
    // of the following year (up to and including `year`).
    if (numbered && journal.document_number?.startsWith("YEC-RESULT-")) {
      return journalYear === Number(numbered[1]) && journal.effective_date.endsWith("-12-31") &&
        isResultEntryShape(journal, ids) && movesPostedResult(journal, ids);
    }
    if (numbered) return journalYear <= year && isPostedResultTransfer(journal, ids);
    return (journalYear < year && journal.effective_date.endsWith("-12-31") &&
        isResultEntryShape(journal, ids) && movesPostedResult(journal, ids)) ||
      (journalYear <= year && isPostedResultTransfer(journal, ids)) ||
      (journalYear < year && isPostedLegacyClose(journal, journalYear, ids));
  });
}

/**
 * Resolve the financial period closed by `year` (always ending `year`-12-31):
 * (a) native e-arveldaja close titles naming a period ending 31.12.`year`;
 * (b) the caller's `periodStart` (must agree with native evidence);
 * (c) otherwise the calendar year — unless registered revenue/expense postings
 *     before 1 January with no earlier close look like a long first year, which
 *     needs the owner's `period_start` (refused, never guessed).
 */
export function resolveFinancialPeriod(input: {
  year: number;
  periodStart?: string;
  periodEnd?: string;
  journals: Journal[];
  accounts: FinancialPeriodAccounts;
}): FinancialPeriod {
  const { year, periodStart, periodEnd, journals, accounts } = input;
  const yearStart = `${year}-01-01`;
  const yearEnd = `${year}-12-31`;
  // Calendar books and calls without a non-31.12 period_end run the
  // calendar resolver below unchanged.
  const explicitEnd = periodEnd !== undefined && periodEnd !== yearEnd ? periodEnd : undefined;
  if (nonCalendarPeriods(journals, accounts).length > 0 || explicitEnd !== undefined) {
    return resolveNonCalendarPeriod({ year, periodStart, periodEnd, journals, accounts });
  }
  const evidence = nativePeriodEvidence(journals, accounts);

  // 31.12.year strictly inside a longer native period: not a financial-year end.
  const covering = evidence.filter((entry) => entry.from <= yearEnd && entry.to > yearEnd);
  if (covering.length > 0) {
    throw new FinancialPeriodError(
      "financial_period_year_inside_longer_period",
      `${year} is not the end of a financial year: e-arveldaja's own year-end close names a longer period that includes 31.12.${year}.`,
      { year, native_periods: describeEvidence(covering) },
      `Close that financial year with the year its period ends in (e.g. year ${Number(covering[0]!.to.slice(0, 4))}).`,
    );
  }

  const native = evidence.filter((entry) => entry.to === yearEnd);
  const nativeStarts = [...new Set(native.map((entry) => entry.from))];
  if (nativeStarts.length > 1) {
    throw new FinancialPeriodError(
      "financial_period_native_conflict",
      `e-arveldaja's year-end close journals name different financial periods ending 31.12.${year}.`,
      { year, native_periods: describeEvidence(native) },
      "Check the closing journals in e-arveldaja (the period in their titles) and correct or delete the wrong ones.",
    );
  }

  if (periodStart !== undefined) {
    if (!isIsoCalendarDate(periodStart)) {
      throw new FinancialPeriodError("period_start_invalid", `period_start ${periodStart} is not a valid YYYY-MM-DD date.`, { year, period_start: periodStart },
        "Pass the first day of the financial year as YYYY-MM-DD.");
    }
    if (periodStart > yearStart || periodStart < earliestPeriodStart(year)) {
      throw new FinancialPeriodError(
        "period_start_out_of_range",
        `period_start ${periodStart} must be on or before ${yearStart} and at most ${MAX_PERIOD_MONTHS} months before ${yearEnd} (not before ${earliestPeriodStart(year)}).`,
        { year, period_start: periodStart, earliest_allowed: earliestPeriodStart(year), latest_allowed: yearStart },
        "A financial year ending 31 December may start at most 18 months earlier (a long first year).",
      );
    }
    if (nativeStarts.length === 1 && nativeStarts[0] !== periodStart) {
      throw new FinancialPeriodError(
        "period_start_conflicts_native_close",
        `period_start ${periodStart} differs from the financial period ${nativeStarts[0]}–${yearEnd} named in e-arveldaja's own year-end close.`,
        { year, period_start: periodStart, native_periods: describeEvidence(native) },
        "Omit period_start to use the native period, or correct the closing journals in e-arveldaja.",
      );
    }
  }
  if (nativeStarts.length === 1) return { from: nativeStarts[0]!, to: yearEnd, source: "native_close" };
  if (periodStart !== undefined) {
    if (periodStart < yearStart) checkPriorClose(year, periodStart, yearEnd, journals, accounts, evidence);
    return { from: periodStart, to: yearEnd, source: "period_start" };
  }

  checkFirstYearStart(year, yearStart, yearEnd, journals, accounts, evidence);
  return { from: yearStart, to: yearEnd, source: "calendar" };
}

/**
 * Read-only annual reports accept a confirmed pair of dates for a short first
 * year. Never infer one from the first ledger row. Keep this route separate
 * from closing, dividends and all write/approval paths.
 */
export function resolveReportFinancialPeriod(input: Parameters<typeof resolveFinancialPeriod>[0]): FinancialPeriod {
  const { periodStart: from, periodEnd: to, year, journals, accounts } = input;
  if (!from || !to || !isIsoCalendarDate(from) || !isIsoCalendarDate(to) ||
      Number(to.slice(0, 4)) !== year || from > to || from <= defaultStartFor(to)) {
    return resolveFinancialPeriod(input);
  }
  const evidence = nativeClosePeriods(journals, accounts);
  // Use native evidence (including conflicting titles) exactly as for any
  // explicit pair, even when the period ends on 31 December.
  if (evidence.some(e => e.to.slice(0, 4) === String(year))) return resolveNonCalendarPeriod(input);
  checkPriorClose(year, from, to, journals, accounts, evidence);
  const broughtForward = new Set([accounts.currentYearProfit, accounts.retainedEarnings,
    accounts.calculatedResult, ...accounts.profitAndLoss]);
  const priorActivity = journals.some(j => !j.is_deleted && isOpeningBalanceJournal(j) &&
    j.effective_date >= from && j.effective_date <= to && (j.postings ?? []).some(p =>
      !p.is_deleted && broughtForward.has(p.accounts_id) && (p.amount !== 0 || (p.base_amount ?? 0) !== 0)));
  if (priorActivity || journals.some(j => !j.is_deleted && (!isIsoCalendarDate(j.effective_date) || j.effective_date < from)) ||
      unreadableCloses(journals, accounts).some(j => j.effective_date <= to)) {
    throw new FinancialPeriodError("short_first_period_conflict",
      "The short first period conflicts with prior activity, opening results or an unreadable closing period.",
      { year, period_start: from, period_end: to },
      "Check the company start and native close dates. Do not leave earlier entries outside the first report.");
  }
  return { from, to, source: "period_end" };
}

/** A late transfer must actually move a nonzero result to retained earnings or reserves. */
function isPostedResultTransfer(journal: Journal, accounts: FinancialPeriodAccounts): boolean {
  return isRetainedTransferShape(journal, accounts) && movesPostedResult(journal, accounts);
}

/** A YECL number identifies a possible duplicate, but only a real P&L transfer closes the books. */
export function isPostedLegacyClose(journal: Journal, year: number, accounts: FinancialPeriodAccounts): boolean {
  if (!isYearEndClosingJournal(journal, year, accounts.currentYearProfit, accounts.profitAndLoss)) return false;
  const live = (journal.postings ?? []).filter(p => !p.is_deleted);
  return live.some(p => accounts.profitAndLoss.has(p.accounts_id)) &&
    live.every(p => p.accounts_id === accounts.currentYearProfit || accounts.profitAndLoss.has(p.accounts_id)) &&
    movesPostedResult(journal, accounts);
}

export function movesPostedResult(journal: Journal, accounts: FinancialPeriodAccounts): boolean {
  let total = 0;
  let result = 0;
  for (const posting of journal.postings ?? []) {
    if (posting.is_deleted) continue;
    if (posting.type !== "D" && posting.type !== "C") return false;
    const amount = eurGross({
      base_gross_price: posting.base_amount, gross_price: posting.amount,
      cl_currencies_id: posting.cl_currencies_id || journal.cl_currencies_id,
    });
    if (amount === undefined || !Number.isFinite(amount) || amount < 0) return false;
    const cents = Math.round(roundMoney(amount) * 100) * (posting.type === "D" ? 1 : -1);
    total += cents;
    if (posting.accounts_id === accounts.currentYearProfit) result += cents;
  }
  return total === 0 && result !== 0;
}

/** Before defaulting to twelve months, check for unexplained postings in the preceding six. */
function checkFirstYearStart(
  year: number, yearStart: string, yearEnd: string, journals: Journal[],
  accounts: FinancialPeriodAccounts, evidence: NativePeriodEvidence[],
): void {
  const earliestAllowed = earliestStartFor(yearEnd);
  if (evidence.some((entry) => entry.to < yearStart)) return;
  let earliest: string | null = null;
  const candidates: Array<{ journal: Journal; postings: Posting[] }> = [];
  for (const journal of journals) {
    if (journal.is_deleted || journal.registered !== true || isOpeningBalanceJournal(journal) || journal.effective_date >= yearStart) continue;
    const postings = (journal.postings ?? []).filter((posting) => !posting.is_deleted && accounts.profitAndLoss.has(posting.accounts_id));
    if (postings.length === 0) continue;
    // Older postings prove the books already hold more than one year.
    if (journal.effective_date < earliestAllowed) return;
    if (earliest === null || journal.effective_date < earliest) earliest = journal.effective_date;
    candidates.push({ journal, postings });
  }
  if (earliest === null) return;
  const previousEnd = dayBefore(yearStart);
  const earlierClose = yearEnd.endsWith("-12-31")
    ? hasEarlierYearClose(journals, year, accounts)
    : journals.some(j => {
      if (j.is_deleted || j.registered !== true || isOpeningBalanceJournal(j)) return false;
      if (j.effective_date === previousEnd && isResultEntryShape(j, accounts) && movesPostedResult(j, accounts)) return true;
      // The prior result may be transferred months later. On the final day
      // an unnumbered transfer could already belong to the year being closed.
      if (!isIsoCalendarDate(j.effective_date) || j.effective_date < yearStart || j.effective_date > yearEnd ||
          !isPostedResultTransfer(j, accounts)) return false;
      if (YEC_NUMBER.test(j.document_number ?? "")) return j.document_number === yearEndTransferDocumentNumber(year - 1);
      return j.effective_date < yearEnd;
    });
  if (!earlierClose) {
    // Only the unresolved first-year diagnostic needs these EUR amounts.
    let resultBeforeYear = 0;
    for (const { journal, postings } of candidates) {
      for (const posting of postings) {
        const amount = verifiedPostingEurAmount(posting, journal);
        resultBeforeYear += posting.type === "C" ? amount : posting.type === "D" ? -amount : 0;
      }
    }
    throw new FinancialPeriodError(
      "financial_period_start_required",
      `Revenue/expense postings exist before ${yearStart} and no earlier financial year is closed: ${year} may be a long first financial year. ` +
        "Ask the owner when the first financial year started and pass period_start.",
      {
        year,
        earliest_profit_and_loss_posting_date: earliest,
        profit_and_loss_before_year_start: roundMoney(resultBeforeYear),
        earliest_allowed_period_start: earliestAllowed,
      },
      `If the company's first financial year runs to ${yearEnd}, pass period_start = the day that financial year started ` +
        `(normally the business-register entry date; on or before the earliest posting ${earliest}). ` +
        `If the earlier postings belong to a separate period ending ${dayBefore(yearStart)}, verify that with the owner before passing period_start = ${yearStart}.`,
    );
  }
}

/** A user-specified period cannot absorb a year that has already closed. */
function checkPriorClose(
  year: number, from: string, periodEnd: string, journals: Journal[],
  accounts: FinancialPeriodAccounts, evidence: NativePeriodEvidence[],
): void {
  const overlapping = evidence.filter(period => period.from <= periodEnd && period.to >= from);
  if (overlapping.length > 0) {
    throw new FinancialPeriodError(
      "financial_period_overlaps_native_close",
      `The financial year ${from}–${periodEnd} overlaps a financial period named in e-arveldaja's own year-end close.`,
      { year, period_start: from, period_end: periodEnd, native_periods: describeEvidence(overlapping) },
      "Check period_start and period_end against the closing journals in e-arveldaja; one day can belong to one financial year only.",
    );
  }
  const closes = journals.filter(j => !j.is_deleted && j.registered === true && !isOpeningBalanceJournal(j) &&
    j.effective_date >= from && j.effective_date < periodEnd &&
    (isResultEntryShape(j, accounts) || isPostedLegacyClose(j, Number(j.effective_date.slice(0, 4)), accounts)));
  if (closes.length > 0) {
    throw new FinancialPeriodError(
      "financial_period_contains_close",
      `A year-end result entry is dated inside the financial year ${from}–${periodEnd}: an earlier financial year ended there.`,
      { year, period_start: from, period_end: periodEnd, journal_ids: closes.map(j => j.id ?? null) },
      "Check period_start and period_end with the owner; the months of that earlier year would be counted twice.",
    );
  }
}

/**
 * The books show a financial year not ending 31 December, or the caller named
 * one (`periodEnd`). Order: the native period ending in `year`; the caller's
 * `periodEnd`; the pattern of the latest native close (a later year only; not
 * past a newer close on another day whose period is unreadable; a latest close
 * ending 31.12 gives calendar years);
 * otherwise refuse `financial_period_end_required`. Never the calendar year.
 */
function resolveNonCalendarPeriod(input: {
  year: number;
  periodStart?: string;
  periodEnd?: string;
  journals: Journal[];
  accounts: FinancialPeriodAccounts;
}): FinancialPeriod {
  const { year, periodStart, periodEnd, journals, accounts } = input;
  const all = nativeClosePeriods(journals, accounts);
  if (periodStart !== undefined && !isIsoCalendarDate(periodStart)) {
    throw new FinancialPeriodError("period_start_invalid", `period_start ${periodStart} is not a valid YYYY-MM-DD date.`, { year, period_start: periodStart },
      "Pass the first day of the financial year as YYYY-MM-DD.");
  }
  if (periodEnd !== undefined) {
    if (!isIsoCalendarDate(periodEnd)) {
      throw new FinancialPeriodError("period_end_invalid", `period_end ${periodEnd} is not a valid YYYY-MM-DD date.`, { year, period_end: periodEnd },
        "Pass the last day of the financial year as YYYY-MM-DD.");
    }
    if (Number(periodEnd.slice(0, 4)) !== year) {
      throw new FinancialPeriodError(
        "period_end_out_of_range",
        `period_end ${periodEnd} is not in ${year}: the financial year is named by the year it ends in.`,
        { year, period_end: periodEnd },
        `Pass year ${periodEnd.slice(0, 4)} with this period_end, or the end of the financial year that ends in ${year}.`,
      );
    }
  }

  const own = all.filter((period) => period.to.slice(0, 4) === String(year));
  const ownPeriods = [...new Map(own.map((period) => [`${period.from}|${period.to}`, period])).values()];
  if (ownPeriods.length > 1) {
    throw new FinancialPeriodError(
      "financial_period_native_conflict",
      `e-arveldaja's year-end close journals name different financial periods ending in ${year}.`,
      { year, native_periods: describeEvidence(own) },
      "Check the closing journals in e-arveldaja (the period in their titles) and correct or delete the wrong ones.",
    );
  }
  if (ownPeriods.length === 1) {
    const native = ownPeriods[0]!;
    if ((periodEnd !== undefined && periodEnd !== native.to) || (periodStart !== undefined && periodStart !== native.from)) {
      throw new FinancialPeriodError(
        "period_start_conflicts_native_close",
        `The requested financial year ${periodStart ?? native.from}–${periodEnd ?? native.to} differs from the financial period ` +
          `${native.from}–${native.to} named in e-arveldaja's own year-end close.`,
        { year, period_start: periodStart, period_end: periodEnd, native_periods: describeEvidence(own) },
        "Omit period_start and period_end to use the native period, or correct the closing journals in e-arveldaja.",
      );
    }
    return { from: native.from, to: native.to, source: "native_close" };
  }

  if (periodEnd !== undefined) {
    const earliest = earliestStartFor(periodEnd);
    const latest = defaultStartFor(periodEnd);
    const from = periodStart ?? latest;
    if (from < earliest || from > latest) {
      throw new FinancialPeriodError(
        "period_start_out_of_range",
        `period_start ${from} must be on or before ${latest} and at most ${MAX_PERIOD_MONTHS} months before ${periodEnd} (not before ${earliest}).`,
        { year, period_start: from, period_end: periodEnd, earliest_allowed: earliest, latest_allowed: latest },
        "A financial year is 12 months long, or up to 18 months as a long first year. A short transitional year is supported only when e-arveldaja's own close names it.",
      );
    }
    checkPriorClose(year, from, periodEnd, journals, accounts, all);
    // The immediately preceding close proves the start. Across intervening
    // open years its anniversary is only a pattern. An explicitly supplied
    // pair of dates can reflect a transition in one of those years.
    const prior = all.filter(period => period.to < from)
      .sort((a, b) => b.to.localeCompare(a.to))[0];
    if (prior) {
      const expected = dayAfter(anniversary(prior.to, year - 1));
      const adjacent = Number(prior.to.slice(0, 4)) === year - 1;
      if (from > expected && (adjacent || periodStart === undefined)) {
        throw new FinancialPeriodError(
          "financial_period_gap_after_native_close",
          `Starting on ${from} leaves ${expected}–${dayBefore(from)} uncovered under the previous closing pattern.`,
          { year, period_start: from, period_end: periodEnd, expected_start: expected, prior_close: prior.to },
          adjacent
            ? `Verify the transition with the owner. Pass period_start=${expected} if applicable, or omit both dates to continue the previous pattern.`
            : `Verify the end of the intervening financial year with the owner and pass both dates explicitly, or close ${year - 1} first.`,
        );
      }
    }
    if (periodStart === undefined) checkFirstYearStart(year, from, periodEnd, journals, accounts, all);
    return { from, to: periodEnd, source: "period_end" };
  }

  const latestClose = all.reduce<NativePeriodEvidence | undefined>((best, period) => (best === undefined || period.to > best.to ? period : best), undefined);
  // A latest close ending 31.12 continues as calendar years (Fable A3): one historic
  // non-31.12 close does not leave every later year without a period.
  if (latestClose !== undefined && year > Number(latestClose.to.slice(0, 4))) {
    const to = anniversary(latestClose.to, year);
    // An unreadable close on the pattern's own closing day agrees with it. Any other day breaks it.
    const unreadable = unreadableCloses(journals, accounts).filter(({ effective_date: day }) =>
      day <= to && day !== anniversary(latestClose.to, Number(day.slice(0, 4))));
    if (unreadable.length > 0) {
      throw new FinancialPeriodError(
        "financial_period_end_required",
        `The financial year ${year} cannot be derived from the close of ${latestClose.to}: a later year-end closing entry does not name its period as DD.MM.YYYY-DD.MM.YYYY.`,
        { year, native_periods: describeEvidence([latestClose]), journal_ids: unreadable.map((journal) => journal.id ?? null) },
        "Ask the owner and pass period_end (and period_start when that year was not 12 months).",
      );
    }
    const from = dayAfter(anniversary(latestClose.to, year - 1));
    if (periodStart !== undefined && periodStart !== from) {
      throw new FinancialPeriodError(
        "period_start_conflicts_native_close",
        `period_start ${periodStart} differs from ${from}, the start that follows e-arveldaja's latest year-end close (${latestClose.from}–${latestClose.to}).`,
        { year, period_start: periodStart, native_periods: describeEvidence([latestClose]) },
        "Omit period_start to continue the native pattern, or pass period_end for a changed financial year.",
      );
    }
    return { from, to, source: "native_pattern" };
  }

  const nonCalendar = all.filter((period) => !period.to.endsWith("-12-31"));
  throw new FinancialPeriodError(
    "financial_period_end_required",
    `e-arveldaja's own year-end close shows a financial year that does not end on 31 December, and the books do not say when financial year ${year} ended.`,
    { year, native_periods: describeEvidence(nonCalendar) },
    "Ask the owner and pass period_end (and period_start when that year was not 12 months).",
  );
}
