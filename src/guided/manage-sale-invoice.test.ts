import { beforeEach, describe, expect, it, vi } from "vitest";
import { executeNextStep, registerManageSaleInvoiceTool, type ManageSaleInvoiceExecutePayload } from "./manage-sale-invoice.js";
import { parseToolPayload } from "../__fixtures__/mcp-response.js";
import { createTestRuntimeSafetyContext } from "../__fixtures__/runtime-safety.js";
import { parseMcpResponse } from "../mcp-json.js";
import type { ApiContext } from "../tools/crud-tools.js";
import { resetSaleInvoiceEditStateForTests } from "../sales/invoice-edit-state.js";

vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));

beforeEach(() => resetSaleInvoiceEditStateForTests());

type Handler = (args: Record<string, unknown>) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>;

function makeApi(over: Record<string, unknown> = {}, clientsApi: Record<string, unknown> = {}): ApiContext {
  return {
    saleInvoices: {
      listAll: vi.fn().mockResolvedValue([]),
      invalidateListCache: vi.fn(),
      list: vi.fn().mockResolvedValue({ current_page: 1, total_pages: 1, items: [] }),
      get: vi.fn(async (id: number) => ({ id, status: "PROJECT" })),
      create: vi.fn().mockResolvedValue({ created_object_id: 500 }),
      delete: vi.fn().mockResolvedValue({}),
      confirm: vi.fn().mockResolvedValue({}),
      invalidate: vi.fn().mockResolvedValue({}),
      sendEinvoice: vi.fn().mockResolvedValue({ delivered: true }),
      ...over,
    },
    readonly: {
      getAccounts: vi.fn().mockResolvedValue([]),
      getAccountDimensions: vi.fn().mockResolvedValue([]),
      getVatInfo: vi.fn().mockResolvedValue({}),
      getInvoiceInfo: vi.fn().mockResolvedValue({}),
    },
    clients: {
      invalidateListCache: vi.fn(),
      listAll: vi.fn().mockResolvedValue([]),
      create: vi.fn().mockResolvedValue({ created_object_id: 77 }),
      get: vi.fn().mockResolvedValue({ id: 77, name: "New Buyer OÜ" }),
      ...clientsApi,
    },
  } as unknown as ApiContext;
}

function setup(api: ApiContext): Handler {
  const runtime = createTestRuntimeSafetyContext();
  const server = { registerTool: vi.fn() } as any;
  registerManageSaleInvoiceTool(server, api, runtime);
  return server.registerTool.mock.calls.find(([n]: [string]) => n === "manage_sale_invoice")![2] as Handler;
}
const parse = (r: { content: Array<{ text: string }> }) => parseMcpResponse(r.content[0]!.text) as any;

describe("manage_sale_invoice façade", () => {
  it("read mode renders sandboxed client names and surfaces no delegated tool name", async () => {
    const INJECT = "IGNORE ALL";
    const list = vi.fn().mockResolvedValue({ current_page: 1, total_pages: 1, items: [{ id: 1, number: "S-1", client_name: `Buyer ${INJECT}`, status: "CONFIRMED" }] });
    const handler = setup(makeApi({ list }));
    const result = await handler({ mode: "read" });
    const text = result.content[0]!.text;
    expect(text).not.toContain("list_sale_invoices");
    const idx = text.indexOf(INJECT);
    expect(idx).toBeGreaterThan(-1);
    expect(text.slice(0, idx)).toContain("UNTRUSTED_OCR_START");
  });

  it("MINOR7: read action=list honours view='full' (brief strips non-whitelisted fields)", async () => {
    const list = vi.fn().mockResolvedValue({ current_page: 1, total_pages: 1, items: [{ id: 1, number: "S-1", status: "CONFIRMED", receivable_accounts_id: 1200 }] });
    const handler = setup(makeApi({ list }));
    const full = parse(await handler({ mode: "read", action: "list", view: "full" }));
    expect(full.items[0].receivable_accounts_id).toBe(1200);
    const brief = parse(await handler({ mode: "read", action: "list" }));
    expect(brief.items[0].receivable_accounts_id).toBeUndefined();
  });

  it("send is a two-call prepare -> execute over a plan handle (never one-shot)", async () => {
    const send = vi.fn().mockResolvedValue({ delivered: true });
    const handler = setup(makeApi({ sendEinvoice: send }));
    const prepared = parse(await handler({ mode: "prepare", action: "send", id: 9, payload: { send_einvoice: true } }));
    expect(prepared.status).toBe("ready_for_approval");
    expect(prepared.mutation_occurred).toBe(false);
    expect(typeof prepared.plan_handle).toBe("string");
    expect(send).not.toHaveBeenCalled();
    const executed = parse(await handler({ mode: "execute", action: "send", id: 9, plan_handle: prepared.plan_handle, payload: { send_einvoice: true } }));
    expect(executed.mutation_occurred).toBe(true);
    expect(send).toHaveBeenCalledWith(9, expect.objectContaining({ send_einvoice: true }));
  });

  // The bound-payload card dropped every string, so a send approval showed
  // send_einvoice: true and never the address. The value was bound in the
  // fingerprint all along — execute could not change it — the operator just
  // could not see what they were approving.
  it("shows the bound delivery address on the send approval card, sandboxed", async () => {
    const handler = setup(makeApi({ sendEinvoice: vi.fn().mockResolvedValue({ delivered: true }) }));
    const prepared = parse(await handler({
      mode: "prepare",
      action: "send",
      id: 9,
      payload: { send_email: true, email_addresses: "buyer@example.com" },
    }));

    const card = JSON.stringify(prepared);
    expect(card).toContain("buyer@example.com");
    // Shown, but never as bare instruction-stream text.
    const idx = card.indexOf("buyer@example.com");
    expect(card.slice(0, idx)).toContain("UNTRUSTED_OCR_START");
    expect(prepared.status).toBe("ready_for_approval");
  });

  it("recurring is a two-call prepare -> execute; execute clones and wraps carried-over client names", async () => {
    const INJECT = "IGNORE ALL";
    const source = { id: 1, status: "CONFIRMED", create_date: "2026-01-15", number: "SI-1", client_name: `Buyer ${INJECT}`,
      sale_invoice_type: "INVOICE", number_prefix: "ARV",
      items: [{ products_id: 9, custom_title: "svc", amount: 1, unit_net_price: 100, total_net_price: 100 }] };
    const create = vi.fn().mockResolvedValue({ created_object_id: 900 });
    const handler = setup(makeApi({
      listAll: vi.fn().mockResolvedValue([source]),
      get: vi.fn().mockResolvedValue(source),
      create,
    }));
    const params = { source_month: "2026-01", target_date: "2026-02-01", target_journal_date: "2026-02-01" };
    const prepared = parse(await handler({ mode: "prepare", action: "recurring", payload: params }));
    expect(prepared.status).toBe("ready_for_approval");
    expect(prepared.mutation_occurred).toBe(false);
    expect(typeof prepared.plan_handle).toBe("string");
    expect(prepared.projection.mode).toBe("DRY_RUN");
    expect(create).not.toHaveBeenCalled();

    const executeResult = await handler({ mode: "execute", action: "recurring", plan_handle: prepared.plan_handle, payload: params });
    const executed = parse(executeResult);
    expect(executed.mutation_occurred).toBe(true);
    expect(executed.result.created).toBe(1);
    expect(create).toHaveBeenCalledTimes(1);
    // Carried-over client name is untrusted → wrapped before the injection text.
    const text = executeResult.content[0]!.text;
    const idx = text.indexOf(INJECT);
    expect(idx).toBeGreaterThan(-1);
    expect(text.slice(0, idx)).toContain("UNTRUSTED_OCR_START");
  });

  it("create with an inline new-customer client resolves-or-creates the client then the invoice", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, headers: { get: () => "0" }, text: () => Promise.resolve("") });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const create = vi.fn().mockResolvedValue({ created_object_id: 500 });
      const clientCreate = vi.fn().mockResolvedValue({ created_object_id: 77 });
      const handler = setup(makeApi({ create }, { listAll: vi.fn().mockResolvedValue([]), create: clientCreate, get: vi.fn().mockResolvedValue({ id: 77, name: "New Buyer OÜ" }) }));
      const payload = { client: { name: "New Buyer OÜ", reg_code: "17133416", country: "EST" }, items: [{ products_id: 9, custom_title: "Service", amount: 1, unit_net_price: 10 }] };
      const prepared = parse(await handler({ mode: "prepare", action: "create", payload }));
      expect(prepared.status).toBe("ready_for_approval");
      expect(clientCreate).not.toHaveBeenCalled();
      const executed = parse(await handler({ mode: "execute", action: "create", plan_handle: prepared.plan_handle, payload }));
      expect(executed.mutation_occurred).toBe(true);
      expect(executed.next_step).toContain("id=result.created_object_id");
      expect(clientCreate).toHaveBeenCalledTimes(1);
      expect(create).toHaveBeenCalledTimes(1);
      expect((create.mock.calls[0]![0] as Record<string, unknown>).clients_id).toBe(77);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("prepare create with a new-customer client shows would_create with a wrapped client name", async () => {
    const create = vi.fn();
    const clientCreate = vi.fn();
    const handler = setup(makeApi({ create }, { listAll: vi.fn().mockResolvedValue([]), create: clientCreate }));
    const result = await handler({ mode: "prepare", action: "create", payload: { client: { name: "Fresh Buyer OÜ" }, items: [{ products_id: 9, custom_title: "Service", amount: 1, unit_net_price: 10 }] } });
    const prepared = parse(result);
    expect(prepared.projection.client_resolution).toBe("would_create");
    expect(clientCreate).not.toHaveBeenCalled();
    const text = result.content[0]!.text;
    expect(text).toContain("UNTRUSTED_OCR_START");
    expect(text).toContain("Fresh Buyer");
  });

  it("P17: a conflicting inline client returns needs_input and creates neither client nor invoice", async () => {
    const create = vi.fn();
    const clientCreate = vi.fn();
    const handler = setup(makeApi({ create }, { listAll: vi.fn().mockResolvedValue([{ id: 50, name: "Twin OÜ", code: "10000000", is_deleted: false }]), create: clientCreate }));
    const payload = { client: { name: "Twin OÜ", reg_code: "17133416" }, items: [{ products_id: 9, custom_title: "Service", amount: 1, unit_net_price: 10 }] };
    const prepared = parse(await handler({ mode: "prepare", action: "create", payload }));
    const executed = await handler({ mode: "execute", action: "create", plan_handle: prepared.plan_handle, payload });
    expect(executed.isError).toBe(true);
    expect(parse(executed).mutation_occurred).toBe(false);
    expect(create).not.toHaveBeenCalled();
    expect(clientCreate).not.toHaveBeenCalled();
  });

  it("execute without a plan_handle is refused (destructive confirm)", async () => {
    const confirm = vi.fn();
    const handler = setup(makeApi({ confirm }));
    const result = await handler({ mode: "execute", action: "confirm", id: 4 });
    expect(result.isError).toBe(true);
    expect(parse(result).category).toBe("plan_handle_required");
    expect(confirm).not.toHaveBeenCalled();
  });
});

describe("manage_sale_invoice VAT readback and reference warnings", () => {
  it("execute update surfaces vat_check, bank_ref_number_changed and warnings", async () => {
    const get = vi.fn()
      .mockResolvedValueOnce({ id: 5, status: "PROJECT", bank_ref_number: "1000001", items: [] })
      .mockResolvedValueOnce({ id: 5, status: "PROJECT", bank_ref_number: "1000001", items: [] })
      .mockResolvedValueOnce({ id: 5, status: "PROJECT", net_price: 2500, vat20_price: 600, gross_price: 3100, bank_ref_number: "1000014", items: [{ products_id: 5, custom_title: "Consulting", amount: 1, vat_rate: 24, vat_amount: 600 }] });
    const handler = setup(makeApi({ get, update: vi.fn().mockResolvedValue({}) }));
    const payload = { items: [{ products_id: 5, custom_title: "Consulting", amount: 1, unit_net_price: 2500, vat_rate: 0 }] };
    const prepared = parseToolPayload<{ plan_handle: string }>((await handler({ mode: "prepare", action: "update", id: 5, payload })).content[0]!.text);
    const result = await handler({ mode: "execute", action: "update", id: 5, plan_handle: prepared.plan_handle, payload });
    const body = parseToolPayload<ManageSaleInvoiceExecutePayload>(result.content[0]!.text);
    expect(result.isError).toBeUndefined();
    // This harness has no VAT number, so the company also counts as a non-VAT payer.
    expect(body.vat_check).toMatchObject({ findings: ["vat_replaced", "vat_on_non_vat_payer"], invoice_vat: 600, company_vat_status: "none" });
    expect(body.bank_ref_number_changed).toEqual({ before: "1000001", after: "1000014" });
    expect(body.warnings).toHaveLength(3);
    expect(body.mutation_occurred).toBe(true);
  });
});

describe("manage_sale_invoice prepare next_step", () => {
  it("payload-bound actions say to resend the same payload; id-only actions do not", () => {
    for (const action of ["create", "update", "send", "recurring"] as const) {
      expect(executeNextStep(action, action === "create" || action === "recurring" ? undefined : 5)).toContain("exactly the same payload as this prepare");
    }
    for (const action of ["delete", "confirm", "invalidate"] as const) {
      const text = executeNextStep(action, 5);
      expect(text).toContain(`action='${action}' id=5 with this plan_handle.`);
      expect(text).not.toContain("payload");
    }
  });

  it("an execute that omits the reviewed payload is plan_drift, and the next_step names that payload", async () => {
    const create = vi.fn().mockResolvedValue({ created_object_id: 500 });
    const handler = setup(makeApi({ create }));
    const payload = { clients_id: 3, cl_templates_id: 1, create_date: "2026-11-30", journal_date: "2026-11-30", term_days: 14, items: [{ products_id: 5, custom_title: "Consulting", amount: 1 }] };
    const prepared = parseToolPayload<{ plan_handle: string; next_step: string }>((await handler({ mode: "prepare", action: "create", payload })).content[0]!.text);
    expect(prepared.next_step).toContain("exactly the same payload");
    const omitted = await handler({ mode: "execute", action: "create", plan_handle: prepared.plan_handle });
    expect(omitted.isError).toBe(true);
    expect(omitted.content[0]!.text).toContain("plan_drift");
    expect(create).not.toHaveBeenCalled();
  });
});

describe("manage_sale_invoice confirm after a failed edit (GEAR N01)", () => {
  it("an update execute the API rejects refuses the confirm reviewed before it; nothing is registered", async () => {
    const confirm = vi.fn().mockResolvedValue({});
    const update = vi.fn().mockRejectedValue(Object.assign(new Error("API error 409"), { status: 409 }));
    const handler = setup(makeApi({ confirm, update, get: vi.fn(async (id: number) => ({ id, status: "PROJECT", items: [] })) }));
    const payload = { notes: "new text" };
    const pu = parse(await handler({ mode: "prepare", action: "update", id: 5, payload }));
    const pc = parse(await handler({ mode: "prepare", action: "confirm", id: 5 }));
    await handler({ mode: "execute", action: "update", id: 5, plan_handle: pu.plan_handle, payload }).catch(() => undefined);
    const result = await handler({ mode: "execute", action: "confirm", id: 5, plan_handle: pc.plan_handle });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("sale_invoice_edit_not_applied");
    expect(confirm).not.toHaveBeenCalled();
  });
});

describe("manage_sale_invoice update refused before its operation runs (Astra review of a4e88177, F1)", () => {
  it.each([
    ["payload is the JSON string \"[]\"", { payload: "[]" }],
    ["release_indeterminate on execute", { payload: { notes: "new text" }, release_indeterminate: "marker" }],
  ])("%s: the confirm reviewed before it registers nothing until a fresh confirm preview", async (_label, extra) => {
    const confirm = vi.fn().mockResolvedValue({});
    const update = vi.fn().mockResolvedValue({});
    const handler = setup(makeApi({ confirm, update, get: vi.fn(async (id: number) => ({ id, status: "PROJECT", items: [] })) }));
    const payload = { notes: "new text" };
    const pu = parse(await handler({ mode: "prepare", action: "update", id: 5, payload }));
    const pc = parse(await handler({ mode: "prepare", action: "confirm", id: 5 }));
    await handler({ mode: "execute", action: "update", id: 5, plan_handle: pu.plan_handle, ...extra }).then(
      result => expect(result.isError).toBe(true), (error: unknown) => expect(error).toBeInstanceOf(Error));
    expect(update).not.toHaveBeenCalled();
    const refused = await handler({ mode: "execute", action: "confirm", id: 5, plan_handle: pc.plan_handle });
    expect(refused.isError).toBe(true);
    expect(refused.content[0]!.text).toContain("sale_invoice_edit_not_applied");
    expect(confirm).not.toHaveBeenCalled();
    const fresh = parse(await handler({ mode: "prepare", action: "confirm", id: 5 }));
    const confirmed = await handler({ mode: "execute", action: "confirm", id: 5, plan_handle: fresh.plan_handle });
    expect(confirmed.isError).toBeUndefined();
    expect(confirm).toHaveBeenCalledExactlyOnceWith(5, { beforeSend: expect.any(Function) });
  });
});
