import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestRuntimeSafetyContext } from "../__fixtures__/runtime-safety.js";
import { parseToolPayload } from "../__fixtures__/mcp-response.js";
import { resetAuthBrakes } from "../api-health.js";
import { SaleInvoicesApi } from "../api/sale-invoices.api.js";
import { HttpClient } from "../http-client.js";
import { registerSaleInvoiceTools, type SaleInvoiceReviewPayload, type SaleInvoiceWritePayload } from "../tools/crud/sale-invoices.js";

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

async function setup(registerAnswers: Response[] = []) {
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
  const reads = () => requests.filter(request => request.method === "GET" && request.path === "/sale_invoices/7").length;
  const read = await handler("get_sale_invoice")({ id: 7 });
  expect(reads()).toBe(1);
  const { draft_fingerprint } = parseToolPayload<SaleInvoiceReviewPayload>(read.content[0]!.text);
  expect(draft_fingerprint).toBeTruthy();
  // Clear the review GET's spacing interval, so the next wait is for the PATCH.
  await vi.advanceTimersByTimeAsync(150);
  const confirm = () => handler("confirm_sale_invoice")({ id: 7, expected_draft_fingerprint: draft_fingerprint });
  return { handler, confirm, confirmSpy, registers, reads };
}

describe("sale invoice registration re-checks edits right before it is sent", () => {
  beforeEach(() => {
    resetAuthBrakes();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("an edit admitted during the request-spacing wait stops the registration: nothing is sent", async () => {
    const { handler, confirm, confirmSpy, registers } = await setup();
    const confirming = confirm();
    // The fresh GET has gone out; the registration now waits ~100 ms for its turn.
    await until(() => confirmSpy.mock.calls.length === 1);
    expect(registers()).toBe(0);
    const updating = handler("update_sale_invoice")({ id: 7, data: { notes: "late edit" } });
    await settle();
    const refused = parseToolPayload<{ category?: string; mutation_occurred?: boolean }>((await confirming).content[0]!.text);
    expect(refused).toMatchObject({ category: "draft_changed", mutation_occurred: false });
    expect(registers()).toBe(0);
    expect((await updating).isError).toBeUndefined();
    expect(registers()).toBe(0);
  });

  it("an edit admitted during a 429 retry delay stops the retry: only the rate-limited attempt was sent", async () => {
    const { handler, confirm, confirmSpy, registers } = await setup([json({ messages: ["rate limited"] }, 429)]);
    const confirming = confirm();
    await until(() => confirmSpy.mock.calls.length === 1);
    await vi.advanceTimersByTimeAsync(150);
    await until(() => registers() === 1);
    const updating = handler("update_sale_invoice")({ id: 7, data: { notes: "late edit" } });
    await settle();
    const refused = parseToolPayload<{ category?: string }>((await confirming).content[0]!.text);
    expect(refused.category).toBe("draft_changed");
    expect(registers()).toBe(1);
    await updating;
    expect(registers()).toBe(1);
  });

  it("without an edit the registration is sent once after the wait (control)", async () => {
    const { confirm, registers, reads } = await setup();
    const confirming = confirm();
    await settle();
    expect(parseToolPayload<SaleInvoiceWritePayload>((await confirming).content[0]!.text)).toMatchObject({ ok: true, action: "confirmed" });
    // Review, final comparison (bypassing the review cache), reference readback.
    expect(reads()).toBe(3);
    expect(registers()).toBe(1);
  });
});
