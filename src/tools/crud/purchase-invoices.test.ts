import { beforeEach, describe, expect, it, vi } from "vitest";
import { registerPurchaseInvoiceTools, type CreatePurchaseInvoicePayload, type PurchaseInvoiceDuplicateRefusalPayload } from "./purchase-invoices.js";
import { parseToolPayload } from "../../__fixtures__/mcp-response.js";
import { logAudit } from "../../audit-log.js";
import type { PurchaseInvoice } from "../../types/api.js";
import { PurchaseInvoicesApi } from "../../api/purchase-invoices.api.js";

vi.mock("../../audit-log.js", () => ({ logAudit: vi.fn() }));

// Astra D2: the granular create / handle-free confirm run the same intake
// duplicate scan as every other purchase writer.

type Result = { isError?: boolean; content: Array<{ text: string }> };

const LEDGER_INVOICE: Partial<PurchaseInvoice> = {
  id: 501, clients_id: 42, number: "INV-1O23", create_date: "2026-11-10", gross_price: 240,
  cl_currencies_id: "EUR", status: "CONFIRMED",
};

function harness(rows: Array<Partial<PurchaseInvoice>>, draft?: Partial<PurchaseInvoice>) {
  const order: string[] = [];
  const purchaseInvoices = {
    connectionFingerprint: "d2-test",
    invalidateListCache: vi.fn(() => { order.push("invalidate"); }),
    listAll: vi.fn(async () => { order.push("listAll"); return structuredClone(rows); }),
    get: vi.fn(async () => structuredClone(draft)),
    createAndSetTotals: vi.fn(async () => ({ id: 777 })),
    confirmWithTotals: vi.fn(async () => ({ code: 200, messages: [] })),
  };
  const api = {
    purchaseInvoices,
    readonly: {
      getVatInfo: vi.fn().mockResolvedValue({ vat_number: "EE123456789" }),
      getPurchaseArticles: vi.fn().mockResolvedValue([{ id: 45, name_est: "X", name_eng: "X", vat_accounts_id: 1510, cl_vat_articles_id: 1, vat_rate_dropdown: "24" }]),
      getAccounts: vi.fn().mockResolvedValue([{ id: 1510, name_est: "X", allows_dimensions: false, is_valid: true }]),
      getAccountDimensions: vi.fn().mockResolvedValue([]),
    },
  };
  const server = { registerTool: vi.fn() };
  registerPurchaseInvoiceTools(server as never, api as never);
  const handler = (name: string) => server.registerTool.mock.calls.find(([n]) => n === name)![2] as (args: Record<string, unknown>) => Promise<Result>;
  return { api, order, create: handler("create_purchase_invoice"), confirm: handler("confirm_purchase_invoice") };
}

function createArgs(changes: Record<string, unknown> = {}) {
  return {
    clients_id: 42, client_name: "Supplier OÜ", number: "INV-1023", create_date: "2026-11-12", journal_date: "2026-11-12",
    term_days: 14, vat_price: 46.45, gross_price: 240,
    items: [{ cl_purchase_articles_id: 45, custom_title: "Service", total_net_price: 193.55 }],
    ...changes,
  };
}

beforeEach(() => vi.mocked(logAudit).mockClear());

describe("create_purchase_invoice duplicate guard (Astra D2)", () => {
  it("holds a numbered invoice against an earlier blank even with an override", async () => {
    const w = harness([{ ...LEDGER_INVOICE, number: " ", cl_currencies_id: "eur" }]);
    const result = await w.create(createArgs({ allow_duplicate_invoice_number: true }));
    expect(parseToolPayload<PurchaseInvoiceDuplicateRefusalPayload>(result.content[0]!.text))
      .toMatchObject({ category: "possible_duplicate_purchase_invoice", existing_invoice_ids: [501] });
    expect(w.api.purchaseInvoices.createAndSetTotals).not.toHaveBeenCalled();
  });

  it("does not let a reused number mask a separate nearby match", async () => {
    const old = { ...LEDGER_INVOICE, id: 498, number: "INV-1023", create_date: "2025-11-12" };
    const w = harness([old, LEDGER_INVOICE]);
    const result = await w.create(createArgs({ allow_duplicate_invoice_number: true }));
    expect(parseToolPayload<PurchaseInvoiceDuplicateRefusalPayload>(result.content[0]!.text))
      .toMatchObject({ category: "possible_duplicate_purchase_invoice", existing_invoice_ids: [498, 501] });
    expect(w.api.purchaseInvoices.createAndSetTotals).not.toHaveBeenCalled();
  });
  it("refuses the same supplier, gross and nearby date under a misread number", async () => {
    const w = harness([LEDGER_INVOICE]);
    const result = await w.create(createArgs());
    expect(result.isError).toBe(true);
    const payload = parseToolPayload<PurchaseInvoiceDuplicateRefusalPayload>(result.content[0]!.text);
    expect(payload.category).toBe("possible_duplicate_purchase_invoice");
    expect(payload.existing_invoice_ids).toEqual([501]);
    expect(w.api.purchaseInvoices.createAndSetTotals).not.toHaveBeenCalled();
    expect(logAudit).not.toHaveBeenCalled();
  });

  it("refuses the same normalized invoice number at any amount", async () => {
    const w = harness([LEDGER_INVOICE]);
    const result = await w.create(createArgs({ number: "inv 1o23", gross_price: 999, vat_price: 0, items: [{ cl_purchase_articles_id: 45, custom_title: "Service", total_net_price: 999, vat_rate_dropdown: "0" }] }));
    const payload = parseToolPayload<PurchaseInvoiceDuplicateRefusalPayload>(result.content[0]!.text);
    expect(payload.category).toBe("duplicate_purchase_invoice");
    expect(payload.existing_invoice_ids).toEqual([501]);
    expect(w.api.purchaseInvoices.createAndSetTotals).not.toHaveBeenCalled();
  });

  it("creates with allow_duplicate_invoice_number and reports the acknowledged invoices", async () => {
    const w = harness([LEDGER_INVOICE]);
    const result = await w.create(createArgs({ allow_duplicate_invoice_number: true }));
    expect(result.isError).toBeUndefined();
    const payload = parseToolPayload<CreatePurchaseInvoicePayload>(result.content[0]!.text);
    expect(payload.id).toBe(777);
    expect(payload.duplicate_override_invoice_ids).toEqual([501]);
    expect(w.api.purchaseInvoices.createAndSetTotals).toHaveBeenCalledOnce();
    expect(vi.mocked(logAudit).mock.calls[0]![0].details).toMatchObject({ duplicate_override_invoice_ids: [501] });
  });

  it("creates the next monthly invoice of the same amount without a warning", async () => {
    const w = harness([LEDGER_INVOICE]);
    const result = await w.create(createArgs({ number: "INV-1053", create_date: "2026-12-10", journal_date: "2026-12-10" }));
    expect(result.isError).toBeUndefined();
    const payload = parseToolPayload<CreatePurchaseInvoicePayload>(result.content[0]!.text);
    expect(payload.duplicate_override_invoice_ids).toBeUndefined();
    expect(w.api.purchaseInvoices.createAndSetTotals).toHaveBeenCalledOnce();
  });

  it.each([
    ["void", { status: "VOID" }],
    ["another supplier", { clients_id: 99 }],
    ["another currency", { cl_currencies_id: "USD" }],
  ])("creates when the ledger invoice is of %s", async (_label, change) => {
    const w = harness([{ ...LEDGER_INVOICE, ...change }]);
    const result = await w.create(createArgs());
    expect(result.isError).toBeUndefined();
    expect(w.api.purchaseInvoices.createAndSetTotals).toHaveBeenCalledOnce();
  });

  it("reads the ledger uncached", async () => {
    const w = harness([]);
    await w.create(createArgs());
    expect(w.order.slice(0, 2)).toEqual(["invalidate", "listAll"]);
  });
});

describe("confirm_purchase_invoice handle-free duplicate guard (Astra D2)", () => {
  const DRAFT: Partial<PurchaseInvoice> = {
    id: 600, clients_id: 42, number: "INV-1023", create_date: "2026-11-12", gross_price: 240, vat_price: 46.45,
    cl_currencies_id: "EUR", status: "PROJECT", items: [],
  };

  it.each([{ status: undefined }, { status: "CONFIRMED" }, { id: 999 }, { clients_id: undefined }])("requires a verified PROJECT draft %j", async change => {
    const w = harness([], { ...DRAFT, ...change });
    const result = await w.confirm({ id: 600 });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("draft_changed");
    expect(w.api.purchaseInvoices.confirmWithTotals).not.toHaveBeenCalled();
  });

  it("refuses registration when the draft changed into a duplicate after the scan", async () => {
    const initial = { ...DRAFT, number: "ORIG", gross_price: 124 };
    const get = vi.fn().mockResolvedValueOnce(initial).mockResolvedValue({ ...DRAFT, number: LEDGER_INVOICE.number });
    const patch = vi.fn();
    const purchaseInvoices = new PurchaseInvoicesApi({ cacheNamespace: "scan-drift", get, patch } as never);
    vi.spyOn(purchaseInvoices, "listAll").mockResolvedValue([initial, LEDGER_INVOICE] as PurchaseInvoice[]);
    const server = { registerTool: vi.fn() };
    registerPurchaseInvoiceTools(server as never, { purchaseInvoices, readonly: harness([]).api.readonly } as never);
    const confirm = server.registerTool.mock.calls.find(([name]) => name === "confirm_purchase_invoice")![2] as (args: { id: number }) => Promise<Result>;
    const result = await confirm({ id: 600 });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("draft_changed");
    expect(purchaseInvoices.listAll).toHaveBeenCalledOnce();
    expect(patch).not.toHaveBeenCalled();
  });

  it("refuses a draft that duplicates a live invoice, without writing", async () => {
    const w = harness([LEDGER_INVOICE, DRAFT], DRAFT);
    const result = await w.confirm({ id: 600 });
    expect(result.isError).toBe(true);
    const payload = parseToolPayload<PurchaseInvoiceDuplicateRefusalPayload>(result.content[0]!.text);
    expect(payload.category).toBe("possible_duplicate_purchase_invoice");
    expect(payload.existing_invoice_ids).toEqual([501]);
    expect(payload.mutation_occurred).toBe(false);
    expect(w.api.purchaseInvoices.confirmWithTotals).not.toHaveBeenCalled();
  });

  it("confirms with allow_duplicate_invoice_number", async () => {
    const w = harness([LEDGER_INVOICE, DRAFT], DRAFT);
    const result = await w.confirm({ id: 600, allow_duplicate_invoice_number: true });
    expect(result.isError).toBeUndefined();
    expect(w.api.purchaseInvoices.confirmWithTotals).toHaveBeenCalledOnce();
  });

  it("leaves the draft itself out of the scan", async () => {
    const w = harness([DRAFT], DRAFT);
    const result = await w.confirm({ id: 600 });
    expect(result.isError).toBeUndefined();
    expect(w.api.purchaseInvoices.confirmWithTotals).toHaveBeenCalledOnce();
  });
});

describe("a 0.00 numbered purchase invoice (Fable B2)", () => {
  // RIK refuses all-zero items, so a 0.00 invoice carries a +x / -x pair (live-accepted 2026-12-06).
  const ZERO = { gross_price: 0, vat_price: 0, items: [
    { cl_purchase_articles_id: 45, custom_title: "Free tier", total_net_price: 0.5, vat_rate_dropdown: "0" },
    { cl_purchase_articles_id: 45, custom_title: "Free tier discount", total_net_price: -0.5, vat_rate_dropdown: "0" },
  ] };

  it("create_purchase_invoice creates it instead of asking for comparison values", async () => {
    const w = harness([LEDGER_INVOICE]);
    const result = await w.create(createArgs(ZERO));
    expect(result.content[0]!.text).not.toContain("purchase_duplicate_comparison_required");
    expect(result.isError).toBeUndefined();
    expect(w.api.purchaseInvoices.createAndSetTotals).toHaveBeenCalledOnce();
  });

  it("still compares the 0.00 gross: another 0.00 invoice of the supplier nearby under another number is held, and the flag lifts it", async () => {
    const w = harness([{ ...LEDGER_INVOICE, gross_price: 0 }]);
    const held = parseToolPayload<PurchaseInvoiceDuplicateRefusalPayload>((await w.create(createArgs(ZERO))).content[0]!.text);
    expect(held).toMatchObject({ category: "possible_duplicate_purchase_invoice", existing_invoice_ids: [501] });
    expect((await w.create(createArgs({ ...ZERO, allow_duplicate_invoice_number: true }))).isError).toBeUndefined();
  });

  it("confirm_purchase_invoice confirms a draft whose gross reads 0", async () => {
    const draft: Partial<PurchaseInvoice> = { id: 600, clients_id: 42, number: "INV-1023", create_date: "2026-11-12", gross_price: 0, vat_price: 0,
      cl_currencies_id: "EUR", status: "PROJECT", items: [] };
    const w = harness([LEDGER_INVOICE, draft], draft);
    const result = await w.confirm({ id: 600 });
    expect(result.content[0]!.text).not.toContain("purchase_duplicate_comparison_required");
    expect(w.api.purchaseInvoices.confirmWithTotals).toHaveBeenCalledOnce();
  });

  it("confirm_purchase_invoice on a draft whose gross reads null stays held and points at update_purchase_invoice (Fable verify V2)", async () => {
    const draft: Partial<PurchaseInvoice> = { id: 600, clients_id: 42, number: "INV-1023", create_date: "2026-11-12", gross_price: null as unknown as number,
      vat_price: 0, cl_currencies_id: "EUR", status: "PROJECT", items: [] };
    const w = harness([LEDGER_INVOICE, draft], draft);
    const result = await w.confirm({ id: 600 });
    expect(result.isError).toBe(true);
    const payload = parseToolPayload<PurchaseInvoiceDuplicateRefusalPayload>(result.content[0]!.text);
    expect(payload.category).toBe("purchase_duplicate_comparison_required");
    expect(payload.next_action).toContain("update_purchase_invoice");
    expect(payload.next_action).not.toContain("Supply the original document comparison values");
    expect(w.api.purchaseInvoices.confirmWithTotals).not.toHaveBeenCalled();
  });

  it("a blank-number amount/date match does not recommend allow_duplicate_invoice_number, which cannot lift it", async () => {
    const blank = { ...LEDGER_INVOICE, number: "", gross_price: 240, create_date: "2026-11-12" };
    const w = harness([blank]);
    const result = await w.create(createArgs({ number: "", allow_duplicate_invoice_number: true }));
    const payload = parseToolPayload<PurchaseInvoiceDuplicateRefusalPayload>(result.content[0]!.text);
    expect(payload.category).toBe("possible_duplicate_purchase_invoice");
    expect(payload.next_action).not.toContain("allow_duplicate_invoice_number");
    expect(w.api.purchaseInvoices.createAndSetTotals).not.toHaveBeenCalled();
  });
});

describe("create_purchase_invoice with every item at price 0", () => {
  it("is refused before any read or write: RIK requires one nonzero item", async () => {
    const w = harness([LEDGER_INVOICE]);
    const result = await w.create(createArgs({
      gross_price: 0, vat_price: 0,
      items: [
        { cl_purchase_articles_id: 45, custom_title: "Free tier", total_net_price: 0, vat_rate_dropdown: "0" },
        { cl_purchase_articles_id: 45, custom_title: "Free add-on", unit_net_price: 0, amount: 3, vat_rate_dropdown: "0" },
      ],
    }));
    expect(result.isError).toBe(true);
    const payload = parseToolPayload<{ code: string; error: string; next_action: string }>(result.content[0]!.text);
    expect(payload.code).toBe("purchase_items_all_zero_price");
    expect(payload.error).toContain("nonzero price");
    expect(payload.next_action).toContain("nonzero price");
    expect(w.api.purchaseInvoices.listAll).not.toHaveBeenCalled();
    expect(w.api.purchaseInvoices.createAndSetTotals).not.toHaveBeenCalled();
  });
});
