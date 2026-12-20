import { describe, expect, it } from "vitest";
import { FakeRikLedger } from "./fake-rik-ledger.js";

function fixture() {
  return new FakeRikLedger({
    bankAccounts: [{ dimensionId: 5, accountsId: 1020, iban: "EE01", name: "Synthetic Bank" }],
    accounts: [
      { id: 3100, type: "Tulud", name: "Sales" },
      { id: 5120, name: "Expenses", dimensions: [{ id: 9, title: "Office" }] },
    ],
  });
}

describe("OpenAPI Clients and Products", () => {
  it("reference_rik_api.md — POST /clients requires a person type and a company code only for juridical persons", async () => {
    const { clients } = fixture().api;
    await expect(clients.create({ name: "No type" })).rejects.toMatchObject({
      status: 409, upstream_detail: "Please choose if it is a natural or a juridical person.",
    });
    await expect(clients.create({ name: "No code", is_juridical_entity: true })).rejects.toMatchObject({ status: 409 });
    const created = await clients.create({ name: "Supplier", is_juridical_entity: true, code: "14168677", is_client: false });
    expect(created.code).toBe(0);
    expect(await clients.get(created.created_object_id!)).toMatchObject({
      name: "Supplier", code: "14168677", is_client: false, is_juridical_entity: true, is_physical_entity: false,
    });
  });

  it("reference_rik_api.md — natural person CRUD, ignored related-party flag (#17), deactivate and reactivate", async () => {
    const { clients } = fixture().api;
    const id = (await clients.create({ name: "Example", is_physical_entity: true })).created_object_id!;
    await clients.update(id, { name: "Edited", is_related_party: true, is_staff: true });
    expect(await clients.get(id)).toMatchObject({ name: "Edited", is_related_party: false, is_staff: false });
    await clients.deactivate(id);
    expect(await clients.findByName("Edited")).toMatchObject([{ id, is_active: false }]);
    await clients.restore(id);
    expect(await clients.get(id)).toMatchObject({ is_active: true, deactivated_date: null });
    await clients.delete(id);
    expect((await clients.list()).items).toContainEqual(expect.objectContaining({ id, is_deleted: true }));
    await expect(clients.get(id)).rejects.toMatchObject({ status: 409 });
    await expect(clients.restore(id)).rejects.toMatchObject({ status: 409 });
  });

  it("OpenAPI Products — selectors compute read-only accounts, including on PATCH (crud/products.ts)", async () => {
    const { products, readonly } = fixture().api;
    const [sale] = await readonly.getSaleArticles();
    const [purchase] = await readonly.getPurchaseArticles();
    const input = { name: "Service", code: "S", cl_purchase_articles_id: purchase!.id };
    await expect(products.create(input)).rejects.toMatchObject({ status: 409, upstream_detail: "Entry must be made to account's dimension." });
    const id = (await products.create({ ...input, purchase_accounts_dimensions_id: 9, purchase_accounts_id: 99 })).created_object_id!;
    expect((await products.list()).items).toMatchObject([{ id, purchase_accounts_id: 5120, purchase_accounts_dimensions_id: 9 }]);
    await expect(products.update(id, { notes: "No selectors" })).rejects.toMatchObject({ status: 409 });
    await products.update(id, { cl_sale_articles_id: sale!.id, notes: "Updated" });
    expect(await products.get(id)).toMatchObject({ notes: "Updated", sale_accounts_id: 3100 });
    await products.deactivate(id);
    expect(await products.get(id)).toMatchObject({ is_active: false });
    await products.restore(id);
    expect(await products.get(id)).toMatchObject({ is_active: true });
    await products.delete(id);
    await expect(products.get(id)).rejects.toMatchObject({ status: 409 });
  });
});

describe("OpenAPI reference data", () => {
  it("ListOfProjects is paginated, other catalogues are arrays, CompanyVatInfo and CompanyInvoiceInfo are objects", async () => {
    const ledger = fixture();
    const api = ledger.api.readonly;
    ledger.reference.projects.push({ id: 2, name: "Example", cl_projects_type: "PROJECT", is_disabled: false });
    expect(await ledger.client.get("/projects")).toEqual({ current_page: 1, total_pages: 1, items: ledger.reference.projects });
    expect(await api.getProjects()).toEqual(ledger.reference.projects);
    expect(await api.getCurrencies()).toContainEqual({ id: "EUR", name_est: "Euro", name_eng: "Euro" });
    expect(await api.getTemplates()).toMatchObject([{ id: 1, is_default: true }]);
    expect(await api.getVatInfo()).toEqual({ vat_number: null, tax_refnumber: null });
    const before = await api.getInvoiceInfo();
    await api.updateInvoiceInfo({ invoice_company_name: "New display name" });
    expect(before.invoice_company_name).toBe(ledger.companyName);
    expect(await api.getInvoiceInfo()).toMatchObject({ invoice_company_name: "New display name", cl_templates_id: 1 });
  });

  it("InvoiceSeries — required fields, plain list, partial PATCH and missing detail after DELETE", async () => {
    const api = fixture().api.readonly;
    await expect(api.createInvoiceSeries({ number_prefix: "AB" })).rejects.toMatchObject({ status: 409 });
    const data = { number_prefix: "AB", number_start_value: 1, term_days: 14, is_active: true, is_default: true };
    const id = (await api.createInvoiceSeries(data)).created_object_id!;
    expect(await api.getInvoiceSeries()).toEqual([{ id, ...data }]);
    await api.updateInvoiceSeries(id, { term_days: 28 });
    expect(await api.getInvoiceSeriesOne(id)).toEqual({ ...data, id, term_days: 28 });
    await api.deleteInvoiceSeries(id);
    expect(await api.getInvoiceSeries()).toEqual([]);
    await expect(api.getInvoiceSeriesOne(id)).rejects.toMatchObject({ status: 409 });
  });

  it("BankAccounts example — assigned accounts_dimensions_id links the new bank to AccountsDimensions", async () => {
    const ledger = fixture();
    const api = ledger.api.readonly;
    await expect(api.createBankAccount({ account_no: "EE02" })).rejects.toMatchObject({ status: 409 });
    const id = (await api.createBankAccount({ account_no: "EE02", account_name_est: "New", accounts_dimensions_id: 5 })).created_object_id!;
    expect(await api.getBankAccounts()).toHaveLength(2);
    await api.updateBankAccount(id, { account_name_est: "Edited" });
    const bank = await api.getBankAccount(id);
    expect(bank).toMatchObject({ iban_code: "EE02", account_name_est: "Edited" });
    expect(bank.accounts_dimensions_id).not.toBe(5);
    expect(await api.getAccountDimensions()).toContainEqual(expect.objectContaining({
      accounts_id: 1020, id: bank.accounts_dimensions_id, title_est: "Edited",
    }));
    expect(await api.getAccount(1020)).toMatchObject({ balance_type: "D" });
    expect(await api.getAccount(5120)).toMatchObject({ allows_dimensions: true });
    await ledger.client.post("/transactions", {
      date: "2026-03-05", type: "C", amount: 10, cl_currencies_id: "EUR", accounts_dimensions_id: bank.accounts_dimensions_id!,
      clients_id: ledger.companyClientId,
    });
    await expect(api.deleteBankAccount(id)).rejects.toMatchObject({ status: 409 });
    await expect(ledger.api.clients.delete(ledger.companyClientId)).rejects.toMatchObject({ status: 409 });
    const fresh = new FakeRikLedger({ bankAccounts: [] }).api.readonly;
    const unused = (await fresh.createBankAccount({ account_no: "EE03", account_name_est: "Temp" })).created_object_id!;
    await fresh.deleteBankAccount(unused);
    await expect(fresh.getBankAccount(unused)).rejects.toMatchObject({ status: 409 });
    expect(await fresh.getBankAccounts()).toEqual([]);
    expect(await fresh.getAccountDimensions()).toEqual([]);
  });
});
