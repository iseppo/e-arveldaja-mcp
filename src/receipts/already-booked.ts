import { RECEIPT_SAME_GROSS_WINDOW_DAYS } from "../ledger-evidence/windows.js";
import type { ApiContext } from "../tools/crud-tools.js";
import type { PurchaseInvoice } from "../types/api.js";
import { isInvalidatedPurchaseInvoice } from "../purchase-invoice-status.js";
import { isNotFoundHttpError } from "../http-client.js";
import { findInvoiceNumberMatchesAnySupplier } from "../tools/receipt-inbox-matching.js";
import {
  receiptAttachmentDigestStore,
  sha256OfBase64,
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
}

export function newAttachmentCheckBudget(): AttachmentCheckBudget {
  return { remaining: MAX_ATTACHMENT_CHECKS, exhausted: false, hashed: new Map(), failed: new Set() };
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

/**
 * Fresh proof that invoice `invoiceId` currently carries exactly the bytes
 * `sha256`: the invoice is re-read past the cache and must be live with an
 * attachment; when `expected` holds recorded values, its number, supplier,
 * gross and attachment id must still equal them; and the current attachment
 * bytes must hash to `sha256` (the API returns uploads byte-identical, live
 * check L4). Any read failure is "not proven".
 */
export async function verifyCurrentAttachment(
  api: ApiContext,
  invoiceId: number,
  sha256: string,
  expected: AttachmentExpectation = {},
): Promise<AttachedInvoice | undefined> {
  const checked = await checkCurrentAttachment(api, invoiceId, sha256, expected);
  return checked.status === "attached" ? checked.invoice : undefined;
}

type AttachmentExpectation = Partial<Pick<ReceiptAttachmentDigestRecord, "base_document_files_id" | "number" | "clients_id" | "gross_price">>;

/**
 * verifyCurrentAttachment with the failure kept apart: `not_attached` only
 * after a successful read (deleted — 404 on the invoice —, invalidated, no or
 * another attachment, changed metadata, other bytes); `failed` when the invoice
 * read or the attachment download failed or returned no contents.
 */
async function checkCurrentAttachment(
  api: ApiContext,
  invoiceId: number,
  sha256: string,
  expected: AttachmentExpectation,
): Promise<{ status: "attached"; invoice: AttachedInvoice } | { status: "not_attached" } | { status: "failed" }> {
  const notAttached = { status: "not_attached" } as const;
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
  if (expected.base_document_files_id != null && expected.base_document_files_id !== fileId) return notAttached;
  if (expected.number != null && expected.number !== invoice.number) return notAttached;
  if (expected.clients_id != null && expected.clients_id !== invoice.clients_id) return notAttached;
  if (expected.gross_price != null && Math.abs(expected.gross_price - (invoice.gross_price ?? Number.NaN)) >= 0.005) return notAttached;
  let contents: unknown;
  try {
    contents = (await api.purchaseInvoices.getDocument(invoiceId))?.contents;
  } catch {
    return { status: "failed" };
  }
  if (typeof contents !== "string") return { status: "failed" };
  if (sha256OfBase64(contents) !== sha256) return notAttached;
  return { status: "attached", invoice: { invoice_id: invoiceId, base_document_files_id: fileId } };
}

/**
 * The outcome of the already-attached check for one receipt file. `incomplete`:
 * the check budget or the same-gross candidate cap left eligible invoices
 * unexamined, so the search is unresolved (never "no match"); the file is held.
 */
export type AttachmentCheckOutcome =
  | { kind: "attached"; invoice: AttachedInvoice }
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
 * proven fresh in this run. Stored digest records are hints. A record whose
 * fresh check fails is discarded. With `backfill`, eligible invoices are also
 * downloaded and hashed within the budget. An eligible invoice left unexamined
 * (budget spent, or beyond the same-gross candidate cap) makes the outcome
 * `incomplete`, unless another invoice is proven to carry the bytes; so does
 * a failed invoice read or download. An unreadable digest store skips the
 * recorded hints but not the backfill.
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
    const checked = await checkCurrentAttachment(api, record.entity_id, sha256, record);
    if (checked.status === "attached") {
      hit = checked.invoice;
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
  if (hit) return { kind: "attached", invoice: hit };
  const outcome = () => outcomeOf(hit, unexamined, failed, storeUnreadable);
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
  const candidateIds = [...numberedIds, ...sameGross];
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
    // The listed invoice is a cached hint: re-read it past the cache, and only
    // a live invoice still carrying an attachment under the matched number is
    // recorded or excludes the receipt (one voided in the UI keeps its file).
    let current: PurchaseInvoice;
    let documentSha: string;
    options.budget.hashed.set(invoiceId, null);
    try {
      api.purchaseInvoices.invalidateListCache();
      current = await api.purchaseInvoices.get(invoiceId);
      if (isInvalidatedPurchaseInvoice(current) || typeof current.base_document_files_id !== "number" ||
        current.number !== invoice.number) continue;
      const document = await api.purchaseInvoices.getDocument(invoiceId);
      if (typeof document?.contents !== "string") throw new Error("attachment download returned no contents");
      documentSha = sha256OfBase64(document.contents);
    } catch {
      // A failed read or download proves nothing either way: unresolved, for later receipts of the run too.
      options.budget.hashed.delete(invoiceId);
      options.budget.failed.add(invoiceId);
      unexamined.add(invoiceId);
      failed.add(invoiceId);
      continue;
    }
    const record: ReceiptAttachmentDigestRecord = {
      sha256: documentSha, entity: "purchase_invoice", entity_id: invoiceId,
      base_document_files_id: current.base_document_files_id, number: current.number ?? null,
      clients_id: current.clients_id ?? null, gross_price: current.gross_price ?? null,
      recorded_at: new Date().toISOString(),
    };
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
  return outcome();
}

function outcomeOf(
  hit: AttachedInvoice | undefined, unexamined: ReadonlySet<number>, failed: ReadonlySet<number>, storeUnreadable: boolean,
): AttachmentCheckOutcome {
  if (hit) return { kind: "attached", invoice: hit };
  const sorted = (ids: ReadonlySet<number>) => [...ids].sort((a, b) => a - b);
  if (unexamined.size > 0) {
    return { kind: "incomplete", unexamined_invoice_ids: sorted(unexamined), failed_invoice_ids: sorted(failed), store_unreadable: storeUnreadable };
  }
  return { kind: "none" };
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
