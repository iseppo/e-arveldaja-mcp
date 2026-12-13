import type { Journal, Posting } from "./types/api.js";
import { eurGross } from "./money.js";

type PostingValue = Pick<Posting, "accounts_id" | "cl_currencies_id" | "amount" | "base_amount">;
type PostingJournal = Pick<Journal, "id" | "cl_currencies_id">;

/** Only local valuation diagnostics may reach a statement comparison warning. */
export class EurValuationError extends Error {
  constructor(kind: "posting" | "transaction", readonly detail: string, recovery: string) {
    super(`${kind}_eur_amount_unverified: ${detail} ${recovery}`);
  }
}

export function valuationRecordId(id: number | null | undefined): number | "unknown" {
  return id != null && Number.isSafeInteger(id) && id > 0 ? id : "unknown";
}

/** Use the posting's currency first, then its journal's. Never add a foreign nominal amount to EUR. */
function postingEurAmount(posting: PostingValue, journal: PostingJournal): number | null {
  const amount = eurGross({
    base_gross_price: posting.base_amount,
    gross_price: posting.amount,
    cl_currencies_id: posting.cl_currencies_id || journal.cl_currencies_id,
  });
  return (posting.base_amount == null && posting.amount == null) || amount === undefined || !Number.isFinite(amount) ? null : amount;
}

export function verifiedPostingEurAmount(posting: PostingValue, journal: PostingJournal, phase: "preflight" | "report" = "report"): number {
  const amount = postingEurAmount(posting, journal);
  if (amount === null) {
    // A statement check may run after an import. Only preflight can promise no writes.
    const note = phase === "preflight" ? " Nothing was written." : "";
    throw new EurValuationError("posting",
      `Journal ${valuationRecordId(journal.id)}, account ${valuationRecordId(posting.accounts_id)} has no verified EUR amount.`,
      `Review its currency valuation before preparing reports or closing entries.${note}`);
  }
  return amount;
}

export interface AccountPostingRow {
  journal_id: number;
  journal_title: string;          // plain; callers wrap via wrapUntrustedOcr at MCP output
  document_number: string | null;
  operation_type: string | null;
  date: string;                   // journal.effective_date
  type: "D" | "C";
  amount: number;                 // verified EUR amount
  accounts_dimensions_id: number | null;
  clients_id: number | null;
  operations_id?: number;         // journal.operations_id (the registered transaction of a TRANSACTION journal)
}

interface PostingFilters {
  dateFrom?: string;
  dateTo?: string;
  includeUnregistered?: boolean;
  dimensionId?: number;
}

export function listAccountDimensionPostings(
  journals: Journal[],
  accountId: number,
  opts?: PostingFilters,
): AccountPostingRow[] {
  return collectPostings(journals, accountId, opts, verifiedPostingEurAmount);
}

/** Duplicate review needs the identities of unvalued postings alongside proven amounts. */
export function listPostingsForDuplicateReview(journals: Journal[], accountId: number, opts: PostingFilters) {
  return collectPostings(journals, accountId, opts, postingEurAmount);
}

function collectPostings<T extends number | null>(
  journals: Journal[],
  accountId: number,
  opts: PostingFilters | undefined,
  value: (posting: Posting, journal: Journal) => T,
) {
  const rows: Array<Omit<AccountPostingRow, "amount"> & { amount: T }> = [];
  for (const journal of journals) {
    if (journal.is_deleted || (!journal.registered && opts?.includeUnregistered !== true)) continue;
    if (opts?.dateFrom && journal.effective_date < opts.dateFrom) continue;
    if (opts?.dateTo && journal.effective_date > opts.dateTo) continue;
    if (!journal.postings) continue;
    for (const p of journal.postings) {
      if (p.accounts_id !== accountId || p.is_deleted) continue;
      if (opts?.dimensionId !== undefined && p.accounts_dimensions_id !== opts.dimensionId) continue;
      if (p.type !== "D" && p.type !== "C") continue;
      rows.push({
        journal_id: journal.id!,
        journal_title: journal.title ?? "",
        document_number: journal.document_number ?? null,
        operation_type: journal.operation_type ?? null,
        date: journal.effective_date,
        type: p.type,
        amount: value(p, journal),
        accounts_dimensions_id: p.accounts_dimensions_id ?? null,
        clients_id: journal.clients_id ?? null,
        ...(journal.operations_id != null ? { operations_id: journal.operations_id } : {}),
      });
    }
  }
  return rows;
}
