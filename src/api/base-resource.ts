import { isDeepStrictEqual } from "node:util";
import { answerTime, HttpError, type HttpClient } from "../http-client.js";
import { appendPage, assertSamePageCount, PaginationMetadataError, UnstablePageError, validatePage, validateRequestedPage, verifyPageReset } from "./pagination.js";
import type { ApiFile, ApiResponse, PaginatedResponse } from "../types/api.js";
import { unwrapUntrustedOcr } from "../mcp-json.js";
import { isMutationIndeterminate } from "../mutation-outcome.js";
import { cache } from "./resource-cache.js";
import { log } from "../logger.js";
import { reportProgress } from "../progress.js";
import { canKeepListBase, dropListBase, isListBaseCurrent, listBase, modifiedSince, rememberListBase } from "./list-base.js";
import { resourceWriter, rikReader, type RikReader } from "./rik-write.js";
import { shareRead } from "./shared-read.js";

export { cache };

export interface ListParams {
  page?: number;
  modified_since?: string;
  // Server-side filters supported by some list endpoints (see the OpenAPI spec).
  // Not every endpoint honours every field: /journals supports the
  // date range and operation_type, while /purchase_invoices, /sale_invoices and /transactions also
  // support status / clients_id (and transactions additionally `type`). Unknown
  // query params are ignored by the API, but callers should pass only the fields
  // the target endpoint documents. start_date/end_date are inclusive bounds whose
  // meaning is per-endpoint (invoice/turnover/effective/transaction date).
  start_date?: string;
  end_date?: string;
  status?: string;
  payment_status?: string;
  clients_id?: number;
  type?: string;
  operation_type?: string;
}

/** Rows on a full list page. */
const LIST_PAGE_SIZE = 100;

function sortedListParams(params?: ListParams): string {
  return params ? Object.keys(params).sort().map(k => `${k}=${(params as Record<string, unknown>)[k]}`).join("&") : "";
}

interface StitchedList<T> { items: T[]; pages: number }

const rowIds = (rows: readonly unknown[]) => rows.map(row => (row as { id?: unknown }).id);

const isOrderedById = (rows: readonly unknown[]) => rowIds(rows).every((id, index, ids) => index === 0 || Number(ids[index - 1]) < Number(id));

/**
 * The document `read` returns, or undefined when the record has none: a 404, the live
 * API's 409 "No file found." (only that exact message) or an empty file body.
 * Any other failure propagates, so an unknown state never reads as an empty slot.
 */
export async function documentOrNone(read: () => Promise<ApiFile | undefined>): Promise<ApiFile | undefined> {
  try {
    const file = await read();
    return file && (file.name || file.contents) ? file : undefined;
  } catch (error) {
    if (error instanceof HttpError && (error.status === 404 ||
      (error.status === 409 && /^No file found\.?$/i.test(unwrapUntrustedOcr(error.upstream_detail ?? "").trim())))) return undefined;
    throw error;
  }
}

const isPast = (deadline: number) => Date.now() > deadline;

export class BaseResource<T> {
  protected readonly client: RikReader;
  protected readonly writer: ReturnType<typeof resourceWriter>;

  constructor(client: HttpClient, protected readonly basePath: string) {
    this.client = rikReader(client);
    this.writer = resourceWriter(client, basePath, prefix => this.invalidateCache(prefix));
  }

  get connectionFingerprint(): string {
    return this.client.connectionFingerprint;
  }

  get apiBaseUrl(): string {
    return this.client.apiBaseUrl;
  }

  protected cacheKey(key: string): string {
    return `${this.client.cacheNamespace}:${key}`;
  }

  /** Identical reads in flight are sent once (see `shareRead`). */
  protected shareRead<R>(key: string, start: () => Promise<R>): Promise<R> {
    return shareRead(cache, key, () => this.client.assertReadAllowed(), start);
  }

  protected invalidateCache(pattern = this.basePath): void {
    cache.invalidate(this.cacheKey(pattern));
  }

  /**
   * Force-drop this resource's list caches so the next `list()` / `listAll()`
   * re-reads from the server. Write-time duplicate guards call this right
   * before their pre-create lookup: the paged list cache lives for 120 s and
   * does not see writes made elsewhere (e-arveldaja UI, another process).
   *
   * `create()` only invalidates the cache *after* a successful POST, so a
   * create that fails with a network error never clears it and the cached
   * snapshot can still predate the ambiguous write. BookingGuard's
   * verify-then-retry calls this on journals before re-scanning to check
   * whether the ambiguous journal actually committed.
   *
   * It also drops the base of incremental refreshes, so whatever reads the list
   * next walks every page. `forPreview` keeps the base. Use it for a preview that
   * must see changes made elsewhere and reads with `reportOnly`, or before a write
   * whose every list read names a date range or leaves `reportOnly` out: `listAll`
   * uses the base only for an unfiltered `reportOnly` read, so those stay live.
   */
  invalidateListCache(options: { forPreview?: boolean } = {}): void {
    this.invalidateCache();
    if (!options.forPreview) dropListBase(this.client.cacheNamespace, this.basePath);
  }

  /** Drop only the cached `get(id)` of one record, so the next `get(id)` reads it live; list caches stay. */
  invalidateItemCache(id: number): void {
    cache.invalidateExact(this.cacheKey(`${this.basePath}:${id}`));
  }

  private listCacheKey(params?: ListParams): string {
    const { page, ...filters } = params ?? {};
    return this.cacheKey(`${this.basePath}:list:${sortedListParams(page === undefined ? filters : params)}`);
  }

  async list(params?: ListParams): Promise<PaginatedResponse<T>> {
    const requestedPage = params?.page ?? 1;
    validateRequestedPage(requestedPage);
    const cacheKey = this.listCacheKey(params);
    const cached = cache.get<PaginatedResponse<T>>(cacheKey);
    if (cached !== undefined) {
      try {
        return validatePage<T>(cached, requestedPage);
      } catch (error) {
        if (error instanceof PaginationMetadataError) {
          cache.invalidateExact(cacheKey);
        }
        throw error;
      }
    }
    return this.shareRead(cacheKey, () => this.readPage(params, requestedPage, cacheKey));
  }

  private async readPage(params: ListParams | undefined, requestedPage: number, cacheKey: string): Promise<PaginatedResponse<T>> {
    // At an exact page-size multiple RIK advertises one final empty page
    // that resets total_pages to 1. Only trust the preceding page for the
    // same connection, resource and filters, never an arbitrary page jump.
    const previous = requestedPage > 1
      ? cache.get<PaginatedResponse<T>>(this.listCacheKey({ ...params, page: requestedPage - 1 }))
        ?? (requestedPage === 2 ? cache.get<PaginatedResponse<T>>(this.listCacheKey({ ...params, page: undefined })) : undefined)
      : undefined;
    const announced = previous?.current_page === requestedPage - 1 && previous.total_pages === requestedPage
      && Array.isArray(previous.items) && previous.items.length > 0;
    try {
      return await this.fetchPage(params, requestedPage, cacheKey, announced ? requestedPage : undefined, previous ? [previous] : []);
    } catch (error) {
      if (error instanceof UnstablePageError) this.invalidateListCache();
      throw error;
    }
  }

  /** Live (cache-bypassing) page read; the validated page is written back to the per-page cache. */
  private async fetchPage(
    params: ListParams | undefined,
    requestedPage: number,
    cacheKey = this.listCacheKey(params),
    pinnedLastPage?: number,
    observed: readonly PaginatedResponse<T>[] = [],
    deadline = Infinity,
  ): Promise<PaginatedResponse<T>> {
    validateRequestedPage(requestedPage);
    const gen = cache.generation;
    const result = await this.client.get<PaginatedResponse<T>>(this.basePath, params as Record<string, string | number>);
    try {
      // A manual read may start at the terminal page, or outlive the previous
      // page's cache entry. Only the exact reset shape warrants a live probe.
      // Never replace an existing traversal pin or conflicting cached evidence.
      if (requestedPage > 1 && pinnedLastPage === undefined && observed.length === 0 &&
          result?.current_page === requestedPage && result.total_pages === 1 &&
          Array.isArray(result.items) && result.items.length === 0) {
        const page = requestedPage - 1;
        const previous = validatePage<T>(await this.client.get(this.basePath, { ...params, page }), page);
        if (previous.total_pages === requestedPage && previous.items.length > 0) pinnedLastPage = requestedPage;
      }
      const validated = validatePage<T>(result, requestedPage, pinnedLastPage);
      // An empty final page with a reset count can also mean a deletion
      // shifted a row across any earlier boundary. Check the entire walk,
      // or the preceding page for a single manual request, before caching.
      if (requestedPage > 1 && result.total_pages === 1 && validated.items.length === 0) {
        await verifyPageReset(observed, requestedPage, page => this.client.get(this.basePath, { ...params, page }), deadline);
      }
      cache.setIfSameGeneration(cacheKey, validated, gen, 120);
      return validated;
    } catch (error) {
      if (error instanceof PaginationMetadataError) {
        cache.invalidateExact(cacheKey);
      }
      throw error;
    }
  }

  /**
   * Cached aggregate `listAll()` — reads from memory for up to `ttlSeconds`
   * before walking pages again. Use this from tools that do client-side
   * filtering / pagination to avoid re-walking the whole dataset on every
   * filtered call.
   *
   * **Cache key is keyed only on `basePath` — it does NOT vary with filter
   * params.** Do not use this for filtered queries; pass the full list through
   * your own filter layer.
   *
   * **Invalidation**: the key (`${basePath}:listAll`) starts with `basePath`,
   * so `invalidateCache()` (which does a prefix-delete on `basePath`) clears
   * it together with the per-page cache on any mutation, and a connection
   * switch clears everything via `cache.invalidate()` with no pattern. Any
   * cross-namespace mutation (e.g. `TransactionsApi.confirm` creating a
   * journal) must call `this.invalidateCache("/journals")` explicitly.
   */
  async listAllCached(ttlSeconds = 60): Promise<T[]> {
    const cacheKey = this.cacheKey(`${this.basePath}:listAll`);
    const cached = cache.get<T[]>(cacheKey);
    if (cached) return cached;
    const gen = cache.generation;
    const result = await this.listAll();
    cache.setIfSameGeneration(cacheKey, result, gen, ttlSeconds);
    return result;
  }

  /**
   * Walk every page and return the stitched rows. Pages are always fetched
   * live (the per-page `list()` cache is bypassed) so one result never mixes
   * pages cached at different times, where a row that shifted across a page
   * boundary could be missed. The stitched result is cached as a whole under
   * `${basePath}:listAll:<params>` (a `basePath` prefix, so
   * `invalidateCache()` / `invalidateListCache()` clear it with the pages);
   * a cached result is reused only while it fits the caller's caps.
   *
   * `reportOnly`: the caller only reports or previews. Its unfiltered read may
   * then be refreshed from its last full walk (`refreshList`); a full walk for
   * it reads page 1 again to prove itself a base for that. A read that a
   * write relies on never sets it, and never gets a refreshed list: those are
   * cached under a key of their own.
   */
  async listAll(
    params: Omit<ListParams, "page"> & { reportOnly?: boolean } = {}, maxPages = 200, maxItems = 50_000,
  ): Promise<T[]> {
    const { reportOnly, ...filters } = params;
    const filterKey = sortedListParams(filters);
    const stitchedKey = this.cacheKey(`${this.basePath}:listAll:${filterKey}`);
    const fits = (list?: StitchedList<T>): list is StitchedList<T> =>
      list !== undefined && list.pages <= maxPages && list.items.length <= maxItems;
    const stitched = cache.get<StitchedList<T>>(stitchedKey);
    if (fits(stitched)) return [...stitched.items];
    const deadline = Date.now() + 300_000;
    const forBase = reportOnly === true && filterKey === "";
    if (forBase) {
      const refreshedKey = this.cacheKey(`${this.basePath}:refreshed`);
      const refreshed = cache.get<StitchedList<T>>(refreshedKey)
        ?? await this.shareRead(refreshedKey, () => this.refreshList(refreshedKey, deadline));
      if (fits(refreshed)) return [...refreshed.items];
    }
    // The caps are part of the key: they decide whether the walk succeeds.
    const items = await this.shareRead(`${stitchedKey}|${maxPages}|${maxItems}|${forBase}`,
      () => this.walkAll(filters, maxPages, maxItems, stitchedKey, deadline, forBase));
    return [...items];
  }

  /**
   * The list as the last full walk plus the rows modified since. Undefined, so
   * that the caller walks every page, when there is no usable base, when it
   * would save little, or when anything at all does not add up.
   */
  private async refreshList(refreshedKey: string, deadline: number): Promise<StitchedList<T> | undefined> {
    const base = listBase<T & { id?: unknown }>(this.client.cacheNamespace, this.basePath);
    if (!base) return undefined;
    const gen = cache.generation;
    const giveUp = (reason: string) => {
      log("info", `${this.basePath}: reading every page, not only the changes: ${reason}`);
      return undefined;
    };
    try {
      const modified_since = modifiedSince(base);
      const modified: T[] = [];
      const seenIds = new Set<string>();
      const observed: PaginatedResponse<T>[] = [];
      let pages = 1;
      for (let page = 1; page <= pages; page++) {
        if (isPast(deadline)) return giveUp("out of time");
        const params = { modified_since, page };
        const response = await this.fetchPage(params, page, this.listCacheKey(params), observed[0]?.total_pages, observed, deadline);
        if (page === 1) {
          if (!isListBaseCurrent(base, answerTime(response))) return giveUp("the last full read is too old, or the answer has no time");
          if (response.total_pages * 2 > base.pages) return giveUp(`${response.total_pages} pages changed`);
          pages = response.total_pages;
        }
        observed.push(response);
        appendPage(response, pages, seenIds, modified);
      }
      const rows = new Map<unknown, T>();
      for (const row of [...base.rows, ...modified] as Array<T & { id?: unknown }>) {
        if (typeof row.id !== "number") return giveUp("a row without an id");
        rows.set(row.id, row);
      }
      // A deleted row is not among the modified ones; only the row count shows it. At an exact
      // multiple of the page size the last page is RIK's empty extra one: compare the page before it.
      // The order is compared too: a new row that is not at the end of the list could not be checked here.
      const items = [...rows.values()];
      const lastPage = Math.floor(rows.size / LIST_PAGE_SIZE) + 1;
      const lastFull = rows.size % LIST_PAGE_SIZE === 0;
      const page = lastFull ? lastPage - 1 : lastPage;
      const last = await this.fetchPage({ page }, page, undefined, undefined, [], deadline);
      if (last.total_pages !== lastPage || !isDeepStrictEqual(items.slice((page - 1) * LIST_PAGE_SIZE), last.items) ||
        (lastFull && (await this.readPageIds(lastPage))?.length !== 0)) return giveUp("the row count or the last rows differ");
      const refreshed = { items, pages: lastPage };
      cache.setIfSameGeneration(refreshedKey, refreshed, gen, 120);
      return refreshed;
    } catch (error) {
      // The full walk meets the same failure again if it was not about the refresh.
      return giveUp(error instanceof HttpError ? `HTTP ${error.status}` : error instanceof Error ? error.name : "unknown error");
    }
  }

  /** The row ids of a page as it is now; undefined when it cannot be read. */
  private async readPageIds(page: number): Promise<unknown[] | undefined> {
    try {
      return rowIds((await this.client.get<PaginatedResponse<T>>(this.basePath, { page })).items);
    } catch {
      return undefined;
    }
  }

  private async walkAll(
    params: Omit<ListParams, "page">, maxPages: number, maxItems: number, stitchedKey: string, deadline: number, forBase: boolean,
  ): Promise<T[]> {
    try {
      return await this.walkPages(params, maxPages, maxItems, stitchedKey, deadline, forBase);
    } catch (error) {
      // The first walk has already invalidated its pages. Start at page one
      // once, sharing the deadline. Never accept a second unstable snapshot.
      if (!(error instanceof UnstablePageError)) throw error;
      return this.walkPages(params, maxPages, maxItems, stitchedKey, deadline, forBase);
    }
  }

  /**
   * Reads page 1, then the last page down to page 2. A row deleted elsewhere during the walk moves
   * the later ones up a place. Read upwards, the first row of the next page would be missed without a
   * trace; read downwards, a row that moves into a page still to be read has been read already, and the
   * repeated ID restarts the walk. What no repeat shows, at most one more read at the end does:
   * - a list that can gain a row in the middle (a filter it starts to match; or not ordered by ID), 3 pages
   *   or more: the last page again. Its first row changes when a row entered or left before it.
   * - a report's base, or an empty last page (a multiple of 100 rows; it has no row to repeat): page 1 again.
   * An unfiltered list ordered by ID only gains rows at its end, which hides none.
   * Known gaps, accepted to save requests: a row of page 1 deleted before the last page is read
   * when page 1 is not read again, and a row entering and another leaving that cancel out on the page read again.
   */
  private async walkPages(
    params: Omit<ListParams, "page">, maxPages: number, maxItems: number,
    stitchedKey: string, deadline: number, forBase: boolean,
  ): Promise<T[]> {
    const gen = cache.generation;
    const allItems: T[] = [];
    const observed: PaginatedResponse<T>[] = [];
    let loaded = 0;
    let totalPages = 1;
    let provenBase = false;

    try {
      for (let read = 0; read < totalPages; read++) {
        const page = read === 0 ? 1 : totalPages + 1 - read;
        if (isPast(deadline)) {
          throw new Error(
            `${this.basePath}: pagination timed out after 5 minutes (${loaded} items loaded from ${read} pages). ` +
            `Use date filters to narrow the query.`
          );
        }
        const pageParams = { ...params, page };
        const response = await this.fetchPage(pageParams, page, this.listCacheKey(pageParams), observed[0]?.total_pages, [], deadline);
        observed.push(response);
        if (read === 0) totalPages = response.total_pages;
        assertSamePageCount(response, totalPages);
        loaded += response.items.length;
        if (loaded > maxItems) {
          throw new Error(
            `${this.basePath}: item count (${loaded}) exceeds limit of ${maxItems}. ` +
            `Use date filters to narrow the query.`
          );
        }
        if (totalPages > maxPages) {
          throw new Error(
            `Data exceeds ${maxPages} pages (${loaded} items loaded). ` +
            `Use date filters to narrow the query.`
          );
        }
        if (totalPages > 1) {
          if (read === 0) log("info", `${this.basePath}: fetching ${totalPages} pages...`);
          await reportProgress(read, totalPages);
        }
      }
      const seenIds = new Set<string>();
      for (const response of [...observed].sort((a, b) => a.current_page - b.current_page)) {
        appendPage(response, totalPages, seenIds, allItems, observed[0]!.total_items);
      }
      const base = forBase && canKeepListBase(this.basePath, totalPages);
      if (!base && totalPages > 2 && (Object.values(params).some(value => value !== undefined) || !isOrderedById(allItems))) {
        const lastNow = validatePage<T>(await this.client.get(this.basePath, { ...params, page: totalPages }), totalPages, totalPages);
        if (rowIds(lastNow.items)[0] !== rowIds(observed[1]!.items)[0]) throw new UnstablePageError(totalPages, "its first row changed during the walk");
      } else if (totalPages > 1 && observed[1]!.items.length === 0) {
        await verifyPageReset(observed.slice(0, 1), totalPages, page => this.client.get(this.basePath, { ...params, page }), deadline);
        provenBase = forBase;
      } else if (base) {
        const firstNow = await this.readPageIds(1);
        provenBase = firstNow !== undefined;
        if (firstNow && !isDeepStrictEqual(firstNow, rowIds(observed[0]!.items))) throw new UnstablePageError(1, "its rows changed during the walk");
      }
    } catch (error) {
      if (error instanceof PaginationMetadataError) {
        this.invalidateListCache();
      }
      throw error;
    }

    cache.setIfSameGeneration(stitchedKey, { items: [...allItems], pages: totalPages }, gen, 120);
    if (provenBase) rememberListBase(this.client.cacheNamespace, this.basePath, allItems, totalPages, answerTime(observed[0]), gen);
    return allItems;
  }

  async get(id: number): Promise<T> {
    const cacheKey = this.cacheKey(`${this.basePath}:${id}`);
    const cached = cache.get<T>(cacheKey);
    if (cached) return cached;

    const gen = cache.generation;
    const result = await this.client.get<T>(`${this.basePath}/${id}`);
    cache.setIfSameGeneration(cacheKey, result, gen, 120);
    return result;
  }

  async create(data: Partial<T>): Promise<ApiResponse> {
    return this.writer.write({ action: "create", body: data });
  }

  async update(id: number, data: Partial<T>): Promise<ApiResponse> {
    return this.writer.write({ action: "update", id, body: data });
  }

  async delete(id: number): Promise<ApiResponse> {
    return this.writer.write({ action: "delete", id });
  }

  // === User-uploaded source document (document_user) ===
  // Supported by purchase_invoices, sale_invoices, journals, and transactions
  // (PUT to upload/replace, GET to read back, DELETE to remove). Calling these
  // on a resource whose API has no /{id}/document_user endpoint returns a 404 —
  // only the document-capable resources are wired to tools.

  async getDocument(id: number): Promise<ApiFile> {
    return this.client.get<ApiFile>(`${this.basePath}/${id}/document_user`);
  }

  /**
   * Uploads or replaces the document. When the answer is lost, the record is read
   * back: the same file is a success, and any other file (it may be someone else's)
   * or a failed read leaves the outcome unknown. After a dropped connection an empty
   * slot is filled once more.
   */
  async uploadDocument(id: number, name: string, contents: string): Promise<ApiResponse> {
    const upload = () => this.writer.write({ action: "upload", id, body: { name, contents } });
    try {
      return await upload();
    } catch (error) {
      if (!isMutationIndeterminate(error)) throw error;
      try {
        const stored = await documentOrNone(() => this.getDocument(id));
        if (!stored && error.cause.status === "network") return await upload();
        if (stored && Buffer.from(stored.contents ?? "", "base64").equals(Buffer.from(contents, "base64"))) return { code: 200, messages: [] };
      } catch { /* The first upload can still arrive: its unknown outcome stands. */ }
      throw error;
    }
  }

  async deleteDocument(id: number): Promise<ApiResponse> {
    return this.writer.write({ action: "deleteDocument", id });
  }

  // restore/reactivate is only supported by clients and products — implemented in those subclasses
}
