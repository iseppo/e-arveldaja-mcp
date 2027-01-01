import { createHash } from "node:crypto";
import { getBundleRecordIdentity } from "../accounting-rules.js";
import { canonicalPlanJson } from "../plan-canonicalization.js";
import type { Account, Journal, PurchaseInvoice, Transaction } from "../types/api.js";
import { collectDocumentRows, type DocumentRow } from "./document-review-evidence.js";

export interface DocumentReviewInput {
  dateFrom: string;
  dateTo: string;
  enableSales: boolean;
  transactions: Transaction[];
  purchases: PurchaseInvoice[];
  journals: Journal[];
  /** Cutoff books supply postings, never the attachment flags. */
  postings?: Journal[];
  accounts?: Account[];
  incomplete?: boolean;
  offset?: number;
  source?: string;
}

export interface DocumentReview {
  scope: "purchase_invoices_outgoing_payments_manual_journals";
  note: string;
  counts: Record<DocumentRow["status"], number>;
  total: number;
  complete: boolean;
  source: string;
  offset: number;
  truncated: boolean;
  next_offset?: number;
  restart_required?: true;
  items: DocumentRow[];
  request_draft: { scope: "page"; send: false; text: string } | null;
}

// Every page reads the full lists again, so a month should fit in few pages.
export const pageSize = 30;
const priority = { missing: 0, uncertain: 1, covered: 2, internal_transfer: 3 };

// The only interpolated fields are checked numeric IDs, canonical dates and EUR amounts.
// No vendor text, bank descriptions, contact details or recipient are copied to the draft.
function draft(items: DocumentRow[]): DocumentReview["request_draft"] {
  const lines = items.filter(row => row.status === "missing").map(row => {
    const name = row.kind === "purchase_invoice" ? "Ostuarve" : "Makse";
    return name + " #" + row.id + " (" + row.date + (row.eur != null ? ", " + row.eur.toFixed(2) + " EUR" : "") + ")";
  });
  if (!lines.length) return null;
  return { scope: "page", send: false,
    text: "Palun lisa järgmiste kirjete alusdokumendid või täpsusta, kus need on talletatud.\n" + lines.join("\n") };
}

// A replaced invoice can have the same date, amount and attachment status.
// Check the evidence as well as the result, without putting its text on the wire.
function fingerprint(input: DocumentReviewInput, complete: boolean, rows: DocumentRow[]) {
  const hash = createHash("sha256").update(canonicalPlanJson([
    getBundleRecordIdentity().stableIdentity, input.dateFrom, input.dateTo, input.enableSales, complete, rows,
  ]));
  for (const list of [input.purchases, input.transactions, input.journals, input.postings, input.accounts]) {
    hash.update("\nlist:" + (list?.length ?? "absent"));
    for (const row of [...(list ?? [])].sort((a,b) => (a.id ?? 0) - (b.id ?? 0))) {
      hash.update("\n" + canonicalPlanJson(row));
    }
  }
  return hash.digest("hex");
}

export function reviewDocuments(input: DocumentReviewInput): DocumentReview {
  const { rows, invalid } = collectDocumentRows(input);
  rows.sort((a, b) => priority[a.status] - priority[b.status] || a.date.localeCompare(b.date) ||
    a.kind.localeCompare(b.kind) || a.id - b.id);
  const counts = { missing: 0, uncertain: 0, covered: 0, internal_transfer: 0 };
  for (const row of rows) counts[row.status]++;
  const complete = !input.incomplete && !invalid;
  const source = fingerprint(input, complete, rows);
  const offset = input.offset ?? 0;
  const restart = !Number.isSafeInteger(offset) || offset < 0 || offset % pageSize !== 0 ||
    (offset > 0 && (offset >= rows.length || !input.source)) ||
    (input.source !== undefined && input.source !== source);
  const items = restart ? [] : rows.slice(offset, offset + pageSize);
  const next = offset + items.length;
  return {
    scope: "purchase_invoices_outgoing_payments_manual_journals",
    note: "Kontroll hõlmab failiseoseid e-arveldajas. Failide sisu ja väliseid arhiive ei kontrollitud. Koonda sama allika kõik lehed, kontrolli dokumente ka mujal ja küsi enne saatmist luba.",
    total: rows.length, counts, source, offset, complete: complete && !restart,
    truncated: items.length < rows.length, items,
    ...(restart ? { restart_required: true } : next < rows.length ? { next_offset: next } : {}),
    request_draft: complete && !restart ? draft(items) : null,
  };
}
