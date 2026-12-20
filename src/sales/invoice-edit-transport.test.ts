import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestRuntimeSafetyContext } from "../__fixtures__/runtime-safety.js";
import { parseToolPayload } from "../__fixtures__/mcp-response.js";
import { resetAuthBrakes } from "../api-health.js";
import { SaleInvoicesApi } from "../api/sale-invoices.api.js";
import { HttpClient } from "../http-client.js";
import { registerSaleInvoiceTools } from "../tools/crud/sale-invoices.js";
import {
  resetSaleInvoiceEditStateForTests,
  runTrackedSaleInvoiceEdit,
  saleInvoiceConfirmRefusal,
  saleInvoiceEditClock,
} from "./invoice-edit-state.js";
import { withSaleInvoiceLock } from "./invoice-lock.js";

vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));

// Astra review 2 of fb8e66a8, finding 1: the registration PATCH waits for the
// client's 100 ms request spacing (or a 429 retry delay) after the last check.
// An edit admitted during that wait must stop the registration before it is sent.

const CONFIG = { apiKeyId: "transport-id", apiPublicValue: "transport-public", apiPassword: "transport-secret", baseUrl: "https://demo-rmp-api.rik.ee/v1" };
const DRAFT = {
  id: 7, status: "PROJECT", sale_invoice_type: "INVOICE", cl_templates_id: 1, clients_id: 3, cl_countries_id: "EST",
  number_suffix: "", create_date: "2026-11-30", journal_date: "2026-11-30", term_days: 14, cl_currencies_id: "EUR",
  net_price: 2500, vat20_price: 0, gross_price: 2500, bank_ref_number: "1000001", show_client_balance: false,
  items: [{ products_id: 5, custom_title: "Consulting", amount: 1, unit_net_price: 2500, vat_rate: 0, vat_amount: 0 }],
};
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
const realTurn = () => new Promise<void>(resolve => setImmediate(resolve));

/** Let every queued request finish (fake timers and real I/O turns). */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) { await vi.runAllTimersAsync(); await realTurn(); }
}

async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 500 && !condition(); i++) await realTurn();
  expect(condition()).toBe(true);
}

function setup(registerAnswers: Response[] = []) {
  const requests: Array<{ method: string; path: string }> = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(url)).pathname.replace(/^\/v1/, "");
    const method = init?.method ?? "GET";
    requests.push({ method, path });
    if (path === "/sale_invoices/7/register") return registerAnswers.shift() ?? json({ code: 0, messages: [] });
    if (method === "GET" && path === "/sale_invoices/7") return json(DRAFT);
    return json({ code: 0, messages: ["Invoice saved."] });
  }));
  const saleInvoices = new SaleInvoicesApi(new HttpClient(CONFIG));
  const confirmSpy = vi.spyOn(saleInvoices, "confirm");
  const api = {
    readonly: {
      getAccounts: vi.fn().mockResolvedValue([]),
      getAccountDimensions: vi.fn().mockResolvedValue([]),
      getVatInfo: vi.fn().mockResolvedValue({ vat_number: "EE100000009" }),
    },
    saleInvoices,
  };
  const server = { registerTool: vi.fn() };
  registerSaleInvoiceTools(server as never, api as never, createTestRuntimeSafetyContext());
  const handler = (name: string) =>
    server.registerTool.mock.calls.find(([registered]) => registered === name)![2] as
      (args: Record<string, unknown>) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>;
  const registers = () => requests.filter(request => request.path === "/sale_invoices/7/register").length;
  return { handler, confirmSpy, registers, requests };
}

describe("sale invoice registration re-checks edits right before it is sent", () => {
  beforeEach(() => {
    resetSaleInvoiceEditStateForTests();
    resetAuthBrakes();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("an edit admitted during the request-spacing wait stops the registration: nothing is sent", async () => {
    const { handler, confirmSpy, registers } = setup();
    const confirming = handler("confirm_sale_invoice")({ id: 7 });
    // The fresh GET has gone out; the registration now waits ~100 ms for its turn.
    await until(() => confirmSpy.mock.calls.length === 1);
    expect(registers()).toBe(0);
    const updating = handler("update_sale_invoice")({ id: 7, data: { notes: "late edit" } });
    await settle();
    const refused = parseToolPayload<{ category?: string; mutation_occurred?: boolean }>((await confirming).content[0]!.text);
    expect(refused).toMatchObject({ category: "sale_invoice_edit_pending", mutation_occurred: false });
    expect(registers()).toBe(0);
    expect((await updating).isError).toBeUndefined();
    expect(registers()).toBe(0);
  });

  it("an edit admitted during a 429 retry delay stops the retry: only the rate-limited attempt was sent", async () => {
    const { handler, confirmSpy, registers } = setup([json({ messages: ["rate limited"] }, 429)]);
    const confirming = handler("confirm_sale_invoice")({ id: 7 });
    await until(() => confirmSpy.mock.calls.length === 1);
    await vi.advanceTimersByTimeAsync(150);
    await until(() => registers() === 1);
    const updating = handler("update_sale_invoice")({ id: 7, data: { notes: "late edit" } });
    await settle();
    const refused = parseToolPayload<{ category?: string }>((await confirming).content[0]!.text);
    expect(refused.category).toBe("sale_invoice_edit_pending");
    expect(registers()).toBe(1);
    await updating;
    expect(registers()).toBe(1);
  });

  it("without an edit the registration is sent once after the wait (control)", async () => {
    const { handler, registers } = setup();
    const confirming = handler("confirm_sale_invoice")({ id: 7 });
    await settle();
    expect(parseToolPayload<{ ok?: boolean; action?: string }>((await confirming).content[0]!.text)).toMatchObject({ ok: true, action: "confirmed" });
    expect(registers()).toBe(1);
  });
});

describe("sale invoice lock and edit ownership end when the call settles (Astra review 2, finding 5)", () => {
  beforeEach(() => resetSaleInvoiceEditStateForTests());

  it("a detached promise of a former lock holder queues behind the current holder", async () => {
    const order: string[] = [];
    let startChild!: () => void;
    const childMayRun = new Promise<void>(resolve => { startChild = resolve; });
    let child!: Promise<void>;
    await withSaleInvoiceLock(7, async () => {
      child = (async () => {
        await childMayRun;
        await withSaleInvoiceLock(7, async () => { order.push("child"); });
      })();
    });
    let releaseCurrent!: () => void;
    const current = withSaleInvoiceLock(7, () => new Promise<void>(resolve => { releaseCurrent = () => { order.push("current"); resolve(); }; }));
    await until(() => releaseCurrent !== undefined);
    startChild();
    for (let i = 0; i < 10; i++) await realTurn();
    expect(order).toEqual([]);
    releaseCurrent();
    await current;
    await child;
    expect(order).toEqual(["current", "child"]);
  });

  it("a failing edit a settled edit left running is tracked as its own edit, not reported to the spent ticket", async () => {
    const scope = { server: "s", connection: "s|c" };
    const tracked = { admission: scope, resolve: async () => scope };
    let startChild!: () => void;
    const childMayRun = new Promise<void>(resolve => { startChild = resolve; });
    let child!: Promise<unknown>;
    await runTrackedSaleInvoiceEdit(7, tracked, async () => {
      child = (async () => {
        await childMayRun;
        return runTrackedSaleInvoiceEdit(7, tracked, async () => "refused", () => "failed");
      })();
      return "saved";
    }, () => "applied");
    startChild();
    await child;
    expect(saleInvoiceConfirmRefusal(7, scope, saleInvoiceEditClock(), "Re-read")?.code).toBe("sale_invoice_edit_not_applied");
  });
});
