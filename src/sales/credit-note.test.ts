import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeRikLedger } from "../__fixtures__/fake-rik-ledger.js";
import { parseToolPayload } from "../__fixtures__/mcp-response.js";
import { createTestRuntimeSafetyContext } from "../__fixtures__/runtime-safety.js";
import { registerManageSaleInvoiceTool } from "../guided/manage-sale-invoice.js";
import { HttpError } from "../http-client.js";
import { registerSaleInvoiceTools } from "../tools/crud/sale-invoices.js";
import type { ApiResponse } from "../types/api.js";

vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));
afterEach(() => vi.unstubAllGlobals());

type Row = Record<string, unknown>;
/** The fields that these tests read from a tool answer. */
interface Answer {
  error?: string; category?: string; warnings?: string[]; status?: string; plan_handle?: string; draft_fingerprint?: string;
  recovery?: { marker: string; related_objects: Row[] }; projection?: { credit_note?: Row };
}
type Handler = (args: Row) => Promise<{ content: Array<{ text: string }> }>;

const HEADER = {
  clients_id: 8, cl_templates_id: 1, cl_countries_id: "EST", cl_currencies_id: "EUR", number_suffix: "",
  create_date: "2026-03-01", journal_date: "2026-03-01", term_days: 14, show_client_balance: false,
};

async function setup() {
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
  const ledger = new FakeRikLedger({
    clients: [{ id: 8, name: "Synthetic Buyer" }, { id: 9, name: "Other Buyer" }],
    bankAccounts: [{ dimensionId: 7, accountsId: 1020, iban: "EE00TEST", name: "Bank" }],
    accounts: [{ id: 3100, name: "Sales", type: "Tulud" }, { id: 1510, name: "VAT", type: "Varad" }],
  });
  const { api, client } = ledger;
  const products_id = (await client.post<ApiResponse>("/products", { name: "Service", code: "S1", cl_sale_articles_id: 1 })).created_object_id!;
  const line = (amount: number, extra: Row = {}) => ({ products_id, custom_title: "Service", amount, unit_net_price: 10, ...extra });
  const sale = async (extra: Row = {}, confirm = true) => {
    const id = (await api.saleInvoices.create({ ...HEADER, sale_invoice_type: "INVOICE", items: [line(1)], ...extra } as never)).created_object_id!;
    if (confirm) await api.saleInvoices.confirm(id);
    return id;
  };
  const original = await sale();
  const server = { registerTool: vi.fn() };
  const runtime = createTestRuntimeSafetyContext();
  registerSaleInvoiceTools(server as never, api, runtime);
  registerManageSaleInvoiceTool(server as never, api, runtime);
  const call = async (name: string, args: Row): Promise<Answer> => {
    const handler = server.registerTool.mock.calls.find(([registered]) => registered === name)![2] as Handler;
    return parseToolPayload<Answer>((await handler(args)).content[0]!.text);
  };
  const create = vi.spyOn(api.saleInvoices, "create");
  const guided = async (payload: Row) => {
    const args = { action: "create", payload: { ...HEADER, ...payload } };
    const prepared = await call("manage_sale_invoice", { ...args, mode: "prepare" });
    return prepared.plan_handle ? { prepared, execute: () => call("manage_sale_invoice", { ...args, mode: "execute", plan_handle: prepared.plan_handle }) } : { prepared };
  };
  /** Runs the whole create through one route; a refusal is returned as is. */
  const run = {
    direct: (payload: Row) => call("create_sale_invoice", { ...HEADER, ...payload }),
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

describe.each(["direct", "guided"] as const)("sale credit note, %s route", route => {
  it.each([["CREDIT-INVOICE"], ["CREDIT_INVOICE"], [" credit_invoice "], [undefined]])("sends type %j as CREDIT-INVOICE with its original and books it the other way round", async sale_invoice_type => {
    const f = await setup();
    const result = await f.run[route]({ ...(sale_invoice_type ? { sale_invoice_type } : {}), credit_sale_invoices_id: f.original, items: [f.line(-1)] });
    expect(result.error).toBeUndefined();
    expect(result.warnings ?? []).toEqual([]);
    expect(f.create.mock.calls.map(([body]) => body)).toMatchObject([{ sale_invoice_type: "CREDIT-INVOICE", credit_sale_invoices_id: f.original,
      items: [{ amount: -1, unit_net_price: 10, total_net_price: -10 }] }]);
    const id = (await f.create.mock.results[0]!.value as ApiResponse).created_object_id!;
    await f.api.saleInvoices.confirm(id);
    const journal = f.ledger.journals.get((await f.api.saleInvoices.get(id)).journals![0]!);
    expect(journal!.postings).toMatchObject([{ type: "D", accounts_id: 3100, amount: 10 }, { type: "C", accounts_id: 1210, amount: 10 }]);
  });

  it("keeps an ordinary invoice an INVOICE", async () => {
    const f = await setup();
    await f.run[route]({ items: [f.line(2)] });
    await f.run[route]({ sale_invoice_type: "invoice", items: [f.line(3)] });
    expect(f.create.mock.calls.map(([body]) => body)).toMatchObject([{ sale_invoice_type: "INVOICE" }, { sale_invoice_type: "INVOICE" }]);
  });

  it("derives a negative total from a percentage discount and rounds it like the ordinary invoice", async () => {
    const f = await setup();
    await f.run[route]({ credit_sale_invoices_id: f.original, items: [f.line(-3, { unit_net_price: 3.35, discount_percent: 10 })] });
    // 3 x 3.35 = 10.05, less 10 % = 9.045: the ordinary invoice line gives the same amount with a plus sign.
    await f.run[route]({ items: [f.line(3, { unit_net_price: 3.35, discount_percent: 10 })] });
    const [credit, sale] = f.create.mock.calls.map(([body]) => body.items![0]!);
    const net = (item: { amount: number; unit_net_price?: number; discount_amount?: number }) =>
      Math.round(100 * (item.amount * item.unit_net_price! - (item.discount_amount ?? 0))) / 100;
    expect(credit!.total_net_price).toBe(-net(sale!));
    expect(credit!.discount_amount).toBe(-sale!.discount_amount!);
  });

  it.each<[string, (f: Awaited<ReturnType<typeof setup>>) => Row | Promise<Row>, RegExp]>([
    ["another type", f => ({ sale_invoice_type: "PREPAYMENT", items: [f.line(1)] }), /must be INVOICE or CREDIT-INVOICE/],
    ["a credit note without its original", f => ({ sale_invoice_type: "CREDIT_INVOICE", items: [f.line(-1)] }), /credit_sale_invoices_id/],
    ["an original with type INVOICE", f => ({ sale_invoice_type: "INVOICE", credit_sale_invoices_id: f.original, items: [f.line(-1)] }), /only for a credit note/],
    ["a positive amount", f => ({ credit_sale_invoices_id: f.original, items: [f.line(1)] }), /amount must be negative/],
    ["a negative unit price", f => ({ credit_sale_invoices_id: f.original, items: [f.line(-1, { unit_net_price: -10 })] }), /unit_net_price/],
    ["a missing unit price", f => ({ credit_sale_invoices_id: f.original, items: [f.line(-1, { unit_net_price: undefined })] }), /unit_net_price/],
    ["a positive line total", f => ({ credit_sale_invoices_id: f.original, items: [f.line(-1, { total_net_price: 10 })] }), /total_net_price/],
    ["an unknown original", f => ({ credit_sale_invoices_id: 999999, items: [f.line(-1)] }), /999999/],
    ["a draft original", async f => ({ credit_sale_invoices_id: await f.sale({}, false), items: [f.line(-1)] }), /not confirmed/],
    ["an original of another customer", async f => ({ credit_sale_invoices_id: await f.sale({ clients_id: 9 }), items: [f.line(-1)] }), /another customer/],
    ["an original in another currency", async f => ({ credit_sale_invoices_id: await f.sale({ cl_currencies_id: "USD", currency_rate: 1.1 }), items: [f.line(-1)] }), /currency is USD/],
    ["a credit note as the original", async f => ({ credit_sale_invoices_id: await f.sale({ sale_invoice_type: "CREDIT-INVOICE", credit_sale_invoices_id: f.original, items: [f.line(-1)] }), items: [f.line(-1)] }), /not an ordinary sales invoice/],
  ])("refuses %s before any write", async (_name, payload, message) => {
    const f = await setup();
    const args = await payload(f);
    f.create.mockClear();
    const result = await f.run[route](args);
    expect(JSON.stringify(result)).toMatch(message);
    expect(result.category).toMatch(/^(credit_note|sale_invoice_type)_/);
    expect(f.create).not.toHaveBeenCalled();
  });

  it("does not turn an invoice into a credit note, or move a credit note, through an update", async () => {
    const f = await setup();
    const invoice = await f.sale({}, false);
    const note = await f.sale({ sale_invoice_type: "CREDIT-INVOICE", credit_sale_invoices_id: f.original, items: [f.line(-1)] }, false);
    const send = vi.spyOn(f.api.saleInvoices, "update");
    for (const [id, data] of [
      [invoice, { sale_invoice_type: "CREDIT_INVOICE" }], [invoice, { sale_invoice_type: "CREDIT-INVOICE", credit_sale_invoices_id: f.original, items: [f.line(-1)] }],
      [note, { sale_invoice_type: "INVOICE" }], [note, { credit_sale_invoices_id: invoice }], [note, { clients_id: 9 }], [note, { items: [f.line(1)] }],
    ] as Array<[number, Row]>) {
      expect((await f.update[route](id, data)).category, JSON.stringify(data)).toMatch(/^credit_note_/);
    }
    expect(send).not.toHaveBeenCalled();
    expect((await f.update[route](note, { sale_invoice_type: "CREDIT-INVOICE", term_days: 7, items: [f.line(-2)] })).error).toBeUndefined();
    expect(await f.api.saleInvoices.get(note)).toMatchObject({ term_days: 7, net_price: -20 });
  });

  it("does not confirm a CREDIT_INVOICE draft that would be booked as a sale", async () => {
    const f = await setup();
    const id = await f.sale({ sale_invoice_type: "CREDIT_INVOICE" }, false);
    const confirm = vi.spyOn(f.api.saleInvoices, "confirm");
    const { draft_fingerprint } = await f.call("get_sale_invoice", { id });
    const result = route === "direct"
      ? await f.call("confirm_sale_invoice", { id, expected_draft_fingerprint: draft_fingerprint })
      : await f.call("manage_sale_invoice", { mode: "prepare", action: "confirm", id });
    expect(result).toMatchObject({ category: "credit_note_books_as_sale", error: expect.stringMatching(/ordinary sale.*Delete the draft.*credit_sale_invoices_id/) });
    expect(result.plan_handle).toBeUndefined();
    expect(confirm).not.toHaveBeenCalled();
  });

  it.each([false, true])("finds a saved credit note after a lost response instead of creating a second one (confirmed meanwhile: %s)", async confirmed => {
    const f = await setup();
    const real = Object.getPrototypeOf(f.api.saleInvoices).create.bind(f.api.saleInvoices);
    f.create.mockImplementationOnce(async body => { await real(body); throw new HttpError("lost", "network", "POST", "/sale_invoices"); });
    const args = { sale_invoice_type: "CREDIT-INVOICE", credit_sale_invoices_id: f.original, number_suffix: "38", items: [f.line(-1)] };
    await f.run[route](args);
    const saved = [...f.ledger.invoices.sales.values()].find(row => row.sale_invoice_type === "CREDIT-INVOICE")!;
    if (confirmed) {
      await f.api.saleInvoices.confirm(Number(saved.id));
      expect(saved.number).toMatch(/K$/);
    }
    expect((await f.run[route](args)).category).toBe("sale_invoice_create_indeterminate");
    const { prepared } = await f.guided(args);
    expect(prepared.recovery!.related_objects).toContainEqual({ type: "sale_invoice", id: saved.id });
    expect(f.create).toHaveBeenCalledTimes(1);
    const adopted = await f.call("manage_sale_invoice", { mode: "prepare", action: "create", release_indeterminate: prepared.recovery!.marker,
      adopt_invoice_id: saved.id, ...(route === "guided" ? { payload: { ...HEADER, ...args } } : {}) });
    expect(adopted).toMatchObject({ status: expect.stringContaining("adopted") });
  });

  it("warns when the original already has a credit note", async () => {
    const f = await setup();
    const earlier = await f.sale({ sale_invoice_type: "CREDIT-INVOICE", credit_sale_invoices_id: f.original, items: [f.line(-1)] });
    const args = { credit_sale_invoices_id: f.original, items: [f.line(-1)] };
    const answer = route === "direct" ? await f.run.direct(args) : (await f.guided(args)).prepared;
    expect(JSON.stringify(answer)).toContain(`already has credit note(s) ${earlier}`);
  });
});

describe("guided credit note approval", () => {
  it("shows the credit note and its original, and stops when the original changes after the review", async () => {
    const f = await setup();
    const { prepared, execute } = await f.guided({ credit_sale_invoices_id: String(f.original), items: [f.line(-1)] });
    const card = prepared.projection?.credit_note;
    expect(card).toMatchObject({ sale_invoice_type: "CREDIT-INVOICE", credits_invoice_id: f.original, original_gross_price: 10, currency: "EUR", net_price: -10,
      note: expect.stringContaining("CREDIT NOTE") });
    await f.sale({ sale_invoice_type: "CREDIT-INVOICE", credit_sale_invoices_id: f.original, items: [f.line(-1)] });
    f.create.mockClear();
    expect(await execute!()).toMatchObject({ category: "plan_drift" });
    expect(f.create).not.toHaveBeenCalled();
  });
});
