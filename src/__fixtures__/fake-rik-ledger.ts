import { ClientsApi } from "../api/clients.api.js";
import { JournalsApi } from "../api/journals.api.js";
import { ProductsApi } from "../api/products.api.js";
import { PurchaseInvoicesApi } from "../api/purchase-invoices.api.js";
import { ReferenceDataApi } from "../api/readonly.api.js";
import { SaleInvoicesApi } from "../api/sale-invoices.api.js";
import { TransactionsApi } from "../api/transactions.api.js";
import { HttpError, type HttpClient } from "../http-client.js";
import type { ApiContext } from "../tools/crud/shared.js";
import type { Account, AccountDimension, BankAccount, Client, Journal, Posting, Transaction, TransactionDistribution } from "../types/api.js";

// A SYNTHETIC, stateful, in-memory fake of the RIK e-arveldaja REST surface the
// bank flows use. It sits BELOW the real API classes (TransactionsApi,
// JournalsApi, ReferenceDataApi, …): every tool under test runs its real
// client-side code (caching, pagination, write layer, confirm guards) against
// it. Known live quirks it reproduces:
// - GET /transactions and GET /transactions/{id} read `type` back as "C" for
//   every row, whatever was POSTed; the POSTed type still decides the cash
//   leg at registration (reference_rik_api_readback_quirks).
// - PATCH /transactions/{id}/register returns no created_object_id, the
//   registration journal has document_number null and the transaction carries
//   no journal id (reference_register_no_docnumber).
// - registration needs a client ("buyer or supplier is missing").
// - ref_number is capped at 20 characters (409 otherwise).
// - list pages carry no total_items; a page past the end is
//   {current_page: N+1, total_pages: 1, items: []}.
// - the journal list omits postings (listAllWithPostings fetches each one).
// - confirmed item readback uses relation_table "accounts" with the native
//   composite relation_id `${accounts_id}${accounts_dimensions_id}`.

const PAGE_SIZE = 100;

type Row = Record<string, unknown>;

export interface FakeBankAccountSpec {
  dimensionId: number;
  accountsId: number;
  iban: string;
  name: string;
  beneficiary?: string;
}

export interface FakeLedgerOptions {
  companyName?: string;
  bankAccounts: FakeBankAccountSpec[];
  /** Extra chart accounts (id = account number); dimensions optional. */
  accounts?: Array<{ id: number; name: string; type?: string; dimensions?: Array<{ id: number; title: string }> }>;
  clients?: Array<{ id: number; name: string; code?: string }>;
}

export interface FakeMutation {
  method: "POST" | "PATCH" | "DELETE";
  path: string;
  body?: unknown;
  /** The id a successful create answered with (the scenario movement check maps writes through it). */
  created_id?: number;
}

interface StoredTransaction extends Row {
  id: number;
  /** The type POSTed — honoured at registration, never read back. */
  stored_type: "C" | "D";
}

let fakeLedgerCount = 0;

const round2 = (value: number) => Math.round(value * 100) / 100;

function conflict(method: "GET" | "POST" | "PATCH" | "DELETE", path: string, message: string): HttpError {
  return new HttpError(`HTTP 409 ${method} ${path}`, 409, method, path, { upstream_detail: message });
}

export class FakeRikLedger {
  readonly transactions = new Map<number, StoredTransaction>();
  readonly journals = new Map<number, Journal & { id: number }>();
  readonly clients = new Map<number, Client & { id: number }>();
  readonly bankAccounts: BankAccount[];
  readonly dimensions: AccountDimension[];
  readonly accounts: Account[];
  readonly mutations: FakeMutation[] = [];
  /** Journals and bank rows a test seeded (no mutation is recorded for them), in seeding order. */
  readonly seeded: { journals: number[]; rows: number[] } = { journals: [], rows: [] };
  readonly companyName: string;
  readonly companyClientId: number;
  private nextTransactionId = 1001;
  private nextJournalId = 50001;
  private nextClientId = 7001;
  readonly client: HttpClient;
  readonly api: ApiContext;

  constructor(options: FakeLedgerOptions) {
    this.companyName = options.companyName ?? "Synthetic Own OÜ";
    this.bankAccounts = options.bankAccounts.map((bank, index) => ({
      id: index + 1,
      account_name_est: bank.name,
      account_name_eng: bank.name,
      account_no: bank.iban,
      iban_code: bank.iban,
      beneficiary_name: bank.beneficiary ?? this.companyName,
      accounts_dimensions_id: bank.dimensionId,
    }));
    const bankAccountIds = [...new Set(options.bankAccounts.map(bank => bank.accountsId))];
    this.dimensions = [
      ...options.bankAccounts.map(bank => ({ id: bank.dimensionId, accounts_id: bank.accountsId, title_est: bank.name, is_deleted: false })),
      ...(options.accounts ?? []).flatMap(account => (account.dimensions ?? []).map(dimension => ({ id: dimension.id, accounts_id: account.id, title_est: dimension.title, is_deleted: false }))),
    ];
    this.accounts = [
      ...bankAccountIds.map(id => chartAccount(id, `Pank ${id}`, "Varad", "D")),
      ...(options.accounts ?? []).map(account => chartAccount(account.id, account.name, account.type ?? "Kulud", account.type === "Varad" || (account.type ?? "Kulud") === "Kulud" ? "D" : "C")),
    ];
    this.companyClientId = this.addClient(this.companyName);
    for (const client of options.clients ?? []) this.clients.set(client.id, liveClient(client.id, client.name, client.code));

    const namespace = `fake-rik-${++fakeLedgerCount}-${Math.random().toString(16).slice(2)}`;
    const client = {
      cacheNamespace: namespace,
      connectionFingerprint: namespace,
      apiBaseUrl: `https://${namespace}.invalid/v1`,
      get: async (path: string, params?: Record<string, unknown>) => this.get(path, params),
      post: async (path: string, body: unknown) => this.write("POST", path, body),
      patch: async (path: string, body: unknown) => this.write("PATCH", path, body),
      delete: async (path: string) => this.write("DELETE", path, undefined),
      request: async (path: string, init: { method?: string; body?: unknown }) => {
        if (init.method === "GET" || init.method === undefined) return this.get(path, undefined);
        return this.write(init.method as "POST" | "PATCH" | "DELETE", path, init.body);
      },
    } as unknown as HttpClient;
    this.client = client;
    this.api = {
      clients: new ClientsApi(client),
      products: new ProductsApi(client),
      journals: new JournalsApi(client),
      transactions: new TransactionsApi(client),
      saleInvoices: new SaleInvoicesApi(client),
      purchaseInvoices: new PurchaseInvoicesApi(client),
      readonly: new ReferenceDataApi(client),
    };
  }

  addClient(name: string, code?: string): number {
    const id = this.nextClientId++;
    this.clients.set(id, liveClient(id, name, code));
    return id;
  }

  /** Account number of a bank dimension. */
  accountOf(dimensionId: number): number {
    const dimension = this.dimensions.find(row => row.id === dimensionId);
    if (!dimension) throw new Error(`fake RIK: unknown dimension ${dimensionId}`);
    return dimension.accounts_id;
  }

  /** A hand-made, registered GENERAL journal (as entered in the e-arveldaja UI). */
  seedManualJournal(input: { date: string; postings: Array<{ accounts_id: number; accounts_dimensions_id?: number | null; type: "D" | "C"; amount: number }>; title?: string; document_number?: string | null }): number {
    const id = this.nextJournalId++;
    this.seeded.journals.push(id);
    this.journals.set(id, {
      id, number: id, title: input.title ?? "Manual transfer", effective_date: input.date, registered: true, is_deleted: false,
      operation_type: "GENERAL", document_number: input.document_number ?? null, cl_currencies_id: "EUR", clients_id: null,
      postings: input.postings.map((posting, index) => ({ id: id * 10 + index, journals_id: id, ...posting, base_amount: posting.amount, cl_currencies_id: "EUR", is_deleted: false })),
    } as Journal & { id: number });
    return id;
  }

  /**
   * A bank row the owner entered by hand (no WISE:/CAMT marker) and confirmed
   * against another own bank dimension: a CONFIRMED row plus its TRANSACTION
   * registration journal, as the UI would leave them. Not recorded as a mutation.
   */
  seedManualBankRow(input: { dimensionId: number; date: string; amount: number; counterDimensionId: number; description?: string }): number {
    const created = this.createTransaction({
      accounts_dimensions_id: input.dimensionId, type: input.amount > 0 ? "D" : "C", amount: Math.abs(input.amount),
      cl_currencies_id: "EUR", date: input.date, description: input.description ?? "Oma kontode vaheline ülekanne", clients_id: this.companyClientId,
    }) as { created_object_id: number };
    const id = created.created_object_id;
    this.seeded.rows.push(id);
    this.register(id, [{
      related_table: "accounts", related_id: this.accountOf(input.counterDimensionId), related_sub_id: input.counterDimensionId, amount: Math.abs(input.amount),
    }], `/transactions/${id}/register`);
    return id;
  }

  /** Live (non-deleted) transactions, as stored (with the true stored type). */
  liveTransactions(): StoredTransaction[] {
    return [...this.transactions.values()].filter(row => row.is_deleted !== true);
  }

  /** Signed EUR sum of registered, non-deleted postings on a dimension (D +, C −), in cents. */
  bookedCents(dimensionId: number): number {
    let cents = 0;
    for (const journal of this.journals.values()) {
      if (journal.is_deleted || journal.registered !== true) continue;
      for (const posting of journal.postings ?? []) {
        if (posting.is_deleted || posting.accounts_dimensions_id !== dimensionId) continue;
        const value = Math.round((posting.base_amount ?? posting.amount) * 100);
        cents += posting.type === "D" ? value : -value;
      }
    }
    return cents;
  }

  /** Signed cents of a stored transaction (D = money in). */
  signedCents(row: StoredTransaction): number {
    const value = Math.round(Number(row.base_amount ?? row.amount) * 100);
    return row.stored_type === "D" ? value : -value;
  }

  writeCount(): number {
    return this.mutations.length;
  }

  // ---------------------------------------------------------------- reads

  private readTransaction(row: StoredTransaction): Transaction {
    const { stored_type: _stored, ...rest } = row;
    return structuredClone({ ...rest, type: "C" }) as unknown as Transaction;
  }

  private page(items: unknown[], params?: Record<string, unknown>) {
    const requested = Number(params?.page ?? 1);
    const totalPages = Math.max(1, Math.ceil(items.length / PAGE_SIZE));
    if (requested > totalPages) return { current_page: requested, total_pages: 1, items: [] };
    return { current_page: requested, total_pages: totalPages, items: items.slice((requested - 1) * PAGE_SIZE, requested * PAGE_SIZE) };
  }

  private async get(rawPath: string, params?: Record<string, unknown>): Promise<unknown> {
    const path = rawPath.split("?")[0]!;
    let match: RegExpExecArray | null;
    switch (path) {
      case "/transactions":
        return this.page(this.liveTransactions().sort((a, b) => a.id - b.id).map(row => this.readTransaction(row)), params);
      case "/journals":
        return this.page([...this.journals.values()].sort((a, b) => a.id - b.id).map(journal => {
          const { postings: _postings, ...rest } = structuredClone(journal);
          return rest;
        }), params);
      case "/clients":
        return this.page([...this.clients.values()].map(client => structuredClone(client)), params);
      case "/sale_invoices":
      case "/purchase_invoices":
      case "/products":
        return this.page([], params);
      case "/bank_accounts": return structuredClone(this.bankAccounts);
      case "/account_dimensions": return structuredClone(this.dimensions);
      case "/accounts": return structuredClone(this.accounts);
      case "/currencies": return [{ id: "EUR" }, { id: "USD" }];
      case "/purchase_articles":
      case "/sale_articles":
      case "/templates":
      case "/projects":
      case "/invoice_series":
        return [];
      case "/invoice_info": return { invoice_company_name: this.companyName };
      case "/vat_info": return { vat_number: null, tax_refnumber: null };
    }
    if ((match = /^\/transactions\/(\d+)$/.exec(path))) {
      const row = this.transactions.get(Number(match[1]));
      if (!row || row.is_deleted === true) throw new HttpError(`HTTP 404 GET ${path}`, 404, "GET", path);
      return this.readTransaction(row);
    }
    if ((match = /^\/journals\/(\d+)$/.exec(path))) {
      const journal = this.journals.get(Number(match[1]));
      if (!journal) throw new HttpError(`HTTP 404 GET ${path}`, 404, "GET", path);
      return structuredClone(journal);
    }
    if ((match = /^\/clients\/(\d+)$/.exec(path))) {
      const client = this.clients.get(Number(match[1]));
      if (!client) throw new HttpError(`HTTP 404 GET ${path}`, 404, "GET", path);
      return structuredClone(client);
    }
    throw new Error(`fake RIK: unexpected GET ${path}`);
  }

  // --------------------------------------------------------------- writes

  private async write(method: "POST" | "PATCH" | "DELETE", rawPath: string, body: unknown): Promise<unknown> {
    const path = rawPath.split("?")[0]!;
    const mutation: FakeMutation = { method, path, ...(body !== undefined ? { body: structuredClone(body) } : {}) };
    this.mutations.push(mutation);
    const result = await this.applyWrite(method, path, body);
    const created = (result as { created_object_id?: unknown } | undefined)?.created_object_id;
    if (typeof created === "number") mutation.created_id = created;
    return result;
  }

  private async applyWrite(method: "POST" | "PATCH" | "DELETE", path: string, body: unknown): Promise<unknown> {
    let match: RegExpExecArray | null;
    if (method === "POST" && path === "/transactions") return this.createTransaction(body as Row);
    if (method === "POST" && path === "/clients") {
      const id = this.addClient(String((body as Row).name ?? "Client"), (body as Row).code as string | undefined);
      return { code: 200, created_object_id: id, messages: [] };
    }
    if (method === "PATCH" && (match = /^\/transactions\/(\d+)\/register$/.exec(path))) {
      return this.register(Number(match[1]), body as TransactionDistribution[], path);
    }
    if (method === "PATCH" && (match = /^\/transactions\/(\d+)\/invalidate$/.exec(path))) {
      return this.invalidate(Number(match[1]), path);
    }
    if (method === "PATCH" && (match = /^\/transactions\/(\d+)$/.exec(path))) {
      const row = this.liveRow(Number(match[1]), method, path);
      if (row.status !== "PROJECT") throw conflict(method, path, "Confirmed transaction cannot be changed.");
      const patch = { ...(body as Row) };
      delete patch.type;
      Object.assign(row, patch);
      return { code: 200, messages: [] };
    }
    if (method === "DELETE" && (match = /^\/transactions\/(\d+)$/.exec(path))) {
      const row = this.liveRow(Number(match[1]), method, path);
      if (row.status !== "PROJECT") throw conflict(method, path, "Confirmed transaction cannot be deleted.");
      row.is_deleted = true;
      return { code: 200, messages: [] };
    }
    if (method === "POST" && path === "/journals") {
      const input = body as Journal;
      const id = this.nextJournalId++;
      this.journals.set(id, {
        ...structuredClone(input), id, number: id, registered: false, is_deleted: false, operation_type: "GENERAL",
        postings: (input.postings ?? []).map((posting, index) => ({ ...posting, id: id * 10 + index, journals_id: id, is_deleted: false })),
      } as Journal & { id: number });
      return { code: 200, created_object_id: id, messages: [] };
    }
    if (method === "PATCH" && (match = /^\/journals\/(\d+)\/register$/.exec(path))) {
      const journal = this.journals.get(Number(match[1]));
      if (!journal || journal.is_deleted) throw conflict(method, path, "No such object.");
      journal.registered = true;
      return { code: 200, messages: [] };
    }
    throw new Error(`fake RIK: unexpected ${method} ${path}`);
  }

  private liveRow(id: number, method: "PATCH" | "DELETE", path: string): StoredTransaction {
    const row = this.transactions.get(id);
    if (!row || row.is_deleted === true) throw conflict(method, path, "No such object.");
    return row;
  }

  private createTransaction(body: Row): unknown {
    const path = "/transactions";
    if (typeof body.ref_number === "string" && body.ref_number.length > 20) throw conflict("POST", path, "ref_number is too long");
    const type = body.type === "D" ? "D" : "C";
    const dimension = this.dimensions.find(row => row.id === body.accounts_dimensions_id);
    if (!dimension || !this.bankAccounts.some(bank => bank.accounts_dimensions_id === dimension.id)) {
      throw conflict("POST", path, "Bank account not found.");
    }
    const id = this.nextTransactionId++;
    const currency = typeof body.cl_currencies_id === "string" ? body.cl_currencies_id : "EUR";
    const amount = Number(body.amount);
    const rate = typeof body.currency_rate === "number" ? body.currency_rate : null;
    const row: StoredTransaction = {
      bank_ref_number: null, bank_account_no: null, bank_account_name: null, ref_number: null, description: null, clients_id: null,
      ...structuredClone(body),
      id, stored_type: type, status: "PROJECT", is_deleted: false, accounts_id: dimension.accounts_id, cl_currencies_id: currency,
      base_amount: currency === "EUR" ? amount : rate ? round2(amount / rate) : amount,
    };
    delete row.type;
    this.transactions.set(id, row);
    return { code: 200, created_object_id: id, messages: [] };
  }

  private register(id: number, distributions: TransactionDistribution[], path: string): unknown {
    const row = this.liveRow(id, "PATCH", path);
    if (row.status !== "PROJECT") throw conflict("PATCH", path, "Transaction is already registered.");
    if (row.clients_id == null) throw conflict("PATCH", path, "Buyer or supplier is missing.");
    if (!Array.isArray(distributions) || distributions.length === 0) throw conflict("PATCH", path, "Distribution is missing.");
    const total = distributions.reduce((sum, dist) => sum + Math.round(dist.amount * 100), 0);
    const baseCents = Math.round(Number(row.base_amount ?? row.amount) * 100);
    if (total !== baseCents && total !== Math.round(Number(row.amount) * 100)) throw conflict("PATCH", path, "Distribution sum differs from the transaction amount.");
    const cashSide = row.stored_type;
    const otherSide = cashSide === "D" ? "C" : "D";
    const journalId = this.nextJournalId++;
    const postings: Posting[] = [{
      id: journalId * 10, journals_id: journalId, accounts_id: Number(row.accounts_id), accounts_dimensions_id: Number(row.accounts_dimensions_id),
      type: cashSide, amount: baseCents / 100, base_amount: baseCents / 100, cl_currencies_id: "EUR", is_deleted: false,
    }];
    const items: Row[] = [];
    distributions.forEach((dist, index) => {
      if (dist.related_table !== "accounts") throw conflict("PATCH", path, `fake RIK supports only account distributions (got ${dist.related_table}).`);
      const account = this.accounts.find(row => row.id === dist.related_id);
      if (!account) throw conflict("PATCH", path, `Account ID=${dist.related_id} not found.`);
      const dims = this.dimensions.filter(row => row.accounts_id === account.id);
      if (dims.length > 0 && dist.related_sub_id === undefined) throw conflict("PATCH", path, `Entry cannot be made directly to the account ${account.id} since it has dimensions`);
      if (dist.related_sub_id !== undefined && !dims.some(row => row.id === dist.related_sub_id)) throw conflict("PATCH", path, `Dimension ID=${dist.related_sub_id} not found.`);
      if (dist.related_sub_id === row.accounts_dimensions_id) throw conflict("PATCH", path, "Cannot register a transaction against its own bank account.");
      postings.push({
        id: journalId * 10 + index + 1, journals_id: journalId, accounts_id: account.id, accounts_dimensions_id: dist.related_sub_id ?? null,
        type: otherSide, amount: dist.amount, base_amount: dist.amount, cl_currencies_id: "EUR", is_deleted: false,
      });
      items.push({
        id: journalId * 10 + index + 1, relation_table: "accounts", accounts_id: account.id, accounts_dimensions_id: dist.related_sub_id ?? null,
        relation_id: dist.related_sub_id !== undefined ? Number(`${account.id}${dist.related_sub_id}`) : account.id,
        amount: dist.amount, base_amount: dist.amount, cl_currencies_id: "EUR",
      });
    });
    const client = this.clients.get(Number(row.clients_id));
    this.journals.set(journalId, {
      id: journalId, number: journalId, title: `${cashSide === "D" ? "Laekumine" : "Tasumine"} nr ${id}, ${client?.name ?? ""}`,
      effective_date: String(row.date), registered: true, is_deleted: false, operation_type: "TRANSACTION", operations_id: id,
      document_number: null, cl_currencies_id: "EUR", clients_id: Number(row.clients_id), postings,
    });
    row.status = "CONFIRMED";
    row.items = items;
    // RIK answers the register call without the journal id.
    return { code: 200, messages: [] };
  }

  private invalidate(id: number, path: string): unknown {
    const row = this.liveRow(id, "PATCH", path);
    if (row.status !== "CONFIRMED") throw conflict("PATCH", path, "Transaction is not registered.");
    for (const journal of this.journals.values()) {
      if (journal.operation_type === "TRANSACTION" && journal.operations_id === id) journal.is_deleted = true;
    }
    row.status = "PROJECT";
    row.items = [];
    return { code: 200, messages: [] };
  }
}

function chartAccount(id: number, name: string, typeEst: string, balance: "D" | "C"): Account {
  return {
    id, name_est: name, name_eng: name, balance_type: balance, account_type_est: typeEst, account_type_eng: typeEst,
    is_valid: true, allows_deactivation: false, is_vat_account: false, is_fixed_asset: false,
    transaction_in_bindable: typeEst === "Varad", transaction_out_bindable: typeEst === "Varad",
    transaction_in_user_bindable: true, transaction_out_user_bindable: true, is_product_account: false,
    cl_account_groups: [], default_disabled: false,
  } as Account;
}

function liveClient(id: number, name: string, code?: string): Client & { id: number } {
  return {
    id, name, ...(code !== undefined ? { code } : {}), is_client: true, is_supplier: true, cl_code_country: "EST", is_member: false,
    send_invoice_to_email: false, send_invoice_to_accounting_email: false, is_deleted: false, is_active: true,
  } as Client & { id: number };
}
