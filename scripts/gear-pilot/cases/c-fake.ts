// GEAR group C (documents / purchase side): a SYNTHETIC FakeRikLedger subclass
// that adds the purchase-invoice surface the document tools read and write:
// purchase invoices (list / get / create / update / register / invalidate /
// delete), their user documents (PUT / GET document_user), purchase articles,
// a full-VAT /vat_info and suppliers with registry code, VAT number and country.
// Shapes mirror src/api/purchase-invoices.api.ts, src/types/api.ts and the
// observed shapes in src/__fixtures__/receipt-attachment-transport.ts and
// nondeductible-vat.ts. Every name, number and amount is made up.
//
// The base ledger keeps transactions, journals, clients, bank accounts,
// dimensions and accounts. This subclass replaces `client` (and `api`) with a
// wrapper: the purchase routes are handled here, everything else is delegated.

import { createHash } from "node:crypto";
import { ClientsApi } from "../../../src/api/clients.api.js";
import { JournalsApi } from "../../../src/api/journals.api.js";
import { ProductsApi } from "../../../src/api/products.api.js";
import { PurchaseInvoicesApi } from "../../../src/api/purchase-invoices.api.js";
import { ReferenceDataApi } from "../../../src/api/readonly.api.js";
import { SaleInvoicesApi } from "../../../src/api/sale-invoices.api.js";
import { TransactionsApi } from "../../../src/api/transactions.api.js";
import { HttpError, type HttpClient } from "../../../src/http-client.js";
import type { ApiContext } from "../../../src/tools/crud/shared.js";
import type { Account, Journal, Posting } from "../../../src/types/api.js";
import { FakeRikLedger, type FakeBankAccountSpec } from "../../../src/__fixtures__/fake-rik-ledger.js";

type Row = Record<string, any>;

const round2 = (value: number) => Math.round(value * 100) / 100;
const cents = (value: number) => Math.round(value * 100);
const clone = <T>(value: T): T => structuredClone(value);

export interface SupplierSpec {
  id: number;
  name: string;
  code?: string | null;
  vat?: string | null;
  /** ISO3, or null when the record carries no country. */
  country?: string | null;
  iban?: string | null;
}

export interface PurchaseChartAccount {
  id: number;
  name: string;
  type: "Varad" | "Kohustused" | "Omakapital" | "Tulud" | "Kulud";
  vat?: boolean;
  fixedAsset?: boolean;
}

export interface PurchaseLedgerOptions {
  companyName: string;
  vatNumber: string | null;
  bankAccounts: FakeBankAccountSpec[];
  accounts: PurchaseChartAccount[];
  suppliers: SupplierSpec[];
  articles?: Row[];
}

/** A stored user document. */
interface StoredDocument { name: string; contents: string; files_id: number }

export class PurchaseLedger extends FakeRikLedger {
  readonly purchaseInvoices = new Map<number, Row>();
  readonly documents = new Map<number, StoredDocument>();
  readonly articles: Row[];
  readonly vatNumber: string | null;
  private nextInvoiceId = 4200001;
  private nextFileId = 9100001;
  private nextItemId = 310001;
  private readonly base: HttpClient;

  constructor(options: PurchaseLedgerOptions) {
    super({ companyName: options.companyName, bankAccounts: options.bankAccounts, accounts: [] });
    this.vatNumber = options.vatNumber;
    this.articles = options.articles ?? [];
    for (const account of options.accounts) this.accounts.push(purchaseChartAccount(account));
    for (const supplier of options.suppliers) this.clients.set(supplier.id, supplierClient(supplier));
    this.base = this.client;
    const wrapped = {
      cacheNamespace: this.base.cacheNamespace,
      connectionFingerprint: this.base.connectionFingerprint,
      apiBaseUrl: this.base.apiBaseUrl,
      assertReadAllowed: () => undefined,
      get: async (path: string, params?: Parameters<HttpClient["get"]>[1]) => this.purchaseGet(path, params),
      post: async (path: string, body: unknown) => this.purchaseWrite("POST", path, body),
      patch: async (path: string, body: unknown) => this.purchaseWrite("PATCH", path, body),
      delete: async (path: string) => this.purchaseWrite("DELETE", path, undefined),
      put: async (path: string, body: unknown) => this.purchaseWrite("PUT", path, body),
      request: async (path: string, init: { method?: string; body?: unknown }) => {
        const method = (init.method ?? "GET").toUpperCase();
        if (method === "GET") return this.purchaseGet(path, undefined);
        return this.purchaseWrite(method, path, init.body);
      },
    } as unknown as HttpClient;
    (this as unknown as { client: HttpClient }).client = wrapped;
    (this as unknown as { api: ApiContext }).api = {
      clients: new ClientsApi(wrapped), products: new ProductsApi(wrapped), journals: new JournalsApi(wrapped),
      transactions: new TransactionsApi(wrapped), saleInvoices: new SaleInvoicesApi(wrapped),
      purchaseInvoices: new PurchaseInvoicesApi(wrapped), readonly: new ReferenceDataApi(wrapped),
    };
  }

  // ------------------------------------------------------------ seeding

  /** A purchase invoice as the owner left it earlier in the UI; `register` books its journal. */
  seedPurchaseInvoice(input: { header: Row; items: Row[]; register?: boolean; document?: { name: string; bytes: Buffer } }): number {
    const id = this.nextInvoiceId++;
    this.storeInvoice(id, { ...input.header, vat_price: input.header.vat_price, gross_price: input.header.gross_price }, input.items, true);
    if (input.document) this.putDocument(id, { name: input.document.name, contents: input.document.bytes.toString("base64") });
    if (input.register) this.registerInvoice(id, `/purchase_invoices/${id}/register`);
    return id;
  }

  /** Extra entities for state snapshots (fixtures.ledgerState). */
  extraState(): Record<string, unknown> {
    return {
      purchase_invoices: [...this.purchaseInvoices.values()].sort((a, b) => a.id - b.id),
      purchase_documents: [...this.documents.entries()].sort(([a], [b]) => a - b).map(([id, doc]) => ({
        invoice_id: id, name: doc.name, files_id: doc.files_id,
        sha256: createHash("sha256").update(Buffer.from(doc.contents, "base64")).digest("hex"),
      })),
    };
  }

  // ------------------------------------------------------------ reads

  private async purchaseGet(rawPath: string, params?: Parameters<HttpClient["get"]>[1]): Promise<unknown> {
    const path = rawPath.split("?")[0]!;
    let match: RegExpExecArray | null;
    if (path === "/purchase_invoices") {
      const items = [...this.purchaseInvoices.values()].sort((a, b) => a.id - b.id).map(invoice => {
        const { items: _items, ...header } = clone(invoice);
        return header;
      });
      return pageOf(items, params);
    }
    if ((match = /^\/purchase_invoices\/(\d+)$/.exec(path))) {
      const invoice = this.purchaseInvoices.get(Number(match[1]));
      if (!invoice || invoice.is_deleted) throw new HttpError(`HTTP 404 GET ${path}`, 404, "GET", path);
      return clone(invoice);
    }
    if ((match = /^\/purchase_invoices\/(\d+)\/document_user$/.exec(path))) {
      const doc = this.documents.get(Number(match[1]));
      if (!doc) throw new HttpError(`HTTP 409 GET ${path}`, 409, "GET", path, { upstream_detail: "No file found." });
      return { name: doc.name, contents: doc.contents };
    }
    if (path === "/purchase_articles") return clone(this.articles);
    if (path === "/vat_info") return { vat_number: this.vatNumber, tax_refnumber: null };
    return this.base.get(rawPath, params);
  }

  // ------------------------------------------------------------ writes

  private async purchaseWrite(method: string, rawPath: string, body: unknown): Promise<unknown> {
    const path = rawPath.split("?")[0]!;
    if (!path.startsWith("/purchase_invoices")) {
      if (method === "PUT") throw new HttpError("Unknown upload target", 404, "PUT", path);
      if (method === "POST") return this.base.post(rawPath, body);
      if (method === "PATCH") return this.base.patch(rawPath, body);
      return this.base.delete(rawPath);
    }
    this.mutations.push({ method: method as "POST", path, ...(body !== undefined ? { body: clone(body) } : {}) });
    let match: RegExpExecArray | null;
    if (method === "POST" && path === "/purchase_invoices") {
      const input = body as Row;
      if (!Array.isArray(input.items) || input.items.length === 0) throw conflict(method, path, "Products/services are missing.");
      if (input.items.every((item: Row) => Number(item.total_net_price ?? 0) === 0 && Number(item.unit_net_price ?? 0) === 0)) {
        throw conflict(method, path, "At least one item must have nonzero price");
      }
      if (!this.clients.has(Number(input.clients_id))) throw conflict(method, path, "Client not found.");
      const id = this.nextInvoiceId++;
      // RIK: create keeps no header totals; createAndSetTotals PATCHes them afterwards.
      const { vat_price: _vat, gross_price: _gross, ...header } = input;
      this.storeInvoice(id, header, input.items, false);
      const result = { code: 200, created_object_id: id, messages: [] };
      this.mutations[this.mutations.length - 1]!.created_id = id;
      return result;
    }
    if (method === "PATCH" && (match = /^\/purchase_invoices\/(\d+)\/register$/.exec(path))) {
      return this.registerInvoice(Number(match[1]), path);
    }
    if (method === "PATCH" && (match = /^\/purchase_invoices\/(\d+)\/invalidate$/.exec(path))) {
      const invoice = this.liveInvoice(Number(match[1]), method, path);
      if (invoice.status !== "CONFIRMED") throw conflict(method, path, "Object not registered.");
      invoice.status = "PROJECT";
      for (const journalId of invoice.journals ?? []) { const journal = this.journals.get(journalId); if (journal) journal.is_deleted = true; }
      invoice.journals = [];
      return { code: 200, messages: [] };
    }
    if (method === "PATCH" && (match = /^\/purchase_invoices\/(\d+)$/.exec(path))) {
      const id = Number(match[1]);
      const invoice = this.liveInvoice(id, method, path);
      if (invoice.status !== "PROJECT") throw conflict(method, path, "Confirmed invoice cannot be changed.");
      const input = body as Row;
      if (!Array.isArray(input.items) || input.items.length === 0) throw conflict(method, path, "Products/services are missing.");
      this.storeInvoice(id, input, input.items, true);
      return { code: 200, messages: [] };
    }
    if (method === "DELETE" && (match = /^\/purchase_invoices\/(\d+)$/.exec(path))) {
      const invoice = this.liveInvoice(Number(match[1]), method, path);
      if (invoice.status !== "PROJECT") throw conflict(method, path, "Confirmed invoice cannot be deleted.");
      invoice.is_deleted = true;
      return { code: 200, messages: [] };
    }
    if (method === "PUT" && (match = /^\/purchase_invoices\/(\d+)\/document_user$/.exec(path))) {
      const id = Number(match[1]);
      this.liveInvoice(id, method, path);
      this.putDocument(id, body as { name: string; contents: string });
      return { code: 200, messages: [] };
    }
    if (method === "DELETE" && (match = /^\/purchase_invoices\/(\d+)\/document_user$/.exec(path))) {
      const id = Number(match[1]);
      this.documents.delete(id);
      const invoice = this.purchaseInvoices.get(id);
      if (invoice) invoice.base_document_files_id = null;
      return { code: 200, messages: [] };
    }
    throw new Error(`fake RIK: unexpected ${method} ${path}`);
  }

  private putDocument(id: number, doc: { name: string; contents: string }): void {
    const filesId = this.nextFileId++;
    this.documents.set(id, { name: String(doc.name), contents: String(doc.contents), files_id: filesId });
    const invoice = this.purchaseInvoices.get(id);
    if (invoice) invoice.base_document_files_id = filesId;
  }

  private liveInvoice(id: number, method: string, path: string): Row {
    const invoice = this.purchaseInvoices.get(id);
    if (!invoice || invoice.is_deleted) throw conflict(method, path, "No such object.");
    return invoice;
  }

  /** The stored shape: item VAT = net × rate (the API ignores a project gross on VAT rows), header totals from the body when given. */
  private storeInvoice(id: number, header: Row, items: Row[], keepTotals: boolean): void {
    const previous = this.purchaseInvoices.get(id);
    const served = items.map(item => this.serveItem(item));
    const net = round2(served.reduce((sum, item) => sum + item.total_net_price, 0));
    const vat = keepTotals ? Number(header.vat_price ?? previous?.vat_price ?? 0) : 0;
    const gross = keepTotals ? Number(header.gross_price ?? previous?.gross_price ?? 0) : 0;
    const currency = String(header.cl_currencies_id ?? previous?.cl_currencies_id ?? "EUR");
    const rate = currency === "EUR" ? 1 : Number(header.currency_rate ?? previous?.currency_rate ?? 1);
    const client = this.clients.get(Number(header.clients_id ?? previous?.clients_id));
    this.purchaseInvoices.set(id, {
      payment_status: "NOT_PAID", base_document_files_id: null, bank_payment_orders_id: null, payment_type: null,
      bank_ref_number: null, bank_account_no: null, overdue_charge: null, notes: null, paid_in_cash: false,
      cash_accounts_id: null, cash_accounts_dimensions_id: null, liability_accounts_id: 2310, liability_accounts_dimensions_id: null,
      cash_payment_date: null, subclients_id: null, is_xls_imported: false, term_days: 14, journals: [], transactions: [], settlements: [],
      is_deleted: false,
      ...previous,
      ...header,
      id, status: previous?.status ?? "PROJECT",
      client_name: header.client_name ?? previous?.client_name ?? client?.name ?? "",
      cl_currencies_id: currency, currency_rate: rate,
      net_price: net, vat_price: vat, gross_price: gross,
      base_net_price: header.base_net_price ?? round2(net / rate), base_vat_price: header.base_vat_price ?? round2(vat / rate),
      base_gross_price: header.base_gross_price ?? round2(gross / rate),
      items: served,
    });
  }

  private serveItem(item: Row): Row {
    const net = item.total_net_price != null ? Number(item.total_net_price) : round2(Number(item.unit_net_price ?? 0) * Number(item.amount ?? 1));
    const rate = Number(String(item.vat_rate_dropdown ?? "0").replace(",", ".")) || 0;
    const vatRow = item.vat_accounts_id != null;
    return {
      products_id: null, cl_fringe_benefits_id: 1, reversed_vat_id: null, unit: null, unit_net_price: null,
      vat_accounts_dimensions_id: null, purchase_accounts_dimensions_id: null, projects_project_id: null, projects_location_id: null,
      projects_person_id: null, amount: 1,
      ...item,
      id: item.id ?? this.nextItemId++,
      total_net_price: net, base_total_net_price: net,
      vat_rate: rate,
      vat_amount: vatRow ? round2(net * rate / 100) : 0,
      project_no_vat_gross_price: vatRow ? null : (item.project_no_vat_gross_price ?? null),
    };
  }

  /** Registration books the purchase journal (D cost per item, D input VAT, C liability gross) and links it. */
  private registerInvoice(id: number, path: string): unknown {
    const invoice = this.liveInvoice(id, "PATCH", path);
    if (invoice.status === "CONFIRMED") throw conflict("PATCH", path, "Object already registered.");
    const items: Row[] = invoice.items ?? [];
    const net = cents(Number(invoice.net_price));
    const vat = cents(Number(invoice.vat_price ?? 0));
    const gross = cents(Number(invoice.gross_price ?? 0));
    if (net + vat !== gross) throw conflict("PATCH", path, "Gross sum and net sum with taxes differ");
    const rate = Number(invoice.currency_rate ?? 1) || 1;
    const eur = (value: number) => round2(value / rate);
    const journalId = this.nextJournalIdValue();
    const postings: Posting[] = [];
    const push = (accounts_id: number, accounts_dimensions_id: number | null, type: "D" | "C", amount: number) => {
      if (amount === 0) return;
      const negative = amount < 0;
      postings.push({
        id: journalId * 10 + postings.length, journals_id: journalId, accounts_id, accounts_dimensions_id,
        type: negative ? (type === "D" ? "C" : "D") : type, amount: Math.abs(amount), base_amount: Math.abs(eur(amount)),
        cl_currencies_id: invoice.cl_currencies_id, is_deleted: false,
      } as Posting);
    };
    for (const item of items) push(Number(item.purchase_accounts_id), item.purchase_accounts_dimensions_id ?? null, "D", Number(item.total_net_price));
    const vatByAccount = new Map<number, number>();
    for (const item of items) if (item.vat_accounts_id != null) vatByAccount.set(Number(item.vat_accounts_id), (vatByAccount.get(Number(item.vat_accounts_id)) ?? 0) + Number(item.vat_amount ?? 0));
    for (const [account, amount] of vatByAccount) push(account, null, "D", round2(amount));
    push(Number(invoice.liability_accounts_id ?? 2310), invoice.liability_accounts_dimensions_id ?? null, "C", Number(invoice.gross_price));
    this.journals.set(journalId, {
      id: journalId, number: journalId, title: `Ostuarve nr ${invoice.number}, ${invoice.client_name}`,
      effective_date: String(invoice.journal_date ?? invoice.create_date), registered: true, is_deleted: false,
      operation_type: "PURCHASE_INVOICE", operations_id: id, document_number: String(invoice.number ?? ""),
      cl_currencies_id: invoice.cl_currencies_id, clients_id: Number(invoice.clients_id), postings,
    } as Journal & { id: number });
    invoice.status = "CONFIRMED";
    invoice.journals = [journalId];
    return { code: 200, messages: [] };
  }

  /** A fresh journal id from the base ledger's counter (shared with transaction registrations). */
  private nextJournalIdValue(): number {
    const self = this as unknown as { nextJournalId: number };
    return self.nextJournalId++;
  }
}

function conflict(method: string, path: string, message: string): HttpError {
  return new HttpError(`HTTP 409 ${method} ${path}`, 409, method as "POST", path, { upstream_detail: message });
}

function pageOf(items: unknown[], params?: Record<string, unknown>) {
  const requested = Number(params?.page ?? 1);
  const totalPages = Math.max(1, Math.ceil(items.length / 100));
  if (requested > totalPages) return { current_page: requested, total_pages: 1, items: [] };
  return { current_page: requested, total_pages: totalPages, items: items.slice((requested - 1) * 100, requested * 100) };
}

function purchaseChartAccount(account: PurchaseChartAccount): Account {
  const debit = account.type === "Varad" || account.type === "Kulud";
  return {
    id: account.id, name_est: account.name, name_eng: account.name, balance_type: debit ? "D" : "C",
    account_type_est: account.type, account_type_eng: account.type,
    is_valid: true, allows_deactivation: false, is_vat_account: account.vat === true, is_fixed_asset: account.fixedAsset === true,
    transaction_in_bindable: account.type === "Varad", transaction_out_bindable: account.type === "Varad",
    transaction_in_user_bindable: true, transaction_out_user_bindable: true, is_product_account: false,
    cl_account_groups: [], default_disabled: false,
  } as Account;
}

function supplierClient(supplier: SupplierSpec) {
  return {
    id: supplier.id, name: supplier.name, code: supplier.code ?? null, invoice_vat_no: supplier.vat ?? null,
    cl_code_country: supplier.country === undefined ? "EST" : supplier.country ?? "",
    bank_account_no: supplier.iban ?? null,
    is_client: false, is_supplier: true, is_member: false, is_physical_entity: false, is_juridical_entity: true,
    send_invoice_to_email: false, send_invoice_to_accounting_email: false, is_deleted: false, is_active: true,
  };
}
