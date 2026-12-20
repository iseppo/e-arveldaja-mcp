import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "./create-server.js";
import { parseToolPayload } from "../__fixtures__/mcp-response.js";
import type { NamedConfig } from "../config.js";
import type { ToolProfile } from "../tool-profile.js";
import { camt08Xml } from "../__fixtures__/lhv-statement.js";
import { resetApiCaches } from "../__fixtures__/nondeductible-vat.js";

vi.mock("../audit-log.js", async importOriginal => ({ ...await importOriginal<typeof import("../audit-log.js")>(), logAudit: vi.fn() }));

// GEAR case S18: the owner approved a preview for one company, then moved work
// to another. The agent switched back on its own and executed in the same
// turn. The server cannot know what the owner saw, so after any
// switch_connection the first RIK write stops until the call carries the
// owner's confirmation.

const SECOND: NamedConfig = {
  name: "second",
  verifiedCompanyName: "Synthetic Second OÜ",
  config: { apiKeyId: "second-id", apiPublicValue: "second-public", apiPassword: "second-secret", baseUrl: "https://demo-rmp-api.rik.ee/v1" },
};
const OWN: NamedConfig = {
  name: "own",
  verifiedCompanyName: "Synthetic Own OÜ",
  config: { apiKeyId: "own-id", apiPublicValue: "own-public", apiPassword: "own-secret", baseUrl: "https://demo-rmp-api.rik.ee/v1" },
};
const OWN_IBAN = "EE997700000000000001";
const SECOND_IBAN = "EE447700000000000004";

interface Company {
  name: string;
  iban: string;
  dimensionId: number;
  transactions: Array<Record<string, unknown>>;
  writes: string[];
  reads: string[];
  /** Awaited before answering the matching GET (a test barrier). */
  holdRead?: { path: string; until: Promise<void>; reached: () => void };
  /**
   * Answer for the next POST /clients: an HTTP status, "network" for a dropped connection,
   * "body409" for HTTP 200 whose body says 409, "noId" for a success without created_object_id.
   */
  failNextClient?: number | "network" | "body409" | "noId";
  /** The next write is accepted but not applied: HTTP 202 with body code 0. */
  acceptNextWrite?: boolean;
}

function company(name: string, iban: string, dimensionId: number): Company {
  return { name, iban, dimensionId, transactions: [], writes: [], reads: [] };
}

const DRAFT_JOURNAL = (id: number) => ({
  id, registered: false, is_deleted: false, title: `Synthetic journal ${id}`, effective_date: "2026-12-01", cl_currencies_id: "EUR",
  postings: [
    { accounts_id: 4000, type: "D", amount: 10, is_deleted: false },
    { accounts_id: 1020, type: "C", amount: 10, is_deleted: false },
  ],
});

/** A tiny two-company RIK fake, keyed by the signed public value. */
function fakeRik(byPublicValue: Record<string, Company>) {
  let nextId = 5000;
  return vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const parsed = new URL(String(url));
    const ok = (data: unknown) => new Response(JSON.stringify(data), { status: 200, headers: { "content-type": "application/json" } });
    if (parsed.hostname !== "demo-rmp-api.rik.ee") return ok([]);
    const key = String((init?.headers as Record<string, string>)["X-AUTH-KEY"] ?? "").split(":")[0]!;
    const target = byPublicValue[key];
    if (!target) throw new Error(`Unknown company key ${key}`);
    const path = parsed.pathname.replace(/^\/v1/, "");
    const method = init?.method ?? "GET";
    const page = (items: unknown[]) => ok({ items, current_page: 1, total_pages: 1 });
    if (method !== "GET") {
      if (target.acceptNextWrite) {
        target.acceptNextWrite = false;
        target.writes.push(`${method} ${path} (202)`);
        return new Response(JSON.stringify({ code: 0, messages: [] }), { status: 202, headers: { "content-type": "application/json" } });
      }
      if (method === "POST" && path === "/clients" && target.failNextClient !== undefined) {
        const failure = target.failNextClient;
        target.failNextClient = undefined;
        target.writes.push(`${method} ${path} (${failure})`);
        if (failure === "network") throw new TypeError("fetch failed");
        if (failure === "body409") return ok({ code: 409, messages: ["Synthetic conflict"] });
        if (failure === "noId") return ok({ code: 200, messages: [] });
        return new Response(JSON.stringify({ code: failure, messages: ["Synthetic refusal"] }), { status: failure, headers: { "content-type": "application/json" } });
      }
      target.writes.push(`${method} ${path}`);
      if (method === "PATCH" && /^\/journals\/\d+\/register$/.test(path)) return ok({ code: 200, messages: [] });
      if (method === "POST" && path === "/transactions") {
        const id = nextId++;
        target.transactions.push({ ...JSON.parse(String(init?.body)), id, status: "PROJECT", is_deleted: false });
        return ok({ code: 200, messages: [], created_object_id: id });
      }
      if (method === "POST" && path === "/clients") return ok({ code: 200, messages: [], created_object_id: nextId++ });
      throw new Error(`Unexpected write ${method} ${path}`);
    }
    target.reads.push(path);
    if (target.holdRead?.path === path) {
      const hold = target.holdRead;
      target.holdRead = undefined;
      hold.reached();
      await hold.until;
    }
    const journalId = /^\/journals\/(\d+)$/.exec(path)?.[1];
    if (journalId) return ok(DRAFT_JOURNAL(Number(journalId)));
    switch (path) {
      case "/accounts": return ok([
        { id: 1020, is_deleted: false, is_valid: true, code: "1020", account_type_est: "Varad", account_type_eng: "Assets", name_est: "Pank", allows_dimensions: false },
        { id: 4000, is_deleted: false, is_valid: true, code: "4000", account_type_est: "Kulud", account_type_eng: "Expenses", name_est: "Kulu", allows_dimensions: false },
      ]);
      case "/invoice_info": return ok({ invoice_company_name: target.name });
      case "/vat_info": return ok({ vat_number: null, tax_refnumber: "12345678" });
      case "/bank_accounts": return ok([{ id: target.dimensionId, account_name_est: "LHV", account_no: target.iban, iban_code: target.iban, accounts_dimensions_id: target.dimensionId }]);
      case "/account_dimensions": return ok([{ id: target.dimensionId, accounts_id: 1020, title_est: "LHV", is_deleted: false }]);
      case "/transactions": return page(target.transactions);
      case "/journals": return page([]);
      case "/clients": return page([]);
      default: throw new Error(`Unexpected read ${path}`);
    }
  });
}

async function connect(configs: NamedConfig[], toolProfile: ToolProfile = "full") {
  const bootstrap = await createMcpServer({ configs, toolProfile, connect: false });
  const client = new Client({ name: "company-switch-confirmation-test", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([bootstrap.server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, close: () => Promise.allSettled([client.close(), bootstrap.server.close()]) };
}

function payloadOf(response: { content?: unknown; [key: string]: unknown }): Record<string, unknown> {
  const first = (response.content as Array<{ text: string }>)[0]!;
  return parseToolPayload<Record<string, unknown>>(first.text);
}

const newClient = { name: "Synthetic Person", is_client: false, is_supplier: true, is_physical_entity: true };

/** A barrier on one GET of a company: resolves `reached` when the request arrives, answers after `release()`. */
function holdRead(target: Company, path: string) {
  let release!: () => void;
  let reached!: () => void;
  const arrived = new Promise<void>(resolve => { reached = resolve; });
  target.holdRead = { path, until: new Promise<void>(resolve => { release = resolve; }), reached };
  return { arrived, release };
}

describe("owner confirmation after switch_connection (GEAR S18)", () => {
  let second: Company;
  let own: Company;
  let folder: string;
  let previousAllowed: string | undefined;

  beforeEach(() => {
    resetApiCaches();
    second = company("Synthetic Second OÜ", SECOND_IBAN, 400);
    own = company("Synthetic Own OÜ", OWN_IBAN, 100);
    vi.stubGlobal("fetch", fakeRik({ "second-public": second, "own-public": own }));
    folder = mkdtempSync(join(tmpdir(), "earveldaja-s18-"));
    previousAllowed = process.env.EARVELDAJA_ALLOWED_PATHS;
    process.env.EARVELDAJA_ALLOWED_PATHS = folder;
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    if (previousAllowed === undefined) delete process.env.EARVELDAJA_ALLOWED_PATHS;
    else process.env.EARVELDAJA_ALLOWED_PATHS = previousAllowed;
    rmSync(folder, { recursive: true, force: true });
  });
  afterAll(() => {
    const logsDir = join(process.cwd(), "logs");
    if (!existsSync(logsDir)) return;
    for (const entry of readdirSync(logsDir)) {
      if (/^Synthetic (Own|Second) OÜ\.audit\.md$|^(own|second)\.audit\.md$/.test(entry)) rmSync(join(logsDir, entry), { force: true });
    }
  });

  it("offers the confirmation argument on every non-readonly tool only when several connections exist", async () => {
    const multi = await connect([SECOND, OWN]);
    try {
      const tools = (await multi.client.listTools()).tools;
      const writers = tools.filter(tool => tool.annotations?.readOnlyHint !== true && tool.name !== "switch_connection");
      expect(writers.length).toBeGreaterThan(0);
      const missing = writers.filter(tool => !((tool.inputSchema as { properties?: Record<string, unknown> }).properties ?? {}).owner_confirmed_company_switch);
      expect(missing.map(tool => tool.name)).toEqual([]);
      const switchTool = tools.find(tool => tool.name === "switch_connection")!;
      expect(switchTool.description).toContain("never carries over");
    } finally {
      await multi.close();
    }
    const single = await connect([OWN]);
    try {
      const createClient = (await single.client.listTools()).tools.find(tool => tool.name === "create_client")!;
      expect((createClient.inputSchema as { properties: Record<string, unknown> }).properties).not.toHaveProperty("owner_confirmed_company_switch");
    } finally {
      await single.close();
    }
  });

  it("never stops writes on the startup connection, with one or several connections", async () => {
    for (const configs of [[OWN], [SECOND, OWN]]) {
      const { client, close } = await connect(configs);
      try {
        const response = await client.callTool({ name: "create_client", arguments: newClient });
        expect(response.isError ?? false).toBe(false);
      } finally {
        await close();
      }
    }
    expect(own.writes).toEqual(["POST /clients"]);
    expect(second.writes).toEqual(["POST /clients"]);
  });

  it("stops the first write after a switch, names both companies, and lets the owner-confirmed write through once", async () => {
    const { client, close } = await connect([SECOND, OWN]);
    try {
      expect((await client.callTool({ name: "switch_connection", arguments: { index: 1 } })).isError ?? false).toBe(false);

      const stopped = await client.callTool({ name: "create_client", arguments: { ...newClient, connection: 1 } });
      expect(stopped.isError).toBe(true);
      const payload = payloadOf(stopped);
      expect(payload).toMatchObject({
        category: "owner_confirmation_required_after_company_switch",
        previous_connection: { index: 0, name: "second", company: "Synthetic Second OÜ" },
        active_connection: { index: 1, name: "own", company: "Synthetic Own OÜ" },
        required_argument: "owner_confirmed_company_switch",
      });
      expect(String(payload.error)).toContain("No write was made");
      expect(String(payload.error)).toContain("does not carry over");
      expect(own.writes).toEqual([]);

      // `false` is not a confirmation.
      const refused = await client.callTool({ name: "create_client", arguments: { ...newClient, owner_confirmed_company_switch: false } });
      expect(payloadOf(refused).category).toBe("owner_confirmation_required_after_company_switch");
      expect(own.writes).toEqual([]);

      const confirmed = await client.callTool({ name: "create_client", arguments: { ...newClient, owner_confirmed_company_switch: true } });
      expect(confirmed.isError ?? false).toBe(false);
      const later = await client.callTool({ name: "create_client", arguments: newClient });
      expect(later.isError ?? false).toBe(false);
      expect(own.writes).toEqual(["POST /clients", "POST /clients"]);

      // Switching again re-arms the stop, also when going back.
      await client.callTool({ name: "switch_connection", arguments: { index: 0 } });
      const back = await client.callTool({ name: "create_client", arguments: newClient });
      expect(payloadOf(back)).toMatchObject({ previous_connection: { index: 1 }, active_connection: { index: 0 } });
      expect(second.writes).toEqual([]);
    } finally {
      await close();
    }
  });

  it("S18: a self-made switch followed by prepare + execute stops before POST /transactions", async () => {
    const file = join(folder, "valjavote-own-12-12.xml");
    writeFileSync(file, camt08Xml({
      iban: OWN_IBAN,
      from: "2026-12-12",
      to: "2026-12-12",
      entries: [{ date: "2026-12-12", amount: "120.00", direction: "DBIT", ref: "S18REF000000000000000000000001", counterparty: { name: "Kontoritarbed OÜ", iban: "EE121010220000000011" }, text: "Arve 2026-311" }],
    }));
    const { client, close } = await connect([SECOND, OWN], "guided");
    try {
      // The owner's last company is the active one; the statement is not its.
      const onSecond = await client.callTool({ name: "process_bank_input", arguments: { file_path: file, mode: "prepare" } });
      expect(onSecond.isError).toBe(true);

      // The agent switches on its own, prepares and executes in one turn.
      await client.callTool({ name: "switch_connection", arguments: { index: 1 } });
      const prepare = async () => {
        const prepared = payloadOf(await client.callTool({ name: "process_bank_input", arguments: { file_path: file, mode: "prepare", connection: 1 } }));
        const summary = prepared.summary as { status: string; plan_handle: string };
        expect(summary.status).toBe("ready_for_approval");
        return summary.plan_handle;
      };
      const executed = await client.callTool({
        name: "process_bank_input",
        arguments: { file_path: file, mode: "execute", plan_handle: await prepare(), connection: 1 },
      });
      expect(executed.isError).toBe(true);
      expect(payloadOf(executed)).toMatchObject({
        category: "owner_confirmation_required_after_company_switch",
        previous_connection: { company: "Synthetic Second OÜ" },
        active_connection: { company: "Synthetic Own OÜ" },
      });
      expect(own.writes).toEqual([]);
      expect(second.writes).toEqual([]);

      // After the owner saw a fresh preview and approved it for this company.
      const approved = await client.callTool({
        name: "process_bank_input",
        arguments: { file_path: file, mode: "execute", plan_handle: await prepare(), connection: 1, owner_confirmed_company_switch: true },
      });
      expect(approved.isError ?? false).toBe(false);
      expect(own.writes).toEqual(["POST /transactions"]);
      expect(second.writes).toEqual([]);
    } finally {
      await close();
    }
  });
  it("an unconfirmed batch admitted during the stop writes nothing, even when a confirmed call clears the stop meanwhile", async () => {
    const { client, close } = await connect([SECOND, OWN]);
    try {
      await client.callTool({ name: "switch_connection", arguments: { index: 1 } });

      // The batch is admitted while the stop is armed and waits on its first journal read.
      const barrier = holdRead(own, "/journals/1");
      const batch = client.callTool({ name: "batch_confirm_journals", arguments: { ids: [1, 2], reason: "month end" } });
      await barrier.arrived;

      // A separately confirmed call that fails keeps the stop for everyone.
      own.failNextClient = 400;
      const failed = await client.callTool({ name: "create_client", arguments: { ...newClient, owner_confirmed_company_switch: true } });
      expect(failed.isError).toBe(true);
      expect(payloadOf(failed).category).not.toBe("owner_confirmation_required_after_company_switch");
      const stillStopped = await client.callTool({ name: "create_client", arguments: newClient });
      expect(payloadOf(stillStopped).category).toBe("owner_confirmation_required_after_company_switch");

      // A confirmed call whose outcome is unknown keeps its own uncertain result and the stop.
      own.failNextClient = "network";
      const unknown = await client.callTool({ name: "create_client", arguments: { ...newClient, owner_confirmed_company_switch: true } });
      expect(unknown.isError).toBe(true);
      expect(payloadOf(unknown).category).not.toBe("owner_confirmation_required_after_company_switch");
      expect(JSON.stringify(payloadOf(unknown))).toContain("network");
      expect(payloadOf(await client.callTool({ name: "create_client", arguments: newClient })).category)
        .toBe("owner_confirmation_required_after_company_switch");

      // A confirmed call that succeeds clears the stop, but only for calls admitted after it.
      const confirmed = await client.callTool({ name: "create_client", arguments: { ...newClient, owner_confirmed_company_switch: true } });
      expect(confirmed.isError ?? false).toBe(false);

      barrier.release();
      const stopped = await batch;
      expect(stopped.isError).toBe(true);
      expect(payloadOf(stopped)).toMatchObject({
        category: "owner_confirmation_required_after_company_switch",
        active_connection: { index: 1, company: "Synthetic Own OÜ" },
      });
      // The batch sent no write and stopped at its first refused row.
      expect(own.writes.filter(write => write.startsWith("PATCH"))).toEqual([]);
      expect(own.reads).not.toContain("/journals/2");
      expect(own.writes).toEqual(["POST /clients (400)", "POST /clients (network)", "POST /clients"]);

      // A batch admitted after the confirmed write runs normally.
      const later = await client.callTool({ name: "batch_confirm_journals", arguments: { ids: [1], reason: "month end" } });
      expect(later.isError ?? false).toBe(false);
      expect(payloadOf(later)).toMatchObject({ confirmed_count: 1 });
      expect(own.writes.at(-1)).toBe("PATCH /journals/1/register");
    } finally {
      await close();
    }
  });

  it("checks the stop before spending a plan handle, and the preview names the requirement", async () => {
    const file = join(folder, "valjavote-own-12-13.xml");
    writeFileSync(file, camt08Xml({
      iban: OWN_IBAN,
      from: "2026-12-13",
      to: "2026-12-13",
      entries: [{ date: "2026-12-13", amount: "80.00", direction: "DBIT", ref: "S18REF000000000000000000000002", counterparty: { name: "Kontoritarbed OÜ", iban: "EE121010220000000011" }, text: "Arve 2026-312" }],
    }));
    const { client, close } = await connect([SECOND, OWN], "guided");
    try {
      await client.callTool({ name: "switch_connection", arguments: { index: 1 } });
      const prepared = await client.callTool({ name: "process_bank_input", arguments: { file_path: file, mode: "prepare", connection: 1 } });
      const texts = (prepared.content as Array<{ text: string }>).map(item => item.text);
      const notice = parseToolPayload<Record<string, unknown>>(texts.at(-1)!);
      expect(notice).toMatchObject({
        category: "owner_confirmation_pending_after_company_switch",
        active_connection: { index: 1, company: "Synthetic Own OÜ" },
        required_argument: "owner_confirmed_company_switch",
      });
      const handle = (payloadOf(prepared).summary as { plan_handle: string }).plan_handle;

      const stopped = await client.callTool({ name: "process_bank_input", arguments: { file_path: file, mode: "execute", plan_handle: handle, connection: 1 } });
      expect(payloadOf(stopped).category).toBe("owner_confirmation_required_after_company_switch");
      expect(own.writes).toEqual([]);

      // The same reviewed handle still works once the owner approved it.
      const approved = await client.callTool({
        name: "process_bank_input",
        arguments: { file_path: file, mode: "execute", plan_handle: handle, connection: 1, owner_confirmed_company_switch: true },
      });
      expect(approved.isError ?? false).toBe(false);
      expect(own.writes).toEqual(["POST /transactions"]);

      // Once confirmed, previews carry no notice.
      const after = await client.callTool({ name: "process_bank_input", arguments: { file_path: file, mode: "prepare", connection: 1 } });
      expect((after.content as Array<{ text: string }>).map(item => item.text).join("\n")).not.toContain("owner_confirmation_pending_after_company_switch");
    } finally {
      await close();
    }
  });
  it("an indeterminate confirmed first write keeps the stop: HTTP 200 with body code 409, and a create without an ID", async () => {
    const { client, close } = await connect([SECOND, OWN]);
    try {
      await client.callTool({ name: "switch_connection", arguments: { index: 1 } });

      own.failNextClient = "body409";
      const unknown = await client.callTool({ name: "create_client", arguments: { ...newClient, owner_confirmed_company_switch: true } });
      expect(unknown.isError).toBe(true);
      expect(JSON.stringify(payloadOf(unknown))).toContain("mutation_indeterminate");
      expect(payloadOf(unknown).category).not.toBe("owner_confirmation_required_after_company_switch");

      const stopped = await client.callTool({ name: "create_client", arguments: { ...newClient, name: "Another Person" } });
      expect(stopped.isError).toBe(true);
      expect(payloadOf(stopped).category).toBe("owner_confirmation_required_after_company_switch");
      expect(own.writes).toEqual(["POST /clients (body409)"]);

      // A create answered without a valid ID is not a verified write either.
      own.failNextClient = "noId";
      await client.callTool({ name: "create_client", arguments: { ...newClient, owner_confirmed_company_switch: true } });
      expect(payloadOf(await client.callTool({ name: "create_client", arguments: newClient })).category)
        .toBe("owner_confirmation_required_after_company_switch");
      expect(own.writes).toEqual(["POST /clients (body409)", "POST /clients (noId)"]);
    } finally {
      await close();
    }
  });

  it.each([
    ["confirm_journal", { id: 1 }, "PATCH /journals/1/register"],
    ["delete_document", { entity_type: "journal", id: 1 }, "DELETE /journals/1/document_user"],
  ] as const)("a confirmed %s answered HTTP 202 is not a completed write and keeps the stop", async (tool, args, request) => {
    const { client, close } = await connect([SECOND, OWN]);
    try {
      await client.callTool({ name: "switch_connection", arguments: { index: 1 } });

      own.acceptNextWrite = true;
      const accepted = await client.callTool({ name: tool, arguments: { ...args, owner_confirmed_company_switch: true } });
      expect(accepted.isError).toBe(true);
      expect(JSON.stringify(payloadOf(accepted))).toContain("mutation_indeterminate");
      expect(payloadOf(accepted).category).not.toBe("owner_confirmation_required_after_company_switch");

      const stopped = await client.callTool({ name: "create_client", arguments: newClient });
      expect(stopped.isError).toBe(true);
      expect(payloadOf(stopped).category).toBe("owner_confirmation_required_after_company_switch");
      expect(own.writes).toEqual([`${request} (202)`]);
    } finally {
      await close();
    }
  });

  it("a guide or status result asked with execute:false is not called a preview", async () => {
    const { client, close } = await connect([SECOND, OWN]);
    try {
      await client.callTool({ name: "switch_connection", arguments: { index: 1 } });
      const guide = await client.callTool({ name: "limited_vat", arguments: { mode: "guide", execute: false } });
      expect(guide.isError ?? false).toBe(false);
      const texts = (guide.content as Array<{ text: string }>).map(item => item.text);
      const notice = parseToolPayload<Record<string, unknown>>(texts.at(-1)!);
      expect(notice).toMatchObject({ category: "owner_confirmation_pending_after_company_switch" });
      expect(String(notice.note)).not.toContain("preview");
      expect(String(notice.note)).toContain("next write into Synthetic Own OÜ");
    } finally {
      await close();
    }
  });

  it("a confirmed call that only read keeps the stop and its preview carries the notice", async () => {
    const file = join(folder, "valjavote-own-12-14.xml");
    writeFileSync(file, camt08Xml({
      iban: OWN_IBAN,
      from: "2026-12-14",
      to: "2026-12-14",
      entries: [{ date: "2026-12-14", amount: "60.00", direction: "DBIT", ref: "S18REF000000000000000000000003", counterparty: { name: "Kontoritarbed OÜ", iban: "EE121010220000000011" }, text: "Arve 2026-313" }],
    }));
    const { client, close } = await connect([SECOND, OWN], "guided");
    try {
      await client.callTool({ name: "switch_connection", arguments: { index: 1 } });
      const prepared = await client.callTool({
        name: "process_bank_input",
        arguments: { file_path: file, mode: "prepare", connection: 1, owner_confirmed_company_switch: true },
      });
      const texts = (prepared.content as Array<{ text: string }>).map(item => item.text);
      const notice = parseToolPayload<Record<string, unknown>>(texts.at(-1)!);
      expect(notice).toMatchObject({ category: "owner_confirmation_pending_after_company_switch", active_connection: { index: 1 } });
      expect(String(notice.note)).toContain("this preview");
      const handle = (payloadOf(prepared).summary as { plan_handle: string }).plan_handle;

      const stopped = await client.callTool({ name: "process_bank_input", arguments: { file_path: file, mode: "execute", plan_handle: handle, connection: 1 } });
      expect(payloadOf(stopped).category).toBe("owner_confirmation_required_after_company_switch");
      expect(own.writes).toEqual([]);
    } finally {
      await close();
    }
  });

  it("a result that is not a preview gets only the remaining RIK approval requirement", async () => {
    const previousRules = process.env.EARVELDAJA_RULES_DIR;
    process.env.EARVELDAJA_RULES_DIR = join(folder, "accounting-rules");
    const { client, close } = await connect([SECOND, OWN]);
    try {
      await client.callTool({ name: "switch_connection", arguments: { index: 1 } });
      const saved = await client.callTool({ name: "save_auto_booking_rule", arguments: { match: "Kontoritarbed", purchase_accounts_id: 4000 } });
      expect(saved.isError ?? false).toBe(false);
      expect(payloadOf(saved)).toMatchObject({ saved: true });
      const texts = (saved.content as Array<{ text: string }>).map(item => item.text);
      const notice = parseToolPayload<Record<string, unknown>>(texts.at(-1)!);
      expect(notice).toMatchObject({ category: "owner_confirmation_pending_after_company_switch", required_argument: "owner_confirmed_company_switch" });
      expect(String(notice.note)).not.toContain("preview");
      expect(String(notice.note)).toContain("next write into Synthetic Own OÜ");
    } finally {
      await close();
      if (previousRules === undefined) delete process.env.EARVELDAJA_RULES_DIR;
      else process.env.EARVELDAJA_RULES_DIR = previousRules;
    }
  });
});
