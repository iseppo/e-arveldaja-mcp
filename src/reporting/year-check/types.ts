import type { ApprovedReportFigures } from "../../dividend-capacity.js";
import type { CompanyVatStatus } from "../../company-vat-status.js";
import type { StatementBalanceRecord } from "../../statement-balance-store.js";
import type { BankAccount } from "../../types/api.js";
import type { FinancialPeriod, FinancialPeriodAccounts } from "../../financial-period.js";
import type { Account, AccountDimension, Client, Journal, PurchaseInvoice, SaleInvoice, Transaction } from "../../types/api.js";

export type LegalForm = "OU" | "AS" | "nonprofit" | "unknown";
export type VatPeriod = { from: string; to: string; status: CompanyVatStatus };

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
  incompleteOpening?: { journalId: number; accounts: number[] };
  /** Journals whose relevant postings lack a verified valuation for this check. */
  invalidEur?: ReadonlySet<number>;
  asOf: string;
  end: string;
  legalForm: LegalForm;
  approved?: ApprovedFigures;
  vatHistory?: VatPeriod[];
  /** True for the dated owner setting, false for a cached lookup, undefined for caller input or no history. */
  vatFromOwnerSetting?: boolean;
  assetThreshold?: number;
  accounts: Account[];
  journals: Journal[];
  dimensions: AccountDimension[] | null;
  sales: SaleInvoice[] | null;
  purchases: PurchaseInvoice[] | null;
  transactions: Transaction[] | null;
  clients: Client[] | null;
  statements?: StatementBalanceRecord[] | null;
  statementGap?: string;
  bankAccounts?: BankAccount[] | null;
}

/** Wrap party at the MCP boundary, including every row of a grouped loan. */
export interface YearCheckParty {
  party?: string;
  party_truncated?: boolean;
}

export interface Finding extends YearCheckParty {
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
  exceptions?: { journal_id?: number; purchase_id?: number; sale_id?: number; date: string; amount: number; reason: string }[];
  balances?: { account_id: number; dimension_id?: number; balance: number; statement?: number; difference?: number }[];
  largest?: { dimension_id?: number; client_id?: number; debit_minus_credit: number }[];
  holders?: (YearCheckParty & {
    client_id?: number;
    dimension_id?: number;
    repaid_above_own_loans: number;
    date: string;
    journal_id?: number;
  })[];
  /** Namespaced direct causes only. Display evidence can include unrelated history. */
  cause_ids?: string[];
  journal_ids?: number[];
  journal_count?: number;
  sale_ids?: number[];
  purchase_ids?: number[];
  transaction_ids?: number[];
  account_ids?: number[];
  dimension_ids?: number[];
  client_id?: number;
  client_ids?: number[];
  date?: string;
}

export interface CheckResult {
  findings: Finding[];
  note?: string;
  assets?: number | null;
  gapClientIds?: number[];
  gaps?: string[];
  notApplicable?: string;
}

export type CheckStatus =
  | { status: "clean" | "found" }
  /** Nothing found in confirmed entries. The drafts in `pending` were not assessed. */
  | { status: "clean_except_pending"; reason?: string }
  | { status: "not_applicable" | "could_not_check"; reason: string };
