import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, expect, it, vi } from "vitest";
import { useAuditDirectory } from "../__fixtures__/audit-directory.js";

afterEach(() => vi.restoreAllMocks());

/** Writes one entry per summary, oldest first, and returns what get_session_log shows. */
async function sessionLog(summaries: string[], args: Record<string, unknown> = {}): Promise<string> {
  // audit-log binds its directory at import time.
  vi.resetModules();
  const dir = mkdtempSync(join(tmpdir(), "session-log-"));
  useAuditDirectory(dir);
  const { logAudit } = await import("../audit-log.js");
  const { createMcpServer } = await import("./create-server.js");
  const { server } = await createMcpServer({ configs: [], toolProfile: "full", connect: false });
  const client = new Client({ name: "session-log-test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  try {
    for (const summary of summaries) {
      expect(logAudit({ tool: "create_client", action: "CREATED", entity_type: "client", entity_id: 1, summary, details: {} })).toBe(true);
    }
    if (args.connection === "broken") mkdirSync(join(dir,"logs","broken.audit.md"), {recursive:true});
    const result = await client.callTool({ name: "get_session_log", arguments: args });
    if (args.connection === "broken") expect(result.isError).toBe(true);
    return (result.content as Array<{ text: string }>)[0]!.text;
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
  }
}
const entry = (i: number, size = 700) => `entry-${i}-end ${"x".repeat(size)}`;
const shownEntries = (text: string) => [...text.matchAll(/entry-(\d+)-end/g)].map(match => Number(match[1]));

it("points to a separate file after label repair without mixing histories or modifying either file", async () => {
  vi.resetModules();
  const dir = mkdtempSync(join(tmpdir(), "session-log-repair-"));
  useAuditDirectory(dir);
  const audit = await import("../audit-log.js");
  const { createMcpServer } = await import("./create-server.js");
  const { server } = await createMcpServer({ configs: [], toolProfile: "full", connect: false });
  const client = new Client({ name: "session-log-repair-test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  const read = async (args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name: "get_session_log", arguments: args });
    expect(result.isError).not.toBe(true);
    return (result.content as Array<{ text: string }>)[0]!.text;
  };
  const init = () => audit.initAuditLog(() => "env", { env: "private-fingerprint", other: "other-fingerprint" });
  const write = (summary: string) => expect(audit.logAudit({
    tool: "create_client", action: "CREATED", entity_type: "client", entity_id: 1, summary, details: {},
  })).toBe(true);
  try {
    init();
    audit.setAuditLogLabel("env", "Acme");
    audit.setAuditLogLabel("other", "Other");
    write("Before repair");
    const path = join(dir, "logs", ".audit-labels.json");
    const bindings = readFileSync(path);
    writeFileSync(path, "{");
    init();
    write("During outage");
    const pending = audit.getCurrentAuditLogLabel("env");
    expect(pending).toMatch(/^pending-[a-f0-9]{24}$/);
    writeFileSync(path, bindings);
    const before = audit.listAuditLogs();
    for (const args of [{}, { connection: "connection:env" }, { connection: "Acme" }]) {
      const text = await read(args);
      expect(text).toContain("Before repair");
      expect(text).not.toContain("During outage");
      expect(text).not.toContain("private-fingerprint");
      expect(text).toContain(`connection="${pending}"`);
      expect(text.indexOf("Separate audit file")).toBeGreaterThan(text.indexOf("UNTRUSTED_OCR_END"));
    }
    expect(await read({ action: "DELETED" })).toContain(`${pending}.audit.md`);
    expect(await read({ connection: "connection:other" })).not.toContain(pending);
    const separate = await read({ connection: pending });
    expect(separate).toContain("During outage");
    expect(separate).not.toContain("Separate audit file");
    expect(audit.listAuditLogs()).toEqual(before);
    expect(readFileSync(path)).toEqual(bindings);
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
  }
});

it("a long log shows its newest entries, oldest first, and says that older ones were left out", async () => {
  const text = await sessionLog(Array.from({ length: 60 }, (_, i) => entry(i + 1)));
  const shown = shownEntries(text);
  expect(shown.length).toBeGreaterThan(10);
  expect(shown.length).toBeLessThan(60);
  expect(shown).toEqual(Array.from({ length: shown.length }, (_, i) => 60 - shown.length + 1 + i));
  expect(text).toContain(`only the newest ${shown.length} of 60 entries are shown, ${60 - shown.length} older left out`);
  // The notice is ours, so it stands outside the untrusted-text delimiters.
  expect(text).toContain("UNTRUSTED_OCR_END");
  expect(text.lastIndexOf("[audit log shortened")).toBeGreaterThan(text.lastIndexOf("UNTRUSTED_OCR_END"));
});

it("a log that fits is shown whole, without a notice", async () => {
  const text = await sessionLog([entry(1), entry(2), entry(3)]);
  expect(shownEntries(text)).toEqual([1, 2, 3]);
  expect(text).not.toContain("audit log shortened");
});

it("a limit still selects the newest entries", async () => {
  const text = await sessionLog([entry(1), entry(2), entry(3)], { limit: 2 });
  expect(shownEntries(text)).toEqual([2, 3]);
  expect(text).toContain("only the newest 2 of 3 entries are shown, 1 older left out");
});

it("reports all matches before both the default and text limits", async () => {
  const text = await sessionLog(Array.from({ length: 150 }, (_, i) => entry(i + 1, 0)));
  const count = shownEntries(text).length;
  expect(count).toBeLessThanOrEqual(100);
  expect(text).toContain(`only the newest ${count} of 150 entries are shown, ${150-count} older left out`);
});

it("reports a read failure instead of an empty log", async () => {
  const text = await sessionLog([], {connection:"broken"});
  expect(text).toContain("audit_log_unreadable");
  expect(text).not.toContain("broken.audit.md");
});

it("a newest entry longer than the cap is still returned, for the caller to cut (written before entries were bounded)", async () => {
  const { newestAuditEntries } = await import("../audit-log.js");
  const section = (i: number, size: number) =>
    `### 2026-01-0${i} 10:00:00 — CREATED\n<!-- audit:${JSON.stringify({ t: "x", a: "CREATED", e: "client" })} -->\n${entry(i, size)}\n---\n\n`;
  const content = section(1, 100) + section(2, 25_000);
  const newest = newestAuditEntries(content, 20_000);
  expect(newest).toEqual({ text: section(2, 25_000), shown: 1, omitted: 1 });
  expect(newestAuditEntries(content, 30_000)).toEqual({ text: content, shown: 2, omitted: 0 });
});
