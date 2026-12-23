import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  LinkedInvoiceClientMismatchError,
  LinkedInvoiceClientsAmbiguousError,
  TransactionsApi,
} from "./transactions.api.js";
import { cache } from "./base-resource.js";
import type { HttpClient } from "../http-client.js";
import type { Account, Transaction } from "../types/api.js";
import { HttpError } from "../http-client.js";
import { MutationIndeterminateError } from "../mutation-outcome.js";
import { wrapUntrustedOcr } from "../mcp-json.js";
import { accountBindingRefusal } from "../banking/account-binding-refusal.js";
import { createAccountDistributionGuard, ProtectedEquityDistributionError } from "../equity-journal-policy.js";
import type { ApiContext } from "../tools/crud-tools.js";
import { snapshotBankTransaction, type BankTransactionMaterialSnapshot } from "../banking/transaction-material-snapshot.js";
import { createTestRuntimeSafetyContext } from "../__fixtures__/runtime-safety.js";
import { buildCamtDescriptionWithMetadata, buildCamtEntrySignatureForParsedEntry } from "../camt/duplicate-identity.js";

vi.mock("../logger.js", () => ({ log: vi.fn() }));
vi.mock("../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));

interface PatchCall {
  path: string;
  body: unknown;
}
const unpaid = { gross_price: 1488, cl_currencies_id: "EUR", status: "CONFIRMED", payment_status: "" };

function makeClient(options: {
  getById?: (path: string) => unknown;
  patchHandler?: (call: PatchCall) => unknown;
} = {}): { client: HttpClient; patchCalls: PatchCall[] } {
  const patchCalls: PatchCall[] = [];
  // Like the real backend, a successful clients_id PATCH is visible on the next
  // transaction GET (confirm() reads it back before registering).
  const writtenClients = new Map<string, number | null>();
  const client = {
    cacheNamespace: "test",
    get: vi.fn(async (path: string) => {
      const raw = options.getById?.(path);
      const value = path.startsWith("/transactions/") && raw && typeof raw === "object"
        ? { status: "PROJECT", cl_currencies_id: "EUR", amount: 1488, ...raw }
        : raw && typeof raw === "object" ? { ...unpaid, ...raw } : raw;
      return writtenClients.has(path) && value && typeof value === "object"
        ? { ...value, clients_id: writtenClients.get(path) }
        : value;
    }),
    post: vi.fn(),
    patch: vi.fn(async (path: string, body: unknown) => {
      patchCalls.push({ path, body });
      const result = options.patchHandler ? await options.patchHandler({ path, body }) : { code: 200, messages: [] };
      if (body && typeof body === "object" && "clients_id" in body) {
        writtenClients.set(path, (body as { clients_id: number | null }).clients_id);
      }
      return result;
    }),
    delete: vi.fn(),
  } as unknown as HttpClient;
  return { client, patchCalls };
}

describe("TransactionsApi.confirm", () => {
  beforeEach(() => cache.invalidate());

  const unsigned = { id: 1, amount: 25, clients_id: 7, description: "Payment\n[e-arveldaja-mcp:camt iban=EE123]" };
  it.each([
    ["overpayment", "NOT_PAID", 30, [80]],
    ["split overpayment", "", 30, [15, 15.01]],
    ["unknown status", "UNKNOWN", 100, [80]],
    ["no status", undefined, 100, [80]],
    ["no total", null, undefined, [80]],
  ] as const)("holds an invoice allocation with %s before client update", async (_case, payment_status, gross_price, amounts) => {
    const { client, patchCalls } = makeClient({ getById: path => path.startsWith("/transactions/")
      ? { id: 1, amount: 80, clients_id: null, cl_currencies_id: "EUR" }
      : { id: 8, clients_id: 7, gross_price, payment_status } });
    await expect(new TransactionsApi(client).confirm(1, amounts.map(amount => ({ related_table: "purchase_invoices", related_id: 8, amount }))))
      .rejects.toMatchObject({ category: "transaction_material_drift", changed_fields: ["open_balance_unproven"] });
    expect(patchCalls).toEqual([]);
  });
  it.each([
    ["USD", 100, true], ["USD", 100.01, false], ["EUR", 80, true], ["EUR", 80.01, false], ["GBP", 10, false],
  ] as const)("checks USD invoice distributions in %s for %s", async (currency, amount, allowed) => {
    const { client, patchCalls } = makeClient({ getById: path => path.startsWith("/transactions/")
      ? { id: 1, amount, clients_id: 7, cl_currencies_id: currency }
      : { id: 8, clients_id: 7, cl_currencies_id: "USD", currency_rate: 1.25, gross_price: 100, base_gross_price: 80, payment_status: null } });
    const call = new TransactionsApi(client).confirm(1, [{ related_table: "purchase_invoices", related_id: 8, amount }]);
    if (allowed) await call;
    else await expect(call).rejects.toMatchObject({ changed_fields: ["open_balance_unproven"] });
    expect(patchCalls).toHaveLength(allowed ? 1 : 0);
  });

  it.each([
    ["draft", {}, { status: "PROJECT" }],
    ["void", {}, { status: "VOID" }],
    ["unknown status", {}, { status: undefined }],
    ["cash", {}, { paid_in_cash: true }],
    ["unproven invoice rate", {}, { cl_currencies_id: "USD", gross_price: 100, base_gross_price: 80 }],
    ["wrong invoice base", {}, { cl_currencies_id: "USD", currency_rate: 2, gross_price: 10, base_gross_price: 100 }],
    ["missing currency", { cl_currencies_id: undefined }, {}],
    ["unverified invoice currency", {}, { cl_currencies_id: undefined, base_gross_price: 80 }],
    ["foreign nominal equal to EUR invoice", { cl_currencies_id: "GBP", currency_rate: 0.8, base_amount: 100 }, {}],
    ["inconsistent foreign bank base", { cl_currencies_id: "GBP", currency_rate: 0.8, base_amount: 80 }, {}],
    ["inconsistent euro bank base", { base_amount: 100 }, {}],
  ] as const)("holds %s before either client or registration write", async (_label, bank, invoice) => {
    const { client, patchCalls } = makeClient({ getById: path => path.startsWith("/transactions/")
      ? { id: 1, amount: 80, clients_id: null, ...bank }
      : { id: 8, clients_id: 7, gross_price: 80, payment_status: null, ...invoice } });
    await expect(new TransactionsApi(client).confirm(1, [{ related_table: "purchase_invoices", related_id: 8, amount: 80 }]))
      .rejects.toMatchObject({ category: "transaction_material_drift" });
    expect(patchCalls).toEqual([]);
  });

  it.each(["purchase_invoices", "sale_invoices"])("checks deletion before changing the client or registering %s", async table => {
    for (const is_deleted of [true, "false", 1, null]) {
      const { client, patchCalls } = makeClient({ getById: path => path.startsWith("/transactions/")
        ? { id: 1, amount: 80, clients_id: null }
        : { id: 8, clients_id: 7, gross_price: 80, status: "CONFIRMED", payment_status: "NOT_PAID", is_deleted } });
      await expect(new TransactionsApi(client).confirm(1, [{ related_table: table, related_id: 8, amount: 80 }]))
        .rejects.toMatchObject({ category: "transaction_material_drift", changed_fields: ["is_deleted"], register_attempted: false });
      expect(patchCalls).toEqual([]);
    }
  });

  it.each([["EUR", true], ["GBP", false]] as const)("checks the units of a GBP split across EUR and %s", async (second, accepted) => {
    const { client, patchCalls } = makeClient({ getById: path => path.startsWith("/transactions/")
      ? { id: 1, amount: 80, cl_currencies_id: "GBP", currency_rate: 0.8, base_amount: 100, clients_id: null }
      : { id: Number(path.split("/").pop()), clients_id: 7, gross_price: 50, cl_currencies_id: path.endsWith("/8") ? "EUR" : second } });
    const call = new TransactionsApi(client).confirm(1, [8, 9].map(related_id => ({ related_table: "purchase_invoices", related_id, amount: 50 })));
    if (accepted) await call;
    else await expect(call).rejects.toMatchObject({ category: "transaction_material_drift" });
    expect(patchCalls).toHaveLength(accepted ? 2 : 0);
  });

  it.each(["EUR", "GBP"])("caps a split across two unpaid invoices at the %s bank amount", async currency => {
    const { client, patchCalls } = makeClient({ getById: path => path.startsWith("/transactions/")
      ? { id: 1, amount: 80, cl_currencies_id: currency, clients_id: null }
      : { id: Number(path.split("/").pop()), clients_id: 7, gross_price: 50, cl_currencies_id: currency } });
    await expect(new TransactionsApi(client).confirm(1, [8, 9].map(related_id => ({ related_table: "purchase_invoices", related_id, amount: 50 }))))
      .rejects.toMatchObject({ category: "transaction_material_drift" });
    expect(patchCalls).toEqual([]);
  });

  // Exchange difference on a EUR payment of a 20 USD invoice booked at 18.52 EUR:
  // the invoice row is its base, the FX row the rest (negative = exchange gain).
  // A negative row is accepted only with the reconciliation executor's opt-in.
  const usdInvoice = { id: 8, clients_id: 7, cl_currencies_id: "USD", currency_rate: 1.0799, gross_price: 20, base_gross_price: 18.52, payment_status: null };
  const fxConfirm = (bank: Record<string, unknown>, invoice: Record<string, unknown>, rows: Array<{ related_table: string; related_id: number; amount: number }>, fxDifferenceAccountsId?: number) => {
    const { client, patchCalls } = makeClient({ getById: path => path.startsWith("/transactions/")
      ? { id: 1, clients_id: 7, cl_currencies_id: "EUR", ...bank }
      : { ...usdInvoice, id: Number(path.split("/").pop()), ...invoice } });
    return { call: new TransactionsApi(client).confirm(1, rows, fxDifferenceAccountsId === undefined ? undefined : { fxDifferenceAccountsId }), patchCalls };
  };
  const inv = (amount: number, related_id = 8, related_table = "purchase_invoices") => ({ related_table, related_id, amount });
  const fxRow = (amount: number, related_id = 8500) => ({ related_table: "accounts", related_id, amount });

  it.each([
    ["loss row (positive, no opt-in needed)", { amount: 18.64 }, {}, [inv(18.52), fxRow(0.12)], undefined, true],
    ["gain row with the executor opt-in", { amount: 18.40 }, {}, [inv(18.52), fxRow(-0.12)], 8500, true],
    ["gain row without the opt-in (confirm_transaction never sets it)", { amount: 18.40 }, {}, [inv(18.52), fxRow(-0.12)], undefined, false],
    ["gain row not adding up", { amount: 18.40 }, {}, [inv(18.52), fxRow(-0.10)], 8500, false],
    ["two credit rows", { amount: 18.40 }, {}, [inv(18.52), fxRow(-0.06), fxRow(-0.06)], 8500, false],
    ["gain row on a foreign bank row", { amount: 18.40, cl_currencies_id: "GBP" }, {}, [inv(18.52), fxRow(-0.12)], 8500, false],
    ["credit to a non-FX account", { amount: 18.40 }, {}, [inv(18.52), fxRow(-0.12, 4000)], 8500, false],
    ["credit above the FX limit", { amount: 17.50 }, {}, [inv(18.52), fxRow(-1.02)], 8500, false],
    // Above the EUR 1.00 floor the limit is 3 % of the base (Astra EV3 I4): USD 1,080 at 1.08 = EUR 1,000.00.
    ["gain row at 3 % of a EUR 1,000 base", { amount: 970 }, { gross_price: 1080, currency_rate: 1.08, base_gross_price: 1000 }, [inv(1000), fxRow(-30)], 8500, true],
    ["gain row a cent above 3 % of a EUR 1,000 base", { amount: 969.99 }, { gross_price: 1080, currency_rate: 1.08, base_gross_price: 1000 }, [inv(1000), fxRow(-30.01)], 8500, false],
    ["invoice row below the base (not full settlement)", { amount: 18.30 }, {}, [inv(18.40), fxRow(-0.10)], 8500, false],
    ["EUR invoice overpaid with a negative row", { amount: 100 }, { cl_currencies_id: "EUR", currency_rate: 1, gross_price: 130, base_gross_price: 130 }, [inv(130), fxRow(-30)], 8500, false],
    ["EUR invoice overpaid within the limit", { amount: 99.5 }, { cl_currencies_id: "EUR", currency_rate: 1, gross_price: 100, base_gross_price: 100 }, [inv(100), fxRow(-0.5)], 8500, false],
    ["negative row on a sale invoice", { amount: 18.40 }, {}, [inv(18.52, 8, "sale_invoices"), fxRow(-0.12)], 8500, false],
    ["negative row with two invoices", { amount: 36.92 }, {}, [inv(18.52), inv(18.52, 9), fxRow(-0.12)], 8500, false],
  ] as const)("checks an FX %s", async (_label, bank, invoice, rows, optIn, allowed) => {
    const { call, patchCalls } = fxConfirm(bank, invoice, [...rows], optIn);
    if (allowed) await call;
    else await expect(call).rejects.toMatchObject({ category: "transaction_material_drift" });
    expect(patchCalls).toHaveLength(allowed ? 1 : 0);
  });

  it("names the exchange-difference settlement when a manual confirm carries a negative row", async () => {
    const { call, patchCalls } = fxConfirm({ amount: 18.40 }, {}, [inv(18.52), fxRow(-0.12)]);
    await expect(call).rejects.toMatchObject({
      category: "transaction_material_drift",
      changed_fields: ["negative_distribution_row"],
      next_action: expect.stringMatching(/only for the reviewed exchange-difference settlement.*reconcile_bank_transactions, mode dry_run_auto_confirm.*foreign_amount_exact/s),
    });
    expect(patchCalls).toEqual([]);
    // With the reconciliation opt-in, a misfit is still the generic open-balance refusal.
    const optIn = fxConfirm({ amount: 18.40 }, {}, [inv(18.52), fxRow(-0.10)], 8500);
    await expect(optIn.call).rejects.toMatchObject({ changed_fields: ["open_balance_unproven"] });
  });

  it("refuses a negative invoice row even when the rows add up", async () => {
    const { call, patchCalls } = fxConfirm({ amount: 18.40 }, {}, [fxRow(18.52), inv(-0.12)], 8500);
    await expect(call).rejects.toMatchObject({ category: "transaction_material_drift" });
    expect(patchCalls).toEqual([]);
  });

  it("accepts a verified six-decimal Wise settlement rate for an EUR allocation", async () => {
    const { client, patchCalls } = makeClient({ getById: path => path.startsWith("/transactions/")
      ? { id: 1, amount: 90000, clients_id: 7 }
      : { id: 8, clients_id: 7, cl_currencies_id: "USD", gross_price: 100000, base_gross_price: 90000, currency_rate: 1.111111 } });
    await new TransactionsApi(client).confirm(1, [{ related_table: "purchase_invoices", related_id: 8, amount: 90000 }]);
    expect(patchCalls.map(p => p.path)).toEqual(["/transactions/1/register"]);
  });

  it.each(["PARTIALLY_PAID", "PAID"])("blocks invoice %s when there is no proven open balance", async payment_status => {
    const { client, patchCalls } = makeClient({ getById: path => path.startsWith("/transactions/")
      ? { id: 1, amount: 80, clients_id: 7 }
      : { id: 8, clients_id: 7, gross_price: 100, payment_status, transactions: [101] } });
    await expect(new TransactionsApi(client).confirm(1, [{ related_table: "purchase_invoices", related_id: 8, amount: 80 }]))
      .rejects.toMatchObject({ category: "transaction_material_drift", changed_fields: ["open_balance_unproven"] });
    expect(patchCalls).toEqual([]);
  });

  it.each(["transactions", "settlements"])("blocks changed invoice %s even with unchanged payment status", async field => {
    let reads = 0;
    const { client, patchCalls } = makeClient({ getById: path => path.startsWith("/transactions/")
      ? { id: 1, amount: 80, clients_id: 7 }
      : { id: 8, clients_id: 7, gross_price: 100, payment_status: "", [field]: ++reads === 1 ? [] : [101] } });
    const api = new TransactionsApi(client);
    await expect(api.confirm(1, [{ related_table: "purchase_invoices", related_id: 8, amount: 80 }]))
      .rejects.toMatchObject({ category: "transaction_material_drift", changed_fields: [field] });
    expect(patchCalls).toEqual([]);
  });
  it.each(["accounts", "purchase_invoices"] as const)("allows a statement-checked manual %s confirmation without trusting the unsigned marker", async table => {
    const { client, patchCalls } = makeClient({ getById: path => path.startsWith("/transactions/")
      ? unsigned : { id: Number(path.split("/").pop()), clients_id: 7 } });
    const api = new TransactionsApi(client);
    api.setAccountDistributionGuard(async () => ({ release: () => {}, accounts: [] }));
    const rows = [{ related_table: table, related_id: 8, amount: 25 }];
    const refusal = await api.confirm(1, rows).catch((error: unknown) => error);
    expect(refusal).toMatchObject({ category: "camt_marker_unverified", camt_review_digest: expect.any(String) });
    const camtReviewDigest = (refusal as { camt_review_digest: string }).camt_review_digest;
    await expect(api.confirm(1, [{ ...rows[0]!, related_id: 9 }], { camtReviewDigest }))
      .rejects.toMatchObject({ category: "camt_marker_unverified" });
    expect(patchCalls).toEqual([]);
    await api.confirm(1, rows, { camtReviewDigest });
    expect(patchCalls).toEqual([{ path: "/transactions/1/register", body: rows }]);
  });

  it.each(["drift", "client", "invalid amount"] as const)("still blocks statement-checked CAMT confirmation on %s", async change => {
    let reads = 0;
    const { client, patchCalls } = makeClient({ getById: path => path.startsWith("/transactions/")
      ? { ...unsigned, clients_id: change === "client" ? null : 7, amount: change === "invalid amount" ? 0 : change === "drift" && reads++ >= 2 ? 26 : 25 }
      : { id: 8, clients_id: 7 } });
    const api = new TransactionsApi(client);
    const rows = [{ related_table: "purchase_invoices" as const, related_id: 8, amount: 25 }];
    const refusal = await api.confirm(1, rows).catch((error: unknown) => error);
    const camtReviewDigest = (refusal as { camt_review_digest?: string }).camt_review_digest;
    if (change !== "drift") expect(camtReviewDigest).toBeUndefined();
    else {
      expect(camtReviewDigest).toBeDefined();
      await expect(api.confirm(1, rows, { camtReviewDigest })).rejects.toMatchObject({
        category: "transaction_material_drift",
      });
    }
    expect(patchCalls).toEqual([]);
  });

  it("does not grant a CAMT exception to automatic confirmations, empty distributions or a changed invoice", async () => {
    let gross = 25;
    const tx = { ...unsigned, status: "PROJECT", date: "2026-03-01", accounts_dimensions_id: 100, cl_currencies_id: "EUR", type: "C" } as const;
    const { client, patchCalls } = makeClient({ getById: path => path.startsWith("/transactions/")
      ? tx : { id: 8, clients_id: 7, gross_price: gross } });
    const api = new TransactionsApi(client);
    const rows = [{ related_table: "purchase_invoices" as const, related_id: 8, amount: 25 }];
    const refusal = await api.confirm(1, rows).catch((error: unknown) => error);
    const camtReviewDigest = (refusal as { camt_review_digest: string }).camt_review_digest;
    expect(camtReviewDigest).toBeDefined();
    await expect(api.confirm(1, [], { camtReviewDigest })).rejects.toThrow();
    await expect(api.confirm(1, rows, { expectedTransaction: snapshotBankTransaction(tx), camtReviewDigest }))
      .rejects.toMatchObject({ category: "transaction_material_drift" });
    gross = 30;
    await expect(api.confirm(1, rows, { camtReviewDigest })).rejects.toMatchObject({ category: "camt_marker_unverified" });
    expect(patchCalls).toEqual([]);
  });

  it("explains a bank-account refusal without retrying or changing the distribution", async () => {
    const detail = wrapUntrustedOcr("The account 1410 has not been allowed to be reconciled ([1010, 1020])!");
    const { client, patchCalls } = makeClient({
      getById: () => ({ id: 1, status: "PROJECT", clients_id: 7 }),
      patchHandler: () => { throw new HttpError("HTTP 409", 409, "PATCH", "/transactions/1/register", { upstream_detail: detail }); },
    });
    const distribution = [{ related_table: "accounts" as const, related_id: 1410, amount: 25 }];
    await expect(new TransactionsApi(client).confirm(1, distribution)).rejects.toMatchObject({
      code: "account_not_bank_bindable", account_number: "1410", upstream_detail: detail,
      next_action: expect.stringContaining("enable it in the chart settings"),
    });
    expect(patchCalls).toEqual([{ path: "/transactions/1/register", body: distribution }]);
  });

  it("H5: says plainly that a row without a client cannot be confirmed instead of a raw 409", async () => {
    const detail = wrapUntrustedOcr("Incoming/outgoing payment cannot be confirmed, the buyer or supplier is missing.");
    const { client, patchCalls } = makeClient({
      getById: () => ({ id: 14658615, status: "PROJECT", clients_id: null }),
      patchHandler: () => { throw new HttpError("HTTP 409", 409, "PATCH", "/transactions/14658615/register", { upstream_detail: detail }); },
    });
    const distribution = [{ related_table: "accounts" as const, related_id: 8610, related_sub_id: 12637379, amount: 0.21 }];
    const failure = await new TransactionsApi(client).confirm(14658615, distribution).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(HttpError);
    expect(failure).toMatchObject({
      message: expect.stringContaining("Transaction 14658615 has no client (buyer or supplier)"),
      status: 409, code: "transaction_client_missing", upstream_detail: detail,
      recovery_hint: expect.stringContaining("the Wise client"),
      next_actions: expect.arrayContaining([expect.objectContaining({ tool: "confirm_transaction", args: { id: 14658615, clients_id: "<client id>" } })]),
      register_attempted: true, registration: "rejected", mutation_occurred: false,
    });
    expect(patchCalls).toEqual([{ path: "/transactions/14658615/register", body: distribution }]);
  });

  it("carries the bank-row journal recipe from the freshly read row on the thrown refusal", async () => {
    const detail = wrapUntrustedOcr("The account 5230 has not been allowed to be reconciled ([1010, 1020])!");
    const row = {
      id: 3, status: "PROJECT", clients_id: 7, type: "C", date: "2026-11-21", amount: 6.82, cl_currencies_id: "EUR",
      accounts_dimensions_id: 900001, bank_ref_number: "2026112100042", description: "Refund",
    };
    const { client } = makeClient({
      getById: () => row,
      patchHandler: () => { throw new HttpError("HTTP 409", 409, "PATCH", "/transactions/3/register", { upstream_detail: detail }); },
    });
    const failure = await new TransactionsApi(client).confirm(3, [{ related_table: "accounts", related_id: 5230, amount: 6.82 }])
      .catch((error: unknown) => error);
    expect(failure).toMatchObject({
      name: "AccountNotBankBindableError",
      journal_recipe: { transaction_id: 3, date: "2026-11-21", amount_eur: 6.82, bank_accounts_dimensions_id: 900001,
        bank_reference: "2026112100042", document_number: "BANK:2026112100042", direction: "unknown", account_number: "5230" },
      next_action: expect.stringMatching(/^Account 5230 cannot be used on a bank row in e-arveldaja\. Book this row as a journal instead/),
    });
    // Callers that re-read the refusal (classification apply) keep the recipe.
    expect(accountBindingRefusal(failure)).toMatchObject({ journal_recipe: { document_number: "BANK:2026112100042" } });
  });

  // Astra high M1: the guard's chart decides "payroll liability", not the literal 2610.
  it.each([
    ["409 2625", "2625", false],
    ["409 repurposed 2610", "2610", true],
  ] as const)("%s: the chart the guard read decides between payroll guidance and the journal recipe", async (_label, account, recipe) => {
    const detail = wrapUntrustedOcr(`The account ${account} has not been allowed to be reconciled ([1010, 1020])!`);
    const row = {
      id: 3, status: "PROJECT", clients_id: 7, type: "C", date: "2026-11-21", amount: 100, cl_currencies_id: "EUR",
      accounts_dimensions_id: 900001, bank_ref_number: "2026112100042", description: "Ülekanne",
    };
    const { client } = makeClient({
      getById: () => row,
      patchHandler: () => { throw new HttpError("HTTP 409", 409, "PATCH", "/transactions/3/register", { upstream_detail: detail }); },
    });
    const api = new TransactionsApi(client);
    const chart = [
      { id: 2610, name_est: "Muud viitvõlad", account_type_est: "Kohustused", is_valid: true },
      { id: 2625, name_est: "Võlad töövõtjatele", account_type_est: "Kohustused", is_valid: true },
    ] as unknown as Account[];
    api.setAccountDistributionGuard(async () => ({ release: () => {}, accounts: chart }));
    const failure = await api.confirm(3, [{ related_table: "accounts", related_id: Number(account), amount: 100 }]).catch((error: unknown) => error);
    expect(failure).toMatchObject({ name: "AccountNotBankBindableError", account_number: account });
    if (recipe) {
      expect(failure).toMatchObject({ journal_recipe: { account_number: "2610" } });
    } else {
      expect((failure as { journal_recipe?: unknown }).journal_recipe).toBeUndefined();
      expect((failure as { next_action: string }).next_action).toContain("Do not book it straight to 2625");
    }
  });

  it("preserves other register failures and invoice-only confirmations", async () => {
    const error = new HttpError("HTTP 409", 409, "PATCH", "/transactions/1/register", {
      upstream_detail: wrapUntrustedOcr("The account 1410 has not been allowed to be reconciled ([1010])!"),
    });
    const { client } = makeClient({ getById: path => ({ id: Number(path.split("/").pop()), clients_id: null }), patchHandler: () => { throw error; } });
    await expect(new TransactionsApi(client).confirm(1, [{ related_table: "purchase_invoices", related_id: 8, amount: 25 }], { autoFixClientsId: false }))
      .rejects.toBe(error);
  });

  it("registers without auto-fix when clients_id is already set", async () => {
    const { client, patchCalls } = makeClient({
      getById: path => ({ id: Number(path.split("/").pop()), clients_id: 7 }),
    });
    const api = new TransactionsApi(client);

    await api.confirm(1, [{ related_table: "purchase_invoices", related_id: 88, amount: 25 }]);

    expect(patchCalls).toHaveLength(1);
    expect(patchCalls[0]!.path).toBe("/transactions/1/register");
  });

  it("refuses a missing required client without silently fixing it when autoFixClientsId is false", async () => {
    const { client, patchCalls } = makeClient({
      getById: (path: string) => (path === "/transactions/9" ? { id: 9, clients_id: null } : { id: 88, clients_id: 7 }),
    });
    const api = new TransactionsApi(client);

    // The plan-bound reconciliation executor books the clients_id fix as its own
    // enumerated command, so confirm() must validate but never set it here.
    await expect(api.confirm(9, [{ related_table: "purchase_invoices", related_id: 88, amount: 25 }], { autoFixClientsId: false }))
      .rejects.toMatchObject({ category: "transaction_material_drift", changed_fields: ["clients_id"] });
    expect(client.get).toHaveBeenCalledWith("/purchase_invoices/88");
    expect(patchCalls).toEqual([]);
  });

  it("auto-fixes missing clients_id from a purchase_invoice distribution before registering", async () => {
    const { client, patchCalls } = makeClient({
      getById: (path) => {
        if (path === "/transactions/1") return { id: 1, clients_id: null };
        if (path === "/purchase_invoices/88") return { id: 88, clients_id: 42 };
        return undefined;
      },
    });
    const api = new TransactionsApi(client);

    await api.confirm(1, [{ related_table: "purchase_invoices", related_id: 88, amount: 25 }]);

    expect(patchCalls).toEqual([
      { path: "/transactions/1", body: { clients_id: 42 } },
      { path: "/transactions/1/register", body: [{ related_table: "purchase_invoices", related_id: 88, amount: 25 }] },
    ]);
  });

  it("auto-fixes missing clients_id from a sale_invoice distribution before registering", async () => {
    const { client, patchCalls } = makeClient({
      getById: (path) => {
        if (path === "/transactions/2") return { id: 2, clients_id: null };
        if (path === "/sale_invoices/55") return { id: 55, clients_id: 99 };
        return undefined;
      },
    });
    const api = new TransactionsApi(client);

    await api.confirm(2, [{ related_table: "sale_invoices", related_id: 55, amount: 50 }]);

    expect(patchCalls[0]).toEqual({ path: "/transactions/2", body: { clients_id: 99 } });
    expect(patchCalls[1]!.path).toBe("/transactions/2/register");
  });

  it.each([
    ["before client update", { clients_id: 93 }],
    ["after client update", { status: "CONFIRMED" }],
    ["after client update", { id: 8 }],
    ["after client update", { is_deleted: true }],
    ["after client update", { amount: 99 }],
    ["before rollback", { clients_id: 93 }],
    ["before rollback", { status: "CONFIRMED" }],
    ["before rollback", { amount: 99 }],
  ] as const)("preserves changes %s (%j)", async (phase, edit) => {
    const tx = { id: 3, clients_id: null as number | null, status: "PROJECT", amount: 10, is_deleted: false, cl_currencies_id: "EUR" };
    const patches: string[] = [];
    const client = {
      cacheNamespace: "test",
      get: async (path: string) => {
        if (path === "/transactions/3") return { ...tx };
        if (phase === "before client update") Object.assign(tx, edit);
        return { ...unpaid, id: 88, clients_id: 42 };
      },
      patch: async (path: string, body: { clients_id: number | null }) => {
        patches.push(path);
        if (path.endsWith("/register")) {
          if (phase === "before rollback") Object.assign(tx, edit);
          throw new HttpError("refused", 409, "PATCH", path);
        }
        tx.clients_id = body.clients_id;
        if (phase === "after client update") Object.assign(tx, edit);
        return { code: 200 };
      },
    } as unknown as HttpClient;
    await expect(new TransactionsApi(client).confirm(3, [{ related_table: "purchase_invoices", related_id: 88, amount: 10 }]))
      .rejects.toThrow(/changed|manual review/);
    expect(patches).toEqual(phase === "before client update" ? [] : phase === "after client update"
      ? ["/transactions/3"] : ["/transactions/3", "/transactions/3/register"]);
    expect(tx).toMatchObject(edit);
  });

  it("rolls back clients_id when the register call fails after the auto-fix", async () => {
    const { client, patchCalls } = makeClient({
      getById: (path) => {
        if (path === "/transactions/3") return { id: 3, clients_id: null };
        if (path === "/purchase_invoices/88") return { id: 88, clients_id: 42 };
        return undefined;
      },
      patchHandler: ({ path }) => {
        if (path === "/transactions/3/register") {
          throw new HttpError("upstream rejected register", 422, "PATCH", "/transactions/3/register");
        }
        return { code: 200, messages: [] };
      },
    });
    const api = new TransactionsApi(client);

    await expect(api.confirm(3, [{ related_table: "purchase_invoices", related_id: 88, amount: 10 }]))
      .rejects.toThrow("upstream rejected register");

    expect(patchCalls).toEqual([
      { path: "/transactions/3", body: { clients_id: 42 } },
      { path: "/transactions/3/register", body: expect.any(Array) },
      { path: "/transactions/3", body: { clients_id: null } },
    ]);
  });

  it("throws a compound error mentioning manual review when both register and rollback fail", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const { client } = makeClient({
      getById: (path) => {
        if (path === "/transactions/4") return { id: 4, clients_id: null };
        if (path === "/purchase_invoices/88") return { id: 88, clients_id: 42 };
        return undefined;
      },
      patchHandler: ({ path, body }) => {
        if (path === "/transactions/4/register") {
          throw new HttpError("register failed", 422, "PATCH", "/transactions/4/register");
        }
        if (path === "/transactions/4" && (body as Record<string, unknown>).clients_id === null) {
          throw new HttpError("rollback failed", 422, "PATCH", "/transactions/4");
        }
        return { code: 200, messages: [] };
      },
    });
    const api = new TransactionsApi(client);

    await expect(api.confirm(4, [{ related_table: "purchase_invoices", related_id: 88, amount: 10 }]))
      .rejects.toThrow(/Transaction 4 confirmation failed: register failed.*Rollback of clients_id also failed: rollback failed.*manual review required/s);

    expect(stderr).toHaveBeenCalledWith(expect.stringContaining("Failed to roll back clients_id on transaction 4"));
    stderr.mockRestore();
  });

  it("does not attempt rollback when the register fails but no auto-fix happened", async () => {
    const { client, patchCalls } = makeClient({
      getById: path => ({ id: Number(path.split("/").pop()), clients_id: 7 }),
      patchHandler: ({ path }) => {
        if (path === "/transactions/5/register") {
          throw new HttpError("register failed", 422, "PATCH", "/transactions/5/register");
        }
        return { code: 200, messages: [] };
      },
    });
    const api = new TransactionsApi(client);

    await expect(api.confirm(5, [{ related_table: "purchase_invoices", related_id: 88, amount: 10 }]))
      .rejects.toThrow("register failed");

    // Only the register attempt — no preceding update, no rollback.
    expect(patchCalls).toEqual([
      { path: "/transactions/5/register", body: expect.any(Array) },
    ]);
  });

  it("busts /journals cache after a successful confirm", async () => {
    const { client } = makeClient({
      getById: path => ({ id: Number(path.split("/").pop()), clients_id: 7 }),
    });
    const api = new TransactionsApi(client);
    cache.set("test:/journals:list:page=1", { stale: true });
    cache.set("test:/transactions:list:page=1", { stale: true });

    await api.confirm(6, [{ related_table: "purchase_invoices", related_id: 88, amount: 10 }]);

    expect(cache.get("test:/journals:list:page=1")).toBeUndefined();
    expect(cache.get("test:/transactions:list:page=1")).toBeUndefined();
  });

  it("busts invoice caches after a successful confirm so a paid invoice is not served as unpaid", async () => {
    const { client } = makeClient({
      getById: path => ({ id: Number(path.split("/").pop()), clients_id: 7 }),
    });
    const api = new TransactionsApi(client);
    cache.set("test:/sale_invoices:list:page=1", { stale: true });
    cache.set("test:/purchase_invoices:list:page=1", { stale: true });
    cache.set("test:/purchase_invoices:88", { stale: true });
    cache.set("test:/clients:list:page=1", { untouched: true });

    await api.confirm(6, [{ related_table: "purchase_invoices", related_id: 88, amount: 10 }]);

    expect(cache.get("test:/sale_invoices:list:page=1")).toBeUndefined();
    expect(cache.get("test:/purchase_invoices:list:page=1")).toBeUndefined();
    expect(cache.get("test:/purchase_invoices:88")).toBeUndefined();
    expect(cache.get("test:/clients:list:page=1")).toEqual({ untouched: true });
  });

  it.each([500, 503, 408])("holds a CONFIRMED readback without distribution evidence after HTTP %s", async status => {
    let txReads = 0;
    const { client, patchCalls } = makeClient({
      getById: (path) => {
        if (path === "/transactions/61") {
          txReads += 1;
          return txReads <= 3
            ? { id: 61, clients_id: null, status: "PROJECT" }
            : { id: 61, clients_id: 42, status: "CONFIRMED" };
        }
        if (path === "/purchase_invoices/88") return { id: 88, clients_id: 42 };
        return undefined;
      },
      patchHandler: ({ path }) => {
        if (path === "/transactions/61/register") {
          throw new HttpError("server error", status, "PATCH", "/transactions/61/register");
        }
        return { code: 200, messages: [] };
      },
    });
    const api = new TransactionsApi(client);
    cache.set("test:/purchase_invoices:list:page=1", { stale: true });

    await expect(api.confirm(61, [{ related_table: "purchase_invoices", related_id: 88, amount: 10 }]))
      .rejects.toMatchObject({
        category: "mutation_indeterminate", operation: "confirm", entityId: 61,
        cause: { status }, nextAction: expect.stringMatching(/CONFIRMED.*journal/),
      });
    // The request may have committed. Neither rollback nor retry is safe.
    expect(patchCalls).toEqual([
      { path: "/transactions/61", body: { clients_id: 42 } },
      { path: "/transactions/61/register", body: expect.any(Array) },
    ]);
    expect(cache.get("test:/purchase_invoices:list:page=1")).toBeUndefined();
  });

  it("surfaces a 500 register as indeterminate when the re-read shows an unexpected status", async () => {
    let txReads = 0;
    const { client } = makeClient({
      getById: (path) => {
        if (path === "/transactions/62") {
          txReads += 1;
          return txReads === 1 ? { id: 62, clients_id: 7 } : { id: 62, clients_id: 7, status: "VOID" };
        }
        return undefined;
      },
      patchHandler: ({ path }) => {
        if (path === "/transactions/62/register") {
          throw new HttpError("server error", 500, "PATCH", "/transactions/62/register");
        }
        return { code: 200, messages: [] };
      },
    });
    const api = new TransactionsApi(client);

    await expect(api.confirm(62, [{ related_table: "accounts", related_id: 4000, amount: 10 }]))
      .rejects.toMatchObject({
        category: "mutation_indeterminate",
        operation: "confirm",
        businessKey: "transaction:62",
        cause: { status: 500 },
      });
  });

  it("surfaces an indeterminate (500) clients_id rollback as a rollback MutationIndeterminateError", async () => {
    const { client } = makeClient({
      getById: (path) => {
        if (path === "/transactions/63") return { id: 63, clients_id: null };
        if (path === "/purchase_invoices/88") return { id: 88, clients_id: 42 };
        return undefined;
      },
      patchHandler: ({ path, body }) => {
        if (path === "/transactions/63/register") {
          throw new HttpError("rejected", 422, "PATCH", "/transactions/63/register");
        }
        if (path === "/transactions/63" && (body as Record<string, unknown>).clients_id === null) {
          throw new HttpError("server error", 500, "PATCH", "/transactions/63");
        }
        return { code: 200, messages: [] };
      },
    });
    const api = new TransactionsApi(client);

    await expect(api.confirm(63, [{ related_table: "purchase_invoices", related_id: 88, amount: 10 }]))
      .rejects.toMatchObject({
        category: "mutation_indeterminate",
        operation: "rollback",
        businessKey: "transaction:63",
        cause: { name: "HttpError", status: 500, method: "PATCH", path: "/transactions/63" },
      });
  });

  it("does not claim another writer's CONFIRMED distribution after a network error", async () => {
    let txReads = 0;
    const { client, patchCalls } = makeClient({
      getById: (path) => {
        if (path === "/transactions/6") {
          txReads += 1;
          return txReads <= 3
            ? { id: 6, clients_id: null, status: "PROJECT" }
            : { id: 6, clients_id: 42, status: "CONFIRMED",
                items: [{ related_table: "purchase_invoices", related_id: 99, amount: 10 }] };
        }
        if (path === "/purchase_invoices/88") return { id: 88, clients_id: 42 };
        return undefined;
      },
      patchHandler: ({ path }) => {
        if (path === "/transactions/6/register") {
          throw new HttpError("fetch failed", "network", "PATCH", "/transactions/6/register");
        }
        return { code: 200, messages: [] };
      },
    });
    const api = new TransactionsApi(client);

    await expect(api.confirm(6, [{ related_table: "purchase_invoices", related_id: 88, amount: 10 }]))
      .rejects.toMatchObject({
        category: "mutation_indeterminate", operation: "confirm", entityId: 6,
        nextAction: expect.stringMatching(/CONFIRMED.*journal/),
      });
    // clients_id auto-fix + register attempt, but NO rollback (no clients_id:null).
    expect(patchCalls).toEqual([
      { path: "/transactions/6", body: { clients_id: 42 } },
      { path: "/transactions/6/register", body: expect.any(Array) },
    ]);
  });

  it("holds an immediate PROJECT readback without rolling back a potentially in-flight registration", async () => {
    let txReads = 0;
    const { client, patchCalls } = makeClient({
      getById: (path) => {
        if (path === "/transactions/7") {
          txReads += 1;
          return txReads <= 3
            ? { id: 7, clients_id: null }
            : { id: 7, clients_id: 42, status: "PROJECT" };
        }
        if (path === "/purchase_invoices/88") return { id: 88, clients_id: 42 };
        return undefined;
      },
      patchHandler: ({ path }) => {
        if (path === "/transactions/7/register") {
          throw new HttpError("fetch failed", "network", "PATCH", "/transactions/7/register");
        }
        return { code: 200, messages: [] };
      },
    });
    const api = new TransactionsApi(client);

    cache.set("test:/journals:list:page=1", { stale: true });
    await expect(api.confirm(7, [{ related_table: "purchase_invoices", related_id: 88, amount: 10 }]))
      .rejects.toMatchObject({
        category: "mutation_indeterminate", operation: "confirm", entityId: 7,
        mutationMayHaveOccurred: true, cause: { status: "network", method: "PATCH" },
        nextAction: expect.stringMatching(/PROJECT.*journal/),
      });
    expect(cache.get("test:/journals:list:page=1")).toBeUndefined();
    expect(cache.get("test:/transactions:7")).toBeUndefined();
    expect(patchCalls).toEqual([
      { path: "/transactions/7", body: { clients_id: 42 } },
      { path: "/transactions/7/register", body: expect.any(Array) },
    ]);
  });

  it.each([
    ["refused", new HttpError("forbidden", 403, "GET", "/transactions/64")],
    ["lost", new HttpError("fetch failed", "network", "GET", "/transactions/64")],
  ])("keeps the lost registration as the cause when the readback is %s", async (_label, readError) => {
    let registered = false;
    const { client } = makeClient({
      getById: path => {
        if (path !== "/transactions/64") return undefined;
        if (registered) throw readError;
        return { id: 64, clients_id: 7, status: "PROJECT" };
      },
      patchHandler: ({ path }) => {
        registered = true;
        throw new HttpError("server error", 500, "PATCH", path);
      },
    });

    await expect(new TransactionsApi(client).confirm(64, [{ related_table: "accounts", related_id: 4000, amount: 10 }]))
      .rejects.toMatchObject({
        category: "mutation_indeterminate", mutationMayHaveOccurred: true,
        cause: { status: 500, method: "PATCH", path: "/transactions/64/register" },
        nextAction: expect.stringMatching(/Readback failed.*Do not retry automatically/),
      });
  });

  it("H03 API preserves an auto-set client when register and reread are ambiguous", async () => {
    let txReads = 0;
    const { client, patchCalls } = makeClient({
      getById: (path) => {
        if (path === "/transactions/9") {
          txReads += 1;
          // Initial read, pre-write guard and post-write check.
          if (txReads <= 3) return { id: 9, clients_id: null };
          throw new HttpError("fetch failed", "network", "GET", "/transactions/9"); // re-read fails
        }
        if (path === "/purchase_invoices/88") return { id: 88, clients_id: 42 };
        return undefined;
      },
      patchHandler: ({ path }) => {
        if (path === "/transactions/9/register") {
          throw new HttpError("fetch failed", "network", "PATCH", "/transactions/9/register");
        }
        return { code: 200, messages: [] };
      },
    });
    const api = new TransactionsApi(client);
    cache.set("test:/transactions:list:page=1", { stale: true });
    cache.set("test:/journals:list:page=1", { stale: true });

    const outcome = api.confirm(9, [{ related_table: "purchase_invoices", related_id: 88, amount: 10 }]);
    await expect(outcome).rejects.toBeInstanceOf(MutationIndeterminateError);
    await expect(outcome).rejects.toMatchObject({
        name: "MutationIndeterminateError",
        category: "mutation_indeterminate",
        mutationMayHaveOccurred: true,
        operation: "confirm",
        entity: "transaction",
        entityId: 9,
        businessKey: "transaction:9",
        affectedCaches: ["/transactions", "/journals", "/sale_invoices", "/purchase_invoices"],
        cause: {
          name: "HttpError",
          message: "fetch failed",
          status: "network",
          method: "PATCH",
          path: "/transactions/9/register",
        },
      });

    expect(patchCalls).toEqual([
      { path: "/transactions/9", body: { clients_id: 42 } },
      { path: "/transactions/9/register", body: expect.any(Array) },
    ]);
    expect(patchCalls).not.toContainEqual({ path: "/transactions/9", body: { clients_id: null } });
    expect(cache.get("test:/transactions:list:page=1")).toBeUndefined();
    expect(cache.get("test:/journals:list:page=1")).toBeUndefined();
  });

  it("H03 API preserves an already-set explicit client when register and reread are ambiguous", async () => {
    let txReads = 0;
    const { client, patchCalls } = makeClient({
      getById: (path) => {
        if (path === "/transactions/10") {
          txReads += 1;
          if (txReads === 1) return { id: 10, clients_id: 42 };
          throw new HttpError("read lost", "network", "GET", "/transactions/10");
        }
        return undefined;
      },
      patchHandler: ({ path }) => {
        if (path === "/transactions/10/register") {
          throw new HttpError("register lost", "network", "PATCH", "/transactions/10/register");
        }
        return { code: 200, messages: [] };
      },
    });
    const api = new TransactionsApi(client);

    await expect(api.confirm(10, [{ related_table: "accounts", related_id: 4000, amount: 10 }]))
      .rejects.toMatchObject({
        category: "mutation_indeterminate",
        mutationMayHaveOccurred: true,
        operation: "confirm",
        entity: "transaction",
        entityId: 10,
        businessKey: "transaction:10",
        affectedCaches: ["/transactions", "/journals", "/sale_invoices", "/purchase_invoices"],
        cause: {
          name: "HttpError",
          message: "register lost",
          status: "network",
          method: "PATCH",
          path: "/transactions/10/register",
        },
      });

    expect(patchCalls).toEqual([
      { path: "/transactions/10/register", body: expect.any(Array) },
    ]);
  });

  it("H03 API preserves the client when a fresh reread has an unexpected status", async () => {
    let txReads = 0;
    const { client, patchCalls } = makeClient({
      getById: (path) => {
        if (path === "/transactions/11") {
          txReads += 1;
          return txReads <= 3
            ? { id: 11, clients_id: null }
            : { id: 11, clients_id: 42, status: "VOID" };
        }
        if (path === "/purchase_invoices/88") return { id: 88, clients_id: 42 };
        return undefined;
      },
      patchHandler: ({ path }) => {
        if (path === "/transactions/11/register") {
          throw new HttpError("register lost", "network", "PATCH", "/transactions/11/register");
        }
        return { code: 200, messages: [] };
      },
    });
    const api = new TransactionsApi(client);
    cache.set("test:/transactions:list:page=1", { stale: true });
    cache.set("test:/journals:list:page=1", { stale: true });

    await expect(api.confirm(11, [{ related_table: "purchase_invoices", related_id: 88, amount: 10 }]))
      .rejects.toMatchObject({
        category: "mutation_indeterminate",
        mutationMayHaveOccurred: true,
        operation: "confirm",
        entity: "transaction",
        entityId: 11,
        businessKey: "transaction:11",
        affectedCaches: ["/transactions", "/journals", "/sale_invoices", "/purchase_invoices"],
        cause: {
          name: "HttpError",
          message: "register lost",
          status: "network",
          method: "PATCH",
          path: "/transactions/11/register",
        },
      });

    expect(patchCalls).toEqual([
      { path: "/transactions/11", body: { clients_id: 42 } },
      { path: "/transactions/11/register", body: expect.any(Array) },
    ]);
    expect(cache.get("test:/transactions:list:page=1")).toBeUndefined();
    expect(cache.get("test:/transactions:11")).toBeUndefined();
    expect(cache.get("test:/journals:list:page=1")).toBeUndefined();
  });

  it("reports a lost rollback response without HTTP details as unknown", async () => {
    const { client, patchCalls } = makeClient({
      getById: path => path === "/transactions/12" ? { id: 12, clients_id: null } : { id: 88, clients_id: 42 },
      patchHandler: ({ path, body }) => {
        if (path.endsWith("/register")) throw new HttpError("rejected", 409, "PATCH", path);
        if ((body as { clients_id: number | null }).clients_id === null) throw new Error("response interrupted");
        return { code: 200, messages: [] };
      },
    });
    await expect(new TransactionsApi(client).confirm(12, [{ related_table: "purchase_invoices", related_id: 88, amount: 10 }]))
      .rejects.toMatchObject({ category: "mutation_indeterminate", operation: "rollback", rollback: "unknown", automatic_retry_forbidden: true });
    expect(patchCalls).toHaveLength(3);
  });

  it("H03 API exposes ambiguous API-auto cleanup as rollback and invalidates transactions", async () => {
    const { client, patchCalls } = makeClient({
      getById: (path) => {
        if (path === "/transactions/12") return { id: 12, clients_id: null };
        if (path === "/purchase_invoices/88") return { id: 88, clients_id: 42 };
        return undefined;
      },
      patchHandler: ({ path, body }) => {
        if (path === "/transactions/12/register") {
          throw new HttpError("rejected", 409, "PATCH", "/transactions/12/register");
        }
        if (path === "/transactions/12" && (body as Record<string, unknown>).clients_id === null) {
          cache.set("test:/transactions:12", { stale: true });
          throw new HttpError("cleanup lost", "network", "PATCH", "/transactions/12");
        }
        return { code: 200, messages: [] };
      },
    });
    const api = new TransactionsApi(client);

    await expect(api.confirm(12, [{ related_table: "purchase_invoices", related_id: 88, amount: 10 }]))
      .rejects.toMatchObject({
        name: "MutationIndeterminateError",
        category: "mutation_indeterminate",
        mutationMayHaveOccurred: true,
        operation: "rollback",
        entity: "transaction",
        entityId: 12,
        businessKey: "transaction:12",
        affectedCaches: ["/transactions"],
        cause: {
          name: "HttpError",
          message: "cleanup lost",
          status: "network",
          method: "PATCH",
          path: "/transactions/12",
        },
        nextAction: "Freshly read transaction 12; clients_id cleanup may or may not have committed.",
      });

    expect(patchCalls).toEqual([
      { path: "/transactions/12", body: { clients_id: 42 } },
      { path: "/transactions/12/register", body: expect.any(Array) },
      { path: "/transactions/12", body: { clients_id: null } },
    ]);
    expect(cache.get("test:/transactions:12")).toBeUndefined();
  });

  it("M01 H03 leaves an incomplete structural cleanup ambiguity on the compound-failure path", async () => {
    const incomplete = Object.assign(new Error("incomplete cleanup ambiguity"), {
      category: "mutation_indeterminate" as const,
      mutationMayHaveOccurred: true as const,
      operation: "update" as const,
      entity: "transaction",
      entityId: 13,
      businessKey: "/transactions:13",
      affectedCaches: ["/transactions"],
      cause: {
        name: "HttpError",
        message: "cleanup lost",
        status: "network" as const,
        method: "TRACE",
        path: "/transactions/13",
      },
      nextAction: "Intermediate M01 recovery.",
    });
    const { client, patchCalls } = makeClient({
      getById: (path) => {
        if (path === "/transactions/13") return { id: 13, clients_id: null };
        if (path === "/purchase_invoices/88") return { id: 88, clients_id: 42 };
        return undefined;
      },
      patchHandler: ({ path, body }) => {
        if (path === "/transactions/13/register") {
          throw new HttpError("rejected", 409, "PATCH", "/transactions/13/register");
        }
        if (path === "/transactions/13" && (body as Record<string, unknown>).clients_id === null) {
          throw incomplete;
        }
        return { code: 200, messages: [] };
      },
    });
    const api = new TransactionsApi(client);

    await expect(api.confirm(13, [{ related_table: "purchase_invoices", related_id: 88, amount: 10 }]))
      .rejects.toThrow(
        /Transaction 13 confirmation failed: rejected.*Rollback of clients_id also failed: incomplete cleanup ambiguity.*manual review required/s,
      );

    expect(patchCalls).toEqual([
      { path: "/transactions/13", body: { clients_id: 42 } },
      { path: "/transactions/13/register", body: expect.any(Array) },
      { path: "/transactions/13", body: { clients_id: null } },
    ]);
  });

  it("M01 H03 contains a throwing cleanup cause getter on the compound-failure path", async () => {
    const getterBacked = Object.assign(new Error("getter-backed cleanup ambiguity"), {
      category: "mutation_indeterminate" as const,
      mutationMayHaveOccurred: true as const,
      operation: "update" as const,
      entity: "transaction",
      entityId: 14,
      businessKey: "/transactions:14",
      affectedCaches: ["/transactions"],
      nextAction: "Intermediate M01 recovery.",
    });
    Object.defineProperty(getterBacked, "cause", {
      enumerable: false,
      get() {
        throw new Error("malicious cause getter");
      },
    });
    const { client, patchCalls } = makeClient({
      getById: (path) => {
        if (path === "/transactions/14") return { id: 14, clients_id: null };
        if (path === "/purchase_invoices/88") return { id: 88, clients_id: 42 };
        return undefined;
      },
      patchHandler: ({ path, body }) => {
        if (path === "/transactions/14/register") {
          throw new HttpError("rejected", 409, "PATCH", "/transactions/14/register");
        }
        if (path === "/transactions/14" && (body as Record<string, unknown>).clients_id === null) {
          throw getterBacked;
        }
        return { code: 200, messages: [] };
      },
    });
    const api = new TransactionsApi(client);

    await expect(api.confirm(14, [{ related_table: "purchase_invoices", related_id: 88, amount: 10 }]))
      .rejects.toThrow(
        /Transaction 14 confirmation failed: rejected.*Rollback of clients_id also failed: getter-backed cleanup ambiguity.*manual review required/s,
      );

    expect(patchCalls).toEqual([
      { path: "/transactions/14", body: { clients_id: 42 } },
      { path: "/transactions/14/register", body: expect.any(Array) },
      { path: "/transactions/14", body: { clients_id: null } },
    ]);
  });

  it("checks rollback ownership after a definite HTTP rejection", async () => {
    let txReads = 0;
    const { client, patchCalls } = makeClient({
      getById: (path) => {
        if (path === "/transactions/8") {
          txReads += 1;
          return { id: 8, clients_id: null };
        }
        if (path === "/purchase_invoices/88") return { id: 88, clients_id: 42 };
        return undefined;
      },
      patchHandler: ({ path }) => {
        if (path === "/transactions/8/register") {
          throw new HttpError("bad request", 400, "PATCH", "/transactions/8/register");
        }
        return { code: 200, messages: [] };
      },
    });
    const api = new TransactionsApi(client);

    await expect(api.confirm(8, [{ related_table: "purchase_invoices", related_id: 88, amount: 10 }]))
      .rejects.toThrow(HttpError);

    // Initial, before UPDATE, after UPDATE and before rollback.
    expect(txReads).toBe(4);
    // Rollback still occurs on the definite failure.
    expect(patchCalls).toContainEqual({ path: "/transactions/8", body: { clients_id: null } });
  });
});

describe("TransactionsApi.confirm linked-invoice client guard", () => {
  beforeEach(() => cache.invalidate());

  function makeMismatchClient(txId: number, options: { patchHandler?: (call: PatchCall) => unknown } = {}) {
    // Live EIS shape: the payer (Rahandusministeerium) is not the invoice's
    // client (EIS), so the journal would land in the payer's sub-ledger.
    return makeClient({
      getById: (path) => {
        if (path === `/transactions/${txId}`) return { id: txId, clients_id: 2309260 };
        if (path === "/sale_invoices/77") return { id: 77, clients_id: 2327264 };
        return undefined;
      },
      patchHandler: options.patchHandler,
    });
  }

  const saleDistribution = [{ related_table: "sale_invoices", related_id: 77, amount: 1488 }];

  it("refuses to register when the payer differs from the linked invoice's client", async () => {
    const { client, patchCalls } = makeMismatchClient(20);
    const api = new TransactionsApi(client);

    const outcome = api.confirm(20, saleDistribution);
    await expect(outcome).rejects.toBeInstanceOf(LinkedInvoiceClientMismatchError);
    await expect(outcome).rejects.toMatchObject({
      name: "LinkedInvoiceClientMismatchError",
      category: "linked_invoice_client_mismatch",
      transaction_id: 20,
      transaction_clients_id: 2309260,
      invoice_table: "sale_invoices",
      invoice_id: 77,
      invoice_clients_id: 2327264,
      next_action: expect.stringContaining("reassign_client_to_invoice: true"),
    });

    // Refused before any mutation — no client update, no register call.
    expect(patchCalls).toEqual([]);
  });

  it("exposes the guard fields as enumerable own properties for toolError", () => {
    const error = new LinkedInvoiceClientMismatchError({
      transactionId: 20,
      transactionClientsId: 2309260,
      invoiceTable: "sale_invoices",
      invoiceId: 77,
      invoiceClientsId: 2327264,
    });

    expect(Object.keys(error).sort()).toEqual([
      "category",
      "invoice_clients_id",
      "invoice_id",
      "invoice_table",
      "name",
      "next_action",
      "transaction_clients_id",
      "transaction_id",
    ]);
  });

  it("reassigns the transaction to the invoice client before registering when approved", async () => {
    const { client, patchCalls } = makeMismatchClient(21);
    const api = new TransactionsApi(client);

    await api.confirm(21, saleDistribution, { reassignClientToInvoice: true });

    expect(patchCalls).toEqual([
      { path: "/transactions/21", body: { clients_id: 2327264 } },
      { path: "/transactions/21/register", body: saleDistribution },
    ]);
    // Only the client moves — the payer's name on the statement row is untouched.
    expect(Object.keys(patchCalls[0]!.body as Record<string, unknown>)).toEqual(["clients_id"]);
  });

  it("restores the original payer client when the register call fails after reassignment", async () => {
    const { client, patchCalls } = makeMismatchClient(22, {
      patchHandler: ({ path }) => {
        if (path === "/transactions/22/register") {
          throw new HttpError("upstream rejected register", 422, "PATCH", "/transactions/22/register");
        }
        return { code: 200, messages: [] };
      },
    });
    const api = new TransactionsApi(client);

    await expect(api.confirm(22, saleDistribution, { reassignClientToInvoice: true }))
      .rejects.toThrow("upstream rejected register");

    expect(patchCalls).toEqual([
      { path: "/transactions/22", body: { clients_id: 2327264 } },
      { path: "/transactions/22/register", body: expect.any(Array) },
      { path: "/transactions/22", body: { clients_id: 2309260 } },
    ]);
  });

  it("makes no update call when the transaction already carries the invoice client", async () => {
    const { client, patchCalls } = makeClient({
      getById: (path) => {
        if (path === "/transactions/23") return { id: 23, clients_id: 2327264 };
        if (path === "/sale_invoices/77") return { id: 77, clients_id: 2327264 };
        return undefined;
      },
    });
    const api = new TransactionsApi(client);

    await api.confirm(23, saleDistribution, { reassignClientToInvoice: true });

    expect(patchCalls).toEqual([
      { path: "/transactions/23/register", body: saleDistribution },
    ]);
  });

  it("refuses before any mutation when the linked invoices belong to different clients, even with reassignment", async () => {
    const { client, patchCalls } = makeClient({
      getById: (path) => {
        if (path === "/transactions/24") return { id: 24, clients_id: 2309260 };
        if (path === "/sale_invoices/77") return { id: 77, clients_id: 2327264 };
        if (path === "/sale_invoices/78") return { id: 78, clients_id: 999 };
        return undefined;
      },
    });
    const api = new TransactionsApi(client);

    const distribution = [
      { related_table: "sale_invoices", related_id: 77, amount: 1000 },
      { related_table: "sale_invoices", related_id: 78, amount: 488 },
    ];

    // One journal has one client (the transaction's), so invoice 78's receipt
    // would land in client 2309260's sub-ledger — whichever client is set.
    await expect(api.confirm(24, distribution)).rejects.toMatchObject({
      name: "LinkedInvoiceClientsAmbiguousError",
      category: "linked_invoice_clients_ambiguous",
      invoice_clients_ids: [2327264, 999],
    });
    await expect(api.confirm(24, distribution, { reassignClientToInvoice: true }))
      .rejects.toBeInstanceOf(LinkedInvoiceClientsAmbiguousError);
    expect(patchCalls).toEqual([]);
  });

  it("refuses when a client-less invoice sits next to another client's invoice", async () => {
    const { client, patchCalls } = makeClient({
      getById: (path) => {
        if (path === "/transactions/26") return { id: 26, clients_id: 2309260 };
        if (path === "/sale_invoices/77") return { id: 77, clients_id: null };
        if (path === "/sale_invoices/78") return { id: 78, clients_id: 999 };
        return undefined;
      },
    });
    const api = new TransactionsApi(client);

    await expect(api.confirm(26, [
      { related_table: "sale_invoices", related_id: 77, amount: 10 },
      { related_table: "sale_invoices", related_id: 78, amount: 20 },
    ])).rejects.toMatchObject({ name: "LinkedInvoiceClientMismatchError", invoice_id: 78 });
    expect(patchCalls).toEqual([]);
  });

  it("does not block when the linked invoice carries no client of its own", async () => {
    const { client, patchCalls } = makeClient({
      getById: (path) => {
        if (path === "/transactions/25") return { id: 25, clients_id: 2309260 };
        if (path === "/purchase_invoices/88") return { id: 88, clients_id: null };
        return undefined;
      },
    });
    const api = new TransactionsApi(client);

    await api.confirm(25, [{ related_table: "purchase_invoices", related_id: 88, amount: 25 }]);

    expect(patchCalls).toEqual([
      { path: "/transactions/25/register", body: expect.any(Array) },
    ]);
  });

  it("leaves an account-only distribution unguarded and unread", async () => {
    const { client, patchCalls } = makeClient({
      getById: (path) => (path === "/transactions/26" ? { id: 26, clients_id: 2309260 } : undefined),
    });
    const api = new TransactionsApi(client);

    await api.confirm(26, [{ related_table: "accounts", related_id: 5120, amount: 25 }]);

    expect(patchCalls).toEqual([
      { path: "/transactions/26/register", body: expect.any(Array) },
    ]);
  });
});

// The stored type decides which side the bank account is booked on, so a row whose
// signed marker says the opposite would be booked backwards.
describe("TransactionsApi.confirm with a stored type that contradicts the signed marker", () => {
  beforeEach(() => cache.invalidate());

  const accountDist = [{ related_table: "accounts", related_id: 1020, related_sub_id: 200, amount: 500 }];

  const camt = (direction: "CRDT" | "DBIT") => buildCamtDescriptionWithMetadata("Payment", {
    amount: 500, date: "2026-03-01", currency: "EUR", direction, bank_reference: "REF1", description: "Payment",
  })!;
  const row = (type: string | undefined, description: string) => ({ id: 40, status: "PROJECT", clients_id: 5, type, description,
    amount: 500, date: "2026-03-01", cl_currencies_id: "EUR" }) as Transaction;
  const contradictions: Array<[string, string, string]> = [
    ["CAMT CRDT stored as C", "C", camt("CRDT")],
    ["CAMT DBIT stored as D", "D", camt("DBIT")],
    ["Wise IN stored as C", "C", "WISE:T1 Customer [source_direction=IN]"],
    ["Wise OUT stored as D", "D", "WISE:T1 Customer [source_direction=OUT]"],
  ];

  it.each(contradictions)("holds %s and writes nothing", async (_label, type, description) => {
    const { client, patchCalls } = makeClient({ getById: path => path === "/transactions/40" ? row(type, description) : undefined });
    await expect(new TransactionsApi(client).confirm(40, accountDist, { autoFixClientsId: false })).rejects.toMatchObject({
      message: expect.stringContaining("booked the wrong way round"), changed_fields: ["direction_type_conflict"],
      mutation_occurred: false, next_action: expect.stringContaining("import that statement again"),
    });
    expect(patchCalls).toEqual([]);
  });

  it.each(contradictions)("holds %s in a reviewed confirm", async (_label, type, description) => {
    const { client, patchCalls } = makeClient({ getById: path => path === "/transactions/40" ? row(type, description) : undefined });
    await expect(new TransactionsApi(client).confirm(40, accountDist, {
      expectedTransaction: snapshotBankTransaction(row(type, description)), expectedLinkedInvoices: {},
    })).rejects.toMatchObject({ changed_fields: ["direction_type_conflict"] });
    expect(patchCalls).toEqual([]);
  });

  it("holds an incoming row stored as C before it settles a matching sale invoice", async () => {
    const { client, patchCalls } = makeClient({ getById: path => path === "/transactions/40" ? row("C", camt("CRDT"))
      : path === "/sale_invoices/7" ? { id: 7, clients_id: 5, status: "CONFIRMED", payment_status: "NOT_PAID", gross_price: 500,
        base_gross_price: 500, cl_currencies_id: "EUR" } : undefined });
    await expect(new TransactionsApi(client).confirm(40, [{ related_table: "sale_invoices", related_id: 7, amount: 500 }]))
      .rejects.toMatchObject({ changed_fields: ["direction_type_conflict"] });
    expect(patchCalls).toEqual([]);
  });

  it("holds a legacy marker without dir= that verifies only with the other type", async () => {
    const entry = { bank_reference: "REF1", date: "2026-03-01", amount: 500, currency: "EUR", direction: "CRDT" };
    const description = `Payment\n[e-arveldaja-mcp:camt br=REF1 sig=${buildCamtEntrySignatureForParsedEntry(entry as never, "Payment", true)}]`;
    const confirmAs = (type: string) => {
      const { client, patchCalls } = makeClient({ getById: path => path === "/transactions/40" ? row(type, description) : undefined });
      return { patchCalls, result: new TransactionsApi(client).confirm(40, accountDist, { autoFixClientsId: false }) };
    };
    const asC = confirmAs("C");
    await expect(asC.result).rejects.toMatchObject({ category: "camt_marker_unverified", mutation_occurred: false });
    expect(asC.patchCalls).toEqual([]);
    const asD = confirmAs("D");
    await asD.result;
    expect(asD.patchCalls.map(c => c.path)).toEqual(["/transactions/40/register"]);
  });

  it.each([
    ["CAMT CRDT stored as D", "D", camt("CRDT")],
    ["CAMT DBIT stored as C", "C", camt("DBIT")],
    ["Wise IN stored as D", "D", "WISE:T1 Customer [source_direction=IN]"],
    ["an unsigned row", "C", "Payment"],
    ["a row read without a type", undefined, "WISE:T1 Customer [source_direction=IN]"],
  ])("registers %s", async (_label, type, description) => {
    const { client, patchCalls } = makeClient({ getById: path => path === "/transactions/40" ? row(type, description) : undefined });
    await new TransactionsApi(client).confirm(40, accountDist, { autoFixClientsId: false });
    expect(patchCalls.map(c => c.path)).toEqual(["/transactions/40/register"]);
  });
});

describe("TransactionsApi.confirm client auto-fix safety", () => {
  beforeEach(() => cache.invalidate());

  it("never writes clients_id null when the linked invoice has no client", async () => {
    const { client, patchCalls } = makeClient({
      getById: (path) => {
        if (path === "/transactions/50") return { id: 50, clients_id: null };
        if (path === "/purchase_invoices/88") return { id: 88, clients_id: null };
        if (path === "/purchase_invoices/89") return { id: 89, clients_id: 42 };
        return undefined;
      },
    });
    const api = new TransactionsApi(client);
    await api.confirm(50, [
      { related_table: "purchase_invoices", related_id: 88, amount: 10 },
      { related_table: "purchase_invoices", related_id: 89, amount: 15 },
    ]);
    expect(patchCalls.map(c => c.body)).not.toContainEqual({ clients_id: null });
    expect(patchCalls[0]).toEqual({ path: "/transactions/50", body: { clients_id: 42 } });
  });

  it("refuses instead of picking the first client when invoices belong to several clients", async () => {
    const { client, patchCalls } = makeClient({
      getById: (path) => {
        if (path === "/transactions/51") return { id: 51, clients_id: null };
        if (path === "/sale_invoices/77") return { id: 77, clients_id: 1 };
        if (path === "/sale_invoices/78") return { id: 78, clients_id: 2 };
        return undefined;
      },
    });
    const api = new TransactionsApi(client);
    const outcome = api.confirm(51, [
      { related_table: "sale_invoices", related_id: 77, amount: 10 },
      { related_table: "sale_invoices", related_id: 78, amount: 15 },
    ]);
    await expect(outcome).rejects.toBeInstanceOf(LinkedInvoiceClientsAmbiguousError);
    await expect(outcome).rejects.toMatchObject({ category: "linked_invoice_clients_ambiguous", invoice_clients_ids: [1, 2] });
    expect(patchCalls).toEqual([]);
  });
});

describe("TransactionsApi.confirm reads the live client before registering", () => {
  beforeEach(() => cache.invalidate());

  it("F3 refuses on the live client even when a stale per-id read is cached", async () => {
    const live = { id: 5, status: "PROJECT", clients_id: 42 as number | null };
    const { client, patchCalls } = makeClient({
      getById: (path) => {
        if (path === "/transactions/5") return { ...live };
        if (path === "/sale_invoices/9") return { id: 9, clients_id: 42 };
        return undefined;
      },
    });
    const api = new TransactionsApi(client);

    await api.get(5); // primes the per-id cache with client 42
    live.clients_id = 99; // operator changes the client in the UI

    await expect(api.confirm(5, [{ related_table: "sale_invoices", related_id: 9, amount: 100 }]))
      .rejects.toBeInstanceOf(LinkedInvoiceClientMismatchError);
    expect(patchCalls).toEqual([]);
  });

  it("F4 concurrent auto-fix confirms never register under another invocation's client", async () => {
    const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
    const live = { id: 5, status: "PROJECT", clients_id: null as number | null, cl_currencies_id: "EUR", amount: 1000 };
    const registered: Array<{ invoice: number; journalClient: number | null }> = [];
    const client = {
      cacheNamespace: "test",
      get: vi.fn(async (path: string) => {
        await sleep(2);
        if (path === "/transactions/5") return { ...live };
        if (path === "/sale_invoices/1") return { ...unpaid, id: 1, clients_id: 42 };
        if (path === "/sale_invoices/2") return { ...unpaid, id: 2, clients_id: 99 };
        return undefined;
      }),
      post: vi.fn(),
      patch: vi.fn(async (path: string, body: any) => {
        if (path.endsWith("/register")) {
          await sleep(20);
          if (live.status !== "PROJECT") throw new HttpError("not project", 400, "PATCH", path);
          live.status = "CONFIRMED";
          registered.push({ invoice: body[0].related_id, journalClient: live.clients_id });
          return { code: 200, messages: [] };
        }
        await sleep(5);
        if (live.status !== "PROJECT") throw new HttpError("not project", 400, "PATCH", path);
        live.clients_id = body.clients_id;
        return { code: 200, messages: [] };
      }),
      delete: vi.fn(),
    } as unknown as HttpClient;
    const api = new TransactionsApi(client);

    await Promise.allSettled([
      api.confirm(5, [{ related_table: "sale_invoices", related_id: 1, amount: 100 }]),
      api.confirm(5, [{ related_table: "sale_invoices", related_id: 2, amount: 100 }]),
    ]);

    expect(registered).toHaveLength(1);
    const invoiceClient = registered[0]!.invoice === 1 ? 42 : 99;
    expect(registered[0]!.journalClient).toBe(invoiceClient);
  });

  it("L4 a confirm queued behind a successful one refuses instead of registering again", async () => {
    const live = { id: 7, status: "PROJECT", clients_id: 42 as number | null };
    const registers: string[] = [];
    const { client } = makeClient({
      getById: (path) => {
        if (path === "/transactions/7") return { ...live };
        if (path === "/sale_invoices/9") return { id: 9, clients_id: 42 };
        return undefined;
      },
      patchHandler: ({ path }) => {
        if (path.endsWith("/register")) {
          registers.push(path);
          live.status = "CONFIRMED";
        }
        return { code: 200, messages: [] };
      },
    });
    const api = new TransactionsApi(client);
    const dist = [{ related_table: "sale_invoices", related_id: 9, amount: 100 }];

    const results = await Promise.allSettled([api.confirm(7, dist), api.confirm(7, dist), api.confirm(7)]);

    expect(registers).toEqual(["/transactions/7/register"]);
    expect(results.map(r => r.status)).toEqual(["fulfilled", "rejected", "rejected"]);
    for (const r of results.slice(1)) {
      expect(String((r as PromiseRejectedResult).reason)).toMatch(/CONFIRMED, not PROJECT/);
    }
  });

  it("registers a VOID transaction (invalidate -> confirm repair cycle) but refuses a CONFIRMED one", async () => {
    for (const status of ["VOID", "CONFIRMED"] as const) {
      const live = { id: 8, status: status as string, clients_id: 10 as number | null };
      const patches: string[] = [];
      const { client } = makeClient({
        getById: (path) => {
          if (path === "/transactions/8") return { ...live };
          if (path === "/sale_invoices/9") return { id: 9, clients_id: 20 };
          return undefined;
        },
        patchHandler: ({ path, body }) => {
          patches.push(path);
          if (path.endsWith("/register")) live.status = "CONFIRMED";
          else if (body && typeof body === "object" && "clients_id" in body) {
            live.clients_id = (body as { clients_id: number }).clients_id;
          }
          return { code: 200, messages: [] };
        },
      });
      const api = new TransactionsApi(client);
      const call = api.confirm(8, [{ related_table: "sale_invoices", related_id: 9, amount: 100 }], {
        reassignClientToInvoice: true,
      });
      if (status === "VOID") {
        await call;
        expect(patches).toContain("/transactions/8/register");
        expect(live.clients_id).toBe(20);
      } else {
        await expect(call).rejects.toThrow(/CONFIRMED, not PROJECT/);
        expect(patches).toEqual([]);
      }
    }
  });

  it("F4 refuses to register when the client read back after the auto-fix is not the one just written", async () => {
    let txReads = 0;
    const patchCalls: string[] = [];
    const client = {
      cacheNamespace: "test",
      get: vi.fn(async (path: string) => {
        if (path === "/transactions/6") {
          txReads++;
          // First read: no client. After our update: another writer set 99.
          return { id: 6, status: "PROJECT", clients_id: txReads <= 2 ? null : 99, cl_currencies_id: "EUR", amount: 1000 };
        }
        if (path === "/sale_invoices/1") return { ...unpaid, id: 1, clients_id: 42 };
        return undefined;
      }),
      post: vi.fn(),
      patch: vi.fn(async (path: string) => {
        patchCalls.push(path);
        return { code: 200, messages: [] };
      }),
      delete: vi.fn(),
    } as unknown as HttpClient;
    const api = new TransactionsApi(client);

    await expect(api.confirm(6, [{ related_table: "sale_invoices", related_id: 1, amount: 100 }]))
      .rejects.toMatchObject({ category: "transaction_material_drift", changed_fields: ["clients_id"],
        mutation_occurred: true, client_update: { from: null, to: 42 }, register_attempted: false, observed_status: "PROJECT" });
    expect(patchCalls).not.toContain("/transactions/6/register");
  });
});

describe("TransactionsApi.confirm equity guard on accounts rows (A2)", () => {
  beforeEach(() => cache.invalidate());
  const chart = [
    { id: 1020, name_est: "Pank", account_type_est: "Varad" },
    { id: 1360, name_est: "Arveldused aruandvate isikutega", account_type_est: "Varad" },
    { id: 2900, name_est: "Osakapital või aktsiakapital nimiväärtuses", account_type_est: "Omakapital" },
    { id: 2940, name_est: "Reserv", account_type_est: "Omakapital" },
    { id: 2950, name_est: "Sissemaksmata osakapital", account_type_est: "Omakapital" },
    { id: 2960, name_est: "Eelmiste perioodide jaotamata kasum (kahjum)", account_type_est: "Omakapital" },
    { id: 4000, name_est: "Kaubad", account_type_est: "Kulud" },
  ];
  const OUT = "WISE:TEST-OUT dividend [source_direction=OUT]";
  const IN = "WISE:TEST-IN capital [source_direction=IN]";
  function setup(description: string, extra: Record<string, unknown> = {}) {
    const { client, patchCalls } = makeClient({
      getById: path => ({ id: Number(path.split("/").pop()), status: path.startsWith("/transactions/") ? "PROJECT" : "CONFIRMED", clients_id: 7, date: "2026-06-12", cl_currencies_id: "EUR", description, ...extra }),
    });
    // Registered retained earnings 415.19.
    const context = {
      readonly: { getAccounts: vi.fn().mockResolvedValue(chart) },
      journals: {
        invalidateListCache: vi.fn(),
        listAllWithPostings: vi.fn().mockResolvedValue([{
          id: 1, effective_date: "2025-12-01", registered: true, is_deleted: false,
          postings: [{ accounts_id: 2960, type: "C", amount: 415.19 }, { accounts_id: 1020, type: "D", amount: 415.19 }],
        }]),
      },
    };
    const api = new TransactionsApi(client);
    api.setAccountDistributionGuard(createAccountDistributionGuard(context as unknown as ApiContext, createTestRuntimeSafetyContext()));
    const registered = () => patchCalls.filter(call => call.path === "/transactions/1/register");
    return { api, context, registered };
  }
  const row = (related_id: number, amount: number) => [{ related_table: "accounts", related_id, amount }];
  const refusalOf = async (attempt: Promise<unknown>): Promise<Record<string, unknown>> => {
    const failure = await attempt.then(() => undefined, (error: unknown) => error);
    if (!(failure instanceof ProtectedEquityDistributionError)) throw new Error("expected an equity refusal");
    return failure.refusal;
  };

  it("registers exactly one of two concurrent 300 EUR payouts on different rows against 415.19 (Astra rr1 A1)", async () => {
    const ledger: Array<Record<string, unknown>> = [{
      id: 1, effective_date: "2025-12-01", registered: true, is_deleted: false,
      postings: [{ accounts_id: 2960, type: "C", amount: 415.19 }, { accounts_id: 1020, type: "D", amount: 415.19 }],
    }];
    const { client, patchCalls } = makeClient({
      getById: (path: string) => ({ id: Number(path.split("/").pop()), status: "PROJECT", clients_id: 7, date: "2026-06-12", cl_currencies_id: "EUR", description: OUT }),
      patchHandler: async ({ path }) => {
        await new Promise(resolve => setTimeout(resolve, 5));
        ledger.push({
          id: 100 + ledger.length, effective_date: "2026-06-12", registered: true, is_deleted: false,
          postings: [{ accounts_id: 2960, type: "D", amount: 300 }, { accounts_id: 1020, type: "C", amount: 300 }],
          operations_id: Number(path.split("/")[2]),
        });
        return { code: 200, messages: [] };
      },
    });
    let arrived = 0;
    let bothArrived!: () => void;
    const barrier = new Promise<void>(resolve => { bothArrived = resolve; });
    const context = {
      readonly: { getAccounts: vi.fn().mockResolvedValue(chart) },
      journals: {
        invalidateListCache: vi.fn(),
        // Synchronized ledger reads: each waits for the other (or 50 ms).
        listAllWithPostings: vi.fn(async () => {
          if (++arrived === 2) bothArrived();
          await Promise.race([barrier, new Promise(resolve => setTimeout(resolve, 50))]);
          return ledger.map(journal => structuredClone(journal));
        }),
      },
    };
    const api = new TransactionsApi(client);
    api.setAccountDistributionGuard(createAccountDistributionGuard(context as unknown as ApiContext, createTestRuntimeSafetyContext()));
    const outcomes = await Promise.allSettled([api.confirm(1, row(2960, 300)), api.confirm(2, row(2960, 300))]);
    expect(outcomes.filter(outcome => outcome.status === "fulfilled")).toHaveLength(1);
    const rejected = outcomes.find((outcome): outcome is PromiseRejectedResult => outcome.status === "rejected")!;
    expect(rejected.reason).toBeInstanceOf(ProtectedEquityDistributionError);
    expect((rejected.reason as ProtectedEquityDistributionError).refusal).toMatchObject({ retained_earnings: { balance_after: -184.81 } });
    expect(patchCalls.filter(call => call.path.endsWith("/register"))).toHaveLength(1);
  });

  it("binds the invoice part of a mixed reserve allocation to the owner decision", async () => {
    const { api, registered } = setup(OUT, { amount: 200 });
    const mixed = (id: number) => [...row(2940, 100), { related_table: "purchase_invoices", related_id: id, amount: 100 }];
    const held = await refusalOf(api.confirm(1, mixed(500), { equityApproval: {} }));
    const approval = { equityReviewAcknowledged: true, exceptionHandle: held.equity_exception_handle as string };
    const changed = await refusalOf(api.confirm(1, mixed(501), { equityApproval: approval }));
    expect(changed.handle_error).toBe("equity_exception_mismatch");
    expect(registered()).toEqual([]);
    await api.confirm(1, mixed(501), { equityApproval: { ...approval, exceptionHandle: changed.equity_exception_handle as string } });
    expect(registered()).toHaveLength(1);
  });

  it("binds the resolved invoice client before auto-fixing a mixed reserve payment", async () => {
    let clientId = 7;
    const { client, patchCalls } = makeClient({
      getById: path => path.startsWith("/transactions/")
        ? { id: 1, status: "PROJECT", clients_id: null, description: OUT, date: "2026-06-12", amount: 200 }
        : { id: 500, clients_id: clientId },
    });
    const api = new TransactionsApi(client);
    api.setAccountDistributionGuard(createAccountDistributionGuard(setup(OUT).context as unknown as ApiContext, createTestRuntimeSafetyContext()));
    const mixed = [...row(2940, 100), { related_table: "purchase_invoices", related_id: 500, amount: 100 }];
    const held = await refusalOf(api.confirm(1, mixed, { equityApproval: {} }));
    clientId = 8;
    const approval = { equityReviewAcknowledged: true, exceptionHandle: held.equity_exception_handle as string };
    expect(await refusalOf(api.confirm(1, mixed, { equityApproval: approval }))).toMatchObject({ handle_error: "equity_exception_mismatch" });
    expect(patchCalls).toEqual([]);
  });

  it("holds an outgoing bank payment allocated directly to reserves", async () => {
    const { api, registered } = setup(OUT);
    expect(await refusalOf(api.confirm(1, row(2940, 100)))).toMatchObject({ category: "reserve_payout_requires_review" });
    expect(registered()).toEqual([]);
    const held = await refusalOf(api.confirm(1, row(2940, 100), { equityApproval: { equityReviewAcknowledged: true } }));
    expect(held.equity_exception_handle).toBeTruthy();
    await api.confirm(1, row(2940, 100), { equityApproval: { equityReviewAcknowledged: true, exceptionHandle: held.equity_exception_handle as string } });
    expect(registered()).toHaveLength(1);
  });

  it("refuses an outgoing 500 EUR row to 2960 against 415.19 (-84.81) and registers nothing", async () => {
    const { api, registered } = setup(OUT);
    const failure = await api.confirm(1, row(2960, 500)).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ProtectedEquityDistributionError);
    expect((failure as ProtectedEquityDistributionError).refusal).toMatchObject({
      category: "dividend_exceeds_retained_earnings", retained_earnings: { balance_after: -84.81 },
    });
    expect(registered()).toEqual([]);
  });

  it("registers the same row with the owner's acknowledgement and reports the shortfall", async () => {
    const { api, registered } = setup(OUT);
    const warnings: string[] = [];
    // confirm_transaction passes an approval on every accounts-row confirm, so the refusal carries a handle.
    const exceptionHandle = (await refusalOf(api.confirm(1, row(2960, 500), { equityApproval: {} }))).equity_exception_handle as string;
    await api.confirm(1, row(2960, 500), {
      equityApproval: { dividendOverLimitAcknowledged: true, exceptionHandle, onAccepted: accepted => warnings.push(...accepted.warnings) },
    });
    expect(registered()).toHaveLength(1);
    expect(warnings.join(" ")).toContain("84.81");
  });

  it("refuses the acknowledgement without the handle from the refusal (A3)", async () => {
    const { api, registered } = setup(OUT);
    const failure = await refusalOf(api.confirm(1, row(2960, 500), { equityApproval: { dividendOverLimitAcknowledged: true } }));
    expect(failure).toMatchObject({ category: "dividend_exceeds_retained_earnings", exception_detail: expect.stringContaining("flag alone") });
    const other = await refusalOf(api.confirm(1, row(2960, 600), {
      equityApproval: { dividendOverLimitAcknowledged: true, exceptionHandle: failure.equity_exception_handle as string },
    }));
    expect(other).toMatchObject({ handle_error: "equity_exception_mismatch" });
    expect(registered()).toEqual([]);
  });

  it("issues no equity_exception_handle to a caller that cannot return it (Fable A4)", async () => {
    const { api, registered } = setup(OUT);
    const runtime = createTestRuntimeSafetyContext();
    const context = {
      readonly: { getAccounts: vi.fn().mockResolvedValue(chart) },
      journals: { invalidateListCache: vi.fn(), listAllWithPostings: vi.fn().mockResolvedValue([]) },
    };
    const issued = vi.spyOn(runtime.planStore, "issue");
    api.setAccountDistributionGuard(createAccountDistributionGuard(context as unknown as ApiContext, runtime));
    const automatic = await refusalOf(api.confirm(1, row(2960, 500)));
    expect(automatic).toMatchObject({ category: "dividend_exceeds_retained_earnings" });
    expect(automatic).not.toHaveProperty("equity_exception_handle");
    expect(issued).not.toHaveBeenCalled();
    const surfaced = await refusalOf(api.confirm(1, row(2960, 500), { equityApproval: {} }));
    expect(surfaced.equity_exception_handle).toEqual(expect.any(String));
    expect(registered()).toEqual([]);
  });

  it("holds a negative 2960 row on a row of unknown direction like a payout (Fable A2)", async () => {
    const { api, registered } = setup("legacy unsigned row");
    const failure = await refusalOf(api.confirm(1, [
      { related_table: "accounts", related_id: 4000, amount: 1500 }, { related_table: "accounts", related_id: 2960, amount: -500 },
    ]));
    expect(failure).toMatchObject({
      category: "dividend_exceeds_retained_earnings",
      bank_distribution: { amount: 500, direction: "unknown" },
      retained_earnings: { balance_after: -84.81 },
    });
    expect(registered()).toEqual([]);
  });

  it("treats a row without a direction marker as money out", async () => {
    const { api, registered } = setup("Payment");
    await expect(api.confirm(1, row(2960, 500))).rejects.toBeInstanceOf(ProtectedEquityDistributionError);
    expect(registered()).toEqual([]);
  });

  it("refuses incoming 2500 to unpaid share capital until confirmed", async () => {
    const { api, registered } = setup(IN);
    const failure = await api.confirm(1, row(2950, 2500), { equityApproval: {} }).catch((error: unknown) => error);
    expect((failure as ProtectedEquityDistributionError).refusal).toMatchObject({ category: "share_capital_change_requires_confirmation" });
    expect(registered()).toEqual([]);
    const exceptionHandle = (failure as ProtectedEquityDistributionError).refusal.equity_exception_handle as string;
    await api.confirm(1, row(2950, 2500), { equityApproval: { shareCapitalChangeConfirmed: true, exceptionHandle } });
    expect(registered()).toHaveLength(1);
  });

  it("refuses a negative (storno) 500 row to 2960 on an incoming transaction like an outgoing payout (Astra full2 A1)", async () => {
    const { api, registered } = setup(IN);
    const failure = await refusalOf(api.confirm(1, row(2960, -500)));
    expect(failure).toMatchObject({ category: "dividend_exceeds_retained_earnings", retained_earnings: { balance_after: -84.81 } });
    expect(registered()).toEqual([]);
  });

  it("registers an incoming allocation 2960 -300 / 2970 +500 that raises retained earnings by 200 (Astra full2 verify A1)", async () => {
    const { api, context, registered } = setup(IN);
    await api.confirm(1, [...row(2960, -300), ...row(2970, 500)]);
    expect(registered()).toHaveLength(1);
    expect(context.journals.listAllWithPostings).not.toHaveBeenCalled();
  });

  it("holds an incoming allocation 2960 -600 / 2970 +100 that lowers retained earnings by 500 (-84.81)", async () => {
    const { api, registered } = setup(IN);
    const failure = await refusalOf(api.confirm(1, [...row(2960, -600), ...row(2970, 100)]));
    expect(failure).toMatchObject({ category: "dividend_exceeds_retained_earnings", retained_earnings: { balance_after: -84.81 } });
    expect(registered()).toEqual([]);
  });

  it("registers incoming 100 to 2960 without a ledger scan", async () => {
    const { api, context, registered } = setup(IN);
    await api.confirm(1, row(2960, 100));
    expect(registered()).toHaveLength(1);
    expect(context.journals.listAllWithPostings).not.toHaveBeenCalled();
  });

  it("reads nothing for rows on expense or asset accounts", async () => {
    const { api, context, registered } = setup(OUT);
    await api.confirm(1, [...row(4000, 10), ...row(1360, 5)]);
    expect(registered()).toHaveLength(1);
    expect(context.journals.listAllWithPostings).not.toHaveBeenCalled();
    expect(context.journals.invalidateListCache).not.toHaveBeenCalled();
  });

  it("guards a reviewed confirm on its snapshot before any read or write", async () => {
    const { api, registered } = setup("unused");
    const snapshot = { description: OUT, date: "2026-06-12", cl_currencies_id: "EUR" } as unknown as BankTransactionMaterialSnapshot;
    await expect(api.confirm(1, row(2960, 500), { expectedTransaction: snapshot })).rejects.toBeInstanceOf(ProtectedEquityDistributionError);
    expect(registered()).toEqual([]);
  });

  it("holds a foreign-currency payout to 2960 as unverified", async () => {
    const { api, registered } = setup(OUT, { cl_currencies_id: "USD" });
    const failure = await api.confirm(1, row(2960, 10)).catch((error: unknown) => error);
    expect((failure as ProtectedEquityDistributionError).refusal).toMatchObject({ category: "dividend_capacity_check_unavailable" });
    expect(registered()).toEqual([]);
  });
});
