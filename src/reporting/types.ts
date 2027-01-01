import type { OperationOutcome } from "../operation-outcome.js";
import type { AccountBalance, MonthEndChecklistExtras } from "../tools/financial-statements.js";
import type { MissingDocumentsCore } from "../tools/document-audit.js";
import type { ReceiptClientAlignmentCore } from "./receipt-client-alignment.js";
import type { PayrollRemainderRoute } from "../banking/payroll-remainder-route.js";
import type { YearCheckResult } from "./year-check/report.js";
import type { ApprovedFigures, VatPeriod } from "./year-check/types.js";

// Typed accounting-report operations (Task 14, PR 8C). MCP-free: inputs and
// results are plain typed, UNWRAPPED domain data. The guided façade
// (src/guided/run-accounting-report.ts) is the SOLE wrapUntrustedOcr site — it
// wraps the SAME fields the granular reporters wrap (month-end journal title /
// tx description / invoice client_name, aging client/supplier names). The
// balances themselves (chart-of-accounts reference data) are trusted and
// emitted raw. Ops return EVERY line (no pre-slicing); the façade applies the
// compact cap. Compact is the default projection; `detail="full"` returns every
// line inline except for year_check findings and month-end document review,
// which page in both modes.

export type AccountingReportType =
  | "year_check"
  | "trial_balance"
  | "balance_sheet"
  | "profit_and_loss"
  | "aging"
  | "month_end"
  | "month_overview"
  | "missing_documents"
  | "receipt_client_alignment";

export interface RunAccountingReportInput {
  readonly report: AccountingReportType;
  readonly year?: number;
  readonly approved?: ApprovedFigures;
  readonly vatHistory?: VatPeriod[];
  readonly assetThreshold?: number;
  readonly annualReview?: import("./annual-review.js").AnnualReviewInput;
  readonly coverage?: "sample" | "complete";
  readonly coverageHandle?: string;
  readonly balanceHandle?: string;
  /** See `BalanceRead.interim`. */
  readonly interimBalance?: boolean;
  readonly coverageBatchSize?: number;
  readonly readPage?: boolean;
  readonly period?: { from?: string; to?: string };
  /** aging only — the as-of cutoff date (YYYY-MM-DD, default today). */
  readonly asOfDate?: string;
  /** month_end and month_overview — the month (YYYY-MM). */
  readonly month?: string;
  readonly documentOffset?: number;
  readonly documentSource?: string;
}

export interface TrialBalanceResult {
  readonly report: "trial_balance";
  readonly period: { from: string; to: string };
  readonly accounts: readonly AccountBalance[];
  readonly account_count: number;
  readonly totals: { debit: number; credit: number; difference: number };
  readonly warnings: readonly string[];
}

export interface BalanceSheetCategoryItem {
  readonly id: number;
  readonly name: string;
  readonly name_eng?: string;
  readonly balance: number;
}
export interface BalanceSheetResult {
  readonly report: "balance_sheet";
  readonly date: string;
  readonly assets: { items: readonly BalanceSheetCategoryItem[]; total: number };
  readonly liabilities: { items: readonly BalanceSheetCategoryItem[]; total: number };
  readonly equity: { items: readonly BalanceSheetCategoryItem[]; total: number };
  /** Despite the field name: every revenue/expense posting up to `date` not yet closed into equity, all periods. */
  readonly current_year_pl: { label: string; scope: "unclosed_all_periods"; revenue: number; expenses: number; net_profit: number };
  readonly check: { assets: number; liabilities_plus_equity: number; balanced: boolean };
  readonly warnings: readonly string[];
}

export interface ProfitAndLossLineItem {
  readonly id: number;
  readonly name: string;
  readonly name_eng?: string;
  readonly amount: number;
}
export interface ProfitAndLossResult {
  readonly report: "profit_and_loss";
  readonly period: { from: string; to: string };
  readonly revenue: { items: readonly ProfitAndLossLineItem[]; total: number };
  readonly expenses: { items: readonly ProfitAndLossLineItem[]; total: number };
  readonly net_profit: number;
  readonly warnings: readonly string[];
}

export interface AgingBucketRow {
  readonly id: number;
  readonly number: string;
  /** UNWRAPPED client/supplier name — the façade wraps it. */
  readonly client: string;
  readonly amount: number;
  readonly payment_status: string;
  readonly days_overdue: number;
  /** Set only on a foreign-currency invoice with no base_gross_price: `amount` is in this currency and excluded from every EUR total. */
  readonly currency?: string;
  readonly excluded_from_eur_totals?: true;
}
export interface AgingBucket {
  readonly label: string;
  readonly count: number;
  readonly total: number;
  readonly invoices: readonly AgingBucketRow[];
}
export interface AgingNamedTotal {
  readonly clients_id: number;
  /** UNWRAPPED name — the façade wraps it. */
  readonly name: string;
  readonly total: number;
  readonly oldest_days: number;
}
export interface AgingSide {
  readonly cutoff?: import("./invoice-cutoff.js").Cutoff;
  readonly total_unpaid_face_value: number;
  readonly total_invoices: number;
  readonly partially_paid_count: number;
  readonly aging_buckets: readonly AgingBucket[];
  readonly top_parties: readonly AgingNamedTotal[];
  readonly unmatched?: { count: number; total: number; oldest_days: number };
  readonly warnings: readonly string[];
}
export interface AgingResult {
  readonly report: "aging";
  readonly as_of_date: string;
  /** While present, withhold invoice-list estimates from the public report. */
  readonly balance_progress?: import("./invoice-cutoff.js").BalanceProgress;
  readonly balance_warnings?: readonly string[];
  /** Present only when sales is enabled. */
  readonly receivables?: AgingSide;
  readonly payables: AgingSide;
}

export interface MonthEndCountedItems<T> {
  readonly count: number;
  readonly items: readonly T[];
}
export interface MonthEndJournalRow { readonly id: number; readonly date: string; readonly title: string; readonly dividend_shaped?: true }
export interface MonthEndTxRow {
  readonly id: number;
  readonly date: string;
  readonly amount: number;
  readonly description: string;
  /** Guidance for a row that may pay an open payroll liability: link it to the payroll calculation in e-arveldaja, never book it to the liability. */
  readonly payroll_guidance?: PayrollRemainderRoute;
}
export interface MonthEndInvoiceRow {
  readonly id: number;
  readonly number: string;
  readonly client: string;
  readonly gross: number;
  readonly payment_status: string;
}
export interface MonthEndDueInvoiceRow extends MonthEndInvoiceRow {
  /** Set only on a foreign-currency invoice with no base_gross_price: `gross` is in this currency and excluded from `total`. */
  readonly currency?: string;
  readonly excluded_from_eur_totals?: true;
  readonly due_date: string;
  /** Days past due as of `overdue_as_of`; present on overdue_* rows only. */
  readonly days_overdue?: number;
}
export interface MonthEndDueList { count: number; total: number; items: readonly MonthEndDueInvoiceRow[] }
export interface MonthEndResult extends MonthEndChecklistExtras {
  readonly report: "month_end";
  readonly month: string;
  readonly unconfirmed_journals: MonthEndCountedItems<MonthEndJournalRow>;
  readonly unconfirmed_transactions: MonthEndCountedItems<MonthEndTxRow>;
  readonly unconfirmed_sale_invoices?: MonthEndCountedItems<MonthEndInvoiceRow>;
  readonly unconfirmed_purchase_invoices: MonthEndCountedItems<MonthEndInvoiceRow>;
  /** Date overdue_* were evaluated against: month-end, or today while the month is still open. */
  readonly overdue_as_of: string;
  readonly overdue_receivables?: MonthEndDueList;
  readonly overdue_payables: MonthEndDueList;
  /** Open month only: not yet due today, but due before month-end. */
  readonly due_before_month_end_receivables?: MonthEndDueList;
  readonly due_before_month_end_payables?: MonthEndDueList;
  readonly warnings: readonly string[];
}

/**
 * Missing-source-document report. Carries the UNWRAPPED MissingDocumentsCore
 * (shared with the `find_missing_documents` tool) behind the report discriminant;
 * the guided façade wraps `title` / `description` / `client` at MCP output.
 */
export type MissingDocumentsResult = { readonly report: "missing_documents" } & MissingDocumentsCore;

/**
 * Invoice-receipt client-alignment audit. Carries the UNWRAPPED
 * ReceiptClientAlignmentCore behind the report discriminant; the guided façade
 * wraps the client names and `bank_account_name` at MCP output.
 */
export type ReceiptClientAlignmentReportResult = {
  readonly report: "receipt_client_alignment";
  /** The audited transaction-date range; `defaulted` marks the 12-month fallback. */
  readonly window: { from: string; to: string; defaulted: boolean };
} & ReceiptClientAlignmentCore;

export type AccountingReportResult =
  | import("./month-overview.js").MonthOverviewResult
  | YearCheckResult
  | TrialBalanceResult
  | BalanceSheetResult
  | ProfitAndLossResult
  | AgingResult
  | MonthEndResult
  | MissingDocumentsResult
  | ReceiptClientAlignmentReportResult;

export interface ReportingOperations {
  run(input: RunAccountingReportInput): Promise<OperationOutcome<AccountingReportResult>>;
}
