import { lightyearTimestampSeconds, type AccountStatementRow } from "./csv.js";
import { classifyStatementPool, poolSourceDigest, type PoolStatementRow } from "./pool-statement.js";
import type { PendingPoolEvent } from "./projection-types.js";
import { extractTrades, tradeReservedConversionRefsWithFunding, type TradeExtractionResult } from "./trade-extraction.js";
import { extractDistributions, type DistributionExtractionResult } from "./distribution-extraction.js";
import { isMcpReference } from "./cross-source.js";
import type { StatementPoolEvent, UsdPoolRecord } from "./usd-pool.js";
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

/**
 * The CSV and Lightyear MCP name the same movement differently. A USD movement the other source has logged is
 * recognised by its content: the saved digest (time, type, ticker, quantity, USD amounts) must match exactly one
 * movement here. That movement takes the logged reference, so every check sees it as the booked one. Anything
 * else keeps its own reference, and the pool then stops because the logged movement is missing.
 */
export function withLoggedReferences(rows: AccountStatementRow[], records: readonly UsdPoolRecord[] | null, account: string | undefined): AccountStatementRow[] {
  const present = new Set(rows.map(row => row.reference));
  const events = (records ?? []).flatMap(record => record.record === "event" && record.source_digest !== undefined &&
    record.pool_key.lightyear_account === account && !present.has(record.ref) ? [record] : []);
  if (!events.length) return rows;
  const byTime = new Map<number, Map<string, PoolStatementRow[]>>();
  for (const row of toPoolStatementRows(rows)) {
    if (row.ts === null || normalizedCurrency(row.ccy) !== "USD") continue;
    const second = byTime.get(row.ts) ?? new Map<string, PoolStatementRow[]>();
    second.set(row.reference, [...(second.get(row.reference) ?? []), row]);
    byTime.set(row.ts, second);
  }
  const logged = new Map<string, string>();
  for (const event of events) {
    const same = [...(byTime.get(event.ts) ?? [])].filter(([reference, own]) => isMcpReference(reference) !== isMcpReference(event.ref) &&
      poolSourceDigest(own.map(row => ({ ...row, reference: event.ref })), event.ref) === event.source_digest);
    if (same.length === 1) logged.set(same[0]![0], event.ref);
  }
  return logged.size ? rows.map(row => logged.has(row.reference) ? { ...row, reference: logged.get(row.reference)! } : row) : rows;
}
