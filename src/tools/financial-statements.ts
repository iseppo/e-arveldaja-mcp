import { eurosWithinTolerance } from "../money-cents.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { takeLhvMcpTip } from "../lhv/lhv-tip.js";
import { z } from "zod";
import { registerTool } from "../mcp-compat.js";
import { toMcpJson, wrapUntrustedOcr } from "../mcp-json.js";
import type { ApiContext } from "./crud-tools.js";
import type { Account, Journal, SaleInvoice, PurchaseInvoice, Transaction } from "../types/api.js";
import { verifiedPostingEurAmount } from "../account-postings.js";
import { accountLabel, rowEnglishName } from "../account-names.js";
import { hasWrongSaleInvoiceType } from "../sales/credit-note.js";
import { roundMoney, effectiveGross, eurGross, isSaleCreditNote } from "../money.js";
import { readOnly } from "../annotations.js";
import { isProjectTransaction } from "../transaction-status.js";
import { isOpenInvoiceThrough } from "./aging-analysis.js";
import { loadCutoffBooks, reconstructInvoices, type BalanceRead, type BalanceProgress, type Cutoff } from "../reporting/invoice-cutoff.js";
import { invalidMonthRecords, monthClose } from "../reporting/month-close.js";
import { reviewDocuments, type DocumentReview, type DocumentReviewInput } from "../reporting/document-review.js";
import { withOpeningBalanceJournalStatus } from "../opening-balance-limitations.js";
import { journalsWithoutPostingsWarnings, loadJournalsWithOpeningBalance, openingFromApi } from "../opening-balance-journal.js";
import { cacheClearMetadata, clearRuntimeCaches } from "../cache-control.js";
import type { ToolExposureConfig } from "../config.js";
import { todayInTallinn } from "../local-date.js";
import { daysPastDue, getMonthLastDay } from "../date-utils.js";
import { isStrictDate, parseStrictMonth, validateOptionalStrictDate, validateOptionalStrictDateRange } from "../strict-date.js";
import { toolError } from "../tool-error.js";
import { closingProfitAndLossAccountIds, isYearEndClosingJournal } from "../year-end-closing-journal.js";
import { resolveCalculatedResultAccount, resolveCurrentYearProfitAccount } from "../account-resolution.js";
import { getCurrentYearProfitAccountRule } from "../accounting-rules.js";
import { detectEmtaCitDoubleExpense, emtaCitDoubleExpenseWarning, resolveEmtaCitAccounts, type EmtaCitDoubleExpenseFinding } from "../emta-cit-double-expense.js";
import { detectDividendShape } from "../equity-journal-guard.js";
import { payrollRemainderRoutes, type PayrollRemainderRoute } from "../banking/payroll-remainder-route.js";
import { bankTransactionDirection } from "../bank-transaction-direction.js";
import type {
  BalanceSheetResult,
  MonthEndDueList,
  MonthEndDueInvoiceRow,
  ProfitAndLossResult,
  TrialBalanceResult,
} from "../reporting/types.js";

export interface AccountBalance {
  account_id: number;
  name_est: string;
  name_eng: string;
  balance_type: string;
  account_type_est: string;
  debit_total: number;
  credit_total: number;
  balance: number;
}

/**
 * `computeAllBalances`'s return value: the per-account balances array, plus
 * the RAW (pre-rounding) debit/credit grand totals rounded once, attached as
 * extra properties on the array. Summing the already-rounded per-account
 * `debit_total`/`credit_total` fields instead (independent per-account
 * rounding × N accounts) can drift the trial-balance check by more than a
 * cent even though the underlying ledger is perfectly balanced — see
 * `totalDebit`/`totalCredit` usage in `compute_trial_balance`.
 */
export type AccountBalancesResult = AccountBalance[] & { totalDebit: number; totalCredit: number };

export { verifiedPostingEurAmount };

export async function computeAllBalances(
  api: ApiContext,
  dateFrom?: string,
  dateTo?: string,
  options?: {
    preloadedAccounts?: Account[];
    preloadedJournals?: Journal[];
    journalFilter?: (journal: Journal) => boolean;
  },
): Promise<AccountBalancesResult> {
  const accounts = options?.preloadedAccounts ?? await api.readonly.getAccounts();
  const allJournals = options?.preloadedJournals ?? await api.journals.listAllWithPostings();
  const journalFilter = options?.journalFilter;

  const balances = new Map<number, { debit: number; credit: number }>();
  let totalDebitRaw = 0;
  let totalCreditRaw = 0;

  for (const journal of allJournals) {
    if (journal.is_deleted) continue;
    if (!journal.registered) continue;
    if (dateFrom && journal.effective_date < dateFrom) continue;
    if (dateTo && journal.effective_date > dateTo) continue;
    if (journalFilter && !journalFilter(journal)) continue;

    if (!journal.postings) continue;

    for (const posting of journal.postings) {
      if (posting.is_deleted) continue;
      if (posting.type !== "D" && posting.type !== "C") continue;

      const amount = verifiedPostingEurAmount(posting, journal, "preflight");
      const entry = balances.get(posting.accounts_id) ?? { debit: 0, credit: 0 };

      // Accumulate unrounded; the output mapping below rounds once. Rounding
      // on every posting drifts 0.005 EUR per entry, producing false trial-
      // balance mismatches on high-volume accounts. The grand totals below
      // are accumulated from these same raw amounts (not from the per-account
      // rounded fields) so the trial-balance check rounds once too.
      if (posting.type === "D") {
        entry.debit += amount;
        totalDebitRaw += amount;
      } else {
        entry.credit += amount;
        totalCreditRaw += amount;
      }

      balances.set(posting.accounts_id, entry);
    }
  }

  const result: AccountBalance[] = [];
  for (const account of accounts) {
    const entry = balances.get(account.id);
    if (!entry) continue;

    const balance = account.balance_type === "D"
      ? entry.debit - entry.credit
      : entry.credit - entry.debit;

    if (Math.abs(balance) < 0.005 && entry.debit === 0 && entry.credit === 0) continue;

    result.push({
      account_id: account.id,
      name_est: account.name_est,
      name_eng: account.name_eng,
      balance_type: account.balance_type,
      account_type_est: account.account_type_est,
      debit_total: roundMoney(entry.debit),
      credit_total: roundMoney(entry.credit),
      balance: roundMoney(balance),
    });
  }

  result.sort((a, b) => a.account_id - b.account_id);

  const withTotals = result as AccountBalancesResult;
  withTotals.totalDebit = roundMoney(totalDebitRaw);
  withTotals.totalCredit = roundMoney(totalCreditRaw);
  return withTotals;
}

/**
 * Sum balances for a category, accounting for contra-accounts.
 * "D" categories (Varad, Kulud): D-type adds, C-type subtracts (contra-accounts).
 * "C" categories (Kohustused, Omakapital, Tulud): C-type adds, D-type subtracts.
 *
 * Accumulates unrounded and rounds once at the end — matches the pattern used
 * by `computeAllBalances` / `computeAccountBalance`, so tools that share this
 * helper (balance sheet, P&L, §157 net-assets check) agree bit-identically on
 * the same ledger.
 */
export function sumCategory(accounts: AccountBalance[], normalType: "D" | "C"): number {
  let total = 0;
  for (const a of accounts) {
    if (a.balance_type === normalType) {
      total += a.balance;
    } else {
      total -= a.balance; // contra-account
    }
  }
  return roundMoney(total);
}

// Shared report cores: compute_trial_balance / compute_balance_sheet /
// compute_profit_and_loss and the run_accounting_report ops both route through
// these (journals via loadJournalsWithOpeningBalance), so journal loading, the
// API INITIAL identification + status warnings, date defaults and the
// year-end-close exclusion cannot drift.
/** Trial balance. With no `dateTo` every posting counts, future-dated ones included (labelled "unbounded"). */
export async function computeTrialBalanceReport(
  api: ApiContext,
  dateFrom?: string,
  dateTo?: string,
): Promise<Omit<TrialBalanceResult, "report">> {
  const { journals, opening } = await loadJournalsWithOpeningBalance(api, { reportOnly: true });
  const balances = await computeAllBalances(api, dateFrom, dateTo, { preloadedJournals: journals });
  // Use the raw-accumulated grand totals from computeAllBalances, not a sum of
  // the already-rounded per-account debit_total/credit_total — summing N
  // independently-rounded per-account fields can drift the trial-balance
  // check even though the ledger is perfectly balanced.
  return {
    period: { from: dateFrom ?? "inception", to: dateTo ?? "unbounded" },
    accounts: balances,
    account_count: balances.length,
    totals: {
      debit: roundMoney(balances.totalDebit),
      credit: roundMoney(balances.totalCredit),
      difference: roundMoney(balances.totalDebit - balances.totalCredit),
    },
    warnings: withOpeningBalanceJournalStatus(journalsWithoutPostingsWarnings(journals, dateFrom, dateTo), opening, dateFrom, dateTo),
  };
}

/** Balance sheet as of `dateTo`, defaulting to today (Europe/Tallinn) so future-dated journals stay out. */
export async function computeBalanceSheetReport(
  api: ApiContext,
  dateTo?: string,
): Promise<Omit<BalanceSheetResult, "report">> {
  const date = dateTo ?? todayInTallinn();
  const { journals, opening } = await loadJournalsWithOpeningBalance(api, { reportOnly: true });
  // The year-end closing journal stays in: for the balance sheet it is a real
  // posting that moves the year's result into equity.
  const balances = await computeAllBalances(api, undefined, date, { preloadedJournals: journals });

  const assets = balances.filter(b => b.account_type_est === "Varad");
  const liabilities = balances.filter(b => b.account_type_est === "Kohustused");
  const equity = balances.filter(b => b.account_type_est === "Omakapital");

  const totalAssets = sumCategory(assets, "D");
  const totalLiabilities = sumCategory(liabilities, "C");
  const totalEquity = sumCategory(equity, "C");

  // Open P&L (every period not yet closed into equity, not only the current
  // year) is included in the equity total for the balance check.
  const totalRevenue = sumCategory(balances.filter(b => b.account_type_est === "Tulud"), "C");
  const totalExpenses = sumCategory(balances.filter(b => b.account_type_est === "Kulud"), "D");
  const currentYearPL = totalRevenue - totalExpenses;
  const totalEquityWithCurrentYearPL = totalEquity + currentYearPL;

  const warnings = journalsWithoutPostingsWarnings(journals, undefined, date);
  if (!eurosWithinTolerance(totalRevenue, totalExpenses, 1)) {
    warnings.push(
      `Open P&L accounts show ${roundMoney(currentYearPL)} EUR net profit, summed over every period not yet closed into equity (not only the current financial year). ` +
      `This amount is included in equity for the balance check and should normally be closed into equity at year-end.`
    );
  }

  const items = (list: AccountBalance[]) => list.map(a => ({ id: a.account_id, name: a.name_est, ...rowEnglishName(a), balance: a.balance }));
  return {
    date,
    assets: { items: items(assets), total: roundMoney(totalAssets) },
    liabilities: { items: items(liabilities), total: roundMoney(totalLiabilities) },
    equity: { items: items(equity), total: roundMoney(totalEquityWithCurrentYearPL) },
    current_year_pl: {
      label: "Unclosed P&L (all periods up to this date, not only the current financial year)",
      scope: "unclosed_all_periods",
      revenue: roundMoney(totalRevenue),
      expenses: roundMoney(totalExpenses),
      net_profit: roundMoney(currentYearPL),
    },
    check: {
      assets: roundMoney(totalAssets),
      liabilities_plus_equity: roundMoney(totalLiabilities + totalEquityWithCurrentYearPL),
      balanced: eurosWithinTolerance(totalAssets, totalLiabilities + totalEquityWithCurrentYearPL, 0),
    },
    warnings: withOpeningBalanceJournalStatus(warnings, opening, undefined, date),
  };
}

/** True for the year-end closing journals that profit and loss leaves out. */
export function closingJournalTest(accounts: Account[]): (journal: Journal) => boolean {
  const currentYearProfitAccount = resolveCurrentYearProfitAccount(accounts, getCurrentYearProfitAccountRule());
  const profitAndLossAccounts = closingProfitAndLossAccountIds(accounts, resolveCalculatedResultAccount(accounts));
  return journal => isYearEndClosingJournal(journal, undefined, currentYearProfitAccount, profitAndLossAccounts);
}

/**
 * Profit and loss for a period. The calculated-result account 9000
 * ("Arvestuslik koondtulemus", name-resolved) is excluded: under RIK's
 * e-arveldaja year-end method it is the counter-account of the result entry
 * (profit D 9000 / K 2970), not revenue or expense. Legacy year-end closing
 * journals (YECL-YYYY on YYYY-12-31) are excluded too: they zero every
 * Tulud/Kulud account into equity, so including them would report 0 revenue,
 * 0 expenses and 0 profit for any period that contains a legacy-closed year.
 * `loaded`: a ledger already read, so several periods share one snapshot.
 */
export async function computeProfitAndLossReport(
  api: ApiContext,
  dateFrom: string,
  dateTo: string,
  loaded?: { accounts: Account[]; journals: Journal[] },
): Promise<Omit<ProfitAndLossResult, "report">> {
  const [{ journals, opening }, accounts] = loaded
    ? [{ journals: loaded.journals, opening: openingFromApi(loaded.journals) }, loaded.accounts] as const
    : await Promise.all([loadJournalsWithOpeningBalance(api, { reportOnly: true }), api.readonly.getAccounts()]);
  const calculatedResultAccount = resolveCalculatedResultAccount(accounts);
  const isClosing = closingJournalTest(accounts);
  const excludedClosing = new Set<number | undefined>();
  const allBalances = await computeAllBalances(api, dateFrom, dateTo, {
    preloadedAccounts: accounts,
    preloadedJournals: journals,
    journalFilter: journal => {
      if (!isClosing(journal)) return true;
      excludedClosing.add(journal.id);
      return false;
    },
  });

  const calculatedResult = allBalances.find(b => b.account_id === calculatedResultAccount);
  const balances = allBalances.filter(b => b.account_id !== calculatedResultAccount);
  const revenue = balances.filter(b => b.account_type_est === "Tulud");
  const expenses = balances.filter(b => b.account_type_est === "Kulud");
  const totalRevenue = sumCategory(revenue, "C");
  const totalExpenses = sumCategory(expenses, "D");

  const warnings = journalsWithoutPostingsWarnings(journals, dateFrom, dateTo);
  if (calculatedResult && Math.abs(calculatedResult.balance) >= 0.01) {
    warnings.push(
      `Account ${calculatedResultAccount} (${accountLabel(calculatedResult)}) balance ${calculatedResult.balance} EUR (${calculatedResult.balance_type}) excluded: ` +
      "it is the counter-account of the RIK year-end result entry (D 9000 / K 2970), not revenue or expense.",
    );
  }
  if (excludedClosing.size > 0) {
    warnings.push(`${excludedClosing.size} year-end closing journal(s) excluded so revenue and expenses show the period's activity rather than the post-close zero balances.`);
  }

  const items = (list: AccountBalance[]) => list.map(a => ({ id: a.account_id, name: a.name_est, ...rowEnglishName(a), amount: a.balance }));
  return {
    period: { from: dateFrom, to: dateTo },
    revenue: { items: items(revenue), total: roundMoney(totalRevenue) },
    expenses: { items: items(expenses), total: roundMoney(totalExpenses) },
    net_profit: roundMoney(totalRevenue - totalExpenses),
    warnings: withOpeningBalanceJournalStatus(warnings, opening, dateFrom, dateTo),
  };
}

const monthRegex = /^\d{4}-\d{2}$/;

// Raw month-end gather scan — the single source of the unconfirmed/overdue
// filtering (journal registered/deleted gate, PROJECT status, journal_date and
// term-based overdue math). Callers (month_end_close_checklist and the
// run_accounting_report month_end op) add their own output shape/warnings/
// OCR-wrapping so the accounting logic can never drift between copies.
export interface MonthEndScanInput {
  readonly openSales?: SaleInvoice[];
  readonly openPurchases?: PurchaseInvoice[];
  readonly journals: readonly Journal[];
  readonly transactions: readonly Transaction[];
  readonly saleInvoices: readonly SaleInvoice[];
  readonly purchaseInvoices: readonly PurchaseInvoice[];
  readonly dateFrom: string;
  readonly dateTo: string;
  /** Actual current date; when before dateTo the month is still open. Omit for pure month-end evaluation. */
  readonly today?: string;
}

interface EarlierDraft {
  kind: "transaction" | "purchase_invoice" | "sale_invoice";
  date: string;
  id?: number;
  /** Confirming it posts to a cash account. */
  paid_in_cash?: true;
}

export interface MonthEndScan {
  balanceReviewCount?: number;
  balanceCheckUnavailable?: boolean;
  unconfirmedJournals: Journal[];
  /** Earlier drafts, narrowed to the open books by loadMonthEndScan once the last close is known. */
  earlierUnconfirmedJournalsInYear: Journal[];
  earlierDrafts: EarlierDraft[];
  unconfirmedTransactions: Transaction[];
  unconfirmedSales: SaleInvoice[];
  unconfirmedPurchases: PurchaseInvoice[];
  overdueReceivables: SaleInvoice[];
  overduePayables: PurchaseInvoice[];
  /** Open month only: not yet due today, but due before month-end. Empty for a closed month. */
  dueBeforeMonthEndReceivables: SaleInvoice[];
  dueBeforeMonthEndPayables: PurchaseInvoice[];
  /** Date the overdue lists were evaluated against: min(today, month-end). */
  overdueAsOf: string;
  monthOpen: boolean;
  /** Due date computed for an open (unpaid, confirmed) invoice from the input. */
  dueDate: (inv: SaleInvoice | PurchaseInvoice) => string;
  missingTermDays: Array<{ entity: "sale_invoice" | "purchase_invoice"; id: number | undefined; number: string }>;
  /** Open invoices with no create_date: due date falls back to overdue_as_of + term_days. */
  missingCreateDateCount: number;
  /** PARTIALLY_PAID invoices across the overdue_* and due_before_month_end_* lists. */
  partiallyPaidReceivables: number;
  partiallyPaidPayables: number;
  /** Unpaid confirmed sale credit notes: money owed TO the customer, left out of the receivables lists. */
  excludedCreditInvoices: number;
  /** Confirmed through month-end with a stored type RIK does not know (CREDIT_INVOICE): booked as ordinary sales. */
  wrongTypeSales: number[];
}

export function gatherMonthEndScan(input: MonthEndScanInput): MonthEndScan {
  const { journals, transactions, saleInvoices, purchaseInvoices, dateFrom, dateTo } = input;

  // Invalid identifiers and dates have a separate, sanitised review list.
  const validDraft = (date: string, id?: number) =>
    typeof date === "string" && isStrictDate(date) && Number.isSafeInteger(id) && id! > 0;
  const unconfirmedJournals = journals.filter(j =>
    !j.is_deleted && !j.registered && validDraft(j.effective_date, j.id) &&
    j.effective_date >= dateFrom && j.effective_date <= dateTo
  );
  const earlierUnconfirmedJournalsInYear = journals
    .filter(j => !j.is_deleted && !j.registered && validDraft(j.effective_date, j.id) && j.effective_date < dateFrom)
    .sort((a, b) => a.effective_date.localeCompare(b.effective_date) || (a.id ?? 0) - (b.id ?? 0));
  const earlierDrafts: EarlierDraft[] = [];
  function collect(kind: EarlierDraft["kind"], date: string, id?: number, inCash?: boolean) {
    if (validDraft(date, id) && date < dateFrom) earlierDrafts.push({ kind, date, id, ...(inCash && { paid_in_cash: true as const }) });
  }
  for (const tx of transactions) if (isProjectTransaction(tx)) collect("transaction", tx.date, tx.id);
  for (const inv of purchaseInvoices) if (!inv.is_deleted && inv.status === "PROJECT") collect("purchase_invoice", inv.journal_date, inv.id, inv.paid_in_cash);
  for (const inv of saleInvoices) if (!inv.is_deleted && inv.status === "PROJECT") collect("sale_invoice", inv.journal_date, inv.id, inv.paid_in_cash);
  earlierDrafts.sort((a, b) => a.date.localeCompare(b.date) || a.kind.localeCompare(b.kind) || (a.id ?? 0) - (b.id ?? 0));

  const unconfirmedTransactions = transactions.filter(tx =>
    isProjectTransaction(tx) && validDraft(tx.date, tx.id) &&
    tx.date >= dateFrom && tx.date <= dateTo
  );

  const unconfirmedSales = saleInvoices.filter(inv =>
    !inv.is_deleted && inv.status === "PROJECT" && validDraft(inv.journal_date, inv.id) &&
    inv.journal_date >= dateFrom && inv.journal_date <= dateTo
  );

  const unconfirmedPurchases = purchaseInvoices.filter(inv =>
    !inv.is_deleted && inv.status === "PROJECT" && validDraft(inv.journal_date, inv.id) &&
    inv.journal_date >= dateFrom && inv.journal_date <= dateTo
  );

  // Overdue is evaluated as of month-end for reproducibility — unless the month
  // is still open, in which case "overdue" means already past due today and the
  // invoices falling due from today up to month-end are reported separately
  // (listing them as overdue mid-month misled callers into chasing invoices
  // that were not yet due).
  // term_days is typed as required but the upstream API occasionally serves it
  // as null/undefined; treat missing as 0 so the invoice is still evaluated
  // rather than silently dropped via NaN comparison.
  const overdueAsOf = input.today !== undefined && input.today < dateTo ? input.today : dateTo;
  // Invoices still payable this month (due today..month-end inclusive — the due
  // date is the last day to pay). Listed while the month has not ended,
  // including its last day; a finished month has no such list.
  const monthOpenForDueList = input.today !== undefined && input.today <= dateTo;
  const missingTermDays: Array<{ entity: "sale_invoice" | "purchase_invoice"; id: number | undefined; number: string }> = [];
  let missingCreateDateCount = 0;
  const dueDates = new Map<SaleInvoice | PurchaseInvoice, string>();
  const dueDateOf = (
    entity: "sale_invoice" | "purchase_invoice",
    inv: SaleInvoice | PurchaseInvoice,
  ): string => {
    const term = inv.term_days;
    if (term === undefined || term === null) {
      missingTermDays.push({ entity, id: inv.id, number: inv.number ?? "" });
    }
    // A missing/empty create_date would make an Invalid Date and abort the
    // whole checklist with a RangeError; fall back like the aging core does.
    if (!inv.create_date) missingCreateDateCount++;
    const d = new Date((inv.create_date || overdueAsOf) + "T12:00:00Z");
    d.setUTCDate(d.getUTCDate() + (term ?? 0));
    const due = d.toISOString().split("T")[0]!;
    dueDates.set(inv, due);
    return due;
  };

  // An unpaid credit invoice is money owed TO the customer, not a receivable:
  // listing it as overdue would misstate what is owed to us.
  const openSalesAll = input.openSales ?? saleInvoices.filter(inv => isOpenInvoiceThrough(inv, dateTo));
  const openSales = openSalesAll
    .filter(inv => !isSaleCreditNote(inv))
    .map(inv => ({ inv, due: dueDateOf("sale_invoice", inv) }));
  const openPurchases = (input.openPurchases ?? purchaseInvoices.filter(inv => isOpenInvoiceThrough(inv, dateTo)))
    .map(inv => ({ inv, due: dueDateOf("purchase_invoice", inv) }));

  const overdueReceivables = openSales.filter(r => r.due < overdueAsOf).map(r => r.inv);
  const overduePayables = openPurchases.filter(r => r.due < overdueAsOf).map(r => r.inv);
  const dueBeforeMonthEndReceivables = openSales.filter(r => r.due >= overdueAsOf && r.due <= dateTo && monthOpenForDueList).map(r => r.inv);
  const dueBeforeMonthEndPayables = openPurchases.filter(r => r.due >= overdueAsOf && r.due <= dateTo && monthOpenForDueList).map(r => r.inv);

  const isPartiallyPaid = (inv: SaleInvoice | PurchaseInvoice) => inv.payment_status === "PARTIALLY_PAID";
  const partiallyPaidReceivables = [...overdueReceivables, ...dueBeforeMonthEndReceivables].filter(isPartiallyPaid).length;
  const partiallyPaidPayables = [...overduePayables, ...dueBeforeMonthEndPayables].filter(isPartiallyPaid).length;

  return {
    unconfirmedJournals,
    earlierUnconfirmedJournalsInYear,
    earlierDrafts,
    unconfirmedTransactions,
    unconfirmedSales,
    unconfirmedPurchases,
    overdueReceivables,
    overduePayables,
    dueBeforeMonthEndReceivables,
    dueBeforeMonthEndPayables,
    overdueAsOf,
    monthOpen: monthOpenForDueList,
    dueDate: inv => dueDates.get(inv)!,
    missingTermDays,
    missingCreateDateCount,
    partiallyPaidReceivables,
    partiallyPaidPayables,
    excludedCreditInvoices: openSalesAll.filter(inv => isSaleCreditNote(inv) && !hasWrongSaleInvoiceType(inv)).length,
    wrongTypeSales: saleInvoices.filter(inv => !inv.is_deleted && inv.status === "CONFIRMED" && hasWrongSaleInvoiceType(inv)
      && !(inv.journal_date > dateTo)).map(inv => inv.id!),
  };
}

/** What the scan was calculated from, so another report can use the same snapshot. */
interface MonthEndSource {
  /** Absent for an open month and while balances are unverified. */
  books?: Awaited<ReturnType<typeof loadCutoffBooks>>;
  receivables?: Cutoff<SaleInvoice>;
  payables?: Cutoff<PurchaseInvoice>;
  sales: SaleInvoice[];
  purchases: PurchaseInvoice[];
  transactions: Transaction[];
  /** What the document review read. Absent while payments are being verified. */
  documents?: DocumentReviewInput;
}

/**
 * Month bounds, the four list reads and gatherMonthEndScan — shared by
 * month_end_close_checklist and the run_accounting_report month_end op.
 * `dateTo` is the month's last day.
 */
export async function loadMonthEndScan(
  api: ApiContext,
  month: string,
  enableSales: boolean,
  hintMode: "standard" | "guided" | "off" = "standard",
  balanceHandle?: string,
  page: { offset?: number; source?: string } = {},
  interimBalance = false,
): Promise<{ scan: MonthEndScan; dateTo: string; extras: MonthEndChecklistExtras; warnings: string[]; dividendShaped: Set<number>; payrollRoutes: Map<number, PayrollRemainderRoute>; source: MonthEndSource }> {
  const dateFrom = `${month}-01`;
  const lastDay = getMonthLastDay(month);
  const dateTo = `${month}-${String(lastDay).padStart(2, "0")}`;

  // Attachment changes can leave the modification cursor unchanged, so an
  // answer that reviews documents reads full lists, as the direct attachment
  // audit does. A continuation that only reports progress may reuse them.
  const resumable = hintMode === "guided";
  if (resumable && !interimBalance) {
    api.journals.invalidateListCache?.();
    api.transactions.invalidateListCache?.();
  }
  const [allJournals, allTx, allSales, allPurchases] = await Promise.all([
    api.journals.listAll(...(resumable ? [{ reportOnly: true }] : [])),
    api.transactions.listAll(...(resumable ? [{ reportOnly: true }] : [])),
    enableSales ? api.saleInvoices.listAll() : Promise.resolve([] as SaleInvoice[]),
    api.purchaseInvoices.listAll(),
  ]);

  const today = todayInTallinn();
  // Even an empty invoice list can hide a manual control-account entry or
  // an opening balance. Journal headers alone cannot rule either one out.
  // Keep the live month on its current-status path until the last day ends.
  const mayAffectCutoff = (date: string) => !isStrictDate(date) || date <= dateTo;
  const hasInvoices = [...allSales, ...allPurchases].some(inv =>
    !inv.is_deleted && inv.status === "CONFIRMED" && mayAffectCutoff(inv.journal_date));
  const needsAging = dateTo < today && (hasInvoices || allJournals.some(j =>
    j.registered && !j.is_deleted && mayAffectCutoff(j.effective_date)));
  const balanceWarnings: string[] = [];
  const read: BalanceRead | undefined = hintMode === "guided"
    ? { scope: `month_end|${dateTo}|${enableSales}`, handle: balanceHandle, interim: interimBalance,
      documentSource: page.offset ? page.source : undefined } : undefined;
  if (!needsAging && read?.handle) {
    // The target or source lists changed since the pending read.
    read.progress = { status: "restart_required", total: 0, verified: 0, remaining: 0 };
    balanceWarnings.push("Balance continuation no longer applies to this month. Restart without balance_handle.");
  }
  const books = needsAging ? await loadCutoffBooks(api, enableSales ? allSales : null, allPurchases, allTx, balanceWarnings, read) : undefined;
  const ar = enableSales ? reconstructInvoices(books, allSales, true, dateTo, dateFrom, today) : undefined;
  const ap = reconstructInvoices(books, allPurchases, false, dateTo, dateFrom, today);
  const scan = gatherMonthEndScan({
    openSales: ar?.open,
    openPurchases: ap?.open,
    journals: allJournals,
    transactions: allTx,
    saleInvoices: allSales,
    purchaseInvoices: allPurchases,
    dateFrom,
    dateTo,
    today,
  });
  const hasEmta = allJournals.some(j => j.registered === true && !j.is_deleted &&
    j.operation_type === "EMTA_PREPAYMENT" && j.effective_date <= dateTo);
  let emtaBlockers = 0;
  let emtaFindings: EmtaCitDoubleExpenseFinding[] = [];
  const warnings = monthEndWarnings(scan, month, dateTo, today, !!ap);
  warnings.push(...balanceWarnings);
  // A list can be empty because all its partners still require review.
  scan.balanceReviewCount = [ap, ar].filter(side => side &&
    (side.summary.total_open == null || side.summary.status_conflicts > 0 || side.summary.prepayment_gap_partners)).length;
  if (books?.unverifiedDetails) scan.balanceReviewCount++;
  if (read?.progress || (needsAging && !books)) {
    scan.balanceCheckUnavailable = true;
    warnings.push("Historical open balances could not be reconstructed. Verify invoice balances at month-end before closing.");
  }
  if (ap?.summary.control_account_gap || ar?.summary.control_account_gap) warnings.push("Missing invoice control account. Empty overdue lists do not establish a zero balance. Review open_balances.");
  if (ap?.summary.status_conflicts || ar?.summary.status_conflicts) warnings.push("Fully settled invoices still marked NOT_PAID need review. Check the full aging report for this date.");
  if (ap?.summary.prepayment_gap_partners || ar?.summary.prepayment_gap_partners)
    warnings.push("Prepayments need partner or journal evidence before closing. Invoice balances are separate. Check cutoff.partners[].prepayment_gaps in the full aging report.");
  if (ap && (ap.summary.unresolved_partners || ar?.summary.unresolved_partners)) {
    warnings.push("Unresolved partners excluded from overdue totals. Review the full aging report for this date.");
  }
  let draftsBeforeClose: MonthEndChecklistExtras["drafts_before_last_close"];
  const hasEarlierDrafts = scan.earlierUnconfirmedJournalsInYear.length > 0 || scan.earlierDrafts.length > 0;
  if (hasEmta || (hasEarlierDrafts && allJournals.some(j => j.registered && !j.is_deleted && j.effective_date <= dateTo))) {
    try {
      const [accounts, journals] = await Promise.all([api.readonly.getAccounts(), api.journals.listAllWithPostings(undefined, { reportOnly: true })]);
      const { openBooksStart } = await import("./annual-report.js");
      const openFrom = openBooksStart(accounts, journals, dateFrom, dateTo);
      // Never drop these silently: the detected close may not be the real one.
      const setAside = [...scan.earlierUnconfirmedJournalsInYear.map(j => j.effective_date), ...scan.earlierDrafts.map(row => row.date)]
        .filter(date => date < openFrom).sort();
      if (setAside.length > 0) draftsBeforeClose = { open_from: openFrom, count: setAside.length, oldest_date: setAside[0]! };
      scan.earlierUnconfirmedJournalsInYear = scan.earlierUnconfirmedJournalsInYear.filter(j => j.effective_date >= openFrom);
      scan.earlierDrafts = scan.earlierDrafts.filter(row => row.date >= openFrom);
      if (hasEmta) {
        emtaFindings = detectEmtaCitDoubleExpense({
          journals, accounts: resolveEmtaCitAccounts(accounts), dateFrom: openFrom, dateTo,
        });
        warnings.push(...emtaFindings.map(emtaCitDoubleExpenseWarning));
        // A pending correction already counted as a draft is a single issue.
        const drafts = new Set([...scan.earlierUnconfirmedJournalsInYear, ...scan.unconfirmedJournals].map(j => j.id));
        emtaBlockers = emtaFindings.filter(f => f.confidence === "matched_dividend_tax" ||
          (f.confidence === "correction_pending_registration" && (!f.correction_draft_id || !drafts.has(f.correction_draft_id)))).length;
      }
    } catch {
      if (hasEmta) {
        emtaBlockers = 1;
        warnings.push("The EMTA dividend tax check (income tax expensed twice on 5830) could not read the chart or journals and was skipped. Re-run before closing.");
      }
      if (hasEarlierDrafts) warnings.push("The last close could not be verified. All earlier drafts are included in the counts.");
    }
  }
  const earlier = scan.earlierUnconfirmedJournalsInYear;
  const { unconfirmedJournals } = scan;
  // A dividend draft is recognised by its postings, not its number (Astra C1): the
  // prompt keeps it out of the ordinary one-by-one confirmations.
  const dividendShaped = new Set<number>();
  if (unconfirmedJournals.length > 0) {
    try {
      const accounts = await api.readonly.getAccounts();
      for (const journal of unconfirmedJournals) {
        if (journal.id == null) continue;
        const withPostings = journal.postings && journal.postings.length > 0 ? journal : await api.journals.get(journal.id);
        const postings = (withPostings.postings ?? []).filter(p => p.is_deleted !== true);
        if (detectDividendShape(postings, accounts, withPostings.cl_currencies_id) !== null) dividendShaped.add(journal.id);
      }
    } catch (error) {
      process.stderr.write(`month_end_close_checklist: dividend draft check skipped: ${error instanceof Error ? error.message : String(error)}\n`);
      warnings.push("The dividend draft check could not read the chart or a journal's postings; check every unconfirmed journal's postings before confirming it.");
    }
  }
  // A bank row paying an open payroll liability must be linked to the payroll calculation in e-arveldaja: say so up front
  // (owner run 2026-12-17, A-S3). Advisory; an unreadable chart or ledger only drops the hint.
  let payrollRoutes = new Map<number, PayrollRemainderRoute>();
  if (scan.unconfirmedTransactions.some(tx => bankTransactionDirection(tx) !== "incoming")) {
    try {
      const [accounts, journals] = await Promise.all([api.readonly.getAccounts(), api.journals.listAllWithPostings(undefined, { reportOnly: true })]);
      payrollRoutes = payrollRemainderRoutes({ transactions: scan.unconfirmedTransactions, journals, accounts });
    } catch (error) {
      process.stderr.write(`month_end_close_checklist: payroll guidance check skipped: ${error instanceof Error ? error.message : String(error)}\n`);
    }
  }
  // Year-end hint in the last two months of the resolved financial year;
  // when it cannot be resolved, November and December of the calendar year.
  let yearEnd: { year: number; to: string; lastTwoMonths: string[]; unresolved?: true; nativeCloseJournalId?: number } | undefined;
  if (hintMode !== "off") {
    const monthNumber = Number(month.slice(5, 7));
    const calendar = monthNumber >= 11
      ? { year: Number(month.slice(0, 4)), to: `${month.slice(0, 4)}-12-31`, lastTwoMonths: [month] }
      : undefined;
    try {
      const hasPeriod = allJournals.some(j => !j.is_deleted && j.registered && /periood:/i.test(j.title ?? ""));
      // Dynamic import: annual-report.ts imports this module.
      const resolved = hasPeriod
        ? await (await import("./annual-report.js")).resolveFinancialYearContaining(api, dateTo)
        : undefined;
      if (resolved) {
        const toYear = Number(resolved.period.to.slice(0, 4));
        const toMonthNumber = Number(resolved.period.to.slice(5, 7));
        const before = toMonthNumber === 1 ? `${toYear - 1}-12` : `${toYear}-${String(toMonthNumber - 1).padStart(2, "0")}`;
        const nativeCloseJournalId = await (await import("./annual-report.js")).nativeCloseJournalId(api, allJournals, resolved.period.to);
        yearEnd = { year: resolved.year, to: resolved.period.to, lastTwoMonths: [before, resolved.period.to.slice(0, 7)],
          ...(nativeCloseJournalId !== undefined && { nativeCloseJournalId }) };
      } else {
        yearEnd = hasPeriod && calendar ? { ...calendar, unresolved: true } : calendar;
      }
    } catch (error) {
      process.stderr.write(`month_end_close_checklist: financial year not resolved, calendar year-end hint used: ${error instanceof Error ? error.message : String(error)}\n`);
      // Unresolved: the calendar date is only a conditional reminder (Astra T8).
      yearEnd = calendar && { ...calendar, unresolved: true };
    }
  }
  // Don't mix an interim view (without payment allocations) with final
  // document pages. Restart on drift even if the offset is still in range.
  const invalidRecords = invalidMonthRecords(dateTo, allTx, allPurchases, allSales, allJournals);
  const invalidRows = invalidRecords.count;
  const documentInput = read?.progress ? undefined : {
    dateFrom, dateTo, enableSales, transactions: books?.transactions ?? allTx,
    purchases: allPurchases.map(p => {
      const settlements = books?.offsets?.get(p);
      return settlements ? { ...p, settlements } : p;
    }),
    journals: allJournals, postings: books?.journals, accounts: books?.accounts,
    // An open month has list rows only. A payment with its own attachment
    // may settle an invoice even when neither list exposes the other ID.
    incomplete: scan.monthOpen || !!scan.balanceCheckUnavailable || !!books?.unverifiedDetails || invalidRows > 0,
    offset: page.offset, source: page.source,
  };
  const documents = documentInput && reviewDocuments(documentInput);
  if (documents?.complete && documents.next_offset) read?.retainForDocuments?.(documents.source);
  const extras: MonthEndChecklistExtras = {
    ...monthClose(scan, emtaBlockers, {
      from: dateFrom, to: dateTo, sales: enableSales, documents, progress: read?.progress,
      emtaWarnings: Math.max(0, emtaFindings.length - emtaBlockers), invalidRows,
    }),
    ...(documents && { document_review: documents }),
    ...(invalidRows > 0 && { invalid_records: invalidRecords }),
    ...(read?.progress && { balance_progress: read.progress }),
    ...(ap && { open_balances: { payables: ap.summary, ...(ar && { receivables: ar.summary }) } }),
    ...(scan.earlierDrafts.length > 0 && { earlier_draft_records: {
      count: scan.earlierDrafts.length,
      items: scan.earlierDrafts.slice(0, EARLIER_UNCONFIRMED_ID_CAP),
      truncated: scan.earlierDrafts.length > EARLIER_UNCONFIRMED_ID_CAP,
    } }),
    ...(earlier.length > 0 && {
      earlier_unconfirmed_in_year: {
        count: earlier.length,
        oldest_date: earlier[0]!.effective_date,
        ids: earlier.slice(0, EARLIER_UNCONFIRMED_ID_CAP).map(j => j.id!),
        ...(earlier.length > EARLIER_UNCONFIRMED_ID_CAP && { ids_truncated: true as const }),
      },
    }),
    ...(draftsBeforeClose && { drafts_before_last_close: draftsBeforeClose }),
    ...(emtaFindings.length > 0 && { emta_cit_double_expense: emtaFindings }),
    ...(yearEnd && yearEnd.lastTwoMonths.includes(month) && {
      year_end_hint: yearEnd.nativeCloseJournalId !== undefined
        ? `The financial year ending ${yearEnd.to} is already closed by e-arveldaja (YEAR_CLOSING journal ${yearEnd.nativeCloseJournalId}); no year-end close is needed.`
        : (yearEnd.unresolved
        ? `The financial year could not be resolved from the available books. Check whether it is a calendar year. Only if it is the calendar year, it ends on ${yearEnd.to}. ` +
          "A financial year e-arveldaja closed on another date ends elsewhere: re-run the checklist later to resolve it. "
        : `The financial year ends on ${yearEnd.to}. `) +
        `e-arveldaja's annual report ("Majandusaasta aruanne") books the closing entries; ` +
        (hintMode === "standard" ? `run prepare_year_end_close with year ${yearEnd.year} (read-only) to check that the year is ready to close.` : "review the financial year with the accountant."),
    }),
  };
  return { scan, dateTo, extras, warnings, dividendShaped, payrollRoutes,
    source: { books, receivables: ar, payables: ap, sales: allSales, purchases: allPurchases, transactions: allTx, documents: documentInput } };
}

/** Month-end `summary` block (issue count + ready_to_close). */
export function monthEndSummary(scan: MonthEndScan, reviewCount = 0): { issues_found: number; ready_to_close: boolean; balance_verification?: "not_performed" } {
  return monthClose(scan, reviewCount, {
    from: scan.overdueAsOf, to: scan.overdueAsOf, sales: true, emtaWarnings: 0, invalidRows: 0,
  }).summary;
}

export function monthOpenWarning(month: string, today: string, dateTo: string): string {
  return `Month ${month} has not ended yet (today ${today}); overdue_* lists only invoices already past due today. ` +
    `Invoices falling due from today up to and including month-end ${dateTo} are listed under due_before_month_end_* and are not yet overdue.`;
}



/**
 * One overdue_* / due_before_month_end_* list with EVERY row (callers cap for
 * output). client is UNWRAPPED — output sites wrap it. A foreign-currency
 * invoice with no base_gross_price keeps its row (gross in its own currency,
 * flagged) but is left out of the EUR `total`.
 */
export function buildMonthEndDueList(
  invs: ReadonlyArray<SaleInvoice | PurchaseInvoice>,
  scan: Pick<MonthEndScan, "dueDate" | "overdueAsOf">,
  withDaysOverdue: boolean,
): MonthEndDueList {
  let total = 0;
  const items = invs.map((inv): MonthEndDueInvoiceRow => {
    const eur = eurGross(inv);
    if (eur !== undefined) total += eur;
    const due = scan.dueDate(inv);
    return {
      id: inv.id!,
      number: inv.number ?? "",
      client: inv.client_name ?? "",
      gross: eur ?? inv.gross_price ?? 0,
      ...(eur === undefined ? { currency: (inv.cl_currencies_id ?? "").toUpperCase(), excluded_from_eur_totals: true as const } : {}),
      payment_status: inv.payment_status ?? "NOT_PAID",
      due_date: due,
      ...(withDaysOverdue ? { days_overdue: daysPastDue(due, scan.overdueAsOf) } : {}),
    };
  });
  return { count: invs.length, total: roundMoney(total), items };
}

/** Warnings shared by month_end_close_checklist and the run_accounting_report month_end op. */
export function monthEndWarnings(scan: MonthEndScan, month: string, dateTo: string, today = todayInTallinn(), reconstructed = false): string[] {
  const warnings: string[] = [];
  if (reconstructed) {
    warnings.push("Overdue totals and gross amounts show verified open balances at month-end. open_balances includes invoices not yet due.");
  } else if (dateTo < today) {
    warnings.push(`The overdue lists use current payment status. Invoices settled after ${dateTo} may be absent, so these lists cannot establish the outstanding balance at month-end.`);
  }
  if (!reconstructed && scan.partiallyPaidReceivables > 0) {
    warnings.push(`${scan.partiallyPaidReceivables} listed receivable(s) are PARTIALLY_PAID and shown at full invoice amount; remaining balance may be lower.`);
  }
  if (!reconstructed && scan.partiallyPaidPayables > 0) {
    warnings.push(`${scan.partiallyPaidPayables} listed payable(s) are PARTIALLY_PAID and shown at full invoice amount; remaining balance may be lower.`);
  }
  if (scan.missingTermDays.length > 0) {
    warnings.push(
      `${scan.missingTermDays.length} invoice(s) had no term_days; treated as 0-day terms for the overdue check. Affected: ` +
      scan.missingTermDays.slice(0, 5).map(item => `${item.entity}#${item.id ?? "?"} (${item.number})`).join(", ") +
      (scan.missingTermDays.length > 5 ? `, +${scan.missingTermDays.length - 5} more` : "")
    );
  }
  if (scan.missingCreateDateCount > 0) {
    warnings.push(`${scan.missingCreateDateCount} open invoice(s) have no create_date; their due date was computed from ${scan.overdueAsOf}, so they are not reported as overdue. Check them in e-arveldaja.`);
  }
  if (scan.excludedCreditInvoices > 0) {
    warnings.push(`${scan.excludedCreditInvoices} unpaid credit invoice(s) excluded from the receivables lists — they are amounts owed to customers, not receivables.`);
  }
  if (scan.wrongTypeSales.length > 0) {
    warnings.push(`Invoice(s) with a wrong type, booked as an ordinary sale: sales invoice ID ${scan.wrongTypeSales.join(", ")}. Their stored type is neither INVOICE nor CREDIT-INVOICE (for example CREDIT_INVOICE), so e-arveldaja booked them as sales. A credit note among them is booked the wrong way round: invalidate and delete it and create it again as a credit note that names its original invoice (credit_sale_invoices_id). If the year is closed or the VAT return is already filed, ask the accountant first.`);
  }
  const noEur = [
    ...scan.overdueReceivables, ...scan.overduePayables,
    ...scan.dueBeforeMonthEndReceivables, ...scan.dueBeforeMonthEndPayables,
  ].filter(inv => eurGross(inv) === undefined);
  if (noEur.length > 0) {
    warnings.push(
      `${noEur.length} listed foreign-currency invoice(s) have no base_gross_price (EUR amount) and are EXCLUDED from the EUR totals; ` +
      `their rows show gross in the invoice currency (excluded_from_eur_totals). Affected: ` +
      noEur.slice(0, 5).map(inv => `#${inv.id ?? "?"} (${inv.gross_price ?? 0} ${inv.cl_currencies_id})`).join(", ") +
      (noEur.length > 5 ? `, +${noEur.length - 5} more` : "")
    );
  }
  if (scan.monthOpen) warnings.push(monthOpenWarning(month, scan.overdueAsOf, dateTo));
  return warnings;
}

/** Both month-end surfaces use the same readiness decision and evidence. */
export interface MonthEndChecklistExtras extends ReturnType<typeof monthClose> {
  invalid_records?: ReturnType<typeof invalidMonthRecords>;
  document_review?: DocumentReview;
  /** Drafts left out of the counts because they predate the detected last close. */
  drafts_before_last_close?: { open_from: string; count: number; oldest_date: string };
  earlier_draft_records?: { count: number; items: EarlierDraft[]; truncated: boolean };
  balance_progress?: BalanceProgress;
  open_balances?: { payables: Cutoff["summary"]; receivables?: Cutoff["summary"] };
  earlier_unconfirmed_in_year?: { count: number; oldest_date: string; ids: number[]; ids_truncated?: true };
  emta_cit_double_expense?: EmtaCitDoubleExpenseFinding[];
  year_end_hint?: string;
}

const EARLIER_UNCONFIRMED_ID_CAP = 20;

export const documentPageSchema = {
  document_offset: z.number().int().nonnegative().optional().describe("For month_end document pages pass document_review.next_offset together with document_source."),
  document_source: z.string().regex(/^[a-f0-9]{64}$/).optional().describe("For month_end document pages repeat document_review.source. On restart_required discard all pages."),
};

export function registerFinancialStatementTools(
  server: McpServer,
  api: ApiContext,
  toolExposure?: Partial<Pick<ToolExposureConfig, "enableSales" | "enableAnnualReport">>,
  getActiveConnectionIndex?: () => number | undefined,
): void {
  const enableSales = toolExposure?.enableSales !== false;
  const enableAnnualReport = toolExposure?.enableAnnualReport !== false;

  registerTool(server, "compute_trial_balance",
    "Compute trial balance (käibeandmik/proovibilanss) from journal postings. " +
    "Shows debit/credit totals and balance for each account. " +
    "Without date_to every posting counts, including future-dated ones (period.to = \"unbounded\").",
    {
      date_from: z.string().optional().describe("Period start (YYYY-MM-DD)"),
      date_to: z.string().optional().describe("Period end (YYYY-MM-DD)"),
      fresh: z.boolean().optional().describe("Clear cached API/reference data before computing this report (use after web UI changes)."),
    },
    { ...readOnly, title: "Compute Trial Balance" },
    async ({ date_from, date_to, fresh }) => {
      const dateError = validateOptionalStrictDateRange("date_from", date_from, "date_to", date_to);
      if (dateError) return toolError({ error: dateError, category: "invalid_date" });
      const cacheClear = fresh ? clearRuntimeCaches({ connectionIndex: getActiveConnectionIndex?.() }) : undefined;
      const report = await computeTrialBalanceReport(api, date_from, date_to);

      return {
        content: [{
          type: "text",
          text: toMcpJson({
            period: report.period,
            accounts: report.accounts,
            totals: report.totals,
            account_count: report.account_count,
            ...cacheClearMetadata(cacheClear),
            warnings: report.warnings,
          }),
        }],
      };
    }
  );

  registerTool(server, "compute_balance_sheet",
    "Compute balance sheet (bilanss) from journal postings. " +
    "Groups accounts into Varad (Assets) and Kohustused+Omakapital (Liabilities+Equity).",
    {
      date_to: z.string().optional().describe("Balance sheet date (YYYY-MM-DD, default: today)"),
      fresh: z.boolean().optional().describe("Clear cached API/reference data before computing this report (use after web UI changes)."),
    },
    { ...readOnly, title: "Compute Balance Sheet" },
    async ({ date_to, fresh }) => {
      const dateError = validateOptionalStrictDate("date_to", date_to);
      if (dateError) return toolError({ error: dateError, category: "invalid_date" });
      const cacheClear = fresh ? clearRuntimeCaches({ connectionIndex: getActiveConnectionIndex?.() }) : undefined;
      const report = await computeBalanceSheetReport(api, date_to);

      return {
        content: [{
          type: "text",
          text: toMcpJson({
            date: report.date,
            assets: report.assets,
            liabilities: report.liabilities,
            equity: report.equity,
            current_year_pl: { ...report.current_year_pl, note: "Included in equity total and balance check." },
            check: report.check,
            ...cacheClearMetadata(cacheClear),
            warnings: report.warnings,
          }),
        }],
      };
    }
  );

  registerTool(server, "compute_profit_and_loss",
    "Compute profit and loss statement (kasumiaruanne) for a period. " +
    "Shows revenue minus expenses; account 9000 (Calculated aggregate result / Arvestuslik koondtulemus, the RIK year-end close counter-account) and legacy YECL closing journals are excluded.",
    {
      date_from: z.string().describe("Period start (YYYY-MM-DD)"),
      date_to: z.string().describe("Period end (YYYY-MM-DD)"),
      fresh: z.boolean().optional().describe("Clear cached API/reference data before computing this report (use after web UI changes)."),
    },
    { ...readOnly, title: "Compute Profit and Loss" },
    async ({ date_from, date_to, fresh }) => {
      const dateError = validateOptionalStrictDateRange("date_from", date_from, "date_to", date_to);
      if (dateError) return toolError({ error: dateError, category: "invalid_date" });
      const cacheClear = fresh ? clearRuntimeCaches({ connectionIndex: getActiveConnectionIndex?.() }) : undefined;
      const report = await computeProfitAndLossReport(api, date_from, date_to);

      return {
        content: [{
          type: "text",
          text: toMcpJson({
            period: report.period,
            revenue: report.revenue,
            expenses: report.expenses,
            net_profit: report.net_profit,
            ...cacheClearMetadata(cacheClear),
            warnings: report.warnings,
          }),
        }],
      };
    }
  );

  registerTool(server, "month_end_close_checklist",
    enableSales
      ? "Check draft payroll remainders, possible double expense of dividend tax, unconfirmed journals/invoices, unreconciled bank transactions, and overdue receivables/payables. Overdue = due date before overdue_as_of (the month's last day, or today while the month is still open; invoices falling due from today up to and including month-end are listed separately under due_before_month_end_*)."
      : "Check draft payroll remainders, possible double expense of dividend tax, unconfirmed journals/purchase invoices, unreconciled bank transactions, and overdue payables. Overdue = due date before overdue_as_of (the month's last day, or today while the month is still open; invoices falling due from today up to and including month-end are listed separately under due_before_month_end_payables).",
    {
      month: z.string().regex(monthRegex, "Expected YYYY-MM").refine(v => parseStrictMonth(v) !== undefined, "Expected a real calendar month (YYYY-MM)").describe("Month to check (YYYY-MM, e.g. 2026-02)"),
      ...documentPageSchema,
      fresh: z.boolean().optional().describe("The checklist always refreshes active-connection records, including attachment links."),
    },
    { ...readOnly, title: "Month-End Close Checklist" },
    async ({ month, document_offset, document_source }) => {
      const cacheClear = clearRuntimeCaches({ connectionIndex: getActiveConnectionIndex?.() });
      const { scan, extras, warnings, dividendShaped, payrollRoutes } = await loadMonthEndScan(api, month, enableSales,
        enableAnnualReport ? "standard" : "off", undefined, { offset: document_offset, source: document_source });
      const {
        unconfirmedJournals,
        unconfirmedTransactions: unconfirmedTx,
        unconfirmedSales,
        unconfirmedPurchases,
        overdueReceivables,
        overduePayables,
        dueBeforeMonthEndReceivables,
        dueBeforeMonthEndPayables,
        overdueAsOf,
        monthOpen,
      } = scan;

      // Output-size cap for this standalone tool; `count`/`total` cover every
      // row and `truncated` marks a capped list (run_accounting_report with
      // detail='full' returns them all).
      const DUE_LIST_CAP = 10;
      const dueList = (invs: Array<SaleInvoice | PurchaseInvoice>, withDaysOverdue: boolean) => {
        const list = buildMonthEndDueList(invs, scan, withDaysOverdue);
        return {
          count: list.count,
          total: list.total,
          items: list.items.slice(0, DUE_LIST_CAP).map(row => ({ ...row, client: wrapUntrustedOcr(row.client || undefined) })),
          ...(list.items.length > DUE_LIST_CAP && { truncated: true }),
        };
      };


      // §7: presentation-only LHV MCP pointer.
      const tips = await takeLhvMcpTip(api);
      return {
        content: [{
          type: "text",
          text: toMcpJson({
            month,
            unconfirmed_journals: {
              count: unconfirmedJournals.length,
              items: unconfirmedJournals.map(j => ({
                id: j.id, date: j.effective_date, title: wrapUntrustedOcr(j.title),
                ...(j.id != null && dividendShaped.has(j.id) && { dividend_shaped: true as const }),
              })),
            },
            unconfirmed_transactions: {
              count: unconfirmedTx.length,
              items: unconfirmedTx.map(tx => {
                const payrollGuidance = tx.id != null ? payrollRoutes.get(tx.id) : undefined;
                return { id: tx.id, date: tx.date, amount: tx.amount, description: wrapUntrustedOcr(tx.description ?? undefined),
                  ...(payrollGuidance && { payroll_guidance: payrollGuidance }) };
              }),
            },
            ...(enableSales && {
              unconfirmed_sale_invoices: {
                count: unconfirmedSales.length,
                items: unconfirmedSales.map((inv: SaleInvoice) => ({
                  id: inv.id,
                  number: inv.number,
                  client: wrapUntrustedOcr(inv.client_name ?? undefined),
                  gross: effectiveGross(inv),
                  payment_status: inv.payment_status ?? "NOT_PAID",
                })),
              },
            }),
            unconfirmed_purchase_invoices: {
              count: unconfirmedPurchases.length,
              items: unconfirmedPurchases.map((inv: PurchaseInvoice) => ({
                id: inv.id,
                number: inv.number,
                client: wrapUntrustedOcr(inv.client_name ?? undefined),
                gross: effectiveGross(inv),
                payment_status: inv.payment_status ?? "NOT_PAID",
              })),
            },
            overdue_as_of: overdueAsOf,
            ...(enableSales && { overdue_receivables: dueList(overdueReceivables, true) }),
            overdue_payables: dueList(overduePayables, true),
            ...(monthOpen && {
              ...(enableSales && { due_before_month_end_receivables: dueList(dueBeforeMonthEndReceivables, false) }),
              due_before_month_end_payables: dueList(dueBeforeMonthEndPayables, false),
            }),
            ...extras,
            ...cacheClearMetadata(cacheClear),
            ...(warnings.length > 0 && { warnings }),
            ...(tips !== undefined && { tips }),
          }),
        }],
      };
    }
  );
}
