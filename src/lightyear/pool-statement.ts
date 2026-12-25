import { compareOrder, eventOrder, type PoolOrder } from "./pool-order.js";
import { isCashEquivalentTicker } from "./csv.js";
import type { UsdPoolResult } from "./usd-pool.js";

/** One role for each USD row of a statement, which depends on that row's own type only. */

/** One role per USD statement row (`row_index`). */
export type PoolRole =
  | "sweep"
  | "distribution_in"
  | "sell_in"
  | "buy_relief"
  | "conversion_out"
  | "conversion_in"
  | "unsupported"
  | "unplaceable";

/** Roles that move the pool and are logged in it. */
export const LOGGED_POOL_ROLES: ReadonlySet<PoolRole> = new Set(["distribution_in", "sell_in", "buy_relief", "conversion_out", "conversion_in"]);

/** The statement fields the classification needs (amounts in the row's currency, as on the statement). */
export interface PoolStatementRow {
  row_index: number;
  reference: string;
  /** Statement timestamp in seconds; null when the date is not a strict DD/MM/YYYY HH:MM:SS. */
  ts: number | null;
  type: string;
  ticker: string;
  ccy: string;
  quantity: number;
  price_per_share: number;
  gross_amount: number;
  fee: number;
  net_amount: number;
  /** The statement's FX rate column (conversions; journal-free evidence). */
  fx_rate: number;
}

export interface StatementPoolEvent {
  ref: string;
  row_index: number;
  ts: number | null;
  role: PoolRole;
  /** USD cents the row moves with its fee, positive into the pool. Null when it is not whole cents. A sweep moves 0. */
  usd: number | null;
}

const DISTRIBUTION_TYPES = new Set(["Dividend", "Distribution", "Interest", "Reward"]);

function isUsd(ccy: string): boolean {
  return ccy.trim().toUpperCase() === "USD";
}

/** Exactly one entry per USD row of `rows`, in row order. The EUR leg of a conversion without its other leg may hide USD, so it counts too. */
export function classifyStatementPool(rows: readonly PoolStatementRow[]): StatementPoolEvent[] {
  const conversions = new Map<string, PoolStatementRow[]>();
  for (const row of rows) if (row.type === "Conversion") conversions.set(row.reference, [...(conversions.get(row.reference) ?? []), row]);
  const alone = (row: PoolStatementRow) => row.type === "Conversion" && conversions.get(row.reference)!.every(leg => leg.ccy.trim().toUpperCase() === "EUR");
  return rows.filter(row => isUsd(row.ccy) || alone(row)).map((row): StatementPoolEvent => {
    const role = row.ts === null ? "unplaceable" : roleOf(row, conversions);
    return { ref: row.reference, row_index: row.row_index, ts: row.ts, role, usd: role === "sweep" ? 0 : isUsd(row.ccy) ? usdMoved(row) : null };
  });
}

function roleOf(row: PoolStatementRow, conversions: ReadonlyMap<string, readonly PoolStatementRow[]>): PoolRole {
  if (row.type === "Buy" || row.type === "Sell") return isCashEquivalentTicker(row.ticker) ? "sweep" : row.type === "Buy" ? "buy_relief" : "sell_in";
  if (row.type === "Conversion") {
    // Only EUR against USD has a EUR amount to book.
    const legs = conversions.get(row.reference)!;
    if (legs.length !== 2 || legs.filter(leg => leg.ccy.trim().toUpperCase() === "EUR").length !== 1) return "unsupported";
    return row.net_amount < 0 || row.gross_amount < 0 ? "conversion_out" : "conversion_in";
  }
  return DISTRIBUTION_TYPES.has(row.type) ? "distribution_in" : "unsupported";
}

/** Net = Gross − Fee: what leaves is the gross, what arrives is the net. */
function usdMoved(row: PoolStatementRow): number | null {
  const out = row.type === "Buy" || row.type === "Withdrawal" || row.net_amount < 0 || (row.type === "Conversion" && row.gross_amount < 0);
  const amount = cents(out ? row.gross_amount || row.net_amount : row.net_amount);
  return amount === null ? null : out ? -amount : amount;
}

/** The place of a statement row among the pool's records. */
export function statementOrder(event: StatementPoolEvent): PoolOrder | null {
  return event.ts === null ? null : eventOrder(event.ref, event.ts, event.usd ?? (event.role === "buy_relief" || event.role === "conversion_out" ? -1 : 1));
}

/** Interval of pool history a check covers: rows ordered after `after` and before `until`. */
export interface PoolInterval {
  after: PoolOrder;
  until: PoolOrder;
}

function inInterval(event: StatementPoolEvent, interval: PoolInterval): boolean {
  const order = statementOrder(event);
  return order !== null && compareOrder(order, interval.after) > 0 && compareOrder(order, interval.until) < 0;
}

function cents(value: number): number | null {
  if (!Number.isFinite(value)) return null;
  const scaled = Math.round(Math.abs(value) * 100);
  return Math.abs(Math.abs(value) * 100 - scaled) < 1e-6 ? scaled : null;
}

/**
 * Every sweep row in the interval is an exact intra-pool no-op: price exactly
 * 1.00, no fee, gross equal to quantity (plan §2(d)).
 */
export function checkSweeps(
  events: readonly StatementPoolEvent[],
  rows: readonly PoolStatementRow[],
  interval: PoolInterval,
): UsdPoolResult<void> {
  const byIndex = new Map(rows.map(row => [row.row_index, row]));
  for (const event of events) {
    if (event.role !== "sweep" || !inInterval(event, interval)) continue;
    const row = byIndex.get(event.row_index)!;
    const gross = cents(row.gross_amount);
    if (row.price_per_share !== 1 || row.fee !== 0 || gross === null || gross !== cents(row.quantity) || gross !== cents(row.net_amount)) {
      return { ok: false, code: "usd_pool_fund_price_not_stable", detail: event.ref };
    }
  }
  return { ok: true, value: undefined };
}
