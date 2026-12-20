import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "./create-server.js";
import { parseToolPayload } from "../__fixtures__/mcp-response.js";
import { resetApiCaches } from "../__fixtures__/nondeductible-vat.js";
import { resetAuthBrakes } from "../api-health.js";
import { resetSaleInvoiceEditStateForTests } from "../sales/invoice-edit-state.js";
import type { NamedConfig } from "../config.js";

vi.mock("../audit-log.js", async importOriginal => ({ ...await importOriginal<typeof import("../audit-log.js")>(), logAudit: vi.fn() }));

// Astra review 2 of fb8e66a8, finding 2: an edit whose arguments MCP input
// validation rejects never reaches its handler, so the handler cannot record
// it. Strict rejection stays; the server records the edit as not applied, so a
// confirmation of the old content is refused until a fresh read.

const CONFIG: NamedConfig = {
  name: "rejected-edit",
  verifiedCompanyName: "Synthetic Rejected Edit OÜ",
  config: { apiKeyId: "re-id", apiPublicValue: "re-public", apiPassword: "re-secret", baseUrl: "https://demo-rmp-api.rik.ee/v1" },
};
const DRAFT = {
  id: 7, status: "PROJECT", sale_invoice_type: "INVOICE", cl_templates_id: 1, clients_id: 3, cl_countries_id: "EST",
  number_suffix: "", create_date: "2026-11-30", journal_date: "2026-11-30", term_days: 14, cl_currencies_id: "EUR",
  net_price: 2500, vat20_price: 0, gross_price: 2500, bank_ref_number: "1000001", show_client_balance: false,
  items: [{ products_id: 5, custom_title: "Consulting", amount: 1, unit_net_price: 2500, vat_rate: 0, vat_amount: 0 }],
};

function fakeRik(requests: Array<{ method: string; path: string }>) {
  return vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const parsed = new URL(String(url));
    const ok = (data: unknown) => new Response(JSON.stringify(data), { status: 200, headers: { "content-type": "application/json" } });
    if (parsed.hostname !== "demo-rmp-api.rik.ee") return ok([]);
    const path = parsed.pathname.replace(/^\/v1/, "");
    const method = init?.method ?? "GET";
    requests.push({ method, path });
    if (method !== "GET") return ok({ code: 0, messages: [] });
    if (path === "/sale_invoices/7") return ok(DRAFT);
    if (path === "/vat_info") return ok({ vat_number: "EE100000009", tax_refnumber: "10000000" });
    if (path === "/invoice_info") return ok({ invoice_company_name: CONFIG.verifiedCompanyName });
    return ok({ items: [], current_page: 1, total_pages: 1 });
  });
}

async function connect() {
  const bootstrap = await createMcpServer({ configs: [CONFIG], toolProfile: "full", connect: false });
  const client = new Client({ name: "sale-invoice-edit-rejected-test", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([bootstrap.server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, close: () => Promise.allSettled([client.close(), bootstrap.server.close()]) };
}

const textOf = (response: { content?: unknown; [key: string]: unknown }) => (response.content as Array<{ text: string }>)[0]!.text;

describe("a sale-invoice edit rejected by MCP input validation holds the confirmation", () => {
  let requests: Array<{ method: string; path: string }>;
  beforeEach(() => {
    resetSaleInvoiceEditStateForTests();
    resetApiCaches();
    resetAuthBrakes();
    requests = [];
    vi.stubGlobal("fetch", fakeRik(requests));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  const registers = () => requests.filter(request => request.path === "/sale_invoices/7/register").length;

  it("update_sale_invoice with data as an array: rejected strictly, then confirm_sale_invoice is refused until a fresh read", async () => {
    const { client, close } = await connect();
    try {
      const rejected = await client.callTool({ name: "update_sale_invoice", arguments: { id: 7, data: [] } });
      expect(rejected.isError).toBe(true);
      expect(textOf(rejected)).toContain("Input validation error");
      expect(requests.filter(request => request.method !== "GET")).toEqual([]);
      const refused = await client.callTool({ name: "confirm_sale_invoice", arguments: { id: 7 } });
      expect(parseToolPayload<{ category?: string }>(textOf(refused)).category).toBe("sale_invoice_edit_not_applied");
      expect(registers()).toBe(0);
      await client.callTool({ name: "get_sale_invoice", arguments: { id: 7 } });
      const confirmed = await client.callTool({ name: "confirm_sale_invoice", arguments: { id: 7 } });
      expect(confirmed.isError ?? false).toBe(false);
      expect(registers()).toBe(1);
    } finally {
      await close();
    }
  });

  it("manage_sale_invoice execute update with payload as an array: the reviewed confirmation registers nothing", async () => {
    const { client, close } = await connect();
    try {
      const prepared = parseToolPayload<{ plan_handle?: string }>(textOf(
        await client.callTool({ name: "manage_sale_invoice", arguments: { mode: "prepare", action: "confirm", id: 7 } })));
      expect(prepared.plan_handle).toEqual(expect.any(String));
      const rejected = await client.callTool({
        name: "manage_sale_invoice",
        arguments: { mode: "execute", action: "update", id: 7, payload: [], plan_handle: "stale-update-handle" },
      });
      expect(rejected.isError).toBe(true);
      expect(textOf(rejected)).toContain("Input validation error");
      const refused = await client.callTool({
        name: "manage_sale_invoice",
        arguments: { mode: "execute", action: "confirm", id: 7, plan_handle: prepared.plan_handle },
      });
      expect(refused.isError).toBe(true);
      expect(textOf(refused)).toContain("sale_invoice_edit_not_applied");
      expect(registers()).toBe(0);
    } finally {
      await close();
    }
  });

  it("a rejected call that names another connection, or no clear invoice id, records nothing (control)", async () => {
    const { client, close } = await connect();
    try {
      expect((await client.callTool({ name: "update_sale_invoice", arguments: { id: 7, data: [], connection: "someone-else" } })).isError).toBe(true);
      expect((await client.callTool({ name: "update_sale_invoice", arguments: { id: "seven", data: [] } })).isError).toBe(true);
      const confirmed = await client.callTool({ name: "confirm_sale_invoice", arguments: { id: 7 } });
      expect(confirmed.isError ?? false).toBe(false);
      expect(registers()).toBe(1);
    } finally {
      await close();
    }
  });
});
