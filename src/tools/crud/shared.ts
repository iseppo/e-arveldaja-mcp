import { z } from "zod";
import { decimalFraction, roundedFraction } from "../../money.js";
import { isRecord } from "../../record-utils.js";
import { isStrictDate } from "../../strict-date.js";
import { exactCents, fromCents, toCents } from "../../money-cents.js";
import type { ClientsApi } from "../../api/clients.api.js";
import type { ProductsApi } from "../../api/products.api.js";
import type { JournalsApi } from "../../api/journals.api.js";
import type { TransactionsApi } from "../../api/transactions.api.js";
import type { SaleInvoicesApi } from "../../api/sale-invoices.api.js";
import type { PurchaseInvoicesApi } from "../../api/purchase-invoices.api.js";
import type { ReferenceDataApi } from "../../api/readonly.api.js";
import type {
  Journal,
  Posting,
  PurchaseInvoice,
  PurchaseInvoiceItem,
  SaleInvoice,
  SaleInvoiceItem,
  TransactionDistribution,
} from "../../types/api.js";

export interface ApiContext {
  clients: ClientsApi;
  products: ProductsApi;
  journals: JournalsApi;
  transactions: TransactionsApi;
  saleInvoices: SaleInvoicesApi;
  purchaseInvoices: PurchaseInvoicesApi;
  readonly: ReferenceDataApi;
}

/** Why a batch ended before trying every ID: the server's 429 cooldown would refuse each of them the same way. */
export interface RateLimitBatchStop {
  reason: "rate_limited";
  /** ISO-8601 end of the cooldown. */
  retry_not_before: string;
  not_attempted_ids: number[];
  next_action: string;
}

export function rateLimitBatchStop(error: { retry_not_before: string }, notAttemptedIds: number[]): RateLimitBatchStop {
  return {
    reason: "rate_limited",
    retry_not_before: error.retry_not_before,
    not_attempted_ids: notAttemptedIds,
    next_action: "The e-arveldaja API is not accepting requests because too many were sent. After retry_not_before, run the batch " +
      "again with the last ID in results and not_attempted_ids.",
  };
}

export const MAX_JSON_INPUT_SIZE = 1024 * 1024; // 1 MB

export function safeJsonParse(input: string, label: string): unknown {
  if (Buffer.byteLength(input, "utf-8") > MAX_JSON_INPUT_SIZE) {
    throw new Error(`JSON input for "${label}" exceeds maximum size of ${MAX_JSON_INPUT_SIZE} bytes`);
  }
  try {
    return JSON.parse(input);
  } catch {
    throw new Error(`Invalid JSON in "${label}"`);
  }
}

export function parseJsonObject(input: unknown, label: string): Record<string, unknown> {
  const parsed = typeof input === "string" ? safeJsonParse(input, label) : input;
  if (!isRecord(parsed)) {
    throw new Error(`"${label}" must be a JSON object`);
  }
  return parsed;
}

export function parseJsonObjectArray(input: unknown, label: string): Record<string, unknown>[] {
  const parsed = typeof input === "string" ? safeJsonParse(input, label) : input;
  if (!Array.isArray(parsed)) {
    throw new Error(`"${label}" must be a JSON array`);
  }

  parsed.forEach((item, index) => {
    if (!isRecord(item)) {
      throw new Error(`"${label}" item ${index + 1} must be a JSON object`);
    }
  });

  return parsed;
}

export function requireFields(items: Record<string, unknown>[], label: string, fields: string[]): void {
  items.forEach((item, index) => {
    for (const field of fields) {
      if (!(field in item) || item[field] === null || item[field] === undefined || item[field] === "") {
        throw new Error(`"${label}" item ${index + 1} is missing required field "${field}"`);
      }
    }
  });
}

/**
 * Coerce string-typed numbers to actual numbers (LLMs often quote numbers in JSON).
 * Rejects empty/whitespace strings: `Number("") === 0` would silently turn a
 * pasted empty CSV cell into a 0-EUR line, which is a bug factory. Callers who
 * want "absent" must omit the field or pass null.
 */
export function coerceNumericFields(items: Record<string, unknown>[], fields: string[]): void {
  items.forEach((item, index) => {
    for (const field of fields) {
      if (field in item && typeof item[field] === "string") {
        const raw = item[field] as string;
        if (raw.trim() === "") {
          throw new Error(
            `Numeric field "${field}" at item ${index + 1} cannot be an empty string. Omit the field or pass null to leave it unset.`
          );
        }
        const parsed = Number(raw);
        if (Number.isFinite(parsed)) {
          item[field] = parsed;
        }
      }
    }
  });
}

export function requireNumericFields(items: Record<string, unknown>[], label: string, fields: string[]): void {
  coerceNumericFields(items, fields);
  items.forEach((item, index) => {
    for (const field of fields) {
      if (field in item && item[field] !== null && item[field] !== undefined) {
        if (typeof item[field] !== "number" || !Number.isFinite(item[field] as number)) {
          throw new Error(`"${label}" item ${index + 1} field "${field}" must be a finite number, got ${typeof item[field]}`);
        }
      }
    }
  });
}

/** ISO 4217 currencies whose minor unit has three decimals. */
const THREE_DECIMAL_CURRENCIES: ReadonlySet<string> = new Set(["BHD", "IQD", "JOD", "KWD", "LYD", "OMR", "TND"]);

export function parsePostings(input: unknown, journalCurrency?: string | null): Posting[] {
  const postings = parseJsonObjectArray(input, "postings");
  requireFields(postings, "postings", ["accounts_id", "type", "amount"]);
  requireNumericFields(postings, "postings", [
    "accounts_id", "amount", "accounts_dimensions_id",
    "projects_project_id", "projects_location_id", "projects_person_id",
    "base_amount",
  ]);

  postings.forEach((posting, index) => {
    if (posting.type !== "D" && posting.type !== "C") {
      throw new Error(`"postings" item ${index + 1} has invalid type "${String(posting.type)}" (expected "D" or "C")`);
    }
    // EUR ledger amounts are whole cents; a sub-cent amount is refused, never
    // silently rounded, so the caller decides which cent the line gets. An
    // amount in a currency with a three-decimal minor unit (KWD, BHD, ...) may
    // carry the third decimal; its EUR side (base_amount) is still whole cents.
    const currency = typeof posting.cl_currencies_id === "string" && posting.cl_currencies_id.trim()
      ? posting.cl_currencies_id : journalCurrency ?? "EUR";
    const threeDecimals = THREE_DECIMAL_CURRENCIES.has(currency.trim().toUpperCase());
    for (const field of ["amount", "base_amount"] as const) {
      const value = posting[field];
      if (typeof value !== "number") continue;
      const decimals = field === "amount" && threeDecimals ? 3 : 2;
      const scale = 10 ** decimals;
      const scaled = Math.round(value * scale);
      if (!Number.isSafeInteger(scaled)) {
        throw new Error(`"postings" item ${index + 1} field "${field}" is out of range (${value}).`);
      }
      if (Math.abs(value * scale - scaled) > 1e-4) {
        throw new Error(decimals === 2
          ? `"postings" item ${index + 1} field "${field}" has more than 2 decimals (${value}). ${field === "base_amount" ? "EUR amounts (base_amount)" : currency.trim().toUpperCase() === "EUR" ? "EUR postings" : `${currency.trim().toUpperCase()} postings`} are booked in whole cents: round it and keep debits equal to credits.`
          : `"postings" item ${index + 1} field "amount" has more than 3 decimals (${value}) for currency ${currency.trim().toUpperCase()}.`);
      }
      // Stored canonical: float noise such as 0.30000000000000004 is sent as 0.3.
      posting[field] = decimals === 2 ? fromCents(exactCents(value)) : scaled / scale;
    }
  });

  return postings as unknown as Posting[];
}

/**
 * Debit total must equal credit total in EUR ledger amounts (`base_amount ??
 * amount`, as the balance computations use), so a mixed-currency journal
 * balances on its EUR side. Compared exactly in thousandths: an amount
 * without base_amount keeps its third decimal (a three-decimal currency),
 * never rounded to cents. Returns an error string, or undefined when balanced.
 */
export function validatePostingsBalanced(postings: Posting[]): string | undefined {
  let debitMills = 0;
  let creditMills = 0;
  for (const posting of postings) {
    const mills = posting.base_amount !== undefined && posting.base_amount !== null
      ? toCents(posting.base_amount) * 10
      : Math.round(posting.amount * 1000);
    if (posting.type === "D") debitMills += mills;
    else creditMills += mills;
  }
  if (debitMills === creditMills) return undefined;
  const digits = debitMills % 10 === 0 && creditMills % 10 === 0 ? 2 : 3;
  return `Postings are unbalanced: debit ${(debitMills / 1000).toFixed(digits)} != credit ${(creditMills / 1000).toFixed(digits)}.`;
}

export function parseTransactionDistributions(input: unknown): TransactionDistribution[] {
  const distributions = parseJsonObjectArray(input, "distributions");
  requireFields(distributions, "distributions", ["related_table", "amount"]);
  requireNumericFields(distributions, "distributions", ["amount", "related_id", "related_sub_id"]);

  const allowedRelatedTables = new Set(["accounts", "purchase_invoices", "sale_invoices"]);
  distributions.forEach((distribution, index) => {
    const relatedTable = distribution.related_table;
    if (typeof relatedTable !== "string" || !allowedRelatedTables.has(relatedTable)) {
      throw new Error(
        `"distributions" item ${index + 1} field "related_table" must be one of: accounts, purchase_invoices, sale_invoices`
      );
    }

    if (
      (relatedTable === "accounts" || relatedTable === "purchase_invoices" || relatedTable === "sale_invoices") &&
      (!Number.isInteger(distribution.related_id) || (distribution.related_id as number) <= 0)
    ) {
      throw new Error(
        `"distributions" item ${index + 1} field "related_id" must be a positive number when related_table="${relatedTable}"`
      );
    }
  });

  return distributions as unknown as TransactionDistribution[];
}

function decimalFractionNumber(numerator: bigint, denominator: bigint): number {
  // These denominators are powers of ten, so an exact finite decimal exists.
  const scale = denominator.toString().length - 1;
  const digits = (numerator < 0n ? -numerator : numerator).toString().padStart(scale + 1, "0");
  const decimal = scale ? `${digits.slice(0, -scale)}.${digits.slice(-scale)}` : digits;
  const value = Number(`${numerator < 0n ? "-" : ""}${decimal}`);
  if (!Number.isFinite(value)) throw new Error("Derived discount_amount is not finite");
  return value || 0;
}

function lineDiscount(amount: number, unitPrice: number, percent: number) {
  const [quantity, quantityScale] = decimalFraction(amount);
  const [price, priceScale] = decimalFraction(unitPrice);
  const [discount, discountScale] = decimalFraction(percent);
  const denominator = quantityScale * priceScale * discountScale * 100n;
  const discountNumerator = quantity * price * discount;
  const result = {
    amount: decimalFractionNumber(discountNumerator, denominator),
    roundedAmount: roundedFraction(discountNumerator, denominator),
    total: roundedFraction(quantity * price * 100n * discountScale - discountNumerator, denominator),
  };
  if (totalWithAbsoluteDiscount(amount, unitPrice, result.amount) !== result.total) {
    throw new Error("Derived discount_amount cannot retain the intended cents at JSON number precision; provide an explicit reviewed discount_amount");
  }
  return result;
}

export function totalWithAbsoluteDiscount(amount: number, unitPrice: number, absoluteDiscount: number): number {
  const [quantity, quantityScale] = decimalFraction(amount);
  const [price, priceScale] = decimalFraction(unitPrice);
  const [discount, discountScale] = decimalFraction(absoluteDiscount);
  return roundedFraction(quantity * price * discountScale - discount * quantityScale * priceScale, quantityScale * priceScale * discountScale);
}

/** The API rounds discount_amount on GET, but recalculates totals on PATCH. */
export function prepareSaleInvoiceItemsForHeaderUpdate(items: SaleInvoiceItem[]): SaleInvoiceItem[] {
  return items.map((original, index) => {
    const item = { ...original };
    const { amount, unit_net_price: price, discount_amount: absoluteDiscount, total_net_price: total } = item;
    if (![amount, price, absoluteDiscount, total].every(value => typeof value === "number" && Number.isFinite(value))) return item;
    if (totalWithAbsoluteDiscount(amount, price!, absoluteDiscount!) === total) return item;
    const percent = item.discount_percent;
    if (typeof percent === "number" && Number.isFinite(percent)) {
      const reconstructed = lineDiscount(amount, price!, percent);
      if (reconstructed.total === total && reconstructed.roundedAmount === absoluteDiscount) {
        item.discount_amount = reconstructed.amount;
        return item;
      }
    }
    throw new Error(`Draft sales-invoice item ${index + 1} has a rounded discount that cannot reproduce its stored total safely`);
  });
}

/** e-arveldaja's limit for a sale-invoice item title (live 409 "… custom_title … longer than … (200 characters)"). */
export const SALE_ITEM_TITLE_MAX_LENGTH = 200;

/**
 * One message per item whose `custom_title` exceeds the API limit, counted in
 * characters. Run on the desandboxed items, so a round-tripped sandbox wrapper
 * does not count toward the length.
 */
export function saleInvoiceItemTitleErrors(items: readonly { custom_title?: unknown }[]): string[] {
  return items.flatMap((item, index) => {
    if (typeof item.custom_title !== "string") return [];
    const length = [...item.custom_title].length;
    return length > SALE_ITEM_TITLE_MAX_LENGTH
      ? [`"items" item ${index + 1} custom_title is ${length} characters; e-arveldaja accepts at most ${SALE_ITEM_TITLE_MAX_LENGTH}. Shorten it (move details to the invoice's additional info) and send again.`]
      : [];
  });
}

export function parseSaleInvoiceItems(input: unknown): SaleInvoiceItem[] {
  const items = parseJsonObjectArray(input, "items").map(item => ({ ...item }));
  requireFields(items, "items", ["products_id", "custom_title", "amount"]);
  requireNumericFields(items, "items", [
    "products_id", "amount", "unit_net_price", "discount_percent", "discount_amount", "total_net_price",
    "vat_accounts_id",
    "sale_accounts_id", "sale_accounts_dimensions_id",
    "cl_sale_articles_id",
    "projects_project_id", "projects_location_id", "projects_person_id",
  ]);
  items.forEach((item, index) => {
    // The API applies absolute LINE discount_amount; percentage and explicit
    // total_net_price alone are only stored/ignored. Preserve an explicit
    // discount amount, including zero. Do not round sub-cent discounts here:
    // .135 from .15 at 90% must produce a .02 net, not .01 from .14.
    if (item.discount_percent == null || item.discount_percent === 0 ||
        item.discount_amount != null) return;
    const percent = item.discount_percent as number;
    if (percent > 1000) {
      throw new Error(`"items" item ${index + 1} discount_percent exceeds the API maximum 1000`);
    }
    if (item.unit_net_price == null) {
      throw new Error(`"items" item ${index + 1} needs unit_net_price or an explicit discount_amount to apply discount_percent; total_net_price alone is ignored by the API`);
    }
    const derived = lineDiscount(item.amount as number, item.unit_net_price as number, percent);
    if (item.total_net_price != null && item.total_net_price !== derived.total) {
      throw new Error(`"items" item ${index + 1} total_net_price conflicts with discount_percent; supply a consistent total or an explicit reviewed discount_amount`);
    }
    item.discount_amount = derived.amount;
  });
  return items as unknown as SaleInvoiceItem[];
}

export function parsePurchaseInvoiceItems(input: unknown): PurchaseInvoiceItem[] {
  const items = parseJsonObjectArray(input, "items");
  requireFields(items, "items", ["cl_purchase_articles_id", "custom_title"]);
  requireNumericFields(items, "items", [
    "cl_purchase_articles_id", "total_net_price", "unit_net_price", "amount",
    "vat_accounts_id", "vat_accounts_dimensions_id",
    "purchase_accounts_id", "purchase_accounts_dimensions_id",
    "cl_vat_articles_id", "project_no_vat_gross_price", "cl_fringe_benefits_id",
  ]);
  items.forEach((item, index) => {
    const option = item.reversed_vat_id;
    if (option === undefined || option === null) return;
    // RIK's reverse-charge options are the whole numbers 1-9 (4-6 included). A
    // whole-digit string is taken once as that number; anything else (99, 7.5,
    // "7x", "") is refused here, before any VAT default could zero the row.
    const value = typeof option === "string" && /^\s*[1-9]\s*$/.test(option) ? Number(option) : option;
    if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 9) {
      throw new Error(`"items" item ${index + 1} field "reversed_vat_id" must be a reverse-charge option 1-9, got ${JSON.stringify(option)}. Correct the item and send again.`);
    }
    item.reversed_vat_id = value;
  });
  return items as unknown as PurchaseInvoiceItem[];
}

/** Upstream pages do not always include a total or an effective page size. */
export interface ServerPageCounts {
  out_of_range: boolean;
  page_items: number;
  total_items: number | null;
  per_page: number | null;
}

export function serverPageCounts(page: { current_page: number; total_pages: number; items: readonly unknown[]; total_items?: number; per_page?: number }): ServerPageCounts {
  return {
    out_of_range: page.current_page > 1 && page.items.length === 0 && page.current_page === page.total_pages,
    page_items: page.items.length,
    total_items: page.total_items ?? (page.total_pages === 1 ? page.items.length : null),
    per_page: page.per_page ?? null,
  };
}

export const pageParam = z.object({
  page: z.number().optional().describe("Page number (default 1)"),
  modified_since: z.string().optional().describe("Return only objects modified since this timestamp (ISO 8601)"),
});

export const coerceId = z.coerce.number().int().positive();
export const idParam = z.object({ id: coerceId.describe("Object ID") });
export const jsonObjectInput = z.union([
  z.record(z.string(), z.unknown()),
  z.string(),
]);
export const jsonObjectArrayInput = z.union([
  z.array(z.record(z.string(), z.unknown())),
  z.string(),
]);
export const jsonObjectOrArrayInput = z.union([
  z.record(z.string(), z.unknown()),
  z.array(z.record(z.string(), z.unknown())),
  z.string(),
]);

const MCP_TAG = "e-arveldaja-mcp";

/** Append "(e-arveldaja-mcp)" to notes when EARVELDAJA_TAG_NOTES=true. */
export function tagNotes(notes?: string): string | undefined {
  if (process.env.EARVELDAJA_TAG_NOTES !== "true") return notes;
  return notes ? `${notes} (${MCP_TAG})` : `(${MCP_TAG})`;
}
const isoDateRegex = /^\d{4}-\d{2}-\d{2}$/;
/** A tool-input date: canonical YYYY-MM-DD and a real calendar date (2026-02-31 is refused). */
export const isoDateString = (description: string) =>
  z.string()
    .regex(isoDateRegex, "Expected YYYY-MM-DD")
    .refine(isStrictDate, "Expected a real calendar date (canonical YYYY-MM-DD)")
    .describe(description);

/**
 * Server-side filter params shared by the purchase/sale invoice list tools.
 * These map 1:1 to RIK API query parameters, so the API does the filtering AND
 * pagination — no client-side page-walking. `dateLabel` names what the
 * date_from/date_to range bounds (invoice date vs. revenue date); `clientLabel`
 * names the counterparty (supplier vs. customer). The public params use the
 * canonical date_from/date_to names; handlers remap them to the API's
 * start_date/end_date before calling the api layer.
 */
export function invoiceListFilterParams(opts: { dateLabel: string; clientLabel: string }) {
  return {
    date_from: isoDateString(`Only invoices with ${opts.dateLabel} on or after this date (YYYY-MM-DD). Server-side filter.`).optional(),
    date_to: isoDateString(`Only invoices with ${opts.dateLabel} on or before this date (YYYY-MM-DD). Server-side filter.`).optional(),
    status: z.enum(["PROJECT", "CONFIRMED"]).optional().describe("Filter by status (server-side): PROJECT (draft) or CONFIRMED."),
    payment_status: z.enum(["PAID", "PARTIALLY_PAID", "NOT_PAID"]).optional().describe("Filter by payment status (server-side): PAID, PARTIALLY_PAID, or NOT_PAID. Unpaid invoices read back with payment_status \"\" or null, not NOT_PAID."),
    clients_id: coerceId.optional().describe(`Filter by ${opts.clientLabel} (clients_id, server-side).`),
  };
}

// bank_ref_number and bank_account_no are readOnly in the OpenAPI Transactions
// schema: a PATCH answers 200 without storing them (live 2026-12-15, null
// readback), so a caller-supplied value is refused rather than "updated".
const TRANSACTION_METADATA_FIELDS = new Set([
  "bank_account_name",
  "description",
  "ref_number",
]);
const TRANSACTION_READ_ONLY_FIELDS = new Set(["bank_ref_number", "bank_account_no"]);

export function validateTransactionUpdateData(data: Record<string, unknown>): string[] {
  const fields = Object.keys(data);
  const allowedFields = Array.from(TRANSACTION_METADATA_FIELDS).join(", ");
  const errors: string[] = [];

  if (fields.length === 0) {
    return [`Provide at least one transaction metadata field to update. Allowed fields: ${allowedFields}.`];
  }

  for (const field of fields) {
    if (TRANSACTION_READ_ONLY_FIELDS.has(field)) {
      errors.push(
        `Field "${field}" is read-only in the e-arveldaja API (a PATCH reports success without storing it), so update_transaction cannot change it. Allowed fields: ${allowedFields}.`
      );
      continue;
    }
    if (!TRANSACTION_METADATA_FIELDS.has(field)) {
      errors.push(
        `Field "${field}" is not supported by update_transaction. Allowed fields: ${allowedFields}.`
      );
      continue;
    }

    const value = data[field];
    if (value !== null && typeof value !== "string") {
      errors.push(`Field "${field}" must be a string or null.`);
    }
  }

  return errors;
}

/**
 * Per-entity denylist of fields that must never be set via the generic
 * `update_*` tools because they are either server-managed, state-flipping,
 * or have dedicated action tools (confirm/invalidate/deactivate/restore).
 *
 * Mirrors the pattern `update_transaction` uses with `TRANSACTION_METADATA_FIELDS`,
 * but denylist-style so we don't have to track every legitimately-updatable
 * field as the API surface grows.
 */
// Server-managed fields per entity (derived from types/api.ts): ids, status /
// registration state, server timestamps, linkage arrays, and totals the server
// computes from the items. Purchase-invoice totals and base_* stay editable —
// the caller supplies them (create_purchase_invoice contract).
const UPDATE_BLOCKED_FIELDS: Record<string, { fields: string[]; alt: string }> = {
  client:           { fields: ["id", "is_active", "deactivated_date", "is_deleted"],
                       alt: "use deactivate_client / reactivate_client / delete_client to change activation state" },
  product:          { fields: ["id", "is_active", "deactivated_date", "is_deleted"],
                       alt: "use deactivate_product / reactivate_product / delete_product to change activation state" },
  journal:          { fields: [
                         "id", "registered", "register_date", "status", "is_deleted", "number", "amendment_number",
                         "operations_id", "operation_type", "insert_date", "is_xls_imported", "base_document_files_id",
                       ],
                       alt: "these are server-managed; use confirm_journal / invalidate_journal / delete_journal / attach_document" },
  sale_invoice:     { fields: [
                         "id", "status", "registered", "register_date", "payment_status", "is_deleted", "number",
                         "is_xls_imported", "base_document_files_id", "files_id",
                         "net_price", "vat5_price", "vat9_price", "vat20_price", "gross_price",
                         "base_net_price", "base_vat5_price", "base_vat9_price", "base_vat20_price", "base_gross_price",
                         "deliveries", "credit_invoices", "journals", "settlements", "transactions",
                       ],
                       alt: "these are server-managed; use confirm_sale_invoice / invalidate_sale_invoice / delete_sale_invoice, and change items to change totals" },
  purchase_invoice: { fields: [
                         "id", "status", "registered", "register_date", "payment_status", "is_deleted",
                         "is_xls_imported", "base_document_files_id", "journals", "settlements", "transactions",
                       ],
                       alt: "these are server-managed; use confirm_purchase_invoice / invalidate_purchase_invoice / delete_purchase_invoice" },
};

type ConfirmableEntity = "journal" | "purchase_invoice" | "sale_invoice";
type ConfirmedMetadataMatrix = {
  journal: readonly (keyof Journal)[];
  purchase_invoice: readonly (keyof PurchaseInvoice)[];
  sale_invoice: readonly (keyof SaleInvoice)[];
};

export const CONFIRMED_UPDATE_METADATA = {
  journal: ["title"],
  purchase_invoice: ["notes"],
  sale_invoice: ["notes", "invoice_info", "payment_description", "additional_info_content"],
} as const satisfies ConfirmedMetadataMatrix;

function isConfirmableEntity(entity: keyof typeof UPDATE_BLOCKED_FIELDS): entity is ConfirmableEntity {
  return entity === "journal" || entity === "purchase_invoice" || entity === "sale_invoice";
}

export function validateUpdateFields(
  data: Record<string, unknown>,
  entity: keyof typeof UPDATE_BLOCKED_FIELDS,
  opts?: { isConfirmed?: boolean; statusLabel?: string; managedSale?: boolean },
): string[] {
  const errors: string[] = [];
  const managed = entity === "sale_invoice" && opts?.managedSale;
  const tool = managed ? "manage_sale_invoice action='update'" : `update_${entity}`;
  const fields = Object.keys(data);
  if (fields.length === 0) {
    errors.push(`${tool}: provide at least one field to update.`);
    return errors;
  }

  if (opts?.isConfirmed && isConfirmableEntity(entity)) {
    const allowedFields: readonly string[] = CONFIRMED_UPDATE_METADATA[entity];
    for (const field of fields) {
      if (!allowedFields.includes(field)) {
        errors.push(
          `Field "${field}" cannot be edited on a ${opts.statusLabel ?? "CONFIRMED"} ${entity} — ` +
          (managed ? "use manage_sale_invoice to invalidate, fetch the draft, edit it and explicitly confirm again."
            : `invalidate_${entity}, fetch the draft, edit it, then explicitly re-confirm.`)
        );
      }
    }
    return errors;
  }

  const entry = UPDATE_BLOCKED_FIELDS[entity]!;
  for (const field of entry.fields) {
    if (field in data) {
      const advice = managed ? "use the confirm, invalidate or delete action for status changes and edit items to change totals" : entry.alt;
      errors.push(`Field "${field}" cannot be set via ${tool} — ${advice}.`);
    }
  }
  return errors;
}
