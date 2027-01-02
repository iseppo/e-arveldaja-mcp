import { describe, it, expect, beforeEach, vi } from "vitest";
import { BaseResource, cache } from "./base-resource.js";
import type { PaginatedResponse, ApiResponse } from "../types/api.js";
import { HttpError, type HttpClient } from "../http-client.js";
import { MutationIndeterminateError, classifyMutationFailure } from "../mutation-outcome.js";
import { reportProgress } from "../progress.js";
import { ClientsApi } from "./clients.api.js";
import { ProductsApi } from "./products.api.js";
import { JournalsApi } from "./journals.api.js";
import { TransactionsApi } from "./transactions.api.js";
import { SaleInvoicesApi } from "./sale-invoices.api.js";
import { PurchaseInvoicesApi } from "./purchase-invoices.api.js";

// Mock logger and progress so tests don't write to stderr or fail on missing context
vi.mock("../logger.js", () => ({ log: vi.fn() }));
vi.mock("../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));

type Item = { id: number; name: string };

function makeClient(namespace = "connection:0"): HttpClient {
  return {
    cacheNamespace: namespace,
    connectionFingerprint: "test-connection-fingerprint",
    get: vi.fn(),
    post: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
    request: vi.fn(),
  } as unknown as HttpClient;
}

function paginated(items: Item[], page = 1, totalPages = 1): PaginatedResponse<Item> {
  return { current_page: page, total_pages: totalPages, items };
}

function apiResponse(): ApiResponse {
  return { code: 200, messages: [] };
}

function pageCacheKey(page: number): string {
  return `connection:0:/items:list:page=${String(page)}`;
}

const paginationSentinels = {
  "connection:0:/items:list:": "default-page",
  "connection:0:/items:list:page=1": "page-one",
  "connection:0:/items:list:page=10": "page-ten",
  "connection:0:/items:listAll": "aggregate",
  "connection:0:/products:list:": "products",
  "connection:1:/items:list:page=2": "other-connection",
} as const;

function seedPaginationSentinels(except?: string): void {
  for (const [key, value] of Object.entries(paginationSentinels)) {
    if (key !== except) cache.set(key, value);
  }
}

function expectPaginationSentinels(except?: string): void {
  for (const [key, value] of Object.entries(paginationSentinels)) {
    if (key !== except) expect(cache.get(key)).toBe(value);
  }
}

describe("BaseResource", () => {
  beforeEach(() => {
    cache.invalidate(); // clear all entries between tests
    vi.mocked(reportProgress).mockReset().mockResolvedValue(undefined);
  });

  it("H06-A exposes the client connection fingerprint", () => {
    expect(new BaseResource<Item>(makeClient(), "/items").connectionFingerprint)
      .toBe("test-connection-fingerprint");
  });

  // ── list() caching ────────────────────────────────────────────────────────

  describe("list()", () => {
    it("returns data from API on first call", async () => {
      const client = makeClient();
      const resource = new BaseResource<Item>(client, "/items");
      const page = paginated([{ id: 1, name: "a" }]);
      vi.mocked(client.get).mockResolvedValueOnce(page);

      const result = await resource.list();
      expect(result).toEqual(page);
      expect(client.get).toHaveBeenCalledTimes(1);
    });

    it("returns cached result on second call without hitting API again", async () => {
      const client = makeClient();
      const resource = new BaseResource<Item>(client, "/items");
      const page = paginated([{ id: 1, name: "a" }]);
      vi.mocked(client.get).mockResolvedValueOnce(page);

      await resource.list();
      const second = await resource.list();

      expect(second).toEqual(page);
      expect(client.get).toHaveBeenCalledTimes(1); // not called again
    });

    it("caches different param combinations separately", async () => {
      const client = makeClient();
      const resource = new BaseResource<Item>(client, "/items");
      const page1 = paginated([{ id: 1, name: "a" }]);
      const page2 = paginated([{ id: 2, name: "b" }], 2, 2);
      vi.mocked(client.get).mockResolvedValueOnce(page1).mockResolvedValueOnce(page2);

      const r1 = await resource.list({ page: 1 });
      const r2 = await resource.list({ page: 2 });

      expect(r1.items[0].id).toBe(1);
      expect(r2.items[0].id).toBe(2);
      expect(client.get).toHaveBeenCalledTimes(2);

      // Both are now cached
      const r1Again = await resource.list({ page: 1 });
      expect(r1Again.items[0].id).toBe(1);
      expect(client.get).toHaveBeenCalledTimes(2);
    });
  });

  describe("M02 page validation", () => {
    const responseCases = [
      {
        label: "null response",
        requestedPage: 2,
        response: null,
        message: "Pagination page 2: response must be a non-null object; received null",
      },
      {
        label: "primitive response",
        requestedPage: 2,
        response: 7,
        message: "Pagination page 2: response must be a non-null object; received 7",
      },
      {
        label: "array response",
        requestedPage: 2,
        response: [],
        message: "Pagination page 2: response must be a non-null object; received []",
      },
      {
        label: "missing items",
        requestedPage: 2,
        response: { current_page: 2, total_pages: 2 },
        message: "Pagination page 2: items must be an array; received undefined",
      },
      {
        label: "non-array items",
        requestedPage: 2,
        response: { current_page: 2, total_pages: 2, items: "not-an-array" },
        message: "Pagination page 2: items must be an array; received \"not-an-array\"",
      },
      {
        label: "mismatched current page",
        requestedPage: 2,
        response: { current_page: 1, total_pages: 2, items: [] },
        message: "Pagination page 2: current_page must equal requested page 2; received 1",
      },
      {
        label: "noninteger current page",
        requestedPage: 2,
        response: { current_page: 2.5, total_pages: 3, items: [] },
        message: "Pagination page 2: current_page must equal requested page 2; received 2.5",
      },
      {
        label: "zero total pages",
        requestedPage: 1,
        response: { current_page: 1, total_pages: 0, items: [] },
        message: "Pagination page 1: total_pages must be a positive integer at least 1; received 0",
      },
      {
        label: "total pages below requested page",
        requestedPage: 2,
        response: { current_page: 2, total_pages: 1, items: [] },
        message: "Pagination page 2: total_pages must be a positive integer at least 2; received 1",
      },
      {
        label: "fractional total pages",
        requestedPage: 2,
        response: { current_page: 2, total_pages: 2.5, items: [] },
        message: "Pagination page 2: total_pages must be a positive integer at least 2; received 2.5",
      },
      {
        label: "NaN total pages",
        requestedPage: 2,
        response: { current_page: 2, total_pages: Number.NaN, items: [] },
        message: "Pagination page 2: total_pages must be a positive integer at least 2; received NaN",
      },
      {
        label: "infinite total pages",
        requestedPage: 2,
        response: { current_page: 2, total_pages: Number.POSITIVE_INFINITY, items: [] },
        message: "Pagination page 2: total_pages must be a positive integer at least 2; received Infinity",
      },
    ] as const;

    it.each(responseCases)(
      "M02 rejects a fresh $label and removes only its exact cache key",
      async ({ requestedPage, response, message }) => {
        const client = makeClient();
        const resource = new BaseResource<Item>(client, "/items");
        const exactKey = pageCacheKey(requestedPage);
        seedPaginationSentinels(exactKey);
        vi.mocked(client.get).mockResolvedValueOnce(response as PaginatedResponse<Item>);

        const thrown = await resource.list({ page: requestedPage }).catch(error => error);

        expect(thrown).toBeInstanceOf(Error);
        expect(thrown.constructor.name).toBe("PaginationMetadataError");
        expect(thrown.message).toBe(message);
        expect(client.get).toHaveBeenCalledTimes(1);
        expect(cache.get(exactKey)).toBeUndefined();
        expectPaginationSentinels(exactKey);
      },
    );

    it.each(responseCases)(
      "M02 rejects a cached $label and removes only its exact cache key",
      async ({ requestedPage, response, message }) => {
        const client = makeClient();
        const resource = new BaseResource<Item>(client, "/items");
        const exactKey = pageCacheKey(requestedPage);
        seedPaginationSentinels(exactKey);
        cache.set(exactKey, response);

        const thrown = await resource.list({ page: requestedPage }).catch(error => error);

        expect(thrown).toBeInstanceOf(Error);
        expect(thrown.constructor.name).toBe("PaginationMetadataError");
        expect(thrown.message).toBe(message);
        expect(client.get).not.toHaveBeenCalled();
        expect(cache.get(exactKey)).toBeUndefined();
        expectPaginationSentinels(exactKey);
      },
    );

    it.each([
      [0, "Pagination page 0: requested page must be a positive integer; received 0"],
      [-1, "Pagination page -1: requested page must be a positive integer; received -1"],
      [1.5, "Pagination page 1.5: requested page must be a positive integer; received 1.5"],
      [Number.NaN, "Pagination page NaN: requested page must be a positive integer; received NaN"],
      [Number.POSITIVE_INFINITY, "Pagination page Infinity: requested page must be a positive integer; received Infinity"],
    ] as const)("M02 rejects requested page %s before cache or transport access", async (requestedPage, message) => {
      const client = makeClient();
      const resource = new BaseResource<Item>(client, "/items");
      const exactKey = pageCacheKey(requestedPage);
      seedPaginationSentinels(exactKey);
      const generation = cache.generation;
      const cacheGetSpy = vi.spyOn(cache, "get");

      const thrown = await resource.list({ page: requestedPage }).catch(error => error);

      expect(thrown).toBeInstanceOf(Error);
      expect(thrown.constructor.name).toBe("PaginationMetadataError");
      expect(thrown.message).toBe(message);
      expect(client.get).not.toHaveBeenCalled();
      expect(cache.generation).toBe(generation);
      expect(cacheGetSpy).not.toHaveBeenCalled();
      cacheGetSpy.mockRestore();
      expect(cache.get(exactKey)).toBeUndefined();
      expectPaginationSentinels(exactKey);
    });
  });

  // ── get() caching ─────────────────────────────────────────────────────────

  describe("get()", () => {
    it("fetches from API on first call", async () => {
      const client = makeClient();
      const resource = new BaseResource<Item>(client, "/items");
      const item: Item = { id: 42, name: "thing" };
      vi.mocked(client.get).mockResolvedValueOnce(item);

      const result = await resource.get(42);
      expect(result).toEqual(item);
      expect(client.get).toHaveBeenCalledWith("/items/42");
    });

    it("returns cached result on second call", async () => {
      const client = makeClient();
      const resource = new BaseResource<Item>(client, "/items");
      const item: Item = { id: 42, name: "thing" };
      vi.mocked(client.get).mockResolvedValueOnce(item);

      await resource.get(42);
      const second = await resource.get(42);

      expect(second).toEqual(item);
      expect(client.get).toHaveBeenCalledTimes(1);
    });

    it("caches different IDs independently", async () => {
      const client = makeClient();
      const resource = new BaseResource<Item>(client, "/items");
      vi.mocked(client.get)
        .mockResolvedValueOnce({ id: 1, name: "one" })
        .mockResolvedValueOnce({ id: 2, name: "two" });

      await resource.get(1);
      await resource.get(2);

      const r1 = await resource.get(1);
      const r2 = await resource.get(2);

      expect(r1).toEqual({ id: 1, name: "one" });
      expect(r2).toEqual({ id: 2, name: "two" });
      expect(client.get).toHaveBeenCalledTimes(2); // not 4
    });
  });

  // ── create() / update() / delete() cache invalidation ────────────────────

  describe("create()", () => {
    it("invalidates cache before making API call", async () => {
      const client = makeClient();
      const resource = new BaseResource<Item>(client, "/items");

      // Prime the cache
      vi.mocked(client.get).mockResolvedValueOnce(paginated([{ id: 1, name: "a" }]));
      await resource.list();
      expect(client.get).toHaveBeenCalledTimes(1);

      // create should clear the cache
      vi.mocked(client.post).mockResolvedValueOnce(apiResponse());
      await resource.create({ name: "b" });

      // Next list() must hit the API again
      vi.mocked(client.get).mockResolvedValueOnce(paginated([{ id: 1, name: "a" }, { id: 2, name: "b" }]));
      await resource.list();
      expect(client.get).toHaveBeenCalledTimes(2);
    });
  });

  describe("update()", () => {
    it("invalidates cache before making API call", async () => {
      const client = makeClient();
      const resource = new BaseResource<Item>(client, "/items");

      vi.mocked(client.get)
        .mockResolvedValueOnce({ id: 5, name: "old" })
        .mockResolvedValueOnce({ id: 5, name: "new" });
      await resource.get(5);

      vi.mocked(client.patch).mockResolvedValueOnce(apiResponse());
      await resource.update(5, { name: "new" });

      // Cache was cleared — next get hits API
      await resource.get(5);
      expect(client.get).toHaveBeenCalledTimes(2);
    });
  });

  describe("delete()", () => {
    it("invalidates cache before making API call", async () => {
      const client = makeClient();
      const resource = new BaseResource<Item>(client, "/items");

      vi.mocked(client.get)
        .mockResolvedValueOnce(paginated([{ id: 3, name: "x" }]))
        .mockResolvedValueOnce(paginated([]));
      await resource.list();

      vi.mocked(client.delete).mockResolvedValueOnce(apiResponse());
      await resource.delete(3);

      await resource.list();
      expect(client.get).toHaveBeenCalledTimes(2);
    });
  });

  // ── document_user (getDocument / uploadDocument / deleteDocument) ─────────

  describe("document_user methods", () => {
    it("uploadDocument PUTs {name, contents} and invalidates the cache", async () => {
      const client = makeClient();
      (client as unknown as { request: ReturnType<typeof vi.fn> }).request = vi.fn().mockResolvedValue(apiResponse());
      const resource = new BaseResource<Item>(client, "/transactions");

      // Prime the cache, then upload should clear it.
      vi.mocked(client.get).mockResolvedValueOnce({ id: 9, name: "x" });
      await resource.get(9);
      expect(client.get).toHaveBeenCalledTimes(1);

      await resource.uploadDocument(9, "scan.png", "Zm9v");
      expect((client as unknown as { request: ReturnType<typeof vi.fn> }).request).toHaveBeenCalledWith(
        "/transactions/9/document_user",
        { method: "PUT", body: { name: "scan.png", contents: "Zm9v" } },
      );

      // Cache cleared — next get hits the API again.
      vi.mocked(client.get).mockResolvedValueOnce({ id: 9, name: "x" });
      await resource.get(9);
      expect(client.get).toHaveBeenCalledTimes(2);
    });

    it("deleteDocument DELETEs the document_user path and invalidates the cache", async () => {
      const client = makeClient();
      const resource = new BaseResource<Item>(client, "/sale_invoices");

      vi.mocked(client.get).mockResolvedValueOnce({ id: 4, name: "y" });
      await resource.get(4);

      vi.mocked(client.delete).mockResolvedValueOnce(apiResponse());
      await resource.deleteDocument(4);
      expect(client.delete).toHaveBeenCalledWith("/sale_invoices/4/document_user");

      vi.mocked(client.get).mockResolvedValueOnce({ id: 4, name: "y" });
      await resource.get(4);
      expect(client.get).toHaveBeenCalledTimes(2);
    });
  });

  // ── listAll() pagination ──────────────────────────────────────────────────

  describe("listAll()", () => {
    it("returns all items from a single page", async () => {
      const client = makeClient();
      const resource = new BaseResource<Item>(client, "/items");
      vi.mocked(client.get).mockResolvedValueOnce(paginated([{ id: 1, name: "a" }], 1, 1));

      const items = await resource.listAll();
      expect(items).toEqual([{ id: 1, name: "a" }]);
      expect(client.get).toHaveBeenCalledTimes(1);
    });

    it("fetches all pages and concatenates items when total_pages > 1", async () => {
      const client = makeClient();
      const resource = new BaseResource<Item>(client, "/items");

      vi.mocked(client.get)
        .mockResolvedValueOnce(paginated([{ id: 1, name: "a" }], 1, 3))
        .mockResolvedValueOnce(paginated([{ id: 3, name: "c" }], 3, 3))
        .mockResolvedValueOnce(paginated([{ id: 2, name: "b" }], 2, 3));

      const items = await resource.listAll();
      expect(items).toEqual([
        { id: 1, name: "a" },
        { id: 2, name: "b" },
        { id: 3, name: "c" },
      ]);
      expect(client.get).toHaveBeenCalledTimes(3);
    });

    /** A server of 100-row pages that, like RIK, announces one page too many at a multiple of 100 and serves it empty with total_pages 1. */
    function pagedServer(count: number, afterRead = 0, change: (rows: Item[]) => void = () => undefined) {
      const client = makeClient();
      const rows: Item[] = Array.from({ length: count }, (_, index) => ({ id: index + 1, name: "row" }));
      const pages: number[] = [];
      vi.mocked(client.get).mockImplementation(async (_path, params) => {
        const page = Number(params?.page);
        const items = rows.slice((page - 1) * 100, page * 100);
        pages.push(page);
        const answer = paginated(items, page, items.length || page === 1 ? Math.floor(rows.length / 100) + 1 : 1);
        if (pages.length === afterRead) change(rows);
        return answer;
      });
      return { resource: new BaseResource<Item>(client, "/items"), rows, pages };
    }

    it.each([
      [0, [1]], [99, [1]], [101, [1, 2]], [250, [1, 3, 2]], [350, [1, 4, 3, 2]],
      // At a multiple of 100 page 1 is read again at the end.
      [100, [1, 2, 1]], [300, [1, 4, 3, 2, 1]],
    ])("reads %i unchanged rows completely, in order, with one request a page", async (count, expected) => {
      const { resource, rows, pages } = pagedServer(count);
      expect(await resource.listAll()).toEqual(rows);
      expect(pages).toEqual(expected);
    });

    it.each([150, 201, 250, 300, 350, 400])("misses no other row when one of %i is deleted at any point of the walk, also when another is added", async count => {
      const multiple = count % 100 === 0;
      const reads = Math.floor(count / 100) + 1 + (multiple ? 1 : 0);
      for (let afterRead = 1; afterRead <= reads; afterRead++) {
        for (const deleted of [0, 99, 100, 199, 200, 299, count - 1].filter(index => index < count)) {
          for (const added of [0, 1]) {
            // The known gap: a row of page 1 goes before the last page is read.
            if (!multiple && deleted < 100 && afterRead === 1) continue;
            cache.invalidate();
            const { resource, rows } = pagedServer(count, afterRead, list => {
              list.splice(deleted, 1);
              if (added) list.push({ id: count + 1, name: "new" });
            });
            const ids = new Set((await resource.listAll()).map(row => row.id));
            expect(rows.filter(row => row.id <= count && !ids.has(row.id)), `deleted ${deleted} after read ${afterRead}, added ${added}`).toEqual([]);
          }
        }
      }
    });

    describe("rows that come and go at random during a walk", () => {
      /** Repeatable random numbers (mulberry32). */
      const random = (seed: number) => (below: number) => {
        seed = (seed + 0x6D2B79F5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return Math.floor(((t ^ (t >>> 14)) >>> 0) / 4294967296 * below);
      };

      it.each([["filtered", { status: "CONFIRMED" }], ["unfiltered", {}]] as const)("misses no row that was there all along: %s list", async (kind, filters) => {
        const next = random(kind === "filtered" ? 1 : 2);
        const hidden: string[] = [];
        for (let walk = 0; walk < 300; walk++) {
          cache.invalidate();
          const count = [201, 250, 300, 349, 350, 400][next(6)]!;
          const afterRead = 1 + next(Math.floor(count / 100) + 2);
          const inserts = next(2) === 0;
          const changes = 1 + next(3);
          const positions = Array.from({ length: changes }, () => next(count - changes));
          // The known gap: a row of page 1 goes before the last page is read.
          if (!inserts && afterRead === 1 && positions.some(at => at < 100)) continue;
          const { resource, rows } = pagedServer(count, afterRead, list => {
            positions.forEach((at, index) => {
              if (!inserts) list.splice(at, 1);
              // A row that starts to match a filter appears at its place; a new one comes last.
              else list.splice(kind === "filtered" ? at : list.length, 0, { id: 1000 + index, name: "new" });
            });
          });
          const before = [...rows];
          const ids = new Set((await resource.listAll(filters)).map(row => row.id));
          const missing = before.filter(row => rows.includes(row) && !ids.has(row.id)).map(row => row.id);
          if (missing.length) hidden.push(`${count} rows, ${inserts ? "in" : "out"} at ${positions} after read ${afterRead}: ${missing}`);
        }
        expect(hidden).toEqual([]);
      });
    });

    it.each([
      [150, [1, 2]], [250, [1, 3, 2, 3]], [350, [1, 4, 3, 2, 4]], [200, [1, 3, 2, 3]], [100, [1, 2, 1]],
    ])("reads the last page of %i unchanged filtered rows again only when the list has 3 pages or more", async (count, expected) => {
      const { resource, rows, pages } = pagedServer(count);
      expect(await resource.listAll({ status: "CONFIRMED" })).toEqual(rows);
      expect(pages).toEqual(expected);
    });

    it("does not restart a filtered walk for a row added at the end, and only once when it opens the empty last page", async () => {
      const append = (rows: Item[]) => { rows.push({ id: 1000, name: "new" }); };
      const partial = pagedServer(250, 2, append);
      await partial.resource.listAll({ status: "CONFIRMED" });
      expect(partial.pages).toEqual([1, 3, 2, 3]);
      const multiple = pagedServer(200, 2, append);
      expect(await multiple.resource.listAll({ status: "PROJECT" })).toEqual(multiple.rows);
      expect(multiple.pages).toEqual([1, 3, 2, 3, 1, 3, 2, 3]);
    });

    it("also checks an unfiltered list that is not ordered by ID", async () => {
      const { resource, rows, pages } = pagedServer(349, 3, list => { list.splice(149, 0, { id: 1000, name: "new" }); });
      rows.reverse();
      const ids = (await resource.listAll()).map(row => row.id);
      expect(rows.filter(row => !ids.includes(row.id))).toEqual([]);
      expect(pages).toHaveLength(10);
    });

    // Live /journals at exactly 3700 rows: pages 1-37 announce 38 pages, page 38
    // is empty and announces total_pages 1.
    it("ends the walk on the empty announced last page the API serves at an exact page-size multiple", async () => {
      const client = makeClient();
      const resource = new BaseResource<Item>(client, "/items");

      vi.mocked(client.get)
        .mockResolvedValueOnce(paginated([{ id: 1, name: "a" }], 1, 3))
        .mockResolvedValueOnce(paginated([], 3, 1))
        .mockResolvedValueOnce(paginated([{ id: 2, name: "b" }], 2, 3))
        .mockResolvedValueOnce(paginated([{ id: 1, name: "a" }], 1, 3));

      const items = await resource.listAll();
      expect(items).toEqual([{ id: 1, name: "a" }, { id: 2, name: "b" }]);
      expect(client.get).toHaveBeenCalledTimes(4);
    });

    it.each([
      ["a non-empty last page", paginated([{ id: 3, name: "c" }], 3, 1), "total_pages must be a positive integer at least 3; received 1"],
      ["an empty middle page", paginated([], 2, 1), "total_pages must be a positive integer at least 2; received 1"],
      ["an empty last page announcing another count", paginated([], 3, 2), "total_pages must be a positive integer at least 3; received 2"],
    ])("still rejects %s whose total_pages shrank", async (_label, bad, message) => {
      const client = makeClient();
      const resource = new BaseResource<Item>(client, "/items");
      const pages = [paginated([{ id: 1, name: "a" }], 1, 3), paginated([{ id: 2, name: "b" }], 2, 3), paginated([{ id: 3, name: "c" }], 3, 3)];
      vi.mocked(client.get).mockImplementation(async (_path, params) => {
        const page = Number((params as { page?: number }).page ?? 1);
        return bad.current_page === page ? bad : pages[page - 1];
      });

      await expect(resource.listAll()).rejects.toThrow(message);
    });

    it("restarts a shifting page walk instead of silently keeping the stale row", async () => {
      const client = makeClient();
      const resource = new BaseResource<Item>(client, "/items");

      vi.mocked(client.get)
        .mockResolvedValueOnce(paginated([{ id: 1, name: "a" }, { id: 2, name: "b-first" }], 1, 2))
        .mockResolvedValueOnce(paginated([{ id: 2, name: "b-shifted" }, { id: 3, name: "c" }], 2, 2))
        .mockResolvedValueOnce(paginated([{ id: 1, name: "a" }, { id: 4, name: "new" }], 1, 2))
        .mockResolvedValueOnce(paginated([{ id: 2, name: "b-shifted" }, { id: 3, name: "c" }], 2, 2));

      const items = await resource.listAll();
      expect(items).toEqual([
        { id: 1, name: "a" },
        { id: 4, name: "new" },
        { id: 2, name: "b-shifted" },
        { id: 3, name: "c" },
      ]);
      expect(client.get).toHaveBeenCalledTimes(4);
    });

    it.each(["gap", "duplicate"])("fails closed on a persistent %s and does not cache the walk", async kind => {
      const client = makeClient();
      const resource = new BaseResource<Item>(client, "/items");
      vi.mocked(client.get).mockImplementation(async (_, params) => {
        const page = Number(params?.page);
        return paginated(page === 2 && kind === "gap" ? [] : [{ id: 1, name: "a" }], page, 3);
      });
      await expect(resource.listAll()).rejects.toThrow(/Pagination page 2/);
      expect(client.get).toHaveBeenCalledTimes(6);
      vi.mocked(client.get).mockResolvedValue(paginated([{ id: 4, name: "complete" }]));
      expect(await resource.listAll()).toEqual([{ id: 4, name: "complete" }]);
    });

    it("stitches pages read live in one walk, never from per-page cache entries of another time", async () => {
      const client = makeClient();
      const resource = new BaseResource<Item>(client, "/items");
      // An older cached page 2 (taken before row 3 shifted onto page 2): stitching
      // it with a live page 1 would miss row 3 entirely.
      cache.set(pageCacheKey(2), paginated([{ id: 4, name: "d-old" }], 2, 2));
      vi.mocked(client.get)
        .mockResolvedValueOnce(paginated([{ id: 1, name: "a" }, { id: 2, name: "b" }], 1, 2))
        .mockResolvedValueOnce(paginated([{ id: 3, name: "c" }, { id: 4, name: "d" }], 2, 2));

      const items = await resource.listAll();

      expect(items.map(item => item.name)).toEqual(["a", "b", "c", "d"]);
      expect(client.get).toHaveBeenCalledTimes(2);
      expect(vi.mocked(client.get).mock.calls.map(call => (call[1] as { page: number }).page)).toEqual([1, 2]);
    });

    it("caches the stitched result as a whole and clears it on invalidateListCache()", async () => {
      const client = makeClient();
      const resource = new BaseResource<Item>(client, "/items");
      vi.mocked(client.get)
        .mockResolvedValueOnce(paginated([{ id: 1, name: "a" }], 1, 2))
        .mockResolvedValueOnce(paginated([{ id: 2, name: "b" }], 2, 2))
        .mockResolvedValueOnce(paginated([{ id: 1, name: "a2" }], 1, 1));

      expect((await resource.listAll()).map(item => item.name)).toEqual(["a", "b"]);
      // Second read is served from the stitched snapshot, not re-assembled from pages.
      expect((await resource.listAll()).map(item => item.name)).toEqual(["a", "b"]);
      expect(client.get).toHaveBeenCalledTimes(2);
      expect(cache.get("connection:0:/items:listAll:")).toBeDefined();

      resource.invalidateListCache();
      expect(cache.get("connection:0:/items:listAll:")).toBeUndefined();
      expect((await resource.listAll()).map(item => item.name)).toEqual(["a2"]);
      expect(client.get).toHaveBeenCalledTimes(3);
    });

    it("does not reuse a stitched result that exceeds the caller's caps", async () => {
      const client = makeClient();
      const resource = new BaseResource<Item>(client, "/items");
      vi.mocked(client.get)
        .mockResolvedValueOnce(paginated([{ id: 1, name: "a" }, { id: 2, name: "b" }], 1, 1))
        .mockResolvedValueOnce(paginated([{ id: 1, name: "a" }, { id: 2, name: "b" }], 1, 1));

      await resource.listAll();
      await expect(resource.listAll(undefined, 200, 1)).rejects.toThrow(/exceeds limit of 1/);
      expect(client.get).toHaveBeenCalledTimes(2);
    });

    it("throws when page count exceeds 200-page cap", async () => {
      const client = makeClient();
      const resource = new BaseResource<Item>(client, "/items");

      // Simulate API always reporting 999 total pages — will trigger cap after 200 iterations
      vi.mocked(client.get).mockImplementation((_path, params) => {
        const page = (params as Record<string, number>)?.page ?? 1;
        return Promise.resolve(paginated([{ id: page, name: `item-${page}` }], page, 999));
      });

      await expect(resource.listAll()).rejects.toThrow(/200 pages/);
    });

    it("respects a custom maxPages cap", async () => {
      const client = makeClient();
      const resource = new BaseResource<Item>(client, "/items");

      vi.mocked(client.get).mockImplementation((_path, params) => {
        const page = (params as Record<string, number>)?.page ?? 1;
        return Promise.resolve(paginated([{ id: page, name: `p${page}` }], page, 999));
      });

      await expect(resource.listAll(undefined, 5)).rejects.toThrow(/5 pages/);
    });
  });

  describe("M02 traversal stability", () => {
    it("detects an earlier deletion even if the page before the empty terminal stayed unchanged", async () => {
      const client = makeClient();
      const resource = new BaseResource<Item>(client, "/items");
      const first = paginated([{ id: 1, name: "deleted" }], 1, 3);
      const shifted = paginated([{ id: 2, name: "survivor" }], 1, 3);
      let firstReads = 0;
      vi.mocked(client.get).mockImplementation(async (_path, params) => {
        switch (params?.page) {
          case 1: return firstReads++ === 0 ? first : shifted;
          case 2: return paginated([{ id: 3, name: "last" }], 2, 3);
          default: return paginated([], 3, 1);
        }
      });
      expect((await resource.listAll()).map(item => item.id)).toEqual([2, 3]);
    });

    it("restarts when a later page has moved past the end", async () => {
      const client = makeClient();
      const resource = new BaseResource<Item>(client, "/items");
      vi.mocked(client.get)
        .mockResolvedValueOnce(paginated([{ id: 1, name: "old" }], 1, 3))
        .mockResolvedValueOnce(paginated([], 3, 1))
        .mockResolvedValueOnce(paginated([], 2, 1))
        .mockResolvedValue(paginated([{ id: 2, name: "new" }], 1, 1));
      expect(await resource.listAll()).toEqual([{ id: 2, name: "new" }]);
    });

    it.each(["walk", "manual"])("checks for a delete shift before accepting a reset terminal page (%s)", async mode => {
      const client = makeClient();
      const resource = new BaseResource<Item>(client, "/items");
      const current = paginated([{ id: 2, name: "shifted" }], 1, 2);
      vi.mocked(client.get)
        .mockResolvedValueOnce(paginated([{ id: 1, name: "deleted" }], 1, 2))
        .mockResolvedValueOnce(paginated([], 2, 1))
        .mockResolvedValueOnce(current)
        .mockResolvedValueOnce(current)
        .mockResolvedValueOnce(paginated([], 2, 1))
        .mockResolvedValueOnce(current);
      if (mode === "walk") {
        expect(await resource.listAll()).toEqual(current.items);
      } else {
        await resource.list();
        await expect(resource.list({ page: 2 })).rejects.toThrow(/restart/i);
        expect((await resource.list()).items).toEqual(current.items);
      }
    });

    it("verifies the preceding filtered page live for a cold terminal request", async () => {
      const client = makeClient();
      const resource = new BaseResource<Item>(client, "/items");
      vi.mocked(client.get)
        .mockResolvedValueOnce(paginated([], 38, 1))
        .mockResolvedValueOnce(paginated([{ id: 1, name: "last" }], 37, 38));
      const expected = { items: [], current_page: 38, total_pages: 38 };
      expect(await resource.list({ page: 38, clients_id: 7 })).toMatchObject(expected);
      expect(client.get).toHaveBeenNthCalledWith(2, "/items", { page: 37, clients_id: 7 });
      expect(await resource.list({ page: 38, clients_id: 7 })).toMatchObject(expected);
      expect(client.get).toHaveBeenCalledTimes(2);
    });

    it("uses a default first page as evidence for an empty second page", async () => {
      const client = makeClient();
      const resource = new BaseResource<Item>(client, "/items");
      vi.mocked(client.get)
        .mockResolvedValueOnce(paginated([{ id: 1, name: "last" }], 1, 2))
        .mockResolvedValueOnce(paginated([], 2, 1))
        .mockResolvedValueOnce(paginated([{ id: 1, name: "last" }], 1, 2));
      await resource.list();
      expect(await resource.list({ page: 2 })).toMatchObject({ items: [], current_page: 2, total_pages: 2 });
    });

    it("accepts an empty reset only after the same filter advertised this final page", async () => {
      const client = makeClient();
      const resource = new BaseResource<Item>(client, "/items");
      vi.mocked(client.get)
        .mockResolvedValueOnce(paginated([{ id: 1, name: "last" }], 37, 38))
        .mockResolvedValueOnce(paginated([], 38, 1))
        .mockResolvedValueOnce(paginated([{ id: 2, name: "different filter" }], 37, 37))
        .mockResolvedValueOnce(paginated([], 38, 1))
        .mockResolvedValueOnce(paginated([{ id: 1, name: "last" }], 37, 38));
      await resource.list({ page: 37, clients_id: 7 });
      await expect(resource.list({ page: 38, clients_id: 8 })).rejects.toThrow("total_pages");
      expect(await resource.list({ page: 38, clients_id: 7 })).toMatchObject({ items: [], current_page: 38, total_pages: 38 });
    });

    it("restarts once after a change in the advertised page count", async () => {
      const client = makeClient();
      const resource = new BaseResource<Item>(client, "/items");
      vi.mocked(client.get)
        .mockResolvedValueOnce(paginated([{ id: 1, name: "obsolete" }], 1, 2))
        .mockResolvedValueOnce(paginated([{ id: 2, name: "changed" }], 2, 3))
        .mockResolvedValueOnce(paginated([{ id: 3, name: "stable" }], 1, 1));
      expect(await resource.listAll()).toEqual([{ id: 3, name: "stable" }]);
    });

    const traversalCases = [
      {
        label: "shrinking total_pages",
        firstTotal: 3,
        secondPage: 3,
        secondTotal: 2,
        message: "Pagination page 3: total_pages must be a positive integer at least 3; received 2",
        checksStableTotalBeforeItems: true,
      },
      {
        label: "expanding total_pages",
        firstTotal: 2,
        secondPage: 2,
        secondTotal: 3,
        message: "Pagination page 2: total_pages changed from 2 to 3",
        checksStableTotalBeforeItems: true,
      },
      {
        label: "repeated current_page metadata",
        firstTotal: 2,
        secondPage: 1,
        secondTotal: 2,
        message: "Pagination page 2: current_page must equal requested page 2; received 1",
        checksStableTotalBeforeItems: false,
      },
    ] as const;

    const traversalModes = (["fresh", "cached"] as const).flatMap(mode =>
      traversalCases.map(row => ({ mode, ...row })),
    );

    it.each(traversalModes)(
      "M02 rejects $label during a $mode traversal before consuming the bad page and cleans only this resource",
      async ({ mode, ...row }) => {
        const client = makeClient();
        const resource = new BaseResource<Item>(client, "/items");
        const secondItems = [{ id: 2, name: "must-not-be-consumed" }];
        const iterator = vi.spyOn(secondItems, Symbol.iterator);
        const first = paginated([{ id: 1, name: "first" }], 1, row.firstTotal);
        const second = paginated(secondItems, row.secondPage, row.secondTotal);
        const third = paginated([{ id: 3, name: "third" }], 3, 3);
        cache.set("connection:0:/items:listAll", "stale-aggregate");
        cache.set("connection:0:/items:list:page=99", "stale-page");
        cache.set("connection:0:/products:list:", "products");
        cache.set("connection:1:/items:list:page=1", "other-connection");

        if (mode === "cached") {
          // listAll bypasses the per-page cache: seeded pages must not be consumed.
          cache.set(pageCacheKey(1), first);
          cache.set(pageCacheKey(2), second);
          cache.set(pageCacheKey(3), third);
        }
        vi.mocked(client.get)
          .mockResolvedValueOnce(first)
          .mockResolvedValueOnce(second)
          .mockResolvedValueOnce(first)
          .mockResolvedValueOnce(second);
        const invalidateSpy = vi.spyOn(cache, "invalidate");
        invalidateSpy.mockClear();

        const thrown = await resource.listAll().catch(error => error);

        expect(thrown).toBeInstanceOf(Error);
        const walks = row.checksStableTotalBeforeItems ? 2 : 1;
        expect(thrown.constructor.name).toBe(walks === 2 ? "UnstablePageError" : "PaginationMetadataError");
        expect(thrown.message).toBe(row.message);
        expect(client.get).toHaveBeenCalledTimes(2 * walks);
        if (row.checksStableTotalBeforeItems) expect(iterator).not.toHaveBeenCalled();
        expect(invalidateSpy).toHaveBeenCalledTimes(walks);
        expect(invalidateSpy).toHaveBeenCalledWith("connection:0:/items");
        expect(cache.get("connection:0:/items:listAll")).toBeUndefined();
        expect(cache.get(pageCacheKey(1))).toBeUndefined();
        expect(cache.get(pageCacheKey(2))).toBeUndefined();
        expect(cache.get(pageCacheKey(3))).toBeUndefined();
        expect(cache.get("connection:0:/items:list:page=99")).toBeUndefined();
        expect(cache.get("connection:0:/products:list:")).toBe("products");
        expect(cache.get("connection:1:/items:list:page=1")).toBe("other-connection");
      },
    );

    it("M02 listAllCached does not write an aggregate after typed traversal failure", async () => {
      const client = makeClient();
      const resource = new BaseResource<Item>(client, "/items");
      vi.mocked(client.get)
        .mockResolvedValueOnce(paginated([{ id: 1, name: "first" }], 1, 2))
        .mockResolvedValueOnce(paginated([{ id: 2, name: "second" }], 2, 3))
        .mockResolvedValueOnce(paginated([{ id: 1, name: "first" }], 1, 2))
        .mockResolvedValueOnce(paginated([{ id: 2, name: "second" }], 2, 3));
      cache.set("connection:0:/products:list:", "products");
      cache.set("connection:1:/items:list:page=1", "other-connection");

      const thrown = await resource.listAllCached().catch(error => error);

      expect(thrown).toBeInstanceOf(Error);
      expect(thrown.constructor.name).toBe("UnstablePageError");
      expect(thrown.message).toBe("Pagination page 2: total_pages changed from 2 to 3");
      expect(client.get).toHaveBeenCalledTimes(4);
      expect(cache.get("connection:0:/items:listAll")).toBeUndefined();
      expect(cache.get(pageCacheKey(1))).toBeUndefined();
      expect(cache.get(pageCacheKey(2))).toBeUndefined();
      expect(cache.get("connection:0:/products:list:")).toBe("products");
      expect(cache.get("connection:1:/items:list:page=1")).toBe("other-connection");
    });

    function seedNegativeControlSentinels(): void {
      cache.set("connection:0:/items:listAll", "aggregate", 600);
      cache.set("connection:0:/items:list:page=99", "page-99", 600);
      cache.set("connection:0:/items:42", "item-42", 600);
      cache.set("connection:0:/products:list:", "products", 600);
      cache.set("connection:1:/items:list:page=1", "other-connection", 600);
    }

    function expectNegativeControlSentinels(): void {
      expect(cache.get("connection:0:/items:listAll")).toBe("aggregate");
      expect(cache.get("connection:0:/items:list:page=99")).toBe("page-99");
      expect(cache.get("connection:0:/items:42")).toBe("item-42");
      expect(cache.get("connection:0:/products:list:")).toBe("products");
      expect(cache.get("connection:1:/items:list:page=1")).toBe("other-connection");
    }

    it("M02 preserves raw upstream error identity and resource caches", async () => {
      const client = makeClient();
      const resource = new BaseResource<Item>(client, "/items");
      const upstreamError = new Error("upstream unavailable");
      seedNegativeControlSentinels();
      vi.mocked(client.get).mockRejectedValueOnce(upstreamError);
      const generation = cache.generation;

      const thrown = await resource.listAll().catch(error => error);

      expect(thrown).toBe(upstreamError);
      expect(cache.generation).toBe(generation);
      expectNegativeControlSentinels();
    });

    it("M02 preserves reportProgress error identity and resource caches", async () => {
      const client = makeClient();
      const resource = new BaseResource<Item>(client, "/items");
      const progressError = new Error("progress channel closed");
      seedNegativeControlSentinels();
      vi.mocked(client.get).mockResolvedValueOnce(paginated([{ id: 1, name: "first" }], 1, 2));
      vi.mocked(reportProgress).mockRejectedValueOnce(progressError);
      const generation = cache.generation;

      const thrown = await resource.listAll().catch(error => error);

      expect(thrown).toBe(progressError);
      expect(cache.generation).toBe(generation);
      expectNegativeControlSentinels();
      expect(cache.get(pageCacheKey(1))).toEqual(paginated([{ id: 1, name: "first" }], 1, 2));
    });

    it("M02 preserves caches on deadline timeout", async () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date("2026-07-15T12:00:00Z"));
        const client = makeClient();
        const resource = new BaseResource<Item>(client, "/items");
        seedNegativeControlSentinels();
        vi.mocked(client.get).mockImplementationOnce(async () => {
          vi.advanceTimersByTime(300_001);
          return paginated([{ id: 1, name: "first" }], 1, 2);
        });
        const generation = cache.generation;

        const thrown = await resource.listAll().catch(error => error);

        expect(thrown).toBeInstanceOf(Error);
        expect(thrown.message).toContain("pagination timed out after 5 minutes");
        expect(cache.generation).toBe(generation);
        expectNegativeControlSentinels();
        expect(cache.get(pageCacheKey(1))).toBeDefined();
      } finally {
        vi.useRealTimers();
      }
    });

    it("M02 preserves caches on max-page breach", async () => {
      const client = makeClient();
      const resource = new BaseResource<Item>(client, "/items");
      seedNegativeControlSentinels();
      vi.mocked(client.get).mockResolvedValueOnce(paginated([{ id: 1, name: "first" }], 1, 2));
      const generation = cache.generation;

      const thrown = await resource.listAll(undefined, 1).catch(error => error);

      expect(thrown).toBeInstanceOf(Error);
      expect(thrown.message).toContain("Data exceeds 1 pages");
      expect(cache.generation).toBe(generation);
      expectNegativeControlSentinels();
      expect(cache.get(pageCacheKey(1))).toBeDefined();
    });

    it("M02 preserves caches on max-item breach", async () => {
      const client = makeClient();
      const resource = new BaseResource<Item>(client, "/items");
      seedNegativeControlSentinels();
      vi.mocked(client.get).mockResolvedValueOnce(paginated([
        { id: 1, name: "first" },
        { id: 2, name: "second" },
      ]));
      const generation = cache.generation;

      const thrown = await resource.listAll(undefined, 200, 1).catch(error => error);

      expect(thrown).toBeInstanceOf(Error);
      expect(thrown.message).toContain("item count (2) exceeds limit of 1");
      expect(cache.generation).toBe(generation);
      expectNegativeControlSentinels();
      expect(cache.get(pageCacheKey(1))).toBeDefined();
    });
  });

  // ── cacheKey namespace scoping ────────────────────────────────────────────

  describe("cacheKey / namespace scoping", () => {
    it("does not share cache between different connection namespaces", async () => {
      const clientA = makeClient("connection:0");
      const clientB = makeClient("connection:1");
      const resourceA = new BaseResource<Item>(clientA, "/items");
      const resourceB = new BaseResource<Item>(clientB, "/items");

      const pageA = paginated([{ id: 1, name: "company-a" }]);
      const pageB = paginated([{ id: 2, name: "company-b" }]);
      vi.mocked(clientA.get).mockResolvedValue(pageA);
      vi.mocked(clientB.get).mockResolvedValue(pageB);

      const rA = await resourceA.list();
      const rB = await resourceB.list();

      expect(rA.items[0].name).toBe("company-a");
      expect(rB.items[0].name).toBe("company-b");

      // Both resources should have been queried (separate cache keys)
      expect(clientA.get).toHaveBeenCalledTimes(1);
      expect(clientB.get).toHaveBeenCalledTimes(1);
    });

    it("invalidation on one namespace does not evict another namespace's cache", async () => {
      const clientA = makeClient("connection:0");
      const clientB = makeClient("connection:1");
      const resourceA = new BaseResource<Item>(clientA, "/items");
      const resourceB = new BaseResource<Item>(clientB, "/items");

      vi.mocked(clientA.get).mockResolvedValue(paginated([{ id: 1, name: "a" }]));
      vi.mocked(clientB.get).mockResolvedValue(paginated([{ id: 2, name: "b" }]));

      await resourceA.list();
      await resourceB.list();

      // Invalidate only connection:0
      vi.mocked(clientA.post).mockResolvedValueOnce(apiResponse());
      await resourceA.create({ name: "new" });

      // connection:0 cache cleared, must hit API
      vi.mocked(clientA.get).mockResolvedValueOnce(paginated([{ id: 1, name: "a" }, { id: 3, name: "new" }]));
      await resourceA.list();
      expect(clientA.get).toHaveBeenCalledTimes(2);

      // connection:1 cache still intact
      await resourceB.list();
      expect(clientB.get).toHaveBeenCalledTimes(1); // not called again
    });
  });

  describe("M01 ambiguous inherited mutations", () => {
    it("M01 evicts only the affected namespace resource caches after a raw network update", async () => {
      const client = makeClient();
      const resource = new ClientsApi(client);
      cache.set("connection:0:/clients:list:page=1", "client-list");
      cache.set("connection:0:/clients:listAll", "all-clients");
      cache.set("connection:0:/clients:5", "client-five");
      cache.set("connection:0:/products:list:", "products");
      cache.set("connection:1:/clients:list:", "other-company-clients");
      const networkError = new HttpError(
        "request failed after retries",
        "network",
        "PATCH",
        "/clients/5",
      );
      vi.mocked(client.patch).mockRejectedValueOnce(networkError);

      const thrown = await resource.update(5, { name: "updated" }).catch(error => error);

      expect(thrown).toBeInstanceOf(MutationIndeterminateError);
      expect(thrown).toMatchObject({
        category: "mutation_indeterminate",
        mutationMayHaveOccurred: true,
        operation: "update",
        entity: "client",
        entityId: 5,
        businessKey: "/clients:5",
        affectedCaches: ["/clients"],
        cause: {
          name: "HttpError",
          message: "request failed after retries",
          status: "network",
          method: "PATCH",
          path: "/clients/5",
        },
      });
      expect(cache.get("connection:0:/clients:list:page=1")).toBeUndefined();
      expect(cache.get("connection:0:/clients:listAll")).toBeUndefined();
      expect(cache.get("connection:0:/clients:5")).toBeUndefined();
      expect(cache.get("connection:0:/products:list:")).toBe("products");
      expect(cache.get("connection:1:/clients:list:")).toBe("other-company-clients");
    });

    const inheritedCases = [
      {
        label: "create",
        operation: "create",
        entityId: undefined,
        businessKey: "/clients:create",
        method: "POST",
        path: "/clients",
        invoke: (resource: ClientsApi) => resource.create({ name: "new" }),
        requestMock: (client: HttpClient) => client.post,
      },
      {
        label: "update",
        operation: "update",
        entityId: 5,
        businessKey: "/clients:5",
        method: "PATCH",
        path: "/clients/5",
        invoke: (resource: ClientsApi) => resource.update(5, { name: "updated" }),
        requestMock: (client: HttpClient) => client.patch,
      },
      {
        label: "delete",
        operation: "delete",
        entityId: 5,
        businessKey: "/clients:5",
        method: "DELETE",
        path: "/clients/5",
        invoke: (resource: ClientsApi) => resource.delete(5),
        requestMock: (client: HttpClient) => client.delete,
      },
      {
        label: "upload document",
        operation: "upload",
        entityId: 5,
        businessKey: "/clients:5:document_user",
        method: "PUT",
        path: "/clients/5/document_user",
        invoke: (resource: ClientsApi) => resource.uploadDocument(5, "scan.pdf", "base64"),
        requestMock: (client: HttpClient) => client.request,
      },
      {
        label: "delete document",
        operation: "delete",
        entityId: 5,
        businessKey: "/clients:5:document_user",
        method: "DELETE",
        path: "/clients/5/document_user",
        invoke: (resource: ClientsApi) => resource.deleteDocument(5),
        requestMock: (client: HttpClient) => client.delete,
      },
    ] as const;

    it.each(inheritedCases)("M01 serializes raw network metadata for inherited $label", async row => {
      const client = makeClient();
      const resource = new ClientsApi(client);
      cache.set("connection:0:/clients:list:", "clients");
      cache.set("connection:0:/products:list:", "products");
      const networkError = new HttpError("ambiguous transport", "network", row.method, row.path);
      // An upload reads its document back; here that says nothing either.
      vi.mocked(client.get).mockRejectedValue(networkError);
      vi.mocked(row.requestMock(client)).mockRejectedValueOnce(networkError);

      const thrown = await row.invoke(resource).catch(error => error);

      expect(thrown).toBeInstanceOf(MutationIndeterminateError);
      expect(thrown).toMatchObject({
        operation: row.operation,
        entity: "client",
        businessKey: row.businessKey,
        affectedCaches: ["/clients"],
        cause: {
          name: "HttpError",
          message: "ambiguous transport",
          status: "network",
          method: row.method,
          path: row.path,
        },
      });
      expect(thrown.entityId).toBe(row.entityId);
      expect(thrown.nextAction).toContain(row.businessKey);
      expect(thrown.nextAction).toMatch(/do not repeat/i);
      expect(row.requestMock(client)).toHaveBeenCalledTimes(1);
      expect(cache.get("connection:0:/clients:list:")).toBeUndefined();
      expect(cache.get("connection:0:/products:list:")).toBe("products");
    });

    it.each([
      ["400", new HttpError("bad request", 400, "PATCH", "/clients/5")],
      ["409", new HttpError("conflict", 409, "PATCH", "/clients/5")],
      ["429", new HttpError("rate limited", 429, "PATCH", "/clients/5")],
    ] as const)("M01 preserves a definite %s failure without cache eviction", async (_label, failure) => {
      const client = makeClient();
      const resource = new ClientsApi(client);
      cache.set("connection:0:/clients:list:", "clients");
      const generation = cache.generation;
      vi.mocked(client.patch).mockRejectedValueOnce(failure);

      const thrown = await resource.update(5, { name: "updated" }).catch(error => error);

      expect(thrown).toBe(failure);
      expect(cache.get("connection:0:/clients:list:")).toBe("clients");
      expect(cache.generation).toBe(generation);
    });

    // A 5xx / 408 / unknown failure may have committed server-side: it must be
    // surfaced as indeterminate (with cache eviction), never as a definitive
    // failure the caller could blindly retry into a double booking.
    it.each([
      ["500 create", "create", undefined, "/clients:create", new HttpError("server error", 500, "POST", "/clients")],
      ["503 update", "update", 5, "/clients:5", new HttpError("unavailable", 503, "PATCH", "/clients/5")],
      ["408 update", "update", 5, "/clients:5", new HttpError("request timeout", 408, "PATCH", "/clients/5")],
      ["ordinary update", "update", 5, "/clients:5", new Error("ordinary failure")],
    ] as const)("M01 classifies a %s failure as indeterminate", async (_label, operation, entityId, businessKey, failure) => {
      const client = makeClient();
      const resource = new ClientsApi(client);
      cache.set("connection:0:/clients:list:", "clients");
      cache.set("connection:0:/products:list:", "products");
      vi.mocked(operation === "create" ? client.post : client.patch).mockRejectedValueOnce(failure);

      const thrown = await (operation === "create"
        ? resource.create({ name: "new" })
        : resource.update(5, { name: "updated" })
      ).catch(error => error);

      expect(thrown).toBeInstanceOf(MutationIndeterminateError);
      expect(thrown).toMatchObject({
        operation,
        entity: "client",
        businessKey,
        affectedCaches: ["/clients"],
        cause: { message: failure.message },
      });
      expect(thrown.entityId).toBe(entityId);
      if (failure instanceof HttpError) expect(thrown.cause.status).toBe(failure.status);
      expect(cache.get("connection:0:/clients:list:")).toBeUndefined();
      expect(cache.get("connection:0:/products:list:")).toBe("products");
    });

    it("M01 rethrows structured ambiguity by identity and invalidates the deduplicated cache union", async () => {
      const client = makeClient();
      const resource = new ClientsApi(client);
      cache.set("connection:0:/clients:list:", "clients");
      cache.set("connection:0:/products:list:", "products");
      cache.set("connection:0:/journals:list:", "journals");
      const structured = new MutationIndeterminateError({
        operation: "update",
        entity: "client",
        entityId: 5,
        businessKey: "external-client-key",
        affectedCaches: ["/clients", "/products", "/products"],
        cause: new HttpError("socket closed", "network", "PATCH", "/clients/5"),
        nextAction: "Use the original recovery action.",
      });
      const originalFields = {
        entityId: structured.entityId,
        businessKey: structured.businessKey,
        cause: structured.cause,
        nextAction: structured.nextAction,
        affectedCaches: [...structured.affectedCaches],
      };
      const generation = cache.generation;
      vi.mocked(client.patch).mockRejectedValueOnce(structured);

      const thrown = await resource.update(5, { name: "updated" }).catch(error => error);

      expect(thrown).toBe(structured);
      expect(structured).toMatchObject(originalFields);
      expect(structured.affectedCaches).toEqual(["/clients", "/products", "/products"]);
      expect(cache.generation).toBe(generation + 2);
      expect(cache.get("connection:0:/clients:list:")).toBeUndefined();
      expect(cache.get("connection:0:/products:list:")).toBeUndefined();
      expect(cache.get("connection:0:/journals:list:")).toBe("journals");
    });

    it("M01 ignores empty unknown and noncanonical declared cache prefixes", async () => {
      const client = makeClient();
      const resource = new ClientsApi(client);
      cache.set("connection:0:/clients:list:", "clients");
      cache.set("connection:0:/products:list:", "products");
      cache.set("connection:0:/journals:list:", "journals");
      cache.set("connection:1:/clients:list:", "other-company-clients");
      const structural = {
        category: "mutation_indeterminate",
        mutationMayHaveOccurred: true,
        operation: "update",
        entity: "client",
        entityId: 5,
        businessKey: "external-client-key",
        affectedCaches: [
          "",
          "/",
          "/unknown",
          "connection:0:",
          "/products/5",
          "/products",
          "/products",
        ],
        cause: { name: "HttpError", message: "network", status: "network" },
        nextAction: "Inspect state.",
      };
      const generation = cache.generation;
      vi.mocked(client.patch).mockRejectedValueOnce(structural);

      const thrown = await resource.update(5, { name: "updated" }).catch(error => error);

      expect(thrown).toBe(structural);
      expect(cache.generation).toBe(generation + 2);
      expect(cache.get("connection:0:/clients:list:")).toBeUndefined();
      expect(cache.get("connection:0:/products:list:")).toBeUndefined();
      expect(cache.get("connection:0:/journals:list:")).toBe("journals");
      expect(cache.get("connection:1:/clients:list:")).toBe("other-company-clients");
    });

    it("M01 invalidates the mandatory local prefix when affectedCaches access throws", async () => {
      const client = makeClient();
      const resource = new ClientsApi(client);
      cache.set("connection:0:/clients:list:", "clients");
      cache.set("connection:0:/products:list:", "products");
      const structural = {
        category: "mutation_indeterminate",
        mutationMayHaveOccurred: true,
        operation: "update",
        entity: "client",
        entityId: 5,
        businessKey: "external-client-key",
        get affectedCaches(): string[] {
          throw new Error("malicious cache getter");
        },
        cause: { name: "HttpError", message: "network", status: "network" },
        nextAction: "Inspect state.",
      };
      const generation = cache.generation;
      vi.mocked(client.patch).mockRejectedValueOnce(structural);

      const thrown = await resource.update(5, { name: "updated" }).catch(error => error);

      expect(thrown).toBe(structural);
      expect(cache.generation).toBe(generation + 1);
      expect(cache.get("connection:0:/clients:list:")).toBeUndefined();
      expect(cache.get("connection:0:/products:list:")).toBe("products");
    });

    // Action endpoints (deliver/register/invalidate/deactivate/reactivate) share
    // the mutate() outcome classification: a dropped connection must surface as
    // mutation_indeterminate so the operator re-reads before retrying.
    // Confirm/invalidate must also bust /journals (and /transactions) so trial
    // balance and reversed journal entries are never hidden by stale cache.
    const actionCases = [
      {
        label: "sale invoice deliver",
        make: (c: HttpClient) => new SaleInvoicesApi(c),
        invoke: (r: unknown) => (r as SaleInvoicesApi).sendEinvoice(5, { send_einvoice: true, send_email: false }),
        path: "/sale_invoices/5/deliver", operation: "update", entity: "sale_invoice",
        body: { send_einvoice: true, send_email: false }, businessKey: "/sale_invoices:5:deliver", caches: ["/sale_invoices", "/journals"],
      },
      {
        label: "sale invoice confirm",
        make: (c: HttpClient) => new SaleInvoicesApi(c),
        invoke: (r: unknown) => (r as SaleInvoicesApi).confirm(5),
        path: "/sale_invoices/5/register", operation: "confirm", entity: "sale_invoice",
        body: {}, businessKey: "/sale_invoices:5:register", caches: ["/sale_invoices", "/journals", "/transactions"],
      },
      {
        label: "sale invoice invalidate",
        make: (c: HttpClient) => new SaleInvoicesApi(c),
        invoke: (r: unknown) => (r as SaleInvoicesApi).invalidate(5),
        path: "/sale_invoices/5/invalidate", operation: "invalidate", entity: "sale_invoice",
        body: {}, businessKey: "/sale_invoices:5:invalidate", caches: ["/sale_invoices", "/journals", "/transactions"],
      },
      {
        label: "purchase invoice confirm",
        make: (c: HttpClient) => new PurchaseInvoicesApi(c),
        invoke: (r: unknown) => (r as PurchaseInvoicesApi).confirm(5),
        path: "/purchase_invoices/5/register", operation: "confirm", entity: "purchase_invoice",
        body: {}, businessKey: "/purchase_invoices:5:register", caches: ["/purchase_invoices", "/journals", "/transactions"],
      },
      {
        label: "purchase invoice invalidate",
        make: (c: HttpClient) => new PurchaseInvoicesApi(c),
        invoke: (r: unknown) => (r as PurchaseInvoicesApi).invalidate(5),
        path: "/purchase_invoices/5/invalidate", operation: "invalidate", entity: "purchase_invoice",
        body: {}, businessKey: "/purchase_invoices:5:invalidate", caches: ["/purchase_invoices", "/journals", "/transactions"],
      },
      {
        label: "journal confirm",
        make: (c: HttpClient) => new JournalsApi(c),
        invoke: (r: unknown) => (r as JournalsApi).confirm(5),
        path: "/journals/5/register", operation: "confirm", entity: "journal",
        body: {}, businessKey: "/journals:5:register", caches: ["/journals", "/transactions"],
      },
      {
        label: "journal invalidate",
        make: (c: HttpClient) => new JournalsApi(c),
        invoke: (r: unknown) => (r as JournalsApi).invalidate(5),
        path: "/journals/5/invalidate", operation: "invalidate", entity: "journal",
        body: {}, businessKey: "/journals:5:invalidate", caches: ["/journals", "/transactions"],
      },
      {
        label: "transaction invalidate",
        make: (c: HttpClient) => new TransactionsApi(c),
        invoke: (r: unknown) => (r as TransactionsApi).invalidate(5),
        path: "/transactions/5/invalidate", operation: "invalidate", entity: "transaction",
        body: {}, businessKey: "transaction:5", caches: ["/transactions", "/journals", "/sale_invoices", "/purchase_invoices"],
      },
      {
        label: "client deactivate",
        make: (c: HttpClient) => new ClientsApi(c),
        invoke: (r: unknown) => (r as ClientsApi).deactivate(5),
        path: "/clients/5/deactivate", operation: "update", entity: "client",
        body: {}, businessKey: "/clients:5:deactivate", caches: ["/clients"],
      },
      {
        label: "client reactivate",
        make: (c: HttpClient) => new ClientsApi(c),
        invoke: (r: unknown) => (r as ClientsApi).restore(5),
        path: "/clients/5/reactivate", operation: "update", entity: "client",
        body: {}, businessKey: "/clients:5:reactivate", caches: ["/clients"],
      },
      {
        label: "product deactivate",
        make: (c: HttpClient) => new ProductsApi(c),
        invoke: (r: unknown) => (r as ProductsApi).deactivate(5),
        path: "/products/5/deactivate", operation: "update", entity: "product",
        body: {}, businessKey: "/products:5:deactivate", caches: ["/products"],
      },
      {
        label: "product reactivate",
        make: (c: HttpClient) => new ProductsApi(c),
        invoke: (r: unknown) => (r as ProductsApi).restore(5),
        path: "/products/5/reactivate", operation: "update", entity: "product",
        body: {}, businessKey: "/products:5:reactivate", caches: ["/products"],
      },
    ] as const;

    it.each(actionCases)("M01 surfaces a network drop on $label as indeterminate and evicts affected caches", async row => {
      const client = makeClient();
      const resource = row.make(client);
      for (const prefix of row.caches) cache.set(`connection:0:${prefix}:list:`, "stale");
      cache.set("connection:1:/clients:list:", "other-company");
      vi.mocked(client.patch).mockRejectedValueOnce(
        new HttpError("socket hang up", "network", "PATCH", row.path),
      );

      const thrown = await row.invoke(resource).catch(error => error);

      expect(thrown).toBeInstanceOf(MutationIndeterminateError);
      expect(thrown).toMatchObject({
        operation: row.operation,
        entity: row.entity,
        entityId: 5,
        businessKey: row.businessKey,
        affectedCaches: [...row.caches],
        cause: { status: "network", method: "PATCH", path: row.path },
      });
      expect(thrown.nextAction).toMatch(/re-?read|freshly read/i);
      expect(client.patch).toHaveBeenCalledTimes(1);
      for (const prefix of row.caches) {
        expect(cache.get(`connection:0:${prefix}:list:`)).toBeUndefined();
      }
      expect(cache.get("connection:1:/clients:list:")).toBe("other-company");
    });

    it.each(actionCases)("M01 keeps a 4xx rejection on $label definitive", async row => {
      const client = makeClient();
      const resource = row.make(client);
      const rejection = new HttpError("rejected", 422, "PATCH", row.path);
      vi.mocked(client.patch).mockRejectedValueOnce(rejection);

      await expect(row.invoke(resource)).rejects.toBe(rejection);
    });

    it.each(actionCases)("M01 evicts every affected cache after a successful $label", async row => {
      const client = makeClient();
      const resource = row.make(client);
      for (const prefix of row.caches) cache.set(`connection:0:${prefix}:list:`, "stale");
      vi.mocked(client.patch).mockResolvedValueOnce(apiResponse());

      await expect(row.invoke(resource)).resolves.toEqual(apiResponse());

      expect(client.patch).toHaveBeenCalledTimes(1);
      expect(client.patch).toHaveBeenCalledWith(row.path, row.body);
      for (const prefix of row.caches) {
        expect(cache.get(`connection:0:${prefix}:list:`)).toBeUndefined();
      }
    });

    it.each([
      [ClientsApi, "/clients", "client"],
      [ProductsApi, "/products", "product"],
      [JournalsApi, "/journals", "journal"],
      [TransactionsApi, "/transactions", "transaction"],
      [SaleInvoicesApi, "/sale_invoices", "sale_invoice"],
      [PurchaseInvoicesApi, "/purchase_invoices", "purchase_invoice"],
    ] as const)("M01 maps inherited ambiguity for %s to singular %s metadata", async (Api, path, entity) => {
      const client = makeClient();
      const resource = new Api(client);
      vi.mocked(client.patch).mockRejectedValueOnce(
        new HttpError("network ambiguity", "network", "PATCH", `${path}/5`),
      );

      const thrown = await resource.update(5, {}).catch(error => error);

      expect(thrown).toBeInstanceOf(MutationIndeterminateError);
      expect(thrown).toMatchObject({
        operation: "update",
        entity,
        entityId: 5,
        businessKey: `${path}:5`,
        affectedCaches: [path],
      });
    });

    // JournalsApi overrides create/update to narrow the request type; the
    // override must still forward the exact payload and evict on success.
    it.each([
      {
        label: "create",
        invoke: (api: JournalsApi) => api.create({
          title: "Manual entry",
          effective_date: "2026-07-24",
          document_number: "BANK:stmt-1",
          cl_currencies_id: "EUR",
          postings: [{ accounts_id: 1020, type: "D", amount: 10 }],
        }),
        method: "post" as const,
        call: ["/journals", {
          title: "Manual entry",
          effective_date: "2026-07-24",
          document_number: "BANK:stmt-1",
          cl_currencies_id: "EUR",
          postings: [{ accounts_id: 1020, type: "D", amount: 10 }],
        }],
        evicted: "connection:0:/journals:list:page=1",
      },
      {
        label: "update",
        invoke: (api: JournalsApi) => api.update(55, { title: "renamed" }),
        method: "patch" as const,
        call: ["/journals/55", { title: "renamed" }],
        evicted: "connection:0:/journals:55",
      },
    ])("JournalsApi.$label forwards the exact payload, returns the response, and evicts", async row => {
      const client = makeClient();
      const api = new JournalsApi(client);
      const response = { code: 200, created_object_id: 7, messages: [] };
      vi.mocked(client[row.method]).mockResolvedValueOnce(response);
      cache.set(row.evicted, "stale");

      await expect(row.invoke(api)).resolves.toEqual(response);

      expect(client[row.method]).toHaveBeenCalledTimes(1);
      expect(client[row.method]).toHaveBeenCalledWith(...row.call);
      expect(cache.get(row.evicted)).toBeUndefined();
    });
  });
});

describe("JournalsApi title boundary", () => {
  it("keeps filtered INITIAL lists separate from the unfiltered posting cache", async () => {
    cache.invalidate();
    const client = makeClient("initial-cache-regression");
    const initial = { id: 8, operation_type: "INITIAL", postings: [{ accounts_id: 1020, type: "D", amount: 100 }] };
    const ordinary = { id: 9, operation_type: "ENTRY", postings: [{ accounts_id: 1020, type: "D", amount: 20 }] };
    vi.mocked(client.get).mockImplementation(async (_path, params) => ({
      current_page: 1, total_pages: 1, items: (params as any)?.operation_type === "INITIAL" ? [initial] : [initial, ordinary],
    }) as any);
    const api = new JournalsApi(client);
    expect(await api.listAll({ operation_type: "INITIAL" })).toEqual([initial]);
    expect(await api.listAllWithPostings()).toEqual([initial, ordinary]);
    expect(await api.listAllWithPostings()).toEqual([initial, ordinary]);
    expect(client.get).toHaveBeenCalledTimes(2);
    expect(client.get).toHaveBeenNthCalledWith(1, "/journals", { operation_type: "INITIAL", page: 1 });
    expect(client.get).toHaveBeenNthCalledWith(2, "/journals", { page: 1 });
  });
  it.each([
    ["create", (api: JournalsApi) => api.create({ title: "x".repeat(101), effective_date: "2026-01-01", postings: [] } as any), "post"],
    ["update", (api: JournalsApi) => api.update(5, { title: "x".repeat(101) } as any), "patch"],
  ] as const)("refuses an over-long title on %s before sending, as a definitive rejection", async (_label, invoke, method) => {
    const client = makeClient();
    const api = new JournalsApi(client);
    const error = await invoke(api).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HttpError);
    expect((error as HttpError).message).toContain("at most 100");
    expect(classifyMutationFailure(error)).toBe("definitive");
    expect(client[method]).not.toHaveBeenCalled();
  });

  it("sends a 100-character title", async () => {
    const client = makeClient();
    vi.mocked(client.post).mockResolvedValueOnce({ code: 200, created_object_id: 7, messages: [] });
    await new JournalsApi(client).create({ title: "x".repeat(100), effective_date: "2026-01-01", postings: [] } as any);
    expect(client.post).toHaveBeenCalledTimes(1);
  });
});
