import { describe, it, expect, beforeEach, vi } from "vitest";
import { ReferenceDataApi, readonlyCache } from "./readonly.api.js";
import { HttpError, type HttpClient, type HttpMethod } from "../http-client.js";
import { MutationIndeterminateError } from "../mutation-outcome.js";

function makeClient(): HttpClient {
  return {
    cacheNamespace: "connection:0",
    connectionFingerprint: "test-connection-fingerprint",
    get: vi.fn(),
    post: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
    request: vi.fn(),
  } as unknown as HttpClient;
}

const OK = { code: 200, messages: [] };

describe("reference list integrity", () => {
  beforeEach(() => readonlyCache.invalidate());
  const first = { current_page: 1, total_pages: 2, items: [{ id: 111, accounts_id: 1020 }] };
  const last = { current_page: 2, total_pages: 2, items: [{ id: 222, accounts_id: 1020 }] };

  it.each([
    ["missing items", { current_page: 2, total_pages: 2 }],
    ["wrong page", { ...last, current_page: 1 }],
    ["shrinking page count", { ...last, total_pages: 1 }],
    ["repeated ID", { ...last, items: first.items }],
    ["no page count", { current_page: 2, items: last.items }],
    ["empty intermediate page", { ...last, total_pages: 3, items: [] }],
  ])("rejects %s without caching a partial dimension list", async (_, broken) => {
    const client = makeClient();
    const api = new ReferenceDataApi(client);
    vi.mocked(client.get).mockResolvedValueOnce(first).mockResolvedValueOnce(broken)
      .mockResolvedValueOnce(first).mockResolvedValueOnce(last);
    await expect(api.getAccountDimensions()).rejects.toThrow(/pagination/i);
    await expect(api.getAccountDimensions()).resolves.toEqual([...first.items, ...last.items]);
    expect(client.get).toHaveBeenCalledTimes(4);
  });

  it("accepts a reset on an empty final page only after verifying earlier data", async () => {
    const client = makeClient();
    const api = new ReferenceDataApi(client);
    const reset = { ...last, total_pages: 1, items: [] };
    vi.mocked(client.get).mockResolvedValueOnce(first).mockResolvedValueOnce(reset).mockResolvedValueOnce(first)
      .mockResolvedValueOnce(first).mockResolvedValueOnce(reset).mockResolvedValueOnce({ ...first, items: last.items });
    await expect(api.getAccountDimensions()).resolves.toEqual(first.items);
    await expect(api.getAccountDimensions({ fresh: true })).rejects.toThrow(/pagination/i);
  });

  it("accepts a phantom final page that also resets total_items", async () => {
    const client = makeClient();
    const counted = { ...first, total_items: 1 };
    const reset = { current_page: 2, total_pages: 1, total_items: 0, items: [] };
    vi.mocked(client.get).mockResolvedValueOnce(counted).mockResolvedValueOnce(reset).mockResolvedValueOnce(counted);
    await expect(new ReferenceDataApi(client).getAccountDimensions()).resolves.toEqual(first.items);
  });

  it.each([{ items: [] }, { ...first, items: [] }, { ...first, total_pages: 0 }])("requires a complete first page %j", async page => {
    const client = makeClient();
    vi.mocked(client.get).mockResolvedValueOnce(page);
    await expect(new ReferenceDataApi(client).getBankAccounts()).rejects.toThrow(/pagination/i);
  });
});

type WriteCase = {
  label: string;
  method: "post" | "patch" | "delete";
  cacheKey: string;
  entity: string;
  operation: string;
  entityId?: number;
  businessKey: string;
  call: (api: ReferenceDataApi) => Promise<unknown>;
};

const writeCases: WriteCase[] = [
  { label: "updateInvoiceInfo", method: "patch", cacheKey: "connection:0:/invoice_info", entity: "invoice_info", operation: "update", businessKey: "/invoice_info:update", call: api => api.updateInvoiceInfo({}) },
  { label: "createInvoiceSeries", method: "post", cacheKey: "connection:0:/invoice_series:all", entity: "invoice_series", operation: "create", businessKey: "/invoice_series:create", call: api => api.createInvoiceSeries({}) },
  { label: "updateInvoiceSeries", method: "patch", cacheKey: "connection:0:/invoice_series:all", entity: "invoice_series", operation: "update", entityId: 7, businessKey: "/invoice_series:7", call: api => api.updateInvoiceSeries(7, {}) },
  { label: "deleteInvoiceSeries", method: "delete", cacheKey: "connection:0:/invoice_series:all", entity: "invoice_series", operation: "delete", entityId: 7, businessKey: "/invoice_series:7", call: api => api.deleteInvoiceSeries(7) },
  { label: "createBankAccount", method: "post", cacheKey: "connection:0:/bank_accounts:all", entity: "bank_account", operation: "create", businessKey: "/bank_accounts:create", call: api => api.createBankAccount({}) },
  { label: "updateBankAccount", method: "patch", cacheKey: "connection:0:/bank_accounts:all", entity: "bank_account", operation: "update", entityId: 3, businessKey: "/bank_accounts:3", call: api => api.updateBankAccount(3, {}) },
  { label: "deleteBankAccount", method: "delete", cacheKey: "connection:0:/bank_accounts:all", entity: "bank_account", operation: "delete", entityId: 3, businessKey: "/bank_accounts:3", call: api => api.deleteBankAccount(3) },
];

describe("ReferenceDataApi writes use the shared mutation-outcome classifier", () => {
  it("fresh account dimensions bypass a previously cached ownership mapping",async()=>{
    readonlyCache.invalidate();const client=makeClient();
    vi.mocked(client.get).mockResolvedValueOnce([{id:9,accounts_id:1020}]).mockResolvedValueOnce([{id:9,accounts_id:1021}]);
    const api=new ReferenceDataApi(client);
    expect(await api.getAccountDimensions()).toEqual([{id:9,accounts_id:1020}]);
    expect(await api.getAccountDimensions()).toEqual([{id:9,accounts_id:1020}]);
    expect(client.get).toHaveBeenCalledTimes(1);
    expect(await api.getAccountDimensions({fresh:true})).toEqual([{id:9,accounts_id:1021}]);
    expect(client.get).toHaveBeenCalledTimes(2);
  });
  it("fresh VAT and invoice info re-read only their own entries; unrelated cached reference data survives", async () => {
    readonlyCache.invalidate();
    const client = makeClient();
    readonlyCache.set("connection:0:/vat_info", { vat_number: "EE100000001" });
    readonlyCache.set("connection:0:/invoice_info", { invoice_company_name: "Vana OÜ" });
    readonlyCache.set("connection:0:/accounts:all", ["cached accounts"]);
    readonlyCache.set("connection:1:/vat_info", { vat_number: "EE100000002" });
    vi.mocked(client.get).mockImplementation(async (path: string) =>
      path === "/vat_info" ? { vat_number: "EE123456789" } : { invoice_company_name: "Seppo AI OÜ" });
    const api = new ReferenceDataApi(client);
    expect(await api.getVatInfo()).toEqual({ vat_number: "EE100000001" });
    expect(await api.getInvoiceInfo()).toEqual({ invoice_company_name: "Vana OÜ" });
    expect(client.get).not.toHaveBeenCalled();
    expect(await api.getVatInfo({ fresh: true })).toEqual({ vat_number: "EE123456789" });
    expect(await api.getInvoiceInfo({ fresh: true })).toEqual({ invoice_company_name: "Seppo AI OÜ" });
    expect(vi.mocked(client.get).mock.calls.map(call => call[0])).toEqual(["/vat_info", "/invoice_info"]);
    expect(await api.getAccounts()).toEqual(["cached accounts"]);
    expect(readonlyCache.get("connection:1:/vat_info")).toEqual({ vat_number: "EE100000002" });
    expect(client.get).toHaveBeenCalledTimes(2);
  });
  beforeEach(() => {
    readonlyCache.invalidate();
  });

  it.each(writeCases)("$label success invalidates the affected readonly cache", async row => {
    const client = makeClient();
    vi.mocked(client[row.method]).mockResolvedValue(OK);
    readonlyCache.set(row.cacheKey, "stale");
    readonlyCache.set("connection:0:/accounts:all", "unrelated");

    await expect(row.call(new ReferenceDataApi(client))).resolves.toEqual(OK);

    expect(readonlyCache.get(row.cacheKey)).toBeUndefined();
    expect(readonlyCache.get("connection:0:/accounts:all")).toBe("unrelated");
  });

  // Every ambiguous transport outcome must be classified by each adapter, not
  // only by the shared classifier unit tests.
  const ambiguousCases = writeCases.flatMap(row =>
    (["network", 408, 500] as const).map(status => ({ ...row, status })));

  it.each(ambiguousCases)("$label $status → MutationIndeterminateError with cache eviction", async row => {
    const client = makeClient();
    vi.mocked(client[row.method]).mockRejectedValue(new HttpError("ambiguous", row.status, row.method.toUpperCase() as HttpMethod, "/x"));
    readonlyCache.set(row.cacheKey, "stale");

    const error = await row.call(new ReferenceDataApi(client)).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(MutationIndeterminateError);
    expect(error).toMatchObject({
      category: "mutation_indeterminate",
      mutationMayHaveOccurred: true,
      operation: row.operation,
      entity: row.entity,
      entityId: row.entityId,
      businessKey: row.businessKey,
      cause: { status: row.status },
    });
    expect((error as MutationIndeterminateError).nextAction).toMatch(/^Re-read .* before deciding whether to retry/);
    expect(readonlyCache.get(row.cacheKey)).toBeUndefined();
  });

  it.each(writeCases)("$label 422 is definitive: rethrown unchanged, cache kept", async row => {
    const client = makeClient();
    const rejection = new HttpError("unprocessable", 422, row.method.toUpperCase() as HttpMethod, "/x");
    vi.mocked(client[row.method]).mockRejectedValue(rejection);
    readonlyCache.set(row.cacheKey, "cached");

    await expect(row.call(new ReferenceDataApi(client))).rejects.toBe(rejection);
    expect(readonlyCache.get(row.cacheKey)).toBe("cached");
  });
});
