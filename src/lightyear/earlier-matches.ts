import type { Journal } from "../types/api.js";
import type { AccountScope } from "./account-facts.js";
import { canonicalPoolPostings, isEurJournal, isPosting, journalBrokerNetCents, samePostings } from "./journal-evidence.js";
import { isActivityReference, legacyIncome, legacyNumber } from "./numbers.js";
import { earlierPool, earlierTrades, type EarlierPoolRecord } from "./earlier-records.js";
import { agreesToCent, moneyToSafeCents } from "./fx.js";
import { statementDayOf } from "./pool-order.js";
import { lightyearTimestampSeconds, type AccountStatementRow } from "./csv.js";
import type { Movement } from "./movements.js";

export const numberOf = (journal: Journal) => String(journal.document_number ?? "").trim();
export const onBroker = (journal: Journal, scope: AccountScope) => journal.postings?.some(p => isPosting(p, scope.broker_account, scope.broker_dimension_id));

/** A net receipt alone cannot establish the gross income or its deductions. */
function legacyIncomeMatches(m: Movement, journal: Journal, scope: AccountScope, paid: number, held?: EarlierPoolRecord) {
  const { tax, fee } = m.incomeParts ?? {}, net = m.usd ?? m.eur;
  if (!net || net < 0 || tax === undefined || fee === undefined || tax < 0 || fee < 0 || m.gross !== net + tax + fee) return false;
  try {
    const live = canonicalPoolPostings(journal.postings ?? [], journal);
    if (held?.postings !== undefined && (!Array.isArray(held.postings) || !samePostings(live, held.postings))) return false;
    const other = live.filter(p => !isPosting(p, scope.broker_account, scope.broker_dimension_id));
    const credits = other.filter(p => p.type === "C"), debits = other.filter(p => p.type === "D").map(p => p.amount_cents).sort((a, b) => a - b);
    if (live.length !== other.length + 1 || credits.length !== 1 || credits[0]!.amount_cents !== paid + debits.reduce((a, b) => a + b, 0)) return false;
    const deductions = [tax, fee].filter(value => value > 0).sort((a, b) => a - b);
    if (debits.length !== deductions.length) return false;
    if (!m.usd) return deductions.every((value, i) => value === debits[i]);
    // Historical FX can differ from today's lookup. Each rounded amount must admit the same EUR per USD rate.
    let low = (paid - 0.5) / net, high = (paid + 0.5) / net;
    for (const [i, value] of deductions.entries()) {
      low = Math.max(low, (debits[i]! - 0.5) / value);
      high = Math.min(high, (debits[i]! + 0.5) / value);
    }
    return low < high;
  } catch { return false; }
}

interface EarlierInput {
  scope: AccountScope;
  known: readonly Movement[];
  journals: readonly Journal[];
  unread: readonly Journal[];
  earlier?: readonly AccountStatementRow[];
  investments?: ReadonlySet<number>;
  expenses?: ReadonlySet<number>;
  income?: ReadonlySet<number>;
}

// Earlier single-order titles printed quantity.toFixed(6), while the statement
// retains nine decimals. Never round a stored lot or a monthly summary member.
function roundedTradeMatches(m: Movement, journal: Journal, input: EarlierInput, paid: number) {
  const { trade } = m, { scope, investments } = input;
  if (!trade || m.kind !== "trade" || m.eur !== paid || m.usd !== undefined || trade.ccy !== "EUR" ||
      trade.cash_equivalent || trade.fx_review_reason || !isEurJournal(journal) || !investments) return false;
  const buy = trade.type === "Buy";
  if (buy ? paid >= 0 : paid <= 0) return false;
  for (const p of journal.postings ?? []) {
    if (p.is_deleted === true) continue;
    const cents = moneyToSafeCents(p.amount);
    if ((p.type !== "D" && p.type !== "C") || cents === null || cents <= 0 || cents / 100 !== p.amount) return false;
  }
  const live = canonicalPoolPostings(journal.postings ?? [], journal);
  const cash = live.filter(p => p.accounts_id === scope.broker_account);
  const investment = live.filter(p => investments.has(p.accounts_id) && p.accounts_id !== scope.broker_account);
  if (cash.length !== 1 || !isPosting(cash[0]!, scope.broker_account, scope.broker_dimension_id) ||
      investment.length !== 1 || investment[0]!.type !== (buy ? "D" : "C") ||
      live.reduce((sum, p) => sum + (p.type === "D" ? p.amount_cents : -p.amount_cents), 0) !== 0) return false;
  const cost = investment[0]!.amount_cents, fee = Math.round(trade.fee_eur * 100);
  const title = `Lightyear ${trade.type}: ${trade.quantity.toFixed(6)} ${trade.ticker}`;
  const other = live.filter(p => p !== cash[0] && p !== investment[0]);
  if (other.some(p => !(p.type === "D" ? input.expenses : input.income)?.has(p.accounts_id))) return false;
  // Compare the entire title and the balancing entries printed by trade-projection.
  const expected: number[] = [];
  if (buy) {
    if (journal.title === title + " [efs_micro_abridged_cost]") {
      if (cost !== -paid) return false;
    } else if (journal.title === title + " [efs_fair_value]") {
      if (cost !== -paid - fee) return false;
    } else if (journal.title !== title) return false;
    if (cost !== -paid) {
      if (!fee || cost !== -paid - fee) return false;
      expected.push(fee);
    }
  } else {
    const gain = paid + fee - cost;
    if (journal.title !== `${title} kasum/kahjum ${gain >= 0 ? "+" : ""}${gain / 100} EUR`) return false;
    if (gain) expected.push(-gain);
    if (fee) expected.push(fee);
  }
  const actual = other.map(p => p.type === "D" ? p.amount_cents : -p.amount_cents).sort((a, b) => a - b);
  expected.sort((a, b) => a - b);
  return actual.length === expected.length && actual.every((value, i) => value === expected[i]);
}

/** The broker amount alone does not show that the shares are in the books: an entry can hold part of it elsewhere. */
function holdsShares(m: Movement, journal: Journal, { scope, investments, expenses }: EarlierInput, paid: number) {
  const trade = m.trade!, other: number[] = [];
  let cost = 0;
  for (const p of canonicalPoolPostings(journal.postings ?? [], journal)) {
    if (p.accounts_id === scope.broker_account) continue;
    if (investments?.has(p.accounts_id)) cost += p.type === "D" ? p.amount_cents : -p.amount_cents;
    else other.push(p.accounts_id);
  }
  // What a sale leaves as its result depends on the cost of the shares, which the order does not show.
  if (trade.type === "Sell") return cost < 0;
  // The EUR fee of a USD order is not in the statement. Most of the payment still has to be the shares.
  if (m.usd !== undefined) return cost * 2 > -paid;
  return other.every(id => expenses?.has(id)) && (cost === -paid || cost === -paid - Math.round(trade.fee_eur * 100));
}

/** Legacy journals can identify movements only for the first opening. */
export function earlierMatches(input: EarlierInput, byId: ReadonlyMap<number, Journal>) {
  const { scope } = input;
  const push = <K, V>(map: Map<K, V[]>, key: K, value: V) => { map.set(key, [...map.get(key) ?? [], value]); };
  if (!input.earlier) return new Map<string, number[]>();
  const keys = new Map(input.earlier.map(row => [row.broker_reference ?? row.reference, row.reference]));
  // MCP generates local names because activity has no broker reference.
  // Only then may a dated amount bridge two different names.
  const localKeys = new Set(input.earlier.filter(row => isActivityReference(row.broker_reference ?? row.reference)).map(row => row.reference));
  const compatible = (ref: string, key: string) => keys.has(ref) ? keys.get(ref) === key : isActivityReference(ref) || localKeys.has(key);
  // A reference narrows the search but cannot prove an amount. Use the same
  // dated cash checks for CSV and MCP, one order per summary row.
  const byDay = new Map<string, Movement[]>(), matches = new Map<string, number[]>();
  for (const row of input.known) push(byDay, row.date, row);
  const pool = new Map(earlierPool(scope).filter(row => row.state === "committed" && row.ref && (row.journal_id == null || byId.get(row.journal_id)?.registered)).map(row => [row.ref!, row]));
  const journalRefs = new Map<string, number[]>();
  for (const journal of [...input.journals, ...input.unread]) push(journalRefs, numberOf(journal).replace(/^LY:/, ""), journal.id!);
  const uniqueJournal = (ref: string, id: number) => journalRefs.get(ref)?.length === 1 && journalRefs.get(ref)![0] === id;
  const conversionNet = new Map<string, { id: number; date: string; paid: number }>();
  const converted = new Map<string, string>();
  const times = new Map(input.earlier.map(row => [row.reference, lightyearTimestampSeconds(row.date)]));
  const match = (date: string, paid: number, id: number, ref: string, type: string, quantity?: number, ticker?: string, ts = pool.get(ref)?.ts, accepts?: (m: Movement) => boolean) => {
    const day = byDay.get(date) ?? [];
    // Older versions could fund one order partly from USD and partly from a conversion.
    const held = pool.get(ref), exchanged = paid - (held?.eur_cents ?? 0);
    if (held?.journal_id != null && held.journal_id !== id) return;
    const conversion = converted.get(ref);
    const conversions = day.filter(c => c.kind === "conversion" && c.eur === exchanged && (!conversion || compatible(conversion, c.reference)));
    // Several exchanges of one day can cost the same EUR. Only one with the USD of the movement can have paid for it.
    const paidBy = new Map<Movement, Movement[]>();
    let candidates = day.filter(m => {
      if (!compatible(ref, m.reference)) return false;
      if (type === "income") {
        if (m.kind !== "income" || paid <= 0 || !legacyIncomeMatches(m, byId.get(id)!, scope, paid, held)) return false;
      } else if (m.trade?.type !== type || m.trade.quantity !== quantity || m.trade.ticker !== ticker || accepts && !accepts(m)) return false;
      if (type === "income" && held?.kind === "distribution_in")
        return held.journal_id === id && statementDayOf(held.ts) === date && held.usd_cents === m.usd && held.eur_cents === paid;
      if (!m.usd || (type === "income" && !converted.has(ref))) return m.eur === paid;
      if (exchanged === 0) return m.usd === held?.usd_cents;
      const paying = conversions.filter(({ usd }) => usd && agreesToCent(m.usd! / 100, ((held?.usd_cents ?? 0) - usd) / 100));
      if (paying.length) paidBy.set(m, paying);
      return paying.length > 0;
    });
    // Movements of one day can have the same amounts. The recorded second then tells them apart, and never replaces an amount.
    if (candidates.length > 1 && ts !== undefined) candidates = candidates.filter(m => times.get(m.reference) === ts);
    if (candidates.length !== 1) return;
    const paying = paidBy.get(candidates[0]!) ?? conversions;
    if (paidBy.has(candidates[0]!) && paying.length !== 1) return;
    const exchange = paying.length === 1 ? paying[0] : undefined;
    push(matches, candidates[0]!.reference, id);
    if (exchange && converted.has(ref)) push(matches, exchange.reference, id);
  };
  const summaries = new Set<number>();
  const saved = earlierTrades();
  for (const trade of saved) {
    const id = trade.journal_id;
    if (!id || (trade.lightyear_account && trade.lightyear_account !== scope.lightyear_account)) continue;
    const journal = byId.get(id);
    if (!journal?.registered || journal.effective_date.slice(0, 10) !== trade.date) continue;
    if (trade.conversion_reference) converted.set(trade.reference, trade.conversion_reference);
    const rows = trade.mixed_summary?.rows ?? trade.monthly_summary?.rows;
    if (!rows) continue;
    summaries.add(id);
    if (!uniqueJournal(trade.reference, id) || new Set(rows.map(row => row.reference)).size !== rows.length) continue;
    const members = rows.map(row => {
      const paid = "cash_eur" in row ? -Math.round(row.cash_eur * 100)
        : Array.isArray(row.postings) && row.postings.every(Array.isArray)
          ? row.postings.reduce((sum, [account, dimension, side, cents]) => account === scope.broker_account && dimension === scope.broker_dimension_id
            ? sum + (side === "D" ? cents : -cents) : sum, 0) : NaN;
      return { row, paid };
    });
    try {
      if (members.reduce((sum, member) => sum + member.paid, 0) !== journalBrokerNetCents(journal, scope)) continue;
    } catch { continue; }
    for (const { row, paid } of members) {
      const ts = lightyearTimestampSeconds("cash_eur" in row ? row.datetime ?? "" : `${row.date.split("-").reverse().join("/")} ${row.time}`) ?? undefined;
      if ("cash_eur" in row) match(row.date, paid, id, row.reference, "Buy", row.quantity, row.ticker, ts);
      else {
        if (row.conversion_reference) converted.set(row.reference, row.conversion_reference);
        if (row.tradeType === "Conversion") conversionNet.set(row.reference, { id, date: row.date, paid });
        else match(row.date, paid, id, row.reference, row.tradeType, row.quantity, row.ticker, ts);
      }
    }
  }
  for (const [ref, row] of pool) {
    if (row.kind === "conversion_out" || row.kind === "conversion_in") {
      // The saved broker amount describes the original write. A monthly
      // journal must also have a verified member for this particular event.
      const id = row.journal_id, date = statementDayOf(row.ts);
      if (id == null) continue;
      const journal = byId.get(id), member = conversionNet.get(ref);
      if (!journal?.registered || !onBroker(journal, scope) || journal.effective_date.slice(0, 10) !== row.effective_date) continue;
      if (summaries.has(id) || member) {
        if (member?.id !== id || member.date !== date) continue;
      } else if (row.effective_date !== date || !uniqueJournal(ref, id)) continue;
      let live: number;
      try { live = journalBrokerNetCents(journal, scope); } catch { continue; }
      if (live !== row.journal_broker_net_cents) continue;
      const net = member?.paid ?? live;
      const conversions = byDay.get(date)?.filter(m => compatible(ref, m.reference) && m.kind === "conversion" && m.usd === row.usd_cents && m.eur === net - row.eur_cents);
      if (conversions?.length === 1) push(matches, conversions[0]!.reference, id);
    }
  }
  for (const j of input.journals) {
    if (!j.registered || j.is_deleted || summaries.has(j.id!) || !legacyNumber(numberOf(j)) || !onBroker(j, scope)) continue;
    const income = legacyIncome(numberOf(j));
    const title = /^Lightyear (Buy|Sell): (\S+) (\S+)/.exec(j.title ?? "");
    if (!income && (!title || !/^(?:LY:)?OR-/.test(numberOf(j)))) continue;
    const ref = numberOf(j).replace(/^LY:/, "");
    if (!income && !uniqueJournal(ref, j.id!)) continue;
    let paid: number;
    try { paid = journalBrokerNetCents(j, scope); } catch { continue; }
    const date = j.effective_date.slice(0, 10);
    if (!income && title && /^OR-[A-Z0-9]{10}$/.test(ref) && /^\d+\.\d{6}$/.test(title[2]!) && Number(title[2]) > 0) {
      const candidates = (byDay.get(date) ?? []).filter(m => m.trade?.type === title[1] && m.trade.ticker === title[3] &&
        m.trade.quantity.toFixed(6) === title[2] && m.eur === paid && compatible(ref, m.reference));
      // Include exact quantities in the same ambiguity check. If the second
      // order rounds to the printed value neither may be silently preferred.
      if (candidates.length > 1) continue;
      const candidate = candidates[0];
      if (candidate?.trade && candidate.trade.quantity !== Number(title[2])) {
        if (saved.some(t => (t.journal_id === j.id || t.reference === ref) &&
          (t.reference !== ref || t.journal_id !== j.id || t.date !== date || t.kind !== title[1] ||
           t.lightyear_account && t.lightyear_account !== scope.lightyear_account || t.conversion_reference))) continue;
        if (pool.has(ref) || input.earlier.filter(r => (r.broker_reference ?? r.reference) === ref).length > 1) continue;
        try {
          if (roundedTradeMatches(candidate, j, input, paid)) push(matches, candidate.reference, j.id!);
        } catch { /* An unverifiable EUR posting cannot establish the match. */ }
        continue;
      }
    }
    try {
      match(date, paid, j.id!, ref, income ? "income" : title![1]!, Number(title?.[2]), title?.[3], undefined, m => holdsShares(m, j, input, paid));
    } catch { /* An unverifiable EUR posting cannot establish the match. */ }
  }
  return new Map([...matches].filter(([, ids]) => ids.length === 1));
}
