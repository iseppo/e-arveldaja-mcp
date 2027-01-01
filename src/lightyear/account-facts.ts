import { canonicalPoolPostings, exactJournalAmounts, isPosting } from "./journal-evidence.js";
import { createHash } from "node:crypto";
import type { Journal } from "../types/api.js";
import { createConnectionScopedBundleStore } from "../connection-scoped-bundle-store.js";
import { wrapUntrustedOcr } from "../mcp-json.js";
import { isStrictDate } from "../strict-date.js";
import type { ReportingMethod } from "./cost-basis.js";
import { isUnchanged, type IsCovered } from "./numbers.js";

/**
 * The small facts about one Lightyear account in the books that nothing else shows. Everything else (what is booked, the EUR value
 * of the USD, the lots) is worked out in every run from these facts, the movements that were read (movement-list.ts) and the journals.
 */
export interface AccountScope { lightyear_account: string; broker_account: number; broker_dimension_id: number | null }
type Method = "fifo" | "weighted_average";
export interface SavedLot { isin: string; reference: string; acquired_on: string; quantity: string; carrying_cents: number }

/** A historical review must show and retain a link for every blocking journal. */
export const MAX_BLOCKING_JOURNALS = 50;

/** Evidence for the owner-reviewed cutoff, kept separately from movement coverage. */
export interface ClosedPeriodProof {
  activity_sha256: string;
  allocation_sha256: string;
  opening_lots_sha256: string;
  unrelated_cents: number;
  unrelated_journal_ids: number[];
}

/** The end of a day at which the owner has confirmed what Lightyear held. These tools never book a movement up to it. */
export interface StartFact extends AccountScope {
  kind: "start"; as_of: string; usd_cents: number; eur_cents: number;
  /** Part of the total EUR left from a prior zero USD balance, pending valuation. */
  residual_cents?: number; ledger_sha256?: string; balanced?: true;
  /** A documented exception relies on both the broker and investment journals. */
  historical_review?: {
    review_id: string; as_of: string; investment_account: number; investment_dimension_id: number | null;
    account_digest: string; reporting_method: ReportingMethod;
    ledger_sha256: string; positions_sha256: string; split_decisions_sha256?: string;
    closed_period?: ClosedPeriodProof;
    /** The owner's source links are audit evidence only, never movement coverage. */
    links: { journal_id: number; reference: string }[];
  };
  /** How much of it was cash, not in the cash fund. Only when the movements prove it. */
  usd_cash_cents?: number;
  /** Where the EUR value comes from. */
  basis: "ecb" | "carried" | "owner"; rate: string; rate_date: string;
  /** The highest journal id at that time. A later journal dated up to the start is asked about. */
  /** Hand entries identified by a reading older than the retained overlap. */
  supporting?: number[];
  first_movement?: string;
  /** Lightyear's EUR position for comparisons that continue from this start. */
  eur_position?: { cash_cents: number; fund_units_cents: number };
  last_journal_id: number;
  /** Movements from `seen_from` up to the start that the owner saw. Another one that appears later is held. */
  seen_from: string; before: string[]; versions?: string[];
}
/** The owner's confirmed positions at the end of a day, from the start on. */
export interface LotsFact extends AccountScope {
  kind: "lots"; supporting?: [number, string][]; as_of: string; method: Method; reconciliation_id: string; lots: SavedLot[]; ledger_sha256?: string;
  /** Full activity through this reconciliation and its binding to the original closed period. */
  reviewed_activity_sha256?: string; reviewed_lots_sha256?: string;
}
/** Up to this day everything has been read, and nothing can appear any more. */
export interface ReadingFact extends AccountScope { kind: "reading"; covered_through: string; movement_count?: number }
/** A valuation of the USD that the owner approved, with a journal or without. */
export interface ValuationFact extends AccountScope { kind: "valuation"; day: string; has_journal: boolean; ledger_sha256?: string; usd_cents?: number; eur_cents?: number }
/** The ECB rate (USD for 1 EUR) that these tools used for a day. */
export interface RateFact extends AccountScope { kind: "rate"; day: string; rate: string; rate_date: string }
/** The cost of a sale from Lightyear's report, which cannot be worked out here. */
export interface SaleCostFact extends AccountScope { kind: "sale_cost"; key: string; day: string; method: Method; cost_cents: number }
/** A journal that was sent and of which nobody knows yet whether e-arveldaja has it. */
export interface UnfinishedFact extends AccountScope { kind: "unfinished"; number: string; date: string; at: string; ledger_sha256?: string }
/** What the owner said that an entry made by hand books. `digest`: the entry as the owner saw it. `shown`: the movements shown with it. */
export interface AnswerFact extends AccountScope {
  kind: "answer"; journal_id: number; date: string; digest: string; books: string[]; shown: string[]; versions?: string[];
  /** Movements assigned before an edit or reassignment, and other journals missing when the owner answered. */
  former?: string[]; missing?: string[];
  /** Tool journals already booking the movement when the owner identified a correction. */
  claims?: [string, number][];
}
/** Where the fee of a purchase goes from a day on. `changed_from` and `reason`: the owner changed it on that day. */
export interface FeeMethodPeriod { method: ReportingMethod; from: string; changed_from?: ReportingMethod; reason?: string }
/** The owner's choice and its later changes, oldest first. */
export interface FeeMethodFact extends AccountScope { kind: "fee_method"; periods: FeeMethodPeriod[] }
interface BrokerlessFact extends AccountScope { kind: "brokerless"; id: number; number: string; day: string }
export type AccountFact = BrokerlessFact | StartFact | LotsFact | ReadingFact | ValuationFact | RateFact | SaleCostFact | UnfinishedFact | AnswerFact | FeeMethodFact;

// Bind each confirmation to the evidence used when consuming it.
export const evidenceDigest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const changed = (fact: { ledger_sha256?: string } | AnswerFact, digest: string | undefined) => ("digest" in fact ? fact.digest : fact.ledger_sha256) !== digest;
export const balanceDigest = (balance: { usd_cents: number; eur_cents: number }) => evidenceDigest([balance.usd_cents, balance.eur_cents]);
export function ledgerDigest(journals: readonly Journal[], account: number, dimension: number | null, members?: unknown) {
  const lines = journals.flatMap(j => j.is_deleted ? [] : (j.postings ?? []).filter(p => isPosting(p, account, dimension)).map(p => [j.id, j.effective_date.slice(0, 10), p.accounts_dimensions_id, p.type, p.amount, p.base_amount, p.cl_currencies_id, j.cl_currencies_id]));
  return evidenceDigest([account, dimension, members, lines.sort()]);
}

const digest = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const cents = (value: unknown) => Number.isSafeInteger(value), keys = (value: unknown) => Array.isArray(value) && value.every(key => typeof key === "string"), method = (value: unknown) => value === "fifo" || value === "weighted_average";
const feeMethod = (value: unknown) => value === "efs_micro_abridged_cost" || value === "efs_fair_value";
const rate = (row: { rate: unknown; rate_date: unknown }) => typeof row.rate === "string" && /^\d+(\.\d+)?$/.test(row.rate) && Number(row.rate) > 0 && Number.isFinite(Number(row.rate)) && isStrictDate(row.rate_date as string);
export function isAccountFact(row: AccountFact): boolean {
  if (!row || typeof row.lightyear_account !== "string" || !/^[A-Z0-9]{3,32}$/.test(row.lightyear_account) || !cents(row.broker_account) || (row.broker_dimension_id !== null && !cents(row.broker_dimension_id))) return false;
  if ("ledger_sha256" in row && row.ledger_sha256 !== undefined && !digest(row.ledger_sha256)) return false;
  if (row.kind === "start" && row.historical_review !== undefined) {
    const review = row.historical_review;
    if (!review || !digest(review.review_id) || !digest(review.ledger_sha256) || !digest(review.positions_sha256) ||
      (review.split_decisions_sha256 !== undefined && !digest(review.split_decisions_sha256)) ||
      !digest(review.account_digest) || !feeMethod(review.reporting_method) ||
      !Array.isArray(review.links) || review.links.length > MAX_BLOCKING_JOURNALS || !review.links.every(link =>
        link && cents(link.journal_id) && link.journal_id > 0 && typeof link.reference === "string" && link.reference.length > 0 && link.reference.length <= 128) ||
      review.as_of !== row.as_of ||
      !cents(review.investment_account) || review.investment_account <= 0 ||
      (review.investment_dimension_id !== null && (!cents(review.investment_dimension_id) || review.investment_dimension_id <= 0))) return false;
    const closed = review.closed_period;
    if (closed !== undefined && (!closed || !digest(closed.activity_sha256) || !digest(closed.allocation_sha256) ||
      !digest(closed.opening_lots_sha256) || !cents(closed.unrelated_cents) || closed.unrelated_cents < 0 ||
      !Array.isArray(closed.unrelated_journal_ids) || closed.unrelated_journal_ids.some(id => !cents(id) || id <= 0) ||
      new Set(closed.unrelated_journal_ids).size !== closed.unrelated_journal_ids.length ||
      (!closed.unrelated_journal_ids.length && closed.unrelated_cents !== 0) ||
      row.usd_cents !== 0 || row.eur_cents !== 0 || (row.residual_cents ?? 0) !== 0 ||
      row.broker_account <= 0 || row.broker_account === review.investment_account ||
      (row.broker_dimension_id !== null && row.broker_dimension_id <= 0))) return false;
  }
  switch (row.kind) {
    case "brokerless": return cents(row.id) && typeof row.number === "string" && isStrictDate(row.day);
    case "start": return (row.balanced === undefined || row.balanced === true) && isStrictDate(row.as_of) && cents(row.usd_cents) && row.usd_cents >= 0 && cents(row.eur_cents) &&
      (row.eur_position === undefined || (cents(row.eur_position?.cash_cents) && row.eur_position.cash_cents >= 0 && cents(row.eur_position.fund_units_cents) && row.eur_position.fund_units_cents >= 0)) &&
      (row.usd_cash_cents === undefined || (cents(row.usd_cash_cents) && row.usd_cash_cents >= 0 && row.usd_cash_cents <= row.usd_cents)) &&
      (row.residual_cents === undefined || (cents(row.residual_cents) && cents(row.eur_cents - row.residual_cents))) &&
      ["ecb", "carried", "owner"].includes(row.basis) && rate(row) && cents(row.last_journal_id) && isStrictDate(row.seen_from) && (row.first_movement === undefined || isStrictDate(row.first_movement)) && keys(row.before) &&
      (row.supporting === undefined || (Array.isArray(row.supporting) && row.supporting.every(Number.isSafeInteger))) &&
      (row.versions === undefined || (keys(row.versions) && row.versions.length === row.before.length));
    case "lots": return (row.reviewed_lots_sha256 === undefined && row.reviewed_activity_sha256 === undefined ||
        digest(row.reviewed_lots_sha256) && digest(row.reviewed_activity_sha256)) &&
      (row.supporting === undefined || (Array.isArray(row.supporting) && row.supporting.every(a => Array.isArray(a) && cents(a[0]) && typeof a[1] === "string"))) &&
      isStrictDate(row.as_of) && method(row.method) && typeof row.reconciliation_id === "string" && Array.isArray(row.lots) &&
      row.lots.every(lot => lot && typeof lot.isin === "string" && typeof lot.reference === "string" && isStrictDate(lot.acquired_on) && lot.acquired_on <= row.as_of &&
        typeof lot.quantity === "string" && /^\d{1,15}(\.\d{1,9})?$/.test(lot.quantity) && Number(lot.quantity) > 0 && cents(lot.carrying_cents) && lot.carrying_cents >= 0);
    case "reading": return isStrictDate(row.covered_through) && (row.movement_count === undefined || (cents(row.movement_count) && row.movement_count >= 0));
    case "valuation": return isStrictDate(row.day) && typeof row.has_journal === "boolean" && (row.has_journal || (cents(row.usd_cents) && cents(row.eur_cents)));
    case "rate": return isStrictDate(row.day) && rate(row);
    case "sale_cost": return typeof row.key === "string" && isStrictDate(row.day) && method(row.method) && cents(row.cost_cents) && row.cost_cents >= 0;
    case "fee_method": return Array.isArray(row.periods) && row.periods.length > 0 && row.periods.every((period, i) => {
      const before = row.periods[i - 1];
      return period && feeMethod(period.method) && isStrictDate(period.from) && (!before || (before.from < period.from && period.changed_from === before.method)) &&
        (period.changed_from === undefined ? period.reason === undefined : feeMethod(period.changed_from) && period.changed_from !== period.method && typeof period.reason === "string");
    });
    case "unfinished": return typeof row.number === "string" && isStrictDate(row.date) && typeof row.at === "string";
    case "answer": return cents(row.journal_id) && isStrictDate(row.date) && /^[a-f0-9]{64}$/.test(row.digest) && keys(row.books) && keys(row.shown) && (row.versions === undefined || keys(row.versions)) &&
      (row.former === undefined || keys(row.former)) && (row.missing === undefined || keys(row.missing)) &&
      (row.claims === undefined || Array.isArray(row.claims) && row.claims.every(a => Array.isArray(a) && typeof a[0] === "string" && cents(a[1])));
    default: return false;
  }
}
const nameOf = (row: AccountFact) => row.kind === "brokerless" ? String(row.id) : row.kind === "valuation" || row.kind === "rate" ? row.day : row.kind === "sale_cost" ? row.key : row.kind === "unfinished" ? row.number : row.kind === "answer" ? String(row.journal_id) : "";
export const factKey = (row: AccountFact) => [row.lightyear_account, row.broker_account, row.broker_dimension_id, row.kind, nameOf(row)].join("|");
export function validateAccountFacts(rows: readonly AccountFact[]): AccountFact[] {
  if (!rows.every(isAccountFact) || new Set(rows.map(factKey)).size !== rows.length) throw new Error("Invalid Lightyear account facts.");
  return [...rows];
}
export const accountFacts = createConnectionScopedBundleStore<AccountFact>({
  besideRulesFile: true,
  fileName: "lightyear-account.json", label: "Lightyear start, answers and valuations",
  keyOf: factKey, maxEntries: Number.MAX_SAFE_INTEGER,
  normalizeOwn: validateAccountFacts,
});

export const isOfAccount = (row: AccountScope, scope: AccountScope) => row.lightyear_account === scope.lightyear_account && row.broker_account === scope.broker_account && row.broker_dimension_id === scope.broker_dimension_id;
type OfKind<K extends AccountFact["kind"]> = Extract<AccountFact, { kind: K }>;
/** The facts of one kind, freshly read. All accounts without `scope`. */
export function factsOf<K extends AccountFact["kind"]>(kind: K, scope?: AccountScope): Array<OfKind<K>> {
  accountFacts.reset();
  return (accountFacts.read() ?? []).filter((row): row is OfKind<K> => row.kind === kind && (scope === undefined || isOfAccount(row, scope)));
}

const writeDigest = (title: Journal["title"], postings: Journal["postings"]) => evidenceDigest([title, canonicalPoolPostings(postings)]);
/** Before the journal is sent. Throws when it cannot be saved, and then nothing may be sent. */
export const beginWrite = (scope: AccountScope, number: string, date: string, approved?: Pick<Journal, "title" | "postings">) =>
  accountFacts.upsert([{ ...scope, kind: "unfinished", number, date, at: new Date().toISOString(),
    ...(approved && { ledger_sha256: writeDigest(approved.title, approved.postings) }) }]);
/** The journal is there, or e-arveldaja has refused it. */
export const endWrite = (scope: AccountScope, number: string) => accountFacts.remove([factKey({ ...scope, kind: "unfinished", number, date: "", at: "" })]);
/**
 * Writes with an unknown outcome, compared with the journals as they are now. One that is found is finished. An empty answer of
 * e-arveldaja proves nothing: then the owner has to look, and `gone` names the numbers that the owner did not find. The finished
 * ones are removed with `removeFacts` when a plan is executed, so a preview changes nothing.
 */
export function openWrites(journals: readonly Journal[], isCovered: IsCovered, gone: readonly string[] = []): { open: UnfinishedFact[]; done: UnfinishedFact[] } {
  const all = factsOf("unfinished"), done = all.filter(write => {
    const live = journals.filter(j => !j.is_deleted && String(j.document_number ?? "").trim() === write.number);
    if (!live.length) return gone.includes(write.number);
    const journal = live[0]!;
    if (live.length !== 1 || !isUnchanged(journal, isCovered) || !exactJournalAmounts(journal)) return false;
    // Older reservations only carry the permanent asset digest. Until a new
    // write is verified, include every result, tax and fee posting too.
    return !write.ledger_sha256 || (journal.document_number === write.number && journal.effective_date.slice(0, 10) === write.date &&
      Number.isSafeInteger(journal.id) && journal.id! > 0 && writeDigest(journal.title, journal.postings) === write.ledger_sha256);
  });
  return { open: all.filter(write => !done.includes(write)), done };
}
// A zero-net month can disappear after renumbering. A copy can match income down to the cent.
export function brokerlessFact({ lightyear_account, broker_account, broker_dimension_id }: AccountScope, journal?: Journal): BrokerlessFact | undefined {
  if (journal?.id && journal.document_number && journal.postings?.length && (/^LY:IN-/.test(journal.document_number) || !journal.postings.some(p => isPosting(p, broker_account, broker_dimension_id))))
    return { lightyear_account, broker_account, broker_dimension_id, kind: "brokerless", id: journal.id, number: String(journal.document_number).trim(), day: journal.effective_date.slice(0, 10) };
}
export function rememberBrokerless(scope: AccountScope, journal?: Journal) {
  const fact = brokerlessFact(scope, journal);
  if (fact) accountFacts.upsert([fact]);
}
export function removeFacts(facts: readonly AccountFact[], journals: readonly Journal[] = []) {
  for (const fact of facts) if (fact.kind === "unfinished")
    rememberBrokerless(fact, journals.find(j => !j.is_deleted && String(j.document_number).trim() === fact.number));
  if (facts.length) accountFacts.remove(facts.map(factKey));
}
export const openWritesText = (open: readonly UnfinishedFact[]) => `Nothing is booked, because e-arveldaja gave no clear answer to ${open.length} earlier entr${open.length === 1 ? "y" : "ies"} of these tools: ` +
  `${open.map(write => `${write.lightyear_account} ${wrapUntrustedOcr(write.number)} dated ${write.date}, sent ${write.at.slice(0, 16).replace("T", " ")} UTC`).join("; ")}. ` +
  "Repeat the preview in a few minutes. If a journal is present, compare its title, date and all postings with the approved entry and resolve differences or duplicates. Only if the owner has checked that it is absent, pass its number in not_booked.";
