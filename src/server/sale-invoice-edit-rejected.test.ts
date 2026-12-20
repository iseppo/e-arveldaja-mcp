import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "./create-server.js";
import { parseToolPayload } from "../__fixtures__/mcp-response.js";
import { resetApiCaches } from "../__fixtures__/nondeductible-vat.js";
import { resetAuthBrakes } from "../api-health.js";
import { SaleInvoicesApi } from "../api/sale-invoices.api.js";
import { HttpError } from "../http-client.js";
import * as identity from "../company-identity.js";
import type { SaleInvoiceReviewPayload } from "../tools/crud/sale-invoices.js";
import type { NamedConfig } from "../config.js";

vi.mock("../audit-log.js", async importOriginal => ({ ...await importOriginal<typeof import("../audit-log.js")>(), logAudit: vi.fn() }));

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

async function review(client: Client) {
  const result = await client.callTool({ name: "get_sale_invoice", arguments: { id: 7 } });
  const { draft_fingerprint } = parseToolPayload<SaleInvoiceReviewPayload>(textOf(result));
  expect(draft_fingerprint).toBeTruthy();
  return { id: 7, expected_draft_fingerprint: draft_fingerprint };
}

describe("MCP sale invoice reviews", () => {
  let requests: Array<{ method: string; path: string }>;
  beforeEach(() => {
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

  it.each([7, "007"])("strict rejection of edit %s revokes a real review, even for an unchanged draft", async id => {
    const { client, close } = await connect();
    try {
      const old = await review(client);
      const rejected = await client.callTool({ name: "update_sale_invoice", arguments: { id, data: [] } });
      expect(rejected.isError).toBe(true);
      expect(textOf(rejected)).toContain("Input validation error");
      expect(requests.filter(request => request.method !== "GET")).toEqual([]);
      const refused = await client.callTool({ name: "confirm_sale_invoice", arguments: old });
      expect(textOf(refused)).toContain("draft_changed");
      expect(registers()).toBe(0);
      const confirmed = await client.callTool({ name: "confirm_sale_invoice", arguments: await review(client) });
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
      expect(textOf(refused)).toContain("plan_drift");
      expect(registers()).toBe(0);
    } finally {
      await close();
    }
  });

  it("a late 409 and a queued success cannot undo a third, rejected edit", async () => {
    const { client, close } = await connect();
    let release!: () => void;
    const waiting = new Promise<void>(resolve => { release = resolve; });
    const update = vi.spyOn(SaleInvoicesApi.prototype, "update").mockImplementationOnce(async () => {
      await waiting;
      throw new HttpError("API error 409", 409, "PATCH", "/sale_invoices/7");
    });
    try {
      const old = await review(client);
      const first = client.callTool({ name: "update_sale_invoice", arguments: { id: 7, data: { notes: "first" } } });
      await vi.waitFor(() => expect(update).toHaveBeenCalledOnce());
      const second = client.callTool({ name: "update_sale_invoice", arguments: { id: 7, data: { term_days: 14 } } });
      const third = await client.callTool({ name: "update_sale_invoice", arguments: { id: 7, data: [] } });
      expect(textOf(third)).toContain("Input validation error");
      release();
      expect((await first).isError).toBe(true);
      expect((await second).isError).not.toBe(true);
      expect(update).toHaveBeenCalledTimes(2);
      const refused = await client.callTool({ name: "confirm_sale_invoice", arguments: old });
      expect(textOf(refused)).toContain("draft_changed");
      expect(registers()).toBe(0);
    } finally {
      release();
      await close();
    }
  });

  it("requires the review argument even when there has been no edit", async () => {
    const { client, close } = await connect();
    try {
      const result = await client.callTool({ name: "confirm_sale_invoice", arguments: { id: 7 } });
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("expected_draft_fingerprint");
      expect(registers()).toBe(0);
    } finally {
      await close();
    }
  });

  it("an edit waiting on a hidden lookup stops the queued registration and prevents new tokens", async () => {
    const { client, close } = await connect();
    let release!: () => void;
    const waiting = new Promise<void>(resolve => { release = resolve; });
    try {
      const old = await review(client);
      const original = SaleInvoicesApi.prototype.confirm;
      let updating!: ReturnType<Client["callTool"]>;
      let lookupStarted = false;
      vi.spyOn(SaleInvoicesApi.prototype, "confirm").mockImplementationOnce(function (this: SaleInvoicesApi, id, options) {
        const queued = original.call(this, id, options);
        vi.spyOn(identity, "ensureCompanyIdentity").mockImplementationOnce(async () => {
          lookupStarted = true;
          await waiting;
        });
        updating = client.callTool({ name: "update_sale_invoice", arguments: { id, data: { notes: "replacement" } } });
        return queued;
      });
      const result = await client.callTool({ name: "confirm_sale_invoice", arguments: old });
      expect(lookupStarted).toBe(true);
      expect(textOf(result)).toContain("draft_changed");
      const during = await client.callTool({ name: "get_sale_invoice", arguments: { id: 7 } });
      expect(parseToolPayload<SaleInvoiceReviewPayload>(textOf(during)).draft_fingerprint).toBeUndefined();
      release();
      expect((await updating).isError).not.toBe(true);
      expect(registers()).toBe(0);
    } finally {
      release();
      await close();
    }
  });
});
