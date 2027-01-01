import { statSync } from "fs";
import { dirname } from "path";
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
  /** Check the serialized replacement, including other connections, without touching the cache or writing. */
  replacementIssue(records: readonly T[]): string | undefined;
  /** Replace all of this connection's records in one write. */
  replace(records: readonly T[]): void;
  /** `remove`, but only when `precondition` holds under the bundle lock; returns whether it wrote. */
  removeIf(keys: readonly string[], precondition: (own: readonly T[]) => boolean): boolean;
}

type Persisted<T> = T & { connectionIdentity?: string };

/**
 * Which version of the store file is on disk; undefined only for genuine absence
 * (ENOENT, also a missing parent dir). Any other error (EACCES, ENOTDIR, …) throws:
 * an inaccessible store is not an empty one (`existsSync` would say false).
 * Every write replaces the file, so another process's write changes it too.
 */
export function storeFileRevision(path: string): string | undefined {
  try {
    const { ino, mtimeNs, size } = statSync(path, { bigint: true });
    return `${ino}:${mtimeNs}:${size}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

const storeFileExists = (path: string): boolean => storeFileRevision(path) !== undefined;

export function createConnectionScopedBundleStore<T extends object>(options: {
  fileName: string;
  label: string;
  maxEntries: number;
  keyOf: (record: T) => string;
  /** Keep the store in single-file rules mode as well, in the folder `<rules file>.data`. */
  besideRulesFile?: true;
  /** Rebind identity-bearing fields after ownership filtering, including on locked writes. */
  normalizeOwn?: (records: readonly T[]) => T[];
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

  function readOnlyRecord(record: Persisted<T>): boolean {
    return checkBundleRecordIdentity(record.connectionIdentity, options.label, "readOnly").accept;
  }

  function encode(next: readonly Persisted<T>[]) {
    const serialized = JSON.stringify(next, null, 2);
    const issue = Buffer.byteLength(serialized, "utf8") > MAX_JSON_INPUT_SIZE
      ? `${options.fileName} would exceed the maximum size of ${MAX_JSON_INPUT_SIZE} bytes; not written.` : undefined;
    return { serialized, issue };
  }

  function write(mutate: (existing: Array<Persisted<T>>) => Array<Persisted<T>> | null): boolean {
    const path = resolveBundleStorePath(options.fileName, "normal", options.besideRulesFile);
    if (!path) {
      throw new Error(`${options.label} require bundle storage; single-file EARVELDAJA_RULES_FILE mode is not supported.`);
    }
    const written = withBundleLock(dirname(path), () => {
      const next = mutate(storeFileExists(path) ? readPersisted(path) : []);
      if (next === null) return false;
      const { serialized, issue } = encode(next);
      if (issue) throw new Error(issue);
      writePrivateFile(path, serialized);
      return true;
    });
    cache = undefined;
    return written;
  }

  function merge(existing: Array<Persisted<T>>, records: readonly T[], mode: "upsert" | "replace" = "upsert", accept = ownRecord): Array<Persisted<T>> {
    const identity = getBundleRecordIdentity().stableIdentity;
    const incoming = new Map(records.map(record => [options.keyOf(record), record]));
    const kept = existing.filter(record => !accept(record) || mode === "upsert" && !incoming.has(options.keyOf(record)));
    const merged = [...kept, ...[...incoming.values()].map(record => ({ ...record, connectionIdentity: identity }))];
    // The cap counts only this connection's records: another connection's
    // records in a shared bundle are never evicted (the file-size limit bounds the total by refusing the write).
    const own = merged.filter(accept);
    const dropped = new Set(own.slice(0, Math.max(0, own.length - options.maxEntries)));
    return merged.filter(record => !dropped.has(record));
  }

  function strip(existing: Array<Persisted<T>>, accept = ownRecord): T[] {
    return existing.filter(accept).map(({ connectionIdentity: _identity, ...record }) => record as T);
  }

  return {
    readOnly() {
      const path = resolveBundleStorePath(options.fileName, "readOnly", options.besideRulesFile);
      if (!path) return null;
      return storeFileExists(path) ? strip(readPersisted(path, readOnlyRecord), readOnlyRecord) : [];
    },
    read() {
      const path = resolveBundleStorePath(options.fileName, "normal", options.besideRulesFile);
      if (!path) return null;
      // Another server process can write the same file: a cached read must be of the file as it is now.
      const revision = storeFileRevision(path);
      const key = `${path}\n${bundleRecordIdentityCacheKey()}\n${revision ?? ""}`;
      if (cache && cache.key === key) return cache.value;
      const value = revision !== undefined ? strip(readPersisted(path)) : [];
      cache = { key, value };
      return value;
    },
    upsert(records) {
      write(existing => merge(existing, records));
    },
    replacementIssue(records) {
      const path = resolveBundleStorePath(options.fileName, "readOnly", options.besideRulesFile);
      if (!path) return `${options.label} require bundle storage; single-file EARVELDAJA_RULES_FILE mode is not supported.`;
      const existing = storeFileExists(path) ? readPersisted(path, readOnlyRecord) : [];
      return encode(merge(existing, records, "replace", readOnlyRecord)).issue;
    },
    replace(records) {
      write(existing => merge(existing, records, "replace"));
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
  };
}
