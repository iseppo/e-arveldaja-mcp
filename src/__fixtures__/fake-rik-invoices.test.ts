import { describe, expect, it } from "vitest";
import type { ApiResponse, PurchaseInvoice } from "../types/api.js";
import { FakeRikLedger } from "./fake-rik-ledger.js";

function fixture() {
  return new FakeRikLedger({
    clients: [{ id: 8, name: "Synthetic Partner" }],
    bankAccounts: [{ dimensionId: 7, accountsId: 1020, iban: "EE00TEST", name: "Bank" }],
    accounts: [
      { id: 5120, name: "Costs", dimensions: [{ id: 9, title: "Office" }] },
      { id: 3100, name: "Sales", type: "Tulud" }, { id: 1510, name: "VAT", type: "Varad" },
    ],
  });
}
const header = {
  clients_id: 8, client_name: "Synthetic Partner", create_date: "2026-03-01", journal_date: "2026-03-01",
  term_days: 14, cl_currencies_id: "EUR",
};
const item = { custom_title: "Supplies", cl_purchase_articles_id: 1, purchase_accounts_id: 5120, purchase_accounts_dimensions_id: 9,
  total_net_price: 10, vat_rate_dropdown: "-", cl_vat_articles_id: 11 };
const draft = { ...header, number: "P-1", items: [item] };
const conflict = { status: 409 };

describe("OpenAPI PurchaseInvoices + PurchaseInvoicesItems", () => {
  it("OpenAPI PurchaseInvoicesItems derives read-only purchase_accounts_id, exposing omitted account drift at the client", async () => {
    const { api, invoices } = fixture();
    const { purchase_accounts_id: _account, ...withoutAccount } = item;
    await expect(api.purchaseInvoices.createAndSetTotals({ ...draft, items: [withoutAccount] }, 0, 10, false))
      .rejects.toMatchObject({ cause: { code: "draft_changed" } });
    expect([...invoices.purchases.values()]).toMatchObject([{ status: "PROJECT", items: [{ purchase_accounts_id: 5120 }] }]);
  });

  it("enforces supplier and dimension, non-zero items and mandatory PATCH items (CLAUDE.md Purchase invoice creation)", async () => {
    const { client } = fixture();
    const create = (line: object) => client.post("/purchase_invoices", { ...draft, items: [{ ...item, ...line }] });
    await expect(client.post("/purchase_invoices", { ...draft, clients_id: 404 })).rejects.toMatchObject(conflict);
    await expect(create({ purchase_accounts_dimensions_id: null })).rejects.toMatchObject({
      status: 409, upstream_detail: "Entry must be made to account's dimension." });
    await expect(create({ purchase_accounts_dimensions_id: 7 })).rejects.toMatchObject(conflict);
    await expect(create({ cl_purchase_articles_id: 404 })).rejects.toMatchObject(conflict);
    await expect(create({ total_net_price: 0 })).rejects.toMatchObject({ status: 409, upstream_detail: "At least one item must have nonzero price" });
    await expect(client.post("/purchase_invoices", { ...draft, gross_price: 10 })).rejects.toMatchObject(conflict);
    const { created_object_id: id } = await client.post<ApiResponse>("/purchase_invoices", draft);
    await expect(client.patch(`/purchase_invoices/${id}`, { notes: "ignored" })).rejects.toMatchObject({
      status: 409, upstream_detail: "Products/services are missing." });
    await expect(client.patch(`/purchase_invoices/${id}/register`, {})).rejects.toMatchObject({
      status: 409, upstream_detail: "Gross sum and net sum with taxes differ" });
    await expect(client.patch(`/purchase_invoices/${id}/invalidate`, {})).rejects.toMatchObject({
      status: 409, upstream_detail: "Object not registered." });
    const first = await client.get<PurchaseInvoice>(`/purchase_invoices/${id}`);
    expect(first.notes).toBeUndefined();
    expect(first).toMatchObject({ status: "PROJECT", gross_price: 0, vat_price: 0, base_net_price: 0, items: [
      { cl_fringe_benefits_id: 1, cl_vat_articles_id: null, vat_rate: null, vat_amount: null }] });
  });

  it("applies the 01.10.2026 classifier and fringe benefit changes, registers and invalidates journals", async () => {
    const ledger = fixture();
    const { api, client } = ledger;
    const invoice = await api.purchaseInvoices.createAndSetTotals(draft, 0, 10, false);
    const id = invoice.id!;
    await client.patch(`/purchase_invoices/${id}`, { items: [{ ...item, cl_fringe_benefits_id: null, andmesild_classifiers: ["ignored"] }] });
    const read = await client.get<PurchaseInvoice>(`/purchase_invoices/${id}`);
    expect(read.items![0]).not.toHaveProperty("andmesild_classifiers");
    expect(read.items![0]!.cl_fringe_benefits_id).toBe(1);
    ledger.invoices.classifierErrors.set(id, ["Required classifier is missing."]);
    await expect(api.purchaseInvoices.confirm(id)).rejects.toMatchObject({
      status: 409, messages: ["Line classifiers are derived from settings.", "Required classifier is missing."] });
    expect(ledger.journals.size).toBe(0);
    ledger.invoices.classifierErrors.delete(id);
    await api.purchaseInvoices.confirm(id);
    const confirmed = await api.purchaseInvoices.get(id);
    expect(confirmed).toMatchObject({ status: "CONFIRMED", payment_status: "", transactions: [], settlements: [] });
    const journalId = confirmed.journals![0]!;
    expect(ledger.journals.get(journalId)).toMatchObject({ operation_type: "PURCHASE_INVOICE", operations_id: id,
      postings: [{ type: "D", accounts_id: 5120, accounts_dimensions_id: 9, amount: 10 }, { type: "C", accounts_id: 2310, amount: 10 }] });
    expect((await api.purchaseInvoices.list()).items[0]).not.toHaveProperty("journals");
    expect((await api.purchaseInvoices.list()).items[0]).not.toHaveProperty("items");
    const filter = { status: "CONFIRMED", payment_status: "NOT_PAID", clients_id: 8, start_date: header.create_date };
    expect(await client.get("/purchase_invoices", filter)).toMatchObject({ items: [{ id }] });
    expect(await client.get("/purchase_invoices", { ...filter, payment_status: "PAID" })).toMatchObject({ items: [] });
    await expect(api.purchaseInvoices.delete(id)).rejects.toMatchObject(conflict);
    await api.purchaseInvoices.invalidate(id);
    expect(await api.purchaseInvoices.get(id)).toMatchObject({ status: "PROJECT", journals: [] });
    expect(ledger.journals.get(journalId)?.is_deleted).toBe(true);
    await api.purchaseInvoices.delete(id);
    await expect(api.purchaseInvoices.get(id)).rejects.toMatchObject(conflict);
  });

  it("keeps the registered VAT header residue but computes line VAT (CLAUDE.md Readback residue)", async () => {
    const { api, reference } = fixture();
    reference.vatInfo.vat_number = "EE000000000";
    const line = { ...item, vat_rate_dropdown: "24", vat_accounts_id: 1510, cl_vat_articles_id: 1 };
    const invoice = await api.purchaseInvoices.createAndSetTotals({ ...draft, items: [line] }, 2.41, 12.41);
    expect(invoice).toMatchObject({ net_price: 10, vat_price: 2.41, gross_price: 12.41, items: [
      { vat_amount: 2.4, project_no_vat_gross_price: null }] });
    await api.purchaseInvoices.confirmWithTotals(invoice.id!);
  });

  it("supports the two non-VAT forms (reference_rik_api + recorded nondeductible-vat fixture)", async () => {
    const { api, accounts } = fixture();
    const folded = await api.purchaseInvoices.createAndSetTotals(draft, 0.9, 10.9, false);
    expect(folded).toMatchObject({ vat_price: 0, gross_price: 10.9, items: [{ project_no_vat_gross_price: 10.9 }] });
    await api.purchaseInvoices.confirmWithTotals(folded.id!, false);
    const line = { ...item, vat_rate_dropdown: "9", vat_accounts_id: 5120, vat_accounts_dimensions_id: 9 };
    const separate = await api.purchaseInvoices.createAndSetTotals({ ...draft, number: "P-2", items: [line] }, 0.9, 10.9, false, accounts);
    expect(separate).toMatchObject({ vat_price: 0.9, gross_price: 10.9, items: [{ vat_amount: 0.9, vat_accounts_id: 5120 }] });
    await api.purchaseInvoices.confirmWithTotals(separate.id!, false, { accounts });
  });

  it("settles only successful TransactionsDistributions and restores the unpaid purchase on invalidation", async () => {
    const { api, client } = fixture();
    const invoice = await api.purchaseInvoices.createAndSetTotals(draft, 0, 10, false);
    const id = invoice.id!;
    await api.purchaseInvoices.confirm(id);
    const tx = await client.post<ApiResponse>("/transactions", { date: "2026-03-01", type: "C", clients_id: 8, amount: 10,
      accounts_dimensions_id: 7, cl_currencies_id: "EUR" });
    const txId = tx.created_object_id!;
    const link = { related_table: "purchase_invoices", related_id: id, amount: 10 };
    await expect(client.patch(`/transactions/${txId}/register`, [{ ...link, amount: 5 }, {
      related_table: "accounts", related_id: 5120, amount: 5 }])).rejects.toMatchObject(conflict);
    await expect(client.get(`/purchase_invoices/${id}`)).resolves.toMatchObject({ transactions: [], payment_status: "" });
    await client.patch(`/transactions/${txId}/register`, [link]);
    await expect(client.get(`/purchase_invoices/${id}`)).resolves.toMatchObject({ transactions: [txId], payment_status: "PAID" });
    await expect(api.purchaseInvoices.invalidate(id)).rejects.toMatchObject(conflict);
    await api.transactions.invalidate(txId);
    expect(await api.purchaseInvoices.get(id)).toMatchObject({ transactions: [], payment_status: "" });
  });
});

describe("OpenAPI SaleInvoices, SaleInvoicesDeliveryRequest and ApiFile", () => {
  it("applies the product sale-article VAT on readback (SaleInvoicesItems and saleInvoiceVatCheck live note)", async () => {
    const { api, client, reference } = fixture();
    reference.saleArticles[0]!.vat_rate = 24;
    reference.saleArticles[0]!.vat_accounts_id = 1510;
    const product = await client.post<ApiResponse>("/products", { name: "Synthetic service", code: "S1", cl_sale_articles_id: 1 });
    const sale = { ...header, sale_invoice_type: "INVOICE", cl_templates_id: 1, cl_countries_id: "EST",
      number_suffix: "100", show_client_balance: false, items: [{
        products_id: product.created_object_id!, amount: 1, unit_net_price: 10, custom_title: "Service", vat_rate: 0 }] };
    const id = (await api.saleInvoices.create(sale)).created_object_id!;
    expect(await api.saleInvoices.get(id)).toMatchObject({ vat20_price: 2.4, gross_price: 12.4, items: [{ vat_rate: 24, vat_amount: 2.4 }] });
    await expect(api.saleInvoices.update(id, { notes: "No items" })).rejects.toMatchObject(conflict);
  });

  // Live 2026-12-22 (cent drafts).
  it("books only CREDIT-INVOICE with its original as a credit note and CREDIT_INVOICE as an ordinary sale", async () => {
    const { api, client, journals } = fixture();
    const products_id = (await client.post<ApiResponse>("/products", { name: "Synthetic service", code: "S1", cl_sale_articles_id: 1 })).created_object_id!;
    let next = 31;
    const sale = (sale_invoice_type: string, amount: number, more: object = {}) => api.saleInvoices.create({ ...header, sale_invoice_type,
      cl_templates_id: 1, cl_countries_id: "EST", number_suffix: String(next++), show_client_balance: false,
      items: [{ products_id, amount, unit_net_price: 10, custom_title: "Service" }], ...more }).then(result => result.created_object_id!);
    const postings = async (id: number) => journals.get((await api.saleInvoices.get(id)).journals![0]!)!.postings;

    const wrong = await sale("CREDIT_INVOICE", 1);
    await api.saleInvoices.confirm(wrong);
    expect(await api.saleInvoices.get(wrong)).toMatchObject({ sale_invoice_type: "CREDIT_INVOICE", gross_price: 10 });
    expect(await postings(wrong)).toMatchObject([{ type: "C", accounts_id: 3100 }, { type: "D", accounts_id: 1210 }]);
    await expect(sale("CREDIT_INVOICE", -1)).rejects.toMatchObject({ status: 409, upstream_detail: "net sum is smaller than minimum permitted value (0)" });

    const original = await sale("INVOICE", 1);
    const credits = { credit_sale_invoices_id: original };
    await expect(sale("CREDIT-INVOICE", -1, credits)).rejects.toMatchObject(conflict);
    await api.saleInvoices.confirm(original);
    await expect(sale("CREDIT-INVOICE", -1)).rejects.toMatchObject({ status: 409, upstream_detail: expect.stringContaining("is not on the initial invoice.") });
    await expect(sale("CREDIT-INVOICE", 1, credits)).rejects.toMatchObject(conflict);
    await expect(sale("CREDIT_INVOICE", 1, credits)).rejects.toMatchObject({ cause: { status: 500 } });

    const note = await sale("CREDIT-INVOICE", -1, { ...credits, number_suffix: "38" });
    expect(await api.saleInvoices.get(note)).toMatchObject({ sale_invoice_type: "CREDIT-INVOICE", gross_price: -10, number: "33K" });
    expect(await api.saleInvoices.get(original)).toMatchObject({ number: "33", credit_invoices: [note], payment_status: "" });
    await expect(sale("CREDIT-INVOICE", -1, credits)).rejects.toMatchObject({ status: 409, upstream_detail: expect.stringContaining("The total of credit invoices") });
    await api.saleInvoices.confirm(note);
    expect(await api.saleInvoices.get(note)).toMatchObject({ number: "33K", payment_status: "PAID" });
    expect(await api.saleInvoices.get(original)).toMatchObject({ credit_invoices: [note], payment_status: "PAID" });
    expect(await postings(note)).toMatchObject([{ type: "D", accounts_id: 3100, amount: 10 }, { type: "C", accounts_id: 1210, amount: 10 }]);
    await api.saleInvoices.invalidate(note);
    await api.saleInvoices.delete(note);
    expect(await api.saleInvoices.get(original)).toMatchObject({ credit_invoices: [], payment_status: "" });
    const part = await sale("INVOICE", 3);
    await api.saleInvoices.confirm(part);
    await expect(sale("CREDIT-INVOICE", -5, { credit_sale_invoices_id: part })).rejects.toMatchObject(conflict);
    await api.saleInvoices.confirm(await sale("CREDIT-INVOICE", -1, { credit_sale_invoices_id: part }));
    expect(await api.saleInvoices.get(part)).toMatchObject({ payment_status: "PARTIALLY_PAID" });
  });

  // Live 2026-12-22: RIK does not number invoices, and refuses an exact duplicate ("031" is not "31").
  it("refuses a sale invoice without a number or with a used one", async () => {
    const { api, client } = fixture();
    const products_id = (await client.post<ApiResponse>("/products", { name: "Synthetic service", code: "S1", cl_sale_articles_id: 1 })).created_object_id!;
    const sale = (number_suffix: string | undefined) => api.saleInvoices.create({ ...header, sale_invoice_type: "INVOICE", cl_templates_id: 1, cl_countries_id: "EST",
      number_prefix: "2026_", number_suffix, show_client_balance: false, items: [{ products_id, amount: 1, unit_net_price: 10, custom_title: "Service" }] });
    for (const empty of ["", undefined]) await expect(sale(empty)).rejects.toMatchObject({ status: 409, upstream_detail: expect.stringContaining("number_suffix") });
    const id = (await sale("31")).created_object_id!;
    expect(await api.saleInvoices.get(id)).toMatchObject({ number: "2026_31", number_prefix: "2026_", number_suffix: "31" });
    await expect(sale("31")).rejects.toMatchObject(conflict);
    await expect(sale("031")).resolves.toBeDefined();
  });

  it("derives sales lines and number, limits system files to registered invoices, records offline deliveries", async () => {
    const { api, client, journals } = fixture();
    const product = await client.post<ApiResponse>("/products", { name: "Synthetic service", code: "S1", cl_sale_articles_id: 1 });
    const sale = { ...header, sale_invoice_type: "INVOICE", cl_templates_id: 1, cl_countries_id: "EST",
      number_prefix: "SALE-", number_suffix: "1", show_client_balance: false, items: [{
        products_id: product.created_object_id!, amount: 2, unit_net_price: 12, custom_title: "Service", discount_amount: 4 }] };
    const { saleInvoices } = api;
    const id = (await saleInvoices.create(sale)).created_object_id!;
    expect((await saleInvoices.list()).items[0]).not.toHaveProperty("items");
    await expect(saleInvoices.getSystemPdf(id)).rejects.toMatchObject({ status: 409, upstream_detail: "Invoice is not confirmed." });
    const oldLine = (await saleInvoices.get(id)).items![0]!.id;
    await saleInvoices.update(id, { notes: "Updated", items: sale.items });
    // Live 2026-12, src/tools/crud/sale-invoices.ts matchReadbackLines.
    expect((await saleInvoices.get(id)).items![0]!.id).not.toBe(oldLine);
    await saleInvoices.confirm(id);
    const confirmed = await saleInvoices.get(id);
    expect(await client.get("/sale_invoices", { end_date: "2026-02-28" })).toMatchObject({ items: [] });
    expect(confirmed).toMatchObject({ status: "CONFIRMED", number: "SALE-1", gross_price: 20, notes: "Updated",
      items: [{ total_net_price: 20, sale_accounts_id: 3100 }] });
    expect(journals.get(confirmed.journals![0]!)).toMatchObject({ operation_type: "SALE_INVOICE",
      postings: [{ type: "C", accounts_id: 3100, amount: 20 }, { type: "D", accounts_id: 1210, amount: 20 }] });
    const pdf = await saleInvoices.getSystemPdf(id);
    expect(Buffer.from(pdf.contents, "base64").toString()).toMatch(/^%PDF-/);
    const xml = await saleInvoices.getSystemXml(id);
    expect(Buffer.from(xml.contents, "base64").toString()).toContain("<E_Invoice>");
    expect(await saleInvoices.getDeliveryOptions(id)).toMatchObject({ can_send_email: true, can_send_einvoice: true });
    await expect(saleInvoices.sendEinvoice(id, { send_email: true } as unknown as Parameters<typeof saleInvoices.sendEinvoice>[1])).rejects.toMatchObject(conflict);
    await saleInvoices.sendEinvoice(id, { send_email: true, send_einvoice: true, email_addresses: "buyer@example.invalid" });
    expect((await saleInvoices.get(id)).deliveries).toMatchObject([{ send_method: 1 }, { send_method: 2 }]);
    await saleInvoices.invalidate(id);
    expect((await saleInvoices.get(id)).status).toBe("PROJECT");
    await saleInvoices.delete(id);
    await expect(saleInvoices.get(id)).rejects.toMatchObject(conflict);
  });
});
