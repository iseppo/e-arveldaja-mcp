import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));
vi.mock("../bank-posting-duplicate-guard.js", () => ({ checkIntakeCashDuplicates: vi.fn().mockResolvedValue({ scan_available: true, suspects: [] }), formatDuplicatePostingWarnings: vi.fn().mockReturnValue([]) }));
import { logAudit } from "../audit-log.js";
import { PurchaseInvoicesApi, InvoiceCreationError } from "../api/purchase-invoices.api.js";
import { cache } from "../api/base-resource.js";
import { HttpError } from "../http-client.js";
import { createAndMaybeMatchPurchaseInvoice, prepareReceiptInvoiceItem } from "./receipt-inbox-booking.js";
import * as draftVerification from "../documents/purchase-draft-verification.js";
import { draftReadbackMismatches, draftFingerprint } from "../documents/purchase-draft-verification.js";
import { sha256Hex } from "./receipt-inbox-files.js";
import { wrapUntrustedOcr } from "../mcp-json.js";
import { withSignedCamtMarker } from "../__fixtures__/camt-marker.js";

const context: any = { clients: [], purchaseInvoices: [], purchaseArticlesWithVat: [], accounts: [], isVatRegistered: false };
const suggestion: any = { source: "supplier_history", item: { cl_purchase_articles_id: 66, purchase_accounts_id: 7910, purchase_accounts_dimensions_id: 942283, amount: 1 } };
const supplier: any = { found: true, client: { id: 1702927, name: "Delfi Meedia AS" } };
const source = (net = 11.92, vat = 1.07, gross = 12.99): any => ({ supplier_name: supplier.client.name, invoice_number: "LIVE-REPLAY", invoice_date: "2026-10-19", ref_number: "12345", total_net: net, total_vat: vat, total_gross: gross, currency: "EUR" });
const snapshot: any = { file: { name: "receipt.pdf", path: "/tmp/receipt.pdf", extension: ".pdf", file_type: "pdf" }, bytes: Buffer.from("synthetic"), sha256: sha256Hex(Buffer.from("synthetic")) };
const amounts = [[11.92, 1.07, 12.99], [23.84, 2.15, 25.99]] as const;

// The null VAT/article/rate and gross-zero first GET reproduce recorded live
// 5555767/68. The PATCH arithmetic check is a strict local regression rule,
// NOT a recovered upstream validation message. Error detail below is synthetic.
function transport(gross: number, options: { clearGrossOverride?: boolean; rejectPatch?: boolean; rejectDelete?: boolean | "unknown"; documentContents?: string } = {}) {
  let stored: any; const writes: Array<{ path: string; body: any }> = []; const reads: any[] = [];
  const followUp = new HttpError("Synthetic totals rejection", 409, "PATCH", "/purchase_invoices/5555767", { upstream_detail: wrapUntrustedOcr("synthetic server detail") });
  const cleanup = new HttpError("Synthetic deletion rejection", options.rejectDelete === "unknown" ? "network" : 409, "DELETE", "/purchase_invoices/5555767");
  const normalize = (row: any) => ({ ...row, id: 10908706, total_net_price: row.total_net_price, base_total_net_price: row.total_net_price, unit_net_price: null, project_no_vat_gross_price: options.clearGrossOverride ? null : gross, cl_vat_articles_id: null, vat_accounts_id: null, vat_accounts_dimensions_id: null, vat_rate_dropdown: "-", vat_rate: null, vat_amount: null });
  const client: any = { cacheNamespace: `receipt-live-${Math.random()}`, connectionFingerprint: "receipt-live", apiBaseUrl: "https://fake.invalid",
    post: vi.fn(async (path: string, body: any) => { writes.push({ path, body: structuredClone(body) }); stored = { ...body, id: 5555767, status: "PROJECT", base_document_files_id: null, net_price: body.items[0].total_net_price, vat_price: 0, gross_price: 0, base_net_price: 0, base_vat_price: 0, base_gross_price: 0, currency_rate: 1, items: body.items.map(normalize), transactions: [], journals: [], settlements: [] }; return { code: 201, messages: [], created_object_id: 5555767 }; }),
    get: vi.fn(async (path: string) => { if (path.endsWith("/document_user")) return { name: "receipt.pdf", contents: options.documentContents ?? snapshot.bytes.toString("base64") }; if (path === "/purchase_invoices") return { current_page: 1, total_pages: 1, items: [] }; const value = structuredClone(stored); reads.push(value); return value; }),
    request: vi.fn(async (path: string, init: any) => { writes.push({ path, body: structuredClone(init.body) }); stored.base_document_files_id = 9705134; return { code: 200, messages: [] }; }),
    patch: vi.fn(async (path: string, body: any) => {
      writes.push({ path, body: structuredClone(body) });
      // Live 2026-11-30: an unregistered draft cannot be invalidated (409 "Object not registered.").
      if (path.endsWith("/invalidate")) { if (stored.status === "PROJECT") throw new HttpError("Object not registered.", 409, "PATCH", path); stored.status = "VOID"; return { code: 200, messages: [] }; }
      if (path.endsWith("/register")) { stored.status = "CONFIRMED"; return { code: 200, messages: [] }; }
      if (options.rejectPatch || body.vat_price !== 0 || body.gross_price !== body.items[0].total_net_price) throw followUp;
      stored = { ...stored, ...body, base_net_price: body.gross_price, base_vat_price: 0, base_gross_price: body.gross_price, items: body.items.map(normalize) }; return { code: 200, messages: [] };
    }),
    delete: vi.fn(async (path: string) => { writes.push({ path: `DELETE ${path}`, body: undefined }); if (options.rejectDelete) throw cleanup; stored = { ...stored, deleted: true }; return { code: 200, messages: [] }; }),
  };
  const purchaseInvoices = new PurchaseInvoicesApi(client);
  const upload = vi.spyOn(purchaseInvoices, "uploadDocument");
  const api: any = { purchaseInvoices, readonly: { getVatInfo: async () => ({}) },
    journals: { connectionFingerprint: client.connectionFingerprint, listAll: vi.fn().mockResolvedValue([]), invalidateListCache: vi.fn() } };
  return { api, client, purchaseInvoices, writes, reads, followUp, cleanup, upload, read: () => structuredClone(stored), edit: (changes: object) => Object.assign(stored, changes) };
}
function bank(fake: ReturnType<typeof transport>, gross: number, onRead?: (nth: number) => void, description?: string) {
  const tx = withSignedCamtMarker({ id: 14318373, status: "PROJECT", is_deleted: false, type: "C", clients_id: 1702927, accounts_dimensions_id: 942313, amount: gross, base_amount: gross, date: "2026-10-19", cl_currencies_id: "EUR", ref_number: "12345", bank_account_name: "Delfi Meedia AS", description }, "DBIT");
  let nth = 0;
  fake.api.transactions = { invalidateListCache: vi.fn(), get: vi.fn(async () => { onRead?.(++nth); return structuredClone(tx); }), confirm: vi.fn().mockResolvedValue({}) };
  return [tx];
}
beforeEach(() => { cache.invalidate(); vi.clearAllMocks(); });

describe("recorded folded receipt representation", () => {
  it.each(amounts)("folds source %s + %s into cost %s without changing source", async (net, vat, gross) => {
    const extracted = source(net, vat, gross); const before = structuredClone(extracted);
    const prepared = prepareReceiptInvoiceItem(context, extracted, suggestion, "Expense");
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) throw new Error("held");
    expect(prepared.item.total_net_price).toBe(gross);
    const fake = transport(gross);
    const create = vi.spyOn(fake.purchaseInvoices, "createAndSetTotals");
    const readback = vi.spyOn(draftVerification, "draftReadbackMismatches");
    const result = await createAndMaybeMatchPurchaseInvoice(fake.api, { ...context, purchaseInvoices: [] }, snapshot, extracted, supplier, suggestion, bank(fake, gross), "create_and_confirm", false, new Set());
    const checks = readback.mock.calls.slice();
    readback.mockRestore();
    expect(create.mock.calls).toEqual([[expect.any(Object), vat, gross, false]]);
    expect(checks).toHaveLength(1);
    expect(checks[0]![4]).toBe(context.accounts);
    expect(result.status).toBe("matched");
    expect(result.created_invoice?.confirmed).toBe(true);
    expect(fake.read()).toMatchObject({ net_price: gross, vat_price: 0, gross_price: gross, items: [{ total_net_price: gross, vat_amount: null, cl_vat_articles_id: null }] });
    expect(fake.upload).toHaveBeenCalledTimes(1);
    expect(extracted).toEqual(before);
    expect(fake.writes.find(w => w.path === "/purchase_invoices")?.body.items[0].total_net_price).toBe(gross);
    expect(fake.api.transactions.confirm).toHaveBeenCalledWith(14318373, [{ related_table: "purchase_invoices", related_id: 5555767, amount: gross }], expect.any(Object));
  });
  it("a later material edit after initial draft verification blocks bank confirmation", async () => {
    const fake = transport(12.99);
    const tx = bank(fake, 12.99, nth => { if (nth === 3) fake.edit({ notes: "Changed after registration" }); });
    const result = await createAndMaybeMatchPurchaseInvoice(fake.api, { ...context, purchaseInvoices: [] }, snapshot, source(), supplier, suggestion, tx, "create_and_confirm", false, new Set());
    expect(result.status).toBe("needs_review"); expect(result.created_invoice?.confirmed).toBe(true);
    expect(fake.api.transactions.confirm).not.toHaveBeenCalled();
  });
  it("confirms an EUR receipt when e-arveldaja also clears the folded gross override", async () => {
    const gross = 109.99;
    const fake = transport(gross, { clearGrossOverride: true });
    const result = await createAndMaybeMatchPurchaseInvoice(fake.api, { ...context, purchaseInvoices: [] }, snapshot, source(88.70, 21.29, gross), supplier, suggestion, [], "create_and_confirm", false, new Set());
    expect(result.created_invoice?.confirmed).toBe(true);
    expect(fake.read()).toMatchObject({
      net_price: gross, gross_price: gross, vat_price: 0,
      items: [{ total_net_price: gross, project_no_vat_gross_price: null, vat_amount: null, vat_rate: null, cl_vat_articles_id: null }],
    });
    expect(fake.writes.filter(w => w.path.endsWith("/register"))).toHaveLength(1);
  });
  it("holds a zero VAT/zero gross receipt: RIK refuses a purchase invoice whose items are all at price 0", () => {
    const net = 0, vat = 0, gross = 0;
    const prepared = prepareReceiptInvoiceItem(context, source(net, vat, gross), suggestion, "Expense");
    expect(prepared.ok).toBe(false); if (!prepared.ok) expect(prepared.notes.join(" ")).toContain("purchase_items_all_zero_price");
  });
  it("keeps signed credit source on the existing review path", () => {
    const extracted = source(-11.92, -1.07, -12.99); const before = structuredClone(extracted);
    expect(prepareReceiptInvoiceItem(context, extracted, suggestion, "Credit").ok).toBe(false);
    expect(extracted).toEqual(before);
  });
  it("keeps registered VAT source net and rate", () => {
    const prepared = prepareReceiptInvoiceItem({ ...context, isVatRegistered: true }, source(), suggestion, "Expense");
    expect(prepared.ok).toBe(true); if (prepared.ok) expect(prepared.item).toMatchObject({ total_net_price: 11.92, vat_rate_dropdown: "9" });
  });
});

describe("source document readback", () => {
  // Live 2026-11-29 (Google Play, 92 864 bytes): the API returned the base64 wrapped in 76-character lines,
  // ~1 600 characters over the old 1 024-character allowance, so a correct upload was held.
  const big = Buffer.alloc(92_864, 7);
  const bigSnapshot = { ...snapshot, bytes: big, sha256: sha256Hex(big) };
  const wrap = (bytes: Buffer, eol: string) => bytes.toString("base64").replace(/.{76}/g, `$&${eol}`);
  it.each(["\n", "\r\n"])("accepts a large document returned in wrapped lines (%j)", async eol => {
    const fake = transport(12.99, { documentContents: wrap(big, eol) });
    const result = await createAndMaybeMatchPurchaseInvoice(fake.api, { ...context, purchaseInvoices: [] }, bigSnapshot, source(), supplier, suggestion, [], "create_and_confirm", false, new Set());
    expect(result.created_invoice?.confirmed).toBe(true);
    expect(result.notes.join("\n")).not.toContain("source_document_readback_mismatch");
  });
  it("still holds a document whose bytes differ", async () => {
    const other = Buffer.from(big); other[100] = 8;
    const fake = transport(12.99, { documentContents: wrap(other, "\n") });
    const result = await createAndMaybeMatchPurchaseInvoice(fake.api, { ...context, purchaseInvoices: [] }, bigSnapshot, source(), supplier, suggestion, [], "create_and_confirm", false, new Set());
    expect(result.created_invoice?.confirmed).toBe(false);
    expect(result.notes.join("\n")).toContain("source_document_readback_mismatch");
  });
});

describe("receipt bank-link invoice number conflict", () => {
  const otherInvoice = { id: 323, clients_id: 1702927, number: "128", status: "CONFIRMED", payment_status: "PAID" };
  const receipt = source();
  const gross = receipt.total_gross;

  it.each([
    { description: "Arve nr 128", existing: [otherInvoice] },
    { description: "Arve nr 128", existing: [] },
    { description: "Arve nr 127, 128", existing: [] },
    { description: "Arve nr 128, 129", existing: [] },
  ])("leaves a payment open for $description, even if the other invoice is absent", async ({ description, existing }) => {
    const fake = transport(gross);
    const tx = bank(fake, gross, undefined, description);
    const consumed = new Set<number>();
    const pending = { ...context, purchaseInvoices: existing };
    const numberedReceipt = { ...receipt, invoice_number: "127" };
    const preview = await createAndMaybeMatchPurchaseInvoice(fake.api, pending, snapshot, numberedReceipt, supplier, suggestion, tx, "dry_run", false, consumed);
    expect(preview).toMatchObject({ status: "dry_run_preview", bank_match: { linked: false, candidate: { confidence: 85, reasons: expect.arrayContaining(["payment_text_names_other_invoice"]) } } });
    expect(consumed.size).toBe(0);

    const result = await createAndMaybeMatchPurchaseInvoice(fake.api, pending, snapshot, numberedReceipt, supplier, suggestion, tx, "create_and_confirm", false, consumed);
    expect(result).toMatchObject({ status: "created", created_invoice: { confirmed: true }, bank_match: { linked: false, candidate: { confidence: 85 } } });
    expect(fake.api.transactions.confirm).not.toHaveBeenCalled();
  });

  it("leaves the payment unlinked when its text may name an invoice with a longer number", async () => {
    const numberedReceipt = { ...receipt, invoice_number: "1024" };
    const longer = { ...otherInvoice, id: 324, number: "1024/2" };
    const wholeEuros = { ...longer, number: `1024/${Math.trunc(gross)}` };
    const run = async (existing: unknown[], mode: "dry_run" | "create_and_confirm", description = "Arve 1024 2", fresh: unknown[] = existing, freshFromRead = 1) => {
      const fake = transport(gross);
      let list = existing;
      const tx = bank(fake, gross, nth => { if (nth === freshFromRead) list = fresh; }, description);
      vi.spyOn(fake.purchaseInvoices, "listAll").mockImplementation(async () => structuredClone(list) as never);
      const result = await createAndMaybeMatchPurchaseInvoice(fake.api, { ...context, purchaseInvoices: existing as never[] }, snapshot, numberedReceipt, supplier, suggestion, tx, mode, false, new Set());
      return { fake, result, notes: result.notes.join("\n") };
    };
    const preview = await run([longer], "dry_run");
    expect(preview.result).toMatchObject({ bank_match: { linked: false, candidate: { confidence: 85, reasons: expect.arrayContaining(["payment_text_names_other_invoice"]) } } });
    expect(preview.notes).toContain("purchase_invoice #324 (nr 1024/2), already paid");
    const booked = await run([longer], "create_and_confirm");
    expect(booked.result).toMatchObject({ created_invoice: { confirmed: true }, bank_match: { linked: false } });
    expect(booked.fake.api.transactions.confirm).not.toHaveBeenCalled();
    // The longer number entered later is seen on the fresh list, also after the invoice was registered (third read), and
    // also when no label stands before the number.
    for (const text of ["Arve 1024 2", "1024 2"]) for (const read of [1, 3]) {
      const late = await run([], "create_and_confirm", text, [longer], read);
      expect(late.notes).toContain("payment_text_names_other_invoice");
      expect(late.result.created_invoice?.confirmed).toBe(read === 3);
      expect(late.fake.api.transactions.confirm).not.toHaveBeenCalled();
    }
    // Neither a voided invoice, another number, a date nor an amount after the number holds the link.
    for (const [existing, text] of [[[{ ...longer, status: "VOID" }], "Arve 1024 2"], [[{ ...longer, number: "1024/3" }], "Arve 1024 2"], [[longer], "Arve 1024 2.03.2026"], [[wholeEuros], `Arve 1024, ${gross.toFixed(2)} EUR`]] as const) {
      const linked = await run([...existing], "create_and_confirm", text);
      expect(linked.result.status).toBe("matched");
      expect(linked.fake.api.transactions.confirm).toHaveBeenCalledTimes(1);
    }
  });

  it("lists what the named numbers are, and does not hold for a voided invoice", async () => {
    const numberedReceipt = { ...receipt, invoice_number: "127" };
    const run = async (description: string, existing: unknown[]) => {
      const fake = transport(gross);
      const tx = bank(fake, gross, undefined, description);
      return createAndMaybeMatchPurchaseInvoice(fake.api, { ...context, purchaseInvoices: existing as never[] }, snapshot, numberedReceipt, supplier, suggestion, tx, "dry_run", false, new Set());
    };
    const held = await run("Arve nr 127, 128", [otherInvoice]);
    expect(held.notes.join("\n")).toContain("128 → purchase_invoice #323, already paid (besides this receipt's own number)");
    const voided = await run("Arve nr 127, 128", [{ ...otherInvoice, status: "VOID", payment_status: "NOT_PAID" }]);
    expect(voided).toMatchObject({ status: "dry_run_preview", bank_match: { candidate: { reasons: expect.not.arrayContaining(["payment_text_names_other_invoice"]) } } });
    expect(voided.notes.join("\n")).toContain("also names 128 → purchase_invoice #323, voided; a voided invoice does not hold the link.");
    // A voided number beside an unknown one, or a re-issue of the voided invoice's own number with an unknown one, still holds.
    for (const [description, existing] of [
      ["Arve nr 128, 999", [{ ...otherInvoice, status: "VOID", payment_status: "NOT_PAID" }]],
      ["Arve nr 127, 999", [{ ...otherInvoice, number: "127", status: "VOID", payment_status: "NOT_PAID" }]],
    ] as const) {
      const held = await run(description, [...existing]);
      expect(held).toMatchObject({ bank_match: { candidate: { reasons: expect.arrayContaining(["payment_text_names_other_invoice"]) } } });
    }
    // An earlier invoice under the receipt's own number is not "another invoice named".
    const ownNumber = await run("Arve nr 127", [{ ...otherInvoice, number: "127" }]);
    expect(ownNumber.notes.join("\n")).not.toContain("payment_text_names_other_invoice");
  });

  it("keeps a reviewed bank link from registering when a named invoice appears after the invoice was confirmed", async () => {
    const fake = transport(gross);
    // A voided 128 does not hold the link (an unknown 128 would, Astra D1); a live one appearing later does.
    const voided = { ...otherInvoice, status: "VOID", payment_status: "NOT_PAID" };
    const list = vi.spyOn(fake.purchaseInvoices, "listAll").mockResolvedValue([voided as never]);
    const tx = bank(fake, gross, nth => { if (nth === 3) list.mockResolvedValue([otherInvoice as never]); }, "Arve nr 128");
    const result = await createAndMaybeMatchPurchaseInvoice(fake.api, { ...context, purchaseInvoices: [voided as never] }, snapshot, receipt, supplier, suggestion, tx, "create_and_confirm", false, new Set());
    expect(result).toMatchObject({ status: "needs_review", created_invoice: { confirmed: true }, bank_match: { linked: false } });
    expect(result.notes.join("\n")).toContain("payment_text_names_other_invoice");
    expect(fake.api.transactions.confirm).not.toHaveBeenCalled();
  });
});

describe("receipt bank link and an invoice number not in the books (Astra D1)", () => {
  const receipt = { ...source(), invoice_number: "127" };
  const gross = receipt.total_gross;
  const voided128 = { id: 323, clients_id: 1702927, number: "128", status: "VOID", payment_status: "NOT_PAID" };

  it("says the named number is no invoice of this supplier", async () => {
    const fake = transport(gross);
    const tx = bank(fake, gross, undefined, "Arve nr 128");
    const preview = await createAndMaybeMatchPurchaseInvoice(fake.api, { ...context, purchaseInvoices: [] }, snapshot, receipt, supplier, suggestion, tx, "dry_run", false, new Set());
    expect(preview.notes.join("\n")).toContain("128 → no such invoice of this client");
    expect(preview.notes.join("\n")).toContain("enter that invoice first");
  });

  it("still links a payment that names the receipt's own number", async () => {
    const fake = transport(gross);
    const tx = bank(fake, gross, undefined, "Arve nr 127");
    const result = await createAndMaybeMatchPurchaseInvoice(fake.api, { ...context, purchaseInvoices: [] }, snapshot, receipt, supplier, suggestion, tx, "create_and_confirm", false, new Set());
    expect(result.status).toBe("matched");
    expect(fake.api.transactions.confirm).toHaveBeenCalledOnce();
  });

  it.each(["Arve nr 2026–127", "Arve nr 2026 - 127"])("links a payment naming the own number as %s (Astra full2 D)", async description => {
    const fake = transport(gross);
    const tx = bank(fake, gross, undefined, description);
    const dashed = { ...receipt, invoice_number: "2026-127" };
    const result = await createAndMaybeMatchPurchaseInvoice(fake.api, { ...context, purchaseInvoices: [] }, snapshot, dashed, supplier, suggestion, tx, "create_and_confirm", false, new Set());
    expect(result.status).toBe("matched");
    expect(fake.api.transactions.confirm).toHaveBeenCalledOnce();
  });

  it("links a payment saying \"Arve nr 127 - <amount> EUR\" to receipt 127 (Astra full2 verify D)", async () => {
    const fake = transport(gross);
    const tx = bank(fake, gross, undefined, `Arve nr 127 - ${Math.round(gross)} EUR`);
    const result = await createAndMaybeMatchPurchaseInvoice(fake.api, { ...context, purchaseInvoices: [] }, snapshot, receipt, supplier, suggestion, tx, "create_and_confirm", false, new Set());
    expect(result.status).toBe("matched");
    expect(fake.api.transactions.confirm).toHaveBeenCalledOnce();
  });

  it("still holds a payment naming another dashed number (Astra full2 D)", async () => {
    const fake = transport(gross);
    const tx = bank(fake, gross, undefined, "Arve nr 2026 – 128");
    const dashed = { ...receipt, invoice_number: "2026-127" };
    const preview = await createAndMaybeMatchPurchaseInvoice(fake.api, { ...context, purchaseInvoices: [] }, snapshot, dashed, supplier, suggestion, tx, "dry_run", false, new Set());
    expect(preview).toMatchObject({ bank_match: { linked: false, candidate: { reasons: expect.arrayContaining(["payment_text_names_other_invoice"]) } } });
  });

  it("holds the link when the named invoice is gone from the books at the final check", async () => {
    const fake = transport(gross);
    const list = vi.spyOn(fake.purchaseInvoices, "listAll").mockResolvedValue([voided128 as never]);
    const tx = bank(fake, gross, nth => { if (nth === 3) list.mockResolvedValue([]); }, "Arve nr 128");
    const result = await createAndMaybeMatchPurchaseInvoice(fake.api, { ...context, purchaseInvoices: [voided128 as never] }, snapshot, receipt, supplier, suggestion, tx, "create_and_confirm", false, new Set());
    expect(result).toMatchObject({ status: "needs_review", created_invoice: { confirmed: true }, bank_match: { linked: false } });
    expect(fake.api.transactions.confirm).not.toHaveBeenCalled();
  });
});

describe("strict live folded null equivalence", () => {
  const model: any = { clients_id: 1702927, number: "F-1", cl_currencies_id: "EUR", items: [{ purchase_accounts_id: 7910, purchase_accounts_dimensions_id: 942283, cl_vat_articles_id: 11, total_net_price: 12.99, amount: 1, vat_rate_dropdown: "-" }] };
  const draft: any = { ...model, id: 1, status: "PROJECT", net_price: 12.99, vat_price: 0, gross_price: 12.99, base_net_price: 12.99, base_vat_price: 0, base_gross_price: 12.99, items: [{ ...model.items[0], cl_fringe_benefits_id: 1, project_no_vat_gross_price: 12.99, base_total_net_price: 12.99, vat_amount: null, vat_rate: null, cl_vat_articles_id: null }] };
  const check = (value: any, expected = model, registered = false) => draftReadbackMismatches(value, expected, { vatPrice: 1.07, grossPrice: 12.99 }, registered);
  it("accepts the observed exact null normalization and fingerprints later edits", () => {
    expect(check(draft)).toEqual([]);
    expect(draftFingerprint(draft)).not.toBe(draftFingerprint({ ...draft, notes: "later edit" }));
  });
  it("requires proof of equal cost and no VAT even when the gross override is null", () => {
    const item = { ...draft.items[0], project_no_vat_gross_price: null };
    expect(check({ ...draft, items: [item] })).toEqual([]);
    for (const changes of [
      { total_net_price: 11.92 }, { base_total_net_price: 11.92 }, { vat_amount: 1.07 },
      { vat_rate: 9 }, { vat_accounts_id: 1510 }, { reversed_vat_id: 1 },
      { purchase_accounts_id: 6000 }, { project_no_vat_gross_price: undefined },
    ]) {
      expect(check({ ...draft, items: [{ ...item, ...changes }] }).length).toBeGreaterThan(0);
    }
    expect(check({ ...draft, base_gross_price: 13, items: [item] })).toContain("base_gross_price");
  });
  it.each(["vat_amount", "vat_rate", "cl_vat_articles_id"])("missing/empty %s is not the observed null", field => {
    for (const absent of [undefined, ""]) { const changed = structuredClone(draft); changed.items[0][field] = absent; expect(check(changed).length).toBeGreaterThan(0); }
  });
  it.each([
    ["account", { purchase_accounts_id: 6000 }], ["dimension", { purchase_accounts_dimensions_id: 9 }],
    ["cost", { total_net_price: 11.92 }], ["override", { project_no_vat_gross_price: 13 }],
    ["VAT account", { vat_accounts_id: 7910 }], ["VAT dimension", { vat_accounts_dimensions_id: 942283 }],
    ["article", { cl_vat_articles_id: 1 }], ["rate", { vat_rate_dropdown: "9" }], ["amount", { amount: 2 }],
    ["VAT", { vat_amount: 1.07 }], ["extra", { unknown_posting_field: true }], ["base", { base_total_net_price: 13 }],
  ])("rejects %s drift", (_label, changes) => { const changed = structuredClone(draft); Object.assign(changed.items[0], changes); expect(check(changed).length).toBeGreaterThan(0); });
  it("does not waive header VAT/gross/currency or registered forms", () => {
    for (const changes of [{ vat_price: 1.07 }, { gross_price: 13 }, { cl_currencies_id: "USD" }]) expect(check({ ...draft, ...changes }).length).toBeGreaterThan(0);
    expect(check(draft, model, true).length).toBeGreaterThan(0);
  });
  it.each([
    { vat_accounts_id: 7910 }, { vat_accounts_dimensions_id: 942283 }, { total_net_price: 11.92 },
    { project_no_vat_gross_price: 13 }, { cl_vat_articles_id: 1 }, { vat_rate_dropdown: "9" },
    { vat_rate: 9 }, { vat_amount: 1.07 }, { reversed_vat_id: 1 },
  ])("does not waive a non-folded expected row %j", changes => {
    const changed = structuredClone(model); Object.assign(changed.items[0], changes);
    expect(check(draft, changed).length).toBeGreaterThan(0);
  });
});

describe("known receipt POST followed by failed totals", () => {
  it("holds an edited PROJECT draft instead of removing an owner's change on upload refusal", async () => {
    const fake = transport(12.99);
    fake.upload.mockImplementationOnce(async () => {
      fake.edit({ notes: "owner edit" });
      throw new HttpError("upload refused", 409, "PUT", "/purchase_invoices/5555767/document_user");
    });
    const result = await createAndMaybeMatchPurchaseInvoice(fake.api, { ...context, purchaseInvoices: [] }, snapshot, source(), supplier, suggestion, [], "create", false, new Set());
    expect(fake.client.delete).not.toHaveBeenCalled();
    expect(result).toMatchObject({ status: "needs_review", creation_partial: { cleanup: "failed" } });
  });

  it.each(["confirmed", "unknown"] as const)("holds after a rejected upload and %s cleanup without recommending a mutation", async scenario => {
    const fake = transport(12.99, { rejectDelete: "unknown" });
    fake.upload.mockImplementationOnce(async () => {
      if (scenario === "confirmed") fake.edit({ status: "CONFIRMED" });
      throw new HttpError("upload refused", 409, "PUT", "/purchase_invoices/5555767/document_user");
    });
    const result = await createAndMaybeMatchPurchaseInvoice(fake.api, { ...context, purchaseInvoices: [] }, snapshot, source(), supplier, suggestion, [], "create", false, new Set());
    expect(fake.read().status).toBe(scenario === "confirmed" ? "CONFIRMED" : "PROJECT");
    expect(fake.writes.some(w => w.path.endsWith("/invalidate"))).toBe(false);
    expect(fake.client.delete).toHaveBeenCalledTimes(scenario === "confirmed" ? 0 : 1);
    expect(result).toMatchObject({ status: "needs_review", creation_partial: {
      created_invoice_id: 5555767, mutation_occurred: true, automatic_retry_forbidden: true,
      cleanup: scenario === "confirmed" ? "failed" : "unknown", follow_up: { status: 409, method: "PUT" },
    } });
    if (scenario === "unknown") expect(result.creation_partial?.cleanup_error).toMatchObject({ status: "network", method: "DELETE" });
    expect(result.created_invoice?.confirmed).toBeUndefined();
    expect(result.created_invoice?.status).toBeUndefined();
    expect(result.notes.join(" ")).toContain("fresh");
    expect(result.notes.join(" ")).not.toMatch(/delete_purchase_invoice|invalidate_purchase_invoice/);
  });

  it.each(amounts)("replays the original retained draft NET%s VAT%s GROSS%s", async (net, vat, gross) => {
    const fake = transport(gross, { rejectDelete: true });
    const error = await fake.purchaseInvoices.createAndSetTotals({ clients_id: 1702927, client_name: "Delfi Meedia AS", number: "ORIGINAL-FAILED", create_date: "2026-10-19", journal_date: "2026-10-19", liability_accounts_id: 2310, items: [{ ...suggestion.item, total_net_price: net, vat_rate_dropdown: "-", cl_vat_articles_id: 11 }] } as any, vat, gross, false).catch(e => e);
    expect(error).toBeInstanceOf(InvoiceCreationError);
    expect(fake.reads[0]).toMatchObject({ net_price: net, vat_price: 0, gross_price: 0, base_net_price: 0, base_vat_price: 0, base_gross_price: 0, items: [{ total_net_price: net, project_no_vat_gross_price: gross, vat_accounts_id: null, vat_rate_dropdown: "-", vat_rate: null, vat_amount: null, cl_vat_articles_id: null }] });
    expect(fake.writes.map(w => w.path)).toEqual(["/purchase_invoices", "/purchase_invoices/5555767", "DELETE /purchase_invoices/5555767"]);
    expect(fake.read().status).toBe("PROJECT");
  });
  it.each([false, true])("retains typed cause and receipt recovery when deletion fails=%s", async rejectDelete => {
    const fake = transport(12.99, { rejectPatch: true, rejectDelete });
    const result: any = await createAndMaybeMatchPurchaseInvoice(fake.api, { ...context, purchaseInvoices: [] }, snapshot, source(), supplier, suggestion, [], "create", false, new Set());
    expect(result).toMatchObject({ status: "failed", creation_partial: { created_invoice_id: 5555767, mutation_occurred: true, automatic_retry_forbidden: true, cleanup: rejectDelete ? "failed" : "deleted", follow_up: { status: 409, method: "PATCH" } } });
    if (!rejectDelete) expect(result.created_invoice).toBeUndefined();
    else {
      expect(result.created_invoice).toEqual({ id: 5555767, number: expect.any(String) });
      expect(result.created_invoice).not.toHaveProperty("uploaded_document");
    }
    expect(fake.upload).not.toHaveBeenCalled();
    expect(fake.writes.some(w => w.path.endsWith("/register"))).toBe(false);
    expect(logAudit).toHaveBeenCalledWith(expect.objectContaining({ action: "CREATED", entity_id: 5555767, details: expect.objectContaining({ cleanup: rejectDelete ? "failed" : "deleted", follow_up_failed: true }) }));
    expect(fake.writes.some(w => w.path.endsWith("/invalidate"))).toBe(false);
    if (!rejectDelete) expect(logAudit).toHaveBeenCalledWith(expect.objectContaining({ action: "DELETED", entity_id: 5555767 }));
    const direct = transport(12.99, { rejectPatch: true, rejectDelete });
    const error: any = await direct.purchaseInvoices.createAndSetTotals({ ...source(), clients_id: 1702927, client_name: "Delfi Meedia AS", number: "F-2", create_date: "2026-10-19", journal_date: "2026-10-19", liability_accounts_id: 2310, items: [{ ...suggestion.item, total_net_price: 12.99, vat_rate_dropdown: "-" }] } as any, 1.07, 12.99, false).catch(e => e);
    expect(error).toBeInstanceOf(InvoiceCreationError); expect(error.cause).toBe(direct.followUp);
    expect(error.cleanup).toBe(rejectDelete ? "failed" : "deleted");
    if (rejectDelete) expect(error.cleanupError).toBe(direct.cleanup);
  });
  it("unknown POST commitment does not invent an invoice ID or repeat the POST", async () => {
    const fake = transport(12.99);
    fake.client.post.mockRejectedValue(new HttpError("Synthetic unknown POST", "network", "POST", "/purchase_invoices"));
    const result: any = await createAndMaybeMatchPurchaseInvoice(fake.api, { ...context, purchaseInvoices: [] }, snapshot, source(), supplier, suggestion, [], "create", false, new Set());
    expect(result.status).toBe("failed"); expect(result.created_invoice).toBeUndefined();
    expect(result.creation_partial).toMatchObject({ mutation_may_have_occurred: true, automatic_retry_forbidden: true, cleanup: "unknown", follow_up: { status: "network", method: "POST", path: "/purchase_invoices" } });
    expect(result.creation_partial.created_invoice_id).toBeUndefined();
    expect(fake.client.post).toHaveBeenCalledTimes(1); expect(fake.client.patch).not.toHaveBeenCalled(); expect(fake.upload).not.toHaveBeenCalled();
    expect(logAudit).not.toHaveBeenCalledWith(expect.objectContaining({ action: "CREATED" }));
  });
  it("reports indeterminate deletion as unknown and retains its underlying cause", async () => {
    const fake = transport(12.99, { rejectPatch: true, rejectDelete: "unknown" });
    const result: any = await createAndMaybeMatchPurchaseInvoice(fake.api, { ...context, purchaseInvoices: [] }, snapshot, source(), supplier, suggestion, [], "create", false, new Set());
    expect(result.creation_partial).toMatchObject({ created_invoice_id: 5555767, mutation_occurred: true, cleanup: "unknown", automatic_retry_forbidden: true, cleanup_error: { status: "network", method: "DELETE", path: "/purchase_invoices/5555767" } });
    expect(fake.upload).not.toHaveBeenCalled();
  });
});
