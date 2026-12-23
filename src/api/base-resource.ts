import type { HttpClient } from "../http-client.js";
import { appendPage, PaginationMetadataError, UnstablePageError, validatePage, validateRequestedPage, verifyPageReset } from "./pagination.js";
import type { ApiFile, ApiResponse, PaginatedResponse } from "../types/api.js";
import { cache } from "./resource-cache.js";
import { log } from "../logger.js";
import { reportProgress } from "../progress.js";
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

function sortedListParams(params?: ListParams): string {
  return params ? Object.keys(params).sort().map(k => `${k}=${(params as Record<string, unknown>)[k]}`).join("&") : "";
}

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
   */
  invalidateListCache(): void {
    this.invalidateCache();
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
   */
  async listAll(params?: Omit<ListParams, "page">, maxPages = 200, maxItems = 50_000): Promise<T[]> {
    const stitchedKey = this.cacheKey(`${this.basePath}:listAll:${sortedListParams(params)}`);
    const stitched = cache.get<{ items: T[]; pages: number }>(stitchedKey);
    if (stitched !== undefined && stitched.pages <= maxPages && stitched.items.length <= maxItems) {
      return [...stitched.items];
    }
    // The caps are part of the key: they decide whether the walk succeeds.
    const items = await this.shareRead(`${stitchedKey}|${maxPages}|${maxItems}`, () => this.walkAll(params, maxPages, maxItems, stitchedKey));
    return [...items];
  }

  private async walkAll(
    params: Omit<ListParams, "page"> | undefined, maxPages: number, maxItems: number, stitchedKey: string,
  ): Promise<T[]> {
    const deadline = Date.now() + 300_000;
    try {
      return await this.walkPages(params, maxPages, maxItems, stitchedKey, deadline);
    } catch (error) {
      // The first walk has already invalidated its pages. Start at page one
      // once, sharing the deadline. Never accept a second unstable snapshot.
      if (!(error instanceof UnstablePageError)) throw error;
      return this.walkPages(params, maxPages, maxItems, stitchedKey, deadline);
    }
  }

  private async walkPages(
    params: Omit<ListParams, "page"> | undefined, maxPages: number, maxItems: number,
    stitchedKey: string, deadline: number,
  ): Promise<T[]> {
    const gen = cache.generation;
    const allItems: T[] = [];
    const seenIds = new Set<string>();
    let page = 1;
    let totalPages = 1;
    let pinnedTotalPages: number | undefined;
    const observed: PaginatedResponse<T>[] = [];
    let pinnedTotalItems: number | undefined;

    try {
      do {
        if (Date.now() > deadline) {
          throw new Error(
            `${this.basePath}: pagination timed out after 5 minutes (${allItems.length} items loaded from ${page - 1} pages). ` +
            `Use date filters to narrow the query.`
          );
        }
        if (page > maxPages) {
          throw new Error(
            `Data exceeds ${maxPages} pages (${allItems.length} items loaded). ` +
            `Use date filters to narrow the query.`
          );
        }
        const pageParams = { ...params, page };
        const response = await this.fetchPage(pageParams, page, this.listCacheKey(pageParams), pinnedTotalPages, observed, deadline);
        observed.push(response);
        pinnedTotalPages ??= response.total_pages;
        pinnedTotalItems ??= response.total_items;
        appendPage(response, pinnedTotalPages, seenIds, allItems, pinnedTotalItems);
        if (allItems.length > maxItems) {
          throw new Error(
            `${this.basePath}: item count (${allItems.length}) exceeds limit of ${maxItems}. ` +
            `Use date filters to narrow the query.`
          );
        }
        totalPages = response.total_pages;
        if (totalPages > 1 && page === 1) {
          log("info", `${this.basePath}: fetching ${totalPages} pages...`);
        }
        if (totalPages > 1) {
          await reportProgress(page - 1, totalPages);
        }
        page++;
      } while (page <= totalPages);
    } catch (error) {
      if (error instanceof PaginationMetadataError) {
        this.invalidateCache();
      }
      throw error;
    }

    cache.setIfSameGeneration(stitchedKey, { items: [...allItems], pages: totalPages }, gen, 120);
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

  async uploadDocument(id: number, name: string, contents: string): Promise<ApiResponse> {
    return this.writer.write({ action: "upload", id, body: { name, contents } });
  }

  async deleteDocument(id: number): Promise<ApiResponse> {
    return this.writer.write({ action: "deleteDocument", id });
  }

  // restore/reactivate is only supported by clients and products — implemented in those subclasses
}
