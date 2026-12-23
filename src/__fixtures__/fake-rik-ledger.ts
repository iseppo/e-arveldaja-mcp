import { ClientsApi } from "../api/clients.api.js";
import { JournalsApi } from "../api/journals.api.js";
import { ProductsApi } from "../api/products.api.js";
import { PurchaseInvoicesApi } from "../api/purchase-invoices.api.js";
import { ReferenceDataApi } from "../api/readonly.api.js";
import { SaleInvoicesApi } from "../api/sale-invoices.api.js";
import { TransactionsApi } from "../api/transactions.api.js";
import { recordAnswerTime, type HttpClient, type RequestOptions } from "../http-client.js";
import { tallinnLocalTime } from "../settlement-time.js";
import type { ApiContext } from "../tools/crud/shared.js";
import { checkDimension, conflict, requireRow, success, type Method, type Row } from "./fake-rik-common.js";
import { checkRoute, injectFault, type FakeFault } from "./fake-rik-transport.js";
import { FakeInvoices } from "./fake-rik-invoices.js";
import { FakeReference } from "./fake-rik-reference.js";
import type { ApiFile, Account, AccountDimension, BankAccount, Client, Journal, Posting, Transaction, TransactionDistribution } from "../types/api.js";

// A SYNTHETIC, stateful, in-memory fake of the RIK e-arveldaja REST surface the
// bank flows use. It sits BELOW the real API classes (TransactionsApi,
// JournalsApi, ReferenceDataApi, …): every tool under test runs its real
// client-side code (caching, pagination, write layer, confirm guards) against
// it. Known live quirks it reproduces:
// - GET /transactions and GET /transactions/{id} return the POSTed `type`
//   (live since 2026-12-17), which decides the cash leg at registration.
// - PATCH /transactions/{id}/register returns no created_object_id, the
//   registration journal has document_number null and the transaction carries
//   no journal id (reference_register_no_docnumber).
// - registration needs a client ("buyer or supplier is missing").
// - ref_number is capped at 20 characters (409 otherwise).
// - list pages carry no total_items; a page past the end is
//   {current_page: N+1, total_pages: 1, items: []}.
// - modified_since (Estonian local time) returns created, changed, registered and
//   invalidated rows. A deleted row is in no list, also the journal of an
//   invalidated bank row or invoice (live 2026-12-23).
// - journal lists include postings in the recorded snapshots. The cache
//   tests also exercise the compact variant with an extra GET per journal.
// - confirmed item readback uses relation_table "accounts" with the native
//   composite relation_id `${accounts_id}${accounts_dimensions_id}`.

const PAGE_SIZE = 100;

export interface FakeBankAccountSpec {
  dimensionId: number;
  accountsId: number;
  iban: string;
  name: string;
  beneficiary?: string;
}

export interface FakeLedgerOptions {
  companyName?: string;
  faults?: FakeFault[];
  /** Estonian local time (YYYY-MM-DDTHH:MM:SS) at which the server's clock stands; tests move `now`. */
  timestamp?: string;
  omitJournalPostings?: boolean;
  /** Shared demo rule in reference_register_no_docnumber. Own-bank fixtures allow distinct dimensions. */
  rejectSameAccount?: boolean;
  bankAccounts: FakeBankAccountSpec[];
  /** Extra chart accounts (id = account number); dimensions optional. */
  accounts?: Array<{ id: number; name: string; type?: string; dimensions?: Array<{ id: number; title: string }> }>;
  clients?: Array<{ id: number; name: string; code?: string }>;
}

export interface FakeMutation {
  method: Exclude<Method, "GET">;
  path: string;
  body?: unknown;
  /** The id a successful create answered with (the scenario movement check maps writes through it). */
  created_id?: number;
}

interface StoredTransaction extends Row {
  id: number;
  /** The type POSTed: read back as `type` and honoured at registration. */
  stored_type: "C" | "D";
}

let fakeLedgerCount = 0;

const round2 = (value: number) => Math.round(value * 100) / 100;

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
  readonly invoices: FakeInvoices;
  readonly reference: FakeReference;
  readonly userDocuments = new Map<string, ApiFile>();
  readonly faults: FakeFault[];
  /** The server's clock (epoch ms). It stands still unless a test moves it. */
  now: number;
  /** Content and local time of the last change of each row, as first seen by a request. */
  private readonly changes = new Map<string, { content: string; at: string }>();
  private readonly rejectSameAccount: boolean;
  private readonly omitJournalPostings: boolean;
  private nextAttachmentId = 90001;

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
    for (const account of this.accounts) account.allows_dimensions = this.dimensions.some(d => d.accounts_id === account.id);
    for (const client of options.clients ?? []) this.clients.set(client.id, liveClient(client.id, client.name, client.code));

    this.companyClientId = this.addClient(this.companyName);
    this.faults = structuredClone(options.faults ?? []);
    const local = Date.parse(`${options.timestamp ?? "2026-12-20T12:00:00"}Z`);
    this.now = local - (Date.parse(`${tallinnLocalTime(local).replace(" ", "T")}Z`) - local);
    this.rejectSameAccount = options.rejectSameAccount ?? false;
    this.omitJournalPostings = options.omitJournalPostings ?? false;
    this.reference = new FakeReference(this);
    this.invoices = new FakeInvoices(this);
    const namespace = `fake-rik-${++fakeLedgerCount}`;
    const client = {
      cacheNamespace: namespace,
      connectionFingerprint: namespace,
      apiBaseUrl: `https://${namespace}.invalid/v1`,
      assertReadAllowed: () => undefined,
      get: (path: string, params?: Row) => this.request("GET", path, undefined, params),
      post: (path: string, body: unknown) => this.request("POST", path, body),
      patch: (path: string, body: unknown) => this.request("PATCH", path, body),
      delete: (path: string) => this.request("DELETE", path),
      request: (path: string, init: RequestOptions = {}) => this.request(init.method ?? "GET", path, init.body, init.params),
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

  /** The server's clock as Estonian local time. */
  get timestamp(): string {
    return tallinnLocalTime(this.now).slice(0, 19).replace(" ", "T");
  }

  /** Stamp every row that changed since the last look, however it changed (a request, a seed or a test's direct edit). */
  private noteChanges(root: string): void {
    for (const [id, row] of this.collection(root) ?? []) {
      const content = JSON.stringify(row);
      const known = this.changes.get(`${root}/${id}`);
      if (known?.content !== content) this.changes.set(`${root}/${id}`, { content, at: this.timestamp });
    }
  }

  addClient(name: string, code?: string): number {
    while (this.clients.has(this.nextClientId)) this.nextClientId++;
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

  /** A hand-made, registered ENTRY journal (as entered in the e-arveldaja UI). */
  seedManualJournal(input: { date: string; postings: Array<{ accounts_id: number; accounts_dimensions_id?: number | null; type: "D" | "C"; amount: number }>; title?: string; document_number?: string | null }): number {
    const id = this.nextJournalId++;
    this.seeded.journals.push(id);
    this.journals.set(id, {
      id, number: id, title: input.title ?? "Manual transfer", effective_date: input.date, registered: true, is_deleted: false,
      operation_type: "ENTRY", document_number: input.document_number ?? null, cl_currencies_id: "EUR", clients_id: null,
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
    // The live API returns the stored type since 2026-12-17 (before: "C" for every row).
    const { stored_type, is_deleted: _deleted, ...rest } = row;
    return { ...rest, type: stored_type } as unknown as Transaction;
  }

  allocateJournalId(): number {
    return this.nextJournalId++;
  }

  private collection(root: string): Map<number, object> | undefined {
    switch (root) {
      case "transactions": return this.transactions;
      case "journals": return this.journals;
      case "clients": return this.clients;
      case "products": return this.reference.products;
      case "sale_invoices": return this.invoices.sales;
      case "purchase_invoices": return this.invoices.purchases;
    }
  }

  private listPage(root: string, rows: object[], params: Row) {
    const requested = Number(params.page ?? 1);
    const since = params.modified_since;
    if (!Number.isSafeInteger(requested) || requested < 1) throw conflict("GET", "/" + root, "Invalid page.");
    if (since != null && !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/.test(String(since))) {
      throw conflict("GET", "/" + root, "Invalid modified_since.");
    }
    if (requested === 1 || since) this.noteChanges(root);
    const dateField = { journals: "effective_date", transactions: "date", purchase_invoices: "create_date", sale_invoices: "journal_date" }[root];
    const filtered = (rows as Row[]).filter(row => {
      if (row.is_deleted && root !== "clients") return false;
      if (since && String(this.changes.get(`${root}/${row.id}`)?.at) < String(since)) return false;
      if (dateField) {
        const date = String(row[dateField] ?? row.create_date);
        if (params.start_date && date < String(params.start_date)) return false;
        if (params.end_date && date > String(params.end_date)) return false;
      }
      if (root === "journals") return !params.operation_type || row.operation_type === params.operation_type;
      if (!dateField) return true;
      if (params.status && row.status !== params.status) return false;
      if (params.clients_id != null && String(row.clients_id) !== String(params.clients_id)) return false;
      // Live filters by the stored type since 2026-12-17 (other values: not verified, ignored here).
      if ((params.type === "D" || params.type === "C") && "stored_type" in row && row.stored_type !== params.type) return false;
      if (root === "transactions") return true;
      return !params.payment_status || (row.payment_status || "NOT_PAID") === params.payment_status;
    }).sort((a, b) => Number(a.id) - Number(b.id));
    const items = filtered.slice((requested - 1) * PAGE_SIZE, requested * PAGE_SIZE).map(row => {
      const item = { ...row };
      if (root === "transactions") {
        item.type = item.stored_type;
        delete item.stored_type;
        delete item.items;
      }
      if (root === "journals" && this.omitJournalPostings) delete item.postings;
      if (root.endsWith("_invoices")) {
        for (const key of ["journals", "transactions", "credit_invoices", "deliveries", "settlements"]) delete item[key];
        delete item.items;
      }
      return item;
    });
    // reference_rik_api_readback_quirks: even a full last page announces one more.
    return { current_page: requested, total_pages: items.length ? Math.floor(filtered.length / PAGE_SIZE) + 1 : 1, items };
  }

  private document(method: Method, path: string, parent: Row, body: Row) {
    const key = path.startsWith("/transactions/") ? "uploaded_files_id" : "base_document_files_id";
    if (method === "PUT") {
      const { name, contents } = body;
      if (typeof name !== "string" || !name || typeof contents !== "string" || !contents ||
          Buffer.from(contents, "base64").toString("base64") !== contents) throw conflict(method, path, "Invalid file.");
      this.userDocuments.set(path, { name, contents });
      parent[key] = this.nextAttachmentId++;
      return success();
    }
    const file = this.userDocuments.get(path);
    if (!file) throw conflict(method, path, "No file found.");
    if (method === "GET") return file;
    this.userDocuments.delete(path);
    parent[key] = null;
    return success();
  }

  private async request(method: Method, rawPath: string, body?: unknown, params?: Row): Promise<unknown> {
    const [path, query] = rawPath.split("?");
    checkRoute(method, path);
    const afterCommit = injectFault(this.faults, method, path);
    const mutation: FakeMutation | undefined = method === "GET" ? undefined :
      { method, path, ...(body !== undefined ? { body: structuredClone(body) } : {}) };
    if (mutation) this.mutations.push(mutation);
    const result = method === "GET"
      ? await this.get(path, { ...Object.fromEntries(new URLSearchParams(query)), ...params })
      : await this.applyWrite(method, path, structuredClone(body));
    if (method === "DELETE" && /^\/[a-z_]+\/\d+$/.test(path)) this.userDocuments.delete(path + "/document_user");
    const created = (result as Row)?.created_object_id;
    if (mutation && typeof created === "number") mutation.created_id = created;
    if (method !== "GET") for (const root of ["journals", "transactions"]) this.noteChanges(root);
    afterCommit?.();
    const answer = structuredClone(result);
    recordAnswerTime(answer, new Date(this.now).toUTCString());
    return answer;
  }

  // Keep the original get/applyWrite seams for case-specific GEAR ledgers.
  private async get(path: string, params: Row = {}): Promise<unknown> {
    const method = "GET";
    const [, root, rawId, action] = path.split("/");
    const id = Number(rawId);
    const rows = this.collection(root);
    if (!rawId) {
      if (rows) return this.listPage(root, [...rows.values()], params);
      if (root === "projects") return this.listPage(root, this.reference.projects, params);
    }
    if (rows && rawId && !action) {
      const row = requireRow(rows, id, method, path);
      return root === "transactions" ? this.readTransaction(row as StoredTransaction) : row;
    }
    if (rows && action === "document_user") return this.document(method, path, requireRow(rows, id, method, path) as Row, {});
    if (root === "sale_invoices") return this.invoices.handle(method, path, {});
    return this.reference.handle(method, path, {});
  }

  private async applyWrite(method: Exclude<Method, "GET">, path: string, input: unknown): Promise<unknown> {
    const [, root, rawId, action] = path.split("/");
    const id = Number(rawId);
    const rows = this.collection(root);
    if (root === "transactions" && action === "register") return this.register(id, input as TransactionDistribution[], path);
    if (input !== undefined && (!input || typeof input !== "object" || Array.isArray(input))) throw conflict(method, path, "Expected an object.");
    const body = (input ?? {}) as Row;
    if (rows && action === "document_user") return this.document(method, path, requireRow(rows, id, method, path) as Row, body);
    if (root === "journals") return this.journal(method, path, id, action, body);
    if (root.endsWith("_invoices")) return this.invoices.handle(method, path, body);
    if (root !== "transactions") return this.reference.handle(method, path, body);
    if (method === "POST") return this.createTransaction(body);
    if (action === "invalidate") return this.invalidate(id, path);
    const row = requireRow(this.transactions, id, method, path);
    if (row.status !== "PROJECT") throw conflict(method, path, "Confirmed transaction cannot be changed or deleted.");
    if (method === "DELETE") row.is_deleted = true;
    else {
      const fields = this.transactionFields({ ...row, type: row.stored_type, ...body }, method, path);
      // Metadata edits must preserve the bank's own EUR value, even if it
      // disagrees with a quoted rate (GEAR P10).
      const unchanged = row.amount === fields.amount && row.currency_rate === fields.currency_rate &&
        row.cl_currencies_id === fields.cl_currencies_id;
      Object.assign(row, fields, { base_amount: unchanged ? row.base_amount : fields.base_amount });
    }
    return success();
  }

  private journal(method: Method, path: string, id: number, action: string | undefined, body: Row) {
    const current = method === "POST" ? undefined : requireRow(this.journals, id, method, path);
    if (current && !["ENTRY", "INITIAL"].includes(current.operation_type ?? "")) {
      throw conflict(method, path, "Cannot edit this type of journal entry.");
    }
    if (current && action === "invalidate") {
      if (!current.registered) throw conflict(method, path, "Journal is not registered.");
      current.registered = false;
      delete current.register_date;
      return success();
    }
    if (current?.registered && (method === "DELETE" || action || Object.keys(body).some(k => k !== "title" && k !== "document_number"))) {
      throw conflict(method, path, "Journal is already registered.");
    }
    if (current && method === "DELETE") {
      current.is_deleted = true;
      return success();
    }
    if (current && action === "register") {
      const postings = current.postings;
      if (!postings.length || postings.reduce((sum, p) => sum + (p.type === "D" ? 1 : -1) * Math.round((p.base_amount ?? p.amount) * 100), 0)) {
        throw conflict(method, path, "Debit and credit sums differ.");
      }
      current.registered = true;
      current.register_date = this.timestamp.slice(0, 10);
      return success();
    }
    const fields = Object.fromEntries(["clients_id", "subclients_id", "effective_date", "title", "document_number", "cl_currencies_id", "currency_rate", "postings"]
      .filter(k => Object.hasOwn(body, k)).map(k => [k, body[k]]));
    const journal = { cl_currencies_id: "EUR", base_document_files_id: null, operation_type: "ENTRY",
      registered: false, is_deleted: false, ...current, ...fields } as Journal;
    if (!journal.effective_date || !Array.isArray(journal.postings) || !journal.postings.length) throw conflict(method, path, "Missing date or postings.");
    if ((journal.title?.length ?? 0) > 100) throw conflict(method, path, "Title is too long.");
    if (journal.clients_id != null) requireRow(this.clients, journal.clients_id, method, path);
    if (!current || body.postings !== undefined || body.currency_rate !== undefined || body.cl_currencies_id !== undefined) {
      journal.postings = journal.postings.map((posting, index) => {
        if (!posting || !Number.isFinite(posting.amount) || (posting.type !== "C" && posting.type !== "D")) {
          throw conflict(method, path, "Invalid posting.");
        }
        checkDimension(this, posting.accounts_id, posting.accounts_dimensions_id, method, path);
        const currency = posting.cl_currencies_id ?? journal.cl_currencies_id;
        const rate = currency === "EUR" ? 1 : journal.currency_rate;
        if (!rate || rate <= 0) throw conflict(method, path, "Missing exchange rate.");
        const parent = current?.id ?? this.nextJournalId;
        return { ...posting, id: parent * 1000 + index, journals_id: parent, is_deleted: false,
          cl_currencies_id: currency, base_amount: round2(posting.amount / rate) };
      });
    }
    const journalId = current?.id ?? this.allocateJournalId();
    this.journals.set(journalId, { ...journal, id: journalId, number: current?.number ?? journalId });
    return success(current ? undefined : journalId);
  }

  private transactionFields(body: Row, method: Method, path: string) {
    for (const [field, max] of [["ref_number", 20], ["description", 150], ["bank_account_name", 100]] as const) {
      const value = body[field];
      if (value != null && (typeof value !== "string" || value.length > max)) throw conflict(method, path, field + " is invalid or too long.");
    }
    const dimension = this.dimensions.find(row => row.id === body.accounts_dimensions_id && !row.is_deleted);
    if (!dimension || !this.bankAccounts.some(bank => bank.accounts_dimensions_id === dimension.id)) {
      throw conflict(method, path, "Bank account not found.");
    }
    if (body.clients_id != null) requireRow(this.clients, Number(body.clients_id), method, path);
    const { type, amount, cl_currencies_id: currency, date } = body;
    if ((type !== "C" && type !== "D") || typeof amount !== "number" || !Number.isFinite(amount) || Math.abs(amount) > 1e7 ||
        typeof currency !== "string" || currency.length !== 3 || typeof date !== "string" || !/^\d{4}-\d\d-\d\d$/.test(date)) {
      throw conflict(method, path, "Invalid transaction fields.");
    }
    const rate = currency === "EUR" ? 1 : body.currency_rate;
    if (typeof rate !== "number" || !Number.isFinite(rate) || rate <= 0) throw conflict(method, path, "Missing exchange rate.");
    return {
      stored_type: type, accounts_dimensions_id: dimension.id, accounts_id: dimension.accounts_id, date, amount,
      cl_currencies_id: currency, currency_rate: rate, base_amount: round2(amount / rate),
      bank_account_name: body.bank_account_name ?? null,
      description: body.description ?? null, clients_id: body.clients_id ?? null, ref_number: body.ref_number ?? null,
      transactions_files_id: body.transactions_files_id ?? null, export_format: body.export_format ?? null,
    } as const;
  }

  private createTransaction(body: Row) {
    const fields = this.transactionFields(body, "POST", "/transactions");
    const id = this.nextTransactionId++;
    this.transactions.set(id, { ...fields, id, status: "PROJECT", is_deleted: false, uploaded_files_id: null,
      bank_ref_number: null, bank_account_no: null, bank_accounts_id: null, bank_code: null, bank_subtype: null, operation_type: null, items: [] });
    return success(id);
  }

  private register(id: number, distributions: TransactionDistribution[], path: string) {
    const row = requireRow(this.transactions, id, "PATCH", path);
    if (row.status !== "PROJECT") throw conflict("PATCH", path, "Transaction is already registered.");
    const client = this.clients.get(Number(row.clients_id));
    if (!client || client.is_deleted || client.is_active === false) {
      throw conflict("PATCH", path, "Incoming/outgoing payment cannot be confirmed, the buyer or supplier is missing.");
    }
    if (!Array.isArray(distributions) || !distributions.length || distributions.some(d => !d || !Number.isFinite(d.amount))) {
      throw conflict("PATCH", path, "Distribution is missing.");
    }
    const total = distributions.reduce((sum, d) => sum + Math.round(d.amount * 100), 0);
    const baseCents = Math.round(Number(row.base_amount) * 100);
    // transactions.api.ts allocationFits: same foreign currency uses face units,
    // cross-currency settlements and own-bank GL transfers use EUR.
    const foreign = row.cl_currencies_id !== "EUR";
    const invoiceCurrencies = new Set(distributions.flatMap(d => {
      if (d.related_table !== "purchase_invoices" && d.related_table !== "sale_invoices") return [];
      const invoices = d.related_table === "purchase_invoices" ? this.invoices.purchases : this.invoices.sales;
      return [requireRow(invoices, Number(d.related_id), "PATCH", path).cl_currencies_id];
    }));
    const nominal = foreign && invoiceCurrencies.has(row.cl_currencies_id);
    if ((foreign && [...invoiceCurrencies].some(c => c !== (nominal ? row.cl_currencies_id : "EUR"))) ||
        total !== (nominal ? Math.round(Number(row.amount) * 100) : baseCents)) {
      throw conflict("PATCH", path, "Distribution sum differs from the transaction amount.");
    }
    let remaining = baseCents;
    const amounts = distributions.map((dist, index) => {
      const cents = index === distributions.length - 1 ? remaining :
        Math.round(dist.amount * 100 / (nominal ? Number(row.currency_rate) : 1));
      remaining -= cents;
      return cents / 100;
    });
    const cashSide = row.stored_type;
    const title = `${cashSide === "D" ? "Laekumine" : "Tasumine"} nr ${id}, ${client.name}`;
    const journalId = this.nextJournalId;
    const postings: Posting[] = [{
      id: journalId * 1000, journals_id: journalId, accounts_id: Number(row.accounts_id), accounts_dimensions_id: Number(row.accounts_dimensions_id),
      type: cashSide, amount: baseCents / 100, base_amount: baseCents / 100, cl_currencies_id: "EUR", is_deleted: false,
    }];
    const payments = new Map<string, ReturnType<FakeInvoices["preparePayment"]>>();
    const items = distributions.map((dist, index) => {
      const { related_table: table, related_id: target } = dist;
      let accountId: number;
      let dimensionId: number | null;
      let relationId: number;
      let linked: Row = {};
      if (table === "accounts") {
        accountId = Number(target);
        dimensionId = dist.related_sub_id ?? null;
        if (dimensionId == null && this.dimensions.some(d => d.accounts_id === accountId && !d.is_deleted)) {
          throw conflict("PATCH", path, `Entry cannot be made directly to the account ${accountId} since it has dimensions`);
        }
        checkDimension(this, target, dimensionId, "PATCH", path);
        if (dimensionId === row.accounts_dimensions_id || (this.rejectSameAccount && accountId === row.accounts_id)) {
          throw conflict("PATCH", path, "Cannot register a transaction against its own bank account.");
        }
        relationId = dimensionId == null ? accountId : Number(`${accountId}${dimensionId}`);
      } else if (table === "purchase_invoices" || table === "sale_invoices") {
        const key = table + ":" + target;
        relationId = Number(target);
        if (!payments.has(key)) {
          const amount = distributions.reduce((sum, d, i) =>
            d.related_table === table && d.related_id === target ? sum + Math.round(amounts[i]! * 100) : sum, 0) / 100;
          payments.set(key, this.invoices.preparePayment(table, relationId, row, amount, path));
        }
        ({ accountId, dimensionId } = payments.get(key)!);
        const invoice = (table === "purchase_invoices" ? this.invoices.purchases : this.invoices.sales).get(relationId)!;
        linked = { clients_id: invoice.clients_id, client_name: invoice.client_name, item_number: invoice.number,
          item_date: invoice.create_date, item_sum: invoice.gross_price };
      } else throw conflict("PATCH", path, "Unknown distribution type.");
      const line = { id: journalId * 1000 + index + 1, accounts_id: accountId, accounts_dimensions_id: dimensionId,
        amount: Math.abs(amounts[index]!), base_amount: Math.abs(amounts[index]!), cl_currencies_id: "EUR" };
      postings.push({ ...line, journals_id: journalId, type: dist.amount < 0 ? cashSide : cashSide === "D" ? "C" : "D", is_deleted: false });
      return { ...line, amount: dist.amount, base_amount: amounts[index], cl_currencies_id: nominal ? row.cl_currencies_id : "EUR",
        currency_rate: nominal ? row.currency_rate : 1, relation_table: table, relation_id: relationId, journals_title: title, ...linked };
    });
    // No side effects before every distribution has passed.
    this.allocateJournalId();
    for (const payment of payments.values()) payment.apply();
    this.journals.set(journalId, {
      id: journalId, number: journalId, title, register_date: this.timestamp.slice(0, 10),
      effective_date: String(row.date), registered: true, is_deleted: false, operation_type: "TRANSACTION", operations_id: id,
      document_number: null, cl_currencies_id: "EUR", clients_id: Number(row.clients_id), postings,
    });
    row.status = "CONFIRMED";
    row.items = items;
    return success();
  }

  private invalidate(id: number, path: string): unknown {
    const row = requireRow(this.transactions, id, "PATCH", path);
    if (row.status !== "CONFIRMED") throw conflict("PATCH", path, "Transaction is not registered.");
    for (const journal of this.journals.values()) {
      if (journal.operation_type === "TRANSACTION" && journal.operations_id === id) journal.is_deleted = true;
    }
    this.invoices.undoPayments(id);
    row.status = "PROJECT";
    row.items = [];
    return success();
  }
}

export function chartAccount(id: number, name: string, typeEst: string, balance: "D" | "C"): Account {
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
