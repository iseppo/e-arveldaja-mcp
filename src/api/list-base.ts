import { tallinnLocalTime } from "../settlement-time.js";
import { cache } from "./resource-cache.js";

/**
 * The last full walk of a list, kept so that a report can read the rows modified
 * since then (`modified_since`) instead of every page (`BaseResource.refreshList`).
 * Checked live 2026-12-23: created, changed, registered and invalidated rows come
 * back that way; deleted ones do not, so the refresh also compares the row count.
 *
 * A base is never updated: each refresh starts again from the same full walk.
 * It is stored outside the list's own cache prefix, so an invalidation of the list
 * leaves it; `invalidateListCache()`, clear_cache and a connection switch drop it.
 */
export interface ListBase<T> {
  readonly rows: readonly T[];
  readonly pages: number;
  /** The server's time (Date header) on the first page of the walk. */
  readonly walkedAt: number;
}

/** The lists whose `modified_since` was checked live. */
const LISTS: readonly string[] = ["/journals", "/transactions"];

/** Measured on the server's clock too, because the cache's own expiry follows this computer's. */
const LIST_BASE_MAX_AGE_MS = 30 * 60_000;

/**
 * `modified_since` is Estonian local time without an offset, so at the end of
 * summer time the same hour comes twice: one hour covers that. The other hour
 * covers the time the first answer took and a server clock that differs from its Date header.
 */
const OVERLAP_MS = 2 * 60 * 60_000;

/** A refresh takes at least two requests. */
const LIST_BASE_MIN_PAGES = 3;

/**
 * The bases still usable after an own write that succeeded. Only writes whose effect
 * on both lists is known from the live check are here; every other write (documents,
 * journal edits, which can replace postings, purchase invoices, client changes, …) and
 * every write with an unknown outcome drops both. A list that lost a row is left out
 * because its row count would fail the refresh anyway.
 */
const KEPT_AFTER_OWN_WRITE: Readonly<Record<string, readonly string[]>> = {
  "POST /journals": LISTS,
  "PATCH /journals/{id}/register": LISTS,
  "PATCH /journals/{id}/invalidate": LISTS,
  "DELETE /journals/{id}": ["/transactions"],
  "POST /transactions": LISTS,
  "PATCH /transactions/{id}": LISTS,
  "PATCH /transactions/{id}/register": LISTS,
  "PATCH /transactions/{id}/invalidate": ["/transactions"], // deletes its journal
  "DELETE /transactions/{id}": ["/journals"],
  "POST /sale_invoices": LISTS,
  "PATCH /sale_invoices/{id}/register": LISTS,
  "DELETE /sale_invoices/{id}": LISTS,
  "POST /clients": LISTS, // not part of the live check: no existing row can name a new client
};

const baseKey = (namespace: string, path: string) => `${namespace}:list-base:${path}`;

/** Whether a full walk of this many pages may become a base. */
export const canKeepListBase = (path: string, pages: number) => LISTS.includes(path) && pages >= LIST_BASE_MIN_PAGES;

/** Keep a full walk proven complete, unless a cache invalidation (a write) happened since `generation`. */
export function rememberListBase<T>(
  namespace: string, path: string, rows: readonly T[], pages: number, walkedAt: number | undefined, generation: number,
): void {
  if (!canKeepListBase(path, pages) || walkedAt === undefined) return;
  // Copied here and in listBase: callers share the row objects of a read.
  cache.setIfSameGeneration(baseKey(namespace, path), { rows: structuredClone(rows), pages, walkedAt }, generation, LIST_BASE_MAX_AGE_MS / 1000);
}

export function listBase<T>(namespace: string, path: string): ListBase<T> | undefined {
  const base = cache.get<ListBase<T>>(baseKey(namespace, path));
  return base && { ...base, rows: structuredClone(base.rows) };
}

/** Callers have invalidated the list first, so a walk still in flight cannot store a base after this. */
export function dropListBase(namespace: string, path: string): void {
  const key = baseKey(namespace, path);
  if (cache.get(key) !== undefined) cache.invalidateExact(key);
}

export function listBasesAfterWrite(namespace: string, method: string, path: string, succeeded: boolean): void {
  const kept = succeeded ? KEPT_AFTER_OWN_WRITE[`${method} ${path.replace(/\/\d+/, "/{id}")}`] ?? [] : [];
  for (const list of LISTS) if (!kept.includes(list)) dropListBase(namespace, list);
}

/** The `modified_since` value that returns every row changed after the walk began. */
export function modifiedSince(base: ListBase<unknown>): string {
  return tallinnLocalTime(base.walkedAt - OVERLAP_MS).slice(0, 19).replace(" ", "T");
}

/** `serverTime`: the Date header of an answer received now. An answer without one proves nothing. */
export function isListBaseCurrent(base: ListBase<unknown>, serverTime: number | undefined): boolean {
  const age = (serverTime ?? NaN) - base.walkedAt;
  return age >= 0 && age <= LIST_BASE_MAX_AGE_MS;
}
