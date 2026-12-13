import type { ApiContext } from "../tools/crud/shared.js";
import type { PurchaseInvoiceItem } from "../types/api.js";
import { logAudit } from "../audit-log.js";
import { classifyMutationFailure } from "../mutation-outcome.js";
import { plainFailureOutcome } from "../operation-outcome.js";
import { InvoiceCreationError, draftCleanupStatus, draftDeletionFailure } from "../api/purchase-invoices.api.js";
import { log } from "../logger.js";
import { recordReceiptAttachmentDigest, sha256OfBase64 } from "../receipts/attachment-digest-store.js";

export function documentCreationFailure(code: "invoice_creation_failed" | "document_upload_failed", failure: InvoiceCreationError) {
  const { invoiceId, cleanup, next_actions } = failure;
  return plainFailureOutcome<never>(code, failure.message, "never", {
    mutationOccurred: true,
    invoiceCleanup: { invoiceId, cleanup, next_actions },
    ...(cleanup === "deleted" ? {} : { mutatedObjects: [{ type: "purchase_invoice", id: invoiceId }] }),
  });
}

/** Only a definitive upload refusal permits cleanup of a freshly verified draft. */
export async function uploadSourceDocumentOrDelete(
  api: ApiContext,
  invoiceId: number,
  fileName: string,
  contentsBase64: string,
  tool: string,
  expectedFingerprint: string,
): Promise<InvoiceCreationError | undefined> {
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
    // The success audit pair is unreachable on these paths. Keep the known
    // creation and outcome without logging filenames, bytes or upstream text.
    const auditCreation = (cleanup: InvoiceCreationError["cleanup"]) => {
      logAudit({ tool, action: "CREATED", entity_type: "purchase_invoice", entity_id: invoiceId,
        summary: "Purchase invoice created. Source document upload was not confirmed.",
        details: { upload: cleanup === "not_attempted" ? "unknown" : "refused", cleanup, automatic_retry_forbidden: true } });
    };
    if (classifyMutationFailure(error) === "indeterminate") {
      auditCreation("not_attempted");
      return new InvoiceCreationError(
        `Purchase invoice ${invoiceId} was created but the upload outcome is unknown: ${message}. No deletion attempted. Check the invoice and its attachments before any new plan.`,
        invoiceId, { cause: error, cleanup: "not_attempted" });
    }
    try {
      await api.purchaseInvoices.discardCreatedInvoice(invoiceId, expectedFingerprint);
    } catch (deleteError: unknown) {
      const cleanup = draftCleanupStatus(deleteError);
      auditCreation(cleanup);
      return new InvoiceCreationError(
        `Purchase invoice ${invoiceId} was created but source document upload failed: ${message}. ` + draftDeletionFailure(invoiceId, deleteError),
        invoiceId, { cause: error, cleanup, cleanupError: deleteError });
    }
    // A deleted draft leaves no trace in e-arveldaja: the local audit log is the record.
    auditCreation("deleted");
    logAudit({ tool, action: "DELETED", entity_type: "purchase_invoice", entity_id: invoiceId,
      summary: "Created unconfirmed draft deleted after the source document upload failed.",
      details: { follow_up_failed: true } });
    return new InvoiceCreationError(`Purchase invoice ${invoiceId} was created but source document upload failed and the unconfirmed draft was deleted: ${message}`,
      invoiceId, { cause: error, cleanup: "deleted" });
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
