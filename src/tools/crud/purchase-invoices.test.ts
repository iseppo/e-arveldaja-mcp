import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerPurchaseInvoiceTools, type CreatePurchaseInvoicePayload, type PurchaseInvoiceDuplicateRefusalPayload } from "./purchase-invoices.js";
import { parseToolPayload } from "../../__fixtures__/mcp-response.js";
import { logAudit } from "../../audit-log.js";
import type { PurchaseInvoice } from "../../types/api.js";
import { InvoiceCreationError, PurchaseInvoicesApi } from "../../api/purchase-invoices.api.js";
import { createTestRuntimeSafetyContext } from "../../__fixtures__/runtime-safety.js";
import { issuePurchaseInvoiceConfirmPlan } from "../../purchase-invoice-confirm-plan.js";
import { withPurchaseInvoiceLock } from "../../documents/purchase-invoice-lock.js";
import { wiseEcbFetch } from "../../__fixtures__/wise-ecb.js";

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
      getPurchaseArticles: vi.fn().mockResolvedValue([{ id: 45, accounts_id: 5000, name_est: "X", name_eng: "X", vat_accounts_id: 1510, cl_vat_articles_id: 1, vat_rate_dropdown: "24" }]),
      getAccounts: vi.fn().mockResolvedValue([
        { id: 1510, name_est: "X", allows_dimensions: false, is_valid: true },
        { id: 5000, name_est: "Kulu", account_type_est: "Kulud", allows_dimensions: false, is_valid: true },
      ]),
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

it.each(["failed", "unknown", "deleted"] as const)("audits the known CRUD creation after follow-up failure (%s)", async cleanup => {
  const w = harness([]);
  const failure = new InvoiceCreationError("private upstream text", 17, { cleanup });
  w.api.purchaseInvoices.createAndSetTotals.mockRejectedValueOnce(failure);
  await expect(w.create(createArgs())).rejects.toBe(failure);
  const entries = vi.mocked(logAudit).mock.calls.map(([entry]) => entry);
  expect(entries.map(entry => entry.action)).toEqual(cleanup === "deleted" ? ["CREATED", "DELETED"] : ["CREATED"]);
  for (const entry of entries) expect(entry).toMatchObject({
    tool: "create_purchase_invoice", entity_type: "purchase_invoice", entity_id: 17,
    details: { follow_up_failed: true, cleanup, automatic_retry_forbidden: true },
  });
  expect(JSON.stringify(entries)).not.toMatch(/private upstream text|Supplier OÜ|INV-1023/);
});

it("create_purchase_invoice refuses an unsupported reverse-charge option before any write (Astra high N1)", async () => {
  const w = harness([]);
  await expect(w.create(createArgs({ vat_price: 0, gross_price: 193.55,
    items: [{ cl_purchase_articles_id: 45, custom_title: "Service", total_net_price: 193.55, vat_rate_dropdown: "0", reversed_vat_id: 99 }] })))
    .rejects.toThrow(/reversed_vat_id" must be a reverse-charge option 1-9/);
  expect(w.api.purchaseInvoices.createAndSetTotals).not.toHaveBeenCalled();
});

it("create_purchase_invoice sends the article's account for an item without one, and refuses an article without an account before any write", async () => {
  const w = harness([]);
  await w.create(createArgs());
  expect((w.api.purchaseInvoices.createAndSetTotals.mock.calls[0] as unknown[])[0]).toMatchObject({ items: [{ cl_purchase_articles_id: 45, purchase_accounts_id: 5000 }] });

  const refused = harness([]);
  refused.api.readonly.getPurchaseArticles.mockResolvedValue([{ id: 45, name_est: "X", name_eng: "X", vat_accounts_id: 1510, cl_vat_articles_id: 1 }]);
  const result = await refused.create(createArgs());
  expect(result.isError).toBe(true);
  expect(parseToolPayload<{ details: string[] }>(result.content[0]!.text).details).toEqual([expect.stringMatching(/^Item 1 has no purchase_accounts_id/)]);
  expect(refused.api.purchaseInvoices.createAndSetTotals).not.toHaveBeenCalled();
});

it("create_purchase_invoice warns, never refuses, for a supplier whose recent invoices came in as e-invoices", async () => {
  const w = harness([{ ...LEDGER_INVOICE, number: "EA-9", create_date: "2026-10-10", gross_price: 12, payment_type: "E-arve" }]);
  const payload = parseToolPayload<CreatePurchaseInvoicePayload>((await w.create(createArgs())).content[0]!.text);
  expect(w.api.purchaseInvoices.createAndSetTotals).toHaveBeenCalledOnce();
  expect(payload.einvoice_supplier).toMatchObject({ code: "supplier_sends_einvoices", einvoice_invoice_ids: [501] });
  expect(payload.einvoice_supplier?.next_action).toContain("delete draft 777");
  expect(payload.warnings).toEqual([expect.stringContaining("supplier_sends_einvoices")]);
});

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

describe("create_purchase_invoice ECB rate check (advisory)", () => {
  const usd = (rate: number, date: string) => createArgs({ cl_currencies_id: "USD", currency_rate: rate, create_date: date, journal_date: date });
  /** ECB answered by the fixture; every other host (the EMTA fake) by the test setup's fetch. */
  const stubEcb = (rates: Record<string, string>) => {
    const unit = globalThis.fetch;
    const ecb = wiseEcbFetch(rates);
    vi.stubGlobal("fetch", (url: string, init: { signal: AbortSignal }) => String(url).includes("data-api.ecb.europa.eu") ? ecb(url, init) : unit(url, init));
  };
  afterEach(() => vi.unstubAllGlobals());

  it("creates the invoice and reports a rate 2 % off ECB with the proposed correction, never applying it", async () => {
    stubEcb({ USD: "1.1600" });
    const w = harness([]);
    const payload = parseToolPayload<CreatePurchaseInvoicePayload>((await w.create(usd(1.1368, "2026-11-04"))).content[0]!.text);
    expect(payload.id).toBe(777);
    expect(payload.ecb_rate_check).toMatchObject({ current_rate: 1.1368, ecb_rate: 1.16, ecb_rate_date: "2026-11-04", applied: false,
      proposed_correction: { currency_rate: 1.16, base_gross_price: 206.9 } });
    expect(w.api.purchaseInvoices.createAndSetTotals).toHaveBeenCalledOnce();
    expect((w.api.purchaseInvoices.createAndSetTotals.mock.calls[0] as unknown[])[0]).toMatchObject({ currency_rate: 1.1368 });
  });

  it("reports nothing within tolerance and only a note when the ECB is unreachable", async () => {
    stubEcb({ USD: "1.1600" });
    const within = parseToolPayload<CreatePurchaseInvoicePayload>((await harness([]).create(usd(1.161, "2026-11-05"))).content[0]!.text);
    expect(within).not.toHaveProperty("ecb_rate_check");
    expect(within).not.toHaveProperty("ecb_rate_note");
    vi.unstubAllGlobals();
    const offline = parseToolPayload<CreatePurchaseInvoicePayload>((await harness([]).create(usd(1, "2026-11-03"))).content[0]!.text);
    expect(offline.id).toBe(777);
    expect(offline).not.toHaveProperty("ecb_rate_check");
    expect(offline.ecb_rate_note).toMatch(/^ECB rate check skipped/);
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

  it.each([
    { number: "INV-1023", gross_price: 0, ledger: [{ ...LEDGER_INVOICE, gross_price: 0 }], override: false, ids: [501] },
    { number: " ", gross_price: 240, ledger: [LEDGER_INVOICE], override: true, ids: [501] },
    { number: "INV-1023", gross_price: 240, ledger: [{ ...LEDGER_INVOICE, number: "" }], override: true, ids: [501] },
    { number: "INV-1023", gross_price: 240, ledger: [
      LEDGER_INVOICE, { ...LEDGER_INVOICE, id: 502, number: "INV-1023", gross_price: 90 },
    ], override: true, ids: [502, 501] },
  ])("holds numbered zero or non-overridable matches for $number / $ids", async ({ number, gross_price, ledger, override, ids }) => {
    const draft = { ...DRAFT, number, gross_price };
    const w = harness([draft, ...ledger], draft);
    const result = await w.confirm({ id: 600, allow_duplicate_invoice_number: override });
    expect(parseToolPayload<PurchaseInvoiceDuplicateRefusalPayload>(result.content[0]!.text))
      .toMatchObject({ category: "possible_duplicate_purchase_invoice", existing_invoice_ids: ids, mutation_occurred: false });
    expect(w.api.purchaseInvoices.confirmWithTotals).not.toHaveBeenCalled();
  });

  it.each([undefined, 0, -240])("requires a positive gross for blank references (%s)", async gross_price => {
    const w = harness([], { ...DRAFT, number: " ", gross_price });
    const result = await w.confirm({ id: 600, allow_duplicate_invoice_number: true });
    expect(result.content[0]!.text).toContain("purchase_duplicate_comparison_required");
    expect(w.api.purchaseInvoices.confirmWithTotals).not.toHaveBeenCalled();
  });
});

describe("confirmation scan and first write boundary", () => {
  const draft: PurchaseInvoice = {
    id: 600, status: "PROJECT", clients_id: 42, client_name: "Supplier", number: "A",
    create_date: "2026-11-12", journal_date: "2026-11-12", term_days: 0, cl_currencies_id: "EUR",
    gross_price: 120, vat_price: 20, net_price: 100,
    items: [{ custom_title: "Service", amount: 1, total_net_price: 100, vat_amount: 24, vat_rate_dropdown: "24" }],
  };
  function setup() {
    const runtime = createTestRuntimeSafetyContext();
    const patch = vi.fn();
    const get = vi.fn().mockResolvedValue(draft);
    const purchaseInvoices = new PurchaseInvoicesApi({ cacheNamespace: "confirm-scan", get, patch } as never);
    const list = vi.spyOn(purchaseInvoices, "listAll").mockResolvedValue([draft]);
    const server = { registerTool: vi.fn() };
    registerPurchaseInvoiceTools(server as never, { purchaseInvoices, readonly: harness([]).api.readonly } as never, runtime);
    const confirm = server.registerTool.mock.calls.find(([name]) => name === "confirm_purchase_invoice")![2] as
      (args: Record<string, unknown>) => Promise<Result>;
    function expectNoWrites() {
      // Both totals updates and /register use PATCH. confirm() itself also performs the final read.
      expect(patch).not.toHaveBeenCalled();
    }
    return { runtime, get, purchaseInvoices, list, confirm, expectNoWrites };
  }

  it("scans after acquiring the lock and refuses a different number matching only the corrected gross", async () => {
    const w = setup();
    const approved_correction = await w.purchaseInvoices.previewTotalsCorrection(600, true);
    expect(approved_correction.proposed_gross_price).toBe(124);
    const invalidate = vi.spyOn(w.purchaseInvoices, "invalidateListCache");
    let pending!: Promise<Result>;
    await withPurchaseInvoiceLock(w, async () => {
      pending = w.confirm({ id: 600, recalculate_totals: true, approved_correction });
      await new Promise(resolve => setImmediate(resolve));
      expect(invalidate).not.toHaveBeenCalled();
      expect(w.list).not.toHaveBeenCalled();
      w.list.mockResolvedValue([draft, { ...draft, id: 601, number: "B", gross_price: 124 }]);
    });
    const result = await pending;
    expect(invalidate).toHaveBeenCalledBefore(w.list);
    expect(parseToolPayload<PurchaseInvoiceDuplicateRefusalPayload>(result.content[0]!.text))
      .toMatchObject({ category: "possible_duplicate_purchase_invoice", existing_invoice_ids: [601] });
    w.expectNoWrites();
  });

  it.each(["before scan", "after scan"])("rejects correction drift %s", async when => {
    const w = setup();
    const approved_correction = await w.purchaseInvoices.previewTotalsCorrection(600, true);
    if (when === "after scan") w.get.mockResolvedValueOnce(draft);
    w.get.mockResolvedValue({ ...draft, number: "changed" });
    const result = await w.confirm({ id: 600, recalculate_totals: true, approved_correction });
    expect(result.content[0]!.text).toContain(when === "after scan" ? "draft_changed" : "correction_preview_mismatch");
    expect(w.list).toHaveBeenCalledOnce();
    w.expectNoWrites();
  });

  it("consumes the reviewed fingerprint and refuses a changed draft before the rescan", async () => {
    const w = setup();
    const plan_handle = issuePurchaseInvoiceConfirmPlan(w.runtime, draft);
    w.get.mockResolvedValue({ ...draft, number: "changed" });
    const result = await w.confirm({ id: 600, plan_handle });
    expect(result.content[0]!.text).toContain("draft_changed");
    expect(() => w.runtime.planStore.consume(plan_handle, "purchase_invoice_pdf_confirm")).toThrow();
    // A changed draft never reaches the duplicate rescan, whose refusal would mint a fresh handle for it.
    expect(w.list).not.toHaveBeenCalled();
    w.expectNoWrites();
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
