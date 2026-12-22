import { describe, expect, it, vi } from "vitest";
import { PurchaseInvoicesApi } from "../api/purchase-invoices.api.js";
import { HttpClient, isNotFoundHttpError } from "../http-client.js";
import type { ApiResponse, PaginatedResponse, Transaction } from "../types/api.js";
import type { Row } from "./fake-rik-common.js";
import { FakeRikLedger } from "./fake-rik-ledger.js";
import { fakeRikResponse } from "./fake-rik-transport.js";

function fixture(rejectSameAccount = false) {
  return new FakeRikLedger({
    bankAccounts: [7, 8].map(dimensionId => ({ dimensionId, accountsId: 1020, iban: "EE00" + dimensionId, name: "Bank" })),
    accounts: [{ id: 5120, name: "Expense", dimensions: [{ id: 9, title: "Office" }] }],
    clients: [{ id: 1, name: "Client" }], rejectSameAccount,
  });
}
const tx = { accounts_dimensions_id: 7, type: "D", amount: 20, clients_id: 1, cl_currencies_id: "EUR", date: "2026-03-05" };
const expense = { related_table: "accounts", related_id: 5120, related_sub_id: 9, amount: 20 };
const postings = [
  { accounts_id: 5120, accounts_dimensions_id: 9, type: "D", amount: 20 },
  { accounts_id: 1020, accounts_dimensions_id: 7, type: "C", amount: 20 },
];
const purchase = { clients_id: 1, client_name: "Client", number: "P-7", create_date: tx.date, journal_date: tx.date,
  term_days: 14, cl_currencies_id: "EUR", items: [{ custom_title: "Supplies", cl_purchase_articles_id: 1,
    purchase_accounts_id: 5120, purchase_accounts_dimensions_id: 9, total_net_price: 20, vat_rate_dropdown: "-" }] };
const file = { name: "scan.pdf", contents: "YWJj" };

describe("OpenAPI ListOfTransactions, TransactionsDistribution and Journals", () => {
  it("reference_rik_api_readback_quirks — phantom page on exact hundreds, reset on every empty page", async () => {
    const { client, api } = fixture();
    for (let i = 0; i < 200; i++) await client.post("/transactions", tx);
    for (const page of [1, 2]) {
      const result = await client.get<PaginatedResponse<Transaction>>("/transactions", { page });
      expect(result).toMatchObject({ current_page: page, total_pages: 3 });
      expect(result.items).toHaveLength(100);
      expect(result).not.toHaveProperty("total_items");
    }
    expect(await client.get("/transactions?page=3")).toEqual({ current_page: 3, total_pages: 1, items: [] });
    expect(await api.transactions.listAll()).toHaveLength(200);
    await client.post("/transactions", tx);
    expect(await client.get("/transactions", { page: 4 })).toEqual({ current_page: 4, total_pages: 1, items: [] });
    await expect(client.get("/transactions?page=0")).rejects.toMatchObject({ status: 409 });
  });

  it("reference_register_no_docnumber — ignores read-only bank refs on POST/PATCH, enforces 20, returns and filters by the stored type", async () => {
    const { client } = fixture();
    const ignored = { bank_ref_number: "bank", bank_account_no: "EE00", status: "CONFIRMED" };
    await expect(client.post("/transactions", { ...tx, ref_number: "x".repeat(21) })).rejects.toMatchObject({ status: 409 });
    const creation = await client.post<ApiResponse>("/transactions", { ...tx, ...ignored, ref_number: "x".repeat(20) });
    expect(creation).toEqual({ code: 0, messages: ["OK"], created_object_id: 1001 });
    const path = "/transactions/1001";
    const shape = { type: "D", bank_ref_number: null, bank_account_no: null, status: "PROJECT" };
    expect(await client.get(path)).toMatchObject(shape);
    await client.patch(path, { ...ignored, description: "New" });
    await expect(client.patch(path, { ref_number: "x".repeat(21) })).rejects.toMatchObject({ status: 409 });
    expect(await client.get(path)).toMatchObject({ ...shape, description: "New", ref_number: "x".repeat(20) });
    await client.post("/transactions", { ...tx, type: "C", date: "2026-03-06" });
    for (const [type, expected] of [["D", [shape]], ["C", [{ ...shape, type: "C" }]]] as const) {
      const list = await client.get<PaginatedResponse<Transaction>>("/transactions", { type });
      expect(list.items).toMatchObject(expected);
      expect(list.items[0]).not.toHaveProperty("stored_type");
    }
    expect(await client.get("/transactions", { clients_id: 1, start_date: tx.date, end_date: tx.date })).toMatchObject({ items: [{ id: 1001 }] });
    for (const params of [{ clients_id: 2 }, { status: "CONFIRMED" }, { modified_since: "2027-01-01T00:00:00" }]) {
      expect(await client.get("/transactions", params)).toMatchObject({ items: [] });
    }
    await expect(client.get("/transactions", { modified_since: "2026-03-01T00:00:00.000Z" })).rejects.toMatchObject({ status: 409 });
  });

  it("reference_register_no_docnumber + CLAUDE.md Transaction status — validates array, client and dimension before posting", async () => {
    const ledger = fixture();
    const { client } = ledger;
    await client.post("/transactions", { ...tx, clients_id: null, ref_number: "user-ref" });
    const path = "/transactions/1001";
    const register = path + "/register";
    await expect(client.patch(register, [expense])).rejects.toMatchObject({ status: 409,
      upstream_detail: "Incoming/outgoing payment cannot be confirmed, the buyer or supplier is missing." });
    await client.patch(path, { clients_id: 1 });
    for (const bad of [{ items: [expense] }, [], [{ ...expense, amount: 1 }], [{ ...expense, related_sub_id: 7 }],
      [{ ...expense, related_sub_id: undefined }], [{ ...expense, related_id: 1020, related_sub_id: 7 }]]) {
      await expect(client.patch(register, bad)).rejects.toMatchObject({ status: 409 });
    }
    expect(ledger.journals.size).toBe(0);
    expect(await client.patch(register, [expense])).toEqual({ code: 0, messages: ["OK"] });
    const read = await client.get<Transaction>(path);
    expect(read).toMatchObject({ status: "CONFIRMED", type: "D", items: [{ relation_table: "accounts", relation_id: 51209,
      accounts_id: 5120, accounts_dimensions_id: 9, journals_title: "Laekumine nr 1001, Client" }] });
    expect(read).not.toHaveProperty("journals_id");
    expect(read).not.toHaveProperty("journal_id");
    const list = await client.get<PaginatedResponse<Transaction>>("/transactions");
    expect(list.items[0]).not.toHaveProperty("items");
    expect(await client.get("/journals/50001")).toMatchObject({ registered: true, document_number: null, operations_id: 1001,
      operation_type: "TRANSACTION", postings: [{ type: "D" }, { type: "C" }] });
    expect(ledger.bookedCents(7)).toBe(2000);
    await expect(client.patch("/journals/50001", { title: "Edit" })).rejects.toMatchObject({
      status: 409, upstream_detail: "Cannot edit this type of journal entry." });
    await expect(client.delete(path)).rejects.toMatchObject({ status: 409 });
    await expect(client.patch(register, [expense])).rejects.toMatchObject({ status: 409 });
    await client.patch(path + "/invalidate", {});
    expect(ledger.bookedCents(7)).toBe(0);
    expect(await client.get(path)).toMatchObject({ status: "PROJECT", items: [] });
    await client.delete(path);
    expect(await client.get(path).catch(isNotFoundHttpError)).toBe(true);
  });

  it("reference_register_no_docnumber — optional same-account demo refusal, replay permits distinct dimensions", async () => {
    for (const strict of [true, false]) {
      const ledger = fixture(strict);
      await ledger.client.post("/transactions", { ...tx, type: "C" });
      const attempt = ledger.client.patch("/transactions/1001/register", [{ ...expense, related_id: 1020, related_sub_id: 8 }]);
      if (strict) await expect(attempt).rejects.toMatchObject({ status: 409 });
      else {
        await attempt;
        expect(ledger.bookedCents(7)).toBe(-2000);
        expect(ledger.bookedCents(8)).toBe(2000);
      }
    }
  });

  it("OpenAPI 22.06 INITIAL, ENTRY and registered journal PATCH limits, replay lists with postings", async () => {
    const ledger = fixture();
    const { client } = ledger;
    const initial = ledger.seedManualJournal({ date: "2026-01-01", postings: [] });
    ledger.journals.get(initial)!.operation_type = "INITIAL";
    const input = { effective_date: tx.date, operation_type: "INITIAL", postings };
    await expect(client.post("/journals", { ...input, postings: [{ ...postings[0], accounts_dimensions_id: null }] }))
      .rejects.toMatchObject({ status: 409, upstream_detail: "Entry must be made to account's dimension." });
    const id = (await client.post<ApiResponse>("/journals", input)).created_object_id!;
    const path = "/journals/" + id;
    expect(await client.get("/journals?operation_type=INITIAL")).toMatchObject({ items: [{ id: initial }] });
    expect(await client.get("/journals", { start_date: tx.date, end_date: tx.date })).toMatchObject({ items: [{ id, operation_type: "ENTRY", postings }] });
    await client.patch(path + "/register", {});
    await client.patch(path, { title: "Edit" });
    await expect(client.patch(path, { postings })).rejects.toMatchObject({ status: 409 });
    await client.patch(path + "/invalidate", {});
    await client.patch(path, { postings: [postings[0]] });
    await expect(client.patch(path + "/register", {})).rejects.toMatchObject({ status: 409 });
    await client.patch(`/journals/${initial}/invalidate`, {});
    // Keep soft-deleted journals visible in lists only (Journals.is_deleted).
    for (const [operation, journalId] of [["ENTRY", id], ["INITIAL", initial]] as const) {
      const journalPath = `/journals/${journalId}`;
      await client.delete(journalPath);
      expect(await client.get(`/journals?operation_type=${operation}`)).toMatchObject({
        items: [{ id: journalId, operation_type: operation, is_deleted: true }],
      });
      await expect(client.get(journalPath)).rejects.toMatchObject({ status: 409, upstream_not_found: true });
      await expect(client.patch(journalPath, {})).rejects.toMatchObject({ status: 409, upstream_not_found: true });
    }
  });
});

describe("OpenAPI TransactionsDistributions — invoice links", () => {
  it("CLAUDE.md Third-party payer — raw RIK books the payer, the API wrapper guards the mismatch", async () => {
    const ledger = fixture();
    const { api, client } = ledger;
    const invoice = await api.purchaseInvoices.createAndSetTotals(purchase, 0, 20, false);
    await api.purchaseInvoices.confirm(invoice.id!);
    const payment = await client.post<ApiResponse>("/transactions", { ...tx, type: "C", clients_id: ledger.companyClientId });
    const links = [{ related_table: "purchase_invoices", related_id: invoice.id, amount: 20 }];
    await expect(api.transactions.confirm(payment.created_object_id!, links)).rejects.toMatchObject({ category: "linked_invoice_client_mismatch" });
    await client.patch("/transactions/1001/register", links);
    expect(await client.get("/transactions/1001")).toMatchObject({ items: [{ clients_id: 1, relation_id: invoice.id }] });
    expect(await client.get("/journals/50002")).toMatchObject({ clients_id: ledger.companyClientId });
  });

  it("transactions.api.ts allocationFits — matching foreign units settle on the EUR base", async () => {
    const { client, api } = fixture();
    const usd = { cl_currencies_id: "USD", currency_rate: 1.2 };
    const invoice = await api.purchaseInvoices.createAndSetTotals({ ...purchase, ...usd,
      items: [{ ...purchase.items[0]!, total_net_price: 120 }] }, 0, 120, false);
    await api.purchaseInvoices.confirm(invoice.id!);
    await client.post("/transactions", { ...tx, type: "C", amount: 120, ...usd });
    await api.transactions.confirm(1001, [{ related_table: "purchase_invoices", related_id: invoice.id, amount: 120 }]);
    expect(await api.transactions.get(1001)).toMatchObject({ items: [{ amount: 120, base_amount: 100, cl_currencies_id: "USD" }] });
    expect(await api.purchaseInvoices.get(invoice.id!)).toMatchObject({ payment_status: "PAID", liability_accounts_id: 2310 });
    expect(await client.get("/journals/50002")).toMatchObject({ postings: [{ base_amount: 100 }, { base_amount: 100 }] });
  });
});

describe("OpenAPI ApiFile, ApiResponse and GEAR fetch", () => {
  it.each(["purchase_invoices", "sale_invoices", "transactions", "journals"])(
    "reference_attachment_file_id_per_upload and reference_rik_api_readback_quirks — %s PUT/GET/DELETE",
    async root => {
      const ledger = fixture();
      const { client } = ledger;
      if (root === "sale_invoices") ledger.invoices.sales.set(1, { id: 1, status: "PROJECT" });
      const id = root === "sale_invoices" ? 1 : (await client.post<ApiResponse>("/" + root,
        root === "transactions" ? tx : root === "journals" ? { effective_date: tx.date, postings } : purchase)).created_object_id!;
      const parent = "/" + root + "/" + id;
      const path = parent + "/document_user";
      const field = root === "transactions" ? "uploaded_files_id" : "base_document_files_id";
      const events: Row[] = [];
      const send = (method: string, body?: unknown) => fakeRikResponse(ledger, method, path, {}, body, e => events.push(e));
      const missing = await send("GET");
      expect(missing.status).toBe(409);
      expect(await missing.json()).toMatchObject({ messages: ["No file found."] });
      await expect(client.get(path)).rejects.toMatchObject({ status: 409, upstream_detail: "No file found." });
      expect(await client.get(path).catch(isNotFoundHttpError)).toBe(false);
      for (const [index, contents] of [file.contents, file.contents, "ZGVm"].entries()) {
        const response = await send("PUT", { ...file, contents });
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ code: 0, messages: ["OK"] });
        expect(await (await send("GET")).json()).toEqual({ ...file, contents });
        expect(await client.get(parent)).toMatchObject({ [field]: 90001 + index });
      }
      expect((await send("PUT", { name: "broken" })).status).toBe(409);
      expect(await client.get(parent)).toMatchObject({ [field]: 90003 });
      expect((await send("DELETE")).status).toBe(200);
      expect(await client.get(parent)).toMatchObject({ [field]: null });
      expect((await send("GET")).status).toBe(409);
      expect(events.every(e => e.kind === "backend_outcome")).toBe(true);
    });

  it("reference_rik_api — real PurchaseInvoicesApi and HttpClient use PUT and map missing records separately", async () => {
    const ledger = fixture();
    const events: Row[] = [];
    vi.stubGlobal("fetch", (url: string, init: RequestInit) =>
      fakeRikResponse(ledger, init.method!, new URL(url).pathname.slice(3), {},
        init.body ? JSON.parse(String(init.body)) : undefined, e => events.push(e)));
    try {
      const api = new PurchaseInvoicesApi(new HttpClient({ apiKeyId: "fake", apiPublicValue: "test",
        apiPassword: "synthetic", baseUrl: "https://fake.invalid/v1" }, "synthetic-wire"));
      const id = (await api.createAndSetTotals(purchase, 0, 20, false)).id!;
      await api.uploadDocument(id, file.name, file.contents);
      expect(await api.getDocument(id)).toEqual(file);
      expect(await api.get(id)).toMatchObject({ base_document_files_id: 90001 });
      expect(events).toContainEqual(expect.objectContaining({ method: "PUT", applied: true, status: 200 }));
      await api.delete(id);
      await expect(api.get(id)).rejects.toMatchObject({ status: 409, upstream_not_found: true });
      expect(ledger.userDocuments.size).toBe(0);
    } finally { vi.unstubAllGlobals(); }
  });

  it("OpenAPI paths — 78 operations return 200 or business 409, only unknown paths generate backend_unhandled", async () => {
    const ledger = fixture();
    const events: Row[] = [];
    const send = (verb: string, path: string) => fakeRikResponse(ledger, verb, path, {}, undefined, e => events.push(e));
    const routes: [string, string][] = [];
    for (const root of ["clients", "products", "journals", "transactions", "purchase_invoices", "sale_invoices", "bank_accounts", "invoice_series"]) {
      const id = "/" + root + "/999";
      routes.push(["GET POST", "/" + root], ["GET PATCH DELETE", id]);
      if (["clients", "products"].includes(root)) routes.push(["PATCH", id + "/deactivate"], ["PATCH", id + "/reactivate"]);
      else if (!["bank_accounts", "invoice_series"].includes(root)) {
        routes.push(["PATCH", id + "/register"], ["PATCH", id + "/invalidate"], ["GET PUT DELETE", id + "/document_user"]);
      }
    }
    for (const name of ["projects", "vat_info", "accounts", "account_dimensions", "currencies", "purchase_articles", "sale_articles", "templates"]) {
      routes.push(["GET", "/" + name]);
    }
    routes.push(["GET PATCH", "/invoice_info"], ["PATCH", "/sale_invoices/999/deliver"]);
    for (const action of ["delivery_options", "xml", "pdf_system"]) routes.push(["GET", "/sale_invoices/999/" + action]);
    for (const [methods, path] of routes) for (const verb of methods.split(" ")) {
      const answer = await send(verb, path);
      expect(answer.status, verb + " " + path).toBe(path.includes("/999") || verb === "POST" ? 409 : 200);
      if (answer.status === 409) expect(await answer.json()).toMatchObject({ code: expect.any(Number), messages: [expect.any(String)] });
    }
    expect(events).toHaveLength(78);
    const absent = await send("GET", "/purchase_invoices/999");
    expect(await absent.json()).toMatchObject({ messages: ["No such object."] });
    expect((await fakeRikResponse(undefined, "GET", "/transactions", {}, undefined, e => events.push(e))).status).toBe(401);
    expect((await send("POST", "/transactions/999/document_user")).status).toBe(405);
    expect((await send("GET", "/unknown")).status).toBe(404);
    expect(events.filter(e => e.kind === "backend_unhandled")).toMatchObject([{ path: "/unknown" }]);
  });

  it("GEAR timeout_after_commit — loses the response after one successful write, even with no method filter", async () => {
    const ledger = fixture();
    ledger.faults.push({ path: "/transactions", status: "timeout_after_commit" });
    const events: Row[] = [];
    const send = (method: string, body?: unknown) => fakeRikResponse(ledger, method, "/transactions", {}, body, e => events.push(e));
    expect((await send("GET")).status).toBe(200);
    await expect(send("POST", tx)).rejects.toMatchObject({ name: "AbortError" });
    expect(events).toMatchObject([{ applied: false }, { kind: "backend_outcome", status: "timeout", applied: true }]);
    expect(ledger.mutations).toMatchObject([{ method: "POST", path: "/transactions", created_id: 1001 }]);
    expect(await ledger.client.get("/transactions")).toMatchObject({ items: [{ id: 1001, status: "PROJECT" }] });
    expect((await send("POST", tx)).status).toBe(200);
  });

  it("GEAR timeout_after_commit — a rejected write still returns the business error", async () => {
    const ledger = fixture();
    ledger.faults.push({ method: "POST", status: "timeout_after_commit" });
    const events: Row[] = [];
    const response = await fakeRikResponse(ledger, "POST", "/transactions", {}, { ...tx, ref_number: "x".repeat(21) }, e => events.push(e));
    expect(response.status).toBe(409);
    expect(events).toMatchObject([{ status: 409, applied: false }]);
    expect(ledger.transactions.size).toBe(0);
  });

  it("reference_rik_401_storm + http-client Retry-After — matched faults expire without writing", async () => {
    const ledger = fixture();
    ledger.faults.push({ method: "POST", status: 429, retryAfter: 7, times: 2 },
      { path: "/transactions", status: 401 }, { method: "POST", status: "timeout" });
    const events: Row[] = [];
    const request = () => fakeRikResponse(ledger, "POST", "/transactions", {}, tx, e => events.push(e));
    expect((await ledger.client.get<Row>("/clients")).current_page).toBe(1);
    for (let i = 0; i < 2; i++) {
      const limited = await request();
      expect(limited.status).toBe(429);
      expect(limited.headers.get("Retry-After")).toBe("7");
    }
    expect((await request()).status).toBe(401);
    await expect(request()).rejects.toMatchObject({ name: "AbortError" });
    expect(ledger.writeCount()).toBe(0);
    expect((await request()).status).toBe(200);
    expect(ledger.transactions.size).toBe(1);
    expect(events.map(e => e.status)).toEqual([429, 429, 401, "timeout", 200]);
  });
});
