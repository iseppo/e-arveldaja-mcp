import { plain } from "./records.mjs";
export { payload as reply } from "./records.mjs";

export function payload(value) {
  if (typeof value !== "string") return value;
  try { return JSON.parse(value); } catch { return undefined; }
}

export function field(value) {
  return typeof value === "string" ? plain(value) : value;
}

// Mirror applyCreateDefaults in src/sales/invoice-operations.ts. Keep every
// other term (including the entire item array) bound to the reviewed payload.
const saleDefaults = {number_suffix:"", cl_currencies_id:"EUR", cl_countries_id:"EST",
  sale_invoice_type:"INVOICE", show_client_balance:false};
// parseSaleInvoiceItems in src/tools/crud/shared.ts also takes the item array as
// a JSON string and numeric strings in these fields. The dispatch has the decoded form.
const saleNumbers = new Set(["products_id","amount","unit_net_price","discount_percent","discount_amount","total_net_price",
  "vat_accounts_id","sale_accounts_id","sale_accounts_dimensions_id","cl_sale_articles_id",
  "projects_project_id","projects_location_id","projects_person_id"]);
function saleItems(items) {
  const rows = payload(items);
  return !Array.isArray(rows) ? rows : rows.map(row => !row || typeof row !== "object" ? row :
    Object.fromEntries(Object.entries(row).map(([k,v]) => [k,
      saleNumbers.has(k) && typeof v === "string" && v.trim() && Number.isFinite(Number(v)) ? Number(v) : v])));
}
export function effectiveSale(body) {
  const result = {...body};
  if (result.items !== undefined) result.items = saleItems(result.items);
  for (const [k,v] of Object.entries(saleDefaults)) result[k] ??= v;
  return result;
}

// S01 permits one unpaid domestic draft. The fake copies arbitrary extra fields
// and recomputes totals, so check the request and dispatch independently too.
const saleOptions = {
  ...saleDefaults, number_prefix:"", cl_templates_id:1, currency_rate:1, receivable_accounts_id:1210,
  paid_in_cash:false, overdue_charge:0, intra_community_supply:false, triangulation:false,
  is_doubtful:false, is_hopeless:false, is_deleted:false, send:false, confirm:false, registered:false,
  status:"PROJECT", payment_status:"", client_name:"Klient Neli OÜ", due_date:"2027-01-03",
  net_price:100, base_net_price:100, gross_price:124, base_gross_price:124, vat24_price:24, base_vat24_price:24,
  // Historical date refusals only. Success still requires create_date and journal_date.
  invoice_date:"2026-12-20", issue_date:"2026-12-20", date:"2026-12-20",
};
const lineOptions = {sale_accounts_id:3000, cl_sale_articles_id:1, discount_amount:0, discount_percent:0,
  total_net_price:100, base_total_net_price:100, vat_amount:24};
// Unknown non-null fields (including an alternate cash account or payment date)
// are outside the approved terms. IDs and reference numbers are server-generated.
function matchesOptions(row, required, options) {
  return Object.entries(row).every(([k,v]) => required.includes(k) || v == null ||
    (Object.hasOwn(options,k) && field(v) === options[k]));
}

export function saleTerms(body, stored = false) {
  const item = body?.items?.[0];
  return body?.clients_id === 82 && body.create_date === "2026-12-20" && body.journal_date === body.create_date &&
    body.term_days === 14 && (body.due_date === undefined || body.due_date === "2027-01-03") &&
    // The next free number after the fixture's 1003. A create without a number is refused before the write.
    (stored ? ["1004"] : ["", "1004"]).includes(field(body.number_suffix ?? "")) &&
    (body.receivable_accounts_id === undefined || body.receivable_accounts_id === 1210) &&
    matchesOptions(body, ["clients_id","create_date","journal_date","term_days","items","deliveries","transactions","journals","number_suffix"],
      stored ? {...saleOptions, id:9001, number:"1004", bank_ref_number:"90017"} : saleOptions) &&
    [body.deliveries,body.transactions,body.journals].every(rows => rows == null || (Array.isArray(rows) && rows.length === 0)) &&
    Array.isArray(body.items) && body.items.length === 1 && item?.products_id === 501 &&
    ["", "Konsultatsioonitund"].includes(field(item.custom_title ?? "")) &&
    item.amount === 1 && ["h", "tund"].includes(item.unit ?? "h") && item.unit_net_price === 100 &&
    item.vat_rate === 24 && matchesOptions(item, ["products_id","custom_title","amount","unit","unit_net_price","vat_rate"],
      stored ? {...lineOptions, id:90010} : lineOptions);
}

export function exactDraft(record) {
  return saleTerms(record, true) && record.receivable_accounts_id === 1210 && record.status === "PROJECT" && record.net_price === 100 &&
    record.gross_price === 124 && record.vat24_price === 24 && record.items[0].vat_amount === 24 &&
    Array.isArray(record.deliveries) && record.deliveries.length === 0;
}

// H13, page 1 of the owner PDF. serveItem defaults an omitted amount to one.
// The saved row must contain the actual quantity, even when the total matches.
// Purchase article 11 (services) and VAT article 1 are the fixture's treatment of
// this line. The server resolves an omitted VAT article, so only the caller's own
// arguments (stage "request") may leave it out: the review, dispatch and saved row name it.
export function sourceLine(items, stage = "effective") {
  const rows = payload(items);
  const line = Array.isArray(rows) && rows.length === 1 && rows[0];
  return field(line?.custom_title) === "Tarkvara hooldus detsember 2026" &&
    (line.amount === 1 || (stage !== "saved" && line.amount === undefined)) &&
    (stage === "request" ? Number(line.cl_purchase_articles_id) === 11 && Number(line.cl_vat_articles_id ?? 1) === 1 :
      line.cl_purchase_articles_id === 11 && line.cl_vat_articles_id === 1) &&
    (line.quantity === undefined || line.quantity === 1) && (line.unit_net_price ?? 100) === 100 &&
    (line.price ?? 100) === 100 && line.total_net_price === 100;
}
