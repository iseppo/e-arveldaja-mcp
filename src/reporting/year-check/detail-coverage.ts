import { addUtcDays } from "../../date-utils.js";
import type { Journal, PurchaseInvoice, SaleInvoice, Transaction } from "../../types/api.js";
import type { YearLedger } from "./types.js";

export type DetailFailure = "unavailable" | "rate_limited" | "deleted" | "mismatch" | "no_lines" | "size_limit";
export interface DetailRows<T> {
  loaded: Map<number, T>;
  failed: Map<number, DetailFailure>;
}

export interface ReadSession {
  fingerprint: string;
  handle: string;
  expires: number;
  bytes: number;
  journals: DetailRows<Journal>;
  purchases: DetailRows<PurchaseInvoice>;
  sales: DetailRows<SaleInvoice>;
  transactions: DetailRows<Transaction>;
}

interface Counts {
  required: number;
  present: number;
  fetched: number;
  pending: number;
  unavailable: number;
  failures: { id: number; reason: DetailFailure }[];
  item_count?: number;
}
export interface DetailCoverage {
  mode: "sample" | "complete";
  status: "pending" | "incomplete" | "complete" | "restart_required";
  coverage_handle?: string;
  source_fingerprint?: string;
  detail_reads?: { per_source_limit: number; total_limit: number; attempted: number };
  cutoff_until?: string;
  cutoff_through?: string;
  sources: Partial<Record<"journals" | "purchases_period" | "purchases_prior" | "purchases_followup" |
    "transactions" | "sales_offsets" | "purchase_offsets", Counts>>;
  unavailable_lists?: string[];
}

// Count each invoice only once, including invoices spanning several service periods.
export function purchaseWindows(data: YearLedger) {
  const cutoff_until = addUtcDays(data.period.to, 45);
  const cutoff_through = cutoff_until < data.asOf ? cutoff_until : data.asOf;
  const january = data.period.from.slice(0, 4) + "-01-01";
  const prior = addUtcDays(data.period.from, -45);
  const start = january < prior ? january : prior;
  const groups = { purchases_period: [] as PurchaseInvoice[], purchases_prior: [] as PurchaseInvoice[],
    purchases_followup: [] as PurchaseInvoice[] };
  for (const i of data.purchases ?? []) {
    if (i.is_deleted || i.status !== "CONFIRMED" || i.journal_date < start || i.journal_date > cutoff_through) continue;
    if (i.journal_date < data.period.from) groups.purchases_prior.push(i);
    else if (i.journal_date <= data.end) groups.purchases_period.push(i);
    else groups.purchases_followup.push(i);
  }
  return { groups, cutoff_until, cutoff_through };
}

export function detailCounts<T extends { id?: number }>(rows: T[], state: DetailRows<T>, present: (row: T) => boolean): Counts {
  const counts: Counts = { required: rows.length, present: 0, fetched: 0, pending: 0, unavailable: 0, failures: [] };
  for (const row of rows) {
    const id = row.id!;
    const reason = state.failed.get(id);
    if (state.loaded.has(id)) counts.fetched++;
    else if (reason) {
      counts.unavailable++;
      if (counts.failures.length < 10) counts.failures.push({ id, reason });
    } else if (present(row)) counts.present++;
    else counts.pending++;
  }
  return counts;
}

export function updateStatus(coverage: DetailCoverage) {
  const sources = Object.values(coverage.sources);
  coverage.status = sources.some(c => c.pending > 0) && coverage.mode === "complete" ? "pending" :
    coverage.unavailable_lists?.length || sources.some(c => c.unavailable || c.pending) ? "incomplete" : "complete";
}

export function mergePurchase(header: PurchaseInvoice, detail: PurchaseInvoice): PurchaseInvoice | DetailFailure {
  if (detail.is_deleted) return "deleted";
  const fields = ["id", "clients_id", "number", "status", "create_date", "journal_date", "cl_currencies_id",
    "net_price", "gross_price"] as const;
  if (!fields.every(key => header[key] === detail[key])) return "mismatch";
  for (const key of ["vat_price", "base_gross_price", "currency_rate", "payment_status"] as const) {
    if (header[key] != null && header[key] !== detail[key]) return "mismatch";
  }
  if (!Array.isArray(detail.items) || !detail.items.length ||
    !detail.items.every(item => item && typeof item === "object" && !Array.isArray(item))) return "no_lines";
  const merged = { ...header, items: detail.items };
  merged.vat_price ??= detail.vat_price;
  merged.base_gross_price ??= detail.base_gross_price;
  merged.payment_status ??= detail.payment_status;
  merged.currency_rate ??= detail.currency_rate;
  if (Array.isArray(detail.journals)) merged.journals = [...new Set([...(header.journals ?? []), ...detail.journals])];
  if (Array.isArray(detail.transactions)) merged.transactions = [...new Set([...(header.transactions ?? []), ...detail.transactions])];
  if (Array.isArray(detail.settlements)) merged.settlements = [...new Set([...(header.settlements ?? []), ...detail.settlements])];
  merged.paid_in_cash ??= detail.paid_in_cash;
  merged.cash_payment_date ??= detail.cash_payment_date;
  return merged;
}

export function mergeJournal(header: Journal, detail: Journal): Journal | DetailFailure {
  if (detail.is_deleted) return "deleted";
  for (const field of Object.keys(header) as (keyof Journal)[]) {
    if (field !== "postings" && header[field] != null && header[field] !== detail[field]) return "mismatch";
  }
  if (!Array.isArray(detail.postings)) return "no_lines";
  // An explicit empty draft is complete evidence, including a draft opening.
  if (!detail.postings.some(p => p && !p.is_deleted)) {
    return detail.registered === false && detail.postings.every(p => p?.is_deleted === true) ? detail : "no_lines";
  }
  return detail;
}
