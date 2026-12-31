import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { registerTool } from "../../mcp-compat.js";
import { toMcpJson } from "../../mcp-json.js";
import { desandboxAllStrings, renderExternalEntity } from "../../external-text-renderer.js";
import { readOnly, create, mutate, destructive } from "../../annotations.js";
import { logAudit } from "../../audit-log.js";
import { createWithFollowUpAudit } from "../../documents/purchase-creation-audit.js";
import { toolError } from "../../tool-error.js";
import { decodeInvoiceStatusCritical } from "../../api/critical-codecs.js";
import { toolResponse } from "../../tool-response.js";
import { lifecycleHandler } from "./lifecycle-handler.js";
import { DEFAULT_LIABILITY_ACCOUNT } from "../../accounting-defaults.js";
import { numericPurchaseDraft, purchaseItemNet } from "../../purchase-invoice-readback-numbers.js";
import { applyListView, viewParam } from "../../list-views.js";
import {
  applyPurchaseItemStructuralDefaults,
  applyPurchaseVatDefaultsAndValidateDimensions,
  getPurchaseArticlesWithVat,
  hasVatAccountFields,
  refuseNonVatItemsWithVatFields,
} from "../purchase-vat-defaults.js";
import { purchaseBaseAmountAgrees, purchaseBaseEditAgrees, reverseChargeRegisterRefusal } from "../../purchase-invoice-policy.js";
import type { CreatePurchaseInvoiceData, PurchaseInvoiceItem } from "../../types/api.js";
import {
  PurchaseInvoiceTotalsCorrectionError,
  PurchaseInvoiceDraftVerificationError,
  purchaseItemsAllZeroPriceRefusal,
  type PurchaseInvoiceTotalsCorrectionPreview,
} from "../../api/purchase-invoices.api.js";
import type { ApiContext } from "./shared.js";
import type { RuntimeSafetyContext } from "../../runtime-safety-context.js";
import { checkInvoiceEcbRate, creationRateCheckInput, ecbRateCheckFields, type EcbRateDeviation } from "../../fx/invoice-rate-check.js";
import { PURCHASE_INVOICE_PDF_CONFIRM_DOMAIN, issuePurchaseInvoiceConfirmPlan, planConfirmDuplicateBinding, type ConfirmPlanDuplicateBinding } from "../../purchase-invoice-confirm-plan.js";
import { draftFingerprint } from "../../purchase-invoice-draft-fingerprint.js";
import { PlanStoreError } from "../../plan-store.js";
import {
  planConfirmDuplicateRefusal,
  purchaseIntakeDuplicateRefusal,
  scanPurchaseIntakeDuplicates,
  withPurchaseInvoiceLock,
  type PlanConfirmDuplicateRefusal,
} from "../../documents/purchase-invoice-lock.js";
import { einvoiceSupplierSignal, einvoiceSupplierWarning, type EinvoiceSupplierSignal } from "../../documents/einvoice-supplier.js";
import { isCompanyVatRegistered, PurchaseVatHistoricalReviewError } from "../../company-vat-status.js";
import { isStrictDate } from "../../strict-date.js";
import {
  coerceId,
  idParam,
  invoiceListFilterParams,
  isoDateString,
  jsonObjectArrayInput,
  jsonObjectInput,
  pageParam,
  parseJsonObject,
  parsePurchaseInvoiceItems,
  tagNotes,
  validateUpdateFields,
} from "./shared.js";

const purchaseInvoiceTotalsCorrectionApprovalSchema = z.object({
  invoice_id: z.number().int().positive(),
  is_vat_registered: z.boolean(),
  current_vat_price: z.number().nullable(),
  current_gross_price: z.number().nullable(),
  proposed_vat_price: z.number(),
  proposed_gross_price: z.number(),
  correction_required: z.boolean(),
  approval_digest: z.string().regex(/^[0-9a-f]{64}$/),
}).strict();

const allowDuplicateInvoiceNumberParam = z.boolean().optional().describe(
  "Explicit acknowledgement that the supplier reuses this invoice number (e.g. across years): an existing live invoice with the same supplier and number becomes a warning instead of a refusal (default false: refuse).",
);

/**
 * create_purchase_invoice / confirm_purchase_invoice refusal when the intake duplicate scan finds a live duplicate.
 * A plan-handle confirmation may also refuse `duplicate_acknowledgement_mismatch` and return a fresh `confirm_plan`.
 */
export type PurchaseInvoiceDuplicateRefusalPayload = PlanConfirmDuplicateRefusal & {
  mutation_occurred?: false;
  /** Plan-handle confirmation: the kept, unregistered draft. */
  created_invoice_id?: number;
  automatic_retry_forbidden?: true;
};

/** create_purchase_invoice success payload. */
export type CreatePurchaseInvoicePayload = {
  ok: true;
  action: "created";
  entity: "purchase_invoice";
  id: number;
  message: string;
  /** Live invoices of the same supplier passed under allow_duplicate_invoice_number. */
  duplicate_override_invoice_ids?: number[];
  /** Advisory warnings (currently the e-invoice supplier line). */
  warnings?: string[];
  /** Advisory: the supplier's recent invoices came in as e-invoices; ask the owner before confirming (never blocks). */
  einvoice_supplier?: EinvoiceSupplierSignal;
  /** Advisory: the invoice's currency_rate is off the ECB rate of the invoice date (never applied). */
  ecb_rate_check?: EcbRateDeviation;
  /** The ECB check was skipped (e.g. ECB unreachable); the invoice was created all the same. */
  ecb_rate_note?: string;
  raw: unknown;
};

const historicalVatReviewParam = z.boolean().optional().describe(
  "Only after owner review of a purchase dated before full VAT registration: false = no input-VAT deduction (non-deductible rows required); true = owner approved a statutory deduction exception. Omit to hold for review.",
);

function totalsCorrectionToolError(error: PurchaseInvoiceTotalsCorrectionError) {
  return toolError({
    category: "purchase_invoice_totals_correction",
    code: error.code,
    error: error.message,
    next_action: error.nextAction,
  });
}

export function registerPurchaseInvoiceTools(server: McpServer, api: ApiContext, runtimeSafetyContext?: RuntimeSafetyContext): void {
  // =====================
  // PURCHASE INVOICES
  // =====================

  registerTool(server, "list_purchase_invoices",
    "List purchase invoices. Paginated, with server-side filters (date range, status, payment status, supplier) applied by the API. Keep the default brief view to find rows, then get_purchase_invoice for the few that matter; view='full' returns every field of every row and long lists get cut off.",
    { ...pageParam.shape, ...viewParam, ...invoiceListFilterParams({ dateLabel: "invoice date", clientLabel: "supplier" }) },
    { ...readOnly, title: "List Purchase Invoices" }, async ({ view, date_from, date_to, ...listParams }) => {
    // Public params are canonical date_from/date_to; the API expects start_date/end_date.
    const result = await api.purchaseInvoices.list({
      ...listParams,
      ...(date_from !== undefined && { start_date: date_from }),
      ...(date_to !== undefined && { end_date: date_to }),
    });
    const compact = { ...result, items: renderExternalEntity("purchase_invoice", applyListView("purchase_invoice", result.items, view)) };
    return { content: [{ type: "text", text: toMcpJson(compact) }] };
  });

  registerTool(server, "get_purchase_invoice", "Get a purchase invoice by ID", idParam.shape, { ...readOnly, title: "Get Purchase Invoice" }, async ({ id }) => {
    const result = await api.purchaseInvoices.get(id);
    return { content: [{ type: "text", text: toMcpJson(renderExternalEntity("purchase_invoice", result)) }] };
  });

  registerTool(server, "create_purchase_invoice",
    "Create a draft purchase invoice. Refuses a live duplicate of the same supplier (same number, or same gross within 7 days under another number). For a travel ticket, check for existing bookings and ask the owner to confirm the company paid before using this manual tool. Purchases before full VAT registration require explicit owner review of historical deduction. Direct-call contract: pass exact invoice vat_price/gross_price; non-EUR requires cl_currencies_id + currency_rate = the ECB rate of the invoice date (foreign units per 1 EUR, e.g. USD 1.08), never the bank's or Wise's rate; a rate off ECB is reported.",
    {
      clients_id: coerceId.describe("Supplier client ID"),
      client_name: z.string().describe("Supplier name"),
      number: z.string().describe("Invoice number"),
      create_date: isoDateString("Invoice date (YYYY-MM-DD)"),
      journal_date: isoDateString("Turnover date (YYYY-MM-DD)"),
      term_days: z.number().describe("Payment term in days"),
      vat_price: z.number().describe("Total VAT amount from original invoice (EXACT, for payment matching). Required — confirm_purchase_invoice fails without it."),
      gross_price: z.number().describe("Total gross amount from original invoice (EXACT, for payment matching). Required — confirm_purchase_invoice fails without it."),
      cl_currencies_id: z.string().optional().describe("Currency (default EUR)"),
      currency_rate: z.number().positive().optional().describe("Exchange rate as foreign currency units per 1 EUR (ECB convention, e.g. USD 1.08; EUR = amount / rate). Required when cl_currencies_id != EUR."),
      base_net_price: z.number().optional().describe("EUR equivalent of net_price; auto-derived from currency_rate when omitted."),
      base_vat_price: z.number().optional().describe("EUR equivalent of vat_price; auto-derived from currency_rate when omitted."),
      base_gross_price: z.number().optional().describe("EUR equivalent of gross_price at currency_rate; auto-derived when omitted."),
      liability_accounts_id: z.number().optional().describe("Liability account (default 2310)"),
      items: jsonObjectArrayInput.describe(
        "Items [{custom_title, cl_purchase_articles_id, purchase_accounts_id, purchase_accounts_dimensions_id?, total_net_price, amount, vat_rate_dropdown?, vat_accounts_id?, vat_accounts_dimensions_id?, cl_vat_articles_id?, project_no_vat_gross_price?, cl_fringe_benefits_id?}]. purchase_accounts_dimensions_id is REQUIRED when the expense account has dimensions; same for vat_accounts_dimensions_id on dimensioned VAT accounts. Non-VAT EUR invoices may post VAT to the same cost account/dimension with article 11 and one document rate."
      ),
      notes: z.string().optional().describe("Notes"),
      bank_ref_number: z.string().optional().describe("Payment reference number"),
      bank_account_no: z.string().optional().describe("Supplier bank account"),
      pre_registration_vat_deduction_approved: historicalVatReviewParam,
      allow_duplicate_invoice_number: allowDuplicateInvoiceNumberParam,
    }, { ...create, title: "Create Purchase Invoice" }, async (rawParams) => {
      // Strip any sandbox markers round-tripped from a wrapped read off EVERY field
      // (client name, number, bank refs, notes, item titles) so no marker is
      // persisted to the invoice or the audit log regardless of which field it lands in.
      const params = desandboxAllStrings(rawParams);
      const client_name = params.client_name;
      let isVatReg: boolean;
      try {
        isVatReg = await isCompanyVatRegistered(api, {
          purchaseDate: params.create_date, freshVatInfo: true,
          preRegistrationVatDeductionApproved: params.pre_registration_vat_deduction_approved,
        });
      } catch (error) {
        if (error instanceof PurchaseVatHistoricalReviewError) return toolError(error);
        throw error;
      }
      // Parse items from the RAW payload, THEN deep-clean the parsed objects: if
      // items arrives as a JSON string, stripping it before parse would leave the
      // wrapper's framing newlines inside a nested title. Parse-then-clean unwraps.
      const rawItems = desandboxAllStrings(parsePurchaseInvoiceItems(rawParams.items));
      const nonVatRefusal = refuseNonVatItemsWithVatFields(isVatReg, rawItems);
      if (nonVatRefusal) return nonVatRefusal;

      const purchaseArticles = await getPurchaseArticlesWithVat(api);
      // Validate dimension requirements before hitting the API
      const { items, dimErrors, accounts } = await applyPurchaseVatDefaultsAndValidateDimensions(
        api, purchaseArticles, rawItems, isVatReg, { allowNonDeductible: true, grossPrice: params.gross_price },
      );
      if (dimErrors.length > 0) {
        return toolError({ error: "Account validation failed", details: dimErrors });
      }
      const zeroPrice = purchaseItemsAllZeroPriceRefusal(items);
      if (zeroPrice) {
        return toolError({
          error: zeroPrice.message,
          code: zeroPrice.code,
          next_action: "Give at least one item a nonzero price (a +x / -x pair of rows with gross 0 is accepted), or do not book this document as a purchase invoice.",
        });
      }

      const currencyCode = (params.cl_currencies_id ?? "EUR").toUpperCase();
      if (currencyCode !== "EUR" && (params.currency_rate === undefined || params.currency_rate === null)) {
        return toolError({
          error: `currency_rate is required when cl_currencies_id="${currencyCode}". Pass the ECB rate of the invoice date as ${currencyCode} per 1 EUR (not the bank's or Wise's rate; bank reconciliation books the difference to the EUR paid).`,
        });
      }

      const created = await withPurchaseInvoiceLock(api, async () => {
      const invoiceData: CreatePurchaseInvoiceData = {
        clients_id: params.clients_id,
        client_name,
        number: params.number,
        create_date: params.create_date,
        journal_date: params.journal_date,
        term_days: params.term_days,
        cl_currencies_id: currencyCode,
        currency_rate: params.currency_rate,
        base_net_price: params.base_net_price,
        base_vat_price: params.base_vat_price,
        base_gross_price: params.base_gross_price,
        liability_accounts_id: params.liability_accounts_id ?? DEFAULT_LIABILITY_ACCOUNT,
        bank_ref_number: params.bank_ref_number,
        bank_account_no: params.bank_account_no,
        notes: tagNotes(params.notes),
        items,
      };
      // Same live-duplicate scan as every other purchase intake writer, under
      // the intake lock, uncached, immediately before the create.
      const duplicates = await scanPurchaseIntakeDuplicates(api, {
        supplierClientId: params.clients_id, invoiceNumber: params.number,
        grossPrice: params.gross_price, invoiceDate: params.create_date, currency: currencyCode, zeroGrossIsValue: true,
      });
      const duplicateRefusal = purchaseIntakeDuplicateRefusal(duplicates, params.allow_duplicate_invoice_number);
      if (duplicateRefusal) return { refusal: toolError(duplicateRefusal satisfies PurchaseInvoiceDuplicateRefusalPayload) };
      const overrideIds = duplicates.invoiceIds;
      const result = await createWithFollowUpAudit(api.purchaseInvoices, "create_purchase_invoice",
        invoiceData,
        params.vat_price,
        params.gross_price,
        isVatReg,
        accounts,
      );
      logAudit({
        tool: "create_purchase_invoice", action: "CREATED", entity_type: "purchase_invoice",
        entity_id: result.id,
        summary: `Created purchase invoice "${params.number}" from ${client_name}`,
        details: {
          supplier_name: client_name, invoice_number: params.number,
          invoice_date: params.create_date, total_vat: params.vat_price, total_gross: params.gross_price,
          items: items.map(i => ({ title: i.custom_title, cl_purchase_articles_id: i.cl_purchase_articles_id, total_net_price: i.total_net_price })),
          ...(overrideIds.length > 0 ? { duplicate_override_invoice_ids: overrideIds } : {}),
        },
      });
      return { result, overrideIds, einvoiceInvoiceIds: duplicates.einvoiceInvoiceIds };
      });
      if ("refusal" in created) return created.refusal;
      const { result, overrideIds } = created;
      const einvoiceSupplier = einvoiceSupplierSignal(created.einvoiceInvoiceIds, { stage: "draft_created", draftId: result.id });
      // Advisory only, after the create and outside the intake lock (an ECB
      // fetch must not hold up other intakes): a rate off ECB is reported, never refused.
      const ecbFields = ecbRateCheckFields(await checkInvoiceEcbRate(creationRateCheckInput({
        currency: currencyCode, currency_rate: params.currency_rate, date: params.create_date,
        gross_price: params.gross_price, vat_price: params.vat_price,
        base_net_price: params.base_net_price, base_vat_price: params.base_vat_price, base_gross_price: params.base_gross_price,
      })));
      const extra = { ...(overrideIds.length > 0 ? { duplicate_override_invoice_ids: overrideIds } : {}),
        ...(einvoiceSupplier ? { einvoice_supplier: einvoiceSupplier } : {}), ...ecbFields };
      return toolResponse({
        action: "created",
        entity: "purchase_invoice",
        id: result.id,
        message: `Created purchase invoice "${params.number}" from ${client_name}.`,
        ...(einvoiceSupplier ? { warnings: [einvoiceSupplierWarning(einvoiceSupplier)] } : {}),
        raw: result,
        ...(Object.keys(extra).length > 0 ? { extra } : {}),
      });
    });

  registerTool(server, "update_purchase_invoice", "Update draft purchase-invoice fields. Server-managed fields are rejected; confirmed invoice dates require invalidate_purchase_invoice first.", {
    id: coerceId.describe("Invoice ID"),
    data: jsonObjectInput.describe("Object with fields to update."),
    pre_registration_vat_deduction_approved: historicalVatReviewParam,
  }, { ...mutate, title: "Update Purchase Invoice" }, async ({ id, data, pre_registration_vat_deduction_approved }) => {
    const parsed = desandboxAllStrings(parseJsonObject(data, "data"));
    // Fresh read: merging onto a cached snapshot could revert UI edits.
    api.purchaseInvoices.invalidateListCache();
    const current = await api.purchaseInvoices.get(id);
    const status = decodeInvoiceStatusCritical(current).status;
    if (status === "VOID") {
      return toolError({
        category: "void_record_immutable",
        error: `Purchase invoice ${id} is VOID and cannot be edited.`,
        next_action: "Create a new purchase invoice instead of editing the voided one.",
      });
    }
    const isConfirmed = status === "CONFIRMED";
    // Only positive PROJECT evidence unlocks ledger-bearing fields. A missing,
    // "", null or unknown status gets the confirmed-invoice metadata allowlist
    // (fail closed): the record may well be booked.
    const isDraft = status === "PROJECT";
    const statusLabel = isConfirmed ? "CONFIRMED" : `non-PROJECT (status=${JSON.stringify(status ?? null)})`;
    const updateErrors = validateUpdateFields(parsed, "purchase_invoice", { isConfirmed: !isDraft, statusLabel });
    if (updateErrors.length > 0) {
      if (isConfirmed && Object.keys(parsed).length > 0) {
        return toolError({
          category: "confirmed_record_immutable",
          error: "Confirmed purchase_invoice update contains ledger-bearing fields",
          details: updateErrors,
          next_action: "invalidate_purchase_invoice, fetch the draft, update it, then explicitly re-confirm",
        });
      }
      if (!isDraft && Object.keys(parsed).length > 0) {
        return toolError({
          category: "invoice_status_unverified",
          error: `Purchase invoice ${id} is not a PROJECT draft (status=${JSON.stringify(status ?? null)}); ledger-bearing fields cannot be edited`,
          details: updateErrors,
          next_action: "Re-read the invoice with get_purchase_invoice; ledger-bearing fields are editable only on a PROJECT draft (invalidate a confirmed invoice first)",
        });
      }
      return toolError({ error: "Invalid update fields", details: updateErrors });
    }
    const storedDraft = numericPurchaseDraft(current);
    // Caller-supplied draft items get the same validation and VAT defaulting as
    // create_purchase_invoice (non-VAT field refusal, VAT defaults, dimensions).
    // Drafts: the VAT status decides every write (unknown status throws: nothing is written).
    let draftVatReg: boolean | undefined;
    if (isDraft) {
      const purchaseDate = Object.hasOwn(parsed, "create_date") ? parsed.create_date : current.create_date;
      if (purchaseDate !== undefined && (typeof purchaseDate !== "string" || !isStrictDate(purchaseDate))) {
        return toolError({ error: "Provide a valid purchase create_date in YYYY-MM-DD format.", mutation_occurred: false });
      }
      try {
        draftVatReg = await isCompanyVatRegistered(api, {
          purchaseDate, freshVatInfo: true,
          preRegistrationVatDeductionApproved: pre_registration_vat_deduction_approved,
        });
      } catch (error) {
        if (error instanceof PurchaseVatHistoricalReviewError) return toolError(error);
        throw error;
      }
    }
    const callerSuppliedItems = parsed.items !== undefined;
    if (parsed.items !== undefined && isDraft) {
      const isVatReg = draftVatReg!;
      const rawItems = desandboxAllStrings(parsePurchaseInvoiceItems(parsed.items));
      // GitHub #63: rows of the non-deductible form (VAT on the cost account) are
      // not edited here: the defaults would fold them silently, and a supplied
      // VAT-account row would skip the create-time proof.
      if (!isVatReg && ((current.items ?? []).some(hasVatAccountFields) || rawItems.some(hasVatAccountFields))) {
        return toolError({
          error: "Supplied item updates are not supported for a non-VAT purchase invoice whose rows carry a VAT account (non-deductible VAT on the cost account).",
          category: "manual_review_required",
          code: "nonvat_nondeductible_update_unsupported",
          next_action: "Edit the rows in e-arveldaja, or delete the draft and recreate it with create_purchase_invoice. Header-only updates (without items) keep the rows unchanged.",
        });
      }
      const nonVatRefusal = refuseNonVatItemsWithVatFields(isVatReg, rawItems);
      if (nonVatRefusal) return nonVatRefusal;
      const purchaseArticles = await getPurchaseArticlesWithVat(api);
      const draftGross = Object.hasOwn(parsed, "gross_price") ? parsed.gross_price : current.gross_price;
      const { items, dimErrors } = await applyPurchaseVatDefaultsAndValidateDimensions(api, purchaseArticles, rawItems, isVatReg,
        typeof draftGross === "number" ? { grossPrice: draftGross } : {});
      if (dimErrors.length > 0) {
        return toolError({ error: "Account validation failed", details: dimErrors });
      }
      parsed.items = items;
    }
    // A changed nominal header can invalidate unchanged EUR mirrors.
    const baseFields = ["base_net_price", "base_vat_price", "base_gross_price"] as const;
    const editsNominal = ["cl_currencies_id", "currency_rate", "net_price", "vat_price", "gross_price"]
      .some(field => Object.hasOwn(parsed, field));
    if (baseFields.some(field => Object.hasOwn(parsed, field) || (editsNominal && storedDraft[field] != null))) {
      if (draftVatReg === undefined || !purchaseBaseEditAgrees({ ...storedDraft, ...parsed }, draftVatReg)) {
        return toolError({
          category: "manual_review_required", code: "purchase_totals_mismatch",
          error: "Check the EUR base amounts against the merged draft's currency, signs and totals.",
        });
      }
    }
    // The API rejects a metadata-only PATCH with "Products/services are
    // missing" — every update must carry the full item list. When the caller
    // changes header fields (notes, dates, bank refs) and omits items, re-send
    // the existing lines so the update succeeds. Mirrors confirmAndSetTotals,
    // which PATCHes with the fetched invoice.items. A caller that supplies
    // items to change the lines keeps theirs.
    if (parsed.items === undefined && current.items !== undefined) {
      // Re-send the existing lines, but canonicalize them: a record created before
      // this remediation could carry markers in a stored title, and re-sending it
      // verbatim would persist them again. desandboxAllStrings is a no-op on the
      // common (already-clean) path.
      parsed.items = desandboxAllStrings(current.items.map(item => ({ ...item })));
    }
    // The merged effective draft (supplied or re-sent rows, supplied or current
    // header VAT) must pass the reverse-charge gate, header-only updates too.
    if (draftVatReg !== undefined && Array.isArray(parsed.items)) {
      // Changing only the currency also changes the meaning of re-sent row amounts.
      if (callerSuppliedItems || parsed.cl_currencies_id !== undefined) {
        const currency = typeof parsed.cl_currencies_id === "string" ? parsed.cl_currencies_id : current.cl_currencies_id;
        const rows = callerSuppliedItems ? parsed.items as PurchaseInvoiceItem[] : storedDraft.items;
        if (rows?.some(row => !purchaseBaseAmountAgrees(currency, row.base_total_net_price, purchaseItemNet(row)))) {
          return toolError({
            category: "manual_review_required", code: "purchase_totals_mismatch",
            error: "Check each line's base_total_net_price against its net amount and currency.",
          });
        }
      }
      // Row VAT: the read-back vat_amount of an unchanged stored row; a caller-edited
      // row's VAT is predicted (a copied vat_amount may be stale).
      const gateItems = callerSuppliedItems
        ? (parsed.items as PurchaseInvoiceItem[]).map(item => {
            const stored = item.id !== undefined ? storedDraft.items?.find(row => row.id === item.id) : undefined;
            // Effective net, as the gate predicts it: unit price × quantity when total_net_price is absent.
            const unchanged = stored !== undefined
              && purchaseItemNet(stored) === purchaseItemNet(item)
              && (stored.vat_rate_dropdown ?? null) === (item.vat_rate_dropdown ?? null)
              && (stored.reversed_vat_id ?? null) === (item.reversed_vat_id ?? null)
              && (stored.project_no_vat_gross_price ?? null) === (item.project_no_vat_gross_price ?? null);
            const { vat_amount: _copied, ...rest } = item;
            return unchanged ? { ...rest, vat_amount: stored.vat_amount } : rest;
          })
        : storedDraft.items;
      const refusal = reverseChargeRegisterRefusal({
        vat_price: parsed.vat_price !== undefined ? parsed.vat_price as number | null : storedDraft.vat_price,
        items: gateItems,
      }, draftVatReg);
      if (refusal !== undefined) {
        return toolError({
          error: `Purchase invoice ${id} was not updated: ${refusal}.`,
          category: "manual_review_required",
          code: "reverse_charge_update_refused",
          next_action: "Remove the reverse charge from the rows, or keep the invoice VAT equal to the VAT of the ordinary rows, then retry the update with items.",
        });
      }
    }
    // PATCH replaces the whole item list. Preserve explicit fringe classifiers
    // from caller or readback, with the compatible default 1 for missing/null.
    // RIK fixed the missing-classifier 500, but older deployments still benefit
    // from the structural defaults (GitHub #62).
    if (Array.isArray(parsed.items)) {
      parsed.items = parsed.items.map(item => applyPurchaseItemStructuralDefaults(item as PurchaseInvoiceItem));
    }
    const result = await api.purchaseInvoices.update(id, parsed);
    logAudit({
      tool: "update_purchase_invoice", action: "UPDATED", entity_type: "purchase_invoice", entity_id: id,
      summary: `Updated purchase invoice ${id}`,
      details: { fields_changed: Object.keys(parsed) },
    });
    return toolResponse({
      action: "updated",
      entity: "purchase_invoice",
      id,
      message: `Updated purchase invoice ${id}.`,
      raw: result,
    });
  });

  registerTool(server, "delete_purchase_invoice", "Delete a purchase invoice", idParam.shape, { ...destructive, title: "Delete Purchase Invoice" }, lifecycleHandler("delete_purchase_invoice", "Deleted", "purchase_invoice", (id) => api.purchaseInvoices.delete(id)));

  registerTool(server, "preview_purchase_invoice_totals_correction",
    "Preview an explicit EUR draft totals correction without changing or confirming the purchase invoice. Purchases before full VAT registration require explicit owner review of historical deduction; use the same reviewed decision when confirming.",
    { id: coerceId, pre_registration_vat_deduction_approved: historicalVatReviewParam }, { ...readOnly, title: "Preview Purchase Invoice Totals Correction" }, async ({ id, pre_registration_vat_deduction_approved }) => {
      let preview: PurchaseInvoiceTotalsCorrectionPreview;
      try {
        api.purchaseInvoices.invalidateListCache();
        const draft = await api.purchaseInvoices.get(id);
        const isVatReg = await isCompanyVatRegistered(api, {
          purchaseDate: draft.create_date, freshVatInfo: true,
          preRegistrationVatDeductionApproved: pre_registration_vat_deduction_approved,
        });
        // Non-VAT: the fresh chart for the non-deductible proof (GitHub #63).
        preview = isVatReg
          ? await api.purchaseInvoices.previewTotalsCorrection(id, isVatReg)
          : await api.purchaseInvoices.previewTotalsCorrection(id, isVatReg, await api.readonly.getAccounts({ fresh: true }));
      } catch (error) {
        if (error instanceof PurchaseVatHistoricalReviewError) return toolError(error);
        if (error instanceof PurchaseInvoiceTotalsCorrectionError) {
          return totalsCorrectionToolError(error);
        }
        throw error;
      }
      return toolResponse({
        action: "previewed",
        entity: "purchase_invoice",
        id,
        message: `Previewed purchase invoice ${id} totals correction.`,
        raw: preview,
        next_actions: [
          "Obtain approval for this correction preview, then resubmit it unchanged to confirm_purchase_invoice with recalculate_totals=true and the same pre_registration_vat_deduction_approved decision, if supplied.",
        ],
      });
    });

  registerTool(server, "confirm_purchase_invoice",
    "Confirm and lock a purchase invoice without changing approved totals. Purchases before full VAT registration require explicit owner review of historical deduction. Totals correction requires a fresh approved preview.",
    {
      ...idParam.shape,
      plan_handle: z.string().regex(/^[A-Za-z0-9_-]{43}$/).optional(),
      recalculate_totals: z.boolean().optional(),
      approved_correction: purchaseInvoiceTotalsCorrectionApprovalSchema.optional(),
      pre_registration_vat_deduction_approved: historicalVatReviewParam,
      allow_duplicate_invoice_number: allowDuplicateInvoiceNumberParam.describe("Without plan_handle only: acknowledge a live invoice of the same supplier with the same number (or same gross within 7 days); default false refuses. A plan_handle accepts only the matches its create acknowledged."),
      acknowledged_duplicate_invoice_ids: z.array(z.number().int().positive()).min(1).max(50).optional().describe("With the plan_handle of a duplicate refusal's confirm_plan only, after the owner compared and answered 'not a duplicate': exactly confirm_plan.acknowledged_duplicate_invoice_ids."),
    }, { ...destructive, title: "Confirm Purchase Invoice" }, async ({ id, plan_handle, recalculate_totals, approved_correction, pre_registration_vat_deduction_approved, allow_duplicate_invoice_number, acknowledged_duplicate_invoice_ids }) => {
      let expectedDraftFingerprint: string | undefined;
      let planDuplicates: ConfirmPlanDuplicateBinding | undefined;
      if (plan_handle === undefined && acknowledged_duplicate_invoice_ids !== undefined) {
        return toolError({ category: "duplicate_acknowledgement_mismatch", error: "acknowledged_duplicate_invoice_ids is taken only with the plan_handle a duplicate refusal returned; without plan_handle, allow_duplicate_invoice_number decides.", mutation_occurred: false });
      }
      if (plan_handle !== undefined) {
        if (!runtimeSafetyContext) return toolError({ category: "runtime_safety_context_required", error: "Confirmation plan runtime unavailable.", mutation_occurred: false });
        try {
          const plan = runtimeSafetyContext.planStore.consume(plan_handle, PURCHASE_INVOICE_PDF_CONFIRM_DOMAIN);
          const args = plan.normalizedArgs;
          planDuplicates = planConfirmDuplicateBinding(args);
          if (args.invoice_id !== id || typeof args.draft_fingerprint !== "string" || !/^[0-9a-f]{64}$/.test(args.draft_fingerprint)
            || planDuplicates === undefined || recalculate_totals === true || approved_correction !== undefined) {
            return toolError({ category: "confirmation_plan_mismatch", error: "Consumed plan does not authorize this invoice or a totals correction.", mutation_occurred: false });
          }
          expectedDraftFingerprint = args.draft_fingerprint;
        } catch (error) {
          if (error instanceof PlanStoreError) return toolError({ category: error.code, error: error.message, mutation_occurred: false });
          throw error;
        }
      }
      const run = async () => {
      const hasApprovedCorrection = approved_correction !== undefined;
      if ((recalculate_totals === true && !hasApprovedCorrection) ||
          (recalculate_totals !== true && hasApprovedCorrection)) {
        return totalsCorrectionToolError(
          new PurchaseInvoiceTotalsCorrectionError("correction_preview_required"),
        );
      }

      api.purchaseInvoices.invalidateListCache();
      const draft = await api.purchaseInvoices.get(id);
      if (recalculate_totals && draft.status !== "PROJECT") {
        return totalsCorrectionToolError(new PurchaseInvoiceTotalsCorrectionError("correction_invoice_not_project"));
      }
      if (draft.id !== id || draft.status !== "PROJECT" || !Number.isSafeInteger(draft.clients_id) || draft.clients_id <= 0) {
        return toolError({ category: "draft_changed", error: "Could not verify the requested PROJECT draft and supplier.", mutation_occurred: false, automatic_retry_forbidden: true });
      }
      let isVatReg: boolean;
      try {
        isVatReg = await isCompanyVatRegistered(api, {
          purchaseDate: draft.create_date, freshVatInfo: true,
          preRegistrationVatDeductionApproved: pre_registration_vat_deduction_approved,
        });
      } catch (error) {
        if (error instanceof PurchaseVatHistoricalReviewError) return toolError(error);
        throw error;
      }
      // Handle-free: the draft may have been created or edited past the intake
      // scan. A plan handle rescans below, right before registration.
      if (expectedDraftFingerprint === undefined) {
        expectedDraftFingerprint = draftFingerprint(draft);
        const duplicates = await scanPurchaseIntakeDuplicates(api, {
          supplierClientId: draft.clients_id, invoiceNumber: draft.number ?? "",
          // A totals correction books the approved gross, not the draft's.
          grossPrice: approved_correction?.proposed_gross_price ?? draft.gross_price ?? undefined, invoiceDate: draft.create_date, currency: draft.cl_currencies_id ?? undefined,
          excludeInvoiceId: id, zeroGrossIsValue: true,
        });
        const duplicateRefusal = purchaseIntakeDuplicateRefusal(duplicates, allow_duplicate_invoice_number);
        if (duplicateRefusal) {
          // This tool takes no comparison values: the draft's own gross/date are the fix (Fable verify V2).
          const fixDraft = duplicateRefusal.category === "purchase_duplicate_comparison_required"
            ? { next_action: `Set draft ${id}'s gross_price (and its create_date when invalid) from the original document with update_purchase_invoice, then confirm it again.` }
            : {};
          return toolError({ ...duplicateRefusal, ...fixDraft, mutation_occurred: false } satisfies PurchaseInvoiceDuplicateRefusalPayload);
        }
      }
      // Non-VAT: the fresh chart for the register proof (GitHub #63).
      const chart = isVatReg ? {} : { accounts: await api.readonly.getAccounts({ fresh: true }) };
      // Plan handle: the same invoice may have been entered elsewhere since the
      // create scan (Astra B5). Only the matches the owner accepted pass; a refusal
      // returns a fresh handle bound to this verified draft and the matches shown.
      if (planDuplicates !== undefined) {
        if (draftFingerprint(draft) !== expectedDraftFingerprint) {
          return toolError({ category: "draft_changed", error: new PurchaseInvoiceDraftVerificationError("draft_changed").message, mutation_occurred: false, automatic_retry_forbidden: true, created_invoice_id: id });
        }
        const duplicateRefusal = await planConfirmDuplicateRefusal(api, draft, planDuplicates, acknowledged_duplicate_invoice_ids, {
          call: `confirm_purchase_invoice with id ${id}`,
          mintHandle: binding => issuePurchaseInvoiceConfirmPlan(runtimeSafetyContext!, draft, binding),
        });
        if (duplicateRefusal) {
          return toolError({ ...duplicateRefusal, mutation_occurred: false, created_invoice_id: id, automatic_retry_forbidden: true } satisfies PurchaseInvoiceDuplicateRefusalPayload);
        }
      }
      let result;
      try {
        result = recalculate_totals === true
          ? await api.purchaseInvoices.confirmWithTotals(id, isVatReg, {
              recalculateTotals: true,
              approvedCorrection: approved_correction,
              expectedDraftFingerprint,
              ...chart,
            })
          : await api.purchaseInvoices.confirmWithTotals(id, isVatReg, { ...chart, expectedDraftFingerprint });
      } catch (error) {
        if (error instanceof PurchaseInvoiceDraftVerificationError) {
          return toolError({ category: error.code, error: error.message, mutation_occurred: error.totalsUpdated, automatic_retry_forbidden: true, created_invoice_id: id });
        }
        if (error instanceof PurchaseInvoiceTotalsCorrectionError) {
          return totalsCorrectionToolError(error);
        }
        throw error;
      }
      logAudit({
        tool: "confirm_purchase_invoice", action: "CONFIRMED", entity_type: "purchase_invoice", entity_id: id,
        summary: `Confirmed purchase invoice ${id}`,
        details: recalculate_totals === true && approved_correction
          ? { recalculate_totals: true, approval_digest: approved_correction.approval_digest }
          : {},
      });
      return toolResponse({
        action: "confirmed",
        entity: "purchase_invoice",
        id,
        message: `Confirmed purchase invoice ${id}.`,
        raw: result,
      });
      };
      return withPurchaseInvoiceLock(api, run);
    });

  registerTool(server, "invalidate_purchase_invoice",
    "Return a confirmed purchase invoice to draft status for editing. RPS § 10: corrections must stay traceable — record why and what replaces it.",
    idParam.shape, { ...destructive, title: "Invalidate Purchase Invoice" }, lifecycleHandler("invalidate_purchase_invoice", "Invalidated", "purchase_invoice", (id) => api.purchaseInvoices.invalidate(id)));
}
