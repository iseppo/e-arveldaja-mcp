import type { ApiContext } from "./tools/crud-tools.js";
import type { Journal } from "./types/api.js";

export interface OpeningBalanceJournal {
  source: "api";
  journal: Journal;
  openingDate: string;
}

export function isOpeningBalanceJournal(journal: Journal): boolean {
  return journal.operation_type === "INITIAL";
}

export function openingFromApi(journals: Journal[]): OpeningBalanceJournal | null {
  const initial = journals.filter(isOpeningBalanceJournal);
  const active = initial.filter(j => !j.is_deleted);
  if (active.length > 1) throw new Error("Multiple active INITIAL journals: opening balances require manual review.");
  const journal = active[0] ?? initial[0];
  for (const posting of journal?.postings ?? []) {
    if (posting.is_deleted) continue;
    if ((posting.type !== "D" && posting.type !== "C") || !Number.isFinite(posting.amount) || posting.amount < 0 ||
      (posting.base_amount != null && (!Number.isFinite(posting.base_amount) || posting.base_amount < 0))) {
      throw new Error("Malformed INITIAL posting: expected D/C and finite nonnegative amounts; opening balances require manual review.");
    }
  }
  return journal ? { source: "api", journal, openingDate: journal.effective_date } : null;
}

/** Registered ordinary journals up to `dateTo` without a live posting: their amounts are missing from every figure. */
export function journalsWithoutPostings(journals: readonly Journal[], dateFrom?: string, dateTo?: string): Journal[] {
  return journals.filter(j => j.registered && !j.is_deleted && !isOpeningBalanceJournal(j) &&
    (!dateFrom || j.effective_date >= dateFrom) && (!dateTo || j.effective_date <= dateTo) && !j.postings?.some(p => !p.is_deleted));
}

export function journalsWithoutPostingsWarnings(journals: readonly Journal[], dateFrom?: string, dateTo?: string): string[] {
  const ids = journalsWithoutPostings(journals, dateFrom, dateTo).map(j => j.id ?? "?");
  return ids.length === 0 ? [] : [`Registered journal(s) ${ids.slice(0, 20).join(", ")}${ids.length > 20 ? ` and ${ids.length - 20} more` : ""} have no posting rows, ` +
    "so these figures may be incomplete. Check the journal(s) in e-arveldaja."];
}

/**
 * Preserve the complete API journal set; INITIAL is identified, never prepended.
 * `fresh`: past the list cache and the postings store (draft-reading checks).
 * `reportOnly`: no write relies on this read (see `BaseResource.listAll`).
 */
export async function loadJournalsWithOpeningBalance(
  api: ApiContext,
  options: { fresh?: boolean; reportOnly?: boolean } = {},
): Promise<{ journals: Journal[]; journalsFromApi: Journal[]; opening: OpeningBalanceJournal | null }> {
  const journals = await api.journals.listAllWithPostings(undefined, options);
  return { journals, journalsFromApi: journals, opening: openingFromApi(journals) };
}
