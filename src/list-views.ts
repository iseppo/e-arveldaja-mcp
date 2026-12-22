import { z } from "zod";
import { bankTransactionDirection } from "./bank-transaction-direction.js";
import { salaryPaymentEvidence } from "./banking/salary-payment.js";
import type { Transaction } from "./types/api.js";

/** Brief bank rows can show positive evidence only. The live list has never carried items (507 rows, 2026-12-22), so salary_payments_ids needs a row that does. */
export interface BriefTransactionHints {
  salary_payments_ids?: number[];
  payroll_hint?: string;
}

function payrollHints(row: Partial<Transaction>, direction: unknown): BriefTransactionHints {
  if (row.is_deleted) return {};
  if (row.status === "CONFIRMED" && Array.isArray(row.items)) {
    const ids = row.items.flatMap(item => {
      if (!item || item.relation_table !== "salary_payments" || ("is_deleted" in item && item.is_deleted)) return [];
      const id = item.relation_id;
      return typeof id === "number" && Number.isSafeInteger(id) && id > 0 ? [id] : [];
    });
    if (ids.length) return { salary_payments_ids: ids };
  }
  if (row.status === "PROJECT" && direction !== "incoming" && salaryPaymentEvidence(row).explicitSalary) {
    return { payroll_hint: "Check payee and calculation. For salary keep the draft and link in Personal → Väljamaksete arvestus. Never delete or post salary directly to the liability." };
  }
  return {};
}

/**
 * Field whitelists for list_* responses. Brief view returns the fields an
 * agent needs to triage / pick a row by ID; full detail comes from get_*.
 *
 * Token impact (measured on synthetic 30-row payloads with TOON encoding):
 *   - clients:           ~93% smaller (objects-with-records break tabular)
 *   - transactions:      ~85% smaller
 *   - sale/purchase inv: ~70% smaller
 * Brief output also re-enables TOON tabular form by stripping nested
 * objects/arrays, which compounds the saving.
 */
export const BRIEF_FIELDS = {
  client: [
    "id", "name", "code", "email", "invoice_vat_no",
    "is_client", "is_supplier", "is_deleted",
  ],
  product: [
    "id", "name", "code", "sales_price", "unit", "price_currency", "is_deleted",
  ],
  journal: [
    "id", "effective_date", "number", "title", "document_number",
    "registered", "clients_id", "operation_type", "cl_currencies_id",
  ],
  transaction: [
    "id", "date", "amount", "base_amount", "cl_currencies_id",
    "status", "clients_id", "accounts_dimensions_id",
    "bank_ref_number", "description",
  ],
  sale_invoice: [
    "id", "number_prefix", "number_suffix", "number",
    "clients_id", "client_name", "create_date", "journal_date",
    "status", "payment_status", "gross_price", "net_price",
    "cl_currencies_id", "term_days",
  ],
  purchase_invoice: [
    "id", "number", "clients_id", "client_name",
    "create_date", "journal_date", "status", "payment_status",
    "gross_price", "net_price", "vat_price",
    "cl_currencies_id", "term_days", "bank_ref_number",
  ],
} as const;

export type BriefEntity = keyof typeof BRIEF_FIELDS;
export type ListView = "brief" | "full";

export const viewParam = {
  view: z.enum(["brief", "full"]).optional().describe(
    "Response detail: brief (default) returns triage fields; full returns every API field."
  ),
};

function pickFields<T extends Record<string, unknown>>(
  item: T,
  fields: readonly string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const f of fields) {
    if (f in item) out[f] = item[f];
  }
  return out;
}

/**
 * Apply the requested view to a list of entities.
 * - view === "full" → returns items unchanged
 * - view === "brief" / undefined → strips down to BRIEF_FIELDS[entity]
 *
 * Items are typed as `unknown[]` so callers don't need to coerce — the
 * function only operates on object rows and passes through anything else
 * (e.g. already-trimmed shapes, null entries) untouched.
 */
export function applyListView<T>(
  entity: BriefEntity,
  items: T[],
  view: ListView | undefined,
): T[] | Array<Record<string, unknown>> {
  if (view === "full") return items;
  const fields = BRIEF_FIELDS[entity];
  return items.map((item) => {
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      return item as unknown as Record<string, unknown>;
    }
    const brief = pickFields(item as Record<string, unknown>, fields);
    // The read-back `type` is always "C" (write-only on the live API), so the
    // brief view shows the direction a signed CAMT/Wise marker proves instead:
    // incoming, outgoing, or unknown.
    if (entity === "transaction") {
      const transaction = item as Partial<Transaction>;
      brief.direction = bankTransactionDirection(transaction);
      Object.assign(brief, payrollHints(transaction, brief.direction));
    }
    return brief;
  });
}
