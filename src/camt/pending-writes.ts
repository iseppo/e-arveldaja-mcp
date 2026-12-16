import { centsKey } from "../money-cents.js";
import { isNotFoundHttpError } from "../http-client.js";
import type { ApiContext } from "../tools/crud-tools.js";
import type { Transaction } from "./types.js";

// §3.10: days with a bank-row create whose outcome is unknown (timeout or
// network error after the request was sent, or an answer that does not
// decode), and days with a row created in this process. In process only (owner
// decision): a restart takes longer than the commit delay it guards against.
// A record with the created row's id holds its day whenever a fresh list read
// does not show that row (the API list can lag a POST, and a row seen once can
// be missing from a later read), until a live read of the id shows it deleted,
// VOID or gone (the owner removed it). A record
// without an id (timeout, undecodable answer, no usable id) is pending for the
// rest of the process: no row can be proven to be its row (an older look-alike
// the API happened to omit before the POST could stand in for it).
//
// The Wise import (Astra high B3) keeps its uncertain writes in the same store
// under its own key, with the source movement's `identity` (its WISE: tag):
// the record holds that movement (not a day) until a fresh list read shows
// the row by id, or, for a record without an id, a row carrying the identity
// (the import never creates a tagged row twice, so it is that row); or until a
// live read shows the id deleted, VOID or gone.

interface PendingWrite {
  /** The company's bank account on its API server (see camtPendingKey), not the credential. */
  readonly key: string;
  readonly dimension: number;
  readonly date: string;
  readonly amountCents: string;
  readonly description: string | null;
  /** The created row's id, when the create returned one. */
  readonly transactionId?: number;
  /** The source movement the write belongs to (Wise: its WISE: tag); holds that movement, see above. */
  readonly identity?: string;
  /** The execute run that wrote it: that run does not hold its own day (see pendingCamtWriteDays). */
  readonly run?: object;
  /** Its row was read back deleted, VOID or gone: it no longer holds a day. */
  resolved?: true;
}

const pendingWrites: PendingWrite[] = [];

export function recordPendingCamtWrite(write: {
  readonly key: string;
  readonly dimension: number;
  readonly date: string;
  readonly amount: number;
  readonly description: string | undefined;
  readonly transactionId?: number;
  readonly identity?: string;
  readonly run?: object;
}): void {
  pendingWrites.push({
    ...(write.transactionId !== undefined ? { transactionId: write.transactionId } : {}),
    ...(write.identity !== undefined ? { identity: write.identity } : {}),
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

/** A listed row of this dimension carries the identity (`rowIdentity` reads it). */
function listsIdentity(ledger: readonly Transaction[], identity: string, dimension: number, rowIdentity: (row: Transaction) => string | undefined): boolean {
  return ledger.some((row) => row.accounts_dimensions_id === dimension && row.is_deleted !== true && rowIdentity(row) === identity);
}

/** The records of this key and dimension holding a day on `ledger`, apart from the writes of `excludeRun`. */
function unresolvedWrites(
  key: string,
  dimension: number,
  ledger: readonly Transaction[],
  excludeRun: object | undefined,
  rowIdentity?: (row: Transaction) => string | undefined,
): PendingWrite[] {
  return pendingWrites.filter((write) => write.key === key && write.dimension === dimension && write.resolved !== true &&
    (excludeRun === undefined || write.run !== excludeRun) &&
    (write.transactionId !== undefined
      ? !listsRow(ledger, write.transactionId, dimension)
      : write.identity === undefined || rowIdentity === undefined || !listsIdentity(ledger, write.identity, dimension, rowIdentity)));
}

/**
 * The source movements (identities) of this key and dimension whose uncertain
 * write `ledger` (a fresh API read) does not show yet, with the created-row
 * ids known for them. `rowIdentity` reads a listed row's identity.
 */
export function pendingWriteIdentities(
  key: string,
  dimension: number,
  ledger: readonly Transaction[],
  rowIdentity: (row: Transaction) => string | undefined,
): Map<string, number[]> {
  const pending = new Map<string, number[]>();
  for (const write of unresolvedWrites(key, dimension, ledger, undefined, rowIdentity)) {
    if (write.identity === undefined) continue;
    const ids = pending.get(write.identity) ?? [];
    if (write.transactionId !== undefined && !ids.includes(write.transactionId)) ids.push(write.transactionId);
    pending.set(write.identity, ids);
  }
  return pending;
}

/**
 * The pending days of this key and dimension on `ledger` (a fresh API read,
 * never rows merged from memory): every unresolved record (see above).
 * `excludeRun`: the writes of that run do not hold a day (the run accounts
 * for its own rows).
 */
export function pendingCamtWriteDays(
  key: string,
  dimension: number,
  ledger: readonly Transaction[],
  options: { readonly excludeRun?: object } = {},
): Set<string> {
  return new Set(unresolvedWrites(key, dimension, ledger, options.excludeRun).map((write) => write.date));
}

/** The created-row ids of records holding a day on `ledger`: a live read may show them deleted, VOID or gone. */
export function unlistedPendingCamtWriteIds(
  key: string,
  dimension: number,
  ledger: readonly Transaction[],
  options: { readonly excludeRun?: object } = {},
): number[] {
  return unresolvedWrites(key, dimension, ledger, options.excludeRun)
    .flatMap((write) => write.transactionId !== undefined ? [write.transactionId] : []);
}

/** The row of this id was read back deleted or VOID (or is gone): its record no longer holds a day. */
export function resolvePendingCamtWrite(key: string, dimension: number, transactionId: number): void {
  for (const write of pendingWrites) {
    if (write.key === key && write.dimension === dimension && write.transactionId === transactionId) write.resolved = true;
  }
}

/**
 * §3.10: a pending write whose created row the list does not show is resolved
 * when a live read of its id shows it deleted or VOID, or not found (the owner
 * removed it). Any other answer or error keeps it pending.
 */
export async function resolveRemovedPendingWrites(
  api: ApiContext,
  key: string,
  dimension: number,
  ledger: readonly Transaction[],
  options: { readonly excludeRun?: object } = {},
): Promise<void> {
  for (const id of unlistedPendingCamtWriteIds(key, dimension, ledger, options)) {
    try {
      api.transactions.invalidateItemCache(id);
      const row = await api.transactions.get(id);
      if (row.is_deleted === true || row.status === "VOID") resolvePendingCamtWrite(key, dimension, id);
    } catch (error) {
      if (isNotFoundHttpError(error)) resolvePendingCamtWrite(key, dimension, id);
    }
  }
}

/** Tests only. */
export function resetPendingCamtWritesForTests(): void {
  pendingWrites.length = 0;
}
