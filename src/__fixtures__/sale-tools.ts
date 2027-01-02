import { vi } from "vitest";
import { registerManageSaleInvoiceTool } from "../guided/manage-sale-invoice.js";
import { registerSaleInvoiceTools } from "../tools/crud/sale-invoices.js";
import { registerRecurringInvoiceTools } from "../tools/recurring-invoices.js";
import type { ApiResponse } from "../types/api.js";
import { FakeRikLedger } from "./fake-rik-ledger.js";
import { invoiceSeries } from "./invoice-series.js";
import { parseToolPayload } from "./mcp-response.js";
import { createTestRuntimeSafetyContext } from "./runtime-safety.js";

// The sale tools against the fake ledger: customers 8 and 9, one product, the default series "2026_" and
// the confirmed invoice 2026_31 (3 x 10 EUR). Tests stub global fetch here and must unstub it.
export type Row = Record<string, unknown>;
/** The fields that the tests read from a tool answer. */
export interface SaleToolAnswer {
  error?: string; category?: string; warnings?: string[]; status?: string; plan_handle?: string; draft_fingerprint?: string;
  recovery?: { marker: string; related_objects: Row[] }; projection?: Row & { credit_note?: Row; invoice_template?: Row; invoice_number?: Row & { warnings?: string[] }; results?: Row[] };
  number?: string; number_proposed?: boolean; message?: string; results?: Row[]; error_code?: string;
}
type Handler = (args: Row) => Promise<{ content: Array<{ text: string }> }>;

export const SALE_HEADER = {
  clients_id: 8, cl_templates_id: 1, cl_countries_id: "EST", cl_currencies_id: "EUR",
  create_date: "2026-03-01", journal_date: "2026-03-01", term_days: 14, show_client_balance: false,
};

export async function setupSaleTools() {
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
  const ledger = new FakeRikLedger({
    clients: [{ id: 8, name: "Synthetic Buyer" }, { id: 9, name: "Other Buyer" }],
    bankAccounts: [{ dimensionId: 7, accountsId: 1020, iban: "EE00TEST", name: "Bank" }],
    accounts: [{ id: 3100, name: "Sales", type: "Tulud" }, { id: 1510, name: "VAT", type: "Varad" }],
  });
  const { api, client } = ledger;
  const products_id = (await client.post<ApiResponse>("/products", { name: "Service", code: "S1", cl_sale_articles_id: 1 })).created_object_id!;
  const line = (amount: number, extra: Row = {}) => ({ products_id, custom_title: "Service", amount, unit_net_price: 10, ...extra });
  ledger.reference.series.push(invoiceSeries());
  let next = 31;
  const sale = async (extra: Row = {}, confirm = true) => {
    const id = (await api.saleInvoices.create({ ...SALE_HEADER, number_prefix: "2026_", number_suffix: String(next++), sale_invoice_type: "INVOICE", items: [line(1)], ...extra } as never)).created_object_id!;
    if (confirm) await api.saleInvoices.confirm(id);
    return id;
  };
  const original = await sale({ items: [line(3)] });
  const server = { registerTool: vi.fn() };
  const runtime = createTestRuntimeSafetyContext();
  registerSaleInvoiceTools(server as never, api, runtime);
  registerManageSaleInvoiceTool(server as never, api, runtime);
  const call = async (name: string, args: Row): Promise<SaleToolAnswer> => {
    const handler = server.registerTool.mock.calls.find(([registered]) => registered === name)![2] as Handler;
    return parseToolPayload<SaleToolAnswer>((await handler(args)).content[0]!.text);
  };
  registerRecurringInvoiceTools(server as never, api, runtime);
  const create = vi.spyOn(api.saleInvoices, "create");
  const guided = async (payload: Row) => {
    const args = { action: "create", payload: { ...SALE_HEADER, ...payload } };
    const prepared = await call("manage_sale_invoice", { ...args, mode: "prepare" });
    return prepared.plan_handle ? { prepared, execute: () => call("manage_sale_invoice", { ...args, mode: "execute", plan_handle: prepared.plan_handle }) } : { prepared };
  };
  /** Runs the whole create through one route; a refusal is returned as is. */
  const run = {
    direct: (payload: Row) => call("create_sale_invoice", { ...SALE_HEADER, ...payload }),
    guided: async (payload: Row) => { const { prepared, execute } = await guided(payload); return execute ? execute() : prepared; },
  };
  const update = {
    direct: (id: number, data: Row) => call("update_sale_invoice", { id, data }),
    guided: async (id: number, payload: Row) => {
      const args = { action: "update", id, payload };
      const prepared = await call("manage_sale_invoice", { ...args, mode: "prepare" });
      return prepared.plan_handle ? call("manage_sale_invoice", { ...args, mode: "execute", plan_handle: prepared.plan_handle }) : prepared;
    },
  };
  return { ledger, api, line, sale, original, call, create, guided, run, update };
}
