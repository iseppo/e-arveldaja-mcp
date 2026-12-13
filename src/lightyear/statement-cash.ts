import { lightyearTimestampSeconds, type AccountStatementRow } from "./csv.js";
import { roundMoney } from "../money.js";
import type { OpeningReplayRow } from "./usd-pool.js";

export function getStatementRowCashDelta(row: AccountStatementRow): { currency: string; amount: number } | null {
  if (!row.ccy) return null;

  // Net = Gross − Fee in both directions, so the cash that LEAVES the balance is
  // the gross (a buy; a conversion's source leg) and the cash that ARRIVES is the
  // net (a sell; a conversion's receiving leg).
  switch (row.type) {
    case "Buy":
      return { currency: row.ccy, amount: -Math.abs(row.gross_amount || row.net_amount) };
    case "Sell":
      return { currency: row.ccy, amount: Math.abs(row.net_amount || row.gross_amount) };
    case "Conversion":
      return { currency: row.ccy, amount: row.net_amount < 0 ? -Math.abs(row.gross_amount || row.net_amount) : row.net_amount };
    default:
      return { currency: row.ccy, amount: row.net_amount };
  }
}

interface CashAccumulator {
  values: Map<string, number>;
  overflowCurrencies: Set<string>;
}

function cashAccumulator(): CashAccumulator {
  return { values: new Map(), overflowCurrencies: new Set() };
}

function addCashDelta(target: CashAccumulator, currency: string, amount: number): void {
  if (!currency || target.overflowCurrencies.has(currency)) return;
  if (!Number.isFinite(amount)) {
    target.values.delete(currency);
    target.overflowCurrencies.add(currency);
    return;
  }
  if (Math.abs(amount) < 0.000001) return;
  const next = (target.values.get(currency) ?? 0) + amount;
  if (!Number.isFinite(next)) {
    target.values.delete(currency);
    target.overflowCurrencies.add(currency);
    return;
  }
  target.values.set(currency, roundMoney(next));
}

function cashMapToObject(map: Map<string, number>): Record<string, number> {
  // Sub-cent residuals are treated as balanced — is_balanced uses the same 0.01 threshold.
  return Object.fromEntries(
    [...map.entries()]
      .map(([currency, amount]): [string, number] => [currency, roundMoney(amount)])
      .filter(([, amount]) => Math.abs(amount) >= 0.01)
      .sort(([a], [b]) => a.localeCompare(b))
  );
}

export function reconcileHandledStatementCash(
  rows: AccountStatementRow[],
  handledRowIndexes: Set<number>,
  ignoredRowIndexes: Set<number> = new Set(),
) {
  const totalByCurrency = cashAccumulator();
  const handledByCurrency = cashAccumulator();
  const gapByCurrency = cashAccumulator();

  for (const row of rows) {
    if (ignoredRowIndexes.has(row.row_index)) continue;
    const delta = getStatementRowCashDelta(row);
    if (!delta) continue;
    addCashDelta(totalByCurrency, delta.currency, delta.amount);
    if (handledRowIndexes.has(row.row_index)) {
      addCashDelta(handledByCurrency, delta.currency, delta.amount);
    }
  }

  const currencies = new Set([
    ...totalByCurrency.values.keys(),
    ...handledByCurrency.values.keys(),
    ...totalByCurrency.overflowCurrencies,
    ...handledByCurrency.overflowCurrencies,
  ]);
  for (const currency of currencies) {
    if (totalByCurrency.overflowCurrencies.has(currency) || handledByCurrency.overflowCurrencies.has(currency)) {
      gapByCurrency.overflowCurrencies.add(currency);
      continue;
    }
    addCashDelta(
      gapByCurrency,
      currency,
      (totalByCurrency.values.get(currency) ?? 0) - (handledByCurrency.values.get(currency) ?? 0),
    );
  }

  const overflowByCurrency = Object.fromEntries(
    [...currencies]
      .sort((left, right) => left.localeCompare(right))
      .map(currency => {
        const states = [
          ...(totalByCurrency.overflowCurrencies.has(currency) ? ["total"] : []),
          ...(handledByCurrency.overflowCurrencies.has(currency) ? ["handled"] : []),
          ...(gapByCurrency.overflowCurrencies.has(currency) ? ["gap"] : []),
        ];
        return [currency, states] as const;
      })
      .filter(([, states]) => states.length > 0)
  );
  const hasOverflow = Object.keys(overflowByCurrency).length > 0;

  return {
    total_by_currency: cashMapToObject(totalByCurrency.values),
    handled_by_currency: cashMapToObject(handledByCurrency.values),
    gap_by_currency: cashMapToObject(gapByCurrency.values),
    ignored_rows: ignoredRowIndexes.size,
    ...(hasOverflow && { overflow_by_currency: overflowByCurrency }),
    is_balanced: !hasOverflow && [...gapByCurrency.values.values()].every((amount) => Math.abs(amount) < 0.01),
  };
}

/**
 * Opening replay rows: the cash delta is the statement's own cash rule
 * ({@link getStatementRowCashDelta}) — a USD→EUR conversion takes its gross,
 * fee included, out of the USD balance.
 */
export function openingReplayRows(rows: readonly AccountStatementRow[]): OpeningReplayRow[] {
  return rows.map(row => ({
    ts: lightyearTimestampSeconds(row.date), row_index: row.row_index, type: row.type, ticker: row.ticker,
    ccy: row.ccy, quantity: row.quantity, price_per_share: row.price_per_share,
    cash_delta: getStatementRowCashDelta(row)?.amount ?? null,
  }));
}
