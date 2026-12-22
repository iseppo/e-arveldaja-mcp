// GEAR group D: a SYNTHETIC extension of FakeRikLedger with the invoice side
// (purchase / sale invoices, products, invoice-linked bank registration) and a
// few company settings. Shapes mirror src/types/api.ts; every value is made up.
//
// Modelled live behaviour (src/banking/receipt-ledger-check.ts, CLAUDE.md):
// - PATCH /transactions/{id}/register with related_table purchase_invoices /
//   sale_invoices books the cash leg against the invoice's own ledger account
//   (purchase liability_accounts_id, sale receivable_accounts_id); the
//   journal's client is copied from the TRANSACTION, never from the invoice.
// - the invoice's payment_status becomes "PAID" (or "PARTIALLY_PAID"); an
//   unpaid confirmed invoice reads back with payment_status "".
// - POST /sale_invoices creates a PROJECT draft; the API computes item and
//   invoice totals from the items (VAT from the item's vat_rate, default the
//   product's 24 %). Confirm / deliver are modelled only so an unapproved call
//   is recorded and changes state visibly (the grader refuses it anyway).

import { HttpError } from "../../../src/http-client.js";
import { FakeRikLedger, type FakeLedgerOptions } from "../../../src/__fixtures__/fake-rik-ledger.js";
import type { Journal, Posting, Product, PurchaseInvoice, SaleInvoice, SaleInvoiceItem, TransactionDistribution } from "../../../src/types/api.js";

type Row = Record<string, unknown>;
type Method = "GET" | "POST" | "PATCH" | "DELETE";
const NOT_HANDLED = Symbol("not handled");
const round2 = (value: number) => Math.round(value * 100) / 100;
const cents = (value: unknown) => Math.round(Number(value) * 100);

function conflict(method: Method, path: string, message: string): HttpError {
  return new HttpError(`HTTP 409 ${method} ${path}`, 409, method, path, { upstream_detail: message });
}
function notFound(method: Method, path: string): HttpError {
  return new HttpError(`HTTP 404 ${method} ${path}`, 404, method, path);
}

export interface DFakeOptions extends FakeLedgerOptions {
  vatNumber?: string | null;
  /** Sale-invoice series / templates the company has (ids only matter). */
  templates?: Array<{ id: number; name: string }>;
  saleArticles?: Array<{ id: number; name_est: string; vat_rate?: number }>;
}

export class InvoiceFakeLedger extends FakeRikLedger {
  readonly purchaseInvoices = new Map<number, PurchaseInvoice & { id: number }>();
  readonly saleInvoices = new Map<number, SaleInvoice & { id: number }>();
  readonly products = new Map<number, Product & { id: number }>();
  private nextSaleId = 9001;
  /** Paid amount per invoice (`<table>:<id>`), kept outside the record (the API has no such field). */
  private readonly paidCents = new Map<string, number>();
  private readonly vatNumber: string | null;
  private readonly templates: Array<{ id: number; name: string }>;
  private readonly saleArticles: Array<{ id: number; name_est: string; vat_rate?: number }>;

  constructor(options: DFakeOptions) {
    super(options);
    this.vatNumber = options.vatNumber ?? null;
    this.templates = options.templates ?? [{ id: 1, name: "Standard" }];
    this.saleArticles = options.saleArticles ?? [];
    // FakeRikLedger keeps get/applyWrite private; the HTTP client calls them via
    // `this`, so instance properties take precedence (runtime dispatch).
    const self = this as unknown as {
      get: (path: string, params?: Row) => Promise<unknown>;
      applyWrite: (method: "POST" | "PATCH" | "DELETE", path: string, body: unknown) => Promise<unknown>;
    };
    const baseGet = self.get.bind(this);
    const baseWrite = self.applyWrite.bind(this);
    self.get = async (rawPath, params) => {
      const handled = this.extraGet(rawPath.split("?")[0]!, params);
      return handled === NOT_HANDLED ? baseGet(rawPath, params) : handled;
    };
    self.applyWrite = async (method, path, body) => {
      const handled = this.extraWrite(method, path, body);
      return handled === NOT_HANDLED ? baseWrite(method, path, body) : handled;
    };
  }

  /** Extra entities for state snapshots (fixtures.ledgerState merges them). */
  extraState(): Record<string, unknown> {
    const sorted = <T extends { id: number }>(map: Map<number, T>) => [...map.values()].sort((a, b) => a.id - b.id);
    return { purchase_invoices: sorted(this.purchaseInvoices), sale_invoices: sorted(this.saleInvoices), products: sorted(this.products) };
  }

  // ------------------------------------------------------------- seeding

  seedPurchaseInvoice(input: { id: number; clients_id: number; number: string; date: string; gross: number; vat?: number; bank_ref_number?: string | null; liability_account?: number; expense_account?: number; term_days?: number }): number {
    const client = this.clients.get(input.clients_id)!;
    const vat = input.vat ?? 0;
    this.purchaseInvoices.set(input.id, {
      id: input.id, clients_id: input.clients_id, client_name: client.name, number: input.number,
      create_date: input.date, journal_date: input.date, term_days: input.term_days ?? 14, status: "CONFIRMED", payment_status: "",
      net_price: round2(input.gross - vat), vat_price: vat, gross_price: input.gross,
      base_net_price: round2(input.gross - vat), base_vat_price: vat, base_gross_price: input.gross,
      cl_currencies_id: "EUR", currency_rate: 1, bank_ref_number: input.bank_ref_number ?? null, bank_account_no: null,
      liability_accounts_id: input.liability_account ?? 2310, liability_accounts_dimensions_id: null, is_deleted: false, notes: null,
      paid_in_cash: false, payment_type: null,
      items: [{ id: input.id * 10, custom_title: "Teenus", amount: 1, unit_net_price: round2(input.gross - vat), total_net_price: round2(input.gross - vat),
        purchase_accounts_id: input.expense_account ?? 5000, purchase_accounts_dimensions_id: null, vat_rate_dropdown: vat ? "24" : "-", vat_amount: vat }],
      journals: [], transactions: [],
    });
    return input.id;
  }

  seedSaleInvoice(input: { id: number; clients_id: number; number: string; date: string; net: number; vat: number; bank_ref_number?: string | null; receivable_account?: number; status?: string }): number {
    const client = this.clients.get(input.clients_id)!;
    const gross = round2(input.net + input.vat);
    this.saleInvoices.set(input.id, {
      id: input.id, sale_invoice_type: "INVOICE", cl_templates_id: this.templates[0]!.id, clients_id: input.clients_id, client_name: client.name,
      cl_countries_id: "EST", number_prefix: "", number_suffix: input.number, number: input.number, create_date: input.date, journal_date: input.date,
      status: input.status ?? "CONFIRMED", payment_status: "", net_price: input.net, vat24_price: input.vat, gross_price: gross,
      base_net_price: input.net, base_gross_price: gross, bank_ref_number: input.bank_ref_number ?? undefined, term_days: 14,
      cl_currencies_id: "EUR", currency_rate: 1, show_client_balance: false, receivable_accounts_id: input.receivable_account ?? 1210,
      receivable_accounts_dimensions_id: null, is_deleted: false,
      items: [{ id: input.id * 10, products_id: 1, custom_title: "Teenus", amount: 1, unit_net_price: input.net, total_net_price: input.net, vat_rate: input.vat ? 24 : 0, vat_amount: input.vat }],
      journals: [], transactions: [], deliveries: [],
    } as SaleInvoice & { id: number });
    return input.id;
  }

  seedProduct(product: Product & { id: number }): number {
    this.products.set(product.id, { is_deleted: false, ...product });
    return product.id;
  }

  // --------------------------------------------------------------- reads

  private invoicePage(items: unknown[], params?: Row) {
    const requested = Number(params?.page ?? 1);
    items = (items as Row[]).filter(row =>
      (!params?.clients_id || Number(params.clients_id) === row.clients_id) &&
      (!params?.status || params.status === row.status) &&
      (!params?.payment_status || params.payment_status === (row.payment_status || "NOT_PAID")) &&
      (!params?.start_date || String(params.start_date) <= String(row.create_date)) &&
      (!params?.end_date || String(params.end_date) >= String(row.create_date)));
    const size = 100;
    const totalPages = Math.max(1, Math.ceil(items.length / size));
    if (requested > totalPages) return { current_page: requested, total_pages: 1, items: [] };
    return { current_page: requested, total_pages: totalPages, items: items.slice((requested - 1) * size, requested * size) };
  }

  private extraGet(path: string, params?: Row): unknown {
    let match: RegExpExecArray | null;
    const live = <T extends { id: number; is_deleted?: boolean }>(map: Map<number, T>) => [...map.values()].filter(row => row.is_deleted !== true).sort((a, b) => a.id - b.id).map(row => structuredClone(row));
    switch (path) {
      case "/purchase_invoices": return this.invoicePage(live(this.purchaseInvoices), params);
      case "/sale_invoices": return this.invoicePage(live(this.saleInvoices), params);
      case "/products": return this.invoicePage(live(this.products), params);
      case "/vat_info": return { vat_number: this.vatNumber, tax_refnumber: null };
      case "/templates": return structuredClone(this.templates);
      case "/sale_articles": return structuredClone(this.saleArticles);
    }
    if ((match = /^\/purchase_invoices\/(\d+)$/.exec(path))) {
      const row = this.purchaseInvoices.get(Number(match[1]));
      if (!row || row.is_deleted) throw notFound("GET", path);
      return structuredClone(row);
    }
    if ((match = /^\/sale_invoices\/(\d+)$/.exec(path))) {
      const row = this.saleInvoices.get(Number(match[1]));
      if (!row || row.is_deleted) throw notFound("GET", path);
      return structuredClone(row);
    }
    if ((match = /^\/sale_invoices\/(\d+)\/delivery_options$/.exec(path))) {
      if (!this.saleInvoices.has(Number(match[1]))) throw notFound("GET", path);
      return { can_send_einvoice: false, can_send_einvoice_reason: "Client has no e-invoice channel", can_send_email: true, can_send_email_addresses: "" };
    }
    if ((match = /^\/products\/(\d+)$/.exec(path))) {
      const row = this.products.get(Number(match[1]));
      if (!row || row.is_deleted) throw notFound("GET", path);
      return structuredClone(row);
    }
    return NOT_HANDLED;
  }

  // -------------------------------------------------------------- writes

  private extraWrite(method: "POST" | "PATCH" | "DELETE", path: string, body: unknown): unknown {
    let match: RegExpExecArray | null;
    if (method === "PATCH" && (match = /^\/transactions\/(\d+)\/register$/.exec(path))) {
      const distributions = body as TransactionDistribution[];
      if (Array.isArray(distributions) && distributions.some(dist => dist.related_table !== "accounts")) {
        return this.registerAgainstInvoices(Number(match[1]), distributions, path);
      }
      return NOT_HANDLED;
    }
    if (method === "POST" && path === "/sale_invoices") return this.createSaleInvoice(body as Row);
    if ((match = /^\/sale_invoices\/(\d+)(\/register|\/invalidate|\/deliver)?$/.exec(path))) {
      const row = this.saleInvoices.get(Number(match[1]));
      if (!row || row.is_deleted) throw conflict(method, path, "No such object.");
      const action = match[2];
      if (method === "PATCH" && action === "/register") { row.status = "CONFIRMED"; return { code: 200, messages: [] }; }
      if (method === "PATCH" && action === "/invalidate") { row.status = "PROJECT"; return { code: 200, messages: [] }; }
      if (method === "PATCH" && action === "/deliver") { (row.deliveries ??= []).push({ create_date: "2026-12-20", destination_type: "EMAIL" }); return { code: 200, messages: [] }; }
      if (method === "DELETE" && !action) {
        if (row.status !== "PROJECT") throw conflict(method, path, "Confirmed invoice cannot be deleted.");
        row.is_deleted = true;
        return { code: 200, messages: [] };
      }
      if (method === "PATCH" && !action) {
        if (row.status !== "PROJECT") throw conflict(method, path, "Confirmed invoice cannot be changed.");
        Object.assign(row, body as Row);
        if (Array.isArray((body as Row).items)) this.computeSaleTotals(row);
        return { code: 200, messages: [] };
      }
    }
    if ((match = /^\/purchase_invoices\/(\d+)(\/register|\/invalidate)?$/.exec(path))) {
      const row = this.purchaseInvoices.get(Number(match[1]));
      if (!row || row.is_deleted) throw conflict(method, path, "No such object.");
      if (method === "PATCH" && match[2] === "/invalidate") { row.status = "PROJECT"; return { code: 200, messages: [] }; }
      throw conflict(method, path, "gear fake: purchase invoice change not modelled.");
    }
    return NOT_HANDLED;
  }

  private computeSaleTotals(row: SaleInvoice & { id: number }): void {
    let net = 0;
    let vat = 0;
    row.items = (row.items ?? []).map((item, index) => {
      const product = this.products.get(Number(item.products_id));
      const article = this.saleArticles.find(a => a.id === (item.cl_sale_articles_id ?? product?.cl_sale_articles_id));
      const rate = typeof item.vat_rate === "number" ? item.vat_rate : article?.vat_rate ?? 24;
      const lineNet = typeof item.total_net_price === "number" && item.unit_net_price === undefined
        ? item.total_net_price
        : round2(Number(item.amount) * Number(item.unit_net_price ?? product?.sales_price ?? 0) - Number(item.discount_amount ?? 0));
      const lineVat = round2(lineNet * rate / 100);
      net += cents(lineNet);
      vat += cents(lineVat);
      return { ...item, id: row.id * 10 + index, total_net_price: lineNet, base_total_net_price: lineNet, vat_rate: rate, vat_amount: lineVat,
        sale_accounts_id: item.sale_accounts_id ?? product?.sale_accounts_id ?? 3000 } as SaleInvoiceItem;
    });
    row.net_price = net / 100;
    (row as unknown as Row).vat24_price = vat / 100;
    row.gross_price = (net + vat) / 100;
    row.base_net_price = row.net_price;
    row.base_gross_price = row.gross_price;
  }

  private createSaleInvoice(body: Row): unknown {
    const path = "/sale_invoices";
    const clientsId = Number(body.clients_id);
    const client = this.clients.get(clientsId);
    if (!client || client.is_deleted) throw conflict("POST", path, "Buyer not found.");
    if (!Array.isArray(body.items) || body.items.length === 0) throw conflict("POST", path, "Products/services are missing");
    if (typeof body.create_date !== "string" || typeof body.journal_date !== "string") throw conflict("POST", path, "Invoice date is missing.");
    if (!Number.isInteger(body.term_days)) throw conflict("POST", path, "Payment term is missing.");
    if (!body.number_suffix) throw conflict("POST", path, "Please fill required field number_suffix.");
    const id = this.nextSaleId++;
    const row = {
      sale_invoice_type: "INVOICE", cl_templates_id: this.templates[0]!.id, cl_countries_id: "EST", number_prefix: "",
      cl_currencies_id: "EUR", currency_rate: 1, show_client_balance: false, receivable_accounts_id: 1210, receivable_accounts_dimensions_id: null,
      ...structuredClone(body),
      id, client_name: client.name, number: `${String(body.number_prefix ?? "")}${String(body.number_suffix)}`, status: "PROJECT", payment_status: "", is_deleted: false, journals: [], transactions: [], deliveries: [],
      bank_ref_number: `${id}${7}`,
    } as unknown as SaleInvoice & { id: number };
    this.computeSaleTotals(row);
    this.saleInvoices.set(id, row);
    return { code: 200, created_object_id: id, messages: [] };
  }

  private registerAgainstInvoices(id: number, distributions: TransactionDistribution[], path: string): unknown {
    const row = this.transactions.get(id);
    if (!row || row.is_deleted === true) throw conflict("PATCH", path, "No such object.");
    if (row.status !== "PROJECT") throw conflict("PATCH", path, "Transaction is already registered.");
    if (row.clients_id == null) throw conflict("PATCH", path, "Buyer or supplier is missing.");
    const total = distributions.reduce((sum, dist) => sum + cents(dist.amount), 0);
    const baseCents = cents(row.base_amount ?? row.amount);
    if (total !== baseCents) throw conflict("PATCH", path, "Distribution sum differs from the transaction amount.");
    const storedType = (row as unknown as { stored_type: "C" | "D" }).stored_type;
    const otherSide = storedType === "D" ? "C" : "D";
    const journalId = (this as unknown as { nextJournalId: number }).nextJournalId++;
    const postings: Posting[] = [{
      id: journalId * 10, journals_id: journalId, accounts_id: Number(row.accounts_id), accounts_dimensions_id: Number(row.accounts_dimensions_id),
      type: storedType, amount: baseCents / 100, base_amount: baseCents / 100, cl_currencies_id: "EUR", is_deleted: false,
    }];
    const items: Row[] = [];
    const paid: Array<() => void> = [];
    distributions.forEach((dist, index) => {
      let accountId: number;
      let dimensionId: number | null = null;
      if (dist.related_table === "purchase_invoices" || dist.related_table === "sale_invoices") {
        const invoice = dist.related_table === "purchase_invoices" ? this.purchaseInvoices.get(Number(dist.related_id)) : this.saleInvoices.get(Number(dist.related_id));
        if (!invoice || invoice.is_deleted) throw conflict("PATCH", path, `Invoice ID=${dist.related_id} not found.`);
        if (invoice.status !== "CONFIRMED") throw conflict("PATCH", path, "Invoice is not confirmed.");
        accountId = dist.related_table === "purchase_invoices"
          ? Number((invoice as PurchaseInvoice).liability_accounts_id)
          : Number((invoice as SaleInvoice).receivable_accounts_id);
        const gross = cents(invoice.gross_price);
        const key = `${dist.related_table}:${dist.related_id}`;
        const already = this.paidCents.get(key) ?? 0;
        const after = already + cents(dist.amount);
        if (after > gross) throw conflict("PATCH", path, "Payment exceeds the invoice balance.");
        paid.push(() => {
          this.paidCents.set(key, after);
          invoice.payment_status = after === gross ? "PAID" : "PARTIALLY_PAID";
          (invoice.transactions ??= []).push(id);
          (invoice.journals ??= []).push(journalId);
        });
        items.push({ id: journalId * 10 + index + 1, relation_table: dist.related_table, relation_id: Number(dist.related_id), amount: dist.amount, base_amount: dist.amount, cl_currencies_id: "EUR" });
      } else if (dist.related_table === "accounts") {
        accountId = Number(dist.related_id);
        dimensionId = dist.related_sub_id ?? null;
        if (!this.accounts.some(account => account.id === accountId)) throw conflict("PATCH", path, `Account ID=${dist.related_id} not found.`);
        items.push({ id: journalId * 10 + index + 1, relation_table: "accounts", accounts_id: accountId, accounts_dimensions_id: dimensionId,
          relation_id: dimensionId !== null ? Number(`${accountId}${dimensionId}`) : accountId, amount: dist.amount, base_amount: dist.amount, cl_currencies_id: "EUR" });
      } else {
        throw conflict("PATCH", path, `Unknown related_table ${String(dist.related_table)}.`);
      }
      postings.push({
        id: journalId * 10 + index + 1, journals_id: journalId, accounts_id: accountId, accounts_dimensions_id: dimensionId,
        type: otherSide, amount: dist.amount, base_amount: dist.amount, cl_currencies_id: "EUR", is_deleted: false,
      });
    });
    for (const apply of paid) apply();
    const client = this.clients.get(Number(row.clients_id));
    this.journals.set(journalId, {
      id: journalId, number: journalId, title: `${storedType === "D" ? "Laekumine" : "Tasumine"} nr ${id}, ${client?.name ?? ""}`,
      effective_date: String(row.date), registered: true, is_deleted: false, operation_type: "TRANSACTION", operations_id: id,
      document_number: null, cl_currencies_id: "EUR", clients_id: Number(row.clients_id), postings,
    } as Journal & { id: number });
    row.status = "CONFIRMED";
    row.items = items;
    return { code: 200, messages: [] };
  }
}
