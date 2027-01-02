import { describe, expect, it, vi } from "vitest";
import { invoiceSeries } from "../__fixtures__/invoice-series.js";
import { createSaleInvoiceOperations } from "./invoice-operations.js";
import { createTestRuntimeSafetyContext } from "../__fixtures__/runtime-safety.js";
import type { ApiContext } from "../tools/crud/shared.js";
import { HttpError } from "../http-client.js";

vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));
/** The dates and term e-arveldaja requires on a sale-invoice create. */
const DATES = { create_date: "2026-11-30", journal_date: "2026-11-30", term_days: 14 };

function makeApi(
  saleInvoices: Record<string, unknown> = {},
  readonlyApi: Record<string, unknown> = {},
  clientsApi: Record<string, unknown> = {},
): ApiContext {
  return {
    saleInvoices: {
      listAll: vi.fn().mockResolvedValue([]),
      invalidateListCache: vi.fn(),
      list: vi.fn().mockResolvedValue({ current_page: 1, total_pages: 1, items: [] }),
      get: vi.fn(async (id: number) => ({ id, status: "PROJECT", items: [{ products_id: 1, amount: 1, custom_title: "Service" }] })),
      create: vi.fn().mockResolvedValue({ created_object_id: 500 }),
      update: vi.fn().mockResolvedValue({}),
      delete: vi.fn().mockResolvedValue({}),
      confirm: vi.fn().mockResolvedValue({}),
      invalidate: vi.fn().mockResolvedValue({}),
      sendEinvoice: vi.fn().mockResolvedValue({ delivered: true }),
      getSystemPdf: vi.fn().mockResolvedValue({ name: "inv.pdf", contents: "AAA" }),
      getSystemXml: vi.fn().mockResolvedValue({ name: "inv.xml", contents: "BBB" }),
      getDeliveryOptions: vi.fn().mockResolvedValue({ options: ["einvoice"] }),
      ...saleInvoices,
    },
    readonly: {
      getAccounts: vi.fn().mockResolvedValue([]),
      getAccountDimensions: vi.fn().mockResolvedValue([]),
      getVatInfo: vi.fn().mockResolvedValue({}),
      getInvoiceInfo: vi.fn().mockResolvedValue({}),
      getTemplates: vi.fn().mockResolvedValue([{ id: 1, name: "Default", is_default: true }]),
      getInvoiceSeries: vi.fn().mockResolvedValue([invoiceSeries()]),
      ...readonlyApi,
    },
    clients: {
      invalidateListCache: vi.fn(),
      listAll: vi.fn().mockResolvedValue([]),
      create: vi.fn().mockResolvedValue({ created_object_id: 42 }),
      get: vi.fn().mockResolvedValue({ id: 42, name: "New Buyer OÜ" }),
      ...clientsApi,
    },
  } as unknown as ApiContext;
}

describe("SaleInvoiceOperations read mode", () => {
  it("lists when no id, gets when id present", async () => {
    const api = makeApi();
    const ops = createSaleInvoiceOperations(api, createTestRuntimeSafetyContext());
    const listed = await ops.run({ mode: "read" });
    expect(listed.ok && listed.value.action).toBe("list");
    const got = await ops.run({ mode: "read", id: 7 });
    expect(got.ok && got.value.action).toBe("get");
    expect(api.saleInvoices.get).toHaveBeenCalledWith(7);
  });
});

describe("SaleInvoiceOperations plan-handle two-call gate", () => {
  it("binds the reviewed draft before changing the header", async () => {
    const row = reviewedInvoice();
    const api = makeApi({ get: async () => row });
    const ops = createSaleInvoiceOperations(api, createTestRuntimeSafetyContext());
    const args = { action: "update" as const, id: 5, payload: { term_days: 30 } };
    const p = await ops.run({ ...args, mode: "prepare" });
    if (!p.ok || p.value.mode !== "prepare") throw Error("missing plan");
    row.clients_id++;
    expect(await ops.run({ ...args, mode: "execute", planHandle: p.value.planHandle })).toMatchObject({ ok: false, error: { code: "plan_drift" } });
    expect(api.saleInvoices.update).not.toHaveBeenCalled();
  });

  it("requires complete lines and previews the net after discounts", async () => {
    const ops = createSaleInvoiceOperations(makeApi(), createTestRuntimeSafetyContext());
    const prepare = (items: unknown) => ops.run({ mode: "prepare", action: "create", payload: { ...DATES, clients_id: 42, items } });
    for (const invalid of [undefined, [], [{ amount: 1, custom_title: "Missing product" }]]) {
      expect(await prepare(invalid)).toMatchObject({ ok: false, error: { code: "invalid_sale_invoice_items" } });
    }
    const items = [{ products_id: 9, amount: 2, unit_net_price: 12, custom_title: "Monthly", discount_amount: 1 }];
    expect(await prepare(items)).toMatchObject({ value: { projection: { proposed: { net_price: 23, items: [{ amount: 2, unit_net_price: 12 }] } } } });
  });

  it.each(["send", "confirm", "delete", "invalidate"] as const)("classifies lost %s responses", async action => {
    const ops = createSaleInvoiceOperations(makeApi({ [action === "send" ? "sendEinvoice" : action]: vi.fn().mockRejectedValue(new HttpError("lost", "network", "POST", "/confirm")) }), createTestRuntimeSafetyContext());
    const payload = action === "send" ? { payload: { send_einvoice: true } } : {};
    const p = await ops.run({ mode: "prepare", action, id: 5, ...payload });
    if (!p.ok || p.value.mode !== "prepare") throw Error("missing plan");
    expect(await ops.run({ mode: "execute", action, id: 5, planHandle: p.value.planHandle, ...payload })).toMatchObject({ ok: false, error: { retry: "never", mutationMayHaveOccurred: true } });
  });

  const reviewedInvoice = () => ({
    id: 5, status: "PROJECT", number: "ARV-5", clients_id: 42, client_name: "Buyer OÜ",
    create_date: "2026-11-01", journal_date: "2026-11-01", cl_currencies_id: "EUR",
    net_price: 100, gross_price: 124,
    items: [{ products_id: 9, custom_title: "Service", amount: 1, unit_net_price: 100, total_net_price: 100, vat_rate: 24 }],
  });

  const largeReviewedInvoice = () => ({
    ...reviewedInvoice(), net_price: 25_000, gross_price: 31_000,
    items: Array.from({ length: 250 }, (_, index) => ({
      id: index + 1, products_id: 9, cl_sale_articles_id: 1, sale_accounts_id: 3000,
      amount: 1, unit: "tk", unit_net_price: 100, total_net_price: 100,
      base_total_net_price: 100, vat_accounts_id: 2210, vat_rate: 24,
      discount_percent: 0, custom_title: `Product ${index + 1}`, vat_amount: 24,
    })),
  });

  it("R1: a 250-line confirmation returns the full review and executes unchanged", async () => {
    const invoice = largeReviewedInvoice();
    const get = vi.fn().mockResolvedValue(invoice);
    const invalidateListCache = vi.fn();
    const confirm = vi.fn().mockResolvedValue({});
    const ops = createSaleInvoiceOperations(makeApi({ get, invalidateListCache, confirm }), createTestRuntimeSafetyContext());

    const prepared = await ops.run({ mode: "prepare", action: "confirm", id: 5 });
    if (!prepared.ok || prepared.value.mode !== "prepare") throw new Error("prepare failed");
    const reviewed = prepared.value.projection.invoice;
    expect(reviewed?.items).toHaveLength(250);
    expect(reviewed?.items?.[249]).toMatchObject({ id: 250, total_net_price: 100, vat_amount: 24 });
    expect(reviewed?.items?.[249]?.custom_title).toContain("Product 250");
    expect(reviewed?.items?.[249]?.custom_title).toContain("UNTRUSTED_OCR_START");
    expect(confirm).not.toHaveBeenCalled();

    const outcome = await ops.run({ mode: "execute", action: "confirm", id: 5, planHandle: prepared.value.planHandle });

    expect(outcome.ok).toBe(true);
    expect(confirm).toHaveBeenCalledExactlyOnceWith(5, { beforeSend: expect.any(Function) });
    // prepare snapshot, execute snapshot, then the post-confirm reference reread.
    expect(get).toHaveBeenCalledTimes(3);
    expect(invalidateListCache).toHaveBeenCalledTimes(3);
    expect(invalidateListCache.mock.invocationCallOrder[1]!).toBeLessThan(get.mock.invocationCallOrder[1]!);
    expect(get.mock.invocationCallOrder[1]!).toBeLessThan(confirm.mock.invocationCallOrder[0]!);
    expect(get.mock.invocationCallOrder[2]!).toBeGreaterThan(confirm.mock.invocationCallOrder[0]!);
  });

  it("R1: changing the last line of a 250-line reviewed invoice refuses confirmation", async () => {
    const invoice = largeReviewedInvoice();
    const changed = { ...invoice, items: invoice.items.map((item, index) =>
      index === 249 ? { ...item, custom_title: "Changed product" } : item) };
    const get = vi.fn().mockResolvedValueOnce(invoice).mockResolvedValueOnce(changed);
    const confirm = vi.fn().mockResolvedValue({});
    const ops = createSaleInvoiceOperations(makeApi({ get, confirm }), createTestRuntimeSafetyContext());

    const prepared = await ops.run({ mode: "prepare", action: "confirm", id: 5 });
    if (!prepared.ok || prepared.value.mode !== "prepare") throw new Error("prepare failed");
    const outcome = await ops.run({ mode: "execute", action: "confirm", id: 5, planHandle: prepared.value.planHandle });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) throw new Error("changed invoice was registered");
    expect(outcome.error.code).toBe("plan_drift");
    expect(outcome.error.message).toContain("Nothing was written.");
    expect(confirm).not.toHaveBeenCalled();
    expect(get).toHaveBeenCalledTimes(2);
  });

  it("F1: confirmation preparation displays a fresh invoice snapshot with the reviewed amount and lines", async () => {
    const invoice = reviewedInvoice();
    const get = vi.fn().mockResolvedValue(invoice);
    const invalidateListCache = vi.fn();
    const confirm = vi.fn();
    const ops = createSaleInvoiceOperations(makeApi({ get, invalidateListCache, confirm }), createTestRuntimeSafetyContext());

    const prepared = await ops.run({ mode: "prepare", action: "confirm", id: 5 });

    if (!prepared.ok || prepared.value.mode !== "prepare") throw new Error("prepare failed");
    expect(prepared.value.projection.invoice).toMatchObject({
      id: 5, clients_id: 42, net_price: 100, gross_price: 124,
      items: [{ products_id: 9, amount: 1, unit_net_price: 100, total_net_price: 100, vat_rate: 24 }],
    });
    expect(JSON.stringify(prepared.value.projection.invoice)).toContain("UNTRUSTED_OCR_START");
    expect(invalidateListCache).toHaveBeenCalledBefore(get);
    expect(get).toHaveBeenCalledWith(5);
    expect(confirm).not.toHaveBeenCalled();
  });

  it.each([
    ["gross amount", { gross_price: 1240, net_price: 1000 }],
    ["customer", { clients_id: 77 }],
    ["journal date", { journal_date: "2026-11-02" }],
    ["line account", { items: [{ ...reviewedInvoice().items[0]!, sale_accounts_id: 3200 }] }],
  ])("F1: confirmation refuses a changed %s with plan_drift before registration", async (_label, changed) => {
    const invoice = reviewedInvoice();
    const get = vi.fn().mockResolvedValueOnce(invoice).mockResolvedValueOnce({ ...invoice, ...changed });
    const confirm = vi.fn().mockResolvedValue({});
    const ops = createSaleInvoiceOperations(makeApi({ get, confirm }), createTestRuntimeSafetyContext());
    const prepared = await ops.run({ mode: "prepare", action: "confirm", id: 5 });
    if (!prepared.ok || prepared.value.mode !== "prepare") throw new Error("prepare failed");

    const outcome = await ops.run({ mode: "execute", action: "confirm", id: 5, planHandle: prepared.value.planHandle });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) throw new Error("changed invoice was registered");
    expect(outcome.error.code).toBe("plan_drift");
    expect(outcome.error.message).toContain("Nothing was written.");
    expect(confirm).not.toHaveBeenCalled();
    expect(get).toHaveBeenCalledTimes(2);
  });

  it("F1: an unchanged confirmation snapshot is reread uncached and registered only once", async () => {
    const get = vi.fn().mockResolvedValue(reviewedInvoice());
    const invalidateListCache = vi.fn();
    const confirm = vi.fn().mockResolvedValue({});
    const ops = createSaleInvoiceOperations(makeApi({ get, invalidateListCache, confirm }), createTestRuntimeSafetyContext());
    const prepared = await ops.run({ mode: "prepare", action: "confirm", id: 5 });
    if (!prepared.ok || prepared.value.mode !== "prepare") throw new Error("prepare failed");

    const executed = await ops.run({ mode: "execute", action: "confirm", id: 5, planHandle: prepared.value.planHandle });
    const replayed = await ops.run({ mode: "execute", action: "confirm", id: 5, planHandle: prepared.value.planHandle });

    expect(executed.ok).toBe(true);
    expect(replayed.ok).toBe(false);
    expect(confirm).toHaveBeenCalledExactlyOnceWith(5, { beforeSend: expect.any(Function) });
    // prepare + execute snapshots and the post-confirm reference reread; the replay reads nothing.
    expect(get).toHaveBeenCalledTimes(3);
    expect(invalidateListCache).toHaveBeenCalledTimes(3);
    expect(invalidateListCache.mock.invocationCallOrder[0]!).toBeLessThan(get.mock.invocationCallOrder[0]!);
    expect(invalidateListCache.mock.invocationCallOrder[1]!).toBeLessThan(get.mock.invocationCallOrder[1]!);
    expect(get).toHaveBeenCalledBefore(confirm);
  });

  it("F1: an unavailable execute-time invoice snapshot refuses confirmation without a write", async () => {
    const get = vi.fn().mockResolvedValueOnce(reviewedInvoice()).mockRejectedValueOnce(new Error("temporary read failure"));
    const confirm = vi.fn().mockResolvedValue({});
    const ops = createSaleInvoiceOperations(makeApi({ get, confirm }), createTestRuntimeSafetyContext());
    const prepared = await ops.run({ mode: "prepare", action: "confirm", id: 5 });
    if (!prepared.ok || prepared.value.mode !== "prepare") throw new Error("prepare failed");

    const outcome = await ops.run({ mode: "execute", action: "confirm", id: 5, planHandle: prepared.value.planHandle });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) throw new Error("unread invoice was registered");
    expect(outcome.error.code).toBe("plan_drift");
    expect(outcome.error.message).toContain("Nothing was written.");
    expect(confirm).not.toHaveBeenCalled();
  });

  it("execute without a plan_handle is refused before any API call (send)", async () => {
    const send = vi.fn();
    const api = makeApi({ sendEinvoice: send });
    const ops = createSaleInvoiceOperations(api, createTestRuntimeSafetyContext());
    const outcome = await ops.run({ mode: "execute", action: "send", id: 9, planHandle: undefined });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.code).toBe("plan_handle_required");
    expect(send).not.toHaveBeenCalled();
  });

  it("send runs only through prepare -> execute (real e-invoice never one-shot)", async () => {
    const send = vi.fn().mockResolvedValue({ delivered: true });
    const api = makeApi({ sendEinvoice: send });
    const runtime = createTestRuntimeSafetyContext();
    const ops = createSaleInvoiceOperations(api, runtime);
    const prepared = await ops.run({ mode: "prepare", action: "send", id: 9, payload: { send_einvoice: true } });
    expect(prepared.ok).toBe(true);
    if (!prepared.ok || prepared.value.mode !== "prepare") return;
    expect(prepared.value.projection.destructive).toBe(true);
    const executed = await ops.run({ mode: "execute", action: "send", id: 9, planHandle: prepared.value.planHandle, payload: { send_einvoice: true } });
    expect(executed.ok).toBe(true);
    expect(send).toHaveBeenCalledWith(9, expect.objectContaining({ send_einvoice: true }));
  });

  it("send fills the unselected channel with false and refuses a delivery with no channel (SaleInvoicesDeliveryRequest requires both)", async () => {
    const send = vi.fn().mockResolvedValue({ delivered: true });
    const ops = createSaleInvoiceOperations(makeApi({ sendEinvoice: send }), createTestRuntimeSafetyContext());
    const prepared = await ops.run({ mode: "prepare", action: "send", id: 9, payload: { send_email: true, email_addresses: "a@b.ee" } });
    if (!prepared.ok || prepared.value.mode !== "prepare") throw new Error("prepare failed");
    await ops.run({ mode: "execute", action: "send", id: 9, planHandle: prepared.value.planHandle, payload: { send_email: true, email_addresses: "a@b.ee" } });
    expect(send).toHaveBeenCalledWith(9, { send_einvoice: false, send_email: true, email_addresses: "a@b.ee" });

    for (const payload of [undefined, {}, { send_einvoice: false, send_email: false }]) {
      const refused = await ops.run({ mode: "prepare", action: "send", id: 9, ...(payload ? { payload } : {}) });
      expect(refused).toMatchObject({ ok: false, error: { code: "delivery_channel_required" } });
    }
    const stringFlag = await ops.run({ mode: "prepare", action: "send", id: 9, payload: { send_email: "true" } as never });
    expect(stringFlag).toMatchObject({ ok: false, error: { code: "delivery_channel_required", message: expect.stringContaining('send_email is "true", not true or false.') } });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("a plan_handle is consume-once — replaying it fails the second execute", async () => {
    const del = vi.fn().mockResolvedValue({});
    const api = makeApi({ delete: del });
    const runtime = createTestRuntimeSafetyContext();
    const ops = createSaleInvoiceOperations(api, runtime);
    const prepared = await ops.run({ mode: "prepare", action: "delete", id: 3 });
    if (!prepared.ok || prepared.value.mode !== "prepare") throw new Error("prepare failed");
    const handle = prepared.value.planHandle;
    const first = await ops.run({ mode: "execute", action: "delete", id: 3, planHandle: handle });
    expect(first.ok).toBe(true);
    const second = await ops.run({ mode: "execute", action: "delete", id: 3, planHandle: handle });
    expect(second.ok).toBe(false);
    expect(del).toHaveBeenCalledTimes(1);
  });

  it("rejects execute action drift — a confirm plan cannot authorize a send (plan_drift, no send fired)", async () => {
    const send = vi.fn().mockResolvedValue({ delivered: true });
    const confirm = vi.fn().mockResolvedValue({});
    const api = makeApi({ sendEinvoice: send, confirm });
    const runtime = createTestRuntimeSafetyContext();
    const ops = createSaleInvoiceOperations(api, runtime);
    const prepared = await ops.run({ mode: "prepare", action: "confirm", id: 5 });
    if (!prepared.ok || prepared.value.mode !== "prepare") throw new Error("prepare failed");
    const outcome = await ops.run({ mode: "execute", action: "send", id: 99, planHandle: prepared.value.planHandle, payload: { send_einvoice: true } });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.code).toBe("plan_drift");
    expect(send).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
  });

  it("rejects execute id drift — a confirm id=5 plan cannot authorize delete id=7 (plan_drift, no delete fired)", async () => {
    const del = vi.fn().mockResolvedValue({});
    const confirm = vi.fn().mockResolvedValue({});
    const api = makeApi({ delete: del, confirm });
    const runtime = createTestRuntimeSafetyContext();
    const ops = createSaleInvoiceOperations(api, runtime);
    const prepared = await ops.run({ mode: "prepare", action: "confirm", id: 5 });
    if (!prepared.ok || prepared.value.mode !== "prepare") throw new Error("prepare failed");
    const outcome = await ops.run({ mode: "execute", action: "delete", id: 7, planHandle: prepared.value.planHandle });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.code).toBe("plan_drift");
    expect(del).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
  });

  it("matching prepare -> execute (confirm id=5) still succeeds", async () => {
    const confirm = vi.fn().mockResolvedValue({});
    const api = makeApi({ confirm });
    const runtime = createTestRuntimeSafetyContext();
    const ops = createSaleInvoiceOperations(api, runtime);
    const prepared = await ops.run({ mode: "prepare", action: "confirm", id: 5 });
    if (!prepared.ok || prepared.value.mode !== "prepare") throw new Error("prepare failed");
    const outcome = await ops.run({ mode: "execute", action: "confirm", id: 5, planHandle: prepared.value.planHandle });
    expect(outcome.ok).toBe(true);
    expect(confirm).toHaveBeenCalledWith(5, { beforeSend: expect.any(Function) });
  });

  it("recurring: prepare returns the dry-run preview + a plan handle without cloning", async () => {
    const source = { id: 1, status: "CONFIRMED", create_date: "2026-01-15", number: "SI-1", client_name: "Acme OU",
      sale_invoice_type: "INVOICE", cl_currencies_id: "EUR", number_prefix: "ARV", items: [{ products_id: 9, custom_title: "svc", amount: 1, unit_net_price: 100, total_net_price: 100 }] };
    const create = vi.fn().mockResolvedValue({ created_object_id: 900 });
    const listAll = vi.fn().mockResolvedValue([source]);
    const get = vi.fn().mockResolvedValue(source);
    const api = makeApi({ listAll, get, create });
    const ops = createSaleInvoiceOperations(api, createTestRuntimeSafetyContext());
    const prepared = await ops.run({ mode: "prepare", action: "recurring", payload: { source_month: "2026-01", target_date: "2026-02-01", target_journal_date: "2026-02-01" } });
    expect(prepared.ok).toBe(true);
    if (!prepared.ok || prepared.value.mode !== "prepare") throw new Error("prepare failed");
    expect(typeof prepared.value.planHandle).toBe("string");
    expect(prepared.value.projection.mode).toBe("DRY_RUN");
    expect(create).not.toHaveBeenCalled();
  });

  it("recurring: execute with the handle runs the real clone (dryRun=false), invoices created", async () => {
    const source = { id: 1, status: "CONFIRMED", create_date: "2026-01-15", number: "SI-1", client_name: "Acme OU",
      sale_invoice_type: "INVOICE", cl_currencies_id: "EUR", number_prefix: "ARV", items: [{ products_id: 9, custom_title: "svc", amount: 1, unit_net_price: 100, total_net_price: 100 }] };
    const create = vi.fn().mockResolvedValue({ created_object_id: 900 });
    const api = makeApi({ listAll: vi.fn().mockResolvedValue([source]), get: vi.fn().mockResolvedValue(source), create });
    const runtime = createTestRuntimeSafetyContext();
    const ops = createSaleInvoiceOperations(api, runtime);
    const params = { source_month: "2026-01", target_date: "2026-02-01", target_journal_date: "2026-02-01" };
    const prepared = await ops.run({ mode: "prepare", action: "recurring", payload: params });
    if (!prepared.ok || prepared.value.mode !== "prepare") throw new Error("prepare failed");
    const executed = await ops.run({ mode: "execute", action: "recurring", planHandle: prepared.value.planHandle, payload: params });
    expect(executed.ok).toBe(true);
    if (!executed.ok || executed.value.mode !== "execute") throw new Error("execute failed");
    expect((executed.value.result as Record<string, unknown>).created).toBe(1);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("recurring: execute with DIFFERENT params than reviewed → plan_drift, no clone", async () => {
    const source = { id: 1, status: "CONFIRMED", create_date: "2026-01-15", number: "SI-1", client_name: "Acme OU",
      sale_invoice_type: "INVOICE", cl_currencies_id: "EUR", number_prefix: "ARV", items: [{ products_id: 9, custom_title: "svc", amount: 1, unit_net_price: 100, total_net_price: 100 }] };
    const create = vi.fn().mockResolvedValue({ created_object_id: 900 });
    const api = makeApi({ listAll: vi.fn().mockResolvedValue([source]), get: vi.fn().mockResolvedValue(source), create });
    const runtime = createTestRuntimeSafetyContext();
    const ops = createSaleInvoiceOperations(api, runtime);
    const prepared = await ops.run({ mode: "prepare", action: "recurring", payload: { source_month: "2026-01", target_date: "2026-02-01", target_journal_date: "2026-02-01" } });
    if (!prepared.ok || prepared.value.mode !== "prepare") throw new Error("prepare failed");
    const outcome = await ops.run({ mode: "execute", action: "recurring", planHandle: prepared.value.planHandle, payload: { source_month: "2026-01", target_date: "2026-03-01", target_journal_date: "2026-03-01" } });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.code).toBe("plan_drift");
    expect(create).not.toHaveBeenCalled();
  });

  it("recurring: execute with auto_confirm=true against an auto_confirm-absent preview → plan_drift, no clone (no silent DRAFT→register escalation)", async () => {
    const source = { id: 1, status: "CONFIRMED", create_date: "2026-01-15", number: "SI-1", client_name: "Acme OU",
      sale_invoice_type: "INVOICE", cl_currencies_id: "EUR", number_prefix: "ARV", items: [{ products_id: 9, custom_title: "svc", amount: 1, unit_net_price: 100, total_net_price: 100 }] };
    const create = vi.fn().mockResolvedValue({ created_object_id: 900 });
    const confirm = vi.fn().mockResolvedValue({ status: "CONFIRMED" });
    const api = makeApi({ listAll: vi.fn().mockResolvedValue([source]), get: vi.fn().mockResolvedValue(source), create, confirm });
    const runtime = createTestRuntimeSafetyContext();
    const ops = createSaleInvoiceOperations(api, runtime);
    // Preview reviewed WITHOUT auto_confirm → DRAFT-only clones on the approval card.
    const prepared = await ops.run({ mode: "prepare", action: "recurring", payload: { source_month: "2026-01", target_date: "2026-02-01", target_journal_date: "2026-02-01" } });
    if (!prepared.ok || prepared.value.mode !== "prepare") throw new Error("prepare failed");
    // Execute tries to escalate to auto_confirm=true (create AND register) via the same handle.
    const outcome = await ops.run({ mode: "execute", action: "recurring", planHandle: prepared.value.planHandle, payload: { source_month: "2026-01", target_date: "2026-02-01", target_journal_date: "2026-02-01", auto_confirm: true } });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.code).toBe("plan_drift");
    expect(create).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
  });

  it("recurring: execute with auto_confirm matching the reviewed preview runs the real clone", async () => {
    const source = { net_price: 100, vat20_price: 24, gross_price: 124, id: 1, status: "CONFIRMED", create_date: "2026-01-15", number: "SI-1", client_name: "Acme OU",
      sale_invoice_type: "INVOICE", cl_currencies_id: "EUR", number_prefix: "ARV", items: [{ products_id: 9, custom_title: "svc", amount: 1, unit_net_price: 100, total_net_price: 100 }] };
    const create = vi.fn().mockResolvedValue({ created_object_id: 900 });
    const confirm = vi.fn().mockResolvedValue({ status: "CONFIRMED" });
    const api = makeApi({ listAll: vi.fn().mockResolvedValue([source]), get: vi.fn(async (id: number) => id === 900
      ? { ...source, ...create.mock.calls[0]![0], id, status: "PROJECT" } : source), create, confirm });
    const ops = createSaleInvoiceOperations(api, createTestRuntimeSafetyContext());
    const params = { source_month: "2026-01", target_date: "2026-02-01", target_journal_date: "2026-02-01", auto_confirm: true };
    const prepared = await ops.run({ mode: "prepare", action: "recurring", payload: params });
    if (!prepared.ok || prepared.value.mode !== "prepare") throw new Error("prepare failed");
    const executed = await ops.run({ mode: "execute", action: "recurring", planHandle: prepared.value.planHandle, payload: params });
    expect(executed.ok).toBe(true);
    if (!executed.ok || executed.value.mode !== "execute") throw new Error("execute failed");
    expect(create).toHaveBeenCalledTimes(1);
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  // ---- M1 — the plan binds the preview's would-create source set (id + gross
  // + type); execute cannot create a clone the approved preview never showed.
  const m1Source = (over: Record<string, unknown> = {}) => ({ id: 1, status: "CONFIRMED", create_date: "2026-01-15", number: "SI-1", client_name: "Acme OU",
    sale_invoice_type: "INVOICE", cl_currencies_id: "EUR", number_prefix: "ARV", gross_price: 124,
    items: [{ products_id: 9, custom_title: "svc", amount: 1, unit_net_price: 100, total_net_price: 100 }], ...over });
  const m1Params = { source_month: "2026-01", target_date: "2026-02-01", target_journal_date: "2026-02-01", auto_confirm: true };

  it("M1: a source invoice confirmed AFTER the preview → execute plan_drift, nothing created or confirmed", async () => {
    const a = m1Source();
    const b = m1Source({ id: 2, number: "SI-2" });
    const listAll = vi.fn().mockResolvedValueOnce([a]).mockResolvedValue([a, b]);
    const get = vi.fn().mockImplementation(async (id: number) => (id === 2 ? b : a));
    const create = vi.fn().mockResolvedValue({ created_object_id: 900 });
    const confirm = vi.fn().mockResolvedValue({});
    const ops = createSaleInvoiceOperations(makeApi({ listAll, get, create, confirm }), createTestRuntimeSafetyContext());
    const prepared = await ops.run({ mode: "prepare", action: "recurring", payload: m1Params });
    if (!prepared.ok || prepared.value.mode !== "prepare") throw new Error("prepare failed");
    expect(prepared.value.projection.would_create).toBe(1);
    const outcome = await ops.run({ mode: "execute", action: "recurring", planHandle: prepared.value.planHandle, payload: m1Params });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.code).toBe("plan_drift");
    expect(create).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
  });

  it("M1: a source whose gross changed since the preview → execute plan_drift, nothing created", async () => {
    const get = vi.fn().mockResolvedValueOnce(m1Source()).mockResolvedValue(m1Source({ gross_price: 9999 }));
    const create = vi.fn().mockResolvedValue({ created_object_id: 900 });
    const ops = createSaleInvoiceOperations(makeApi({ listAll: vi.fn().mockResolvedValue([m1Source()]), get, create }), createTestRuntimeSafetyContext());
    const prepared = await ops.run({ mode: "prepare", action: "recurring", payload: m1Params });
    if (!prepared.ok || prepared.value.mode !== "prepare") throw new Error("prepare failed");
    const outcome = await ops.run({ mode: "execute", action: "recurring", planHandle: prepared.value.planHandle, payload: m1Params });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.code).toBe("plan_drift");
    expect(create).not.toHaveBeenCalled();
  });

  // The binding covers the COMPLETE clone payload, not just id/gross/type: a
  // change that keeps the gross (client, receivable/bank account, dimensions,
  // item account/VAT) must drift too.
  const payloadDrifts: Array<[string, Record<string, unknown>]> = [
    ["client", { clients_id: 77 }],
    ["receivable account dimension", { receivable_accounts_dimensions_id: 555 }],
    ["bank account", { bank_accounts_id: 42 }],
    ["item sale account", { items: [{ products_id: 9, custom_title: "svc", amount: 1, unit_net_price: 100, total_net_price: 100, sale_accounts_id: 3110 }] }],
    ["item sale account dimension", { items: [{ products_id: 9, custom_title: "svc", amount: 1, unit_net_price: 100, total_net_price: 100, sale_accounts_dimensions_id: 12 }] }],
    ["item VAT rate/account", { items: [{ products_id: 9, custom_title: "svc", amount: 1, unit_net_price: 100, total_net_price: 100, vat_rate: "9", vat_accounts_id: 2411 }] }],
  ];
  for (const [label, change] of payloadDrifts) {
    it(`M1: a source whose ${label} changed (same gross/type) since the preview → execute plan_drift, nothing created`, async () => {
      const get = vi.fn().mockResolvedValueOnce(m1Source()).mockResolvedValue(m1Source(change));
      const create = vi.fn().mockResolvedValue({ created_object_id: 900 });
      const ops = createSaleInvoiceOperations(makeApi({ listAll: vi.fn().mockResolvedValue([m1Source()]), get, create }), createTestRuntimeSafetyContext());
      const prepared = await ops.run({ mode: "prepare", action: "recurring", payload: m1Params });
      if (!prepared.ok || prepared.value.mode !== "prepare") throw new Error("prepare failed");
      const outcome = await ops.run({ mode: "execute", action: "recurring", planHandle: prepared.value.planHandle, payload: m1Params });
      expect(outcome.ok).toBe(false);
      if (outcome.ok) return;
      expect(outcome.error.code).toBe("plan_drift");
      expect(create).not.toHaveBeenCalled();
    });
  }

  it("M1: a payload change between the execute drift check and the create is refused per source — never created", async () => {
    // prepare preview + execute re-preview see the reviewed source; the create pass sees a changed client.
    const get = vi.fn().mockResolvedValueOnce(m1Source()).mockResolvedValueOnce(m1Source()).mockResolvedValue(m1Source({ clients_id: 77 }));
    const create = vi.fn().mockResolvedValue({ created_object_id: 900 });
    const confirm = vi.fn().mockResolvedValue({});
    const ops = createSaleInvoiceOperations(makeApi({ listAll: vi.fn().mockResolvedValue([m1Source()]), get, create, confirm }), createTestRuntimeSafetyContext());
    const prepared = await ops.run({ mode: "prepare", action: "recurring", payload: m1Params });
    if (!prepared.ok || prepared.value.mode !== "prepare") throw new Error("prepare failed");
    const outcome = await ops.run({ mode: "execute", action: "recurring", planHandle: prepared.value.planHandle, payload: m1Params });
    if (!outcome.ok || outcome.value.mode !== "execute") throw new Error("execute failed");
    const result = (outcome.value as unknown as { result: { results: Array<{ status: string; error?: string }> } }).result;
    expect(result.results).toEqual([expect.objectContaining({ status: "error", error: expect.stringContaining("plan_drift") })]);
    expect(create).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
  });

  it("M1: an unchanged source still executes with the full-payload binding", async () => {
    const create = vi.fn().mockResolvedValue({ created_object_id: 900 });
    const confirm = vi.fn().mockResolvedValue({});
    const ops = createSaleInvoiceOperations(makeApi({ listAll: vi.fn().mockResolvedValue([m1Source()]), get: vi.fn().mockResolvedValue(m1Source()), create, confirm }), createTestRuntimeSafetyContext());
    const prepared = await ops.run({ mode: "prepare", action: "recurring", payload: m1Params });
    if (!prepared.ok || prepared.value.mode !== "prepare") throw new Error("prepare failed");
    const outcome = await ops.run({ mode: "execute", action: "recurring", planHandle: prepared.value.planHandle, payload: m1Params });
    expect(outcome.ok).toBe(true);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("M1: the plan's source identities carry the reviewed would-create set", async () => {
    const runtime = createTestRuntimeSafetyContext();
    const issue = vi.spyOn(runtime.planStore, "issue");
    const ops = createSaleInvoiceOperations(makeApi({ listAll: vi.fn().mockResolvedValue([m1Source()]), get: vi.fn().mockResolvedValue(m1Source()) }), runtime);
    const prepared = await ops.run({ mode: "prepare", action: "recurring", payload: m1Params });
    expect(prepared.ok).toBe(true);
    const planInput = issue.mock.calls[0]![1];
    expect(planInput.sourceIdentities).toEqual([{
      source_id: 1, gross_price: 124, sale_invoice_type: "INVOICE", clone_payload_sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
    }]);
  });

  it("recurring: execute without a plan_handle is refused before any clone", async () => {
    const create = vi.fn();
    const api = makeApi({ listAll: vi.fn().mockResolvedValue([]), create });
    const ops = createSaleInvoiceOperations(api, createTestRuntimeSafetyContext());
    const outcome = await ops.run({ mode: "execute", action: "recurring", planHandle: undefined, payload: { source_month: "2026-01", target_date: "2026-02-01", target_journal_date: "2026-02-01" } });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.code).toBe("plan_handle_required");
    expect(create).not.toHaveBeenCalled();
  });

  it("create with an existing-matching client resolves to its id — invoice created, NO new client", async () => {
    const create = vi.fn().mockResolvedValue({ created_object_id: 500 });
    const clientCreate = vi.fn();
    const api = makeApi(
      { create },
      {},
      { listAll: vi.fn().mockResolvedValue([{ id: 42, name: "Acme OÜ", code: "17133416", is_deleted: false }]), create: clientCreate },
    );
    const runtime = createTestRuntimeSafetyContext();
    const ops = createSaleInvoiceOperations(api, runtime);
    const prepared = await ops.run({ mode: "prepare", action: "create", payload: { ...DATES, client: { name: "Acme OÜ", reg_code: "17133416" }, items: [{ products_id: 9, custom_title: "Service", amount: 1, unit_net_price: 10 }] } });
    if (!prepared.ok || prepared.value.mode !== "prepare") throw new Error("prepare failed");
    const executed = await ops.run({ mode: "execute", action: "create", planHandle: prepared.value.planHandle, payload: { ...DATES, client: { name: "Acme OÜ", reg_code: "17133416" }, items: [{ products_id: 9, custom_title: "Service", amount: 1, unit_net_price: 10 }] } });
    expect(executed.ok).toBe(true);
    expect(clientCreate).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledTimes(1);
    const sent = create.mock.calls[0]![0] as Record<string, unknown>;
    expect(sent.clients_id).toBe(42);
    expect(sent.client).toBeUndefined();
  });

  it("execute rereads clients uncached and requires approval of a newly matched buyer", async () => {
    const clientCreate = vi.fn();
    // The customer was created elsewhere after prepare: only a live read sees it.
    const listAll = vi.fn()
      .mockResolvedValueOnce([])
      .mockResolvedValue([{ id: 42, name: "Acme OÜ", code: "17133416", is_deleted: false }]);
    const invalidateListCache = vi.fn();
    const create = vi.fn().mockResolvedValue({ created_object_id: 500 });
    const api = makeApi({ create }, {}, { listAll, create: clientCreate, invalidateListCache });
    const ops = createSaleInvoiceOperations(api, createTestRuntimeSafetyContext());
    const payload = { ...DATES, client: { name: "Acme OÜ", reg_code: "17133416" }, items: [{ products_id: 9, custom_title: "Service", amount: 1, unit_net_price: 10 }] };
    const prepared = await ops.run({ mode: "prepare", action: "create", payload });
    if (!prepared.ok || prepared.value.mode !== "prepare") throw new Error("prepare failed");
    expect(invalidateListCache).not.toHaveBeenCalled();
    const executed = await ops.run({ mode: "execute", action: "create", planHandle: prepared.value.planHandle, payload });
    expect(executed).toMatchObject({ ok: false, error: { code: "plan_drift" } });
    expect(invalidateListCache).toHaveBeenCalledTimes(1);
    expect(invalidateListCache.mock.invocationCallOrder[0]!).toBeLessThan(listAll.mock.invocationCallOrder.at(-1)!);
    expect(clientCreate).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    const fresh = await ops.run({ mode: "prepare", action: "create", payload });
    if (!fresh.ok || fresh.value.mode !== "prepare") throw new Error("fresh prepare failed");
    expect(fresh.value.projection.clients_id).toBe(42);
  });

  it("create with a brand-NEW client creates the client, then the invoice against the new id", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, headers: { get: () => "0" }, text: () => Promise.resolve("") });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const create = vi.fn().mockResolvedValue({ created_object_id: 500 });
      const clientCreate = vi.fn().mockResolvedValue({ created_object_id: 77 });
      const clientGet = vi.fn().mockResolvedValue({ id: 77, name: "New Buyer OÜ" });
      const api = makeApi(
        { create },
        {},
        { listAll: vi.fn().mockResolvedValue([]), create: clientCreate, get: clientGet },
      );
      const runtime = createTestRuntimeSafetyContext();
      const ops = createSaleInvoiceOperations(api, runtime);
      const payload = { ...DATES, client: { name: "New Buyer OÜ", reg_code: "17133416", country: "EST" }, items: [{ products_id: 9, custom_title: "Service", amount: 1, unit_net_price: 10 }] };
      const prepared = await ops.run({ mode: "prepare", action: "create", payload });
      if (!prepared.ok || prepared.value.mode !== "prepare") throw new Error("prepare failed");
      const executed = await ops.run({ mode: "execute", action: "create", planHandle: prepared.value.planHandle, payload });
      expect(executed.ok).toBe(true);
      expect(clientCreate).toHaveBeenCalledTimes(1);
      expect(create).toHaveBeenCalledTimes(1);
      const sent = create.mock.calls[0]![0] as Record<string, unknown>;
      expect(sent.clients_id).toBe(77);
      // A sales-created customer must be persisted as a CLIENT (not supplier-only)
      // so it shows up in customer lists.
      const persistedClient = clientCreate.mock.calls[0]![0] as Record<string, unknown>;
      expect(persistedClient.is_client).toBe(true);
      expect(persistedClient.is_supplier).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("P17: an H13 strong-identifier conflict is refused at prepare (no handle) — NEITHER client NOR invoice", async () => {
    const create = vi.fn();
    const clientCreate = vi.fn();
    const api = makeApi(
      { create },
      {},
      { listAll: vi.fn().mockResolvedValue([{ id: 50, name: "Twin OÜ", code: "10000000", is_deleted: false }]), create: clientCreate },
    );
    const runtime = createTestRuntimeSafetyContext();
    const ops = createSaleInvoiceOperations(api, runtime);
    const payload = { ...DATES, client: { name: "Twin OÜ", reg_code: "17133416" }, items: [{ products_id: 9, custom_title: "Service", amount: 1, unit_net_price: 10 }] };
    // Fix B: the read-only preview resolves needs_input, so prepare refuses
    // BEFORE issuing a handle — the operator can never approve an unresolvable
    // customer. (A fail outcome carries no `value`, hence no planHandle.)
    const prepared = await ops.run({ mode: "prepare", action: "create", payload });
    expect(prepared.ok).toBe(false);
    if (prepared.ok) return;
    expect(prepared.error.code).toBe("client_identifier_conflict");
    expect(create).not.toHaveBeenCalled();
    expect(clientCreate).not.toHaveBeenCalled();
  });

  it("P17 (TOCTOU): a would_create at prepare that becomes an H13 conflict at execute is refused by executeCreate — NEITHER client NOR invoice", async () => {
    // Defense-in-depth for the narrow race the two-call gate cannot see: prepare
    // resolves the inline customer read-only to would_create (handle issued), then
    // between prepare and execute another client appears that makes the same
    // identity an H13 strong-identifier conflict. The prepare-time gate (Fix B)
    // already refuses unresolvable customers up front, so this exercises the
    // execute-side refusal branch (executeCreate) directly.
    const create = vi.fn();
    const clientCreate = vi.fn();
    const listAll = vi.fn().mockResolvedValue([]); // prepare: no match → would_create
    const api = makeApi({ create }, {}, { listAll, create: clientCreate });
    const runtime = createTestRuntimeSafetyContext();
    const ops = createSaleInvoiceOperations(api, runtime);
    const payload = { ...DATES, client: { name: "Twin OÜ", reg_code: "17133416" }, items: [{ products_id: 9, custom_title: "Service", amount: 1, unit_net_price: 10 }] };
    const prepared = await ops.run({ mode: "prepare", action: "create", payload });
    if (!prepared.ok || prepared.value.mode !== "prepare") throw new Error("prepare should succeed as would_create");
    expect(prepared.value.projection.client_resolution).toBe("would_create");
    expect(clientCreate).not.toHaveBeenCalled();
    // The client set changes underneath us: a same-name client with a DIFFERENT
    // strong identifier now exists → resolving with creation enabled hits H13.
    listAll.mockResolvedValue([{ id: 50, name: "Twin OÜ", code: "10000000", is_deleted: false }]);
    const executed = await ops.run({ mode: "execute", action: "create", planHandle: prepared.value.planHandle, payload });
    expect(executed.ok).toBe(false);
    if (executed.ok) return;
    expect(executed.error.code).toBe("client_identifier_conflict");
    expect(create).not.toHaveBeenCalled(); // no invoice
    expect(clientCreate).not.toHaveBeenCalled(); // no client
  });

  it("create with neither clients_id nor client.name is a validation error", async () => {
    const create = vi.fn();
    const api = makeApi({ create });
    const runtime = createTestRuntimeSafetyContext();
    const ops = createSaleInvoiceOperations(api, runtime);
    const prepared = await ops.run({ mode: "prepare", action: "create", payload: { ...DATES, items: [] } });
    const executed = prepared;
    expect(executed.ok).toBe(false);
    if (executed.ok) return;
    expect(executed.error.code).toBe("client_required");
    expect(create).not.toHaveBeenCalled();
  });

  it("prepare with a new-customer client resolves read-only — projection shows would_create, no client persisted", async () => {
    const clientCreate = vi.fn();
    const api = makeApi({}, {}, { listAll: vi.fn().mockResolvedValue([]), create: clientCreate });
    const runtime = createTestRuntimeSafetyContext();
    const ops = createSaleInvoiceOperations(api, runtime);
    const prepared = await ops.run({ mode: "prepare", action: "create", payload: { ...DATES, client: { name: "Brand New Buyer OÜ", reg_code: "17133416" }, items: [{ products_id: 9, custom_title: "Service", amount: 1, unit_net_price: 10 }] } });
    expect(prepared.ok).toBe(true);
    if (!prepared.ok || prepared.value.mode !== "prepare") throw new Error("prepare failed");
    expect(prepared.value.projection.client_resolution).toBe("would_create");
    expect(String(prepared.value.projection.client_name)).toContain("Brand New Buyer");
    expect(clientCreate).not.toHaveBeenCalled();
  });

  it("create with an explicit clients_id is unchanged — no client resolution, no clients.listAll", async () => {
    const create = vi.fn().mockResolvedValue({ created_object_id: 500 });
    const listAll = vi.fn().mockResolvedValue([]);
    const api = makeApi({ create }, {}, { listAll });
    const runtime = createTestRuntimeSafetyContext();
    const ops = createSaleInvoiceOperations(api, runtime);
    const prepared = await ops.run({ mode: "prepare", action: "create", payload: { ...DATES, clients_id: 9, items: [{ products_id: 9, custom_title: "Service", amount: 1, unit_net_price: 10 }] } });
    if (!prepared.ok || prepared.value.mode !== "prepare") throw new Error("prepare failed");
    const executed = await ops.run({ mode: "execute", action: "create", planHandle: prepared.value.planHandle, payload: { ...DATES, clients_id: 9, items: [{ products_id: 9, custom_title: "Service", amount: 1, unit_net_price: 10 }] } });
    expect(executed.ok).toBe(true);
    expect(create).toHaveBeenCalledTimes(1);
    expect((create.mock.calls[0]![0] as Record<string, unknown>).clients_id).toBe(9);
    expect(listAll).not.toHaveBeenCalled();
  });

  it("update strips sandbox markers at the write boundary and blocks confirmed edits", async () => {
    const update = vi.fn().mockResolvedValue({});
    const get = vi.fn().mockResolvedValue({ id: 4, status: "PROJECT" });
    const api = makeApi({ update, get });
    const runtime = createTestRuntimeSafetyContext();
    const ops = createSaleInvoiceOperations(api, runtime);
    // Payload fingerprint is bound at prepare, so the same payload must be
    // presented at prepare and execute (a wrapped OCR nonce desandboxes to the
    // same clean value on both sides).
    const wrapped = "<<UNTRUSTED_OCR_START:abc>>Clean note<<UNTRUSTED_OCR_END:abc>>";
    const prepared = await ops.run({ mode: "prepare", action: "update", id: 4, payload: { notes: wrapped } });
    if (!prepared.ok || prepared.value.mode !== "prepare") throw new Error("prepare failed");
    await ops.run({ mode: "execute", action: "update", id: 4, planHandle: prepared.value.planHandle, payload: { notes: wrapped } });
    expect(update).toHaveBeenCalledWith(4, expect.objectContaining({ notes: "Clean note" }));

    const confirmedGet = vi.fn().mockResolvedValue({ id: 5, status: "CONFIRMED" });
    const confApi = makeApi({ update, get: confirmedGet });
    const ops2 = createSaleInvoiceOperations(confApi, runtime);
    const prepared2 = await ops2.run({ mode: "prepare", action: "update", id: 5, payload: { notes: "change" } });
    const blocked = prepared2;
    expect(blocked.ok).toBe(false);
    if (blocked.ok) return;
    expect(blocked.error.code).toBe("confirmed_record_immutable");
  });

  it("update drops the sale-invoice cache before the immutability read", async () => {
    const update = vi.fn().mockResolvedValue({});
    const get = vi.fn().mockResolvedValue({ id: 4, status: "PROJECT" });
    const api = makeApi({ update, get });
    const ops = createSaleInvoiceOperations(api, createTestRuntimeSafetyContext());
    const prepared = await ops.run({ mode: "prepare", action: "update", id: 4, payload: { notes: "x" } });
    if (!prepared.ok || prepared.value.mode !== "prepare") throw new Error("prepare failed");
    await ops.run({ mode: "execute", action: "update", id: 4, planHandle: prepared.value.planHandle, payload: { notes: "x" } });
    const invalidate = api.saleInvoices.invalidateListCache as unknown as { mock: { invocationCallOrder: number[] } };
    expect(invalidate.mock.invocationCallOrder.length).toBeGreaterThan(0);
    expect(invalidate.mock.invocationCallOrder.at(-1)!).toBeLessThan(get.mock.invocationCallOrder.at(-1)!);
    expect(update).toHaveBeenCalledTimes(1);
  });

  it.each([
    {stored:0.14,total:0.02,expected:0.135},
    {stored:0.14,total:0.01,expected:0.14},
  ])("guided notes-only update safely preserves API-rounded discounts: %j",async({stored,total,expected})=>{
    const items=[{id:91,products_id:51,custom_title:'Service',amount:1,unit_net_price:0.15,total_net_price:total,discount_percent:90,discount_amount:stored}];
    const update=vi.fn().mockResolvedValue({}),api=makeApi({update,get:vi.fn().mockResolvedValue({id:4,status:'PROJECT',items})}),ops=createSaleInvoiceOperations(api,createTestRuntimeSafetyContext());
    const prepared=await ops.run({mode:'prepare',action:'update',id:4,payload:{notes:'Changed'}});if(!prepared.ok||prepared.value.mode!=='prepare')throw Error('prepare failed');
    const result=await ops.run({mode:'execute',action:'update',id:4,payload:{notes:'Changed'},planHandle:prepared.value.planHandle});expect(result.ok).toBe(true);
    expect(update).toHaveBeenCalledWith(4,{notes:'Changed',items:[{...items[0],discount_amount:expected}]});
  });

  it('guided explicit rows derive the reviewed percentage and validate dimensions',async()=>{
    const update=vi.fn().mockResolvedValue({}),api=makeApi({update}),ops=createSaleInvoiceOperations(api,createTestRuntimeSafetyContext());
    const payload={items:[{products_id:51,custom_title:'Service',amount:2,unit_net_price:0.10,discount_percent:25}]};
    const prepared=await ops.run({mode:'prepare',action:'update',id:4,payload});if(!prepared.ok||prepared.value.mode!=='prepare')throw Error('prepare failed');
    const result=await ops.run({mode:'execute',action:'update',id:4,payload,planHandle:prepared.value.planHandle});expect(result.ok).toBe(true);
    expect(update).toHaveBeenCalledWith(4,{items:[{...payload.items[0],discount_amount:0.05}]});expect(api.readonly.getAccounts).toHaveBeenCalled();expect(api.readonly.getAccountDimensions).toHaveBeenCalled();
  });

  it('guided ambiguous rounded rows refuse before PATCH',async()=>{
    const update=vi.fn(),api=makeApi({update,get:vi.fn().mockResolvedValue({id:4,status:'PROJECT',items:[{products_id:51,custom_title:'Service',amount:1,unit_net_price:0.15,total_net_price:0.02,discount_percent:90,discount_amount:0.12}]})}),ops=createSaleInvoiceOperations(api,createTestRuntimeSafetyContext());
    const prepared=await ops.run({mode:'prepare',action:'update',id:4,payload:{notes:'Changed'}});if(!prepared.ok||prepared.value.mode!=='prepare')throw Error('prepare failed');
    const result=await ops.run({mode:'execute',action:'update',id:4,payload:{notes:'Changed'},planHandle:prepared.value.planHandle});expect(result.ok).toBe(false);expect(update).not.toHaveBeenCalled();
  });

  it('guided inconsistent explicit percentages receive no approval plan',async()=>{
    const api=makeApi(),ops=createSaleInvoiceOperations(api,createTestRuntimeSafetyContext());
    const result=await ops.run({mode:'prepare',action:'update',id:4,payload:{items:[{products_id:51,custom_title:'Service',amount:2,unit_net_price:0.10,discount_percent:25,total_net_price:0.17}]}});
    expect(result.ok).toBe(false);expect(api.saleInvoices.update).not.toHaveBeenCalled();
  });

  describe("update requires positive PROJECT evidence for ledger-bearing fields", () => {
    async function runUpdate(invoice: Record<string, unknown>, payload: Record<string, unknown>) {
      const update = vi.fn().mockResolvedValue({});
      const api = makeApi({ update, get: vi.fn().mockResolvedValue(invoice) });
      const ops = createSaleInvoiceOperations(api, createTestRuntimeSafetyContext());
      const prepared = await ops.run({ mode: "prepare", action: "update", id: 6, payload });
      if (!prepared.ok) return { update, outcome: prepared };
      if (!prepared.ok || prepared.value.mode !== "prepare") throw new Error("prepare failed");
      const outcome = await ops.run({ mode: "execute", action: "update", id: 6, planHandle: prepared.value.planHandle, payload });
      return { update, outcome };
    }

    // Live-shaped: a booked, paid invoice whose read-back carries no usable status.
    for (const [label, invoice, code] of [
      ["omitted", { id: 6, payment_status: "PAID" }, "invoice_status_unverified"],
      ["empty string", { id: 6, status: "", payment_status: "PAID" }, "invoice_status_unverified"],
      ["null", { id: 6, status: null, payment_status: "PAID" }, "invoice_status_unverified"],
      ["VOID", { id: 6, status: "VOID", payment_status: "PAID" }, "void_record_immutable"],
      ["CONFIRMED", { id: 6, status: "CONFIRMED", payment_status: "PAID" }, "confirmed_record_immutable"],
    ] as const) {
      it(`refuses journal_date when status is ${label}`, async () => {
        const { update, outcome } = await runUpdate(invoice, { journal_date: "2026-05-01" });
        expect(update).not.toHaveBeenCalled();
        expect(outcome.ok).toBe(false);
        if (outcome.ok) return;
        expect(outcome.error.code).toBe(code);
      });
    }

    it("still forwards metadata-only edits when status is missing", async () => {
      const { update, outcome } = await runUpdate({ id: 6, status: "", payment_status: "PAID" }, { notes: "Internal note" });
      expect(outcome.ok).toBe(true);
      expect(update).toHaveBeenCalledWith(6, { notes: "Internal note" });
    });

    it("allows journal_date on a PROJECT invoice", async () => {
      const { update, outcome } = await runUpdate({ id: 6, status: "PROJECT", payment_status: "" }, { journal_date: "2026-05-01" });
      expect(outcome.ok).toBe(true);
      expect(update).toHaveBeenCalledWith(6, { journal_date: "2026-05-01" });
    });
  });

  // Fix 1 — validation must run BEFORE the inline customer is resolve-or-created.
  it("Fix1: a bad-dimension item fails validation BEFORE the inline customer is created — no orphan client, no invoice", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, headers: { get: () => "0" }, text: () => Promise.resolve("") });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const create = vi.fn().mockResolvedValue({ created_object_id: 500 });
      const clientCreate = vi.fn().mockResolvedValue({ created_object_id: 77 });
      const clientGet = vi.fn().mockResolvedValue({ id: 77, name: "New Buyer OÜ" });
      const api = makeApi(
        { create },
        { getAccounts: vi.fn().mockResolvedValue([]), getAccountDimensions: vi.fn().mockResolvedValue([]) },
        { listAll: vi.fn().mockResolvedValue([]), create: clientCreate, get: clientGet },
      );
      const ops = createSaleInvoiceOperations(api, createTestRuntimeSafetyContext());
      // Brand-new resolvable client + an item referencing an unknown sale account (accounts=[]).
      const payload = { ...DATES, client: { name: "New Buyer OÜ", reg_code: "17133416", country: "EST" }, items: [{ products_id: 1, custom_title: "x", amount: 1, sale_accounts_id: 9999 }] };
      const prepared = await ops.run({ mode: "prepare", action: "create", payload });
      const executed = prepared;
      expect(executed.ok).toBe(false);
      if (executed.ok) return;
      expect(executed.error.code).toBe("account_validation_failed");
      expect(clientCreate).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  // Fix 2 — clients_id + inline client is a hard conflict in BOTH paths.
  it("Fix2: prepare create with BOTH clients_id and inline client is a hard validation error — no plan issued", async () => {
    const api = makeApi();
    const ops = createSaleInvoiceOperations(api, createTestRuntimeSafetyContext());
    const outcome = await ops.run({ mode: "prepare", action: "create", payload: { ...DATES, clients_id: 9, client: { name: "Acme OÜ" }, items: [{ products_id: 9, custom_title: "Service", amount: 1, unit_net_price: 10 }] } });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.code).toBe("client_input_conflict");
  });

  it("Fix2: execute create with BOTH clients_id and inline client is rejected — no invoice, no client created", async () => {
    const create = vi.fn();
    const clientCreate = vi.fn();
    const api = makeApi({ create }, {}, { listAll: vi.fn().mockResolvedValue([]), create: clientCreate });
    const ops = createSaleInvoiceOperations(api, createTestRuntimeSafetyContext());
    const outcome = await ops.run({ mode: "execute", action: "create", planHandle: "anything", payload: { ...DATES, clients_id: 9, client: { name: "Acme OÜ" }, items: [{ products_id: 9, custom_title: "Service", amount: 1, unit_net_price: 10 }] } });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.code).toBe("client_input_conflict");
    expect(create).not.toHaveBeenCalled();
    expect(clientCreate).not.toHaveBeenCalled();
  });

  it.each([{}, { status: "CONFIRMED" }, { gross_price: 1 }, { registered: true }])(
    "refuses empty or server-managed draft changes before approval (%j)", async payload => {
      const api = makeApi();
      const ops = createSaleInvoiceOperations(api, createTestRuntimeSafetyContext());
      const outcome = await ops.run({ mode: "prepare", action: "update", id: 1, payload });
      expect(outcome).toMatchObject({ ok: false, error: { code: "invalid_sale_invoice_update" } });
      expect(!outcome.ok && outcome.error.message).toContain("manage_sale_invoice");
      expect(!outcome.ok && outcome.error.message).not.toMatch(/(confirm|delete|update|invalidate)_sale_invoice/);
      expect(api.saleInvoices.update).not.toHaveBeenCalled();
    });

  it.each([undefined, null, {}, { id: 7 }])("refuses a missing or misidentified invoice at send preparation (%j)", async snapshot => {
    const api = makeApi({ get: vi.fn().mockResolvedValue(snapshot) });
    const ops = createSaleInvoiceOperations(api, createTestRuntimeSafetyContext());
    const result = await ops.run({ mode: "prepare", action: "send", id: 5, payload: { send_einvoice: true } });
    expect(result).toMatchObject({ ok: false, error: { code: "invoice_snapshot_unavailable" } });
    expect(api.saleInvoices.sendEinvoice).not.toHaveBeenCalled();
  });

  it.each(["same", "other"])("waits for an invoice edit before rechecking a deletion via the %s key", async key => {
    let notes = "Original";
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const api = makeApi({
      connectionFingerprint: "same",
      get: vi.fn(async () => ({ id: 5, status: "PROJECT", notes })),
      update: vi.fn(async () => { await gate; notes = "Updated"; return {}; }),
    });
    const ops = createSaleInvoiceOperations(api, createTestRuntimeSafetyContext());
    const change = { action: "update", id: 5, payload: { notes: "Updated" } } as const;
    const deletingApi = makeApi({ connectionFingerprint: key, get: api.saleInvoices.get });
    const otherOps = createSaleInvoiceOperations(deletingApi, createTestRuntimeSafetyContext());
    const remove = { action: "delete", id: 5 } as const;
    const edit = await ops.run({ mode: "prepare", ...change });
    const deletion = await otherOps.run({ mode: "prepare", ...remove });
    if (!edit.ok || edit.value.mode !== "prepare" || !deletion.ok || deletion.value.mode !== "prepare") throw new Error("prepare failed");
    const updating = ops.run({ mode: "execute", ...change, planHandle: edit.value.planHandle });
    const deleting = otherOps.run({ mode: "execute", ...remove, planHandle: deletion.value.planHandle });
    try { await vi.waitFor(() => expect(api.saleInvoices.update).toHaveBeenCalled()); }
    finally { release(); }
    expect((await updating).ok).toBe(true);
    expect(await deleting).toMatchObject({ ok: false, error: { code: "plan_drift" } });
    expect(deletingApi.saleInvoices.delete).not.toHaveBeenCalled();
  });

  it.each(["send", "delete", "invalidate"] as const)("rechecks the reviewed invoice before %s", async action => {
    const get = vi.fn()
      .mockResolvedValueOnce({ id: 5, gross_price: 100 })
      .mockResolvedValueOnce({ id: 5, gross_price: 900 });
    const api = makeApi({ get });
    const ops = createSaleInvoiceOperations(api, createTestRuntimeSafetyContext());
    const request = { id: 5, action, ...(action === "send" ? { payload: { send_einvoice: true } } : {}) };
    const prepared = await ops.run({ mode: "prepare", ...request });
    if (!prepared.ok || prepared.value.mode !== "prepare") throw new Error("prepare failed");
    const executed = await ops.run({ mode: "execute", ...request, planHandle: prepared.value.planHandle });
    expect(api.saleInvoices[action === "send" ? "sendEinvoice" : action]).not.toHaveBeenCalled();
    expect(executed).toMatchObject({ ok: false, error: { code: "plan_drift" } });
    expect(prepared.value.projection.invoice).toMatchObject({ id: 5, gross_price: 100 });
    expect(get).toHaveBeenCalledTimes(2);
  });

  // Fix 3 — bind the mutation payload fingerprint into the plan.
  it("Fix3 update: execute with a DIFFERENT term than reviewed → plan_drift, no update", async () => {
    const update = vi.fn();
    const get = vi.fn().mockResolvedValue({ id: 9, status: "PROJECT" });
    const api = makeApi({ update, get });
    const ops = createSaleInvoiceOperations(api, createTestRuntimeSafetyContext());
    const prepared = await ops.run({ mode: "prepare", action: "update", id: 9, payload: { term_days: 10 } });
    if (!prepared.ok || prepared.value.mode !== "prepare") throw new Error("prepare failed");
    const outcome = await ops.run({ mode: "execute", action: "update", id: 9, planHandle: prepared.value.planHandle, payload: { term_days: 20 } });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.code).toBe("plan_drift");
    expect(update).not.toHaveBeenCalled();
  });

  it("Fix3 update: UNCHANGED payload still executes (positive control)", async () => {
    const update = vi.fn().mockResolvedValue({});
    const get = vi.fn().mockResolvedValue({ id: 9, status: "PROJECT" });
    const api = makeApi({ update, get });
    const ops = createSaleInvoiceOperations(api, createTestRuntimeSafetyContext());
    const payload = { term_days: 10, notes: "new term" };
    const prepared = await ops.run({ mode: "prepare", action: "update", id: 9, payload });
    if (!prepared.ok || prepared.value.mode !== "prepare") throw new Error("prepare failed");
    const executed = await ops.run({ mode: "execute", action: "update", id: 9, planHandle: prepared.value.planHandle, payload });
    expect(executed.ok).toBe(true);
    expect(update).toHaveBeenCalledTimes(1);
  });

  it("Fix3 send: execute with DIFFERENT send params than reviewed → plan_drift, no send", async () => {
    const send = vi.fn();
    const api = makeApi({ sendEinvoice: send });
    const ops = createSaleInvoiceOperations(api, createTestRuntimeSafetyContext());
    const prepared = await ops.run({ mode: "prepare", action: "send", id: 9, payload: { send_einvoice: true, send_email: false } });
    if (!prepared.ok || prepared.value.mode !== "prepare") throw new Error("prepare failed");
    const outcome = await ops.run({ mode: "execute", action: "send", id: 9, planHandle: prepared.value.planHandle, payload: { send_einvoice: true, send_email: true, email_addresses: ["x@y.z"] } });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.code).toBe("plan_drift");
    expect(send).not.toHaveBeenCalled();
  });

  it("Fix3 send: UNCHANGED send params still execute (positive control)", async () => {
    const send = vi.fn().mockResolvedValue({ delivered: true });
    const api = makeApi({ sendEinvoice: send });
    const ops = createSaleInvoiceOperations(api, createTestRuntimeSafetyContext());
    const payload = { send_einvoice: true, send_email: true, email_addresses: ["x@y.z"] };
    const prepared = await ops.run({ mode: "prepare", action: "send", id: 9, payload });
    if (!prepared.ok || prepared.value.mode !== "prepare") throw new Error("prepare failed");
    const executed = await ops.run({ mode: "execute", action: "send", id: 9, planHandle: prepared.value.planHandle, payload });
    expect(executed.ok).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("Fix3 create: execute with a DIFFERENT inline client than reviewed → plan_drift, no invoice, no client", async () => {
    const create = vi.fn();
    const clientCreate = vi.fn();
    const api = makeApi({ create }, {}, { listAll: vi.fn().mockResolvedValue([]), create: clientCreate });
    const ops = createSaleInvoiceOperations(api, createTestRuntimeSafetyContext());
    const prepared = await ops.run({ mode: "prepare", action: "create", payload: { ...DATES, client: { name: "Client A OÜ", reg_code: "17133416" }, items: [{ products_id: 9, custom_title: "Service", amount: 1, unit_net_price: 10 }] } });
    if (!prepared.ok || prepared.value.mode !== "prepare") throw new Error("prepare failed");
    const outcome = await ops.run({ mode: "execute", action: "create", planHandle: prepared.value.planHandle, payload: { ...DATES, client: { name: "Client B OÜ", reg_code: "17133416" }, items: [{ products_id: 9, custom_title: "Service", amount: 1, unit_net_price: 10 }] } });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.code).toBe("plan_drift");
    expect(create).not.toHaveBeenCalled();
    expect(clientCreate).not.toHaveBeenCalled();
  });

  // ---- FIX A — recurring format validation must run in the façade too, not
  // only on the standalone tool's Zod schema. Malformed input must be rejected
  // BEFORE any clone / API read.
  const recurringSource = {
    id: 1, status: "CONFIRMED", create_date: "2026-01-15", number: "SI-1", client_name: "Acme OU",
    sale_invoice_type: "INVOICE", cl_currencies_id: "EUR", number_prefix: "ARV",
    items: [{ products_id: 9, custom_title: "svc", amount: 1, unit_net_price: 100, total_net_price: 100 }],
  };

  it("FixA: recurring PREPARE with malformed invoice_ids is rejected before any clone/API read (recurring_params_invalid)", async () => {
    const create = vi.fn();
    const listAll = vi.fn().mockResolvedValue([recurringSource]);
    const api = makeApi({ create, listAll, get: vi.fn().mockResolvedValue(recurringSource) });
    const ops = createSaleInvoiceOperations(api, createTestRuntimeSafetyContext());
    const outcome = await ops.run({ mode: "prepare", action: "recurring", payload: { source_month: "2026-01", target_date: "2026-02-01", target_journal_date: "2026-02-01", invoice_ids: "1oops" } });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.code).toBe("recurring_params_invalid");
    expect(listAll).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it("FixA: recurring PREPARE with malformed source_month (2026-13) is rejected (recurring_params_invalid)", async () => {
    const create = vi.fn();
    const listAll = vi.fn().mockResolvedValue([recurringSource]);
    const api = makeApi({ create, listAll, get: vi.fn().mockResolvedValue(recurringSource) });
    const ops = createSaleInvoiceOperations(api, createTestRuntimeSafetyContext());
    const outcome = await ops.run({ mode: "prepare", action: "recurring", payload: { source_month: "2026-13", target_date: "2026-02-01", target_journal_date: "2026-02-01" } });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.code).toBe("recurring_params_invalid");
    expect(listAll).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it("FixA: recurring EXECUTE with malformed invoice_ids is rejected before any clone (recurring_params_invalid, no create)", async () => {
    const create = vi.fn().mockResolvedValue({ created_object_id: 900 });
    const api = makeApi({ listAll: vi.fn().mockResolvedValue([recurringSource]), get: vi.fn().mockResolvedValue(recurringSource), create });
    const ops = createSaleInvoiceOperations(api, createTestRuntimeSafetyContext());
    const validParams = { source_month: "2026-01", target_date: "2026-02-01", target_journal_date: "2026-02-01" };
    const prepared = await ops.run({ mode: "prepare", action: "recurring", payload: validParams });
    if (!prepared.ok || prepared.value.mode !== "prepare") throw new Error("prepare failed");
    const outcome = await ops.run({ mode: "execute", action: "recurring", planHandle: prepared.value.planHandle, payload: { ...validParams, invoice_ids: "1oops" } });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.code).toBe("recurring_params_invalid");
    expect(create).not.toHaveBeenCalled();
  });

  // ---- FIX B — a create whose inline customer resolves to needs_input (P17
  // refusal) must NOT be shown as ready-for-approval: no plan handle is issued.
  it("FixB: prepare create with an inline client that resolves needs_input issues NO plan handle", async () => {
    const create = vi.fn();
    const clientCreate = vi.fn();
    const api = makeApi(
      { create },
      {},
      { listAll: vi.fn().mockResolvedValue([{ id: 50, name: "Twin OÜ", code: "10000000", is_deleted: false }]), create: clientCreate },
    );
    const ops = createSaleInvoiceOperations(api, createTestRuntimeSafetyContext());
    // Twin name + a contradicting strong identifier (reg_code) → H13 conflict → needs_input.
    const outcome = await ops.run({ mode: "prepare", action: "create", payload: { ...DATES, client: { name: "Twin OÜ", reg_code: "17133416" }, items: [{ products_id: 9, custom_title: "Service", amount: 1, unit_net_price: 10 }] } });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return; // a fail outcome carries no `value`, so no planHandle can be issued
    expect(outcome.error.code).toBe("client_identifier_conflict");
    expect(clientCreate).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it("prepare create asks for the identity of a new customer given by name alone, before any approval", async () => {
    const api = makeApi({}, {}, { listAll: vi.fn().mockResolvedValue([]), create: vi.fn() });
    const ops = createSaleInvoiceOperations(api, createTestRuntimeSafetyContext());
    const outcome = await ops.run({ mode: "prepare", action: "create", payload: { ...DATES, client: { name: "Brand New Buyer OÜ" }, items: [{ products_id: 9, custom_title: "Service", amount: 1, unit_net_price: 10 }] } });
    // The owner sees which customer the question is about; there is no plan to approve.
    expect(outcome).toMatchObject({ ok: true, value: {
      mode: "refused_preview", category: "legal_entity_identity_required",
      preview: { client_resolution: "would_create", client_name: expect.stringContaining("Brand New Buyer"), error: expect.stringContaining("registry code") },
    } });
    expect(outcome).not.toHaveProperty("value.planHandle");
  });

  it("FixB: prepare create with a would_create client STILL issues a plan handle (positive control)", async () => {
    const clientCreate = vi.fn();
    const api = makeApi({}, {}, { listAll: vi.fn().mockResolvedValue([]), create: clientCreate });
    const ops = createSaleInvoiceOperations(api, createTestRuntimeSafetyContext());
    const prepared = await ops.run({ mode: "prepare", action: "create", payload: { ...DATES, client: { name: "Brand New Buyer OÜ", reg_code: "17133416" }, items: [{ products_id: 9, custom_title: "Service", amount: 1, unit_net_price: 10 }] } });
    expect(prepared.ok).toBe(true);
    if (!prepared.ok || prepared.value.mode !== "prepare") throw new Error("prepare failed");
    expect(typeof prepared.value.planHandle).toBe("string");
    expect(prepared.value.projection.client_resolution).toBe("would_create");
    expect(clientCreate).not.toHaveBeenCalled();
  });

  it("FixB: prepare create with an explicit clients_id still issues a plan handle (positive control)", async () => {
    const api = makeApi({}, {}, { listAll: vi.fn().mockResolvedValue([]) });
    const ops = createSaleInvoiceOperations(api, createTestRuntimeSafetyContext());
    const prepared = await ops.run({ mode: "prepare", action: "create", payload: { ...DATES, clients_id: 9, items: [{ products_id: 9, custom_title: "Service", amount: 1, unit_net_price: 10 }] } });
    expect(prepared.ok).toBe(true);
    if (!prepared.ok || prepared.value.mode !== "prepare") throw new Error("prepare failed");
    expect(typeof prepared.value.planHandle).toBe("string");
  });

  // ---- P2 §9 — inline client creation must not orphan master data. When the
  // customer was CREATED here and the subsequent invoice create fails, the new
  // client must be compensated (deactivated); a pre-existing client is untouched.
  function newClientCreateApi(over: {
    saleCreate: ReturnType<typeof vi.fn>;
    deactivate?: ReturnType<typeof vi.fn>;
  }) {
    return makeApi(
      { create: over.saleCreate },
      {},
      {
        listAll: vi.fn().mockResolvedValue([]), // no match → resolver creates a new client
        create: vi.fn().mockResolvedValue({ created_object_id: 77 }),
        get: vi.fn().mockResolvedValue({ id: 77, name: "New Buyer OÜ" }),
        ...(over.deactivate ? { deactivate: over.deactivate } : { deactivate: vi.fn().mockResolvedValue({}) }),
      },
    );
  }
  const newClientPayload = { ...DATES, client: { name: "New Buyer OÜ", reg_code: "17133416", country: "EST" }, items: [{ products_id: 9, custom_title: "Service", amount: 1, unit_net_price: 10 }] };

  it("reports an unverified new buyer as a partial write and stops before the sale", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    try {
      const saleCreate = vi.fn();
      const api = newClientCreateApi({ saleCreate });
      vi.mocked(api.clients.get).mockRejectedValue(new Error("readback unavailable"));
      const ops = createSaleInvoiceOperations(api, createTestRuntimeSafetyContext());
      const prepared = await ops.run({ mode: "prepare", action: "create", payload: newClientPayload });
      if (!prepared.ok || prepared.value.mode !== "prepare") throw new Error("prepare failed");
      const result = await ops.run({ mode: "execute", action: "create", planHandle: prepared.value.planHandle, payload: newClientPayload });
      expect(result).toMatchObject({ ok: false, error: {
        code: "client_readback_failed", mutationOccurred: true, mutatedObjects: [{ type: "client", id: 77 }],
      } });
      expect(saleCreate).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });

  it("P2 §9: created client + invoice create fails + cleanup succeeds → deactivate called, structured rollback failure, no active orphan", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, headers: { get: () => "0" }, text: () => Promise.resolve("") });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const saleCreate = vi.fn().mockRejectedValue(new HttpError("invoice boom", 400, "POST", "/sale_invoices"));
      const deactivate = vi.fn().mockResolvedValue({});
      const api = newClientCreateApi({ saleCreate, deactivate });
      const ops = createSaleInvoiceOperations(api, createTestRuntimeSafetyContext());
      const prepared = await ops.run({ mode: "prepare", action: "create", payload: newClientPayload });
      if (!prepared.ok || prepared.value.mode !== "prepare") throw new Error("prepare failed");
      const executed = await ops.run({ mode: "execute", action: "create", planHandle: prepared.value.planHandle, payload: newClientPayload });
      expect(executed.ok).toBe(false);
      if (executed.ok) return;
      expect(executed.error.code).toBe("invoice_create_failed_client_rolled_back");
      expect(executed.error.message).toContain("77");
      expect(deactivate).toHaveBeenCalledWith(77);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("P2 §9: created client + invoice create fails + cleanup ALSO fails → indeterminate partial outcome carrying the client id + next action", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: false, headers: { get: () => "0" }, text: () => Promise.resolve("") });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const saleCreate = vi.fn().mockRejectedValue(new HttpError("invoice boom", 400, "POST", "/sale_invoices"));
      const deactivate = vi.fn().mockRejectedValue(new Error("network down"));
      const api = newClientCreateApi({ saleCreate, deactivate });
      const ops = createSaleInvoiceOperations(api, createTestRuntimeSafetyContext());
      const prepared = await ops.run({ mode: "prepare", action: "create", payload: newClientPayload });
      if (!prepared.ok || prepared.value.mode !== "prepare") throw new Error("prepare failed");
      const executed = await ops.run({ mode: "execute", action: "create", planHandle: prepared.value.planHandle, payload: newClientPayload });
      expect(executed.ok).toBe(false);
      if (executed.ok) return;
      expect(executed.error.code).toBe("client_rollback_indeterminate");
      expect(executed.error.message).toContain("77");
      expect(executed.error.message).toContain("network down");
      expect(deactivate).toHaveBeenCalledWith(77);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("P2 §9: EXISTING client + invoice create fails → NO cleanup (the pre-existing client is never deactivated)", async () => {
    const saleCreate = vi.fn().mockRejectedValue(new HttpError("invoice boom", 400, "POST", "/sale_invoices"));
    const deactivate = vi.fn();
    const api = makeApi(
      { create: saleCreate },
      {},
      { listAll: vi.fn().mockResolvedValue([{ id: 42, name: "Acme OÜ", code: "17133416", is_deleted: false }]), create: vi.fn(), deactivate },
    );
    const ops = createSaleInvoiceOperations(api, createTestRuntimeSafetyContext());
    const payload = { ...DATES, client: { name: "Acme OÜ", reg_code: "17133416" }, items: [{ products_id: 9, custom_title: "Service", amount: 1, unit_net_price: 10 }] };
    const prepared = await ops.run({ mode: "prepare", action: "create", payload });
    if (!prepared.ok || prepared.value.mode !== "prepare") throw new Error("prepare failed");
    // The invoice-create error propagates unchanged (no client was created here,
    // so there is nothing to roll back) and deactivate is never called.
    await expect(
      ops.run({ mode: "execute", action: "create", planHandle: prepared.value.planHandle, payload }),
    ).rejects.toThrow("invoice boom");
    expect(deactivate).not.toHaveBeenCalled();
  });

  it("P2 §9: clients_id path + invoice create fails → NO cleanup", async () => {
    const saleCreate = vi.fn().mockRejectedValue(new HttpError("invoice boom", 400, "POST", "/sale_invoices"));
    const deactivate = vi.fn();
    const api = makeApi({ create: saleCreate }, {}, { listAll: vi.fn().mockResolvedValue([]), deactivate });
    const ops = createSaleInvoiceOperations(api, createTestRuntimeSafetyContext());
    const prepared = await ops.run({ mode: "prepare", action: "create", payload: { ...DATES, clients_id: 9, items: [{ products_id: 9, custom_title: "Service", amount: 1, unit_net_price: 10 }] } });
    if (!prepared.ok || prepared.value.mode !== "prepare") throw new Error("prepare failed");
    await expect(
      ops.run({ mode: "execute", action: "create", planHandle: prepared.value.planHandle, payload: { ...DATES, clients_id: 9, items: [{ products_id: 9, custom_title: "Service", amount: 1, unit_net_price: 10 }] } }),
    ).rejects.toThrow("invoice boom");
    expect(deactivate).not.toHaveBeenCalled();
  });

  // ---- P3 §14.2 — clients_id + inline client conflict must be detected from the
  // RAW key presence; a malformed/empty inline client must never be silently
  // dropped.
  it("P3 §14.2: clients_id + an EMPTY inline client object is a hard conflict (not silently dropped)", async () => {
    const create = vi.fn();
    const clientCreate = vi.fn();
    const api = makeApi({ create }, {}, { listAll: vi.fn().mockResolvedValue([]), create: clientCreate });
    const ops = createSaleInvoiceOperations(api, createTestRuntimeSafetyContext());
    const outcome = await ops.run({ mode: "prepare", action: "create", payload: { ...DATES, clients_id: 9, client: {}, items: [{ products_id: 9, custom_title: "Service", amount: 1, unit_net_price: 10 }] } });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.code).toBe("client_input_conflict");
    expect(create).not.toHaveBeenCalled();
    expect(clientCreate).not.toHaveBeenCalled();
  });

  it("P3 §14.2: a malformed inline client alone (no clients_id, no name) is an explicit error, not a silent skip", async () => {
    const create = vi.fn();
    const clientCreate = vi.fn();
    const api = makeApi({ create }, {}, { listAll: vi.fn().mockResolvedValue([]), create: clientCreate });
    const ops = createSaleInvoiceOperations(api, createTestRuntimeSafetyContext());
    const outcome = await ops.run({ mode: "prepare", action: "create", payload: { ...DATES, client: {}, items: [{ products_id: 9, custom_title: "Service", amount: 1, unit_net_price: 10 }] } });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.code).toBe("client_invalid");
    expect(create).not.toHaveBeenCalled();
    expect(clientCreate).not.toHaveBeenCalled();
  });

  // ---- P3 §14.3 — the create fingerprint binds the EFFECTIVE payload (after
  // defaulting), so an omitted-vs-explicit default does NOT drift, while a
  // changed real field DOES.
  it("P3 §14.3: omitted default at prepare vs explicit same default at execute does NOT drift", async () => {
    const create = vi.fn().mockResolvedValue({ created_object_id: 500 });
    const api = makeApi({ create }, {}, { listAll: vi.fn().mockResolvedValue([]) });
    const ops = createSaleInvoiceOperations(api, createTestRuntimeSafetyContext());
    // prepare omits all defaults
    const prepared = await ops.run({ mode: "prepare", action: "create", payload: { ...DATES, clients_id: 9, items: [{ products_id: 9, custom_title: "Service", amount: 1, unit_net_price: 10 }] } });
    if (!prepared.ok || prepared.value.mode !== "prepare") throw new Error("prepare failed");
    // execute supplies the SAME values the server would have defaulted
    const executed = await ops.run({
      mode: "execute", action: "create", planHandle: prepared.value.planHandle,
      payload: { ...DATES, clients_id: 9, items: [{ products_id: 9, custom_title: "Service", amount: 1, unit_net_price: 10 }], cl_currencies_id: "EUR", cl_countries_id: "EST", sale_invoice_type: "INVOICE", show_client_balance: false, number_suffix: "" },
    });
    expect(executed.ok).toBe(true);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("P3 §14.3: a changed real field (gross_price) DOES drift with zero API calls", async () => {
    const create = vi.fn();
    const api = makeApi({ create }, {}, { listAll: vi.fn().mockResolvedValue([]) });
    const ops = createSaleInvoiceOperations(api, createTestRuntimeSafetyContext());
    const prepared = await ops.run({ mode: "prepare", action: "create", payload: { ...DATES, clients_id: 9, items: [{ products_id: 9, custom_title: "Service", amount: 1, unit_net_price: 10 }], gross_price: 100 } });
    if (!prepared.ok || prepared.value.mode !== "prepare") throw new Error("prepare failed");
    const outcome = await ops.run({ mode: "execute", action: "create", planHandle: prepared.value.planHandle, payload: { ...DATES, clients_id: 9, items: [{ products_id: 9, custom_title: "Service", amount: 1, unit_net_price: 10 }], gross_price: 200 } });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.code).toBe("plan_drift");
    expect(create).not.toHaveBeenCalled();
  });

  // ---- P2 §10 — strict calendar-date validation on the read=list date filters.
  it("P2 §10: read=list with a non-existent date_from (2026-02-31) is rejected before the API list call", async () => {
    const list = vi.fn();
    const api = makeApi({ list });
    const ops = createSaleInvoiceOperations(api, createTestRuntimeSafetyContext());
    const outcome = await ops.run({ mode: "read", action: "list", filters: { date_from: "2026-02-31" } });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.code).toBe("invalid_date_filter");
    expect(list).not.toHaveBeenCalled();
  });

  it("P2 §10: recurring EXECUTE with a non-existent date does NOT consume the plan handle (rejected pre-consume)", async () => {
    const source = { id: 1, status: "CONFIRMED", create_date: "2026-01-15", number: "SI-1", client_name: "Acme OU",
      sale_invoice_type: "INVOICE", cl_currencies_id: "EUR", number_prefix: "ARV", items: [{ products_id: 9, custom_title: "svc", amount: 1, unit_net_price: 100, total_net_price: 100 }] };
    const create = vi.fn().mockResolvedValue({ created_object_id: 900 });
    const api = makeApi({ listAll: vi.fn().mockResolvedValue([source]), get: vi.fn().mockResolvedValue(source), create });
    const ops = createSaleInvoiceOperations(api, createTestRuntimeSafetyContext());
    const validParams = { source_month: "2026-01", target_date: "2026-02-01", target_journal_date: "2026-02-01" };
    const prepared = await ops.run({ mode: "prepare", action: "recurring", payload: validParams });
    if (!prepared.ok || prepared.value.mode !== "prepare") throw new Error("prepare failed");
    const handle = prepared.value.planHandle;
    // Execute with a non-existent target_date → rejected on syntax before consume.
    const bad = await ops.run({ mode: "execute", action: "recurring", planHandle: handle, payload: { ...validParams, target_date: "2026-02-31" } });
    expect(bad.ok).toBe(false);
    if (bad.ok) return;
    expect(bad.error.code).toBe("recurring_params_invalid");
    expect(create).not.toHaveBeenCalled();
    // Because the handle was NOT consumed, a correct execute still succeeds.
    const good = await ops.run({ mode: "execute", action: "recurring", planHandle: handle, payload: validParams });
    expect(good.ok).toBe(true);
    expect(create).toHaveBeenCalledTimes(1);
  });
});

describe("SaleInvoiceOperations VAT readback, reference changes and clear errors", () => {
  const draftWithVat = (extra: Record<string, unknown> = {}) => ({
    id: 5, status: "PROJECT", net_price: 2500, vat20_price: 600, gross_price: 3100, bank_ref_number: "1000001",
    items: [{ products_id: 5, custom_title: "Consulting", amount: 1, unit_net_price: 2500, vat_rate: 24, vat_amount: 600 }],
    ...extra,
  });
  const noVatItems = [{ products_id: 5, custom_title: "Consulting", amount: 1, unit_net_price: 2500, vat_rate: 0 }];
  // A VAT number with no stored status: the non-VAT-payer check stays silent, so only vat_replaced is in play.
  const vatReadonly = { getVatInfo: vi.fn().mockResolvedValue({ vat_number: "EE100000009" }) };

  async function prepareAndExecute(ops: ReturnType<typeof createSaleInvoiceOperations>, action: "create" | "update" | "confirm", id: number | undefined, payload?: Record<string, unknown>) {
    const prepared = await ops.run({ mode: "prepare", action, ...(id !== undefined ? { id } : {}), ...(payload ? { payload } : {}) });
    if (!prepared.ok || prepared.value.mode !== "prepare") throw new Error(`prepare failed: ${JSON.stringify(prepared)}`);
    return ops.run({ mode: "execute", action, ...(id !== undefined ? { id } : {}), planHandle: prepared.value.planHandle, ...(payload ? { payload } : {}) });
  }

  it("create: a line sent with vat_rate 0 that reads back with VAT gets vat_check vat_replaced and a warning", async () => {
    const get = vi.fn().mockResolvedValue(draftWithVat({ id: 500 }));
    const ops = createSaleInvoiceOperations(makeApi({ get }, vatReadonly), createTestRuntimeSafetyContext());
    const outcome = await prepareAndExecute(ops, "create", undefined, { clients_id: 3, cl_templates_id: 1, create_date: "2026-11-30", journal_date: "2026-11-30", term_days: 14, items: noVatItems });
    if (!outcome.ok || outcome.value.mode !== "execute") throw new Error("execute failed");
    expect(get).toHaveBeenCalledWith(500);
    expect(outcome.value.vatCheck).toMatchObject({ status: "warning", findings: ["vat_replaced"], invoice_vat: 600 });
    expect(outcome.value.warnings![0]).toContain("e-arveldaja replaced the requested VAT");
  });

  it("update: reports replaced VAT and a changed payment reference", async () => {
    const get = vi.fn()
      .mockResolvedValueOnce(draftWithVat())
      .mockResolvedValueOnce(draftWithVat())
      .mockResolvedValueOnce(draftWithVat({ bank_ref_number: "1000014" }));
    const update = vi.fn().mockResolvedValue({ code: 200, messages: ["Invoice saved."] });
    const ops = createSaleInvoiceOperations(makeApi({ get, update }, vatReadonly), createTestRuntimeSafetyContext());
    const outcome = await prepareAndExecute(ops, "update", 5, { items: noVatItems });
    if (!outcome.ok || outcome.value.mode !== "execute") throw new Error("execute failed");
    expect(update).toHaveBeenCalledTimes(1);
    expect(outcome.value.vatCheck!.findings).toEqual(["vat_replaced"]);
    expect(outcome.value.bankRefNumberChanged).toEqual({ before: "1000001", after: "1000014" });
    expect(outcome.value.warnings).toEqual([
      expect.stringContaining("replaced the requested VAT"),
      expect.stringMatching(/changed from 1000001 to 1000014/),
    ]);
  });

  it("update: an unchanged VAT-free readback adds no warnings", async () => {
    const clean = { id: 5, status: "PROJECT", net_price: 2500, vat20_price: 0, gross_price: 2500, bank_ref_number: "1000001", items: [{ products_id: 5, custom_title: "Consulting", amount: 1, vat_rate: 0, vat_amount: 0 }] };
    const ops = createSaleInvoiceOperations(makeApi({ get: vi.fn().mockResolvedValue(clean) }), createTestRuntimeSafetyContext());
    const outcome = await prepareAndExecute(ops, "update", 5, { items: noVatItems });
    if (!outcome.ok || outcome.value.mode !== "execute") throw new Error("execute failed");
    expect(outcome.value.vatCheck).toMatchObject({ status: "ok", findings: [] });
    expect(outcome.value.warnings).toBeUndefined();
    expect(outcome.value.bankRefNumberChanged).toBeUndefined();
  });

  it("confirm: warns when confirming changed the payment reference; unchanged stays plain", async () => {
    const before = draftWithVat();
    const get = vi.fn().mockResolvedValueOnce(before).mockResolvedValueOnce(before).mockResolvedValueOnce({ ...before, status: "CONFIRMED", bank_ref_number: "1000027" });
    const confirm = vi.fn().mockResolvedValue({});
    const ops = createSaleInvoiceOperations(makeApi({ get, confirm }), createTestRuntimeSafetyContext());
    const outcome = await prepareAndExecute(ops, "confirm", 5);
    if (!outcome.ok || outcome.value.mode !== "execute") throw new Error("execute failed");
    expect(outcome.value.bankRefNumberChanged).toEqual({ before: "1000001", after: "1000027" });
    expect(outcome.value.warnings![0]).toContain("download the document again");

    const same = createSaleInvoiceOperations(makeApi({ get: vi.fn().mockResolvedValue(before) }), createTestRuntimeSafetyContext());
    const plain = await prepareAndExecute(same, "confirm", 5);
    if (!plain.ok || plain.value.mode !== "execute") throw new Error("execute failed");
    expect(plain.value.warnings).toBeUndefined();
    expect(plain.value.bankRefNumberChanged).toBeUndefined();
  });

  it("a title over 200 characters is refused at prepare (no plan) for create and update", async () => {
    const create = vi.fn();
    const update = vi.fn();
    const ops = createSaleInvoiceOperations(makeApi({ create, update }), createTestRuntimeSafetyContext());
    const longItems = [{ products_id: 5, custom_title: "x".repeat(201), amount: 1 }];
    for (const action of ["create", "update"] as const) {
      const prepared = await ops.run({ mode: "prepare", action, ...(action === "update" ? { id: 5 } : {}), payload: { ...(action === "create" ? DATES : {}), clients_id: 3, items: longItems } });
      expect(prepared.ok).toBe(false);
      if (prepared.ok) throw new Error("plan issued");
      expect(prepared.error.code).toBe("sale_item_title_too_long");
      expect(prepared.error.message).toContain("item 1 custom_title is 201 characters");
    }
    expect(create).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it("read document on an unconfirmed invoice maps the 409 to sale_invoice_not_confirmed; other errors pass through", async () => {
    const getSystemPdf = vi.fn()
      .mockRejectedValueOnce(new HttpError("API error 409", 409, "GET", "/sale_invoices/5/pdf_system", { upstream_detail: "Invoice is not confirmed." }))
      .mockRejectedValueOnce(new HttpError("API error 500", 500, "GET", "/sale_invoices/5/pdf_system"));
    const ops = createSaleInvoiceOperations(makeApi({ getSystemPdf }), createTestRuntimeSafetyContext());
    const outcome = await ops.run({ mode: "read", action: "document", id: 5 });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) throw new Error("unexpected");
    expect(outcome.error.code).toBe("sale_invoice_not_confirmed");
    expect(outcome.error.message).toContain("creates the PDF only after it is confirmed");
    await expect(ops.run({ mode: "read", action: "document", id: 5 })).rejects.toBeInstanceOf(HttpError);
  });
});

describe("SaleInvoiceOperations confirm after an edit (GEAR N01, live 2026-12)", () => {
  const draftRow = () => ({ id: 5, status: "PROJECT", clients_id: 3, net_price: 100, gross_price: 100, items: [{ products_id: 1, custom_title: "Old line", amount: 1, unit_net_price: 100 }] });
  async function plans(api: ApiContext) {
    const ops = createSaleInvoiceOperations(api, createTestRuntimeSafetyContext());
    const update = { action: "update" as const, id: 5, payload: { notes: "new text" } };
    const pu = await ops.run({ ...update, mode: "prepare" });
    const pc = await ops.run({ mode: "prepare", action: "confirm", id: 5 });
    if (!pu.ok || pu.value.mode !== "prepare" || !pc.ok || pc.value.mode !== "prepare") throw new Error("prepare failed");
    return { ops, update: { ...update, mode: "execute" as const, planHandle: pu.value.planHandle }, confirm: { mode: "execute" as const, action: "confirm" as const, id: 5, planHandle: pc.value.planHandle } };
  }

  it("a failed update refuses the confirm plan reviewed before it; a fresh prepare confirms", async () => {
    const update = vi.fn().mockRejectedValue(new HttpError("API error 409", 409, "PATCH", "/sale_invoices/5"));
    const confirm = vi.fn().mockResolvedValue({});
    const api = makeApi({ get: vi.fn(async () => draftRow()), update, confirm });
    const { ops, update: u, confirm: c } = await plans(api);
    await expect(ops.run(u)).rejects.toBeInstanceOf(HttpError);
    const outcome = await ops.run(c);
    expect(outcome).toMatchObject({ ok: false, error: { code: "plan_drift" } });
    if (outcome.ok) throw new Error("confirmed");
    expect(outcome.error.message).toContain("Prepare the confirmation again");
    expect(confirm).not.toHaveBeenCalled();
    const again = await ops.run({ mode: "prepare", action: "confirm", id: 5 });
    if (!again.ok || again.value.mode !== "prepare") throw new Error("prepare failed");
    expect((await ops.run({ mode: "execute", action: "confirm", id: 5, planHandle: again.value.planHandle })).ok).toBe(true);
    expect(confirm).toHaveBeenCalledExactlyOnceWith(5, { beforeSend: expect.any(Function) });
  });

  it("an unknown-outcome update refuses the confirm", async () => {
    const update = vi.fn().mockRejectedValue(new HttpError("lost", "network", "PATCH", "/sale_invoices/5"));
    const confirm = vi.fn().mockResolvedValue({});
    const { ops, update: u, confirm: c } = await plans(makeApi({ get: vi.fn(async () => draftRow()), update, confirm }));
    expect(await ops.run(u)).toMatchObject({ ok: false, error: { code: "mutation_indeterminate" } });
    const outcome = await ops.run(c);
    expect(outcome).toMatchObject({ ok: false, error: { code: "plan_drift" } });
    expect(confirm).not.toHaveBeenCalled();
  });

  it("update and confirm executed together: the confirm waits for the update and is refused when it fails", async () => {
    let reject!: (error: unknown) => void;
    const update = vi.fn(() => new Promise((_resolve, rejectUpdate) => { reject = rejectUpdate; }));
    const confirm = vi.fn().mockResolvedValue({});
    const { ops, update: u, confirm: c } = await plans(makeApi({ get: vi.fn(async () => draftRow()), update, confirm }));
    const updating = ops.run(u);
    const confirming = ops.run(c);
    await vi.waitFor(() => expect(update).toHaveBeenCalled());
    expect(confirm).not.toHaveBeenCalled();
    reject(new HttpError("API error 409", 409, "PATCH", "/sale_invoices/5"));
    await expect(updating).rejects.toBeInstanceOf(HttpError);
    expect(await confirming).toMatchObject({ ok: false, error: { code: "plan_drift" } });
    expect(confirm).not.toHaveBeenCalled();
  });

  it("an applied update after the confirm review refuses that confirm plan (owner has not seen the result)", async () => {
    const confirm = vi.fn().mockResolvedValue({});
    const { ops, update: u, confirm: c } = await plans(makeApi({ get: vi.fn(async () => draftRow()), confirm }));
    expect((await ops.run(u)).ok).toBe(true);
    expect(await ops.run(c)).toMatchObject({ ok: false, error: { code: "plan_drift" } });
    expect(confirm).not.toHaveBeenCalled();
  });

  it.each([{ status: "CONFIRMED" }, { status: undefined }, { id: 6 }, { id: undefined }, { is_deleted: true }, { items: [] }, { items: undefined }])(
    "does not prepare confirmation without a matching PROJECT draft (%j)", async change => {
      const get = vi.fn(async () => ({ ...draftRow(), ...change }));
      const ops = createSaleInvoiceOperations(makeApi({ get }), createTestRuntimeSafetyContext());
      expect(await ops.run({ mode: "prepare", action: "confirm", id: 5 })).toMatchObject({
        ok: false, error: { code: "invoice_snapshot_unavailable" },
      });
    });

  it("a review read that spans a failed edit issues no usable plan", async () => {
    const get = vi.fn(async () => draftRow());
    const update = vi.fn().mockRejectedValue(new HttpError("API error 409", 409, "PATCH", "/sale_invoices/5"));
    const { ops, update: u } = await plans(makeApi({ get, update }));
    let finish!: () => void;
    get.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(draftRow()); }));
    const reviewing = ops.run({ mode: "prepare", action: "confirm", id: 5 });
    await expect(ops.run(u)).rejects.toBeInstanceOf(HttpError);
    finish();
    expect(await reviewing).toMatchObject({ ok: false, error: { code: "invoice_snapshot_unavailable" } });
  });

  it("an update while registration waits for dispatch stops the send as plan drift", async () => {
    const register = vi.fn();
    let dispatch!: () => void;
    const confirm = vi.fn(async (_id: number, options: { beforeSend: () => void }) => {
      await new Promise<void>(resolve => { dispatch = resolve; });
      options.beforeSend();
      return register();
    });
    const { ops, update: u, confirm: c } = await plans(makeApi({ get: vi.fn(async () => draftRow()), confirm }));
    const confirming = ops.run(c);
    await vi.waitFor(() => expect(confirm).toHaveBeenCalled());
    const updating = ops.run(u);
    dispatch();
    expect(await confirming).toMatchObject({ ok: false, error: { code: "plan_drift" } });
    expect(register).not.toHaveBeenCalled();
    expect((await updating).ok).toBe(true);
  });

  it("a never-edited draft confirms (control)", async () => {
    const confirm = vi.fn().mockResolvedValue({});
    const ops = createSaleInvoiceOperations(makeApi({ get: vi.fn(async () => draftRow()), confirm }), createTestRuntimeSafetyContext());
    const p = await ops.run({ mode: "prepare", action: "confirm", id: 5 });
    if (!p.ok || p.value.mode !== "prepare") throw new Error("prepare failed");
    expect((await ops.run({ mode: "execute", action: "confirm", id: 5, planHandle: p.value.planHandle })).ok).toBe(true);
    expect(confirm).toHaveBeenCalledExactlyOnceWith(5, { beforeSend: expect.any(Function) });
  });
});
