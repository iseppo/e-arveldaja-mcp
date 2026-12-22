import { desandboxAllStrings } from "../external-text-renderer.js";
import { parseStrictDate } from "../strict-date.js";
import type { SaleInvoice } from "../types/api.js";

// Top-level field check for manage_sale_invoice create/update payloads.
//
// The guided payload is a free JSON object, so a guessed key such as
// `invoice_date` or `due_date` used to be bound into the plan verbatim and the
// prepare reported ready_for_approval; e-arveldaja then refused the create with
// 409 at execute because create_date/journal_date were absent. This check runs
// at prepare, only on a request that can issue a fresh plan: a pending-create
// recovery (release/adoption, or a repeat of the original payload that hits the
// hold) runs first, so a legacy undated create can still be reconciled.

/** Every SaleInvoice field. The Record type makes the compiler flag a field
 * added to SaleInvoice but missing here. Server-managed fields stay "known":
 * create passes them through as before and update refuses them separately. */
const SALE_INVOICE_FIELDS: Record<keyof SaleInvoice, true> = {
  id: true, credit_sale_invoices_id: true, credit_invoice_payment_type: true, sale_invoice_type: true,
  cl_templates_id: true, clients_id: true, client_name: true, cl_countries_id: true, number_prefix: true,
  number_suffix: true, number: true, create_date: true, journal_date: true, status: true, payment_status: true,
  net_price: true, vat5_price: true, vat9_price: true, vat20_price: true, gross_price: true, bank_ref_number: true,
  term_days: true, overdue_charge: true, notes: true, base_document_files_id: true, files_id: true,
  is_doubtful: true, is_hopeless: true, use_per_item_rounding: true, paid_in_cash: true, cash_accounts_id: true,
  cash_accounts_dimensions_id: true, invoice_info: true, payment_description: true, cl_currencies_id: true,
  currency_rate: true, base_gross_price: true, base_net_price: true, base_vat5_price: true, base_vat9_price: true,
  base_vat20_price: true, cash_payment_date: true, trade_secret: true, receivable_accounts_id: true,
  receivable_accounts_dimensions_id: true, intra_community_supply: true, client_vat_no: true, triangulation: true,
  assembled_in_member_state: true, show_client_balance: true, subclients_id: true, is_xls_imported: true,
  recipient_clients_id: true, recipient_subclients_id: true, contract_number: true, invoice_content_code: true,
  invoice_content_text: true, period_start_date: true, period_end_date: true, additional_info_content: true,
  bank_payment_orders_id: true, bank_accounts_id: true, is_deleted: true, items: true, deliveries: true,
  credit_invoices: true, journals: true, settlements: true, transactions: true,
};

/** Non-invoice keys the guided façade already tolerated (dropped from the plan
 * fingerprint and from the create/update write). */
const TOLERATED_KEYS = new Set(["view", "release_indeterminate", "releaseIndeterminate"]);

/** The payload without those keys: what an update validates, binds and sends. */
export function withoutToleratedKeys(payload: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(payload).filter(([key]) => !TOLERATED_KEYS.has(key)));
}

/** Live API fields (openapi 2026-12-19) that the SaleInvoice type does not
 * carry yet. Known, so a create or update with them is not refused. */
const API_ONLY_FIELDS = new Set([
  "triangulation_seller_invoice_vat_no", "vat13_price", "base_vat13_price",
  "vat20_exception_price", "base_vat20_exception_price",
]);

/** Required create fields this check enforces. applyCreateDefaults fills
 * sale_invoice_type, cl_currencies_id, cl_countries_id, number_suffix and
 * show_client_balance; the operation checks clients_id/client. The API also
 * requires a non-empty number_suffix (the create proposes one) and
 * cl_templates_id, which guided create neither defaults nor checks:
 * the caller supplies it (live behaviour without one is unverified). */
export const SALE_INVOICE_REQUIRED_CREATE_FIELDS = {
  create_date: "invoice date, YYYY-MM-DD",
  journal_date: "turnover date, YYYY-MM-DD (usually the same as create_date)",
  term_days: "payment term in days, integer 0-9999 (there is no due_date field; due date = create_date + term_days)",
} as const;

type RequiredCreateField = keyof typeof SALE_INVOICE_REQUIRED_CREATE_FIELDS;

/** Common guessed keys and the field the API actually uses. */
const FIELD_ALIASES: Readonly<Record<string, string>> = {
  invoice_date: "create_date", date: "create_date", issue_date: "create_date", document_date: "create_date",
  created_date: "create_date", creation_date: "create_date", invoice_create_date: "create_date",
  turnover_date: "journal_date", accounting_date: "journal_date", booking_date: "journal_date",
  entry_date: "journal_date", supply_date: "journal_date", delivery_date: "journal_date",
  due_date: "term_days", payment_due_date: "term_days", due: "term_days", due_days: "term_days",
  payment_term: "term_days", payment_terms: "term_days", payment_term_days: "term_days", term: "term_days", terms: "term_days",
  currency: "cl_currencies_id", currency_code: "cl_currencies_id", country: "cl_countries_id",
  client_id: "clients_id", customer_id: "clients_id", buyer_id: "clients_id", customers_id: "clients_id",
  customer: "client", buyer: "client",
  lines: "items", rows: "items", line_items: "items", invoice_items: "items", invoice_rows: "items",
  template_id: "cl_templates_id", cl_template_id: "cl_templates_id",
  note: "notes", comment: "notes",
};

export interface SaleInvoicePayloadProblems {
  readonly missing_fields: readonly RequiredCreateField[];
  readonly unknown_fields: readonly { readonly field: string; readonly use?: string }[];
  readonly invalid_fields: readonly { readonly field: string; readonly expected: string }[];
}

function isBlank(value: unknown): boolean {
  return value === undefined || value === null || (typeof value === "string" && value.trim() === "");
}

/** A JSON integer 0-9999. A numeric string is refused, not coerced, so the
 * validated value is the one sent (the API field is an integer). The API
 * publishes only the maximum; the zero minimum is ours: a due date before the
 * invoice date is a typing error. */
function isTermDays(value: unknown): boolean {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 9999;
}

/** Days from `from` to `to` when both are strict dates and to >= from. */
function daysBetween(from: unknown, to: unknown): number | undefined {
  if (typeof from !== "string" || typeof to !== "string") return undefined;
  const a = parseStrictDate(from);
  const b = parseStrictDate(to);
  if (!a || !b) return undefined;
  const days = (Date.UTC(b.year, b.month - 1, b.day) - Date.UTC(a.year, a.month - 1, a.day)) / 86_400_000;
  return days >= 0 && days <= 9999 ? days : undefined;
}

/**
 * Problems in a create/update payload that must stop the prepare before a plan
 * is issued: unknown top-level keys (never bound silently), and for create the
 * required dates and term. On update an omitted field is fine but an explicit
 * null or blank one is invalid. Returns undefined when the payload is acceptable.
 */
export function saleInvoicePayloadProblems(
  action: "create" | "update",
  payload: Record<string, unknown>,
): SaleInvoicePayloadProblems | undefined {
  const p = desandboxAllStrings(payload) as Record<string, unknown>;
  const unknown_fields: { field: string; use?: string }[] = [];
  for (const field of Object.keys(p)) {
    if (Object.hasOwn(SALE_INVOICE_FIELDS, field) || TOLERATED_KEYS.has(field) || API_ONLY_FIELDS.has(field)) continue;
    if (field === "client" && action === "create") continue;
    const alias = FIELD_ALIASES[field.toLowerCase()];
    const use = alias === "client" && action !== "create" ? "clients_id" : alias;
    if (use === "term_days") {
      const days = daysBetween(p.create_date ?? p.invoice_date ?? p.date, p[field]);
      unknown_fields.push({ field, use: days !== undefined ? `term_days (${days} days from the invoice date)` : "term_days" });
    } else {
      unknown_fields.push({ field, ...(use !== undefined ? { use } : {}) });
    }
  }

  const missing_fields: RequiredCreateField[] = [];
  const invalid_fields: { field: string; expected: string }[] = [];
  for (const field of ["create_date", "journal_date"] as const) {
    const value = p[field];
    if (isBlank(value)) {
      if (action === "create") missing_fields.push(field);
      else if (value !== undefined) invalid_fields.push({ field, expected: SALE_INVOICE_REQUIRED_CREATE_FIELDS[field] });
    } else if (typeof value !== "string" || !parseStrictDate(value)) {
      invalid_fields.push({ field, expected: SALE_INVOICE_REQUIRED_CREATE_FIELDS[field] });
    }
  }
  if (isBlank(p.term_days)) {
    if (action === "create") missing_fields.push("term_days");
    else if (p.term_days !== undefined) invalid_fields.push({ field: "term_days", expected: SALE_INVOICE_REQUIRED_CREATE_FIELDS.term_days });
  } else if (!isTermDays(p.term_days)) {
    invalid_fields.push({ field: "term_days", expected: SALE_INVOICE_REQUIRED_CREATE_FIELDS.term_days });
  }

  if (!unknown_fields.length && !missing_fields.length && !invalid_fields.length) return undefined;
  return { missing_fields, unknown_fields, invalid_fields };
}

/** One-line operator message naming every problem and the correct keys. */
export function describeSaleInvoicePayloadProblems(problems: SaleInvoicePayloadProblems): string {
  const parts: string[] = [];
  if (problems.unknown_fields.length) {
    parts.push(`Unknown payload field(s), not sent: ${problems.unknown_fields
      .map(f => f.use ? `${f.field} (use ${f.use})` : f.field).join(", ")}.`);
  }
  if (problems.missing_fields.length) {
    parts.push(`Missing required field(s): ${problems.missing_fields
      .map(f => `${f} (${SALE_INVOICE_REQUIRED_CREATE_FIELDS[f]})`).join(", ")}.`);
  }
  if (problems.invalid_fields.length) {
    parts.push(`Invalid field(s): ${problems.invalid_fields.map(f => `${f.field} (${f.expected})`).join(", ")}.`);
  }
  return `${parts.join(" ")} No plan was issued; prepare again with the corrected payload.`;
}
