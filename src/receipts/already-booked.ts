import { RECEIPT_SAME_GROSS_WINDOW_DAYS } from "../ledger-evidence/windows.js";
import type { ApiContext } from "../tools/crud-tools.js";
import type { PurchaseInvoice } from "../types/api.js";
import { isInvalidatedPurchaseInvoice } from "../purchase-invoice-status.js";
import { isNotFoundHttpError } from "../http-client.js";
import { findInvoiceNumberMatchesAnySupplier } from "../tools/receipt-inbox-matching.js";
import { matchesPurchaseAmountDate } from "../documents/duplicate-evidence.js";
import {
  receiptAttachmentDigestStore,
  sha256OfDownloadedDocument,
  type ReceiptAttachmentDigestRecord,
} from "./attachment-digest-store.js";

/** Hold code of a receipt whose eligible attachment candidates were not all examined (Astra EV3 I1). */
export const ATTACHMENT_CHECK_INCOMPLETE = "attachment_check_incomplete" as const;

/** Attachment downloads (checks + backfill) per batch run, shared by every file; each invoice is read at most once. */
export const MAX_ATTACHMENT_CHECKS = 20;

/**
 * Fresh invoice reads (GET past the cache) per batch run, shared by every file. A read whose attachment id a
 * stored digest record already names spends no download, so a re-scan of a booked folder needs reads, not
 * downloads. 200 covers ~100 receipts at two candidates each and is ~20 s at the client's ~10 requests/s; past
 * it a candidate stays unexamined (the file is held), never "no match".
 */
export const MAX_ATTACHMENT_READS = 200;

export interface AttachmentCheckBudget {
  /** Downloads left (MAX_ATTACHMENT_CHECKS). */
  remaining: number;
  exhausted: boolean;
  /** Fresh invoice reads taken in this run (at most MAX_ATTACHMENT_READS). */
  reads: number;
  /**
   * Backfill hashes taken in this run, by invoice id (null = not hashable). The dry run never uploads, so one
   * fresh download per invoice serves every later receipt of the run without spending the budget again.
   */
  hashed: Map<number, ReceiptAttachmentDigestRecord | null>;
  /** Backfill reads that failed in this run: unresolved for every later receipt too (never "no match"). */
  failed: Set<number>;
  /** Read, but its bytes needed a download after the downloads were spent: unresolved for the rest of the run, not re-read. */
  undownloaded: Set<number>;
}

export function newAttachmentCheckBudget(): AttachmentCheckBudget {
  return { remaining: MAX_ATTACHMENT_CHECKS, exhausted: false, reads: 0, hashed: new Map(), failed: new Set(), undownloaded: new Set() };
}

export interface AttachedInvoice {
  invoice_id: number;
  base_document_files_id: number;
}

function digestKey(record: Pick<ReceiptAttachmentDigestRecord, "sha256" | "entity_id">): string {
  return `${record.sha256}:${record.entity_id}`;
}

function take(budget: AttachmentCheckBudget): boolean {
  if (budget.remaining <= 0) {
    budget.exhausted = true;
    return false;
  }
  budget.remaining -= 1;
  return true;
}

/** The digest record of bytes `sha256` just downloaded from invoice `invoiceId` (read as `invoice`). */
function freshDigestRecord(sha256: string, invoiceId: number, fileId: number, invoice: PurchaseInvoice): ReceiptAttachmentDigestRecord {
  return {
    sha256, entity: "purchase_invoice", entity_id: invoiceId, base_document_files_id: fileId,
    number: invoice.number ?? null, clients_id: invoice.clients_id ?? null, gross_price: invoice.gross_price ?? null,
    recorded_at: new Date().toISOString(),
  };
}

/**
 * The bytes a stored record proves for attachment `fileId` of invoice `invoiceId`: every PUT gives the invoice a
 * new attachment id, also for identical bytes, and the download is byte-identical to the upload (live
 * 2026-12-17), so a record of the same invoice and attachment id names its current bytes. Several records of that
 * pair naming different bytes prove nothing (undefined: download).
 */
function recordedBytes(records: readonly ReceiptAttachmentDigestRecord[], invoiceId: number, fileId: number): string | undefined {
  const named = new Set(records.filter(record => record.entity_id === invoiceId && record.base_document_files_id === fileId)
    .map(record => record.sha256));
  return named.size === 1 ? [...named][0] : undefined;
}

type CandidateRead =
  /** The run's read cap, or its download budget when the bytes needed one, is spent. */
  | { status: "unexamined" }
  /** The invoice read or the attachment download failed, or decoded to no bytes. */
  | { status: "failed" }
  /** The fresh invoice read answered 404. */
  | { status: "not_found" }
  /** Its current bytes (null: voided or without an attachment); `downloaded` false = named by a stored record. */
  | { status: "examined"; examined: ReceiptAttachmentDigestRecord | null; downloaded: boolean };

/**
 * One fresh read of a candidate invoice past the cache (spends a read), then its current bytes: from a stored
 * record of the same invoice and attachment id (no download), else a download (spends one of the run's
 * MAX_ATTACHMENT_CHECKS).
 */
async function readCandidate(
  api: ApiContext,
  invoiceId: number,
  records: readonly ReceiptAttachmentDigestRecord[],
  budget: AttachmentCheckBudget,
): Promise<CandidateRead> {
  if (budget.undownloaded.has(invoiceId)) return { status: "unexamined" };
  if (budget.reads >= MAX_ATTACHMENT_READS) {
    budget.exhausted = true;
    return { status: "unexamined" };
  }
  budget.reads += 1;
  let invoice: PurchaseInvoice;
  try {
    api.purchaseInvoices.invalidateListCache();
    invoice = await api.purchaseInvoices.get(invoiceId);
  } catch (error) {
    return isNotFoundHttpError(error) ? { status: "not_found" } : { status: "failed" };
  }
  if (!invoice) return { status: "failed" };
  const fileId = invoice.base_document_files_id;
  if (isInvalidatedPurchaseInvoice(invoice) || typeof fileId !== "number") return { status: "examined", examined: null, downloaded: false };
  const recorded = recordedBytes(records, invoiceId, fileId);
  if (recorded !== undefined) {
    return { status: "examined", examined: freshDigestRecord(recorded, invoiceId, fileId, invoice), downloaded: false };
  }
  if (!take(budget)) {
    budget.undownloaded.add(invoiceId);
    return { status: "unexamined" };
  }
  let contents: unknown;
  try {
    contents = (await api.purchaseInvoices.getDocument(invoiceId))?.contents;
  } catch {
    return { status: "failed" };
  }
  // A download decoding to no bytes (empty or whitespace-only) is a failed read, never proof of other bytes.
  const sha256 = sha256OfDownloadedDocument(contents);
  if (sha256 === undefined) return { status: "failed" };
  return { status: "examined", examined: freshDigestRecord(sha256, invoiceId, fileId, invoice), downloaded: true };
}

/**
 * Fresh proof that invoice `invoiceId` currently carries exactly the bytes
 * `sha256`: the invoice is re-read past the cache and must be live with an
 * attachment, and the current attachment bytes must hash to `sha256` (the API
 * returns uploads byte-identical, live check L4). Changed metadata (number,
 * supplier, gross, attachment id) alone proves nothing: the bytes decide
 * (Astra EV4 B3). Any read failure is "not proven".
 */
export async function verifyCurrentAttachment(
  api: ApiContext,
  invoiceId: number,
  sha256: string,
): Promise<AttachedInvoice | undefined> {
  let invoice: PurchaseInvoice;
  try {
    api.purchaseInvoices.invalidateListCache();
    invoice = await api.purchaseInvoices.get(invoiceId);
  } catch {
    return undefined;
  }
  const fileId = invoice?.base_document_files_id;
  if (!invoice || isInvalidatedPurchaseInvoice(invoice) || typeof fileId !== "number") return undefined;
  let contents: unknown;
  try {
    contents = (await api.purchaseInvoices.getDocument(invoiceId))?.contents;
  } catch {
    return undefined;
  }
  return sha256OfDownloadedDocument(contents) === sha256 ? { invoice_id: invoiceId, base_document_files_id: fileId } : undefined;
}

/**
 * What a purchase invoice carries now, from a fresh read (never the cached list row): this very file, another
 * document, or none. Undefined (unknown) when the invoice or its attachment cannot be read, decodes to no bytes or
 * the invoice is invalidated: an unknown state never becomes "no document".
 */
export async function currentAttachmentState(
  api: ApiContext,
  invoiceId: number,
  sha256: string,
): Promise<"this_file" | "other_document" | "no_document" | undefined> {
  let invoice: PurchaseInvoice;
  try {
    api.purchaseInvoices.invalidateListCache();
    invoice = await api.purchaseInvoices.get(invoiceId);
  } catch {
    return undefined;
  }
  if (!invoice || isInvalidatedPurchaseInvoice(invoice)) return undefined;
  if (typeof invoice.base_document_files_id !== "number") return "no_document";
  let contents: unknown;
  try {
    contents = (await api.purchaseInvoices.getDocument(invoiceId))?.contents;
  } catch {
    return undefined;
  }
  const digest = sha256OfDownloadedDocument(contents);
  if (digest === undefined) return undefined;
  return digest === sha256 ? "this_file" : "other_document";
}

/**
 * The outcome of the already-attached check for one receipt file. `incomplete`:
 * the check budget left eligible invoices of the file's own candidate table
 * unexamined, or their read failed, so the search is unresolved (never "no
 * match"); the file is held.
 */
export type AttachmentCheckOutcome =
  | {
    kind: "attached";
    invoice: AttachedInvoice;
    /**
     * Candidates of this file's own table that stayed unexamined (budget spent or a failed read). The match stands
     * (positive evidence for this file), but a sibling receipt of the same supplier is held while one stays unresolved.
     */
    unresolved_invoice_ids: number[];
  }
  | {
    kind: "incomplete";
    unexamined_invoice_ids: number[];
    /** The subset whose invoice read or attachment download failed. */
    failed_invoice_ids: number[];
    /** The digest store could not be read, so recorded attachments were not consulted. */
    store_unreadable: boolean;
  }
  | { kind: "none" };

/**
 * #4(b) / Astra A4: the purchase invoice this receipt file is already attached
 * to, proven fresh in this run. The file's own candidate table is built from
 * its own extracted number, gross and date before anything is decided:
 * invoices named by a recorded digest of these bytes (hints), live invoices of
 * any supplier under the file's invoice number, and every live attached
 * invoice near its gross and date (EUR 0.02, 7 days; any supplier, any number,
 * AUTO or real, any currency). With `backfill` every candidate of the table is
 * examined within the run budget, also after a match: one file's match never
 * shortens the search another file relies on. Each invoice is read fresh at
 * most once per run (`budget.hashed` / `budget.failed`) and reused by every
 * later file; its bytes come from a stored record of its current attachment id
 * (`recordedBytes`) or a download. The file is `attached` only on a byte match (in its table or
 * anywhere the run has already read); with no match it is `none` only when
 * every candidate is resolved as other bytes (or proved deleted, voided or
 * without an attachment); otherwise `incomplete`, naming the unresolved IDs.
 * Stored records are hints: one is dropped only when a successful download proves
 * other bytes or a read proves a deleted/voided/attachment-less invoice.
 */
export async function findAttachedInvoice(
  api: ApiContext,
  purchaseInvoices: readonly PurchaseInvoice[],
  sha256: string,
  invoiceNumber: string | undefined,
  options: { backfill: boolean; budget: AttachmentCheckBudget; grossAndDate?: { gross: number; date: string } },
): Promise<AttachmentCheckOutcome> {
  let records: ReceiptAttachmentDigestRecord[] | null;
  let storeUnreadable = false;
  try {
    records = receiptAttachmentDigestStore.read();
  } catch {
    // No hints, but the backfill still decides; whatever it cannot cover is unresolved.
    records = [];
    storeUnreadable = true;
  }
  if (records === null) return { kind: "none" }; // single-file rules mode: feature off

  const { budget } = options;
  const eligible = purchaseInvoices.filter(invoice => invoice.id !== undefined
    && !isInvalidatedPurchaseInvoice(invoice) && typeof invoice.base_document_files_id === "number");
  const unexamined = new Set<number>();
  const failed = new Set<number>();
  const stale: string[] = [];
  const fresh: ReceiptAttachmentDigestRecord[] = [];
  const carriesThese = (record: ReceiptAttachmentDigestRecord | null | undefined): record is ReceiptAttachmentDigestRecord =>
    record !== null && record !== undefined && record.sha256 === sha256 && record.base_document_files_id !== null;

  // 1. Recorded digests of these bytes (hints): a fresh read of the named invoice decides.
  const hinted = records.filter(record => record.sha256 === sha256).sort((a, b) => a.entity_id - b.entity_id);
  for (const record of hinted) {
    if (budget.hashed.has(record.entity_id)) continue; // examined earlier in this run: decided below from the cache
    if (budget.failed.has(record.entity_id)) {
      unexamined.add(record.entity_id);
      failed.add(record.entity_id);
      continue;
    }
    const read = await readCandidate(api, record.entity_id, records, budget);
    if (read.status === "unexamined") {
      // A record names an invoice that carried these bytes; unchecked, it is unresolved, also when the (cached)
      // list no longer shows it: only a fresh read proves it deleted or voided.
      unexamined.add(record.entity_id);
      continue;
    }
    if (read.status === "failed") {
      // A failed read proves nothing: the record stays, the invoice is unresolved for the rest of the run.
      budget.failed.add(record.entity_id);
      unexamined.add(record.entity_id);
      failed.add(record.entity_id);
      continue;
    }
    const examined = read.status === "examined" ? read.examined : null;
    budget.hashed.set(record.entity_id, examined);
    if (examined !== null && examined.sha256 === sha256) {
      // Same bytes under changed metadata: the record is refreshed, never dropped.
      const refreshed: ReceiptAttachmentDigestRecord = {
        ...record, base_document_files_id: examined.base_document_files_id, number: examined.number,
        clients_id: examined.clients_id, gross_price: examined.gross_price,
      };
      if (refreshed.base_document_files_id !== record.base_document_files_id || refreshed.number !== record.number ||
        refreshed.clients_id !== record.clients_id || refreshed.gross_price !== record.gross_price) {
        try { receiptAttachmentDigestStore.upsert([refreshed]); } catch { /* a hint store */ }
      }
    } else if (examined === null || (read.status === "examined" && read.downloaded)) {
      // Dropped only on a download of other bytes or a proved deleted/voided/attachment-less invoice; other bytes
      // named by another record (no download) keep it.
      stale.push(digestKey(record));
    }
  }
  if (stale.length > 0) {
    try { receiptAttachmentDigestStore.remove(stale); } catch { /* a hint store; next run retries */ }
  }

  // 2. The file's own backfill table: invoices under its number (any supplier), then every attached invoice near
  // its gross and date, nearest first. The order only matters at the budget limit; the list order never decides.
  const hintedIds = new Set(hinted.map(record => record.entity_id));
  const numbered = options.backfill && invoiceNumber
    ? findInvoiceNumberMatchesAnySupplier(eligible, invoiceNumber).map(candidate => candidate.invoice_id).sort((a, b) => a - b)
    : [];
  const nearby = options.backfill ? nearbyAttachedInvoices(eligible, options.grossAndDate) : [];
  const table = [...new Set([...numbered, ...nearby])].filter(id => !hintedIds.has(id));
  for (const invoiceId of table) {
    if (budget.hashed.has(invoiceId)) continue;
    if (budget.failed.has(invoiceId)) {
      unexamined.add(invoiceId);
      failed.add(invoiceId);
      continue;
    }
    // The listed invoice is a cached hint: re-read it past the cache. Only a
    // proved state rules it out without a download: voided in the UI (it keeps
    // its file) or no attachment. Changed metadata (number, supplier, gross)
    // alone proves nothing: the bytes decide (Astra EV5 #2), from a record of
    // the same attachment id or a download.
    const read = await readCandidate(api, invoiceId, records, budget);
    // The read cap or the download budget is spent: never examined, so unresolved.
    if (read.status === "unexamined") {
      unexamined.add(invoiceId);
      continue;
    }
    if (read.status !== "examined") {
      // A failed read or download proves nothing either way: unresolved, for later receipts of the run too.
      budget.failed.add(invoiceId);
      unexamined.add(invoiceId);
      failed.add(invoiceId);
      continue;
    }
    budget.hashed.set(invoiceId, read.examined);
    if (read.downloaded && read.examined !== null) fresh.push(read.examined);
  }
  if (fresh.length > 0) {
    try { receiptAttachmentDigestStore.upsert(fresh); } catch { /* backfill is best effort */ }
  }

  // 3. Decide on the file's own evidence: a byte match anywhere the run has read, else the unresolved candidates.
  const ownIds = [...hintedIds, ...table];
  const matchId = ownIds.find(id => carriesThese(budget.hashed.get(id))) ??
    [...budget.hashed.entries()].sort(([a], [b]) => a - b).find(([, record]) => carriesThese(record))?.[0];
  if (matchId !== undefined) {
    const record = budget.hashed.get(matchId)!;
    return {
      kind: "attached",
      invoice: { invoice_id: matchId, base_document_files_id: record.base_document_files_id! },
      unresolved_invoice_ids: [...unexamined].filter(id => id !== matchId).sort((a, b) => a - b),
    };
  }
  if (unexamined.size > 0) {
    const sorted = (ids: ReadonlySet<number>) => [...ids].sort((a, b) => a - b);
    return { kind: "incomplete", unexamined_invoice_ids: sorted(unexamined), failed_invoice_ids: sorted(failed), store_unreadable: storeUnreadable };
  }
  return { kind: "none" };
}

/**
 * Live attached invoices whose gross is within purchase_invoice_same_amount_gross (EUR 0.02) of the receipt's and
 * whose date is within receipt_same_gross (7 days) of its date: any supplier, number or currency. Nearest date
 * first, then nearest gross, then id, so the list order of the invoices never decides.
 */
function nearbyAttachedInvoices(eligible: readonly PurchaseInvoice[], hint: { gross: number; date: string } | undefined): number[] {
  if (hint === undefined || !Number.isFinite(hint.gross) || !/^\d{4}-\d{2}-\d{2}$/.test(hint.date)) return [];
  const day = (value: string) => Date.parse(`${value.slice(0, 10)}T00:00:00Z`) / 86_400_000;
  const target = day(hint.date);
  const window = RECEIPT_SAME_GROSS_WINDOW_DAYS;
  const dayGap = (invoice: PurchaseInvoice) => Math.abs(day(invoice.create_date!) - target);
  const grossGap = (invoice: PurchaseInvoice) => Math.abs((invoice.gross_price ?? Number.NaN) - hint.gross);
  return eligible
    .filter(invoice => invoice.create_date !== undefined && dayGap(invoice) <= window &&
      matchesPurchaseAmountDate(hint.gross, hint.date, invoice.gross_price ?? Number.NaN))
    .sort((a, b) => dayGap(a) - dayGap(b) || grossGap(a) - grossGap(b) || a.id! - b.id!)
    .map(invoice => invoice.id!);
}
