import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { currentToolProfile, isToolVisibleForProfile } from "../tool-profile.js";
import { z } from "zod";
import { registerTool } from "../mcp-compat.js";
import { capUntrustedText, toMcpJson, wrapUntrustedOcr } from "../mcp-json.js";
import { projectYearCheck, yearEvidence } from "../reporting/year-check/grouping.js";
import { annualReviewSchema, type AnnualReviewInput } from "../reporting/annual-review.js";
import { renderCutoff } from "../reporting/invoice-cutoff.js";
import { COMPANY_VAT_STATUSES } from "../company-vat-status.js";
import type { VatPeriod, YearCheckParty } from "../reporting/year-check/types.js";
import { RESPONSE_BUDGETS } from "../response-budget.js";
import { exactCents } from "../money-cents.js";
import { readOnly } from "../annotations.js";
import type { ApiContext } from "../tools/crud-tools.js";
import type { ToolExposureConfig } from "../config.js";
import { createReportingOperations } from "../reporting/operations.js";
import { trackReportCompletion } from "../reporting/report-completion.js";
import { isStrictDate, parseStrictMonth } from "../strict-date.js";
import { wrapMissingDocuments } from "../tools/document-audit.js";
import { documentPageSchema } from "../tools/financial-statements.js";
import { cacheClearMetadata, clearRuntimeCaches } from "../cache-control.js";
import { isInterimBalanceRead } from "../reporting/cutoff-session.js";
import type { MonthOverviewResult } from "../reporting/month-overview.js";
import { isYearCheckPage } from "../reporting/year-check/loader.js";
import type {
  AccountingReportResult,
  AgingSide,
  MonthEndInvoiceRow,
  MonthEndDueList,
} from "../reporting/types.js";

// GUIDED FAÇADE. `run_accounting_report` unifies trial_balance / balance_sheet /
// profit_and_loss / aging / month_end / month_overview behind ONE guided-visible tool over the
// typed ReportingOperations. It calls NO MCP handler, never parses an MCP
// response, and never surfaces a delegated granular tool name. This façade is
// the SOLE wrapUntrustedOcr site: it wraps the SAME import-origin fields the
// granular reporters wrap (month-end journal title / tx description / invoice
// client_name; aging client/supplier names). Chart-of-accounts balances are
// trusted reference data and stay raw. Compact is the default. The year check
// pages both modes. Complete coverage can resume a bounded read-only session.

const COMPACT_ITEM_CAP = 25;

function textResult(payload: Record<string, unknown>, isError = false) {
  return {
    ...(isError ? { isError: true } : {}),
    content: [{ type: "text" as const, text: toMcpJson(payload) }],
  };
}

function cap<T>(items: readonly T[], detail: "compact" | "full"): { items: readonly T[]; truncated: boolean } {
  if (detail === "full" || items.length <= COMPACT_ITEM_CAP) return { items, truncated: false };
  return { items: items.slice(0, COMPACT_ITEM_CAP), truncated: true };
}

function renderAgingSide(side: AgingSide, detail: "compact" | "full") {
  const parties = cap(side.top_parties, detail);
  return {
    ...renderCutoff(side.cutoff, detail),
    total_unpaid_face_value: side.total_unpaid_face_value,
    total_invoices: side.total_invoices,
    partially_paid_count: side.partially_paid_count,
    aging_buckets: side.aging_buckets.map(b => {
      const { items, truncated } = cap(b.invoices, detail);
      return {
        label: b.label,
        count: b.count,
        total: b.total,
        invoices: items.map(inv => ({ ...inv, client: wrapUntrustedOcr(inv.client) ?? inv.client })),
        ...(truncated ? { truncated: true } : {}),
      };
    }),
    top_parties: parties.items.map(p => ({ ...p, name: wrapUntrustedOcr(p.name) ?? p.name })),
    ...(parties.truncated ? { top_parties_truncated: true, party_count: side.top_parties.length } : {}),
    ...(side.unmatched ? { unmatched: side.unmatched } : {}),
    ...(side.warnings.length > 0 ? { warnings: side.warnings } : {}),
  };
}

function wrapInvoiceRows<T extends MonthEndInvoiceRow>(rows: readonly T[]) {
  return rows.map(r => ({ ...r, client: wrapUntrustedOcr(r.client) ?? r.client }));
}

// `count`/`total` always cover every row; a capped list says so.
function renderDueList(list: MonthEndDueList, detail: "compact" | "full") {
  const { items, truncated } = cap(list.items, detail);
  return { count: list.count, total: list.total, items: wrapInvoiceRows(items), ...(truncated ? { truncated: true } : {}) };
}

function renderCounted<T, R>(list: { count: number; items: readonly T[] }, detail: "compact" | "full", wrap: (items: readonly T[]) => R[]) {
  const { items, truncated } = cap(list.items, detail);
  return { count: list.count, items: wrap(items), ...(truncated ? { truncated: true } : {}) };
}

function wrapYearParty<T extends YearCheckParty>(row: T, maxChars: number) {
  const label = capUntrustedText(typeof row.party === "string" ? row.party : undefined, maxChars);
  return { ...row, party: wrapUntrustedOcr(label.text), ...(label.truncated ? { party_truncated: true } : {}) };
}

function wrapWho<T extends { who?: string }>(row: T) {
  return { ...row, ...(row.who && { who: wrapUntrustedOcr(capUntrustedText(row.who, 80).text) }) };
}

function renderOverview(value: MonthOverviewResult): Record<string, unknown> {
  if (!("profit" in value)) return value;
  const side = (row: typeof value.overdue.payables) => "largest" in row ? { ...row, largest: row.largest.map(wrapWho) } : row;
  const { overdue, unusual_costs } = value;
  return {
    ...value,
    overdue: { ...overdue, receivables: side(overdue.receivables), payables: side(overdue.payables) },
    unusual_costs: { ...unusual_costs, items: unusual_costs.items?.map(item => ({ ...item, entries: item.entries.map(wrapWho) })) ?? null },
    open_questions: value.open_questions.map(q => ({ ...q,
      ...(q.accounts && { accounts: q.accounts.map(a => ({ ...a, ...(a.name && { name: wrapUntrustedOcr(capUntrustedText(a.name, 80).text) }),
        ...(a.name_eng && { name_eng: wrapUntrustedOcr(capUntrustedText(a.name_eng, 80).text) }) })) }),
      ...(q.partners && { partners: q.partners.map(wrapWho) }) })),
  };
}

function renderReport(value: AccountingReportResult, detail: "compact" | "full", offset = 0): Record<string, unknown> {
  switch (value.report) {
    case "year_check": {
      const page = projectYearCheck(value, detail, offset);
      page.findings = page.findings.map(row => wrapYearParty(row, 160));
      for (const row of [...page.questions, ...page.findings]) {
        if (row.holders) row.holders = row.holders.map(holder => wrapYearParty(holder, 80));
      }
      // JSON bounds the final wire encoding. Reserve space for next_offset
      // and the optional fresh-cache envelope, counting the sandbox markers.
      const budget = RESPONSE_BUDGETS[detail === "compact" ? "normal" : "detail"].hard;
      const crowded = () => Buffer.byteLength(JSON.stringify({ ...page, findings: page.findings.slice(0, 1) })) + 512 > budget;
      // The questions repeat holder evidence from the paged findings.
      // Retain the largest holder, count and first_finding in a crowded
      // summary. The evidence page still ranks up to ten per account.
      if (page.questions.some(q => q.holders) && crowded()) {
        for (const q of page.questions) if (q.holders) q.holders = q.holders.slice(0, 1);
      }
      // Preserve the first finding and its evidence. A shortened snapshot
      // could falsely resolve findings, so fall back to check-only as a unit.
      if (page.annual_review?.checkpoint?.findings && crowded()) {
        const { scope, checks } = page.annual_review.checkpoint;
        page.annual_review = { ...page.annual_review, checkpoint: {scope, checks}, finding_checkpoint_omitted: "retry_full" };
      }
      let bytes = Buffer.byteLength(JSON.stringify({ ...page, findings: [] })) + 512;
      const cut = page.findings.findIndex((row, i) => {
        bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
        return i > 0 && bytes > budget;
      });
      if (cut > 0) {
        page.findings.length = cut;
        page.next_offset = offset + cut;
      }
      return page;
    }
    case "trial_balance": {
      const { items, truncated } = cap(value.accounts, detail);
      return {
        report: "trial_balance",
        period: value.period,
        account_count: value.account_count,
        totals: value.totals,
        accounts: items,
        ...(truncated ? { truncated: true, note: "Account list truncated; call again with detail='full' for every line." } : {}),
        ...(value.warnings.length > 0 ? { warnings: value.warnings } : {}),
      };
    }
    // A statement section carries a total but no line count, so a dropped line
    // is invisible: the reader sees a complete-looking statement whose own lines
    // do not sum to its own total. Every capped section must say so, the way
    // trial_balance and the aging buckets already do.
    case "balance_sheet": {
      const assets = cap(value.assets.items, detail);
      const liabilities = cap(value.liabilities.items, detail);
      const equity = cap(value.equity.items, detail);
      const truncated = assets.truncated || liabilities.truncated || equity.truncated;
      return {
        report: "balance_sheet",
        date: value.date,
        assets: { total: value.assets.total, items: assets.items, ...(assets.truncated ? { truncated: true } : {}) },
        liabilities: { total: value.liabilities.total, items: liabilities.items, ...(liabilities.truncated ? { truncated: true } : {}) },
        equity: { total: value.equity.total, items: equity.items, ...(equity.truncated ? { truncated: true } : {}) },
        current_year_pl: value.current_year_pl,
        check: value.check,
        ...(truncated ? { truncated: true, note: "Line list truncated; the section totals still cover every line. Call again with detail='full' for the complete statement." } : {}),
        ...(value.warnings.length > 0 ? { warnings: value.warnings } : {}),
      };
    }
    case "profit_and_loss": {
      const revenue = cap(value.revenue.items, detail);
      const expenses = cap(value.expenses.items, detail);
      const truncated = revenue.truncated || expenses.truncated;
      return {
        report: "profit_and_loss",
        period: value.period,
        revenue: { total: value.revenue.total, items: revenue.items, ...(revenue.truncated ? { truncated: true } : {}) },
        expenses: { total: value.expenses.total, items: expenses.items, ...(expenses.truncated ? { truncated: true } : {}) },
        net_profit: value.net_profit,
        ...(truncated ? { truncated: true, note: "Line list truncated; the section totals still cover every line. Call again with detail='full' for the complete statement." } : {}),
        ...(value.warnings.length > 0 ? { warnings: value.warnings } : {}),
      };
    }
    case "aging":
      if (value.balance_progress) return {
        report: "aging", as_of_date: value.as_of_date, balance_progress: value.balance_progress,
        warnings: value.balance_warnings,
      };
      return {
        report: "aging",
        as_of_date: value.as_of_date,
        ...(value.receivables ? { receivables: renderAgingSide(value.receivables, detail) } : {}),
        payables: renderAgingSide(value.payables, detail),
      };
    case "month_end":
      return {
        report: "month_end",
        close_checklist: value.close_checklist,
        document_review: value.document_review,
        invalid_records: value.invalid_records,
        ...(value.balance_progress ? { balance_progress: value.balance_progress }
          : value.open_balances ? { open_balances: value.open_balances } : {}),
        earlier_unconfirmed_in_year: value.earlier_unconfirmed_in_year,
        earlier_draft_records: value.earlier_draft_records,
        drafts_before_last_close: value.drafts_before_last_close,
        emta_cit_double_expense: value.emta_cit_double_expense,
        year_end_hint: value.year_end_hint,
        month: value.month,
        unconfirmed_journals: renderCounted(value.unconfirmed_journals, detail, rows => rows.map(j => ({ ...j, title: wrapUntrustedOcr(j.title) ?? j.title }))),
        unconfirmed_transactions: renderCounted(value.unconfirmed_transactions, detail, rows => rows.map(t => ({ ...t, description: wrapUntrustedOcr(t.description) ?? t.description }))),
        ...(value.unconfirmed_sale_invoices ? { unconfirmed_sale_invoices: renderCounted(value.unconfirmed_sale_invoices, detail, wrapInvoiceRows) } : {}),
        unconfirmed_purchase_invoices: renderCounted(value.unconfirmed_purchase_invoices, detail, wrapInvoiceRows),
        overdue_as_of: value.overdue_as_of,
        ...(value.overdue_receivables ? { overdue_receivables: renderDueList(value.overdue_receivables, detail) } : {}),
        overdue_payables: renderDueList(value.overdue_payables, detail),
        ...(value.due_before_month_end_receivables ? { due_before_month_end_receivables: renderDueList(value.due_before_month_end_receivables, detail) } : {}),
        ...(value.due_before_month_end_payables ? { due_before_month_end_payables: renderDueList(value.due_before_month_end_payables, detail) } : {}),
        summary: value.summary,
        ...(value.warnings.length > 0 ? { warnings: value.warnings } : {}),
      };
    case "month_overview":
      return renderOverview(value);
    case "missing_documents":
      return { report: "missing_documents", ...wrapMissingDocuments(value, detail === "full" ? Infinity : COMPACT_ITEM_CAP) };
    case "receipt_client_alignment": {
      const { items, truncated } = cap(value.mismatches, detail);
      const missing = cap(value.payer_missing_transaction_ids, detail);
      return {
        report: "receipt_client_alignment",
        window: value.window,
        scanned: value.scanned,
        invoice_linked: value.invoice_linked,
        aligned_count: value.aligned_count,
        invoice_client_missing: value.invoice_client_missing,
        payer_missing_count: value.payer_missing_transaction_ids.length,
        payer_missing_transaction_ids: missing.items,
        ...(missing.truncated ? { payer_missing_note: "Call again with detail='full' for all transactions with no payer client." } : {}),
        mismatch_count: value.mismatches.length,
        mismatches: items.map(row => ({
          ...row,
          bank_account_name: wrapUntrustedOcr(row.bank_account_name) ?? row.bank_account_name,
          transaction_client: { ...row.transaction_client, name: wrapUntrustedOcr(row.transaction_client.name) ?? row.transaction_client.name },
          invoice_client: { ...row.invoice_client, name: wrapUntrustedOcr(row.invoice_client.name) ?? row.invoice_client.name },
        })),
        ...(truncated ? { truncated: true, note: "Mismatch list truncated; mismatch_count is the full total. Call again with detail='full' for every row." } : {}),
        ...(value.journal_not_found.length > 0 ? { journal_not_found: value.journal_not_found } : {}),
        ...(value.warnings.length > 0 ? { warnings: value.warnings } : {}),
      };
    }
  }
}

const approvedReport = z.object({
  report_end: z.string(), retained_earnings: z.number(), profit_for_year: z.number(),
  net_assets: z.number(), share_capital: z.number().positive(), restricted_reserves: z.number().nonnegative(),
}).strict();

interface ReportArgs {
  balance_handle?: string;
  document_offset?: number;
  document_source?: string;
  annual_review?: AnnualReviewInput;
  coverage?: "sample" | "complete";
  coverage_handle?: string;
  coverage_batch_size?: number;
  evidence_finding_id?: number;
  evidence_offset?: number;
  evidence_fingerprint?: string;
  report?: string;
  year?: number;
  offset?: number;
  approved_report?: z.infer<typeof approvedReport>;
  vat_history?: VatPeriod[];
  asset_threshold_eur?: number;
  date_from?: string;
  date_to?: string;
  as_of_date?: string;
  month?: string;
  detail?: "compact" | "full";
  fresh?: boolean;
}

export function registerRunAccountingReportTool(
  server: McpServer,
  api: ApiContext,
  toolExposure: Pick<ToolExposureConfig, "enableSales">,
  options: { getActiveConnectionIndex?: () => number | undefined } = {},
): void {
  const operations = createReportingOperations(api, toolExposure.enableSales !== false,
    tool => isToolVisibleForProfile(tool, currentToolProfile()));

  registerTool(server,
    "run_accounting_report",
    "Accounting reports. year_check reviews cash, banks, duplicates, payees, cut-off, unpaid invoices, VAT, closing, documents, dividends, loans, equity, fixed assets, payroll, taxes, stock and purchase classification. Use month_end for drafts, payroll remainders and possible double expense of dividend tax. month_overview summarises one month for the owner. missing_documents checks source evidence. receipt_client_alignment finds confirmed receipts credited to a different client than the invoice (default last 12 months). Compact by default.",
    {
      report: z.enum(["trial_balance", "balance_sheet", "profit_and_loss", "aging", "month_end", "month_overview", "missing_documents", "receipt_client_alignment", "year_check"]).describe("Which report to run."),
      year: z.number().int().min(2000).max(2200).optional().describe("Required for year_check. Year the financial year ends in. Optional date_from/date_to override its boundaries."),
      offset: z.number().int().nonnegative().optional().describe("year_check findings: pass next_offset to continue."),
      coverage: z.enum(["sample", "complete"]).optional().describe("year_check only. Default sample. Complete reads bounded batches. Reuse coverage_handle with unchanged inputs until no pending details remain."),
      coverage_handle: z.string().uuid().optional().describe("year_check complete only. Repeat coverage.coverage_handle to resume. For finding pages also pass offset. Restart without handle after web edits."),
      coverage_batch_size: z.number().int().min(100).max(200).optional().describe("year_check complete only. Detail GETs per source per call (default 100, up to 400 total). Larger batches reduce list reloads but take longer per call."),
      evidence_finding_id: z.number().int().positive().optional().describe("year_check only. Read one finding's complete reference list from the beginning. Pass evidence_fingerprint."),
      evidence_offset: z.number().int().nonnegative().optional().describe("year_check evidence.next_offset, independent of finding offset."),
      evidence_fingerprint: z.string().regex(/^[a-f0-9]{16}$/).optional().describe("ledger_fingerprint from the year_check finding page."),
      annual_review: annualReviewSchema.optional(),
      approved_report: approvedReport.optional().describe("year_check only. Prior approved annual report figures in EUR supplied by the owner. Never infer from the ledger."),
      vat_history: z.array(z.object({ from: z.string(), to: z.string(), status: z.enum(COMPANY_VAT_STATUSES) }).strict())
        .min(1).max(64).optional().describe("year_check only. Owner-confirmed VAT periods, inclusive YYYY-MM-DD. Include January onward for calendar thresholds. Never infer past status from a current number."),
      asset_threshold_eur: z.number().positive().optional().describe("year_check only. Company capitalisation threshold in EUR confirmed by the owner."),
      date_from: z.string().optional().describe("Period start (YYYY-MM-DD). Required for profit_and_loss; optional for trial_balance."),
      date_to: z.string().optional().describe("Period end / balance date (YYYY-MM-DD). balance_sheet defaults to today; trial_balance without it counts every posting (period.to=\"unbounded\")."),
      as_of_date: z.string().optional().describe("aging only: cutoff date (YYYY-MM-DD, default today)."),
      balance_handle: z.string().uuid().optional().describe("aging, month_end or month_overview only. While balance_progress.status is pending, repeat the same report and date with balance_progress.balance_handle. Restart without it after edits or restart_required."),
      month: z.string().optional().describe("month_end and month_overview: month (YYYY-MM)."),
      ...documentPageSchema,
      detail: z.enum(["compact", "full"]).optional().describe("compact caps lists. year_check findings and month_end document review page in both modes."),
      fresh: z.boolean().optional().describe("Clear the active connection's cached API/reference data before computing (use after web UI changes). Ignored with balance_handle or coverage_handle."),
    },
    { ...readOnly, title: "Run Accounting Report" },
    async (args: ReportArgs) => {
      const detail = args.detail ?? "compact";
      const balanceRead = args.report === "aging" || args.report === "month_end" || args.report === "month_overview";
      if (args.report !== "month_end" && (args.document_offset != null || args.document_source != null)) {
        return textResult({ error: "Document pages require month_end.", category: "invalid_report_options" }, true);
      }
      if (args.balance_handle && !balanceRead) {
        return textResult({ error: "balance_handle requires aging, month_end or month_overview.", category: "invalid_report_options" }, true);
      }
      const evidence = args.evidence_finding_id !== undefined;
      if (args.report !== "year_check" && (args.annual_review || args.coverage || args.coverage_handle || args.coverage_batch_size != null ||
        evidence || args.evidence_offset != null || args.evidence_fingerprint)) {
        return textResult({ error: "These options require year_check.", category: "invalid_report_options" }, true);
      }
      if (args.coverage_batch_size != null && args.coverage !== "complete") {
        return textResult({ error: "coverage_batch_size requires complete coverage.", category: "invalid_coverage" }, true);
      }
      if ((args.coverage_handle && args.coverage !== "complete") ||
        (args.coverage === "complete" && (evidence || (args.offset ?? 0) > 0) && !args.coverage_handle)) {
        return textResult({ error: "Use the same complete coverage_handle for pages.", category: "invalid_coverage" }, true);
      }
      if (evidence !== !!args.evidence_fingerprint || (evidence ? args.offset != null : args.evidence_offset != null)) {
        return textResult({ error: "Use evidence_finding_id with evidence_fingerprint and optional evidence_offset only.", category: "invalid_evidence" }, true);
      }
      const approved = args.approved_report;
      const vatHistory = args.vat_history?.slice().sort((a,b) => a.from.localeCompare(b.from));
      if (vatHistory?.some((v,i) => !isStrictDate(v.from) || !isStrictDate(v.to) || v.from > v.to ||
        (i > 0 && v.from <= vatHistory[i-1].to))) {
        return textResult({ error: "Use valid, non-overlapping VAT periods.", category: "invalid_vat_history" }, true);
      }
      if (args.asset_threshold_eur != null) {
        try { exactCents(args.asset_threshold_eur); }
        catch { return textResult({ error: "Use whole cents for the threshold.", category: "invalid_asset_threshold" }, true); }
      }
      if (approved) {
        try {
          if (!isStrictDate(approved.report_end)) throw new Error();
          for (const [key, amount] of Object.entries(approved)) if (key !== "report_end") exactCents(Number(amount));
        } catch {
          return textResult({ error: "Use a real report_end and whole cents.", category: "invalid_approved_report" }, true);
        }
      }
      for (const [key, value] of [["date_from", args.date_from], ["date_to", args.date_to], ["as_of_date", args.as_of_date]] as const) {
        if (value !== undefined && !isStrictDate(value)) {
          return textResult({ error: `${key} must be a real calendar date in canonical YYYY-MM-DD form`, category: "invalid_date" }, true);
        }
      }
      if (args.date_from !== undefined && args.date_to !== undefined && args.date_from > args.date_to) {
        return textResult({ error: "date_from must not be after date_to", category: "invalid_date" }, true);
      }
      if (args.month !== undefined && parseStrictMonth(args.month) === undefined) {
        return textResult({ error: "month must be a real calendar month in canonical YYYY-MM form", category: "invalid_month" }, true);
      }
      // Active-connection scope, like clear_cache's default: a guided user
      // refreshing one company's report must not drop the other companies' caches.
      // A continuation that only reports progress keeps the lists it has just
      // read. The one that finishes the check refreshes them and compares.
      // A continuation decides itself which lists it needs. Repeating the first
      // call's arguments must not reload them for every step or findings page.
      const fresh = args.fresh && args.balance_handle === undefined && args.coverage_handle === undefined;
      const interimBalance = balanceRead && !fresh && isInterimBalanceRead(args.balance_handle);
      const refresh = fresh || (args.coverage === "complete" &&
        !isYearCheckPage({ coverage: args.coverage, coverageHandle: args.coverage_handle, readPage: !!evidence || args.offset !== undefined })) || (balanceRead && !interimBalance);
      const activeConnectionIndex = refresh ? options.getActiveConnectionIndex?.() : undefined;
      const cacheClear = refresh
        ? clearRuntimeCaches(activeConnectionIndex !== undefined ? { connectionIndex: activeConnectionIndex } : {})
        : undefined;
      const outcome = await operations.run({
        report: args.report as AccountingReportResult["report"],
        balanceHandle: args.balance_handle, interimBalance,
        documentOffset: args.document_offset, documentSource: args.document_source,
        year: args.year,
        annualReview: args.annual_review, coverage: args.coverage, coverageHandle: args.coverage_handle,
        readPage: evidence || args.offset !== undefined, coverageBatchSize: args.coverage_batch_size,
        vatHistory, assetThreshold: args.asset_threshold_eur,
        ...(approved ? { approved: {
          reportYear: Number(approved.report_end.slice(0, 4)), reportEnd: approved.report_end,
          retainedEarnings: approved.retained_earnings, profitForYear: approved.profit_for_year,
          netAssets: approved.net_assets, shareCapital: approved.share_capital, restrictedReserves: approved.restricted_reserves,
        } } : {}),
        period: { ...(args.date_from !== undefined ? { from: args.date_from } : {}), ...(args.date_to !== undefined ? { to: args.date_to } : {}) },
        ...(args.as_of_date !== undefined ? { asOfDate: args.as_of_date } : {}),
        ...(args.month !== undefined ? { month: args.month } : {}),
      });
      if (!outcome.ok) return textResult({ error: outcome.error.message, category: outcome.error.code }, true);
      if (outcome.value.report === "year_check" && args.evidence_finding_id != null) {
        const result = outcome.value;
        if (result.ledger_fingerprint !== args.evidence_fingerprint) {
          return textResult({ error: "The report changed or expired. Restart year_check.", category: "evidence_drift" }, true);
        }
        const page = yearEvidence(result, args.evidence_finding_id, args.evidence_offset ?? 0);
        if (!page) return textResult({ error: "Unknown finding or offset.", category: "invalid_evidence" }, true);
        return textResult({ report: result.report, ledger_fingerprint: result.ledger_fingerprint, evidence: page });
      }
      const report = renderReport(outcome.value, detail, args.offset);
      return trackReportCompletion(textResult({ ...report, ...cacheClearMetadata(cacheClear) }), report, args.coverage === "complete");
    },
  );
}
