import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "./create-server.js";
import { recordAuthenticatedSuccess } from "../api-health.js";
import { buildConnectionFingerprint } from "../connection-fingerprint.js";

describe("check_foreign_tax_credit over MCP", () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

  it("sends no request and stores nothing, also on an authenticated connection", async () => {
    const dir = mkdtempSync(join(tmpdir(), "foreign-tax-credit-"));
    vi.stubEnv("EARVELDAJA_CONFIG_DIR", dir);
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ invoice_company_name: "Synthetic Own OÜ", vat_number: null }), {
      status: 200, headers: { "content-type": "application/json" },
    }));
    vi.stubGlobal("fetch", fetchMock);
    const config = { apiKeyId: "annex7-id", apiPublicValue: "annex7-public", apiPassword: "annex7-secret", baseUrl: "https://demo-rmp-api.rik.ee/v1" };
    recordAuthenticatedSuccess(buildConnectionFingerprint(config));
    const bootstrap = await createMcpServer({ configs: [{ name: "annex7", config }], toolProfile: "standard", connect: false });
    const client = new Client({ name: "foreign-tax-credit-test", version: "1" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([bootstrap.server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const before = readdirSync(dir, { recursive: true });
      const response = await client.callTool({ name: "check_foreign_tax_credit", arguments: {
        rows: [{ reference: "R", kind: "dividend", received_on: "2026-03-10", currency: "EUR", gross: 100, withheld_tax: 15 }],
      } });
      expect(response.isError).not.toBe(true);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(readdirSync(dir, { recursive: true })).toEqual(before);
    } finally {
      await Promise.allSettled([client.close(), bootstrap.server.close()]);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
