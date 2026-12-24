import type { ApprovedReportFigures } from "../../dividend-capacity.js";
import type { FinancialPeriod, FinancialPeriodAccounts } from "../../financial-period.js";
import type { Account, AccountDimension, Client, Journal, PurchaseInvoice, SaleInvoice, Transaction } from "../../types/api.js";

export type LegalForm = "OU" | "AS" | "nonprofit" | "unknown";

export interface ApprovedFigures extends ApprovedReportFigures {
  netAssets: number;
  shareCapital: number;
  restrictedReserves: number;
}

/** Missing evidence is null. An empty array means the complete list was read. */
export interface YearLedger {
  year: number;
  period: FinancialPeriod;
  closeAccounts?: FinancialPeriodAccounts;
  profitAccountRule?: number;
  profitRuleGap?: string;
  salesDisabled?: boolean;
  /** Journals whose relevant postings lack a verified valuation for this check. */
  invalidEur?: ReadonlySet<number>;
  asOf: string;
  end: string;
  legalForm: LegalForm;
  approved?: ApprovedFigures;
  accounts: Account[];
  journals: Journal[];
  dimensions: AccountDimension[] | null;
  sales: SaleInvoice[] | null;
  purchases: PurchaseInvoice[] | null;
  transactions: Transaction[] | null;
  clients: Client[] | null;
}

export interface Finding {
  check_id?: number;
  code: string;
  level: "error" | "question" | "info";
  message: string;
  question?: string;
  action: string;
  amounts?: Record<string, number>;
  percent_of_assets?: number;
  invoice_count?: number;
  oldest_invoice_date?: string;
  count?: number;
  largest?: { dimension_id?: number; client_id?: number; debit_minus_credit: number }[];
  /** Namespaced direct causes only. Display evidence can include unrelated history. */
  cause_ids?: string[];
  journal_ids?: number[];
  sale_ids?: number[];
  purchase_ids?: number[];
  transaction_ids?: number[];
  account_ids?: number[];
  dimension_ids?: number[];
  client_id?: number;
  /** The only free-text field from outside the application. Wrapped at the MCP boundary. */
  party?: string;
  party_truncated?: boolean;
  date?: string;
  group?: string;
}

export interface CheckResult {
  findings: Finding[];
  gaps?: string[];
  notApplicable?: string;
}

export type CheckStatus =
  | { status: "clean" | "found" }
  | { status: "not_applicable" | "could_not_check"; reason: string };
