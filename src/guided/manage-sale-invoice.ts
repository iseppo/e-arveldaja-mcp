import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { registerTool } from "../mcp-compat.js";
import { toMcpJson } from "../mcp-json.js";
import { batch } from "../annotations.js";
import { renderExternalEntity } from "../external-text-renderer.js";
import { applyListView } from "../list-views.js";
import { coerceId, jsonObjectInput, parseJsonObject } from "../tools/crud-tools.js";
import type { ApiContext } from "../tools/crud-tools.js";
import { assertRuntimeSafetyContext, type RuntimeSafetyContext } from "../runtime-safety-context.js";
import { createSaleInvoiceOperations } from "../sales/invoice-operations.js";
import { failureResponsePayload } from "../operation-outcome.js";
import { type SaleInvoiceBankRefChange, type SaleInvoiceVatCheck } from "../tools/crud/sale-invoices.js";
import type {
  SaleInvoiceMutationAction,
  SaleInvoiceReadAction,
  SaleInvoiceReadResult,
} from "../sales/invoice-types.js";

// GUIDED-SALES FAÇADE. `manage_sale_invoice` absorbs all 11 granular
// sale-invoice tools behind read/prepare/execute modes over the typed
// SaleInvoiceOperations. mode='read' (list/get/document/xml/delivery_options)
// replaces list_/get_sale_invoice in the guided-sales surface. EVERY mutation,
// destructive action AND send is a two-call prepare -> execute over a plan
// handle — a real e-invoice send is never one-shot. This name does NOT match the
// directDestructiveCrud regex, so destructive-via-mode+plan-handle is allowed in
// guided-sales. Calls NO MCP handler, surfaces no delegated tool name. Read
// echoes go through renderExternalEntity (trusted CRUD, not OCR-wrapping).

const READ_ACTIONS = new Set<SaleInvoiceReadAction>(["list", "get", "document", "xml", "delivery_options"]);
const MUTATION_ACTIONS = new Set<SaleInvoiceMutationAction>(["create", "update", "delete", "confirm", "invalidate", "send", "recurring"]);

function textResult(payload: Record<string, unknown>, isError = false) {
  return { ...(isError ? { isError: true } : {}), content: [{ type: "text" as const, text: toMcpJson(payload) }] };
}

function renderRead(value: SaleInvoiceReadResult, view: "brief" | "full" | undefined): Record<string, unknown> {
  if (value.action === "list") {
    const page = value.data as { current_page?: number; total_pages?: number; items?: unknown[] };
    const items = renderExternalEntity("sale_invoice", applyListView("sale_invoice", page.items ?? [], view));
    return { mode: "read", action: "list", page: page.current_page, total_pages: page.total_pages, items };
  }
  if (value.action === "get") {
    return { mode: "read", action: "get", record: renderExternalEntity("sale_invoice", value.data) };
  }
  return { mode: "read", action: value.action, data: value.data };
}

/** The manage_sale_invoice mode='execute' success payload. */
export interface ManageSaleInvoiceExecutePayload {
  mode: "execute";
  action: SaleInvoiceMutationAction;
  id?: number;
  result: unknown;
  /** create / update: VAT check of a fresh readback (e-arveldaja can keep VAT that was asked to be removed). */
  vat_check?: SaleInvoiceVatCheck;
  /** update / confirm: present only when the payment reference changed. */
  bank_ref_number_changed?: SaleInvoiceBankRefChange;
  warnings?: string[];
  mutation_occurred: true;
}

/**
 * The plan binds only a digest of the reviewed payload, not the payload, so
 * execute must be sent the same action, id and payload again (anything else
 * is plan_drift).
 */
export function executeNextStep(action: SaleInvoiceMutationAction, id: number | undefined): string {
  const idText = id !== undefined ? ` id=${id}` : "";
  const bindsPayload = action === "create" || action === "update" || action === "send" || action === "recurring";
  return `After explicit approval, call manage_sale_invoice mode='execute' action='${action}'${idText} with this plan_handle` +
    (bindsPayload ? " and exactly the same payload as this prepare (the plan stores only its fingerprint; an omitted or changed payload is refused as plan_drift)." : ".");
}

interface ManageArgs {
  mode?: "read" | "prepare" | "execute";
  action?: string;
  id?: number;
  plan_handle?: string;
  payload?: unknown;
  view?: "brief" | "full";
  page?: number;
  date_from?: string;
  date_to?: string;
  status?: string;
  payment_status?: string;
  clients_id?: number;
  release_indeterminate?: string;
}

export function registerManageSaleInvoiceTool(
  server: McpServer,
  api: ApiContext,
  runtimeSafetyContext: RuntimeSafetyContext,
): void {
  assertRuntimeSafetyContext(runtimeSafetyContext);
  const operations = createSaleInvoiceOperations(api, runtimeSafetyContext);

  registerTool(server,
    "manage_sale_invoice",
    "Unified sale-invoice entry point. mode='read' (action list/get/document/xml/delivery_options) reads invoices. Mutations use the two-call gate: mode='prepare' (action create/update/delete/confirm/invalidate/send/recurring) returns a plan_handle; after explicit approval mode='execute' with that plan_handle and the same action, id and payload runs it. confirm shows a fresh invoice snapshot for review and refuses changed contents or an unavailable fresh read before registration; prepare again after plan_drift. send dispatches a REAL e-invoice and is never one-shot. recurring clones previous-month confirmed invoices into DRAFT recurring invoices (params in payload). create/update answers carry vat_check from a fresh readback; update/confirm warn when the payment reference changed (re-download the PDF before sending). Do not run update and confirm in parallel: execute confirm only after the update execute returned ok.",
    {
      mode: z.enum(["read", "prepare", "execute"]).optional().describe("read (default), prepare (mint plan handle), or execute (consume it)."),
      action: z.string().optional().describe("read: list|get|document|xml|delivery_options. prepare/execute: create|update|delete|confirm|invalidate|send|recurring."),
      id: coerceId.optional().describe("Invoice ID (required for everything except list/create/recurring)."),
      plan_handle: z.string().optional().describe("Execution-plan handle from mode='prepare'. Required for mode='execute'."),
      release_indeterminate: z.string().optional().describe("prepare create only: explicitly release an uncertain-create marker after the owner checks no invoice exists and the earlier POST can no longer complete. This call issues no plan; prepare again separately."),
      payload: jsonObjectInput.optional().describe("create/update fields (items: custom_title at most 200 characters; vat_rate 0 = no VAT), send request ({send_einvoice, send_email, email_addresses, ...}), or recurring params ({source_month:YYYY-MM, target_date:YYYY-MM-DD, target_journal_date:YYYY-MM-DD, invoice_ids?, auto_confirm?}). For create, pass EITHER clients_id OR an inline client to resolve-or-create a customer ({name, reg_code?, vat_no?, iban?, country?}); on any identity conflict the create is refused and neither the client nor the invoice is created."),
      view: z.enum(["brief", "full"]).optional().describe("read=list: brief (default) or full."),
      page: z.number().int().positive().optional().describe("read=list: page number."),
      date_from: z.string().optional().describe("read=list: revenue date on/after (YYYY-MM-DD)."),
      date_to: z.string().optional().describe("read=list: revenue date on/before (YYYY-MM-DD)."),
      status: z.string().optional().describe("read=list: PROJECT|CONFIRMED."),
      payment_status: z.string().optional().describe("read=list: PAID|PARTIALLY_PAID|NOT_PAID (unpaid rows read back with payment_status \"\" or null)."),
      clients_id: z.number().int().positive().optional().describe("read=list: filter by customer."),
    },
    { ...batch, title: "Manage Sale Invoice" },
    async (args: ManageArgs) => {
      const mode = args.mode ?? "read";
      if (args.release_indeterminate !== undefined && (typeof args.release_indeterminate !== "string" || mode !== "prepare" || args.action !== "create" || !args.release_indeterminate.trim())) {
        return textResult({ error: "release_indeterminate is accepted only for prepare create with a nonempty marker.", category: "invalid_recovery_release" }, true);
      }

      if (mode === "read") {
        const action = (args.action as SaleInvoiceReadAction | undefined) ?? (args.id !== undefined ? "get" : "list");
        if (!READ_ACTIONS.has(action)) return textResult({ error: `Unknown read action "${action}"`, category: "invalid_read_action" }, true);
        const outcome = await operations.run({
          mode: "read",
          action,
          ...(args.id !== undefined ? { id: args.id } : {}),
          ...(args.view !== undefined ? { view: args.view } : {}),
          filters: {
            ...(args.page !== undefined ? { page: args.page } : {}),
            ...(args.date_from !== undefined ? { date_from: args.date_from } : {}),
            ...(args.date_to !== undefined ? { date_to: args.date_to } : {}),
            ...(args.status !== undefined ? { status: args.status } : {}),
            ...(args.payment_status !== undefined ? { payment_status: args.payment_status } : {}),
            ...(args.clients_id !== undefined ? { clients_id: args.clients_id } : {}),
          },
        });
        if (!outcome.ok) return textResult({ error: outcome.error.message, category: outcome.error.code }, true);
        if (outcome.value.mode !== "read") return textResult({ error: "unexpected", category: "internal" }, true);
        return textResult(renderRead(outcome.value, args.view));
      }

      const action = args.action as SaleInvoiceMutationAction | undefined;
      if (action === undefined || !MUTATION_ACTIONS.has(action)) {
        return textResult({ error: "action is required for prepare/execute (create|update|delete|confirm|invalidate|send)", category: "missing_action" }, true);
      }
      const payload = args.payload !== undefined ? parseJsonObject(args.payload, "payload") : undefined;

      if (mode === "prepare") {
        const outcome = await operations.run({ mode: "prepare", action, ...(args.id !== undefined ? { id: args.id } : {}), ...(payload !== undefined ? { payload } : {}), ...(args.release_indeterminate !== undefined ? { releaseIndeterminate: args.release_indeterminate } : {}) });
        if (!outcome.ok) return textResult(failureResponsePayload(outcome.error), true);
        if (outcome.value.mode === "recovery") return textResult({ status: "recovery_released", released_marker: outcome.value.releasedMarker, mutation_occurred: false, next_step: "Prepare create again without release_indeterminate; a new uncached existence check runs before issuing a plan." });
        if (outcome.value.mode !== "prepare") return textResult({ error: "unexpected", category: "internal" }, true);
        return textResult({
          status: "ready_for_approval",
          mode: "prepare",
          action,
          plan_handle: outcome.value.planHandle,
          projection: outcome.value.projection,
          next_step: executeNextStep(action, args.id),
          mutation_occurred: false,
        });
      }

      // mode === "execute"
      const outcome = await operations.run({
        mode: "execute",
        action,
        ...(args.id !== undefined ? { id: args.id } : {}),
        planHandle: args.plan_handle,
        ...(payload !== undefined ? { payload } : {}),
      });
      // The inline-customer rollback codes are raised AFTER a client row exists.
      // Reporting them as mutation_occurred:false left an active customer in
      // e-arveldaja with the response denying any write.
      if (!outcome.ok) return textResult(failureResponsePayload(outcome.error), true);
      if (outcome.value.mode !== "execute") return textResult({ error: "unexpected", category: "internal" }, true);
      const value = outcome.value;
      const executed: ManageSaleInvoiceExecutePayload = {
        mode: "execute", action, ...(value.id !== undefined ? { id: value.id } : {}), result: value.result,
        ...(value.vatCheck !== undefined ? { vat_check: value.vatCheck } : {}),
        ...(value.bankRefNumberChanged !== undefined ? { bank_ref_number_changed: value.bankRefNumberChanged } : {}),
        ...(value.warnings !== undefined ? { warnings: [...value.warnings] } : {}),
        mutation_occurred: true,
      };
      return textResult({ ...executed });
    },
  );
}
