import type { InvoiceSeries } from "../types/api.js";

/** An invoice series in the live shape (2026-12-22): by default the one active default series, "2026_". */
export function invoiceSeries(overrides: Partial<InvoiceSeries> = {}): InvoiceSeries {
  return { id: 7, is_active: true, is_default: true, number_prefix: "2026_", number_start_value: 2, term_days: 14, ...overrides };
}
