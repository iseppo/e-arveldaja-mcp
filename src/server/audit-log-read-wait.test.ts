import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAuditDirectory } from "../__fixtures__/audit-directory.js";
import { parseMcpResponse } from "../mcp-json.js";

const NOTICE = "The company name of this connection could not be read from e-arveldaja.";
const MISSING = "entries saved under the company's name may be missing";

/** Lets the in-memory transport and the handlers run without moving the clock. */
const settle = () => vi.advanceTimersByTimeAsync(0);

describe("reading the local logs while e-arveldaja does not answer", () => {
  let logs: string;
  /** The company-name requests; each stays unanswered until `answer` or its signal ends it. */
  let sent: Array<{ url: string; answer: (response: Response) => void }>;
  const open: Array<() => Promise<unknown>> = [];

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    vi.stubEnv("EARVELDAJA_DEFAULT_CONNECTION", "");
    const dir = mkdtempSync(join(tmpdir(), "audit-log-read-wait-"));
    logs = join(dir, "logs");
    useAuditDirectory(dir);
    sent = [];
    vi.stubGlobal("fetch", vi.fn((url: string | URL, init?: RequestInit) => new Promise<Response>((resolve, reject) => {
      // The company-identity lookup of the tools that write.
      if (!String(url).endsWith("/invoice_info")) return resolve(new Response("{}", { status: 404 }));
      sent.push({ url: String(url), answer: resolve });
      init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true });
    })));
  });

  afterEach(async () => {
    for (const close of open.splice(0)) await close();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  /** A server process of its own: audit-log binds its directory and labels at import time. */
  async function start() {
    vi.resetModules();
    const audit = await import("../audit-log.js");
    const { createMcpServer } = await import("./create-server.js");
    const { abortBackgroundRequests } = await import("../invocation-stop.js");
    const { server } = await createMcpServer({
      configs: [{
        name: "env",
        config: { apiKeyId: "a", apiPublicValue: "a-public", apiPassword: "a-fake", baseUrl: "https://demo-rmp-api.rik.ee/v1" },
      }],
      toolProfile: "full",
      connect: false,
    });
    const client = new Client({ name: "audit-log-read-wait", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(b), client.connect(a)]);
    open.push(() => Promise.allSettled([client.close(), server.close()]));
    /** The call's text once it was answered. */
    const call = (name: string, args: Record<string, unknown> = {}) => {
      const state: { text?: string } = {};
      void client.callTool({ name, arguments: args }, undefined, { timeout: 600_000 })
        .then(result => { state.text = (result.content as Array<{ text: string }>)[0]!.text; }, () => undefined);
      return state;
    };
    const write = (summary: string) => expect(audit.logAudit({
      tool: "create_client", action: "CREATED", entity_type: "client", entity_id: 1, summary, details: {},
    })).toBe(true);
    return { audit, call, write, abortBackgroundRequests };
  }

  const company = () => new Response(JSON.stringify({ invoice_company_name: "Synthetic A" }), {
    status: 200, headers: { "content-type": "application/json" },
  });

  it("answers after 10 s with a notice, shares one lookup, and uses its late result", async () => {
    const { audit, call, write } = await start();
    write("entry-before");

    const log = call("get_session_log");
    await vi.advanceTimersByTimeAsync(9_900);
    expect(log.text).toBeUndefined();
    await vi.advanceTimersByTimeAsync(200);
    expect(log.text).toContain("entry-before");
    expect(log.text).toContain(NOTICE);
    expect(log.text).toContain(MISSING);

    // The second reader and the clearing tool join the same lookup.
    const list = call("list_audit_logs");
    const clear = call("clear_session_log");
    await vi.advanceTimersByTimeAsync(10_100);
    expect(parseMcpResponse(list.text!)).toMatchObject({ count: 1, warning: expect.stringContaining(NOTICE) });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(clear.text).toBeUndefined();
    expect(readdirSync(logs).filter(file => file.endsWith(".audit.md"))).toEqual([expect.stringMatching(/^pending-/)]);
    expect(sent.map(request => request.url)).toEqual(["https://demo-rmp-api.rik.ee/v1/invoice_info"]);

    // The late answer names the company; only then is that company's log cleared.
    sent[0]!.answer(company());
    await settle();
    expect(parseMcpResponse(clear.text!)).toMatchObject({ entries_removed: 1 });
    expect(audit.getCurrentAuditLogLabel("env")).toBe("Synthetic A");
    expect(readdirSync(logs).filter(file => file.endsWith(".audit.md"))).toEqual(["Synthetic A.audit.md"]);

    write("entry-after");
    const after = call("get_session_log");
    await settle();
    expect(after.text).toContain("entry-after");
    expect(after.text).not.toContain(NOTICE);
    expect(sent).toHaveLength(1);
  });

  it("gives no notice when an earlier run already tied the connection to the company's log", async () => {
    const first = await start();
    first.write("entry-earlier");
    const named = first.call("get_session_log");
    await settle();
    sent[0]!.answer(company());
    await settle();
    expect(named.text).toContain("entry-earlier");

    const second = await start();
    const log = second.call("get_session_log");
    await vi.advanceTimersByTimeAsync(10_100);
    expect(log.text).toContain("entry-earlier");
    expect(log.text).not.toContain(NOTICE);
  });

  it("says so at once after the lookup was refused, and sends nothing more", async () => {
    const { call } = await start();
    const log = call("get_session_log");
    await vi.advanceTimersByTimeAsync(10_100);
    expect(log.text).toContain(NOTICE);
    sent[0]!.answer(new Response("{}", { status: 401, headers: { "content-type": "application/json" } }));
    await settle();

    const again = call("get_session_log");
    await settle();
    expect(again.text).toContain(NOTICE);
    // Another company's log is not affected by this connection's unknown name.
    const other = call("get_session_log", { connection: "another-company" });
    await settle();
    expect(other.text).toBe("No audit log entries found.");
    expect(sent).toHaveLength(1);
  });

  it.each([["while a request is open", 10_100], ["during the pause before a retry", 60_500]])(
    "leaves nothing running when the server ends %s", async (_when, elapsed) => {
      const { call, abortBackgroundRequests } = await start();
      const log = call("get_session_log");
      await vi.advanceTimersByTimeAsync(elapsed);
      expect(log.text).toContain(NOTICE);
      expect(vi.getTimerCount()).toBeGreaterThan(0);

      abortBackgroundRequests();
      await settle();
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sent).toHaveLength(1);
    });
});
