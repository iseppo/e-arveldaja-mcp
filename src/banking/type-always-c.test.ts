import { afterEach, describe, expect, it, vi } from "vitest";
import { cache } from "../api/base-resource.js";
import { buildCamtDescriptionWithMetadata, buildCamtEntrySignatureForParsedEntry } from "../camt/duplicate-identity.js";
import { FakeRikLedger } from "../__fixtures__/fake-rik-ledger.js";
import type { SaleInvoice } from "../types/api.js";
import { computeExactMatchProjection } from "./reconciliation/duplicate-policy.js";

const entry = { bank_reference: "REF1", date: "2026-03-05", amount: 20, currency: "EUR", direction: "CRDT" as const, description: "Payment" };
const legacySignature = buildCamtEntrySignatureForParsedEntry(entry as never, "Payment", true);

/** The API read every row back as "C" until 2026-12-17, while it booked from the stored type. */
describe("if the API returned type C for every row again", () => {
  afterEach(() => { vi.restoreAllMocks(); cache.invalidate(); });

  it.each([
    ["CAMT", buildCamtDescriptionWithMetadata("Payment", entry)!],
    ["Wise", "WISE:T1 Client [source_direction=IN]"],
    ["legacy CAMT without dir=", `Payment\n[e-arveldaja-mcp:camt br=REF1 sig=${legacySignature}]`],
  ])("an incoming %s row is held and never registered", async (_label, description) => {
    const ledger = new FakeRikLedger({
      bankAccounts: [{ dimensionId: 7, accountsId: 1020, iban: "EE007", name: "Bank" }],
      accounts: [{ id: 5120, name: "Expense", dimensions: [{ id: 9, title: "Office" }] }],
      clients: [{ id: 1, name: "Client" }],
    });
    const { client, api } = ledger;
    const created = await client.post<{ created_object_id: number }>("/transactions", {
      accounts_dimensions_id: 7, type: "D", amount: 20, clients_id: 1, cl_currencies_id: "EUR", date: "2026-03-05", description,
    });
    const id = created.created_object_id;
    const get = client.get.bind(client);
    vi.spyOn(client, "get").mockImplementation(async (path, params) => {
      const result = await get(path, params) as { type?: string; items?: Array<{ type?: string }> };
      if (!path.startsWith("/transactions")) return result as never;
      return (Array.isArray(result.items) && !("amount" in result)
        ? { ...result, items: result.items.map(row => ({ ...row, type: "C" })) } : { ...result, type: "C" }) as never;
    });

    const [row] = await api.transactions.listAll();
    expect(row).toMatchObject({ id, type: "C", status: "PROJECT" });
    const invoice = { id: 501, number: "ARV-501", clients_id: 1, client_name: "Client", gross_price: 20, base_gross_price: 20,
      cl_currencies_id: "EUR", status: "CONFIRMED", payment_status: "", journal_date: "2026-03-05" } as SaleInvoice;
    // Not even a purchase invoice of the same client and amount may take the row.
    for (const [sales, purchases] of [[[invoice], []], [[], [invoice]]]) {
      const { confirms } = computeExactMatchProjection([row!], sales as never, purchases as never, 50);
      if (!description.includes("sig=") || description.includes("dir=")) expect(confirms).toEqual([]);
      for (const planned of confirms) {
        await expect(api.transactions.confirm(id, [{ related_table: planned.invoiceTable, related_id: 501, amount: 20 }], {
          expectedTransaction: planned.transactionMaterial, expectedLinkedInvoices: { [`${planned.invoiceTable}:501`]: planned.invoiceMaterial },
        })).rejects.toMatchObject({ category: "transaction_material_drift", changed_fields: ["invalid"], mutation_occurred: false });
      }
    }
    await expect(api.transactions.confirm(id, [{ related_table: "accounts", related_id: 5120, related_sub_id: 9, amount: 20 }]))
      .rejects.toMatchObject({ mutation_occurred: false });
    expect(await get(`/transactions/${id}`)).toMatchObject({ type: "D", status: "PROJECT" });
    expect(await api.journals.listAll()).toEqual([]);
  });
});
