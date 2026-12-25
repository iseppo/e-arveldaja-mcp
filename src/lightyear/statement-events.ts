import { lightyearTimestampSeconds, type AccountStatementRow } from "./csv.js";
import { classifyStatementPool, poolSourceDigest, type PoolStatementRow } from "./pool-statement.js";
import type { PendingPoolEvent } from "./projection-types.js";
import type { StatementPoolEvent } from "./usd-pool.js";
import { normalizedCurrency } from "./fx.js";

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

/** Pool roles of the statement's USD rows, and the rows that the pool checks see: USD rows and both legs of every conversion. */
export function statementPool(rows: readonly AccountStatementRow[]): { events: StatementPoolEvent[]; rows: PoolStatementRow[] } {
  const poolRows = toPoolStatementRows(rows).filter(row => normalizedCurrency(row.ccy) === "USD" || row.type === "Conversion");
  return { events: classifyStatementPool(poolRows), rows: poolRows };
}
