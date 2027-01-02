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

it.each([true, false])("routes the first call without adopting a former company's bare log (preverified: %s)", async preverified => {
  vi.stubEnv("EARVELDAJA_DEFAULT_CONNECTION", "");
  vi.resetModules();
  useAuditDirectory(mkdtempSync(join(tmpdir(), "audit-reused-name-")));
  const audit = await import("../audit-log.js");
  const { createMcpServer } = await import("./create-server.js");
  const { ReferenceDataApi } = await import("../api/readonly.api.js");
  const lookup = vi.spyOn(ReferenceDataApi.prototype, "getInvoiceInfo").mockResolvedValue({ invoice_company_name: "Synthetic B" });
  const write = (summary: string) => audit.logAudit({
    tool: "create_client", entity_type: "client", entity_id: 1, action: "CREATED", summary, details: {},
  });
  audit.initAuditLog(() => "env");
  expect(write("Company A legacy")).toBe(true);
  const legacy = audit.getAuditLogByLabel("env");
  const configs = [{
    name: "env", verifiedCompanyName: preverified ? "Synthetic B" : null,
    config: { apiKeyId: "b", apiPublicValue: "b-public", apiPassword: "b-fake", baseUrl: "https://demo-rmp-api.rik.ee/v1" },
  }];
  const { server } = await createMcpServer({ configs, toolProfile: "full", connect: false });
  const client = new Client({ name: "audit-reused-name", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  try {
    expect(write("Before first lookup")).toBe(true);
    const read = await client.callTool({ name: "get_session_log", arguments: {} });
    expect(read.isError).not.toBe(true);
    expect(lookup).toHaveBeenCalledTimes(preverified ? 0 : 1);
    expect(write("After first lookup")).toBe(true);
    expect(audit.getCurrentAuditLogLabel("env")).toBe("Synthetic B");
    expect(audit.getAuditLogByLabel("env")).toBe(legacy);
    expect(JSON.stringify(read.content)).not.toContain("Company A legacy");
    const current = audit.getAuditLogByConnection("env");
    expect(current).toContain("Before first lookup");
    expect(current).toContain("After first lookup");
    expect(current).not.toContain("Company A legacy");
    // A filter that matches nothing in the former company's log does not select the present company's.
    expect(audit.logAudit({ tool: "delete_client", entity_type: "client", entity_id: 2, action: "DELETED", summary: "Company B deletion", details: {} })).toBe(true);
    expect(audit.getSessionAuditPage("env").content).toContain("Company A legacy");
    expect(audit.getSessionAuditPage("env", { action: "DELETED" })).toMatchObject({ content: "", matched: 0 });
    expect(audit.getSessionAuditPage("connection:env", { action: "DELETED" }).content).toContain("Company B deletion");
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
  }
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
