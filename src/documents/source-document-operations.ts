import type { ApiContext } from "../tools/crud/shared.js";
import type { PurchaseInvoiceItem } from "../types/api.js";
import { logAudit } from "../audit-log.js";
import { log } from "../logger.js";
import { recordReceiptAttachmentDigest, sha256OfBase64 } from "../receipts/attachment-digest-store.js";

/**
 * Upload the source document to a just-created draft purchase invoice. On an
 * upload failure the unconfirmed draft is deleted (invalidate is refused for an
 * unregistered draft) and the failure message returned (naming whether the
 * automatic deletion also failed); undefined means the document was uploaded.
 * Shared by create_purchase_invoice_from_pdf and process_accounting_document,
 * which wrap the message in their own error shape.
 */
export async function uploadSourceDocumentOrDelete(
  api: ApiContext,
  invoiceId: number,
  fileName: string,
  contentsBase64: string,
  tool: string,
): Promise<string | undefined> {
  try {
    await api.purchaseInvoices.uploadDocument(invoiceId, fileName, contentsBase64);
    // #4(b): remember which bytes this invoice carries (a hint; a store failure never fails the upload).
    const digestNote = recordReceiptAttachmentDigest({
      sha256: sha256OfBase64(contentsBase64), entity_id: invoiceId,
      base_document_files_id: null, number: null, clients_id: null, gross_price: null,
    });
    if (digestNote !== undefined) log("warning", digestNote);
    return undefined;
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    try {
      await api.purchaseInvoices.delete(invoiceId);
    } catch (deleteError: unknown) {
      const deleteMessage = deleteError instanceof Error ? deleteError.message : String(deleteError);
      return `Purchase invoice ${invoiceId} was created but source document upload failed: ${message}. ` +
        `Automatic deletion of the unconfirmed draft also failed: ${deleteMessage}. Delete it with delete_purchase_invoice (id ${invoiceId}) before any new attempt.`;
    }
    // A deleted draft leaves no trace in e-arveldaja: the local audit log is the record.
    logAudit({ tool, action: "DELETED", entity_type: "purchase_invoice", entity_id: invoiceId,
      summary: "Created unconfirmed draft deleted after the source document upload failed.",
      details: { file_name: fileName, follow_up_failed: true } });
    return `Purchase invoice ${invoiceId} was created but source document upload failed and the unconfirmed draft was deleted: ${message}`;
  }
}

/** The CREATED + UPLOADED audit pair for a purchase invoice booked from a source document. */
export function logDocumentPurchaseInvoiceAudit(entry: {
  tool: string;
  invoiceId: number;
  createdSummary: string;
  supplierName: string;
  invoiceNumber: string;
  invoiceDate: string;
  totalVat: number | undefined;
  totalGross: number | undefined;
  items: PurchaseInvoiceItem[];
  fileName: string;
}): void {
  logAudit({
    tool: entry.tool, action: "CREATED", entity_type: "purchase_invoice",
    entity_id: entry.invoiceId,
    summary: entry.createdSummary,
    details: {
      supplier_name: entry.supplierName, invoice_number: entry.invoiceNumber,
      invoice_date: entry.invoiceDate, total_vat: entry.totalVat, total_gross: entry.totalGross,
      items: entry.items.map(i => ({ title: i.custom_title, cl_purchase_articles_id: i.cl_purchase_articles_id, total_net_price: i.total_net_price })),
      file_name: entry.fileName,
    },
  });
  logAudit({
    tool: entry.tool, action: "UPLOADED", entity_type: "purchase_invoice",
    entity_id: entry.invoiceId,
    summary: `Uploaded document to purchase invoice ${entry.invoiceId}`,
    details: { file_name: entry.fileName },
  });
}
