import { withSaleInvoiceLock } from "./invoice-lock.js";
import { createHash } from "node:crypto";
import { beginSaleEdit, captureSaleReview, isSaleDraft } from "./invoice-review.js";
import { plainFailureOutcome as fail, plainSuccessOutcome as ok, type OperationOutcome } from "../operation-outcome.js";
import type { ExecutionPlanInput, PlanRecord } from "../plan-store.js";
import type { ApiContext } from "../tools/crud/shared.js";
import { computeRecurringClone, recurringNumberRefusal, recurringPlanArgs, recurringPreviewSourceBinding, validateRecurringParams, type RecurringCloneParams } from "../tools/recurring-invoices.js";
import type { RuntimeSafetyContext } from "../runtime-safety-context.js";
import { desandboxAllStrings, renderExternalEntity } from "../external-text-renderer.js";
import { HttpError } from "../http-client.js";
import { wrapUntrustedOcr } from "../mcp-json.js";
import { isRecord } from "../record-utils.js";
import { validateLegalEntityIdentity } from "../legal-entity-identity.js";
import { resolveSupplierInternal } from "../tools/supplier-resolution.js";
import { resolveOwnCompanyIdentifiers } from "../tools/own-company-identity.js";
import { decodeApiResponseCritical, decodeInvoiceStatusCritical } from "../api/critical-codecs.js";
import { canonicalPlanJson, stripUndefinedDeep } from "../plan-canonicalization.js";
import { validateOptionalStrictDateRange } from "../strict-date.js";
import { validateSaleInvoiceItemDimensions } from "../account-validation.js";
import { totalWithAbsoluteDiscount, parseSaleInvoiceItems, prepareSaleInvoiceItemsForHeaderUpdate, saleInvoiceItemTitleErrors, tagNotes, validateUpdateFields } from "../tools/crud/shared.js";
import { bankRefChange, isSaleInvoiceNotConfirmedError, readBackSaleInvoice, saleInvoiceVatCheck } from "../tools/crud/sale-invoices.js";
import { logAudit, type AuditAction } from "../audit-log.js";
import { classifyMutationFailure, WriteRefusedBeforeSendError } from "../mutation-outcome.js";
import { completeDeliveryRequest, deliveryChannelRequired } from "../api/sale-invoices.api.js";
import {
  saleHeadersMayMatch, saleLedgerScope, matchesSaleEvidence, saleCreateRecoveryFor, saleCreateIntent, heldSaleCreate,
  type SaleCreateIntent, type SaleCreateRecoverySession,
} from "./create-recovery.js";
import type { SaleInvoice, SaleInvoiceDeliveryRequest, SaleInvoiceItem } from "../types/api.js";
import { INVOICE_NUMBER_REQUIRED, invoiceNumberReadbackWarnings, type SaleInvoiceNumber } from "./invoice-number.js";
import { saleInvoiceNumber } from "../banking/reconciliation/document-reference.js";
import {
  checkSaleCreditUpdate, saleTypeConfirmRefusal, creditNoteReadbackWarnings, earlierCreditNoteWarnings, resolveSaleInvoiceCreate,
  SALE_CREDIT_NOTE_TYPE, type SaleCreditNote,
} from "./credit-note.js";
import { describeSaleInvoicePayloadProblems, saleInvoicePayloadProblems, withoutToleratedKeys, type SaleInvoicePayloadProblems } from "./invoice-payload-fields.js";
import {
  SALE_INVOICE_PLAN_DOMAIN,
  type SaleInvoiceExecuteInput,
  type SaleInvoiceMutationAction,
  type SaleInvoiceOperationInput,
  type SaleInvoiceOperationResult,
  type SaleInvoiceOperations,
  type SaleInvoicePrepareInput,
  type SaleInvoicePrepareProjection,
  type SaleInvoiceReadInput,
} from "./invoice-types.js";

const MUTATION_ACTIONS = new Set<SaleInvoiceMutationAction>(["create", "update", "delete", "confirm", "invalidate", "send", "recurring"]);
const SIMPLE_AUDIT_ACTIONS = { delete: "DELETED", confirm: "CONFIRMED", invalidate: "INVALIDATED" } as const satisfies Record<string, AuditAction>;

/** Bind all invoice contents without storing line items in the bounded plan. */
function invoiceSnapshotDigest(invoice: SaleInvoice): string {
  return createHash("sha256").update(canonicalPlanJson(invoice)).digest("hex");
}

/**
 * Extract the recurring-clone params from a façade payload. Returns undefined
 * when a required field (source_month/target_date/target_journal_date) is
 * missing or the wrong type. Fields are desandboxed at this write boundary.
 */
/**
 * Item titles over the API limit, refused at prepare: no plan is issued, and
 * execute replays only the payload a plan bound, so no write sees them.
 */
function titleLimitFailure(items: readonly { custom_title?: unknown }[]): OperationOutcome<never> | undefined {
  const errors = saleInvoiceItemTitleErrors(items);
  return errors.length > 0 ? fail("sale_item_title_too_long", `Item title too long; nothing was sent. ${errors.join(" ")}`) : undefined;
}

/** The façade renders this code as needs_input with the per-field lists. */
export const SALE_INVOICE_PAYLOAD_INVALID = "sale_invoice_payload_invalid";

function payloadInvalid(problems: SaleInvoicePayloadProblems): OperationOutcome<never> {
  return fail(SALE_INVOICE_PAYLOAD_INVALID, describeSaleInvoicePayloadProblems(problems));
}

function parseRecurringParams(payload: Record<string, unknown> | undefined): RecurringCloneParams | undefined {
  if (!payload) return undefined;
  const p = desandboxAllStrings(payload) as Record<string, unknown>;
  const source_month = typeof p.source_month === "string" ? p.source_month : undefined;
  const target_date = typeof p.target_date === "string" ? p.target_date : undefined;
  const target_journal_date = typeof p.target_journal_date === "string" ? p.target_journal_date : undefined;
  if (source_month === undefined || target_date === undefined || target_journal_date === undefined) return undefined;
  const invoice_ids = typeof p.invoice_ids === "string" ? p.invoice_ids : undefined;
  const auto_confirm = typeof p.auto_confirm === "boolean" ? p.auto_confirm : undefined;
  return {
    source_month,
    target_date,
    target_journal_date,
    ...(invoice_ids !== undefined ? { invoice_ids } : {}),
    ...(auto_confirm !== undefined ? { auto_confirm } : {}),
  };
}

/** The inline resolve-or-create customer fields accepted on a create payload as
 * an ALTERNATIVE to `clients_id`. Mapped onto resolveSupplierInternal's
 * SupplierIdentityFields — a customer is a `client` record, same as a supplier. */
interface InvoiceClientInput {
  readonly name: string;
  readonly reg_code?: string;
  readonly vat_no?: string;
  readonly iban?: string;
  readonly country?: string;
  /** The owner's own statement that the customer is a private person: no registry code is needed. */
  readonly is_physical_entity?: boolean;
}

/** Extract the inline `client` object from a create payload. Returns undefined
 * when absent or when `name` is missing/blank (the resolver's only hard
 * requirement). Values are read as-is; markers are stripped inside the resolver
 * (matchSupplier canonicalizes) and, for execute, the payload is already
 * desandboxed at the write boundary. */
function parseClientInput(payload: Record<string, unknown> | undefined): InvoiceClientInput | undefined {
  const client = payload?.client;
  if (!isRecord(client)) return undefined;
  const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v : undefined);
  const name = str(client.name);
  if (name === undefined) return undefined;
  return {
    name,
    ...(str(client.reg_code) !== undefined ? { reg_code: str(client.reg_code) } : {}),
    ...(str(client.vat_no) !== undefined ? { vat_no: str(client.vat_no) } : {}),
    ...(str(client.iban) !== undefined ? { iban: str(client.iban) } : {}),
    ...(str(client.country) !== undefined ? { country: str(client.country) } : {}),
    ...(typeof client.is_physical_entity === "boolean" ? { is_physical_entity: client.is_physical_entity } : {}),
  };
}

/** True iff the RAW create payload carries a `client` key with a non-null value.
 * Presence is checked on the raw key — NOT via parseClientInput — so a malformed
 * or empty inline `client` (e.g. `{}`) is still detected as "the caller intended
 * an inline client" and cannot be silently dropped. */
function hasInlineClientKey(payload: Record<string, unknown> | undefined): boolean {
  if (payload === undefined) return false;
  if (!Object.prototype.hasOwnProperty.call(payload, "client")) return false;
  return payload.client !== undefined && payload.client !== null;
}

/** Reject a create payload whose inline-`client` intent cannot be honoured.
 * Two failure shapes, both decided from the RAW key presence (a wrapped OCR name
 * is still non-blank, so no desandbox is needed):
 *  - `clients_id` AND an inline `client` key together → `client_input_conflict`.
 *    The documented contract is EITHER/OR; silently dropping the inline client
 *    (and its H13/P17/self-match identity guards) would contradict it. Detected
 *    from the raw `client` key, so `clients_id + {client:{}}` no longer slips
 *    through with the inline client vanishing.
 *  - an inline `client` key present WITHOUT clients_id but malformed/empty (no
 *    non-blank name) → `client_invalid`. A caller that clearly meant to pass an
 *    inline client but sent an unusable object must get an explicit error, never
 *    a silent fall-through to "clients_id missing".
 * Returns a failure outcome when either holds, otherwise undefined. */
function clientInputConflict(payload: Record<string, unknown> | undefined): OperationOutcome<never> | undefined {
  const hasClientsId = payload?.clients_id !== undefined && payload?.clients_id !== null;
  const hasClientKey = hasInlineClientKey(payload);
  if (hasClientsId && hasClientKey) {
    return fail<never>("client_input_conflict", "Provide EITHER clients_id OR an inline client object, not both.");
  }
  if (!hasClientsId && hasClientKey && parseClientInput(payload) === undefined) {
    return fail<never>("client_invalid", "The inline client object is missing a non-blank name. Provide { name, reg_code?, vat_no?, iban?, country?, is_physical_entity? } or a clients_id.");
  }
  return undefined;
}

/**
 * Apply the sale-invoice create defaults that `executeCreate` applies before the
 * API call, IN PLACE on a copy's field set, so the effective payload the drift
 * fingerprint binds matches the effective payload the API receives. An omitted
 * default and its explicit value therefore fingerprint identically (no spurious
 * plan_drift), while a changed real field still drifts. This is the SINGLE
 * source of these defaults — executeCreate calls it too, so the fingerprint and
 * the API write can never disagree on what the default is. Only the
 * always-defaulted scalar fields are normalized here; `notes` (tagNotes
 * transform) and `items` (parseSaleInvoiceItems) stay bound verbatim. */
function applyCreateDefaults(rest: Record<string, unknown>): void {
  // Not a number that is sent: resolveSaleInvoiceCreate replaces an empty one by the next free number or the credited original's.
  rest.number_suffix = (rest.number_suffix as string | undefined) ?? "";
  rest.cl_currencies_id = (rest.cl_currencies_id as string | undefined) ?? "EUR";
  rest.cl_countries_id = (rest.cl_countries_id as string | undefined) ?? "EST";
  // An explicit type stays as given, so a pending create of an earlier version keeps its identity;
  // resolveSaleInvoiceCreate decides the spelling that is sent.
  rest.sale_invoice_type = (rest.sale_invoice_type as string | undefined) ?? (rest.credit_sale_invoices_id == null ? "INVOICE" : SALE_CREDIT_NOTE_TYPE);
  rest.show_client_balance = (rest.show_client_balance as boolean | undefined) ?? false;
}

/**
 * Canonical drift fingerprint of a create/update/send mutation PAYLOAD, bound
 * into the plan at prepare AND recomputed at execute so canonicalPlanJson
 * rejects a changed payload as plan_drift with zero side effect. The payload is
 * desandboxAllStrings-desandboxed FIRST — the per-call random OCR nonce would
 * otherwise always drift between prepare and execute. For create the fingerprint
 * binds the EFFECTIVE payload the API receives after defaulting
 * (applyCreateDefaults, matching executeCreate) so a semantically-identical
 * omitted-vs-explicit default (cl_currencies_id "EUR", cl_countries_id "EST",
 * sale_invoice_type "INVOICE", show_client_balance false, number_suffix "")
 * does NOT produce a spurious drift; the inline `client` contribution is reduced
 * to IDENTITY-only (name/reg_code/vat_no/iban/country via parseClientInput) so it
 * agrees with prepareClientPreview's read-only resolution; the raw `client`
 * object and the non-semantic `view` field are dropped. Everything else
 * (clients_id, items, invoice-level amounts, dates, send flags/recipients) is
 * bound verbatim — conservatively, a spurious drift is safer than an unbound
 * field. delete/confirm/invalidate carry no meaningful input payload and are NOT
 * routed here (destructive actions bind a fresh invoice snapshot separately).
 * stripUndefinedDeep makes the result safe for the plan
 * store (which rejects `undefined`) and order-insensitive for the comparison.
 */
function saleMutationFingerprint(
  action: "create" | "update" | "send",
  id: number | undefined,
  payload: Record<string, unknown> | undefined,
): PlanRecord {
  const p = desandboxAllStrings(payload ?? {}) as Record<string, unknown>;
  const base: Record<string, unknown> = { action, ...(id !== undefined ? { invoice_id: id } : {}) };
  if (action === "create") {
    const rest = { ...p };
    delete rest.client;
    delete rest.view;
    delete rest.release_indeterminate;
    delete rest.releaseIndeterminate;
    applyCreateDefaults(rest);
    const clientInput = parseClientInput(p);
    return stripUndefinedDeep({
      ...base,
      ...rest,
      ...(clientInput !== undefined ? { client: { ...clientInput } } : {}),
    }) as PlanRecord;
  }
  const rest = action === "update" ? withoutToleratedKeys(p) : { ...p };
  delete rest.view;
  return stripUndefinedDeep({ ...base, ...rest }) as PlanRecord;
}

/** Operator-facing summary of the bound payload fingerprint for the prepare
 * projection: the list of bound field names plus the bound scalars.
 *
 * Numbers and booleans go through as-is. String scalars used to be dropped
 * wholesale to keep unsandboxed text off the card, but that hid the one thing
 * some approvals are ABOUT: an `action='send'` card showed `send_einvoice: true`
 * and never the address it would go to, so the operator approved a delivery
 * without seeing the destination. The value was bound in the fingerprint all
 * along — execute could not change it — the card just refused to show it.
 * Strings are now shown, sandbox-wrapped, which addresses the original concern
 * without withholding the destination. Nested items and the inline customer are rendered separately. */
const BOUND_STRING_MAX_CHARS = 200;

function boundPayloadProjection(fp: PlanRecord): Record<string, string | number | boolean> {
  const keys = Object.keys(fp).filter(k => k !== "action" && k !== "invoice_id");
  const out: Record<string, string | number | boolean> = { bound_fields: keys.slice().sort().join(", ") };
  for (const k of keys) {
    const v = fp[k];
    if (typeof v === "number" || typeof v === "boolean") {
      out[`bound_${k}`] = v;
    } else if (typeof v === "string" && v.length > 0) {
      const wrapped = wrapUntrustedOcr(v.slice(0, BOUND_STRING_MAX_CHARS));
      if (wrapped !== undefined) out[`bound_${k}`] = wrapped;
    }
  }
  return out;
}

/** Result of the inline customer resolve-or-create. `needs_input` is the P17
 * "create neither" signal — the resolver refused (identity gate / conflict /
 * self-match / unresolved), so the caller must create NEITHER the client NOR
 * the invoice. */
type InvoiceClientResolution =
  | { readonly status: "existing"; readonly clients_id: number }
  | { readonly status: "created"; readonly clients_id: number }
  /** `refusal`: the create would refuse this customer until the owner gives its identity. */
  | { readonly status: "would_create"; readonly preview_name?: string; readonly reg_code?: string; readonly is_physical_entity?: boolean
      readonly refusal?: { readonly code: string; readonly message: string } }
  | { readonly status: "needs_input"; readonly code: string; readonly message: string };

// Keep caller-supplied payload fields separate from the operation identity.
function reviewedInvoiceArgs(
  input: SaleInvoicePrepareInput | SaleInvoiceExecuteInput, invoice?: SaleInvoice,
): PlanRecord {
  return {
    action: input.action,
    ...(input.id !== undefined ? { invoice_id: input.id } : {}),
    ...(input.action === "create" || input.action === "update" || input.action === "send"
      ? { payload: saleMutationFingerprint(input.action, input.id, input.payload) } : {}),
    ...(invoice ? { invoice_snapshot_sha256: invoiceSnapshotDigest(invoice) } : {}),
  };
}

/** What the owner approves: that this is a credit note, and which invoice it credits. */
function creditNoteCard(credit: SaleCreditNote): Record<string, unknown> {
  const warnings = earlierCreditNoteWarnings(credit);
  return {
    ...credit,
    credits_invoice_number: wrapUntrustedOcr(credit.credits_invoice_number ?? undefined) ?? null,
    note: `This is a CREDIT NOTE. It credits sales invoice ${credit.credits_invoice_id} and lowers sales by the net total ${credit.net_price.toFixed(2)} ${credit.currency}. e-arveldaja numbers it as the original's number + K.`,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

class SaleInvoiceOperationsImpl implements SaleInvoiceOperations {
  constructor(
    private readonly api: ApiContext,
    private readonly runtimeSafetyContext: RuntimeSafetyContext,
  ) {}

  async run(input: SaleInvoiceOperationInput): Promise<OperationOutcome<SaleInvoiceOperationResult>> {
    switch (input.mode) {
      case "read": return this.read(input);
      case "prepare": return this.prepare(input);
      case "execute": {
        const endEdit = input.action === "update" ? beginSaleEdit() : undefined;
        try {
          return input.id !== undefined && input.action !== "create" && input.action !== "recurring"
            ? await withSaleInvoiceLock(input.id, () => this.execute(input))
            : await this.execute(input);
        } finally {
          endEdit?.();
        }
      }
      default:
        return fail("invalid_mode", `Unknown mode "${String((input as { mode?: unknown }).mode)}".`);
    }
  }

  private async read(input: SaleInvoiceReadInput): Promise<OperationOutcome<SaleInvoiceOperationResult>> {
    const action = input.action ?? (input.id !== undefined ? "get" : "list");
    if (action !== "list" && input.id === undefined) {
      return fail("id_required", `mode='read' action='${action}' requires an id.`);
    }
    switch (action) {
      case "list": {
        const f = input.filters ?? {};
        // Strict calendar-date validation for the list filters: a malformed or
        // non-existent date (2026-02-31, 2026-13-01, date_from > date_to) is
        // rejected here rather than passed to the backend to coerce ambiguously.
        const dateError = validateOptionalStrictDateRange("date_from", f.date_from, "date_to", f.date_to);
        if (dateError) return fail("invalid_date_filter", dateError);
        const result = await this.api.saleInvoices.list({
          ...(f.page !== undefined ? { page: f.page } : {}),
          ...(f.date_from !== undefined ? { start_date: f.date_from } : {}),
          ...(f.date_to !== undefined ? { end_date: f.date_to } : {}),
          ...(f.status !== undefined ? { status: f.status } : {}),
          ...(f.payment_status !== undefined ? { payment_status: f.payment_status } : {}),
          ...(f.clients_id !== undefined ? { clients_id: f.clients_id } : {}),
        });
        return ok({ mode: "read", action: "list", data: result });
      }
      case "get":
        return ok({ mode: "read", action: "get", data: await this.api.saleInvoices.get(input.id!) });
      case "document":
        try {
          return ok({ mode: "read", action: "document", data: await this.api.saleInvoices.getSystemPdf(input.id!) });
        } catch (error) {
          if (!isSaleInvoiceNotConfirmedError(error)) throw error;
          return fail("sale_invoice_not_confirmed", `Sale invoice ${input.id!} is not confirmed: e-arveldaja creates the PDF only after it is confirmed (manage_sale_invoice prepare/execute action='confirm', only after any update has succeeded). Then read the document again.`);
        }
      case "xml":
        return ok({ mode: "read", action: "xml", data: await this.api.saleInvoices.getSystemXml(input.id!) });
      case "delivery_options":
        return ok({ mode: "read", action: "delivery_options", data: await this.api.saleInvoices.getDeliveryOptions(input.id!) });
      default:
        return fail("invalid_read_action", `Unknown read action "${String(action)}".`);
    }
  }

  private async prepare(input: SaleInvoicePrepareInput): Promise<OperationOutcome<SaleInvoiceOperationResult>> {
    if (input.releaseIndeterminate !== undefined && input.action !== "create") {
      return fail("invalid_recovery_release", "release_indeterminate is accepted only for prepare create.");
    }
    if (input.action !== "create") return this.prepareReviewed(input);
    const scope = await saleLedgerScope(this.runtimeSafetyContext, this.api);
    return saleCreateRecoveryFor(this.runtimeSafetyContext).withLock(scope, async recovery => {
      const marker = input.releaseIndeterminate ? recovery.findByMarker(input.releaseIndeterminate) : undefined;
      const markerOnly = marker && !input.payload && (marker.intent.recurringKey || marker.intent.standalone || !recovery.findPending(marker.intent));
      const intent = markerOnly ? marker.intent : saleCreateIntent(saleMutationFingerprint("create", undefined, input.payload));
      const held = await this.checkCreateRecovery(recovery, intent, input.releaseIndeterminate, input.adoptInvoiceId, undefined, input.unrelatedInvoiceIds);
      if (held) return held;
      // Only a request that can issue a fresh plan reaches the field check, so
      // a legacy pending create still reconciles with its original payload.
      const problems = saleInvoicePayloadProblems("create", input.payload ?? {});
      if (problems) return payloadInvalid(problems);
      return this.prepareReviewed(input);
    });
  }

  /** A fresh empty list never releases an uncertain POST without the owner's marker. */
  private async checkCreateRecovery(
    recovery: SaleCreateRecoverySession, intent: SaleCreateIntent, release?: string, adoptId?: number, baseline?: readonly SaleInvoice[], unrelated: readonly number[] = [],
  ): Promise<OperationOutcome<SaleInvoiceOperationResult> | undefined> {
    const marker = recovery.findPending(intent);
    const released = recovery.findReleased(intent);
    let retainedEvidence = marker ?? (release ? released.find(m => m.publicContext.marker === release) : released[0]);
    if (release !== undefined && (!retainedEvidence || retainedEvidence.publicContext.marker !== release || (!marker && adoptId === undefined && !unrelated.length))) {
      return fail("invalid_recovery_release", "The marker does not belong to this connection and invoice intent.");
    }
    if (!retainedEvidence) return undefined;
    let related = [...retainedEvidence.publicContext.related_objects];
    let complete = true;
    const candidates = new Set<number>();
    try {
      if (!baseline) this.api.saleInvoices.invalidateListCache();
      const rows = baseline ?? await this.api.saleInvoices.listAll();
      if (!Array.isArray(rows)) throw new Error("Invoice list is unavailable.");
      if (!marker && !release) {
        // An unresolved buyer may overlap several released attempts. Select
        // the one with a late candidate, not the earliest released marker.
        const late = heldSaleCreate(recovery, intent, rows);
        if (!late) return undefined;
        retainedEvidence = late;
        related = [...late.publicContext.related_objects];
      }
      const clientId = retainedEvidence?.clientsId ?? intent.clientsId;
      for (const row of rows) {
        if (clientId !== undefined && row.clients_id != null && row.clients_id !== clientId) continue;
        if (!saleHeadersMayMatch(retainedEvidence.intent.invoicePayload, row)) continue;
        if (!Number.isSafeInteger(row.id) || row.id! <= 0) { complete = false; continue; }
        // Candidate identity is deliberately conservative. Partial detail cannot
        // prove absence; a possible persisted invoice holds with its ID too.
        if (retainedEvidence?.knownIds?.includes(row.id!)) continue;
        const detail = await this.api.saleInvoices.get(row.id!);
        const expectedDate = retainedEvidence.intent.invoicePayload.create_date ?? row.create_date;
        if (detail?.id !== row.id || (clientId !== undefined && detail.clients_id !== clientId)
          || (expectedDate != null && detail.create_date !== expectedDate)) complete = false;
        if (adoptId === row.id && (detail?.is_deleted || !detail || !matchesSaleEvidence(retainedEvidence!.intent, detail))) complete = false;
        candidates.add(row.id!);
        related.push({ type: "sale_invoice", id: row.id! });
      }
    } catch { complete = false; }
    if (unrelated.length && (!release || !complete || new Set(unrelated).size !== unrelated.length ||
      unrelated.some(id => !candidates.has(id) || id === adoptId))) {
      return fail("invalid_recovery_release", "Review the fresh candidate IDs again. The unrelated list no longer matches.");
    }
    const invoiceFound = candidates.size !== unrelated.length;
    if (adoptId !== undefined) {
      if (!release || !complete || candidates.size !== unrelated.length + 1 || !candidates.has(adoptId) || !recovery.release(release, intent, adoptId)) {
        return fail("invalid_recovery_release", "Adoption requires matching lines and totals and every other candidate explicitly reviewed as unrelated.");
      }
      logAudit({ tool: "manage_sale_invoice", action: "RECOVERY_ADOPTED", entity_type: "sale_invoice", entity_id: adoptId,
        summary: "Owner adopted an existing sale invoice", details: { marker: release, unrelated_invoice_ids: unrelated } });
      return ok({ mode: "recovery", action: "create", status: "adopted", adoptedId: adoptId, releasedMarker: release });
    }
    if (release !== undefined && complete && !invoiceFound && recovery.release(release, intent, undefined, unrelated)) {
      logAudit({ tool: "manage_sale_invoice", action: "RECOVERY_RELEASED", entity_type: "sale_invoice",
        summary: "Owner released an indeterminate invoice-create marker after a fresh absence check",
        details: { marker: release, unrelated_invoice_ids: unrelated, business_key: intent.intentSha256 } });
      return ok({ mode: "recovery", action: "create", status: "released", releasedMarker: release });
    }
    if (release !== undefined && !marker && !invoiceFound) return fail("invalid_recovery_release", "The marker could not be reconciled.");
    if (!marker && complete && !invoiceFound) return undefined;
    return fail("sale_invoice_create_indeterminate",
      invoiceFound ? "Review all candidate invoices with the owner. Use prepare create with release_indeterminate, adopt_invoice_id for the match and unrelated_invoice_ids for verified unrelated candidates. Release without adoption only after ruling out a late create."
        : !complete ? "Invoice existence could not be established. Keep the client active and do not repeat the POST."
          : "The earlier invoice POST may still complete. Only after checking that it cannot complete and no invoice exists may the owner release this marker using prepare create release_indeterminate; that call issues no plan.",
      "never", { mutationMayHaveOccurred: true,
        ...(retainedEvidence?.createdClientId !== undefined ? { mutationOccurred: true, mutatedObjects: [{ type: "client", id: retainedEvidence.createdClientId }] } : {}),
        ...(retainedEvidence ? { recovery: { ...retainedEvidence.publicContext, related_objects: related } } : {}),
      });
  }

  private async prepareReviewed(input: SaleInvoicePrepareInput): Promise<OperationOutcome<SaleInvoiceOperationResult>> {
    if (!MUTATION_ACTIONS.has(input.action)) return fail("invalid_action", `Unknown action "${String(input.action)}".`);
    if (input.action === "recurring") return this.prepareRecurring(input);
    if (input.action !== "create" && input.id === undefined) {
      return fail("id_required", `action='${input.action}' requires an id.`);
    }
    // Reject clients_id + inline client both present BEFORE issuing a plan.
    if (input.action === "create") {
      const conflict = clientInputConflict(input.payload);
      if (conflict) return conflict;
    }
    if (input.action === "send" && !completeDeliveryRequest(input.payload ?? {})) {
      return fail("delivery_channel_required", deliveryChannelRequired(input.payload ?? {}));
    }
    if (input.action === "update") {
      const errors = validateUpdateFields(withoutToleratedKeys(desandboxAllStrings(input.payload ?? {})), "sale_invoice", { managedSale: true });
      if (errors.length) return fail("invalid_sale_invoice_update", errors.join(" "));
      const problems = saleInvoicePayloadProblems("update", input.payload ?? {});
      if (problems) return payloadInvalid(problems);
    }
    let items: SaleInvoiceItem[] | undefined;
    if (input.action === "create" && input.payload?.clients_id == null && !parseClientInput(input.payload ?? {})) {
      return fail("client_required", "Provide clients_id or a named client.");
    }
    if (input.action === "create" || (input.action === "update" && input.payload?.items !== undefined)) {
      try { items = desandboxAllStrings(parseSaleInvoiceItems(input.payload?.items)); }
      catch (error) {
        return fail("invalid_sale_invoice_items", error instanceof Error ? error.message : String(error));
      }
      if (!items.length) return fail("invalid_sale_invoice_items", "Provide at least one invoice item.");
      const tooLong = titleLimitFailure(items);
      if (tooLong) return tooLong;
      const [accounts, dimensions] = await Promise.all([this.api.readonly.getAccounts(), this.api.readonly.getAccountDimensions()]);
      const errors = validateSaleInvoiceItemDimensions(items, accounts, dimensions);
      if (errors.length) return fail("account_validation_failed", errors.join("; "));
    }
    const review = input.action === "confirm" ? captureSaleReview(this.runtimeSafetyContext) : undefined;
    let invoiceSnapshot: SaleInvoice | undefined;
    if (input.action !== "create") {
      try { invoiceSnapshot = await this.freshInvoiceSnapshot(input.id!); }
      catch { return fail("invoice_snapshot_unavailable", "The sale invoice could not be read for review. Nothing was written."); }
    }
    if (input.action === "update" && invoiceSnapshot) {
      const refused = this.validateDraft(input, invoiceSnapshot);
      if (refused) return refused;
      const checked = checkSaleCreditUpdate(invoiceSnapshot, desandboxAllStrings(input.payload ?? {}), items);
      if (!checked.ok) return fail(checked.category, checked.error);
      items = checked.items;
    }
    const normalizedArgs = reviewedInvoiceArgs(input, invoiceSnapshot);
    const projection: SaleInvoicePrepareProjection = {
      action: input.action,
      ...(input.id !== undefined ? { invoice_id: input.id } : {}),
      destructive: input.action === "delete" || input.action === "confirm" || input.action === "invalidate" || input.action === "send",
      ...(normalizedArgs.payload ? boundPayloadProjection(normalizedArgs.payload as PlanRecord) : {}),
    };
    const planProjection = projection as unknown as ExecutionPlanInput["liveSnapshot"];
    const planInput: ExecutionPlanInput = {
      normalizedArgs,
      sourceIdentities: [],
      liveSnapshot: planProjection,
      commands: [{ id: `sale-invoice-${input.action}`, category: `sale_invoice_${input.action}`, reviewProjection: planProjection }],
      counts: {},
      totals: {},
      exclusions: [],
      reviews: [],
      privatePayload: { action: input.action, ...(input.id !== undefined ? { invoice_id: input.id } : {}) },
    };
    // Create-preview: resolve the inline customer READ-ONLY (creation disabled)
    // so the operator reviews the customer identity — EXISTING (id) vs NEW
    // (would-create) — before approving. Resolved BEFORE issuing the handle: an
    // inline customer the read-only resolver refuses (P17 needs_input) must NOT
    // be shown ready-for-approval with a usable handle (the matching execute
    // would refuse it anyway), so on needs_input we return a needs_input outcome
    // and issue NO plan handle. Kept OUT of the plan snapshot above so the
    // wrapped (nonce-bearing) name never enters the plan fingerprint; the
    // clients_id path (no `client`) leaves the projection untouched.
    const clientPreview = await this.prepareClientPreview(input);
    if (clientPreview.kind === "needs_input") {
      return fail(clientPreview.code, clientPreview.message);
    }
    if (clientPreview.kind === "refused") {
      return ok({ mode: "refused_preview", action: "create", category: clientPreview.code, preview: { ...clientPreview.projection, error: clientPreview.message } });
    }
    const { client_resolution, clients_id } = clientPreview.projection;
    let credit: SaleCreditNote | undefined;
    let number: SaleInvoiceNumber | undefined;
    let numberCard = {};
    let templateId: number | undefined;
    let templateCard = {};
    if (input.action === "create") {
      const payload = desandboxAllStrings(input.payload ?? {});
      const kind = await resolveSaleInvoiceCreate(this.api, { ...payload, clients_id: payload.clients_id ?? clients_id }, items!);
      if (!kind.ok) return fail(kind.category, kind.error);
      ({ credit, items, number, cl_templates_id: templateId } = kind);
      if (kind.filledTemplate) {
        templateCard = { invoice_template: {
          id: kind.filledTemplate.id, name: wrapUntrustedOcr(kind.filledTemplate.name) ?? null, default: true,
          note: "No template was given, so the default is used. To use another one, prepare again with cl_templates_id.",
        } };
      }
      if (kind.proposed) {
        numberCard = { invoice_number: {
          number: saleInvoiceNumber(kind.number), proposed: true,
          note: "Proposed: the next free number of the invoice series. To use another one, prepare again with number_suffix and number_prefix.",
          ...(kind.proposed.warnings.length > 0 ? { warnings: kind.proposed.warnings } : {}),
        } };
      }
    }
    const proposedNet = items?.every(item => typeof item.unit_net_price === "number")
      ? items.reduce((sum, item) => sum + Math.round(100 * totalWithAbsoluteDiscount(item.amount, item.unit_net_price!, item.discount_amount ?? 0)), 0) / 100
      : null;
    const lines = items ? { proposed: renderExternalEntity("sale_invoice", { items, net_price: proposedNet }) } : {};
    const fingerprint = review?.fingerprint(invoiceSnapshot!);
    if (input.action === "confirm" && (!isSaleDraft(input.id!, invoiceSnapshot) || !fingerprint)) {
      return fail("invoice_snapshot_unavailable", "Prepare confirmation on a PROJECT draft after all sale invoice updates finish. Nothing was written.");
    }
    const booksAsSale = input.action === "confirm" ? saleTypeConfirmRefusal(invoiceSnapshot!) : undefined;
    if (booksAsSale) return fail(booksAsSale.category, booksAsSale.error);
    const planHandle = this.runtimeSafetyContext.planStore.issue(SALE_INVOICE_PLAN_DOMAIN, {
      ...planInput,
      // Bind only the decision and stable ID. The display name has a random nonce.
      privatePayload: { ...planInput.privatePayload as PlanRecord,
        ...(fingerprint ? { draft_fingerprint: fingerprint } : {}),
        ...(client_resolution ? { reviewed_client: clients_id ?? client_resolution } : {}),
        ...(credit ? { reviewed_credit_note: credit } : {}),
        ...(number ? { reviewed_number: { ...number }, reviewed_template: templateId! } : {}) },
    });
    // Return every line for review, but do not duplicate the full invoice in
    // liveSnapshot and reviewProjection: ordinary larger invoices exceed the
    // plan store's node limit. normalizedArgs binds the canonical digest above.
    return ok({ mode: "prepare", action: input.action, ...(input.id !== undefined ? { id: input.id } : {}), planHandle, projection: {
      ...projection, ...clientPreview.projection, ...lines, ...numberCard, ...templateCard, ...(credit ? { credit_note: creditNoteCard(credit) } : {}),
      ...(invoiceSnapshot !== undefined ? { invoice: renderExternalEntity("sale_invoice", invoiceSnapshot) } : {}),
    } });
  }

  /** Read-only projection add-on describing how the inline `client` on a create
   * would resolve. `kind:"display"` (empty for non-create actions or a
   * clients_id-only payload) carries the projection; `kind:"needs_input"` is the
   * P17 refusal (H13 conflict / self-match) — the caller must issue no handle.
   * `kind:"refused"`: a new customer without a verified identity — no handle
   * either, but the projection names the customer the question is about. */
  private async prepareClientPreview(input: SaleInvoicePrepareInput): Promise<
    | { readonly kind: "display"; readonly projection: Record<string, string | number | boolean> }
    | { readonly kind: "needs_input"; readonly code: string; readonly message: string }
    | { readonly kind: "refused"; readonly code: string; readonly message: string; readonly projection: Record<string, string | number | boolean> }
  > {
    if (input.action !== "create") return { kind: "display", projection: {} };
    const hasClientsId = input.payload?.clients_id !== undefined && input.payload?.clients_id !== null;
    const clientInput = parseClientInput(input.payload);
    if (hasClientsId || clientInput === undefined) return { kind: "display", projection: {} };
    const resolved = await this.resolveInvoiceClient(clientInput, false);
    if (resolved.status === "existing") {
      return { kind: "display", projection: { client_resolution: "existing", clients_id: resolved.clients_id } };
    }
    if (resolved.status === "needs_input") {
      return { kind: "needs_input", code: resolved.code, message: resolved.message };
    }
    if (resolved.status === "would_create") {
      const wrapped = wrapUntrustedOcr(resolved.preview_name ?? clientInput.name);
      const projection = {
        client_resolution: "would_create",
        ...(wrapped !== undefined ? { client_name: wrapped } : {}),
        ...(resolved.reg_code !== undefined ? { client_reg_code: resolved.reg_code } : {}),
        ...(resolved.is_physical_entity === true ? { client_is_private_person: true } : {}),
      };
      return resolved.refusal ? { kind: "refused", ...resolved.refusal, projection } : { kind: "display", projection };
    }
    return { kind: "display", projection: {} };
  }

  private async prepareRecurring(input: SaleInvoicePrepareInput): Promise<OperationOutcome<SaleInvoiceOperationResult>> {
    const params = parseRecurringParams(input.payload);
    if (!params) {
      return fail("recurring_params_required", "action='recurring' requires payload with source_month (YYYY-MM), target_date and target_journal_date (YYYY-MM-DD).");
    }
    // Enforce the recurring format regexes the standalone tool gets from its Zod
    // schema — the façade would otherwise reach the core with a malformed shape.
    // Reject BEFORE issuing a plan handle or reading the clone via computeRecurringClone.
    const paramsError = validateRecurringParams(params);
    if (paramsError) return fail("recurring_params_invalid", paramsError);
    // PREVIEW: run the shared clone core with dryRun=true. This is the projection
    // the operator reviews before approving.
    const preview = await computeRecurringClone(this.api, params, { runtime: this.runtimeSafetyContext, dryRun: true });
    const refusal = recurringNumberRefusal(preview);
    if (refusal) return ok({ mode: "refused_preview", action: "recurring", category: INVOICE_NUMBER_REQUIRED, preview: refusal });
    const sources = recurringPreviewSourceBinding(preview);
    const normalizedArgs = recurringPlanArgs(params, sources);
    const planSnapshot: PlanRecord = { ...normalizedArgs, destructive: false };
    const planInput: ExecutionPlanInput = {
      normalizedArgs,
      sourceIdentities: sources,
      liveSnapshot: planSnapshot,
      commands: [{ id: "sale-invoice-recurring", category: "sale_invoice_recurring", reviewProjection: planSnapshot }],
      counts: {},
      totals: {},
      exclusions: [],
      reviews: [],
      privatePayload: normalizedArgs,
    };
    const planHandle = this.runtimeSafetyContext.planStore.issue(SALE_INVOICE_PLAN_DOMAIN, planInput);
    return ok({ mode: "prepare", action: "recurring", planHandle, projection: preview });
  }

  private async execute(input: SaleInvoiceExecuteInput): Promise<OperationOutcome<SaleInvoiceOperationResult>> {
    if (!MUTATION_ACTIONS.has(input.action)) return fail("invalid_action", `Unknown action "${String(input.action)}".`);
    // Reject clients_id + inline client both present BEFORE consuming the plan
    // or touching any API (defense in depth — prepare already refuses it).
    if (input.action === "create") {
      const conflict = clientInputConflict(input.payload);
      if (conflict) return conflict;
    }
    // Consume the reviewed plan (consume-once). A missing/replayed handle is a
    // hard failure — the plan handle is not itself approval. EVERY mutation,
    // destructive action AND send passes this gate.
    if (input.planHandle === undefined) {
      return fail("plan_handle_required", `action='${input.action}' requires a plan_handle from a prior mode='prepare'.`);
    }
    // Syntactic validation of recurring params runs BEFORE the plan handle is
    // consumed: a malformed date/month/invoice_ids is a bad-input rejection, not
    // a drift, and must never burn a consume-once handle. (The semantic drift
    // check below still uses the consumed plan.)
    let recurringParams: RecurringCloneParams | undefined;
    if (input.action === "recurring") {
      recurringParams = parseRecurringParams(input.payload);
      if (!recurringParams) {
        return fail("recurring_params_required", "action='recurring' requires payload with source_month (YYYY-MM), target_date and target_journal_date (YYYY-MM-DD).");
      }
      // Reject a malformed recurring payload BEFORE consuming the handle and
      // before computeRecurringClone (the clone/API read). Without this a bad
      // invoice_ids/source_month would slip past a matching handle into the core.
      const paramsError = validateRecurringParams(recurringParams);
      if (paramsError) return fail("recurring_params_invalid", paramsError);
    }
    let storedPlan;
    try {
      storedPlan = this.runtimeSafetyContext.planStore.consume(input.planHandle, SALE_INVOICE_PLAN_DOMAIN);
    } catch (error) {
      const code = (error as { code?: string }).code ?? "plan_handle_invalid";
      return fail(code, "The reviewed execution plan could not be consumed.");
    }

    // Bind the consumed plan to the {action,id} it was reviewed for. Without
    // this, one approved prepare of any sale mutation would authorize ANY single
    // sale mutation (e.g. approve confirm id=5, then send/delete an arbitrary
    // id on the same handle). Mirrors the plan_drift binding in the banking
    // reconciliation executor. Rejected with ZERO writes. Destructive actions also
    // reread the actual invoice so an edited draft cannot reuse old approval.
    // For recurring, the plan binds the reviewed clone PARAMS (not an invoice id).
    let boundArgs: PlanRecord;
    let recurringSourceIds: ReadonlySet<number> | undefined;
    let recurringPayloadDigests: ReadonlyMap<number, string> | undefined;
    let confirmSnapshot: SaleInvoice | undefined;
    const review = input.action === "confirm" ? captureSaleReview(this.runtimeSafetyContext) : undefined;
    if (input.action === "recurring") {
      // Recompute the reviewed preview (read-only dry run) so the bound
      // would-create set is compared against what execute would do NOW.
      const livePreview = await computeRecurringClone(this.api, recurringParams!, { runtime: this.runtimeSafetyContext, dryRun: true });
      const liveSources = recurringPreviewSourceBinding(livePreview);
      boundArgs = recurringPlanArgs(recurringParams!, liveSources);
      recurringSourceIds = new Set(liveSources.flatMap(row => (typeof row.source_id === "number" ? [row.source_id] : [])));
      recurringPayloadDigests = new Map(liveSources.flatMap(row =>
        typeof row.source_id === "number" && typeof row.clone_payload_sha256 === "string" ? [[row.source_id, row.clone_payload_sha256] as const] : []));
    } else {
      if (input.action !== "create" && input.id !== undefined) {
        try { confirmSnapshot = await this.freshInvoiceSnapshot(input.id); }
        catch { return fail("plan_drift", "The sale invoice could not be reread before execution. Prepare and review it again. Nothing was written.", "never", { reason: "source_read_failed" }); }
      }
      boundArgs = reviewedInvoiceArgs(input, confirmSnapshot);
    }
    if (canonicalPlanJson(storedPlan.normalizedArgs) !== canonicalPlanJson(boundArgs)) {
      return fail("plan_drift", "The reviewed sale-invoice plan no longer matches the requested action, id or contents. Prepare and review it again. Nothing was written.");
    }

    if (input.action !== "create" && input.action !== "recurring" && input.id === undefined) {
      return fail("id_required", `action='${input.action}' requires an id.`);
    }

    switch (input.action) {
      case "create": return this.executeCreate(input, storedPlan.privatePayload as PlanRecord);
      case "update": return this.executeUpdate(input, confirmSnapshot!);
      case "delete": return this.executeSimple("delete", input.id!, () => this.api.saleInvoices.delete(input.id!));
      case "confirm": {
        const expected = (storedPlan.privatePayload as PlanRecord).draft_fingerprint;
        if (!review || !isSaleDraft(input.id!, confirmSnapshot) || typeof expected !== "string" || review.fingerprint(confirmSnapshot!) !== expected) {
          return fail("plan_drift", "The draft review is no longer valid. Prepare the confirmation again and review the current draft. Nothing was written.");
        }
        const outcome = await this.executeSimple("confirm", input.id!, () => this.api.saleInvoices.confirm(input.id!,
          { beforeSend: review.beforeSend }));
        if (!outcome.ok || outcome.value.mode !== "execute") return outcome;
        // Best-effort reread: only for the reference-change warning.
        const refChange = bankRefChange(confirmSnapshot, (await readBackSaleInvoice(this.api, input.id!)).invoice);
        return refChange.change
          ? ok({ ...outcome.value, bankRefNumberChanged: refChange.change, warnings: refChange.warnings })
          : outcome;
      }
      case "invalidate": return this.executeSimple("invalidate", input.id!, () => this.api.saleInvoices.invalidate(input.id!));
      case "send": return this.executeSend(input);
      case "recurring": {
        // Clone EXACTLY the reviewed (and just re-verified) source ids and
        // payloads: a source that appears, or whose clone payload changes,
        // between the drift check and this run is not cloned.
        const result = await computeRecurringClone(this.api, recurringParams!, { runtime: this.runtimeSafetyContext,
          dryRun: false,
          onlySourceIds: recurringSourceIds!,
          expectedPayloadDigests: recurringPayloadDigests!,
        });
        return ok({ mode: "execute", action: "recurring", result });
      }
      default:
        return fail("invalid_action", `Unknown action "${String(input.action)}".`);
    }
  }

  /**
   * Resolve-or-create the inline `client` for a create, REUSING the purchase
   * side's resolveSupplierInternal primitive directly (a customer is a `client`
   * record just like a supplier). All of its guards apply unchanged: the
   * self-match block (#14/#22), the H13 strong-identifier conflict, and the P17
   * legal-entity identity gate. `execute=false` is the read-only preview
   * (`api.clients.create` never runs). P17 "create neither": on ANY refusal the
   * resolver returns created:false, so returning `needs_input` here guarantees
   * no client was persisted and the caller skips the invoice too.
   */
  private async resolveInvoiceClient(clientInput: InvoiceClientInput, execute: boolean): Promise<InvoiceClientResolution> {
    // Execute may create the customer: re-read clients uncached so one created
    // meanwhile (UI, another flow) is reused, not duplicated. Preview stays cached.
    if (execute) this.api.clients.invalidateListCache();
    const clients = await this.api.clients.listAll();
    const { ownCompanyVat, ownCompanyRegistryCode } = await resolveOwnCompanyIdentifiers(this.api, clients);
    const resolution = await resolveSupplierInternal(
      this.api,
      clients,
      {
        supplier_name: clientInput.name,
        ...(clientInput.reg_code !== undefined ? { supplier_reg_code: clientInput.reg_code } : {}),
        ...(clientInput.vat_no !== undefined ? { supplier_vat_no: clientInput.vat_no } : {}),
        ...(clientInput.iban !== undefined ? { supplier_iban: clientInput.iban } : {}),
      },
      execute,
      {
        ...(ownCompanyVat !== undefined ? { ownCompanyVat } : {}),
        ...(ownCompanyRegistryCode !== undefined ? { ownCompanyRegistryCode } : {}),
        // The customer name is the operator's own input (P2 E1).
        operatorSuppliedName: true,
        // A sales-created customer is a CLIENT, not a supplier — invert the
        // resolver's supplier-only default so it appears in customer lists.
        _resolveSupplierOverrides: { country: clientInput.country ?? "EST", role: { is_client: true, is_supplier: false },
          ...(clientInput.is_physical_entity !== undefined ? { is_physical_entity: clientInput.is_physical_entity } : {}) },
      },
    );

    // P17 / H13 / self-match refusals — create NEITHER client NOR invoice.
    if (resolution.requires_manual_review) {
      return { status: "needs_input", code: "client_identifier_conflict", message: resolution.reason ?? "The customer identity conflicts with an existing client — resolve it manually." };
    }
    if (resolution.code === "legal_entity_identity_required") {
      return { status: "needs_input", code: resolution.code, message: resolution.reason ?? "Refusing to auto-create a customer without a verified legal-entity identity. Supply a checksum-valid Estonian reg_code, or an existing clients_id." };
    }
    if (resolution.self_match_blocked) {
      return { status: "needs_input", code: "client_is_own_company", message: "The customer identifiers match the active company itself — refusing to resolve or create the buyer as its own customer." };
    }
    if (resolution.found && resolution.client?.id !== undefined) {
      return { status: "existing", clients_id: resolution.client.id };
    }
    if (resolution.created && resolution.client?.id !== undefined) {
      return { status: "created", clients_id: resolution.client.id };
    }
    if (!execute) {
      // The create refuses an unverified identity, so say it before the owner approves.
      const preview = resolution.preview_client;
      const identity = validateLegalEntityIdentity({ reg_code: preview?.code, vat_no: preview?.invoice_vat_no, country: preview?.cl_code_country,
        is_physical_entity: clientInput.is_physical_entity });
      return {
        status: "would_create",
        ...(resolution.preview_client?.name !== undefined ? { preview_name: resolution.preview_client.name } : {}),
        ...(clientInput.reg_code !== undefined ? { reg_code: clientInput.reg_code } : {}),
        ...(clientInput.is_physical_entity !== undefined ? { is_physical_entity: clientInput.is_physical_entity } : {}),
        ...(identity.ok ? {} : { refusal: { code: identity.code, message: `${identity.reason} Ask the owner: for an Estonian company supply client.reg_code (registry code), for a private person client.is_physical_entity: true (only when the owner says so). A customer already in e-arveldaja, and any other foreign company, is given by clients_id. No plan was issued.` } }),
      };
    }
    return { status: "needs_input", code: "client_unresolved", message: "Could not resolve or create the customer from the provided client fields — supply a clients_id or a verified identity." };
  }

  private async executeCreate(input: SaleInvoiceExecuteInput, reviewed: PlanRecord): Promise<OperationOutcome<SaleInvoiceOperationResult>> {
    const scope = await saleLedgerScope(this.runtimeSafetyContext, this.api);
    return saleCreateRecoveryFor(this.runtimeSafetyContext).withLock(scope, async recovery => {
      const intent = saleCreateIntent(saleMutationFingerprint("create", undefined, input.payload));
      if (recovery.findPending(intent)) {
        const held = await this.checkCreateRecovery(recovery, intent);
        if (held) return held;
      }
      return this.executeCreateGuarded(input, recovery, intent, reviewed);
    });
  }

  private async executeCreateGuarded(input: SaleInvoiceExecuteInput, recovery: SaleCreateRecoverySession, intent: SaleCreateIntent, reviewed: PlanRecord): Promise<OperationOutcome<SaleInvoiceOperationResult>> {
    const reviewedClient = reviewed.reviewed_client;
    const raw = input.payload ?? {};
    const params = desandboxAllStrings(raw) as Record<string, unknown>;
    // Inline resolve-or-create customer: create requires EITHER clients_id OR a
    // client object with a name. When only `client` is present, resolve it (with
    // creation enabled) and use the resolved/created id as clients_id.
    // Defense in depth — prepare/execute already reject this, but keep the guard
    // local to the mutation too.
    const conflict = clientInputConflict(params);
    if (conflict) return conflict;
    const hasClientsId = params.clients_id !== undefined && params.clients_id !== null;
    const clientInput = parseClientInput(params);
    if (!hasClientsId && clientInput === undefined) {
      return fail("client_required", "create requires either clients_id or a client object with at least { name }.");
    }
    // Run ALL local parsing + account-dimension validation FIRST so a validation
    // failure creates NEITHER the inline customer NOR the invoice — resolving-or-
    // creating the customer before this left orphan master data on a bad item.
    const items = desandboxAllStrings(parseSaleInvoiceItems(raw.items));
    const [accounts, accountDimensions] = await Promise.all([
      this.api.readonly.getAccounts(),
      this.api.readonly.getAccountDimensions(),
    ]);
    const dimErrors = validateSaleInvoiceItemDimensions(items, accounts, accountDimensions);
    if (dimErrors.length > 0) return fail("account_validation_failed", `Account validation failed: ${dimErrors.join("; ")}`);
    // Reads the original again: it may have changed since the review.
    const kind = await resolveSaleInvoiceCreate(this.api, { ...params, clients_id: params.clients_id ?? reviewedClient }, items);
    if (!kind.ok) return fail(kind.category, kind.error);
    if (canonicalPlanJson(kind.credit ?? null) !== canonicalPlanJson(reviewed.reviewed_credit_note ?? null)) {
      return fail("plan_drift", "The credited invoice changed after the review. Prepare the credit note again. Nothing was written.");
    }
    if (canonicalPlanJson(kind.number) !== canonicalPlanJson(reviewed.reviewed_number ?? null)) {
      return fail("plan_drift", "The next free invoice number changed after the review. Prepare the invoice again to see the new number. Nothing was written.");
    }
    if (canonicalPlanJson(kind.cl_templates_id) !== canonicalPlanJson(reviewed.reviewed_template ?? null)) {
      return fail("plan_drift", "The default invoice template changed after the review. Prepare the invoice again to see the new template. Nothing was written.");
    }
    // A lost response is then only settled by an invoice with this number.
    if (!kind.credit) intent = { ...intent, number: saleInvoiceNumber(kind.number) };
    // Reserve capacity before even creating inline master data. The namespace
    // was captured before entering this connection's FIFO.
    this.api.saleInvoices.invalidateListCache();
    const before = await this.api.saleInvoices.listAll();
    // A late POST seen here is a recovery candidate, never a pre-existing exclusion.
    const held = await this.checkCreateRecovery(recovery, intent, undefined, undefined, before);
    if (held) return held;
    const knownIds = before.filter(row => (intent.clientsId === undefined || row.clients_id == null || row.clients_id === intent.clientsId)
      && (row.create_date == null || intent.invoicePayload.create_date == null || row.create_date === intent.invoicePayload.create_date)).map(row => row.id!);
    if (knownIds.some(id => !Number.isSafeInteger(id) || id <= 0)) return fail("invoice_snapshot_unavailable", "Cannot establish invoice IDs before creation.");
    let reservation: ReturnType<SaleCreateRecoverySession["reserve"]>;
    try { reservation = recovery.reserve(intent); }
    catch { return fail("sale_invoice_create_recovery_unavailable", "The recovery guard cannot safely reserve this invoice create. No client or invoice was created; do not retry automatically.", "never"); }
    // Only after validation passes: resolve-or-create the inline customer.
    // Track whether the customer was CREATED here (vs. an existing match) so a
    // later invoice-create failure can compensate the orphaned master-data row.
    let resolvedClientsId: number | undefined;
    let createdClientId: number | undefined;
    if (!hasClientsId && clientInput !== undefined) {
      let resolved: InvoiceClientResolution;
      try {
        // Never allow a missing or changed existing buyer to become a new client.
        const mayCreate = reviewedClient === "would_create";
        if (!mayCreate) this.api.clients.invalidateListCache();
        resolved = await this.resolveInvoiceClient(clientInput, mayCreate);
      }
      catch (error) {
        recovery.abandonDefinitive(reservation);
        if (isRecord(error) && error.code === "client_readback_failed" && error.created === true) {
          const id = error.created_object_id;
          const known = typeof id === "number" && Number.isSafeInteger(id) && id > 0;
          return fail("client_readback_failed",
            `Customer${known ? " #" + id : ""} was created but could not be verified. No invoice was submitted. Inspect the customer before continuing. Do not retry creation.`,
            "never", { mutationOccurred: true, ...(known ? { mutatedObjects: [{ type: "client", id }] } : {}) });
        }
        throw error;
      }
      if (resolved.status === "would_create" || (resolved.status === "existing" && resolved.clients_id !== reviewedClient)) {
        recovery.abandonDefinitive(reservation);
        return fail("plan_drift", "The customer resolution changed. Prepare and review the buyer again. Nothing was written.");
      }
      if (resolved.status !== "existing" && resolved.status !== "created") {
        // needs_input (P17 refusal) — or, defensively, an unexpected would_create
        // on the execute path. Create NEITHER the client NOR the invoice.
        const code = resolved.status === "needs_input" ? resolved.code : "client_unresolved";
        const message = resolved.status === "needs_input" ? resolved.message : "Could not resolve or create the customer.";
        recovery.abandonDefinitive(reservation);
        return fail(code, message);
      }
      resolvedClientsId = resolved.clients_id;
      if (resolved.status === "created") createdClientId = resolved.clients_id;
    }
    // Never forward the inline `client` object to the sale-invoice API. Also
    // drop `view` so the payload sent to the API exactly matches the surface the
    // plan fingerprint bound (saleMutationFingerprint drops `view` too).
    delete params.client;
    delete params.view;
    delete params.release_indeterminate;
    delete params.releaseIndeterminate;
    if (resolvedClientsId !== undefined) params.clients_id = resolvedClientsId;
    // Apply the SAME defaults saleMutationFingerprint bound, so the API write and
    // the drift fingerprint agree on every effective field.
    applyCreateDefaults(params);
    params.sale_invoice_type = kind.sale_invoice_type;
    params.cl_templates_id = kind.cl_templates_id;
    delete params.number_prefix;
    Object.assign(params, kind.number);
    if (kind.credit) params.credit_sale_invoices_id = kind.credit.credits_invoice_id;
    else delete params.credit_sale_invoices_id;
    let result: unknown;
    try { recovery.bindResolvedClient(reservation, Number(params.clients_id)); }
    catch {
      if (createdClientId !== undefined) {
        const marker = recovery.markIndeterminate(reservation, { intent, clientsId: createdClientId, createdClientId });
        return fail("sale_invoice_create_indeterminate", `Customer ${createdClientId} was created but its resolved invoice identity is held. No invoice POST was issued; keep the customer and inspect existing recovery evidence.`, "never", {
          mutationOccurred: true, mutatedObjects: [{ type: "client", id: createdClientId }], recovery: marker.publicContext,
        });
      }
      recovery.abandonDefinitive(reservation);
      return fail("sale_invoice_create_indeterminate", "The resolved customer identity has an earlier pending create. No new invoice POST was issued; prepare again to inspect the retained recovery marker.", "never");
    }
    if (resolvedClientsId !== undefined) {
      const alias = { ...intent, clientsId: resolvedClientsId, inlineIdentity: undefined };
      const late = await this.checkCreateRecovery(recovery, alias);
      if (late) {
        recovery.abandonDefinitive(reservation);
        if (!late.ok && createdClientId !== undefined) return { ...late, error: {
          ...late.error, mutationOccurred: true, mutatedObjects: [{ type: "client", id: createdClientId }],
        } };
        return late;
      }
    }
    try {
      recovery.beforePost(reservation, { clientsId: Number(params.clients_id), createdClientId, intent }, knownIds);
      result = await this.api.saleInvoices.create({
        ...params,
        notes: tagNotes(params.notes as string | undefined),
        items: kind.items,
      } as never);
      const createdId = decodeApiResponseCritical(result).created_object_id;
      if (!Number.isSafeInteger(createdId) || createdId! <= 0) throw new Error("Sale invoice POST returned no positive safe-integer invoice ID.");
      recovery.complete(reservation, createdId!);
    } catch (createError) {
      if (classifyMutationFailure(createError) === "indeterminate") {
        const marker = recovery.markIndeterminate(reservation, {
          clientsId: Number(params.clients_id), createdClientId, intent,
        });
        return fail("sale_invoice_create_indeterminate",
          `The invoice POST may have persisted. Keep client ${String(params.clients_id)} active; re-read this invoice intent before any further create.`,
          "never", { mutationMayHaveOccurred: true,
            ...(createdClientId !== undefined ? { mutationOccurred: true, mutatedObjects: [{ type: "client", id: createdClientId }] } : {}),
            recovery: marker.publicContext,
          });
      }
      recovery.abandonDefinitive(reservation);
      // Compensating cleanup: the inline customer we JUST created is now orphaned
      // master data (the invoice it was created for did not persist). An existing
      // client is never touched. Deactivate the new client to roll it back.
      if (createdClientId === undefined) throw createError;
      const upstream = createError instanceof HttpError && createError.upstream_detail !== undefined ? { upstream_detail: createError.upstream_detail } : {};
      const invoiceErrorMessage = createError instanceof Error ? createError.message : String(createError);
      try {
        await this.api.clients.deactivate(createdClientId);
      } catch (cleanupError) {
        // Cleanup itself failed or is indeterminate (e.g. network) — surface a
        // structured partial outcome carrying the created client id, the invoice
        // failure, the cleanup failure, and the exact next action. NEVER hide it
        // behind a generic error: the operator must know a client row remains.
        const cleanupErrorMessage = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
        return {
          ok: false,
          error: {
            code: "client_rollback_indeterminate",
            message:
              `The sale-invoice create failed (${invoiceErrorMessage}) and the compensating deactivation of the newly-created customer (clients_id=${createdClientId}) ALSO failed (${cleanupErrorMessage}). ` +
              `A customer record may remain active. Next action: manually deactivate or delete clients_id=${createdClientId} in e-arveldaja, then retry the invoice.`,
            retry: "unknown",
            ...upstream,
            // A client row is very likely still ACTIVE. The façade must not
            // report this as "nothing was written".
            mutationOccurred: true,
            mutatedObjects: [{ type: "client", id: createdClientId }],
          },
          blockers: [],
        };
      }
      // Cleanup succeeded — the orphan was rolled back. Report a structured
      // failure that states the invoice was not created and the client was
      // deactivated, so no active orphan remains.
      return {
        ok: false,
        error: {
          code: "invoice_create_failed_client_rolled_back",
          message:
            `The sale-invoice create failed (${invoiceErrorMessage}). The newly-created customer (clients_id=${createdClientId}) was rolled back (deactivated), so no orphaned customer remains. Retry the invoice once the create error is resolved.`,
          retry: "safe",
          ...upstream,
          // The invoice did not persist, but a deactivated client record DOES
          // exist. Rolled back is not the same as never written.
          mutationOccurred: true,
          mutatedObjects: [{ type: "client", id: createdClientId }],
        },
        blockers: [],
      };
    }
    logAudit({
      tool: "manage_sale_invoice", action: "CREATED", entity_type: "sale_invoice",
      entity_id: decodeApiResponseCritical(result).created_object_id,
      summary: `Created sale invoice for client ${String(params.clients_id)}`,
      details: { clients_id: params.clients_id },
    });
    const readback = await readBackSaleInvoice(this.api, decodeApiResponseCritical(result).created_object_id);
    const vat = await saleInvoiceVatCheck(this.api, readback, items as unknown as Record<string, unknown>[]);
    const warnings = [...invoiceNumberReadbackWarnings(kind, readback.invoice), ...creditNoteReadbackWarnings(kind.credit, readback.invoice), ...vat.warnings];
    return ok({ mode: "execute", action: "create", result, vatCheck: vat.vat_check, ...(warnings.length > 0 ? { warnings } : {}) });
  }

  private validateDraft(input: SaleInvoicePrepareInput | SaleInvoiceExecuteInput, current: SaleInvoice): OperationOutcome<SaleInvoiceOperationResult> | undefined {
    const parsed = withoutToleratedKeys(desandboxAllStrings(input.payload ?? {}));
    const status = decodeInvoiceStatusCritical(current).status;
    if (status === "CONFIRMED") {
      return fail("confirmed_record_immutable", "Confirmed sale_invoice cannot be updated — invalidate, edit the draft, then re-confirm.");
    }
    if (status === "VOID") {
      return fail("void_record_immutable", `Sale invoice ${input.id!} is VOID and cannot be edited — create a new sale invoice instead.`);
    }
    // Only positive PROJECT evidence unlocks ledger-bearing fields; a missing,
    // "", null or unknown status may change only the confirmed-invoice
    // metadata allowlist (fail closed: the record may well be booked).
    if (status !== "PROJECT") {
      const updateErrors = validateUpdateFields(parsed, "sale_invoice", {
        managedSale: true,
        isConfirmed: true,
        statusLabel: `non-PROJECT (status=${JSON.stringify(status ?? null)})`,
      });
      if (updateErrors.length > 0) {
        return fail("invoice_status_unverified", `Sale invoice ${input.id!} is not a PROJECT draft; ledger-bearing fields cannot be edited. ${updateErrors.join(" ")}`);
      }
    }
    return undefined;
  }

  private async executeUpdate(input: SaleInvoiceExecuteInput, current: SaleInvoice): Promise<OperationOutcome<SaleInvoiceOperationResult>> {
    // Non-invoice keys the fingerprint drops are never sent.
    const parsed = withoutToleratedKeys(desandboxAllStrings(input.payload ?? {}));
    const errors = validateUpdateFields(parsed, "sale_invoice", { managedSale: true });
    if (errors.length) return fail("invalid_sale_invoice_update", errors.join(" "));
    const refused = this.validateDraft(input, current);
    if (refused) return refused;
    const status = decodeInvoiceStatusCritical(current).status;
    let requestedItems: Record<string, unknown>[] | undefined;
    if (status === "PROJECT") {
      if (parsed.items !== undefined) {
        let items;
        try { items = desandboxAllStrings(parseSaleInvoiceItems(parsed.items)); }
        catch (error) { return fail("invalid_sale_invoice_items", error instanceof Error ? error.message : String(error)); }
        const [accounts, dimensions] = await Promise.all([this.api.readonly.getAccounts(), this.api.readonly.getAccountDimensions()]);
        const errors = validateSaleInvoiceItemDimensions(items, accounts, dimensions);
        if (errors.length) return fail("account_validation_failed", `Account validation failed: ${errors.join("; ")}`);
        const checked = checkSaleCreditUpdate(current, parsed, items);
        if (!checked.ok) return fail(checked.category, checked.error);
        parsed.items = checked.items;
        requestedItems = items as unknown as Record<string, unknown>[];
      } else if (current.items !== undefined) {
        try { parsed.items = prepareSaleInvoiceItemsForHeaderUpdate(desandboxAllStrings(current.items)); }
        catch (error) { return fail("sale_row_rounding_requires_review", `${error instanceof Error ? error.message : String(error)}. Provide explicitly reviewed items with the intended absolute discount_amount; no update was sent.`); }
      }
    }
    let result;
    try { result = await this.api.saleInvoices.update(input.id!, parsed as never); } catch (error) { return this.uncertain("update", input.id!, error); }
    logAudit({
      tool: "manage_sale_invoice", action: "UPDATED", entity_type: "sale_invoice", entity_id: input.id!,
      summary: `Updated sale invoice ${input.id!}`, details: { fields_changed: Object.keys(parsed) },
    });
    const readback = await readBackSaleInvoice(this.api, input.id!);
    const { vat_check, warnings } = await saleInvoiceVatCheck(this.api, readback, requestedItems);
    const refChange = bankRefChange(current, readback.invoice);
    const allWarnings = [...warnings, ...refChange.warnings];
    return ok({
      mode: "execute", action: "update", id: input.id!, result, vatCheck: vat_check,
      ...(refChange.change ? { bankRefNumberChanged: refChange.change } : {}),
      ...(allWarnings.length > 0 ? { warnings: allWarnings } : {}),
    });
  }

  /** Both the approval card and the final check must bypass cached drafts. */
  private async freshInvoiceSnapshot(id: number): Promise<SaleInvoice> {
    this.api.saleInvoices.invalidateListCache();
    const invoice = await this.api.saleInvoices.get(id);
    if (invoice?.id !== id) throw new Error("Missing or mismatched sale invoice.");
    return invoice;
  }

  private uncertain(action: string, id: number, error: unknown): OperationOutcome<SaleInvoiceOperationResult> {
    if (error instanceof WriteRefusedBeforeSendError) {
      return fail("plan_drift", "A sale invoice update invalidated this review. Prepare the confirmation again. Nothing was written.");
    }
    if (classifyMutationFailure(error) !== "indeterminate") throw error;
    logAudit({ tool: "manage_sale_invoice", action: "MUTATION_INDETERMINATE", entity_type: "sale_invoice", entity_id: id,
      summary: `Uncertain ${action} of sale invoice ${id}`, details: { action } });
    return fail("mutation_indeterminate", `Invoice ${id} ${action} may have succeeded. Check current status and delivery history before any further action. Do not retry.`, "never", { mutationMayHaveOccurred: true });
  }

  private async executeSimple(
    action: keyof typeof SIMPLE_AUDIT_ACTIONS,
    id: number,
    call: () => Promise<unknown>,
  ): Promise<OperationOutcome<SaleInvoiceOperationResult>> {
    let result;
    try { result = await call(); } catch (error) { return this.uncertain(action, id, error); }
    logAudit({
      tool: "manage_sale_invoice", action: SIMPLE_AUDIT_ACTIONS[action], entity_type: "sale_invoice", entity_id: id,
      summary: `${action} sale invoice ${id}`, details: {},
    });
    return ok({ mode: "execute", action, id, result });
  }

  private async executeSend(input: SaleInvoiceExecuteInput): Promise<OperationOutcome<SaleInvoiceOperationResult>> {
    const request = completeDeliveryRequest(desandboxAllStrings(input.payload ?? {}) as Partial<SaleInvoiceDeliveryRequest>);
    if (!request) return fail("delivery_channel_required", deliveryChannelRequired(input.payload ?? {}));
    let result;
    try { result = await this.api.saleInvoices.sendEinvoice(input.id!, request); } catch (error) { return this.uncertain("sendEinvoice", input.id!, error); }
    logAudit({
      tool: "manage_sale_invoice", action: "SENT", entity_type: "sale_invoice", entity_id: input.id!,
      summary: `Sent sale invoice ${input.id!}`,
      details: { send_einvoice: request.send_einvoice, send_email: request.send_email },
    });
    return ok({ mode: "execute", action: "send", id: input.id!, result });
  }
}

export function createSaleInvoiceOperations(api: ApiContext, runtimeSafetyContext: RuntimeSafetyContext): SaleInvoiceOperations {
  return new SaleInvoiceOperationsImpl(api, runtimeSafetyContext);
}
