import { RECEIPT_ATTACHMENT_PRIORITY_WINDOW_DAYS } from "../ledger-evidence/windows.js";
import { createHash } from "node:crypto";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { isNotFoundHttpError } from "../http-client.js";
import { join } from "node:path";
import { companyLedgerLockScope } from "../booking-guard.js";
import { getGlobalConfigDir } from "../config.js";
import { withOwnedFileLock } from "../file-lock.js";
import type { ApiContext } from "../tools/crud-tools.js";
import { isInvalidatedPurchaseInvoice, normalizeInvoiceNumberForComparison } from "../purchase-invoice-status.js";
import { receiptAttachmentDigestStore } from "./attachment-digest-store.js";
import { MAX_ATTACHMENT_CHECKS } from "./already-booked.js";

// Keep only a company-scoped digest and journal id. A crash or uncertain
// response leaves a permanent hold, even if a fresh ledger read is empty.
export async function ownerReceiptKey(api: ApiContext, digest: string): Promise<string> {
  const company = await companyLedgerLockScope(api);
  if (!company || !/^[a-f0-9]{64}$/.test(digest)) throw new Error("Missing owner receipt identity.");
  return createHash("sha256").update(company).update("\0").update(digest).digest("hex");
}

function marker(key: string) {
  return join(getGlobalConfigDir(), "owner-receipts", key);
}

export interface OwnerReceiptHold {
  code: "owner_expense_replacement_invalid" | "owner_expense_guard_unavailable" | "owner_expense_booking_uncertain"
    | "owner_expense_already_booked" | "owner_expense_journal_missing" | "own_company_identity_unavailable";
  journal_id?: number;
  message: string;
}

export async function ownerReceiptHold(key: string, api: ApiContext, replacementId?: number): Promise<OwnerReceiptHold | undefined> {
  let value: string;
  try {
    value = await readFile(marker(key), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return replacementId === undefined ? undefined : {
        code: "owner_expense_replacement_invalid", message: "There is no linked journal to replace. Prepare again without replaces_deleted_journal_id.",
      };
    }
    return { code: "owner_expense_guard_unavailable", message: "Cannot check prior owner receipt bookings. Check local configuration storage before retrying." };
  }
  const match = /^pending\n([1-9]\d*)\n$/.exec(value);
  const id = Number(match?.[1]);
  if (!Number.isSafeInteger(id) || id < 1) return {
    code: "owner_expense_booking_uncertain", message: "An owner journal may already exist for this receipt. Do not retry. Reconcile the drafts and registered journals with the owner before any manual correction.",
  };
  const unavailable: OwnerReceiptHold = { code: "owner_expense_guard_unavailable", journal_id: id, message: `Could not verify linked owner journal ${id}. Check the journal before taking any further action.` };
  try {
    api.journals.invalidateListCache();
    const journal = await api.journals.get(id);
    if (journal?.id !== id) return unavailable;
    if (!journal.is_deleted) return {
      code: "owner_expense_already_booked", journal_id: id, message: `This receipt was linked to owner journal ${id}. Inspect that journal and its registration status before making any correction.`,
    };
  } catch (error) {
    if (!isNotFoundHttpError(error)) return unavailable;
  }
  if (replacementId === id) return undefined;
  return {
    code: "owner_expense_journal_missing", journal_id: id,
    message: `Linked owner journal ${id} is missing or deleted. After the owner verifies no replacement exists and approves rebooking, set item.owner_expense.replaces_deleted_journal_id to ${id} and prepare a new plan for approval.`,
  };
}

export function withOwnerReceiptLock<T>(key: string, run: () => Promise<T>) {
  return withOwnedFileLock(`${marker(key)}.lock`, run, { timeoutMs: 30_000, pollMs: 25 });
}

// Unlike the batch's best-effort already-booked preview, inability to verify a
// candidate must stop an owner write. Source hashes are hints, not proof: a
// document can be replaced in the UI even without changing its attachment ID.
export async function ownerPurchaseHold(
  api: ApiContext, digest: string, receipt: { document_number: string | null; total: number; journal_date: string },
) {
  const unavailable = { code: "owner_purchase_check_unavailable",
    message: "Cannot rule out a matching purchase attachment. Check purchase invoices and retry the review. Nothing was booked." };
  try {
    receiptAttachmentDigestStore.reset();
    const records = receiptAttachmentDigestStore.read() ?? [];
    const candidates = new Set(records.filter(record => record.sha256 === digest).map(record => record.entity_id));
    const remaining = new Set<number>();
    api.purchaseInvoices.invalidateListCache();
    const number = normalizeInvoiceNumberForComparison(receipt.document_number);
    for (const invoice of await api.purchaseInvoices.listAll()) {
      if (isInvalidatedPurchaseInvoice(invoice) || invoice.base_document_files_id == null) continue;
      const byNumber = number && normalizeInvoiceNumberForComparison(invoice.number) === number;
      const days = Math.abs(Date.parse(invoice.create_date?.slice(0, 10) ?? "") - Date.parse(receipt.journal_date)) / 86_400_000;
      const byAmount = invoice.gross_price == null || Math.abs(invoice.gross_price - receipt.total) < 0.005;
      if (!invoice.id) return unavailable;
      // Prioritize likely matches, but an attachment can be uploaded against
      // any date, total or number, including through another connection.
      if (byNumber || (byAmount && (!Number.isFinite(days) || days <= RECEIPT_ATTACHMENT_PRIORITY_WINDOW_DAYS))) candidates.add(invoice.id);
      else remaining.add(invoice.id);
    }
    for (const id of remaining) candidates.add(id);
    let checked = 0;
    for (const id of candidates) {
      if (++checked > MAX_ATTACHMENT_CHECKS) return {
        ...unavailable,
        message: `The purchase attachment review exceeded ${MAX_ATTACHMENT_CHECKS} checks. Compare the receipt against purchase documents manually before booking. Nothing was booked.`,
      };
      api.purchaseInvoices.invalidateListCache();
      let current;
      try {
        current = await api.purchaseInvoices.get(id);
      } catch (error) {
        if (isNotFoundHttpError(error)) continue;
        throw error;
      }
      if (current.id !== id) return unavailable;
      if (isInvalidatedPurchaseInvoice(current) || current.base_document_files_id == null) continue;
      const document = await api.purchaseInvoices.getDocument(id);
      const contents = document?.contents?.replace(/\s+/g, "");
      if (!contents) return unavailable;
      const bytes = Buffer.from(contents, "base64");
      if (bytes.toString("base64") !== contents) return unavailable;
      if (createHash("sha256").update(bytes).digest("hex") === digest) return {
        code: "owner_receipt_already_attached",
        message: `This receipt is attached to purchase invoice ${id}. Inspect the invoice before making any correction. Nothing was booked.`,
      };
    }
    return undefined;
  } catch {
    return unavailable;
  }
}

// Called only under the receipt lock, after the existing journal check.
// Exclusive creation also closes the race against other processes.
export async function reserveOwnerReceipt(key: string, replacementId?: number) {
  // The replacement id has already been bound and rechecked under this lock.
  await writeFile(marker(key), "pending\n", { flag: replacementId !== undefined ? "w" : "wx", mode: 0o600, flush: true });
}

export async function releaseRejectedOwnerReceipt(key: string, replacementId?: number) {
  // A rejected replacement must still remember the prior ID in case that
  // journal is restored before the owner can approve a corrected booking.
  if (replacementId !== undefined) return recordOwnerReceipt(key, replacementId);
  await unlink(marker(key));
}

export async function recordOwnerReceipt(key: string, id: number | undefined) {
  if (!id || !Number.isSafeInteger(id) || id < 1) throw new Error("Owner journal id missing.");
  await writeFile(marker(key), `${id}\n`, { flag: "a", mode: 0o600, flush: true });
}
