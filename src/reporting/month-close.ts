import type { MonthEndScan } from "../tools/financial-statements.js";
import type { DocumentReview } from "./document-review.js";
import type { BalanceProgress } from "./invoice-cutoff.js";
import type { Journal, Transaction, PurchaseInvoice, SaleInvoice } from "../types/api.js";
import { isInvalidatedPurchaseInvoice } from "../purchase-invoice-status.js";
import { isStrictDate } from "../strict-date.js";

type InvalidRecord = {
  kind: "transaction" | "purchase_invoice" | "sale_invoice" | "journal";
  id: number | null;
  source_row?: number;
  reason: "invalid_date" | "unknown_status" | "invalid_id" | "duplicate_id";
};

/** Report one actionable reason per affected row, never the malformed value.
 * The full history can supply later payment links or earlier open balances. */
export function invalidMonthRecords(to: string, tx: Transaction[], purchases: PurchaseInvoice[],
  sales: SaleInvoice[], journals: Journal[]) {
  const items: InvalidRecord[] = [];
  let count = 0;
  function inspect<T extends { id?: number; is_deleted?: boolean; status?: string }>(
    kind: InvalidRecord["kind"], rows: T[], dateOf: (row: T) => string,
  ) {
    const seen = new Set<number>();
    rows.forEach((row, index) => {
      if (isInvalidatedPurchaseInvoice(row)) return;
      const date = dateOf(row);
      const id = typeof row.id === "number" && Number.isSafeInteger(row.id) && row.id > 0 ? row.id : null;
      const reason = id === null ? "invalid_id" : seen.has(id) ? "duplicate_id"
        : typeof date !== "string" || !isStrictDate(date) ? "invalid_date"
        : kind !== "journal" && date <= to && row.status !== "PROJECT" && row.status !== "CONFIRMED" ? "unknown_status"
        : undefined;
      if (id !== null) seen.add(id);
      if (!reason) return;
      count++;
      if (items.length < 20) items.push({ kind, id, reason, ...(id === null && { source_row: index + 1 }) });
    });
  }
  inspect("transaction", tx, t => t.date);
  inspect("purchase_invoice", purchases, i => i.journal_date);
  inspect("sale_invoice", sales, i => i.journal_date);
  inspect("journal", journals, j => j.effective_date);
  return { count, items, truncated: count > items.length };
}

type Action = { code: string; severity: "blocker" | "review"; count: number; action: string };
export interface CloseChecklist {
  period: { from: string; to: string };
  sales_checked: boolean;
  status: "blocked" | "review" | "clear";
  scope: string;
  first_action: string;
  checks: Action[];
}

interface Review {
  from: string;
  to: string;
  sales: boolean;
  documents?: DocumentReview;
  progress?: BalanceProgress;
  emtaWarnings: number;
  invalidRows: number;
}

/** Counts refer to their source lists. One payment can need both reconciliation
 * and evidence, so don't add the document counts to the legacy issue total. */
export function monthClose(scan: MonthEndScan, taxBlockers: number, review: Review) {
  const checks: Action[] = [];
  function add(severity: Action["severity"], code: string, count: number, action: string) {
    if (count > 0) checks.push({ code, severity, count, action });
  }
  const docs = review.documents;
  const balances = scan.balanceReviewCount ?? 0;
  const overdue = scan.overdueReceivables.length + scan.overduePayables.length;
  const drafts = scan.unconfirmedPurchases.length + scan.unconfirmedSales.length;
  const journals = scan.unconfirmedJournals.length;
  const earlier = scan.earlierUnconfirmedJournalsInYear.length;
  const payments = scan.unconfirmedTransactions.length;
  add("blocker", "balance_coverage", Number(!!scan.balanceCheckUnavailable),
    review.progress?.status === "pending" ? "Resume the same check with the latest balance_handle after any cooldown."
      : "Restart without balance_handle and verify the historical balances before closing.");
  add("blocker", "invalid_records", review.invalidRows, "Check the IDs, dates and statuses listed in invalid_records against the source before closing.");
  add("blocker", "earlier_drafts", earlier, "Start with the oldest earlier unregistered journal and verify the fiscal period.");
  add("blocker", "earlier_draft_records", scan.earlierDrafts.length, "Review earlier bank and invoice drafts by month, starting with the oldest.");
  add("blocker", "invoice_drafts", drafts, "Check each draft invoice against the source before reconciling payments.");
  add("blocker", "journal_drafts", journals, "Check postings individually. Keep distributions and closing entries separate.");
  add("blocker", "unresolved_payments", payments, "Match unconfirmed bank rows to invoices, payroll or own-account transfers.");
  add("blocker", "dividend_tax", taxBlockers, "Check dividend tax accruals and payments for double expense.");
  add("blocker", "open_balances", balances, "Check advances and unresolved partners in aging at " + review.to + ".");
  add("blocker", "month_open", Number(scan.monthOpen), "Payment links are provisional. Withhold requests until " + review.to + " ends in Tallinn and repeat the check.");
  add("blocker", "document_coverage", Number(!!docs && !docs.complete && (!scan.monthOpen || docs.restart_required)),
    docs?.restart_required ? "Discard prior pages and restart the document review from the first page."
      : "Resolve incomplete source records and repeat the check before requesting documents.");
  add("blocker", "limited_scope", Number(!review.sales), "Check the omitted side of the ledger separately before clearing the whole month.");
  add("review", "missing_documents", docs?.counts.missing ?? 0, "Check each candidate against local receipts before combining draft requests.");
  add("review", "uncertain_documents", docs?.counts.uncertain ?? 0, "Verify links and transfer evidence before requesting anything.");
  add("review", "overdue_invoices", overdue, "Check overdue invoices against later receipts and payments.");
  add("review", "tax_evidence", review.emtaWarnings, "Review the dividend tax evidence and any proposed correction.");
  add("review", "invoice_details", scan.wrongTypeSales.length + scan.missingCreateDateCount + scan.missingTermDays.length +
    scan.excludedCreditInvoices, "Check invoice types, credits and due dates in the warnings.");
  const blocked = checks.some(item => item.severity === "blocker");
  const close_checklist: CloseChecklist = {
    period: { from: review.from, to: review.to },
    sales_checked: review.sales,
    scope: "ready_to_close covers core blockers only. Review warnings, source evidence, duplicates and statement balances before a final decision.",
    status: blocked ? "blocked" : checks.length ? "review" : "clear",
    first_action: checks[0]?.action ?? "Compare statements, duplicates and the trial balance for the same period before closing.",
    checks,
  };
  const summary = {
    issues_found: earlier + scan.earlierDrafts.length + journals + payments + drafts + taxBlockers + balances + overdue + review.invalidRows,
    ...(scan.balanceCheckUnavailable && { balance_verification: "not_performed" as const }),
    ready_to_close: !blocked,
  };
  return { close_checklist, summary };
}
