import type { Journal } from "../types/api.js";
import { cache } from "./resource-cache.js";

/**
 * Journals fetched one by one because the `/journals` list omits postings,
 * reused while the journal's list row is unchanged. A write still drops the
 * list caches, so the list itself is re-read after every write; only the
 * per-journal GETs are saved. One cache entry per connection namespace, so
 * clear_cache and switch_connection (prefix clears of the namespace) drop it.
 */

/**
 * The store lives this long from its first entry, like the journal read cache:
 * bounds an edit made outside this process that leaves the list row unchanged.
 */
const STORE_TTL_SECONDS = 120;

/**
 * Every scalar field of the Journals schema (openapi: there is no modification
 * timestamp). Any change of the list row, e.g. registration, deletion, a new
 * amendment number, date, title or client, refetches the postings.
 */
const VERSION_FIELDS = [
  "id", "parent_id", "clients_id", "subclients_id", "number", "amendment_number", "title", "effective_date",
  "registered", "operations_id", "operation_type", "document_number", "cl_currencies_id", "currency_rate",
  "base_document_files_id", "is_xls_imported", "is_deleted", "insert_date", "register_date",
] as const satisfies ReadonlyArray<keyof Journal>;

interface Entry {
  readonly version: string;
  readonly journal: Journal;
}

const storeKey = (namespace: string) => `${namespace}:journal-postings`;

/** The version fields the list row carries, read from `journal` (the list row itself, or the GET of it). */
function journalVersion(journal: Journal, listRow: Journal = journal): string {
  return JSON.stringify(VERSION_FIELDS.filter(field => field in listRow).map(field => [field, journal[field] ?? null]));
}

function entries(namespace: string): Map<number, Entry> | undefined {
  return cache.get<Map<number, Entry>>(storeKey(namespace));
}

/** The journal fetched earlier for this unchanged list row (a copy), else undefined. */
export function cachedJournalWithPostings(namespace: string, listRow: Journal): Journal | undefined {
  if (listRow.id == null) return undefined;
  const store = entries(namespace);
  const entry = store?.get(listRow.id);
  if (!entry) return undefined;
  if (entry.version !== journalVersion(listRow)) {
    store!.delete(listRow.id);
    return undefined;
  }
  return structuredClone(entry.journal);
}

/**
 * Keep a journal fetched for `listRow`. Kept only when no cache invalidation
 * (a write) happened since `generation` was read before the GET, and the
 * fetched journal is the version the list showed.
 */
export function rememberJournalWithPostings(namespace: string, listRow: Journal, fetched: Journal, generation: number): void {
  if (listRow.id == null || generation !== cache.generation || !Array.isArray(fetched.postings)) return;
  const version = journalVersion(listRow);
  if (journalVersion(fetched, listRow) !== version) return;
  let store = entries(namespace);
  if (!store) {
    store = new Map();
    cache.set(storeKey(namespace), store, STORE_TTL_SECONDS);
  }
  store.set(listRow.id, { version, journal: structuredClone(fetched) });
}

/**
 * After a write (sent, whatever its outcome): drop what it may have re-posted.
 * A journal write drops that journal; a transaction registration or
 * invalidation its registration journal (operation TRANSACTION, operations_id
 * = the transaction); other transaction, client and product writes never touch
 * an existing journal's postings; any other write (invoices, reference data)
 * drops every entry.
 */
export function journalPostingsAfterWrite(namespace: string, path: string): void {
  const store = entries(namespace);
  if (!store) return;
  const match = /^\/([a-z_]+)(?:\/(\d+)(?:\/([a-z_]+))?)?$/.exec(path);
  const resource = match?.[1];
  const id = match?.[2] === undefined ? undefined : Number(match[2]);
  const action = match?.[3];
  if (resource === "clients" || resource === "products") return;
  if (resource === "journals") {
    if (id !== undefined) store.delete(id);
    return;
  }
  if (resource === "transactions") {
    if (id === undefined || (action !== "register" && action !== "invalidate")) return;
    for (const [journalId, entry] of store) {
      if (entry.journal.operations_id === id) store.delete(journalId);
    }
    return;
  }
  store.clear();
}
