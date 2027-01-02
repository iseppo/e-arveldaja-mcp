import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { registerTool } from "../mcp-compat.js";
import { toMcpJson, wrapUntrustedOcr } from "../mcp-json.js";
import type { ApiContext } from "./crud-tools.js";
import { roundMoney, eurGross, signedByInvoiceType } from "../money.js";
import { isStrictDate } from "../strict-date.js";
import { toolError } from "../tool-error.js";
import { readOnly } from "../annotations.js";
import { getToolExposureConfig, type ToolExposureConfig } from "../config.js";
import { todayInTallinn } from "../local-date.js";
import { daysPastDue } from "../date-utils.js";
import { loadCutoffBooks, reconstructInvoices, renderCutoff, type Cutoff } from "../reporting/invoice-cutoff.js";
import { hasWrongSaleInvoiceType } from "../sales/credit-note.js";

interface AgingBucket {
  label: string;
  count: number;
  total: number;
  invoices: Array<{
    id: number; number: string; client: string; amount: number; payment_status: string; days_overdue: number;
    /** Set only when `amount` is in this non-EUR currency and excluded from every EUR total. */
    currency?: string;
    excluded_from_eur_totals?: true;
  }>;
}

interface NamedTotal {
  clients_id: number;
  name: string;
  total: number;
  oldest_days: number;
}

// Client/supplier names in aging output can be OCR-seeded (auto-created
// from purchase-invoice receipt flow). Wrap the bucket rows and top-N
// summaries so aging reports reaching the LLM stay sandboxed even when
// the underlying invoice was imported from OCR.
// The standalone tools keep their historical 10-row cap per bucket / party
// list for output size, but say so: `count` is the full bucket size and
// `truncated` marks a capped list. run_accounting_report returns every row.
const STANDALONE_LIST_CAP = 10;

function sanitizeAgingBucketsForOutput(buckets: AgingBucket[]) {
  return buckets.map(b => ({
    ...b,
    invoices: b.invoices.slice(0, STANDALONE_LIST_CAP).map(inv => ({
      ...inv,
      client: wrapUntrustedOcr(inv.client),
    })),
    ...(b.invoices.length > STANDALONE_LIST_CAP && { truncated: true }),
  }));
}

function sanitizeNamedTotalsForOutput(list: NamedTotal[]) {
  return list.slice(0, STANDALONE_LIST_CAP).map(entry => ({ ...entry, name: wrapUntrustedOcr(entry.name) ?? entry.name }));
}

/** Warning for foreign-currency invoices left out of the EUR totals (shared with the run_accounting_report aging op). */
export function missingEurAmountWarning(list: readonly MissingEurAmountInvoice[]): string | undefined {
  if (list.length === 0) return undefined;
  const shown = list.slice(0, 5).map(inv => `#${inv.id} (${inv.gross} ${inv.currency})`).join(", ");
  return `${list.length} foreign-currency invoice(s) have no base_gross_price (EUR amount) and are EXCLUDED from all EUR totals; ` +
    `their rows show the amount in the invoice currency (excluded_from_eur_totals). Affected: ${shown}` +
    (list.length > 5 ? `, +${list.length - 5} more` : "");
}

function invalidAsOfDate(as_of_date: string | undefined) {
  if (as_of_date === undefined || isStrictDate(as_of_date)) return undefined;
  return toolError({ error: "as_of_date must be a real calendar date in canonical YYYY-MM-DD form", category: "invalid_date" });
}

function addDaysToDate(dateStr: string, days: number): string {
  const d = new Date(dateStr + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().split("T")[0]!;
}

function bucketLabel(days: number): string {
  if (days <= 0) return "current";
  if (days <= 30) return "1-30";
  if (days <= 60) return "31-60";
  if (days <= 90) return "61-90";
  return "90+";
}

// Minimal structural shape the pure aging core needs from either a SaleInvoice
// or a PurchaseInvoice. Kept permissive so both entity types (and the reporting
// op) can feed it.
export interface AgingInvoiceInput {
  is_deleted?: boolean;
  journal_date?: string;
  id?: number;
  number?: string;
  client_name?: string | null;
  clients_id?: number | null;
  create_date?: string;
  term_days?: number | null;
  payment_status?: string;
  status?: string;
  base_gross_price?: number | null;
  gross_price?: number | null;
  sale_invoice_type?: string;
  cl_currencies_id?: string | null;
}

/** Foreign-currency invoice with no base_gross_price: kept in the bucket rows, left out of every EUR total. */
export interface MissingEurAmountInvoice {
  id: number;
  number: string;
  currency: string;
  gross: number;
}

// Raw, unformatted aging computation — the single source of the bucketing
// math (bucket boundaries, credit-note sign handling, the EUR-only totals,
// the create_date <= asOfDate gate, rounding). Lists are returned in full. Callers add their own
// output shape/warnings/OCR-wrapping. Both compute_receivables_aging and
// compute_payables_aging and the run_accounting_report aging op route through
// this so the accounting logic can never drift between copies.
export interface AgingComputation {
  total_unpaid_face_value: number;
  total_invoices: number;
  partially_paid_count: number;
  missing_term_days_count: number;
  aging_buckets: AgingBucket[];
  top_parties: NamedTotal[];
  unmatched: { count: number; total: number; oldest_days: number };
  missing_eur_amount: MissingEurAmountInvoice[];
}

/** Shared cutoff for aging and month-end, including their warnings. When the
 * issue date is absent the journal date can still prove a row is too late.
 * Undated invoices stay visible for the missing-date warning. */
export function isOpenInvoiceThrough(inv: AgingInvoiceInput, cutoff: string): boolean {
  const date = inv.create_date || inv.journal_date;
  return !inv.is_deleted && inv.payment_status !== "PAID" && inv.status === "CONFIRMED" &&
    (!date || date <= cutoff);
}

export function computeAgingBuckets(
  invoices: readonly AgingInvoiceInput[],
  asOfDate: string,
): AgingComputation {
  const unpaid = invoices.filter(inv => isOpenInvoiceThrough(inv, asOfDate));
  const partiallyPaidCount = unpaid.filter(inv => inv.payment_status === "PARTIALLY_PAID").length;
  const missingTermDaysCount = unpaid.filter(inv => inv.term_days == null).length;

  const buckets = new Map<string, AgingBucket>();
  const byParty = new Map<number, { name: string; total: number; oldest_days: number }>();
  const unmatched = { count: 0, total: 0, oldest_days: 0 };
  const missingEurAmount: MissingEurAmountInvoice[] = [];
  let totalEur = 0;

  for (const inv of unpaid) {
    // Missing (or empty) create_date / term_days default to "due on the as-of
    // date" instead of producing an invalid due date that would abort the
    // whole report with a RangeError.
    const dueDateStr = addDaysToDate(inv.create_date || asOfDate, inv.term_days ?? 0);
    const daysOverdue = daysPastDue(dueDateStr, asOfDate);
    const label = bucketLabel(daysOverdue);
    const eur = eurGross(inv);
    const bucket = buckets.get(label) ?? { label, count: 0, total: 0, invoices: [] };
    bucket.count++;
    buckets.set(label, bucket);
    const row = {
      id: inv.id!,
      number: inv.number ?? "",
      client: inv.client_name ?? "",
      payment_status: inv.payment_status ?? "NOT_PAID",
      days_overdue: Math.max(0, daysOverdue),
    };

    // A foreign-currency invoice with no base_gross_price stays in the rows
    // (flagged, in its own currency) but contributes 0 to every EUR total.
    // RIK books a wrong type such as CREDIT_INVOICE as an ordinary sale: it keeps its sign.
    const signed = (value: number) => hasWrongSaleInvoiceType(inv) ? value : signedByInvoiceType(value, inv);
    let amount = 0;
    if (eur === undefined) {
      const currency = (inv.cl_currencies_id ?? "").toUpperCase();
      const gross = roundMoney(signed(inv.gross_price ?? 0));
      bucket.invoices.push({ ...row, amount: gross, currency, excluded_from_eur_totals: true });
      missingEurAmount.push({ id: inv.id!, number: inv.number ?? "", currency, gross });
    } else {
      amount = signed(eur);
      totalEur = roundMoney(totalEur + amount);
      bucket.total = roundMoney(bucket.total + amount);
      bucket.invoices.push({ ...row, amount: roundMoney(amount) });
    }

    // Null clients_id (e.g. card-payment-linked invoices) would collapse into a
    // single nameless entry if keyed on `null`. Route them into a dedicated
    // unmatched counter so the top-N party list stays meaningful.
    if (inv.clients_id == null) {
      unmatched.count++;
      unmatched.total = roundMoney(unmatched.total + amount);
      unmatched.oldest_days = Math.max(unmatched.oldest_days, daysOverdue);
    } else {
      const entry = byParty.get(inv.clients_id) ?? { name: inv.client_name ?? "", total: 0, oldest_days: 0 };
      entry.total = roundMoney(entry.total + amount);
      entry.oldest_days = Math.max(entry.oldest_days, daysOverdue);
      byParty.set(inv.clients_id, entry);
    }
  }

  const r = roundMoney;
  const order = ["current", "1-30", "31-60", "61-90", "90+"];
  const sortedBuckets = order
    .map(label => buckets.get(label))
    .filter((b): b is AgingBucket => !!b)
    .map(b => ({ ...b, total: r(b.total), invoices: b.invoices.sort((a, b) => b.amount - a.amount) }));

  // Full lists: callers cap for output (and must then flag truncation).
  const topParties = [...byParty.entries()]
    .sort(([, a], [, b]) => b.total - a.total)
    .map(([id, v]) => ({ clients_id: id, name: v.name, total: r(v.total), oldest_days: v.oldest_days }));

  return {
    total_unpaid_face_value: totalEur,
    total_invoices: unpaid.length,
    partially_paid_count: partiallyPaidCount,
    missing_term_days_count: missingTermDaysCount,
    aging_buckets: sortedBuckets,
    top_parties: topParties,
    unmatched,
    missing_eur_amount: missingEurAmount,
  };
}

/** Keep the existing unmatched face-value diagnostic outside verified buckets. */
export function agingWithCutoff(invoices: readonly AgingInvoiceInput[], today: string, cutoff?: Cutoff) {
  const result = computeAgingBuckets(cutoff?.open ?? invoices, today);
  if (cutoff) {
    const unmatched = invoices.filter(inv => inv.clients_id == null && (!inv.journal_date || inv.journal_date <= today));
    result.unmatched = computeAgingBuckets(unmatched, today).unmatched;
  }
  return result;
}

/**
 * Warnings for an aging computation, shared by compute_*_aging and the
 * run_accounting_report aging op. `unmatchedAdvice` follows the
 * "N invoice(s) have no clients_id (totaling X EUR)." sentence.
 */
export function agingComputationWarnings(c: AgingComputation, unmatchedAdvice: string, cutoff?: Cutoff): string[] {
  const warnings: string[] = [];
  if (cutoff) {
    warnings.push(cutoff.summary.control_account_gap
      ? "No invoice control account identified. Empty lists and zero face values do not prove a zero balance. Check the chart and opening entries."
      : "Aging amounts and total_unpaid_face_value show verified open EUR balances at cutoff, including invoices settled later.");
    if (cutoff.summary.unresolved_partners) warnings.push("Unresolved partners excluded from aging totals. Review cutoff.partners in the full aging report before confirming balances.");
    if (cutoff.unverified.count) warnings.push("cutoff.unverified lists face values for held invoices, including those now paid. These are not verified outstanding amounts.");
    if (cutoff.summary.subsequent_gap_partners) warnings.push("Later activity needs review. See cutoff.partners[].subsequent_gaps in the full report.");
    if (cutoff.summary.prepayment_gap_partners) warnings.push("Prepayments need partner or journal evidence. Invoice balances are separate. See cutoff.partners[].prepayment_gaps in the full report.");
    if (cutoff.summary.status_conflicts) warnings.push("Fully settled invoices still marked NOT_PAID need review. The ledger balance is retained. Confirmation drafts are withheld for those partners.");
  } else if (c.partially_paid_count > 0) {
    warnings.push(`${c.partially_paid_count} partially paid invoice(s) shown at full face value — actual outstanding balance is lower. The API does not expose remaining balance.`);
  }
  if (c.missing_term_days_count > 0) {
    warnings.push(`${c.missing_term_days_count} invoice(s) have no term_days set — treated as due on the issue date (term_days=0) for aging purposes.`);
  }
  if (c.unmatched.count > 0) {
    warnings.push(`${c.unmatched.count} invoice(s) have no clients_id (totaling ${roundMoney(c.unmatched.total)} EUR). ${unmatchedAdvice}`);
  }
  const missingEur = missingEurAmountWarning(c.missing_eur_amount);
  if (missingEur) warnings.push(missingEur);
  return warnings;
}

/** The cutoff does not reconstruct historical settlement state in the API. */
export function historicalAgingWarnings(asOfDate: string | undefined, actualToday: string): string[] {
  return asOfDate && asOfDate !== actualToday
    ? [`as_of_date=${asOfDate} excludes invoices issued after that date and affects day-counting, but payment_status still reflects the CURRENT state — invoices settled after ${asOfDate} may be under-counted as still outstanding since the API does not expose historical payment state.`]
    : [];
}

/** compute_receivables_aging ("client"/"debtor") and compute_payables_aging ("supplier"/"creditor") differ only in these names. */
interface StandaloneAgingSide {
  party: "client" | "supplier";
  role: "debtor" | "creditor";
}

async function standaloneAgingResponse(
  api: ApiContext,
  as_of_date: string | undefined,
  side: StandaloneAgingSide,
) {
  const invalid = invalidAsOfDate(as_of_date);
  if (invalid) return invalid;
  const actualToday = todayInTallinn();
  const today = as_of_date ?? actualToday;

  const sales = side.party === "client" ? await api.saleInvoices.listAll() : null;
  const purchases = sales ? null : await api.purchaseInvoices.listAll();
  const invoices = sales ?? purchases!;
  const readWarnings: string[] = [];
  const books = await loadCutoffBooks(api, sales, purchases, undefined, readWarnings);
  const cutoff = reconstructInvoices<(typeof invoices)[number]>(books, invoices, !!sales, today);
  const computed = agingWithCutoff(invoices, today, cutoff);
  const { unmatched } = computed;
  const topParties = computed.top_parties;

  const warnings = agingComputationWarnings(
    computed,
    `Reported under unmatched_${side.party}_invoices; investigate and link to a ${side.party} for accurate ${side.role} reports.`, cutoff,
  );
  warnings.push(...readWarnings);
  if (!cutoff) warnings.push(...historicalAgingWarnings(as_of_date, actualToday));
  return {
    content: [{
      type: "text" as const,
      text: toMcpJson({
        as_of_date: today,
        ...renderCutoff(cutoff, "compact"),
        total_unpaid_face_value: computed.total_unpaid_face_value,
        total_invoices: computed.total_invoices,
        partially_paid_count: computed.partially_paid_count,
        aging_buckets: sanitizeAgingBucketsForOutput(computed.aging_buckets),
        [`top_${side.role}s`]: sanitizeNamedTotalsForOutput(topParties),
        ...(topParties.length > STANDALONE_LIST_CAP && { [`top_${side.role}s_truncated`]: true, [`${side.role}_count`]: topParties.length }),
        ...(unmatched.count > 0 && {
          [`unmatched_${side.party}_invoices`]: { count: unmatched.count, total: roundMoney(unmatched.total), oldest_days: unmatched.oldest_days },
        }),
        ...(warnings.length > 0 && { warnings }),
      }),
    }],
  };
}

export function registerAgingTools(
  server: McpServer,
  api: ApiContext,
  exposure: ToolExposureConfig = getToolExposureConfig(),
): void {

  // Receivables aging is the sales/AR side — gated with the sale-invoice group.
  // Payables aging (below) is the purchase/AP side and is always registered.
  if (exposure.enableSales) registerTool(server, "compute_receivables_aging",
    "Compute receivables aging by client from unpaid sale invoices. Pass as_of_date for a specific cutoff.",
    {
      as_of_date: z.string().optional().describe("Aging date (YYYY-MM-DD, default today)"),
    },
    { ...readOnly, title: "Receivables Aging Report" },
    async ({ as_of_date }) => standaloneAgingResponse(api, as_of_date, { party: "client", role: "debtor" }),
  );

  registerTool(server, "compute_payables_aging",
    "Compute payables aging by supplier from unpaid purchase invoices. Pass as_of_date for a specific cutoff.",
    {
      as_of_date: z.string().optional().describe("Aging date (YYYY-MM-DD, default today)"),
    },
    { ...readOnly, title: "Payables Aging Report" },
    async ({ as_of_date }) => standaloneAgingResponse(api, as_of_date, { party: "supplier", role: "creditor" }),
  );
}
