import { wrapUntrustedOcr } from "../mcp-json.js";
import type { ApiContext } from "../tools/crud/shared.js";

export const INVOICE_TEMPLATE_REQUIRED = "invoice_template_required";

/** The template the server filled in; absent when the caller gave one. */
export interface DefaultInvoiceTemplate { readonly id: number; readonly name: string }

/**
 * RIK refuses a sale invoice without cl_templates_id (409, live 2027-01-02). Fill in the invoice settings' template,
 * else the only one; never choose between several. Both lists are cached reference data.
 */
export async function resolveInvoiceTemplate(api: ApiContext, given: unknown): Promise<
  | { readonly ok: true; readonly id: unknown; readonly filled?: DefaultInvoiceTemplate }
  | { readonly ok: false; readonly error: string }
> {
  if (given != null && given !== "") return { ok: true, id: given };
  const [templates, settings] = await Promise.all([api.readonly.getTemplates(), api.readonly.getInvoiceInfo()]);
  const template = templates.find(row => row.id === settings.cl_templates_id) ?? (templates.length === 1 ? templates[0] : undefined);
  if (template) return { ok: true, id: template.id, filled: { id: template.id, name: template.name } };
  const list = templates.map(row => `${row.id} (${wrapUntrustedOcr(row.name) ?? "no name"})`).join(", ");
  return {
    ok: false,
    error: "e-arveldaja needs an invoice template, and the invoice settings name no usable default. " + (list
      ? `Ask the owner which one to use and give its ID as cl_templates_id: ${list}.`
      : "It lists no templates: add one in e-arveldaja, then give its ID as cl_templates_id."),
  };
}
