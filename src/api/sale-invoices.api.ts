import type { HttpClient } from "../http-client.js";
import type { SaleInvoice, SaleInvoiceDeliveryOptions, SaleInvoiceDeliveryRequest, ApiResponse, ApiFile } from "../types/api.js";
import type { CreateSaleInvoiceRequest, UpdateSaleInvoiceRequest } from "../types/mutations.js";
import { BaseResource } from "./base-resource.js";

/** The spec requires both channel flags: an unselected channel is sent as
 * false. Undefined when no channel is selected (nothing to deliver). */
export function completeDeliveryRequest(request: Partial<SaleInvoiceDeliveryRequest>): SaleInvoiceDeliveryRequest | undefined {
  const sendEinvoice = request.send_einvoice === true;
  const sendEmail = request.send_email === true;
  if (!sendEinvoice && !sendEmail) return undefined;
  return { ...request, send_einvoice: sendEinvoice, send_email: sendEmail };
}

/** The refusal when no channel is selected; names a flag that is not a boolean (only true selects a channel). */
export function deliveryChannelRequired(request: Partial<Record<"send_einvoice" | "send_email", unknown>>): string {
  const notBoolean = (["send_einvoice", "send_email"] as const)
    .filter(field => request[field] !== undefined && typeof request[field] !== "boolean")
    .map(field => ` ${field} is ${String(JSON.stringify(request[field])).slice(0, 40)}, not true or false.`);
  return `Select at least one delivery channel: send_einvoice or send_email true. Nothing was sent.${notBoolean.join("")}`;
}

export class SaleInvoicesApi extends BaseResource<SaleInvoice> {
  constructor(client: HttpClient) {
    super(client, "/sale_invoices");
  }

  // Narrow the create/update boundary from `Partial<SaleInvoice>` to request
  // types that omit server-managed fields (id, number, status, payment_status,
  // journals/settlements/transactions/deliveries back-refs, …). Delegates to the
  // shared write layer.
  override async create(data: CreateSaleInvoiceRequest): Promise<ApiResponse> {
    return super.create(data);
  }

  override async update(id: number, data: UpdateSaleInvoiceRequest): Promise<ApiResponse> {
    return super.update(id, data);
  }

  /**
   * `beforeSend` runs synchronously right before the registration request is
   * sent (after any rate-limit wait or retry delay); a throw sends nothing.
   */
  async confirm(id: number, options?: { beforeSend?: () => void }): Promise<ApiResponse> {
    // Registering a sale invoice creates a journal server-side — bust the
    // journals cache so trial balance / aging / list_journals don't serve
    // stale data missing the new registration journal. Linked transactions'
    // displayed state can change too (parity with purchase invoices).
    return this.writer.write({
      action: "register", id,
      nextAction: `Re-read sale invoice ${id} and check whether it is already confirmed before retrying.`,
      ...(options?.beforeSend ? { beforeSend: options.beforeSend } : {}),
    });
  }

  async invalidate(id: number): Promise<ApiResponse> {
    return this.writer.write({
      action: "invalidate", id,
      nextAction: `Re-read sale invoice ${id} and check whether it is already invalidated before retrying.`,
    });
  }

  async getDeliveryOptions(id: number): Promise<SaleInvoiceDeliveryOptions> {
    return this.client.get<SaleInvoiceDeliveryOptions>(`/sale_invoices/${id}/delivery_options`);
  }

  async getSystemPdf(id: number): Promise<ApiFile> {
    return this.client.get<ApiFile>(`/sale_invoices/${id}/pdf_system`);
  }

  async getSystemXml(id: number): Promise<ApiFile> {
    return this.client.get<ApiFile>(`/sale_invoices/${id}/xml`);
  }

  async sendEinvoice(id: number, request: SaleInvoiceDeliveryRequest): Promise<ApiResponse> {
    // Defensive: delivery currently updates only the invoice itself, but
    // if the server ever posts an e-invoice-delivery journal we would
    // otherwise serve stale journal lists. Keep parity with confirm/invalidate.
    return this.writer.write({
      action: "deliver", id, body: request,
      nextAction: `Re-read sale invoice ${id} and check its delivery status before retrying; the e-invoice may already have been sent.`,
    });
  }
}
