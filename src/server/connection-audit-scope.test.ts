import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, expect, it, vi } from "vitest";
import { useAuditDirectory } from "../__fixtures__/audit-directory.js";
import type { NamedConfig } from "../config.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it.each([false, true])("rejects a stale default audit read after switching companies (switched back: %s)", async switchedBack => {
  vi.stubEnv("EARVELDAJA_DEFAULT_CONNECTION", "");
  // audit-log binds its directory at import time. Keep all logs and label
  // migrations inside the Vitest temporary root, including the first load.
  vi.resetModules();
  useAuditDirectory(mkdtempSync(join(tmpdir(), "audit-scope-")));
  const { logAudit } = await import("../audit-log.js");
  const { createMcpServer } = await import("./create-server.js");
  const { ReferenceDataApi } = await import("../api/readonly.api.js");
  const configs: NamedConfig[] = ["a", "b"].map(name => ({
    name: `audit-scope-${name}`,
    ...(name === "b" ? { verifiedCompanyName: "Synthetic B" } : {}),
    config: { apiKeyId: name, apiPublicValue: `${name}-public`, apiPassword: `${name}-fake`, baseUrl: "https://demo-rmp-api.rik.ee/v1" },
  }));
  let started!: () => void;
  let release!: () => void;
  const lookupStarted = new Promise<void>(resolve => { started = resolve; });
  const paused = new Promise<void>(resolve => { release = resolve; });
  vi.spyOn(ReferenceDataApi.prototype, "getInvoiceInfo").mockImplementation(async () => {
    started();
    await paused;
    return { invoice_company_name: "Synthetic A" };
  });
  const { server } = await createMcpServer({ configs, toolProfile: "full", connect: false });
  const client = new Client({ name: "audit-scope-test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  const read = (connection?: string) => client.callTool({ name: "get_session_log", arguments: { connection } });
  const switchTo = async (index: number) => {
    expect((await client.callTool({ name: "switch_connection", arguments: { index } })).isError).not.toBe(true);
  };
  try {
    for (const { name } of configs) {
      expect(logAudit({
        tool: "create_purchase_invoice", entity_type: "purchase_invoice", entity_id: 1,
        action: "CREATED", summary: `entry-${name}`, details: {},
      }, { connectionName: name })).toBe(true);
    }
    const pending = read();
    await lookupStarted;
    await switchTo(1);
    if (switchedBack) await switchTo(0);
    release();
    const interrupted = await pending;
    expect(interrupted.isError).toBe(true);
    expect(JSON.stringify(interrupted.content)).toContain("ConnectionSwitchInterruptedError");
    expect(JSON.stringify(interrupted.content)).not.toContain("entry-audit-scope");

    const current = switchedBack ? "a" : "b";
    const other = switchedBack ? "b" : "a";
    const normal = await read();
    expect(JSON.stringify(normal.content)).toContain(`entry-audit-scope-${current}`);
    const named = await read(`connection:audit-scope-${other}`);
    expect(JSON.stringify(named.content)).toContain(`entry-audit-scope-${other}`);
  } finally {
    release();
    await Promise.allSettled([client.close(), server.close()]);
  }
});
