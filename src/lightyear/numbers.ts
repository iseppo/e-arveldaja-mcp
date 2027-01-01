import { createHash } from "node:crypto";
import type { Account, Journal, Posting } from "../types/api.js";
import { canonicalPoolPostings, isEurJournal } from "./journal-evidence.js";
import { isMovementKey, MONTH_NUMBER } from "./movement-key.js";

/**
 * The document number of a journal that these tools write says which movements it books, and ends in a digest of what the journal
 * must hold: its date, those movements and its postings on the balance sheet (the broker and the investment account). So the journal
 * itself shows whether it is still the one that was written. The owner can move income, costs and exchange results to other accounts.
 */
const DIGEST = / #([0-9a-f]{12})$/;
export const baseNumber = (number: string) => number.trim().replace(DIGEST, "");
export const numberDigest = (number: string) => DIGEST.exec(number.trim())?.[1];
/** Includes transfer references, which never identify a generated trade or income journal. */
export const hasStatementPrefix = (number: string) => /^(?:LY:)?(?:OR|CN|IN|RW|DD|DT|WL)-/i.test(number);
/** The old monthly number and broker references used by releases through 0.64. Lightyear prints ten letters and digits, often a digit first. */
export const legacyNumber = (number: string) => MONTH_NUMBER.test(number) ||
  /^LY:(?:OR|CN|IN|RW|DD)-[A-Z][A-Z0-9]*$/.test(number) ||
  /^(?:LY:)?(?:OR|CN|IN|RW|DD)-(?:[A-Z0-9]{10}|\d{14,}|MCP-[A-Za-z0-9-]+|[0-9a-f]{32}(?:-\d+)?)$/.test(number);

export const legacyIncome = (number: string) => /^(?:LY:)?(?:IN|DD|RW)-/.test(number) && legacyNumber(number);

/** Activity readings use local identifiers, not the document numbers printed on a CSV. */
export const isActivityReference = (ref: string) => /^(?:OR|CN|IN|RW|DD)-(?:MCP-[A-Za-z0-9-]+|[0-9a-f]{32}(?:-\d+)?)$/.test(ref);

type Postings = ReadonlyArray<Omit<Posting, "type"> & { type?: string }>;
/** Which accounts the digest covers. An account that the chart does not know, or without a type, is covered too. */
export type IsCovered = (account: number) => boolean;
export const coveredAccounts = (chart: readonly Account[]): IsCovered => {
  const other = new Set(chart.filter(account => account.account_type_est && account.account_type_est !== "Varad").map(account => account.id));
  return id => !other.has(id);
};

/** Throws when an amount has no EUR value. */
export function journalDigest(base: string, date: string, postings: Postings, isCovered: IsCovered, journal: Pick<Journal, "id" | "cl_currencies_id"> = {}): string {
  const covered = canonicalPoolPostings(postings, journal).filter(posting => isCovered(posting.accounts_id))
    .map(posting => [posting.accounts_id, posting.accounts_dimensions_id, posting.type, posting.amount_cents]);
  return createHash("sha256").update(JSON.stringify([base, date.slice(0, 10), covered])).digest("hex").slice(0, 12);
}
export const withDigest = (base: string, date: string, postings: Postings, isCovered: IsCovered) => `${base} #${journalDigest(base, date, postings, isCovered)}`;

/** Whether the journal still holds what its number promises. */
export function isUnchanged(journal: Journal, isCovered: IsCovered): boolean {
  const number = String(journal.document_number ?? ""), digest = numberDigest(number);
  if (digest === undefined || !journal.effective_date || !journal.postings?.length || !isEurJournal(journal)) return false;
  try { return journalDigest(baseNumber(number), journal.effective_date, journal.postings, isCovered, journal) === digest; }
  catch { return false; }
}

/** What a number says that its journal books. `members` are hashes of keys (memberHash). */
export type Claim =
  | { kind: "movement"; key: string }
  | { kind: "month"; account: string; month: string; members: string[] }
  | { kind: "valuation"; account: string; day: string };
export function claimOf(number: string): Claim | undefined {
  const base = baseNumber(number), [, account, month, members] = MONTH_NUMBER.exec(base) ?? [];
  if (account && month) return members ? { kind: "month", account, month, members: members.trim().split(" ") } : undefined;
  const [, holder, day] = /^LY-FX:([A-Za-z0-9]+):USD:(\d{4}-\d{2}-\d{2})$/.exec(base) ?? [];
  if (holder && day) return { kind: "valuation", account: holder, day };
  return base.startsWith("LY:") && isMovementKey(base.slice(3)) ? { kind: "movement", key: base.slice(3) } : undefined;
}
