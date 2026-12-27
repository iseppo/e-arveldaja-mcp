import { parseLightyearDate, type AccountStatementRow } from "./csv.js";
import type { FrozenFxOutcomes } from "../fx/ecb-rates.js";
import { extractDistributions } from "./distribution-extraction.js";
import { distributionTitle } from "./distribution-projection.js";
import { normalizedCurrency } from "./fx.js";
import { extractTrades, tradeCashEur, tradeReservedConversionRefs, type InvestmentTrade } from "./trade-extraction.js";
import { extractPoolConversions } from "./trade-valuation.js";

/** One movement of a reading. `usd` and `eur` are signed cents. */
export interface Movement {
  reference: string;
  date: string;
  /** `none`: never booked. `other`: these tools cannot book it, but an entry made by hand can. */
  kind: "trade" | "income" | "conversion" | "other" | "valuation" | "none";
  /** A trade of the EUR cash fund: booked only when the owner asks for it with skip_tickers "none", so it is never missing. */
  is_cash_fund?: true;
  trade?: InvestmentTrade;
  fee?: number;
  gross?: number;
  incomeParts?: { tax?: number; fee?: number };
  title?: string;
  transfer?: "Deposit" | "Withdrawal";
  usd?: number;
  eur?: number;
  /** The trade or income that takes this conversion with it. */
  part_of?: string;
}
/** Every movement of a reading, with the cash it moves in signed cents. */
export function movements(reading: readonly AccountStatementRow[], rates?: FrozenFxOutcomes): Movement[] {
  const rows = reading.map((row, row_index) => ({ ...row, row_index }));
  const extraction = extractTrades(rows);
  const { distributions: income } = extractDistributions(rows, tradeReservedConversionRefs(rows, extraction), { fxOutcomes: rates });
  const cents = (amount: number | null) => amount === null ? undefined : Math.round(amount * 100);
  const isUsd = (currency: string) => normalizedCurrency(currency) === "USD";
  const known = [
    ...extraction.trades.map((trade): Movement => ({ trade, reference: trade.reference, date: trade.date, kind: trade.cash_equivalent && isUsd(trade.ccy) ? "none" : "trade", ...(trade.cash_equivalent ? { is_cash_fund: true as const } : {}),
      title: `${trade.type} ${trade.quantity} ${trade.ticker}`, eur: cents(tradeCashEur(trade)), ...(trade.pool ? { usd: trade.type === "Buy" ? -trade.pool.pool_usd_cents : trade.pool.pool_usd_cents } : {}) })),
    ...income.map((row): Movement => ({ reference: row.reference, date: row.date, kind: "income", title: distributionTitle(row), eur: cents(row.net_eur),
      incomeParts: { tax: cents(isUsd(row.currency) ? row.tax_amount : row.tax_eur), fee: cents(isUsd(row.currency) ? row.fee : row.fee_eur) },
      gross: cents(isUsd(row.currency) ? row.gross_amount : row.gross_eur), ...(isUsd(row.currency) ? { usd: cents(rows[row.row_index]!.net_amount) } : {}) })),
    ...extractPoolConversions(rows).map(({ reference, date, usd_cents, eur_cents, fee_eur_cents, review_reason }): Movement => ({ reference, date, ...(review_reason ? { kind: "other" } : { kind: "conversion", fee: fee_eur_cents, usd: usd_cents, eur: eur_cents }) })),
  ];
  const seen = new Set(known.map(row => row.reference));
  const parts = new Map([...extraction.trades.map(trade => [trade.conversion_ref, trade.reference] as const), ...income.map(row => [row.fx_provenance?.source === "statement_conversion" ? row.fx_provenance.conversion_reference : undefined, row.reference] as const)]);
  return [...known, ...rows.filter(row => !seen.has(row.reference)).map((row): Movement => {
    const transfer = row.type === "Deposit" || row.type === "Withdrawal" ? row.type : undefined;
    return { ...(parts.has(row.reference) ? { part_of: parts.get(row.reference)! } : {}), reference: row.reference, date: parseLightyearDate(row.date),
      kind: transfer && !isUsd(row.ccy) ? "none" : "other", ...(transfer ? { title: transfer, transfer, ...(isUsd(row.ccy) ? { usd: cents(row.net_amount) } : row.ccy === "EUR" ? { eur: cents(row.net_amount) } : {}) } : {}) };
  })];
}
