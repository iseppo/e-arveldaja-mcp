import { HttpError } from "../http-client.js";
import { stopBeforeNextItem } from "../invocation-stop.js";
import { saleCreateRecoveryFor, saleCreateRecoveryRoute, saleLedgerScope, saleCreateIntent, heldSaleCreate, postSaleWithRecovery, type SaleCreateRecoverySession } from "../sales/create-recovery.js";
import { classifyMutationFailure } from "../mutation-outcome.js";
import { withSaleInvoiceLock } from "../sales/invoice-lock.js";
import { captureSaleReview } from "../sales/invoice-review.js";
import { INVOICE_NUMBER_REQUIRED, invoiceNumberPassed, invoiceNumberYearWarnings, nextInvoiceNumbers, type NextInvoiceNumbers, type SaleInvoiceNumber } from "../sales/invoice-number.js";
import { saleInvoiceNumber } from "../banking/reconciliation/document-reference.js";
import { join } from "node:path";
import { withOwnedFileLock } from "../file-lock.js";
import { getGlobalConfigDir } from "../config.js";
import { prepareSaleInvoiceItemsForHeaderUpdate } from "./crud/shared.js";
import { createHash } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { registerTool } from "../mcp-compat.js";
import { toMcpJson, wrapUntrustedOcr } from "../mcp-json.js";
import { type ApiContext, tagNotes } from "./crud-tools.js";
import type { SaleInvoice } from "../types/api.js";
import type { CreateSaleInvoiceRequest } from "../types/mutations.js";
import { batch } from "../annotations.js";
import { logAudit } from "../audit-log.js";
import { isStrictDate, parseStrictDate, parseStrictMonth } from "../strict-date.js";
import { getMonthLastDay } from "../date-utils.js";
import { canonicalPlanJson } from "../plan-canonicalization.js";
import { vatRatesInForceOn } from "../estonian-tax-rules.js";
import type { RuntimeSafetyContext } from "../runtime-safety-context.js";
import type { PlanRecord } from "../plan-store.js";
import { toolError } from "../tool-error.js";

const RECURRING_PLAN_DOMAIN = "recurring_sale_invoices";

/** Shared recurring preview/execution result; standalone previews add a scoped approval handle. */
export interface RecurringInvoicePayload extends Record<string, unknown> {
  mode: "DRY_RUN" | "EXECUTED";
  execution_effect: "create_drafts" | "create_and_confirm";
  auto_confirm: boolean;
  source_month: string;
  target_date: string;
  source_count: number;
  would_create?: number;
  would_confirm?: number;
  would_skip_existing?: number;
  created?: number;
  confirmed?: number;
  skipped_existing?: number;
  errors?: number;
  create_errors?: number;
  indeterminate?: number;
  mutation_may_have_occurred?: boolean;
  confirm_errors?: number;
  results: Array<Record<string, unknown> & { status: string }>;
  plan_handle?: string;
}

const RECURRING_CLONE_MARKER_PREFIX = "RECURRING_SOURCE_INVOICE";
const RECURRING_CLONE_MARKER_RE = /RECURRING_SOURCE_INVOICE:\d+:TARGET_DATE:\d{4}-\d{2}-\d{2}/g;
const MONTH_REGEX = /^\d{4}-(0[1-9]|1[0-2])$/;
const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const COMMA_SEPARATED_IDS_REGEX = /^\d+(?:\s*,\s*\d+)*$/;

function buildRecurringCloneMarker(sourceId: number, targetDate: string): string {
  return `${RECURRING_CLONE_MARKER_PREFIX}:${sourceId}:TARGET_DATE:${targetDate}`;
}

/**
 * Dedup key for a clone: source invoice id + TARGET MONTH (not the exact
 * target_date), so re-running the same month with a different day (02-01 vs
 * 02-05) finds the existing clone instead of creating a second one.
 */
function recurringCloneKey(sourceId: number | string, targetDate: string): string {
  return `${sourceId}:${targetDate.slice(0, 7)}`;
}

function extractRecurringCloneKeys(notes: string | null | undefined): string[] {
  return (notes?.match(RECURRING_CLONE_MARKER_RE) ?? []).map(marker => {
    const [, sourceId, , date] = marker.split(":");
    return recurringCloneKey(sourceId!, date!);
  });
}

/**
 * Replace (not accumulate) the recurring marker: markers inherited from the
 * source's own notes (it may itself be a clone) are stripped first, and a line
 * left empty only by that removal is dropped, so a monthly clone chain carries
 * exactly one marker — its own.
 */
function appendRecurringCloneMarker(notes: string | null | undefined, marker: string): string {
  const stripped = (notes ?? "")
    .split("\n")
    .flatMap(line => {
      const cleaned = line.replace(RECURRING_CLONE_MARKER_RE, "");
      return cleaned !== line && cleaned.trim() === "" ? [] : [cleaned];
    })
    .join("\n")
    .trimEnd();
  return stripped ? `${stripped}\n${marker}` : marker;
}

/** RIK's own reason for a refusal, already bounded and sandboxed by HttpClient. */
const upstreamReason = (error: unknown): { upstream_detail?: string } =>
  error instanceof HttpError && error.upstream_detail !== undefined ? { upstream_detail: error.upstream_detail } : {};

/**
 * Clone eligibility: only a live, CONFIRMED, ordinary INVOICE (type absent or
 * "INVOICE") is a recurring-billing source. A credit invoice, a draft/VOID
 * invoice or a deleted one must never be re-issued as a new receivable.
 * Returns the refusal reason, or undefined when eligible.
 */
function cloneIneligibility(invoice: SaleInvoice): string | undefined {
  if (invoice.is_deleted) return "Source invoice is deleted; only live CONFIRMED invoices are cloned";
  if (invoice.status !== "CONFIRMED") {
    return `Source invoice status is ${String(invoice.status)}; only CONFIRMED invoices are cloned`;
  }
  if (invoice.sale_invoice_type !== undefined && invoice.sale_invoice_type !== null && invoice.sale_invoice_type !== "INVOICE") {
    return `Source invoice type is ${String(invoice.sale_invoice_type)}; only ordinary INVOICE (not credit invoices) is cloned`;
  }
  return undefined;
}

/**
 * The exact create payload a recurring clone sends for `full` — the single
 * source for both the create call and the plan binding (its digest), so the
 * reviewed preview binds everything the clone would write: client, receivable
 * account + dimension, bank account, tax flags, notes and every item's
 * account/dimension, VAT rate/account, quantities and amounts.
 */
function buildRecurringClonePayload(
  full: SaleInvoice,
  targetDate: string,
  targetJournalDate: string,
  recurringMarker: string,
  number: SaleInvoiceNumber,
): CreateSaleInvoiceRequest {
  return {
    sale_invoice_type: full.sale_invoice_type,
    cl_templates_id: full.cl_templates_id,
    clients_id: full.clients_id,
    cl_countries_id: full.cl_countries_id,
    // The next free number of the default series, not the source's prefix: that series may be last year's.
    number_prefix: number.number_prefix ?? "",
    number_suffix: number.number_suffix,
    create_date: targetDate,
    journal_date: targetJournalDate,
    term_days: full.term_days,
    cl_currencies_id: full.cl_currencies_id,
    show_client_balance: full.show_client_balance,
    receivable_accounts_id: full.receivable_accounts_id,
    // The dimension belongs to the receivable account: copying the
    // account without it books to the wrong (or a rejected) sub-ledger.
    ...(full.receivable_accounts_dimensions_id != null ? { receivable_accounts_dimensions_id: full.receivable_accounts_dimensions_id } : {}),
    ...(full.bank_accounts_id != null ? { bank_accounts_id: full.bank_accounts_id } : {}),
    ...(full.payment_description != null ? { payment_description: full.payment_description } : {}),
    ...(full.subclients_id != null ? { subclients_id: full.subclients_id } : {}),
    ...(full.recipient_clients_id != null ? { recipient_clients_id: full.recipient_clients_id } : {}),
    ...(full.recipient_subclients_id != null ? { recipient_subclients_id: full.recipient_subclients_id } : {}),
    // Clone tax-critical invoice-level fields. Anything affecting VAT
    // treatment, legal narrative, or cross-border classification must
    // survive the clone — a stale value on a recurring invoice can
    // silently change how it's reported on KMD INF / VD.
    intra_community_supply: full.intra_community_supply,
    client_vat_no: full.client_vat_no,
    triangulation: full.triangulation,
    assembled_in_member_state: full.assembled_in_member_state,
    contract_number: full.contract_number,
    invoice_content_code: full.invoice_content_code,
    invoice_content_text: full.invoice_content_text,
    trade_secret: full.trade_secret,
    use_per_item_rounding: full.use_per_item_rounding,
    overdue_charge: full.overdue_charge,
    notes: tagNotes(appendRecurringCloneMarker(full.notes, recurringMarker)),
    items: prepareSaleInvoiceItemsForHeaderUpdate(full.items ?? []).map(item => ({
      products_id: item.products_id,
      cl_sale_articles_id: item.cl_sale_articles_id,
      sale_accounts_id: item.sale_accounts_id,
      sale_accounts_dimensions_id: item.sale_accounts_dimensions_id,
      custom_title: item.custom_title,
      amount: item.amount,
      unit: item.unit,
      unit_net_price: item.unit_net_price,
      total_net_price: item.total_net_price,
      vat_accounts_id: item.vat_accounts_id,
      vat_rate: item.vat_rate,
      discount_percent: item.discount_percent,
      discount_amount: item.discount_amount,
      projects_project_id: item.projects_project_id,
      projects_location_id: item.projects_location_id,
      projects_person_id: item.projects_person_id,
    })),
  };
}

/**
 * A source line whose VAT rate (above 0) is not in force on the clone's
 * invoice or journal date (a June 2025 22% line cloned into July 2025): the
 * refusal, else undefined. Copying it would charge the wrong output VAT.
 * Only that the rate exists on the date is checked, not that it applies to
 * the line's supply: a 9% accommodation line cloned past the move to 13%
 * still passes, because 9% is still in force for other supplies.
 */
function staleCloneVatRate(source: SaleInvoice, targetDate: string, targetJournalDate: string): string | undefined {
  for (const date of new Set([targetDate, targetJournalDate])) {
    const inForce = vatRatesInForceOn(date);
    const stale = (source.items ?? []).find(item => typeof item.vat_rate === "number" && item.vat_rate > 0 && !inForce.includes(item.vat_rate));
    if (stale) {
      return `Source invoice line VAT rate ${stale.vat_rate}% is not in force on ${date} (rates in force: ${inForce.map(rate => `${rate}%`).join(", ") || "none"}). ` +
        "Not cloned: create this month's invoice with the current rate.";
    }
  }
  return undefined;
}

/** Canonical SHA-256 of a clone's create payload (key order / undefined-insensitive). */
function recurringClonePayloadDigest(payload: CreateSaleInvoiceRequest, source: SaleInvoice): string {
  const totals = [source.net_price, source.vat5_price, source.vat9_price, source.vat20_price, source.gross_price];
  return createHash("sha256").update(canonicalPlanJson({ payload, totals })).digest("hex");
}

function assertCloneMatches(draft: SaleInvoice, source: SaleInvoice, expectedDigest: string, marker: string): void {
  // Use the same selection of writable fields as preview and creation. Keep
  // the actual notes (including the idempotency marker) and both actual dates.
  const actual = buildRecurringClonePayload(draft, draft.create_date, draft.journal_date, marker, draft);
  const buckets = ["vat5_price", "vat9_price", "vat20_price"] as const;
  if (draft.is_deleted || draft.status !== "PROJECT"
    || recurringClonePayloadDigest({ ...actual, notes: draft.notes }, source) !== expectedDigest
    || (["net_price", "gross_price"] as const).some(key => !Number.isFinite(source[key]) || draft[key] !== source[key])
    || buckets.some(key => !Number.isFinite(source[key] ?? 0) || (draft[key] ?? 0) !== (source[key] ?? 0))
    || Math.round(100 * (source.net_price! + buckets.reduce((sum, key) => sum + (source[key] ?? 0), 0))) !== Math.round(100 * source.gross_price!)
    || source.items?.some((line, i) => line.vat_amount !== draft.items?.[i]?.vat_amount)) {
    throw new Error("Clone details, totals or VAT differ from the approved invoice. Check the draft before confirming.");
  }
}

/**
 * The binding of a recurring DRY-RUN preview: one entry per row the preview
 * says WILL be created (source id + gross + type + the SHA-256 of the complete
 * clone create payload), sorted by id. Bound into the manage_sale_invoice plan
 * at prepare and recomputed at execute, so execute cannot create/confirm a
 * clone the approved preview never showed — nor one whose client, accounts,
 * dimensions, VAT or item lines changed since the review.
 */
export function recurringPreviewSourceBinding(preview: Record<string, unknown>): Array<Record<string, string | number | null>> {
  const rows = Array.isArray(preview.results) ? (preview.results as Array<Record<string, unknown>>) : [];
  return rows
    .filter(row => row.status === "would_create_draft" || row.status === "would_create_and_confirm")
    .map(row => ({
      source_id: typeof row.source_id === "number" ? row.source_id : null,
      gross_price: typeof row.gross_price === "number" ? row.gross_price : null,
      sale_invoice_type: typeof row.source_sale_invoice_type === "string" ? row.source_sale_invoice_type : null,
      clone_payload_sha256: typeof row.clone_payload_sha256 === "string" ? row.clone_payload_sha256 : null,
    }))
    .sort((a, b) => (a.source_id ?? 0) - (b.source_id ?? 0));
}

/** Why a preview gets no plan handle: no number could be proposed for its clones, and RIK requires one. */
export function recurringNumberRefusal(preview: RecurringInvoicePayload): Record<string, unknown> | undefined {
  const blocked = preview.results.find(row => row.status === INVOICE_NUMBER_REQUIRED);
  return blocked && {
    ...preview,
    note: "Nothing was written and there is no plan_handle.",
    error: `${String(blocked.error)} Set one active default invoice series in e-arveldaja and preview again, or create each invoice with its number (create_sale_invoice or manage_sale_invoice action='create'), ` +
      `dated in ${preview.target_date.slice(0, 7)} and with ${RECURRING_CLONE_MARKER_PREFIX}:<source_id>:TARGET_DATE:${preview.target_date} in its notes: without that text a later recurring run for this month copies the same source again.`,
  };
}

/** Recurring-clone parameters shared by the standalone tool and the guided-sales façade. */
export interface RecurringCloneParams {
  source_month: string;
  target_date: string;
  target_journal_date: string;
  invoice_ids?: string;
  auto_confirm?: boolean;
}

/**
 * Shared drift binding for standalone and guided recurring plans. The reviewed
 * dates, source selection and auto_confirm mode are bound alongside the exact
 * would-create source set and every clone payload digest. Omitted auto_confirm
 * equals false; changing it to true requires renewed approval. Re-listing at
 * execute must not silently add a source confirmed since review or replace
 * reviewed client/accounts/items with changed contents.
 */
export function recurringPlanArgs(params: RecurringCloneParams, sources: ReturnType<typeof recurringPreviewSourceBinding>): PlanRecord {
  return {
    action: "recurring",
    source_month: params.source_month,
    target_date: params.target_date,
    target_journal_date: params.target_journal_date,
    auto_confirm: params.auto_confirm === true,
    ...(params.invoice_ids !== undefined ? { invoice_ids: params.invoice_ids } : {}),
    sources,
  };
}

/**
 * Single source of truth for the recurring format validation. The standalone
 * `create_recurring_sale_invoices` tool enforces these on its Zod schema
 * (`.regex(...)` above), but the `manage_sale_invoice` action='recurring' façade
 * reaches the shared core via `parseRecurringParams`, which only type-checks —
 * so the façade MUST call this to reject malformed input (a bad `invoice_ids`
 * like "1oops" would otherwise `parseInt` to invoice 1; a bad `source_month`
 * → NaN dates; a noncanonical `target_date` → an unrediscoverable dedup marker)
 * BEFORE any clone/API read. Uses the shared strict calendar-date parser
 * (`src/strict-date.ts`) rather than a bare shape regex, so a syntactically
 * well-formed but non-existent calendar date (2026-02-29, 2026-02-31,
 * 2026-13-01, 2026-00-10) is rejected here too — the backend would otherwise
 * coerce it unpredictably. Returns an error message, or undefined when valid.
 */
export function validateRecurringParams(params: RecurringCloneParams): string | undefined {
  if (!parseStrictMonth(params.source_month)) return "source_month must be a real calendar month in YYYY-MM format.";
  if (!parseStrictDate(params.target_date)) return "target_date must be a real calendar date in YYYY-MM-DD format.";
  if (!parseStrictDate(params.target_journal_date)) return "target_journal_date must be a real calendar date in YYYY-MM-DD format.";
  if (params.invoice_ids !== undefined && !COMMA_SEPARATED_IDS_REGEX.test(params.invoice_ids)) {
    return "invoice_ids must be comma-separated numeric invoice IDs.";
  }
  return undefined;
}

/**
 * Single source of truth for the recurring sale-invoice clone. Clones
 * previous-month CONFIRMED sale invoices into DRAFT recurring invoices,
 * dedup-guarded by recurring-clone markers. Returns the MCP payload object
 * (mode + counts + per-source results, with carried-over client names sandbox
 * -wrapped). Used by BOTH `create_recurring_sale_invoices` and the
 * `manage_sale_invoice` action='recurring' entry point.
 */
export async function computeRecurringClone(
  api: ApiContext,
  params: RecurringCloneParams,
  options: {
    runtime?: RuntimeSafetyContext;
    dryRun: boolean;
    onlySourceIds?: ReadonlySet<number>;
    /** Reviewed clone-payload digests per source id: a source whose payload now differs is refused, never created. */
    expectedPayloadDigests?: ReadonlyMap<number, string>;
  },
): Promise<RecurringInvoicePayload> {
  const runtime = options.runtime;
  const run = async () => runtime
    ? saleCreateRecoveryFor(runtime).withLock(await saleLedgerScope(runtime, api),
      session => runRecurringClone(api, params, options, session))
    : runRecurringClone(api, params, options);
  if (options.dryRun) return run();
  const month = parseStrictDate(params.target_date) ? params.target_date.slice(0, 7) : "invalid";
  return withOwnedFileLock(join(getGlobalConfigDir(), "sale-recovery", `recurring-${month}.lock`),
    run);
}

async function runRecurringClone(
  api: ApiContext, params: RecurringCloneParams, options: Parameters<typeof computeRecurringClone>[2], session?: SaleCreateRecoverySession,
): Promise<RecurringInvoicePayload> {
      // Belt-and-suspenders: never clone from an unvalidated shape. The
      // standalone tool passes Zod-validated input so this never trips there
      // (output stays identical); the façade validates and rejects earlier, so
      // this only guards a future direct caller of the shared core.
      const coreValidationError = validateRecurringParams(params);
      if (coreValidationError) throw new Error(`Invalid recurring parameters: ${coreValidationError}`);
      const { source_month, target_date, target_journal_date, invoice_ids, auto_confirm } = params;
      const isDryRun = options.dryRun;
      // Uncached also for the preview: the list decides the proposed numbers.
      api.saleInvoices.invalidateListCache();
      const allSales = await api.saleInvoices.listAll();
      const sourceFrom = `${source_month}-01`;
      const sourceLastDay = getMonthLastDay(source_month);
      const sourceTo = `${source_month}-${String(sourceLastDay).padStart(2, "0")}`;
      const targetMonth = target_date.slice(0, 7);
      const existingCloneMarkers = new Map<string, { id?: number; number?: string }>();

      for (const invoice of allSales) {
        if (invoice.is_deleted || typeof invoice.create_date !== "string" || invoice.create_date.slice(0, 7) !== targetMonth) continue;
        for (const key of extractRecurringCloneKeys(invoice.notes)) {
          existingCloneMarkers.set(key, { id: invoice.id, number: invoice.number });
        }
      }

      // Explicit invoice_ids are only id stubs here: each is fetched once in
      // the loop below (per-row error on a failed read) and checked for clone
      // eligibility there, so one bad id never crashes the whole run.
      let sourceInvoices: Array<Pick<SaleInvoice, "id" | "number" | "client_name">>;
      if (invoice_ids) {
        sourceInvoices = invoice_ids.split(",").map(s => ({ id: parseInt(s.trim(), 10) }));
      } else {
        sourceInvoices = allSales.filter((inv: SaleInvoice) =>
          cloneIneligibility(inv) === undefined &&
          inv.create_date >= sourceFrom && inv.create_date <= sourceTo
        );
      }
      if (options.onlySourceIds) {
        const allowed = options.onlySourceIds;
        sourceInvoices = sourceInvoices.filter(inv => inv.id !== undefined && allowed.has(inv.id));
      }

      const results: Array<Record<string, unknown> & { status: string }> = [];
      let numbering: NextInvoiceNumbers | undefined;
      let numbered = 0;
      // A number that a failed copy left free: later copies stop, so invoice numbers get no gap.
      let unusedNumber: string | undefined;

      for (const [sourceIndex, source] of sourceInvoices.entries()) {
        if (!isDryRun && stopBeforeNextItem(sourceInvoices.length - sourceIndex, "invoices")) break;
        if (!source.id) {
          results.push({
            source_number: source.number,
            client: wrapUntrustedOcr(source.client_name ?? undefined),
            status: "error",
            error: "Source invoice is missing an ID",
          });
          continue;
        }

        const recurringMarker = buildRecurringCloneMarker(source.id, target_date);
        const cloneKey = recurringCloneKey(source.id, target_date);
        const pending = session?.findPending(saleCreateIntent({ create_date: target_date }, cloneKey));
        if (pending?.intent.recurringKey === cloneKey) {
          results.push({ source_id: source.id, status: "indeterminate", retry: "never", mutation_may_have_occurred: true,
            recovery: pending.publicContext, existing_id: existingCloneMarkers.get(cloneKey)?.id,
            error: `Previous clone may exist. Check the target month, including drafts, before another create. ${saleCreateRecoveryRoute()}` });
          continue;
        }
        const existingClone = existingCloneMarkers.get(cloneKey);
        if (existingClone) {
          results.push({
            source_id: source.id,
            source_number: source.number,
            client: wrapUntrustedOcr(source.client_name ?? undefined),
            existing_id: existingClone.id,
            existing_number: existingClone.number,
            status: isDryRun ? "would_skip_existing" : "skipped_existing",
          });
          continue;
        }

        // This read sits OUTSIDE the create/confirm try below, so a transient
        // upstream failure here used to throw past the handler and discard the
        // whole `results` array — including clones already created and
        // registered earlier in this loop. Those ledger entries would exist
        // with nothing in the response mentioning them, and the consume-once
        // plan handle would already be burned. Degrade to a per-row error the
        // same way the create/confirm failures do.
        let full: Awaited<ReturnType<typeof api.saleInvoices.get>>;
        try {
          full = await api.saleInvoices.get(source.id);
        } catch (err: unknown) {
          results.push({
            source_id: source.id,
            source_number: source.number,
            client: wrapUntrustedOcr(source.client_name ?? undefined),
            status: "error",
            error: wrapUntrustedOcr(err instanceof Error ? err.message : String(err)),
            ...upstreamReason(err),
          });
          continue;
        }
        const sourceFacts = {
          source_id: source.id,
          source_number: source.number ?? full.number,
          client: wrapUntrustedOcr(full.client_name ?? undefined),
          source_status: full.status,
          source_sale_invoice_type: full.sale_invoice_type,
          source_create_date: full.create_date,
          cl_currencies_id: full.cl_currencies_id,
          ...(invoice_ids && (typeof full.create_date !== "string" || full.create_date < sourceFrom || full.create_date > sourceTo)
            ? { warning: `Source invoice date ${String(full.create_date)} is outside source_month ${source_month}` }
            : {}),
        };
        const ineligible = cloneIneligibility(full);
        if (ineligible) {
          results.push({ ...sourceFacts, status: "error", error: ineligible });
          continue;
        }
        if (!full.items || full.items.length === 0) {
          results.push({
            ...sourceFacts,
            status: "error",
            error: "Source invoice has no items to clone",
          });
          continue;
        }

        if (!full.cl_currencies_id) {
          results.push({ ...sourceFacts, status: "error", error: "Source invoice has no currency, so its amount cannot be approved. Not cloned" });
          continue;
        }

        const staleRate = staleCloneVatRate(full, target_date, target_journal_date);
        if (staleRate !== undefined) {
          results.push({ ...sourceFacts, status: "error", error: staleRate });
          continue;
        }

        numbering ??= await nextInvoiceNumbers(api, allSales);
        const number: SaleInvoiceNumber = numbering.ok
          ? { number_prefix: numbering.number_prefix, number_suffix: numbering.suffix(numbered) } : { number_suffix: "" };
        let clonePayload;
        try { clonePayload = buildRecurringClonePayload(full, target_date, target_journal_date, recurringMarker, number); }
        catch {
          results.push({ ...sourceFacts, status: "error", error: "Cannot reproduce source discounts. Review the invoice lines manually." });
          continue;
        }
        const clonePayloadDigest = recurringClonePayloadDigest(clonePayload, full);
        const intent = { ...saleCreateIntent({ ...clonePayload, net_price: full.net_price, gross_price: full.gross_price } as unknown as PlanRecord, cloneKey),
          number: saleInvoiceNumber(number) };
        const held = session && heldSaleCreate(session, intent, allSales);
        if (held) {
          results.push({ ...sourceFacts, status: "indeterminate", retry: "never", mutation_may_have_occurred: true,
            recovery: held.publicContext, error: "An earlier sale invoice may exist. Check the client and resolve the previous create before re-previewing." });
          continue;
        }
        if (!numbering.ok) {
          results.push({ ...sourceFacts, items_count: full.items.length, gross_price: full.gross_price, status: INVOICE_NUMBER_REQUIRED, error: numbering.error });
          continue;
        }
        if (unusedNumber !== undefined) {
          results.push({ ...sourceFacts, status: "error",
            error: `Not attempted: number ${unusedNumber} was not used by the copy before it, so this copy would leave a gap. Preview again to continue.` });
          continue;
        }
        numbered++;
        if (!isDryRun) unusedNumber = saleInvoiceNumber(number);
        if (isDryRun) {
          results.push({
            ...sourceFacts,
            items_count: full.items.length,
            gross_price: full.gross_price,
            proposed_number: saleInvoiceNumber(number),
            clone_payload_sha256: clonePayloadDigest,
            // Distinguish the exact execution effect on EACH row so the approval
            // card never says "draft" for a row that auto_confirm will register.
            status: auto_confirm ? "would_create_and_confirm" : "would_create_draft",
          });
          existingCloneMarkers.set(cloneKey, {});
          continue;
        }

        const expectedDigest = options.expectedPayloadDigests?.get(source.id);
        if (options.expectedPayloadDigests && expectedDigest !== clonePayloadDigest) {
          results.push({
            ...sourceFacts,
            status: "error",
            error: "plan_drift: the clone payload no longer matches the reviewed preview; nothing was created for this source",
          });
          continue;
        }

        // Re-check live right before the write: a clone created elsewhere
        // (UI, another process) since the list read above must not be duplicated.
        // A failed re-read degrades to a per-row error (nothing created for this
        // source) so earlier rows' created clones stay in the response.
        let liveSales: SaleInvoice[];
        let liveClone: Awaited<ReturnType<typeof api.saleInvoices.listAll>>[number] | undefined;
        try {
          api.saleInvoices.invalidateListCache();
          liveSales = await api.saleInvoices.listAll();
          liveClone = liveSales.find(invoice =>
            !invoice.is_deleted && typeof invoice.create_date === "string" && invoice.create_date.slice(0, 7) === targetMonth &&
            extractRecurringCloneKeys(invoice.notes).includes(cloneKey));
        } catch (err: unknown) {
          results.push({
            ...sourceFacts,
            status: "error",
            error: wrapUntrustedOcr(`Live duplicate re-check failed; nothing was created for this source: ${err instanceof Error ? err.message : String(err)}`),
          });
          continue;
        }
        if (liveClone) {
          results.push({
            ...sourceFacts,
            existing_id: liveClone.id,
            existing_number: liveClone.number,
            status: "skipped_existing",
          });
          continue;
        }

        if (invoiceNumberPassed(liveSales, number)) {
          results.push({ ...sourceFacts, status: "error",
            error: `plan_drift: the reviewed number ${saleInvoiceNumber(number)} is no longer the next free one; nothing was created for this source. Preview again.` });
          continue;
        }

        try {
          // An edit can target the new id as soon as the clone becomes visible.
          const review = auto_confirm ? captureSaleReview(options.runtime) : undefined;
          const posted = await postSaleWithRecovery(api, clonePayload, intent, liveSales, session);
          // Created, or possibly created: the number counts as used.
          unusedNumber = undefined;
          if (!posted.result) {
            if (posted.attempted) logAudit({ tool: "create_recurring_sale_invoices", action: "MUTATION_INDETERMINATE", entity_type: "sale_invoice",
              summary: "Recurring invoice create outcome unknown", details: { source_id: source.id, target_date, marker: posted.recovery?.marker } });
            results.push({ ...sourceFacts, status: "indeterminate", retry: "never", mutation_may_have_occurred: true,
              recovery: posted.recovery, error: `Check the target month for a persisted draft. Do not retry manually. ${saleCreateRecoveryRoute()}` });
            continue;
          }
          const result = posted.result;
          existingCloneMarkers.set(cloneKey, { id: result.created_object_id });
          logAudit({
            tool: "create_recurring_sale_invoices", action: "CREATED", entity_type: "sale_invoice",
            entity_id: result.created_object_id,
            summary: `Cloned sale invoice from #${source.id} (${full.client_name}) for ${target_date}`,
            details: { source_id: source.id, source_number: source.number, client_name: full.client_name, date: target_date, total_gross: full.gross_price },
          });

          let confirmed = false;
          let confirmError: string | undefined;
          let confirmReason: ReturnType<typeof upstreamReason> = {};
          let status = "created";
          let confirming = false;
          let uncertainConfirm = false;
          if (auto_confirm && result.created_object_id) {
            try {
              const id = result.created_object_id;
              await withSaleInvoiceLock(id, async () => {
                api.saleInvoices.invalidateListCache();
                const draft = await api.saleInvoices.get(id);
                if (draft?.id !== id) throw new Error("The new sale invoice could not be verified.");
                assertCloneMatches(draft, full, clonePayloadDigest, recurringMarker);
                if (!review) throw new Error("An update was in progress. Review the created draft before confirming.");
                review.beforeSend();
                confirming = true;
                await api.saleInvoices.confirm(id, { beforeSend: review.beforeSend });
              });
              confirmed = true;
              status = "confirmed";
              logAudit({
                tool: "clone_sale_invoice", action: "CONFIRMED", entity_type: "sale_invoice",
                entity_id: result.created_object_id,
                summary: `Confirmed cloned sale invoice #${result.created_object_id} (${full.client_name}) for ${target_date}`,
                details: { source_id: source.id, client_name: full.client_name, date: target_date },
              });
            } catch (err: unknown) {
              uncertainConfirm = confirming && classifyMutationFailure(err) === "indeterminate";
              if (uncertainConfirm) logAudit({ tool: "create_recurring_sale_invoices", action: "MUTATION_INDETERMINATE", entity_type: "sale_invoice",
                entity_id: result.created_object_id, summary: "Recurring invoice confirmation outcome unknown", details: { source_id: source.id } });
              confirmReason = upstreamReason(err);
              confirmError = wrapUntrustedOcr(err instanceof Error ? err.message : String(err));
              status = "confirm_error";
            }
          }

          results.push({
            ...sourceFacts,
            created_id: result.created_object_id,
            number: saleInvoiceNumber(number),
            confirmed,
            ...(uncertainConfirm ? { mutation_may_have_occurred: true, retry: "never", next_action: "Read this invoice before any further confirmation." } : {}),
            ...(confirmError ? { confirm_error: confirmError, ...confirmReason } : {}),
            status,
          });
        } catch (err: unknown) {
          results.push({
            source_id: source.id,
            source_number: source.number,
            client: wrapUntrustedOcr(source.client_name ?? undefined),
            status: "error",
            error: wrapUntrustedOcr(err instanceof Error ? err.message : String(err)),
            ...upstreamReason(err),
          });
        }
      }

      const createdCount = results.filter(r => ["created", "confirmed", "confirm_error"].includes(r.status)).length;
      const confirmedCount = results.filter(r => r.status === "confirmed").length;
      const skippedExistingCount = results.filter(r => r.status === "skipped_existing").length;
      const indeterminate = results.filter(r => r.status === "indeterminate").length;
      const createErrorsCount = results.filter(r => r.status === "error").length;
      const confirmErrorsCount = results.filter(r => r.status === "confirm_error").length;
      const wouldCreateCount = results.filter(r => r.status === "would_create_draft" || r.status === "would_create_and_confirm").length;
      const wouldSkipExistingCount = results.filter(r => r.status === "would_skip_existing").length;

      // The execution effect is EXPLICIT and identical between preview and
      // execute so an operator approving a DRAFT-only preview can never be handed
      // a register-on-create effect. auto_confirm is normalized to a canonical
      // boolean; every would-created clone is also confirmed when it is true, so
      // would_confirm == would_create in the create_and_confirm effect.
      const autoConfirmEffective = auto_confirm === true;
      const yearWarnings = numbering?.ok && numbered > 0 ? invoiceNumberYearWarnings(numbering.number_prefix, target_date) : [];
      const executionEffect = autoConfirmEffective ? "create_and_confirm" : "create_drafts";

      return {
        mode: isDryRun ? "DRY_RUN" : "EXECUTED",
        execution_effect: executionEffect,
        auto_confirm: autoConfirmEffective,
        source_month,
        target_date,
        source_count: sourceInvoices.length,
        would_create: isDryRun ? wouldCreateCount : undefined,
        would_confirm: isDryRun ? (autoConfirmEffective ? wouldCreateCount : 0) : undefined,
        would_skip_existing: isDryRun ? wouldSkipExistingCount : undefined,
        created: isDryRun ? undefined : createdCount,
        confirmed: isDryRun ? undefined : confirmedCount,
        skipped_existing: isDryRun ? undefined : skippedExistingCount,
        errors: isDryRun ? undefined : createErrorsCount + confirmErrorsCount + indeterminate,
        ...(indeterminate ? { indeterminate, mutation_may_have_occurred: true } : {}),
        create_errors: isDryRun ? undefined : createErrorsCount,
        confirm_errors: isDryRun ? undefined : confirmErrorsCount,
        results,
        ...(yearWarnings.length > 0 ? { warnings: yearWarnings } : {}),
        ...(isDryRun && {
          note: autoConfirmEffective
            ? "Preview only. Show the owner each gross_price with its currency (cl_currencies_id). auto_confirm=true: on execute each clone is CREATED and immediately REGISTERED (confirmed) — it enters the ledger as a booked receivable, NOT an editable draft. Only execute after owner approval, using the reviewed plan_handle."
            : "Preview only. Show the owner each gross_price with its currency (cl_currencies_id). Each clone is created as an editable DRAFT (not registered). Only execute after owner approval, using the reviewed plan_handle.",
        }),
      };
}

export function registerRecurringInvoiceTools(server: McpServer, api: ApiContext, runtimeSafetyContext: RuntimeSafetyContext): void {

  registerTool(server, "create_recurring_sale_invoices",
    "Clone previous-month confirmed sale invoices. dry_run=true (default) previews the exact batch and returns a single-use plan_handle. After owner approval, execute with dry_run=false, that handle and unchanged arguments. Changed source invoices or batch require a fresh preview. Default creates DRAFTs; auto_confirm=true immediately registers them. Each copy gets the next free number of the default invoice series; the preview shows it as proposed_number.",
    {
      source_month: z.string().regex(MONTH_REGEX, "Expected YYYY-MM").describe("Source month to copy from (YYYY-MM)"),
      target_date: z.string().regex(ISO_DATE_REGEX, "Expected YYYY-MM-DD").refine(isStrictDate, "Expected a real calendar date (canonical YYYY-MM-DD)").describe("New invoice date (YYYY-MM-DD)"),
      target_journal_date: z.string().regex(ISO_DATE_REGEX, "Expected YYYY-MM-DD").refine(isStrictDate, "Expected a real calendar date (canonical YYYY-MM-DD)").describe("New turnover date (YYYY-MM-DD)"),
      invoice_ids: z.string().regex(COMMA_SEPARATED_IDS_REGEX, "Expected comma-separated numeric invoice IDs").optional().describe("Comma-separated source invoice IDs to copy (default: all confirmed from source month)"),
      auto_confirm: z.boolean().optional().describe("Confirm created invoices (default false)"),
      dry_run: z.boolean().optional().describe("Preview without creating invoices (default true)"),
      plan_handle: z.string().optional().describe("Single-use handle from the owner-approved preview; required with dry_run=false"),
    },
    { ...batch, title: "Create Recurring Sale Invoices" },
    async ({ source_month, target_date, target_journal_date, invoice_ids, auto_confirm, dry_run, plan_handle }) => {
      const params = { source_month, target_date, target_journal_date, invoice_ids, auto_confirm };
      const refuse = (code: string, message: string) => toolError({ error_code: code, error: message, note: "Nothing was written." });
      if (dry_run !== false) {
        const preview = await computeRecurringClone(api, params, { runtime: runtimeSafetyContext, dryRun: true });
        const refusal = recurringNumberRefusal(preview);
        if (refusal) return toolError({ ...refusal, error_code: INVOICE_NUMBER_REQUIRED });
        const sources = recurringPreviewSourceBinding(preview);
        const normalizedArgs = recurringPlanArgs(params, sources);
        const planHandle = runtimeSafetyContext.planStore.issue(RECURRING_PLAN_DOMAIN, {
          normalizedArgs,
          sourceIdentities: sources,
          liveSnapshot: normalizedArgs,
          commands: [{ id: "recurring-sale-invoices", category: "sale_invoice_recurring", reviewProjection: normalizedArgs }],
          counts: {}, totals: {}, exclusions: [], reviews: [], privatePayload: normalizedArgs,
        });
        const payload: RecurringInvoicePayload = { ...preview, plan_handle: planHandle };
        return { content: [{ type: "text", text: toMcpJson(payload) }] };
      }
      if (!plan_handle) return refuse("plan_handle_required", "dry_run=false requires the plan_handle from an owner-approved preview.");
      let plan;
      try {
        plan = runtimeSafetyContext.planStore.consume(plan_handle, RECURRING_PLAN_DOMAIN);
      } catch (error) {
        return refuse((error as { code?: string }).code ?? "plan_handle_invalid", "The reviewed recurring-invoice plan could not be consumed.");
      }
      // Match the guided-sales gate: re-read the complete would-create set,
      // then restrict the write pass to the reviewed IDs and payload digests.
      const freshPreview = await computeRecurringClone(api, params, { runtime: runtimeSafetyContext, dryRun: true });
      const sources = recurringPreviewSourceBinding(freshPreview);
      if (canonicalPlanJson(plan.normalizedArgs) !== canonicalPlanJson(recurringPlanArgs(params, sources))) {
        return refuse("plan_drift", "The source invoices, clone payloads or arguments changed. Review a fresh recurring-invoice preview.");
      }
      const payload: RecurringInvoicePayload = await computeRecurringClone(api, params, {
        runtime: runtimeSafetyContext, dryRun: false,
        onlySourceIds: new Set(sources.flatMap(row => typeof row.source_id === "number" ? [row.source_id] : [])),
        expectedPayloadDigests: new Map(sources.flatMap(row =>
          typeof row.source_id === "number" && typeof row.clone_payload_sha256 === "string" ? [[row.source_id, row.clone_payload_sha256] as const] : [])),
      });
      return { content: [{ type: "text", text: toMcpJson(payload) }] };
    }
  );
}
