import { predictPurchaseItemAmounts, type PurchaseInvoiceTotalsResolution } from "../api/purchase-invoices.api.js";
import type { PurchaseInvoiceItem } from "../types/api.js";

/** Mirror the last-row adjustment without changing the caller's approved model. */
export function expectedPurchaseItems(normalized: readonly PurchaseInvoiceItem[], preview: PurchaseInvoiceTotalsResolution) {
  const items = [...normalized];
  if (preview.ok && preview.lastItemGross !== undefined && items.length > 0) {
    items[items.length - 1] = { ...items[items.length - 1]!, project_no_vat_gross_price: preview.lastItemGross };
  }
  return { items, amounts: predictPurchaseItemAmounts(items) };
}
