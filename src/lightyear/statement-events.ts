import { lightyearTimestampSeconds, type AccountStatementRow } from "./csv.js";
import { classifyStatementPool, poolSourceDigest, type PoolStatementRow } from "./pool-statement.js";
import type { PendingPoolEvent } from "./projection-types.js";
import { extractTrades, tradeReservedConversionRefsWithFunding, type TradeExtractionResult } from "./trade-extraction.js";
import { extractDistributions, type DistributionExtractionResult } from "./distribution-extraction.js";
import type { StatementPoolEvent } from "./usd-pool.js";
import { KNOWN_CASH_EQUIVALENT_TICKERS, normalizedCurrency } from "./fx.js";

export function toPoolStatementRows(rows: readonly AccountStatementRow[]): PoolStatementRow[] {
  return rows.map((row): PoolStatementRow => ({
    row_index: row.row_index, reference: row.reference, ts: lightyearTimestampSeconds(row.date), type: row.type,
    ticker: row.ticker, ccy: row.ccy, quantity: row.quantity, price_per_share: row.price_per_share,
    gross_amount: row.gross_amount, fee: row.fee, net_amount: row.net_amount, fx_rate: row.fx_rate,
  }));
}

/**
 * Bind a pool event to its normalized statement rows (review 2026-11-01 #2): validateUsdPool refuses a later
 * statement that disagrees. Planning already held every row without a digest (usd_pool_source_unbound); an
 * event left unbound here is refused at the write boundary.
 */
export function withPoolSource(event: PendingPoolEvent, rows: readonly PoolStatementRow[]): PendingPoolEvent {
  const digest = poolSourceDigest(rows, event.ref);
  return digest === null ? event : { ...event, source_digest: digest };
}

/**
 * Pool roles of the statement's USD rows (plan Q2, pool-statement.ts): one
 * role per USD row, from the trade extraction's order-independent pairing and
 * the distribution extraction. `rows` carries every USD row the pool checks see.
 */
export function statementPoolEvents(
  rows: readonly AccountStatementRow[],
  trades: TradeExtractionResult,
  distributions: DistributionExtractionResult,
  fundingTickers: ReadonlySet<string>,
  conversionsIn?: ReadonlySet<string>,
): { events: StatementPoolEvent[]; rows: PoolStatementRow[] } {
  const poolRows = toPoolStatementRows(rows);
  const convertedDistributionRows = new Set(distributions.distributions
    .filter(d => d.fx_provenance?.source === "statement_conversion").map(d => d.row_index));
  const events = classifyStatementPool(poolRows, {
    pairing: trades.poolPairing,
    fundTickers: new Set([...fundingTickers, ...KNOWN_CASH_EQUIVALENT_TICKERS]),
    distributionConversions: distributions.consumedConversionRefs,
    retainedDistributionRows: distributions.unconvertedRowIndexes,
    convertedDistributionRows,
    conversionsIn,
  });
  // USD rows plus both legs of every conversion (journal-free evidence compares the EUR leg too).
  return { events, rows: poolRows.filter(row => normalizedCurrency(row.ccy) === "USD" || row.type === "Conversion") };
}

/** Pool roles of a whole statement as the pool-dependent tools see them (trade + distribution extraction). */
export function classifyLightyearStatementPool(rows: AccountStatementRow[], fundingTickers: ReadonlySet<string>): { events: StatementPoolEvent[]; rows: PoolStatementRow[]; trades: TradeExtractionResult } {
  const trades = extractTrades(rows, { fundingTickers });
  const distributions = extractDistributions(rows, tradeReservedConversionRefsWithFunding(rows, fundingTickers));
  return { ...statementPoolEvents(rows, trades, distributions, fundingTickers), trades };
}
