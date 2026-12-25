/** Statement day of a pool timestamp (statement clock read as UTC). */
export function statementDayOf(ts: number): string {
  return new Date(ts * 1000).toISOString().slice(0, 10);
}

/** End-of-day timestamp (seconds) of a YYYY-MM-DD day, in the statement's own clock. */
export function endOfDaySeconds(day: string): number {
  return Date.parse(`${day}T23:59:59Z`) / 1000;
}

// ---- ordering -----------------------------------------------------------------

/**
 * Total order: ts, then USD arriving before USD leaving before a checkpoint, then the smaller amount, then ref. The
 * references of the two sources differ, so the amount comes first: the average cost of each must not depend on the source.
 * A checkpoint stands at its day's last second (23:59:59), so an event in that second
 * belongs to the day it closes (astra review 2026-11-04 #3).
 */
export interface PoolOrder {
  ts: number;
  rank: 0 | 1 | 2;
  /** USD cents that move, without a sign. */
  usd?: number;
  ref: string;
}

export function compareOrder(a: PoolOrder, b: PoolOrder): number {
  return a.ts - b.ts || a.rank - b.rank || (a.usd ?? 0) - (b.usd ?? 0) || (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0);
}

/** `usd`: the USD cents that the event moves, positive into the pool. */
export function eventOrder(ref: string, ts: number, usd: number): PoolOrder {
  return { ts, rank: usd < 0 ? 1 : 0, usd: Math.abs(usd), ref };
}

export function checkpointOrder(kind: "opening" | "revaluation", asOf: string): PoolOrder {
  return { ts: endOfDaySeconds(asOf), rank: 2, ref: `${kind}:${asOf}` };
}
