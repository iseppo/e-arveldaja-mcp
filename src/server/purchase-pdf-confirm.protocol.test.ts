import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "./create-server.js";
import { fakeEarveldaja, resetApiCaches } from "../__fixtures__/nondeductible-vat.js";
import { TOOL_SURFACE_SETUP_INFO } from "../__fixtures__/tool-surface.js";
import { parseMcpResponse } from "../mcp-json.js";
import { createTestRuntimeSafetyContext } from "../__fixtures__/runtime-safety.js";
import { registerPdfWorkflowTools, type CreatePurchaseInvoiceFromPdfPayload } from "../tools/pdf-workflow.js";
import { registerPurchaseInvoiceTools, type PurchaseInvoiceDuplicateRefusalPayload } from "../tools/crud/purchase-invoices.js";
import { parseToolPayload } from "../__fixtures__/mcp-response.js";
import { issuePurchaseInvoiceConfirmPlan } from "../purchase-invoice-confirm-plan.js";
import { readingApi, SUPPLIER_ID } from "../__fixtures__/document-reading/verified-draft.js";
import { parseDocument } from "../document-parser.js";
import { parseOfLines } from "../__fixtures__/document-reading/text-hazard-parses.js";

vi.mock("../audit-log.js", async importOriginal => ({ ...await importOriginal<typeof import("../audit-log.js")>(), logAudit: vi.fn() }));
// EMTA's public register, asked only for a company with a VAT number: a full registration.
vi.mock("../emta-kmkr.js", async importOriginal => ({ ...await importOriginal<typeof import("../emta-kmkr.js")>(),
  lookupEmtaKmkrCached: vi.fn(async (vat_number: string, at: number) => ({ at, outcome: { ok: true, registry_code: null,
    registration: { vat_number, limited: false, registered_on: "2020-01-01", decision_on: null } } })) }));
// The stub PDF bytes are not a real PDF: the create's page-coverage parse (#65) sees a complete document.
vi.mock("../document-parser.js", async importOriginal => {
  const { twoPageParse, UNREAD_FIELDS_LINES } = await import("../__fixtures__/document-reading/text-hazard-parses.js");
  return { ...await importOriginal<typeof import("../document-parser.js")>(), parseDocument: vi.fn(async () => twoPageParse("ok", UNREAD_FIELDS_LINES)) };
});

const dirs: string[] = [];
beforeEach(resetApiCaches);
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  dirs.splice(0).forEach(path => rmSync(path, { recursive: true, force: true }));
});
const payload = (response: any): any => parseMcpResponse(response.content[0].text);
function sourceArgs(number = "PDF-REVIEW-1") {
  const dir = mkdtempSync(join(tmpdir(), "pdf-confirm-plan-"));
  dirs.push(dir);
  const file = join(dir, "invoice.pdf");
  const bytes = "%PDF-1.4 synthetic";
  writeFileSync(file, bytes);
  return { supplier_client_id: 42, invoice_number: number, invoice_date: "2026-03-15", journal_date: "2026-03-15", term_days: 0,
    items: [{ custom_title: "Service", cl_purchase_articles_id: 45, purchase_accounts_id: 6000, total_net_price: 100, amount: 1,
      cl_vat_articles_id: 11, vat_rate_dropdown: "-" }], vat_price: 0, gross_price: 100,
    file_path: file, source_sha256: createHash("sha256").update(bytes).digest("hex"), require_confirm_plan: true };
}
async function connect(profile: "standard" | "custom", verifiedCompanyName: string | null = "Synthetic Review") {
  const bootstrap = await createMcpServer({
    configs: [{ name: "synthetic", ...(verifiedCompanyName === null ? {} : { verifiedCompanyName }), config: {
      apiKeyId: "synthetic-id", apiPublicValue: "synthetic-public", apiPassword: "synthetic-secret", baseUrl: "https://demo-rmp-api.rik.ee/v1",
    } }], toolProfile: profile, connect: false, setupInfo: TOOL_SURFACE_SETUP_INFO,
  });
  const client = new Client({ name: "pdf-confirm-test", version: "1" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(ct), bootstrap.server.connect(st)]);
  return { client, close: () => Promise.allSettled([client.close(), bootstrap.server.close()]) };
}
function fetchAdapter(fake: ReturnType<typeof fakeEarveldaja>) {
  return vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(url)).pathname.replace(/^\/v1/, "");
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    let data: unknown;
    if (method === "GET" && path === "/invoice_info") data = { invoice_company_name: "Synthetic Review" };
    else if (method === "GET" && path === "/clients/42") data = { id: 42, name: "Synthetic Supplier" };
    else if (method === "GET" && path === "/journals") data = { items: [], current_page: 1, total_pages: 1 };
    else if (method === "GET") data = await fake.get(path);
    else if (method === "POST") data = await fake.post(path, body);
    else if (method === "PATCH") data = await fake.patch(path, body);
    else if (method === "PUT" && /^\/purchase_invoices\/\d+\/document_user$/.test(path)) data = await fake.client.request(path, { method, body });
    else throw new Error(`Unexpected synthetic fetch ${method} ${path}`);
    return new Response(JSON.stringify(data), { status: 200, headers: { "content-type": "application/json" } });
  });
}

describe("actual public PDF create → reviewed confirm registration", () => {
  it("permits only audit identity metadata before invalid-handle denial on an unverified connection", async () => {
    const fake = fakeEarveldaja();
    const fetchMock = fetchAdapter(fake);
    vi.stubGlobal("fetch", fetchMock);
    const server = await connect("standard", null);
    const urls = () => fetchMock.mock.calls.map(([url, init]) => ({ method: init?.method ?? "GET", path: new URL(String(url)).pathname }));
    try {
      const invalid = await server.client.callTool({ name: "confirm_purchase_invoice", arguments: { id: 123, plan_handle: "a".repeat(43) } });
      expect(invalid.isError).toBe(true);
      // Identity metadata only: the audit label, then the one-time company
      // identity lookup (no VAT number → business register by name).
      expect(urls()).toEqual([
        { method: "GET", path: "/v1/invoice_info" },
        { method: "GET", path: "/v1/vat_info" },
        { method: "GET", path: "/est/api/autocomplete" },
      ]);
      expect(fake.state.calls.map(call => `${call.method} ${call.path}`)).toEqual(["GET /vat_info", "GET /est/api/autocomplete"]);
      expect(fake.writes()).toHaveLength(0);

      const created = payload(await server.client.callTool({ name: "create_purchase_invoice_from_pdf", arguments: sourceArgs("UNVERIFIED-PLAN") }));
      expect(created).toMatchObject({ confirmation_status: "ready_for_review" });
      fetchMock.mockClear();
      fake.state.calls.length = 0;
      const handle = created.confirm_plan.plan_handle;
      expect((await server.client.callTool({ name: "confirm_purchase_invoice", arguments: { id: created.created_invoice_id + 1, plan_handle: handle } })).isError).toBe(true);
      expect((await server.client.callTool({ name: "confirm_purchase_invoice", arguments: { id: created.created_invoice_id, plan_handle: handle } })).isError).toBe(true);
      expect(urls()).toEqual([]);
      expect(fake.state.calls).toHaveLength(0);
      expect(fake.writes()).toHaveLength(0);
    } finally { await server.close(); }
  });
  it("creates and confirms a VAT-registered company's invoice whose row without VAT reads back with empty VAT fields", async () => {
    const rules = mkdtempSync(join(tmpdir(), "pdf-confirm-rules-"));
    dirs.push(rules);
    vi.stubEnv("EARVELDAJA_RULES_DIR", join(rules, "rules"));
    const fake = fakeEarveldaja({ vatNumber: "EE100000001" });
    // The live readback (5 invoices, 2025-02 to 2026-07) of a "-" row, whatever was sent.
    const get = fake.get.getMockImplementation()!;
    fake.get.mockImplementation(async (path, params) => {
      const row = await get(path, params) as { items: Array<Record<string, unknown>> };
      return !/^\/purchase_invoices\/\d+$/.test(path) ? row : { ...row, items: row.items.map(item => item.vat_rate_dropdown !== "-" ? item : { ...item,
        vat_rate: null, vat_amount: null, vat_accounts_id: null, vat_accounts_dimensions_id: null, cl_vat_articles_id: null, reversed_vat_id: null, project_no_vat_gross_price: null }) };
    });
    vi.stubGlobal("fetch", fetchAdapter(fake));
    const server = await connect("standard");
    try {
      const source = sourceArgs("PDF-NO-VAT-ROW");
      const { cl_vat_articles_id: _article, ...base } = source.items[0]!;
      const created = payload(await server.client.callTool({ name: "create_purchase_invoice_from_pdf", arguments: { ...source,
        items: [{ ...base, vat_rate_dropdown: "24" }, { ...base, custom_title: "Deposit", total_net_price: 10 }], vat_price: 24, gross_price: 134 } }));
      expect(created, JSON.stringify(created)).toMatchObject({ confirmation_status: "ready_for_review", draft_readback_verified: true });
      // The row was sent with the default VAT account, which the readback cleared.
      const post = fake.state.calls.find(call => call.method === "POST" && call.path === "/purchase_invoices")!;
      expect((post.body as { items: unknown[] }).items[1]).toMatchObject({ vat_rate_dropdown: "-", vat_accounts_id: 1510 });
      const confirmed = await server.client.callTool({ name: "confirm_purchase_invoice",
        arguments: { id: created.created_invoice_id, plan_handle: created.confirm_plan.plan_handle } });
      expect(confirmed.isError, JSON.stringify(payload(confirmed))).not.toBe(true);
      expect(fake.registers()).toHaveLength(1);
    } finally { await server.close(); }
  });
  it.each(["standard", "custom"] as const)("forwards one runtime through %s PDF and CRUD registration", async profile => {
    const fake = fakeEarveldaja();
    vi.stubGlobal("fetch", fetchAdapter(fake));
    const first = await connect(profile);
    const second = await connect(profile);
    try {
      const created = payload(await first.client.callTool({ name: "create_purchase_invoice_from_pdf", arguments: sourceArgs() }));
      expect(created, JSON.stringify(created)).toMatchObject({ confirmation_status: "ready_for_review", draft_readback_verified: true });
      const args = { id: created.created_invoice_id, plan_handle: created.confirm_plan.plan_handle };
      const foreign = await second.client.callTool({ name: "confirm_purchase_invoice", arguments: args });
      expect(foreign.isError).toBe(true);
      expect(fake.registers()).toHaveLength(0);
      const confirmed = await first.client.callTool({ name: "confirm_purchase_invoice", arguments: args });
      expect(confirmed.isError, JSON.stringify(payload(confirmed))).not.toBe(true);
      expect(fake.registers()).toHaveLength(1);
      expect((await first.client.callTool({ name: "confirm_purchase_invoice", arguments: args })).isError).toBe(true);
      expect(fake.registers()).toHaveLength(1);

      // Same supplier, gross and date under another number is a possible
      // duplicate: the acknowledgement books this deliberate second invoice.
      const another = payload(await first.client.callTool({ name: "create_purchase_invoice_from_pdf",
        arguments: { ...sourceArgs("PDF-REVIEW-2"), allow_duplicate_invoice_number: true } }));
      fake.state.invoices.get(another.created_invoice_id)!.notes = "external drift";
      const drift = await first.client.callTool({ name: "confirm_purchase_invoice", arguments: {
        id: another.created_invoice_id, plan_handle: another.confirm_plan.plan_handle,
      } });
      expect(drift.isError).toBe(true);
      expect(payload(drift)).toMatchObject({ category: "draft_changed" });
      expect(fake.registers()).toHaveLength(1);
    } finally { await Promise.all([first.close(), second.close()]); }
  });
});

describe("direct PDF create compares the totals it would write (Astra high M6), through the public schema", () => {
  const DOCUMENT = ["Synthetic Supplier", "Invoice no PDF-M6-1", "Invoice date 15.03.2026", "Total 100.00 EUR"];
  const call = async (net: number) => {
    const fake = fakeEarveldaja();
    vi.stubGlobal("fetch", fetchAdapter(fake));
    vi.mocked(parseDocument).mockResolvedValueOnce(parseOfLines(DOCUMENT));
    const server = await connect("standard");
    try {
      const args: Record<string, unknown> = sourceArgs("PDF-M6-1");
      delete args.gross_price;
      delete args.require_confirm_plan;
      args.items = [{ ...(args.items as Array<Record<string, unknown>>)[0], total_net_price: net }];
      return { response: await server.client.callTool({ name: "create_purchase_invoice_from_pdf", arguments: args }), fake };
    } finally { await server.close(); }
  };

  it("an omitted gross that the items make 200 is refused against the printed 100 with zero writes", async () => {
    const { response, fake } = await call(200);
    expect(response.isError).toBe(true);
    expect(payload(response)).toMatchObject({ category: "document_field_mismatch", mutation_occurred: false,
      document_mismatches: [{ field: "gross_price", given: 200, document: 100 }] });
    expect(fake.writes()).toHaveLength(0);
  });

  it("items that make the printed 100 are created and uploaded once", async () => {
    const { response, fake } = await call(100);
    expect(response.isError, JSON.stringify(payload(response))).not.toBe(true);
    expect(fake.posts()).toHaveLength(1);
    expect(fake.writes().filter(write => write.method === "PUT")).toHaveLength(1);
  });
});

function directWorld(runtime = createTestRuntimeSafetyContext()) {
  const fake = fakeEarveldaja();
  const api = readingApi({ withHistory: false });
  // Replacing the reading fixture's readonly API must retain its own-company identity.
  vi.spyOn(fake.readonly, "getInvoiceInfo").mockResolvedValue({ invoice_company_name: "Ostja AS" });
  Object.assign(api, { purchaseInvoices: fake.purchaseInvoices, readonly: fake.readonly });
  const server = { registerTool: vi.fn() };
  registerPdfWorkflowTools(server as never, api, runtime);
  registerPurchaseInvoiceTools(server as never, api, runtime);
  const handler = (name: string) => server.registerTool.mock.calls.find(([key]) => key === name)![2] as (args: any) => Promise<any>;
  return { fake, api, handler, runtime };
}

describe("PDF plan failure ownership and consume guards", () => {
  it.each(["read-error", "mismatch", "capacity"])("retains the created/uploaded draft on %s", async mode => {
    const runtime = createTestRuntimeSafetyContext({ planStore: { maxActive: 1 } });
    const w = directWorld(runtime);
    if (mode === "capacity") {
      const id = w.fake.seed({ number: "existing" }, []);
      issuePurchaseInvoiceConfirmPlan(runtime, w.fake.state.invoices.get(id) as any);
    }
    if (mode === "read-error") {
      const upload = w.fake.purchaseInvoices.uploadDocument.bind(w.fake.purchaseInvoices);
      vi.spyOn(w.fake.purchaseInvoices, "uploadDocument").mockImplementation(async (...args) => {
        const result = await upload(...args);
        vi.spyOn(w.fake.purchaseInvoices, "get").mockRejectedValue(new Error("unavailable"));
        return result;
      });
    }
    if (mode === "mismatch") {
      const upload = w.fake.purchaseInvoices.uploadDocument.bind(w.fake.purchaseInvoices);
      vi.spyOn(w.fake.purchaseInvoices, "uploadDocument").mockImplementation(async (...args) => {
        const result = await upload(...args);
        w.fake.state.invoices.get(args[0])!.notes = "unexpected";
        return result;
      });
    }
    const result = payload(await w.handler("create_purchase_invoice_from_pdf")({ ...sourceArgs(), supplier_client_id: SUPPLIER_ID }));
    expect(result, JSON.stringify(result)).toMatchObject({ confirmation_status: "held", mutation_occurred: true,
      automatic_retry_forbidden: true, document_uploaded: true });
    expect(result.created_invoice_id).toBeTypeOf("number");
    expect(result.confirm_plan).toBeUndefined();
    expect(w.fake.state.invoices.has(result.created_invoice_id)).toBe(true);
    expect(w.fake.posts()).toHaveLength(1);
    expect(w.fake.invalidations()).toHaveLength(0);
    expect(w.fake.registers()).toHaveLength(0);
  });
  it.each([
    { connectionIndex: 1 }, { connectionGeneration: 1 }, { connectionFingerprint: "new-credentials" },
    { baseUrl: "https://rmp-api.rik.ee/v1" }, { profile: "full" as const }, { features: { enableSales: false } },
  ])("burns scope drift %j without any API call", async scope => {
    const w = directWorld();
    const id = w.fake.seed({ number: "scope" }, []);
    const handle = issuePurchaseInvoiceConfirmPlan(w.runtime, w.fake.state.invoices.get(id) as any);
    w.runtime.setScope(scope);
    expect((await w.handler("confirm_purchase_invoice")({ id, plan_handle: handle })).isError).toBe(true);
    expect(w.fake.state.calls).toHaveLength(0);
  });
  it("rejects expired and wrong-domain handles before API calls", async () => {
    const w = directWorld();
    const id = w.fake.seed({ number: "expiry" }, []);
    const expired = issuePurchaseInvoiceConfirmPlan(w.runtime, w.fake.state.invoices.get(id) as any);
    w.runtime.advanceTime(600_001);
    expect((await w.handler("confirm_purchase_invoice")({ id, plan_handle: expired })).isError).toBe(true);
    const foreign = w.runtime.planStore.issue("different_domain", { normalizedArgs: {}, sourceIdentities: [], liveSnapshot: null,
      commands: [], counts: {}, totals: {}, exclusions: [], reviews: [], privatePayload: null });
    expect((await w.handler("confirm_purchase_invoice")({ id, plan_handle: foreign })).isError).toBe(true);
    expect(w.fake.state.calls).toHaveLength(0);
  });
  it("does not resurrect a handle after a register result is unknown", async () => {
    const w = directWorld();
    w.fake.state.vatNumber = "EE100000010";
    const id = w.fake.seed({ clients_id: 42, number: "unknown", create_date: "2026-03-15", net_price: 100, vat_price: 24, gross_price: 124 },
      [{ amount: 1, total_net_price: 100, vat_rate_dropdown: "24", vat_amount: 24, purchase_accounts_id: 5000 }]);
    const handle = issuePurchaseInvoiceConfirmPlan(w.runtime, w.fake.state.invoices.get(id) as any);
    w.fake.patch.mockRejectedValueOnce(new Error("register network result unknown"));
    await expect(w.handler("confirm_purchase_invoice")({ id, plan_handle: handle })).rejects.toThrow();
    expect((await w.handler("confirm_purchase_invoice")({ id, plan_handle: handle })).isError).toBe(true);
    expect(w.fake.patch).toHaveBeenCalledTimes(1);
  });
  it("refuses missing runtime before any API access", async () => {
    const server = { registerTool: vi.fn() };
    registerPdfWorkflowTools(server as never, {} as never);
    const handler = server.registerTool.mock.calls.find(([name]) => name === "create_purchase_invoice_from_pdf")![2] as any;
    expect(payload(await handler(sourceArgs()))).toMatchObject({ category: "runtime_safety_context_required", mutation_occurred: false });
  });
  it.each(["wrong-id", "correction", "approved-correction"])("burns %s plan before API reads", async mode => {
    const w = directWorld();
    const id = w.fake.seed({ number: "X" }, []);
    const handle = issuePurchaseInvoiceConfirmPlan(w.runtime, w.fake.state.invoices.get(id) as any);
    const response = await w.handler("confirm_purchase_invoice")({ id: mode === "wrong-id" ? id + 1 : id, plan_handle: handle,
      ...(mode === "correction" ? { recalculate_totals: true } : {}), ...(mode === "approved-correction" ? { approved_correction: {} } : {}) });
    expect(response.isError).toBe(true);
    expect(w.fake.state.calls).toHaveLength(0);
    expect(() => w.runtime.planStore.consume(handle, "purchase_invoice_pdf_confirm")).toThrow();
  });
});

describe("plan-handle confirm rescans for a duplicate entered after create (Astra B5)", () => {
  type CreatedPayload = CreatePurchaseInvoiceFromPdfPayload;
  type Refusal = PurchaseInvoiceDuplicateRefusalPayload;
  const ITEMS = [{ custom_title: "Service", cl_purchase_articles_id: 45, purchase_accounts_id: 6000, total_net_price: 100, amount: 1,
    cl_vat_articles_id: 11, vat_rate_dropdown: "-" }];
  function world() {
    const w = directWorld();
    const seedInvoice = (header: Record<string, unknown>, status = "CONFIRMED") => {
      const id = w.fake.seed({ clients_id: SUPPLIER_ID, create_date: "2026-03-15", gross_price: 100, vat_price: 0, cl_currencies_id: "EUR", ...header }, ITEMS);
      w.fake.state.invoices.get(id)!.status = status;
      return id;
    };
    const create = async (extra: Record<string, unknown> = {}) => {
      const response = await w.handler("create_purchase_invoice_from_pdf")({ ...sourceArgs("A901"), supplier_client_id: SUPPLIER_ID, ...extra });
      const created = parseToolPayload<CreatedPayload>(response.content[0].text);
      if (!created.confirm_plan || created.created_invoice_id === undefined) throw new Error(JSON.stringify(created));
      return { id: created.created_invoice_id, handle: created.confirm_plan.plan_handle };
    };
    const confirm = (args: Record<string, unknown>) => w.handler("confirm_purchase_invoice")(args);
    return { ...w, seedInvoice, create, confirm };
  }

  const competitors = [
    ["the same number", { number: "A901" }, "duplicate_purchase_invoice"],
    ["the number spelled A-901", { number: "A-901" }, "duplicate_purchase_invoice"],
    ["another number, same gross and date", { number: "OTHER-7" }, "possible_duplicate_purchase_invoice"],
    ["a blank number, same gross and date", { number: "" }, "possible_duplicate_purchase_invoice"],
    ["another number, same gross, 6 days later", { number: "OTHER-8", create_date: "2026-03-21" }, "possible_duplicate_purchase_invoice"],
  ] as const;
  it.each(competitors.flatMap(([label, header, category]) => (["CONFIRMED", "PROJECT"] as const).map(status => [label, header, category, status] as const)))(
    "an invoice with %s (%j) entered after create refuses as %s while %s, zero registrations", async (_, header, category, status) => {
      const w = world();
      const draft = await w.create();
      const competitor = w.seedInvoice(header, status);
      const response = await w.confirm({ id: draft.id, plan_handle: draft.handle });
      expect(response.isError).toBe(true);
      expect(parseToolPayload<Refusal>(response.content[0].text)).toMatchObject({
        category, existing_invoice_ids: [competitor], created_invoice_id: draft.id, mutation_occurred: false, automatic_retry_forbidden: true,
      });
      expect(w.fake.registers()).toHaveLength(0);
      expect(w.fake.state.invoices.get(draft.id)!.status).toBe("PROJECT");
      expect(w.fake.posts()).toHaveLength(1);
    });

  it("no competitor: the handle confirms as before", async () => {
    const w = world();
    const draft = await w.create();
    expect((await w.confirm({ id: draft.id, plan_handle: draft.handle })).isError).not.toBe(true);
    expect(w.fake.registers()).toHaveLength(1);
  });

  it.each([
    ["another supplier, same number", { clients_id: SUPPLIER_ID + 1, number: "A901" }],
    ["another number and gross", { number: "OTHER-9", gross_price: 120 }],
    ["another number, same gross, 8 days later", { number: "OTHER-10", create_date: "2026-03-23" }],
  ])("an unrelated invoice (%s) entered after create does not stop the handle", async (_, header) => {
    const w = world();
    const draft = await w.create();
    w.seedInvoice(header);
    expect((await w.confirm({ id: draft.id, plan_handle: draft.handle })).isError).not.toBe(true);
    expect(w.fake.registers()).toHaveLength(1);
  });

  it.each([{ number: "A901" }, { number: "OTHER-7" }])("a duplicate the owner accepted at create (%j) still confirms", async header => {
    const w = world();
    w.seedInvoice(header);
    const draft = await w.create({ allow_duplicate_invoice_number: true });
    expect((await w.confirm({ id: draft.id, plan_handle: draft.handle })).isError).not.toBe(true);
    expect(w.fake.registers()).toHaveLength(1);
  });

  it("an accepted duplicate does not cover a new one entered after create", async () => {
    const w = world();
    const accepted = w.seedInvoice({ number: "A901" });
    const draft = await w.create({ allow_duplicate_invoice_number: true });
    const competitor = w.seedInvoice({ number: "A-901" });
    const response = await w.confirm({ id: draft.id, plan_handle: draft.handle });
    expect(response.isError).toBe(true);
    const refusal = parseToolPayload<Refusal>(response.content[0].text);
    expect(refusal).toMatchObject({ category: "duplicate_purchase_invoice", existing_invoice_ids: [accepted, competitor], created_invoice_id: draft.id });
    expect(refusal.next_action).toContain(`Purchase invoice(s) ${competitor} are not covered`);
    expect(w.fake.registers()).toHaveLength(0);
  });

  it("the refusal's exit: after review, a handle-free confirm with the acknowledgement registers the kept draft", async () => {
    const w = world();
    const draft = await w.create();
    w.seedInvoice({ number: "A-901" });
    expect((await w.confirm({ id: draft.id, plan_handle: draft.handle })).isError).toBe(true);
    expect((await w.confirm({ id: draft.id, plan_handle: draft.handle })).isError).toBe(true);
    expect((await w.confirm({ id: draft.id })).isError).toBe(true);
    expect(w.fake.registers()).toHaveLength(0);
    expect((await w.confirm({ id: draft.id, allow_duplicate_invoice_number: true })).isError).not.toBe(true);
    expect(w.fake.registers()).toHaveLength(1);
    expect(w.fake.posts()).toHaveLength(1);
  });

  // Owner decision 2026-12-17: the refusal returns a fresh handle bound to the matches shown, so the owner
  // can continue inline after comparing. Each positive is paired with the veto it must not weaken.
  async function refused(w: ReturnType<typeof world>, args: Record<string, unknown>) {
    const response = await w.confirm(args);
    expect(response.isError).toBe(true);
    return parseToolPayload<Refusal>(response.content[0].text);
  }

  it("the refusal returns a fresh handle; with the owner's acknowledgement of exactly the shown ids it registers once, and the handle is single-use", async () => {
    const w = world();
    const draft = await w.create();
    const competitor = w.seedInvoice({ number: "A-901" });
    const refusal = await refused(w, { id: draft.id, plan_handle: draft.handle });
    expect(refusal).toMatchObject({ category: "duplicate_purchase_invoice", existing_invoice_ids: [competitor], created_invoice_id: draft.id,
      confirm_plan: { invoice_id: draft.id, acknowledged_duplicate_invoice_ids: [competitor] } });
    expect(refusal.confirm_plan!.plan_handle).not.toBe(draft.handle);
    expect(refusal.next_action).toContain("Only when the owner answers that it is not a duplicate");
    expect(refusal.next_action).toContain(`acknowledged_duplicate_invoice_ids exactly [${competitor}]`);
    expect(refusal.next_action).not.toContain("in e-arveldaja");
    const ack = { id: draft.id, plan_handle: refusal.confirm_plan!.plan_handle, acknowledged_duplicate_invoice_ids: [competitor] };
    expect((await w.confirm(ack)).isError).not.toBe(true);
    expect(w.fake.registers()).toHaveLength(1);
    expect(payload(await w.confirm(ack))).toMatchObject({ category: "plan_handle_consumed" });
    expect(w.fake.registers()).toHaveLength(1);
    expect(w.fake.posts()).toHaveLength(1);
  });

  it.each([
    ["no acknowledgement", undefined],
    ["another id", [99_999]],
    ["the shown id plus another", "extra"],
  ] as const)("veto: the fresh handle with %s refuses, registers nothing and issues a handle for the same matches", async (_, given) => {
    const w = world();
    const draft = await w.create();
    const competitor = w.seedInvoice({ number: "A-901" });
    const first = await refused(w, { id: draft.id, plan_handle: draft.handle });
    const acknowledged = given === "extra" ? [competitor, 99_999] : given;
    const second = await refused(w, { id: draft.id, plan_handle: first.confirm_plan!.plan_handle,
      ...(acknowledged ? { acknowledged_duplicate_invoice_ids: acknowledged } : {}) });
    expect(second).toMatchObject({ category: "duplicate_acknowledgement_mismatch", existing_invoice_ids: [competitor],
      confirm_plan: { acknowledged_duplicate_invoice_ids: [competitor] }, mutation_occurred: false });
    expect(w.fake.registers()).toHaveLength(0);
  });

  it("veto: an acknowledgement with the create handle refuses even with no duplicate; the fresh handle then needs none", async () => {
    const w = world();
    const draft = await w.create();
    const unexpected = await refused(w, { id: draft.id, plan_handle: draft.handle, acknowledged_duplicate_invoice_ids: [99_999] });
    expect(unexpected).toMatchObject({ category: "duplicate_acknowledgement_mismatch", created_invoice_id: draft.id });
    expect(unexpected.confirm_plan!.acknowledged_duplicate_invoice_ids).toBeUndefined();
    expect(unexpected.next_action).toContain("without acknowledged_duplicate_invoice_ids");
    expect(w.fake.registers()).toHaveLength(0);
    expect((await w.confirm({ id: draft.id, plan_handle: unexpected.confirm_plan!.plan_handle })).isError).not.toBe(true);
    expect(w.fake.registers()).toHaveLength(1);
  });

  it("veto: another duplicate entered after the reissue refuses with a fresh handle over the full set", async () => {
    const w = world();
    const draft = await w.create();
    const first = w.seedInvoice({ number: "A-901" });
    const refusal1 = await refused(w, { id: draft.id, plan_handle: draft.handle });
    const second = w.seedInvoice({ number: "OTHER-7" });
    const refusal2 = await refused(w, { id: draft.id, plan_handle: refusal1.confirm_plan!.plan_handle, acknowledged_duplicate_invoice_ids: [first] });
    expect(refusal2).toMatchObject({ category: "possible_duplicate_purchase_invoice", existing_invoice_ids: [first, second],
      confirm_plan: { acknowledged_duplicate_invoice_ids: [first, second] } });
    expect(refusal2.next_action).toContain(`Purchase invoice(s) ${second} are not covered`);
    expect(w.fake.registers()).toHaveLength(0);
    // Acknowledging only the first match of the full set is not enough.
    const refusal3 = await refused(w, { id: draft.id, plan_handle: refusal2.confirm_plan!.plan_handle, acknowledged_duplicate_invoice_ids: [first] });
    expect(refusal3.category).toBe("duplicate_acknowledgement_mismatch");
    expect(w.fake.registers()).toHaveLength(0);
    expect((await w.confirm({ id: draft.id, plan_handle: refusal3.confirm_plan!.plan_handle, acknowledged_duplicate_invoice_ids: [second, first] })).isError).not.toBe(true);
    expect(w.fake.registers()).toHaveLength(1);
  });

  it("veto: a draft changed after the refusal is draft_changed and gets no handle", async () => {
    const w = world();
    const draft = await w.create();
    const competitor = w.seedInvoice({ number: "A-901" });
    const refusal = await refused(w, { id: draft.id, plan_handle: draft.handle });
    w.fake.state.invoices.get(draft.id)!.notes = "edited in the UI";
    const changed = await refused(w, { id: draft.id, plan_handle: refusal.confirm_plan!.plan_handle, acknowledged_duplicate_invoice_ids: [competitor] });
    expect(changed).toMatchObject({ category: "draft_changed", created_invoice_id: draft.id });
    expect(changed.confirm_plan).toBeUndefined();
    expect(w.fake.registers()).toHaveLength(0);
  });

  it("veto: an expired fresh handle is refused before any API call", async () => {
    const w = world();
    const draft = await w.create();
    const competitor = w.seedInvoice({ number: "A-901" });
    const refusal = await refused(w, { id: draft.id, plan_handle: draft.handle });
    w.runtime.advanceTime(600_001);
    const calls = w.fake.state.calls.length;
    expect(payload(await w.confirm({ id: draft.id, plan_handle: refusal.confirm_plan!.plan_handle, acknowledged_duplicate_invoice_ids: [competitor] })))
      .toMatchObject({ category: "plan_handle_expired" });
    expect(w.fake.state.calls).toHaveLength(calls);
    expect(w.fake.registers()).toHaveLength(0);
  });

  it("veto: an acknowledgement never clears a blank-number match until that invoice has its number", async () => {
    const w = world();
    const draft = await w.create();
    const blank = w.seedInvoice({ number: "" });
    const refusal = await refused(w, { id: draft.id, plan_handle: draft.handle });
    expect(refusal.next_action).toContain(`existing invoice(s) with a blank number (${blank})`);
    const again = await refused(w, { id: draft.id, plan_handle: refusal.confirm_plan!.plan_handle, acknowledged_duplicate_invoice_ids: [blank] });
    expect(again).toMatchObject({ category: "possible_duplicate_purchase_invoice", existing_invoice_ids: [blank] });
    expect(w.fake.registers()).toHaveLength(0);
    w.fake.state.invoices.get(blank)!.number = "OTHER-1";
    expect((await w.confirm({ id: draft.id, plan_handle: again.confirm_plan!.plan_handle, acknowledged_duplicate_invoice_ids: [blank] })).isError).not.toBe(true);
    expect(w.fake.registers()).toHaveLength(1);
  });

  it("a number match plus another-number match registers once both are acknowledged; a blank-number match beside them never does", async () => {
    for (const withBlank of [false, true]) {
      const w = world();
      const draft = await w.create();
      const ids = [w.seedInvoice({ number: "A-901" }), w.seedInvoice({ number: "OTHER-7" }), ...(withBlank ? [w.seedInvoice({ number: "" })] : [])];
      const refusal = await refused(w, { id: draft.id, plan_handle: draft.handle });
      expect(refusal).toMatchObject({ category: "possible_duplicate_purchase_invoice", existing_invoice_ids: ids, confirm_plan: { acknowledged_duplicate_invoice_ids: ids } });
      const response = await w.confirm({ id: draft.id, plan_handle: refusal.confirm_plan!.plan_handle, acknowledged_duplicate_invoice_ids: ids });
      expect(response.isError === true).toBe(withBlank);
      expect(w.fake.registers()).toHaveLength(withBlank ? 0 : 1);
    }
  });

  it("a numberless draft with no match registers once; veto: one with a same-amount match still refuses, without a handle", async () => {
    for (const withMatch of [false, true]) {
      const w = world();
      const draft = await w.create({ invoice_number: "" });
      expect(w.fake.state.invoices.get(draft.id)!.number ?? "").toBe("");
      if (withMatch) w.seedInvoice({ number: "OTHER-7" });
      const response = await w.confirm({ id: draft.id, plan_handle: draft.handle });
      expect(response.isError === true).toBe(withMatch);
      if (withMatch) {
        const refusal = parseToolPayload<Refusal>(response.content[0].text);
        expect(refusal.category).toBe("possible_duplicate_purchase_invoice");
        expect(refusal.confirm_plan).toBeUndefined();
      }
      expect(w.fake.registers()).toHaveLength(withMatch ? 0 : 1);
    }
  });

  it("the acknowledgement is refused without plan_handle; the handle-free path is unchanged", async () => {
    const w = world();
    const draft = await w.create();
    const competitor = w.seedInvoice({ number: "A-901" });
    expect(await refused(w, { id: draft.id, acknowledged_duplicate_invoice_ids: [competitor] })).toMatchObject({ category: "duplicate_acknowledgement_mismatch" });
    expect(w.fake.registers()).toHaveLength(0);
  });
});
