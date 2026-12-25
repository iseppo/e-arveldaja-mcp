import { createHash } from "node:crypto";
import type { ApiContext } from "../tools/crud-tools.js";
import type { Journal } from "../types/api.js";
import { addUtcDays } from "../date-utils.js";
import { HttpError } from "../http-client.js";
import { wrapUntrustedOcr } from "../mcp-json.js";
import type { AccountScope, AnswerFact, StartFact, ValuationFact } from "./account-facts.js";
import { canonicalPoolPostings, journalBrokerNetCents } from "./journal-evidence.js";
import { dayOf, type MovementList } from "./movement-list.js";
import { keyDay, memberHash } from "./movement-key.js";
import { claimOf, isUnchanged, type IsCovered } from "./numbers.js";
import type { Movement } from "./movements.js";

/**
 * Whether a movement is booked. This is the only place that decides it, for every tool, warning and refusal, from the movements
 * that were read, the journals as they are now and what the owner has said about entries made by hand.
 *
 * - `booked`: by one unchanged journal of these tools, or by the entries that the owner named (`by: "owner"`).
 * - `disputed`: the journals or the readings contradict each other, or an entry made by hand may hold it (`asked`). It is never
 *   booked, and what depends on it waits. The way out is to correct the journal, to answer the question, or a new start line.
 * - `open`: nothing holds it.
 * - `none`: these tools never book it.
 */
export type State =
  | { state: "booked"; by: "tool" | "owner"; ids: number[] }
  | { state: "disputed"; ids: number[]; message: string; asked?: true }
  | { state: "open" }
  | { state: "none" };

/** A valuation of the USD at the end of a day stands among the movements under this name. */
export const VALUATION = "FX:";
export interface GivenAnswer { journal_id: number; question_id: string; books: string[] }

/** The question about one entry, for the owner. */
export interface EntryQuestion {
  code: "lightyear_own_entry";
  journal_id: number;
  /** The entry and the rows as they are shown here. The answer has to carry it. */
  question_id: string;
  date: string;
  document_number?: string;
  title?: string;
  /** EUR in (+) or out (-) of the broker account. */
  broker_eur?: number;
  /** Every movement dated from two months before the entry to a week after it. `entries`: what already books it. */
  rows: Array<{ reference: string; date: string; kind: string; title?: string; usd?: number; eur?: number; entries?: number[] }>;
  /** Rows that add up to the entry. Only a hint: nothing is booked or left out because of it. */
  adds_up?: string[];
  ask: string;
}

/** Journals that together book some movements, for the EUR value of the USD (replay.ts). */
export interface BookedGroup { ids: number[]; keys: string[]; by: "tool" | "owner"; broker_cents: number; journals: Journal[] }

export interface Coverage {
  of(key: string): State;
  groups: BookedGroup[];
  /** Movements after the start, without the parts of others. */
  movements: ReadonlyMap<string, Movement>;
  questions: EntryQuestion[];
  /** The answers of this call that are in force, as they are saved, and saved ones that they replace. */
  answers: AnswerFact[];
  replaced: AnswerFact[];
  /** What the owner should know, although it holds nothing. */
  notes: string[];
  /** Why an answer of this call cannot be right. */
  issue?: string;
}

const wrap = (text: string) => wrapUntrustedOcr(text) ?? "", numberOf = (journal: Journal) => String(journal.document_number ?? "").trim(), sha = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
/** What the owner looked at. Another title or number, and the confirmation of a draft, do not change it. */
export const entryDigest = (journal: Journal): string => sha([journal.id, journal.effective_date.slice(0, 10), journal.cl_currencies_id ?? "EUR", (journal.postings ?? []).filter(posting => posting.is_deleted !== true)
  .map(({ accounts_id, accounts_dimensions_id, type, amount, base_amount, cl_currencies_id }) => [accounts_id, accounts_dimensions_id ?? null, type, amount, base_amount ?? null, cl_currencies_id ?? null].join("|")).sort()]);

/** The journals on the broker account. `unread`: their postings could not be read. The list of e-arveldaja carries the postings, so a journal is seldom read alone. */
export async function brokerJournals(api: ApiContext, listed: readonly Journal[], scope: AccountScope, start: Pick<StartFact, "as_of" | "last_journal_id">): Promise<{ journals: Journal[]; unread: Journal[] }> {
  const journals: Journal[] = [], unread: Journal[] = [];
  const isOn = (journal: Journal) => journal.postings!.some(posting => posting.is_deleted !== true && posting.accounts_id === scope.broker_account && (scope.broker_dimension_id === null || posting.accounts_dimensions_id === scope.broker_dimension_id));
  const rows = listed.filter(journal => !journal.is_deleted && typeof journal.id === "number" && journal.effective_date && (journal.id > start.last_journal_id || journal.effective_date.slice(0, 10) > addUtcDays(start.as_of, -7)));
  for (let index = 0; index < rows.length; index += 5) await Promise.all(rows.slice(index, index + 5).map(async row => {
    let journal: Journal | undefined = row;
    if (!row.postings?.length) {
      try { journal = await api.journals.get(row.id!); }
      catch (error) { if (!(error instanceof HttpError)) throw error; journal = undefined; }
    }
    if (!journal?.postings) unread.push(row); else if (!journal.is_deleted && isOn(journal)) journals.push(journal);
  }));
  const byId = (a: Journal, b: Journal) => a.id! - b.id!;
  return { journals: journals.sort(byId), unread: unread.sort(byId) };
}

/** An entry can book a movement dated up to two months before it (a monthly entry) or a week after it. */
const OWN_ENTRY_DAYS = { before: 62, after: 7 };
const isNear = (row: { date: string }, entry: { date: string }) => {
  const days = (Date.parse(row.date) - Date.parse(entry.date)) / 86_400_000;
  return days >= -OWN_ENTRY_DAYS.before && days <= OWN_ENTRY_DAYS.after;
};
/** A confirmed bank row between the broker account and bank accounts: the bank shows that it is a deposit or a withdrawal. */
const isBankTransfer = (journal: Journal, broker_account: number | undefined, banks: ReadonlySet<number>) => journal.operation_type === "TRANSACTION" &&
  (journal.postings ?? []).every(({ accounts_id, is_deleted }) => is_deleted === true || accounts_id === broker_account || banks.has(accounts_id));

interface Entry { journal: Journal; id: number; date: string; digest: string; eur?: number; /** Movements that its number, or an older answer, names. */ named: string[]; /** Its number says that these tools made it. */ ours: boolean }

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

/** Every question fits one answer up to this number: the earliest ones come first. */
const QUESTIONS_SHOWN = 20;

export function coverageOf(input: {
  scope: AccountScope;
  start: StartFact;
  /** Everything up to this day is known. */
  covered: string;
  list: MovementList;
  /** The movements of the list (movements()). */
  known: readonly Movement[];
  journals: readonly Journal[];
  unread: readonly Journal[];
  isCovered: IsCovered;
  banks: ReadonlySet<number>;
  valuations: readonly ValuationFact[];
  saved: readonly AnswerFact[];
  given?: readonly GivenAnswer[];
}): Coverage {
  const { scope, start, covered, list } = input, since = start.as_of, broker = { broker_account: scope.broker_account, broker_dimension_id: scope.broker_dimension_id };
  const all = new Map(input.known.filter(row => row.date > since && row.part_of === undefined).map(row => [row.reference, row]));
  const moves = new Map([...all].filter(([, row]) => row.kind !== "none")), hashes = new Map([...moves.keys()].map(key => [memberHash(key), key]));
  const hasUsd = start.usd_cents > 0 || [...moves.values()].some(row => row.usd !== undefined && row.usd !== 0);
  const notes: string[] = [], issues: string[] = [];

  // 1. What an unchanged journal of these tools says itself.
  const claims = new Map<string, number[]>(), entries = new Map<number, Entry>(), byId = new Map(input.journals.map(journal => [journal.id!, journal])), ourKeys = new Map<number, string[]>();
  const push = <K, V>(map: Map<K, V[]>, key: K, value: V) => { map.set(key, [...map.get(key) ?? [], value]); };
  for (const journal of input.journals) {
    const id = journal.id!, date = journal.effective_date.slice(0, 10), claim = claimOf(numberOf(journal));
    if (claim && claim.kind !== "movement" && claim.account.toUpperCase() !== scope.lightyear_account) continue;
    const names = claim === undefined ? [] : claim.kind === "movement" ? [claim.key] : claim.kind === "valuation" ? [VALUATION + claim.day] : claim.members.map(member => hashes.get(member));
    const last = claim === undefined ? date : claim.kind === "movement" ? keyDay(claim.key) : claim.kind === "valuation" ? claim.day : addUtcDays(addUtcDays(`${claim.month}-01`, 32).slice(0, 8) + "01", -1);
    if (claim && isUnchanged(journal, input.isCovered)) {
      if (last <= since) continue;
      // Lightyear does not show the movement, although all of that day has been read.
      const isStray = last <= covered && claim.kind !== "valuation" && names.some(key => key === undefined || !moves.has(key));
      if (!isStray) { for (const key of names) if (key !== undefined) { push(claims, key, id); push(ourKeys, id, key); } continue; }
    }
    // An entry of an earlier version up to the start line books nothing after it. One made by hand can.
    if (date <= since && id <= start.last_journal_id && (/^LY[:-]/.test(numberOf(journal)) || !isNear({ date: addUtcDays(since, 1) }, { date }))) continue;
    if (isBankTransfer(journal, scope.broker_account, input.banks)) continue;
    let eur: number | undefined;
    try { eur = journalBrokerNetCents(journal, broker); } catch { /* An amount without a EUR value. */ }
    entries.set(id, { journal, id, date, digest: entryDigest(journal), ...(eur === undefined ? {} : { eur }), named: names.flatMap(key => key !== undefined && (moves.has(key) || key.startsWith(VALUATION)) ? [key] : []), ours: claim !== undefined });
  }

  // 2. Valuations: days on which the USD was valued.
  for (const { day } of input.valuations) if (day > since) moves.set(VALUATION + day, { reference: VALUATION + day, date: day, kind: "valuation" });
  for (const key of [...claims.keys(), ...[...entries.values()].flatMap(entry => entry.named)]) if (key.startsWith(VALUATION)) moves.set(key, { reference: key, date: key.slice(3), kind: "valuation" });
  const isResult = (entry: Entry) => hasUsd && entry.date > since && (entry.journal.postings ?? []).every(posting => posting.is_deleted === true || posting.accounts_id === scope.broker_account || !input.isCovered(posting.accounts_id));
  for (const entry of entries.values()) if (isResult(entry) && !moves.has(VALUATION + entry.date)) moves.set(VALUATION + entry.date, { reference: VALUATION + entry.date, date: entry.date, kind: "valuation" });
  const approved = new Map(input.valuations.map(row => [VALUATION + row.day, row]));

  // 3. What the owner has said about the other entries.
  const candidates = (entry: Entry) => [...moves.values()].filter(row => entry.named.includes(row.reference) || (row.kind === "valuation" ? row.date === entry.date && isResult(entry) : isNear(row, entry))).sort((a, b) => a.date.localeCompare(b.date) || a.reference.localeCompare(b.reference));
  const savedOf = new Map(input.saved.map(answer => [answer.journal_id, answer])), given = new Map((input.given ?? []).map(answer => [answer.journal_id, answer]));
  const inForce = new Map<number, AnswerFact>(), answers: AnswerFact[] = [], asked = new Map<number, { entry: Entry; rows: Movement[] }>();
  const questionId = (entry: Entry, rows: readonly Movement[]) => sha([entry.digest, rows.map(row => row.reference)]).slice(0, 16);
  if (given.size !== (input.given ?? []).length) issues.push("own_entries: an entry is there more than once.");
  for (const id of given.keys()) if (!entries.has(id)) issues.push(`own_entries: entry ${id} is not an entry made by hand on this account, so it needs no answer.`);
  for (const entry of entries.values()) {
    const answer = given.get(entry.id), saved = savedOf.get(entry.id);
    if (saved) entry.named.push(...saved.books.filter(key => moves.has(key) && !entry.named.includes(key)));
    const rows = candidates(entry);
    if (answer && answer.question_id === questionId(entry, rows)) {
      const unknown = answer.books.find(key => !moves.has(key)), taken = answer.books.find(key => claims.has(key) && (list.get(key)?.count ?? 1) === 1);
      if (unknown !== undefined) issues.push(`own_entries: entry ${entry.id} names a reference that Lightyear does not show as a trade, a conversion or income.`);
      else if (taken !== undefined) issues.push(`own_entries: entry ${entry.id} cannot book ${wrap(taken)}, because entry ${claims.get(taken)!.join(" and ")} already does. If both are there, delete one of them.`);
      const fact: AnswerFact = { ...scope, kind: "answer", journal_id: entry.id, date: entry.date, digest: entry.digest, books: [...new Set(answer.books)], shown: rows.map(row => row.reference) };
      inForce.set(entry.id, fact); answers.push(fact);
    } else {
      if (answer) notes.push(`The answer about entry ${entry.id} was not taken, because the entry or the rows are not the ones of its question any more. See needs_decision.`);
      if (!answer && saved?.digest === entry.digest && rows.every(row => saved.shown.includes(row.reference) || saved.books.includes(row.reference))) inForce.set(entry.id, saved);
      else asked.set(entry.id, { entry, rows });
    }
  }
  const owners = new Map<string, number[]>(), lost = new Map<string, number[]>(), said = new Set(answers.flatMap(answer => answer.books));
  for (const [id, { books }] of inForce) for (const key of books) push(owners, key, id);
  // An answer about an entry that is gone or changed, unless a new one says who books the movement.
  const dead = input.saved.filter(answer => entries.get(answer.journal_id)?.digest !== answer.digest && !given.has(answer.journal_id)), replaced = dead.filter(answer => answer.books.some(key => said.has(key)));
  for (const answer of dead) if (!replaced.includes(answer)) for (const key of answer.books) push(lost, key, answer.journal_id);

  // 4. One state for every movement.
  const naming = new Map<string, number[]>(), near = new Map<string, number[]>();
  for (const { entry, rows } of asked.values()) for (const row of rows) push(entry.named.includes(row.reference) ? naming : near, row.reference, entry.id);
  const names = (ids: readonly number[]) => ids.slice(0, 5).join(", ") + (ids.length > 5 ? ` and ${ids.length - 5} more` : "");
  const askText = (ids: readonly number[]) => `Entry ${names(ids)} on the Lightyear account may already book this row. The owner has to say which rows it books: see needs_decision.`;
  const states = new Map<string, State>();
  for (const [key, row] of moves) {
    const tool = claims.get(key) ?? [], own = owners.get(key) ?? [], listed = list.get(key), naming_ = naming.get(key) ?? [], near_ = near.get(key) ?? [], gone = own.length ? lost.get(key) ?? [] : [];
    const disputed = (ids: readonly number[], message: string, isAsked = naming_.length + near_.length > 0): State => ({ state: "disputed", ids: [...new Set([...ids, ...naming_, ...near_])], message: isAsked && !message ? askText([...naming_, ...near_]) : message, ...(isAsked ? { asked: true as const } : {}) });
    const open = (): State => {
      if (listed?.changed) return disputed([], `Lightyear showed this movement earlier ${listed.changed === "gone" ? "and does not show it any more" : "with other amounts"}. Compare it with Lightyear: book it by hand and answer the question about that entry, or confirm a later start.`);
      const valuation = approved.get(key);
      if (valuation && !valuation.has_journal) return near_.length ? disputed([], "") : { state: "booked", by: "tool", ids: [] };
      const unread = input.unread.filter(journal => isNear(row, { date: journal.effective_date.slice(0, 10) }));
      return near_.length ? disputed([], "") : unread.length ? disputed(unread.map(journal => journal.id!), `Entry ${names(unread.map(journal => journal.id!))} may already book this row, but it could not be read. Repeat later.`) : { state: "open" };
    };
    const state: State = (listed?.count ?? 1) > 1 && !own.length ? disputed(tool, "Lightyear shows two movements that cannot be told apart. Book them by hand and answer the question about that entry.")
      : naming_.length ? disputed([...tool, ...own], "", true)
      : tool.length > 1 || (tool.length && own.length && (listed?.count ?? 1) === 1) ? disputed([...tool, ...own], `Entries ${names([...tool, ...own])} both book this movement. Show the owner both, and delete the one that is there twice.`)
      : gone.length ? disputed([...own, ...gone], `Entry ${names(own)} booked this movement together with entry ${names(gone)}, which is gone or was changed. Restore it, or answer again what entry ${names(own)} books.`)
      : tool.length + own.length ? { state: "booked", by: own.length ? "owner" : "tool", ids: [...own, ...tool] } : open();
    states.set(key, state);
    if (state.state === "booked" && listed?.changed) notes.push(`${wrap(key)} is booked by entry ${names(state.ids)}, but Lightyear ${listed.changed === "gone" ? "does not show it any more" : "now shows it with other amounts"}. Show the owner.`);
  }
  // What is left of a broken group is asked about again.
  for (const [key, ids] of owners) if (lost.has(key)) for (const id of ids) { const entry = entries.get(id)!; asked.set(id, { entry, rows: candidates(entry) }); }
  for (const key of all.keys()) if (!states.has(key)) states.set(key, { state: "none" });
  // A conversion that a trade or income takes with it shares its state.
  for (const { reference, part_of } of input.known) if (part_of !== undefined && states.has(part_of)) states.set(reference, states.get(part_of)!);
  // Dated up to the start, but not among what the owner confirmed.
  for (const [key, entry] of list) {
    const day = dayOf(entry);
    if (day <= since && day >= start.seen_from && !start.before.includes(key) && input.known.some(row => row.reference === key && row.kind !== "none")) states.set(key, { state: "disputed", ids: [], message: `It is dated ${day}, up to the start line (${since}), but appeared only after the owner confirmed the start. Confirm the start of ${since} again with what Lightyear held then, or a later one.` });
  }

  // 5. Questions: an entry that could book something open, that names a movement, or that came after the start was confirmed.
  const questions = [...asked.values()].filter(({ entry, rows }) => entry.named.length > 0 || entry.ours || entry.date <= since || rows.some(row => !["booked", "none"].includes(states.get(row.reference)!.state))).map(({ entry, rows }): EntryQuestion => {
    const number = numberOf(entry.journal), hint = addsUp(entry.eur, rows.filter(row => states.get(row.reference)!.state !== "booked"));
    return {
      code: "lightyear_own_entry", journal_id: entry.id, question_id: questionId(entry, rows), date: entry.date,
      ...(number ? { document_number: wrap(number) } : {}), ...(entry.journal.title ? { title: wrap(entry.journal.title) } : {}), ...(entry.eur === undefined ? {} : { broker_eur: entry.eur / 100 }),
      rows: rows.map(({ reference, date, kind, title, usd, eur }) => { const state = states.get(reference)!, ids = state.state === "booked" ? state.ids : []; return { reference: wrap(reference), date, kind, ...(title ? { title: wrap(title.replaceAll("|", " ")) } : {}), ...(usd === undefined ? {} : { usd: usd / 100 }), ...(eur === undefined ? {} : { eur: eur / 100 }), ...(ids.length ? { entries: ids } : {}) }; }),
      ...(hint ? { adds_up: hint.map(wrap) } : {}),
      ask: `Entry ${entry.id} on the Lightyear account ${entry.ours ? "has a number of these tools, but it was changed or copied, or Lightyear does not show its movement" : "was made by hand"}. Show the owner the entry (get_journal) and these rows, and ask which of them it books. ` +
        `Then repeat this preview with own_entries: [{ journal_id: ${entry.id}, question_id, books: [references] }], or books: [] when it books none of them. The answer is saved when the plan is executed. It is asked again only when the entry changes or more movements could belong to it.`,
    };
  }).sort((a, b) => a.date.localeCompare(b.date) || a.journal_id - b.journal_id);
  const [first, ...rest] = questions.slice(0, QUESTIONS_SHOWN), left = questions.length - QUESTIONS_SHOWN;

  // 6. Which entries belong together, for the EUR value of the USD.
  const groups: BookedGroup[] = [], grouped = new Set<string>();
  const keysOf = (id: number) => (ourKeys.get(id) ?? inForce.get(id)?.books ?? []).filter(key => states.get(key)?.state === "booked");
  for (const [key, state] of states) {
    if (state.state !== "booked" || grouped.has(key) || !moves.has(key) || !state.ids.length) continue;
    const keys = new Set([key]), ids = new Set<number>();
    for (let grew = true; grew;) {
      grew = false;
      for (const member of keys) for (const id of (states.get(member) as { ids: number[] }).ids) if (!ids.has(id)) { ids.add(id); grew = true; for (const other of keysOf(id)) keys.add(other); }
    }
    for (const member of keys) grouped.add(member);
    const journals = [...ids].map(id => byId.get(id)!);
    let broker_cents = 0;
    try { for (const journal of journals) broker_cents += journalBrokerNetCents(journal, broker); } catch { continue; }
    groups.push({ ids: [...ids], keys: [...keys], by: state.by, broker_cents, journals });
  }
  return { of: key => states.get(key) ?? { state: "open" }, groups, movements: moves, answers, replaced, notes, ...(issues.length ? { issue: issues.join(" ") } : {}),
    questions: first === undefined ? [] : [left > 0 ? { ...first, ask: `${first.ask} After these ${QUESTIONS_SHOWN} entries ${left} more wait for an answer. Give all answers so far each time.` } : first, ...rest] };
}

/** Signed EUR cents that a journal moves on an account. */
export const accountCents = (journal: Journal, account: number) => canonicalPoolPostings(journal.postings ?? [], journal).reduce((sum, posting) => posting.accounts_id === account ? sum + (posting.type === "D" ? posting.amount_cents : -posting.amount_cents) : sum, 0);
