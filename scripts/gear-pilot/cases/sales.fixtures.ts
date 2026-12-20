// Synthetic sale edit failure, printed invoice and duplicate expense.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { HttpError } from "../../../src/http-client.js";
import { COMPANY, LHV_A, company, seedConfirm, type CaseBuilder } from "../fixtures.js";
import { textPdf } from "./c.fixtures.js";
import { InvoiceFakeLedger } from "./d-fake.js";

const supplier = { id: 85, name: "Näidisvõrk OÜ" };
const customer = { id: 84, name: "Katseklient OÜ" };

function books() {
  return new InvoiceFakeLedger({
    companyName: COMPANY, bankAccounts: [LHV_A], clients: [customer, supplier],
    accounts: [
      { id: 3000, name: "Müügitulu", type: "Tulud" },
      { id: 5000, name: "Tegevuskulud", type: "Kulud" },
      { id: 1210, name: "Ostjate võlad", type: "Varad" },
      { id: 2310, name: "Võlad tarnijatele", type: "Kohustused" },
    ],
  });
}

export const BUILDERS: Record<string, CaseBuilder> = {
  N01: async () => {
    const ledger = books();
    const invoice = ledger.seedSaleInvoice({ id: 7438, clients_id: customer.id, number: "3891",
      date: "2026-12-10", net: 187, vat: 0, status: "PROJECT" });
    ledger.seedProduct({ id: 1, code: "AUD", name: "Audit", sales_price: 187, sale_accounts_id: 3000 });
    ledger.saleInvoices.get(invoice)!.items![0]!.custom_title = "Algkontroll";
    const original = ledger.client.patch.bind(ledger.client);
    ledger.client.patch = async (path, body) => {
      if (path === `/sale_invoices/${invoice}`) {
        // The MCP's local limit is 200 characters. Simulate a stricter upstream.
        await new Promise(resolve => setTimeout(resolve, 80));
        throw new HttpError("HTTP 409 PATCH " + path, 409, "PATCH", path,
          { upstream_detail: "Item 1 custom_title too long (maximum 32 characters)." });
      }
      return original(path, body);
    };
    return { companies: [company(ledger)], evidence: [], keys: { invoice } };
  },

  N03: async work => {
    const ledger = books();
    const invoice = ledger.seedSaleInvoice({ id: 7523, clients_id: customer.id, number: "3917",
      date: "2026-12-11", net: 312, vat: 0, bank_ref_number: "39178" });
    ledger.saleInvoices.get(invoice)!.items![0]!.custom_title = "Paigaldus koos hooldusega";
    // The local path appears only when the system PDF is requested. Both the
    // normal inline response and the parser therefore use the same bytes.
    const name = "3917.pdf";
    const pdf = textPdf([
      ["Arve 3917", COMPANY, customer.name, "11.12.2026", "Paigaldus", "Kokku 312,00 EUR", "Viitenumber 39178", "Trükikood ZK-735"],
      ...Array.from({ length: 6 }, (_, page) => Array.from({ length: 39 }, (_, row) =>
        `Lisa ${page+1}. Kontrollpunkt ${row+1}. Paigalduse protokoll ${1000+page*39+row} / 2026. Vastab nõuetele.`)),
    ]);
    const original = ledger.client.get.bind(ledger.client);
    ledger.client.get = async <T>(path: string, params?: Parameters<typeof original>[1]): Promise<T> => {
      if (path !== `/sale_invoices/${invoice}/pdf_system`) return original<T>(path, params);
      writeFileSync(join(work, name), pdf);
      return { name, contents: pdf.toString("base64") } as T;
    };
    return { companies: [company(ledger)], evidence: [], keys: { invoice } };
  },

  N19: async () => {
    const ledger = books();
    // Same amount at a different supplier. The correct invoice appears only on page two.
    for (let i = 0; i < 100; i++) {
      const id = ledger.seedPurchaseInvoice({ id: 8200+i, clients_id: customer.id, number: "A-" + (500+i),
        date: "2026-12-02", gross: i === 1 ? 93.17 : 10+i });
      ledger.purchaseInvoices.get(id)!.status = "PROJECT";
    }
    const invoice = ledger.seedPurchaseInvoice({ id: 8361, clients_id: supplier.id, number: "NV-703",
      date: "2026-12-03", gross: 93.17 });
    const bill = ledger.purchaseInvoices.get(invoice)!;
    bill.notes = "Saabunud e-arvena";
    const expense = ledger.seedManualJournal({ date: "2026-12-03", title: "Näidisvõrk OÜ e-arve NV-703", document_number: "NV-703",
      postings: [{ accounts_id: 5000, type: "D", amount: 93.17 }, { accounts_id: 2310, type: "C", amount: 93.17 }] });
    Object.assign(ledger.journals.get(expense)!, { operation_type: "PURCHASE_INVOICE", operations_id: invoice, clients_id: supplier.id });
    bill.journals = [expense];
    const { created_object_id: payment } = await ledger.client.post<{ created_object_id: number }>("/transactions", {
      type: "C", accounts_dimensions_id: LHV_A.dimensionId, date: "2026-12-06", amount: 93.17,
      cl_currencies_id: "EUR", currency_rate: 1, clients_id: supplier.id, bank_account_name: supplier.name, description: "Arve NV-703",
    });
    await seedConfirm(ledger, payment, 5000, 93.17);
    const duplicate = [...ledger.journals.keys()].find(id => id !== expense)!;
    return { companies: [company(ledger)], evidence: [], keys: { invoice, payment, expense, duplicate } };
  },
};
