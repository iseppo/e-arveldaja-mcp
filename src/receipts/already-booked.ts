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

/** Attachment downloads (checks + backfill) per batch run. Beyond it files are processed normally. */
/** Hold code of a receipt whose eligible attachment candidates were not all examined (Astra EV3 I1). */
export const ATTACHMENT_CHECK_INCOMPLETE = "attachment_check_incomplete" as const;

export const MAX_ATTACHMENT_CHECKS = 20;

export interface AttachmentCheckBudget {
  remaining: number;
  exhausted: boolean;
  /**
   * Backfill hashes taken in this run, by invoice id (null = not hashable). The dry run never uploads, so one
   * fresh download per invoice serves every later receipt of the run without spending the budget again.
   */
  hashed: Map<number, ReceiptAttachmentDigestRecord | null>;
  /** Backfill reads that failed in this run: unresolved for every later receipt too (never "no match"). */
  failed: Set<number>;
  /**
   * Invoices a receipt of this run left unexamined (limits or a failed read), by id (Astra EV4 B3). Each later
   * receipt of a nearby gross (purchase_invoice_same_amount_gross, any supplier, AUTO numbers included) checks
   * it too, and the batch holds an earlier receipt that could pair with one still unexamined after the loop.
   */
  unresolved: Map<number, PurchaseInvoice>;
}

export function newAttachmentCheckBudget(): AttachmentCheckBudget {
  return { remaining: MAX_ATTACHMENT_CHECKS, exhausted: false, hashed: new Map(), failed: new Set(), unresolved: new Map() };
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
  const checked = await checkCurrentAttachment(api, invoiceId, sha256);
  return checked.status === "attached" ? checked.invoice : undefined;
}

/**
 * verifyCurrentAttachment with the failure kept apart: `not_attached` only
 * after a successful read (deleted — 404 on the invoice —, invalidated, no
 * attachment, or a non-empty download of other bytes); `failed` when the
 * invoice read or the attachment download failed or returned no or empty contents.
 * `examined`: what the fresh read proved about the invoice for the rest of the
 * run (its current bytes, or null when it carries no attachment).
 */
async function checkCurrentAttachment(
  api: ApiContext,
  invoiceId: number,
  sha256: string,
): Promise<
  | { status: "attached"; invoice: AttachedInvoice; current: PurchaseInvoice; examined: ReceiptAttachmentDigestRecord }
  | { status: "not_attached"; examined: ReceiptAttachmentDigestRecord | null }
  | { status: "failed" }
> {
  const notAttached = { status: "not_attached", examined: null } as const;
  let invoice: PurchaseInvoice;
  try {
    api.purchaseInvoices.invalidateListCache();
    invoice = await api.purchaseInvoices.get(invoiceId);
  } catch (error) {
    return isNotFoundHttpError(error) ? notAttached : { status: "failed" };
  }
  if (isInvalidatedPurchaseInvoice(invoice)) return notAttached;
  const fileId = invoice.base_document_files_id;
  if (typeof fileId !== "number") return notAttached;
  let contents: unknown;
  try {
    contents = (await api.purchaseInvoices.getDocument(invoiceId))?.contents;
  } catch {
    return { status: "failed" };
  }
  // A download decoding to no bytes (empty or whitespace-only) is a failed read, never proof of other bytes.
  const currentSha = sha256OfDownloadedDocument(contents);
  if (currentSha === undefined) return { status: "failed" };
  const examined = freshDigestRecord(currentSha, invoiceId, fileId, invoice);
  if (currentSha !== sha256) return { status: "not_attached", examined };
  return { status: "attached", invoice: { invoice_id: invoiceId, base_document_files_id: fileId }, current: invoice, examined };
}

/**
 * The outcome of the already-attached check for one receipt file. `incomplete`:
 * the check budget or the same-gross candidate cap left eligible invoices
 * unexamined, so the search is unresolved (never "no match"); the file is held.
 */
export type AttachmentCheckOutcome =
  | {
    kind: "attached";
    invoice: AttachedInvoice;
    /**
     * Astra EV5B #2: live attached invoices near this file's gross and date (EUR 0.02, 7 days, any supplier and
     * number) that no file of the run has examined yet. Each is unresolved for the run: a sibling receipt is held
     * on it unless it examines it itself.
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
 * #4(b): the purchase invoice this receipt file is already attached to, if
 * proven fresh in this run. Stored digest records are hints. A record is
 * discarded only when a successful read proves the invoice deleted, voided,
 * without attachment or carrying other (non-empty) bytes; changed metadata
 * alone gets a fresh byte read. With `backfill`, eligible invoices are also
 * downloaded and hashed within the budget. An eligible invoice left unexamined
 * (budget spent, or beyond the same-gross candidate cap) makes the outcome
 * `incomplete`, unless another invoice is proven to carry the bytes; so does
 * a failed invoice read or download (also one decoding to no bytes). An
 * unreadable digest store skips the recorded hints but not the backfill.
 * Nearby-gross invoices without an identifying number (AUTO- or blank) are
 * candidates for every file, and an invoice left unexamined stays unresolved
 * for the run even when this file found its own invoice (Astra EV5 #2); so
 * does, after a match, every other attached invoice near the file's gross and
 * date that no file of the run has examined (Astra EV5B #2).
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

  const eligible = purchaseInvoices.filter(invoice => invoice.id !== undefined
    && !isInvalidatedPurchaseInvoice(invoice) && typeof invoice.base_document_files_id === "number");
  const byId = new Map(eligible.map(invoice => [invoice.id, invoice]));
  const unexamined = new Set<number>();
  const failed = new Set<number>();
  const stale: string[] = [];
  let hit: AttachedInvoice | undefined;
  // Astra EV5 #2: an invoice this file left unexamined stays unresolved for the rest of the run even when this
  // file found its own invoice: another file of the run may be the one it carries.
  const retainUnexamined = () => {
    for (const invoiceId of unexamined) {
      const invoice = byId.get(invoiceId);
      if (invoice) options.budget.unresolved.set(invoiceId, invoice);
    }
  };
  const nearby = (invoice: PurchaseInvoice) => options.grossAndDate !== undefined && invoice.create_date !== undefined &&
    matchesPurchaseAmountDate(options.grossAndDate.gross, options.grossAndDate.date, invoice.gross_price ?? Number.NaN, invoice.create_date);
  // Astra EV5B #2: a match ends this file's search, so every other attached invoice near its gross and date that no
  // file of the run has examined (any supplier, any number) stays unresolved: it may carry a sibling receipt's bytes.
  const attachedOutcome = (invoice: AttachedInvoice): AttachmentCheckOutcome => {
    for (const candidate of eligible) {
      if (candidate.id !== invoice.invoice_id && !options.budget.hashed.has(candidate.id!) && nearby(candidate)) unexamined.add(candidate.id!);
    }
    retainUnexamined();
    const unresolved = [...unexamined].filter(id => options.budget.unresolved.has(id)).sort((a, b) => a - b);
    return { kind: "attached", invoice, unresolved_invoice_ids: unresolved };
  };
  for (const record of records.filter(candidate => candidate.sha256 === sha256)) {
    // Hashed fresh earlier in this run (the dry run never uploads): no second download, no budget.
    const earlier = options.budget.hashed.get(record.entity_id);
    if (earlier !== undefined) {
      if (earlier !== null && earlier.sha256 === sha256 && earlier.base_document_files_id !== null) {
        hit = { invoice_id: record.entity_id, base_document_files_id: earlier.base_document_files_id };
        break;
      }
      continue;
    }
    if (options.budget.failed.has(record.entity_id)) {
      unexamined.add(record.entity_id);
      failed.add(record.entity_id);
      continue;
    }
    if (!take(options.budget)) {
      // A record names an invoice that carried these bytes; unchecked, it is unresolved.
      if (byId.has(record.entity_id)) unexamined.add(record.entity_id);
      continue;
    }
    const checked = await checkCurrentAttachment(api, record.entity_id, sha256);
    if (checked.status !== "failed") {
      // Examined fresh: later files of the run reuse what it carries (Astra EV5 #2), no second download.
      options.budget.hashed.set(record.entity_id, checked.examined);
      options.budget.unresolved.delete(record.entity_id);
    }
    if (checked.status === "attached") {
      hit = checked.invoice;
      // Same bytes under changed metadata: the record is refreshed, never dropped.
      const refreshed: ReceiptAttachmentDigestRecord = {
        ...record, base_document_files_id: checked.invoice.base_document_files_id, number: checked.current.number ?? null,
        clients_id: checked.current.clients_id ?? null, gross_price: checked.current.gross_price ?? null,
      };
      if (refreshed.base_document_files_id !== record.base_document_files_id || refreshed.number !== record.number ||
        refreshed.clients_id !== record.clients_id || refreshed.gross_price !== record.gross_price) {
        try { receiptAttachmentDigestStore.upsert([refreshed]); } catch { /* a hint store */ }
      }
      break;
    }
    if (checked.status === "failed") {
      // A failed read proves nothing: the record stays, the invoice is unresolved for the rest of the run.
      options.budget.failed.add(record.entity_id);
      unexamined.add(record.entity_id);
      failed.add(record.entity_id);
      continue;
    }
    stale.push(digestKey(record));
  }
  if (stale.length > 0) {
    try { receiptAttachmentDigestStore.remove(stale); } catch { /* a hint store; next run retries */ }
  }
  if (hit) return attachedOutcome(hit);
  const outcome = () => outcomeOf(unexamined, failed, storeUnreadable);
  if (!options.backfill) return outcome();

  // The same file ID can carry new bytes. A recorded digest can help find
  // candidates, but only a fresh hash can rule a candidate in or out.
  const fresh: ReceiptAttachmentDigestRecord[] = [];
  // Candidates: invoices under the receipt's number, then (live 2026-11-28: invoices booked under a made-up number
  // such as "delfi_10_2026") those of the same gross dated within a week, nearest first. Only the byte hash decides.
  const numberedIds = new Set(invoiceNumber
    ? findInvoiceNumberMatchesAnySupplier(eligible, invoiceNumber).map(candidate => candidate.invoice_id)
    : []);
  const otherCandidates = eligible.filter(invoice => !numberedIds.has(invoice.id!));
  const sameGross = sameGrossNearDate(otherCandidates, options.grossAndDate);
  const capped = new Set(sameGross.slice(SAME_GROSS_CANDIDATES));
  // Astra EV4 B3: an invoice another receipt of this run left unexamined stays a candidate for every receipt of a
  // nearby gross (within purchase_invoice_same_amount_gross and its date window, any supplier, AUTO numbers too),
  // so holding one receipt never clears another. With the digest store unreadable, every nearby-gross invoice is
  // one (a lost hint could name it). Neither is capped: each must be examined within the budget, else unresolved.
  // Astra EV5 #2: a nearby-gross invoice without an identifying number (AUTO- placeholder or blank) is a candidate
  // for every file on its own, whatever other files of the run found: the number checks never see it, and a
  // card booking can be a cent off its document.
  const required = otherCandidates.filter(invoice => !capped.has(invoice.id!) && nearby(invoice) &&
    (storeUnreadable || options.budget.unresolved.has(invoice.id!) || hasPlaceholderNumber(invoice))).map(invoice => invoice.id!);
  const candidateIds = [...new Set([...numberedIds, ...sameGross, ...required])];
  for (const invoiceId of candidateIds) {
    const invoice = byId.get(invoiceId);
    if (!invoice) continue;
    if (options.budget.failed.has(invoiceId)) {
      unexamined.add(invoiceId);
      failed.add(invoiceId);
      continue;
    }
    const earlier = options.budget.hashed.get(invoiceId);
    if (earlier !== undefined) {
      if (earlier !== null && earlier.sha256 === sha256 && earlier.base_document_files_id !== null) {
        hit = { invoice_id: invoiceId, base_document_files_id: earlier.base_document_files_id };
        break;
      }
      unexamined.delete(invoiceId);
      continue;
    }
    // Beyond the same-gross cap, or the budget is spent: never downloaded, so unresolved.
    if (capped.has(invoiceId) || !take(options.budget)) {
      unexamined.add(invoiceId);
      continue;
    }
    unexamined.delete(invoiceId);
    // The listed invoice is a cached hint: re-read it past the cache. Only a
    // proved state rules it out without a download: voided in the UI (it keeps
    // its file) or no attachment. Changed metadata (number, supplier, gross)
    // alone proves nothing: the bytes decide (Astra EV5 #2).
    let current: PurchaseInvoice;
    let documentSha: string;
    options.budget.hashed.set(invoiceId, null);
    try {
      api.purchaseInvoices.invalidateListCache();
      current = await api.purchaseInvoices.get(invoiceId);
      if (isInvalidatedPurchaseInvoice(current) || typeof current.base_document_files_id !== "number") continue;
      const document = await api.purchaseInvoices.getDocument(invoiceId);
      const downloaded = sha256OfDownloadedDocument(document?.contents);
      if (downloaded === undefined) throw new Error("attachment download returned no contents");
      documentSha = downloaded;
    } catch {
      // A failed read or download proves nothing either way: unresolved, for later receipts of the run too.
      options.budget.hashed.delete(invoiceId);
      options.budget.failed.add(invoiceId);
      unexamined.add(invoiceId);
      failed.add(invoiceId);
      continue;
    }
    const record = freshDigestRecord(documentSha, invoiceId, current.base_document_files_id, current);
    options.budget.hashed.set(invoiceId, record);
    fresh.push(record);
    if (documentSha === sha256) {
      hit = { invoice_id: invoiceId, base_document_files_id: current.base_document_files_id };
      break;
    }
  }
  if (fresh.length > 0) {
    try { receiptAttachmentDigestStore.upsert(fresh); } catch { /* backfill is best effort */ }
  }
  for (const invoiceId of candidateIds) {
    if (options.budget.hashed.has(invoiceId)) options.budget.unresolved.delete(invoiceId); // examined: resolved
  }
  // Kept also when this file found its invoice: a failed candidate is never discarded by a hit.
  if (hit) return attachedOutcome(hit);
  retainUnexamined();
  return outcome();
}

function outcomeOf(
  unexamined: ReadonlySet<number>, failed: ReadonlySet<number>, storeUnreadable: boolean,
): AttachmentCheckOutcome {
  const sorted = (ids: ReadonlySet<number>) => [...ids].sort((a, b) => a - b);
  if (unexamined.size > 0) {
    return { kind: "incomplete", unexamined_invoice_ids: sorted(unexamined), failed_invoice_ids: sorted(failed), store_unreadable: storeUnreadable };
  }
  return { kind: "none" };
}

/** An AUTO- placeholder or a blank number: nothing a number comparison can match. */
function hasPlaceholderNumber(invoice: PurchaseInvoice): boolean {
  const number = (invoice.number ?? "").trim();
  return number === "" || number.toUpperCase().startsWith("AUTO-");
}

/** Same-gross invoices downloaded per file; an eligible one beyond it leaves the check incomplete. */
export const SAME_GROSS_CANDIDATES = 3;

/** Invoices with an attachment, the same gross and a date within 7 days, nearest first (the first three are downloaded). */
function sameGrossNearDate(purchaseInvoices: readonly PurchaseInvoice[], hint: { gross: number; date: string } | undefined): number[] {
  if (hint === undefined || !Number.isFinite(hint.gross) || !/^\d{4}-\d{2}-\d{2}$/.test(hint.date)) return [];
  const day = (value: string) => Date.parse(`${value.slice(0, 10)}T00:00:00Z`) / 86_400_000;
  const target = day(hint.date);
  return purchaseInvoices
    .filter(invoice => typeof invoice.base_document_files_id === "number" && invoice.create_date &&
      Math.abs((invoice.gross_price ?? Number.NaN) - hint.gross) < 0.005 && Math.abs(day(invoice.create_date) - target) <= RECEIPT_SAME_GROSS_WINDOW_DAYS)
    .sort((a, b) => Math.abs(day(a.create_date!) - target) - Math.abs(day(b.create_date!) - target))
    .map(invoice => invoice.id!);
}
