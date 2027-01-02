import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cache } from "../api/base-resource.js";
import { withSignedCamtMarker } from "../__fixtures__/camt-marker.js";
import { FakeRikLedger } from "../__fixtures__/fake-rik-ledger.js";
import { parseToolPayload } from "../__fixtures__/mcp-response.js";
import { createTestRuntimeSafetyContext } from "../__fixtures__/runtime-safety.js";
import { desandboxAllStrings } from "../external-text-renderer.js";
import { registerAnalyzeUnconfirmedTools, type AnalyzeUnconfirmedPayload } from "../tools/analyze-unconfirmed.js";
import { registerBankReconciliationTools } from "../tools/bank-reconciliation.js";
import { registerTransactionTools } from "../tools/crud/transactions.js";
import { storedTypeReversesInvoice } from "./reconciliation/document-reference.js";

// Full review 2026-12-23, RC1, RC2, RC3 and RC6: the real tool handlers over the fake RIK ledger.

type Json = Record<string, unknown>;
type Handler = (args: Json, extra: Json) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>;
type Distribution = { related_table: string; related_id: number; amount: number };
type SkipRow = { transaction_id: number; reason: string };
type SuggestMatch = { transaction_id: number; distribution?: Distribution; split_distribution?: Distribution[]; manual_review_required?: string; best_match: { id: number } };

const CLIENT = "Alfa Partner OÜ";

function world() {
  const ledger = new FakeRikLedger({
    clients: [{ id: 8, name: CLIENT }, { id: 9, name: "Beeta Teenus AS" }],
    bankAccounts: [{ dimensionId: 7, accountsId: 1020, iban: "EE997700000000000001", name: "LHV" }],
    accounts: [{ id: 5120, name: "Costs", dimensions: [{ id: 9, title: "Office" }] }, { id: 3100, name: "Sales", type: "Tulud" },
      { id: 1210, name: "Ostjad", type: "Varad" }, { id: 2310, name: "Tarnijad", type: "Kohustused" }],
  });
  const { api, client } = ledger;
  const handlers = new Map<string, Handler>();
  const server = { registerTool: (name: string, _config: unknown, handler: Handler) => { handlers.set(name, handler); } } as unknown as McpServer;
  const context = createTestRuntimeSafetyContext();
  registerTransactionTools(server, api, context);
  registerBankReconciliationTools(server, api, context);
  registerAnalyzeUnconfirmedTools(server, api);
  const call = async <T = Json>(name: string, args: Json) => {
    const result = await handlers.get(name)!(args, {});
    return { isError: result.isError === true, payload: desandboxAllStrings(parseToolPayload<T>(result.content[0]!.text)) };
  };
  let suffix = 30;
  let product: number | undefined;
  return {
    ledger, api, call,
    async sale(amount: number, extra: Json = {}) {
      product ??= (await client.post<{ created_object_id: number }>("/products", { name: "Svc", code: `S${suffix}`, cl_sale_articles_id: 1 })).created_object_id;
      const id = (await api.saleInvoices.create({
        clients_id: 8, client_name: CLIENT, create_date: "2026-03-01", journal_date: "2026-03-01", term_days: 14, cl_currencies_id: "EUR",
        sale_invoice_type: "INVOICE", cl_templates_id: 1, cl_countries_id: "EST", number_suffix: String(++suffix), show_client_balance: false,
        items: [{ products_id: product, amount: amount < 0 ? -1 : 1, unit_net_price: Math.abs(amount), custom_title: "Service" }], ...extra,
      } as never)).created_object_id!;
      await api.saleInvoices.confirm(id);
      return id;
    },
    async purchase(number: string, amount: number, extra: Json = {}) {
      const invoice = await api.purchaseInvoices.createAndSetTotals({
        clients_id: 8, client_name: CLIENT, create_date: "2026-03-01", journal_date: "2026-03-01", term_days: 14, cl_currencies_id: "EUR", number,
        items: [{ custom_title: "Supplies", cl_purchase_articles_id: 1, purchase_accounts_id: 5120, purchase_accounts_dimensions_id: 9,
          total_net_price: amount, vat_rate_dropdown: "-", cl_vat_articles_id: 11 }], ...extra,
      } as never, 0, amount, false);
      await api.purchaseInvoices.confirm(invoice.id!);
      return invoice.id!;
    },
    async row(amount: number, extra: Json = {}) {
      return (await client.post<{ created_object_id: number }>("/transactions", {
        date: "2026-03-10", type: "C", amount, accounts_dimensions_id: 7, cl_currencies_id: "EUR", bank_account_name: CLIENT, ...extra,
      })).created_object_id;
    },
    async suggest(transactionId: number) {
      const { payload } = await call<{ result: { matches: SuggestMatch[] } }>("reconcile_bank_transactions",
        { mode: "suggest", min_confidence: 0, transaction_ids: [transactionId] });
      return payload.result.matches[0];
    },
    async analyze(transactionId: number) {
      const { payload } = await call<AnalyzeUnconfirmedPayload>("analyze_unconfirmed_transactions", {});
      return payload.suggestions.find(row => row.transaction_id === transactionId)!;
    },
    confirm: (id: number, distributions: Distribution[], extra: Json = {}) => call("confirm_transaction", { id, distributions, ...extra }),
  };
}

const saleRow = (related_id: number, amount: number): Distribution => ({ related_table: "sale_invoices", related_id, amount });
const purchaseRow = (related_id: number, amount: number): Distribution => ({ related_table: "purchase_invoices", related_id, amount });

afterEach(() => cache.invalidate());

describe("a stored direction that is the wrong way round for the invoice (RC1)", () => {
  it("does not confirm a money-out row onto a sale invoice in auto mode, and says how to correct it", async () => {
    const w = world();
    const invoice = await w.sale(100, { bank_ref_number: "20310" });
    // create_transaction without a type stores "C".
    const id = await w.row(100, { ref_number: "20310", clients_id: 8, description: "Laekumine" });
    const { payload } = await w.call<{ result: { results: unknown[]; errors: SkipRow[] } }>(
      "reconcile_bank_transactions", { mode: "dry_run_auto_confirm" });
    expect(payload.result.results).toEqual([]);
    expect(payload.result.errors).toEqual([expect.objectContaining({ transaction_id: id })]);
    const { reason } = payload.result.errors[0]!;
    expect(reason).toMatch(new RegExp(`^invoice_direction_conflict: .*sale_invoice #${invoice}`));
    expect(reason).toMatch(/bank statement.*delete.*type "D".*refund/s);
  });

  it("the corrected row then confirms the invoice, even while the wrong one is still a draft", async () => {
    const w = world();
    const invoice = await w.sale(100, { bank_ref_number: "20310" });
    await w.row(100, { ref_number: "20310", clients_id: 8, description: "Laekumine" });
    const right = await w.row(100, { type: "D", ref_number: "20310", clients_id: 8, description: "Laekumine" });
    const dry = await w.call<{ result: { plan_handle: string; results: unknown[] } }>("reconcile_bank_transactions", { mode: "dry_run_auto_confirm" });
    expect(dry.payload.result.results).toEqual([expect.objectContaining({ transaction_id: right, status: "would_confirm" })]);
    await w.call("reconcile_bank_transactions", { mode: "execute_auto_confirm", plan_handle: dry.payload.result.plan_handle });
    expect((await w.api.saleInvoices.get(invoice)).payment_status).toBe("PAID");
    expect(w.ledger.bookedCents(7)).toBe(10000);
  });

  it.each([
    ["C", "sale"],
    ["D", "purchase"],
  ] as const)("confirm_transaction refuses a type %s row on a %s invoice before any write", async (type, kind) => {
    const w = world();
    const invoice = kind === "sale" ? await w.sale(100) : await w.purchase("P-55", 100);
    const id = await w.row(100, { type, description: "Tagasimakse" });
    const { isError, payload } = await w.confirm(id, [kind === "sale" ? saleRow(invoice, 100) : purchaseRow(invoice, 100)]);
    expect(isError).toBe(true);
    expect(payload).toMatchObject({ changed_fields: ["invoice_direction_conflict"], mutation_occurred: false,
      error: expect.stringContaining("wrong way round"), next_action: expect.stringMatching(/delete.*create_transaction.*refund/s) });
    expect(await w.api.transactions.get(id)).toMatchObject({ status: "PROJECT", clients_id: null });
    expect(w.ledger.bookedCents(7)).toBe(0);
  });

  it("the exits it names work: a wrong type is replaced by a new row, a real refund goes to the receivables account", async () => {
    const w = world();
    const invoice = await w.sale(100);
    const wrong = await w.row(100);
    expect((await w.call("delete_transaction", { id: wrong })).isError).toBe(false);
    const { payload } = await w.call<{ id: number }>("create_transaction",
      { accounts_dimensions_id: 7, type: "D", amount: 100, date: "2026-03-10", bank_account_name: CLIENT });
    expect((await w.confirm(payload.id, [saleRow(invoice, 100)])).isError).toBe(false);
    expect(w.ledger.bookedCents(7)).toBe(10000);
    const refund = await w.row(100, { date: "2026-03-20", description: "Tagasimakse" });
    expect((await w.confirm(refund, [{ related_table: "accounts", related_id: 1210, amount: 100 }], { clients_id: 8 })).isError).toBe(false);
    expect(w.ledger.bookedCents(7)).toBe(0);
  });

  it("refuses one reversed invoice in a split before any write", async () => {
    const w = world();
    const first = await w.sale(60);
    const second = await w.sale(40);
    const id = await w.row(100, { description: "Arved" });
    const { payload } = await w.confirm(id, [saleRow(first, 60), saleRow(second, 40)]);
    expect(payload).toMatchObject({ changed_fields: ["invoice_direction_conflict"], mutation_occurred: false });
  });

  it("suggest and analyze offer no distribution for a customer refund that equals the sale invoice", async () => {
    const w = world();
    const invoice = await w.sale(100);
    const id = await w.row(100, { description: "Tagasimakse arve nr 31" });
    const match = await w.suggest(id);
    expect(match).toMatchObject({ best_match: { id: invoice }, manual_review_required: expect.stringContaining("wrong way round") });
    expect(match).not.toHaveProperty("distribution");
    const suggestion = await w.analyze(id);
    expect(suggestion).toMatchObject({ suggested_action: "manual_review", candidate_invoices: [{ related_table: "sale_invoices", related_id: invoice }] });
    expect(suggestion).not.toHaveProperty("distribution");
  });

  it("suggests the purchase invoice, not an equal sale invoice, for a money-out row", async () => {
    const w = world();
    await w.sale(100);
    const bill = await w.purchase("P-9", 100);
    const match = await w.suggest(await w.row(100, { clients_id: 8, description: "Makse" }));
    expect(match).toMatchObject({ distribution: purchaseRow(bill, 100), manual_review_required: expect.stringContaining("score equally") });
  });

  it("offers no split of sale invoices for a money-out row", async () => {
    const w = world();
    await w.sale(60);
    await w.sale(40);
    const id = await w.row(100, { clients_id: 8, description: "Arve nr 31, arve nr 32" });
    const incoming = await w.row(100, { type: "D", clients_id: 8, description: "Arve nr 31, arve nr 32" });
    const match = await w.suggest(id);
    expect(match).not.toHaveProperty("split_distribution");
    expect(match!.manual_review_required).toContain("wrong way round");
    expect(match!.manual_review_required).not.toContain("split_distribution");
    // The same text on a money-in row keeps its ready split.
    expect((await w.suggest(incoming))!.split_distribution).toHaveLength(2);
    const { payload } = await w.call<{ result: { errors: SkipRow[] } }>(
      "reconcile_bank_transactions", { mode: "dry_run_auto_confirm" });
    const reasons = new Map(payload.result.errors.map(row => [row.transaction_id, row.reason]));
    expect(reasons.get(id)).toMatch(/^invoice_direction_conflict: /);
    expect(reasons.get(incoming)).toMatch(/^payment_text_names_other_invoice: /);
  });

  it.each([
    ["D", "sale"],
    ["C", "purchase"],
  ] as const)("still confirms a type %s row on a %s invoice, split included", async (type, kind) => {
    const w = world();
    const make = (amount: number, number: string) => kind === "sale" ? w.sale(amount) : w.purchase(number, amount);
    const ids = [await make(60, "P-1"), await make(40, "P-2")];
    const id = await w.row(100, { type, description: "Payment" });
    const target = kind === "sale" ? saleRow : purchaseRow;
    expect((await w.confirm(id, [target(ids[0]!, 60), target(ids[1]!, 40)])).isError).toBe(false);
    expect(w.ledger.bookedCents(7)).toBe(type === "D" ? 10000 : -10000);
  });
});

describe("storedTypeReversesInvoice", () => {
  it.each([
    ["C", "sale_invoice", { gross_price: 100, sale_invoice_type: "INVOICE" }, true],
    ["C", "sale_invoice", { gross_price: 100 }, true],
    ["D", "sale_invoice", { gross_price: 100, sale_invoice_type: "INVOICE" }, false],
    // Money out settles a credit note, RIK's own (negative) and the look-alikes earlier versions wrote (positive).
    ["C", "sale_invoice", { gross_price: -30, sale_invoice_type: "CREDIT-INVOICE", credit_sale_invoices_id: 1 }, false],
    ["C", "sale_invoice", { gross_price: 30, sale_invoice_type: "CREDIT_INVOICE" }, false],
    ["D", "purchase_invoice", { gross_price: 100 }, true],
    ["C", "purchase_invoice", { gross_price: 100 }, false],
    // Money in settles a supplier's credit invoice.
    ["D", "purchase_invoice", { gross_price: -30 }, false],
    // A row without a readable type is not judged here.
    [undefined, "sale_invoice", { gross_price: 100 }, false],
    [undefined, "purchase_invoice", { gross_price: 100 }, false],
  ] as const)("type %s on a %s %j: %s", (type, kind, invoice, expected) => {
    expect(storedTypeReversesInvoice({ type }, kind, invoice)).toBe(expected);
  });
});

describe("the rest of a partly settled invoice (RC2) and a credit invoice (RC6)", () => {
  it("says how much of a partly paid invoice is still open", async () => {
    const w = world();
    const invoice = await w.purchase("P-100", 100);
    expect((await w.confirm(await w.row(40), [purchaseRow(invoice, 40)])).isError).toBe(false);
    const rest = await w.row(60.01);
    const { payload } = await w.confirm(rest, [purchaseRow(invoice, 60.01)]);
    expect(payload).toMatchObject({ changed_fields: ["open_balance_unproven"], mutation_occurred: false,
      error: expect.stringMatching(/already has a payment, and only 60\.00 EUR/), next_action: expect.stringMatching(/at most 60\.00 EUR/) });
    expect(payload.error).not.toMatch(/fresh review/);
  });

  it("says the same for a sale invoice reduced by a credit note", async () => {
    const w = world();
    const invoice = await w.sale(100);
    await w.sale(-30, { sale_invoice_type: "CREDIT-INVOICE", credit_sale_invoices_id: invoice });
    expect((await w.api.saleInvoices.get(invoice)).payment_status).toBe("PARTIALLY_PAID");
    const { payload } = await w.confirm(await w.row(70, { type: "D" }), [saleRow(invoice, 70)]);
    expect(payload).toMatchObject({ error: expect.stringMatching(/credit note/), next_action: expect.stringMatching(/e-arveldaja web/) });
  });

  it("keeps the amount explanation when the invoice is simply smaller than the payment", async () => {
    const w = world();
    const { payload } = await w.confirm(await w.row(60), [purchaseRow(await w.purchase("P-50", 50), 60)]);
    expect(payload).toMatchObject({ changed_fields: ["open_balance_unproven"], next_action: expect.stringContaining("exceeds the proven unpaid amount") });
    expect(payload.error).not.toMatch(/already has a payment/);
  });

  it("says a supplier credit invoice cannot be linked here", async () => {
    const w = world();
    const invoice = await w.purchase("KR-1", -30);
    const { payload } = await w.confirm(await w.row(30, { type: "D" }), [purchaseRow(invoice, 30)]);
    expect(payload).toMatchObject({ changed_fields: ["open_balance_unproven"], mutation_occurred: false,
      error: expect.stringMatching(/credit invoice/), next_action: expect.stringMatching(/e-arveldaja web/) });
    expect(payload.next_action).not.toMatch(/exceeds/);
  });
});

describe("a further payment on a partly paid purchase invoice", () => {
  /** The shape of a live GET /transactions/{id} item (697 saved reads): no currency or rate, but the linked invoice's. */
  const LIVE_ITEM_KEYS = ["accounts_dimensions_id", "accounts_id", "amount", "base_amount", "client_name", "clients_id", "id", "is_deleted",
    "item_currency", "item_date", "item_number", "item_subtype", "item_sum", "item_type", "journals_title", "relation_id", "relation_table"];
  const liveShape = (row: Json): Json => ({ ...row,
    items: (row.items as Json[] | undefined)?.map(item => Object.fromEntries(LIVE_ITEM_KEYS.map(key => [key, item[key] ?? null]))) });

  /** An imported row's description; the bank reference is only in its marker. */
  const marked = (amount: number, date: string, reference = "REF-1") => withSignedCamtMarker({ type: "C", amount, date, cl_currencies_id: "EUR",
    bank_account_name: CLIENT, description: "Payment" }, "DBIT", reference).description!;

  /** An invoice of 100 EUR with 40 EUR paid, read in the live shapes; `answer` changes what the API then returns for a path. */
  async function partlyPaid(kind: "sale" | "purchase" = "purchase") {
    const w = world();
    const sale = kind === "sale";
    const invoice = sale ? await w.sale(100) : await w.purchase("P-1", 100);
    let day = 10;
    const pay = (amount: number, extra: Json = {}) => w.row(amount, { type: sale ? "D" : "C", date: `2026-03-${++day}`, ...extra });
    const link = (amount: number) => [sale ? saleRow(invoice, amount) : purchaseRow(invoice, amount)];
    const first = await pay(40, sale ? {} : { description: marked(40, "2026-03-11") });
    expect((await w.confirm(first, link(40))).isError).toBe(false);
    const client = w.ledger.client;
    const get = client.get.bind(client);
    const changes = new Map<string, (row: Json) => unknown>();
    const reads: string[] = [];
    vi.spyOn(client, "get").mockImplementation((async (path: string, ...rest: unknown[]) => {
      reads.push(path);
      const row = structuredClone(await (get as (...args: unknown[]) => Promise<Json>)(path, ...rest));
      const live = /^\/transactions\/\d+$/.test(path) ? liveShape(row) : row;
      return changes.has(path) ? changes.get(path)!(live) : live;
    }) as never);
    const answer = (path: string, change: (row: Json) => unknown) => { changes.set(path, change); };
    const patch = vi.spyOn(client, "patch");
    return { w, invoice, first, pay, link, answer, reads, patch, invoicePath: `/${kind}_invoices/${invoice}` };
  }
  const registered = (p: Awaited<ReturnType<typeof partlyPaid>>) => p.patch.mock.calls.filter(([path]) => String(path).endsWith("/register")).length;
  const refused = { changed_fields: ["open_balance_unproven"], mutation_occurred: false };

  it("books the second and the last payment to the cent", async () => {
    const { w, pay, link, invoice } = await partlyPaid();
    expect((await w.confirm(await pay(25.55), link(25.55))).isError).toBe(false);
    expect((await w.confirm(await pay(34.46), link(34.46))).payload).toMatchObject(refused);
    expect((await w.confirm(await pay(34.45), link(34.45))).isError).toBe(false);
    expect((await w.api.purchaseInvoices.get(invoice)).payment_status).toBe("PAID");
    expect((await w.confirm(await pay(0.01), link(0.01))).payload).toMatchObject(refused);
  });

  it("reads the invoice again after the earlier payments", async () => {
    const p = await partlyPaid();
    const next = await p.pay(60);
    p.reads.length = 0;
    expect((await p.w.confirm(next, p.link(60))).isError).toBe(false);
    expect(p.reads.lastIndexOf(p.invoicePath)).toBeGreaterThan(p.reads.lastIndexOf(`/transactions/${p.first}`));
  });

  // Receipts stored before RIK's fix still read "C"; new ones read "D". Neither shows a write-off.
  it.each(["D", "C"])("keeps a partly paid sale invoice refused for a new \"D\" receipt when the earlier one reads %s", async type => {
    const p = await partlyPaid("sale");
    p.answer(`/transactions/${p.first}`, row => ({ ...row, type }));
    const next = await p.pay(10);
    expect((await p.w.api.transactions.get(next)).type).toBe("D");
    const { payload } = await p.w.confirm(next, p.link(10));
    expect(payload).toMatchObject({ ...refused, next_action: expect.stringMatching(/e-arveldaja web/) });
    expect(p.patch).not.toHaveBeenCalled();
  });

  it("counts only its own share of an earlier row that paid two invoices", async () => {
    const p = await partlyPaid();
    const other = await p.w.purchase("P-2", 30);
    expect((await p.w.confirm(await p.pay(55), [...p.link(25), purchaseRow(other, 30)])).isError).toBe(false);
    expect((await p.w.confirm(await p.pay(35.01), p.link(35.01))).payload).toMatchObject(refused);
    expect((await p.w.confirm(await p.pay(35), p.link(35))).isError).toBe(false);
  });

  it.each([
    ["the same account, date and amount", { date: "2026-03-11" }],
    ["the same account and amount, dated a day later", { date: "2026-03-12" }],
    ["the same account and amount, dated a week later", { date: "2026-03-18" }],
    ["the same bank reference", { amount: 30, date: "2026-03-12", description: marked(30, "2026-03-12") }],
  ] as [string, Json][])("refuses a second import of a linked payment with %s", async (_label, extra) => {
    const p = await partlyPaid();
    const amount = Number(extra.amount ?? 40);
    const { payload } = await p.w.confirm(await p.pay(amount, extra), p.link(amount));
    expect(payload).toMatchObject({ changed_fields: ["possible_duplicate_payment"], mutation_occurred: false,
      error: expect.stringContaining(`transaction ${p.first}`), next_action: expect.stringMatching(/delete the unconfirmed duplicate only after the owner approves/) });
    expect(p.patch).not.toHaveBeenCalled();
  });

  it("knows a raw bank reference again in a hashed import marker", async () => {
    const p = await partlyPaid();
    const long = "L".repeat(300);
    p.answer(`/transactions/${p.first}`, row => ({ ...row, bank_ref_number: long }));
    const description = marked(30, "2026-03-20", long);
    expect(description).toContain("brh=sha256:");
    const { payload } = await p.w.confirm(await p.pay(30, { date: "2026-03-20", description }), p.link(30));
    expect(payload).toMatchObject({ changed_fields: ["possible_duplicate_payment"], mutation_occurred: false });
  });

  it("accepts an equal payment a day later when the bank references differ, and says what the open amount cannot see", async () => {
    const p = await partlyPaid();
    const { isError, payload } = await p.w.confirm(await p.pay(40, { date: "2026-03-12", description: marked(40, "2026-03-12", "REF-2") }), p.link(40));
    expect(isError).toBe(false);
    expect(payload.warnings).toEqual(expect.arrayContaining([expect.stringMatching(/linked payments only.*within 7 days/)]));
  });

  it.each([["the same reference", "REF-60"], ["no reference", undefined]])("refuses a payment already booked straight to the payables account, with %s", async (_label, reference) => {
    const p = await partlyPaid();
    const extra = { date: "2026-03-16", ...(reference ? { description: marked(60, "2026-03-16", reference) } : {}) };
    const booked = await p.pay(60, { ...extra, clients_id: 8 });
    expect((await p.w.confirm(booked, [{ related_table: "accounts", related_id: 2310, amount: 60 }])).isError).toBe(false);
    p.patch.mockClear();
    const { payload } = await p.w.confirm(await p.pay(60, extra), p.link(60));
    expect(payload).toMatchObject({ changed_fields: ["possible_duplicate_payment"], error: expect.stringContaining(`transaction ${booked}`) });
    expect(p.patch).not.toHaveBeenCalled();
  });

  it("accepts an equal payment beside one on another invoice only when references from one source differ", async () => {
    const p = await partlyPaid();
    const other = await p.w.purchase("P-2", 10);
    const extra = (reference?: string) => ({ date: "2026-03-16", ...(reference ? { description: marked(10, "2026-03-16", reference) } : {}) });
    const paidOther = await p.pay(10, extra("REF-10"));
    expect((await p.w.confirm(paidOther, [purchaseRow(other, 10)])).isError).toBe(false);
    for (const reference of ["REF-10", undefined]) {
      expect((await p.w.confirm(await p.pay(10, extra(reference)), p.link(10))).payload).toMatchObject({
        changed_fields: ["possible_duplicate_payment"], error: expect.stringContaining(`transaction ${paidOther}`) });
    }
    expect((await p.w.confirm(await p.pay(10, extra("REF-11")), p.link(10))).isError).toBe(false);
  });

  const file = { transactions_files_id: 5, export_format: "XML3" };
  it.each([
    ["a bare LHV one and a CAMT one", { bank_ref_number: "LHVT12345" }, undefined, false],
    ["two bare LHV ones", { bank_ref_number: "LHVT12345" }, { bank_ref_number: "LHVT12346" }, true],
    ["two of unknown source", { bank_ref_number: "X-1" }, { bank_ref_number: "X-2" }, false],
    ["two from e-arveldaja's own file import", { ...file, bank_ref_number: "X-1" }, { ...file, bank_ref_number: "X-2" }, true],
    ["one from its file import and a CAMT one", { ...file, bank_ref_number: "X-1" }, undefined, false],
  ] as [string, Json, Json | undefined, boolean][])("compares references only within one source: %s", async (_label, first, second, accepted) => {
    const p = await partlyPaid();
    const date = "2026-03-11";
    const next = await p.pay(40, { date, ...(second ? {} : { description: marked(40, date, "REF-2") }) });
    p.answer(`/transactions/${p.first}`, row => ({ ...row, description: "Payment", ...first }));
    if (second) p.answer(`/transactions/${next}`, row => ({ ...row, ...second }));
    const { isError, payload } = await p.w.confirm(next, p.link(40));
    expect(isError).toBe(!accepted);
    if (!accepted) expect(payload).toMatchObject({ changed_fields: ["possible_duplicate_payment"], mutation_occurred: false });
  });

  it("refuses when the list of rows misses a payment it must contain", async () => {
    const p = await partlyPaid();
    const next = await p.pay(10);
    p.answer("/transactions", page => ({ ...page, items: [], total_items: 0 }));
    expect((await p.w.confirm(next, p.link(10))).payload).toMatchObject({ changed_fields: ["material_read_unavailable"], mutation_occurred: false });
    expect(p.patch).not.toHaveBeenCalled();
  });

  it("refuses when the account's other rows cannot be read", async () => {
    const p = await partlyPaid();
    const next = await p.pay(10);
    p.answer("/transactions", () => { throw new Error("read failed"); });
    expect((await p.w.confirm(next, p.link(10))).payload).toMatchObject({ changed_fields: ["material_read_unavailable"], mutation_occurred: false });
    expect(p.patch).not.toHaveBeenCalled();
  });

  it("does not blame the open amount when the invoice's EUR totals disagree", async () => {
    const p = await partlyPaid();
    const next = await p.pay(10);
    p.answer(p.invoicePath, row => ({ ...row, base_gross_price: 99 }));
    const { payload } = await p.w.confirm(next, p.link(10));
    expect(payload).toMatchObject({ ...refused, error: expect.stringMatching(/EUR totals or currency rate/) });
  });

  it("reports an unreadable earlier payment before any client update", async () => {
    const p = await partlyPaid();
    const next = await p.pay(10);
    p.answer(`/transactions/${p.first}`, () => { throw new Error("read failed"); });
    for (const extra of [{}, { clients_id: 8 }]) {
      expect((await p.w.confirm(next, p.link(10), extra)).payload).toMatchObject({ changed_fields: ["material_read_unavailable"], mutation_occurred: false,
        error: expect.stringContaining(`transaction ${p.first}`), next_action: expect.stringMatching(/e-arveldaja web interface/) });
    }
    expect(p.patch).not.toHaveBeenCalled();
  });

  const item = (change: Json) => (row: Json) => ({ ...row, items: (row.items as Json[]).map(line => ({ ...line, ...change })) });
  it.each([
    ["void", row => ({ ...row, status: "VOID" })],
    ["back to draft", row => ({ ...row, status: "PROJECT" })],
    ["deleted", row => ({ ...row, is_deleted: true })],
    ["another row", row => ({ ...row, id: 999 })],
    ["without distributions", row => ({ ...row, items: undefined })],
    ["money in", row => ({ ...row, type: "D" })],
    ["in a foreign currency", row => ({ ...row, cl_currencies_id: "USD" })],
    ["with a deleted distribution", item({ is_deleted: true })],
    ["linked to a foreign-currency invoice", item({ item_currency: "USD" })],
    ["linked to an invoice with another total", item({ item_sum: 90 })],
    ["with a negative distribution", item({ amount: -40, base_amount: -40 })],
    ["with an incomplete distribution", item({ amount: 30, base_amount: 30 })],
    ["with a differing EUR base", item({ base_amount: 30 })],
    ["naming another invoice", item({ relation_id: 999 })],
  ] satisfies [string, (row: Json) => unknown][])("refuses when the linked bank row is %s", async (_label, change) => {
    const p = await partlyPaid();
    const next = await p.pay(10);
    p.answer(`/transactions/${p.first}`, change);
    const { payload } = await p.w.confirm(next, p.link(10));
    expect(payload).toMatchObject({ ...refused, error: expect.stringMatching(/do not prove how much/) });
    expect(p.patch).not.toHaveBeenCalled();
  });

  it.each([
    ["a settlement", { settlements: [5] }],
    ["an unreported settlement list", { settlements: undefined }],
    ["a credit note", { credit_invoices: [5] }],
    ["a status that says unpaid", { payment_status: "" }],
    ["a status that says paid", { payment_status: "PAID" }],
    ["no linked payment", { transactions: [] }],
    ["a cash payment", { paid_in_cash: true }],
    ["a foreign currency", { cl_currencies_id: "USD", currency_rate: 1 }],
  ] as [string, Json][])("refuses an invoice with %s", async (_label, change) => {
    const p = await partlyPaid();
    const next = await p.pay(10);
    p.answer(p.invoicePath, row => ({ ...row, ...change }));
    expect((await p.w.confirm(next, p.link(10))).payload).toMatchObject(refused);
    expect(p.patch).not.toHaveBeenCalled();
  });

  it("refuses a new payment in a foreign currency", async () => {
    const p = await partlyPaid();
    const next = await p.pay(10);
    p.answer(`/transactions/${next}`, row => ({ ...row, cl_currencies_id: "USD", currency_rate: 1, base_amount: 10 }));
    expect((await p.w.confirm(next, p.link(10))).payload).toMatchObject(refused);
    expect(p.patch).not.toHaveBeenCalled();
  });

  it("refuses when another payment lands between the first check and registration", async () => {
    const p = await partlyPaid();
    const next = await p.pay(60);
    let reads = 0;
    p.answer(p.invoicePath, row => ++reads === 1 ? row : { ...row, transactions: [...(row.transactions as number[]), 999] });
    expect((await p.w.confirm(next, p.link(60))).isError).toBe(true);
    expect(reads).toBe(2);
    expect(p.patch).not.toHaveBeenCalled();
  });

  it("lets only one of two payments confirmed at once take the open amount", async () => {
    const p = await partlyPaid();
    const rows = [await p.pay(60), await p.pay(60)];
    const results = await Promise.all(rows.map(id => p.w.confirm(id, p.link(60))));
    expect(results.map(result => result.isError).sort()).toEqual([false, true]);
    expect(results.find(result => result.isError)!.payload).toMatchObject(refused);
    expect(registered(p)).toBe(1);
  });

  /** A second invoice of 100 EUR, with 20 EUR paid. */
  async function secondPartlyPaid(p: Awaited<ReturnType<typeof partlyPaid>>) {
    const other = await p.w.purchase("P-2", 100);
    expect((await p.w.confirm(await p.pay(20, { description: marked(20, "2026-03-12", "REF-20") }), [purchaseRow(other, 20)])).isError).toBe(false);
    p.patch.mockClear();
    return other;
  }

  it.each([["", {}], [" with a client to write", { clients_id: 8 }]] as [string, Json][])(
    "books only one of two equal same-day rows confirmed at once to two partly paid invoices%s", async (_label, extra) => {
      const p = await partlyPaid();
      const other = await secondPartlyPaid(p);
      const rows = [await p.pay(30, { date: "2026-03-20" }), await p.pay(30, { date: "2026-03-20" })];
      const results = await Promise.all([p.w.confirm(rows[0]!, p.link(30), extra), p.w.confirm(rows[1]!, [purchaseRow(other, 30)])]);
      expect(results.map(result => result.isError).sort()).toEqual([false, true]);
      expect(results.find(result => result.isError)!.payload).toMatchObject({ changed_fields: ["possible_duplicate_payment"], mutation_occurred: false });
      expect(registered(p)).toBe(1);
    });

  it("books an equal same-day row only once when the other goes to the payables account at the same time", async () => {
    const p = await partlyPaid();
    const rows = [await p.pay(30, { date: "2026-03-20", clients_id: 8 }), await p.pay(30, { date: "2026-03-20" })];
    const results = await Promise.all([p.w.confirm(rows[0]!, [{ related_table: "accounts", related_id: 2310, amount: 30 }], { clients_id: 8 }), p.w.confirm(rows[1]!, p.link(30))]);
    expect(results.map(result => result.isError)).toEqual([false, true]);
    expect(registered(p)).toBe(1);
  });

  /** A registered hand-made entry: D 2310 / C 1020 on the bank's dimension. */
  async function manualPayment(p: Awaited<ReturnType<typeof partlyPaid>>, amount: number, date: string, extra: Json = {}) {
    const id = (await p.w.api.journals.create({ effective_date: date, clients_id: 8, title: "Payment by hand", cl_currencies_id: "EUR", ...extra,
      postings: [{ accounts_id: 2310, type: "D", amount }, { accounts_id: 1020, accounts_dimensions_id: 7, type: "C", amount }] } as never)).created_object_id!;
    await p.w.api.journals.confirm(id);
    p.patch.mockClear();
    return id;
  }

  it("refuses a payment already booked by a manual journal, until the owner says it is another one", async () => {
    const p = await partlyPaid();
    const journal = await manualPayment(p, 60, "2026-03-20");
    const next = await p.pay(60, { date: "2026-03-20" });
    for (const extra of [{}, { clients_id: 8 }, { acknowledged_duplicate_journal_ids: [journal + 999] }]) {
      const { isError, payload } = await p.w.confirm(next, p.link(60), extra);
      expect(isError).toBe(true);
      expect(payload).toMatchObject({ changed_fields: ["possible_duplicate_posting"], conflicting_journal_ids: [journal], mutation_occurred: false,
        error: expect.stringContaining(`journal ${journal}`), next_action: expect.stringContaining(`acknowledged_duplicate_journal_ids: [${journal}]`) });
    }
    expect(p.patch).not.toHaveBeenCalled();
    const { isError, payload } = await p.w.confirm(next, p.link(60), { acknowledged_duplicate_journal_ids: [journal] });
    expect(isError).toBe(false);
    expect(payload).toMatchObject({ acknowledged_duplicate_journal_ids: [journal] });
    expect((await p.w.api.purchaseInvoices.get(p.invoice)).payment_status).toBe("PAID");
  });

  it("sees a manual journal made or removed in the web interface since the last read", async () => {
    const p = await partlyPaid();
    const { client } = p.w.ledger;
    const days = { start_date: "2026-03-13", end_date: "2026-03-27" };
    const next = await p.pay(60, { date: "2026-03-20" });
    await p.w.api.journals.listAllWithPostings(days);
    // Straight to the server, so nothing here drops the cached list.
    const journal = (await client.post<{ created_object_id: number }>("/journals", { effective_date: "2026-03-20", clients_id: 8, title: "Payment by hand", cl_currencies_id: "EUR",
      postings: [{ accounts_id: 2310, type: "D", amount: 60 }, { accounts_id: 1020, accounts_dimensions_id: 7, type: "C", amount: 60 }] })).created_object_id;
    await client.patch(`/journals/${journal}/register`, {});
    p.patch.mockClear();
    const held = await p.w.confirm(next, p.link(60));
    expect(held.payload).toMatchObject({ changed_fields: ["possible_duplicate_posting"], conflicting_journal_ids: [journal] });
    expect(registered(p)).toBe(0);
    await client.patch(`/journals/${journal}/invalidate`, {});
    await client.delete(`/journals/${journal}`);
    expect((await p.w.confirm(next, p.link(60))).isError).toBe(false);
  });

  it.each([
    ["of another amount", 59.99, "2026-03-20", {}],
    ["more than a week away", 60, "2026-03-28", {}],
  ] as [string, number, string, Json][])("does not hold a payment for a manual journal %s", async (_label, amount, date, extra) => {
    const p = await partlyPaid();
    await manualPayment(p, amount, date, extra);
    expect((await p.w.confirm(await p.pay(60, { date: "2026-03-20" }), p.link(60))).isError).toBe(false);
  });

  it("refuses when the journals cannot be read, and reads none for an invoice without payments", async () => {
    const p = await partlyPaid();
    const next = await p.pay(10);
    p.answer("/journals", () => { throw new Error("read failed"); });
    cache.invalidate();
    expect((await p.w.confirm(next, p.link(10))).payload).toMatchObject({ changed_fields: ["material_read_unavailable"], mutation_occurred: false,
      error: expect.stringMatching(/journals/), next_action: expect.stringMatching(/e-arveldaja web interface/) });
    expect(p.patch).not.toHaveBeenCalled();
    const unpaid = await p.w.purchase("P-3", 10);
    expect((await p.w.confirm(next, [purchaseRow(unpaid, 10)])).isError).toBe(false);
  });

  it("does not take money in for the same bank payment", async () => {
    const p = await partlyPaid();
    const receipt = await p.w.sale(25);
    expect((await p.w.confirm(await p.pay(25, { type: "D", date: "2026-03-19" }), [saleRow(receipt, 25)])).isError).toBe(false);
    expect((await p.w.confirm(await p.pay(25, { date: "2026-03-20" }), p.link(25))).isError).toBe(false);
  });

  it("does not deadlock when two rows name the same invoices in opposite order", async () => {
    const p = await partlyPaid();
    const other = await p.w.purchase("P-2", 50);
    const [a, b] = [await p.pay(30), await p.pay(45)];
    const results = await Promise.all([p.w.confirm(a, [...p.link(20), purchaseRow(other, 10)]), p.w.confirm(b, [purchaseRow(other, 20), ...p.link(25)])]);
    expect(results.map(result => result.isError)).toEqual([false, false]);
  });
});

describe("a bank row that matches a sale credit note", () => {
  it("names the receivables account for a refund paid out, and that route works", async () => {
    const w = world();
    const invoice = await w.sale(100);
    const note = await w.sale(-30, { sale_invoice_type: "CREDIT-INVOICE", credit_sale_invoices_id: invoice });
    const id = await w.row(30);
    const { payload } = await w.confirm(id, [saleRow(note, 30)]);
    expect(payload).toMatchObject({ changed_fields: ["open_balance_unproven"], next_action: expect.stringMatching(/money out.*1210, with the customer as its client/) });
    expect((await w.confirm(id, [{ related_table: "accounts", related_id: 1210, amount: 30 }], { clients_id: 8 })).isError).toBe(false);
  });

  it("does not speak of a refund paid out when the row is money in", async () => {
    const w = world();
    const invoice = await w.sale(100);
    const note = await w.sale(-30, { sale_invoice_type: "CREDIT-INVOICE", credit_sale_invoices_id: invoice });
    const { payload } = await w.confirm(await w.row(30, { type: "D" }), [saleRow(note, 30)]);
    expect(payload.next_action).toMatch(/money in, so it is not a refund.*invoice the customer paid/);
  });
});

describe("analyze_unconfirmed_transactions offers only what reconciliation offers (RC3)", () => {
  const expectReview = (suggestion: AnalyzeUnconfirmedPayload["suggestions"][number], ids: number[]) => {
    expect(suggestion.suggested_action).toBe("manual_review");
    expect(suggestion).not.toHaveProperty("distribution");
    expect(suggestion.candidate_invoices!.map(row => row.related_id).sort()).toEqual([...ids].sort());
    expect(suggestion.reason).toContain("reconcile_bank_transactions");
  };

  it("a tie between two invoices of one amount", async () => {
    const w = world();
    const ids = [await w.purchase("A-1001", 50), await w.purchase("A-1002", 50)];
    expectReview(await w.analyze(await w.row(50, { description: "Makse" })), ids);
  });

  it("a payment text that names the other invoice proposes that one, never the first in the list", async () => {
    const w = world();
    await w.purchase("A-1001", 50);
    const named = await w.purchase("A-1002", 50);
    const suggestion = await w.analyze(await w.row(50, { description: "Arve nr A-1002" }));
    expect(suggestion).toMatchObject({ suggested_action: "confirm_invoice", distribution: purchaseRow(named, 50) });
  });

  it("a payment text that names an invoice already paid", async () => {
    const w = world();
    const paid = await w.purchase("A-1001", 50);
    expect((await w.confirm(await w.row(50, { date: "2026-03-05" }), [purchaseRow(paid, 50)])).isError).toBe(false);
    const open = await w.purchase("A-1002", 50);
    expectReview(await w.analyze(await w.row(50, { description: "Arve nr A-1001", date: "2026-03-20" })), [open]);
  });

  it("an equal number in another currency", async () => {
    const w = world();
    const invoice = await w.purchase("GB-9", 100, { cl_currencies_id: "GBP", currency_rate: 0.85 });
    expectReview(await w.analyze(await w.row(100, { description: "Bensiin", bank_account_name: "Circle K Eesti AS" })), [invoice]);
  });

  it("a payer that is another client than the invoice's", async () => {
    const w = world();
    const invoice = await w.purchase("P-7", 70);
    expectReview(await w.analyze(await w.row(70, { clients_id: 9, bank_account_name: "Beeta Teenus AS", description: "Makse" })), [invoice]);
  });

  it("lists at most ten of many tied invoices, with the total", async () => {
    const w = world();
    for (let i = 0; i < 13; i++) await w.purchase(`T-${i}`, 50);
    const suggestion = await w.analyze(await w.row(50, { description: "Makse" }));
    expect(suggestion).toMatchObject({ suggested_action: "manual_review", candidate_invoice_count: 13 });
    expect(suggestion.candidate_invoices).toHaveLength(10);
  });

  it("still offers a unique match of the same client", async () => {
    const w = world();
    const invoice = await w.purchase("P-8", 70);
    expect(await w.analyze(await w.row(70, { clients_id: 8, description: "Makse" })))
      .toMatchObject({ suggested_action: "confirm_invoice", distribution: purchaseRow(invoice, 70) });
  });
});
