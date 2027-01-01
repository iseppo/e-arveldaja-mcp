import type { Account, Journal } from "../../types/api.js";
import { addUtcDays } from "../../date-utils.js";
import { bankAccountIds, checkBank } from "./bank.js";
import { checkCutoff, cutoffAccountIds } from "./cutoff.js";
import { checkDocuments, documentAccountIds } from "./documents.js";
import { checkDuplicates, duplicateAccountIds } from "./duplicates.js";
import { checkLoans, loanAccountIds, loanRole } from "./loans.js";
import { checkPayments, paymentAccountIds } from "./payments.js";
import { checkClosing, readsLaterClosing } from "./closing.js";
import { checkDividends, dividendAccountIds, hasDividendActivity } from "./dividends.js";
import { checkEquity, equityAccountIds } from "./equity.js";
import { checkInvoices, invoiceAccountIds } from "./invoices.js";
import { checkVat, vatAccountIds } from "./vat.js";
import { assetAccountIds, checkAssets } from "./assets.js";
import { payrollAccountIds, checkPayroll } from "./payroll.js";
import { stockAccountIds, checkStock } from "./stock.js";
import { classificationAccountIds, checkClassification } from "./classification.js";
import type { CheckResult, YearLedger } from "./types.js";

export interface CheckDefinition {
  id: number;
  name: string;
  nextEvidence: string;
  run: (data: YearLedger) => CheckResult;
  codes: Record<string, { priority: number; found: boolean }>;
  sources: (keyof YearLedger)[];
  reads: (data: YearLedger, active: ReadonlySet<number>) => {
    accounts: ReadonlySet<number>;
    opening?: boolean;
    // Overrides the default (all affected accounts up to the cut-off).
    valuation?: (j: Journal, account: Account) => boolean;
    // Keep the remaining parties available to a check that can isolate bad rows.
    isolate?: boolean;
  };
}

const issue = (priority: number) => ({ priority, found: true });
const note = { priority: 0, found: false };
export const outsideScope = [
  "Maksudeklaratsioone ja maksuhalduri saldosid ei kontrollitud.",
  "Laenude maksegraafikud, turuintress, lepingute sisu ja osaluste kontroll registrist.",
  "Andmete üleviimine, arvete numeratsioon ja tellimuste puuduvad kuud.",
];
const ledger: (keyof YearLedger)[] = ["accounts", "journals"];
function periodReads(resolve: (data: YearLedger) => Set<number>, priorDays = 0): CheckDefinition["reads"] {
  return data => {
    const accounts = resolve(data);
    const start = addUtcDays(data.period.from, -priorDays);
    return { accounts, isolate: true, valuation: (j, a) => j.effective_date >= start &&
      j.effective_date <= data.asOf && j.operation_type !== "INITIAL" && accounts.has(a.id) };
  };
}
export const yearChecks: CheckDefinition[] = [
  {
    id: 1, name: "Pank ja kassa", run: checkBank,
    nextEvidence: "Panga lõppsaldo väljavõttel ja kassa inventuuriakt.",
    sources: [...ledger, "transactions", "dimensions", "statements", "bankAccounts"],
    reads: data => ({ accounts: bankAccountIds(data), opening: true }),
    codes: { bank_balance: issue(3), unposted_bank_rows: issue(4), negative_cash: issue(3) },
  },
  {
    id: 2, name: "Topeltkirjendused", run: checkDuplicates,
    nextEvidence: "Panga tehingutunnused, algdokumendid ja seotud kanded.",
    sources: [...ledger, "transactions", "purchases", "sales", "statements", "dimensions"],
    reads(data) {
      const accounts = duplicateAccountIds(data);
      return { accounts, isolate: true, valuation: (j,a) => j.operation_type !== "INITIAL" && accounts.has(a.id) };
    },
    codes: { duplicate_invoice: issue(3), duplicate_bank_row: issue(3), duplicate_invoice_payment: issue(3),
      duplicate_invoice_posting: issue(3) },
  },
  {
    id: 3, name: "Makse saaja ja otstarve", run: checkPayments,
    nextEvidence: "Maksekorraldus, saaja konto ja arve.",
    sources: [...ledger, "transactions", "dimensions", "clients", "purchases"],
    reads(data, active) {
      const accounts = paymentAccountIds(data);
      return { accounts, opening: true, valuation: (j, a) => accounts.has(a.id) &&
        (j.effective_date <= data.end || j.parent_id != null || j.operation_type === "TRANSACTION" ||
          j.postings.some(p => !p.is_deleted && active.has(p.accounts_id) && accounts.has(p.accounts_id) && p.type === "C")) };
    },
    codes: { payment_purpose_mismatch: issue(3), payment_holder_mismatch: issue(3) },
  },
  {
    id: 4, name: "Tulude ja kulude periood", run: checkCutoff,
    nextEvidence: "Arveread ja üleandmise kuupäev või teenuse periood.",
    sources: [...ledger, "transactions", "purchases", "sales"], reads: periodReads(cutoffAccountIds, 45),
    codes: { period_mismatch: issue(3) },
  },
  {
    id: 5, name: "Tasumata arved", run: checkInvoices,
    nextEvidence: "Saldokinnitused, tasaarvestused ja hilisemad maksed.",
    sources: [...ledger, "clients", "sales", "purchases", "transactions"],
    reads(data) {
      const accounts = invoiceAccountIds(data);
      return { accounts, opening: true, isolate: true, valuation: (_, a) => accounts.has(a.id) };
    },
    codes: { invoice_balance_mismatch: issue(3), invoice_partner_mismatch: issue(3), aged_receivable: issue(2) },
  },
  {
    id: 6, name: "Käibemaks", run: checkVat,
    nextEvidence: "KM-kohustuse ajalugu, ostu- ja müügiarved ning KMD-d.",
    sources: [...ledger, "sales", "purchases", "transactions", "clients", "vatHistory"],
    reads(data) {
      const accounts = vatAccountIds(data);
      return { accounts, isolate: true, valuation: (j,a) => j.effective_date >= data.period.from.slice(0,4) + "-01-01" &&
        j.operation_type !== "INITIAL" && (accounts.has(a.id) || j.operation_type === "PURCHASE_INVOICE") };
    },
    codes: { input_vat_review: issue(3), reverse_vat_review: issue(3), vat_threshold: issue(4),
      vat_acquisition_threshold: issue(4), foreign_service_review: issue(2) },
  },
  {
    id: 7, name: "Majandusaasta lõpetamine", run: checkClosing,
    nextEvidence: "Algbilanss, käibeandmik ja olemasolevad lõpetamiskanded.",
    sources: [...ledger, "dimensions", "profitAccountRule", "closeAccounts"],
    reads: (data, active) => ({
      accounts: new Set(data.accounts.map(a => a.id)), opening: true,
      valuation: (j, a) => j.effective_date <= data.end || readsLaterClosing(data, j, a, active),
    }),
    codes: {
      opening_imbalance: issue(5), journal_imbalance: issue(5), balance_sheet_imbalance: issue(5),
      closing_result_mismatch: issue(3), suspense_balance: issue(2), transfer_mismatch: issue(2),
      prior_result_residual: issue(2), wrong_side_balance: issue(1), closing_pending: note,
      transfer_pending: note, accountable_person_debt: note, unchanged_residuals: note,
    },
  },
  {
    id: 8, name: "Kulude alusdokumendid", run: checkDocuments,
    nextEvidence: "Kuludokument ja seos ettevõtlusega.",
    sources: [...ledger, "transactions", "purchases"], reads: periodReads(documentAccountIds),
    codes: { expense_document_review: issue(2) },
  },
  {
    id: 9, name: "Dividendid", run: checkDividends,
    nextEvidence: "Kinnitatud aruanne, jaotamisotsus, maksed ja TSD.",
    sources: [...ledger, "legalForm", "approved", "profitAccountRule"],
    reads(data) {
      const accounts = dividendAccountIds(data, data.end);
      const activity = hasDividendActivity(data);
      return { accounts, opening: activity, valuation(j, a) {
        const opening = j.operation_type === "INITIAL";
        if (!opening && j.effective_date >= data.period.from && j.effective_date <= data.end) return accounts.has(a.id);
        return activity && dividendAccountIds(data, j.effective_date, opening).has(a.id);
      } };
    },
    codes: {
      dividend_capacity: issue(4), dividend_tax_double: issue(4), dividend_tax: issue(3),
      dividend_development: issue(3), dividend_decision: issue(1), dividend_tax_correction: issue(1),
      dividend_gross_capacity: note, dividend_reversed_later: note,
    },
  },
  {
    id: 10, name: "Laenud ja ettemaksed", run: checkLoans,
    nextEvidence: "Leping, maksegraafik ja saldo kinnitus.",
    sources: [...ledger, "dimensions", "clients", "legalForm"],
    reads(data, active) {
      const accounts = loanAccountIds(data);
      return { accounts, opening: true, valuation: (j, a) => accounts.has(a.id) &&
        (j.effective_date <= data.end || (active.has(a.id) && loanRole(a) === "advance")) };
    },
    codes: { loan_review: issue(2), loan_direction_settled: note },
  },
  {
    id: 11, name: "Omakapital", run: checkEquity,
    nextEvidence: "Registri kapitaliandmed, sissemaksed ja osanike otsused.",
    sources: [...ledger, "legalForm"],
    reads(data, active) {
      const accounts = equityAccountIds(data, data.end);
      return { accounts, opening: data.legalForm === "OU",
        valuation: (j, a) => j.effective_date <= data.end ? accounts.has(a.id)
          : active.has(a.id) && equityAccountIds(data, j.effective_date).has(a.id) };
    },
    codes: { equity_below_half: issue(0), equity_recovered: issue(0), unpaid_capital: issue(4), capital_cleared_later: note },
  },
  {
    id: 12, name: "Põhivara", run: checkAssets,
    nextEvidence: "Arvelevõtu alampiir, põhivarakaardid ja kulumiarvestus.",
    sources: [...ledger, "transactions", "purchases", "assetThreshold"],
    reads(data) {
      const accounts = assetAccountIds(data);
      return { accounts, opening: true, isolate: true, valuation: (j,a) => accounts.has(a.id) &&
        (a.account_type_est === "Varad" || j.effective_date >= data.period.from) };
    },
    codes: { asset_expensed: issue(1), depreciation_missing: issue(2) },
  },
  {
    id: 13, name: "Töötasu ja maksud", run: checkPayroll, sources: ledger,
    nextEvidence: "Palgaarvestus, TSD-d ja maksukonto saldo.",
    reads(data) {
      const accounts = payrollAccountIds(data);
      return { accounts, opening: true, valuation: (_,a) => accounts.has(a.id) };
    },
    codes: { payroll_review: issue(2), tax_balance_review: issue(2) },
  },
  {
    id: 14, name: "Varud", run: checkStock, sources: ledger,
    nextEvidence: "Inventuurileht, omahind ja allahindluste põhjendus.",
    reads(data) {
      const accounts = stockAccountIds(data);
      return { accounts, opening: true, valuation: (_,a) => accounts.has(a.id) };
    },
    codes: { stock_review: issue(2) },
  },
  {
    id: 15, name: "Sarnaste ostude kulukontod", run: checkClassification,
    nextEvidence: "Võrreldavate ostude arveread ja kontode kasutamise reeglid.",
    sources: [...ledger, "purchases", "transactions"], reads: periodReads(classificationAccountIds),
    codes: { purchase_classification: issue(-1) },
  },
];

const priorities = new Map<string, number>();
for (const check of yearChecks) {
  for (const [code, rule] of Object.entries(check.codes)) {
    if (priorities.has(code)) throw new Error("Repeated year_check code: " + code);
    priorities.set(code, rule.priority);
  }
}
export const codePriority = (code: string) => priorities.get(code) ?? 0;
