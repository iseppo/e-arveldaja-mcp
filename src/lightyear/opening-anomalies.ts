import { isStrictDate } from "../strict-date.js";
import type { Journal } from "../types/api.js";
import { MAX_BLOCKING_JOURNALS, type AccountScope } from "./account-facts.js";
import { isCashEquivalentTicker, parseLightyearDate, type AccountStatementRow } from "./csv.js";
import { moneyToSafeCents } from "./fx.js";
import { canonicalPoolPostings, isEurJournal, isPosting, journalBrokerNetCents, samePostings } from "./journal-evidence.js";
import { baseNumber } from "./numbers.js";
import { getStatementRowCashDelta } from "./statement-cash.js";

type Kind = "reversed_trade" | "reused_reference" | "date_mismatch" | "unexplained_adjustment";
interface Finding {
  kind: Kind; blocking: boolean; journal_id: number; journal_date: string; broker_eur: number;
  related_journal_id?: number; movement_date?: string;
}
export interface OpeningAnomalies {
  blocking_count: number; review_count: number; counts: Record<Kind, number>; samples: Finding[];
  /** Distinct journals to inspect, including both sides of shared references. */
  blocking_journal_ids?: number[];
  blocking_journal_ids_omitted?: number;
  reused_references?: Array<{ document_number: string; journal_ids: number[] }>;
}

// Only individual broker documents. A shared statement/month number is normal.
function reference(text: string) {
  const ref = baseNumber(text).replace(/^LY:/i, "").toUpperCase();
  return /^(OR|IN|DD|RW)-[A-Z0-9]+$/.test(ref) ? ref : undefined;
}
export function tradeTitle(title: string) {
  const old = /^aktsiad\s+([A-Z0-9._-]+?)\s*([+-])\s*(\d+(?:[.,]\d+)?)(?:\s*@\s*\d+(?:[.,]\d+)?)?$/i.exec(title);
  if (old) return { ticker: old[1]!.toUpperCase(), buy: old[2] === "+", quantity: Number(old[3]!.replace(",", ".")), units: old[3]!.replace(",", ".") };
  const generated = title.replace(/ \[efs_(?:fair_value|micro_abridged_cost)\]$/, "");
  const tool = /^Lightyear (?:Buy|Sell): (\d+(?:\.\d+)?) ([A-Z0-9._-]+)(?: kasum\/kahjum [+-]?\d+(?:\.\d+)? EUR)?(?: \((?:FIFO|kaalutud keskmine)\))?$/i.exec(generated);
  if (tool) return { ticker: tool[2]!.toUpperCase(), buy: /^Lightyear Buy:/i.test(title), quantity: Number(tool[1]), units: tool[1]! };
  const plain = /^aktsiad\s+([A-Z0-9._-]+)\s+(müük|ost)$/i.exec(title);
  return plain && { ticker: plain[1]!.toUpperCase(), buy: plain[2]!.toLowerCase() === "ost", quantity: undefined, units: undefined };
}
const tradeKey = (day: string, ticker: string, quantity: number | undefined, cash: number) => JSON.stringify([day, ticker, quantity, cash]);
interface Entry { journal: Journal; id: number; day: string; title: string; ref?: string; cents: number }

// An explicit reversal must actually cancel every posting. Equal cash alone
// could just be a buy and a sale.
function reverses(a: Entry, b: Entry) {
  if (a.cents !== -b.cents || !(a.journal.parent_id === b.id || /^(storno|tühist|revers)/i.test(a.title))) return false;
  const inverse = canonicalPoolPostings(a.journal.postings!, a.journal)
    .map(p => ({ ...p, type: p.type === "D" ? "C" as const : "D" as const }));
  return samePostings(inverse, canonicalPoolPostings(b.journal.postings!, b.journal));
}

// A receipt and a separate accrual can share a journal. The receipt number
// then identifies only part of the journal, not the date of the accrual.
function includesSeparateEntry(entry: Entry, row: AccountStatementRow, scope: AccountScope) {
  if (!["Interest", "Dividend", "Distribution", "Reward"].includes(row.type)) return false;
  const cash = getStatementRowCashDelta(row);
  if (cash?.currency !== "EUR" || moneyToSafeCents(cash.amount) !== entry.cents) return false;
  const postings = canonicalPoolPostings(entry.journal.postings!, entry.journal);
  const others = postings.filter(p => p.accounts_id !== scope.broker_account);
  const receipt = others.findIndex(p => p.type === "C" && p.amount_cents === entry.cents);
  if (receipt < 0 || others.length < 3) return false;
  others.splice(receipt, 1);
  return others.some(p => p.type === "D" && p.amount_cents > 0) &&
    others.reduce((sum, p) => sum + (p.type === "D" ? p.amount_cents : -p.amount_cents), 0) === 0;
}

/** Audit historical journals independently of movement coverage and page filters.
 * A matching closing balance does not prove that the correct trades were posted. */
export function openingAnomalies(rows: readonly AccountStatementRow[], journals: readonly Journal[],
  scope: AccountScope, investments: ReadonlySet<number>): OpeningAnomalies | undefined {
  const counts = { reversed_trade: 0, reused_reference: 0, date_mismatch: 0, unexplained_adjustment: 0 };
  const result: OpeningAnomalies = { blocking_count: 0, review_count: 0, counts, samples: [] };
  const blockingIds = new Set<number>();
  function report(kind: Kind, entry: Entry, blocking: boolean, extra: Pick<Finding, "related_journal_id" | "movement_date"> = {}) {
    result[blocking ? "blocking_count" : "review_count"]++;
    if (blocking) {
      blockingIds.add(entry.id);
      if (extra.related_journal_id !== undefined) blockingIds.add(extra.related_journal_id);
    }
    if (++counts[kind] <= 2) result.samples.push({ kind, blocking, journal_id: entry.id, journal_date: entry.day, broker_eur: entry.cents / 100, ...extra });
  }
  const trades = new Set<string>(), settlements = new Set<string>(), originals = new Map<string, AccountStatementRow | null>();
  const datedTrades = new Map<string, AccountStatementRow | null>();
  const income = new Map<string, Set<string>>(), internal = new Set<string>();
  for (const row of rows) {
    const ref = reference(row.broker_reference || row.reference);
    const trade = row.type === "Buy" || row.type === "Sell";
    if (trade && isCashEquivalentTicker(row.ticker)) {
      if (ref) internal.add(ref);
      continue;
    }
    if (ref) originals.set(ref, originals.has(ref) ? null : row);
    const day = parseLightyearDate(row.date);
    const cash = getStatementRowCashDelta(row);
    if (cash?.currency !== "EUR" || !isStrictDate(day)) continue;
    const cents = moneyToSafeCents(cash.amount);
    if (!cents) continue;
    if (trade && row.quantity > 0) {
      for (const quantity of [row.quantity, undefined]) {
        trades.add(tradeKey(day, row.ticker.toUpperCase(), quantity, cents));
        if (row.booked_on) settlements.add(tradeKey(row.booked_on, row.ticker.toUpperCase(), quantity, cents));
      }
      const key = row.ticker.toUpperCase() + ":" + cents;
      datedTrades.set(key, datedTrades.has(key) ? null : row);
    }
    if (row.type === "Interest" || row.type === "Dividend" || row.type === "Distribution") {
      const key = (row.type === "Dividend" ? "DD" : "IN") + cents;
      const dates = income.get(key) ?? new Set<string>();
      dates.add(day);
      if (row.booked_on) dates.add(row.booked_on);
      income.set(key, dates);
    }
  }
  const entries = new Map<number, Entry>();
  for (const journal of journals) {
    const { id } = journal, day = journal.effective_date.slice(0, 10);
    if (!id || id < 0 || !Number.isSafeInteger(id) || !journal.registered || journal.is_deleted ||
      journal.operation_type !== "ENTRY" || !isStrictDate(day) || !isEurJournal(journal)) continue;
    const broker = journal.postings?.filter(p => !p.is_deleted && p.accounts_id === scope.broker_account);
    if (broker?.length !== 1 || !isPosting(broker[0]!, scope.broker_account, scope.broker_dimension_id)) continue;
    const title = journal.title?.trim() ?? "", ref = reference(String(journal.document_number ?? ""));
    const order = ref?.startsWith("OR-") && originals.get(ref);
    const externalOrder = order && (order.type === "Buy" || order.type === "Sell");
    if ((ref && internal.has(ref)) || (!externalOrder && isCashEquivalentTicker(tradeTitle(title)?.ticker ?? ""))) continue;
    const cents = journalBrokerNetCents(journal, scope);
    if (cents) entries.set(id, { journal, id, day, title, cents, ...(ref && { ref }) });
  }
  for (const entry of entries.values()) {
    if (!entry.journal.parent_id && !/^(storno|tühist|revers)/i.test(entry.title)) continue;
    const original = [...entries.values()].find(other => (entry.journal.parent_id === other.id || (entry.ref && entry.ref === other.ref)) && reverses(entry, other));
    if (original) { entries.delete(original.id); entries.delete(entry.id); }
  }
  const first = new Map<string, Entry>();
  const repeated = new Map<string, number[]>();
  for (const entry of entries.values()) {
    const { journal, title, ref, day, cents } = entry;
    if (!journal.document_number?.trim() && /^(korrigeerimine|adjustment|correction)[.!]?$/i.test(title))
      report("unexplained_adjustment", entry, false);
    // A separate tax or fee can legitimately carry the receipt's reference.
    if (ref && (ref.startsWith("OR-") || cents > 0)) {
      const earlier = first.get(ref);
      if (earlier) {
        report("reused_reference", entry, true, { related_journal_id: earlier.id });
        const group = repeated.get(ref) ?? [earlier.id];
        group.push(entry.id);
        repeated.set(ref, group);
      }
      else first.set(ref, entry);
      const row = originals.get(ref);
      if (row) {
        const date = parseLightyearDate(row.date);
        if (isStrictDate(date) && day !== date && day !== row.booked_on)
          report("date_mismatch", entry, !includesSeparateEntry(entry, row, scope), { movement_date: date });
      } else if (row === undefined) {
        // MCP activity may lack the printed document number. A nearby equal
        // payment is a lead only, never evidence of a particular booking.
        const dates = income.get(ref.slice(0, 2) + cents);
        if (dates && !dates.has(day)) {
          const nearby = [...dates].filter(d => Math.abs(Date.parse(d) - Date.parse(day)) === 86400000);
          if (nearby.length === 1) report("date_mismatch", entry, false, { movement_date: nearby[0]! });
        }
      }
    }
    if (!journal.postings?.some(p => !p.is_deleted && p.accounts_id !== scope.broker_account &&
      investments.has(p.accounts_id) && p.type === (cents < 0 ? "D" : "C"))) continue;
    // An original order number survives missing titles and six-place share rounding.
    const original = ref?.startsWith("OR-") && originals.get(ref);
    if (original && (original.type === "Buy" || original.type === "Sell") && original.ccy === "EUR" &&
      (parseLightyearDate(original.date) === day || original.booked_on === day) &&
      moneyToSafeCents(getStatementRowCashDelta(original)?.amount ?? 0) === -cents) {
      report("reversed_trade", entry, true, { movement_date: parseLightyearDate(original.date) });
      continue;
    }
    const trade = tradeTitle(title);
    if (!trade) continue;
    const { ticker, quantity } = trade;
    const same = tradeKey(day, ticker, quantity, cents);
    const candidate = datedTrades.get(ticker + ":" + cents);
    if (trades.has(tradeKey(day, ticker, quantity, -cents)) && !trades.has(same) && !settlements.has(same))
      report("reversed_trade", entry, true, { movement_date: day });
    else if ((!ref || !originals.has(ref)) && candidate && (!quantity || quantity === candidate.quantity)) {
      const date = parseLightyearDate(candidate.date);
      if (day !== date && day !== candidate.booked_on) report("date_mismatch", entry, false, { movement_date: date });
    }
  }
  if (blockingIds.size) {
    result.blocking_journal_ids = [...blockingIds].sort((a, b) => a - b).slice(0, MAX_BLOCKING_JOURNALS);
    const omitted = blockingIds.size - result.blocking_journal_ids.length;
    if (omitted) result.blocking_journal_ids_omitted = omitted;
    else if (repeated.size) {
      result.reused_references = [...repeated].map(([document_number, ids]) => ({
        document_number, journal_ids: ids.sort((a, b) => a - b),
      })).sort((a, b) => a.journal_ids[0]! - b.journal_ids[0]!);
    }
  }
  return result.samples.length ? result : undefined;
}
