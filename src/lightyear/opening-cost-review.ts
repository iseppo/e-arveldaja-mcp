import type { Journal } from "../types/api.js";
import { isCashEquivalentTicker, parseLightyearDate, type AccountStatementRow } from "./csv.js";
import { moneyToSafeCents } from "./fx.js";
import { isEurJournal, isPosting } from "./journal-evidence.js";
import { baseNumber, claimOf } from "./numbers.js";
import { tradeTitle } from "./opening-anomalies.js";
import { getStatementRowCashDelta } from "./statement-cash.js";

interface Accounts {
  broker_account: number; broker_dimension_id: number | null;
  investment_account: number; investment_dimension_id: number | null;
  gainAccount: number; lossAccount: number; feeAccount: number;
}
interface Sample {
  journal_id: number; date: string; type: "Buy" | "Sell"; calculated_eur: number; booked_eur: number; tentative: boolean;
}

// One individual trade, with only its cash, investment and balancing result/fee.
// A combined entry can establish neither the purchase cost nor the disposal cost.
function individual(j: Journal, row: AccountStatementRow, cash: number, a: Accounts) {
  const title = j.title?.trim() ?? "", trade = tradeTitle(title), buy = row.type === "Buy";
  if (!trade || trade.buy !== buy || !isEurJournal(j) || j.operation_type !== "ENTRY") return;
  const number = baseNumber(j.document_number ?? ""), claim = claimOf(number);
  if (claim ? claim.kind !== "movement" || claim.key !== row.reference : /^LY:(?!OR-)/i.test(number)) return;
  if (trade.quantity === undefined && !row.ticker.startsWith(trade.ticker)) return;
  if (trade.quantity !== undefined && (trade.ticker !== row.ticker || !trade.quantity ||
    (trade.quantity !== row.quantity && !title.startsWith("Lightyear " + row.type + ": " + row.quantity.toFixed(6) + " ")))) return;
  const live = j.postings!.filter(p => !p.is_deleted);
  for (const p of live) {
    const cents = moneyToSafeCents(p.amount);
    if ((p.type !== "D" && p.type !== "C") || !cents || cents <= 0 || cents / 100 !== p.amount) return;
  }
  const investment = live.filter(p => p.accounts_id === a.investment_account);
  if (investment.length !== 1 || !isPosting(investment[0]!, a.investment_account, a.investment_dimension_id) ||
      investment[0]!.type !== (buy ? "D" : "C")) return;
  const cost = moneyToSafeCents(investment[0]!.amount)!, fee = moneyToSafeCents(row.fee);
  if (fee === null) return;
  const rest = live.filter(p => p.accounts_id !== a.broker_account && p !== investment[0]);
  const take = (id: number, cents: number) => {
    const index = rest.findIndex(p => p.accounts_id === id && p.type === (cents > 0 ? "D" : "C") && moneyToSafeCents(p.amount) === Math.abs(cents));
    return index >= 0 && rest.splice(index, 1).length === 1;
  };
  if (buy) {
    if (cost !== -cash && (cost !== -cash - fee || !take(a.feeAccount, fee))) return;
  } else {
    const gain = cash + fee - cost;
    if (fee && !take(a.feeAccount, fee)) return;
    if (gain && !take(gain > 0 ? a.gainAccount : a.lossAccount, -gain)) return;
  }
  if (!rest.length) return { cost, tentative: trade.quantity === undefined };
}

/** Check the original quantities, even when the simulation restated shares for a split.
 * No document is assigned by proximity. Both sides must be unique for that day's signed cash. */
export function openingCostReview(rows: readonly AccountStatementRow[], costs: readonly { reference: string; cents: number }[],
  evidence: { journals: readonly Journal[]; unread: readonly Journal[] }, accounts: Accounts) {
  const calculated = new Map(costs.map(c => [c.reference, c.cents]));
  const unread = new Set(evidence.unread.map(j => j.effective_date.slice(0, 10)));
  const entries = new Map<string, Journal | null>(), orders = new Map<string, { row: AccountStatementRow; date: string; cash: number; type: "Buy" | "Sell" } | null>();
  const result = { checked: 0, unchecked: 0, differences: 0, possible_differences: 0, samples: [] as Sample[] };
  for (const j of evidence.journals) {
    if (!j.registered || j.is_deleted || !j.id || !Number.isSafeInteger(j.id) || j.id < 0) continue;
    const broker = j.postings?.filter(p => !p.is_deleted && p.accounts_id === accounts.broker_account);
    if (broker?.length !== 1 || !isPosting(broker[0]!, accounts.broker_account, accounts.broker_dimension_id)) continue;
    const key = j.effective_date.slice(0, 10) + "/" + (broker[0]!.type === "D" ? 1 : -1) * Math.round(broker[0]!.amount * 100);
    entries.set(key, entries.has(key) ? null : j);
  }
  for (const row of rows) {
    if ((row.type !== "Buy" && row.type !== "Sell") || isCashEquivalentTicker(row.ticker)) continue;
    result.unchecked++;
    if (row.ccy !== "EUR") continue;
    const cash = moneyToSafeCents(getStatementRowCashDelta(row)?.amount ?? 0);
    if (!cash) continue;
    const date = parseLightyearDate(row.date), key = date + "/" + cash;
    orders.set(key, orders.has(key) ? null : { row, date, cash, type: row.type });
  }
  for (const [key, order] of orders) {
    const j = entries.get(key);
    if (!j || !order) continue;
    const { row, date, cash, type } = order, cents = calculated.get(row.reference);
    if (unread.has(date) || cents === undefined) continue;
    const match = individual(j, row, cash, accounts);
    if (!match) continue;
    if (!match.tentative) { result.checked++; result.unchecked--; }
    if (cents === match.cost) continue;
    if (++result[match.tentative ? "possible_differences" : "differences"] <= 5)
      result.samples.push({ journal_id: j.id!, date, type, calculated_eur: cents / 100, booked_eur: match.cost / 100, tentative: match.tentative });
  }
  return result;
}
