import { AsyncLocalStorage } from "node:async_hooks";
import { statSync } from "fs";
import { dirname, join } from "path";
import {
  checkBundleRecordIdentity,
  bundleRecordIdentityCacheKey,
  getBundleRecordIdentity,
  readBoundedBundleJson,
  resolveBundleStorePath,
  withBundleLock,
} from "./accounting-rules.js";
import { writePrivateFile } from "./config.js";
import { MAX_JSON_INPUT_SIZE } from "./tools/crud/shared.js";

/**
 * A small JSON record store in the accounting-rules bundle dir, built on the
 * statement-balance store pattern: every record is stamped with the connection
 * identity it was written for (the bundle can be shared by several
 * connections), reads keep only this connection's records, and writes run
 * under the bundle lock with an atomic private write. In single-file rules mode
 * (EARVELDAJA_RULES_FILE) there is no bundle dir: `read()` returns null (feature
 * off) and writes throw, unless the store asks for `besideRulesFile`.
 */
export interface ConnectionScopedBundleStore<T> {
  /** This connection's records, or null when the store is unavailable (single-file mode). */
  read(): T[] | null;
  /** Insert or replace records by key; the oldest are dropped beyond `maxEntries`. */
  upsert(records: readonly T[]): void;
  /** Remove this connection's records with these keys. */
  remove(keys: readonly string[]): void;
  /** Drop the in-memory cache (tests, connection switch). */
  reset(): void;
}

/** The file-backed store, which can also write conditionally under the bundle lock. */
export interface ConditionalConnectionScopedBundleStore<T> extends ConnectionScopedBundleStore<T> {
  /** Fresh view without migration, cache mutation or identity binding. */
  readOnly(): T[] | null;
  /**
   * `upsert`, but only when `precondition` holds for this connection's
   * records as read under the bundle lock; returns whether it wrote.
   */
  upsertIf(records: readonly T[], precondition: (own: readonly T[]) => boolean): boolean;
  /** Replace all of this connection's records in one write. */
  replace(records: readonly T[]): void;
  /** `remove`, but only when `precondition` holds under the bundle lock; returns whether it wrote. */
  removeIf(keys: readonly string[], precondition: (own: readonly T[]) => boolean): boolean;
}

const previews = new AsyncLocalStorage<Map<object, unknown[]>>();
/** Everything that `run` writes to a store stays in memory and is gone afterwards: a preview never changes saved state. */
export const inPreview = <T>(run: () => Promise<T>): Promise<T> => previews.run(new Map(), run);
/** The store, except that a preview reads its own writes and leaves the store alone. */
export function previewable<T, S extends ConnectionScopedBundleStore<T>>(store: S, keyOf: (record: T) => string): S {
  const drafts = () => previews.getStore();
  const change = (records: readonly T[], drop: readonly string[], precondition?: (own: readonly T[]) => boolean): boolean => {
    const own = (drafts()!.get(store) as T[] | undefined) ?? store.read();
    if (own === null) throw new Error("The records require bundle storage.");
    if (precondition && !precondition(own)) return false;
    const gone = new Set([...drop, ...records.map(keyOf)]);
    drafts()!.set(store, [...own.filter(record => !gone.has(keyOf(record))), ...new Map(records.map(record => [keyOf(record), record])).values()]);
    return true;
  };
  const writes = store as Partial<ConditionalConnectionScopedBundleStore<T>>;
  return {
    ...store,
    read: () => (drafts()?.get(store) as T[] | undefined) ?? store.read(),
    reset: () => store.reset(),
    upsert: (records: readonly T[]) => { if (drafts()) change(records, []); else store.upsert(records); },
    remove: (keys: readonly string[]) => { if (drafts()) change([], keys); else store.remove(keys); },
    ...(writes.upsertIf ? { upsertIf: (records: readonly T[], precondition: (own: readonly T[]) => boolean) => drafts() ? change(records, [], precondition) : writes.upsertIf!(records, precondition) } : {}),
    ...(writes.removeIf ? { removeIf: (keys: readonly string[], precondition: (own: readonly T[]) => boolean) => drafts() ? change([], keys, precondition) : writes.removeIf!(keys, precondition) } : {}),
    ...(writes.replace ? { replace: (records: readonly T[]) => { if (drafts()) drafts()!.set(store, [...records]); else writes.replace!(records); } } : {}),
  };
}

type Persisted<T> = T & { connectionIdentity?: string };

/**
 * True when the store file exists; false only for genuine absence (ENOENT,
 * also a missing parent dir). Any other error (EACCES, ENOTDIR, …) throws:
 * an inaccessible store is not an empty one (`existsSync` would say false).
 */
function storeFileExists(path: string): boolean {
  try {
    statSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

const isTooLarge = (serialized: string) => Buffer.byteLength(serialized, "utf8") > MAX_JSON_INPUT_SIZE;

export function createConnectionScopedBundleStore<T extends object>(options: {
  fileName: string;
  label: string;
  maxEntries: number;
  keyOf: (record: T) => string;
  /** Keep the store in single-file rules mode as well, in the folder `<rules file>.data`. */
  besideRulesFile?: true;
  /** Rebind identity-bearing fields after ownership filtering, including on locked writes. */
  normalizeOwn?: (records: readonly T[]) => T[];
  /** Which of this connection's records are history. They move to a file of their own (`<name>-archive-<n>.json`) when the store gets too large. */
  isHistory?: (record: T, own: readonly T[]) => boolean;
}): ConditionalConnectionScopedBundleStore<T> {
  let cache: { key: string; value: T[] } | undefined;

  function readPersisted(path: string, accept = ownRecord): Array<Persisted<T>> {
    const parsed = readBoundedBundleJson(path, options.fileName);
    if (!Array.isArray(parsed)) throw new Error(`${options.fileName} is not a JSON array.`);
    const records = parsed as Array<Persisted<T>>;
    if (!options.normalizeOwn) return records;
    const own = records.filter(accept);
    const normalized = options.normalizeOwn(own);
    if (normalized.length !== own.length) throw new Error("Record normalization changed the record count.");
    const byRecord = new Map(own.map((record, i) => [record, normalized[i]!]));
    return records.map(record => byRecord.has(record)
      ? { ...byRecord.get(record)!, connectionIdentity: record.connectionIdentity }
      : record);
  }

  function ownRecord(record: Persisted<T>): boolean {
    return checkBundleRecordIdentity(record.connectionIdentity, options.label).accept;
  }

  function write(mutate: (existing: Array<Persisted<T>>) => Array<Persisted<T>> | null): boolean {
    const path = resolveBundleStorePath(options.fileName, "normal", options.besideRulesFile);
    if (!path) {
      throw new Error(`${options.label} require bundle storage; single-file EARVELDAJA_RULES_FILE mode is not supported.`);
    }
    const written = withBundleLock(dirname(path), () => {
      const next = mutate(storeFileExists(path) ? readPersisted(path) : []);
      if (next === null) return false;
      let serialized = JSON.stringify(next, null, 2);
      if (isTooLarge(serialized) && options.isHistory) {
        const own = next.filter(ownRecord), history = new Set(own.filter(record => options.isHistory!(record, own)));
        serialized = JSON.stringify(next.filter(record => !history.has(record)), null, 2);
        if (history.size && !isTooLarge(serialized)) archive(dirname(path), [...history]);
      }
      if (isTooLarge(serialized)) {
        throw new Error(`${options.fileName} would exceed the maximum size of ${MAX_JSON_INPUT_SIZE} bytes; not written.${options.isHistory ? " Start again on a later day: only records after the start line are needed." : ""}`);
      }
      writePrivateFile(path, serialized);
      return true;
    });
    cache = undefined;
    return written;
  }

  /** Before the smaller store is written: after an interruption the records are in both files, never in none. */
  function archive(folder: string, records: ReadonlyArray<Persisted<T>>): void {
    for (let number = 1; ; number++) {
      const path = join(folder, options.fileName.replace(/\.json$/, `-archive-${number}.json`));
      if (storeFileExists(path)) continue;
      writePrivateFile(path, JSON.stringify(records, null, 2));
      return;
    }
  }

  function merge(existing: Array<Persisted<T>>, records: readonly T[]): Array<Persisted<T>> {
    const identity = getBundleRecordIdentity().stableIdentity;
    const incoming = new Map(records.map(record => [options.keyOf(record), record]));
    const kept = existing.filter(record => !(ownRecord(record) && incoming.has(options.keyOf(record))));
    const merged = [...kept, ...[...incoming.values()].map(record => ({ ...record, connectionIdentity: identity }))];
    // The cap counts only this connection's records: another connection's
    // records in a shared bundle are never evicted (the file-size limit bounds the total by refusing the write).
    const own = merged.filter(ownRecord);
    const dropped = new Set(own.slice(0, Math.max(0, own.length - options.maxEntries)));
    return merged.filter(record => !dropped.has(record));
  }

  function strip(existing: Array<Persisted<T>>, accept = ownRecord): T[] {
    return existing.filter(accept).map(({ connectionIdentity: _identity, ...record }) => record as T);
  }

  return previewable<T, ConditionalConnectionScopedBundleStore<T>>({
    readOnly() {
      const path = resolveBundleStorePath(options.fileName, "readOnly", options.besideRulesFile);
      if (!path) return null;
      const accept = (r: Persisted<T>) => checkBundleRecordIdentity(r.connectionIdentity, options.label, "readOnly").accept;
      return storeFileExists(path) ? strip(readPersisted(path, accept), accept) : [];
    },
    read() {
      const path = resolveBundleStorePath(options.fileName, "normal", options.besideRulesFile);
      if (!path) return null;
      const key = `${path}\n${bundleRecordIdentityCacheKey()}`;
      if (cache && cache.key === key) return cache.value;
      const value = storeFileExists(path) ? strip(readPersisted(path)) : [];
      cache = { key, value };
      return value;
    },
    upsert(records) {
      write(existing => merge(existing, records));
    },
    replace(records) {
      write(existing => merge(existing.filter(record => !ownRecord(record)), records));
    },
    upsertIf(records, precondition) {
      return write(existing => (precondition(strip(existing)) ? merge(existing, records) : null));
    },
    remove(keys) {
      const drop = new Set(keys);
      write(existing => existing.filter(record => !(ownRecord(record) && drop.has(options.keyOf(record)))));
    },
    removeIf(keys, precondition) {
      const drop = new Set(keys);
      return write(existing => (precondition(strip(existing))
        ? existing.filter(record => !(ownRecord(record) && drop.has(options.keyOf(record)))) : null));
    },
    reset() {
      cache = undefined;
    },
  }, options.keyOf);
}
