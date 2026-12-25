import { createHash } from "node:crypto";
import type { Journal } from "../types/api.js";
import { canonicalPlanJson } from "../plan-canonicalization.js";
import { createConnectionScopedBundleStore } from "../connection-scoped-bundle-store.js";
import { wrapUntrustedOcr } from "../mcp-json.js";
import { CostBasisError } from "./cost-basis.js";

/**
 * Entries that somebody made by hand on the Lightyear broker account. Nothing in such an entry says for certain which movements
 * it books, so these tools never work it out from the amounts, the account or the type of the entry: the owner says it once per entry.
 */

/** One movement of a reading. `usd` and `eur` are signed cents. */
export interface Movement {
  reference: string;
  date: string;
  /** `none`: never booked. `other`: these tools cannot book it, but an entry made by hand can. */
  kind: "trade" | "income" | "conversion" | "other" | "valuation" | "none";
  /** A trade of the EUR cash fund: booked only when the owner asks for it with skip_tickers "none", so it is never missing. */
  is_cash_fund?: true;
  title?: string;
  usd?: number;
  eur?: number;
  /** The trade or income that takes this conversion with it. */
  part_of?: string;
}
/** The owner's answer. It holds only while the entry stays as it is, and only for the movements that the owner saw with it. */
export interface OwnEntryAnswer { journal_id: number; date: string; digest: string; books: Array<{ key: string; date: string }>; shown: string[] }
/** An answer as the caller passes it. An empty list means that the entry books none of the movements. */
export interface GivenAnswer { journal_id: number; books: string[] }

/** A live entry on the broker account that these tools did not make. */
export interface OwnEntry {
  id: number;
  date: string;
  number: string;
  title: string;
  /** Signed cents on the broker account. Undefined when they are not in EUR. */
  eur?: number;
  /** Undefined when the entry could not be read. */
  digest?: string;
}

/** Something that only the owner can settle before anything is planned: an answer that cannot be right. */
export class OwnerStop extends CostBasisError {
  constructor(readonly code: "lightyear_own_entries", message: string) { super(message); }
}

/** An entry can book a movement dated up to two months before it (a monthly entry) or a week after it. */
export const OWN_ENTRY_DAYS = { before: 62, after: 7 };
export const isNear = (row: { date: string }, entry: { date: string }) => {
  const days = (Date.parse(row.date) - Date.parse(entry.date)) / 86_400_000;
  return days >= -OWN_ENTRY_DAYS.before && days <= OWN_ENTRY_DAYS.after;
};

export const isOwnEntryAnswer = (row: OwnEntryAnswer) => Number.isSafeInteger(row.journal_id) && typeof row.date === "string" && typeof row.digest === "string" && /^[a-f0-9]{64}$/.test(row.digest) &&
  Array.isArray(row.books) && row.books.every(book => typeof book?.key === "string" && typeof book.date === "string") && Array.isArray(row.shown) && row.shown.every(key => typeof key === "string");
export const ownEntryAnswers = createConnectionScopedBundleStore<OwnEntryAnswer>({
  besideRulesFile: true,
  fileName: "lightyear-own-entries.json", label: "Lightyear answers about entries made by hand",
  keyOf: row => String(row.journal_id), maxEntries: Number.MAX_SAFE_INTEGER,
  normalizeOwn: rows => {
    if (!rows.every(isOwnEntryAnswer) || new Set(rows.map(row => row.journal_id)).size !== rows.length) throw new Error("Invalid Lightyear answers about entries made by hand.");
    return [...rows];
  },
});

/** What the owner looked at. Confirming a draft does not change it. */
export function entryDigest(journal: Journal): string {
  const postings = (journal.postings ?? []).filter(posting => posting.is_deleted !== true)
    .map(({ accounts_id, accounts_dimensions_id, type, amount, base_amount, cl_currencies_id }) => [accounts_id, accounts_dimensions_id ?? null, type, amount, base_amount ?? null, cl_currencies_id ?? null].map(String))
    .sort((a, b) => a.join().localeCompare(b.join()));
  return createHash("sha256").update(canonicalPlanJson([journal.id!, journal.effective_date.slice(0, 10), String(journal.document_number ?? "").trim(), journal.title ?? "", journal.cl_currencies_id ?? "EUR", postings])).digest("hex");
}

/** Every entry can hold a movement, whatever its type or its other accounts are. */
export const ownEntryOf = (journal: Journal): OwnEntry => ({ id: journal.id!, date: journal.effective_date.slice(0, 10), number: String(journal.document_number ?? "").trim(), title: journal.title ?? "" });

/** A confirmed bank row between the broker account and bank accounts: the bank shows that it is a deposit or a withdrawal. */
export const isBankTransfer = (journal: Journal, broker_account: number | undefined, banks: ReadonlySet<number>) => journal.operation_type === "TRANSACTION" &&
  (journal.postings ?? []).every(({ accounts_id, is_deleted }) => is_deleted === true || accounts_id === broker_account || banks.has(accounts_id));

/** The question about one entry, for the owner. */
export interface OwnEntryQuestion {
  code: "lightyear_own_entry";
  journal_id: number;
  date: string;
  document_number?: string;
  title?: string;
  /** EUR in (+) or out (-) of the broker account. */
  broker_eur?: number;
  /** Movements that nothing shows as booked, dated from two months before the entry to a week after it. */
  rows: Array<{ reference: string; date: string; kind: string; title?: string; usd?: number; eur?: number }>;
  /** Rows that add up to the entry. Only a hint: nothing is booked or left out because of it. */
  adds_up?: string[];
  ask: string;
}

/** At most three rows whose EUR makes the entry and whose USD cancel out, when there is only one such choice. */
function addsUp(eur: number | undefined, rows: readonly Movement[]): string[] | undefined {
  if (!eur || rows.length > 40) return undefined;
  const found: Movement[][] = [];
  const search = (from: number, chosen: Movement[]) => {
    if (chosen.length && found.length < 2) {
      const sum = (name: "eur" | "usd") => chosen.reduce((total, row) => total + (row[name] ?? 0), 0);
      if (sum("eur") === eur && sum("usd") === 0 && chosen.every(row => row.eur !== undefined || row.usd !== undefined)) found.push([...chosen]);
    }
    if (chosen.length < 3) for (let index = from; index < rows.length && found.length < 2; index++) search(index + 1, [...chosen, rows[index]!]);
  };
  search(0, []);
  return found.length === 1 ? found[0]!.map(row => row.reference) : undefined;
}

const wrap = (text: string) => wrapUntrustedOcr(text) ?? "";
/** `stray`: the entry has the number of a movement that Lightyear does not show, or that another entry has too. */
export function ownEntryQuestion(entry: OwnEntry, rows: readonly Movement[], stray = false): OwnEntryQuestion {
  const suggestion = addsUp(entry.eur, rows), euros = (cents: number | undefined) => cents === undefined ? undefined : cents / 100;
  return {
    code: "lightyear_own_entry", journal_id: entry.id, date: entry.date,
    ...(entry.number ? { document_number: wrap(entry.number) } : {}), ...(entry.title ? { title: wrap(entry.title) } : {}),
    ...(entry.eur === undefined ? {} : { broker_eur: entry.eur / 100 }),
    rows: rows.map(({ reference, date, kind, title, usd, eur }) => ({ reference: wrap(reference), date, kind, ...(title ? { title: wrap(title.replaceAll("|", " ")) } : {}), ...(usd === undefined ? {} : { usd: euros(usd)! }), ...(eur === undefined ? {} : { eur: euros(eur)! }) })),
    ...(suggestion ? { adds_up: suggestion.map(wrap) } : {}),
    ask: `Entry ${entry.id} on the Lightyear account ${stray ? "carries the number of a movement that Lightyear does not show, or that another entry has too" : "was made by hand"}. Show the owner the entry (get_journal) and these rows, and ask which of them it books. Then repeat this preview with own_entries: [{ journal_id: ${entry.id}, books: [references] }], or books: [] when it books none of them. The answer is saved when the plan is executed. It is asked again only when the entry changes or more movements could belong to it.`,
  };
}

/** An old statement read again can ask about more entries than one answer has room for: the earliest ones come first. */
export const OWN_ENTRY_QUESTIONS_SHOWN = 20;
export function firstQuestions(questions: readonly OwnEntryQuestion[]): OwnEntryQuestion[] {
  const [first, ...rest] = [...questions].sort((a, b) => a.date.localeCompare(b.date) || a.journal_id - b.journal_id).slice(0, OWN_ENTRY_QUESTIONS_SHOWN), left = questions.length - OWN_ENTRY_QUESTIONS_SHOWN;
  return first === undefined ? [] : [left > 0 ? { ...first, ask: `${first.ask} After these ${OWN_ENTRY_QUESTIONS_SHOWN} entries ${left} more wait for an answer. Give all answers so far each time.` } : first, ...rest];
}

/** The same for one row, where only a text fits. */
export const ownEntryMessage = (entry: Pick<OwnEntry, "id" | "date" | "digest">) => entry.digest === undefined
  ? `Entry ${entry.id} of ${entry.date} may already book this row, but it could not be read. Repeat later.`
  : `Entry ${entry.id} of ${entry.date} on the Lightyear account may already book this row. Ask the owner which rows it books, and repeat the preview with own_entries: [{ journal_id: ${entry.id}, books: [their references, or none] }].`;
