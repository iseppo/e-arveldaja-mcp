import { describe, expect, it, vi } from "vitest";
import type { PurchaseInvoice } from "../types/api.js";
import { assertConstantBoundary } from "../__fixtures__/boundary-mutation.js";
import {
  EINVOICE_SUPPLIER_OWNER_SENTENCE_ET,
  einvoiceSupplierInvoiceIds,
  einvoiceSupplierSignal,
  isEinvoicePaymentType,
} from "./einvoice-supplier.js";
import { scanPurchaseIntakeDuplicates } from "./purchase-invoice-lock.js";

type Module = typeof import("./einvoice-supplier.js");

const SUPPLIER = 4242;
const invoice = (id: number, day: number, overrides: Partial<PurchaseInvoice> = {}): PurchaseInvoice => ({
  id, clients_id: SUPPLIER, client_name: "Näidis Tarnija OÜ", number: `A-${id}`, create_date: `2026-${String(day).padStart(2, "0")}-15`,
  journal_date: `2026-${String(day).padStart(2, "0")}-15`, term_days: 14, cl_currencies_id: "EUR", status: "CONFIRMED",
  gross_price: 10 + id, payment_type: null, ...overrides,
});

describe("e-invoice supplier signal (session 2026-12-20)", () => {
  it.each([
    ["E-arve", true], [" e-arve ", true], ["EARVE", true], ["E-invoice", true],
    ["Ülekanne", false], ["", false], [null, false], [undefined, false], ["arve", false],
  ])("payment_type %j is an e-invoice: %s", (value, expected) => {
    expect(isEinvoicePaymentType(value)).toBe(expected);
  });

  it("reads only the supplier's confirmed, live invoices, newest first", () => {
    const rows = [
      invoice(1, 1, { payment_type: "E-arve" }),
      invoice(2, 2, { payment_type: "E-arve", status: "PROJECT" }),
      invoice(3, 3, { payment_type: "E-arve", is_deleted: true }),
      invoice(4, 4, { payment_type: "E-arve", clients_id: 9999 }),
      invoice(5, 5, { payment_type: "E-arve", status: "VOID" }),
      invoice(6, 6, { payment_type: "E-arve" }),
    ];
    expect(einvoiceSupplierInvoiceIds(rows, SUPPLIER)).toEqual([6, 1]);
    expect(einvoiceSupplierInvoiceIds(rows, SUPPLIER, 6)).toEqual([1]);
    expect(einvoiceSupplierInvoiceIds(rows, undefined)).toEqual([]);
    expect(einvoiceSupplierInvoiceIds(rows.map(row => ({ ...row, payment_type: "Ülekanne" })), SUPPLIER)).toEqual([]);
  });

  it("the advice carries the Estonian owner sentence and says what to do at each stage", () => {
    expect(einvoiceSupplierSignal([])).toBeUndefined();
    const before = einvoiceSupplierSignal([11, 12])!;
    expect(before).toMatchObject({ code: "supplier_sends_einvoices", einvoice_invoice_ids: [11, 12], owner_sentence_et: EINVOICE_SUPPLIER_OWNER_SENTENCE_ET });
    expect(before.owner_sentence_et).toContain("kirjendad");
    expect(before.owner_sentence_et).not.toMatch(/broneeri/i);
    expect(before.next_action).toContain("ask before creating anything");
    const after = einvoiceSupplierSignal([11], { stage: "draft_created", draftId: 77 })!;
    expect(after.next_action).toContain("delete draft 77");
    expect(after.next_action).toContain("before confirming draft 77");
  });

  it("the intake duplicate scan returns the ids from the list it already read (no extra request)", async () => {
    const listAll = vi.fn().mockResolvedValue([invoice(1, 1, { payment_type: "E-arve" }), invoice(2, 2)]);
    const api = { purchaseInvoices: { connectionFingerprint: "einvoice", invalidateListCache: vi.fn(), listAll } } as never;
    const scan = await scanPurchaseIntakeDuplicates(api, { supplierClientId: SUPPLIER, invoiceNumber: "NEW-1", grossPrice: 99, invoiceDate: "2026-06-15" });
    expect(scan).toEqual({ kind: "number", invoiceIds: [], einvoiceInvoiceIds: [1] });
    expect(listAll).toHaveBeenCalledOnce();
    const plain = await scanPurchaseIntakeDuplicates(api, { supplierClientId: 9999, invoiceNumber: "NEW-1", grossPrice: 99, invoiceDate: "2026-06-15" });
    expect(plain).toEqual({ kind: "number", invoiceIds: [] });
  });

  it("einvoice_supplier_history_window: an e-invoice among the 5 newest confirmed invoices counts, the 6th newest does not", async () => {
    // Six confirmed invoices, newest first by month; only the `rank`-th newest came in as an e-invoice.
    const signalled = (module: Module, rank: number) => {
      const rows = Array.from({ length: 6 }, (_, index) => invoice(index + 1, index + 1, { payment_type: 6 - index === rank ? "E-arve" : null }));
      return { signal: module.einvoiceSupplierInvoiceIds(rows, SUPPLIER).length > 0 };
    };
    const probe = (rank: number, expected: boolean) => ({
      id: `e-invoice as the ${rank}th newest`, offset: rank - 5, group: "single" as const, expected: { signal: expected },
      run: (module: Module) => signalled(module, rank),
    });
    const reach = await assertConstantBoundary("einvoice_supplier_history_window", [probe(5, true), probe(6, false)]);
    expect(reach.pairs).toEqual([{ side: "pointwise", group: "single", inside: "e-invoice as the 5th newest", outside: "e-invoice as the 6th newest" }]);
  });
});
