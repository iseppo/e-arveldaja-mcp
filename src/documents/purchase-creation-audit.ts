import { InvoiceCreationError, type PurchaseInvoicesApi } from "../api/purchase-invoices.api.js";
import { logAudit, type AuditEntry } from "../audit-log.js";

/** Callers audit success after their own follow-up. A failed totals step
 * already has a known creation, even when cleanup removed the only record. */
export async function createWithFollowUpAudit(
  invoices: PurchaseInvoicesApi,
  tool: "create_purchase_invoice" | "create_purchase_invoice_from_pdf" | "process_accounting_document" | "apply_transaction_classifications",
  ...args: Parameters<PurchaseInvoicesApi["createAndSetTotals"]>
) {
  try {
    return await invoices.createAndSetTotals(...args);
  } catch (error) {
    if (error instanceof InvoiceCreationError) {
      const entry: Pick<AuditEntry, "tool" | "entity_type" | "entity_id" | "details"> = {
        tool, entity_type: "purchase_invoice", entity_id: error.invoiceId,
        details: { follow_up_failed: true, cleanup: error.cleanup, automatic_retry_forbidden: true },
      };
      logAudit({ ...entry, action: "CREATED", summary: "Purchase invoice created. The totals follow-up failed." });
      if (error.cleanup === "deleted") {
        logAudit({ ...entry, action: "DELETED", summary: "Unconfirmed draft deleted after the totals follow-up failed." });
      }
    }
    throw error;
  }
}
