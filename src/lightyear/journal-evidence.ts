import { isDeepStrictEqual } from "node:util";
import { verifiedPostingEurAmount } from "../account-postings.js";
import type { Journal, Posting } from "../types/api.js";

/** One journal posting in canonical form: integer cents, explicit null dimension. */
export interface PoolPosting {
  accounts_id: number;
  accounts_dimensions_id: number | null;
  type: "D" | "C";
  amount_cents: number;
}

type BrokerScope = { broker_account: number; broker_dimension_id: number | null };

export const isPosting = (p: Pick<Posting, "accounts_id" | "accounts_dimensions_id" | "is_deleted">, account: number, dimension: number | null = null) =>
  !p.is_deleted && p.accounts_id === account && (p.accounts_dimensions_id ?? null) === dimension;

/** A selected journal ID and the original approval. Null broker means an ordinary EUR command. */
export interface JournalExpectation {
  title?: string;
  journal_id: number | null;
  document_number: string | null;
  effective_date: string | undefined;
  postings: readonly PoolPosting[] | undefined;
  broker: { key: BrokerScope; netCents: number } | null;
  registration: "draft" | "registered" | "either";
}

export type JournalCheck = "ok" | "mismatch" | "postings" | "unregistered";

function comparePostings(a: PoolPosting, b: PoolPosting): number {
  return a.accounts_id - b.accounts_id
    || (a.accounts_dimensions_id ?? -1) - (b.accounts_dimensions_id ?? -1)
    || (a.type < b.type ? -1 : a.type > b.type ? 1 : 0)
    || a.amount_cents - b.amount_cents;
}

/** The sorted posting multiset of a command or a live journal (deleted postings dropped). */
export function canonicalPoolPostings(
  postings: ReadonlyArray<Omit<Posting, "type"> & { type?: string }>,
  journal: Pick<Journal, "id" | "cl_currencies_id"> = {},
): PoolPosting[] {
  return postings
    .filter(posting => posting.is_deleted !== true)
    .map(posting => ({
      accounts_id: posting.accounts_id,
      accounts_dimensions_id: posting.accounts_dimensions_id ?? null,
      type: posting.type as "D" | "C",
      // Generated commands are EUR. Live reads also need the journal currency.
      amount_cents: Math.round(verifiedPostingEurAmount(posting, journal) * 100),
    }))
    .sort(comparePostings);
}

export function samePostings(a: readonly PoolPosting[], b: readonly PoolPosting[]): boolean {
  if (a.length !== b.length) return false;
  const left = [...a].sort(comparePostings);
  const right = [...b].sort(comparePostings);
  return left.every((posting, index) => comparePostings(posting, right[index]!) === 0);
}

/** Net broker-dimension posting of a journal in EUR cents (D positive, C negative). */
export function journalBrokerNetCents(journal: Journal, key: BrokerScope): number {
  let total = 0;
  for (const posting of journal.postings ?? []) {
    if (!isPosting(posting, key.broker_account, key.broker_dimension_id)) continue;
    const cents = Math.round(verifiedPostingEurAmount(posting, journal) * 100);
    total += posting.type === "C" ? -cents : cents;
  }
  return total;
}

/** LY commands generate EUR postings. A foreign nominal amount cannot
 * match a reviewed entry just because its base amount equals that entry.
 * The API can omit EUR defaults. Any explicit currency evidence must agree. */
export function isEurJournal(journal: Journal): boolean {
  if (journal.postings != null && !Array.isArray(journal.postings)) return false;
  const eur = (currency?: string, rate?: number | null) =>
    (currency == null || currency === "EUR") && (rate == null || Number(rate) === 1);
  return eur(journal.cl_currencies_id, journal.currency_rate) &&
    (journal.postings ?? []).every(p => p != null && (p.is_deleted === true || (eur(p.cl_currencies_id, p.currency_rate) &&
      (p.base_amount == null || Number(p.base_amount) === Number(p.amount)))));
}

/** Before accepting a write, never round live EUR values to fit the plan. */
export function exactJournalAmounts(journal: Journal) {
  return (journal.postings ?? []).every(p => {
    const cents = Math.round(p.amount * 100);
    return p.is_deleted === true || (Number.isSafeInteger(cents) && cents / 100 === p.amount);
  });
}

/** Compare each visible fact independently. Only a detail can prove the entire entry. */
function compareJournal(journal: Journal, expected: JournalExpectation, source: "list" | "detail"): JournalCheck {
  if (expected.title !== undefined && (source === "detail" || journal.title != null) && journal.title !== expected.title) return "mismatch";
  if (expected.journal_id === null || journal.id !== expected.journal_id || journal.is_deleted ||
      !expected.document_number || journal.document_number !== expected.document_number) return "mismatch";
  // A legacy record missing an approval field cannot prove a detail or establish a change to that field.
  if (source === "detail" || (expected.effective_date && journal.effective_date)) {
    if (!expected.effective_date || String(journal.effective_date ?? "").slice(0, 10) !== expected.effective_date) return "mismatch";
  }
  try {
    if (!isEurJournal(journal) || !exactJournalAmounts(journal)) return "postings";
    if (source === "detail" || (expected.postings && journal.postings?.length)) {
      const { broker, postings } = expected;
      if (broker && journalBrokerNetCents(journal, broker.key) !== broker.netCents) return "mismatch";
      if (!Array.isArray(postings) || !postings.length) return "postings";
      const actual = canonicalPoolPostings(journal.postings ?? [], journal);
      // Pool imports can carry the approved multiset in any order. Ordinary reservations store canonical rows.
      if (!(broker ? samePostings(actual, postings) : isDeepStrictEqual(actual, postings))) return "postings";
    }
  } catch {
    // Invalid amounts or missing EUR evidence cannot commit a reservation.
    return "postings";
  }
  if (source === "detail" || journal.registered !== undefined) {
    if (expected.registration === "registered" && journal.registered !== true) return "unregistered";
    if (expected.registration === "draft" && journal.registered !== false) return "mismatch";
  }
  return "ok";
}

/** List rows may omit a date or postings. Absence of a conflict is never proof. */
export function listedJournalConflicts(journal: Journal, expected: JournalExpectation): boolean {
  return compareJournal(journal, expected, "list") !== "ok";
}

export function checkJournalDetail(journal: Journal, expected: JournalExpectation): JournalCheck {
  return compareJournal(journal, expected, "detail");
}
