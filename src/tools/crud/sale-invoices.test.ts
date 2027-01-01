import { createTestRuntimeSafetyContext } from "../../__fixtures__/runtime-safety.js";
import { createSaleInvoiceOperations } from "../../sales/invoice-operations.js";
import { describe, expect, it, vi } from "vitest";
import { invoiceSeries } from "../../__fixtures__/invoice-series.js";
import { registerSaleInvoiceTools, type SaleInvoiceReviewPayload, type SaleInvoiceWritePayload } from "./sale-invoices.js";
import { parseToolPayload } from "../../__fixtures__/mcp-response.js";
import { HttpError } from "../../http-client.js";
import { limitedVatStore, lookupRecordKey, type CompanyVatLookupRecord } from "../../company-vat-status.js";
import type { SaleInvoice } from "../../types/api.js";

vi.mock("../../audit-log.js", () => ({ logAudit: vi.fn() }));

/** Shape of a toolError payload as these handlers emit it. */
interface ErrorPayload { error: string; category?: string; details?: string[]; next_action?: string }

type Handler = (args: Record<string, unknown>) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>;

const VAT_NUMBER = "EE100000009";

function draft(extra: Partial<SaleInvoice> = {}): SaleInvoice {
  return {
    id: 7, status: "PROJECT", sale_invoice_type: "INVOICE", cl_templates_id: 1, clients_id: 3, cl_countries_id: "EST",
    number_suffix: "", create_date: "2026-11-30", journal_date: "2026-11-30", term_days: 14, cl_currencies_id: "EUR",
    net_price: 2500, vat20_price: 0, gross_price: 2500, bank_ref_number: "1000001", show_client_balance: false,
    items: [{ products_id: 5, custom_title: "Consulting", amount: 1, unit_net_price: 2500, vat_rate: 0, vat_amount: 0 }],
    ...extra,
  };
}

const withVat = (extra: Partial<SaleInvoice> = {}) => draft({
  vat20_price: 600, gross_price: 3100,
  items: [{ products_id: 5, custom_title: "Consulting", amount: 1, unit_net_price: 2500, vat_rate: 24, vat_amount: 600 }],
  ...extra,
});

function harness(reads: Array<SaleInvoice | Error>, vatNumber: string | null = VAT_NUMBER, runtime = createTestRuntimeSafetyContext()) {
  const queue = [...reads];
  const api = {
    readonly: {
      getAccounts: vi.fn().mockResolvedValue([]),
      getAccountDimensions: vi.fn().mockResolvedValue([]),
      getInvoiceSeries: vi.fn().mockResolvedValue([invoiceSeries()]),
      getVatInfo: vi.fn().mockResolvedValue(vatNumber ? { vat_number: vatNumber } : {}),
    },
    saleInvoices: {
      listAll: vi.fn().mockResolvedValue([]),
      invalidateListCache: vi.fn(),
      invalidateItemCache: vi.fn(),
      get: vi.fn(async () => {
        const next = queue.length > 1 ? queue.shift()! : queue[0]!;
        if (next instanceof Error) throw next;
        return structuredClone(next);
      }),
      create: vi.fn().mockResolvedValue({ code: 200, messages: [], created_object_id: 7 }),
      update: vi.fn().mockResolvedValue({ code: 200, messages: ["Invoice saved."] }),
      confirm: vi.fn().mockResolvedValue({ code: 200, messages: [] }),
      invalidate: vi.fn().mockResolvedValue({ code: 200, messages: [] }),
      getSystemPdf: vi.fn(),
    },
  };
  const server = { registerTool: vi.fn() };
  registerSaleInvoiceTools(server as never, api as never, runtime);
  const tool = (name: string) => {
    const call = server.registerTool.mock.calls.find(([registered]) => registered === name)!;
    return { description: (call[1] as { description: string }).description, handler: call[2] as Handler };
  };
  return { api, tool };
}

type SaleTool = ReturnType<typeof harness>["tool"];

async function review(tool: SaleTool) {
  const read = await tool("get_sale_invoice").handler({ id: 7 });
  const { draft_fingerprint } = parseToolPayload<SaleInvoiceReviewPayload>(read.content[0]!.text);
  expect(draft_fingerprint).toBeTruthy();
  return { id: 7, expected_draft_fingerprint: draft_fingerprint };
}

async function confirmBody(tool: SaleTool, args: Record<string, unknown>) {
  const result = await tool("confirm_sale_invoice").handler(args);
  return parseToolPayload<ErrorPayload & SaleInvoiceWritePayload>(result.content[0]!.text);
}

const createArgs = (items: unknown[]) => ({
  clients_id: 3, cl_templates_id: 1, create_date: "2026-11-30", journal_date: "2026-11-30", term_days: 14, items,
});

describe("sale invoice VAT readback (vat_check)", () => {
  it("create: an item sent with vat_rate 0 that reads back with VAT is reported as replaced, nothing auto-changed", async () => {
    const { api, tool } = harness([withVat()]);
    const result = await tool("create_sale_invoice").handler(createArgs([{ products_id: 5, custom_title: "Consulting", amount: 1, unit_net_price: 2500, vat_rate: 0 }]));
    const body = parseToolPayload<SaleInvoiceWritePayload>(result.content[0]!.text);
    expect(body.ok).toBe(true);
    expect(body.vat_check).toMatchObject({ status: "warning", findings: ["vat_replaced"], invoice_vat: 600, lines_with_unrequested_vat: [{ item: 1, vat_rate: 24, vat_amount: 600 }] });
    expect(body.warnings![0]).toContain("e-arveldaja replaced the requested VAT: item 1 was sent without VAT but reads back with VAT (invoice VAT 600.00 EUR).");
    expect(body.warnings![0]).toContain("Limited VAT entity");
    expect(body.warnings![0]).toContain("Käibemaksuvaba käive");
    expect(api.saleInvoices.get).toHaveBeenCalledWith(7);
    expect(api.saleInvoices.update).not.toHaveBeenCalled();
  });

  it("holds an uncertain granular sale create across another invocation", async () => {
    const {api,tool} = harness([draft()]);
    api.saleInvoices.create.mockRejectedValueOnce(new HttpError("lost","network","POST","/sale_invoices"));
    const args = createArgs([{products_id:5,custom_title:"Consulting",amount:1,unit_net_price:2500}]);
    for (let i=0; i<2; i++) {
      const result = await tool("create_sale_invoice").handler(args);
      expect(result.isError).toBe(true);
      expect(result.content[0]!.text).toContain("sale_invoice_create_indeterminate");
    }
    expect(api.saleInvoices.create).toHaveBeenCalledOnce();
  });

  it("create: a VAT-free readback is ok with no warnings", async () => {
    const { tool } = harness([draft()]);
    const body = parseToolPayload<SaleInvoiceWritePayload>((await tool("create_sale_invoice").handler(createArgs([{ products_id: 5, custom_title: "Consulting", amount: 1, vat_rate: 0 }]))).content[0]!.text);
    expect(body.vat_check).toMatchObject({ status: "ok", findings: [], invoice_vat: 0 });
    expect(body.warnings).toBeUndefined();
  });

  it("create: an item with VAT requested that keeps it is not a replacement", async () => {
    const { tool } = harness([withVat()]);
    const body = parseToolPayload<SaleInvoiceWritePayload>((await tool("create_sale_invoice").handler(createArgs([{ products_id: 5, custom_title: "Consulting", amount: 1, vat_rate: 24 }]))).content[0]!.text);
    expect(body.vat_check!.findings).toEqual([]);
  });

  it.each([
    ["vat_rate_dropdown \"-\"", { vat_rate_dropdown: "-" }],
    ["vat_accounts_id null", { vat_accounts_id: null }],
    ["vat_rate \"0\"", { vat_rate: "0" }],
  ])("update: %s that reads back with VAT is reported", async (_label, vatField) => {
    const { tool } = harness([withVat(), withVat()]);
    const body = parseToolPayload<SaleInvoiceWritePayload>((await tool("update_sale_invoice").handler({
      id: 7, data: { items: [{ products_id: 5, custom_title: "Consulting", amount: 1, unit_net_price: 2500, ...vatField }] },
    })).content[0]!.text);
    expect(body.vat_check!.findings).toEqual(["vat_replaced"]);
  });

  it("update: the line is matched by position; an invoice-level VAT counts when every item asked for none", async () => {
    const lineless = withVat({ items: [{ products_id: 5, custom_title: "Consulting", amount: 1 }] });
    const { tool } = harness([lineless, lineless]);
    const body = parseToolPayload<SaleInvoiceWritePayload>((await tool("update_sale_invoice").handler({
      id: 7, data: { items: [{ products_id: 5, custom_title: "Consulting", amount: 1, vat_rate: 0 }] },
    })).content[0]!.text);
    expect(body.vat_check).toMatchObject({ findings: ["vat_replaced"], lines_with_unrequested_vat: [] });
    expect(body.warnings![0]).toContain("every item was sent without VAT, but the invoice reads back with VAT 600.00 EUR.");
  });

  it("a company that is not a regular VAT payer (stored status) gets a warning for any VAT on the invoice, also on a header-only update", async () => {
    limitedVatStore.upsert([{ kind: "status", key: "company_vat_status", status: "limited", effective_from: "2026-01-01", set_at: "2026-11-01T00:00:00Z", vat_number: VAT_NUMBER }]);
    const { tool } = harness([withVat(), withVat()]);
    const body = parseToolPayload<SaleInvoiceWritePayload>((await tool("update_sale_invoice").handler({ id: 7, data: { notes: "x" } })).content[0]!.text);
    expect(body.vat_check).toMatchObject({ status: "warning", findings: ["vat_on_non_vat_payer"], company_vat_status: "limited" });
    expect(body.warnings![0]).toContain("not a regular VAT payer (VAT status: limited), but this sale invoice carries VAT 600.00 EUR.");
    expect(body.warnings![0]).not.toContain("may be outdated");
  });

  it("a company without a VAT number gets the same warning; without stored evidence no EMTA call is made and nothing is flagged", async () => {
    const none = harness([withVat(), withVat()], null);
    const noneBody = parseToolPayload<SaleInvoiceWritePayload>((await none.tool("update_sale_invoice").handler({ id: 7, data: { notes: "x" } })).content[0]!.text);
    expect(noneBody.vat_check).toMatchObject({ findings: ["vat_on_non_vat_payer"], company_vat_status: "none" });
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const unknown = harness([withVat(), withVat()]);
    const unknownBody = parseToolPayload<SaleInvoiceWritePayload>((await unknown.tool("update_sale_invoice").handler({ id: 7, data: { notes: "x" } })).content[0]!.text);
    expect(unknownBody.vat_check).toMatchObject({ status: "ok", findings: [], company_vat_status: "unknown" });
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it("matches lines by row id: a 0 % line inserted before existing VAT lines is not reported as replaced", async () => {
    // VAT-registered company (no stored status): only the request/readback comparison is in play.
    const readback = draft({
      vat20_price: 240, gross_price: 3740, net_price: 3500,
      items: [
        { id: 11, products_id: 5, custom_title: "Licence", amount: 1, unit_net_price: 1000, vat_rate: 24, vat_amount: 240 },
        { id: 12, products_id: 6, custom_title: "Export service", amount: 1, unit_net_price: 2500, vat_rate: 0, vat_amount: 0 },
      ],
    });
    const { tool } = harness([readback, readback]);
    const body = parseToolPayload<SaleInvoiceWritePayload>((await tool("update_sale_invoice").handler({ id: 7, data: { items: [
      { products_id: 6, custom_title: "Export service", amount: 1, unit_net_price: 2500, vat_rate: 0 },
      { id: 11, products_id: 5, custom_title: "Licence", amount: 1, unit_net_price: 1000, vat_rate: 24 },
    ] } })).content[0]!.text);
    expect(body.vat_check).toMatchObject({ status: "ok", findings: [], lines_with_unrequested_vat: [] });
  });

  it("matches a requested id to its row wherever e-arveldaja puts it", async () => {
    const readback = withVat({
      items: [
        { id: 21, products_id: 5, custom_title: "Other", amount: 1, vat_rate: 0, vat_amount: 0 },
        { id: 20, products_id: 5, custom_title: "Consulting", amount: 1, vat_rate: 24, vat_amount: 600 },
      ],
    });
    const { tool } = harness([readback, readback]);
    const body = parseToolPayload<SaleInvoiceWritePayload>((await tool("update_sale_invoice").handler({ id: 7, data: { items: [
      { id: 20, products_id: 5, custom_title: "Consulting", amount: 1, vat_rate: 0 },
      { id: 21, products_id: 5, custom_title: "Other", amount: 1, vat_rate: 24 },
    ] } })).content[0]!.text);
    expect(body.vat_check).toMatchObject({ findings: ["vat_replaced"], lines_with_unrequested_vat: [{ item: 1, vat_rate: 24, vat_amount: 600 }] });
  });

  it("reissued row ids (live: every update gets new ids, rows in the order sent) fall back to position", async () => {
    const readback = withVat({
      vat20_price: 1080, gross_price: 5580, net_price: 4500,
      items: [
        { id: 3007, products_id: 6, custom_title: "Export service", amount: 1, vat_rate: 24, vat_amount: 480 },
        { id: 3008, products_id: 5, custom_title: "Licence A", amount: 1, vat_rate: 24, vat_amount: 240 },
        { id: 3009, products_id: 5, custom_title: "Licence B", amount: 1, vat_rate: 24, vat_amount: 360 },
      ],
    });
    const { tool } = harness([readback, readback]);
    const body = parseToolPayload<SaleInvoiceWritePayload>((await tool("update_sale_invoice").handler({ id: 7, data: { items: [
      { products_id: 6, custom_title: "Export service", amount: 1, unit_net_price: 2000, vat_rate: 0 },
      { id: 3005, products_id: 5, custom_title: "Licence A", amount: 1, unit_net_price: 1000, vat_rate: 24 },
      { id: 3006, products_id: 5, custom_title: "Licence B", amount: 1, unit_net_price: 1500, vat_rate: 24 },
    ] } })).content[0]!.text);
    expect(body.vat_check).toMatchObject({ status: "warning", findings: ["vat_replaced"], lines_with_unrequested_vat: [{ item: 1, vat_rate: 24, vat_amount: 480 }] });
  });

  it("when only some requested ids are still present, pairing falls back to position (equal counts)", async () => {
    const readback = withVat({
      items: [
        { id: 3010, products_id: 6, custom_title: "Export service", amount: 1, vat_rate: 24, vat_amount: 480 },
        { id: 3005, products_id: 5, custom_title: "Licence A", amount: 1, vat_rate: 24, vat_amount: 240 },
        { id: 3011, products_id: 5, custom_title: "Licence B", amount: 1, vat_rate: 24, vat_amount: 360 },
      ],
    });
    const { tool } = harness([readback, readback]);
    const body = parseToolPayload<SaleInvoiceWritePayload>((await tool("update_sale_invoice").handler({ id: 7, data: { items: [
      { products_id: 6, custom_title: "Export service", amount: 1, vat_rate: 0 },
      { id: 3005, products_id: 5, custom_title: "Licence A", amount: 1, vat_rate: 24 },
      { id: 3006, products_id: 5, custom_title: "Licence B", amount: 1, vat_rate: 24 },
    ] } })).content[0]!.text);
    expect(body.vat_check!.lines_with_unrequested_vat).toEqual([{ item: 1, vat_rate: 24, vat_amount: 480 }]);
  });

  it("without ids and with a different row count, no line is paired by position", async () => {
    const readback = withVat({
      items: [
        { products_id: 5, custom_title: "Licence", amount: 1, vat_rate: 24, vat_amount: 600 },
        { products_id: 6, custom_title: "Old", amount: 1, vat_rate: 0, vat_amount: 0 },
        { products_id: 7, custom_title: "Export", amount: 1, vat_rate: 0, vat_amount: 0 },
      ],
    });
    const { tool } = harness([readback, readback]);
    const body = parseToolPayload<SaleInvoiceWritePayload>((await tool("update_sale_invoice").handler({ id: 7, data: { items: [
      { products_id: 7, custom_title: "Export", amount: 1, vat_rate: 0 },
      { products_id: 5, custom_title: "Licence", amount: 1, vat_rate: 24 },
    ] } })).content[0]!.text);
    expect(body.vat_check).toMatchObject({ status: "ok", findings: [], lines_with_unrequested_vat: [] });
  });

  it("a non-VAT-payer finding based on a stale stored EMTA lookup says so", async () => {
    const stale: CompanyVatLookupRecord = {
      kind: "emta_lookup", key: lookupRecordKey(VAT_NUMBER), vat_number: VAT_NUMBER, looked_up_at: "2026-01-05T10:00:00.000Z",
      evidence: { kind: "success", registration: { vat_number: VAT_NUMBER, limited: true, registered_on: "2025-12-01", decision_on: null } },
    };
    limitedVatStore.upsert([stale]);
    const { tool } = harness([withVat(), withVat()]);
    const body = parseToolPayload<SaleInvoiceWritePayload>((await tool("update_sale_invoice").handler({ id: 7, data: { notes: "x" } })).content[0]!.text);
    expect(body.vat_check).toMatchObject({ findings: ["vat_on_non_vat_payer"], company_vat_status: "limited", company_vat_status_stale_since: "2026-01-05T10:00:00.000Z" });
    expect(body.warnings![0]).toContain("stored EMTA lookup of 2026-01-05 that may be outdated; refresh it with limited_vat mode \"status\"");
  });

  it("a failed readback keeps the write's ok answer and says the VAT could not be checked", async () => {
    const { tool } = harness([new Error("boom")]);
    const result = await tool("create_sale_invoice").handler(createArgs([{ products_id: 5, custom_title: "Consulting", amount: 1, vat_rate: 0 }]));
    const body = parseToolPayload<SaleInvoiceWritePayload>(result.content[0]!.text);
    expect(result.isError).toBeUndefined();
    expect(body.vat_check).toMatchObject({ status: "readback_unavailable", readback_error: "boom", invoice_vat: null });
    expect(body.warnings![0]).toContain("could not be read back");
  });
});

describe("sale invoice payment reference changes", () => {
  it("update: a changed bank_ref_number warns to download the document again", async () => {
    const { tool } = harness([draft({ bank_ref_number: "1000001" }), draft({ bank_ref_number: "1000014" })]);
    const body = parseToolPayload<SaleInvoiceWritePayload>((await tool("update_sale_invoice").handler({ id: 7, data: { notes: "x" } })).content[0]!.text);
    expect(body.bank_ref_number_changed).toEqual({ before: "1000001", after: "1000014" });
    expect(body.warnings).toEqual([expect.stringMatching(/changed from 1000001 to 1000014.*download the document again/)]);
  });

  it("update: an unchanged reference adds nothing", async () => {
    const { tool } = harness([draft(), draft()]);
    const body = parseToolPayload<SaleInvoiceWritePayload>((await tool("update_sale_invoice").handler({ id: 7, data: { notes: "x" } })).content[0]!.text);
    expect(body.bank_ref_number_changed).toBeUndefined();
    expect(body.warnings).toBeUndefined();
  });

  it("confirm: reads before and after the confirm and warns when the reference changed", async () => {
    const { api, tool } = harness([draft(), draft(), draft({ status: "CONFIRMED", bank_ref_number: "1000027" })]);
    const body = await confirmBody(tool, await review(tool));
    expect(api.saleInvoices.confirm).toHaveBeenCalledWith(7, { beforeSend: expect.any(Function) });
    expect(api.saleInvoices.get.mock.invocationCallOrder[1]).toBeLessThan(api.saleInvoices.confirm.mock.invocationCallOrder[0]!);
    expect(api.saleInvoices.get.mock.invocationCallOrder[2]).toBeGreaterThan(api.saleInvoices.confirm.mock.invocationCallOrder[0]!);
    expect(body).toMatchObject({ ok: true, action: "confirmed", bank_ref_number_changed: { before: "1000001", after: "1000027" } });
    expect(body.warnings![0]).toContain("get_sale_invoice_document");
  });

  it.each([draft(), new Error("down")])("confirm: no reference warning for an unchanged or unavailable post-confirm readback", async after => {
    const { tool } = harness([draft(), draft(), after]);
    const body = await confirmBody(tool, await review(tool));
    expect(body).toMatchObject({ ok: true, action: "confirmed" });
    expect(body.warnings).toBeUndefined();
    expect(body.bank_ref_number_changed).toBeUndefined();
  });
});

describe("sale invoice clear errors", () => {
  it("refuses an item title over 200 characters before any API call, naming the item and its length", async () => {
    const { api, tool } = harness([draft()]);
    const long = "x".repeat(201);
    const created = await tool("create_sale_invoice").handler(createArgs([{ products_id: 5, custom_title: "ok", amount: 1 }, { products_id: 5, custom_title: long, amount: 1 }]));
    const body = parseToolPayload<ErrorPayload>(created.content[0]!.text);
    expect(created.isError).toBe(true);
    expect(body.category).toBe("sale_item_title_too_long");
    expect(body.details).toEqual([expect.stringMatching(/item 2 custom_title is 201 characters; e-arveldaja accepts at most 200/)]);
    expect(api.saleInvoices.create).not.toHaveBeenCalled();
    const updated = await tool("update_sale_invoice").handler({ id: 7, data: { items: [{ products_id: 5, custom_title: long, amount: 1 }] } });
    expect(updated.isError).toBe(true);
    expect(api.saleInvoices.update).not.toHaveBeenCalled();
  });

  it("accepts exactly 200 characters, counted per character (not UTF-16 unit)", async () => {
    const { api, tool } = harness([draft()]);
    await tool("create_sale_invoice").handler(createArgs([{ products_id: 5, custom_title: "€".repeat(199) + "😀", amount: 1 }]));
    expect(api.saleInvoices.create).toHaveBeenCalledTimes(1);
  });

  it("maps the PDF 409 'Invoice is not confirmed.' to a clear message; other errors pass through", async () => {
    const { api, tool } = harness([draft()]);
    api.saleInvoices.getSystemPdf.mockRejectedValueOnce(new HttpError("API error 409", 409, "GET", "/sale_invoices/7/pdf_system", { upstream_detail: "Invoice is not confirmed." }));
    const result = await tool("get_sale_invoice_document").handler({ id: 7 });
    const body = parseToolPayload<ErrorPayload>(result.content[0]!.text);
    expect(result.isError).toBe(true);
    expect(body).toMatchObject({ category: "sale_invoice_not_confirmed" });
    expect(body.error).toContain("the PDF only after confirm_sale_invoice");
    const other = new HttpError("API error 409", 409, "GET", "/sale_invoices/7/pdf_system", { upstream_detail: "Something else." });
    api.saleInvoices.getSystemPdf.mockRejectedValueOnce(other);
    await expect(tool("get_sale_invoice_document").handler({ id: 7 })).rejects.toBe(other);
  });

  it("update and confirm descriptions say not to run them in parallel", () => {
    const { tool } = harness([draft()]);
    for (const name of ["update_sale_invoice", "confirm_sale_invoice"]) {
      expect(tool(name).description).toContain("Do not run update_sale_invoice and confirm_sale_invoice in parallel");
    }
    expect(tool("create_sale_invoice").description).toBeDefined();
  });
});

describe("confirm_sale_invoice requires the reviewed draft", () => {
  const updateArgs = { id: 7, data: { notes: "new text" } };
  const invalid = { id: 7, data: { items: [{ products_id: 5, custom_title: "x".repeat(201), amount: 1 }] } };

  it("GEAR N01: parallel edit fails with 409, old review registers nothing even after a later GET", async () => {
    const { api, tool } = harness([draft()]);
    const old = await review(tool);
    let reject!: (error: unknown) => void;
    api.saleInvoices.update.mockImplementationOnce(() => new Promise((_resolve, rejectUpdate) => { reject = rejectUpdate; }));
    const update = tool("update_sale_invoice").handler(updateArgs);
    const confirming = confirmBody(tool, old);
    await vi.waitFor(() => expect(api.saleInvoices.update).toHaveBeenCalled());
    expect(api.saleInvoices.confirm).not.toHaveBeenCalled();
    const during = await tool("get_sale_invoice").handler({ id: 7 });
    expect(parseToolPayload<SaleInvoiceReviewPayload>(during.content[0]!.text).draft_fingerprint).toBeUndefined();
    reject(new HttpError("API error 409", 409, "PATCH", "/sale_invoices/7"));
    await expect(update).rejects.toBeInstanceOf(HttpError);
    expect(await confirming).toMatchObject({ category: "draft_changed", mutation_occurred: false });
    const fresh = await review(tool);
    expect(fresh).not.toEqual(old);
    expect((await confirmBody(tool, old)).category).toBe("draft_changed");
    expect(api.saleInvoices.confirm).not.toHaveBeenCalled();
    expect(await confirmBody(tool, fresh)).toMatchObject({ ok: true, action: "confirmed" });
    expect(api.saleInvoices.confirm).toHaveBeenCalledOnce();
  });

  it("a failed guided preview cannot restore the old direct review", async () => {
    const runtime = createTestRuntimeSafetyContext({ planStore: { maxActive: 1 } });
    const { api, tool } = harness([draft()], VAT_NUMBER, runtime);
    const ops = createSaleInvoiceOperations(api as never, runtime);
    const preview = { mode: "prepare", action: "confirm", id: 7 } as const;
    expect((await ops.run(preview)).ok).toBe(true);
    const old = await review(tool);
    expect((await tool("update_sale_invoice").handler(invalid)).isError).toBe(true);
    await expect(ops.run(preview)).rejects.toMatchObject({ code: "plan_capacity_exceeded" });
    expect((await confirmBody(tool, old)).category).toBe("draft_changed");
    expect(api.saleInvoices.confirm).not.toHaveBeenCalled();
  });

  it("an indeterminate update revokes the old review", async () => {
    const { api, tool } = harness([draft()]);
    const old = await review(tool);
    api.saleInvoices.update.mockRejectedValueOnce(new HttpError("lost", "network", "PATCH", "/sale_invoices/7"));
    await expect(tool("update_sale_invoice").handler(updateArgs)).rejects.toBeInstanceOf(HttpError);
    expect((await confirmBody(tool, old)).category).toBe("draft_changed");
    expect(api.saleInvoices.confirm).not.toHaveBeenCalled();
  });

  it("a parallel update that applies still needs a new review, even with an unchanged readback", async () => {
    const { api, tool } = harness([draft()]);
    const old = await review(tool);
    const updating = tool("update_sale_invoice").handler(updateArgs);
    const confirming = confirmBody(tool, old);
    const updated = await updating;
    expect(updated.isError).toBeUndefined();
    expect(parseToolPayload<SaleInvoiceWritePayload>(updated.content[0]!.text)).not.toHaveProperty("draft_fingerprint");
    expect((await confirming).category).toBe("draft_changed");
    expect(api.saleInvoices.confirm).not.toHaveBeenCalled();
    expect((await confirmBody(tool, await review(tool))).ok).toBe(true);
  });

  it("confirm first: an update during the final GET stops registration", async () => {
    const { api, tool } = harness([draft()]);
    const old = await review(tool);
    let finishRead!: (value: SaleInvoice) => void;
    api.saleInvoices.get.mockImplementationOnce(() => new Promise(resolve => { finishRead = resolve; }));
    const confirming = confirmBody(tool, old);
    await vi.waitFor(() => expect(api.saleInvoices.get).toHaveBeenCalledTimes(2));
    const updating = tool("update_sale_invoice").handler(updateArgs);
    finishRead(draft());
    expect((await confirming).category).toBe("draft_changed");
    expect(api.saleInvoices.confirm).not.toHaveBeenCalled();
    expect((await updating).isError).toBeUndefined();
  });

  it("a review read straddling a refused edit cannot authorize confirmation", async () => {
    const { api, tool } = harness([draft()]);
    let finishRead!: (value: SaleInvoice) => void;
    api.saleInvoices.get.mockImplementationOnce(() => new Promise(resolve => { finishRead = resolve; }));
    const reading = tool("get_sale_invoice").handler({ id: 7 });
    await vi.waitFor(() => expect(api.saleInvoices.get).toHaveBeenCalled());
    expect((await tool("update_sale_invoice").handler(invalid)).isError).toBe(true);
    finishRead(draft());
    expect(parseToolPayload<SaleInvoiceReviewPayload>((await reading).content[0]!.text).draft_fingerprint).toBeUndefined();
  });

  it("a queued confirmation cannot borrow a later review", async () => {
    const { api, tool } = harness([draft()]);
    const old = await review(tool);
    expect((await tool("update_sale_invoice").handler(invalid)).isError).toBe(true);
    let finish!: () => void;
    api.saleInvoices.invalidate.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ code: 200, messages: [] }); }));
    const invalidating = tool("invalidate_sale_invoice").handler({ id: 7 });
    await vi.waitFor(() => expect(api.saleInvoices.invalidate).toHaveBeenCalled());
    const confirming = confirmBody(tool, old);
    await review(tool);
    finish();
    await invalidating;
    expect((await confirming).category).toBe("draft_changed");
    expect(api.saleInvoices.confirm).not.toHaveBeenCalled();
  });

  it.each(["same name", "renamed"])("identical invoice on another connection (%s) cannot use or restore a review", async name => {
    const a = harness([draft()], null, createTestRuntimeSafetyContext({ scope: { connectionFingerprint: "a", verifiedCompanyIdentity: "same name" } }));
    const b = harness([draft()], null, createTestRuntimeSafetyContext({ scope: { connectionFingerprint: "b", verifiedCompanyIdentity: name } }));
    b.api.readonly.getVatInfo.mockRejectedValue(new Error("down"));
    const old = await review(a.tool);
    expect((await confirmBody(b.tool, old)).category).toBe("draft_changed");
    const other = await review(b.tool);
    expect((await a.tool("update_sale_invoice").handler(invalid)).isError).toBe(true);
    expect((await confirmBody(b.tool, other)).category).toBe("draft_changed");
    const fresh = await review(b.tool);
    expect((await confirmBody(a.tool, old)).category).toBe("draft_changed");
    expect((await confirmBody(a.tool, fresh)).category).toBe("draft_changed");
    expect(a.api.saleInvoices.confirm).not.toHaveBeenCalled();
    expect(b.api.saleInvoices.confirm).not.toHaveBeenCalled();
    expect((await confirmBody(b.tool, fresh)).ok).toBe(true);
  });

  it("an edit of another invoice conservatively revokes outstanding reviews", async () => {
    const { api, tool } = harness([draft(), draft({ id: 8 }), draft()]);
    const old = await review(tool);
    expect((await tool("update_sale_invoice").handler({ ...invalid, id: 8 })).isError).toBe(true);
    expect((await confirmBody(tool, old)).category).toBe("draft_changed");
    expect(api.saleInvoices.confirm).not.toHaveBeenCalled();
  });

  it.each([
    ["a different id", draft({ id: 8 })],
    ["no lines", draft({ items: [] })],
    ["a missing items array", draft({ items: undefined })],
    ["a missing id", draft({ id: undefined })],
    ["a deleted draft", draft({ is_deleted: true })],
    ["a confirmed invoice", draft({ status: "CONFIRMED" })],
    ["a missing status", draft({ status: undefined })],
  ] as const)("neither issues nor accepts a fingerprint when the detail returns %s", async (_label, answer) => {
    const { api, tool } = harness([draft(), answer]);
    const old = await review(tool);
    const read = await tool("get_sale_invoice").handler({ id: 7 });
    expect(parseToolPayload<SaleInvoiceReviewPayload>(read.content[0]!.text).draft_fingerprint).toBeUndefined();
    expect((await confirmBody(tool, old)).category).toBe("draft_unverified");
    expect(api.saleInvoices.confirm).not.toHaveBeenCalled();
  });

  it("unreadable final GET refuses confirmation", async () => {
    const { api, tool } = harness([draft(), new Error("down")]);
    expect(await confirmBody(tool, await review(tool))).toMatchObject({ category: "draft_unverified", mutation_occurred: false });
    expect(api.saleInvoices.confirm).not.toHaveBeenCalled();
  });

  it.each([
    ["payment term", draft({ term_days: 30 })],
    ["line text at equal total", draft({ items: [{ ...draft().items![0]!, custom_title: "Changed" }] })],
  ] as const)("rereads the whole draft and detects changed %s", async (_label, changed) => {
    const { api, tool } = harness([draft(), changed]);
    expect(await confirmBody(tool, await review(tool))).toMatchObject({ category: "draft_changed", mutation_occurred: false });
    expect(api.saleInvoices.get).toHaveBeenCalledTimes(2);
    expect(api.saleInvoices.confirm).not.toHaveBeenCalled();
  });

  it("an untouched draft still needs a server-issued review", async () => {
    const { api, tool } = harness([draft()]);
    const fresh = await review(tool);
    expect((await confirmBody(tool, { id: 7 })).category).toBe("draft_changed");
    expect((await confirmBody(tool, { id: 7, expected_draft_fingerprint: "a".repeat(64) })).category).toBe("draft_changed");
    expect(api.saleInvoices.confirm).not.toHaveBeenCalled();
    expect((await confirmBody(tool, fresh)).ok).toBe(true);
    expect(api.saleInvoices.confirm).toHaveBeenCalledExactlyOnceWith(7, { beforeSend: expect.any(Function) });
  });
});
