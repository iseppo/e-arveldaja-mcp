import type { HttpClient } from "../http-client.js";
import type {
  Account, AccountDimension, Currency, SaleArticle, PurchaseArticle,
  Template, CompanyInvoiceInfo, CompanyVatInfo, Project, InvoiceSeries,
  BankAccount, ApiResponse, PaginatedResponse
} from "../types/api.js";
import { Cache } from "../cache.js";
import { referenceWriter, rikReader, type RikReader } from "./rik-write.js";
import { appendPage, validatePage, verifyPageReset } from "./pagination.js";
import { shareRead } from "./shared-read.js";

const REFERENCE_TTL_SECONDS = 600; // 10 min cache for reference data

export const readonlyCache = new Cache(REFERENCE_TTL_SECONDS);

function readonlyCacheKey(client: RikReader, key: string): string {
  return `${client.cacheNamespace}:${key}`;
}

function invalidateReadonlyCache(client: RikReader, pattern: string): void {
  readonlyCache.invalidate(readonlyCacheKey(client, pattern));
}

async function readonlyCachedGet<T>(
  client: RikReader,
  path: string,
  requestOptions: { excludeFromAuthBrake?: boolean; signal?: AbortSignal } = {},
): Promise<T> {
  const cacheKey = readonlyCacheKey(client, path);
  const readonlyCached = readonlyCache.get<T>(cacheKey);
  if (readonlyCached !== undefined) return readonlyCached;
  // Capture generation BEFORE the network round-trip. If a mutator invalidates
  // the cache while this request is in flight, the generation bumps and
  // setIfSameGeneration will discard the now-stale result instead of polluting
  // the cache for ~10 minutes.
  const gen = readonlyCache.generation;
  const result = await client.get<T>(path, undefined, requestOptions);
  readonlyCache.setIfSameGeneration(cacheKey, result, gen, REFERENCE_TTL_SECONDS);
  return result;
}

async function readonlyCachedGetAll<T>(client: RikReader, path: string): Promise<T[]> {
  const cacheKey = readonlyCacheKey(client, `${path}:all`);
  const readonlyCached = readonlyCache.get<T[]>(cacheKey);
  if (readonlyCached !== undefined) return readonlyCached;
  return shareRead(readonlyCache, cacheKey, () => client.assertReadAllowed(), () => readReferenceList<T>(client, path, cacheKey));
}

async function readReferenceList<T>(client: RikReader, path: string, cacheKey: string): Promise<T[]> {
  const gen = readonlyCache.generation;

  // First request - detect if paginated or plain array
  const first = await client.get<T[] | PaginatedResponse<T>>(path);

  let allItems: T[];

  if (Array.isArray(first)) {
    // Plain array response (accounts, currencies, templates, etc.)
    allItems = first;
  } else {
    // A partial chart can make one of several dimensions look unique.
    // Cache only a complete walk with a stable page count.
    const start = validatePage<T>(first, 1);
    const observed = [start];
    let pinnedTotalItems = start.total_items;
    const seenIds = new Set<string>();
    allItems = [];
    appendPage(start, start.total_pages, seenIds, allItems);
    const maxPages = 200;
    if (start.total_pages > maxPages) throw new Error(`Reference data ${path} exceeds ${maxPages} pages.`);
    for (let page = 2; page <= start.total_pages; page++) {
      const next = await client.get<PaginatedResponse<T>>(path, { page });
      const validated = validatePage<T>(next, page, start.total_pages);
      if (next.total_pages === 1 && validated.items.length === 0) {
        await verifyPageReset(observed, page, n => client.get(path, n === 1 ? undefined : { page: n }));
      }
      pinnedTotalItems ??= validated.total_items;
      appendPage(validated, start.total_pages, seenIds, allItems, pinnedTotalItems);
      observed.push(validated);
    }
  }

  readonlyCache.setIfSameGeneration(cacheKey, allItems, gen, REFERENCE_TTL_SECONDS);
  return allItems;
}

export class ReferenceDataApi {
  private readonly client: RikReader;
  private readonly write: ReturnType<typeof referenceWriter>;

  constructor(client: HttpClient) {
    this.client = rikReader(client);
    this.write = referenceWriter(client, prefix => invalidateReadonlyCache(client, prefix));
  }

  // Chart of accounts. `fresh` drops the 10-minute cache key first (the
  // non-deductible VAT proofs need the chart as it is now).
  async getAccounts(options: { fresh?: boolean } = {}): Promise<Account[]> {
    if (options.fresh === true) readonlyCache.invalidateExact(readonlyCacheKey(this.client, "/accounts:all"));
    return readonlyCachedGetAll<Account>(this.client, "/accounts");
  }

  async getAccount(id: number): Promise<Account | undefined> {
    const accounts = await this.getAccounts();
    return accounts.find(a => a.id === id);
  }

  // Account dimensions
  async getAccountDimensions(options: {fresh?: boolean} = {}): Promise<AccountDimension[]> {
    if (options.fresh) readonlyCache.invalidateExact(readonlyCacheKey(this.client, "/account_dimensions:all"));
    return readonlyCachedGetAll<AccountDimension>(this.client, "/account_dimensions");
  }

  // Currencies
  async getCurrencies(): Promise<Currency[]> {
    return readonlyCachedGetAll<Currency>(this.client, "/currencies");
  }

  // Sale articles
  async getSaleArticles(): Promise<SaleArticle[]> {
    return readonlyCachedGetAll<SaleArticle>(this.client, "/sale_articles");
  }

  // Purchase articles
  async getPurchaseArticles(): Promise<PurchaseArticle[]> {
    return readonlyCachedGetAll<PurchaseArticle>(this.client, "/purchase_articles");
  }

  // Templates
  async getTemplates(): Promise<Template[]> {
    return readonlyCachedGetAll<Template>(this.client, "/templates");
  }

  // Invoice info. `fresh` drops only this key first (the own-company identity
  // re-check before a booking needs it as it is now).
  /** `excludeFromAuthBrake`, `signal`: see `RequestOptions` (hidden audit-label lookup only). */
  async getInvoiceInfo(options: { fresh?: boolean; excludeFromAuthBrake?: boolean; signal?: AbortSignal } = {}): Promise<CompanyInvoiceInfo> {
    if (options.fresh === true) readonlyCache.invalidateExact(readonlyCacheKey(this.client, "/invoice_info"));
    return readonlyCachedGet<CompanyInvoiceInfo>(this.client, "/invoice_info", {
      excludeFromAuthBrake: options.excludeFromAuthBrake,
      signal: options.signal,
    });
  }

  async updateInvoiceInfo(data: Partial<CompanyInvoiceInfo>): Promise<ApiResponse> {
    return this.write({ resource: "/invoice_info", action: "update", body: data });
  }

  // VAT info. `fresh` drops only this key first, as for invoice info.
  async getVatInfo(options: { fresh?: boolean; excludeFromAuthBrake?: boolean } = {}): Promise<CompanyVatInfo> {
    if (options.fresh === true) readonlyCache.invalidateExact(readonlyCacheKey(this.client, "/vat_info"));
    return readonlyCachedGet<CompanyVatInfo>(this.client, "/vat_info", {
      excludeFromAuthBrake: options.excludeFromAuthBrake,
    });
  }

  // Projects (read-only list)
  async getProjects(): Promise<Project[]> {
    return readonlyCachedGetAll<Project>(this.client, "/projects");
  }

  // Invoice series
  /** `fresh`: bypass the reference-data cache (the default series decides a proposed invoice number). */
  async getInvoiceSeries(options: { fresh?: boolean } = {}): Promise<InvoiceSeries[]> {
    if (options.fresh) invalidateReadonlyCache(this.client, "/invoice_series");
    return readonlyCachedGetAll<InvoiceSeries>(this.client, "/invoice_series");
  }

  async getInvoiceSeriesOne(id: number): Promise<InvoiceSeries> {
    return this.client.get<InvoiceSeries>(`/invoice_series/${id}`);
  }

  async createInvoiceSeries(data: Partial<InvoiceSeries>): Promise<ApiResponse> {
    return this.write({ resource: "/invoice_series", action: "create", body: data });
  }

  async updateInvoiceSeries(id: number, data: Partial<InvoiceSeries>): Promise<ApiResponse> {
    return this.write({ resource: "/invoice_series", action: "update", id, body: data });
  }

  async deleteInvoiceSeries(id: number): Promise<ApiResponse> {
    return this.write({ resource: "/invoice_series", action: "delete", id });
  }

  // Bank accounts
  /** `fresh`: bypass the reference-data cache (e.g. an execute re-checking account ownership). */
  async getBankAccounts(options: { fresh?: boolean } = {}): Promise<BankAccount[]> {
    if (options.fresh) invalidateReadonlyCache(this.client, "/bank_accounts");
    return readonlyCachedGetAll<BankAccount>(this.client, "/bank_accounts");
  }

  async getBankAccount(id: number): Promise<BankAccount> {
    return this.client.get<BankAccount>(`/bank_accounts/${id}`);
  }

  // A bank-account write evicts only the /bank_accounts cache. Each bank
  // account reads back with an accounts_dimensions_id, so if RIK also creates,
  // renames or removes that linked dimension on these writes, a cached
  // /account_dimensions list stays stale for up to REFERENCE_TTL_SECONDS.
  // The OpenAPI spec (2026-12-19) documents no such side effect and it is not
  // live-verified, so the eviction is deliberately not widened; callers that
  // need the current dimensions after a bank-account edit use clear_cache.
  async createBankAccount(data: Partial<BankAccount>): Promise<ApiResponse> {
    return this.write({ resource: "/bank_accounts", action: "create", body: data });
  }

  async updateBankAccount(id: number, data: Partial<BankAccount>): Promise<ApiResponse> {
    return this.write({ resource: "/bank_accounts", action: "update", id, body: data });
  }

  async deleteBankAccount(id: number): Promise<ApiResponse> {
    return this.write({ resource: "/bank_accounts", action: "delete", id });
  }
}
