import { centsKey } from "../money-cents.js";
import type { Transaction } from "./types.js";

// §3.10: days with a bank-row create whose outcome is unknown (timeout or
// network error after the request was sent). In process only (owner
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
}

const pendingWrites: PendingWrite[] = [];

export function recordPendingCamtWrite(write: {
  readonly key: string;
  readonly dimension: number;
  readonly date: string;
  readonly amount: number;
  readonly description: string | undefined;
}): void {
  pendingWrites.push({
    key: write.key,
    dimension: write.dimension,
    date: write.date,
    amountCents: centsKey(write.amount),
    description: write.description ?? null,
  });
}

/**
 * The pending days of this key and dimension, after clearing every
 * pending write that `ledger` (a fresh read) shows as landed.
 */
export function pendingCamtWriteDays(key: string, dimension: number, ledger: readonly Transaction[]): Set<string> {
  for (let index = pendingWrites.length - 1; index >= 0; index--) {
    const write = pendingWrites[index]!;
    if (write.key !== key || write.dimension !== dimension) continue;
    const landed = ledger.some((row) => row.accounts_dimensions_id === dimension && row.is_deleted !== true &&
      row.date === write.date && Number.isFinite(row.amount) && centsKey(row.amount) === write.amountCents &&
      (row.description ?? null) === write.description);
    if (landed) pendingWrites.splice(index, 1);
  }
  return new Set(pendingWrites
    .filter((write) => write.key === key && write.dimension === dimension)
    .map((write) => write.date));
}

/** Tests only. */
export function resetPendingCamtWritesForTests(): void {
  pendingWrites.length = 0;
}
