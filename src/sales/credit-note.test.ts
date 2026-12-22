import { afterEach, describe, expect, it, vi } from "vitest";
import { SALE_HEADER, setupSaleTools as setup, type Row } from "../__fixtures__/sale-tools.js";
import { HttpError } from "../http-client.js";
import type { ApiResponse } from "../types/api.js";
import { checkSaleCreditUpdate } from "./credit-note.js";

vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));
afterEach(() => vi.unstubAllGlobals());

describe.each(["direct", "guided"] as const)("sale credit note, %s route", route => {
  it.each([["CREDIT-INVOICE"], ["CREDIT_INVOICE"], [" credit_invoice "], [undefined]])("sends type %j as CREDIT-INVOICE with its original and books it the other way round", async sale_invoice_type => {
    const f = await setup();
    const result = await f.run[route]({ ...(sale_invoice_type ? { sale_invoice_type } : {}), credit_sale_invoices_id: f.original, items: [f.line(-1)] });
    expect(result.error).toBeUndefined();
    expect(result.warnings ?? []).toEqual([]);
    expect(f.create.mock.calls.map(([body]) => body)).toMatchObject([{ sale_invoice_type: "CREDIT-INVOICE", credit_sale_invoices_id: f.original,
      number_prefix: "2026_", number_suffix: "31",
      items: [{ amount: -1, unit_net_price: 10, total_net_price: -10 }] }]);
    const id = (await f.create.mock.results[0]!.value as ApiResponse).created_object_id!;
    expect(await f.api.saleInvoices.get(id)).toMatchObject({ number: "2026_31K" });
    await f.api.saleInvoices.confirm(id);
    const journal = f.ledger.journals.get((await f.api.saleInvoices.get(id)).journals![0]!);
    expect(journal!.postings).toMatchObject([{ type: "D", accounts_id: 3100, amount: 10 }, { type: "C", accounts_id: 1210, amount: 10 }]);
  });

  it("keeps an ordinary invoice an INVOICE", async () => {
    const f = await setup();
    await f.run[route]({ items: [f.line(2)] });
    await f.run[route]({ sale_invoice_type: "invoice", items: [f.line(3)] });
    expect(f.create.mock.calls.map(([body]) => body)).toMatchObject([{ sale_invoice_type: "INVOICE" }, { sale_invoice_type: "INVOICE" }]);
  });

  it("derives a negative total from a percentage discount and rounds it like the ordinary invoice", async () => {
    const f = await setup();
    const original = await f.sale({ items: [f.line(3, { unit_net_price: 3.35 })] });
    f.create.mockClear();
    await f.run[route]({ credit_sale_invoices_id: original, items: [f.line(-3, { unit_net_price: 3.35, discount_percent: 10 })] });
    // 3 x 3.35 = 10.05, less 10 % = 9.045: the ordinary invoice line gives the same amount with a plus sign.
    await f.run[route]({ items: [f.line(3, { unit_net_price: 3.35, discount_percent: 10 })] });
    const [credit, sale] = f.create.mock.calls.map(([body]) => body.items![0]!);
    const net = (item: { amount: number; unit_net_price?: number; discount_amount?: number }) =>
      Math.round(100 * (item.amount * item.unit_net_price! - (item.discount_amount ?? 0))) / 100;
    expect(credit!.total_net_price).toBe(-net(sale!));
    expect(credit!.discount_amount).toBe(-sale!.discount_amount!);
  });

  it.each<[string, (f: Awaited<ReturnType<typeof setup>>) => Row | Promise<Row>, RegExp]>([
    ["another type", f => ({ sale_invoice_type: "PREPAYMENT", items: [f.line(1)] }), /must be INVOICE or CREDIT-INVOICE/],
    ["a credit note without its original", f => ({ sale_invoice_type: "CREDIT_INVOICE", items: [f.line(-1)] }), /credit_sale_invoices_id/],
    ["an original with type INVOICE", f => ({ sale_invoice_type: "INVOICE", credit_sale_invoices_id: f.original, items: [f.line(-1)] }), /only for a credit note/],
    ["a positive amount", f => ({ credit_sale_invoices_id: f.original, items: [f.line(1)] }), /amount must be negative/],
    ["a negative unit price", f => ({ credit_sale_invoices_id: f.original, items: [f.line(-1, { unit_net_price: -10 })] }), /unit_net_price/],
    ["a missing unit price", f => ({ credit_sale_invoices_id: f.original, items: [f.line(-1, { unit_net_price: undefined })] }), /unit_net_price/],
    ["a positive line total", f => ({ credit_sale_invoices_id: f.original, items: [f.line(-1, { total_net_price: 10 })] }), /total_net_price/],
    ["an unknown original", f => ({ credit_sale_invoices_id: 999999, items: [f.line(-1)] }), /999999/],
    ["a draft original", async f => ({ credit_sale_invoices_id: await f.sale({}, false), items: [f.line(-1)] }), /not confirmed/],
    ["an original of another customer", async f => ({ credit_sale_invoices_id: await f.sale({ clients_id: 9 }), items: [f.line(-1)] }), /another customer/],
    ["an original in another currency", async f => ({ credit_sale_invoices_id: await f.sale({ cl_currencies_id: "USD", currency_rate: 1.1 }), items: [f.line(-1)] }), /currency is USD/],
    ["a credit note as the original", async f => ({ credit_sale_invoices_id: await f.sale({ sale_invoice_type: "CREDIT-INVOICE", credit_sale_invoices_id: f.original, items: [f.line(-1)] }), items: [f.line(-1)] }), /not an ordinary sales invoice/],
  ])("refuses %s before any write", async (_name, payload, message) => {
    const f = await setup();
    const args = await payload(f);
    f.create.mockClear();
    const result = await f.run[route](args);
    expect(JSON.stringify(result)).toMatch(message);
    expect(result.category).toMatch(/^(credit_note|sale_invoice_type)_/);
    expect(f.create).not.toHaveBeenCalled();
  });

  it("does not turn an invoice into a credit note, or move a credit note, through an update", async () => {
    const f = await setup();
    const invoice = await f.sale({}, false);
    const note = await f.sale({ sale_invoice_type: "CREDIT-INVOICE", credit_sale_invoices_id: f.original, items: [f.line(-1)] }, false);
    const send = vi.spyOn(f.api.saleInvoices, "update");
    for (const [id, data] of [
      [invoice, { sale_invoice_type: "CREDIT_INVOICE" }], [invoice, { sale_invoice_type: "CREDIT-INVOICE", credit_sale_invoices_id: f.original, items: [f.line(-1)] }],
      [note, { sale_invoice_type: "INVOICE" }], [note, { credit_sale_invoices_id: invoice }], [note, { clients_id: 9 }], [note, { items: [f.line(1)] }],
    ] as Array<[number, Row]>) {
      expect((await f.update[route](id, data)).category, JSON.stringify(data)).toMatch(/^credit_note_/);
    }
    expect(send).not.toHaveBeenCalled();
    expect((await f.update[route](note, { sale_invoice_type: "CREDIT-INVOICE", term_days: 7, items: [f.line(-2)] })).error).toBeUndefined();
    expect(await f.api.saleInvoices.get(note)).toMatchObject({ term_days: 7, net_price: -20 });
  });

  it.each(["CREDIT_INVOICE", "kreeditarve"])("does not confirm a %s draft that would be booked as a sale", async sale_invoice_type => {
    const f = await setup();
    const id = await f.sale({ sale_invoice_type }, false);
    const confirm = vi.spyOn(f.api.saleInvoices, "confirm");
    const { draft_fingerprint } = await f.call("get_sale_invoice", { id });
    const result = route === "direct"
      ? await f.call("confirm_sale_invoice", { id, expected_draft_fingerprint: draft_fingerprint })
      : await f.call("manage_sale_invoice", { mode: "prepare", action: "confirm", id });
    expect(result).toMatchObject({ category: "credit_note_books_as_sale", error: expect.stringMatching(/ordinary sale.*Delete the draft.*credit_sale_invoices_id/) });
    expect(result.plan_handle).toBeUndefined();
    expect(confirm).not.toHaveBeenCalled();
  });

  it.each([false, true])("finds a saved credit note after a lost response instead of creating a second one (confirmed meanwhile: %s)", async confirmed => {
    const f = await setup();
    const real = Object.getPrototypeOf(f.api.saleInvoices).create.bind(f.api.saleInvoices);
    f.create.mockImplementationOnce(async body => { await real(body); throw new HttpError("lost", "network", "POST", "/sale_invoices"); });
    const args = { sale_invoice_type: "CREDIT-INVOICE", credit_sale_invoices_id: f.original, number_suffix: "38", items: [f.line(-1)] };
    await f.run[route](args);
    const saved = [...f.ledger.invoices.sales.values()].find(row => row.sale_invoice_type === "CREDIT-INVOICE")!;
    if (confirmed) {
      await f.api.saleInvoices.confirm(Number(saved.id));
      expect(saved.number).toMatch(/K$/);
    }
    expect((await f.run[route](args)).category).toBe("sale_invoice_create_indeterminate");
    const { prepared } = await f.guided(args);
    expect(prepared.recovery!.related_objects).toContainEqual({ type: "sale_invoice", id: saved.id });
    expect(f.create).toHaveBeenCalledTimes(1);
    const adopted = await f.call("manage_sale_invoice", { mode: "prepare", action: "create", release_indeterminate: prepared.recovery!.marker,
      adopt_invoice_id: saved.id, ...(route === "guided" ? { payload: { ...SALE_HEADER, ...args } } : {}) });
    expect(adopted).toMatchObject({ status: expect.stringContaining("adopted") });
  });

  it("warns when the original already has a credit note", async () => {
    const f = await setup();
    const earlier = await f.sale({ sale_invoice_type: "CREDIT-INVOICE", credit_sale_invoices_id: f.original, items: [f.line(-1)] });
    const args = { credit_sale_invoices_id: f.original, items: [f.line(-1)] };
    const answer = route === "direct" ? await f.run.direct(args) : (await f.guided(args)).prepared;
    expect(JSON.stringify(answer)).toContain(`already has credit note(s) ${earlier}`);
  });
});

describe("guided credit note approval", () => {
  it("shows the credit note and its original, and stops when the original changes after the review", async () => {
    const f = await setup();
    const { prepared, execute } = await f.guided({ credit_sale_invoices_id: String(f.original), items: [f.line(-1)] });
    const card = prepared.projection?.credit_note;
    expect(card).toMatchObject({ sale_invoice_type: "CREDIT-INVOICE", credits_invoice_id: f.original, original_gross_price: 30, currency: "EUR", net_price: -10,
      note: expect.stringContaining("CREDIT NOTE") });
    await f.sale({ sale_invoice_type: "CREDIT-INVOICE", credit_sale_invoices_id: f.original, items: [f.line(-1)] });
    f.create.mockClear();
    expect(await execute!()).toMatchObject({ category: "plan_drift" });
    expect(f.create).not.toHaveBeenCalled();
  });
});

describe("checkSaleCreditUpdate", () => {
  it("takes a missing stored type as INVOICE", () => {
    const stored = { id: 1, items: [] } as never;
    expect(checkSaleCreditUpdate(stored, { sale_invoice_type: "INVOICE" }, undefined).ok).toBe(true);
    expect(checkSaleCreditUpdate(stored, { sale_invoice_type: "CREDIT-INVOICE" }, undefined).ok).toBe(false);
  });
});
