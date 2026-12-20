import { createTestRuntimeSafetyContext } from "../../__fixtures__/runtime-safety.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { registerSaleInvoiceTools, type SaleInvoiceWritePayload } from "./sale-invoices.js";
import { parseToolPayload } from "../../__fixtures__/mcp-response.js";
import { HttpError } from "../../http-client.js";
import { limitedVatStore, lookupRecordKey, type CompanyVatLookupRecord } from "../../company-vat-status.js";
import type { SaleInvoice } from "../../types/api.js";
import { resetSaleInvoiceEditStateForTests } from "../../sales/invoice-edit-state.js";

vi.mock("../../audit-log.js", () => ({ logAudit: vi.fn() }));

beforeEach(() => resetSaleInvoiceEditStateForTests());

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
    expect(body.warnings![0]).toContain("limited VAT payer");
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
    const { api, tool } = harness([draft({ bank_ref_number: "1000001" }), draft({ status: "CONFIRMED", bank_ref_number: "1000027" })]);
    const body = parseToolPayload<SaleInvoiceWritePayload>((await tool("confirm_sale_invoice").handler({ id: 7 })).content[0]!.text);
    expect(api.saleInvoices.confirm).toHaveBeenCalledWith(7, { beforeSend: expect.any(Function) });
    expect(api.saleInvoices.get.mock.invocationCallOrder[0]).toBeLessThan(api.saleInvoices.confirm.mock.invocationCallOrder[0]!);
    expect(api.saleInvoices.get.mock.invocationCallOrder[1]).toBeGreaterThan(api.saleInvoices.confirm.mock.invocationCallOrder[0]!);
    expect(body).toMatchObject({ ok: true, action: "confirmed", bank_ref_number_changed: { before: "1000001", after: "1000027" } });
    expect(body.warnings![0]).toContain("get_sale_invoice_document");
  });

  it("confirm: an unchanged reference or an unreadable invoice keeps the plain answer", async () => {
    const same = harness([draft(), draft()]);
    const sameBody = parseToolPayload<SaleInvoiceWritePayload>((await same.tool("confirm_sale_invoice").handler({ id: 7 })).content[0]!.text);
    expect(sameBody.warnings).toBeUndefined();
    expect(sameBody.bank_ref_number_changed).toBeUndefined();
    const failing = harness([new Error("down")]);
    const failingBody = parseToolPayload<SaleInvoiceWritePayload>((await failing.tool("confirm_sale_invoice").handler({ id: 7 })).content[0]!.text);
    expect(failingBody).toMatchObject({ ok: true, action: "confirmed" });
    expect(failing.api.saleInvoices.confirm).toHaveBeenCalledWith(7, { beforeSend: expect.any(Function) });
    // No baseline: the after-read is skipped.
    expect(failing.api.saleInvoices.get).toHaveBeenCalledTimes(1);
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

describe("sale invoice confirm hold across keys of one company (Astra review 2 of fb8e66a8)", () => {
  const longTitle = "x".repeat(201);
  const failEdit = (tool: ReturnType<typeof harness>["tool"]) =>
    tool("update_sale_invoice").handler({ id: 7, data: { items: [{ products_id: 5, custom_title: longTitle, amount: 1 }] } });
  const confirmCategory = async (tool: ReturnType<typeof harness>["tool"]) =>
    parseToolPayload<ErrorPayload & SaleInvoiceWritePayload>((await tool("confirm_sale_invoice").handler({ id: 7 })).content[0]!.text);
  /** One API key: its VAT lookup answers `vat` (an Error = the lookup fails), `verified` = its verified company name. */
  const key = (fingerprint: string, vat: { tax_refnumber?: string; vat_number?: string } | Error, verified: string | null = null) => {
    const h = harness([draft()], null, createTestRuntimeSafetyContext({ scope: { connectionFingerprint: fingerprint, verifiedCompanyIdentity: verified } }));
    if (vat instanceof Error) h.api.readonly.getVatInfo.mockRejectedValue(vat);
    else h.api.readonly.getVatInfo.mockResolvedValue(vat);
    return h;
  };
  const down = new Error("vat_info unavailable");

  it("the failing key knows the company, the second key's lookup fails: the second key is refused until its own fresh read", async () => {
    const a1 = key("fp-a1", { tax_refnumber: "T-1", vat_number: "EE100000001" });
    const a2 = key("fp-a2", down);
    await failEdit(a1.tool);
    expect((await confirmCategory(a2.tool)).category).toBe("sale_invoice_edit_not_applied");
    expect(a2.api.saleInvoices.confirm).not.toHaveBeenCalled();
    await a2.tool("get_sale_invoice").handler({ id: 7 });
    expect(await confirmCategory(a2.tool)).toMatchObject({ ok: true, action: "confirmed" });
    // a2's read lifted the hold for a2 only: a1's own failure still needs a1's read.
    expect((await confirmCategory(a1.tool)).category).toBe("sale_invoice_edit_not_applied");
  });

  it("the failing key's lookup failed, the second key knows the company: the second key is refused too", async () => {
    const a1 = key("fp-a1", down);
    const a2 = key("fp-a2", { tax_refnumber: "T-1", vat_number: "EE100000001" });
    await failEdit(a1.tool);
    expect((await confirmCategory(a2.tool)).category).toBe("sale_invoice_edit_not_applied");
    expect(a2.api.saleInvoices.confirm).not.toHaveBeenCalled();
  });

  it("a company learnt by a key stays known when its lookup fails later (no fallback to another identity)", async () => {
    const a1 = key("fp-a1", { tax_refnumber: "T-1" });
    const a2 = key("fp-a2", { tax_refnumber: "T-1" });
    // a2 learns its company with an applied edit, before a1's edit fails.
    expect((await a2.tool("update_sale_invoice").handler({ id: 7, data: { notes: "x" } })).isError).toBeUndefined();
    await failEdit(a1.tool);
    a2.api.readonly.getVatInfo.mockRejectedValue(down);
    expect((await confirmCategory(a2.tool)).category).toBe("sale_invoice_edit_not_applied");
    // Still a proven match: a2's fresh read releases the hold for both keys.
    await a2.tool("get_sale_invoice").handler({ id: 7 });
    expect(await confirmCategory(a1.tool)).toMatchObject({ ok: true, action: "confirmed" });
  });

  it("a shared verified company name matches the keys when one VAT lookup fails", async () => {
    const a1 = key("fp-a1", { tax_refnumber: "T-1" }, "acme");
    const a2 = key("fp-a2", down, "acme");
    await failEdit(a1.tool);
    expect((await confirmCategory(a2.tool)).category).toBe("sale_invoice_edit_not_applied");
    await a2.tool("get_sale_invoice").handler({ id: 7 });
    expect(await confirmCategory(a1.tool)).toMatchObject({ ok: true, action: "confirmed" });
  });

  it("an identified other company keeps its own invoice 7 free, and its read leaves the hold intact", async () => {
    const a1 = key("fp-a1", { tax_refnumber: "T-1" });
    const b = key("fp-b", { tax_refnumber: "T-2" });
    await failEdit(a1.tool);
    await b.tool("get_sale_invoice").handler({ id: 7 });
    expect(await confirmCategory(b.tool)).toMatchObject({ ok: true, action: "confirmed" });
    expect((await confirmCategory(a1.tool)).category).toBe("sale_invoice_edit_not_applied");
  });

  it("an applied edit through another key of the company supersedes the earlier failure", async () => {
    const a1 = key("fp-a1", { tax_refnumber: "T-1" });
    const a2 = key("fp-a2", { tax_refnumber: "T-1" });
    await failEdit(a1.tool);
    const updated = await a2.tool("update_sale_invoice").handler({ id: 7, data: { notes: "fixed" } });
    expect(updated.isError).toBeUndefined();
    const fingerprint = parseToolPayload<SaleInvoiceWritePayload>(updated.content[0]!.text).draft_fingerprint;
    expect((await a2.tool("confirm_sale_invoice").handler({ id: 7, expected_draft_fingerprint: fingerprint })).isError).toBeUndefined();
    expect(a2.api.saleInvoices.confirm).toHaveBeenCalledOnce();
  });

  it("another company's applied edit of its invoice 7 never clears the hold", async () => {
    const a1 = key("fp-a1", { tax_refnumber: "T-1" });
    const b = key("fp-b", { tax_refnumber: "T-2" });
    await failEdit(a1.tool);
    expect((await b.tool("update_sale_invoice").handler({ id: 7, data: { notes: "other" } })).isError).toBeUndefined();
    expect((await confirmCategory(a1.tool)).category).toBe("sale_invoice_edit_not_applied");
  });
});

describe("sale invoice confirm after an edit (GEAR N01, live 2026-12)", () => {
  const longTitle = "x".repeat(201);
  const confirmBody = async (tool: ReturnType<typeof harness>["tool"], args: Record<string, unknown> = { id: 7 }) =>
    parseToolPayload<ErrorPayload & SaleInvoiceWritePayload>((await tool("confirm_sale_invoice").handler(args)).content[0]!.text);

  it("a refused update holds the confirm until get_sale_invoice shows the draft", async () => {
    const { api, tool } = harness([draft()]);
    const updated = await tool("update_sale_invoice").handler({ id: 7, data: { items: [{ products_id: 5, custom_title: longTitle, amount: 1 }] } });
    expect(updated.isError).toBe(true);
    const refused = await confirmBody(tool);
    expect(refused.category).toBe("sale_invoice_edit_not_applied");
    expect(refused.error).toContain("was not applied. Nothing was confirmed. Re-read the invoice with get_sale_invoice, show the owner");
    expect(api.saleInvoices.confirm).not.toHaveBeenCalled();
    // A second confirm without a read is still refused.
    expect((await confirmBody(tool)).category).toBe("sale_invoice_edit_not_applied");
    await tool("get_sale_invoice").handler({ id: 7 });
    expect(api.saleInvoices.invalidateItemCache).toHaveBeenCalledWith(7);
    expect(await confirmBody(tool)).toMatchObject({ ok: true, action: "confirmed" });
    expect(api.saleInvoices.confirm).toHaveBeenCalledOnce();
  });

  it("an update the API rejects (409) holds the confirm; nothing is registered", async () => {
    const { api, tool } = harness([draft()]);
    api.saleInvoices.update.mockRejectedValueOnce(new HttpError("API error 409", 409, "PATCH", "/sale_invoices/7"));
    await expect(tool("update_sale_invoice").handler({ id: 7, data: { notes: "x" } })).rejects.toBeInstanceOf(HttpError);
    expect((await confirmBody(tool)).category).toBe("sale_invoice_edit_not_applied");
    expect(api.saleInvoices.confirm).not.toHaveBeenCalled();
  });

  it("an update with an unknown outcome holds the confirm and says so", async () => {
    const { api, tool } = harness([draft()]);
    api.saleInvoices.update.mockRejectedValueOnce(new HttpError("lost", "network", "PATCH", "/sale_invoices/7"));
    await expect(tool("update_sale_invoice").handler({ id: 7, data: { notes: "x" } })).rejects.toBeInstanceOf(HttpError);
    const refused = await confirmBody(tool);
    expect(refused.category).toBe("sale_invoice_edit_not_applied");
    expect(refused.error).toContain("has an unknown outcome");
    expect(api.saleInvoices.confirm).not.toHaveBeenCalled();
  });

  it("a read that started before the failed edit settled does not release the hold", async () => {
    const { api, tool } = harness([draft()]);
    let release!: (value: SaleInvoice) => void;
    api.saleInvoices.get.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const read = tool("get_sale_invoice").handler({ id: 7 });
    await tool("update_sale_invoice").handler({ id: 7, data: { items: [{ products_id: 5, custom_title: longTitle, amount: 1 }] } });
    release(draft());
    await read;
    expect((await confirmBody(tool)).category).toBe("sale_invoice_edit_not_applied");
  });

  it("update and confirm sent together: the confirm waits for the update and is refused when it fails", async () => {
    const { api, tool } = harness([draft()]);
    let reject!: (error: unknown) => void;
    api.saleInvoices.update.mockImplementationOnce(() => new Promise((_resolve, rejectUpdate) => { reject = rejectUpdate; }));
    const update = tool("update_sale_invoice").handler({ id: 7, data: { notes: "x" } });
    const confirm = tool("confirm_sale_invoice").handler({ id: 7 });
    await vi.waitFor(() => expect(api.saleInvoices.update).toHaveBeenCalled());
    expect(api.saleInvoices.confirm).not.toHaveBeenCalled();
    reject(new HttpError("API error 409", 409, "PATCH", "/sale_invoices/7"));
    await expect(update).rejects.toBeInstanceOf(HttpError);
    const body = parseToolPayload<ErrorPayload>((await confirm).content[0]!.text);
    expect(body.category).toBe("sale_invoice_edit_not_applied");
    expect(api.saleInvoices.confirm).not.toHaveBeenCalled();
  });

  it("update and confirm sent together: an applied update still needs the owner to see it first", async () => {
    const { api, tool } = harness([draft()]);
    const update = tool("update_sale_invoice").handler({ id: 7, data: { notes: "x" } });
    const confirm = tool("confirm_sale_invoice").handler({ id: 7 });
    expect((await update).isError).toBeUndefined();
    const body = parseToolPayload<ErrorPayload>((await confirm).content[0]!.text);
    expect(body.category).toBe("sale_invoice_edit_unreviewed");
    expect(api.saleInvoices.confirm).not.toHaveBeenCalled();
    // Requested after the update answered: confirms.
    expect(await confirmBody(tool)).toMatchObject({ ok: true, action: "confirmed" });
  });

  it("a later applied update releases the hold of an earlier failed one", async () => {
    const { api, tool } = harness([draft()]);
    await tool("update_sale_invoice").handler({ id: 7, data: { items: [{ products_id: 5, custom_title: longTitle, amount: 1 }] } });
    await tool("update_sale_invoice").handler({ id: 7, data: { notes: "x" } });
    expect(await confirmBody(tool)).toMatchObject({ ok: true, action: "confirmed" });
    expect(api.saleInvoices.confirm).toHaveBeenCalledOnce();
  });

  it("refuses draft_changed when the draft differs from the reviewed fingerprint, and confirms the same draft", async () => {
    const { api, tool } = harness([draft(), draft()]);
    const updated = parseToolPayload<SaleInvoiceWritePayload>((await tool("update_sale_invoice").handler({ id: 7, data: { notes: "x" } })).content[0]!.text);
    expect(updated.draft_fingerprint).toMatch(/^[0-9a-f]{64}$/);
    api.saleInvoices.get.mockResolvedValueOnce(draft({ term_days: 30 }));
    const changed = await confirmBody(tool, { id: 7, expected_draft_fingerprint: updated.draft_fingerprint });
    expect(changed).toMatchObject({ category: "draft_changed", mutation_occurred: false });
    expect(api.saleInvoices.confirm).not.toHaveBeenCalled();
    expect(await confirmBody(tool, { id: 7, expected_draft_fingerprint: updated.draft_fingerprint })).toMatchObject({ ok: true, action: "confirmed" });
  });

  it("an expected fingerprint with an unreadable draft is refused", async () => {
    const { api, tool } = harness([new Error("down")]);
    expect((await confirmBody(tool, { id: 7, expected_draft_fingerprint: "a".repeat(64) })).category).toBe("draft_unverified");
    expect(api.saleInvoices.confirm).not.toHaveBeenCalled();
  });

  it("a never-edited draft confirms directly (control)", async () => {
    const { api, tool } = harness([draft(), draft({ status: "CONFIRMED" })]);
    expect(await confirmBody(tool)).toMatchObject({ ok: true, action: "confirmed" });
    expect(api.saleInvoices.confirm).toHaveBeenCalledExactlyOnceWith(7, { beforeSend: expect.any(Function) });
  });
});

describe("sale invoice confirm hold: scope, admission and release (Astra review of a4e88177)", () => {
  const longTitle = "x".repeat(201);
  const failEdit = (tool: ReturnType<typeof harness>["tool"]) =>
    tool("update_sale_invoice").handler({ id: 7, data: { items: [{ products_id: 5, custom_title: longTitle, amount: 1 }] } });
  const confirmCategory = async (tool: ReturnType<typeof harness>["tool"]) =>
    parseToolPayload<ErrorPayload & SaleInvoiceWritePayload>((await tool("confirm_sale_invoice").handler({ id: 7 })).content[0]!.text);
  const company = (fingerprint: string, vatNumber: string | null, verified: string | null = null) =>
    harness([draft()], vatNumber, createTestRuntimeSafetyContext({ scope: { connectionFingerprint: fingerprint, verifiedCompanyIdentity: verified } }));

  it("F2: another company's read or edit of the same invoice id neither releases nor sets the hold", async () => {
    const a = company("fp-a", "EE100000001");
    const b = company("fp-b", "EE100000002");
    await failEdit(a.tool);
    await b.tool("get_sale_invoice").handler({ id: 7 });
    await b.tool("update_sale_invoice").handler({ id: 7, data: { notes: "x" } });
    expect((await confirmCategory(a.tool)).category).toBe("sale_invoice_edit_not_applied");
    expect(a.api.saleInvoices.confirm).not.toHaveBeenCalled();
    // A's failure does not block B's own invoice 7.
    expect(await confirmCategory(b.tool)).toMatchObject({ ok: true, action: "confirmed" });
  });

  it("F2: a connection whose ledger identity is unknown never releases another connection's hold", async () => {
    const a = company("fp-a", "EE100000001");
    const unknown = company("fp-x", null, null);
    await failEdit(a.tool);
    await unknown.tool("get_sale_invoice").handler({ id: 7 });
    expect((await confirmCategory(a.tool)).category).toBe("sale_invoice_edit_not_applied");
  });

  it("F2: a second API key of the same ledger is held too, and its fresh read releases the hold", async () => {
    const a = company("fp-a", "EE100000001");
    const a2 = company("fp-a2", "EE100000001");
    await failEdit(a.tool);
    expect((await confirmCategory(a2.tool)).category).toBe("sale_invoice_edit_not_applied");
    expect(a2.api.saleInvoices.confirm).not.toHaveBeenCalled();
    await a2.tool("get_sale_invoice").handler({ id: 7 });
    expect(await confirmCategory(a.tool)).toMatchObject({ ok: true, action: "confirmed" });
  });

  it("F3: a confirm requested during a hold is refused at once, even if a later read releases the hold while it would have waited", async () => {
    const { api, tool } = harness([draft()]);
    await failEdit(tool);
    let finishInvalidate!: (value: unknown) => void;
    api.saleInvoices.invalidate.mockImplementationOnce(() => new Promise(resolve => { finishInvalidate = resolve; }));
    const invalidating = tool("invalidate_sale_invoice").handler({ id: 7 });
    const confirming = tool("confirm_sale_invoice").handler({ id: 7 });
    await tool("get_sale_invoice").handler({ id: 7 });
    finishInvalidate({ code: 200, messages: [] });
    await invalidating;
    expect(parseToolPayload<ErrorPayload>((await confirming).content[0]!.text).category).toBe("sale_invoice_edit_not_applied");
    expect(api.saleInvoices.confirm).not.toHaveBeenCalled();
  });

  it("F3: a second key not yet identified is refused at admission (fail closed) until its own fresh read", async () => {
    const a = company("fp-a", "EE100000001");
    const a2 = company("fp-a2", "EE100000001");
    await failEdit(a.tool);
    let finishInvalidate!: (value: unknown) => void;
    a.api.saleInvoices.invalidate.mockImplementationOnce(() => new Promise(resolve => { finishInvalidate = resolve; }));
    const invalidating = a.tool("invalidate_sale_invoice").handler({ id: 7 });
    const confirming = a2.tool("confirm_sale_invoice").handler({ id: 7 });
    await a2.tool("get_sale_invoice").handler({ id: 7 });
    finishInvalidate({ code: 200, messages: [] });
    await invalidating;
    expect(parseToolPayload<ErrorPayload>((await confirming).content[0]!.text).category).toBe("sale_invoice_edit_not_applied");
    expect(a2.api.saleInvoices.confirm).not.toHaveBeenCalled();
    expect(await confirmCategory(a2.tool)).toMatchObject({ ok: true, action: "confirmed" });
  });

  it.each([
    ["another invoice's id", { ...draft(), id: 8 }],
    ["no id", (({ id: _id, ...rest }) => rest)(draft())],
    ["a confirmed invoice", draft({ status: "CONFIRMED" })],
  ])("F4: a read answering with %s does not release the hold", async (_label, answer) => {
    const { api, tool } = harness([draft()]);
    await failEdit(tool);
    api.saleInvoices.get.mockResolvedValueOnce(answer as SaleInvoice);
    await tool("get_sale_invoice").handler({ id: 7 });
    expect((await confirmCategory(tool)).category).toBe("sale_invoice_edit_not_applied");
    expect(api.saleInvoices.confirm).not.toHaveBeenCalled();
  });

  it("confirm first: an update requested while the confirm is still running refuses the confirm before registration", async () => {
    const { api, tool } = harness([draft()]);
    let finishRead!: (value: SaleInvoice) => void;
    api.saleInvoices.get.mockImplementationOnce(() => new Promise(resolve => { finishRead = resolve; }));
    const confirming = tool("confirm_sale_invoice").handler({ id: 7 });
    await vi.waitFor(() => expect(api.saleInvoices.get).toHaveBeenCalled());
    const updating = tool("update_sale_invoice").handler({ id: 7, data: { notes: "x" } });
    finishRead(draft());
    expect(parseToolPayload<ErrorPayload>((await confirming).content[0]!.text).category).toBe("sale_invoice_edit_pending");
    expect(api.saleInvoices.confirm).not.toHaveBeenCalled();
    expect((await updating).isError).toBeUndefined();
  });
});
