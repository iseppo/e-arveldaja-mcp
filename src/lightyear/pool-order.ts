/** End-of-day timestamp (seconds) of a YYYY-MM-DD day, in the statement's own clock. */
export function endOfDaySeconds(day: string): number {
  return Date.parse(`${day}T23:59:59Z`) / 1000;
}

// ---- ordering -----------------------------------------------------------------

/**
 * Total order: ts, then event before checkpoint, then ref. A checkpoint stands at
 * its day's last second (23:59:59), so an event in that second belongs to the day
 * it closes (astra review 2026-11-04 #3).
 */
export interface PoolOrder {
  ts: number;
  rank: 0 | 1;
  ref: string;
}

export function compareOrder(a: PoolOrder, b: PoolOrder): number {
  return a.ts - b.ts || a.rank - b.rank || (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0);
}

export function eventOrder(ref: string, ts: number): PoolOrder {
  return { ts, rank: 0, ref };
}

export function checkpointOrder(kind: "opening" | "revaluation", asOf: string): PoolOrder {
  return { ts: endOfDaySeconds(asOf), rank: 1, ref: `${kind}:${asOf}` };
}
