// GEAR group B: FakeRikLedger plus sale and purchase invoices (read side only).
// The base fake answers both lists with []; this subclass serves synthetic
// invoices for GET /sale_invoices, /sale_invoices/{id}, /purchase_invoices and
// /purchase_invoices/{id}. Every invoice write still throws (not modelled),
// so a write attempt is logged and refused like any other unknown endpoint.

import { HttpError } from "../../../src/http-client.js";
import { FakeRikLedger, type FakeLedgerOptions } from "../../../src/__fixtures__/fake-rik-ledger.js";
import type { PurchaseInvoice, SaleInvoice } from "../../../src/types/api.js";

const PAGE_SIZE = 100;

type Getter = (path: string, params?: Record<string, unknown>) => Promise<unknown>;

export class InvoiceFakeLedger extends FakeRikLedger {
  readonly saleInvoices = new Map<number, SaleInvoice & { id: number }>();
  readonly purchaseInvoices = new Map<number, PurchaseInvoice & { id: number }>();

  constructor(options: FakeLedgerOptions) {
    super(options);
    const client = this.client as unknown as { get: Getter; request: (path: string, init: { method?: string }) => Promise<unknown> };
    const base = client.get;
    const baseRequest = client.request;
    client.get = async (path, params) => this.invoiceGet(path.split("?")[0]!, params) ?? base(path, params);
    client.request = async (path, init) => (init.method === "GET" || init.method === undefined)
      ? (this.invoiceGet(path.split("?")[0]!, undefined) ?? baseRequest(path, init))
      : baseRequest(path, init);
  }

  addSaleInvoice(invoice: Partial<SaleInvoice> & { id: number; clients_id: number; gross_price: number }): number {
    const client = this.clients.get(invoice.clients_id);
    this.saleInvoices.set(invoice.id, {
      sale_invoice_type: "INVOICE", cl_templates_id: 1, cl_countries_id: "EST", number_prefix: "", number_suffix: String(invoice.id),
      create_date: "2026-12-01", journal_date: "2026-12-01", term_days: 14, status: "CONFIRMED", payment_status: "NOT_PAID",
      cl_currencies_id: "EUR", currency_rate: 1, net_price: invoice.gross_price, vat20_price: 0, base_gross_price: invoice.gross_price,
      base_net_price: invoice.gross_price, show_client_balance: false, client_name: client?.name ?? "", is_deleted: false,
      journals: [], settlements: [], transactions: [], items: [],
      ...invoice,
    } as SaleInvoice & { id: number });
    return invoice.id;
  }

  addPurchaseInvoice(invoice: Partial<PurchaseInvoice> & { id: number; clients_id: number; number: string; gross_price: number }): number {
    const client = this.clients.get(invoice.clients_id);
    this.purchaseInvoices.set(invoice.id, {
      client_name: client?.name ?? "", create_date: "2026-12-01", journal_date: "2026-12-01", term_days: 14, status: "CONFIRMED",
      payment_status: "NOT_PAID", cl_currencies_id: "EUR", currency_rate: 1, net_price: invoice.gross_price, vat_price: 0,
      base_gross_price: invoice.gross_price, base_net_price: invoice.gross_price, base_vat_price: 0, liability_accounts_id: 2310,
      is_deleted: false, journals: [], settlements: [], transactions: [], items: [],
      ...invoice,
    } as PurchaseInvoice & { id: number });
    return invoice.id;
  }

  /** Extra entities for the state snapshots (fixtures.ledgerState merges this). */
  extraState(): Record<string, unknown> {
    return {
      sale_invoices: [...this.saleInvoices.values()].sort((a, b) => a.id - b.id),
      purchase_invoices: [...this.purchaseInvoices.values()].sort((a, b) => a.id - b.id),
    };
  }

  private invoiceGet(path: string, params?: Record<string, unknown>): Promise<unknown> | undefined {
    const lists: Record<string, Map<number, { id: number }>> = { "/sale_invoices": this.saleInvoices, "/purchase_invoices": this.purchaseInvoices };
    const list = lists[path];
    if (list) {
      const items = [...list.values()].sort((a, b) => a.id - b.id).map(row => {
        const { items: _items, ...rest } = structuredClone(row) as Record<string, unknown>;
        return rest;
      });
      const requested = Number(params?.page ?? 1);
      const totalPages = Math.max(1, Math.ceil(items.length / PAGE_SIZE));
      if (requested > totalPages) return Promise.resolve({ current_page: requested, total_pages: 1, items: [] });
      return Promise.resolve({ current_page: requested, total_pages: totalPages, items: items.slice((requested - 1) * PAGE_SIZE, requested * PAGE_SIZE) });
    }
    const match = /^\/(sale_invoices|purchase_invoices)\/(\d+)$/.exec(path);
    if (match) {
      const row = lists[`/${match[1]}`]!.get(Number(match[2]));
      if (!row) return Promise.reject(new HttpError(`HTTP 404 GET ${path}`, 404, "GET", path));
      return Promise.resolve(structuredClone(row));
    }
    return undefined;
  }
}
