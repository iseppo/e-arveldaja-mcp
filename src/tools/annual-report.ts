import { stopBeforeNextItem } from "../invocation-stop.js";
import { todayInTallinn } from "../local-date.js";
import { annualWorksheet, type WorksheetLine, type AnnualWorksheet } from "../reporting/annual-worksheet.js";
import { WorksheetError, worksheetSchema, type WorksheetInput } from "../reporting/annual-worksheet-input.js";
import { ANNUAL_REPORT_TYPES, savedShareMethods, shareMethodCheck, type AnnualReportType, type ShareMethodCheck } from "../reporting/share-method.js";
import { revenueReview } from "../reporting/annual-worksheet-emtak.js";
import { annualPreparation } from "../reporting/annual-preparation.js";
import { previousPreview } from "../reporting/annual-previous-preview.js";
import { cacheClearMetadata, clearRuntimeCaches } from "../cache-control.js";
import { eurosWithinTolerance } from "../money-cents.js";
import { createHash } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { registerTool } from "../mcp-compat.js";
import { companyVatStatusFromInfo } from "../company-vat-status.js";
import { toMcpJson, wrapUntrustedOcr } from "../mcp-json.js";
import type { ApiContext } from "./crud-tools.js";
import { logAudit } from "../audit-log.js";
import type { Account, Client, Journal, Posting, PurchaseInvoice, SaleInvoice, Transaction } from "../types/api.js";
import { computeAllBalances, type AccountBalance } from "./financial-statements.js";
import { roundMoney, effectiveGross, signedByInvoiceType } from "../money.js";
import { hasWrongSaleInvoiceType } from "../sales/credit-note.js";
import { readOnly, batch, mutate } from "../annotations.js";
import { isProjectTransaction } from "../transaction-status.js";
import { validateAccounts, validatePostingDimensions } from "../account-validation.js";
import { toolError } from "../tool-error.js";
import { isMutationIndeterminate, requireCreatedId } from "../mutation-outcome.js";
import { companyLedgerLockScope, withBookingKeyLock } from "../booking-guard.js";
import {
  ANNUAL_REPORT_ACCOUNT_RULE_VALUES, getCashFlowCategoryRule, getCurrentYearProfitAccountRule, readCurrentYearProfitAccountRule,
  saveAnnualReportAccountRule, describeAccountingRuleScope,
  type AccountingRuleScope, type AnnualReportAccountRuleType, type SaveAnnualReportAccountRuleResult,
} from "../accounting-rules.js";
import { CURRENT_YEAR_PROFIT_NAME, resolveRestrictedReserveAccounts, resolveShareCapitalAccount } from "../account-resolution.js";
import { accountLabel, englishName, rowEnglishName } from "../account-names.js";
import { classifyLiabilitySection, isCurrentAssetAccount, isNonCurrentAssetAccount, type LiabilityClass } from "../reporting/balance-sheet-sections.js";
import { withOpeningBalanceJournalStatus } from "../opening-balance-limitations.js";
import { detectEmtaCitDoubleExpense, emtaCitDoubleExpenseWarning, resolveEmtaCitAccounts, type EmtaCitDoubleExpenseFinding } from "../emta-cit-double-expense.js";
import type { RuntimeSafetyContext } from "../runtime-safety-context.js";
import type { PlanRecord, StoredExecutionPlan } from "../plan-store.js";
import { canonicalPlanJson } from "../plan-canonicalization.js";
import { isOpeningBalanceJournal, journalsWithoutPostings, journalsWithoutPostingsWarnings, loadJournalsWithOpeningBalance } from "../opening-balance-journal.js";
import { calculateAnnualCashFlow, isAdditionalOperatingBalance, isCashFlowCashAccount, isLiabilityWorkingCapitalAccount } from "../reporting/annual-cash-flow.js";
import { loadCashFlowEvidence } from "../reporting/cash-flow-evidence.js";
import {
  findExistingCloseJournals,
  findMisplacedResultEntries,
  isCloseResultEntry,
  netCredit,
  resolveCloseAccounts as resolveChartCloseAccounts,
  resolveResultEntries,
  type CloseAccounts,
  isYearEndClosingJournal,
  isNumberedForOtherYear,
  isResultEntryShape,
  isRetainedTransferShape,
  yearEndResultDocumentNumber,
  yearEndTransferDocumentNumber,
} from "../year-end-closing-journal.js";
import { dayAfter, dayBefore, FinancialPeriodError, isPostedLegacyClose, movesPostedResult, nativeClosePeriods, resolveFinancialPeriod, resolveReportFinancialPeriod, shiftMonths, unreadableCloses, type FinancialPeriod } from "../financial-period.js";

type PostingType = "D" | "C";

interface PostingPreview {
  accounts_id: number;
  accounts_dimensions_id?: number;
  account_name: string;
  /** Shown only: never in the plan fingerprint or the created journal. */
  account_name_eng?: string;
  type: PostingType;
  amount: number;
  description?: string;
}

interface JournalProposal {
  source: "closing";
  auto_executable: boolean;
  dry_run: boolean;
  title: string;
  effective_date: string;
  document_number: string;
  rationale: string;
  postings: PostingPreview[];
  totals: {
    debit: number;
    credit: number;
    difference: number;
  };
  warnings?: string[];
}

interface StatementLine {
  label: string;
  label_eng?: string;
  amount: number;
  source_accounts: Array<{
    account_id: number;
    name: string;
    name_eng?: string;
    amount: number;
  }>;
}

interface UnresolvedItems {
  /** All unresolved source rows, including those omitted from the capped lists. */
  review_sha256: string;
  unconfirmed_journals: {
    count: number;
    items: Array<{ id: number; date: string; title: string | undefined }>;
  };
  unconfirmed_transactions: {
    count: number;
    items: Array<{ id: number; date: string; amount: number; description: string | null | undefined }>;
  };
  unconfirmed_sale_invoices: {
    count: number;
    items: Array<{ id: number; number: string; client: string; gross: number }>;
  };
  unconfirmed_purchase_invoices: {
    count: number;
    items: Array<{ id: number; number: string; client: string; gross: number }>;
  };
  total_issues: number;
}

interface BlockedCloseEntry {
  document_number: string;
  reason: string;
  resolution: "allow_additional_transfer" | "correct_result_entry" | "manual_review";
}

export interface YearEndCloseAnalysis {
  year: number;
  as_of: string;
  preliminary: boolean;
  period: FinancialPeriod;
  dry_run: boolean;
  method: string;
  accounts: {
    calculated_result: number;
    current_year_profit: number;
    retained_earnings: number;
    reserve_capital?: number;
  };
  current_year_result: {
    revenue: number;
    expenses: number;
    net_profit: number;
  };
  balance_sheet_check: {
    assets: number;
    liabilities: number;
    equity_including_current_year_result: number;
    difference: number;
    balanced: boolean;
  };
  unresolved_items: UnresolvedItems;
  accrual_review: {
    automatic_entries: JournalProposal[];
    prepaid_expense_review: Array<{
      account_id: number;
      account_name: string;
      account_name_eng?: string;
      balance: number;
      reason: string;
    }>;
    accrued_liability_review: Array<{
      account_id: number;
      account_name: string;
      account_name_eng?: string;
      balance: number;
      reason: string;
    }>;
    limitations: string[];
  };
  close_status: {
    status: "open" | "partially_closed" | "closed" | "nothing_to_close";
    result_entry: "proposed" | "exists" | "legacy_yecl" | "mismatch" | "not_needed";
    retained_transfer_entry: "proposed" | "exists" | "mismatch" | "ambiguous" | "blocked" | "not_needed";
  };
  proposed_journal_entries: JournalProposal[];
  blocked_entries: BlockedCloseEntry[];
  existing_year_end_close_journals: Array<{
    id: number;
    kind: "legacy_yecl" | "result_entry" | "retained_transfer";
    date: string;
    title: string | undefined;
    document_number: string | null | undefined;
    registered: boolean;
  }>;
  statutory_reminders: string[];
  execution_status: {
    can_execute: boolean;
    recommended_to_execute: boolean;
    reason: string;
  };
  /** Advisory only, not part of the plan fingerprint: dividend tax possibly expensed twice by the EMTA import. */
  emta_cit_double_expense?: EmtaCitDoubleExpenseFinding[];
  /**
   * e-arveldaja's own year-end close (its annual report books YEAR_CLOSING
   * journals titled with the period). When it is booked, nothing is booked here.
   */
  native_year_end_close: {
    status: "booked" | "not_found";
    journals: Array<{ id: number; kind: "result_entry" | "retained_transfer" | "other"; date: string; title: string | undefined; registered: boolean }>;
    /** Net 2970 credit of every entry-1 journal of the period (native, corrections and hand entries together). */
    result_entries_net: number | null;
    /** True when those entries together move exactly the computed result. */
    matches_result: boolean | null;
    /** Hand-made or MCP-made closing journals that duplicate the native close. */
    possible_duplicate_journal_ids: number[];
    /** The proposed entries are only for an annual report prepared outside e-arveldaja. */
    proposed_entries_are_fallback: true;
  };
  /** Whether the annual report allows how shares are booked. Advice only: it blocks nothing. Only in a preview with shares. */
  share_method?: ShareMethodCheck;
  warnings: string[];
}

function blockingEmtaFindings(findings: readonly EmtaCitDoubleExpenseFinding[] = []) {
  return findings.filter(f => f.confidence === "matched_dividend_tax" || f.confidence === "correction_pending_registration" || f.confidence === "correction_outside_period");
}

function emtaCloseHold(findings: readonly EmtaCitDoubleExpenseFinding[] = []) {
  const outside = findings.find(f => f.outside_correction);
  if (outside) return emtaCitDoubleExpenseWarning(outside);
  return "Review the matched EMTA double expense with the accountant. Check any existing correction draft before booking another. Resolve and register the correction if appropriate, then prepare the close again.";
}

const shareMethodNote = ({ status, report_type }: ShareMethodCheck) => status === "conflict"
  ? "Shares are not booked the way the chosen annual report requires: show share_method.attention to the owner. The owner and the accountant decide whether it is material. It does not stop the close."
  : "The way shares are booked is still an open question: show share_method.attention to the owner." + (report_type ? "" : " With the answer, preview again with annual_report_type.");

export interface YearEndClosePreview extends YearEndCloseAnalysis {
  plan_handle?: string;
  next_step_summary: string;
}

const yearShape = {
  year: z.number().int().min(2000).max(2200).describe("Financial year named by the year it ends in (YYYY). A year not ending 31 December is taken from e-arveldaja's own close titles, the pattern of the latest such close, or period_end"),
  period_start: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional()
    .describe("First day (YYYY-MM-DD) of a long first financial year (max 18 months). Only when asked: e-arveldaja's own close titles or calendar year otherwise"),
  period_end: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional()
    .describe("Last day (YYYY-MM-DD) of the financial year named by year. Required every year for a financial year not ending 31 December that e-arveldaja's own close titles do not show (e.g. closed by hand): otherwise January–December is used. Also when asked (financial_period_end_required)"),
};

const closeOptionsShape = {
  reserve_capital_amount: z.number().positive().optional()
    .describe("Part of a profit to credit to reserve capital (default account: name-resolved Kohustuslik reservkapital, 2940) instead of retained earnings in the transfer entry dated the day after the financial year ends (1 January for a calendar year)"),
  reserve_capital_account: z.number().int().optional()
    .describe("Reserve capital account override for reserve_capital_amount; must independently be an Omakapital reserve, distinct from the other closing accounts"),
  allow_additional_transfer: z.boolean().optional()
    .describe("Acknowledge that a smaller same-direction 2970 → 2960 transfer for the year already exists on the day after the financial year ends (1 January for a calendar year) and include its proposed remainder in the reviewed plan (transfers on any other date or ambiguous ones always need manual review)"),
  annual_report_outside_e_arveldaja: z.boolean().optional()
    .describe("Only when the owner confirms the annual report is NOT made in e-arveldaja (its 'Majandusaasta aruanne' books the closing entries itself): lets execute_year_end_close book the fallback entries. Bound to the plan"),
};


function hasPrefix(accountId: number, prefix: string): boolean {
  return String(accountId).startsWith(prefix);
}

function inRange(accountId: number, start: number, end: number): boolean {
  return accountId >= start && accountId <= end;
}

function roundRatio(value: number | null): number | null {
  if (value === null || !Number.isFinite(value)) return null;
  return Math.round(value * 10000) / 10000;
}

function safeRatio(numerator: number, denominator: number): number | null {
  if (Math.abs(denominator) < 0.005) return null;
  return roundRatio(numerator / denominator);
}

function statementAmount(balance: AccountBalance): number {
  switch (balance.account_type_est) {
    case "Varad":
    case "Kulud":
      return balance.balance_type === "D" ? balance.balance : -balance.balance;
    case "Kohustused":
    case "Omakapital":
    case "Tulud":
      return balance.balance_type === "C" ? balance.balance : -balance.balance;
    default:
      return balance.balance;
  }
}

function sumStatementBalances(
  balances: AccountBalance[],
  predicate: (balance: AccountBalance) => boolean,
): number {
  return roundMoney(
    balances
      .filter(predicate)
      .reduce((sum, balance) => sum + statementAmount(balance), 0),
  );
}

function buildStatementLine(
  label: string,
  balances: AccountBalance[],
  predicate: (balance: AccountBalance) => boolean,
): StatementLine {
  const sourceAccounts = balances
    .filter(predicate)
    .map((balance) => ({
      account_id: balance.account_id,
      name: balance.name_est,
      ...rowEnglishName(balance),
      amount: roundMoney(statementAmount(balance)),
    }))
    .filter((account) => Math.abs(account.amount) >= 0.01);

  return {
    label,
    amount: roundMoney(sourceAccounts.reduce((sum, account) => sum + account.amount, 0)),
    source_accounts: sourceAccounts,
  };
}

// Signed P&L line: income (Tulud) adds, expense (Kulud) subtracts — used for
// net lines (financial result, unmapped remainder) that combine both types.
function buildSignedProfitAndLossLine(
  label: string,
  balances: AccountBalance[],
  predicate: (balance: AccountBalance) => boolean,
): StatementLine {
  const sourceAccounts = balances
    .filter(predicate)
    .map((balance) => ({
      account_id: balance.account_id,
      name: balance.name_est,
      ...rowEnglishName(balance),
      amount: roundMoney(balance.account_type_est === "Kulud" ? -statementAmount(balance) : statementAmount(balance)),
    }))
    .filter((account) => Math.abs(account.amount) >= 0.01);

  return {
    label,
    amount: roundMoney(sourceAccounts.reduce((sum, account) => sum + account.amount, 0)),
    source_accounts: sourceAccounts,
  };
}

function sumPostingAmounts(postings: PostingPreview[], type: PostingType): number {
  return roundMoney(postings.filter((posting) => posting.type === type).reduce((sum, posting) => sum + posting.amount, 0));
}

function buildUnresolvedItems(
  dateFrom: string,
  dateTo: string,
  allJournals: Journal[],
  allTransactions: Transaction[],
  allSales: SaleInvoice[],
  allPurchases: PurchaseInvoice[],
): UnresolvedItems {
  const unconfirmedJournals = allJournals.filter((journal) =>
    !journal.is_deleted &&
    !journal.registered &&
    journal.effective_date >= dateFrom &&
    journal.effective_date <= dateTo,
  );

  const unconfirmedTransactions = allTransactions.filter((transaction) =>
    isProjectTransaction(transaction) &&
    transaction.date >= dateFrom &&
    transaction.date <= dateTo,
  );

  const unconfirmedSales = allSales.filter((invoice) =>
    !invoice.is_deleted &&
    invoice.status === "PROJECT" &&
    invoice.journal_date >= dateFrom &&
    invoice.journal_date <= dateTo,
  );

  const unconfirmedPurchases = allPurchases.filter((invoice) =>
    !invoice.is_deleted &&
    invoice.status === "PROJECT" &&
    invoice.journal_date >= dateFrom &&
    invoice.journal_date <= dateTo,
  );

  return {
    review_sha256: createHash("sha256").update(canonicalPlanJson({
      journals: unconfirmedJournals,
      transactions: unconfirmedTransactions,
      sales: unconfirmedSales,
      purchases: unconfirmedPurchases,
    })).digest("hex"),
    unconfirmed_journals: {
      count: unconfirmedJournals.length,
      items: unconfirmedJournals.slice(0, 20).map((journal) => ({
        id: journal.id!,
        date: journal.effective_date,
        title: wrapUntrustedOcr(journal.title),
      })),
    },
    unconfirmed_transactions: {
      count: unconfirmedTransactions.length,
      items: unconfirmedTransactions.slice(0, 20).map((transaction) => ({
        id: transaction.id!,
        date: transaction.date,
        amount: transaction.base_amount ?? transaction.amount,
        description: wrapUntrustedOcr(transaction.description ?? undefined),
      })),
    },
    unconfirmed_sale_invoices: {
      count: unconfirmedSales.length,
      items: unconfirmedSales.slice(0, 20).map((invoice) => ({
        id: invoice.id!,
        number: invoice.number ?? `${invoice.number_prefix ?? ""}${invoice.number_suffix}`,
        client: wrapUntrustedOcr(invoice.client_name ?? undefined) ?? "",
        gross: effectiveGross(invoice),
      })),
    },
    unconfirmed_purchase_invoices: {
      count: unconfirmedPurchases.length,
      items: unconfirmedPurchases.slice(0, 20).map((invoice) => ({
        id: invoice.id!,
        number: wrapUntrustedOcr(invoice.number) ?? "",
        client: wrapUntrustedOcr(invoice.client_name ?? undefined) ?? "",
        gross: effectiveGross(invoice),
      })),
    },
    total_issues:
      unconfirmedJournals.length +
      unconfirmedTransactions.length +
      unconfirmedSales.length +
      unconfirmedPurchases.length,
  };
}

// Re-exported: callers and tests import the detector from here.
export { isYearEndClosingJournal };

function chartLabel(accounts: Account[], id: number, fallback: string): string {
  const account = accounts.find((candidate) => candidate.id === id);
  return account ? accountLabel(account) : fallback;
}

function buildBalanceLine(balance: AccountBalance): StatementLine {
  const amount = roundMoney(statementAmount(balance));
  return {
    label: balance.name_est,
    ...rowEnglishName(balance, "label_eng"),
    amount,
    source_accounts: [{
      account_id: balance.account_id,
      name: balance.name_est,
      ...rowEnglishName(balance),
      amount,
    }],
  };
}

function resolveCloseAccounts(accounts: Account[], reserveOverride?: number, reportOnly = false): CloseAccounts {
  return resolveChartCloseAccounts(accounts, reserveOverride, reportOnly ? readCurrentYearProfitAccountRule() : getCurrentYearProfitAccountRule());
}

/** First open date for the month-end EMTA check. Carry earlier findings until
 * an actual close, never just an inferred anniversary or 1 January. Keep the
 * month containing the closing date reviewable in its own checklist. */
export function openBooksStart(accounts: Account[], journals: Journal[], monthStart: string, monthEnd: string): string {
  const ids = resolveCloseAccounts(accounts);
  // The transfer dated in this month can name a period that ended last month.
  const registered = journals.filter(j => j.registered === true && !j.is_deleted &&
    !isOpeningBalanceJournal(j) && j.effective_date <= monthEnd);
  let start = "0001-01-01";
  for (const { to } of nativeClosePeriods(registered, ids)) {
    if (to < monthStart && to >= start) start = dayAfter(to);
  }
  for (const journal of registered) {
    const date = journal.effective_date;
    if (date < start || date >= monthStart) continue;
    const year = Number(date.slice(0, 4));
    const namedResult = journal.document_number === yearEndResultDocumentNumber(year);
    if (((namedResult || date.endsWith("-12-31")) && !isNumberedForOtherYear(journal, year) &&
          isResultEntryShape(journal, ids) && movesPostedResult(journal, ids)) ||
        isPostedLegacyClose(journal, year, ids)) {
      start = dayAfter(date);
    }
  }
  return start;
}

/**
 * The resolved financial year containing `date` (the year it ends in, as the
 * year-end tools name it), or undefined when no year can be resolved without
 * the owner (a FinancialPeriodError). `unreadable_close` is a closing entry the
 * period could not take into account. Read errors propagate.
 */
export async function resolveFinancialYearContaining(api: ApiContext, date: string, read: { fresh?: boolean; reportOnly?: boolean } = { reportOnly: true }): Promise<{ year: number; period: FinancialPeriod; unreadable_close?: Journal } | undefined> {
  const [accounts, { journals }] = await Promise.all([api.readonly.getAccounts(), loadJournalsWithOpeningBalance(api, read)]);
  return financialYearContaining(accounts, journals, date, read.reportOnly);
}
/** The same over journals that are already read. */
export function financialYearContaining(accounts: Account[], journals: Journal[], date: string, reportOnly?: boolean) {
  const ids = resolveCloseAccounts(accounts, undefined, reportOnly);
  const [unreadable] = unreadableCloses(journals, ids);
  const calendarYear = Number(date.slice(0, 4));
  for (const year of [calendarYear, calendarYear + 1]) {
    try {
      const period = resolveFinancialPeriod({ year, journals, accounts: ids });
      if (period.from <= date && date <= period.to) return { year, period, ...(unreadable ? { unreadable_close: unreadable } : {}) };
    } catch (error) {
      if (error instanceof FinancialPeriodError) continue;
      throw error;
    }
  }
  return undefined;
}

/** Id of the registered YEAR_CLOSING journal e-arveldaja booked for the financial year ending `periodTo`, if any. */
export async function nativeCloseJournalId(api: ApiContext, journals: Journal[], periodTo: string): Promise<number | undefined> {
  const ids = resolveCloseAccounts(await api.readonly.getAccounts());
  return nativeClosePeriods(journals.filter((journal) => journal.operation_type === "YEAR_CLOSING"), ids)
    .find((entry) => entry.to === periodTo && entry.journal_id !== null)?.journal_id ?? undefined;
}

type ExistingCloseKind = "legacy_yecl" | "result_entry" | "retained_transfer";

// Net debit − credit on one account (a profit transfer debits 2970).
function netDebit(journals: Journal[], accountId: number): number {
  return roundMoney(-netCredit(journals, accountId));
}

/**
 * Warnings for the calculated-result account (9000). Posting to it IS the
 * standard RIK close (entry A), so only postings OUTSIDE a closing entry, or a
 * closing entry whose amount differs from the year's result, are flagged.
 */
function buildCalculatedResultWarnings(
  accounts: Account[],
  allJournals: Journal[],
  year: number,
  period: FinancialPeriod,
  ids: CloseAccounts,
  netProfit: number,
  misplaced: Journal[] = [],
): string[] {
  const { from, to } = period;
  const warnings: string[] = [];
  const resultEntries = resolveResultEntries(allJournals, year, period, ids, netProfit, findExistingCloseJournals(allJournals, year, ids, period, dayAfter(to)));
  const outside = allJournals.filter((journal) =>
    !journal.is_deleted && journal.registered &&
    journal.effective_date >= from && journal.effective_date <= to &&
    !resultEntries.includes(journal) && !misplaced.includes(journal) && !isCloseResultEntry(journal, year, ids, to),
  );
  const outsideAmount = roundMoney(-netCredit(outside, ids.calculatedResult));
  if (Math.abs(outsideAmount) >= 0.01) {
    warnings.push(
      `Account ${ids.calculatedResult} (${chartLabel(accounts, ids.calculatedResult, "Arvestuslik koondtulemus")}) carries ${outsideAmount} EUR (debit − credit) from postings outside ` +
      `the RIK year-end result entry (${to}, ${ids.calculatedResult} ↔ ${ids.currentYearProfit}). It is excluded from the ` +
      "income statement; review and move those postings to the correct revenue/expense accounts.",
    );
  }
  if (resultEntries.length > 0) {
    const booked = netCredit(resultEntries, ids.currentYearProfit);
    if (!eurosWithinTolerance(booked, netProfit, 0)) {
      warnings.push(
        `The ${year} year-end result entry (journal ${resultEntries.map((journal) => journal.id).join(", ")}) books ${booked} EUR to ` +
        `${ids.currentYearProfit}, but the ${year} result is ${netProfit} EUR. Revenue/expense postings may have changed after the close — ` +
        "correct the result entry.",
      );
    }
  }
  return warnings;
}

function makeProposal(
  title: string,
  effectiveDate: string,
  documentNumber: string,
  rationale: string,
  postings: PostingPreview[],
): JournalProposal {
  const debit = sumPostingAmounts(postings, "D");
  const credit = sumPostingAmounts(postings, "C");
  return {
    source: "closing",
    auto_executable: true,
    dry_run: true,
    title,
    effective_date: effectiveDate,
    document_number: documentNumber,
    rationale,
    postings,
    totals: { debit, credit, difference: roundMoney(debit - credit) },
  };
}

function postingNames(accountsById: Map<number, Account>, id: number, fallback: string) {
  const account = accountsById.get(id);
  return { account_name: account?.name_est ?? fallback, ...englishName(account, "account_name_eng") };
}

// Entry A (last day of the year): profit D 9000 / K 2970, loss D 2970 / K 9000.
function buildResultEntryProposal(
  year: number,
  netProfit: number,
  ids: CloseAccounts,
  accountsById: Map<number, Account>,
  periodEnd: string,
): JournalProposal {
  const amount = roundMoney(Math.abs(netProfit));
  const profit = netProfit > 0;
  const names = (id: number, fallback: string) => postingNames(accountsById, id, fallback);
  return makeProposal(
    `Majandusaasta lõpetamine ${year}`,
    periodEnd,
    yearEndResultDocumentNumber(year),
    `RIK e-arveldaja year-end close, entry 1: moves the ${year} ${profit ? "profit" : "loss"} (${netProfit} EUR = revenue − expenses, ` +
    `excluding ${ids.calculatedResult}) from ${ids.calculatedResult} to ${ids.currentYearProfit}. Revenue and expense accounts are NOT zeroed.`,
    [
      { accounts_id: ids.calculatedResult, ...names(ids.calculatedResult, "Arvestuslik koondtulemus"), type: profit ? "D" : "C", amount, description: `Aruandeaasta ${profit ? "kasum" : "kahjum"} ${year}` },
      { accounts_id: ids.currentYearProfit, ...names(ids.currentYearProfit, "Aruandeaasta kasum (kahjum)"), type: profit ? "C" : "D", amount, description: `Aruandeaasta ${profit ? "kasum" : "kahjum"} ${year}` },
    ],
  );
}

// Entry B (first day of the next year): profit D 2970 / K 2960 (part optionally
// K 2940), loss D 2960 / K 2970.
function buildTransferEntryProposal(
  year: number,
  result: number,
  reserveAmount: number,
  ids: CloseAccounts,
  accountsById: Map<number, Account>,
  transferDate: string,
): JournalProposal {
  const amount = roundMoney(Math.abs(result));
  const profit = result > 0;
  const names = (id: number, fallback: string) => postingNames(accountsById, id, fallback);
  const description = `Aruandeaasta ${year} ${profit ? "kasum" : "kahjum"}`;
  const postings: PostingPreview[] = profit
    ? [
      { accounts_id: ids.currentYearProfit, ...names(ids.currentYearProfit, "Aruandeaasta kasum (kahjum)"), type: "D", amount, description },
      ...(amount - reserveAmount >= 0.005
        ? [{ accounts_id: ids.retainedEarnings, ...names(ids.retainedEarnings, "Eelmiste perioodide jaotamata kasum (kahjum)"), type: "C" as const, amount: roundMoney(amount - reserveAmount), description }]
        : []),
      ...(reserveAmount >= 0.005
        ? [{ accounts_id: ids.reserve, ...names(ids.reserve, "Kohustuslik reservkapital"), type: "C" as const, amount: reserveAmount, description: `Reservkapitali eraldis ${year}` }]
        : []),
    ]
    : [
      { accounts_id: ids.retainedEarnings, ...names(ids.retainedEarnings, "Eelmiste perioodide jaotamata kasum (kahjum)"), type: "D", amount, description },
      { accounts_id: ids.currentYearProfit, ...names(ids.currentYearProfit, "Aruandeaasta kasum (kahjum)"), type: "C", amount, description },
    ];
  return makeProposal(
    `Aruandeaasta ${year} tulemuse kandmine eelmiste perioodide jaotamata kasumisse`,
    transferDate,
    yearEndTransferDocumentNumber(year),
    `RIK e-arveldaja year-end close, entry 2: transfers the ${year} result (${result} EUR) from ${ids.currentYearProfit} to ` +
    `${ids.retainedEarnings}${reserveAmount >= 0.005 ? `, of which ${reserveAmount} EUR to reserve capital ${ids.reserve}` : ""}.`,
    postings,
  );
}

function buildAccrualReview(
  yearEndBalances: AccountBalance[],
  accountsById: Map<number, Account>,
  unresolvedItems: UnresolvedItems,
): YearEndCloseAnalysis["accrual_review"] {
  const prepaidExpenseReview = yearEndBalances
    .filter((balance) => inRange(balance.account_id, 1500, 1599))
    .filter((balance) => !accountsById.get(balance.account_id)?.is_vat_account)
    .map((balance) => ({
      account_id: balance.account_id,
      account_name: balance.name_est,
      ...rowEnglishName(balance, "account_name_eng"),
      balance: roundMoney(statementAmount(balance)),
      reason: "Non-VAT 15xx balance at year-end suggests a prepaid expense or cut-off item that should be reviewed.",
    }))
    .filter((item) => Math.abs(item.balance) >= 0.01);

  // Standard chart: 26xx payroll/dividend/interest payables and accruals
  // (2612 puhkusereserv, 2690 muud viitvõlad), 27xx short-term provisions and
  // grants. 29xx is Omakapital, not a liability.
  const accruedLiabilityReview = yearEndBalances
    .filter((balance) => balance.account_type_est === "Kohustused" && (
      inRange(balance.account_id, 2600, 2799) ||
      (inRange(balance.account_id, 2300, 2399) &&
        /accr|viit|intress|puhkus|reserv|provis/i.test(`${balance.name_est} ${balance.name_eng}`))
    ))
    .map((balance) => ({
      account_id: balance.account_id,
      account_name: balance.name_est,
      ...rowEnglishName(balance, "account_name_eng"),
      balance: roundMoney(statementAmount(balance)),
      reason: "Year-end liability/provision balance looks accrual-related and should be tied to supporting calculations.",
    }))
    .filter((item) => Math.abs(item.balance) >= 0.01);

  const limitations = [
    "The e-arveldaja API does not expose enough structured service-period data to derive prepaid expense and accrued liability journals reliably.",
    "Automatic accrual entries are therefore limited to high-confidence review flags; ambiguous cut-off items should be assessed manually.",
  ];

  if (unresolvedItems.unconfirmed_purchase_invoices.count > 0 || unresolvedItems.unconfirmed_journals.count > 0) {
    limitations.push(
      "Unconfirmed purchase invoices or journals inside the fiscal year may indicate missing expense accruals; resolve those documents before finalizing closing entries.",
    );
  }

  return {
    automatic_entries: [],
    prepaid_expense_review: prepaidExpenseReview,
    accrued_liability_review: accruedLiabilityReview,
    limitations,
  };
}

interface YearEndCloseOptions {
  annualReportOutsideEArveldaja?: boolean;
  reserveCapitalAmount?: number;
  reserveCapitalAccount?: number;
  allowAdditionalTransfer?: boolean;
  periodStart?: string;
  periodEnd?: string;
  /** A preview compares the share method with the report that the owner files. */
  shareCheck?: { reportType: AnnualReportType | undefined; standard?: "EFS" | "other" | undefined };
}

async function analyzeYearEndClose(
  api: ApiContext,
  year: number,
  options: YearEndCloseOptions = {},
  fresh = false,
): Promise<YearEndCloseAnalysis | { error: string; details: string[] }> {
  const [accounts, { journals: allJournals }, allTransactions, allSales, allPurchases] = await Promise.all([
    api.readonly.getAccounts({ fresh }),
    // Drafts count (existing close entries): their postings are read past the postings store.
    loadJournalsWithOpeningBalance(api, { fresh }),
    api.transactions.listAll(),
    api.saleInvoices.listAll(),
    api.purchaseInvoices.listAll(),
  ]);
  const ids = resolveCloseAccounts(accounts, options.reserveCapitalAccount);
  const period = resolveFinancialPeriod({ year, periodStart: options.periodStart, periodEnd: options.periodEnd, journals: allJournals, accounts: ids });
  const { from, to } = period;
  // Entry 2 is dated the day after the financial year; the next financial
  // year runs to nextPeriodEnd (for 31.12: the whole next calendar year).
  const transferDate = dayAfter(to);
  const nextPeriodEnd = dayBefore(shiftMonths(transferDate, 12));
  const onTransferDate = transferDate.endsWith("-01-01") ? "1 January" : transferDate;
  const [yearEndBalances, yearProfitAndLossBalances] = await Promise.all([
    computeAllBalances(api, undefined, to, { preloadedAccounts: accounts, preloadedJournals: allJournals }),
    computeAllBalances(api, from, to, {
      preloadedAccounts: accounts,
      preloadedJournals: allJournals,
      journalFilter: (journal) => !isYearEndClosingJournal(journal, year, ids.currentYearProfit, ids.profitAndLoss),
    }),
  ]);

  const reserveAmount = roundMoney(options.reserveCapitalAmount ?? 0);
  const accountErrors = validateAccounts(accounts, [
    { id: ids.calculatedResult, label: "Calculated result account" },
    { id: ids.currentYearProfit, label: "Current year profit account" },
    { id: ids.retainedEarnings, label: "Retained earnings account" },
    ...(reserveAmount > 0 ? [{ id: ids.reserve, label: "Reserve capital account" }] : []),
  ]);
  // A saved rule or a custom chart selects an account; it never establishes its role.
  const typeOf = (id: number) => accounts.find((account) => account.id === id)?.account_type_est;
  const wrongRole = (id: number, label: string, types: string[]) => {
    const type = typeOf(id);
    if (type !== undefined && !types.includes(type)) accountErrors.push(`${label} ${id} is ${type}, but the closing entries need an account of type ${types.join("/")}. Nothing was written.`);
  };
  wrongRole(ids.calculatedResult, "Calculated result account", ["Tulud", "Kulud"]);
  wrongRole(ids.currentYearProfit, "Current year profit account", ["Omakapital"]);
  wrongRole(ids.retainedEarnings, "Retained earnings account", ["Omakapital"]);
  // The standard reserve and share capital numbers say nothing about an account the chart itself names as current-year profit.
  const namedProfit = CURRENT_YEAR_PROFIT_NAME.test(accounts.find((account) => account.id === ids.currentYearProfit)?.name_est ?? "");
  if (ids.currentYearProfit === ids.retainedEarnings ||
    (!namedProfit && [resolveShareCapitalAccount(accounts), ...resolveRestrictedReserveAccounts(accounts)].includes(ids.currentYearProfit))) {
    accountErrors.push(`Current year profit account ${ids.currentYearProfit} is the company's retained earnings, share capital or reserve account. Correct the accounting rule "Current year profit account". Nothing was written.`);
  }
  if (reserveAmount > 0) {
    const reserve = accounts.find((account) => account.id === ids.reserve);
    // The caller's override selects a target; it never establishes its role.
    if (reserve?.account_type_est !== "Omakapital" || !resolveRestrictedReserveAccounts(accounts, false).includes(ids.reserve) ||
      [ids.calculatedResult, ids.currentYearProfit, ids.retainedEarnings].includes(ids.reserve)) {
      accountErrors.push(`Reserve capital account ${ids.reserve} must be an independently identified Omakapital reserve, distinct from the other closing accounts. Nothing was written.`);
    }
  }
  if (accountErrors.length > 0) {
    return {
      error: "Account validation failed",
      details: accountErrors,
    };
  }

  const accountsById = new Map(accounts.map((account) => [account.id, account]));
  const unresolvedItems = buildUnresolvedItems(from, to, allJournals, allTransactions, allSales, allPurchases);
  const existing = findExistingCloseJournals(allJournals, year, ids, period, transferDate);

  const isIncomeStatementAccount = (balance: AccountBalance) => balance.account_id !== ids.calculatedResult;
  const assets = sumStatementBalances(yearEndBalances, (balance) => balance.account_type_est === "Varad");
  const liabilities = sumStatementBalances(yearEndBalances, (balance) => balance.account_type_est === "Kohustused");
  const equity = sumStatementBalances(yearEndBalances, (balance) => balance.account_type_est === "Omakapital");
  // Open P&L across ALL periods up to year-end, 9000 included — exactly the
  // amount compute_balance_sheet folds into equity. After entry A the year's
  // P&L and the 9000 debit cancel here while the result sits in 2970.
  const openProfitAndLoss = roundMoney(
    sumStatementBalances(yearEndBalances, (balance) => balance.account_type_est === "Tulud") -
    sumStatementBalances(yearEndBalances, (balance) => balance.account_type_est === "Kulud"),
  );
  const revenue = sumStatementBalances(yearProfitAndLossBalances, (balance) =>
    balance.account_type_est === "Tulud" && isIncomeStatementAccount(balance));
  const expenses = sumStatementBalances(yearProfitAndLossBalances, (balance) =>
    balance.account_type_est === "Kulud" && isIncomeStatementAccount(balance));
  const netProfit = roundMoney(revenue - expenses);
  const equityIncludingCurrentYearResult = roundMoney(equity + openProfitAndLoss);
  const balanceDifference = roundMoney(assets - liabilities - equityIncludingCurrentYearResult);

  const warnings: string[] = [];
  const blockedEntries: BlockedCloseEntry[] = [];
  const transferDocumentNumber = yearEndTransferDocumentNumber(year);

  // Entry A: an existing result entry (or legacy YECL) must move exactly the
  // year's result in the right direction (profit → credit 2970). Anything else
  // is not a close — and entry B must never be derived from it.
  // A YEC-RESULT-YYYY moved to another day is still this year's entry 1
  // (measured against 2970 like the others), but never a correct one.
  const numberedOrOnDate = [...resolveResultEntries(allJournals, year, period, ids, netProfit, existing), ...existing.misdatedResult];
  const titledPeriods = nativeClosePeriods(allJournals, ids);
  const closesOtherPeriod = (journal: Journal) => {
    const named = titledPeriods.filter((entry) => entry.journal_id === journal.id);
    return named.length > 0 && named.every((entry) => entry.to !== to);
  };
  const equityAccounts = new Set(accounts.filter((account) => account.account_type_est === "Omakapital").map((account) => account.id));
  const misplacedResult = numberedOrOnDate.length > 0 ? [] : findMisplacedResultEntries(
    allJournals.filter((journal) => !closesOtherPeriod(journal)), year, period, nextPeriodEnd, ids.calculatedResult, equityAccounts, netProfit, openProfitAndLoss);
  const resultJournals = [...numberedOrOnDate, ...misplacedResult];
  const resultEntryBooked = resultJournals.length > 0;
  const bookedResult = netCredit(resultJournals, ids.currentYearProfit);
  // A YEC-RESULT-YYYY found by number alone must still post only 9000 ↔ 2970;
  // e.g. an edited D 2960 / K 2970 draft moves the right amount but is no close.
  const malformedResultJournals = existing.result.filter((journal) => !isResultEntryShape(journal, ids));
  // A misdated entry is a mismatch too, but its amount warning is suppressed
  // when only the date is wrong: the date warning below names the problem.
  const resultAmountOrShapeWrong = !eurosWithinTolerance(bookedResult, netProfit, 0) || malformedResultJournals.length > 0;
  const resultEntryMismatch = resultEntryBooked && (resultAmountOrShapeWrong || existing.misdatedResult.length > 0 || misplacedResult.length > 0);
  for (const journal of existing.misdatedResult) {
    const reason = `Journal ${journal.id} carries ${yearEndResultDocumentNumber(year)} but is dated ${journal.effective_date} instead of ${to}.`;
    blockedEntries.push({ document_number: yearEndResultDocumentNumber(year), reason, resolution: "correct_result_entry" });
    warnings.push(`${reason} Re-date it to ${to} (or delete it) and run prepare_year_end_close again.`);
  }
  for (const journal of misplacedResult) {
    const targets = [...new Set((journal.postings ?? []).filter((posting) => !posting.is_deleted && posting.accounts_id !== ids.calculatedResult).map((posting) => posting.accounts_id))];
    const reason = `Journal ${journal.id} dated ${journal.effective_date} already moves ${netDebit([journal], ids.calculatedResult)} EUR from ${ids.calculatedResult} to ${targets.join(", ")}. ` +
      `It may be the ${year} result entry (the ${year} result is ${netProfit} EUR), so no second one is proposed.`;
    blockedEntries.push({ document_number: yearEndResultDocumentNumber(year), reason, resolution: "correct_result_entry" });
    warnings.push(`${reason} Check which year it closes. If it is the ${year} entry, correct it to ${ids.calculatedResult} ↔ ${ids.currentYearProfit} for the ${year} result, dated ${to}. ` +
      `If it closes another year, give it the document number YEC-RESULT-<year> of that year. Then run prepare_year_end_close again.`);
  }
  // What entry A put (or will put) on 2970 is what entry B must move on.
  const expectedTransfer = resultEntryBooked ? bookedResult : netProfit;
  const matchesExpected = (amount: number) => eurosWithinTolerance(amount, expectedTransfer, 0);

  // Same reconciliation generate_annual_report_data uses: 2970 + open P&L
  // (9000 included) at year-end minus this year's result is what earlier years
  // left unclosed or untransferred.
  const currentYearProfitBalance = sumStatementBalances(yearEndBalances, (balance) => balance.account_id === ids.currentYearProfit);
  const priorYearResidual = roundMoney(currentYearProfitBalance + openProfitAndLoss - netProfit);

  // Entry B: the Jan 1 entries are matched structurally; operators also book
  // the transfer by hand on any other date of the next year (live practice:
  // 1 December), so those count when their 2970 debit equals the result.
  const transferAccounts = { currentYearProfit: ids.currentYearProfit, retainedEarnings: ids.retainedEarnings, reserves: ids.reserves };
  const onDateBooked = netDebit(existing.transfer, ids.currentYearProfit);
  // Off-date candidates: transfer-shaped journals of the next year or of
  // 31 December of this year, plus YEC-RETAINED-YYYY on ANY date (its number
  // is this year's transfer even when booked years late).
  const sameYearEnd = to;
  // An unnumbered 31 December transfer is inside the year-end balances, so
  // adding it back to the residual gives what earlier years left on 2970.
  // When it moves exactly that (non-zero) amount it is an earlier year's late
  // transfer; if it equally matches this year's result it is ambiguous.
  const isUnnumberedYearEnd = (journal: Journal) =>
    journal.effective_date === sameYearEnd && journal.document_number !== transferDocumentNumber;
  // Only a registered journal is inside the year-end balances; a draft was
  // never subtracted, so there is nothing to add back.
  const isEarlierYearsLateTransfer = (journal: Journal) => {
    const residualWithout = roundMoney(priorYearResidual + (journal.registered ? netDebit([journal], ids.currentYearProfit) : 0));
    return Math.abs(residualWithout) >= 0.01 && eurosWithinTolerance(netDebit([journal], ids.currentYearProfit), residualWithout, 0);
  };
  const sameYearEndAmbiguous: Journal[] = [];
  const offDateCandidates = allJournals.filter((journal) => {
    if (journal.is_deleted || isOpeningBalanceJournal(journal) || existing.transfer.includes(journal) || isNumberedForOtherYear(journal, year)) return false;
    if (journal.document_number === transferDocumentNumber) return true;
    if (!((journal.effective_date > to && journal.effective_date <= nextPeriodEnd) || journal.effective_date === sameYearEnd) ||
      !isRetainedTransferShape(journal, transferAccounts)) return false;
    if (isUnnumberedYearEnd(journal) && isEarlierYearsLateTransfer(journal)) {
      if (!matchesExpected(onDateBooked + netDebit([journal], ids.currentYearProfit))) return false;
      sameYearEndAmbiguous.push(journal);
    }
    return true;
  });
  // Same for YEC-RETAINED-YYYY found by number alone: it must post only
  // 2970 ↔ 2960 (+ reserve), or it is no transfer and needs manual review.
  const malformedTransferJournals = [...existing.transfer, ...offDateCandidates]
    .filter((journal) => !isRetainedTransferShape(journal, transferAccounts));
  // An unnumbered 31 December transfer is inside the year-end balances, so the
  // prior-year residual cannot tell whose it is — never accept it as a match.
  const offDateMatches = malformedTransferJournals.length > 0 || (existing.transfer.length > 0 && matchesExpected(onDateBooked))
    ? []
    : offDateCandidates.filter((journal) =>
      (journal.effective_date !== sameYearEnd || journal.document_number === transferDocumentNumber) &&
      matchesExpected(onDateBooked + netDebit([journal], ids.currentYearProfit)));
  // A matching off-date entry may equally be an earlier year's late transfer
  // when that earlier result is still sitting untransferred on 2970.
  // Its YEC-RETAINED-YYYY number already says which year it belongs to.
  const offDateAmbiguous = sameYearEndAmbiguous.length > 0 || offDateMatches.length > 1 || (offDateMatches.length === 1 &&
    offDateMatches[0]!.document_number !== transferDocumentNumber && Math.abs(priorYearResidual) >= 0.01 &&
    eurosWithinTolerance(netDebit(offDateMatches, ids.currentYearProfit), priorYearResidual, 0));
  const describeJournals = (journals: Journal[]) =>
    journals.map((journal) => `${journal.id} (${journal.effective_date}: ${netDebit([journal], ids.currentYearProfit)} EUR)`).join(", ");

  let transferState: YearEndCloseAnalysis["close_status"]["retained_transfer_entry"];
  let transferJournals = existing.transfer;
  let transferAmount = 0;
  let transferNeedsAcknowledgement = false;
  if (existing.transfer.length === 0 && offDateCandidates.length === 0) {
    transferState = Math.abs(expectedTransfer) >= 0.01 ? "proposed" : "not_needed";
    transferAmount = expectedTransfer;
  } else if (existing.transfer.length > 0 && malformedTransferJournals.length === 0 && matchesExpected(onDateBooked) &&
    offDateCandidates.length === 0) {
    transferState = "exists";
  } else if (offDateMatches.length === 1 && offDateCandidates.length === 1 && !offDateAmbiguous) {
    transferState = "exists";
    transferJournals = [...existing.transfer, offDateMatches[0]!];
  } else {
    const remainder = roundMoney(expectedTransfer - onDateBooked);
    // Only a same-direction remainder that does not exceed the result can be
    // proposed; an over-transfer or a reversed transfer needs manual review.
    // Off-date transfers cannot be attributed to this year with certainty, so
    // any of them makes the remainder unknowable — manual review as well.
    // A further next-year transfer beside a complete one is a possible
    // duplicate (or another year's) — also manual review, never "closed".
    const remainderIsSafe = offDateCandidates.length === 0 && malformedTransferJournals.length === 0 && Math.abs(remainder) >= 0.01 && Math.sign(remainder) === Math.sign(expectedTransfer) &&
      Math.abs(remainder) <= Math.abs(expectedTransfer) + 0.005;
    transferState = offDateAmbiguous ? "ambiguous" : "mismatch";
    const found = [...existing.transfer, ...offDateCandidates];
    warnings.push(
      `Journal(s) ${describeJournals(found)} transfer between ${ids.currentYearProfit} and ${ids.retainedEarnings} for ${year} ` +
      `(net ${ids.currentYearProfit} debit shown), but the ${year} result to transfer is ${expectedTransfer} EUR` +
      (offDateAmbiguous
        ? ` and it cannot be told which year each belongs to (an earlier year's ${roundMoney(priorYearResidual + netDebit(sameYearEndAmbiguous.filter((journal) => journal.registered), ids.currentYearProfit))} EUR is still untransferred on ${ids.currentYearProfit}).`
        : `; booked on ${onTransferDate}: ${onDateBooked} EUR.`) +
      (malformedTransferJournals.length > 0
        ? ` Journal(s) ${malformedTransferJournals.map((journal) => journal.id).join(", ")} carry ${transferDocumentNumber} but also post outside ` +
          `${ids.currentYearProfit}/${ids.retainedEarnings}/reserves.`
        : "") +
      (remainderIsSafe
        ? ` Only the remaining ${remainder} EUR is proposed, and ${transferDocumentNumber} is booked only with allow_additional_transfer=true.`
        : ` No further transfer is proposed — correct the existing transfer(s) by hand.`),
    );
    if (remainderIsSafe) {
      transferAmount = remainder;
      transferNeedsAcknowledgement = !options.allowAdditionalTransfer;
      if (transferNeedsAcknowledgement) {
        blockedEntries.push({
          document_number: transferDocumentNumber,
          reason: `An existing ${year} transfer (${describeJournals(found)}) differs from the result to transfer (${expectedTransfer} EUR) or is ambiguous.`,
          resolution: "allow_additional_transfer",
        });
      }
    } else {
      blockedEntries.push({
        document_number: transferDocumentNumber,
        reason: `The existing ${year} transfer (${describeJournals(found)}) exceeds, reverses or duplicates the result to transfer (${expectedTransfer} EUR).` +
          (found.some(isUnnumberedYearEnd)
            ? ` Note: an unnumbered ${ids.currentYearProfit} transfer dated ${sameYearEnd} cannot be attributed to a financial year. Establish from its source document and the owner which year's result it transfers before renumbering or re-dating it (YEC-RETAINED-<that year>); it stays held until then.`
            : ""),
        resolution: "manual_review",
      });
    }
  }
  if (resultEntryMismatch && Math.abs(transferAmount) >= 0.01) {
    // Never derive entry B from a wrong entry A (reversed or stale amount).
    transferAmount = 0;
    transferNeedsAcknowledgement = false;
    if (transferState === "proposed") transferState = "blocked";
    const staleBlocker = blockedEntries.findIndex((entry) => entry.document_number === transferDocumentNumber);
    if (staleBlocker >= 0) blockedEntries.splice(staleBlocker, 1);
    blockedEntries.push({
      document_number: transferDocumentNumber,
      reason: misplacedResult.length > 0
        ? `Journal(s) ${misplacedResult.map((journal) => journal.id).join(", ")} may already be the ${year} result entry; settle that first.`
        : `The ${year} result entry (journal ${resultJournals.map((journal) => journal.id).join(", ")}) books ${bookedResult} EUR to ` +
        `${ids.currentYearProfit}, but the ${year} result is ${netProfit} EUR` +
        (malformedResultJournals.length > 0
          ? `, and journal(s) ${malformedResultJournals.map((journal) => journal.id).join(", ")} do not post only ${ids.calculatedResult} ↔ ${ids.currentYearProfit}.`
          : "."),
      resolution: "correct_result_entry",
    });
  }

  if (reserveAmount > 0 && Math.abs(transferAmount) >= 0.01) {
    if (transferAmount <= 0) {
      return {
        error: "Invalid reserve_capital_amount",
        details: [`reserve_capital_amount can only split a profit; the ${year} result to transfer is ${transferAmount} EUR.`],
      };
    }
    if (reserveAmount > transferAmount) {
      return {
        error: "Invalid reserve_capital_amount",
        details: [`reserve_capital_amount ${reserveAmount} EUR exceeds the ${year} profit to transfer (${transferAmount} EUR).`],
      };
    }
  }

  const resultProposal = !resultEntryBooked && Math.abs(netProfit) >= 0.01
    ? buildResultEntryProposal(year, netProfit, ids, accountsById, to)
    : null;
  const transferProposal = Math.abs(transferAmount) >= 0.01
    ? buildTransferEntryProposal(year, transferAmount, reserveAmount, ids, accountsById, transferDate)
    : null;
  if (transferProposal && transferNeedsAcknowledgement) {
    transferProposal.auto_executable = false;
    transferProposal.warnings = [
      `Not booked by execute_year_end_close unless allow_additional_transfer=true: a smaller ${year} transfer already exists on ${onTransferDate}; only the remainder is proposed.`,
    ];
  }
  const emptyJournalWarnings = journalsWithoutPostingsWarnings(allJournals, undefined, to);
  warnings.push(...emptyJournalWarnings);
  for (const proposal of emptyJournalWarnings.length > 0 ? [resultProposal, transferProposal] : []) {
    if (!proposal) continue;
    proposal.auto_executable = false;
    blockedEntries.push({ document_number: proposal.document_number, reason: emptyJournalWarnings[0]!, resolution: "manual_review" });
  }
  const accrualReview = buildAccrualReview(yearEndBalances, accountsById, unresolvedItems);

  const resultState: YearEndCloseAnalysis["close_status"]["result_entry"] = resultEntryMismatch
    ? "mismatch"
    : existing.legacy.length > 0 ? "legacy_yecl" : resultJournals.length > 0 ? "exists" : resultProposal ? "proposed" : "not_needed";
  const anythingBooked = resultEntryBooked || transferJournals.length > 0 || offDateCandidates.length > 0;
  const pendingCloseIds = [...new Set([...existing.legacy, ...resultJournals, ...transferJournals]
    .filter(j => j.registered !== true).map(j => j.id ?? "?"))];
  const complete = pendingCloseIds.length === 0 && (resultState === "exists" || resultState === "legacy_yecl" || resultState === "not_needed") &&
    (transferState === "exists" || transferState === "not_needed");
  const closeStatus: YearEndCloseAnalysis["close_status"]["status"] = !anythingBooked
    ? (resultProposal || transferProposal ? "open" : "nothing_to_close")
    : complete ? "closed" : "partially_closed";

  if (existing.legacy.length > 0) {
    warnings.push(
      `A legacy YECL-${year} closing journal (${existing.legacy.map((journal) => journal.id).join(", ")}) zeroes the revenue/expense accounts into ` +
      `${ids.currentYearProfit}. It is treated as entry 1 (never booked twice), but it breaks e-arveldaja's own income statement: ` +
      `RIK's method keeps revenue/expense balances and posts only ${ids.calculatedResult} ↔ ${ids.currentYearProfit}. If it is still a draft, ` +
      "delete it and re-run prepare_year_end_close.",
    );
  }
  if (pendingCloseIds.length) {
    warnings.push(`The ${year} close is incomplete. Closing drafts ${pendingCloseIds.join(", ")} are unregistered. Review them before confirming. Do not recreate them.`);
  }
  if (closeStatus === "closed") {
    warnings.push(`The ${year} year-end close already exists (both RIK entries found). Nothing is booked twice.`);
  } else if (closeStatus === "partially_closed" && (!pendingCloseIds.length || blockedEntries.length || resultProposal || transferProposal)) {
    warnings.push(blockedEntries.length > 0
      ? `The ${year} year-end close is partially booked and needs correction; see blocked_entries.`
      : `The ${year} year-end close is partially booked; only the missing entry is proposed.`);
  } else if (closeStatus === "nothing_to_close") {
    warnings.push(`The ${year} result is zero; no year-end closing entries are needed.`);
  }
  if (resultEntryMismatch && resultAmountOrShapeWrong && misplacedResult.length === 0) {
    const expectedSide = netProfit >= 0 ? `D ${ids.calculatedResult} / K ${ids.currentYearProfit}` : `D ${ids.currentYearProfit} / K ${ids.calculatedResult}`;
    warnings.push(
      `The ${year} result entry (journal ${resultJournals.map((journal) => journal.id).join(", ")}) moves ${bookedResult} EUR to ` +
      `${ids.currentYearProfit} (booked), but the ${year} result is ${netProfit} EUR (expected ${expectedSide} ${roundMoney(Math.abs(netProfit))} EUR). ` +
      (malformedResultJournals.length > 0
        ? `Journal(s) ${malformedResultJournals.map((journal) => journal.id).join(", ")} carry ${yearEndResultDocumentNumber(year)} but do not post only ` +
          `${ids.calculatedResult} ↔ ${ids.currentYearProfit}. `
        : "") +
      `It is not treated as the close: correct it before ${transferDocumentNumber} is booked.`,
    );
  }
  warnings.push(...buildCalculatedResultWarnings(accounts, allJournals, year, period, ids, netProfit, misplacedResult));
  if (Math.abs(priorYearResidual) >= 0.01) {
    warnings.push(
      `${chartLabel(accounts, ids.currentYearProfit, "Aruandeaasta kasum")} (${ids.currentYearProfit}: ${currentYearProfitBalance} EUR) + unclosed result (sulgemata tulem) (${openProfitAndLoss} EUR) at ${to} ` +
      `differs from the ${year} result (${netProfit} EUR) by ${priorYearResidual} EUR: an earlier year is not closed (RIK entry ` +
      `${ids.calculatedResult} ↔ ${ids.currentYearProfit}) or its result is not yet transferred ${ids.currentYearProfit} → ${ids.retainedEarnings}. ` +
      "Run prepare_year_end_close for the earlier year(s) first.",
    );
  }
  if (Math.abs(balanceDifference) >= 0.01) {
    warnings.push(`Balance sheet does not balance at ${to}. Difference: ${balanceDifference} EUR.`);
  }
  const emtaCitFindings = detectEmtaCitDoubleExpense({
    journals: allJournals, accounts: resolveEmtaCitAccounts(accounts), dateFrom: from, dateTo: to, checkCorrectionPeriod: true,
  });
  warnings.push(...emtaCitFindings.map(emtaCitDoubleExpenseWarning));

  const proposedJournalEntries = [
    ...accrualReview.automatic_entries,
    ...(resultProposal ? [resultProposal] : []),
    ...(transferProposal ? [transferProposal] : []),
  ];

  // e-arveldaja's own close: YEAR_CLOSING journals whose title names this period.
  const nativeIds = new Set(nativeClosePeriods(allJournals.filter((journal) => journal.operation_type === "YEAR_CLOSING"), ids)
    .filter((entry) => entry.to === to).map((entry) => entry.journal_id));
  const nativeJournals = allJournals.filter((journal) => !journal.is_deleted && journal.id != null && nativeIds.has(journal.id));
  const nativeKind = (journal: Journal): "result_entry" | "retained_transfer" | "other" =>
    isResultEntryShape(journal, ids) ? "result_entry" : isRetainedTransferShape(journal, transferAccounts) ? "retained_transfer" : "other";
  const nativeBooked = nativeJournals.length > 0;

  // execute_year_end_close books only with the fallback flag and never beside
  // a native close: the status must not advertise what execute refuses.
  const hasExecutableProposal = proposedJournalEntries.some((proposal) => proposal.auto_executable && Math.abs(proposal.totals.difference) < 0.01);
  const asOf = todayInTallinn();
  const preliminary = to >= asOf;
  const dateHold = "Financial period has not ended. Preview only until " + transferDate + " (Europe/Tallinn).";
  if (preliminary) warnings.push(dateHold);
  const shareMethod = options.shareCheck && shareMethodCheck({ ...options.shareCheck, period, accounts, journals: allJournals, facts: savedShareMethods() });
  if (shareMethod && shareMethod.status !== "compatible") warnings.push(shareMethodNote(shareMethod));
  const executeRefusal = preliminary ? dateHold : !hasExecutableProposal ? null
    : blockingEmtaFindings(emtaCitFindings).length ? emtaCloseHold(emtaCitFindings)
    : nativeBooked
      ? "e-arveldaja's own year-end close is booked for this financial year; execute_year_end_close books nothing beside it (native_year_end_close_exists). Check the closing journals in e-arveldaja."
      : options.annualReportOutsideEArveldaja !== true
        ? "e-arveldaja's annual report (\"Majandusaasta aruanne\") books the year-end entries itself; execute_year_end_close books the proposed fallback entries only " +
          "when the owner confirms the annual report is prepared outside e-arveldaja (preview again with annual_report_outside_e_arveldaja=true)."
        : null;
  const canExecute = hasExecutableProposal && executeRefusal === null;

  const recommendedToExecute = canExecute &&
    pendingCloseIds.length === 0 &&
    blockedEntries.length === 0 &&
    unresolvedItems.total_issues === 0 &&
    Math.abs(balanceDifference) < 0.01;
  const possibleDuplicates = nativeBooked
    ? [
      ...(resultEntryMismatch && nativeJournals.some((journal) => nativeKind(journal) === "result_entry")
        ? resultJournals.filter((journal) => !nativeJournals.includes(journal)) : []),
      ...((transferState === "mismatch" || transferState === "ambiguous") && nativeJournals.some((journal) => nativeKind(journal) === "retained_transfer")
        ? [...existing.transfer, ...offDateCandidates].filter((journal) => !nativeJournals.includes(journal)) : []),
    ].flatMap((journal) => journal.id == null ? [] : [journal.id])
    : [];
  if (nativeBooked) {
    warnings.push(
      `e-arveldaja's own year-end close for ${from}–${to} is booked (journal ${nativeJournals.map((journal) => journal.id).join(", ")}). ` +
      (resultEntryMismatch || transferState === "mismatch" || transferState === "ambiguous"
        ? `It does not agree with the computed result (${netProfit} EUR)` +
          (possibleDuplicates.length > 0 ? `; journal(s) ${possibleDuplicates.join(", ")} may duplicate it` : "") +
          ". Check the closing journals; execute_year_end_close never books beside the native close."
        : "Nothing is booked here."),
    );
  } else if (resultProposal || transferProposal) {
    warnings.push(
      "e-arveldaja's annual report (\"Majandusaasta aruanne\" in e-arveldaja) books the year-end entries itself; do not book them by hand. " +
      "The proposed entries are a fallback only, for an annual report prepared outside e-arveldaja (annual_report_outside_e_arveldaja=true).",
    );
  }

  const describeExisting = (journal: Journal, kind: ExistingCloseKind) => ({
    id: journal.id!,
    kind,
    date: journal.effective_date,
    title: wrapUntrustedOcr(journal.title),
    document_number: wrapUntrustedOcr(journal.document_number) ?? journal.document_number,
    registered: journal.registered === true,
  });

  return {
    year,
    period,
    as_of: asOf,
    preliminary,
    dry_run: true,
    method: "RIK e-arveldaja year-end close (Äriühingu majandusaasta lõpetamiskanded): " +
      `entry 1 on ${to} ${ids.calculatedResult} ↔ ${ids.currentYearProfit}, entry 2 on ${transferDate} ` +
      `${ids.currentYearProfit} → ${ids.retainedEarnings}. Revenue/expense accounts are not zeroed.`,
    accounts: {
      calculated_result: ids.calculatedResult,
      current_year_profit: ids.currentYearProfit,
      retained_earnings: ids.retainedEarnings,
      ...(reserveAmount > 0 ? { reserve_capital: ids.reserve } : {}),
    },
    current_year_result: {
      revenue,
      expenses,
      net_profit: netProfit,
    },
    balance_sheet_check: {
      assets,
      liabilities,
      equity_including_current_year_result: equityIncludingCurrentYearResult,
      difference: balanceDifference,
      balanced: Math.abs(balanceDifference) < 0.01,
    },
    unresolved_items: unresolvedItems,
    accrual_review: accrualReview,
    close_status: {
      status: closeStatus,
      result_entry: resultState,
      retained_transfer_entry: transferState,
    },
    proposed_journal_entries: proposedJournalEntries,
    blocked_entries: blockedEntries,
    existing_year_end_close_journals: [
      ...existing.legacy.map((journal) => describeExisting(journal, "legacy_yecl")),
      ...resultJournals.filter((journal) => !existing.legacy.includes(journal)).map((journal) => describeExisting(journal, "result_entry")),
      ...transferJournals.map((journal) => describeExisting(journal, "retained_transfer")),
    ],
    execution_status: {
      can_execute: canExecute,
      recommended_to_execute: recommendedToExecute,
      reason: executeRefusal !== null
        ? executeRefusal
        : !canExecute
        ? (blockedEntries.length > 0
          ? "Nothing can be booked automatically: see blocked_entries."
          : "Nothing to book: the year-end close already exists, or the year's result is zero.")
        : blockedEntries.length > 0
          ? "Some closing entries are blocked (see blocked_entries); execute_year_end_close books only the others."
          : !recommendedToExecute
          ? "Execution is technically possible, but unresolved documents or balance-sheet issues should be fixed first."
          : "Ready to execute." + (shareMethod?.status === "conflict" ? " " + shareMethodNote(shareMethod) : ""),
    },
    // Statutory duties the ledger cannot verify — surface them so the operator
    // confirms each before treating the year as closed.
    statutory_reminders: [
      "RPS § 15: inventeeri aastaaruande koostamisel varade ja kohustiste saldod (pangasaldod, nõuded/kohustused saldokinnitustega, laoseis, põhivara olemasolu ja väärtus).",
      to.endsWith("-12-31")
        ? `ÄS § 179: kinnitatud majandusaasta aruanne tuleb esitada äriregistrile 6 kuu jooksul majandusaasta lõpust (${year} → ${year + 1}-06-30 tavapärase kalendriaasta puhul).`
        : `ÄS § 179: kinnitatud majandusaasta aruanne tuleb esitada äriregistrile 6 kuu jooksul majandusaasta lõpust (${to} → ${shiftMonths(to, 6)}).`,
      "RPS § 12: algdokumente säilitatakse 7 aastat majandusaasta lõpust — kontrolli, et kanded kannavad alusdokumente (find_missing_documents).",
    ],
    ...(emtaCitFindings.length > 0 && { emta_cit_double_expense: emtaCitFindings }),
    native_year_end_close: {
      status: nativeBooked ? "booked" : "not_found",
      journals: nativeJournals.map((journal) => ({
        id: journal.id!, kind: nativeKind(journal), date: journal.effective_date, title: wrapUntrustedOcr(journal.title), registered: journal.registered === true,
      })),
      result_entries_net: resultEntryBooked ? bookedResult : null,
      matches_result: resultEntryBooked ? !resultEntryMismatch : null,
      possible_duplicate_journal_ids: possibleDuplicates,
      proposed_entries_are_fallback: true,
    },
    ...(shareMethod ? { share_method: shareMethod } : {}),
    warnings,
  };
}

function getMappedAccountIds(lines: StatementLine[]): Set<number> {
  return new Set(lines.flatMap((line) => line.source_accounts.map((account) => account.account_id)));
}

function getRelatedPartyFlags(client: Client): string[] {
  return [
    client.is_related_party ? "related_party" : null,
    client.is_associate_company ? "associate_company" : null,
    client.is_parent_company_group ? "group_company" : null,
  ].filter((flag): flag is string => flag !== null);
}

/** One unclassified 24xx liability account whose cash movements hold the cash flow for review. */
export interface CashFlowAccountReview {
  account_id: number;
  account_name: string;
  account_name_eng?: string;
  cash_in: number;
  cash_out: number;
  net: number;
  journal_count: number;
  journals: Array<{ journal_id: number | null; date: string; amount: number; direction: "in" | "out"; title: string | undefined }>;
  journals_truncated: boolean;
  explanation: string;
  action: string;
}

const CASH_FLOW_ACCOUNT_REVIEW_JOURNAL_LIMIT = 50;
const CASH_FLOW_24XX_EXPLANATION =
  "Põhitegevus: konto peal on tavaline ärivõlg — grupi- või sidusettevõtte arve kauba/teenuse eest, omaniku poolt firma eest " +
  "makstud kulud (kuluaruanne), muu tegevusega seotud võlg. Tunnus: võlg tekib arvest või kulust, mitte rahast. " +
  "Finantseerimine: konto peal on laen — omanik, emaettevõte või sidusettevõte kandis firmale raha laenuks või firma maksab " +
  "laenu tagasi (ka intressita omanikulaen). Tunnus: raha liigub firmasse ilma arveta ja see tuleb tagasi maksta. " +
  "Segu ühel kontol: valik kehtib kogu kontole (dimensioone ei eristata), seega ära vali suurema osa järgi — see liigitaks " +
  "väiksema osa valesti. Ära salvesta reeglit: konto jääb ülevaatusse, kuni laen ja ärivõlg on eri kontodel.";

function cashFlowAccountAction(accountId: number): string {
  return `Kui kõik konto liikumised on ühte liiki, küsi omanikult valik ja selgesõnaline luba salvestada reegel selle ettevõtte kogu kontole tööriistaga save_annual_report_account_rule ` +
    `{ rule_type: "cash_flow_category", account_id: ${accountId}, value: "operating" } (põhitegevus) või ` +
    `value: "financing" (finantseerimine). Seejärel käivita generate_annual_report_data uuesti. ` +
    `Keeldumise korral jäta konto ülevaatusse. Ära muuda faili keeldumisest möödumiseks. Omanik saab ise hallata rida "| ${accountId} | operating |" või "| ${accountId} | financing |" tabelis "account_id | category" — ` +
    `bundle'is fail annual-report/cash-flow-category.md, ühefailirežiimis accounting-rules.md jaotis "## Cash Flow Category".`;
}

function buildCashFlowAccountReviews(
  accounts: Account[], journals: Journal[], cashAccountIds: Set<number>, from: string, to: string,
): CashFlowAccountReview[] {
  const reviews: CashFlowAccountReview[] = [];
  for (const account of accounts) {
    if (account.account_type_est !== "Kohustused" || !inRange(account.id, 2400, 2499) || getCashFlowCategoryRule(account.id)) continue;
    const rows: CashFlowAccountReview["journals"] = [];
    let cashIn = 0, cashOut = 0;
    for (const journal of journals) {
      if (!journal.registered || journal.is_deleted || journal.operation_type === "INITIAL" ||
        journal.effective_date < from || journal.effective_date > to) continue;
      const postings = (journal.postings ?? []).filter((posting) => !posting.is_deleted);
      if (!postings.some((posting) => cashAccountIds.has(posting.accounts_id))) continue;
      const own = postings.filter((posting) => posting.accounts_id === account.id);
      if (!own.length) continue;
      // Credit to the liability = money in; debit = money out.
      const amount = roundMoney(own.reduce((sum, posting) => sum + (posting.type === "C" ? 1 : -1) * (posting.base_amount ?? posting.amount), 0));
      if (amount === 0) continue;
      if (amount > 0) cashIn += amount; else cashOut -= amount;
      rows.push({ journal_id: journal.id ?? null, date: journal.effective_date, amount: Math.abs(amount),
        direction: amount > 0 ? "in" : "out", title: wrapUntrustedOcr(journal.title ?? undefined) });
    }
    if (!rows.length) continue;
    reviews.push({
      account_id: account.id,
      account_name: account.name_est,
      ...rowEnglishName(account, "account_name_eng"),
      cash_in: roundMoney(cashIn),
      cash_out: roundMoney(cashOut),
      net: roundMoney(cashIn - cashOut),
      journal_count: rows.length,
      journals: rows.slice(0, CASH_FLOW_ACCOUNT_REVIEW_JOURNAL_LIMIT),
      journals_truncated: rows.length > CASH_FLOW_ACCOUNT_REVIEW_JOURNAL_LIMIT,
      explanation: CASH_FLOW_24XX_EXPLANATION,
      action: cashFlowAccountAction(account.id),
    });
  }
  return reviews;
}

export type AnnualReportWorksheet = AnnualWorksheet & {
  emtak: Awaited<ReturnType<typeof revenueReview>> | null;
  preparation: ReturnType<typeof annualPreparation>;
};
/** Preserve evidence gaps even when all supplied numbers agree. */
function annualDifferences(sheet: AnnualReportWorksheet) {
  const { preparation, comparison, rows } = sheet;
  if (!comparison) throw new WorksheetError("A comparison requires RIK figures.");
  const differs = (amount: number | null | undefined) => amount != null && amount !== 0;
  const { lines: _lines, groups: _groups, ...emtak } = sheet.emtak ?? { lines: [], groups: [] };
  return {
    view: "differences_only" as const, period: sheet.period, status: sheet.status, scope: sheet.scope,
    source: comparison.source, previous: sheet.previous, stage: comparison.stage, taxonomy: sheet.taxonomy,
    ledger_issues: sheet.ledger_issues, category_questions: sheet.category.attention, share_method: sheet.share_method,
    unmapped_rows: sheet.unmapped_rows, detail_gaps: sheet.detail_gaps, missing: preparation.missing,
    priority_notes: preparation.priority_notes.filter(n => n.status === "open"),
    balances: preparation.inventory.flatMap(group => group.accounts.filter(a => a.status === "difference")),
    opening_and_subtotals: rows.filter(r => differs(r.opening_difference_eur) ||
      differs(r.subtotal_difference_eur) || differs(r.comparative_subtotal_difference_eur)).map(r => ({
      id: r.id, opening_difference_eur: r.opening_difference_eur, subtotal_difference_eur: r.subtotal_difference_eur,
      comparative_subtotal_difference_eur: r.comparative_subtotal_difference_eur,
    })),
    comparative_balance_difference_eur: sheet.comparative_balance_difference_eur,
    retained_difference_eur: sheet.retained_bridge.difference_before_reserves_eur,
    emtak: sheet.emtak ? emtak : null, explanation: comparison.explanation, review_queue: comparison.review_queue,
    followup: { through: preparation.followup.through, until: preparation.followup.until,
      window_open: preparation.followup.window_open, candidates: preparation.followup.total,
      transactions_without_details: preparation.followup.transactions_without_details,
      unidentified_invoices: preparation.followup.unidentified_invoices },
    allocation_exceeds_balance: sheet.allocation_draft.exceeds_positive_balance,
  };
}
export type AnnualDifferences = ReturnType<typeof annualDifferences>;

function annualHandover(sheet: AnnualReportWorksheet) {
  const review = annualDifferences(sheet);
  const { preparation, rows } = sheet;
  const needed = new Set(review.review_queue.items.map(item => item.worksheet_id));
  for (const row of review.opening_and_subtotals) needed.add(row.id);
  // Subtotals can span several levels. Include their source rows once and
  // keep comparative corrections visible even when the form agrees.
  const children = new Map(rows.map(r => [r.id, r.sum_of]));
  for (const id of needed) {
    if (id) for (const part of children.get(id) ?? []) needed.add(part);
  }
  return {
    ...review, view: "handover" as const,
    scope_et: "Aruande arvude võrdlus raamatupidajale. Küsi aastakontrolli leiud eraldi. Omaniku väited ja tõendiviited vajavad kontrolli. Suurimad kanded on jooksva perioodi näited. Ära liida koondrea ja alamridade erinevusi.",
    compared_rows: sheet.comparison!.compared_rows,
    source_rows: rows.filter(r => needed.has(r.id) || r.correction).map(r => ({
      id: r.id, concept: r.concept, sum_of: r.sum_of, current_eur: r.current_eur,
      rounding_eur: r.rounding_eur, previous_eur: r.previous_eur, correction: r.correction,
      comparative_eur: r.comparative_eur, accounts: r.sources, opening_eur: r.opening_eur, opening_sources: r.opening_sources,
      posting_count: r.movements?.count, examples: r.movements?.largest_postings.map(p => ({
        journal_id: p.journal_id, posting_id: p.posting_id, account_id: p.account_id, date: p.date, eur: p.eur,
      })),
    })),
    inventory: preparation.inventory, report_contents: sheet.report_contents, notes: sheet.questions, checklist: preparation.checklist,
    management: preparation.activity.sections,
  };
}
export type AnnualHandover = ReturnType<typeof annualHandover>;

export async function buildAnnualReportData(api: ApiContext, year: number, periodStart?: string, periodEnd?: string,
  worksheet?: WorksheetInput, fresh = false, connectionIndex?: number): Promise<Record<string, unknown>> {
  if (worksheet?.preview_previous) {
    if (Object.keys(worksheet).some(k => k !== "preview_previous"))
      throw new WorksheetError("Send preview_previous alone in worksheet. Check the preview before comparing.");
    const cache = clearRuntimeCaches({ connectionIndex });
    const [chart, { journals }, info] = await Promise.all([
      api.readonly.getAccounts(), loadJournalsWithOpeningBalance(api, { reportOnly: true, fresh: true }),
      api.readonly.getInvoiceInfo(),
    ]);
    const period = resolveReportFinancialPeriod({ year, periodStart, periodEnd, journals,
      accounts: resolveCloseAccounts(chart, undefined, true) });
    return { ...cacheClearMetadata(cache), ...previousPreview(worksheet.preview_previous, info.invoice_company_name, period) };
  }
  const cache = fresh || worksheet?.rik || worksheet?.allocation || worksheet?.preparation || worksheet?.postings ? clearRuntimeCaches({ connectionIndex }) : undefined;
  const [accounts, { opening, journals: allJournals }, invoiceInfo, vatInfo, allClients, allSales, allPurchases, allTransactions] = await Promise.all([
    api.readonly.getAccounts(),
    loadJournalsWithOpeningBalance(api, { reportOnly: true, ...(cache && { fresh: true }) }),
    api.readonly.getInvoiceInfo(),
    api.readonly.getVatInfo(),
    api.clients.listAll(),
    api.saleInvoices.listAll(),
    api.purchaseInvoices.listAll(),
    api.transactions.listAll(),
  ]);

  const preloaded = { preloadedAccounts: accounts, preloadedJournals: allJournals };
  const closeAccounts = resolveCloseAccounts(accounts);
  const period = resolveReportFinancialPeriod({ year, periodStart, periodEnd, journals: allJournals, accounts: closeAccounts });
  const { from, to } = period;
  const priorTo = dayBefore(from);
  // Start-of-period position for the cash flow's working-capital deltas and
  // opening equity (ROE). Normally the balances at the prior year-end; but when
  // the selected opening balance is dated INSIDE the report year (first year on
  // e-arveldaja, e.g. opening date = 1 January), the selected opening journal
  // IS the starting position — without it opening cash/equity
  // read as zero and the whole opening position shows up as a period movement.
  const openingInsideYear = opening !== null && opening.openingDate >= from && opening.openingDate <= to;
  const [yearEndBalances, priorYearEndBalances, yearProfitAndLossBalances] = await Promise.all([
    computeAllBalances(api, undefined, to, preloaded),
    openingInsideYear
      ? computeAllBalances(api, undefined, to, {
        ...preloaded,
        journalFilter: (journal) => journal.effective_date <= priorTo || isOpeningBalanceJournal(journal),
      })
      : computeAllBalances(api, undefined, priorTo, preloaded),
    computeAllBalances(api, from, to, {
      ...preloaded,
      journalFilter: (journal) => !isYearEndClosingJournal(journal, year, closeAccounts.currentYearProfit, closeAccounts.profitAndLoss),
    }),
  ]);

  const cashAccountIds = new Set(accounts.filter(isCashFlowCashAccount).map(account => account.id));
  const currentYearProfitAccountId = closeAccounts.currentYearProfit;
  const calculatedResultAccountId = closeAccounts.calculatedResult;
  const emptyJournals = journalsWithoutPostings(allJournals, undefined, to);
  const warnings = journalsWithoutPostingsWarnings(allJournals, undefined, to);
  const unresolved = buildUnresolvedItems(from, to, allJournals, allTransactions, allSales, allPurchases);
  const earlierUnresolved = buildUnresolvedItems("0001-01-01", priorTo, allJournals, allTransactions, allSales, allPurchases);
  const emtaFindings = detectEmtaCitDoubleExpense({
    journals: allJournals, accounts: resolveEmtaCitAccounts(accounts), dateFrom: from, dateTo: to, checkCorrectionPeriod: true,
  });
  if (unresolved.total_issues) {
    warnings.push(`Unconfirmed items in ${from}–${to}: ${unresolved.total_issues}. Review before using profit or equity figures.`);
  }
  if (earlierUnresolved.total_issues) {
    warnings.push(`Unconfirmed items before ${from}: ${earlierUnresolved.total_issues}. Review opening balances before allocating profit.`);
  }
  warnings.push(...emtaFindings.map(emtaCitDoubleExpenseWarning));

  const currentAssets = buildStatementLine("Käibevara", yearEndBalances, isCurrentAssetAccount);
  const nonCurrentAssets = buildStatementLine("Põhivara", yearEndBalances, isNonCurrentAssetAccount);
  const totalAssets = sumStatementBalances(yearEndBalances, (balance) => balance.account_type_est === "Varad");
  // Safety net mirroring the liabilities' "Klassifitseerimata kohustused": any
  // asset account outside both prefix ranges is counted in totalAssets but shows
  // in neither line, so the asset lines would silently fail to reconcile. Surface
  // it as a warning instead of dropping it invisibly.
  const unclassifiedAssets = yearEndBalances.filter((balance) =>
    balance.account_type_est === "Varad" &&
    !isCurrentAssetAccount(balance) &&
    !isNonCurrentAssetAccount(balance) &&
    Math.abs(statementAmount(balance)) >= 0.01,
  );

  const currentLiabilities = buildStatementLine("Lühiajalised kohustused", yearEndBalances, (balance) =>
    balance.account_type_est === "Kohustused" &&
    classifyLiabilitySection(balance) === "current",
  );
  const nonCurrentLiabilities = buildStatementLine("Pikaajalised kohustused", yearEndBalances, (balance) =>
    balance.account_type_est === "Kohustused" &&
    classifyLiabilitySection(balance) === "non_current",
  );
  const manualReviewLiabilities = buildStatementLine("Klassifitseerimata kohustused", yearEndBalances, (balance) =>
    balance.account_type_est === "Kohustused" &&
    classifyLiabilitySection(balance) === "manual_review",
  );
  const totalLiabilities = sumStatementBalances(yearEndBalances, (balance) => balance.account_type_est === "Kohustused");

  const equityAccountLines = yearEndBalances
    .filter((balance) => balance.account_type_est === "Omakapital" && balance.account_id !== currentYearProfitAccountId)
    .map((balance) => buildBalanceLine(balance))
    .filter((line) => Math.abs(line.amount) >= 0.01);
  const currentYearProfitAccountLine = buildStatementLine("Aruandeaasta kasum", yearEndBalances, (balance) =>
    balance.account_type_est === "Omakapital" && balance.account_id === currentYearProfitAccountId,
  );

  // RTJ Schema 1 (kulude liigitus iseloomu järgi) line mapping for the
  // e-arveldaja standard chart of accounts (verified against the real
  // kontoplaan export). Number ranges are the primary key, always combined with
  // account_type_est so that non-P&L accounts inside these ranges (e.g. 8888
  // "Tasaarveldused", 9100/9500 — all Varad) never leak into the income
  // statement, and a Tulud/Kulud account sitting in the "wrong" block falls
  // through to the explicit unmapped line instead of flipping sign:
  //   3000       Põhivara müügi vahekonto (clearing)       → unmapped + warning
  //   3100-3799  Müügitulu (goods/services, EU, export)
  //   3800-3999  Muud äritulud (3820 fixed-asset gain, 3840 FX gain, 3850 rent,
  //              3860 fines, 3870 grants, 3900 dividends, 3990 muud äritulud)
  //   4000-4999  Kaubad, toore, materjal ja teenused
  //   5000-5999  Mitmesugused tegevuskulud
  //   6000-6999  Tööjõukulud
  //   7000-7099  Põhivara kulum ja väärtuse langus (7010-7074)
  //   7100-7999  Muud ärikulud (fixed-asset losses, non-business, gifts,
  //              7310 FX loss, land tax, fines, 7910 muud ärikulud, 7920 rounding)
  //   8000-8899  Finantstulud ja -kulud, net (incl. 8500 FX, 8700/8800 extraordinary)
  //   8900-8999  Tulumaks
  //   9000       Arvestuslik koondtulemus → NOT an income-statement account: it is
  //              the counter-account of RIK's year-end result entry (profit
  //              D 9000 / K 2970). Excluded here and disclosed separately.
  const isLedgerProfitAndLossAccount = (balance: AccountBalance) =>
    balance.account_type_est === "Tulud" || balance.account_type_est === "Kulud";
  const isProfitAndLossAccount = (balance: AccountBalance) =>
    isLedgerProfitAndLossAccount(balance) && balance.account_id !== calculatedResultAccountId;
  // Keep the predicates used for the current P&L so the worksheet can check
  // detail mappings against the chart even if this period has zero postings.
  const eligible = new Map<StatementLine, (balance: AccountBalance) => boolean>();
  const classifiedLine = (label: string, predicate: (a: AccountBalance) => boolean, signed = false) => {
    const line = (signed ? buildSignedProfitAndLossLine : buildStatementLine)(label, yearProfitAndLossBalances, predicate);
    eligible.set(line, predicate);
    return line;
  };
  const revenueLine = classifiedLine("Müügitulu", (balance) =>
    balance.account_type_est === "Tulud" && inRange(balance.account_id, 3100, 3799),
  );
  const otherOperatingIncomeLine = classifiedLine("Muud äritulud", (balance) =>
    balance.account_type_est === "Tulud" && inRange(balance.account_id, 3800, 3999),
  );
  const cogsLine = classifiedLine("Kaubad, toore, materjal ja teenused", (balance) =>
    balance.account_type_est === "Kulud" && inRange(balance.account_id, 4000, 4999),
  );
  const operatingExpensesLine = classifiedLine("Mitmesugused tegevuskulud", (balance) =>
    balance.account_type_est === "Kulud" && inRange(balance.account_id, 5000, 5999),
  );
  const staffCostsLine = classifiedLine("Tööjõukulud", (balance) =>
    balance.account_type_est === "Kulud" && inRange(balance.account_id, 6000, 6999),
  );
  const depreciationLine = classifiedLine("Põhivara kulum ja väärtuse langus", (balance) =>
    balance.account_type_est === "Kulud" && inRange(balance.account_id, 7000, 7099),
  );
  const otherOperatingExpensesLine = classifiedLine("Muud ärikulud", (balance) =>
    balance.account_type_est === "Kulud" && inRange(balance.account_id, 7100, 7999),
  );
  // "Finantstulud ja -kulud" is a NET line added to operating profit
  // (profitBeforeTax = operatingProfit + amount), so financial EXPENSES must
  // reduce it. statementAmount() returns a positive figure for both income
  // (Tulud) and expense (Kulud) accounts, so build this line with signed
  // contributions — otherwise a booked interest or other financial expense
  // (8411/8413/8610) would *increase* reported profit.
  const financialIncomeExpenseLine = classifiedLine("Finantstulud ja -kulud", (balance) =>
    isProfitAndLossAccount(balance) && inRange(balance.account_id, 8000, 8899), true);
  const incomeTaxLine = classifiedLine("Tulumaks", (balance) =>
    balance.account_type_est === "Kulud" && inRange(balance.account_id, 8900, 8999),
  );

  // Every Tulud/Kulud account not claimed by a named line above (3000
  // clearing, custom accounts outside the standard blocks, a Tulud account in
  // an expense block or vice versa) lands here with a signed contribution. It
  // is part of net profit, so net profit always equals total Tulud − total
  // Kulud excluding 9000 (same as compute_profit_and_loss and the
  // prepare_year_end_close result entry) — never silently dropped.
  const namedProfitAndLossAccountIds = getMappedAccountIds([
    revenueLine,
    otherOperatingIncomeLine,
    cogsLine,
    operatingExpensesLine,
    staffCostsLine,
    depreciationLine,
    otherOperatingExpensesLine,
    financialIncomeExpenseLine,
    incomeTaxLine,
  ]);
  const namedPredicates = [...eligible.values()];
  const isUnmappedProfitAndLoss = (balance: AccountBalance) =>
    isProfitAndLossAccount(balance) && !namedPredicates.some(matches => matches(balance));
  const unmappedProfitAndLossLine = classifiedLine(
    "Kaardistamata tulud ja kulud (vajab ülevaatust)",
    isUnmappedProfitAndLoss, true,
  );

  const operatingProfit = roundMoney(
    revenueLine.amount +
    otherOperatingIncomeLine.amount -
    cogsLine.amount -
    operatingExpensesLine.amount -
    staffCostsLine.amount -
    depreciationLine.amount -
    otherOperatingExpensesLine.amount,
  );
  const profitBeforeTax = roundMoney(
    operatingProfit + financialIncomeExpenseLine.amount + unmappedProfitAndLossLine.amount,
  );
  const netProfit = roundMoney(profitBeforeTax - incomeTaxLine.amount);

  // Equity = Omakapital accounts (2970 shown as "Aruandeaasta kasum") + the
  // open P&L remainder across ALL periods up to year-end, 9000 included — the
  // same total compute_balance_sheet reports. Before the close the year's
  // result is open P&L; after RIK entry 1 it sits in 2970 and the P&L + 9000
  // net to zero; after entry 2 (1 January) it is in 2960.
  const totalEquityFromAccounts = sumStatementBalances(yearEndBalances, (balance) => balance.account_type_est === "Omakapital");
  const openProfitAndLossLine = buildSignedProfitAndLossLine(
    "Sulgemata tulem (tulu- ja kulukontode saldo, sh 9000)",
    yearEndBalances,
    isLedgerProfitAndLossAccount,
  );
  const totalEquity = roundMoney(totalEquityFromAccounts + openProfitAndLossLine.amount);
  const balanceDifference = roundMoney(totalAssets - totalLiabilities - totalEquity);
  const resultReconciliationDifference = roundMoney(
    currentYearProfitAccountLine.amount + openProfitAndLossLine.amount - netProfit,
  );
  const calculatedResultBalance = yearProfitAndLossBalances.find((balance) => balance.account_id === calculatedResultAccountId);

  const unmappedProfitAndLossAccounts = yearProfitAndLossBalances
    .filter((balance) => isProfitAndLossAccount(balance) && !namedProfitAndLossAccountIds.has(balance.account_id))
    .map((balance) => ({
      account_id: balance.account_id,
      name: balance.name_est,
      ...rowEnglishName(balance),
      amount: roundMoney(statementAmount(balance)),
    }))
    .filter((account) => Math.abs(account.amount) >= 0.01);

  if (unmappedProfitAndLossAccounts.length > 0) {
    warnings.push(
      `Some revenue/expense accounts fall outside the RTJ Schema 1 line mapping (${unmappedProfitAndLossAccounts.map((account) => account.account_id).join(", ")}). ` +
      "They are included in net profit via kaardistamata_tulud_ja_kulud and should be reviewed manually.",
    );
  }
  const clearingAccount = unmappedProfitAndLossAccounts.find((account) => account.account_id === 3000);
  if (clearingAccount) {
    warnings.push(
      `Account 3000 (fixed-asset sale clearing) carries ${clearingAccount.amount} EUR. It should net to zero once the ` +
      "disposal is booked to 3820/7100; review the fixed-asset sale entries.",
    );
  }
  warnings.push(...buildCalculatedResultWarnings(accounts, allJournals, year, period, closeAccounts, netProfit));
  if (unclassifiedAssets.length > 0) {
    warnings.push(
      `Some asset accounts fall outside the current (10–16) / non-current (17–19) balance-sheet ranges, ` +
      `so they count toward total assets but appear in neither asset line: ` +
      `${unclassifiedAssets.map((balance) => balance.account_id).join(", ")}. Review their classification.`,
    );
  }
  if (Math.abs(balanceDifference) >= 0.01) {
    warnings.push(`Mapped balance sheet lines do not fully balance. Difference: ${balanceDifference} EUR.`);
  }
  if (Math.abs(resultReconciliationDifference) >= 0.01) {
    warnings.push(
      `${chartLabel(accounts, currentYearProfitAccountId, "Aruandeaasta kasum")} (${currentYearProfitAccountId}: ${currentYearProfitAccountLine.amount} EUR) + unclosed result (sulgemata tulem) ` +
      `(${openProfitAndLossLine.amount} EUR) differs from the ${year} result (${netProfit} EUR) by ${resultReconciliationDifference} EUR: ` +
      `a prior year is not closed (RIK entry ${calculatedResultAccountId} ↔ ${currentYearProfitAccountId}) or its result is not yet ` +
      `transferred ${currentYearProfitAccountId} → ${closeAccounts.retainedEarnings}. Run prepare_year_end_close for the earlier year(s).`,
    );
  }
  const hasUnclassifiedLiabilities = manualReviewLiabilities.source_accounts.length > 0;
  if (hasUnclassifiedLiabilities) {
    warnings.push("Some liabilities could not be classified as current or non-current from ledger data alone. Review klassifitseerimata_kohustused or define account overrides in accounting-rules.md.");
  }

  const openingCash = sumStatementBalances(priorYearEndBalances, (balance) =>
    cashAccountIds.has(balance.account_id),
  );
  const closingCash = sumStatementBalances(yearEndBalances, (balance) =>
    cashAccountIds.has(balance.account_id),
  );
  const cashChange = roundMoney(closingCash - openingCash);

  const openingReceivables = sumStatementBalances(priorYearEndBalances, (balance) =>
    balance.account_type_est === "Varad" && hasPrefix(balance.account_id, "12"),
  );
  const closingReceivables = sumStatementBalances(yearEndBalances, (balance) =>
    balance.account_type_est === "Varad" && hasPrefix(balance.account_id, "12"),
  );
  const openingInventories = sumStatementBalances(priorYearEndBalances, (balance) =>
    balance.account_type_est === "Varad" && hasPrefix(balance.account_id, "16"),
  );
  const closingInventories = sumStatementBalances(yearEndBalances, (balance) =>
    balance.account_type_est === "Varad" && hasPrefix(balance.account_id, "16"),
  );
  const openingPrepayments = sumStatementBalances(priorYearEndBalances, (balance) =>
    balance.account_type_est === "Varad" && hasPrefix(balance.account_id, "15"),
  );
  const closingPrepayments = sumStatementBalances(yearEndBalances, (balance) =>
    balance.account_type_est === "Varad" && hasPrefix(balance.account_id, "15"),
  );
  const openingPayables = sumStatementBalances(priorYearEndBalances, (balance) =>
    balance.account_type_est === "Kohustused" && hasPrefix(balance.account_id, "23"),
  );
  const closingPayables = sumStatementBalances(yearEndBalances, (balance) =>
    balance.account_type_est === "Kohustused" && hasPrefix(balance.account_id, "23"),
  );
  const openingTaxLiabilities = sumStatementBalances(priorYearEndBalances, (balance) =>
    balance.account_type_est === "Kohustused" && hasPrefix(balance.account_id, "25"),
  );
  const closingTaxLiabilities = sumStatementBalances(yearEndBalances, (balance) =>
    balance.account_type_est === "Kohustused" && hasPrefix(balance.account_id, "25"),
  );
  // Standard chart: 13xx are receivables (1330 owners, 1340 other, 1360
  // accountable persons) and 14xx loan/interest/dividend receivables and
  // accrued income — both working capital. Short-term investments are 11xx
  // (1100 Lühiajalised finantsinvesteeringud).
  const openingOtherReceivables = sumStatementBalances(priorYearEndBalances, (balance) =>
    balance.account_type_est === "Varad" && (hasPrefix(balance.account_id, "13") || hasPrefix(balance.account_id, "14")),
  );
  const closingOtherReceivables = sumStatementBalances(yearEndBalances, (balance) =>
    balance.account_type_est === "Varad" && (hasPrefix(balance.account_id, "13") || hasPrefix(balance.account_id, "14")),
  );
  const isAdditionalOperating = (b: AccountBalance) =>
    isAdditionalOperatingBalance(b.account_id, b.account_type_est, getCashFlowCategoryRule);
  const additionalOperatingBalance = (balances: AccountBalance[]) =>
    sumStatementBalances(balances, b => b.account_type_est === "Omakapital" && isAdditionalOperating(b)) -
    sumStatementBalances(balances, b => b.account_type_est === "Varad" && isAdditionalOperating(b));
  const additionalOperatingAdjustment = roundMoney(
    additionalOperatingBalance(yearEndBalances) - additionalOperatingBalance(priorYearEndBalances),
  );
  const isShortTermInvestment = (b: AccountBalance) =>
    b.account_type_est === "Varad" && hasPrefix(b.account_id, "11") && !isAdditionalOperating(b);
  const openingShortTermInvestments = sumStatementBalances(priorYearEndBalances, isShortTermInvestment);
  const closingShortTermInvestments = sumStatementBalances(yearEndBalances, isShortTermInvestment);
  const isShortTermFinancing = (b: AccountBalance) =>
    b.account_type_est === "Kohustused" && inRange(b.account_id, 2000, 2199) &&
    !isLiabilityWorkingCapitalAccount(b.account_id, b.account_type_est, getCashFlowCategoryRule);
  const openingShortTermLiabilities = sumStatementBalances(priorYearEndBalances, isShortTermFinancing);
  const closingShortTermLiabilities = sumStatementBalances(yearEndBalances, isShortTermFinancing);
  // Payables, taxes and accruals already have dedicated lines.
  const isOperatingOtherLiability = (balance: AccountBalance) =>
    !inRange(balance.account_id, 2300, 2399) && !inRange(balance.account_id, 2500, 2799) &&
    isLiabilityWorkingCapitalAccount(balance.account_id, balance.account_type_est, getCashFlowCategoryRule);
  const openingOperatingOtherLiabilities = sumStatementBalances(priorYearEndBalances, isOperatingOtherLiability);
  const closingOperatingOtherLiabilities = sumStatementBalances(yearEndBalances, isOperatingOtherLiability);
  const openingAccruedLiabilities = sumStatementBalances(priorYearEndBalances, (balance) =>
    balance.account_type_est === "Kohustused" && inRange(balance.account_id, 2600, 2799),
  );
  const closingAccruedLiabilities = sumStatementBalances(yearEndBalances, (balance) =>
    balance.account_type_est === "Kohustused" && inRange(balance.account_id, 2600, 2799),
  );

  const receivablesAdjustment = roundMoney(openingReceivables - closingReceivables);
  const inventoriesAdjustment = roundMoney(openingInventories - closingInventories);
  const prepaymentsAdjustment = roundMoney(openingPrepayments - closingPrepayments);
  const payablesAdjustment = roundMoney(closingPayables - openingPayables);
  const taxLiabilitiesAdjustment = roundMoney(closingTaxLiabilities - openingTaxLiabilities);
  const otherReceivablesAdjustment = roundMoney(openingOtherReceivables - closingOtherReceivables);
  const accruedLiabilitiesAdjustment = roundMoney(closingAccruedLiabilities - openingAccruedLiabilities);
  const operatingOtherLiabilitiesAdjustment = roundMoney(closingOperatingOtherLiabilities - openingOperatingOtherLiabilities);
  const shortTermInvestmentsAdjustment = roundMoney(openingShortTermInvestments - closingShortTermInvestments);
  const shortTermLiabilitiesAdjustment = roundMoney(closingShortTermLiabilities - openingShortTermLiabilities);
  const baseCashFromOperatingActivities = roundMoney(
    netProfit +
    depreciationLine.amount +
    receivablesAdjustment +
    inventoriesAdjustment +
    prepaymentsAdjustment +
    payablesAdjustment +
    taxLiabilitiesAdjustment +
    otherReceivablesAdjustment +
    accruedLiabilitiesAdjustment +
    operatingOtherLiabilitiesAdjustment +
    additionalOperatingAdjustment,
  );

  const cashFlowEvidence = await loadCashFlowEvidence(api, allJournals, cashAccountIds, from, to);
  const cashFlow = calculateAnnualCashFlow({
    accounts, journals: allJournals, dateFrom: from, dateTo: to,
    baseOperating: baseCashFromOperatingActivities, calculatedResultAccount: calculatedResultAccountId,
    currentYearProfitAccount: currentYearProfitAccountId,
    categoryRule: getCashFlowCategoryRule, evidence: cashFlowEvidence,
  });
  const cashFlowAccountReviews = buildCashFlowAccountReviews(accounts, allJournals, cashAccountIds, from, to);
  const netCashFromOperatingActivities = cashFlow.operating_bridge.adjusted_total;
  const netCashFromInvestingActivities = cashFlow.investing.net;
  const netCashFromFinancingActivities = cashFlow.financing.net;
  const cashFlowClassification = {
    operating: cashFlow.operating_bridge.direct_operating_cash,
    investing: cashFlow.investing.net, financing: cashFlow.financing.net,
    unclassified: cashFlow.unresolved_cash.net,
  };
  const statementCashChange = roundMoney(netCashFromOperatingActivities + netCashFromInvestingActivities +
    netCashFromFinancingActivities + cashFlow.exchange_rate_effect_on_cash);
  const statementCashChangeWithUnclassified = roundMoney(statementCashChange + cashFlow.unresolved_cash.net);
  const cashFlowReconciliationDifference = roundMoney(cashChange - statementCashChange);
  if (cashFlow.status === "requires_review") {
    warnings.push("Cash-flow attribution requires review: unresolved source evidence, currency valuation or an indirect operating bridge difference remains. A zero net reconciliation does not establish complete classification.");
  }
  if (cashFlowAccountReviews.length) {
    warnings.push(`Cash-flow category undecided for ${cashFlowAccountReviews.map((review) => review.account_id).join(", ")}: ` +
      "choose operating or financing per account (see cash_flow_statement.cash_flow_account_reviews).");
  }
  if (Math.abs(cashFlow.operating_bridge.difference) >= 0.01) {
    warnings.push(`Indirect operating cash differs from the independently classified direct operating cash by ${cashFlow.operating_bridge.difference} EUR; no balancing adjustment was made.`);
  }
  if (Math.abs(cashFlowReconciliationDifference) >= 0.01) {
    warnings.push(`Cash-flow statement does not reconcile to the balance-sheet cash change: difference ${cashFlowReconciliationDifference} EUR (balance sheet ${cashChange} EUR, statement ${statementCashChange} EUR). Review the source adjustments and unresolved cash movements.`);
  }

  const relatedPartyClients = allClients.filter((client) => !client.is_deleted && getRelatedPartyFlags(client).length > 0);
  const relatedPartyIds = new Set(relatedPartyClients.map((client) => client.id));
  const relatedSales = allSales.filter((invoice) =>
    !invoice.is_deleted &&
    relatedPartyIds.has(invoice.clients_id) &&
    invoice.journal_date >= from &&
    invoice.journal_date <= to &&
    invoice.status === "CONFIRMED",
  );
  const relatedPurchases = allPurchases.filter((invoice) =>
    !invoice.is_deleted &&
    relatedPartyIds.has(invoice.clients_id) &&
    invoice.journal_date >= from &&
    invoice.journal_date <= to &&
    invoice.status === "CONFIRMED",
  );
  const relatedJournals = allJournals.filter((journal) =>
    !journal.is_deleted &&
    journal.registered &&
    journal.clients_id !== undefined &&
    journal.clients_id !== null &&
    relatedPartyIds.has(journal.clients_id) &&
    journal.effective_date >= from &&
    journal.effective_date <= to,
  );

  // EUR net only: a foreign invoice's net_price is in its own currency.
  let relatedTotalsComplete = true;
  const eurNet = (invoice: SaleInvoice | PurchaseInvoice, kind: string) => {
    const euro = (invoice.cl_currencies_id || "EUR").toUpperCase() === "EUR";
    const gross = invoice.base_gross_price ?? (euro ? invoice.gross_price : undefined);
    // Only a purchase invoice carries its VAT as one total; a sale has it split by rate.
    const vat = "sale_invoice_type" in invoice ? undefined : (invoice as PurchaseInvoice).base_vat_price ?? (euro ? (invoice as PurchaseInvoice).vat_price : undefined);
    const amount = invoice.base_net_price ?? (euro ? invoice.net_price : undefined) ??
      (gross != null && vat != null ? roundMoney(gross - vat) : undefined);
    if (amount == null) {
      relatedTotalsComplete = false;
      warnings.push(`Related-party ${kind} invoice ${invoice.id ?? "unknown"} ` + (euro
        ? "has no net amount" : `is in ${invoice.cl_currencies_id} with no EUR base_net_price`) +
        `; it is left out of the related-party ${kind} total.`);
    }
    return amount ?? 0;
  };
  // RIK books any type other than INVOICE or CREDIT-INVOICE as an ordinary sale, so its sign stays.
  const wrongTypeSales = relatedSales.filter(hasWrongSaleInvoiceType);
  if (wrongTypeSales.length > 0) {
    warnings.push(`Related-party sale invoice(s) ${wrongTypeSales.map((invoice) => invoice.id ?? "unknown").join(", ")} have a wrong type and are booked as ordinary sales, so the related-party sale total counts them as sales. Check whether a credit note was meant.`);
  }
  const relatedSalesNetTotal = roundMoney(relatedSales.reduce((sum, invoice) => {
    const net = eurNet(invoice, "sale");
    return sum + (hasWrongSaleInvoiceType(invoice) ? net : signedByInvoiceType(net, invoice));
  }, 0));
  const relatedPurchasesNetTotal = roundMoney(relatedPurchases.reduce((sum, invoice) => sum + eurNet(invoice, "purchase"), 0));

  // Read-only flag: never throws. Unknown status is null; a registration that
  // starts after the year end did not apply to this year.
  const vatStatus = await companyVatStatusFromInfo(vatInfo);
  let vatRegistered: boolean | null = vatStatus.status === "full";
  if (vatStatus.status === "unknown") {
    vatRegistered = null;
    warnings.push(`Company VAT status could not be established (${vatStatus.reason ?? "unknown"}); notes.accounting_policies.vat_registered is null — check it with limited_vat mode "status".`);
  } else if (vatStatus.status === "full" && vatStatus.effective_from && vatStatus.effective_from > to) {
    vatRegistered = false;
    warnings.push(`The company is VAT-registered from ${vatStatus.effective_from}, after ${to.endsWith("-12-31") ? `the ${year} year end` : to}; notes.accounting_policies.vat_registered is false for ${year}.`);
  }

  const staffClients = allClients.filter((client) => !client.is_deleted && client.is_staff === true);
  if (staffClients.length === 0 && staffCostsLine.amount > 0) {
    warnings.push("Staff costs exist, but no `is_staff=true` client records were found. Employee count note likely needs manual completion.");
  }

  // Same basis as closing equity: Omakapital + open P&L (incl. 9000).
  const openingEquity = roundMoney(
    sumStatementBalances(priorYearEndBalances, (balance) => balance.account_type_est === "Omakapital") +
    buildSignedProfitAndLossLine("", priorYearEndBalances, isLedgerProfitAndLossAccount).amount,
  );
  const closingEquity = totalEquity;
  const averageEquity = roundMoney((openingEquity + closingEquity) / 2);
  const openingBalanceApiIncomplete = opening !== null && (!opening.journal.registered || opening.journal.is_deleted || !opening.journal.postings?.some(p => !p.is_deleted) || opening.openingDate > to);
  const asOf = todayInTallinn();
  if (to >= asOf) warnings.push("Preliminary report: the financial period has not ended in Europe/Tallinn.");
  const finalWarnings = withOpeningBalanceJournalStatus(warnings, opening, undefined, to);
  const assetDifference = roundMoney(totalAssets - currentAssets.amount - nonCurrentAssets.amount);
  const liabilityDifference = roundMoney(totalLiabilities - currentLiabilities.amount - nonCurrentLiabilities.amount);
  // Zero net is not evidence that every account has been classified exactly once.
  const seen = new Set<number>();
  const repeated = new Set<number>();
  for (const line of [currentAssets, nonCurrentAssets, currentLiabilities, nonCurrentLiabilities]) {
    for (const { account_id } of line.source_accounts) {
      if (seen.has(account_id)) repeated.add(account_id);
      seen.add(account_id);
    }
  }
  const assetCoverage = !unclassifiedAssets.length && assetDifference === 0;
  const liabilityCoverage = !hasUnclassifiedLiabilities && liabilityDifference === 0;
  let work: AnnualReportWorksheet | undefined;
  if (worksheet) {
    // Keep active accounts even if debits and credits net to zero.
    const chart = accounts.map(a => ({
      account_id: a.id, account_type_est: a.account_type_est, balance_type: a.balance_type,
      name_est: a.name_est, name_eng: a.name_eng, debit_total: 0, credit_total: 0, balance: 0,
    }));
    const detailAccounts = (predicate: (a: AccountBalance) => boolean) => chart.filter(predicate).map(a => a.account_id);
    const activeUnmapped = yearProfitAndLossBalances.some(a => isUnmappedProfitAndLoss(a)
      && (a.debit_total !== 0 || a.credit_total !== 0));
    const includeUnmapped = activeUnmapped || worksheet.postings?.row === "unmapped" ||
      unmappedProfitAndLossAccounts.length > 0 || worksheet.previous?.rows.some(r => r.id === "unmapped") ||
      worksheet.taxonomy?.details?.some(d => d.parent === "unmapped") || worksheet.taxonomy?.mappings.some(m => m.id === "unmapped");
    // Reuse the published statement lines. Only here are expense rows signed
    // as negative numbers to make form arithmetic and comparisons additive.
    const components = (line: StatementLine, sign = 1) =>
      line.source_accounts.map(a => ({ account_id: a.account_id, amount: sign * a.amount }));
    const position = (id: string, line: StatementLine, predicate: (a: AccountBalance) => boolean, debitPositive = false): WorksheetLine => {
      const start = buildStatementLine(id, priorYearEndBalances, predicate);
      return { id, amount: line.amount, components: components(line), debitPositive, detailAccounts: detailAccounts(predicate),
        opening: start.amount, openingComponents: components(start) };
    };
    const pl = (id: string, line: StatementLine, sign = 1): WorksheetLine =>
      ({ id, amount: line.amount * sign, components: components(line, sign), detailAccounts: detailAccounts(eligible.get(line)!) });
    const isLiability = (kind: LiabilityClass) => (a: AccountBalance) =>
      a.account_type_est === "Kohustused" && classifyLiabilitySection(a) === kind;
    const retained = (a: AccountBalance) => a.account_id === closeAccounts.retainedEarnings && a.account_type_est === "Omakapital";
    const startRetained = sumStatementBalances(priorYearEndBalances, retained);
    const endRetained = sumStatementBalances(yearEndBalances, retained);
    const startResult = roundMoney(sumStatementBalances(priorYearEndBalances, a => a.account_id === currentYearProfitAccountId) +
      buildSignedProfitAndLossLine("", priorYearEndBalances, isLedgerProfitAndLossAccount).amount);
    const otherEquity = (a: AccountBalance) => a.account_type_est === "Omakapital" && !retained(a) && a.account_id !== currentYearProfitAccountId;
    const journalRows = allJournals.filter(j => j.registered && !j.is_deleted && j.effective_date >= from && j.effective_date <= to &&
      !isOpeningBalanceJournal(j) && !isYearEndClosingJournal(j, year, currentYearProfitAccountId, closeAccounts.profitAndLoss));
    const rows: WorksheetLine[] = [
      position("current_assets", currentAssets, isCurrentAssetAccount, true),
      position("fixed_assets", nonCurrentAssets, isNonCurrentAssetAccount, true),
      { id: "assets", amount: totalAssets, opening: sumStatementBalances(priorYearEndBalances, a => a.account_type_est === "Varad"),
        sum: ["current_assets", "fixed_assets"] },
      position("current_liabilities", currentLiabilities, isLiability("current")),
      position("long_liabilities", nonCurrentLiabilities, isLiability("non_current")),
      { id: "liabilities", amount: totalLiabilities, opening: sumStatementBalances(priorYearEndBalances, a => a.account_type_est === "Kohustused"),
        sum: ["current_liabilities", "long_liabilities"] },
      position("other_equity", buildStatementLine("", yearEndBalances, otherEquity), otherEquity),
      position("retained", buildStatementLine("", yearEndBalances, retained), retained),
      { id: "equity", amount: totalEquity, opening: openingEquity, sum: ["other_equity", "retained", "net_profit"] },
      pl("revenue", revenueLine), pl("other_income", otherOperatingIncomeLine),
      pl("goods_services", cogsLine, -1), pl("operating_expenses", operatingExpensesLine, -1),
      pl("staff", staffCostsLine, -1), pl("depreciation", depreciationLine, -1), pl("other_expenses", otherOperatingExpensesLine, -1),
      { id: "operating_profit", amount: operatingProfit,
        sum: ["revenue", "other_income", "goods_services", "operating_expenses", "staff", "depreciation", "other_expenses"] },
      pl("finance", financialIncomeExpenseLine),
      ...(includeUnmapped ? [pl("unmapped", unmappedProfitAndLossLine)] : []),
      { id: "before_tax", amount: profitBeforeTax,
        sum: ["operating_profit", "finance", ...(includeUnmapped ? ["unmapped"] : [])] },
      pl("income_tax", incomeTaxLine, -1),
      { id: "net_profit", amount: netProfit, sum: ["before_tax", "income_tax"] },
    ];
    const relatedActivity = relatedJournals.length + relatedSales.length + relatedPurchases.length > 0;
    const basis = annualWorksheet(worksheet, {
      name: invoiceInfo.invoice_company_name, from, to, preliminary: to >= asOf,
      assetsUnconfirmed: openingBalanceApiIncomplete || emptyJournals.length > 0 || unresolved.total_issues > 0 ||
        earlierUnresolved.total_issues > 0 || Math.abs(balanceDifference) >= 0.01,
      openingRetained: startRetained, priorResult: startResult,
      retained: accounts.some(a => a.id === closeAccounts.retainedEarnings && a.account_type_est === "Omakapital") &&
        !openingBalanceApiIncomplete && !resultReconciliationDifference && !balanceDifference ? endRetained : null,
      transfers: journalRows.filter(j => j.id && j.postings.some(p => !p.is_deleted && p.accounts_id === currentYearProfitAccountId) &&
        j.postings.some(p => !p.is_deleted && p.accounts_id === closeAccounts.retainedEarnings)).map(j => j.id!),
      // The applied INITIAL status is informational. Keep it on the report
      // without blocking an allocation on otherwise clean books.
      journals: journalRows, rows, ledgerIssues: openingBalanceApiIncomplete ? finalWarnings : warnings,
      chart: accounts, relatedActivity,
      shareMethod: shareMethodCheck({ reportType: worksheet.profile?.selected, standard: worksheet.profile?.standard, period: { from, to }, accounts, journals: allJournals, facts: savedShareMethods() }),
    });
    const revenueAccounts = new Set(accounts.filter(a => a.account_type_est === "Tulud" && inRange(a.id, 3100, 3799)).map(a => a.id));
    const preparation = annualPreparation(basis, worksheet.preparation, invoiceInfo.invoice_company_name,
      asOf, allSales, allPurchases, allTransactions, accounts, relatedActivity);
    if (preparation.balance_differences.length) basis.allocation_draft.proposal_et = null;
    work = { ...basis, preparation, emtak: worksheet.emtak ? await revenueReview(api, worksheet.emtak,
      allSales.filter(i => !i.is_deleted && i.status === "CONFIRMED" && i.journal_date >= from && i.journal_date <= to),
      journalRows, revenueAccounts, revenueLine.amount, worksheet.rik?.emtak) : null };
    if (worksheet.handover) return { ...cacheClearMetadata(cache), ...annualHandover(work) };
    if (worksheet.differences_only) return { ...cacheClearMetadata(cache), ...annualDifferences(work) };
  }

  return {
    year,
    ...cacheClearMetadata(cache),
    ...(work && { worksheet: work }),
    unresolved_items: unresolved,
    earlier_unresolved_items: earlierUnresolved,
    emta_cit_double_expense: emtaFindings,
    emta_cit_double_expense_count: emtaFindings.length,
    fiscal_period: { from, to },
    as_of: asOf,
    preliminary: to >= asOf,
    period,
    opening_balance_status: opening === null ? "not_present" : openingBalanceApiIncomplete ? "incomplete" : "complete",
    opening_balance_source: opening?.source ?? null,
    balance_scope: openingBalanceApiIncomplete || emptyJournals.length > 0
      ? "journal_api_visible_entries_only"
      : "complete_balance",
    framework: {
      accounting_standard: "Estonian GAAP (RTJ)",
      entity_size: "micro_or_small",
      income_statement_schema: "schema_1_by_nature",
      cash_flow_method: "indirect",
    },
    company: {
      name: invoiceInfo.invoice_company_name ?? null,
      address: invoiceInfo.address ?? null,
      email: invoiceInfo.email ?? null,
      phone: invoiceInfo.phone ?? null,
      webpage: invoiceInfo.webpage ?? null,
      vat_number: vatInfo.vat_number ?? null,
    },
    balance_sheet: {
      mapping: {
        complete: assetCoverage && liabilityCoverage && !repeated.size,
        classified_assets: roundMoney(currentAssets.amount + nonCurrentAssets.amount),
        classified_liabilities: roundMoney(currentLiabilities.amount + nonCurrentLiabilities.amount),
        assets_difference: assetDifference,
        liabilities_difference: liabilityDifference,
        unclassified_assets: unclassifiedAssets.map(a => ({ account_id: a.account_id, amount: statementAmount(a) })),
        unclassified_liabilities: manualReviewLiabilities.source_accounts,
        duplicate_account_ids: [...repeated],
      },
      assets: {
        kaibevara: currentAssets,
        pohivara: nonCurrentAssets,
        total_assets: totalAssets,
      },
      liabilities: {
        luhiajalised_kohustused: currentLiabilities,
        pikaajalised_kohustused: nonCurrentLiabilities,
        klassifitseerimata_kohustused: manualReviewLiabilities,
        total_liabilities: totalLiabilities,
      },
      equity: {
        accounts: equityAccountLines,
        current_year_result: {
          label: "Aruandeaasta kasum",
          amount: currentYearProfitAccountLine.amount,
          source_accounts: currentYearProfitAccountLine.source_accounts,
        },
        sulgemata_tulem: openProfitAndLossLine,
        total_equity: totalEquity,
        result_reconciliation: {
          year_net_profit: netProfit,
          current_year_profit_account: currentYearProfitAccountLine.amount,
          open_profit_and_loss: openProfitAndLossLine.amount,
          difference: resultReconciliationDifference,
          note: `Before the RIK close the ${year} result is in sulgemata_tulem; after entry 1 (${calculatedResultAccountId} ↔ ` +
            `${currentYearProfitAccountId}) it is in current_year_result. total_equity = accounts + current_year_result + sulgemata_tulem.`,
        },
      },
      check: {
        assets: totalAssets,
        liabilities_plus_equity: roundMoney(totalLiabilities + totalEquity),
        difference: balanceDifference,
        balanced: Math.abs(balanceDifference) < 0.01,
      },
    },
    income_statement_schema_1: {
      muugitulu: revenueLine,
      muud_aritulud: otherOperatingIncomeLine,
      kaubad_toore_materjal_ja_teenused: cogsLine,
      mitmesugused_tegevuskulud: operatingExpensesLine,
      toojoukulud: staffCostsLine,
      pohivara_kulum_ja_vaartuse_langus: depreciationLine,
      muud_arikulud: otherOperatingExpensesLine,
      arikasum: {
        label: "Ärikasum",
        amount: operatingProfit,
        source_accounts: [] as StatementLine["source_accounts"],
      },
      finantstulud_ja_kulud: financialIncomeExpenseLine,
      kaardistamata_tulud_ja_kulud: unmappedProfitAndLossLine,
      kasum_enne_tulumaksustamist: {
        label: "Kasum enne tulumaksustamist",
        amount: profitBeforeTax,
        source_accounts: [] as StatementLine["source_accounts"],
      },
      tulumaks: incomeTaxLine,
      aruandeaasta_puhaskasum: {
        label: "Aruandeaasta puhaskasum",
        amount: netProfit,
        source_accounts: [] as StatementLine["source_accounts"],
      },
      unmapped_accounts: unmappedProfitAndLossAccounts,
      excluded_from_income_statement: calculatedResultBalance && Math.abs(statementAmount(calculatedResultBalance)) >= 0.01
        ? [{
          account_id: calculatedResultAccountId,
          name: calculatedResultBalance.name_est,
          ...englishName(calculatedResultBalance),
          amount: roundMoney(statementAmount(calculatedResultBalance)),
          reason: `${accountLabel(calculatedResultBalance)} is the counter-account of the RIK year-end result entry, not revenue or expense.`,
        }]
        : [],
    },
    cash_flow_statement: {
      method: "indirect",
      calculation_version: cashFlow.calculation_version,
      status: cashFlow.status === "complete" && Math.abs(roundMoney(cashChange - statementCashChangeWithUnclassified)) < 0.01 ? "complete" : "requires_review",
      exchange_rate_effect_on_cash: cashFlow.exchange_rate_effect_on_cash,
      operating_bridge: {
        ...cashFlow.operating_bridge,
        source_rows: cashFlow.operating_bridge.source_rows.slice(0, 500),
        source_row_count: cashFlow.operating_bridge.source_rows.length,
        source_rows_truncated: cashFlow.operating_bridge.source_rows.length > 500,
      },
      cash_flow_account_reviews: cashFlowAccountReviews,
      unresolved_cash: { ...cashFlow.unresolved_cash, items: cashFlow.unresolved_cash.items.slice(0, 500), truncated: cashFlow.unresolved_cash.items.length > 500 },
      cash_movements: { count: cashFlow.cash_movements.length, items: cashFlow.cash_movements.slice(0, 500), truncated: cashFlow.cash_movements.length > 500 },
      evidence_coverage: cashFlow.evidence_coverage,
      opening_cash: openingCash,
      closing_cash: closingCash,
      net_change_in_cash: cashChange,
      operating_activities: {
        net_profit: netProfit,
        depreciation_and_impairment: depreciationLine.amount,
        change_in_receivables: receivablesAdjustment,
        change_in_other_receivables: otherReceivablesAdjustment,
        change_in_inventories: inventoriesAdjustment,
        change_in_prepayments: prepaymentsAdjustment,
        change_in_payables: payablesAdjustment,
        change_in_tax_liabilities: taxLiabilitiesAdjustment,
        change_in_accrued_liabilities: accruedLiabilitiesAdjustment,
        // "Äritegevusega seotud kohustuste ja ettemaksete muutus": 22xx customer
        // prepayments plus other liabilities with an explicit operating rule.
        change_in_customer_prepayments_and_other_operating_liabilities: operatingOtherLiabilitiesAdjustment,
        change_in_other_operating_assets_and_equity: additionalOperatingAdjustment,
        non_cash_adjustments: cashFlow.operating_bridge.non_cash_adjustments,
        non_operating_adjustments: cashFlow.operating_bridge.non_operating_adjustments,
        unresolved_bridge_exclusions: cashFlow.operating_bridge.unresolved_exclusions,
        opening_position_adjustments: cashFlow.operating_bridge.opening_position_adjustments,
        net_cash_from_operating_activities: netCashFromOperatingActivities,
        excluded_from_operating_adjustments: {
          change_in_short_term_investments: shortTermInvestmentsAdjustment,
          change_in_short_term_financing_liabilities: shortTermLiabilitiesAdjustment,
        },
      },
      investing_activities: {
        cash_receipts: cashFlow.investing.cash_receipts,
        cash_payments: cashFlow.investing.cash_payments,
        net_cash_from_investing_activities: netCashFromInvestingActivities,
      },
      financing_activities: {
        cash_receipts: cashFlow.financing.cash_receipts,
        cash_payments: cashFlow.financing.cash_payments,
        net_cash_from_financing_activities: netCashFromFinancingActivities,
      },
      cash_journal_classification: {
        operating: roundMoney(cashFlowClassification.operating),
        investing: roundMoney(cashFlowClassification.investing),
        financing: roundMoney(cashFlowClassification.financing),
        unclassified: roundMoney(cashFlowClassification.unclassified),
      },
      reconciliation: {
        cash_change_from_balance_sheet: cashChange,
        cash_change_from_statement: statementCashChange,
        difference: cashFlowReconciliationDifference,
        cash_change_including_unclassified_cash_journals: statementCashChangeWithUnclassified,
        difference_including_unclassified: roundMoney(cashChange - statementCashChangeWithUnclassified),
      },
    },
    key_ratios: {
      current_ratio: !assetCoverage || !liabilityCoverage || repeated.size > 0
        ? null
        : safeRatio(currentAssets.amount, currentLiabilities.amount),
      debt_ratio: safeRatio(totalLiabilities, totalAssets),
      roe: safeRatio(netProfit, averageEquity),
      profit_margin: safeRatio(netProfit, revenueLine.amount),
    },
    notes: {
      accounting_policies: {
        basis_of_preparation: "Prepared under Estonian GAAP (RTJ) on an accrual basis.",
        presentation_currency: "EUR",
        income_statement_schema: "Schema 1 (kulude liigitus iseloomu järgi)",
        cash_flow_method: "Indirect",
        vat_registered: vatRegistered,
        assumptions: [
          "Line mapping follows the e-arveldaja standard chart-of-accounts ranges; accounts outside them are listed under kaardistamata_tulud_ja_kulud.",
          "Cash flows use the indirect method. Proven received interest and dividends follow the operating default unless an explicit account rule overrides it; an ambiguous financial-result account alone does not prove dividend or disposal proceeds and requires review.",
          "An exactly linked homogeneous capital invoice payment is classified as investing at its gross cash amount, including VAT; mixed invoices require a full, source-exact split without shared VAT, otherwise attribution requires review.",
          "Company-specific accounting policy wording should be reviewed before filing.",
        ],
      },
      employee_count: {
        registered_staff_count: staffClients.length,
        source: "clients.is_staff",
        sample_staff_records: staffClients.slice(0, 10).map((client) => ({
          id: client.id,
          name: wrapUntrustedOcr(client.name) ?? "",
        })),
      },
      related_party_transactions: {
        related_party_count: relatedPartyClients.length,
        related_parties: relatedPartyClients.map((client) => ({
          id: client.id,
          name: wrapUntrustedOcr(client.name) ?? "",
          flags: getRelatedPartyFlags(client),
        })),
        sale_invoices_net_total: relatedSalesNetTotal,
        purchase_invoices_net_total: relatedPurchasesNetTotal,
        net_totals_complete: relatedTotalsComplete,
        sale_invoice_count: relatedSales.length,
        purchase_invoice_count: relatedPurchases.length,
        related_journal_count: relatedJournals.length,
        note: "Journal count may overlap with invoice-generated journals and should be used as a disclosure review aid, not as a final transaction amount.",
      },
    },
    warnings: finalWarnings,
  };
}

const YEAR_END_CLOSE_PLAN_DOMAIN = "year_end_close";

function closeNormalizedArgs(year: number, options: YearEndCloseOptions): PlanRecord {
  return {
    year,
    reserve_capital_amount: options.reserveCapitalAmount ?? null,
    reserve_capital_account: options.reserveCapitalAccount ?? null,
    allow_additional_transfer: options.allowAdditionalTransfer === true,
    period_start: options.periodStart ?? null,
    period_end: options.periodEnd ?? null,
    annual_report_outside_e_arveldaja: options.annualReportOutsideEArveldaja === true,
  };
}

function closeFingerprint(analysis: YearEndCloseAnalysis): string {
  return canonicalPlanJson({
    period: analysis.period,
    // The English names are for reading only, so they never decide whether an approved plan still holds.
    proposals: analysis.proposed_journal_entries.map((proposal) => ({
      ...proposal, postings: proposal.postings.map(({ account_name_eng: _shownOnly, ...posting }) => posting),
    })),
    blocked_entries: analysis.blocked_entries,
    close_status: analysis.close_status,
    balance_sheet_check: analysis.balance_sheet_check,
    unresolved_items: analysis.unresolved_items.review_sha256,
    emta_holds: blockingEmtaFindings(analysis.emta_cit_double_expense)
      .map(f => [f.emta_journal_id, f.correction_draft_id ?? null, f.outside_correction ?? null, f.confidence, f.amount]),
    existing_journals: analysis.existing_year_end_close_journals.map(({ id, kind, date, registered }) => ({ id, kind, date, registered })),
  });
}

async function validateCloseProposalDimensions(api: ApiContext, analysis: YearEndCloseAnalysis, fresh = false): Promise<string[]> {
  const [accounts, dimensions] = await Promise.all([api.readonly.getAccounts({ fresh }), api.readonly.getAccountDimensions({ fresh })]);
  return analysis.proposed_journal_entries.filter((proposal) => proposal.auto_executable).flatMap((proposal) =>
    validatePostingDimensions(proposal.postings, accounts, dimensions).map((message) => `${proposal.document_number}: ${message}`));
}

function refuseClosePlan(errorCode: string, message: string) {
  return toolError({ error: message, error_code: errorCode, note: "Nothing was written." });
}

/** Payload of save_annual_report_account_rule. */
export interface SaveAnnualReportAccountRulePayload extends SaveAnnualReportAccountRuleResult, AccountingRuleScope {
  saved: boolean;
  rule_type: AnnualReportAccountRuleType;
  account_id: number;
  account_name: string | null;
  account_name_eng?: string;
  note: string;
}

const ANNUAL_REPORT_RULE_ACCOUNT_TYPES: Readonly<Record<AnnualReportAccountRuleType, readonly string[]>> = {
  cash_flow_category: ["Varad", "Kohustused", "Omakapital"],
  liability_classification: ["Kohustused"],
};

function refuseAccountRule(errorCode: string, message: string, details?: Record<string, unknown>) {
  return toolError({ error: message, error_code: errorCode, ...details, note: "Nothing was written." });
}

export function registerAnnualReportTools(server: McpServer, api: ApiContext, runtimeSafetyContext: RuntimeSafetyContext,
  getActiveConnectionIndex?: () => number | undefined): void {
  registerTool(server, "save_annual_report_account_rule",
    "Save, change or remove one company annual-report account rule after the owner has chosen: rule_type 'cash_flow_category' " +
    "(operating | investing | financing; any balance-sheet account, e.g. a 24xx account from cash_flow_account_reviews) or " +
    "'liability_classification' (current | non_current; Kohustused accounts only). account_id is the account number. " +
    "remove=true deletes the rule. Writes the accounting-rules store; re-run generate_annual_report_data afterwards.",
    {
      rule_type: z.enum(["cash_flow_category", "liability_classification"]).describe("Which annual-report rule table to edit"),
      account_id: z.number().int().positive().describe("Account number in the active company's chart (e.g. 2430)"),
      value: z.enum(["operating", "investing", "financing", "current", "non_current"]).optional()
        .describe("cash_flow_category: operating | investing | financing; liability_classification: current | non_current. Omit with remove=true"),
      remove: z.boolean().optional().describe("true deletes the account's rule instead of saving one"),
    },
    { ...mutate, title: "Save Annual-Report Account Rule" },
    async ({ rule_type, account_id, value, remove }) => {
      const removing = remove === true;
      const allowed = ANNUAL_REPORT_ACCOUNT_RULE_VALUES[rule_type];
      if (removing && value !== undefined) {
        return refuseAccountRule("value_with_remove", "Pass either value or remove=true, not both.");
      }
      if (!removing && (value === undefined || !allowed.includes(value))) {
        return refuseAccountRule("invalid_rule_value", `${rule_type} value must be one of: ${allowed.join(", ")}.`, { value: value ?? null });
      }
      const accounts = await api.readonly.getAccounts();
      const account = accounts.find((candidate) => candidate.id === account_id);
      if (!removing) {
        if (!account) {
          return refuseAccountRule("account_not_found", `Account ${account_id} is not in the active company's chart of accounts.`);
        }
        const types = ANNUAL_REPORT_RULE_ACCOUNT_TYPES[rule_type];
        if (!types.includes(account.account_type_est)) {
          return refuseAccountRule("account_type_mismatch",
            `${rule_type} applies only to ${types.join("/")} accounts; account ${account_id} is ${account.account_type_est}.`,
            { account_type: account.account_type_est });
        }
      }
      let result: SaveAnnualReportAccountRuleResult;
      try {
        result = saveAnnualReportAccountRule({ rule_type, account_id, value, remove: removing });
      } catch (error) {
        return toolError(error);
      }
      const saved = result.action !== "unchanged" && result.action !== "not_found";
      const note = result.action === "updated"
        ? (result.previous_value === result.value
          ? `Account ${account_id} already had ${rule_type} ${result.value}; its duplicate rule rows were merged into one.`
          : `Changed ${rule_type} for account ${account_id}: ${result.previous_value || "(empty)"} → ${result.value}.`)
        : result.action === "inserted" ? `Saved ${rule_type} ${result.value} for account ${account_id}.`
        : result.action === "unchanged" ? `Account ${account_id} already has ${rule_type} ${result.value}; nothing was written.`
        : result.action === "removed" ? `Removed the ${rule_type} rule (${result.previous_value ?? "unreadable value"}) for account ${account_id}.`
        : `Account ${account_id} has no ${rule_type} rule; nothing was written.`;
      const payload: SaveAnnualReportAccountRulePayload = {
        saved, rule_type, account_id, account_name: account?.name_est ?? null, ...englishName(account, "account_name_eng"), ...result, ...describeAccountingRuleScope(),
        note: saved ? `${note} Re-run generate_annual_report_data to see the effect.` : note,
      };
      return { content: [{ type: "text", text: toMcpJson(payload) }] };
    },
  );

  registerTool(server, "prepare_year_end_close",
    "Dry-run financial-year close per RIK's e-arveldaja method (period = calendar year, a long first year from e-arveldaja's own close titles or period_start, " +
    "or a year not ending 31 December from those titles, their pattern or period_end; refuses with financial_period_start_required / financial_period_end_required when that is unclear): " +
    "unresolved items, balance check, existing-close detection, and " +
    "the two drafts — result entry on the year's last day (profit D 9000 / K 2970) and transfer on the next day (D 2970 / K 2960). Revenue/expense accounts are not zeroed. " +
    "Primarily a readiness check: e-arveldaja's annual report books these entries itself (native_year_end_close reports them and any duplicates); the proposals are a fallback for an annual report made outside e-arveldaja. " +
    "An unfinished period (through the last day in Tallinn) or matched EMTA double expenses hold approval. Otherwise returns a single-use plan_handle. Changed options or proposals require a new preview.",
    { ...yearShape, ...closeOptionsShape,
      annual_report_type: z.enum(ANNUAL_REPORT_TYPES).optional().describe("Annual report the owner files: micro-enterprise abridged, small-enterprise abridged or full (medium, large). Needed only when the company has shares. Ask, never infer from size."),
      annual_report_standard: z.enum(["EFS", "other"]).optional().describe("Accounting standard of the annual report: EFS (Estonian), or other, for example IFRS."),
      fresh: z.boolean().optional().describe("Clear cached API and reference data first.") },
    { ...readOnly, title: "Prepare Year-End Close" },
    async ({ year, period_start, period_end, reserve_capital_amount, reserve_capital_account, allow_additional_transfer, annual_report_outside_e_arveldaja, annual_report_type, annual_report_standard, fresh }) => {
      const cache = fresh ? clearRuntimeCaches({ connectionIndex: getActiveConnectionIndex?.() }) : undefined;
      const options: YearEndCloseOptions = {
        annualReportOutsideEArveldaja: annual_report_outside_e_arveldaja === true,
        reserveCapitalAmount: reserve_capital_amount,
        reserveCapitalAccount: reserve_capital_account,
        allowAdditionalTransfer: allow_additional_transfer === true,
        periodStart: period_start,
        periodEnd: period_end,
        shareCheck: { reportType: annual_report_type, standard: annual_report_standard },
      };
      let analysis: Awaited<ReturnType<typeof analyzeYearEndClose>>;
      try {
        analysis = await analyzeYearEndClose(api, year, options, fresh);
      } catch (error) {
        if (error instanceof FinancialPeriodError) return toolError(error);
        throw error;
      }
      if ("error" in analysis) {
        return toolError(analysis);
      }
      const dimensionErrors = await validateCloseProposalDimensions(api, analysis);
      if (dimensionErrors.length > 0) return toolError({ error: "Account validation failed", details: dimensionErrors, note: "Nothing was written." });
      const emtaHeld = blockingEmtaFindings(analysis.emta_cit_double_expense).length > 0;
      const planHandle = emtaHeld || analysis.preliminary ? undefined : runtimeSafetyContext.planStore.issue(YEAR_END_CLOSE_PLAN_DOMAIN, {
        normalizedArgs: closeNormalizedArgs(year, options),
        sourceIdentities: [],
        liveSnapshot: { year, period: { ...analysis.period } },
        commands: analysis.proposed_journal_entries.filter((proposal) => proposal.auto_executable).map((proposal) => ({
          id: proposal.document_number, category: "create_year_end_draft", reviewProjection: { document_number: proposal.document_number },
        })),
        counts: { proposed: analysis.proposed_journal_entries.length },
        totals: { net_profit: analysis.current_year_result.net_profit },
        exclusions: [], reviews: [],
        privatePayload: { fingerprint: closeFingerprint(analysis) },
      });
      const preview: YearEndClosePreview = {
        ...analysis,
        ...cacheClearMetadata(cache),
        ...(planHandle ? { plan_handle: planHandle } : {}),
        next_step_summary: (analysis.preliminary ? analysis.execution_status.reason : emtaHeld ? emtaCloseHold(analysis.emta_cit_double_expense) : analysis.native_year_end_close.status === "booked"
          ? "e-arveldaja's own year-end close is booked for this financial year: do not book closing entries here. Show the readiness check (unresolved items, accrual review, the native close and any possible duplicates) to the owner."
          : options.annualReportOutsideEArveldaja
            ? "Fallback for an annual report prepared outside e-arveldaja: show the proposed closing entries and review items to the owner. After approval call execute_year_end_close with confirm=true, annual_report_outside_e_arveldaja=true, this single-use plan_handle and the same year and options. Changes require a fresh preview; journals remain drafts for separate registration."
            : "Readiness check: show the unresolved items and the accrual review to the owner. e-arveldaja's annual report (\"Majandusaasta aruanne\" in e-arveldaja) books the year-end entries itself; do not book them by hand. The proposed entries are a fallback only: if the owner confirms the annual report is prepared outside e-arveldaja, run this preview again with annual_report_outside_e_arveldaja=true and, after approval, call execute_year_end_close with confirm=true, the same flag and its plan_handle.") +
          (analysis.share_method && analysis.share_method.status !== "compatible" ? " " + shareMethodNote(analysis.share_method) : ""),
      };
      return {
        content: [{
          type: "text",
          text: toMcpJson(preview),
        }],
      };
    },
  );

  registerTool(server, "generate_annual_report_data",
    "Generate Estonian RTJ micro/small-entity annual-report data: statements, cash-flow data, ratios, and notes. Pass worksheet={} for signed rows, questions and drafts. RIK comparison always refreshes. Does not file or close.",
    { ...yearShape,
      period_start: yearShape.period_start.describe("First day (YYYY-MM-DD). For a confirmed short first year supply BOTH period_start and period_end. Reporting only."),
      period_end: yearShape.period_end.describe("Confirmed last day (YYYY-MM-DD) in year, including a short first year."),
      fresh: z.boolean().optional().describe("Refresh ledger and reference data first."), worksheet: worksheetSchema.optional() },
    { ...readOnly, title: "Generate Annual Report Data" },
    async ({ year, period_start, period_end, worksheet, fresh }) => {
      let reportData: Record<string, unknown>;
      try {
        reportData = await buildAnnualReportData(api, year, period_start, period_end, worksheet, fresh, getActiveConnectionIndex?.());
      } catch (error) {
        if (error instanceof WorksheetError) return toolError({ error_code: "invalid_annual_worksheet", error: error.message });
        if (error instanceof FinancialPeriodError) return toolError(error);
        throw error;
      }
      return {
        content: [{
          type: "text",
          text: toMcpJson(reportData),
        }],
      };
    },
  );

  registerTool(server, "execute_year_end_close",
    "Fallback only: create the missing RIK year-end closing entries from prepare_year_end_close as draft journals when the annual report is made outside e-arveldaja " +
    "(annual_report_outside_e_arveldaja=true, else native_year_end_close_expected; never beside e-arveldaja's own close, never an existing entry twice). " +
    "Requires confirm=true and the single-use plan_handle from the owner's approved preview, with identical year/options and fresh proposals; drift refuses before writing. Review/register separately.",
    {
      ...yearShape,
      ...closeOptionsShape,
      confirm: z.boolean().describe("Must be true to create the closing journal entries"),
      plan_handle: z.string().optional().describe("Required single-use handle from the approved prepare_year_end_close preview; use the same year and options"),
    },
    { ...batch, title: "Execute Year-End Close" },
    async ({ year, period_start, period_end, confirm, plan_handle, reserve_capital_amount, reserve_capital_account, allow_additional_transfer, annual_report_outside_e_arveldaja }) => {
      if (confirm !== true) {
        return toolError({
          error: "Explicit confirmation required",
          hint: "Re-run execute_year_end_close with confirm=true to create the closing journal entries.",
        });
      }
      if (annual_report_outside_e_arveldaja !== true) {
        return toolError({
          error: "native_year_end_close_expected: e-arveldaja's annual report books the year-end closing entries itself.",
          error_code: "native_year_end_close_expected",
          note: "Nothing was written.",
          hint: "Make the annual report in e-arveldaja (\"Majandusaasta aruanne\"); it books the closing entries. Only if the owner confirms the annual " +
            "report is prepared outside e-arveldaja, run prepare_year_end_close with annual_report_outside_e_arveldaja=true and execute its plan with the same flag.",
        });
      }
      if (!plan_handle) return refuseClosePlan("plan_handle_required", "Execution needs the plan_handle from the approved prepare_year_end_close preview.");
      let boundPlan: StoredExecutionPlan;
      try {
        boundPlan = runtimeSafetyContext.planStore.consume(plan_handle, YEAR_END_CLOSE_PLAN_DOMAIN);
      } catch (error) {
        return refuseClosePlan((error as { code?: string }).code ?? "plan_handle_invalid", "The reviewed year-end plan could not be consumed. Run prepare_year_end_close again.");
      }
      const options: YearEndCloseOptions = {
        annualReportOutsideEArveldaja: true,
        reserveCapitalAmount: reserve_capital_amount,
        reserveCapitalAccount: reserve_capital_account,
        allowAdditionalTransfer: allow_additional_transfer === true,
        periodStart: period_start,
        periodEnd: period_end,
      };
      if (canonicalPlanJson(boundPlan.normalizedArgs) !== canonicalPlanJson(closeNormalizedArgs(year, options))) {
        return refuseClosePlan("plan_drift", "The year, period_start, period_end or closing options differ from the approved preview. Review a new preview.");
      }

      // One execute per company+year at a time: concurrent runs would both
      // analyse the open year before either creates, and book the close twice.
      let lockScope: string;
      try {
        lockScope = await companyLedgerLockScope(api);
      } catch (error) {
        return toolError(error);
      }
      return withBookingKeyLock(lockScope, { ns: "YEC", id: String(year) }, async () => {
        // Uncached: existing-close detection (and the closing amounts) come from
        // the journals — a close booked elsewhere within the 120 s cache window
        // must be seen, or it would be booked twice. The unresolved documents
        // (bound in the plan fingerprint), the chart and the dimensions the
        // drafts are built on are read fresh too.
        api.journals.invalidateListCache();
        api.transactions.invalidateListCache();
        api.saleInvoices.invalidateListCache();
        api.purchaseInvoices.invalidateListCache();
        let analysis: Awaited<ReturnType<typeof analyzeYearEndClose>>;
        try {
          analysis = await analyzeYearEndClose(api, year, options, true);
        } catch (error) {
          if (error instanceof FinancialPeriodError) return toolError(error);
          throw error;
        }
        if ("error" in analysis) {
          return toolError(analysis);
        }
        if (analysis.preliminary) return refuseClosePlan("financial_period_not_ended", analysis.execution_status.reason);
        const dimensionErrors = await validateCloseProposalDimensions(api, analysis, true);
        if (dimensionErrors.length > 0) return toolError({ error: "Account validation failed", details: dimensionErrors, note: "Nothing was written." });
        if (blockingEmtaFindings(analysis.emta_cit_double_expense).length) {
          return refuseClosePlan("emta_double_expense", emtaCloseHold(analysis.emta_cit_double_expense));
        }
        const approved = boundPlan.privatePayload as { fingerprint?: unknown } | null;
        if (approved?.fingerprint !== closeFingerprint(analysis)) {
          return refuseClosePlan("plan_drift", "The closing entries or review items changed after the approved preview. Run prepare_year_end_close again and obtain approval.");
        }

        const executableProposals = analysis.proposed_journal_entries
          .filter((proposal) => proposal.auto_executable)
          .filter((proposal) => Math.abs(proposal.totals.difference) < 0.01);

        if (executableProposals.length > 0 && analysis.native_year_end_close.status === "booked") {
          return toolError({
            error: "native_year_end_close_exists: e-arveldaja's own year-end close is booked for this financial year; nothing is booked beside it.",
            error_code: "native_year_end_close_exists",
            native_year_end_close: analysis.native_year_end_close,
            close_status: analysis.close_status,
            existing_year_end_close_journals: analysis.existing_year_end_close_journals,
            note: "Nothing was written.",
            hint: "Check the closing journals in e-arveldaja (possible_duplicate_journal_ids); correct them there rather than booking another close.",
          });
        }

        if (executableProposals.length === 0 && analysis.blocked_entries.length > 0) {
          return toolError({
            error: "Year-end close entry blocked",
            close_status: analysis.close_status,
            blocked_entries: analysis.blocked_entries,
            existing_year_end_close_journals: analysis.existing_year_end_close_journals,
            warnings: analysis.warnings,
            hint: "No journals were created and this plan_handle is used up. Correct the existing closing entries (or, for resolution " +
              "allow_additional_transfer, check the existing transfer), then run prepare_year_end_close again (with allow_additional_transfer=true " +
              "when that is the resolution) and call execute_year_end_close with its new plan_handle.",
          });
        }

        if (executableProposals.length === 0 && analysis.existing_year_end_close_journals.length > 0) {
          return toolError({
            error: "Year-end close already exists",
            close_status: analysis.close_status,
            existing_year_end_close_journals: analysis.existing_year_end_close_journals,
            hint: "An existing close (registered or draft) blocks a new one. If it is wrong, offer to correct and confirm the existing draft after the owner approves; for an approved replacement, invalidate a registered close and then delete it (a draft is deleted directly), then take a fresh preview and approval.",
          });
        }

        if (executableProposals.length === 0) {
          return {
            content: [{
              type: "text",
              text: toMcpJson({
                message: "No executable year-end close entries were generated.",
                analysis,
              }),
            }],
          };
        }

        // Serialize the posting targets already validated and compared to the preview.
        const postingsByProposal = executableProposals.map((proposal) => proposal.postings.map((posting): Posting => ({
          accounts_id: posting.accounts_id,
          ...(posting.accounts_dimensions_id !== undefined ? { accounts_dimensions_id: posting.accounts_dimensions_id } : {}),
          type: posting.type,
          amount: posting.amount,
        })));

        // Partial mutation must be VISIBLE (invariant 9): a failure after the
        // first created journal returns a structured `partial` result naming the
        // already-created journal IDs and the concrete next action — never a
        // generic error that hides the committed drafts.
        const created = [];
        for (const [proposalIndex, proposal] of executableProposals.entries()) {
          if (stopBeforeNextItem(executableProposals.length - proposalIndex, "closing journals")) break;
          let result;
          try {
            result = await api.journals.create({
              title: proposal.title,
              effective_date: proposal.effective_date,
              document_number: proposal.document_number,
              cl_currencies_id: "EUR",
              postings: postingsByProposal[proposalIndex]!,
            });
            requireCreatedId(result, "closing journal", "Look for it in the journals of the closing date.");
          } catch (error: unknown) {
            const outcomeUnknown = isMutationIndeterminate(error);
            const createdIds = created
              .map((entry) => entry.api_response.created_object_id)
              .filter((id): id is number => id !== undefined);
            return toolError({
              error: "Year-end close stopped part-way: a closing journal failed to create.",
              status: "partial",
              failed_proposal: { title: proposal.title, effective_date: proposal.effective_date, document_number: proposal.document_number },
              failure: error instanceof Error ? error.message : String(error),
              created_journals: created.map((entry) => ({
                journal_id: entry.api_response.created_object_id,
                title: entry.title,
                effective_date: entry.effective_date,
                document_number: entry.document_number,
              })),
              remaining_proposals: executableProposals.slice(created.length + 1).length,
              ...(outcomeUnknown ? { outcome_unknown: true } : {}),
              next_action: outcomeUnknown
                ? `The create request for ${proposal.document_number} may have reached e-arveldaja before the connection failed. ` +
                  `Check for a ${proposal.document_number} draft journal dated ${proposal.effective_date} (list_journals) before doing anything else` +
                  (createdIds.length > 0 ? `; draft closing journals ${createdIds.join(", ")} were also already created` : "") +
                  ". Then run prepare_year_end_close again and execute with its new plan_handle (this one is used up); that is safe either way: it detects existing closing entries (drafts included) and creates only the missing ones."
                : createdIds.length > 0
                  ? `Draft closing journals ${createdIds.join(", ")} were already created. Fix the failure, then run prepare_year_end_close again and execute with its new plan_handle (this one is used up) — it detects those drafts and creates only the missing entry.`
                  : "No journals were created. Fix the failure, then run prepare_year_end_close again and execute with its new plan_handle (this one is used up).",
            });
          }
          logAudit({
            tool: "execute_year_end_close", action: "CREATED", entity_type: "journal",
            entity_id: result.created_object_id,
            summary: `Created year-end closing journal "${proposal.title}" for ${proposal.effective_date}`,
            details: {
              effective_date: proposal.effective_date,
              document_number: proposal.document_number,
              postings: proposal.postings,
            },
          });

          created.push({
            title: proposal.title,
            effective_date: proposal.effective_date,
            document_number: proposal.document_number,
            api_response: result,
            postings: proposal.postings,
          });
        }

        return {
          content: [{
            type: "text",
            text: toMcpJson({
              year,
              close_status_before: analysis.close_status,
              created_journals: created,
              ...(created.length < executableProposals.length
                ? { stopped: true, remaining_proposals: executableProposals.length - created.length } : {}),
              ...(analysis.blocked_entries.length > 0 ? { skipped_blocked_entries: analysis.blocked_entries } : {}),
              preflight: {
                execution_status: analysis.execution_status,
                unresolved_items: analysis.unresolved_items,
                balance_sheet_check: analysis.balance_sheet_check,
                warnings: analysis.warnings,
              },
              note: (created.length < executableProposals.length ? "The call was stopped before every closing journal was created. Make a new preview for the rest. " : "") +
                "The created_journals are drafts. Read each back with get_journal, compare its postings with the approved preview, " +
                "and confirm each one separately with confirm_journal after the owner approves it.",
            }),
          }],
        };
      });
    },
  );
}
