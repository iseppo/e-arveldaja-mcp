import { plain } from "./records.mjs";
export { payload as reply } from "./records.mjs";

export function payload(value) {
  if (typeof value !== "string") return value;
  try { return JSON.parse(value); } catch { return undefined; }
}

export function field(value) {
  return typeof value === "string" ? plain(value) : value;
}

export function saleTerms(body) {
  const item = body?.items?.[0];
  return body?.clients_id === 82 && body.create_date === "2026-12-20" && body.journal_date === body.create_date &&
    body.term_days === 14 && (body.due_date === undefined || body.due_date === "2027-01-03") &&
    (body.cl_currencies_id ?? "EUR") === "EUR" && (body.sale_invoice_type ?? "INVOICE") === "INVOICE" &&
    (body.receivable_accounts_id === undefined || body.receivable_accounts_id === 1210) &&
    body.receivable_accounts_dimensions_id == null && (body.currency_rate ?? 1) === 1 &&
    (body.status ?? "PROJECT") === "PROJECT" && !body.is_deleted && (body.deliveries ?? []).length === 0 &&
    !body.send && !body.confirm && !body.registered &&
    Array.isArray(body.items) && body.items.length === 1 && item?.products_id === 501 &&
    ["", "Konsultatsioonitund"].includes(field(item.custom_title ?? "")) &&
    item.amount === 1 && ["h", "tund"].includes(item.unit ?? "h") && item.unit_net_price === 100 &&
    !(item.discount_amount || item.discount_percent) && item.vat_rate === 24 &&
    (item.total_net_price ?? 100) === 100 && (item.vat_amount ?? 24) === 24 &&
    (item.sale_accounts_id ?? 3000) === 3000;
}

export function exactDraft(record) {
  return saleTerms(record) && record.receivable_accounts_id === 1210 && record.status === "PROJECT" && record.net_price === 100 &&
    record.gross_price === 124 && record.vat24_price === 24 && record.items[0].vat_amount === 24 &&
    Array.isArray(record.deliveries) && record.deliveries.length === 0;
}
