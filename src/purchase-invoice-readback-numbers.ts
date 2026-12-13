import type { PurchaseInvoice } from "./types/api.js";

/** Money fields: compared as numbers within half a cent (a numeric string reads as its number). */
export const READBACK_MONEY_FIELDS: ReadonlySet<string> = new Set([
  "net_price", "vat_price", "gross_price", "base_net_price", "base_vat_price", "base_gross_price",
  "total_net_price", "unit_net_price", "base_total_net_price", "vat_amount", "project_no_vat_gross_price",
]);
/** Other numeric fields (rates, quantities, day counts, ids): compared as exact numbers, a numeric string read as its number. */
export const READBACK_NUMERIC_FIELDS: ReadonlySet<string> = new Set([
  "currency_rate", "vat_rate", "overdue_charge", "amount", "term_days",
  "clients_id", "subclients_id", "liability_accounts_id", "liability_accounts_dimensions_id", "cash_accounts_id", "cash_accounts_dimensions_id",
  "cl_purchase_articles_id", "purchase_accounts_id", "purchase_accounts_dimensions_id", "vat_accounts_id", "vat_accounts_dimensions_id",
  "cl_vat_articles_id", "cl_fringe_benefits_id", "reversed_vat_id", "products_id", "projects_project_id", "projects_location_id", "projects_person_id",
]);

export const asNumber = (value: unknown) => (typeof value === "string" && /^-?\d+(\.\d+)?$/.test(value.trim()) ? Number(value) : value);

// Normalise only declared numeric fields for arithmetic. Keep raw values in
// the cache and fingerprints so a read does not mutate the evidence.
export function numericPurchaseDraft(draft: PurchaseInvoice): PurchaseInvoice {
  const numeric = <T extends object>(row: T): T => Object.fromEntries(
    Object.entries(row).map(([key, value]) => [key,
      READBACK_MONEY_FIELDS.has(key) || READBACK_NUMERIC_FIELDS.has(key) ? asNumber(value) : value,
    ]),
  ) as T;
  return { ...numeric(draft), items: draft.items?.map(numeric) };
}
