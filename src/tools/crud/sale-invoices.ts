import { saleLedgerScope, saleCreateRecoveryFor, saleCreateIntent, postSaleWithRecovery, saleCreateRecoveryRoute, type SaleCreateRecoverySession } from "../../sales/create-recovery.js";
import type { RuntimeSafetyContext } from "../../runtime-safety-context.js";
import type { CreateSaleInvoiceRequest } from "../../types/mutations.js";
import type { PlanRecord } from "../../plan-store.js";
import { withSaleInvoiceLock } from "../../sales/invoice-lock.js";
import { WriteRefusedBeforeSendError } from "../../mutation-outcome.js";
import { beginSaleEdit, captureSaleReview, isSaleDraft } from "../../sales/invoice-review.js";
import { checkSaleCreditUpdate, saleTypeConfirmRefusal, creditNoteReadbackWarnings, earlierCreditNoteWarnings, resolveSaleInvoiceCreate } from "../../sales/credit-note.js";
import { invoiceNumberReadbackWarnings } from "../../sales/invoice-number.js";
import { saleInvoiceNumber } from "../../banking/reconciliation/document-reference.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { registerTool } from "../../mcp-compat.js";
import { toMcpJson, wrapUntrustedOcr } from "../../mcp-json.js";
import { desandboxAllStrings, renderExternalEntity } from "../../external-text-renderer.js";
import { readOnly, create, mutate, destructive, send } from "../../annotations.js";
import { logAudit } from "../../audit-log.js";
import { toolError } from "../../tool-error.js";
import { decodeInvoiceStatusCritical } from "../../api/critical-codecs.js";
import { toolResponse } from "../../tool-response.js";
import { lifecycleHandler, uncertainLifecycle } from "./lifecycle-handler.js";
import { applyListView, viewParam } from "../../list-views.js";
import { validateSaleInvoiceItemDimensions } from "../../account-validation.js";
import { cachedCompanyVatStatus, type ResolvedCompanyVatStatus, type ResolvedVatStatus } from "../../company-vat-status.js";
import { HttpError } from "../../http-client.js";
import { completeDeliveryRequest, deliveryChannelRequired } from "../../api/sale-invoices.api.js";
import { parseVatRateDropdown, roundMoney } from "../../money.js";
import type { SaleInvoice, SaleInvoiceItem } from "../../types/api.js";
import type { ApiContext } from "./shared.js";
import {
  coerceId,
  idParam,
  invoiceListFilterParams,
  isoDateString,
  jsonObjectArrayInput,
  jsonObjectInput,
  pageParam,
  parseJsonObject,
  parseSaleInvoiceItems,
  prepareSaleInvoiceItemsForHeaderUpdate,
  saleInvoiceItemTitleErrors,
  tagNotes,
  validateUpdateFields,
} from "./shared.js";

/**
 * `vat_check` on create_sale_invoice / update_sale_invoice: what a fresh
 * readback of the invoice says about its VAT. e-arveldaja can answer
 * "Invoice saved." while keeping VAT the request asked to remove (live
 * 2026-12: the "limited VAT payer" company setting forces the product's
 * sale-article VAT), so the answer alone is not evidence.
 */
export interface SaleInvoiceVatCheck {
  status: "ok" | "warning" | "readback_unavailable";
  /**
   * `vat_replaced`: an item sent without VAT reads back with VAT;
   * `vat_on_non_vat_payer`: the company is not a regular VAT payer (stored
   * status, no EMTA call) and the invoice carries VAT.
   */
  findings: Array<"vat_replaced" | "vat_on_non_vat_payer">;
  /** Invoice VAT total from the readback (EUR or invoice currency as stored), null when unreadable. */
  invoice_vat: number | null;
  /** 1-based item numbers sent without VAT that read back with VAT. */
  lines_with_unrequested_vat: Array<{ item: number; vat_rate: number | null; vat_amount: number | null }>;
  /** Company VAT status from stored evidence only (owner decision / stored EMTA lookup); `unknown` when none. */
  company_vat_status: ResolvedVatStatus;
  /** Set when that status rests on a stored EMTA lookup older than 7 days (its `looked_up_at`). */
  company_vat_status_stale_since?: string;
  readback_error?: string;
}

/** `bank_ref_number_changed` on update_sale_invoice / confirm_sale_invoice. */
export interface SaleInvoiceBankRefChange {
  before: string;
  after: string;
}

/** Fresh detail with a server-issued review token only for the requested draft. */
export type SaleInvoiceReviewPayload = SaleInvoice & { draft_fingerprint?: string };

/** The `toolResponse` envelope of create_sale_invoice / update_sale_invoice / confirm_sale_invoice. */
export interface SaleInvoiceWritePayload {
  ok: boolean;
  action: "created" | "updated" | "confirmed";
  entity: "sale_invoice";
  id?: number;
  message: string;
  warnings?: string[];
  /** create: the invoice number, and whether it was proposed here. */
  number?: string;
  number_proposed?: boolean;
  /** create / update only. */
  vat_check?: SaleInvoiceVatCheck;
  /** update / confirm: present only when the reference changed. */
  bank_ref_number_changed?: SaleInvoiceBankRefChange;
  raw: unknown;
}

const VAT_EPSILON = 0.005;

function finiteNumber(value: unknown): number | null {
  const parsed = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  return typeof parsed === "number" && Number.isFinite(parsed) ? parsed : null;
}

/** True when the requested item asks for no VAT: vat_rate 0, vat_rate_dropdown "-"/0, or an explicit null VAT account. */
function requestsNoVat(item: Record<string, unknown>): boolean {
  if (item.vat_rate !== undefined && item.vat_rate !== null && finiteNumber(item.vat_rate) === 0) return true;
  const dropdown = item.vat_rate_dropdown;
  if ((typeof dropdown === "string" || typeof dropdown === "number") && String(dropdown).trim() !== "" && parseVatRateDropdown(dropdown) === 0) return true;
  return Object.hasOwn(item, "vat_accounts_id") && item.vat_accounts_id === null;
}

/** The invoice's VAT total: every vatN_price field, or gross − net when larger. */
function invoiceVatTotal(invoice: SaleInvoice): number | null {
  const record = invoice as unknown as Record<string, unknown>;
  const parts = Object.keys(record).filter(key => /^vat\d+_price$/.test(key)).map(key => finiteNumber(record[key]));
  const sum = parts.some(value => value !== null) ? parts.reduce<number>((total, value) => total + (value ?? 0), 0) : null;
  const gross = finiteNumber(invoice.gross_price);
  const net = finiteNumber(invoice.net_price);
  const difference = gross !== null && net !== null ? gross - net : null;
  if (sum === null && difference === null) return null;
  // The larger one by size: a credit note's VAT is negative.
  return roundMoney(Math.abs(difference ?? 0) > Math.abs(sum ?? 0) ? difference! : sum ?? 0);
}

const VAT_CAUSES_AND_OPTIONS =
  "Likely causes: the \"Limited VAT entity\" („Piiratud käibemaksukohustuslane”) setting in e-arveldaja (Settings → VAT registrations) forces the product's sale-article VAT onto sale invoices, or the product / sale article itself carries a VAT default. " +
  "Options: use a VAT-free sale article or product (e.g. a \"Käibemaksuvaba käive\" sale article), or — the owner's decision — change that setting in e-arveldaja. " +
  "Nothing was changed automatically; check the invoice (get_sale_invoice) before confirming it.";

export async function readBackSaleInvoice(api: ApiContext, id: number | undefined): Promise<{ invoice?: SaleInvoice; error?: string }> {
  if (id === undefined) return { error: "the API returned no invoice id" };
  try {
    api.saleInvoices.invalidateListCache();
    return { invoice: await api.saleInvoices.get(id) };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

async function companyStatusForCheck(api: ApiContext): Promise<ResolvedCompanyVatStatus | undefined> {
  try {
    return cachedCompanyVatStatus(await api.readonly.getVatInfo());
  } catch {
    return undefined;
  }
}

/**
 * The readback line for each requested item. When every requested row id is
 * still on the invoice, by id (lines sent without an id stay unpaired);
 * otherwise by position when the counts are equal: e-arveldaja reissues
 * every row id on each update and returns the rows in the order sent
 * (live-verified 2026-12). Unequal counts pair nothing.
 */
function matchReadbackLines(requested: readonly Record<string, unknown>[], readItems: readonly SaleInvoiceItem[]): Array<SaleInvoiceItem | undefined> {
  const requestedIds = requested.map(item => finiteNumber(item.id)).filter((id): id is number => id !== null);
  const readIds = new Set(readItems.map(line => finiteNumber(line.id)));
  if (requestedIds.length > 0 && requestedIds.every(id => readIds.has(id))) {
    return requested.map(item => {
      const id = finiteNumber(item.id);
      return id === null ? undefined : readItems.find(line => finiteNumber(line.id) === id);
    });
  }
  return requested.length === readItems.length ? requested.map((_item, index) => readItems[index]) : requested.map(() => undefined);
}

/** The VAT check of a fresh readback against the requested items (undefined = items not sent). */
export async function saleInvoiceVatCheck(
  api: ApiContext,
  readback: { invoice?: SaleInvoice; error?: string },
  requestedItems: readonly Record<string, unknown>[] | undefined,
): Promise<{ vat_check: SaleInvoiceVatCheck; warnings: string[] }> {
  const resolved = await companyStatusForCheck(api);
  const company_vat_status = resolved?.status ?? "unknown";
  const staleSince = resolved?.source === "emta_lookup" && resolved.lookup?.stale ? resolved.lookup.looked_up_at : undefined;
  const statusFields = { company_vat_status, ...(staleSince ? { company_vat_status_stale_since: staleSince } : {}) };
  const invoice = readback.invoice;
  if (!invoice) {
    return {
      vat_check: { status: "readback_unavailable", findings: [], invoice_vat: null, lines_with_unrequested_vat: [], ...statusFields, readback_error: readback.error },
      warnings: [`The invoice could not be read back to check its VAT (${readback.error}). Check it with get_sale_invoice before confirming.`],
    };
  }
  const invoiceVat = invoiceVatTotal(invoice);
  const vatText = invoiceVat === null ? "" : ` ${invoiceVat.toFixed(2)} ${invoice.cl_currencies_id || "EUR"}`;
  const readItems = Array.isArray(invoice.items) ? invoice.items : [];
  const requested = requestedItems ?? [];
  const zeroRequested = requested.map(requestsNoVat);
  const matched = matchReadbackLines(requested, readItems);
  const lines: SaleInvoiceVatCheck["lines_with_unrequested_vat"] = [];
  zeroRequested.forEach((noVat, index) => {
    const line = matched[index];
    if (!noVat || !line) return;
    const rate = finiteNumber(line.vat_rate);
    const amount = finiteNumber(line.vat_amount);
    if ((rate ?? 0) > 0 || Math.abs(amount ?? 0) > VAT_EPSILON) lines.push({ item: index + 1, vat_rate: rate, vat_amount: amount });
  });
  const findings: SaleInvoiceVatCheck["findings"] = [];
  const warnings: string[] = [];
  const allZero = zeroRequested.length > 0 && zeroRequested.every(Boolean);
  if (lines.length > 0 || (allZero && Math.abs(invoiceVat ?? 0) > VAT_EPSILON)) {
    findings.push("vat_replaced");
    const what = lines.length > 0
      ? `item${lines.length > 1 ? "s" : ""} ${lines.map(line => line.item).join(", ")} ${lines.length === 1 ? "was" : "were"} sent without VAT but read${lines.length === 1 ? "s" : ""} back with VAT (invoice VAT${vatText || ": not readable"})`
      : `every item was sent without VAT, but the invoice reads back with VAT${vatText}`;
    warnings.push(`e-arveldaja replaced the requested VAT: ${what}. The save answer ("Invoice saved.") does not mean the VAT was applied. ${VAT_CAUSES_AND_OPTIONS}`);
  }
  if ((company_vat_status === "limited" || company_vat_status === "none") && Math.abs(invoiceVat ?? 0) > VAT_EPSILON) {
    findings.push("vat_on_non_vat_payer");
    const basis = staleSince
      ? ` This status comes from a stored EMTA lookup of ${staleSince.slice(0, 10)} that may be outdated; refresh it with limited_vat mode "status".`
      : "";
    warnings.push(`The company is not a regular VAT payer (VAT status: ${company_vat_status}), but this sale invoice carries VAT${vatText}. A limited taxpayer (KMS § 21) does not charge VAT on its own sales.${basis} ${VAT_CAUSES_AND_OPTIONS}`);
  }
  return {
    vat_check: { status: findings.length > 0 ? "warning" : "ok", findings, invoice_vat: invoiceVat, lines_with_unrequested_vat: lines, ...statusFields },
    warnings,
  };
}

/** A warning when the reference number changed across a write (both values known and different). */
export function bankRefChange(before: SaleInvoice | undefined, after: SaleInvoice | undefined): { change?: SaleInvoiceBankRefChange; warnings: string[] } {
  const previous = before?.bank_ref_number;
  const current = after?.bank_ref_number;
  if (!previous || !current || String(previous) === String(current)) return { warnings: [] };
  return {
    change: { before: String(previous), after: String(current) },
    warnings: [`The invoice's payment reference (viitenumber) changed from ${previous} to ${current}. A PDF or e-invoice produced earlier carries the old reference — download the document again (get_sale_invoice_document) before sending it.`],
  };
}

/** GET /sale_invoices/{id}/pdf_system on a draft: 409 "Invoice is not confirmed." */
export function isSaleInvoiceNotConfirmedError(error: unknown): boolean {
  return error instanceof HttpError && error.status === 409 && /not confirmed/i.test(`${error.message} ${error.upstream_detail ?? ""}`);
}

const NO_PARALLEL_UPDATE_CONFIRM =
  "Do not run update_sale_invoice and confirm_sale_invoice in parallel. Wait for the update, then review get_sale_invoice before confirming.";

export function registerSaleInvoiceTools(server: McpServer, api: ApiContext, runtime?: RuntimeSafetyContext): void {
  // =====================
  // SALE INVOICES
  // =====================

  registerTool(server, "list_sale_invoices",
    "List sales invoices. Paginated, with server-side filters (date range, status, payment status, customer) applied by the API. Keep the default brief view to find rows, then get_sale_invoice for the few that matter; view='full' returns every field of every row and long lists get cut off.",
    { ...pageParam.shape, ...viewParam, ...invoiceListFilterParams({ dateLabel: "revenue date", clientLabel: "customer" }) },
    { ...readOnly, title: "List Sale Invoices" }, async ({ view, date_from, date_to, ...listParams }) => {
    // Public params are canonical date_from/date_to; the API expects start_date/end_date.
    const result = await api.saleInvoices.list({
      ...listParams,
      ...(date_from !== undefined && { start_date: date_from }),
      ...(date_to !== undefined && { end_date: date_to }),
    });
    const compact = { ...result, items: renderExternalEntity("sale_invoice", applyListView("sale_invoice", result.items, view)) };
    return { content: [{ type: "text", text: toMcpJson(compact) }] };
  });

  registerTool(server, "get_sale_invoice", "Read a fresh sales invoice with items and deliveries. For a PROJECT draft, show its contents for approval and pass draft_fingerprint to confirm_sale_invoice. If absent, wait for updates to finish and read again.", idParam.shape, { ...readOnly, title: "Get Sale Invoice" }, async ({ id }) => {
    const review = captureSaleReview(runtime);
    api.saleInvoices.invalidateListCache();
    const result = await api.saleInvoices.get(id);
    const payload: SaleInvoiceReviewPayload = {
      ...renderExternalEntity("sale_invoice", result),
      draft_fingerprint: isSaleDraft(id, result) ? review?.fingerprint(result) : undefined,
    };
    return { content: [{ type: "text", text: toMcpJson(payload) }] };
  });

  registerTool(server, "create_sale_invoice", "Create a sales invoice", {
    clients_id: coerceId.describe("Buyer client ID"),
    cl_templates_id: coerceId.optional().describe("Invoice template ID. Omit for the company's default template; without a clear default the refusal lists them"),
    number_prefix: z.string().optional().describe("Invoice number prefix, for example 2026_. If you give number_suffix without it, the number has no prefix"),
    number_suffix: z.string().optional().describe("Invoice number after the prefix, digits only. Omit for the next free number: highest used + 1 with number_prefix, else with the default series' prefix; the answer shows it. Omit for a credit note: it takes the original's number + K"),
    create_date: isoDateString("Invoice date (YYYY-MM-DD)"),
    journal_date: isoDateString("Turnover date (YYYY-MM-DD)"),
    term_days: z.number().describe("Payment term in days"),
    cl_currencies_id: z.string().optional().describe("Currency (default EUR)"),
    cl_countries_id: z.string().optional().describe("Country (default EST)"),
    sale_invoice_type: z.string().optional().describe("INVOICE (default) or CREDIT-INVOICE (credit note; needs credit_sale_invoices_id and lines with a negative amount and a non-negative unit_net_price)"),
    credit_sale_invoices_id: coerceId.optional().describe("Credit note only: ID of the confirmed original invoice, same client and currency"),
    show_client_balance: z.boolean().optional().describe("Show client balance on invoice"),
      items: jsonObjectArrayInput.describe(
        "Invoice items [{products_id, custom_title, amount, unit_net_price, sale_accounts_id?, sale_accounts_dimensions_id?, vat_accounts_id?, vat_rate?, cl_sale_articles_id?, discount_percent?, projects_project_id?, projects_location_id?, projects_person_id?}]. " +
      "custom_title is at most 200 characters. vat_rate is the line VAT percent (0 = no VAT); e-arveldaja may replace it with the product's sale-article VAT, so check vat_check in the answer. " +
      "sale_accounts_dimensions_id is REQUIRED when the revenue account has dimensions. " +
      "To apply a percentage discount, provide unit_net_price so the server can derive the absolute line discount_amount; an explicit discount_amount is preserved. total_net_price alone does not apply the discount in the API. " +
      "Note: SaleInvoicesItems schema has no vat_accounts_dimensions_id field — only the purchase side does."
    ),
    notes: z.string().optional().describe("Internal notes"),
  }, { ...create, title: "Create Sale Invoice" }, async (rawParams) => {
    // Strip any sandbox markers round-tripped from a wrapped read off EVERY field
    // (header fields, notes, and item titles), so no marker is persisted to the
    // invoice or the audit log regardless of which field it lands in.
    const params = desandboxAllStrings(rawParams);
    // Parse items from the RAW payload, THEN deep-clean the parsed objects: if
    // items arrives as a JSON string, stripping it before parse would leave the
    // wrapper's framing newlines inside a nested title ("\nWidget\n"). Parsing
    // first makes each title a whole value that desandboxAllStrings can unwrap.
    const items = desandboxAllStrings(parseSaleInvoiceItems(rawParams.items));
    const titleErrors = saleInvoiceItemTitleErrors(items);
    if (titleErrors.length > 0) {
      return toolError({ category: "sale_item_title_too_long", error: "Item title too long; nothing was sent", details: titleErrors });
    }
    const [accounts, accountDimensions] = await Promise.all([
      api.readonly.getAccounts(),
      api.readonly.getAccountDimensions(),
    ]);
    const dimErrors = validateSaleInvoiceItemDimensions(items, accounts, accountDimensions);
    if (dimErrors.length > 0) {
      return toolError({ error: "Account validation failed", details: dimErrors });
    }
    // Under the recovery lock, so that two creates never take the same proposed number.
    const create = async (session?: SaleCreateRecoverySession) => {
      api.saleInvoices.invalidateListCache();
      const rows = await api.saleInvoices.listAll();
      const kind = await resolveSaleInvoiceCreate(api, params, items, rows);
      if (!kind.ok) return { refused: kind };
      const payload: CreateSaleInvoiceRequest = {
        ...params,
        ...kind.number,
        cl_templates_id: kind.cl_templates_id,
        cl_currencies_id: params.cl_currencies_id ?? "EUR",
        cl_countries_id: params.cl_countries_id ?? "EST",
        sale_invoice_type: kind.sale_invoice_type,
        show_client_balance: params.show_client_balance ?? false,
        notes: tagNotes(params.notes),
        items: kind.items,
      };
      const intent = { ...saleCreateIntent(payload as unknown as PlanRecord), ...(kind.credit ? {} : { number: saleInvoiceNumber(kind.number) }), standalone: true };
      return { kind, posted: await postSaleWithRecovery(api, payload, intent, rows, session) };
    };
    const outcome = runtime ? await saleCreateRecoveryFor(runtime).withLock(await saleLedgerScope(runtime, api), create) : await create();
    if (outcome.refused) return toolError({ category: outcome.refused.category, error: outcome.refused.error, mutation_occurred: false });
    const { kind, posted } = outcome;
    if (!posted.result) {
      if (posted.attempted) logAudit({ tool: "create_sale_invoice", action: "MUTATION_INDETERMINATE", entity_type: "sale_invoice",
        summary: "Sale invoice create outcome unknown", details: { clients_id: params.clients_id, marker: posted.recovery?.marker } });
      return toolError({ error: `Invoice may already exist. Check the client and date, and do not retry before that. ${saleCreateRecoveryRoute()}`,
        category: "sale_invoice_create_indeterminate", retry: "never", mutation_may_have_occurred: true, recovery: posted.recovery });
    }
    const result = posted.result;
    logAudit({
      tool: "create_sale_invoice", action: "CREATED", entity_type: "sale_invoice",
      entity_id: result.created_object_id,
      summary: `Created sale invoice for client ${params.clients_id} on ${params.create_date}`,
      details: { clients_id: params.clients_id, date: params.create_date, items: items.map(i => ({ title: i.custom_title, amount: i.amount })) },
    });
    const readback = await readBackSaleInvoice(api, result.created_object_id);
    const vat = await saleInvoiceVatCheck(api, readback, items as unknown as Record<string, unknown>[]);
    const vat_check = vat.vat_check;
    const number = readback.invoice?.number ?? (kind.credit ? undefined : saleInvoiceNumber(kind.number));
    const warnings = [
      ...invoiceNumberReadbackWarnings(kind, readback.invoice), ...(kind.proposed?.warnings ?? []),
      ...creditNoteReadbackWarnings(kind.credit, readback.invoice), ...earlierCreditNoteWarnings(kind.credit), ...vat.warnings,
    ];
    return toolResponse({
      action: "created",
      entity: "sale_invoice",
      id: result.created_object_id,
      message: `Created sale invoice ${number ? `${number} ` : ""}for client ${params.clients_id} on ${params.create_date}.` +
        (kind.proposed ? " The number is the next free one of the series; check it before confirming." : ""),
      ...(warnings.length > 0 ? { warnings } : {}),
      extra: { vat_check, ...(number ? { number } : {}), ...(kind.proposed ? { number_proposed: true } : {}),
        ...(kind.filledTemplate ? { invoice_template: { id: kind.filledTemplate.id, name: wrapUntrustedOcr(kind.filledTemplate.name) ?? null, default: true } } : {}) },
      raw: result,
    });
  });

  registerTool(server, "update_sale_invoice", `Update draft sales-invoice fields. Server-managed fields are rejected; confirmed invoice dates require invalidate_sale_invoice first. The answer carries vat_check from a fresh readback (e-arveldaja can keep VAT that was asked to be removed) and warns when the payment reference changed. ${NO_PARALLEL_UPDATE_CONFIRM}`, {
    id: coerceId.describe("Invoice ID"),
    data: jsonObjectInput.describe("Object with fields to update. items use the create_sale_invoice item shape (custom_title at most 200 characters; vat_rate 0 = no VAT)."),
  }, { ...mutate, title: "Update Sale Invoice" }, ({ id, data }) => editSaleInvoice(id, async () => {
    const parsed = desandboxAllStrings(parseJsonObject(data, "data"));
    // Fresh read: the status gate must not act on a cached snapshot.
    api.saleInvoices.invalidateListCache();
    const current = await api.saleInvoices.get(id);
    const status = decodeInvoiceStatusCritical(current).status;
    if (status === "VOID") {
      return toolError({
        category: "void_record_immutable",
        error: `Sale invoice ${id} is VOID and cannot be edited.`,
        next_action: "Create a new sale invoice instead of editing the voided one.",
      });
    }
    const isConfirmed = status === "CONFIRMED";
    // Only positive PROJECT evidence unlocks ledger-bearing fields. A missing,
    // "", null or unknown status gets the confirmed-invoice metadata allowlist
    // (fail closed): the record may well be booked.
    const isDraft = status === "PROJECT";
    const statusLabel = isConfirmed ? "CONFIRMED" : `non-PROJECT (status=${JSON.stringify(status ?? null)})`;
    const updateErrors = validateUpdateFields(parsed, "sale_invoice", { isConfirmed: !isDraft, statusLabel });
    if (updateErrors.length > 0) {
      if (isConfirmed && Object.keys(parsed).length > 0) {
        return toolError({
          category: "confirmed_record_immutable",
          error: "Confirmed sale_invoice update contains ledger-bearing fields",
          details: updateErrors,
          next_action: "invalidate_sale_invoice, fetch the draft, update it, then explicitly re-confirm",
        });
      }
      if (!isDraft && Object.keys(parsed).length > 0) {
        return toolError({
          category: "invoice_status_unverified",
          error: `Sale invoice ${id} is not a PROJECT draft (status=${JSON.stringify(status ?? null)}); ledger-bearing fields cannot be edited`,
          details: updateErrors,
          next_action: "Re-read the invoice with get_sale_invoice; ledger-bearing fields are editable only on a PROJECT draft (invalidate a confirmed invoice first)",
        });
      }
      return toolError({ error: "Invalid update fields", details: updateErrors });
    }
    // Draft items get the same validation as create_sale_invoice.
    if (parsed.items !== undefined) {
      const items = desandboxAllStrings(parseSaleInvoiceItems(parsed.items));
      const titleErrors = saleInvoiceItemTitleErrors(items);
      if (titleErrors.length > 0) {
        return toolError({ category: "sale_item_title_too_long", error: "Item title too long; nothing was sent", details: titleErrors });
      }
      const [accounts, accountDimensions] = await Promise.all([
        api.readonly.getAccounts(),
        api.readonly.getAccountDimensions(),
      ]);
      const dimErrors = validateSaleInvoiceItemDimensions(items, accounts, accountDimensions);
      if (dimErrors.length > 0) {
        return toolError({ error: "Account validation failed", details: dimErrors });
      }
      parsed.items = items;
    }
    const creditCheck = checkSaleCreditUpdate(current, parsed, parsed.items as SaleInvoiceItem[] | undefined);
    if (!creditCheck.ok) return toolError({ category: creditCheck.category, error: creditCheck.error, mutation_occurred: false });
    if (creditCheck.items) parsed.items = creditCheck.items;
    const requestedItems = parsed.items as Record<string, unknown>[] | undefined;
    // The API requires the complete item list for header-only draft updates.
    // Only PROJECT evidence permits sending ledger-bearing rows; confirmed or
    // unverified states retain their existing metadata-only policy.
    if (isDraft && parsed.items === undefined && current.items !== undefined) {
      try {
        parsed.items = prepareSaleInvoiceItemsForHeaderUpdate(desandboxAllStrings(current.items));
      } catch (error) {
        return toolError({
          category: "sale_row_rounding_requires_review",
          error: error instanceof Error ? error.message : String(error),
          next_action: "Provide explicitly reviewed invoice items with their intended absolute discount_amount; no update was sent because replaying the rounded API rows would change the financial totals.",
        });
      }
    }
    const result = await api.saleInvoices.update(id, parsed);
    logAudit({
      tool: "update_sale_invoice", action: "UPDATED", entity_type: "sale_invoice", entity_id: id,
      summary: `Updated sale invoice ${id}`,
      details: { fields_changed: Object.keys(parsed) },
    });
    const readback = await readBackSaleInvoice(api, id);
    const { vat_check, warnings } = await saleInvoiceVatCheck(api, readback, requestedItems);
    const refChange = bankRefChange(current, readback.invoice);
    const allWarnings = [...warnings, ...refChange.warnings];
    return toolResponse({
      action: "updated",
      entity: "sale_invoice",
      id,
      message: `Updated sale invoice ${id}.`,
      ...(allWarnings.length > 0 ? { warnings: allWarnings } : {}),
      extra: {
        vat_check,
        ...(refChange.change ? { bank_ref_number_changed: refChange.change } : {}),
      },
      raw: result,
    });
  }));

  async function editSaleInvoice<T>(id: number, run: () => Promise<T>): Promise<T> {
    const finish = beginSaleEdit();
    try { return await withSaleInvoiceLock(id, run); }
    finally { finish(); }
  }

  registerTool(server, "delete_sale_invoice", "Delete a sales invoice", idParam.shape, { ...destructive, title: "Delete Sale Invoice" }, lifecycleHandler("delete_sale_invoice", "Deleted", "sale_invoice", (id) => withSaleInvoiceLock(id, () => api.saleInvoices.delete(id))));

  registerTool(server, "confirm_sale_invoice", `Register the approved PROJECT draft. Reversible via invalidate_sale_invoice. ${NO_PARALLEL_UPDATE_CONFIRM} Any sale invoice update attempt invalidates earlier reviews. If the payment reference changes, download the PDF again.`, {
    ...idParam.shape,
    expected_draft_fingerprint: z.string().regex(/^[a-f0-9]{64}$/).describe("draft_fingerprint from get_sale_invoice after the last edit attempt and owner review"),
  }, { ...destructive, title: "Confirm Sale Invoice" }, ({ id, expected_draft_fingerprint }) => {
    return withSaleInvoiceLock(id, async () => {
      const review = captureSaleReview(runtime);
      const before = await readBackSaleInvoice(api, id);
      if (!before.invoice || !isSaleDraft(id, before.invoice)) {
        return toolError({
          category: "draft_unverified",
          error: `Could not verify sale invoice ${id} as a PROJECT draft. Nothing was confirmed.`,
          next_action: "Read the invoice with get_sale_invoice and check its ID and status.",
          mutation_occurred: false,
        });
      }
      const booksAsSale = saleTypeConfirmRefusal(before.invoice);
      if (booksAsSale) return toolError({ category: booksAsSale.category, error: booksAsSale.error, mutation_occurred: false });
      if (!review || !expected_draft_fingerprint || review.fingerprint(before.invoice) !== expected_draft_fingerprint) {
        return toolError({
          category: "draft_changed",
          error: `The review of sale invoice ${id} is no longer valid. Nothing was confirmed.`,
          next_action: "After all edits finish, call get_sale_invoice again, show the owner the draft and use its draft_fingerprint only after approval.",
          mutation_occurred: false,
        });
      }
      let result;
      try { result = await api.saleInvoices.confirm(id, { beforeSend: review.beforeSend }); }
      catch (error) {
        if (error instanceof WriteRefusedBeforeSendError) return toolError({ category: error.code, error: error.message, mutation_occurred: false });
        return uncertainLifecycle("confirm_sale_invoice", "sale_invoice", id, error);
      }
      logAudit({
        tool: "confirm_sale_invoice", action: "CONFIRMED", entity_type: "sale_invoice", entity_id: id,
        summary: `Confirmed sale invoice ${id}`,
        details: {},
      });
      const refChange = bankRefChange(before.invoice, (await readBackSaleInvoice(api, id)).invoice);
      return toolResponse({
        action: "confirmed",
        entity: "sale_invoice",
        id,
        message: `Confirmed sale invoice ${id}.`,
        ...(refChange.warnings.length > 0 ? { warnings: refChange.warnings } : {}),
        ...(refChange.change ? { extra: { bank_ref_number_changed: refChange.change } } : {}),
        raw: result,
      });
    });
  });

  registerTool(server, "invalidate_sale_invoice",
    "Return a confirmed sale invoice to draft status for editing. Required before delete_sale_invoice against a CONFIRMED invoice. RPS § 10: corrections must stay traceable — record why and what replaces it.",
    idParam.shape, { ...destructive, title: "Invalidate Sale Invoice" }, lifecycleHandler("invalidate_sale_invoice", "Invalidated", "sale_invoice", (id) => withSaleInvoiceLock(id, () => api.saleInvoices.invalidate(id))));

  registerTool(server, "get_sale_invoice_delivery_options", "Get available delivery methods for a sales invoice (e-invoice or email)", idParam.shape, { ...readOnly, title: "Get Sale Invoice Delivery Options" }, async ({ id }) => {
    const result = await api.saleInvoices.getDeliveryOptions(id);
    return { content: [{ type: "text", text: toMcpJson(result) }] };
  });

  registerTool(server, "send_sale_invoice", "Send a sales invoice via e-invoice or email (set at least one of send_einvoice / send_email true; the other is sent as false). DESTRUCTIVE — sends real documents to recipients.", {
    id: coerceId.describe("Invoice ID"),
    send_einvoice: z.boolean().optional().describe("Send as e-invoice (machine-readable XML)"),
    send_email: z.boolean().optional().describe("Send as email (PDF)"),
    email_addresses: z.string().optional().describe("Email addresses"),
    email_subject: z.string().optional().describe("Email subject"),
    email_body: z.string().optional().describe("Email body"),
  }, { ...send, title: "Send Sale Invoice" }, async ({ id, ...input }) => {
    const request = completeDeliveryRequest(input);
    if (!request) return toolError({ error: deliveryChannelRequired(input), category: "delivery_channel_required" });
    let result;
    try { result = await withSaleInvoiceLock(id, () => api.saleInvoices.sendEinvoice(id, request)); }
    catch (error) { return uncertainLifecycle("send_sale_invoice", "sale_invoice", id, error); }
    logAudit({
      tool: "send_sale_invoice", action: "SENT", entity_type: "sale_invoice", entity_id: id,
      summary: `Sent sale invoice ${id}`,
      details: { send_einvoice: request.send_einvoice, send_email: request.send_email },
    });
    return toolResponse({
      action: "sent",
      entity: "sale_invoice",
      id,
      message: `Sent sale invoice ${id}.`,
      raw: result,
    });
  });

  registerTool(server, "get_sale_invoice_document", "Download sales invoice PDF (base64). The PDF exists only for a confirmed invoice.", idParam.shape, { ...readOnly, title: "Download Invoice PDF" }, async ({ id }) => {
    try {
      const result = await api.saleInvoices.getSystemPdf(id);
      return { content: [{ type: "text", text: toMcpJson(result) }] };
    } catch (error) {
      if (isSaleInvoiceNotConfirmedError(error)) {
        return toolError({
          category: "sale_invoice_not_confirmed",
          error: `Sale invoice ${id} is not confirmed: e-arveldaja creates the PDF only after confirm_sale_invoice.`,
          next_action: "Confirm the invoice with confirm_sale_invoice (only after any update_sale_invoice has returned ok), then download the PDF again.",
        });
      }
      throw error;
    }
  });

  registerTool(server, "get_sale_invoice_xml",
    "Download the system-generated machine-readable e-invoice XML (base64) for a sales invoice. This is the structured Estonian e-arve document used for e-invoice exchange/archival — distinct from get_sale_invoice_document (the human-readable PDF).",
    idParam.shape, { ...readOnly, title: "Download Invoice XML" }, async ({ id }) => {
    const result = await api.saleInvoices.getSystemXml(id);
    return { content: [{ type: "text", text: toMcpJson(result) }] };
  });
}
