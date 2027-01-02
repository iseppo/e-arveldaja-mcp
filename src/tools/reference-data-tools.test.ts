import { parseMcpResponse } from "../mcp-json.js";
import { describe, expect, it, vi, beforeEach } from "vitest";

vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));

import { registerReferenceDataTools } from "./reference-data-tools.js";
import { logAudit } from "../audit-log.js";

describe("registerReferenceDataTools", () => {
  it("keeps the public reference-data tool surface registered", () => {
    const server = { registerTool: vi.fn() };
    const api = {
      readonly: {},
    };

    registerReferenceDataTools(server as never, api as never);

    expect(server.registerTool.mock.calls.map(([name]) => name)).toEqual([
      "list_accounts",
      "list_account_dimensions",
      "list_currencies",
      "list_sale_articles",
      "list_purchase_articles",
      "list_templates",
      "list_projects",
      "get_invoice_info",
      "update_invoice_info",
      "get_vat_info",
      "list_invoice_series",
      "get_invoice_series",
      "create_invoice_series",
      "update_invoice_series",
      "delete_invoice_series",
      "list_bank_accounts",
      "get_bank_account",
      "create_bank_account",
      "update_bank_account",
      "delete_bank_account",
    ]);
  });
});

function makeReadonly() {
  return {
    updateInvoiceInfo: vi.fn().mockResolvedValue({ code: 200 }),
    getInvoiceSeriesOne: vi.fn().mockResolvedValue({ id: 3, number_prefix: "2026-" }),
    updateInvoiceSeries: vi.fn().mockResolvedValue({ code: 200 }),
    deleteInvoiceSeries: vi.fn().mockResolvedValue({ code: 200 }),
    getBankAccount: vi.fn().mockResolvedValue({ id: 5, account_name_est: "LHV" }),
    updateBankAccount: vi.fn().mockResolvedValue({ code: 200 }),
    deleteBankAccount: vi.fn().mockResolvedValue({ code: 200 }),
  };
}

function register(readonly: ReturnType<typeof makeReadonly>): Record<string, (args: any) => Promise<any>> {
  const handlers: Record<string, (args: any) => Promise<any>> = {};
  const server = { registerTool: vi.fn((name: string, _config: unknown, cb: any) => { handlers[name] = cb; }) };
  registerReferenceDataTools(server as never, { readonly } as never);
  return handlers;
}

describe("list_account_dimensions", () => {
  it("filters by account_id and returns all dimensions without it", async () => {
    const dims = [
      { id: 11, accounts_id: 1020, title_est: "LHV" },
      { id: 22, accounts_id: 1020, title_est: "Wise" },
      { id: 33, accounts_id: 1360, title_est: "Isik" },
    ];
    const readonly = { ...makeReadonly(), getAccountDimensions: vi.fn().mockResolvedValue(dims) };
    const handlers = register(readonly as never);
    const ids = (r: { content: Array<{ text: string }> }) => (parseMcpResponse(r.content[0]!.text) as Array<{ id: number }>).map(d => d.id);
    expect(ids(await handlers.list_account_dimensions({ account_id: 1020 }))).toEqual([11, 22]);
    expect(ids(await handlers.list_account_dimensions({}))).toEqual([11, 22, 33]);
  });
});

describe("reference-data edit tools", () => {
  beforeEach(() => vi.clearAllMocks());

  describe.each([
    ["create_invoice_series", "createInvoiceSeries", "getInvoiceSeries", { number_prefix: "27-", number_start_value: 1, term_days: 7, is_active: true, is_default: false }, { number_prefix: "27-", number_start_value: 1 }, "list_invoice_series"],
    ["create_bank_account", "createBankAccount", "getBankAccounts", { account_name_est: "LHV", account_no: "EE000000000000000001" }, { account_no: "EE00 0000 0000 0000 0001" }, "list_bank_accounts"],
  ])("%s", (tool, method, listMethod, args, same, find) => {
    const other = { id: 1, number_prefix: "26-", number_start_value: 1, account_no: "EE000000000000000009" };
    const run = (answer: object, ...lists: unknown[][]) => {
      const list = vi.fn();
      for (const rows of lists) list.mockResolvedValueOnce(rows);
      list.mockRejectedValue(new Error("no further read expected"));
      const readonly = { ...makeReadonly(), [method]: vi.fn().mockResolvedValue({ code: 200, messages: [], ...answer }), [listMethod]: list };
      return { list, done: register(readonly)[tool]!(args) };
    };

    it("does not read the list back when the answer names the ID", async () => {
      const { list, done } = run({ created_object_id: 7 }, [other]);
      expect(parseMcpResponse((await done).content[0].text)).toMatchObject({ action: "created", id: 7 });
      expect(list).toHaveBeenCalledTimes(1);
    });

    it("finds the one new matching record when the answer names no ID", async () => {
      const { done } = run({}, [other], [other, { id: 8, ...same }]);
      expect(parseMcpResponse((await done).content[0].text)).toMatchObject({ action: "created", id: 8 });
      expect(logAudit).toHaveBeenCalledWith(expect.objectContaining({ action: "CREATED", entity_id: 8 }));
    });

    it.each([
      ["nothing new is there", [[other], [other]]],
      ["only an older matching record is there", [[{ id: 2, ...same }], [{ id: 2, ...same }]]],
      ["two new records match", [[other], [other, { id: 8, ...same }, { id: 9, ...same }]]],
      ["the new record is a different one", [[], [other]]],
      ["the list cannot be read back", [[other]]],
      ["the list could not be read before", []],
    ] as Array<[string, unknown[][]]>)("reports an unknown outcome when %s", async (_name, lists) => {
      await expect(run({}, ...lists).done).rejects.toMatchObject({ category: "mutation_indeterminate", message: expect.stringContaining(find) });
      expect(logAudit).not.toHaveBeenCalled();
    });
  });

  it("update_invoice_info forwards only the set fields and audits the changed keys", async () => {
    const readonly = makeReadonly();
    const handlers = register(readonly);

    await handlers.update_invoice_info({ email: "billing@x.ee", phone: undefined, address: "Tartu mnt 1" });

    expect(readonly.updateInvoiceInfo).toHaveBeenCalledWith({ email: "billing@x.ee", address: "Tartu mnt 1" });
    expect(logAudit).toHaveBeenCalledWith(expect.objectContaining({
      tool: "update_invoice_info", action: "UPDATED", entity_type: "invoice_info",
      details: { fields: ["email", "address"] },
    }));
  });

  it("update_invoice_info forwards fax and preserves an explicit null (clear) for invoice_company_name", async () => {
    const readonly = makeReadonly();
    const handlers = register(readonly);

    await handlers.update_invoice_info({ fax: "+372 600 0000", invoice_company_name: null });

    // null is a meaningful value (clear the field) — pruneUndefined must keep it.
    expect(readonly.updateInvoiceInfo).toHaveBeenCalledWith({ fax: "+372 600 0000", invoice_company_name: null });
    expect(logAudit).toHaveBeenCalledWith(expect.objectContaining({
      tool: "update_invoice_info", action: "UPDATED", entity_type: "invoice_info",
      details: { fields: ["fax", "invoice_company_name"] },
    }));
  });

  it("update_invoice_info rejects an empty patch without calling the API", async () => {
    const readonly = makeReadonly();
    const handlers = register(readonly);

    const res = await handlers.update_invoice_info({});

    expect(readonly.updateInvoiceInfo).not.toHaveBeenCalled();
    expect(res.content[0].text).toContain("at least one");
    expect(logAudit).not.toHaveBeenCalled();
  });

  it("update_bank_account strips sandbox markers from patched fields before the API", async () => {
    const readonly = makeReadonly();
    const handlers = register(readonly);
    const nonce = "deadbeef";
    const wrap = (s: string) => `<<UNTRUSTED_OCR_START:${nonce}>>\n${s}\n<<UNTRUSTED_OCR_END:${nonce}>>`;

    await handlers.update_bank_account({ id: 5, account_name_est: wrap("LHV Pank") });

    expect(readonly.updateBankAccount).toHaveBeenCalledWith(5, { account_name_est: "LHV Pank" });
  });

  it("get_invoice_series fetches a single series by id", async () => {
    const readonly = makeReadonly();
    const handlers = register(readonly);

    const res = await handlers.get_invoice_series({ id: 3 }) as { content: Array<{ text: string }> };

    expect(readonly.getInvoiceSeriesOne).toHaveBeenCalledWith(3);
    expect(res.content[0]!.text).toContain("2026-");
  });

  it("get_bank_account fetches a single bank account by id", async () => {
    const readonly = makeReadonly();
    const handlers = register(readonly);

    const res = await handlers.get_bank_account({ id: 5 }) as { content: Array<{ text: string }> };

    expect(readonly.getBankAccount).toHaveBeenCalledWith(5);
    expect(res.content[0]!.text).toContain("LHV");
  });

  it("update_invoice_series patches by id and audits with the entity id", async () => {
    const readonly = makeReadonly();
    const handlers = register(readonly);

    await handlers.update_invoice_series({ id: 7, number_prefix: "2026-", is_default: true });

    expect(readonly.updateInvoiceSeries).toHaveBeenCalledWith(7, { number_prefix: "2026-", is_default: true });
    expect(logAudit).toHaveBeenCalledWith(expect.objectContaining({
      tool: "update_invoice_series", action: "UPDATED", entity_type: "invoice_series", entity_id: 7,
    }));
  });

  it("update_invoice_series rejects an id-only call (no fields to change)", async () => {
    const readonly = makeReadonly();
    const handlers = register(readonly);

    const res = await handlers.update_invoice_series({ id: 7 });

    expect(readonly.updateInvoiceSeries).not.toHaveBeenCalled();
    expect(res.content[0].text).toContain("at least one");
  });

  it("delete_invoice_series deletes by id and audits DELETED", async () => {
    const readonly = makeReadonly();
    const handlers = register(readonly);

    await handlers.delete_invoice_series({ id: 3 });

    expect(readonly.deleteInvoiceSeries).toHaveBeenCalledWith(3);
    expect(logAudit).toHaveBeenCalledWith(expect.objectContaining({
      tool: "delete_invoice_series", action: "DELETED", entity_type: "invoice_series", entity_id: 3,
    }));
  });

  it("update_bank_account patches by id and prunes undefined fields", async () => {
    const readonly = makeReadonly();
    const handlers = register(readonly);

    await handlers.update_bank_account({ id: 5, account_name_est: "LHV", swift_code: undefined, show_in_sale_invoices: false });

    expect(readonly.updateBankAccount).toHaveBeenCalledWith(5, { account_name_est: "LHV", show_in_sale_invoices: false });
    expect(logAudit).toHaveBeenCalledWith(expect.objectContaining({
      tool: "update_bank_account", action: "UPDATED", entity_type: "bank_account", entity_id: 5,
    }));
  });

  it("update_bank_account rejects an id-only call", async () => {
    const readonly = makeReadonly();
    const handlers = register(readonly);

    const res = await handlers.update_bank_account({ id: 5 });

    expect(readonly.updateBankAccount).not.toHaveBeenCalled();
    expect(res.content[0].text).toContain("at least one");
  });

  it("delete_bank_account deletes by id and audits DELETED", async () => {
    const readonly = makeReadonly();
    const handlers = register(readonly);

    await handlers.delete_bank_account({ id: 9 });

    expect(readonly.deleteBankAccount).toHaveBeenCalledWith(9);
    expect(logAudit).toHaveBeenCalledWith(expect.objectContaining({
      tool: "delete_bank_account", action: "DELETED", entity_type: "bank_account", entity_id: 9,
    }));
  });
});
