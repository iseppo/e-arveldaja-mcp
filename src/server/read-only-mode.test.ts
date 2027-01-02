import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, expect, it, vi } from "vitest";
import { TOOL_SURFACE_SETUP_INFO } from "../__fixtures__/tool-surface.js";
import { clearRuntimeCaches } from "../cache-control.js";
import { getBaseUrlForServer, type NamedConfig } from "../config.js";
import type { ToolProfile } from "../tool-profile.js";
import { createMcpServer } from "./create-server.js";

const CONFIG: NamedConfig = {
  name: "fixture",
  verifiedCompanyName: "Example Company",
  config: {
    apiKeyId: "fixture",
    apiPublicValue: "fixture-public",
    apiPassword: "synthetic-only",
    baseUrl: getBaseUrlForServer("demo"),
  },
};

async function connect(configs: NamedConfig[], toolProfile: ToolProfile = "full") {
  const { server } = await createMcpServer({
    configs, setupInfo: TOOL_SURFACE_SETUP_INFO, toolProfile, connect: false,
  });
  const client = new Client({ name: "read-only-test", version: "1" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(ct), server.connect(st)]);
  return { client, close: () => Promise.allSettled([client.close(), server.close()]) };
}

afterEach(() => {
  clearRuntimeCaches();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("keeps lookups and reports but refuses direct calls to hidden write tools", async () => {
  vi.stubEnv("EARVELDAJA_READ_ONLY", "1");
  const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
    const path = new URL(url).pathname;
    switch (path) {
      case "/v1/purchase_invoices/23":
        return Response.json({ id: 23, number: "SYN-23", status: "PROJECT" });
      case "/v1/accounts":
      case "/v1/account_dimensions":
      case "/v1/bank_accounts":
        return Response.json([]);
      case "/v1/journals":
        return Response.json({ items: [], total_pages: 1, current_page: 1 });
      case "/v1/invoice_info":
        return Response.json({ invoice_company_name: "Example Company" });
      default:
        throw new Error(`Unexpected request: ${path}`);
    }
  });
  vi.stubGlobal("fetch", fetchMock);
  const { client, close } = await connect([CONFIG]);
  try {
    const { tools } = await client.listTools();
    expect(tools.map(tool => tool.name)).toEqual(expect.arrayContaining([
      "list_purchase_invoices", "get_purchase_invoice", "run_accounting_report",
    ]));
    expect(tools.every(tool => tool.annotations?.readOnlyHint === true)).toBe(true);
    expect(tools.map(tool => tool.name)).not.toContain("clear_cache");
    expect(client.getServerCapabilities()?.prompts).toBeUndefined();
    expect(client.getInstructions()).toContain("Only GET requests");

    const write = await client.callTool({ name: "confirm_purchase_invoice", arguments: { id: 23 } });
    expect(write.isError).toBe(true);
    expect(JSON.stringify(write.content)).toContain("Tool confirm_purchase_invoice not found");
    expect(fetchMock).not.toHaveBeenCalled();

    const report = await client.callTool({
      name: "run_accounting_report",
      arguments: { report: "trial_balance", date_from: "2026-01-01", date_to: "2026-12-31" },
    });
    expect(report.isError, JSON.stringify(report.content)).not.toBe(true);
    const invoice = await client.callTool({ name: "get_purchase_invoice", arguments: { id: 23 } });
    expect(invoice.isError).not.toBe(true);
    expect(JSON.stringify(invoice.content)).toContain("SYN-23");
    expect(fetchMock.mock.calls.map(([url, init]) => `${init?.method} ${new URL(url).pathname}`))
      .toEqual(expect.arrayContaining(["GET /v1/journals", "GET /v1/purchase_invoices/23"]));
    expect(fetchMock.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
  } finally {
    await close();
  }
});

it("intersects with a guided profile without keeping mixed read/write tools", async () => {
  vi.stubEnv("EARVELDAJA_READ_ONLY", "1");
  const { client, close } = await connect([CONFIG], "guided-sales");
  try {
    const { tools } = await client.listTools();
    const names = tools.map(tool => tool.name);
    expect(names).toEqual(expect.arrayContaining([
      "search_accounting_records", "inspect_accounting_record", "run_accounting_report",
    ]));
    expect(names).not.toContain("get_purchase_invoice");
    expect(names).not.toContain("manage_sale_invoice");
  } finally {
    await close();
  }
});

it.each(["standard", "full"] as const)("keeps every ledger lookup on the %s profile", async (profile) => {
  vi.stubEnv("EARVELDAJA_READ_ONLY", "1");
  const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
    const path = new URL(url).pathname;
    if (path === "/v1/invoice_info") return Response.json({ invoice_company_name: "Example Company" });
    if (/\/\d+$/.test(path)) return Response.json({ id: 7, status: "PROJECT", items: [], postings: [] });
    return Response.json({ items: [], total_pages: 1, current_page: 1 });
  });
  vi.stubGlobal("fetch", fetchMock);
  const { client, close } = await connect([CONFIG], profile);
  try {
    for (const [name, path] of [
      ["sale_invoice", "sale_invoices"], ["journal", "journals"], ["transaction", "transactions"],
    ] as const) {
      const list = await client.callTool({ name: `list_${name}s`, arguments: {} });
      expect(list.isError, JSON.stringify(list.content)).not.toBe(true);
      const one = await client.callTool({ name: `get_${name}`, arguments: { id: 7 } });
      expect(one.isError, JSON.stringify(one.content)).not.toBe(true);
      expect(fetchMock.mock.calls.map(([url]) => new URL(url).pathname))
        .toEqual(expect.arrayContaining([`/v1/${path}`, `/v1/${path}/7`]));
    }
    expect(fetchMock.mock.calls.every(([, init]) => (init?.method ?? "GET") === "GET")).toBe(true);
  } finally {
    await close();
  }
});

it("guides an unconfigured read-only server without offering credential import", async () => {
  vi.stubEnv("EARVELDAJA_READ_ONLY", "true");
  const { client, close } = await connect([]);
  try {
    const { tools } = await client.listTools();
    expect(tools.map(tool => tool.name)).not.toContain("import_apikey_credentials");
    const setup = await client.callTool({ name: "get_setup_instructions", arguments: {} });
    const text = JSON.stringify(setup.content);
    expect(setup.isError).not.toBe(true);
    expect(text).toContain("EARVELDAJA_API_KEY_FILE");
    expect(text).toContain("Credential import is disabled in read-only mode");
    expect(text).not.toContain("import_apikey_credentials");
    expect(text).not.toContain("the server will offer to verify");

    const blocked = await client.callTool({ name: "get_purchase_invoice", arguments: { id: 23 } });
    expect(blocked.isError).toBe(true);
    expect(JSON.stringify(blocked.content)).not.toContain("import_apikey_credentials");
  } finally {
    await close();
  }
});

it("fails startup instead of allowing writes on a mistyped read-only flag", async () => {
  vi.stubEnv("EARVELDAJA_READ_ONLY", "treu");
  await expect(createMcpServer({ configs: [], connect: false })).rejects.toThrow("EARVELDAJA_READ_ONLY");
});
