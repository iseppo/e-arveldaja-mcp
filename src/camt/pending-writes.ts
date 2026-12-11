import { centsKey } from "../money-cents.js";
import type { Transaction } from "./types.js";

// §3.10: days with a bank-row create whose outcome is unknown (timeout or
// network error after the request was sent, or an answer that does not
// decode), and days with a row created in this process. In process only (owner
// decision): a restart takes longer than the commit delay it guards against.
// A record is kept for the rest of the process: its day is pending whenever a
// fresh list read does not show its row (the API list can lag a POST, and a
// row seen once can be missing from a later read). A record without an id
// takes the id of the first row equal to its payload that a read shows.

interface PendingWrite {
  /** The company's bank account on its API server (see camtPendingKey), not the credential. */
  readonly key: string;
  readonly dimension: number;
  readonly date: string;
  readonly amountCents: string;
  readonly description: string | null;
  /** The row's id: known from the create, or adopted from the first read that shows the payload. */
  transactionId?: number;
  /** The execute run that wrote it: that run does not hold its own day (see pendingCamtWriteDays). */
  readonly run?: object;
}

const pendingWrites: PendingWrite[] = [];

export function recordPendingCamtWrite(write: {
  readonly key: string;
  readonly dimension: number;
  readonly date: string;
  readonly amount: number;
  readonly description: string | undefined;
  readonly transactionId?: number;
  readonly run?: object;
}): void {
  pendingWrites.push({
    ...(write.transactionId !== undefined ? { transactionId: write.transactionId } : {}),
    ...(write.run !== undefined ? { run: write.run } : {}),
    key: write.key,
    dimension: write.dimension,
    date: write.date,
    amountCents: centsKey(write.amount),
    description: write.description ?? null,
  });
}

function listsRow(ledger: readonly Transaction[], id: number, dimension: number): boolean {
  return ledger.some((row) => row.id === id && row.accounts_dimensions_id === dimension && row.is_deleted !== true);
}

/**
 * The pending days of this key and dimension on `ledger` (a fresh API read,
 * never rows merged from memory): every record whose row the read does not
 * show. `excludeRun`: the writes of that run do not hold a day (the run
 * accounts for its own rows).
 */
export function pendingCamtWriteDays(
  key: string,
  dimension: number,
  ledger: readonly Transaction[],
  options: { readonly excludeRun?: object } = {},
): Set<string> {
  const mine = pendingWrites.filter((write) => write.key === key && write.dimension === dimension);
  const claimed = new Set(mine.flatMap((write) => write.transactionId !== undefined ? [write.transactionId] : []));
  for (const write of mine) {
    if (write.transactionId !== undefined) continue;
    const row = ledger.find((candidate) => candidate.id !== undefined && !claimed.has(candidate.id) &&
      candidate.accounts_dimensions_id === dimension && candidate.is_deleted !== true &&
      candidate.date === write.date && Number.isFinite(candidate.amount) && centsKey(candidate.amount) === write.amountCents &&
      (candidate.description ?? null) === write.description);
    if (row?.id !== undefined) {
      write.transactionId = row.id;
      claimed.add(row.id);
    }
  }
  return new Set(mine
    .filter((write) => (options.excludeRun === undefined || write.run !== options.excludeRun) &&
      (write.transactionId === undefined || !listsRow(ledger, write.transactionId, dimension)))
    .map((write) => write.date));
}

/** Tests only. */
export function resetPendingCamtWritesForTests(): void {
  pendingWrites.length = 0;
}
