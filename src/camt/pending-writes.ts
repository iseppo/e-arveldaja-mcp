import { centsKey } from "../money-cents.js";
import type { Transaction } from "./types.js";

// §3.10: days with a bank-row create whose outcome is unknown (timeout or
// network error after the request was sent, or an answer that does not
// decode), and days with a row created under a known id that a fresh list
// read does not show yet (the API list can lag a POST). In process only (owner
// decision): a restart takes longer than the commit delay it guards against.
// Any later import in this process touching such a day holds it for review
// until a fresh ledger read shows a row equal to the pending payload.

interface PendingWrite {
  /** The company's bank account on its API server (see camtPendingKey), not the credential. */
  readonly key: string;
  readonly dimension: number;
  readonly date: string;
  readonly amountCents: string;
  readonly description: string | null;
  /** A created row's id: cleared when a fresh list read shows that id (else by payload). */
  readonly transactionId?: number;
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

/**
 * The pending days of this key and dimension, after clearing every
 * pending write that `ledger` (a fresh API read, never rows merged from memory)
 * shows as landed. `excludeRun`: the writes of that run do not hold a day
 * (the run accounts for its own rows), but they are cleared all the same.
 */
export function pendingCamtWriteDays(
  key: string,
  dimension: number,
  ledger: readonly Transaction[],
  options: { readonly excludeRun?: object } = {},
): Set<string> {
  for (let index = pendingWrites.length - 1; index >= 0; index--) {
    const write = pendingWrites[index]!;
    if (write.key !== key || write.dimension !== dimension) continue;
    const landed = write.transactionId !== undefined
      ? ledger.some((row) => row.id === write.transactionId && row.accounts_dimensions_id === dimension)
      : ledger.some((row) => row.accounts_dimensions_id === dimension && row.is_deleted !== true &&
        row.date === write.date && Number.isFinite(row.amount) && centsKey(row.amount) === write.amountCents &&
        (row.description ?? null) === write.description);
    if (landed) pendingWrites.splice(index, 1);
  }
  return new Set(pendingWrites
    .filter((write) => write.key === key && write.dimension === dimension &&
      (options.excludeRun === undefined || write.run !== options.excludeRun))
    .map((write) => write.date));
}

/** Tests only. */
export function resetPendingCamtWritesForTests(): void {
  pendingWrites.length = 0;
}
