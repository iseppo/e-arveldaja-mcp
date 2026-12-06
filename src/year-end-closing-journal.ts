import type { Account, Journal } from "./types/api.js";

/**
 * True for a LEGACY year-end closing journal (YECL-YYYY, dated YYYY-12-31) that
 * older execute_year_end_close versions booked to zero every Tulud/Kulud
 * account into 2970 (replaced by the RIK two-entry method below). A journal
 * found only by its title ("aasta lõppkanne YYYY" / "year-end close YYYY")
 * must also post to the current-year-result account AND to at least one
 * revenue/expense account other than the calculated result (9000): a close
 * zeroes P&L into 2970, while an ordinary accrual journal with such a title
 * does not and stays in the P&L, and a hand-booked RIK entry A (9000 ↔ 2970)
 * or a 2970 → 2960 transfer with such a title is no legacy close either.
 * Without `year` the year is derived from the journal's own effective_date, so
 * a P&L spanning several years excludes every closing journal it covers.
 * Balance-sheet style reports must keep these journals: for them the close is
 * a real posting. Lives outside annual-report.ts so financial-statements.ts can
 * use it without an import cycle.
 */
export function isYearEndClosingJournal(
  journal: Pick<Journal, "document_number" | "effective_date" | "title" | "postings">,
  year: number | undefined,
  currentYearProfitAccount: number,
  profitAndLossAccounts: ReadonlySet<number>,
): boolean {
  let targetYear: number;

  if (year !== undefined) {
    if (!Number.isInteger(year) || year < 1000 || year > 9999) return false;
    targetYear = year;
  } else {
    const dateMatch = /^(\d{4})-/.exec(journal.effective_date ?? "");
    if (!dateMatch) return false;
    targetYear = Number(dateMatch[1]);
    if (targetYear < 1000 || targetYear > 9999) return false;
  }

  if (journal.effective_date !== `${targetYear}-12-31`) return false;
  if (journal.document_number === `YECL-${targetYear}`) return true;

  const title = journal.title?.toLocaleLowerCase("et-EE") ?? "";
  const live = (journal.postings ?? []).filter((posting) => !posting.is_deleted);
  return (title.includes(`aasta lõppkanne ${targetYear}`) || title.includes(`year-end close ${targetYear}`)) &&
    live.some((posting) => posting.accounts_id === currentYearProfitAccount) &&
    live.some((posting) => profitAndLossAccounts.has(posting.accounts_id));
}

/** Revenue/expense (Tulud/Kulud) account ids except the calculated-result account (9000). */
export function closingProfitAndLossAccountIds(accounts: Account[], calculatedResultAccount: number): Set<number> {
  return new Set(accounts
    .filter((account) => (account.account_type_est === "Tulud" || account.account_type_est === "Kulud") && account.id !== calculatedResultAccount)
    .map((account) => account.id));
}

// ---------------------------------------------------------------------------
// RIK year-end close in e-arveldaja ("Äriühingu majandusaasta lõpetamiskanded
// e-arveldajas"): two MANUAL entries, revenue/expense accounts stay open.
//   A. last day of the year:      profit D 9000 / K 2970 (loss reversed)
//   B. first day of the next year: profit D 2970 / K 2960 (+ optional K 2940)
// Operators book these by hand under any document number, so detection is
// structural (date + the accounts touched); the MCP's own document numbers
// are an extra, stable key.
// ---------------------------------------------------------------------------

/** Document number execute_year_end_close gives entry A (9000 ↔ 2970). */
export const yearEndResultDocumentNumber = (year: number): string => `YEC-RESULT-${year}`;
/** Document number execute_year_end_close gives entry B (2970 → 2960). */
export const yearEndTransferDocumentNumber = (year: number): string => `YEC-RETAINED-${year}`;

type ClosingCandidate = Pick<Journal, "document_number" | "effective_date" | "postings">;

/**
 * True when the journal carries the MCP's YEC-RESULT-/YEC-RETAINED- number of a
 * year other than `year`: that number names the other year's close, so the
 * year-end close analysis must not claim it for `year` — e.g. a late
 * YEC-RETAINED-2024 dated 2026-01-01 is not 2025's transfer. The shared date +
 * shape predicates below deliberately do NOT apply this: the dividend lg 1
 * calculation uses them to exclude every entry-A-shaped journal dated on the
 * distribution year's 31 Dec (e.g. a late YEC-RESULT-2024 dated 2025-12-31)
 * from both its 2970 credit and its 9000 debit, as the distribution year's
 * own close.
 */
export function isNumberedForOtherYear(journal: Pick<Journal, "document_number">, year: number): boolean {
  const numberedYear = /^YEC-(?:RETAINED|RESULT)-(\d{4})$/.exec(journal.document_number ?? "")?.[1];
  return numberedYear !== undefined && Number(numberedYear) !== year;
}

function postedAccountIds(journal: ClosingCandidate): Set<number> {
  return new Set((journal.postings ?? [])
    .filter((posting) => !posting.is_deleted && (posting.type === "D" || posting.type === "C"))
    .map((posting) => posting.accounts_id));
}

/**
 * RIK entry A for `year`: dated on the financial year's last day (`periodEnd`,
 * default YYYY-12-31) and posting ONLY between the
 * calculated-result account (9000) and the current-year-result account (2970),
 * touching both — or carrying the MCP's YEC-RESULT-YYYY number on that date.
 * Deleted/unregistered filtering is left to the caller.
 */
export function isYearEndResultEntry(
  journal: ClosingCandidate,
  year: number,
  accounts: { calculatedResult: number; currentYearProfit: number },
  periodEnd = `${year}-12-31`,
): boolean {
  if (journal.effective_date !== periodEnd) return false;
  if (journal.document_number === yearEndResultDocumentNumber(year)) return true;
  return isResultEntryShape(journal, accounts);
}

/**
 * Account shape of RIK entry A: posts ONLY between 9000 and 2970, touching
 * both. A journal found by its YEC-RESULT-YYYY number alone must still have
 * this shape before it may count as a close.
 */
export function isResultEntryShape(
  journal: ClosingCandidate,
  accounts: { calculatedResult: number; currentYearProfit: number },
): boolean {
  const ids = postedAccountIds(journal);
  return ids.size === 2 && ids.has(accounts.calculatedResult) && ids.has(accounts.currentYearProfit);
}

/**
 * RIK entry B for `year`: dated the day after the financial year
 * (`transferDate`, default (YYYY+1)-01-01) with the transfer shape below
 * — or carrying YEC-RETAINED-YYYY on that date.
 */
export function isYearEndTransferEntry(
  journal: ClosingCandidate,
  year: number,
  accounts: { currentYearProfit: number; retainedEarnings: number; reserves: number[] },
  transferDate = `${year + 1}-01-01`,
): boolean {
  if (journal.effective_date !== transferDate) return false;
  if (journal.document_number === yearEndTransferDocumentNumber(year)) return true;
  return isRetainedTransferShape(journal, accounts);
}

/**
 * Date-agnostic shape of RIK entry B: touches the current-year-result account
 * (2970) and at least one of retained earnings (2960) or a reserve account,
 * every posting on those. A close that puts the whole profit into reserve
 * capital (D 2970 / K 2940) has no 2960 line and is still the transfer.
 * Operators also book the transfer by hand on another date of the next year
 * (e.g. 1 December), so off-date detection uses this shape too.
 */
export function isRetainedTransferShape(
  journal: ClosingCandidate,
  accounts: { currentYearProfit: number; retainedEarnings: number; reserves: number[] },
): boolean {
  const ids = postedAccountIds(journal);
  if (!ids.has(accounts.currentYearProfit) || ids.size < 2) return false;
  const allowed = new Set([accounts.currentYearProfit, accounts.retainedEarnings, ...accounts.reserves]);
  return [...ids].every((id) => allowed.has(id));
}
