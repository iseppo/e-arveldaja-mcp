import type { Cache } from "../cache.js";
import { HttpError } from "../http-client.js";
import { PaginationMetadataError } from "./pagination.js";

const pendingReads = new WeakMap<Cache, Map<string, Promise<unknown>>>();

/**
 * Join an identical read already in flight instead of sending it again.
 * Shared per cache key and cache generation: any invalidation starts a new
 * generation, so a later read (or an explicit fresh one, which invalidates
 * first) never joins an older one. The entry goes when the read settles; the
 * cache alone decides what is kept. Every caller gets the same object.
 *
 * `assertAllowed` is the caller's own connection guard. The requests run it
 * only for the caller that started them, so a joining caller runs it here:
 * before joining and again before it gets the rows.
 */
export async function shareRead<T>(cache: Cache, key: string, assertAllowed: () => void, start: () => Promise<T>): Promise<T> {
  let reads = pendingReads.get(cache);
  if (!reads) pendingReads.set(cache, reads = new Map());
  const pendingKey = `${cache.generation}:${key}`;
  const pending = reads.get(pendingKey) as Promise<T> | undefined;
  if (pending === undefined) {
    const own = start();
    reads.set(pendingKey, own);
    try {
      return await own;
    } finally {
      reads.delete(pendingKey);
    }
  }
  assertAllowed();
  let result: T;
  try {
    result = await pending;
  } catch (error) {
    if (error instanceof HttpError || error instanceof PaginationMetadataError) throw error;
    // The starting call's own stop (its connection guard) says nothing about this caller.
    return start();
  }
  assertAllowed();
  return result;
}
