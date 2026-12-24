import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "./create-server.js";
import { logAudit } from "../audit-log.js";
import { markShuttingDown, runningInvocations } from "../invocation-stop.js";
import { resetApiCaches } from "../__fixtures__/nondeductible-vat.js";
import type { NamedConfig } from "../config.js";

vi.mock("../audit-log.js", async importOriginal => ({ ...await importOriginal<typeof import("../audit-log.js")>(), logAudit: vi.fn(() => true) }));

const OWN: NamedConfig = {
  name: "own", verifiedCompanyName: "Synthetic Own OÜ",
  config: { apiKeyId: "own-id", apiPublicValue: "own-public", apiPassword: "own-secret", baseUrl: "https://demo-rmp-api.rik.ee/v1" },
};

/** Six draft journals; `hold` runs before each write (or the first journal read) is answered. */
function fakeRik(hold: (request: string) => Promise<void> | void) {
  const registered = new Set<number>();
  const writes: string[] = [];
  const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(url)).pathname.replace(/^\/v1/, "");
    const method = init?.method ?? "GET";
    const ok = (data: unknown) => new Response(JSON.stringify(data), { status: 200, headers: { "content-type": "application/json" } });
    if (method !== "GET") writes.push(`${method} ${path}`);
    await hold(`${method} ${path}`);
    const register = /^\/journals\/(\d+)\/register$/.exec(path);
    if (register) { registered.add(Number(register[1])); return ok({ code: 200, messages: [] }); }
    const journal = /^\/journals\/(\d+)$/.exec(path);
    if (journal) {
      const id = Number(journal[1]);
      return ok({ id, registered: registered.has(id), is_deleted: false, title: `Synthetic ${id}`, effective_date: "2026-12-01", cl_currencies_id: "EUR",
        postings: [{ accounts_id: 4000, type: "D", amount: 10, is_deleted: false }, { accounts_id: 1020, type: "C", amount: 10, is_deleted: false }] });
    }
    if (path === "/accounts") return ok([[1020, "Varad", "Assets"], [4000, "Kulud", "Expenses"]].map(([id, est, eng]) =>
      ({ id, is_deleted: false, is_valid: true, code: String(id), account_type_est: est, account_type_eng: eng, name_est: "x", allows_dimensions: false })));
    if (path === "/invoice_info") return ok({ invoice_company_name: "Synthetic Own OÜ" });
    if (path === "/vat_info") return ok({ vat_number: null });
    return ok(["/journals", "/clients", "/transactions"].includes(path) ? { items: [], current_page: 1, total_pages: 1 } : []);
  });
  vi.stubGlobal("fetch", fetchMock);
  return { writes };
}

async function start() {
  const { server } = await createMcpServer({ configs: [OWN], toolProfile: "full", connect: false });
  const client = new Client({ name: "test", version: "1" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  return client;
}

const stoppedEntries = () => vi.mocked(logAudit).mock.calls.map(call => call[0]).filter(entry => entry.action === "STOPPED");
const settled = () => vi.waitFor(() => expect(runningInvocations().size).toBe(0), { timeout: 10_000 });

beforeEach(() => { vi.mocked(logAudit).mockClear(); resetApiCaches(); });
afterEach(() => { markShuttingDown(false); vi.unstubAllGlobals(); });

describe("stopping a running call", () => {
  const args = { ids: [1, 2, 3, 4, 5, 6], reason: "month end" };

  it("finishes the journal in progress, starts no other, and records the rest", async () => {
    const abort = new AbortController();
    const rik = fakeRik(request => { if (request.startsWith("PATCH")) abort.abort("user pressed stop"); });
    const client = await start();
    await expect(client.callTool({ name: "batch_confirm_journals", arguments: args }, undefined, { signal: abort.signal })).rejects.toThrow();
    await settled();
    expect(rik.writes).toEqual(["PATCH /journals/1/register"]);
    expect(vi.mocked(logAudit).mock.calls.map(call => call[0].action)).toEqual(["CONFIRMED", "STOPPED"]);
    expect(stoppedEntries()[0]).toMatchObject({ tool: "batch_confirm_journals", details: { writes_sent: 1, not_started: "5 journals" } });
    expect(stoppedEntries()[0]!.details).not.toHaveProperty("writes_without_answer");
  });

  it("writes nothing when the call is cancelled while it still reads", async () => {
    const abort = new AbortController();
    const rik = fakeRik(request => { if (request === "GET /journals/1") abort.abort("user pressed stop"); });
    const client = await start();
    await expect(client.callTool({ name: "batch_confirm_journals", arguments: args }, undefined, { signal: abort.signal })).rejects.toThrow();
    await settled();
    expect(rik.writes).toEqual([]);
    expect(vi.mocked(logAudit)).not.toHaveBeenCalled();
  });

  it("stops at the next journal when the server is closing", async () => {
    const rik = fakeRik(request => { if (request.startsWith("PATCH")) markShuttingDown(); });
    const client = await start();
    await client.callTool({ name: "batch_confirm_journals", arguments: args });
    expect(rik.writes).toHaveLength(1);
    expect(stoppedEntries()[0]!.summary).toContain("the server was closing");
  });

  it("does not disturb a call that nobody stopped", async () => {
    const rik = fakeRik(() => undefined);
    const client = await start();
    await client.callTool({ name: "batch_confirm_journals", arguments: args });
    expect(rik.writes).toHaveLength(6);
    expect(stoppedEntries()).toEqual([]);
  });
});
