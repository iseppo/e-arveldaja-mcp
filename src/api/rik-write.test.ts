import { afterEach, describe, expect, it, vi } from "vitest";
import { HttpError, type HttpClient, type HttpMethod } from "../http-client.js";
import { MutationIndeterminateError } from "../mutation-outcome.js";
import { cache } from "./base-resource.js";
import { ClientsApi } from "./clients.api.js";
import { JournalsApi } from "./journals.api.js";
import { ProductsApi } from "./products.api.js";
import { PurchaseInvoicesApi } from "./purchase-invoices.api.js";
import { ReferenceDataApi, readonlyCache } from "./readonly.api.js";
import { SaleInvoicesApi } from "./sale-invoices.api.js";
import { TransactionsApi } from "./transactions.api.js";

// An independent inventory of the public methods. No imports from the writer:
// changing the production endpoint map must not change the test oracle.
function fixture(failure?: Error) {
  const response = { code: 200, messages: [] };
  const dispatch = vi.fn(async (_method: HttpMethod, _path: string, _body: unknown) => {
    if (failure) throw failure;
    return response;
  });
  const get = vi.fn(async (): Promise<unknown> => ({ id: 7, status: "PROJECT", amount: 25, date: "2026-01-01" }));
  const client = {
    cacheNamespace: "wire", get,
    post: (path: string, body: unknown) => dispatch("POST", path, body),
    patch: (path: string, body: unknown) => dispatch("PATCH", path, body),
    delete: (path: string) => dispatch("DELETE", path, undefined),
    request: (path: string, options: { method: HttpMethod; body: unknown }) => dispatch(options.method, path, options.body),
  } as unknown as HttpClient;
  return {
    dispatch, response, get,
    clients: new ClientsApi(client), products: new ProductsApi(client), journals: new JournalsApi(client),
    sales: new SaleInvoicesApi(client), purchases: new PurchaseInvoicesApi(client),
    transactions: new TransactionsApi(client), reference: new ReferenceDataApi(client),
  };
}

const journal = ["/journals", "/transactions"];
const purchases = ["/purchase_invoices", ...journal];
const sales = ["/sale_invoices", ...journal];
const payments = ["/transactions", "/journals", "/sale_invoices", "/purchase_invoices"];
const distributions = [{ related_table: "accounts", related_id: 5010, related_sub_id: 4, amount: 25 }];
type Contract = [
  method: HttpMethod, path: string, body: unknown, affected: string[],
  invoke: (api: ReturnType<typeof fixture>) => Promise<unknown>,
];
const contracts: Contract[] = [
  ["POST", "/clients", { name: "A" }, ["/clients"], api => api.clients.create({ name: "A" })],
  ["PATCH", "/clients/7", { name: "B" }, ["/clients"], api => api.clients.update(7, { name: "B" })],
  ["DELETE", "/clients/7", undefined, ["/clients"], api => api.clients.delete(7)],
  ["PUT", "/journals/7/document_user", { name: "a.pdf", contents: "YQ==" }, ["/journals"], api => api.journals.uploadDocument(7, "a.pdf", "YQ==")],
  ["DELETE", "/journals/7/document_user", undefined, ["/journals"], api => api.journals.deleteDocument(7)],
  ["PATCH", "/clients/7/deactivate", {}, ["/clients"], api => api.clients.deactivate(7)],
  ["PATCH", "/clients/7/reactivate", {}, ["/clients"], api => api.clients.restore(7)],
  ["PATCH", "/products/7/deactivate", {}, ["/products"], api => api.products.deactivate(7)],
  ["PATCH", "/products/7/reactivate", {}, ["/products"], api => api.products.restore(7)],
  ["PATCH", "/journals/7/register", {}, journal, api => api.journals.confirm(7)],
  ["PATCH", "/journals/7/invalidate", {}, journal, api => api.journals.invalidate(7)],
  ["PATCH", "/purchase_invoices/7/register", {}, purchases, api => api.purchases.confirm(7)],
  ["PATCH", "/purchase_invoices/7/invalidate", {}, purchases, api => api.purchases.invalidate(7)],
  ["PATCH", "/sale_invoices/7/register", {}, sales, api => api.sales.confirm(7)],
  ["PATCH", "/sale_invoices/7/invalidate", {}, sales, api => api.sales.invalidate(7)],
  ["PATCH", "/sale_invoices/7/deliver", { send_einvoice: true, send_email: false }, ["/sale_invoices", "/journals"], api => api.sales.sendEinvoice(7, { send_einvoice: true, send_email: false })],
  ["PATCH", "/transactions/7/register", distributions, payments, api => api.transactions.confirm(7, structuredClone(distributions))],
  ["PATCH", "/transactions/7/invalidate", {}, payments, api => api.transactions.invalidate(7)],
  ["PATCH", "/invoice_info", { address: "A" }, ["/invoice_info"], api => api.reference.updateInvoiceInfo({ address: "A" })],
  ["POST", "/invoice_series", { number_prefix: "P" }, ["/invoice_series"], api => api.reference.createInvoiceSeries({ number_prefix: "P" })],
  ["PATCH", "/invoice_series/7", { term_days: 9 }, ["/invoice_series"], api => api.reference.updateInvoiceSeries(7, { term_days: 9 })],
  ["DELETE", "/invoice_series/7", undefined, ["/invoice_series"], api => api.reference.deleteInvoiceSeries(7)],
  ["POST", "/bank_accounts", { account_no: "A" }, ["/bank_accounts"], api => api.reference.createBankAccount({ account_no: "A" })],
  ["PATCH", "/bank_accounts/7", { account_no: "B" }, ["/bank_accounts"], api => api.reference.updateBankAccount(7, { account_no: "B" })],
  ["DELETE", "/bank_accounts/7", undefined, ["/bank_accounts"], api => api.reference.deleteBankAccount(7)],
];

const sentinels = [
  ...["/clients", "/products", ...payments].map(prefix => ({ store: cache, prefix })),
  ...["/invoice_info", "/invoice_series", "/bank_accounts"].map(prefix => ({ store: readonlyCache, prefix })),
];

afterEach(() => {
  cache.invalidate();
  readonlyCache.invalidate();
});

it("accepts live RIK success bodies (HTTP 200, code 0) on create, update and delete", async () => {
  const api = fixture();
  api.dispatch.mockResolvedValueOnce({ code: 0, created_object_id: 14624112, messages: ["Outgoing payment has been saved."] } as unknown as typeof api.response);
  await expect(api.clients.create({ name: "New" } as never)).resolves.toMatchObject({ code: 0, created_object_id: 14624112 });
  api.dispatch.mockResolvedValueOnce({ code: 0, messages: ["Saved."] } as unknown as typeof api.response);
  await expect(api.clients.update(7, { name: "New" })).resolves.toMatchObject({ code: 0 });
  api.dispatch.mockResolvedValueOnce({ code: 0, messages: [] } as unknown as typeof api.response);
  await expect(api.clients.delete(7)).resolves.toBeDefined();
});

it.each([null, { name: "document", contents: "AAAA" }, { code: 409, messages: ["rejected"] }, { code: 200, messages: 1 }])(
  "treats a contradictory mutation response as unknown and evicts cached state (%j)", async body => {
    const api = fixture();
    api.dispatch.mockResolvedValueOnce(body as unknown as typeof api.response);
    cache.set("wire:/clients:list", 1);
    await expect(api.clients.update(7, { name: "New" })).rejects.toBeInstanceOf(MutationIndeterminateError);
    expect(cache.get("wire:/clients:list")).toBeUndefined();
    expect(api.dispatch).toHaveBeenCalledOnce();
  });

it("refuses to cache an incomplete chart even when the last page omits total_items", async () => {
  const api = fixture();
  api.get.mockResolvedValueOnce({ current_page: 1, total_pages: 2, total_items: 3, items: [{ id: 31 }] })
    .mockResolvedValueOnce({ current_page: 2, total_pages: 2, items: [{ id: 32 }] })
    .mockResolvedValueOnce({ current_page: 1, total_pages: 1, total_items: 2, items: [{ id: 31 }] })
    .mockResolvedValueOnce([{ id: 31 }, { id: 32 }]);
  await expect(api.reference.getAccountDimensions()).rejects.toThrow(/total_items/);
  await expect(api.reference.getAccountDimensions()).rejects.toThrow(/total_items/);
  await expect(api.reference.getAccountDimensions()).resolves.toHaveLength(2);
});

it.each(["no string conversion", "throwing status", "throwing message"])("preserves uncertainty on %s", async mode => {
  const api = fixture();
  const failure: unknown = mode === "no string conversion" ? Object.create(null)
    : Object.defineProperty(new HttpError("unknown", 503, "POST", "/clients"),
      mode === "throwing status" ? "status" : "message", { get() { throw new Error("unavailable"); } });
  api.dispatch.mockRejectedValueOnce(failure);
  cache.set("wire:/clients:list", "stale");
  const result = api.clients.create({ name: "A" });
  await expect(result).rejects.toBeInstanceOf(MutationIndeterminateError);
  await expect(result).rejects.toMatchObject({ businessKey: "/clients:create", mutationMayHaveOccurred: true });
  expect(cache.get("wire:/clients:list")).toBeUndefined();
  expect(api.dispatch).toHaveBeenCalledOnce();
});

it.each([202, 206, 207, 299])("does not claim registration on code %i", async code => {
  const api = fixture();
  api.response.code = code;
  await expect(api.journals.confirm(7)).rejects.toMatchObject({ category: "mutation_indeterminate" });
});

it("rejects a malformed POST identifier at the shared boundary", async () => {
  const api = fixture();
  Object.assign(api.response, { code: 201, created_object_id: 0 });
  await expect(api.journals.create({})).rejects.toMatchObject({ category: "mutation_indeterminate" });
});

describe.each(contracts)("RIK %s %s", (method, path, body, affected, invoke) => {
  it.each([200, 409, 408, 503])("dispatches once and preserves the cache and failure contract on %i", async status => {
    const failure = status === 200 ? undefined : new HttpError("synthetic", status, method, path);
    const api = fixture(failure);
    for (const { store, prefix } of sentinels) {
      store.set("wire:" + prefix + ":list", 1);
      store.set("other:" + prefix + ":list", 2);
    }

    const registration = path === "/transactions/7/register";
    const result = invoke(api);
    // Bank registration awaits its own lock and final material checks first.
    if (!registration) expect(api.dispatch).toHaveBeenCalledOnce();
    if (!failure) await expect(result).resolves.toBe(api.response);
    else if (status === 409) await expect(result).rejects.toBe(failure);
    else {
      await expect(result).rejects.toBeInstanceOf(MutationIndeterminateError);
      await expect(result).rejects.toMatchObject({ affectedCaches: affected, mutationMayHaveOccurred: true });
    }
    expect(api.dispatch.mock.calls).toEqual([[method, path, body]]);
    for (const { store, prefix } of sentinels) {
      const evicted = status === 409 ? registration && prefix === "/transactions" : affected.includes(prefix);
      expect(store.get("wire:" + prefix + ":list"), prefix).toBe(evicted ? undefined : 1);
      expect(store.get("other:" + prefix + ":list"), prefix).toBe(2);
    }
  });
});

it("reads the transaction live even when a concurrent lookup repopulates the cache after a lost reply", async () => {
  const api = fixture();
  api.get.mockResolvedValueOnce({ id: 7, status: "PROJECT", amount: 25 }).mockResolvedValueOnce({ id: 7, status: "CONFIRMED" });
  let filled = false;
  api.dispatch.mockImplementationOnce(async () => {
    // Let the transport rejection reach the writer, then model another read
    // completing before the domain's status observation resumes.
    queueMicrotask(() => queueMicrotask(() => {
      cache.set("wire:/transactions:7", { id: 7, status: "PROJECT" });
      filled = true;
    }));
    throw new HttpError("lost", "network", "PATCH", "/transactions/7/register");
  });
  await expect(api.transactions.confirm(7, distributions)).rejects.toMatchObject({
    observed_status: "CONFIRMED", registration: "unknown", rollback: "not_attempted",
  });
  expect(filled).toBe(true);
  expect(api.get).toHaveBeenCalledTimes(2);
  expect(api.dispatch).toHaveBeenCalledOnce();
});

it("does not report mutation_occurred false when an uncertain confirm reads back CONFIRMED", async () => {
  const api = fixture(new HttpError("lost", "network", "PATCH", "/transactions/7/register"));
  api.get.mockReset().mockResolvedValueOnce({ id: 7, status: "PROJECT", amount: 25 }).mockResolvedValueOnce({ id: 7, status: "CONFIRMED" });
  await expect(api.transactions.confirm(7, distributions)).rejects.toMatchObject({
    observed_status: "CONFIRMED", mutation_occurred: true, mutation_may_have_occurred: true, automatic_retry_forbidden: true,
  });
});

it("discards even the PROJECT observation made after an uncertain registration", async () => {
  const api = fixture(new HttpError("lost", "network", "PATCH", "/transactions/7/register"));
  await expect(api.transactions.confirm(7, distributions)).rejects.toMatchObject({ observed_status: "PROJECT", mutation_occurred: false });
  expect(api.get).toHaveBeenCalledTimes(2);
  api.get.mockResolvedValueOnce({ id: 7, status: "CONFIRMED" });
  await expect(api.transactions.get(7)).resolves.toMatchObject({ status: "CONFIRMED" });
  expect(api.get).toHaveBeenCalledTimes(3);
});

it("clears every payment-related family even when the ambiguity readback fails", async () => {
  const api = fixture(new HttpError("lost", "network", "PATCH", "/transactions/7/register"));
  api.get.mockResolvedValueOnce({ id: 7, status: "PROJECT", amount: 25 }).mockImplementationOnce(async () => {
    // A concurrent reader could refill any of these while registration is in doubt.
    for (const prefix of payments) cache.set("wire:" + prefix + ":list", "stale");
    throw new Error("cannot check status");
  });
  await expect(api.transactions.confirm(7, distributions)).rejects.toMatchObject({
    observed_status: "UNKNOWN", registration: "unknown", rollback: "not_attempted",
  });
  expect(api.get).toHaveBeenCalledTimes(2);
  expect(api.dispatch).toHaveBeenCalledOnce();
  for (const prefix of payments) expect(cache.get("wire:" + prefix + ":list")).toBeUndefined();
});

it.each(["resource", "reference"] as const)("fences a late %s read across a successful write", async family => {
  const api = fixture();
  const read = () => family === "resource" ? api.clients.get(7) : api.reference.getInvoiceInfo();
  let release!: () => void;
  api.get.mockReturnValueOnce(new Promise(resolve => { release = () => resolve({ id: 7, address: "old" }); }));
  const stale = read();
  if (family === "resource") await api.clients.update(7, { name: "new" });
  else await api.reference.updateInvoiceInfo({ address: "new" });
  release();
  await stale;
  api.get.mockResolvedValueOnce({ id: 7, address: "new" });
  await expect(read()).resolves.toMatchObject({ address: "new" });
  expect(api.get).toHaveBeenCalledTimes(2);
});
