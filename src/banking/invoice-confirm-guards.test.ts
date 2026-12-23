import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, describe, expect, it } from "vitest";
import { cache } from "../api/base-resource.js";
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
  it("says the invoice already has a payment and names the e-arveldaja route", async () => {
    const w = world();
    const invoice = await w.purchase("P-100", 100);
    expect((await w.confirm(await w.row(40), [purchaseRow(invoice, 40)])).isError).toBe(false);
    const rest = await w.row(60);
    const { payload } = await w.confirm(rest, [purchaseRow(invoice, 60)]);
    expect(payload).toMatchObject({ changed_fields: ["open_balance_unproven"], mutation_occurred: false,
      error: expect.stringMatching(/already has a payment/), next_action: expect.stringMatching(/e-arveldaja web/) });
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
