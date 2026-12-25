import { createHash } from "node:crypto";
import type { Account, Journal } from "../types/api.js";
import { canonicalPlanJson } from "../plan-canonicalization.js";
import { createConnectionScopedBundleStore } from "../connection-scoped-bundle-store.js";
import { wrapUntrustedOcr } from "../mcp-json.js";
import { CostBasisError } from "./cost-basis.js";

/**
 * Entries that somebody made by hand on the Lightyear broker account. Nothing in such an entry says for certain which movements
 * it books, so these tools never work it out from the amounts: the owner says it once per entry.
 */

/** One movement as every Lightyear source shows it. Its reference differs between the CSV and MCP. */
export interface MovementIdentity { reference: string; date: string; kind: string; title?: string; usd?: number; eur?: number }
/** The owner's answer. It holds for these movements only, and only while the entry stays as it is. */
export interface OwnEntryAnswer { journal_id: number; digest: string; books: MovementIdentity[] }
/** An answer as the caller passes it. An empty list means that the entry books none of the movements. */
export interface GivenAnswer { journal_id: number; books: string[] }

/** A live entry on the broker account that these tools did not make. */
export interface OwnEntry {
  id: number;
  date: string;
  number: string;
  title: string;
  /** The Lightyear reference that it carries. That names one row, not everything the entry may hold. */
  reference?: string;
  /** Signed cents on the broker account. Undefined when they are not in EUR. */
  eur?: number;
  /** Undefined when the entry could not be read. */
  digest?: string;
}

/** Entries that one run reads one by one to see whether they are on the broker account. */
export const OWN_ENTRY_FETCH_BUDGET = 300;

/** Something that only the owner can settle, before anything is planned: an answer that cannot be right, or days that this source does not show. */
export class OwnerStop extends CostBasisError {
  constructor(readonly code: "lightyear_own_entries" | "lightyear_source_switch_boundary", message: string) { super(message); }
}

export const ownEntryAnswers = createConnectionScopedBundleStore<OwnEntryAnswer>({
  besideRulesFile: true,
  fileName: "lightyear-own-entries.json", label: "Lightyear answers about entries made by hand",
  keyOf: row => String(row.journal_id), maxEntries: Number.MAX_SAFE_INTEGER,
  normalizeOwn: rows => {
    const seen = new Set<number>();
    for (const row of rows) {
      if (!Number.isSafeInteger(row.journal_id) || seen.has(row.journal_id) || typeof row.digest !== "string" || !/^[a-f0-9]{64}$/.test(row.digest) || !Array.isArray(row.books) ||
          row.books.some(book => typeof book?.reference !== "string" || typeof book.date !== "string" || typeof book.kind !== "string")) throw new Error("Invalid Lightyear answers about entries made by hand.");
      seen.add(row.journal_id);
    }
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

/** Only these tools write a reference with their own title, so an entry without a saved record from before the saved history is recognised by both. */
const OWN_TITLE = /^Lightyear (?:(?:Buy|Sell|Cash-Equivalent Sell): \d+\.\d{6} |Conversion: |tulu: |USD ümberhindlus |\d{4}-\d{2} (?:EUR buys|trades) )/;
/** Entries that other documents make: a bank transfer to Lightyear, an invoice, the opening balance, the year-end close. */
const OTHER_OPERATIONS: ReadonlySet<string> = new Set(["TRANSACTION", "INITIAL", "YEAR_CLOSING", "SALE_INVOICE", "PURCHASE_INVOICE"]);
const REFERENCE = /^(?:OR|CN|IN|RW|DD)-/;

/** The entry's own reference, or null when the entry is ours or can hold no trade, conversion or income. */
export function ownEntryOf(journal: Journal, saved: ReadonlySet<number>): Pick<OwnEntry, "id" | "date" | "number" | "title" | "reference"> | undefined {
  const { id, effective_date } = journal, number = String(journal.document_number ?? "").trim(), reference = number.replace(/^LY:/, "");
  if (journal.is_deleted || typeof id !== "number" || !effective_date || saved.has(id) || OTHER_OPERATIONS.has(journal.operation_type ?? "") ||
      number.startsWith("LY-FX:") || number.startsWith("LY:MONTH:") || /^(?:DT|WL)-/.test(reference) || (number.startsWith("LY:") && OWN_TITLE.test(journal.title ?? ""))) return undefined;
  return { id, date: effective_date.slice(0, 10), number, title: journal.title ?? "", ...(REFERENCE.test(reference) || number.startsWith("LY:") ? { reference } : {}) };
}

const CASH = /pank|kassa|konto|arveldus|nõu[de]|ettemak|maks|laen|hoius/i, SECURITIES = /invest|aktsia|osak|osalus|väärtpaber|fond|võlakir/i;
/** Whether every other line of the entry is a bank, receivable, debt or equity account: then it is a deposit, a withdrawal or a transfer. An account that the chart does not explain is none of these. */
export function isOrdinaryEntry(journal: Journal, broker_account: number | undefined, banks: ReadonlySet<number>, chart: ReadonlyMap<number, Account>, booking: ReadonlySet<number>): boolean {
  return (journal.postings ?? []).every(({ accounts_id: id, is_deleted }) => {
    if (is_deleted === true || id === broker_account) return true;
    if (booking.has(id)) return false;
    if (banks.has(id)) return true;
    const account = chart.get(id), name = account?.name_est ?? "";
    return account?.account_type_est === "Kohustused" || account?.account_type_est === "Omakapital" || (account?.account_type_est === "Varad" && CASH.test(name) && !SECURITIES.test(name));
  });
}

/** The question about one entry, for the owner. */
export interface OwnEntryQuestion {
  code: "lightyear_own_entry";
  journal_id: number;
  date: string;
  document_number?: string;
  title?: string;
  /** EUR in (+) or out (-) of the broker account. */
  broker_eur?: number;
  /** Movements that nothing shows as booked, dated from seven days before the entry to one day after it. */
  rows: Array<{ reference: string; date: string; kind: string; title?: string; usd?: number; eur?: number }>;
  /** Rows that add up to the entry. Only a hint: nothing is booked or left out because of it. */
  adds_up?: string[];
  ask: string;
}
type CandidateRow = MovementIdentity & { cash?: number };

/** At most three rows whose EUR makes the entry and whose USD cancel out, when there is only one such choice. */
function addsUp(eur: number | undefined, rows: readonly CandidateRow[]): string[] | undefined {
  if (!eur || rows.length > 40) return undefined;
  const found: CandidateRow[][] = [];
  const search = (from: number, chosen: CandidateRow[]) => {
    if (chosen.length && found.length < 2) {
      // Alone a conversion moves only its fee, as a row does without USD beside it.
      const sum = chosen.length === 1 ? chosen[0]!.cash : chosen.reduce((total, row) => total + (row.eur ?? 0), 0);
      if (sum === eur && (chosen.length === 1 || (chosen.reduce((total, row) => total + (row.usd ?? 0), 0) === 0 && chosen.every(row => row.eur !== undefined || row.usd !== undefined)))) found.push([...chosen]);
    }
    if (chosen.length < 3) for (let index = from; index < rows.length && found.length < 2; index++) search(index + 1, [...chosen, rows[index]!]);
  };
  search(0, []);
  return found.length === 1 ? found[0]!.map(row => row.reference) : undefined;
}

const wrap = (text: string) => wrapUntrustedOcr(text) ?? "";
export function ownEntryQuestion(entry: OwnEntry, rows: readonly CandidateRow[]): OwnEntryQuestion {
  const suggestion = addsUp(entry.eur, rows), euros = (cents: number | undefined) => cents === undefined ? undefined : cents / 100;
  return {
    code: "lightyear_own_entry", journal_id: entry.id, date: entry.date,
    ...(entry.number ? { document_number: wrap(entry.number) } : {}), ...(entry.title ? { title: wrap(entry.title) } : {}),
    ...(entry.eur === undefined ? {} : { broker_eur: entry.eur / 100 }),
    rows: rows.map(({ reference, date, kind, title, usd, eur }) => ({ reference: wrap(reference), date, kind, ...(title ? { title: wrap(title.replaceAll("|", " ")) } : {}), ...(usd === undefined ? {} : { usd: euros(usd)! }), ...(eur === undefined ? {} : { eur: euros(eur)! }) })),
    ...(suggestion ? { adds_up: suggestion.map(wrap) } : {}),
    ask: `Entry ${entry.id} on the Lightyear account was made by hand. Show the owner the entry (get_journal) and these rows, and ask which of them it books. Then repeat this preview with own_entries: [{ journal_id: ${entry.id}, books: [references] }], or books: [] when it books none of them. The answer is saved when the plan is executed and is not asked again while the entry stays the same.`,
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
  ? `Entry ${entry.id} of ${entry.date} may already book this row, but it was not read. Compare the two, or repeat with a shorter period.`
  : `Entry ${entry.id} of ${entry.date} on the Lightyear account was made by hand and may already book this row. Ask the owner which rows it books, and repeat the preview with own_entries: [{ journal_id: ${entry.id}, books: [their references, or none] }].`;
