import { afterEach, describe, expect, it, vi } from "vitest";
import { cache } from "../api/base-resource.js";
import { SALE_HEADER, setupSaleTools, type Row } from "../__fixtures__/sale-tools.js";
import { HttpError } from "../http-client.js";
import { wrapUntrustedOcr } from "../mcp-json.js";

vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));
afterEach(() => { vi.unstubAllGlobals(); cache.invalidate(); });

// Live 2027-01-02: RIK refuses a sale invoice without a template or with a number that is not numeric (409).
const SECOND = { id: 2, name: "English template", is_default: false, cl_languages_id: "ENG" };

describe.each(["direct", "guided"] as const)("sale invoice template and number, %s route", route => {
  const noTemplate = { cl_templates_id: undefined };
  const setup = async (templates: Row[] = [], defaultId: number | null = 1) => {
    const s = await setupSaleTools();
    (s.ledger.reference.templates as unknown as Row[]).push(...templates);
    vi.spyOn(s.api.readonly, "getInvoiceInfo").mockResolvedValue({ cl_templates_id: defaultId } as never);
    s.create.mockClear();
    return s;
  };

  it.each([
    ["the only template", [], null, 1],
    ["the template of the invoice settings", [SECOND], 2, 2],
  ] as [string, Row[], number | null, number][])("uses %s", async (_label, templates, defaultId, expected) => {
    const s = await setup(templates, defaultId);
    const answer = await s.run[route]({ ...noTemplate, items: [s.line(1)] });
    expect(answer.error).toBeUndefined();
    expect(s.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ cl_templates_id: expected }));
  });

  it.each([["no default", null], ["a default that is not in the list", 99]])("asks for one of several templates when there is %s", async (_label, defaultId) => {
    const s = await setup([SECOND], defaultId);
    const answer = route === "guided" ? (await s.guided({ ...noTemplate, items: [s.line(1)] })).prepared : await s.run.direct({ ...noTemplate, items: [s.line(1)] });
    expect(answer).toMatchObject({ category: "invoice_template_required", error: expect.stringMatching(/cl_templates_id.*1.*Default template.*2.*English template/s) });
    expect(answer.plan_handle).toBeUndefined();
    expect(s.create).not.toHaveBeenCalled();
  });

  it("keeps a given template without reading the templates", async () => {
    const s = await setup([SECOND]);
    const templates = vi.spyOn(s.api.readonly, "getTemplates");
    expect((await s.run[route]({ cl_templates_id: 2, items: [s.line(1)] })).error).toBeUndefined();
    expect(s.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ cl_templates_id: 2 }));
    expect(templates).not.toHaveBeenCalled();
  });

  it.each(["TEST830", "31K", "8.5"])("refuses the number %s before approval", async number_suffix => {
    const s = await setup();
    const payload = { number_suffix, items: [s.line(1)] };
    const answer = route === "guided" ? (await s.guided(payload)).prepared : await s.run.direct(payload);
    expect(answer).toMatchObject({ category: "invoice_number_not_numeric", error: expect.stringContaining("digits") });
    expect(answer.plan_handle).toBeUndefined();
    expect(s.create).not.toHaveBeenCalled();
  });
});

describe("guided sale invoice create", () => {
  it("shows the template it chose and refuses when the default changes after the review", async () => {
    const s = await setupSaleTools();
    (s.ledger.reference.templates as unknown as Row[]).push(SECOND);
    const info = vi.spyOn(s.api.readonly, "getInvoiceInfo").mockResolvedValue({ cl_templates_id: 2 });
    const { prepared, execute } = await s.guided({ cl_templates_id: undefined, items: [s.line(1)] });
    expect(prepared.projection!.invoice_template).toMatchObject({ id: 2, name: expect.stringContaining("English template"), default: true });
    s.create.mockClear();
    info.mockResolvedValue({ cl_templates_id: 1 });
    expect(await execute!()).toMatchObject({ category: "plan_drift", error: expect.stringContaining("template") });
    expect(s.create).not.toHaveBeenCalled();
  });

  it.each([["rolled back", false], ["left active", true]])("keeps RIK's reason when the new customer is %s", async (_label, cleanupFails) => {
    const s = await setupSaleTools();
    const upstream_detail = wrapUntrustedOcr("Please fill required field");
    s.create.mockRejectedValue(new HttpError("API request failed: POST /sale_invoices → 409", 409, "POST", "/sale_invoices", { upstream_detail }));
    if (cleanupFails) vi.spyOn(s.api.clients, "deactivate").mockRejectedValue(new Error("network down"));
    const args = { action: "create", payload: { ...SALE_HEADER, clients_id: undefined, client: { name: "New Person", is_physical_entity: true }, items: [s.line(1)] } };
    const prepared = await s.call("manage_sale_invoice", { ...args, mode: "prepare" });
    expect(await s.call("manage_sale_invoice", { ...args, mode: "execute", plan_handle: prepared.plan_handle })).toMatchObject({
      category: cleanupFails ? "client_rollback_indeterminate" : "invoice_create_failed_client_rolled_back", upstream_detail: expect.stringContaining("Please fill required field") });
  });
});
