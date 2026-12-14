import { runWithToolProfile } from "../tool-profile.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { InvoiceCreationError, PurchaseInvoicesApi, normalizeItemsForNonVat, predictPurchaseItemAmounts, previewPurchaseInvoiceTotals } from "./purchase-invoices.api.js";
import { toolError } from "../tool-error.js";
import { fakeEarveldaja, resetApiCaches } from "../__fixtures__/nondeductible-vat.js";
import { cache } from "./base-resource.js";
import { HttpError } from "../http-client.js";
import { draftFingerprint } from "../documents/purchase-draft-verification.js";

vi.mock("../logger.js", () => ({ log: vi.fn() }));
vi.mock("../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));

function h05Invoice(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    clients_id: 10,
    client_name: "Supplier OÜ",
    number: "PI-1",
    create_date: "2026-03-01",
    journal_date: "2026-03-01",
    term_days: 0,
    status: "PROJECT",
    cl_currencies_id: "EUR",
    net_price: 100,
    vat_price: 23.99,
    gross_price: 123.99,
    currency_rate: 1,
    base_net_price: 100,
    base_vat_price: 23.99,
    base_gross_price: 123.99,
    items: [{
      id: 11,
      custom_title: "Consulting",
      purchase_accounts_id: 5230,
      amount: 1,
      total_net_price: 100,
      vat_amount: 24,
      vat_rate_dropdown: "24",
    }],
    ...overrides,
  };
}

function h05Api(get: ReturnType<typeof vi.fn>) {
  const patch = vi.fn().mockResolvedValue({ code: 200, messages: [] });
  const api = new PurchaseInvoicesApi({
    cacheNamespace: "h05",
    get,
    patch,
  } as any);
  return { api, patch };
}

describe("reviewed PDF draft register guard", () => {
  beforeEach(() => cache.invalidate());
  it.each([
    ["phantom USD VAT", true, { cl_currencies_id: "USD", currency_rate: 1.25, base_net_price: 50, base_vat_price: 30, base_gross_price: 80 }, { base_total_net_price: 80 }],
    ["wrong USD row", true, { cl_currencies_id: "USD", currency_rate: 1.25, base_net_price: 80, base_vat_price: 0, base_gross_price: 80 }, { base_total_net_price: 8000 }],
    ["wrong USD gross", true, { cl_currencies_id: "USD", currency_rate: 1.25, base_net_price: 8000, base_vat_price: 0, base_gross_price: 8000 }, { base_total_net_price: 8000 }],
    ["reverse rates", true, {}, { reversed_vat_id: 1, vat_rate_dropdown: "24", vat_rate: 999, vat_amount: 999 }],
    ["folded rates", false, { gross_price: 1099, base_gross_price: 1099 }, { vat_rate_dropdown: "24", vat_rate: 0, vat_amount: 999 }],
    ["folded zero rate", false, { gross_price: 1099, base_gross_price: 1099 }, { vat_rate_dropdown: "0", vat_amount: 999 }],
    ["reverse VAT", true, {}, { reversed_vat_id: 1, vat_amount: -999, project_no_vat_gross_price: 550 }],
    ["folded VAT", false, { gross_price: 1099, base_gross_price: 1099 }, { vat_rate_dropdown: "24", vat_amount: 999 }],
  ] as const)("blocks contradictory %s before register", async (_label, registered, header, line) => {
    const invoice = h05Invoice({ net_price: 100, gross_price: 100, vat_price: 0, base_gross_price: 100, base_vat_price: 0,
      ...header, items: [{ ...h05Invoice().items[0], vat_rate_dropdown: "0", vat_amount: 0, ...line }] });
    const { api, patch } = h05Api(vi.fn().mockResolvedValue(invoice));
    await expect(api.confirmWithTotals(1, registered)).rejects.toThrow();
    expect(patch).not.toHaveBeenCalled();
  });
  it.each([
    { clients_id: 99 }, { notes: "changed" }, { gross_price: 777 },
    { currency_rate: 2 }, { future_material_field: "changed" },
    { status: "CONFIRMED" }, { id: 2 },
    { items: [{ ...h05Invoice().items[0], purchase_accounts_id: 999 }] },
    { items: [{ ...h05Invoice().items[0], purchase_accounts_dimensions_id: 123 }] },
  ])("refuses material drift %j without register", async change => {
    const draft = h05Invoice();
    const { api, patch } = h05Api(vi.fn().mockResolvedValue({ ...draft, ...change }));
    await expect(api.confirmWithTotals(1, true, { expectedDraftFingerprint: draftFingerprint(draft as any) } as any))
      .rejects.toMatchObject({ code: "draft_changed" });
    expect(patch).not.toHaveBeenCalled();
  });
  it("reads fresh before register, ignoring a stale per-ID cache", async () => {
    const draft = h05Invoice();
    const get = vi.fn().mockResolvedValue(draft);
    const { api, patch } = h05Api(get);
    await api.get(1);
    get.mockResolvedValue({ ...draft, notes: "backend drift" });
    await expect(api.confirmWithTotals(1, true, { expectedDraftFingerprint: draftFingerprint(draft as any) } as any))
      .rejects.toMatchObject({ code: "draft_changed" });
    // The first fresh read already disproves the reviewed snapshot.
    expect(get).toHaveBeenCalledTimes(2);
    expect(patch).not.toHaveBeenCalled();
  });
  it("binds both the VAT proof and the final register read to the approved snapshot", async () => {
    const good = h05Invoice();
    const bad = h05Invoice({ items: [{ ...good.items[0], vat_amount: -75.99 }] });
    for (const reviewed of [good, bad]) {
      const { api, patch } = h05Api(vi.fn().mockResolvedValueOnce(good).mockResolvedValueOnce(bad));
      await expect(api.confirmWithTotals(1, true, { expectedDraftFingerprint: draftFingerprint(reviewed as never) }))
        .rejects.toMatchObject({ code: "draft_changed" });
      expect(patch).not.toHaveBeenCalled();
    }
  });
  it("registers the unchanged actual draft once", async () => {
    const draft = h05Invoice();
    const { api, patch } = h05Api(vi.fn().mockResolvedValue(draft));
    await api.confirmWithTotals(1, true, { expectedDraftFingerprint: draftFingerprint(draft as any) } as any);
    expect(patch).toHaveBeenCalledExactlyOnceWith("/purchase_invoices/1/register", {});
  });
  it("classifies read failure before register", async () => {
    const { api, patch } = h05Api(vi.fn().mockRejectedValue(new Error("read unavailable")));
    await expect(api.confirmWithTotals(1, true, { expectedDraftFingerprint: "a".repeat(64) } as any))
      .rejects.toMatchObject({ code: "draft_readback_unavailable" });
    expect(patch).not.toHaveBeenCalled();
  });
  it("invalidateListCache also invalidates cached individual invoices", async () => {
    const get = vi.fn().mockResolvedValue(h05Invoice());
    const { api } = h05Api(get);
    await api.get(1);
    get.mockResolvedValue(h05Invoice({ notes: "fresh" }));
    api.invalidateListCache();
    expect(await api.get(1)).toMatchObject({ notes: "fresh" });
    expect(get).toHaveBeenCalledTimes(2);
  });
});

describe("H05 default preservation", () => {
  beforeEach(() => cache.invalidate());

  it.each([
    ["VAT at odds with the rate", true, { gross_price: 1099, vat_price: 999, base_gross_price: 1099, base_vat_price: 999,
      items: [{ ...h05Invoice().items[0], vat_amount: 999 }] }],
    ["folded VAT charged again", false, { gross_price: 124, vat_price: 24, base_gross_price: 124, base_vat_price: 24,
      items: [{ ...h05Invoice().items[0], vat_rate_dropdown: "-", vat_amount: null, project_no_vat_gross_price: 124 }] }],
    ["negative EUR mirrors", true, { base_net_price: -100, base_vat_price: -23.99, base_gross_price: -123.99 }],
    ["unequal EUR mirrors", true, { base_net_price: 101, base_gross_price: 124.99 }],
    ["foreign opposite signs", true, { cl_currencies_id: "USD", base_net_price: -100, base_vat_price: -23.99, base_gross_price: -123.99 }],
    ["foreign base discrepancy", true, { cl_currencies_id: "USD", base_net_price: 101 }],
    ["foreign opposite row sign", true, { cl_currencies_id: "USD", items: [{ ...h05Invoice().items[0], base_total_net_price: -80 }] }],
    ["invalid foreign row amount", true, { cl_currencies_id: "USD", items: [{ ...h05Invoice().items[0], base_total_net_price: "invalid" }] }],
  ] as const)("holds %s before registration even when the fingerprint matches", async (_, registered, changes) => {
    const invoice = h05Invoice(changes);
    const { api, patch } = h05Api(vi.fn().mockResolvedValue(invoice));
    await expect(api.confirmWithTotals(1, registered, { expectedDraftFingerprint: draftFingerprint(invoice as never) }))
      .rejects.toMatchObject({ code: "purchase_totals_mismatch" });
    expect(patch).not.toHaveBeenCalled();
  });

  it.each([true, false])("holds a contradictory EUR row mirror before correction and registration (registered %s)", async registered => {
    const invoice = h05Invoice({
      ...(registered ? {} : { vat_price: 0, gross_price: 124, base_vat_price: 0, base_gross_price: 124 }),
      items: [{ ...h05Invoice().items[0], base_total_net_price: 101 }],
    });
    const { api, patch } = h05Api(vi.fn().mockResolvedValue(invoice));
    await expect(api.previewTotalsCorrection(1, registered)).rejects.toMatchObject({ code: "purchase_totals_mismatch" });
    await expect(api.confirmWithTotals(1, registered)).rejects.toMatchObject({ code: "purchase_totals_mismatch" });
    expect(patch).not.toHaveBeenCalled();
  });

  it("does not offer a correction that preserves a contradictory base net", async () => {
    const { api } = h05Api(vi.fn().mockResolvedValue(h05Invoice({ base_net_price: -100 })));
    await expect(api.previewTotalsCorrection(1, true)).rejects.toMatchObject({ code: "purchase_totals_mismatch" });
  });

  it.each([24, undefined])("holds inflated gross with a derived unit, header VAT %s", async vat_price => {
    const invoice = h05Invoice({ vat_price, gross_price: 999,
      items: [{ ...h05Invoice().items[0], amount: 3, unit_net_price: 33.33 }] });
    const { api, patch } = h05Api(vi.fn().mockResolvedValue(invoice));
    await expect(api.confirmWithTotals(1, true, { expectedDraftFingerprint: draftFingerprint(invoice as never) }))
      .rejects.toMatchObject({ code: "purchase_totals_mismatch" });
    expect(patch).not.toHaveBeenCalled();
  });

  it("preserves folded gross at preview and approved registration when item VAT is null", async () => {
    const invoice = h05Invoice({ vat_price: 0, gross_price: 124, base_vat_price: 0, base_gross_price: 124,
      items: [{ ...h05Invoice().items[0], vat_rate_dropdown: "-", vat_amount: null, project_no_vat_gross_price: 124 }] });
    const { api, patch } = h05Api(vi.fn().mockResolvedValue(invoice));
    const approvedCorrection = await api.previewTotalsCorrection(1, false);
    expect(approvedCorrection).toMatchObject({ correction_required: false, proposed_gross_price: 124, proposed_vat_price: 0 });
    await api.confirmWithTotals(1, false, { recalculateTotals: true, approvedCorrection });
    expect(patch).toHaveBeenCalledExactlyOnceWith("/purchase_invoices/1/register", {});
  });

  it("refuses contradictory explicit folded gross before correction or registration", async () => {
    const invoice = h05Invoice({ vat_price: 0, gross_price: 124,
      items: [{ ...h05Invoice().items[0], vat_rate_dropdown: "-", vat_amount: 24, project_no_vat_gross_price: 120 }] });
    const { api, patch } = h05Api(vi.fn().mockResolvedValue(invoice));
    await expect(api.previewTotalsCorrection(1, false)).rejects.toMatchObject({ code: "purchase_totals_mismatch" });
    await expect(api.confirmWithTotals(1, false)).rejects.toMatchObject({ code: "purchase_totals_mismatch" });
    expect(patch).not.toHaveBeenCalled();
  });

  it.each([
    ["absent row net", 100, { amount: 2, total_net_price: undefined }],
    ["contradictory unit price", 201, { amount: 200, unit_net_price: 1, total_net_price: 201, vat_amount: 48.24 }],
    ["contradictory header net", 101, { amount: 2, unit_net_price: 50, total_net_price: undefined }],
    ["missing charged VAT", 100, { vat_amount: undefined }],
  ] as const)("holds %s before correction or registration", async (_label, net, row) => {
    const invoice = h05Invoice({ net_price: net, vat_price: net === 201 ? 48.24 : 24, gross_price: net === 201 ? 249.24 : 124,
      items: [{ ...h05Invoice().items[0], ...row }] });
    const { api, patch } = h05Api(vi.fn().mockResolvedValue(invoice));
    await expect(api.previewTotalsCorrection(1, true)).rejects.toMatchObject({ code: "purchase_totals_mismatch" });
    await expect(api.confirmWithTotals(1, true, { expectedDraftFingerprint: draftFingerprint(invoice as never) }))
      .rejects.toMatchObject({ code: "purchase_totals_mismatch" });
    expect(patch).not.toHaveBeenCalled();
  });

  it("does not multiply the display rounding allowance by quantity", async () => {
    const invoice = h05Invoice({ net_price: 200.99, vat_price: 48.24, gross_price: 249.23,
      items: [{ ...h05Invoice().items[0], amount: 200, unit_net_price: 1, total_net_price: 200.99, vat_amount: 48.24 }] });
    const { api, patch } = h05Api(vi.fn().mockResolvedValue(invoice));
    await expect(api.confirmWithTotals(1, true, { expectedDraftFingerprint: draftFingerprint(invoice as never) }))
      .rejects.toMatchObject({ code: "purchase_totals_mismatch" });
    expect(patch).not.toHaveBeenCalled();
  });

  it("allows a server-derived unit price rounded from a known line total for registration only", async () => {
    const invoice = h05Invoice({ items: [{ ...h05Invoice().items[0], amount: 3, unit_net_price: 33.33 }] });
    const { api, patch } = h05Api(vi.fn().mockResolvedValue(invoice));
    await expect(api.previewTotalsCorrection(1, true)).rejects.toMatchObject({ code: "purchase_totals_mismatch" });
    await api.confirmWithTotals(1, true);
    expect(patch).toHaveBeenCalledExactlyOnceWith("/purchase_invoices/1/register", {});
  });

  it.each([
    ["supplier rounding", true, h05Invoice()],
    ["missing VAT", true, h05Invoice({ vat_price: undefined })],
    ["missing gross", true, h05Invoice({ gross_price: undefined })],
    ["reverse charge", true, h05Invoice({ vat_price: 0, gross_price: 100, base_vat_price: 0, base_gross_price: 100, items: [{ ...h05Invoice().items[0], reversed_vat_id: 1 }] })],
    ["mixed ordinary + reverse charge", true, h05Invoice({ net_price: 150, vat_price: 24, gross_price: 174, base_net_price: 150, base_vat_price: 24, base_gross_price: 174, items: [
      { ...h05Invoice().items[0], vat_amount: 24 }, { ...h05Invoice().items[0], id: 12, total_net_price: 50, vat_amount: 12, reversed_vat_id: 1 },
    ] })],
    ["non-EUR", true, h05Invoice({ cl_currencies_id: "USD", currency_rate: 1.25, base_net_price: 80, base_vat_price: 19.19, base_gross_price: 99.19 })],
    ["actual EUR settlement with a six-decimal rate", true, h05Invoice({
      cl_currencies_id: "USD", currency_rate: 1.111111, net_price: 100000, gross_price: 100000, vat_price: 0,
      base_gross_price: 90000, base_net_price: 90000, base_vat_price: 0,
      items: [{ ...h05Invoice().items[0], total_net_price: 100000, vat_amount: 0, vat_rate_dropdown: "0", base_total_net_price: 90000 }],
    })],
  ])("registers %s after one fresh read, without rewriting totals", async (_label, isVatRegistered, invoice) => {
    const get = vi.fn().mockResolvedValue(invoice);
    const { api, patch } = h05Api(get);

    await api.confirmWithTotals(1, isVatRegistered as boolean);

    expect(get).toHaveBeenCalledTimes(1);
    expect(patch).toHaveBeenCalledTimes(1);
    expect(patch).toHaveBeenCalledWith("/purchase_invoices/1/register", {});
  });

  it("registers non-VAT item VAT (folded draft) after one fresh read, without rewriting totals", async () => {
    // GitHub #63: a non-VAT confirm reads the draft fresh to see whether a row carries a VAT account.
    const get = vi.fn().mockResolvedValue(h05Invoice({ vat_price: 0, base_vat_price: 0 }));
    const { api, patch } = h05Api(get);

    await api.confirmWithTotals(1, false);

    expect(get).toHaveBeenCalledTimes(1);
    expect(patch).toHaveBeenCalledTimes(1);
    expect(patch).toHaveBeenCalledWith("/purchase_invoices/1/register", {});
  });

  it.each([
    ["a reverse-charge row under a charged invoice VAT (full company)", true, h05Invoice({ items: [{ ...h05Invoice().items[0], reversed_vat_id: 1 }] })],
    ["a reverse-charge row on a company that is not fully VAT-registered", false, h05Invoice({ vat_price: 0, gross_price: 100, items: [{ ...h05Invoice().items[0], reversed_vat_id: 1 }] })],
  ])("refuses to register %s, never reaching /register", async (_label, isVatRegistered, invoice) => {
    const get = vi.fn().mockResolvedValue(invoice);
    const { api, patch } = h05Api(get);

    await expect(api.confirmWithTotals(1, isVatRegistered as boolean)).rejects.toMatchObject({ code: "reverse_charge_register_refused" });
    expect(patch).not.toHaveBeenCalled();
  });

  it("treats explicit recalculateTotals=false as the preserving default", async () => {
    const get = vi.fn().mockResolvedValue(h05Invoice());
    const { api, patch } = h05Api(get);

    await api.confirmWithTotals(1, true, { recalculateTotals: false });

    expect(get).toHaveBeenCalledTimes(1);
    expect(patch).toHaveBeenCalledTimes(1);
    expect(patch).toHaveBeenCalledWith("/purchase_invoices/1/register", {});
  });
});

describe("H05 correction approval", () => {
  beforeEach(() => cache.invalidate());

  it("fresh-reads after invalidation and returns an exact no-mutation preview", async () => {
    cache.set("h05:/purchase_invoices:1", h05Invoice({ vat_price: 999, gross_price: 999 }));
    cache.set("h05:/purchase_invoices:list:page=1", { stale: true });
    const get = vi.fn().mockResolvedValue(h05Invoice());
    const { api, patch } = h05Api(get);

    const preview = await api.previewTotalsCorrection(1, true);

    expect(get).toHaveBeenCalledWith("/purchase_invoices/1");
    expect(preview).toEqual({
      invoice_id: 1,
      is_vat_registered: true,
      current_vat_price: 23.99,
      current_gross_price: 123.99,
      proposed_vat_price: 24,
      proposed_gross_price: 124,
      correction_required: true,
      approval_digest: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(patch).not.toHaveBeenCalled();
    expect(cache.get("h05:/purchase_invoices:list:page=1")).toBeUndefined();
  });

  it.each([
    ["status", h05Invoice({ status: "CONFIRMED" }), "correction_invoice_not_project"],
    ["missing items", h05Invoice({ items: [] }), "correction_items_missing"],
    ["reverse charge", h05Invoice({ items: [{ ...h05Invoice().items[0], reversed_vat_id: 2 }] }), "correction_reverse_charge_not_supported"],
    ["currency", h05Invoice({ cl_currencies_id: "USD" }), "correction_currency_not_supported"],
  ])("rejects ineligible %s without mutation", async (_label, invoice, code) => {
    const get = vi.fn().mockResolvedValue(invoice);
    const { api, patch } = h05Api(get);

    await expect(api.previewTotalsCorrection(1, true)).rejects.toMatchObject({ code });
    expect(patch).not.toHaveBeenCalled();
  });

  it("requires an approval before any correction read or mutation", async () => {
    const get = vi.fn().mockResolvedValue(h05Invoice());
    const { api, patch } = h05Api(get);

    await expect(api.confirmWithTotals(1, true, { recalculateTotals: true }))
      .rejects.toMatchObject({ code: "correction_preview_required" });

    expect(get).not.toHaveBeenCalled();
    expect(patch).not.toHaveBeenCalled();
  });

  it("rejects approval without explicit recalculation before any read or mutation", async () => {
    const get = vi.fn().mockResolvedValue(h05Invoice());
    const { api, patch } = h05Api(get);
    const approval = { invoice_id: 1 } as any;

    await expect(api.confirmWithTotals(1, true, { approvedCorrection: approval } as any))
      .rejects.toMatchObject({ code: "correction_preview_mismatch" });

    expect(get).not.toHaveBeenCalled();
    expect(patch).not.toHaveBeenCalled();
  });

  it.each([
    [true, 24, 124],
    [false, 0, 124],
  ])("applies a matching approval for VAT mode %s and then registers", async (isVatRegistered, expectedVat, expectedGross) => {
    const invoice = h05Invoice();
    const get = vi.fn().mockResolvedValueOnce(invoice).mockResolvedValueOnce(invoice)
      .mockResolvedValue({ ...invoice, gross_price: expectedGross, vat_price: expectedVat, base_gross_price: expectedGross, base_vat_price: expectedVat });
    const { api, patch } = h05Api(get);
    const approval = await api.previewTotalsCorrection(1, isVatRegistered);

    await api.confirmWithTotals(1, isVatRegistered, {
      recalculateTotals: true,
      approvedCorrection: approval,
    });

    expect(get).toHaveBeenCalledTimes(3);
    expect(patch).toHaveBeenNthCalledWith(1, "/purchase_invoices/1", {
      vat_price: expectedVat,
      gross_price: expectedGross,
      // #62 structural defaults are applied to the re-sent items.
      items: invoice.items.map(item => ({ ...item, cl_fringe_benefits_id: 1 })),
    });
    expect(patch).toHaveBeenNthCalledWith(2, "/purchase_invoices/1/register", {});
  });

  it.each([{ payment_status: "PAID" }, { transactions: [72] }, { settlements: [11] }, { journals: [10] }])(
    "holds a linked or paid draft before the correction PATCH %j", async change => {
      const invoice = h05Invoice();
      const { api, patch } = h05Api(vi.fn().mockResolvedValueOnce(invoice).mockResolvedValue({ ...invoice, ...change }));
      const approvedCorrection = await api.previewTotalsCorrection(1, true);
      await expect(api.confirmWithTotals(1, true, { recalculateTotals: true, approvedCorrection })).rejects.toThrow();
      expect(patch).not.toHaveBeenCalled();
    });

  it.each([{ payment_status: "PAID" }, { transactions: [72] }, { settlements: [11] }, { journals: [10] }])(
    "does not register when the totals PATCH acquires a link %j", async change => {
      const invoice = h05Invoice();
      const get = vi.fn().mockResolvedValueOnce(invoice).mockResolvedValueOnce(invoice)
        .mockResolvedValue({ ...invoice, vat_price: 24, gross_price: 124, base_vat_price: 24, base_gross_price: 124, ...change });
      const { api, patch } = h05Api(get);
      const approvedCorrection = await api.previewTotalsCorrection(1, true);
      await expect(api.confirmWithTotals(1, true, { recalculateTotals: true, approvedCorrection }))
        .rejects.toMatchObject({ code: "draft_changed", totalsUpdated: true });
      expect(patch).toHaveBeenCalledTimes(1);
    });

  it.each([true, null, "false"])("never offers or registers an inactive draft with deletion flag %j", async is_deleted => {
    const invoice = h05Invoice({ is_deleted });
    const { api, patch } = h05Api(vi.fn().mockResolvedValue(invoice));
    await expect(api.previewTotalsCorrection(1, true)).rejects.toMatchObject({ code: "draft_changed" });
    await expect(api.confirmWithTotals(1, true, { expectedDraftFingerprint: draftFingerprint(invoice) }))
      .rejects.toMatchObject({ code: "draft_changed" });
    expect(patch).not.toHaveBeenCalled();
  });

  it("holds changed payment links on the final registration read without a correction", async () => {
    const invoice = h05Invoice({ vat_price: 24, gross_price: 124, base_vat_price: 24, base_gross_price: 124 });
    const { api, patch } = h05Api(vi.fn().mockResolvedValueOnce(invoice).mockResolvedValue({ ...invoice, transactions: [72] }));
    await expect(api.confirmWithTotals(1, true, { expectedDraftFingerprint: draftFingerprint(invoice) }))
      .rejects.toMatchObject({ code: "draft_changed" });
    expect(patch).not.toHaveBeenCalled();
  });

  it("holds a refused correction readback even without a separate duplicate-scan fingerprint", async () => {
    const { api, patch } = h05Api(vi.fn().mockResolvedValue(h05Invoice()));
    const approvedCorrection = await api.previewTotalsCorrection(1, true);
    await expect(api.confirmWithTotals(1, true, { recalculateTotals: true, approvedCorrection }))
      .rejects.toMatchObject({ code: "draft_changed", totalsUpdated: true });
    expect(patch).toHaveBeenCalledTimes(1);
    expect(patch).not.toHaveBeenCalledWith("/purchase_invoices/1/register", {});
  });

  it.each([
    ["supplier", { clients_id: 99 }],
    ["number", { number: "B" }],
    ["date", { create_date: "2026-03-02" }],
  ])("requires a fresh correction preview after %s changes before the duplicate scan", async (_label, change) => {
    const reviewed = h05Invoice({ clients_id: 7, number: "A" });
    const scanned = { ...reviewed, ...change };
    const get = vi.fn().mockResolvedValueOnce(reviewed).mockResolvedValueOnce(scanned)
      .mockResolvedValue({ ...scanned, gross_price: 124, vat_price: 24, base_gross_price: 124, base_vat_price: 24 });
    const { api, patch } = h05Api(get);
    const approvedCorrection = await api.previewTotalsCorrection(1, true);
    await expect(api.confirmWithTotals(1, true, {
      recalculateTotals: true, approvedCorrection, expectedDraftFingerprint: draftFingerprint(scanned as never),
    })).rejects.toMatchObject({ code: "correction_preview_mismatch" });
    expect(patch).not.toHaveBeenCalled();
  });

  it.each(["before", "after", "row", "base", "stable"])("checks the scanned identity %s totals correction", async phase => {
    const invoice = { ...h05Invoice(), modified_at: "2026-03-01T10:00:00Z" };
    const corrected = { ...invoice, gross_price: 124, vat_price: 24, base_gross_price: 124, base_vat_price: 24, modified_at: "2026-03-01T10:01:00Z" };
    const get = vi.fn().mockResolvedValueOnce(invoice)
      .mockResolvedValueOnce(phase === "before" ? { ...invoice, clients_id: 99 } : invoice)
      .mockResolvedValue(phase === "after" ? { ...corrected, number: "NEW" }
        : phase === "base" ? { ...corrected, base_gross_price: 123.99 }
        : phase === "row" ? { ...corrected, items: [{ ...corrected.items[0], purchase_accounts_id: 999 }] } : corrected);
    const { api, patch } = h05Api(get);
    const approvedCorrection = await api.previewTotalsCorrection(1, true);
    const result = api.confirmWithTotals(1, true, {
      recalculateTotals: true, approvedCorrection, expectedDraftFingerprint: draftFingerprint(invoice as never),
    });
    if (phase === "stable") {
      await result;
      expect(patch).toHaveBeenLastCalledWith("/purchase_invoices/1/register", {});
    } else {
      await expect(result).rejects.toMatchObject({ code: "draft_changed", totalsUpdated: phase !== "before" });
      expect(patch).toHaveBeenCalledTimes(phase === "before" ? 0 : 1);
      expect(patch).not.toHaveBeenCalledWith("/purchase_invoices/1/register", {});
    }
  });

  it("registers without a totals update when the approved correction is a no-op", async () => {
    const invoice = h05Invoice({ vat_price: 24, gross_price: 124, base_vat_price: 24, base_gross_price: 124 });
    const get = vi.fn().mockResolvedValue(invoice);
    const { api, patch } = h05Api(get);
    const approval = await api.previewTotalsCorrection(1, true);

    expect(approval.correction_required).toBe(false);
    await api.confirmWithTotals(1, true, { recalculateTotals: true, approvedCorrection: approval });

    expect(patch).toHaveBeenCalledTimes(1);
    expect(patch).toHaveBeenCalledWith("/purchase_invoices/1/register", {});
  });

  it.each([
    ["missing items", { items: [] }, "correction_items_missing"],
    ["reverse charge", { items: [{ ...h05Invoice().items[0], reversed_vat_id: 1 }] }, "correction_reverse_charge_not_supported"],
  ])("rechecks apply-time %s eligibility", async (_label, drift, code) => {
    const initial = h05Invoice();
    const get = vi.fn()
      .mockResolvedValueOnce(initial)
      .mockResolvedValueOnce({ ...initial, ...drift });
    const { api, patch } = h05Api(get);
    const approval = await api.previewTotalsCorrection(1, true);

    await expect(api.confirmWithTotals(1, true, { recalculateTotals: true, approvedCorrection: approval }))
      .rejects.toMatchObject({ code });
    expect(patch).not.toHaveBeenCalled();
  });

  it("sorts object keys recursively while preserving semantic approval state", async () => {
    const first = h05Invoice();
    const reversedItem = Object.fromEntries(Object.entries(first.items[0]).reverse());
    const second = Object.fromEntries(Object.entries({ ...first, items: [reversedItem] }).reverse());
    const firstPreview = await h05Api(vi.fn().mockResolvedValue(first)).api
      .previewTotalsCorrection(1, true);
    const secondPreview = await h05Api(vi.fn().mockResolvedValue(second)).api
      .previewTotalsCorrection(1, true);

    expect(secondPreview.approval_digest).toBe(firstPreview.approval_digest);
  });

  it.each([
    ["status", { status: "CONFIRMED" }, "correction_invoice_not_project"],
    ["net_price", { net_price: 101 }, "purchase_totals_mismatch"],
    ["vat_price", { vat_price: 23.98 }, "correction_preview_mismatch"],
    ["gross_price", { gross_price: 123.98 }, "correction_preview_mismatch"],
    ["currency", { cl_currencies_id: "USD" }, "correction_currency_not_supported"],
    ["currency_rate", { currency_rate: 0.99 }, "correction_preview_mismatch"],
    ["base_net_price undefined to concrete", { base_net_price: 100 }, "correction_preview_mismatch"],
    ["base_vat_price concrete to null", { base_vat_price: null }, "correction_preview_mismatch"],
    ["base_gross_price", { base_gross_price: 124 }, "correction_preview_mismatch"],
  ])("rejects fresh %s drift before mutation", async (_label, drift, code) => {
    const initial = _label === "base_net_price undefined to concrete"
      ? h05Invoice({ base_net_price: undefined })
      : h05Invoice();
    const get = vi.fn()
      .mockResolvedValueOnce(initial)
      .mockResolvedValueOnce({ ...initial, ...drift });
    const { api, patch } = h05Api(get);
    const approval = await api.previewTotalsCorrection(1, true);

    await expect(api.confirmWithTotals(1, true, { recalculateTotals: true, approvedCorrection: approval }))
      .rejects.toMatchObject({ code });
    expect(patch).not.toHaveBeenCalled();
  });

  it.each([
    ["VAT registration", false, h05Invoice()],
    ["proposed totals", true, h05Invoice({ net_price: 101, base_net_price: 101, items: [{ ...h05Invoice().items[0], total_net_price: 101, vat_amount: 24.24 }] })],
    ["non-total item field", true, h05Invoice({ items: [{ ...h05Invoice().items[0], purchase_accounts_id: 5240 }] })],
    ["item order", true, h05Invoice({ items: [
      { ...h05Invoice().items[0], id: 12, custom_title: "Second", total_net_price: 0, vat_amount: 0 },
      h05Invoice().items[0],
    ] })],
  ])("binds approval to %s", async (_label, applyVatMode, changedInvoice) => {
    const initial = _label === "item order"
      ? h05Invoice({ items: [h05Invoice().items[0], { ...h05Invoice().items[0], id: 12, custom_title: "Second", total_net_price: 0, vat_amount: 0 }] })
      : h05Invoice();
    const get = vi.fn().mockResolvedValueOnce(initial).mockResolvedValueOnce(changedInvoice);
    const { api, patch } = h05Api(get);
    const approval = await api.previewTotalsCorrection(1, true);

    await expect(api.confirmWithTotals(1, applyVatMode as boolean, { recalculateTotals: true, approvedCorrection: approval }))
      .rejects.toMatchObject({ code: "correction_preview_mismatch" });
    expect(patch).not.toHaveBeenCalled();
  });

  it.each([
    ["invoice id", { invoice_id: 2 }],
    ["VAT flag", { is_vat_registered: false }],
    ["proposed value", { proposed_gross_price: 999 }],
    ["digest", { approval_digest: "0".repeat(64) }],
    ["missing field", { current_vat_price: undefined }],
    ["extra field", { unexpected: true }],
    ["non-finite", { proposed_vat_price: Number.POSITIVE_INFINITY }],
  ])("rejects tampered approval %s", async (_label, tamper) => {
    const invoice = h05Invoice();
    const get = vi.fn().mockResolvedValue(invoice);
    const { api, patch } = h05Api(get);
    const approval = await api.previewTotalsCorrection(1, true);
    const tampered = { ...approval, ...tamper };
    if (_label === "missing field") delete tampered.current_vat_price;

    await expect(api.confirmWithTotals(1, true, { recalculateTotals: true, approvedCorrection: tampered } as any))
      .rejects.toMatchObject({ code: "correction_preview_mismatch" });
    expect(patch).not.toHaveBeenCalled();
  });
});

describe("PurchaseInvoicesApi.createAndSetTotals", () => {
  const followUpData = {
    clients_id: 10,
    client_name: "Näidis Teenus OÜ",
    number: "PI-17",
    create_date: "2026-03-01",
    journal_date: "2026-03-01",
    term_days: 0,
    cl_currencies_id: "EUR",
    liability_accounts_id: 2310,
    items: [{
      custom_title: "Subscription",
      amount: 1,
      total_net_price: 100,
      // The item states its rate, so the pre-create totals check predicts
      // the same item VAT (24) the read-back returns.
      vat_rate_dropdown: "24",
    }],
  };

  function followUpApi(onDelete: () => Promise<unknown>) {
    const post = vi.fn().mockResolvedValue({ code: 200, created_object_id: 17, messages: [] });
    const get = vi.fn().mockResolvedValue({ ...followUpData, id: 17, status: "PROJECT", items: [{ ...followUpData.items[0], vat_amount: 24 }] });
    const patch = vi.fn().mockImplementation(async (path: string) => {
      if (path === "/purchase_invoices/17") {
        // Definitive 4xx rejection: an unknown/5xx failure would now surface
        // as mutation_indeterminate instead.
        throw new HttpError("patch failed", 409, "PATCH", "/purchase_invoices/17");
      }
      if (path === "/purchase_invoices/17/invalidate") {
        // Live 2026-11-30: an unregistered draft cannot be invalidated.
        throw new HttpError("Object not registered.", 409, "PATCH", path);
      }
      throw new Error(`Unexpected PATCH ${path}`);
    });
    const del = vi.fn().mockImplementation(onDelete);
    const api = new PurchaseInvoicesApi({ cacheNamespace: "test", post, get, patch, delete: del } as any);
    return { api, post, patch, del, get };
  }

  it("deletes the unconfirmed draft (never invalidates it) when follow-up totals repair fails", async () => {
    const { api, post, patch, del } = followUpApi(async () => ({ code: 200, messages: [] }));

    const failure = await api.createAndSetTotals(followUpData, 24, 124, true).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(InvoiceCreationError);
    expect(failure).toMatchObject({
      message: "Purchase invoice 17 was created but follow-up failed and the unconfirmed draft was deleted: patch failed",
      invoiceId: 17,
      cleanup: "deleted",
    });
    expect((failure as InvoiceCreationError).next_actions).toBeUndefined();

    expect(post).toHaveBeenCalledTimes(1);
    expect(del).toHaveBeenCalledWith("/purchase_invoices/17");
    expect(patch).not.toHaveBeenCalledWith("/purchase_invoices/17/invalidate", {});
  });

  it("requires a fresh read before any retry after an indeterminate draft deletion", async () => {
    const { api, del } = followUpApi(async () => { throw new HttpError("timeout", "network", "DELETE", "/purchase_invoices/17"); });
    const failure = await api.createAndSetTotals(followUpData, 24, 124, true).catch((error: unknown) => error) as InvoiceCreationError;
    expect(del).toHaveBeenCalledTimes(1);
    expect(failure.cleanup).toBe("unknown");
    expect(failure.message).toMatch(/deletion outcome is unknown.*fresh/);
    expect(failure.next_actions).toEqual([expect.objectContaining({ tool: "get_purchase_invoice", args: { id: 17 } })]);
  });

  it("does not serve a cached draft after an external confirmation and a refused DELETE", async () => {
    const { api, get } = followUpApi(async () => { throw new HttpError("confirmed", 409, "DELETE", "/purchase_invoices/17"); });
    await expect(api.createAndSetTotals(followUpData, 24, 124, true)).rejects.toMatchObject({ cleanup: "failed" });
    get.mockResolvedValue({ id: 17, status: "CONFIRMED" });
    await expect(api.get(17)).resolves.toMatchObject({ status: "CONFIRMED" });
    expect(get).toHaveBeenCalledTimes(3); // after create, before DELETE, after refusal
  });

  it.each(["guided", "guided-sales"] as const)("offers visible inspection after refused deletion on %s", async profile => {
    const { api } = followUpApi(async () => { throw new HttpError("refused", 409, "DELETE", "/purchase_invoices/17"); });
    const error = await runWithToolProfile(profile, () => api.createAndSetTotals(followUpData, 24, 124, true).catch(e => e));
    expect(error.next_actions).toMatchObject([{ tool: "inspect_accounting_record", args: { entity: "purchase_invoices", id: 17 } }]);
    expect(error.message).toContain("e-arveldaja");
    expect(error.message).not.toContain("delete_purchase_invoice");
  });

  it("never deletes an externally confirmed draft after a rejected totals repair", async () => {
    const { api, patch, get, del } = followUpApi(async () => ({}));
    patch.mockImplementationOnce(async () => {
      get.mockResolvedValue({ id: 17, status: "CONFIRMED" });
      throw new HttpError("refused", 409, "PATCH", "/purchase_invoices/17");
    });
    await expect(api.createAndSetTotals(followUpData, 24, 124, true)).rejects.toMatchObject({ cleanup: "failed" });
    expect(del).not.toHaveBeenCalled();
  });

  it("names delete_purchase_invoice for the draft when the automatic deletion fails", async () => {
    const { api, del } = followUpApi(async () => { throw new HttpError("delete refused", 409, "DELETE", "/purchase_invoices/17"); });

    const failure = await api.createAndSetTotals(followUpData, 24, 124, true).catch((error: unknown) => error) as InvoiceCreationError;
    expect(del).toHaveBeenCalledTimes(1);
    expect(failure).toMatchObject({ invoiceId: 17, cleanup: "failed" });
    expect(failure.message).toContain("owner approves, use delete_purchase_invoice (id 17)");
    expect(failure.next_actions).toEqual([
      expect.objectContaining({ tool: "get_purchase_invoice", args: { id: 17 } }),
    ]);
    // The generic tool-error serializer (create_purchase_invoice rethrows) carries the field to the caller.
    const text = (toolError(failure).content[0] as { text: string }).text;
    expect(text).toMatch(/next_actions\[1\][^\n]*\n\s*get_purchase_invoice,17,/);
  });
});

describe("PurchaseInvoicesApi.discardCreatedInvoice", () => {
  beforeEach(() => resetApiCaches());

  it.each([{ notes: "owner edit" }, { base_document_files_id: 79 }, { journals: [89] }, { transactions: [42] },
    { settlements: [11] }, { payment_status: "PAID" }])("preserves a changed PROJECT draft %j", async change => {
    const fake = fakeEarveldaja();
    const id = fake.seed({ clients_id: 10, number: "PI-D3" }, []);
    const expected = draftFingerprint(await fake.purchaseInvoices.get(id));
    Object.assign(fake.state.invoices.get(id)!, change);
    await expect(fake.purchaseInvoices.discardCreatedInvoice(id, expected)).rejects.toMatchObject({ code: "draft_changed" });
    expect(fake.deletions()).toEqual([]);
  });

  it("deletes an unregistered (PROJECT) draft and never invalidates it", async () => {
    const fake = fakeEarveldaja();
    const id = fake.seed({ clients_id: 10, number: "PI-D1" }, []);
    await expect(fake.purchaseInvoices.discardCreatedInvoice(id, draftFingerprint(await fake.purchaseInvoices.get(id)))).resolves.toBe("deleted");
    expect(fake.deletions().map((call) => call.path)).toEqual([`/purchase_invoices/${id}`]);
    expect(fake.invalidations()).toEqual([]);
  });

  it("preserves a replacement attachment after a rejected registration", async () => {
    const fake = fakeEarveldaja();
    const id = fake.seed({ clients_id: 10, number: "PI-D4", base_document_files_id: 79 }, []);
    const expected = draftFingerprint(await fake.purchaseInvoices.get(id));
    Object.assign(fake.state.invoices.get(id)!, { base_document_files_id: 80 });
    await expect(fake.purchaseInvoices.discardCreatedInvoice(id, expected, 79)).rejects.toMatchObject({ code: "draft_changed" });
    expect(fake.deletions()).toEqual([]);
  });

  it("leaves a registered invoice untouched after external confirmation", async () => {
    const fake = fakeEarveldaja();
    const id = fake.seed({ clients_id: 10, number: "PI-D2" }, []);
    fake.state.invoices.get(id)!.status = "CONFIRMED";
    await expect(fake.purchaseInvoices.discardCreatedInvoice(id, draftFingerprint(await fake.purchaseInvoices.get(id)))).rejects.toMatchObject({ code: "draft_changed" });
    expect(fake.invalidations()).toEqual([]);
    expect(fake.deletions()).toEqual([]);
  });
});

describe("PurchaseInvoicesApi.createAndSetTotals totals/base/item regressions", () => {
  beforeEach(() => cache.invalidate());

  function makeCreateApi(apiItems: Array<Record<string, unknown>>, header: Record<string, unknown> = {}) {
    const post = vi.fn().mockResolvedValue({ code: 200, created_object_id: 21, messages: [] });
    const get = vi.fn(async () => {
      const body = post.mock.calls[0]![1] as Parameters<PurchaseInvoicesApi["create"]>[0];
      return { ...body, ...header, ...patch.mock.calls[0]?.[1], id: 21, status: "PROJECT", items: apiItems?.map((row, i) => ({ ...body.items[i], ...row })) };
    });
    const patch = vi.fn().mockResolvedValue({ code: 200, messages: [] });
    const del = vi.fn().mockResolvedValue({ code: 200, messages: [] });
    const api = new PurchaseInvoicesApi({ cacheNamespace: "ct", post, get, patch, delete: del } as any);
    return { api, post, get, patch, del };
  }

  const baseData = {
    clients_id: 10,
    client_name: "Supplier OÜ",
    number: "PI-21",
    create_date: "2026-03-01",
    journal_date: "2026-03-01",
    term_days: 0,
    liability_accounts_id: 2310,
  };

  function totalsPatch(patch: ReturnType<typeof vi.fn>) {
    const call = patch.mock.calls.find(([path]) => path === "/purchase_invoices/21");
    return call?.[1] as Record<string, any>;
  }

  it("splits an explicit base_gross_price in the invoice net/gross proportion (0 VAT stays 0)", async () => {
    const { api, patch } = makeCreateApi([{ id: 1, total_net_price: 100, vat_amount: 0 }]);
    await api.createAndSetTotals({
      ...baseData,
      cl_currencies_id: "USD",
      currency_rate: 1.082602,
      base_gross_price: 92.37,
      items: [{ custom_title: "SaaS", amount: 1, total_net_price: 100, vat_rate_dropdown: "-" }],
    } as any, 0, 100, true);
    const body = totalsPatch(patch);
    expect(body.base_gross_price).toBe(92.37);
    expect(body.base_net_price).toBe(92.37);
    expect(body.base_vat_price).toBe(0);
  });

  it("splits an explicit base_gross_price pro rata for a VAT invoice", async () => {
    const { api, patch } = makeCreateApi([{ id: 1, total_net_price: 100, vat_amount: 24 }]);
    await api.createAndSetTotals({
      ...baseData,
      cl_currencies_id: "USD",
      currency_rate: 1.111111,
      base_gross_price: 111.6,
      items: [{ custom_title: "SaaS", amount: 1, total_net_price: 100, vat_rate_dropdown: "24" }],
    } as any, 24, 124, true);
    const body = totalsPatch(patch);
    expect(body.base_net_price).toBe(90);
    expect(body.base_vat_price).toBe(21.6);
  });

  it("auto-derives base_* as amount / currency_rate (foreign units per 1 EUR)", async () => {
    const { api, patch } = makeCreateApi([{ id: 1, total_net_price: 108, vat_amount: 0 }]);
    await api.createAndSetTotals({
      ...baseData,
      cl_currencies_id: "USD",
      currency_rate: 1.08,
      items: [{ custom_title: "SaaS", amount: 1, total_net_price: 108, vat_rate_dropdown: "-" }],
    } as any, 0, 108, true);
    const body = totalsPatch(patch);
    expect(body.currency_rate).toBe(1.08);
    // 108 USD / 1.08 = 100 EUR (not 108 * 1.08 = 116.64).
    expect(body.base_gross_price).toBe(100);
    expect(body.base_net_price).toBe(100);
    expect(body.base_vat_price).toBe(0);
  });

  it("verifies the same decimal half-cent conversion on the stored row as in the preview", async () => {
    const { api, patch } = makeCreateApi([{ id: 1, total_net_price: 2.01, vat_amount: 0, base_total_net_price: 1.68 }]);
    await api.createAndSetTotals({
      ...baseData, cl_currencies_id: "USD", currency_rate: 1.2,
      items: [{ custom_title: "SaaS", amount: 1, total_net_price: 2.01, vat_rate_dropdown: "0" }],
    }, 0, 2.01, true);
    expect(totalsPatch(patch).base_gross_price).toBe(1.68);
  });

  it.each([0.22, 0.23])("accepts a server-derived unit x quantity half-cent tie read back as %s (R1-A1), and nothing wider", async net => {
    const { api, del } = makeCreateApi([{ id: 1, total_net_price: net, vat_amount: 0, base_total_net_price: net }], { net_price: net });
    await api.createAndSetTotals({
      ...baseData, cl_currencies_id: "EUR",
      items: [{ custom_title: "Teenus", amount: 1.5, unit_net_price: 0.15, vat_rate_dropdown: "0" }],
    } as Parameters<PurchaseInvoicesApi["createAndSetTotals"]>[0], undefined, undefined, true);
    expect(del).not.toHaveBeenCalled();
  });

  it("refuses a unit x quantity readback outside both roundings (R1-A1)", async () => {
    const { api } = makeCreateApi([{ id: 1, total_net_price: 0.21, vat_amount: 0, base_total_net_price: 0.21 }], { net_price: 0.21 });
    await expect(api.createAndSetTotals({
      ...baseData, cl_currencies_id: "EUR",
      items: [{ custom_title: "Teenus", amount: 1.5, unit_net_price: 0.15, vat_rate_dropdown: "0" }],
    } as Parameters<PurchaseInvoicesApi["createAndSetTotals"]>[0], undefined, undefined, true)).rejects.toBeTruthy();
  });

  it("auto-derives a VAT invoice's base trio from the rate and keeps it reconciled", async () => {
    const { api, patch } = makeCreateApi([{ id: 1, total_net_price: 100, vat_amount: 24 }]);
    await api.createAndSetTotals({
      ...baseData,
      cl_currencies_id: "USD",
      currency_rate: 1.24,
      items: [{ custom_title: "SaaS", amount: 1, total_net_price: 100, vat_rate_dropdown: "24" }],
    } as any, 24, 124, true);
    const body = totalsPatch(patch);
    expect(body.base_gross_price).toBe(100);
    expect(body.base_net_price).toBe(80.65);
    expect(body.base_vat_price).toBe(19.35);
  });

  it("does not adopt substituted server rows when row counts differ", async () => {
    const { api, patch, del } = makeCreateApi([
      { id: 1, total_net_price: 50, vat_amount: 12 },
      { id: 2, total_net_price: 50, vat_amount: 12 },
    ]);
    await expect(api.createAndSetTotals({
      ...baseData,
      cl_currencies_id: "EUR",
      items: [{ custom_title: "One", amount: 1, total_net_price: 100 }],
    } as Parameters<PurchaseInvoicesApi["createAndSetTotals"]>[0], undefined, undefined, true)).rejects.toMatchObject({ cleanup: "not_attempted" });
    expect(patch).not.toHaveBeenCalled();
    expect(del).not.toHaveBeenCalled();
  });

  it("holds a conflicting first-read fringe classifier", async () => {
    const { api, patch, del } = makeCreateApi([{ id: 1, total_net_price: 100, vat_amount: 24, cl_fringe_benefits_id: 8 }]);
    await expect(api.createAndSetTotals({ ...baseData, cl_currencies_id: "EUR",
      items: [{ custom_title: "Benefit", amount: 1, total_net_price: 100, vat_rate_dropdown: "24", cl_fringe_benefits_id: 7 }],
    }, 24, 124, true)).rejects.toMatchObject({ cleanup: "not_attempted" });
    expect(patch).not.toHaveBeenCalled();
    expect(del).not.toHaveBeenCalled();
  });

  it.each([
    { supplied: undefined, returned: 7, expected: 7 },
    { supplied: 7, returned: 7, expected: 7 },
    { supplied: undefined, returned: undefined, expected: 1 },
    { supplied: undefined, returned: null, expected: 1 },
  ])("preserves fringe intent through totals PATCH (supplied $supplied, returned $returned)", async ({ supplied, returned, expected }) => {
    const { api, patch } = makeCreateApi([{ id: 1, total_net_price: 100, vat_amount: 24, cl_fringe_benefits_id: returned }]);
    await api.createAndSetTotals({
      ...baseData, cl_currencies_id: "EUR",
      items: [{ custom_title: "Benefit", amount: 1, total_net_price: 100, vat_rate_dropdown: "24", cl_fringe_benefits_id: supplied }],
    } as any, 24, 124, true);
    expect(totalsPatch(patch).items[0].cl_fringe_benefits_id).toBe(expected);
  });

  it.each([undefined, null, 1, 8])("refuses count-mismatch readback before resetting intended fringe 7 to %s", async returned => {
    const { api, patch, del } = makeCreateApi([
      { id: 1, total_net_price: 50, vat_amount: 12, cl_fringe_benefits_id: returned },
      { id: 2, total_net_price: 50, vat_amount: 12, cl_fringe_benefits_id: returned },
    ]);
    await expect(api.createAndSetTotals({ ...baseData, items: [
      { custom_title: "Benefit", amount: 1, total_net_price: 100, cl_fringe_benefits_id: 7 },
    ] } as any, undefined, undefined, true)).rejects.toMatchObject({ invoiceId: 21, cleanup: "not_attempted" });
    expect(totalsPatch(patch)).toBeUndefined();
    expect(del).not.toHaveBeenCalled();
    expect(patch).not.toHaveBeenCalledWith("/purchase_invoices/21/invalidate", {});
  });

  it.each([{ items: undefined }, { items: [] }])("holds missing or empty readback rows with intended nondefault fringe: %j", async ({ items }) => {
    const { api, patch, del } = makeCreateApi(items as any);
    await expect(api.createAndSetTotals({ ...baseData, items: [
      { custom_title: "Benefit", amount: 1, total_net_price: 100, cl_fringe_benefits_id: 7 },
    ] } as any, undefined, undefined, true)).rejects.toMatchObject({ invoiceId: 21, cleanup: "not_attempted" });
    expect(totalsPatch(patch)).toBeUndefined();
    expect(del).not.toHaveBeenCalled();
    expect(patch).not.toHaveBeenCalledWith("/purchase_invoices/21/invalidate", {});
  });

  it("absorbs a per-item rounding residue but refuses a larger VAT mismatch before create", async () => {
    const ok = makeCreateApi([{ id: 1, total_net_price: 100, vat_amount: 24 }]);
    await ok.api.createAndSetTotals({
      ...baseData, cl_currencies_id: "EUR",
      items: [{ custom_title: "A", amount: 1, total_net_price: 100, vat_rate_dropdown: "24" }],
    } as any, 24.01, 124.01, true);
    expect(totalsPatch(ok.patch).items[0].project_no_vat_gross_price).toBe(124.01);

    const bad = makeCreateApi([{ id: 1, total_net_price: 100, vat_amount: 24 }]);
    await expect(bad.api.createAndSetTotals({
      ...baseData, cl_currencies_id: "EUR",
      items: [{ custom_title: "A", amount: 1, total_net_price: 100, vat_rate_dropdown: "24" }],
    } as any, 30, 130, true)).rejects.toThrow(/totals mismatch/);
    // Refused on the predicted item VAT: no draft, so nothing to invalidate.
    expect(bad.post).not.toHaveBeenCalled();
    expect(bad.patch).not.toHaveBeenCalled();
  });

  it("distributes the invoice gross across non-VAT multi-item rows pro rata to net, cent-exact", async () => {
    const { api, post } = makeCreateApi([
      { id: 1, total_net_price: 10, vat_amount: 0 },
      { id: 2, total_net_price: 20, vat_amount: 0 },
      { id: 3, total_net_price: 70, vat_amount: 0 },
    ]);
    await api.createAndSetTotals({
      ...baseData, cl_currencies_id: "EUR",
      items: [
        { custom_title: "A", amount: 1, total_net_price: 10, vat_rate_dropdown: "-" },
        { custom_title: "B", amount: 1, total_net_price: 20, vat_rate_dropdown: "-" },
        { custom_title: "C", amount: 1, total_net_price: 70, vat_rate_dropdown: "-" },
      ],
    } as any, 0, 124.01, false);
    const created = post.mock.calls[0]![1] as Record<string, any>;
    const grosses = created.items.map((item: any) => item.project_no_vat_gross_price);
    expect(grosses).toEqual([12.4, 24.8, 86.81]);
    expect(Math.round(grosses.reduce((a: number, b: number) => a + b, 0) * 100)).toBe(12401);
  });
});

describe("previewPurchaseInvoiceTotals — createAndSetTotals rules before any write", () => {
  beforeEach(() => cache.invalidate());

  function makeCreateApi(apiItems: Array<Record<string, unknown>>) {
    const post = vi.fn().mockResolvedValue({ code: 200, created_object_id: 31, messages: [] });
    const get = vi.fn(async () => {
      const body = post.mock.calls[0]![1] as Parameters<PurchaseInvoicesApi["create"]>[0];
      return { ...body, ...patch.mock.calls[0]?.[1], id: 31, status: "PROJECT", items: apiItems.map((row, i) => ({ ...body.items[i], ...row })) };
    });
    const patch = vi.fn().mockResolvedValue({ code: 200, messages: [] });
    const del = vi.fn().mockResolvedValue({ code: 200, messages: [] });
    const api = new PurchaseInvoicesApi({ cacheNamespace: "pv", post, get, patch, delete: del } as any);
    return { api, post, get, patch, del };
  }

  function totalsPatch(patch: ReturnType<typeof vi.fn>) {
    const call = patch.mock.calls.find(([path]) => path === "/purchase_invoices/31");
    return call?.[1] as Record<string, any>;
  }

  function deleted(del: ReturnType<typeof vi.fn>) {
    return del.mock.calls.some(([path]) => path === "/purchase_invoices/31");
  }

  const baseData = {
    clients_id: 10,
    client_name: "Supplier OÜ",
    number: "PI-31",
    create_date: "2026-03-01",
    journal_date: "2026-03-01",
    term_days: 0,
    liability_accounts_id: 2310,
    cl_currencies_id: "EUR",
  };

  const item = (net: number, rate: string, extra: Record<string, unknown> = {}) =>
    ({ custom_title: "Line", amount: 1, total_net_price: net, vat_rate_dropdown: rate, ...extra });

  async function expectPasses(
    data: Record<string, unknown>,
    apiItems: Array<Record<string, unknown>>,
    vat: number | undefined,
    gross: number | undefined,
    isVatRegistered: boolean,
  ) {
    const preview = previewPurchaseInvoiceTotals(data as any, vat, gross, isVatRegistered);
    expect(preview.ok).toBe(true);
    const harness = makeCreateApi(apiItems);
    await harness.api.createAndSetTotals(data as any, vat, gross, isVatRegistered);
    expect(harness.post).toHaveBeenCalledTimes(1);
    expect(deleted(harness.del)).toBe(false);
    return { preview, body: totalsPatch(harness.patch), post: harness.post };
  }

  it.each([
    [false, "-", 25, 0],
    [false, "-", -124, 0],
    [true, "24", 1099, 999],
  ] as const)("refuses incompatible gross before creation (%s, %s, %s)", async (registered, rate, gross, vat) => {
    await expectRefusedBeforeCreate({ ...baseData, items: [item(100, rate, { project_no_vat_gross_price: gross })] },
      vat, gross, registered, "purchase_totals_mismatch");
  });

  it("refuses a contradictory EUR row mirror before sending a draft", async () => {
    await expectRefusedBeforeCreate({ ...baseData, items: [item(100, "24", { base_total_net_price: 101 })] },
      24, 124, true, "purchase_totals_mismatch");
  });

  it("uses decimal half-up when the quoted rate gives exactly half a euro cent", () => {
    const preview = previewPurchaseInvoiceTotals({
      ...baseData, cl_currencies_id: "USD", currency_rate: 1.2, items: [item(2.01, "0")],
    }, 0, 2.01, true);
    expect(preview).toMatchObject({ ok: true, base: { net: 1.68, vat: 0, gross: 1.68 } });
  });

  it.each([[50, 30, 80], [80, 0, 8000]])("refuses a contradictory foreign base split or row (%s/%s/%s)", async (net, vat, row) => {
    await expectRefusedBeforeCreate({
      ...baseData, cl_currencies_id: "USD", currency_rate: 1.25, items: [item(100, "0", { base_total_net_price: row })],
      base_net_price: net, base_vat_price: vat, base_gross_price: 80,
    }, 0, 100, true, "purchase_totals_mismatch");
  });

  it("refuses EUR base amounts with the wrong sign even when the trio balances", async () => {
    await expectRefusedBeforeCreate({ ...baseData, items: [item(100, "24")],
      base_net_price: -100, base_vat_price: -24, base_gross_price: -124 }, 24, 124, true, "purchase_totals_mismatch");
  });

  it("refuses inconsistent explicit EUR totals before sending a foreign draft", async () => {
    await expectRefusedBeforeCreate({
      ...baseData, cl_currencies_id: "USD", currency_rate: 1.25, items: [item(100, "24")],
      base_net_price: 80, base_vat_price: 40, base_gross_price: 99.2,
    }, 24, 124, true, "purchase_totals_mismatch");
  });

  async function expectRefusedBeforeCreate(
    data: Record<string, unknown>,
    vat: number | undefined,
    gross: number | undefined,
    isVatRegistered: boolean,
    code: string,
  ) {
    const preview = previewPurchaseInvoiceTotals(data as any, vat, gross, isVatRegistered);
    expect(preview).toMatchObject({ ok: false, code });
    const harness = makeCreateApi([]);
    await expect(harness.api.createAndSetTotals(data as any, vat, gross, isVatRegistered))
      .rejects.toThrow(preview.ok ? "unreachable" : preview.message);
    expect(harness.post).not.toHaveBeenCalled();
    expect(harness.patch).not.toHaveBeenCalled();
  }

  describe("every item at price 0 (RIK 409 \"At least one item must have nonzero price\", live 2026-12-06)", () => {
    it("does not interpret an unpriced row as zero alongside a priced row", async () => {
      const data = { ...baseData, items: [item(100, "24"), item(0, "0", { total_net_price: undefined })] };
      await expectRefusedBeforeCreate(data, 24, 124, true, "purchase_totals_mismatch");
    });
    it("is refused before create for VAT-registered and non-VAT companies", async () => {
      const data = { ...baseData, items: [item(0, "24"), item(0, "0")] };
      await expectRefusedBeforeCreate(data, 0, 0, true, "purchase_items_all_zero_price");
      await expectRefusedBeforeCreate(data, 0, 0, false, "purchase_items_all_zero_price");
    });

    it("a +0.50 / -0.50 pair with gross 0 still passes", async () => {
      const data = { ...baseData, items: [item(0.5, "0"), item(-0.5, "0")] };
      await expectPasses(data, [{ total_net_price: 0.5, vat_amount: 0 }, { total_net_price: -0.5, vat_amount: 0 }], 0, 0, true);
    });
  });

  describe("VAT-registered item without vat_rate_dropdown", () => {
    it("net 100 with explicit V 24 / G 124 and no rate is refused before create (zero writes)", async () => {
      const { vat_rate_dropdown: _rate, ...itemWithoutRate } = item(100, "24");
      await expectRefusedBeforeCreate(
        { ...baseData, items: [itemWithoutRate] },
        24, 124, true,
        "purchase_totals_mismatch",
      );
    });
  });

  describe("reverse charge", () => {
    it("all items reverse charge: 100 at 24%, V 0, G 100 passes", async () => {
      const { preview, body } = await expectPasses(
        { ...baseData, items: [item(100, "24", { reversed_vat_id: 1 })] },
        [{ id: 1, total_net_price: 100, vat_amount: 24 }],
        0, 100, true,
      );
      expect(preview).toMatchObject({ ok: true, vat: 0, gross: 100 });
      expect(preview).not.toHaveProperty("lastItemGross");
      expect(body.vat_price).toBe(0);
      expect(body.gross_price).toBe(100);
      // The self-assessed VAT is no rounding residue: no gross override on the reverse-charge row.
      expect(body.items[0].project_no_vat_gross_price ?? null).toBeNull();
    });

    it("mixed ordinary and reverse-charge items with explicit totals pass without a residue override", async () => {
      const { preview, body } = await expectPasses(
        { ...baseData, items: [item(100, "24"), item(50, "24", { reversed_vat_id: 1 })] },
        [{ id: 1, total_net_price: 100, vat_amount: 24 }, { id: 2, total_net_price: 50, vat_amount: 12 }],
        24, 174, true,
      );
      expect(preview).not.toHaveProperty("lastItemGross");
      expect(body.vat_price).toBe(24);
      expect(body.gross_price).toBe(174);
      expect(body.items.map((row: Record<string, unknown>) => row.project_no_vat_gross_price ?? null)).toEqual([null, null]);
    });

    it("a rounding residue never lands on a reverse-charge last row", async () => {
      await expectRefusedBeforeCreate(
        { ...baseData, items: [item(100.03, "24"), item(50, "24", { reversed_vat_id: 1 })] },
        24, 174.03, true,
        "purchase_totals_mismatch",
      );
    });

    it("compares the header gross in whole cents (net 0.03 + VAT 0.005 → 0.04)", () => {
      expect(previewPurchaseInvoiceTotals({ ...baseData, items: [item(0.03, "24")] } as never, 0.005, 0.04, true)).toMatchObject({ ok: true, gross: 0.04 });
      expect(previewPurchaseInvoiceTotals({ ...baseData, items: [item(0.03, "24")] } as never, 0.005, undefined, true)).toMatchObject({ ok: true, gross: 0.04 });
    });

    it("rounds each header amount half-up before the cent comparison (4.19 + 1.005 → 5.20; −0.03 + −0.005 → −0.04)", () => {
      expect(previewPurchaseInvoiceTotals({ ...baseData, items: [item(4.19, "24")] } as never, 1.005, undefined, true)).toMatchObject({ ok: true, gross: 5.2 });
      expect(previewPurchaseInvoiceTotals({ ...baseData, items: [item(4.19, "24")] } as never, 1.005, 5.2, true)).toMatchObject({ ok: true, gross: 5.2 });
      expect(previewPurchaseInvoiceTotals({ ...baseData, items: [item(4.19, "24")] } as never, 1.005, 5.19, true)).toMatchObject({ ok: false, code: "purchase_totals_mismatch" });
      expect(previewPurchaseInvoiceTotals({ ...baseData, items: [item(-0.03, "24")] } as never, -0.005, undefined, true)).toMatchObject({ ok: true, gross: -0.04 });
      expect(previewPurchaseInvoiceTotals({ ...baseData, items: [item(-0.03, "24")] } as never, -0.005, -0.04, true)).toMatchObject({ ok: true, gross: -0.04 });
      expect(previewPurchaseInvoiceTotals({ ...baseData, items: [item(-0.03, "24")] } as never, -0.005, -0.03, true)).toMatchObject({ ok: false, code: "purchase_totals_mismatch" });
    });

    it("computes the VAT residue in whole cents: a fractional-cent header VAT that rounds to the row VAT has no residue", () => {
      const ordinary = previewPurchaseInvoiceTotals({ ...baseData, items: [item(4.19, "24")] } as never, 1.005, 5.2, true);
      expect(ordinary).toMatchObject({ ok: true, gross: 5.2 });
      expect(ordinary).not.toHaveProperty("lastItemGross");
      const rcLast = previewPurchaseInvoiceTotals(
        { ...baseData, items: [item(4.19, "24"), item(1, "24", { reversed_vat_id: 1 })] } as never, 1.005, 6.2, true,
      );
      expect(rcLast).toMatchObject({ ok: true, gross: 6.2 });
      expect(rcLast).not.toHaveProperty("lastItemGross");
    });

    it("a reverse-charge item with a charged header VAT (V 24 / G 124) is refused before create", async () => {
      await expectRefusedBeforeCreate(
        { ...baseData, items: [item(100, "24", { reversed_vat_id: 1 })] },
        24, 124, true,
        "purchase_totals_mismatch",
      );
    });

    it("all items reverse charge with omitted totals writes VAT 0 and gross = net (never the self-assessed VAT)", async () => {
      for (const gross of [undefined, 100]) {
        const { preview, body } = await expectPasses(
          { ...baseData, items: [item(100, "24", { reversed_vat_id: 1 })] },
          [{ id: 1, total_net_price: 100, vat_amount: 24 }],
          undefined, gross, true,
        );
        expect(preview).toMatchObject({ ok: true, vat: 0, gross: 100 });
        expect(body.vat_price).toBe(0);
        expect(body.gross_price).toBe(100);
        expect(body.items[0].reversed_vat_id).toBe(1);
      }
    });

    it("mixed ordinary and reverse-charge items with omitted totals take VAT from the ordinary rows only", async () => {
      const { body } = await expectPasses(
        { ...baseData, items: [item(100, "24"), item(50, "24", { reversed_vat_id: 1 })] },
        [{ id: 1, total_net_price: 100, vat_amount: 24 }, { id: 2, total_net_price: 50, vat_amount: 12 }],
        undefined, undefined, true,
      );
      expect(body.vat_price).toBe(24);
      expect(body.gross_price).toBe(174);
    });

    it("a reverse-charge credit note −100 / 0 / −100 passes", async () => {
      const { body } = await expectPasses(
        { ...baseData, items: [item(-100, "24", { reversed_vat_id: 1 })] },
        [{ id: 1, total_net_price: -100, vat_amount: -24 }],
        0, -100, true,
      );
      expect(body.vat_price).toBe(0);
      expect(body.gross_price).toBe(-100);
    });
  });

  describe("header gross = net + invoice VAT", () => {
    it("refuses an explicit gross that is not net + VAT before create (100 / 24 / 150)", async () => {
      await expectRefusedBeforeCreate({ ...baseData, items: [item(100, "24")] }, 24, 150, true, "purchase_totals_mismatch");
    });

    it("builds an omitted gross from the invoice VAT, not the item VAT (10.03 + 2.40 = 12.43)", async () => {
      const { preview, body } = await expectPasses(
        { ...baseData, items: [item(10.03, "24")] },
        [{ id: 1, total_net_price: 10.03, vat_amount: 2.41 }],
        2.4, undefined, true,
      );
      expect(preview).toMatchObject({ ok: true, vat: 2.4, gross: 12.43 });
      expect(body.gross_price).toBe(12.43);
    });

    it("refuses a folded non-VAT gross that differs from the items' gross", async () => {
      await expectRefusedBeforeCreate(
        { ...baseData, items: [item(10, "-", { project_no_vat_gross_price: 12 }), item(20, "-", { project_no_vat_gross_price: 24 })] },
        0, 40, false, "purchase_totals_mismatch",
      );
    });
  });

  describe("non-VAT company", () => {
    it.each([
      { label: "VAT supplied as 24.01", vat: 24.01 },
      { label: "VAT supplied as 0", vat: 0 },
      { label: "VAT omitted", vat: undefined },
    ])("net 100, G 124.01, $label: passes with VAT 0 and the item gross 124.01", async ({ vat }) => {
      const { preview, body, post } = await expectPasses(
        { ...baseData, items: [item(100, "-")] },
        [{ id: 1, total_net_price: 100, vat_amount: 24.01 }],
        vat, 124.01, false,
      );
      expect(preview).toMatchObject({ ok: true, vat: 0, gross: 124.01 });
      expect(body.vat_price).toBe(0);
      expect(body.gross_price).toBe(124.01);
      expect((post.mock.calls[0]![1] as any).items[0].project_no_vat_gross_price).toBe(124.01);
      expect(body.items[0].project_no_vat_gross_price).toBe(124.01);
    });
  });

  describe("rounding", () => {
    it("100 at 24% with V 24.02 / G 124.02 is refused before create", async () => {
      await expectRefusedBeforeCreate(
        { ...baseData, items: [item(100, "24")] }, 24.02, 124.02, true, "purchase_totals_mismatch",
      );
    });

    it("V 24.01 / G 124.01 still passes and absorbs the residue on the last item", async () => {
      const { preview, body } = await expectPasses(
        { ...baseData, items: [item(100, "24")] },
        [{ id: 1, total_net_price: 100, vat_amount: 24 }],
        24.01, 124.01, true,
      );
      expect(preview).toMatchObject({ ok: true, lastItemGross: 124.01 });
      expect(body.items[0].project_no_vat_gross_price).toBe(124.01);
    });

    it("refuses after create (and preserves the draft) when the API's item VAT differs from the prediction", async () => {
      const data = { ...baseData, items: [item(100, "24")] };
      expect(previewPurchaseInvoiceTotals(data as any, 24, 124, true).ok).toBe(true);
      const harness = makeCreateApi([{ id: 1, total_net_price: 100, vat_amount: 20 }]);
      await expect(harness.api.createAndSetTotals(data as any, 24, 124, true)).rejects.toThrow(/totals mismatch/);
      expect(harness.post).toHaveBeenCalledTimes(1);
      expect(totalsPatch(harness.patch)).toBeUndefined();
      expect(deleted(harness.del)).toBe(false);
    });

    it("a changed row count cannot enlarge the approved VAT rounding tolerance", async () => {
      const { api, patch, del } = makeCreateApi([
        { id: 1, total_net_price: 50, vat_amount: 12 }, { id: 2, total_net_price: 50, vat_amount: 11.99 },
      ]);
      await expect(api.createAndSetTotals({ ...baseData, items: [item(100, "24")] }, 24.01, 124.01, true))
        .rejects.toMatchObject({ cleanup: "not_attempted" });
      expect(patch).not.toHaveBeenCalled();
      expect(del).not.toHaveBeenCalled();
    });
  });

  it("a credit note −100 at 24%, V −24, G −124 passes", async () => {
    const { body } = await expectPasses(
      { ...baseData, items: [item(-100, "24")] },
      [{ id: 1, total_net_price: -100, vat_amount: -24 }],
      -24, -124, true,
    );
    expect(body.vat_price).toBe(-24);
    expect(body.gross_price).toBe(-124);
  });

  describe("canonicalisation", () => {
    it("an omitted VAT and gross resolve to the item VAT and net + item VAT", async () => {
      const { preview, body } = await expectPasses(
        { ...baseData, items: [item(100, "24")] },
        [{ id: 1, total_net_price: 100, vat_amount: 24 }],
        undefined, undefined, true,
      );
      expect(preview).toMatchObject({ ok: true, vat: 24, gross: 124 });
      expect(body.vat_price).toBe(24);
      expect(body.gross_price).toBe(124);
    });

    it("a foreign currency without base_* gets the base trio from the rate", async () => {
      const { preview } = await expectPasses(
        { ...baseData, cl_currencies_id: "USD", currency_rate: 1.24, items: [item(100, "24")] },
        [{ id: 1, total_net_price: 100, vat_amount: 24 }],
        24, 124, true,
      );
      expect(preview).toMatchObject({ ok: true, base: { gross: 100, net: 80.65, vat: 19.35 } });
    });

    it("a base_gross_price-only override splits the base net pro rata with base VAT as the residual", async () => {
      const { preview, body } = await expectPasses(
        { ...baseData, cl_currencies_id: "USD", currency_rate: 1.111111, base_gross_price: 111.6, items: [item(100, "24")] },
        [{ id: 1, total_net_price: 100, vat_amount: 24 }],
        24, 124, true,
      );
      expect(preview).toMatchObject({ ok: true, base: { gross: 111.6, net: 90, vat: 21.6 } });
      expect(body.base_net_price).toBe(90);
      expect(body.base_vat_price).toBe(21.6);
    });

    it("a base gross of the opposite sign to the gross is refused before create", async () => {
      await expectRefusedBeforeCreate(
        { ...baseData, cl_currencies_id: "USD", currency_rate: 1.08, base_gross_price: -100, items: [item(108, "-")] },
        0, 108, true, "purchase_base_sign_mismatch",
      );
    });

    it("a credit note whose base gross is positive is refused before create", async () => {
      await expectRefusedBeforeCreate(
        { ...baseData, cl_currencies_id: "USD", currency_rate: 1.08, base_gross_price: 100, items: [item(-108, "-")] },
        0, -108, true, "purchase_base_sign_mismatch",
      );
    });

    it("a credit note with all-negative base amounts passes", async () => {
      const { preview } = await expectPasses(
        { ...baseData, cl_currencies_id: "USD", currency_rate: 1.08, items: [item(-108, "-")] },
        [{ id: 1, total_net_price: -108, vat_amount: 0 }],
        0, -108, true,
      );
      expect(preview).toMatchObject({ ok: true, base: { gross: -100, net: -100, vat: 0 } });
    });

    it.each([
      { label: "an invoice", sign: 1 },
      { label: "a credit note", sign: -1 },
    ])("$label of a non-VAT company posting VAT 0 with a nonzero informational base VAT passes (zero is never a sign mismatch)", async ({ sign }) => {
      const { preview, body } = await expectPasses(
        {
          ...baseData,
          cl_currencies_id: "USD",
          currency_rate: 1.08,
          base_net_price: sign * 95,
          base_gross_price: sign * 100,
          items: [item(sign * 102.6, "-")],
        },
        [{ id: 1, total_net_price: sign * 102.6, vat_amount: sign * 5.4 }],
        undefined, sign * 108, false,
      );
      expect(preview).toMatchObject({ ok: true, vat: 0, base: { vat: sign * 5 } });
      expect(body.vat_price).toBe(0);
      expect(body.base_vat_price).toBe(sign * 5);
    });
  });

  it("a non-EUR invoice without currency_rate is refused before create with the same message", async () => {
    await expectRefusedBeforeCreate(
      { ...baseData, cl_currencies_id: "USD", items: [item(100, "-")] },
      0, 100, true, "currency_rate_required",
    );
    expect(previewPurchaseInvoiceTotals({ ...baseData, cl_currencies_id: "USD", items: [] } as any, 0, 100, true))
      .toMatchObject({ message: expect.stringContaining('currency_rate is required when cl_currencies_id="USD"') });
  });
});

describe("purchase item amounts use the decimal operands (no float cent loss)", () => {
  it("predicts unit price × quantity 0.15 × 1.5 as 0.23, not 0.22", () => {
    expect(predictPurchaseItemAmounts([{ unit_net_price: 0.15, amount: 1.5, vat_rate_dropdown: "-" } as never])).toEqual([{ net: 0.23, vat: 0 }]);
  });

  it("normalises a non-VAT gross 14.25 at 22% to 17.39, not 17.38", () => {
    const [normalized] = normalizeItemsForNonVat([{ total_net_price: 14.25, vat_rate_dropdown: "22" } as never], false);
    expect(normalized!.project_no_vat_gross_price).toBe(17.39);
  });

  it("previews foreign base amounts from the decimal operands (2.01 USD / 1.2 = 1.675 → 1.68)", () => {
    const usd = { clients_id: 1, number: "X", create_date: "2026-03-01", cl_currencies_id: "USD", currency_rate: 1.2 } as never as Record<string, unknown>;
    // base = foreign / rate (float: 1.67).
    expect(previewPurchaseInvoiceTotals({ ...usd, items: [{ custom_title: "a", total_net_price: 2.01, vat_rate_dropdown: "0" }] } as never, 0, 2.01, true))
      .toMatchObject({ ok: true, base: { net: 1.68, vat: 0, gross: 1.68 } });
    // An explicit EUR gross splits net × base gross / gross: 2.01 × 2 / 2.4 = 1.675 (float: 1.67).
    expect(previewPurchaseInvoiceTotals({ ...usd, base_gross_price: 2, items: [{ custom_title: "a", total_net_price: 2.01, vat_rate_dropdown: "-" }] } as never, 0.39, 2.4, false))
      .toMatchObject({ ok: true, base: { net: 1.68, vat: 0.32, gross: 2 } });
  });

  it("normalises a non-VAT net from unit price × quantity exactly", () => {
    const [normalized] = normalizeItemsForNonVat([{ unit_net_price: 0.15, amount: 1.5, vat_rate_dropdown: "-" } as never], false);
    expect(normalized!.project_no_vat_gross_price).toBe(0.23);
  });
});
