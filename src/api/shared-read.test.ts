import { beforeEach, describe, expect, it, vi } from "vitest";
import type { HttpClient } from "../http-client.js";
import { HttpError } from "../http-client.js";
import { ConnectionSwitchInterruptedError } from "../connection-safety.js";
import { BaseResource, cache } from "./base-resource.js";
import { JournalsApi } from "./journals.api.js";
import { ReferenceDataApi, readonlyCache } from "./readonly.api.js";

type Row = { id: number; name?: string };

/** A client whose GETs wait until released; `guard` is the per-call connection guard. */
function gatedClient(namespace = "connection:0") {
  const waiting: Array<{ path: string; page: number; resolve: (value: unknown) => void; reject: (error: unknown) => void }> = [];
  const guard = vi.fn<() => void>();
  const get = vi.fn((path: string, params?: { page?: number }) => new Promise((resolve, reject) => {
    waiting.push({ path, page: params?.page ?? 1, resolve, reject });
  }));
  const client = {
    cacheNamespace: namespace, connectionFingerprint: "f", apiBaseUrl: "https://example.test", get,
    assertReadAllowed: guard, post: vi.fn(async () => ({ code: 0, created_object_id: 9, messages: [] })),
  } as unknown as HttpClient;
  const settle = async (act: (request: (typeof waiting)[number]) => void) => {
    await vi.waitFor(() => { if (waiting.length === 0) throw new Error("no request"); });
    act(waiting.shift()!);
    await new Promise(resolve => setImmediate(resolve));
  };
  const page = (rows: Row[], total = 1) => settle(request =>
    request.resolve({ current_page: request.page, total_pages: total, items: rows }));
  return { client, get, guard, page, settle, waiting };
}

beforeEach(() => { cache.invalidate(); readonlyCache.invalidate(); });

describe("identical list reads in flight", () => {
  it("three parallel listAll walks send one walk, and each caller gets its own array", async () => {
    const { client, get, page } = gatedClient();
    const resource = new BaseResource<Row>(client, "/items");
    const all = Promise.all([resource.listAll(), resource.listAll(), new BaseResource<Row>(client, "/items").listAll()]);
    await page([{ id: 1 }], 2);
    await page([{ id: 2 }], 2);
    const [a, b, c] = await all;
    expect(get).toHaveBeenCalledTimes(2);
    for (const rows of [a, b, c]) expect(rows).toEqual([{ id: 1 }, { id: 2 }]);
    a.pop();
    expect(b).toHaveLength(2);
    expect(c).toHaveLength(2);
    expect(await resource.listAll()).toHaveLength(2);
  });

  it("shares list pages, journals with postings and reference lists too", async () => {
    const { client, get, page, settle } = gatedClient();
    const journals = new JournalsApi(client);
    const lists = Promise.all([journals.listAllWithPostings(), journals.listAllWithPostings(), journals.listAllWithPostings()]);
    await settle(request => request.resolve({ current_page: 1, total_pages: 1, items: [{ id: 5 }] }));
    await settle(request => { expect(request.path).toBe("/journals/5"); request.resolve({ id: 5, postings: [{ id: 1 }] }); });
    for (const rows of await lists) expect(rows).toMatchObject([{ id: 5, postings: [{ id: 1 }] }]);
    expect(get).toHaveBeenCalledTimes(2);

    const resource = new BaseResource<Row>(client, "/items");
    const pages = Promise.all([resource.list({ page: 1 }), resource.list({ page: 1 })]);
    await page([{ id: 1 }]);
    await pages;
    expect(get).toHaveBeenCalledTimes(3);

    const reference = new ReferenceDataApi(client);
    const accounts = Promise.all([reference.getAccounts(), reference.getAccounts()]);
    await settle(request => request.resolve([{ id: 1000 }]));
    expect(await accounts).toEqual([[{ id: 1000 }], [{ id: 1000 }]]);
    expect(get).toHaveBeenCalledTimes(4);
  });

  it("does not share other filters, other caps or other connections", async () => {
    const { client, get } = gatedClient();
    const resource = new BaseResource<Row>(client, "/items");
    const second = gatedClient("connection:1");
    void resource.listAll();
    void resource.listAll({ start_date: "2026-01-01" });
    void resource.listAll(undefined, 200, 1);
    void new BaseResource<Row>(second.client, "/items").listAll();
    expect(get).toHaveBeenCalledTimes(3);
    expect(second.get).toHaveBeenCalledTimes(1);
  });

  it("a read started after an invalidation never joins an older one, and the older one is not cached", async () => {
    const { client, get, page } = gatedClient();
    const resource = new BaseResource<Row>(client, "/items");
    const before = resource.listAll();
    resource.invalidateListCache();
    const after = resource.listAll();
    expect(get).toHaveBeenCalledTimes(2);
    await page([{ id: 1, name: "old" }]);
    // Joins the new read, although the old one has settled meanwhile.
    const joined = resource.listAll();
    await page([{ id: 1, name: "new" }]);
    expect(await before).toEqual([{ id: 1, name: "old" }]);
    expect(await after).toEqual([{ id: 1, name: "new" }]);
    expect(await joined).toEqual([{ id: 1, name: "new" }]);
    expect(await resource.listAll()).toEqual([{ id: 1, name: "new" }]);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it("a read started after a write never joins one started before it", async () => {
    const { client, get } = gatedClient();
    const resource = new BaseResource<Row>(client, "/items");
    void resource.listAll();
    await resource.create({ name: "x" });
    void resource.listAll();
    expect(get).toHaveBeenCalledTimes(2);
  });

  it("explicit fresh reads stay fresh: each one sends its own requests", async () => {
    const { client, get, page, settle } = gatedClient();
    const journals = new JournalsApi(client);
    const reads = [journals.listAllWithPostings(), journals.listAllWithPostings(undefined, { fresh: true }), journals.listAllWithPostings(undefined, { fresh: true })];
    expect(get).toHaveBeenCalledTimes(3);
    for (let i = 0; i < 3; i++) await settle(request => request.resolve({ current_page: 1, total_pages: 1, items: [{ id: i, postings: [{ id: i }] }] }));
    expect((await Promise.all(reads)).map(rows => rows[0]!.id)).toEqual([0, 1, 2]);

    const reference = new ReferenceDataApi(client);
    const accounts = [reference.getAccounts(), reference.getAccounts({ fresh: true })];
    expect(get).toHaveBeenCalledTimes(5);
    await page([{ id: 1 }]);
    await page([{ id: 2 }]);
    expect((await Promise.all(accounts)).map(rows => rows[0]!.id)).toEqual([1, 2]);
  });

  it("a failed read fails its callers once and is not kept", async () => {
    const { client, get, page, settle } = gatedClient();
    const resource = new BaseResource<Row>(client, "/items");
    const failed = Promise.allSettled([resource.listAll(), resource.listAll()]);
    const error = new HttpError("down", 503, "GET", "/items");
    await settle(request => request.reject(error));
    expect(await failed).toEqual([{ status: "rejected", reason: error }, { status: "rejected", reason: error }]);
    expect(get).toHaveBeenCalledTimes(1);
    const retry = resource.listAll();
    await page([{ id: 1 }]);
    expect(await retry).toEqual([{ id: 1 }]);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it("runs the connection guard for a joining caller, before joining and before returning the rows", async () => {
    const { client, guard, page } = gatedClient();
    const resource = new BaseResource<Row>(client, "/items");
    const interrupted = new ConnectionSwitchInterruptedError("list_items", true, 0);
    const first = resource.listAll();
    guard.mockImplementationOnce(() => { throw interrupted; });
    await expect(resource.listAll()).rejects.toBe(interrupted);

    const switchedMeanwhile = resource.listAll();
    guard.mockImplementationOnce(() => { throw interrupted; });
    const outcome = Promise.allSettled([first, switchedMeanwhile]);
    await page([{ id: 1 }]);
    expect(await outcome).toEqual([{ status: "fulfilled", value: [{ id: 1 }] }, { status: "rejected", reason: interrupted }]);
  });

  it("a refusal of the first caller by its own guard does not fail the caller that joined", async () => {
    const { client, get, page, settle } = gatedClient();
    const resource = new BaseResource<Row>(client, "/items");
    const interrupted = new ConnectionSwitchInterruptedError("list_items", true, 0);
    const both = Promise.allSettled([resource.listAll(), resource.listAll()]);
    await settle(request => request.reject(interrupted));
    await page([{ id: 1 }]);
    expect(await both).toEqual([{ status: "rejected", reason: interrupted }, { status: "fulfilled", value: [{ id: 1 }] }]);
    expect(get).toHaveBeenCalledTimes(2);
  });
});
