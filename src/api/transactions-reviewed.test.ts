import { beforeEach, expect, it, vi } from "vitest";
import { TransactionsApi, TransactionMaterialDriftError } from "./transactions.api.js";
import { cache } from "./base-resource.js";
import { snapshotBankTransaction, snapshotLinkedInvoice } from "../banking/transaction-material-snapshot.js";
import type { Transaction } from "../types/api.js";
import { HttpError } from "../http-client.js";

vi.mock("../logger.js", () => ({ log: vi.fn() }));
vi.mock("../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));
beforeEach(() => cache.invalidate());

function fixture() {
  let tx: Transaction = { id: 1, status: "PROJECT", type: "C", amount: 108, base_amount: 100,
    currency_rate: 1.08, cl_currencies_id: "USD", date: "2026-10-18", clients_id: 7,
    accounts_id: 1020, accounts_dimensions_id: 9, ref_number: "REF1" };
  let invoice: any = { id: 51, clients_id: 42, status: "CONFIRMED", gross_price: 100, cl_currencies_id: "EUR", payment_status: null, bank_ref_number: "REF1" };
  let invoiceReads = 0;
  const afterInvoiceRead = vi.fn();
  const afterClientWrite = vi.fn();
  const http: any = { cacheNamespace: "reviewed-test",
    get: vi.fn(async (path: string) => {
      if (path === "/transactions/1") return { ...tx };
      if (path === "/purchase_invoices/51") {
        afterInvoiceRead(++invoiceReads);
        return { ...invoice };
      }
      throw new Error("Unexpected offline read " + path);
    }),
    patch: vi.fn(async (path: string, body: any) => {
      if (path === "/transactions/1") { tx = { ...tx, clients_id: body.clients_id }; afterClientWrite(); }
      else expect(path).toBe("/transactions/1/register");
      return { code: 200 };
    }),
  };
  const options = { expectedTransaction: snapshotBankTransaction(tx),
    expectedLinkedInvoices: { "purchase_invoices:51": snapshotLinkedInvoice("purchase_invoices", invoice) },
    reassignClientToInvoice: true, approvedClientTransition: { from: 7, to: 42 } };
  const api = new TransactionsApi(http);
  const run = () => api.confirm(1, [{ related_table: "purchase_invoices", related_id: 51, amount: 100 }], options);
  return { api, http, options, run, afterInvoiceRead, afterClientWrite,
    changeTx: (patch: Partial<Transaction>) => { tx = { ...tx, ...patch }; },
    changeInvoice: (patch: any) => { invoice = { ...invoice, ...patch }; } };
}

it.each([true, "false", 1, null])("refuses registration after invoice deletion flag changes to %j", async is_deleted => {
  const f = fixture();
  f.afterClientWrite.mockImplementation(() => f.changeInvoice({ is_deleted }));
  await expect(f.run()).rejects.toMatchObject({
    category: "transaction_material_drift", register_attempted: false, mutation_occurred: true,
    client_update: { from: 7, to: 42, outcome: "updated" },
  });
  expect(f.http.patch.mock.calls.map(([path]: string[]) => path)).toEqual(["/transactions/1"]);
});

it("blocks a reviewed allocation over the full unpaid amount before a client change", async () => {
  const f = fixture();
  await expect(f.api.confirm(1, [{ related_table: "purchase_invoices", related_id: 51, amount: 100.01 }], f.options))
    .rejects.toMatchObject({ changed_fields: ["open_balance_unproven"] });
  expect(f.http.patch).not.toHaveBeenCalled();
});

it.each(["payer", "invoice", "readback"] as const)("rechecks the ordinary linked confirm after awaiting %s", async scenario => {
  const f = fixture();
  f.changeTx({ clients_id: scenario === "payer" ? 42 : null });
  if (scenario === "payer") f.afterInvoiceRead.mockImplementation(() => f.changeTx({ clients_id: 93 }));
  if (scenario === "invoice") f.afterClientWrite.mockImplementation(() => f.changeInvoice({ clients_id: 93 }));
  if (scenario === "readback") f.afterClientWrite.mockImplementation(() => f.http.get.mockRejectedValueOnce(new Error("lost")));
  await expect(f.api.confirm(1, [{ related_table: "purchase_invoices", related_id: 51, amount: 100 }]))
    .rejects.toMatchObject({ category: "transaction_material_drift", register_attempted: false,
      mutation_occurred: scenario !== "payer" });
  expect(f.http.patch.mock.calls.map(([path]: string[]) => path)).toEqual(scenario === "payer" ? [] : ["/transactions/1"]);
});

it.each(["conflict", "timeout"] as const)("keeps the successful client write and actual register attempt after %s", async scenario => {
  const f = fixture();
  f.afterClientWrite.mockImplementation(() => f.http.patch.mockImplementationOnce(() => {
    if (scenario === "conflict") f.changeTx({ status: "CONFIRMED" });
    throw new HttpError("failed", scenario === "conflict" ? 409 : "network", "PATCH", "/transactions/1/register");
  }));
  await expect(f.run()).rejects.toMatchObject({
    register_attempted: true, mutation_occurred: true, client_update: { from: 7, to: 42, outcome: "updated" },
    rollback: scenario === "conflict" ? "skipped" : "not_attempted",
    observed_status: scenario === "conflict" ? "CONFIRMED" : "PROJECT",
  });
  expect(f.http.patch).toHaveBeenCalledTimes(2);
});

it("refuses a stable but incorrect invoice ID before writing a client", async () => {
  const f = fixture();
  f.changeInvoice({ id: 52 });
  f.changeTx({ clients_id: null });
  await expect(f.api.confirm(1, [{ related_table: "purchase_invoices", related_id: 51, amount: 100 }]))
    .rejects.toMatchObject({ category: "transaction_material_drift", invoice_key: "purchase_invoices:51" });
  expect(f.http.patch).not.toHaveBeenCalled();
});

it("reports an explicit client replacement when register times out", async () => {
  const f = fixture();
  f.changeTx({ clients_id: 42 });
  f.http.patch.mockRejectedValueOnce(new HttpError("timeout", "network", "PATCH", "/transactions/1/register"));
  await expect(f.api.confirm(1, [{ related_table: "purchase_invoices", related_id: 51, amount: 100 }], {
    clientWriteBaseline: f.options.expectedTransaction, expectedClientsId: 42,
  })).rejects.toMatchObject({ registration: "unknown", mutation_occurred: true, client_update: { from: 7, to: 42 } });
});

it("reviewed confirm preserves nominal/base FX and the exact approved reassignment", async () => {
  const f = fixture();
  await f.run();
  expect(f.http.patch.mock.calls.map((call: any[]) => call[0])).toEqual(["/transactions/1", "/transactions/1/register"]);
  expect(f.http.patch.mock.calls[0][1]).toEqual({ clients_id: 42 });
});

it.each([{ clients_id: 99 }, { bank_ref_number: "OTHER" }, { gross_price: 999 }, { notes: "Ostukorvi/tellimuse nr: 261018825247" }])("refuses awaited invoice material drift before any write: %j", patch => {
  const f = fixture();
  f.afterInvoiceRead.mockImplementation(() => f.changeInvoice(patch));
  return expect(f.run()).rejects.toMatchObject({ category: "transaction_material_drift", invoice_key: "purchase_invoices:51",
    mutation_occurred: false, register_attempted: false }).then(() => expect(f.http.patch).not.toHaveBeenCalled());
});

it("retains actual own client update when material drifts on readback", async () => {
  const f = fixture();
  f.afterClientWrite.mockImplementation(() => f.changeTx({ ref_number: "CORRECTED" }));
  await expect(f.run()).rejects.toMatchObject({ category: "transaction_material_drift", mutation_occurred: true,
    mutation_may_have_occurred: true, register_attempted: false, automatic_retry_forbidden: true,
    known_objects: [{ entity_type: "transaction", entity_id: 1, outcome: "updated" }],
    client_update: { from: 7, to: 42, outcome: "updated" } });
  expect(f.http.patch.mock.calls.map((call: any[]) => call[0])).toEqual(["/transactions/1"]);
});

// Sol review MINOR 2: the final invoice reread after the client update.
it("refuses registration when the invoice's order references change after the client update, reporting the update", async () => {
  const f = fixture();
  f.afterClientWrite.mockImplementation(() => f.changeInvoice({ notes: "Ostukorvi/tellimuse nr: 261018825247" }));
  await expect(f.run()).rejects.toMatchObject({ category: "transaction_material_drift", invoice_key: "purchase_invoices:51",
    mutation_occurred: true, register_attempted: false,
    known_objects: [{ entity_type: "transaction", entity_id: 1, outcome: "updated" }],
    client_update: { from: 7, to: 42, outcome: "updated" } });
  expect(f.http.patch.mock.calls.map((call: unknown[]) => call[0])).toEqual(["/transactions/1"]);
});

it("refuses registration when the invoice drifts on its second read without a client update", async () => {
  const f = fixture();
  f.changeTx({ clients_id: 42 });
  f.options.expectedTransaction = snapshotBankTransaction({ id: 1, status: "PROJECT", type: "C", amount: 108,
    base_amount: 100, currency_rate: 1.08, cl_currencies_id: "USD", date: "2026-10-18", clients_id: 42,
    accounts_id: 1020, accounts_dimensions_id: 9, ref_number: "REF1" });
  f.afterInvoiceRead.mockImplementation((read: number) => {
    if (read === 2) f.changeInvoice({ notes: "Ostukorvi/tellimuse nr: 261018825247" });
  });
  await expect(f.run()).rejects.toMatchObject({ category: "transaction_material_drift", invoice_key: "purchase_invoices:51",
    mutation_occurred: false, register_attempted: false });
  expect(f.afterInvoiceRead).toHaveBeenCalledTimes(2);
  expect(f.http.patch).not.toHaveBeenCalled();
});

it("constrains missing-client auto-fill to the reviewed target too", async () => {
  const f = fixture();
  f.changeTx({ clients_id: null });
  f.options.expectedTransaction = snapshotBankTransaction({ id: 1, status: "PROJECT", type: "C", amount: 108,
    base_amount: 100, currency_rate: 1.08, cl_currencies_id: "USD", date: "2026-10-18", clients_id: null,
    accounts_id: 1020, accounts_dimensions_id: 9, ref_number: "REF1" });
  await expect(f.run()).rejects.toBeInstanceOf(TransactionMaterialDriftError);
  expect(f.http.patch).not.toHaveBeenCalled();
});

it("refuses tx drift occurring while awaiting an unchanged linked invoice", async () => {
  const f = fixture();
  f.afterInvoiceRead.mockImplementation(() => f.changeTx({ date: "2026-10-19" }));
  await expect(f.run()).rejects.toMatchObject({ category: "transaction_material_drift", mutation_occurred: false });
  expect(f.http.patch).not.toHaveBeenCalled();
});

it("allows an exact null-to-reviewed-client fill then unchanged final confirmation",async()=>{
  const f=fixture();f.changeTx({clients_id:null});
  f.options.expectedTransaction={...f.options.expectedTransaction,clients_id:null};
  f.options.approvedClientTransition={from:null as any,to:42};
  await f.run();
  expect(f.http.patch.mock.calls.map((call:any[])=>call[0])).toEqual(["/transactions/1","/transactions/1/register"]);
  expect(f.http.patch.mock.calls[0]![1]).toEqual({clients_id:42});
});
it("does not treat completed client fill as exemption for later external reassignment",async()=>{
  const f=fixture();f.afterClientWrite.mockImplementation(()=>f.changeTx({clients_id:99}));
  await expect(f.run()).rejects.toMatchObject({category:"transaction_material_drift",mutation_occurred:true,register_attempted:false,client_update:{from:7,to:42,outcome:"updated"}});
  expect(f.http.patch.mock.calls.map((call:any[])=>call[0])).toEqual(["/transactions/1"]);
});

// Review MINOR: the reviewed path has no fresh `tx`; the refusal is built from the approved snapshot.
it("reviewed account confirm refused by the chart carries the journal recipe from the approved snapshot", async () => {
  const { HttpError } = await import("../http-client.js");
  const { wrapUntrustedOcr } = await import("../mcp-json.js");
  const row: Transaction = { id: 3, status: "PROJECT", type: "C", amount: 6.82, cl_currencies_id: "EUR", date: "2026-11-21",
    clients_id: 7, accounts_id: 1020, accounts_dimensions_id: 900001, bank_ref_number: "2026112100042", description: "Refund" };
  const patch = vi.fn(async (path: string) => {
    throw new HttpError("HTTP 409", 409, "PATCH", path, {
      upstream_detail: wrapUntrustedOcr("The account 5230 has not been allowed to be reconciled ([1010, 1020])!"),
    });
  });
  const http = { cacheNamespace: "reviewed-refusal",
    get: vi.fn(async (path: string) => {
      if (path === "/transactions/3") return { ...row };
      throw new Error("Unexpected offline read " + path);
    }),
    patch,
  } as unknown as ConstructorParameters<typeof TransactionsApi>[0];
  await expect(new TransactionsApi(http).confirm(3, [{ related_table: "accounts", related_id: 5230, amount: 6.82 }],
    { expectedTransaction: snapshotBankTransaction(row), expectedLinkedInvoices: {} })).rejects.toMatchObject({
    name: "AccountNotBankBindableError",
    journal_recipe: { transaction_id: 3, date: "2026-11-21", amount_eur: 6.82, bank_accounts_dimensions_id: 900001,
      document_number: "BANK:2026112100042", account_number: "5230" },
  });
  expect(patch.mock.calls.map((call) => call[0])).toEqual(["/transactions/3/register"]);
});
