import type { Journal } from "../types/api.js";
import type { AccountScope } from "./account-facts.js";
import { isCashEquivalentTicker, parseLightyearDate, type AccountStatementRow } from "./csv.js";
import { moneyToSafeCents } from "./fx.js";
import { isEurJournal, isPosting } from "./journal-evidence.js";
import { getStatementRowCashDelta } from "./statement-cash.js";

// Keep decimal shares exact even when the title has fewer trailing zeros.
const quantity = (text: string) => text.replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
const title = /^aktsiad\s+([A-Z0-9._-]+)\s+([+-]\d+(?:\.\d+)?)\s+@\d+(?:\.\d+)?$/i;

/** Display only. The title's price can be rounded. Never assign coverage from a hint. */
export function openingTradeHints(rows: readonly AccountStatementRow[], journals: readonly Journal[],
  scope: AccountScope, investments: ReadonlySet<number>): Map<string, number> {
  const trades = new Map<string, string | null>(), entries = new Map<string, number | null>();
  const refs = new Set<string>(), repeated = new Set<string>();
  const ids = new Set<number>(), duplicates = new Set<number>();
  for (const row of rows) {
    if (row.type !== "Buy" && row.type !== "Sell") continue;
    if (refs.has(row.reference)) repeated.add(row.reference);
    refs.add(row.reference);
    if (!row.reference || row.ccy !== "EUR" || isCashEquivalentTicker(row.ticker) || !(row.quantity > 0)) continue;
    const shares = row.quantity_text ?? String(row.quantity);
    const cash = getStatementRowCashDelta(row)?.amount;
    if (!cash || moneyToSafeCents(cash) === null || Number(shares) !== row.quantity) continue;
    const signed = (row.type === "Buy" ? "+" : "-") + quantity(shares);
    const key = JSON.stringify([parseLightyearDate(row.date), row.ticker, signed, cash]);
    trades.set(key, trades.has(key) ? null : row.reference);
  }
  for (const j of journals) {
    if (!j.id || !Number.isSafeInteger(j.id) || j.id < 0 || !j.registered || j.is_deleted) continue;
    if (ids.has(j.id)) duplicates.add(j.id);
    ids.add(j.id);
    const match = title.exec(j.title?.trim() ?? "");
    if (!match || j.operation_type !== "ENTRY" || String(j.document_number ?? "").trim() || !isEurJournal(j)) continue;
    const postings = j.postings?.filter(p => !p.is_deleted) ?? [];
    const broker = postings.filter(p => p.accounts_id === scope.broker_account);
    const investment = postings.filter(p => p.accounts_id !== scope.broker_account && investments.has(p.accounts_id));
    const buy = match[2]!.startsWith("+");
    if (broker.length !== 1 || !isPosting(broker[0]!, scope.broker_account, scope.broker_dimension_id) ||
      broker[0]!.type !== (buy ? "C" : "D") || investment.length !== 1 || investment[0]!.type !== (buy ? "D" : "C")) continue;
    let balance = 0;
    for (const p of postings) {
      const cents = moneyToSafeCents(p.amount);
      if (!cents || cents < 0 || cents / 100 !== p.amount || (p.type !== "D" && p.type !== "C")) { balance = NaN; break; }
      balance += p.type === "D" ? cents : -cents;
    }
    if (balance !== 0) continue;
    const key = JSON.stringify([j.effective_date.slice(0, 10), match[1]!.toUpperCase(), quantity(match[2]!), (buy ? -1 : 1) * broker[0]!.amount]);
    entries.set(key, entries.has(key) ? null : j.id);
  }
  const hints = new Map<string, number>();
  for (const [key, ref] of trades) {
    const id = entries.get(key);
    if (ref && id && !repeated.has(ref) && !duplicates.has(id)) hints.set(ref, id);
  }
  return hints;
}
