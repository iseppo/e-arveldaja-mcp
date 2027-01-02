import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBankReconciliationOperations } from "./operations.js";
import { computeExactMatchProjection } from "./duplicate-policy.js";
import type { PurchaseInvoice, SaleInvoice } from "../../types/api.js";
import { ReconciliationOperationFailedError } from "./executor.js";
import { renderExactMatchCompact, renderExactMatchPayload, renderSuggestPayload } from "./presenter.js";
import { MutationIndeterminateError } from "../../mutation-outcome.js";
import { createTestRuntimeSafetyContext } from "../../__fixtures__/runtime-safety.js";
import { wiseEcbFetch } from "../../__fixtures__/wise-ecb.js";
import { withSignedCamtMarker } from "../../__fixtures__/camt-marker.js";
import { buildCamtDescriptionWithMetadata } from "../../camt/duplicate-identity.js";

// The typed reconciliation operations are exercised through narrow api/plan
// ports — NOT a mock McpServer. This pins prepare (zero mutations, issue plan)
// → execute (consume plan) and the execution-safety gates: plan consume-once,
// plan_handle required, partial/indeterminate results, and audit truth.

const { mockedLogAudit } = vi.hoisted(() => ({ mockedLogAudit: vi.fn() }));
vi.mock("../../audit-log.js", () => ({ logAudit: mockedLogAudit }));
vi.mock("../../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));

// One PROJECT transaction that exactly matches one open sale invoice:
// exact_amount (40) + ref_number (40) + client_id (15) = 95 >= 90.
const matchingTx = () => ({
  id: 1, status: "PROJECT", is_deleted: false, type: "D",
  amount: 100, base_amount: 100, ref_number: "REF1", clients_id: 42,
  date: "2026-01-10", accounts_dimensions_id: 9, accounts_id: 1020, cl_currencies_id: "EUR",
});
const matchingSale = () => ({
  id: 501, number: "INV-1", clients_id: 42, gross_price: 100, base_gross_price: 100,
  bank_ref_number: "REF1", payment_status: "NOT_PAID", status: "CONFIRMED", client_name: "Acme",
  cl_currencies_id: "EUR", sale_invoice_type: "INVOICE",
});

function setup(overrides: Record<string, unknown> = {}) {
  const confirm = vi.fn().mockResolvedValue({});
  const api = {
    transactions: {
      invalidateListCache: vi.fn(),
      listAll: vi.fn().mockResolvedValue([matchingTx()]),
      get: vi.fn().mockResolvedValue(matchingTx()),
      update: vi.fn().mockResolvedValue({}),
      confirm,
      delete: vi.fn().mockResolvedValue({}),
    },
    saleInvoices: { invalidateListCache: vi.fn(), listAll: vi.fn().mockResolvedValue([matchingSale()]) },
    purchaseInvoices: { invalidateListCache: vi.fn(), listAll: vi.fn().mockResolvedValue([]) },
    journals: { invalidateListCache: vi.fn(), listAllWithPostings: vi.fn().mockResolvedValue([]) },
    clients: { findByName: vi.fn().mockResolvedValue([]), listAllCached: vi.fn(async () => []) },
    readonly: {
      getBankAccounts: vi.fn().mockResolvedValue([]),
      getAccountDimensions: vi.fn().mockResolvedValue([]),
      getInvoiceInfo: vi.fn().mockResolvedValue({ invoice_company_name: "Test OÜ" }),
    },
    ...overrides,
  } as any;
  for (const resource of [api.saleInvoices, api.purchaseInvoices]) {
    resource.get ??= vi.fn(async (id: number) => (await resource.listAll()).find((row: any) => row.id === id));
  }
  const originalUpdate = api.transactions.update.getMockImplementation();
  const clientUpdates = new Map<number, number>();
  const originalGet = api.transactions.get.getMockImplementation();
  api.transactions.get.mockImplementation(async (id: number) => {
    const row = await originalGet(id);
    return clientUpdates.has(id) ? {...row, clients_id: clientUpdates.get(id)} : row;
  });
  api.transactions.update.mockImplementation(async (id: number, body: any) => {
    const result = await originalUpdate(id, body);
    if (body.clients_id != null) clientUpdates.set(id, body.clients_id);
    return result;
  });
  const runtimeSafetyContext = createTestRuntimeSafetyContext();
  const operations = createBankReconciliationOperations(api, runtimeSafetyContext);
  return { api, operations, confirm, runtimeSafetyContext };
}

it("keeps the earlier sale invoice on a tie even when the future invoice is only two days away", async () => {
  const earlier = { ...matchingSale(), create_date: "2025-12-12" };
  const later = { ...matchingSale(), id: 502, number: "INV-2", create_date: "2026-01-12" };
  const row = withSignedCamtMarker(matchingTx(), "CRDT");
  const { operations } = setup({
    transactions: { invalidateListCache: vi.fn(), listAll: vi.fn().mockResolvedValue([row]), get: vi.fn().mockResolvedValue(row), update: vi.fn(), withConfirmLock: async (_key: unknown, run: () => Promise<unknown>) => run(), confirm: vi.fn() },
    saleInvoices: { invalidateListCache: vi.fn(), listAll: vi.fn().mockResolvedValue([later, earlier]) },
  });
  const outcome = await operations.suggestMatches({ minConfidence: undefined, blockOnDuplicate: undefined });
  expect(outcome.ok && outcome.value.matches[0]?.best_match.id).toBe(earlier.id);
  expect(outcome.ok && outcome.value.matches[0]?.manual_review_required).toContain("2 invoices score equally");
});

it("suggests no ready distribution for a sale credit note and says why", async () => {
  const { operations, api } = setup();
  const suggest = async () => {
    const outcome = await operations.suggestMatches({ minConfidence: undefined, blockOnDuplicate: undefined });
    if (!outcome.ok) throw new Error("suggest failed");
    return outcome.value.matches[0]!;
  };
  expect((await suggest()).distribution).toMatchObject({ related_id: 501 });
  api.saleInvoices.listAll.mockResolvedValue([{ ...matchingSale(), sale_invoice_type: "CREDIT_INVOICE" }]);
  const held = await suggest();
  expect(held.best_match.id).toBe(501);
  expect(held.distribution).toBeUndefined();
  expect(held.manual_review_required).toContain("sale_invoice #501 is a credit note");
});

it("rechecks a paid sales invoice named by the payment before executing its earlier approval", async () => {
  const { api, operations, confirm } = setup();
  const row = withSignedCamtMarker({ ...matchingTx(), description: "Arve nr A-27" }, "CRDT");
  api.transactions.listAll.mockResolvedValue([row]);
  api.transactions.get.mockResolvedValue(row);
  const { id, ...invoice } = matchingSale();
  // A voided A-27 at preview does not hold (an unknown A-27 would, Astra D1); the paid one appearing later does.
  api.saleInvoices.listAll.mockResolvedValue([{ ...invoice, id }, { ...invoice, id: id + 2, number: "A-27", status: "VOID" }]);
  const args = { minConfidence: 90, blockOnDuplicate: undefined };
  const preview = await operations.prepareExactConfirm(args);
  expect(preview.ok && preview.value.projection.confirms.map(item => item.invoiceId)).toEqual([id]);
  if (!preview.ok) throw new Error("prepare failed");

  api.saleInvoices.listAll.mockResolvedValue([
    { ...invoice, id },
    { ...invoice, id: id + 1, number: undefined, number_prefix: "A-", number_suffix: "27", payment_status: "PAID" },
  ]);
  const suggest = await operations.suggestMatches(args);
  expect(suggest.ok && suggest.value.matches).toEqual([]);
  await expect(operations.executeExactConfirm({ ...args, planHandle: preview.value.planHandle }))
    .rejects.toMatchObject({ failure: { category: "plan_drift" } });
  expect(api.transactions.update).not.toHaveBeenCalled();
  expect(confirm).not.toHaveBeenCalled();
});

describe("exact-confirm invoice detail reads", () => {
  const base = { minConfidence: undefined, blockOnDuplicate: undefined };
  const payable = { id: 8001, number: "P-PAY", clients_id: 42, gross_price: 100, base_gross_price: 100, bank_ref_number: "REF9", payment_status: "NOT_PAID", status: "CONFIRMED", cl_currencies_id: "EUR" };
  const paid = { ...payable, id: 7003, number: "P-99", clients_id: 77, gross_price: 10, base_gross_price: 10, payment_status: "PAID", bank_ref_number: null };
  const competitor = { ...paid, notes: "Ostukorvi/tellimuse nr: CART-778899" };
  const credit = { ...matchingSale(), notes: null, payment_status: "PAID", sale_invoice_type: "CREDIT-INVOICE" };
  function payment(purchases: readonly unknown[], description = "Tellimus CART-778899") {
    const { api, operations } = setup();
    const row = withSignedCamtMarker({ ...matchingTx(), ref_number: "REF9", description }, "DBIT");
    api.transactions.listAll.mockResolvedValue([row]);
    api.transactions.get.mockResolvedValue(row);
    api.saleInvoices.listAll.mockResolvedValue([credit]);
    api.purchaseInvoices.listAll.mockResolvedValue(purchases);
    return { api, operations, row };
  }

  it("reads only the target at preview and execute with 400 paid purchases and a visible order number", async () => {
    const history = Array.from({ length: 400 }, (_, i) => ({ ...paid, id: 7000 + i, number: `P-${i}`, notes: `Order #${100000 + i}` }));
    const { api, operations } = payment([...history, payable]);
    const preview = await operations.prepareExactConfirm(base);
    if (!preview.ok) throw new Error("prepare failed");
    expect(preview.value.projection.confirms.map(item => item.invoiceId)).toEqual([8001]);
    expect(api.purchaseInvoices.get.mock.calls).toEqual([[8001]]);
    await operations.executeExactConfirm({ ...base, planHandle: preview.value.planHandle });
    expect(api.transactions.confirm).toHaveBeenCalledTimes(1);
    expect(api.purchaseInvoices.get.mock.calls).toEqual([[8001], [8001], [8001]]); // preview, execute, pre-write recheck
    expect(api.saleInvoices.get).not.toHaveBeenCalled();
  });

  it.each([
    ["on the list", [competitor], []],
    ["in detail after missing notes", [paid, payable], [[7003], [8001]]],
    ["in detail after undefined notes", [{ ...paid, notes: undefined }], [[7003]]],
  ] as const)("holds when the paid purchase names the cart %s", async (_, rows, gets) => {
    const { operations, api } = payment(rows);
    api.purchaseInvoices.get.mockImplementation(async (id: number) => id === paid.id ? competitor : payable);
    const dry = await operations.prepareExactConfirm(base);
    expect(dry.ok && dry.value.projection).toMatchObject({ confirms: [], skipped: [{ transaction_id: 1, reason: expect.stringContaining("7003") }] });
    expect(api.purchaseInvoices.get.mock.calls).toEqual(gets);
    expect(api.saleInvoices.get).not.toHaveBeenCalled();
  });

  it("stops if missing notes cannot be read, even without a match", async () => {
    const { operations, api } = payment([paid]);
    api.purchaseInvoices.get.mockRejectedValue(new Error("unavailable"));
    await expect(operations.prepareExactConfirm(base)).rejects.toThrow("unavailable");
  });

  it("accepts null notes but rejects approval when the fresh list names the cart", async () => {
    const { operations, api } = payment([{ ...paid, notes: null }, payable]);
    const dry = await operations.prepareExactConfirm(base);
    if (!dry.ok || dry.value.projection.confirms[0]?.invoiceId !== 8001) throw new Error("expected an approvable match");
    api.purchaseInvoices.listAll.mockResolvedValue([competitor, payable]);
    await expect(operations.executeExactConfirm({ ...base, planHandle: dry.value.planHandle })).rejects.toMatchObject({ failure: { category: "plan_drift" } });
    expect(api.purchaseInvoices.get.mock.calls).toEqual([[8001], [8001]]);
    expect(api.transactions.update).not.toHaveBeenCalled();
    expect(api.transactions.confirm).not.toHaveBeenCalled();
  });

  it.each([
    ["PAID", "CONFIRMED", "Payment"], ["PAID", "CONFIRMED", "Arve nr P-99"], ["PAID", "CONFIRMED", "Tellimus CART-778899"],
    ["NOT_PAID", "PROJECT", "Payment"], ["PARTIALLY_PAID", "CONFIRMED", "Payment"], ["UNKNOWN", "CONFIRMED", "Payment"],
  ])("agrees with full details for %s %s %s", async (payment_status, status, description) => {
    const listed = { ...competitor, payment_status, status, cl_currencies_id: "USD", currency_rate: 1.2, gross_price: 120, base_gross_price: 100 };
    const arrays = { items: [{ custom_title: "Item", products_id: 1, amount: 1 }], transactions: [12], settlements: [34], journals: [56] };
    const all = [{ ...listed, ...arrays }, payable] as PurchaseInvoice[];
    const { operations, api, row } = payment([listed, payable], description);
    api.purchaseInvoices.get.mockImplementation(async (id: number) => all.find(inv => inv.id === id));
    const full = computeExactMatchProjection([row], [], all.filter(inv => inv.payment_status !== "PAID" && inv.status === "CONFIRMED"), 90, all, [{ ...credit, ...arrays } as SaleInvoice]);
    const dry = await operations.prepareExactConfirm(base);
    expect(dry.ok && dry.value.projection).toEqual(full);
    expect(api.purchaseInvoices.get.mock.calls).toEqual(payment_status === "PAID" ? [[8001]] : [[7003], [8001]]);
  });
});

// --- transaction_ids: limit a run to named bank rows (live 2026-12-14 R1) -----
describe("transaction_ids limit", () => {
  // Two independent exact matches: tx 1 → sale 501, tx 2 → sale 502.
  function setupTwo() {
    const second = { ...matchingTx(), id: 2, amount: 250, base_amount: 250, ref_number: "REF2" };
    const rows = [matchingTx(), second];
    const sales = [matchingSale(), { ...matchingSale(), id: 502, number: "INV-2", gross_price: 250, base_gross_price: 250, bank_ref_number: "REF2" }];
    return setup({
      transactions: {
        invalidateListCache: vi.fn(),
        listAll: vi.fn().mockResolvedValue(rows),
        get: vi.fn(async (id: number) => rows.find(row => row.id === id)),
        update: vi.fn().mockResolvedValue({}),
        withConfirmLock: async (_key: unknown, run: () => Promise<unknown>) => run(), confirm: vi.fn().mockResolvedValue({}),
        delete: vi.fn().mockResolvedValue({}),
      },
      saleInvoices: { invalidateListCache: vi.fn(), listAll: vi.fn().mockResolvedValue(sales) },
    });
  }
  const base = { minConfidence: undefined, blockOnDuplicate: undefined };

  it("plans and confirms only the listed rows and reports ids that are not pending", async () => {
    const { api, operations } = setupTwo();
    const all = await operations.prepareExactConfirm(base);
    expect(all.ok && all.value.projection.confirms.map(row => row.transactionId)).toEqual([1, 2]);

    const dry = await operations.prepareExactConfirm({ ...base, transactionIds: [2, 999] });
    if (!dry.ok) throw new Error("prepare failed");
    expect(dry.value.projection.confirms.map(row => row.transactionId)).toEqual([2]);
    expect(dry.value.projection.skipped).toEqual([{ transaction_id: 999, reason: expect.stringMatching(/^transaction_not_pending: transaction 999 /) }]);
    expect(dry.value.projection.totalUnconfirmed).toBe(1);
    const compact = renderExactMatchCompact({ mode: "DRY_RUN", projection: dry.value.projection, planHandle: dry.value.planHandle, transactionIds: [2, 999] });
    expect(compact.summary.next_action?.args).toMatchObject({ mode: "execute_auto_confirm", transaction_ids: [2, 999] });
    expect(compact.summary.warnings).toContainEqual(expect.objectContaining({ item_id: "999", code: "transaction_not_pending" }));

    const outcome = await operations.executeExactConfirm({ ...base, transactionIds: [999, 2], planHandle: dry.value.planHandle });
    expect(outcome.ok).toBe(true);
    expect(api.transactions.confirm).toHaveBeenCalledTimes(1);
    expect(api.transactions.confirm.mock.calls[0][0]).toBe(2);
  });

  it("refuses execute as plan drift when the list changes or is dropped", async () => {
    const { api, operations } = setupTwo();
    for (const changed of [[1, 2], undefined]) {
      const dry = await operations.prepareExactConfirm({ ...base, transactionIds: [2] });
      if (!dry.ok) throw new Error("prepare failed");
      await expect(operations.executeExactConfirm({ ...base, transactionIds: changed, planHandle: dry.value.planHandle }))
        .rejects.toMatchObject({ failure: { category: "plan_drift" } });
    }
    expect(api.transactions.confirm).not.toHaveBeenCalled();
  });

  it("suggests only for the listed rows", async () => {
    const { operations } = setupTwo();
    const outcome = await operations.suggestMatches({ ...base, transactionIds: [1, 7] });
    if (!outcome.ok) throw new Error("suggest failed");
    expect(outcome.value.matches.map(row => row.transaction_id)).toEqual([1]);
    expect(outcome.value.totalUnconfirmed).toBe(1);
    expect(outcome.value.notPendingTransactionIds).toEqual([7]);
    expect(renderSuggestPayload(outcome.value).not_pending_transaction_ids).toEqual([7]);
  });
});

// --- Third-party payer (EIS case, verified live) ------------------------------
// Rahandusministeerium (2309260) paid an invoice that belongs to EIS (2327264).
// exact_amount (40) + ref_number (40) = 80 and no client_id points, so 80 is the
// threshold at which the row reaches the exact-confirm set at all.
const THIRD_PARTY_THRESHOLD = 80;
const PAYER_CLIENTS_ID = 2309260;
const INVOICE_CLIENTS_ID = 2327264;

const thirdPartyTx = () => ({
  id: 1210, status: "PROJECT", is_deleted: false, type: "D",
  amount: 1488.0, base_amount: 1488.0, ref_number: "REF-1488",
  clients_id: PAYER_CLIENTS_ID, date: "2026-09-10", accounts_dimensions_id: 9, cl_currencies_id: "EUR",
});
const thirdPartySale = () => ({
  id: 501, number: "ARV-501", clients_id: INVOICE_CLIENTS_ID, gross_price: 1488.0,
  base_gross_price: 1488.0, bank_ref_number: "REF-1488",
  payment_status: "NOT_PAID", status: "CONFIRMED", client_name: "EIS", cl_currencies_id: "EUR",
});

function setupThirdPartyPayer() {
  return setup({
    transactions: {
      invalidateListCache: vi.fn(),
      listAll: vi.fn().mockResolvedValue([thirdPartyTx()]),
      get: vi.fn().mockResolvedValue(thirdPartyTx()),
      update: vi.fn().mockResolvedValue({}),
      withConfirmLock: async (_key: unknown, run: () => Promise<unknown>) => run(), confirm: vi.fn().mockResolvedValue({}),
      delete: vi.fn().mockResolvedValue({}),
    },
    saleInvoices: { invalidateListCache: vi.fn(), listAll: vi.fn().mockResolvedValue([thirdPartySale()]) },
  });
}

// --- Post-confirm ledger check -----------------------------------------------
// The register call returns no journal id and copies journal.clients_id from the
// TRANSACTION, so the invariant can only be asserted by re-reading the ledger.

const LEDGER_TX_ID = 1;
const BANK_ACCOUNT_ID = 1020;
const BANK_DIMENSION_ID = 9;
const RECEIVABLE_ACCOUNT_ID = 1210;

const registrationJournal = (clientsId: number, txId: number = LEDGER_TX_ID) => ({
  id: 28013080 + txId,
  operation_type: "TRANSACTION",
  operations_id: txId,
  clients_id: clientsId,
  registered: true,
  is_deleted: false,
  postings: [
    { accounts_id: BANK_ACCOUNT_ID, accounts_dimensions_id: BANK_DIMENSION_ID, type: "D", amount: 100, is_deleted: false },
    { accounts_id: RECEIVABLE_ACCOUNT_ID, type: "C", amount: 100, is_deleted: false },
  ],
});

/** A registered transaction as the ledger check re-reads it: the invoice link
 * and its EUR amount live on the items. */
const confirmedTxWithInvoiceItem = (txId: number, invoiceId: number) => ({
  ...matchingTx(),
  id: txId,
  ref_number:txId===1?"REF1":"REF2",
  status: "CONFIRMED",
  accounts_id: BANK_ACCOUNT_ID,
  accounts_dimensions_id: BANK_DIMENSION_ID,
  items: [{ relation_table: "sale_invoices", relation_id: invoiceId, amount: 100, base_amount: 100 }],
});

/** Exact-match setup whose confirmed transaction carries the invoice link the
 * ledger check reads, plus a controllable registration journal. */
function setupLedgerCheck(journalClientsId: number) {
  let confirmed = false;
  const confirm = vi.fn().mockImplementation(async () => {
    confirmed = true;
    return {};
  });
  return setup({
    transactions: {
      invalidateListCache: vi.fn(),
      listAll: vi.fn().mockResolvedValue([matchingTx()]),
      // Before the confirm the command's prepare() must still see a PROJECT row;
      // afterwards the ledger check reads the registered row and its items.
      get: vi.fn().mockImplementation(async () => (confirmed
        ? confirmedTxWithInvoiceItem(LEDGER_TX_ID, 501)
        : matchingTx())),
      update: vi.fn().mockResolvedValue({}),
      confirm,
      delete: vi.fn().mockResolvedValue({}),
    },
    saleInvoices: {
      invalidateListCache: vi.fn(),
      listAll: vi.fn().mockResolvedValue([matchingSale()]),
      get: vi.fn().mockResolvedValue({ ...matchingSale(), receivable_accounts_id: RECEIVABLE_ACCOUNT_ID }),
    },
    journals: { invalidateListCache: vi.fn(), listAllWithPostings: vi.fn().mockResolvedValue([registrationJournal(journalClientsId)]) },
  });
}

/** Two confirmable matches; the first transaction's invoice read rejects so the
 * per-transaction scoping of the ledger check can be pinned. */
function setupTwoTxLedgerCheck() {
  // Tracked per id: each confirm command's prepare() must still see ITS OWN row
  // as PROJECT, so a single shared flag would drift the second command.
  const confirmedIds = new Set<number>();
  const secondTx = () => ({ ...matchingTx(), id: 2, ref_number: "REF2" });
  const secondSale = () => ({ ...matchingSale(), id: 502, number: "INV-2", bank_ref_number: "REF2" });
  return setup({
    transactions: {
      invalidateListCache: vi.fn(),
      listAll: vi.fn().mockResolvedValue([matchingTx(), secondTx()]),
      get: vi.fn().mockImplementation(async (id: number) => (confirmedIds.has(id)
        ? confirmedTxWithInvoiceItem(id, id === LEDGER_TX_ID ? 501 : 502)
        : (id === LEDGER_TX_ID ? matchingTx() : secondTx()))),
      update: vi.fn().mockResolvedValue({}),
      withConfirmLock: async (_key: unknown, run: () => Promise<unknown>) => run(), confirm: vi.fn().mockImplementation(async (id: number) => {
        confirmedIds.add(id);
        return {};
      }),
      delete: vi.fn().mockResolvedValue({}),
    },
    saleInvoices: {
      invalidateListCache: vi.fn(),
      listAll: vi.fn().mockResolvedValue([matchingSale(), secondSale()]),
      get: vi.fn().mockImplementation(async (id: number) => {
        if (id === 501 && confirmedIds.has(1)) throw new Error("invoice read failed");
        if (id === 501) return {...matchingSale(), receivable_accounts_id: RECEIVABLE_ACCOUNT_ID};
        return { ...secondSale(), receivable_accounts_id: RECEIVABLE_ACCOUNT_ID };
      }),
    },
    journals: {
      invalidateListCache: vi.fn(),
      listAllWithPostings: vi.fn().mockResolvedValue([registrationJournal(42, 1), registrationJournal(42, 2)]),
    },
  });
}

describe("BankReconciliationOperations", () => {
  beforeEach(() => mockedLogAudit.mockClear());

  it("suggestMatches surfaces the best match with ZERO mutations", async () => {
    const { api, operations } = setup();
    const outcome = await operations.suggestMatches({ minConfidence: 50, blockOnDuplicate: undefined });
    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.value.matched).toBe(1);
      expect(outcome.value.matches).toHaveLength(1);
    }
    expect(api.transactions.confirm).not.toHaveBeenCalled();
    expect(api.transactions.update).not.toHaveBeenCalled();
    expect(mockedLogAudit).not.toHaveBeenCalled();
  });

  it("prepareExactConfirm projects one confirm + a plan handle with ZERO mutations", async () => {
    const { api, operations } = setup();
    const outcome = await operations.prepareExactConfirm({ minConfidence: 90, blockOnDuplicate: undefined });
    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.value.projection.confirms).toHaveLength(1);
      expect(typeof outcome.value.planHandle).toBe("string");
    }
    expect(api.transactions.confirm).not.toHaveBeenCalled();
    expect(mockedLogAudit).not.toHaveBeenCalled();
  });

  it("prepareInterAccount mints a plan handle by default but not with mintPlanHandles:false", async () => {
    const { operations, runtimeSafetyContext } = setup({
      journals: { invalidateListCache: vi.fn(), listAll: vi.fn().mockResolvedValue([]), listAllWithPostings: vi.fn().mockResolvedValue([]) },
    });
    const before = runtimeSafetyContext.planStore.activeCount;
    const minted = await operations.prepareInterAccount({ maxDateGap: undefined, targetAccountsDimensionsId: undefined });
    expect(minted.ok && typeof minted.value.planHandle).toBe("string");
    expect(runtimeSafetyContext.planStore.activeCount).toBe(before + 1);

    const preview = await operations.prepareInterAccount({ maxDateGap: undefined, targetAccountsDimensionsId: undefined, mintPlanHandles: false });
    expect(preview.ok).toBe(true);
    if (preview.ok) expect(preview.value.planHandle).toBeUndefined();
    expect(runtimeSafetyContext.planStore.activeCount).toBe(before + 1);
  });

  it("executeExactConfirm consumes the reviewed plan, confirms once, and audits it", async () => {
    const { api, operations } = setup();
    const dry = await operations.prepareExactConfirm({ minConfidence: 90, blockOnDuplicate: undefined });
    const planHandle = dry.ok ? dry.value.planHandle : undefined;

    const outcome = await operations.executeExactConfirm({ minConfidence: 90, blockOnDuplicate: undefined, planHandle });
    expect(outcome.ok).toBe(true);
    expect(api.transactions.confirm).toHaveBeenCalledTimes(1);
    expect(mockedLogAudit).toHaveBeenCalled();
  });

  it("refuses a changed duplicate policy even when the projected commands are identical", async () => {
    const { api, operations } = setup();
    const dry = await operations.prepareExactConfirm({ minConfidence: 90, blockOnDuplicate: true });
    if (!dry.ok) throw new Error("prepare failed");
    await expect(operations.executeExactConfirm({
      minConfidence: 90, blockOnDuplicate: false, planHandle: dry.value.planHandle,
    })).rejects.toMatchObject({ failure: { category: "plan_drift" } });
    expect(api.transactions.confirm).not.toHaveBeenCalled();
  });

  it("executeExactConfirm re-reads uncached before the gating projection and prepare hydrates transaction material", async () => {
    const { api, operations } = setup();
    const dry = await operations.prepareExactConfirm({ minConfidence: 90, blockOnDuplicate: undefined });
    const planHandle = dry.ok ? dry.value.planHandle : undefined;
    expect(api.transactions.invalidateListCache).toHaveBeenCalled();
    for (const resource of [api.transactions, api.saleInvoices, api.purchaseInvoices, api.journals]) resource.invalidateListCache.mockClear();

    const outcome = await operations.executeExactConfirm({ minConfidence: 90, blockOnDuplicate: undefined, planHandle });
    expect(outcome.ok).toBe(true);
    for (const resource of [api.transactions, api.saleInvoices, api.purchaseInvoices]) {
      expect(resource.invalidateListCache).toHaveBeenCalled();
      expect(resource.invalidateListCache.mock.invocationCallOrder[0]).toBeLessThan(resource.listAll.mock.invocationCallOrder.at(-1));
    }
    expect(api.journals.invalidateListCache).toHaveBeenCalledTimes(1);
    // The confirm command's own pre-mutation transaction read is uncached too.
    const lastInvalidate = api.transactions.invalidateListCache.mock.invocationCallOrder.at(-1);
    const lastGetBeforeConfirm = api.transactions.get.mock.invocationCallOrder
      .filter((order: number) => order < api.transactions.confirm.mock.invocationCallOrder[0]).at(-1);
    expect(lastInvalidate).toBeLessThan(lastGetBeforeConfirm);
    expect(lastInvalidate).toBeGreaterThan(api.transactions.listAll.mock.invocationCallOrder.at(-1));
  });

  it("executeInterAccount re-reads transactions and the journal guard snapshot uncached; prepare stays cached", async () => {
    const { api, operations } = setup({
      journals: { invalidateListCache: vi.fn(), listAll: vi.fn().mockResolvedValue([]), listAllWithPostings: vi.fn().mockResolvedValue([]) },
    });
    const prepared = await operations.prepareInterAccount({ maxDateGap: undefined, targetAccountsDimensionsId: undefined });
    const planHandle = prepared.ok ? prepared.value.planHandle : undefined;
    expect(api.transactions.invalidateListCache).toHaveBeenCalled();
    api.transactions.invalidateListCache.mockClear();
    expect(api.journals.invalidateListCache).not.toHaveBeenCalled();
    const listCallsBefore = api.transactions.listAll.mock.calls.length;

    await operations.executeInterAccount({ maxDateGap: undefined, targetAccountsDimensionsId: undefined, planHandle });
    expect(api.transactions.invalidateListCache).toHaveBeenCalledTimes(2);
    expect(api.journals.invalidateListCache).toHaveBeenCalledTimes(1);
    const invalidateOrder = api.transactions.invalidateListCache.mock.invocationCallOrder[0];
    expect(invalidateOrder).toBeLessThan(api.transactions.listAll.mock.invocationCallOrder[listCallsBefore]);
    expect(api.journals.invalidateListCache.mock.invocationCallOrder[0]).toBeLessThan(api.journals.listAll.mock.invocationCallOrder.at(-1));
  });

  it("executeExactConfirm refuses without a plan handle (a handle is not approval, but it is required)", async () => {
    const { api, operations } = setup();
    const outcome = await operations.executeExactConfirm({ minConfidence: 90, blockOnDuplicate: undefined, planHandle: undefined });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error.code).toBe("plan_handle_required");
    expect(api.transactions.confirm).not.toHaveBeenCalled();
  });

  it("burns the plan handle on consume: a replayed execute throws the typed store failure", async () => {
    const { operations } = setup();
    const dry = await operations.prepareExactConfirm({ minConfidence: 90, blockOnDuplicate: undefined });
    const planHandle = dry.ok ? dry.value.planHandle : undefined;

    const first = await operations.executeExactConfirm({ minConfidence: 90, blockOnDuplicate: undefined, planHandle });
    expect(first.ok).toBe(true);
    const replay = operations.executeExactConfirm({ minConfidence: 90, blockOnDuplicate: undefined, planHandle });
    await expect(replay).rejects.toBeInstanceOf(ReconciliationOperationFailedError);
    await replay.catch((error: unknown) => {
      const failure = (error as ReconciliationOperationFailedError).failure;
      expect(failure.kind).toBe("plan_store_error");
    });
  });

  it("routes a third-party payer to review instead of confirming it, and says so in the plan", async () => {
    const { api, operations, runtimeSafetyContext } = setupThirdPartyPayer();
    const dry = await operations.prepareExactConfirm({ minConfidence: THIRD_PARTY_THRESHOLD, blockOnDuplicate: undefined });
    expect(dry.ok).toBe(true);
    if (!dry.ok) return;

    expect(dry.value.projection.confirms).toEqual([]);
    expect(dry.value.projection.thirdPartyPayerReviews).toHaveLength(1);
    const review = dry.value.projection.thirdPartyPayerReviews[0]!;
    expect(review.reason).toBe("third_party_payer");
    expect(review.transaction_clients_id).toBe(PAYER_CLIENTS_ID);
    expect(review.invoice_clients_id).toBe(INVOICE_CLIENTS_ID);

    const plan = runtimeSafetyContext.planStore.inspect(dry.value.planHandle, "bank_reconciliation");
    expect(plan.reviews).toHaveLength(1);
    expect(plan.counts.third_party_payer_reviews).toBe(1);
    expect(plan.counts.would_confirm).toBe(0);
    expect(plan.commands).toEqual([]);

    const executed = await operations.executeExactConfirm({
      minConfidence: THIRD_PARTY_THRESHOLD, blockOnDuplicate: undefined, planHandle: dry.value.planHandle,
    });
    expect(executed.ok).toBe(true);
    expect(api.transactions.confirm).not.toHaveBeenCalled();
    expect(api.transactions.update).not.toHaveBeenCalled();
  });

  // --- ref_number_exact rule (live-shaped: type "C" + signed marker, payment_status "") ---
  const refRuleTx = () => withSignedCamtMarker({
    ...matchingTx(), type: "C", clients_id: null, cl_currencies_id: "EUR", description: "Payment INV-1",
  }, "CRDT");
  const refRuleSale = () => ({ ...matchingSale(), cl_currencies_id: "EUR", payment_status: "" });
  function setupRefRule(salesAtExecute: unknown[]) {
    const salesListAll = vi.fn()
      .mockResolvedValueOnce([refRuleSale()])
      .mockResolvedValue(salesAtExecute);
    return setup({
      transactions: {
        invalidateListCache: vi.fn(),
        listAll: vi.fn().mockResolvedValue([refRuleTx()]),
        get: vi.fn().mockResolvedValue(refRuleTx()),
        update: vi.fn().mockResolvedValue({}),
        withConfirmLock: async (_key: unknown, run: () => Promise<unknown>) => run(), confirm: vi.fn().mockResolvedValue({}),
        delete: vi.fn().mockResolvedValue({}),
      },
      saleInvoices: { invalidateListCache: vi.fn(), listAll: salesListAll },
    });
  }

  it("auto-confirms a ref_number_exact match at the default threshold, setting the client from the invoice", async () => {
    const { api, operations } = setupRefRule([refRuleSale()]);
    const dry = await operations.prepareExactConfirm({ minConfidence: undefined, blockOnDuplicate: undefined });
    expect(dry.ok).toBe(true);
    if (!dry.ok) return;
    expect(dry.value.projection.confirms.map(c => [c.transactionId, c.confidence, c.autoConfirmRule]))
      .toEqual([[1, 80, "ref_number_exact"]]);

    const executed = await operations.executeExactConfirm({ minConfidence: undefined, blockOnDuplicate: undefined, planHandle: dry.value.planHandle });
    expect(executed.ok).toBe(true);
    expect(api.transactions.update).toHaveBeenCalledWith(1, { clients_id: 42 });
    expect(api.transactions.confirm).toHaveBeenCalledWith(
      1, [{ related_table: "sale_invoices", related_id: 501, amount: 100 }], expect.objectContaining({ autoFixClientsId: false, expectedTransaction: expect.objectContaining({contract: "bank_transaction_material_v1"}), expectedLinkedInvoices: expect.any(Object) }),
    );
  });

  it("re-evaluates the ref_number_exact rule at execute: a second open invoice with the same reference is plan drift", async () => {
    const { api, operations } = setupRefRule([refRuleSale(), { ...refRuleSale(), id: 502, number: "INV-2", gross_price: 7, base_gross_price: 7 }]);
    const dry = await operations.prepareExactConfirm({ minConfidence: undefined, blockOnDuplicate: undefined });
    expect(dry.ok && dry.value.projection.confirms).toHaveLength(1);
    const planHandle = dry.ok ? dry.value.planHandle : undefined;

    const executed = operations.executeExactConfirm({ minConfidence: undefined, blockOnDuplicate: undefined, planHandle });
    await expect(executed).rejects.toBeInstanceOf(ReconciliationOperationFailedError);
    await executed.catch((error: unknown) => {
      expect((error as ReconciliationOperationFailedError).failure.kind).toBe("plan_drift");
    });
    expect(api.transactions.update).not.toHaveBeenCalled();
    expect(api.transactions.confirm).not.toHaveBeenCalled();
  });

  // Astra high B3 (owner decision 2026-12-17): a 20-character reference the description continues is the cut
  // prefix of a longer one; it never satisfies ref_number_exact nor admits a row by any other rule.
  describe("a bank reference cut at the 20-character cap", () => {
    const CUT = "12345678901234567894";
    const camtRow = (text: string, direction: "CRDT" | "DBIT") => withSignedCamtMarker({
      ...matchingTx(), type: direction === "CRDT" ? "D" : "C", clients_id: null, cl_currencies_id: "EUR",
      ref_number: CUT, description: text,
    }, direction);
    const purchase = () => ({
      id: 601, number: "INV-2026-009", clients_id: 42, client_name: "Acme", gross_price: 100, base_gross_price: 100,
      bank_ref_number: CUT, payment_status: "", status: "CONFIRMED", cl_currencies_id: "EUR", create_date: "2026-01-05",
    });
    function setupRow(row: ReturnType<typeof camtRow>, sales: unknown[], purchases: unknown[]) {
      return setup({
        transactions: {
          invalidateListCache: vi.fn(), listAll: vi.fn().mockResolvedValue([row]), get: vi.fn().mockResolvedValue(row),
          update: vi.fn().mockResolvedValue({}), withConfirmLock: async (_key: unknown, run: () => Promise<unknown>) => run(), confirm: vi.fn().mockResolvedValue({}), delete: vi.fn().mockResolvedValue({}),
        },
        saleInvoices: { invalidateListCache: vi.fn(), listAll: vi.fn().mockResolvedValue(sales) },
        purchaseInvoices: { invalidateListCache: vi.fn(), listAll: vi.fn().mockResolvedValue(purchases) },
      });
    }
    const args = { minConfidence: undefined, blockOnDuplicate: undefined };

    it("does not apply ref_number_exact to the prefix", async () => {
      const { api, operations } = setupRow(camtRow(`${CUT}99`, "CRDT"), [{ ...refRuleSale(), bank_ref_number: CUT }], []);
      const dry = await operations.prepareExactConfirm(args);
      expect(dry.ok && dry.value.projection.confirms).toEqual([]);
      expect(api.transactions.confirm).not.toHaveBeenCalled();
    });

    it("holds the invoice the payment text names for individual confirmation", async () => {
      const { api, operations } = setupRow(camtRow(`${CUT} Arve INV-2026-009`, "DBIT"), [], [purchase()]);
      const dry = await operations.prepareExactConfirm(args);
      if (!dry.ok) throw new Error("prepare failed");
      expect(dry.value.projection.confirms).toEqual([]);
      expect(dry.value.projection.skipped).toEqual([{ transaction_id: 1, reason: expect.stringMatching(/^reference_clipped: .*purchase_invoice #601/) }]);
      expect(api.transactions.confirm).not.toHaveBeenCalled();
    });

    it("still confirms a complete reference and the text-named invoice (near-neighbours)", async () => {
      const sale = setupRow(camtRow("Payment INV-1", "CRDT"), [{ ...refRuleSale(), bank_ref_number: CUT }], []);
      const saleDry = await sale.operations.prepareExactConfirm(args);
      expect(saleDry.ok && saleDry.value.projection.confirms.map(c => [c.invoiceId, c.autoConfirmRule])).toEqual([[501, "ref_number_exact"]]);
      const named = setupRow(camtRow("Arve INV-2026-009", "DBIT"), [], [purchase()]);
      const namedDry = await named.operations.prepareExactConfirm(args);
      expect(namedDry.ok && namedDry.value.projection.confirms.map(c => c.invoiceId)).toEqual([601]);
    });
  });

  it("flags a differing payer for manual review on the read-only suggest surface", async () => {
    const { operations } = setupThirdPartyPayer();
    const outcome = await operations.suggestMatches({ minConfidence: 50, blockOnDuplicate: undefined });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(String(outcome.value.matches[0]!.manual_review_required)).toContain(String(INVOICE_CLIENTS_ID));
  });

  it("keeps every manual-review note on a row that is both third-party paid and partially paid", async () => {
    const { operations } = setup({
      transactions: {
        invalidateListCache: vi.fn(),
        listAll: vi.fn().mockResolvedValue([thirdPartyTx()]),
        get: vi.fn().mockResolvedValue(thirdPartyTx()),
        update: vi.fn().mockResolvedValue({}),
        withConfirmLock: async (_key: unknown, run: () => Promise<unknown>) => run(), confirm: vi.fn().mockResolvedValue({}),
        delete: vi.fn().mockResolvedValue({}),
      },
      saleInvoices: { invalidateListCache: vi.fn(), listAll: vi.fn().mockResolvedValue([{ ...thirdPartySale(), payment_status: "PARTIALLY_PAID" }]) },
    });

    const outcome = await operations.suggestMatches({ minConfidence: 50, blockOnDuplicate: undefined });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const note = String(outcome.value.matches[0]!.manual_review_required);
    expect(note).toContain(String(INVOICE_CLIENTS_ID));
    expect(note).toContain("PARTIALLY_PAID");
  });

  it("reports a wrong-client registration journal as a ledger-check failure on a confirmed transaction", async () => {
    const { api, operations } = setupLedgerCheck(999);
    const dry = await operations.prepareExactConfirm({ minConfidence: 90, blockOnDuplicate: undefined });
    const planHandle = dry.ok ? dry.value.planHandle : undefined;

    const outcome = await operations.executeExactConfirm({ minConfidence: 90, blockOnDuplicate: undefined, planHandle });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;

    expect(api.transactions.confirm).toHaveBeenCalledTimes(1);
    // ONE journals read for the whole batch, taken after the confirms.
    expect(api.journals.listAllWithPostings).toHaveBeenCalledTimes(1);
    expect(outcome.value.ledgerChecks.checked).toBe(1);
    expect(outcome.value.ledgerChecks.ok).toBe(0);
    expect(outcome.value.ledgerChecks.failures).toHaveLength(1);
    const failure = outcome.value.ledgerChecks.failures[0]!;
    expect(failure.transaction_id).toBe(LEDGER_TX_ID);
    expect(failure.code).toBe("ledger_client_mismatch");
    expect(failure.journal_id).toBe(28013080 + LEDGER_TX_ID);
    expect(mockedLogAudit).toHaveBeenCalledWith(expect.objectContaining({ action: "LEDGER_CHECK_FAILED" }));

    // The failure reaches the envelope as an error, never hidden under the
    // successful confirm count.
    const payload = renderExactMatchPayload({
      mode: "EXECUTED",
      projection: outcome.value.projection,
      executionReport: outcome.value.executionReport,
      ledgerChecks: outcome.value.ledgerChecks,
    });
    expect(payload.summary.auto_confirmed).toBe(1);
    expect(payload.summary.error_count).toBe(1);
    expect(String(payload.errors[0]!.reason)).toContain("ledger_client_mismatch");
  });

  it("passes the ledger check when the registration journal carries the invoice client", async () => {
    const { operations } = setupLedgerCheck(42);
    const dry = await operations.prepareExactConfirm({ minConfidence: 90, blockOnDuplicate: undefined });
    const planHandle = dry.ok ? dry.value.planHandle : undefined;

    const outcome = await operations.executeExactConfirm({ minConfidence: 90, blockOnDuplicate: undefined, planHandle });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.ledgerChecks).toEqual({ checked: 1, ok: 1, failures: [] });
    expect(mockedLogAudit).not.toHaveBeenCalledWith(expect.objectContaining({ action: "LEDGER_CHECK_FAILED" }));
  });

  it("keeps checking the rest of the batch when one transaction's invoice read fails", async () => {
    const { operations, api } = setupTwoTxLedgerCheck();
    const dry = await operations.prepareExactConfirm({ minConfidence: 90, blockOnDuplicate: undefined });
    const planHandle = dry.ok ? dry.value.planHandle : undefined;

    const outcome = await operations.executeExactConfirm({ minConfidence: 90, blockOnDuplicate: undefined, planHandle });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;

    expect(api.transactions.confirm).toHaveBeenCalledTimes(2);
    expect(outcome.value.ledgerChecks.checked).toBe(2);
    expect(outcome.value.ledgerChecks.ok).toBe(1);
    expect(outcome.value.ledgerChecks.failures).toEqual([]);
    expect(outcome.value.ledgerChecks.warnings).toHaveLength(1);
    expect(outcome.value.ledgerChecks.warnings![0]).toContain("transaction 1");
  });

  it("degrades a failed ledger re-read to a warning without failing the completed confirm", async () => {
    const { operations, api } = setupLedgerCheck(42);
    api.journals.listAllWithPostings = vi.fn().mockRejectedValue(new Error("network"));
    const dry = await operations.prepareExactConfirm({ minConfidence: 90, blockOnDuplicate: undefined });
    const planHandle = dry.ok ? dry.value.planHandle : undefined;

    const outcome = await operations.executeExactConfirm({ minConfidence: 90, blockOnDuplicate: undefined, planHandle });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.ledgerChecks.failures).toEqual([]);
    expect(outcome.value.ledgerChecks.warnings).toHaveLength(1);
    expect(api.transactions.confirm).toHaveBeenCalledTimes(1);
  });

  it("stops at an indeterminate confirm without retrying (partial result)", async () => {
    const indeterminate = new MutationIndeterminateError({
      operation: "confirm", entity: "transaction", entityId: 1, businessKey: "tx-1",
      affectedCaches: [], cause: new Error("timeout"), nextAction: "Verify manually.",
    } as any);
    const { api, operations } = setup({
      transactions: {
        invalidateListCache: vi.fn(),
        listAll: vi.fn().mockResolvedValue([matchingTx()]),
        get: vi.fn().mockResolvedValue(matchingTx()),
        update: vi.fn().mockResolvedValue({}),
        withConfirmLock: async (_key: unknown, run: () => Promise<unknown>) => run(), confirm: vi.fn().mockRejectedValue(indeterminate),
        delete: vi.fn().mockResolvedValue({}),
      },
    });
    const dry = await operations.prepareExactConfirm({ minConfidence: 90, blockOnDuplicate: undefined });
    const planHandle = dry.ok ? dry.value.planHandle : undefined;
    const outcome = await operations.executeExactConfirm({ minConfidence: 90, blockOnDuplicate: undefined, planHandle });
    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      const completed = outcome.value.executionReport.command_partitions.completed.map(c => c.command_id);
      expect(completed).not.toContain("recon-confirm-invoice-tx-1");
    }
    expect(api.transactions.confirm).toHaveBeenCalledTimes(1);
  });
});

// --- Document-reference candidates (okt 2026 finding 5) -----------------------
// A card payment's description names the cart number, not the invoice number;
// with no client or reference match the exact amount alone scores 40, below
// the suggestion default 50. Synthetic numbers only.
describe("suggestMatches document_reference_candidates (okt 2026 finding 5)", () => {
  const CART = "990011223344";
  const cardTx = (id: number, description: string) => withSignedCamtMarker({
    id, status: "PROJECT", is_deleted: false, type: "C",
    amount: 25.2, base_amount: 25.2, ref_number: null, clients_id: null,
    date: "2026-03-18", accounts_dimensions_id: 9, accounts_id: 1020, cl_currencies_id: "EUR",
    description, bank_account_name: null,
  }, "DBIT");
  const ticketInvoice = (id: number, notes: string | null, number = `99001122${id}`) => ({
    id, number, clients_id: 77, client_name: "Bussiliin OÜ", gross_price: 25.2, base_gross_price: 25.2,
    bank_ref_number: null, payment_status: "NOT_PAID", status: "CONFIRMED", cl_currencies_id: "EUR", notes,
  });
  // A second, independent row that does reach the exact-confirm set (95).
  const refTx = () => withSignedCamtMarker({
    id: 2, status: "PROJECT", is_deleted: false, type: "C",
    amount: 300, base_amount: 300, ref_number: "77123", clients_id: 88,
    date: "2026-03-18", accounts_dimensions_id: 9, accounts_id: 1020, cl_currencies_id: "EUR",
    description: "Rent", bank_account_name: null,
  }, "DBIT");
  const rentInvoice = () => ({
    id: 900, number: "RENT-03", clients_id: 88, client_name: "Landlord OÜ", gross_price: 300, base_gross_price: 300,
    bank_ref_number: "77123", payment_status: "NOT_PAID", status: "CONFIRMED", cl_currencies_id: "EUR", notes: null,
  });

  function setupDocRef(transactions: Array<{ id: number }>, purchases: unknown[]) {
    return setup({
      transactions: {
        invalidateListCache: vi.fn(),
        listAll: vi.fn().mockResolvedValue(transactions),
        get: vi.fn(async (id: number) => transactions.find(row => row.id === id)),
        update: vi.fn().mockResolvedValue({}),
        withConfirmLock: async (_key: unknown, run: () => Promise<unknown>) => run(), confirm: vi.fn().mockResolvedValue({}),
        delete: vi.fn().mockResolvedValue({}),
      },
      saleInvoices: { invalidateListCache: vi.fn(), listAll: vi.fn().mockResolvedValue([]) },
      purchaseInvoices: { invalidateListCache: vi.fn(), listAll: vi.fn().mockResolvedValue(purchases) },
    });
  }

  async function suggest(transactions: Array<{ id: number }>, purchases: unknown[], minConfidence?: number) {
    const { operations, api } = setupDocRef(transactions, purchases);
    const outcome = await operations.suggestMatches({ minConfidence, blockOnDuplicate: undefined });
    if (!outcome.ok) throw new Error("suggest failed");
    expect(api.transactions.confirm).not.toHaveBeenCalled();
    return outcome.value;
  }

  it("ranks the invoice whose notes carry the cart number into matches with document_reference, below auto-confirm", async () => {
    const result = await suggest(
      [cardTx(7, `Kaardimakse 18.03.2026 ostukorv ${CART} Tallinn`)],
      [ticketInvoice(701, `Ostukorvi/tellimuse nr: ${CART}`)],
    );
    expect(result.matches).toHaveLength(1);
    expect(result.matches[0]!.best_match).toEqual(expect.objectContaining({
      id: 701, confidence: 70, match_reasons: ["exact_amount", "document_reference"],
    }));
    expect(result.matches[0]!.distribution).toEqual({ related_table: "purchase_invoices", related_id: 701, amount: 25.2 });
    expect(result.documentReferenceCandidates).toBeUndefined();
  });

  // Sol review MINOR 1: a reference carried only inside the signed CAMT
  // marker (br=, instr=) is not payment text.
  it("does not suggest an invoice whose cart number appears only as the marker's bank reference (br=)", async () => {
    const row = withSignedCamtMarker(cardTx(7, "subscription"), "DBIT", CART);
    expect(row.description).toContain(`br=${CART}`);
    const result = await suggest([row], [ticketInvoice(701, `Ostukorvi/tellimuse nr: ${CART}`)]);
    expect(result.matches).toEqual([]);
  });

  it("does not suggest an invoice whose number appears only as the marker's instruction id (instr=)", async () => {
    const description = buildCamtDescriptionWithMetadata("subscription", {
      date: "2026-03-18", amount: 25.2, currency: "EUR", direction: "DBIT",
      bank_reference: "BR-7", instruction_id: "4812345", description: "subscription",
    });
    expect(description).toContain("instr=4812345");
    const row = { ...cardTx(7, "subscription"), description };
    const result = await suggest([row], [ticketInvoice(701, null, "4812345")]);
    expect(result.matches).toEqual([]);
  });

  it("suggests the same invoice when its number is in the visible payment text", async () => {
    const result = await suggest([cardTx(7, "subscription 4812345")], [ticketInvoice(701, null, "4812345")]);
    expect(result.matches[0]!.best_match).toEqual(expect.objectContaining({
      id: 701, confidence: 70, match_reasons: ["exact_amount", "document_reference"],
    }));
  });

  it("scores nothing extra without the notes line", async () => {
    const result = await suggest([cardTx(7, `Kaardimakse ostukorv ${CART}`)], [ticketInvoice(701, "Bus ticket")]);
    expect(result.matches).toEqual([]);
    expect(result.documentReferenceCandidates).toBeUndefined();
  });

  it("picks the invoice with this row's cart number among two same-amount invoices", async () => {
    const result = await suggest(
      [cardTx(7, `Kaardimakse ostukorv ${CART}`)],
      [ticketInvoice(702, "Ostukorvi/tellimuse nr: 990011225566"), ticketInvoice(701, `Ostukorvi/tellimuse nr: ${CART}`)],
      30,
    );
    expect(result.matches[0]!.best_match).toEqual(expect.objectContaining({ id: 701, confidence: 70 }));
    expect(result.matches[0]!.other_candidate_count).toBe(1);
    expect(result.documentReferenceCandidates).toBeUndefined();
  });

  it("orders equally scored invoices by date: the nearest dated on or before the payment wins, and the tie is flagged", async () => {
    // Live 2026-11-27: two 13.60 Google Workspace invoices (30.09 and 31.10), paid 01.10 and 01.11.
    const sep = { ...ticketInvoice(801, null, "5708719788"), create_date: "2026-09-30" };
    const oct = { ...ticketInvoice(802, null, "5731690150"), create_date: "2026-10-31" };
    const paid = (id: number, date: string) => ({ ...cardTx(id, "Google Workspace"), date });
    for (const purchases of [[sep, oct], [oct, sep]]) {
      const result = await suggest([paid(1, "2026-10-01"), paid(2, "2026-11-01")], purchases, 30);
      const byTx = Object.fromEntries(result.matches.map((match) => [match.transaction_id, match]));
      expect(byTx[1]!.best_match.id).toBe(801);
      expect(byTx[2]!.best_match.id).toBe(802);
      expect(byTx[1]!.manual_review_required).toContain("2 invoices score equally");
    }
  });

  it("ties: a card charge a few days before an invoice date picks that invoice, not last month's", async () => {
    // Live 2026-11-28 (NYT): charged 28.10 for the invoice dated 30.10; 30.09's invoice is the other tie.
    const sep = { ...ticketInvoice(811, null, "NYT-09"), create_date: "2026-09-30" };
    const oct = { ...ticketInvoice(812, null, "NYT-10"), create_date: "2026-10-30" };
    const charged = (date: string) => ({ ...cardTx(1, "NYTimes"), date });
    for (const purchases of [[sep, oct], [oct, sep]]) {
      const early = await suggest([charged("2026-10-28")], purchases, 30);
      expect(early.matches[0]!.best_match.id).toBe(812);
      expect(early.matches[0]!.manual_review_required).toContain("2 invoices score equally");
      // A week early is not a prepayment: the earlier invoice stays first.
      const weekEarly = await suggest([charged("2026-10-23")], purchases, 30);
      expect(weekEarly.matches[0]!.best_match.id).toBe(811);
    }
  });

  it("ranks the invoice the payment text names above the one its reference number matches, below auto-confirm", async () => {
    // Live 2026-11-28 (Meening): "Arve nr 128" was paid with invoice 127's reference; 127 scored 90 with no warning.
    const inv127 = { ...ticketInvoice(127, null, "127"), bank_ref_number: "58118229" };
    const inv128 = { ...ticketInvoice(128, null, "128"), bank_ref_number: "58707481" };
    const paying = (description: string) => [{ ...cardTx(7, description), ref_number: "58118229", clients_id: 77 }];
    const named128 = await suggest(paying("Arve nr 128"), [inv127, inv128]);
    expect(named128.matches[0]!.best_match).toEqual(expect.objectContaining({ id: 128, confidence: 85 }));
    expect(named128.matches[0]!.best_match.match_reasons).toContain("document_reference");
    // 127 (reference 90, contradicted) is capped at 65 and listed as the other candidate.
    expect(named128.matches[0]!.other_candidate_count).toBe(1);
    expect(named128.matches[0]!.manual_review_required).toMatch(/#128.*structured bank reference.*#127/);
    expect(named128.matches[0]!.distribution).toBeUndefined();
    // Live 2026-11-29: invoice 127 is already paid in the books; the text's 128 gets its distribution, still for review.
    const paid127 = await suggest(paying("Arve nr 128"), [{ ...inv127, payment_status: "PAID" }, inv128]);
    expect(paid127.matches[0]!.best_match.id).toBe(128);
    expect(paid127.matches[0]!.distribution).toEqual({ related_table: "purchase_invoices", related_id: 128, amount: 25.2 });
    expect(paid127.matches[0]!.manual_review_required).toContain("identifies purchase_invoice #127 (nr 127), which is already paid");
    const aboveCap = await suggest(paying("Arve nr 128"), [inv127, inv128], 80);
    expect(aboveCap.matches[0]!.manual_review_required).toContain("#127");
    // Another client's invoice 128 is never boosted by the bare number.
    const foreign128 = { ...inv128, clients_id: 99, client_name: "Muu OÜ" };
    // Astra D1: to this client, 128 is a number not in the books: no ready distribution, a review note.
    for (const invoices of [[inv127, foreign128], [inv127]]) {
      const vetoOnly = await suggest(paying("Arve nr 128"), invoices);
      expect(vetoOnly.matches[0]!.best_match).toEqual(expect.objectContaining({ id: 127 }));
      expect(vetoOnly.matches[0]!.manual_review_required).toContain("128 → no such invoice of this client");
      expect(vetoOnly.matches[0]!.distribution).toBeUndefined();
    }
    for (const description of ["Arve nr 127, 128", "Arve nr 128, 129"]) {
      const notYetEntered = await suggest(paying(description), [inv127]);
      expect(notYetEntered.matches[0]!.manual_review_required).toContain("128 → no such invoice of this client");
      expect(notYetEntered.matches[0]!.distribution).toBeUndefined();
    }
    const named127 = await suggest(paying("Arve nr 127"), [inv127, inv128]);
    expect(named127.matches[0]!.best_match).toEqual(expect.objectContaining({ id: 127, confidence: 95 }));
    expect(named127.matches[0]!.manual_review_required).toBeUndefined();
  });

  it("keeps the suggestion when the named invoice shares the customer-level reference, and ignores dates and voided invoices", async () => {
    // One viitenumber per customer (telecoms, utilities): every invoice of the supplier carries it.
    const paid101 = { ...ticketInvoice(101, null, "101"), bank_ref_number: "58118229", payment_status: "PAID" };
    const open102 = { ...ticketInvoice(102, null, "102"), bank_ref_number: "58118229" };
    const paying = (description: string) => [{ ...cardTx(7, description), ref_number: "58118229", clients_id: 77 }];
    const shared = await suggest(paying("Arve nr 102"), [paid101, open102]);
    expect(shared.matches[0]!.best_match).toEqual(expect.objectContaining({ id: 102 }));
    expect(shared.matches[0]!.manual_review_required).toBeUndefined();
    expect(shared.matches[0]!.distribution).toBeDefined();
    // A date after the number is not a second invoice number.
    const dated = await suggest(paying("Arve nr 102, 15.03.2026"), [paid101, open102]);
    expect(dated.matches[0]!.manual_review_required).toBeUndefined();
    expect(dated.matches[0]!.distribution).toBeDefined();
    // A voided original under the same number is not "another invoice named".
    const voided = { ...ticketInvoice(100, null, "102"), status: "VOID", bank_ref_number: null };
    const reissued = await suggest(paying("Arve nr 102"), [voided, open102]);
    expect(reissued.matches[0]!.manual_review_required).toBeUndefined();
    expect(reissued.matches[0]!.distribution).toBeDefined();
    // A voided invoice carrying the payment's reference under another number does not contradict the winner.
    const voidedRef = { ...ticketInvoice(99, null, "99"), status: "VOID", bank_ref_number: "58118229" };
    const open103 = { ...ticketInvoice(103, null, "103"), bank_ref_number: "58707481" };
    const voidedReference = await suggest(paying("Arve nr 103"), [voidedRef, open103]);
    expect(voidedReference.matches[0]!.best_match).toEqual(expect.objectContaining({ id: 103 }));
    expect(voidedReference.matches[0]!.manual_review_required).toBeUndefined();
  });

  it("suggests the split when the named invoices add up to the payment, and notes a voided invoice without holding", async () => {
    const inv201 = ticketInvoice(201, null, "201");
    const inv202 = { ...ticketInvoice(202, null, "202"), gross_price: 10, base_gross_price: 10 };
    const both = withSignedCamtMarker({ ...cardTx(7, "Arve nr 201, 202"), amount: 35.2, base_amount: 35.2, clients_id: 77 }, "DBIT");
    const split = await suggest([both], [inv201, inv202]);
    expect(split.matches).toHaveLength(1);
    expect(split.matches[0]!.best_match).toEqual(expect.objectContaining({ id: 201, confidence: 60, match_reasons: ["payment_text_split"] }));
    expect(split.matches[0]!.distribution).toBeUndefined();
    expect(split.matches[0]!.split_distribution).toEqual([
      { related_table: "purchase_invoices", related_id: 201, amount: 25.2 },
      { related_table: "purchase_invoices", related_id: 202, amount: 10 },
    ]);
    expect(split.matches[0]!.manual_review_required).toContain("201 → purchase_invoice #201, open, 25.20 EUR; 202 → purchase_invoice #202, open, 10.00 EUR");
    // Above the split's rank, or a cent off: no row.
    expect((await suggest([both], [inv201, inv202], 70)).matches).toEqual([]);
    const centOff = withSignedCamtMarker({ ...both, amount: 35.21, base_amount: 35.21 }, "DBIT");
    expect((await suggest([centOff], [inv201, inv202])).matches).toEqual([]);

    const voided = { ...ticketInvoice(203, null, "203"), status: "VOID" };
    const paying = withSignedCamtMarker({ ...cardTx(8, "Arve nr 201, 203"), clients_id: 77 }, "DBIT");
    const noted = await suggest([paying], [inv201, voided]);
    expect(noted.matches[0]!.best_match).toEqual(expect.objectContaining({ id: 201 }));
    expect(noted.matches[0]!.manual_review_required).toBeUndefined();
    expect(noted.matches[0]!.distribution).toEqual({ related_table: "purchase_invoices", related_id: 201, amount: 25.2 });
    expect(noted.matches[0]!.notes).toEqual(["The payment text names 203, which is voided; the payment is matched to purchase_invoice #201 (nr 201) by its amount."]);
    // A voided number beside an unknown one still holds the suggestion.
    const unknownToo = await suggest([withSignedCamtMarker({ ...cardTx(9, "Arve nr 203, 999"), clients_id: 77 }, "DBIT")], [inv201, voided]);
    expect(unknownToo.matches[0]!.manual_review_required).toContain("203 → purchase_invoice #203, voided; 999 → no such invoice");
    expect(unknownToo.matches[0]!.distribution).toBeUndefined();
  });

  it("does not use a name substring as same-client evidence for a short invoice number", async () => {
    const vendor = { ...ticketInvoice(128, null, "128"), client_name: "Vendor OÜ" };
    const paying = (bank_account_name: string) => withSignedCamtMarker({ ...cardTx(7, "Arve nr 128"), bank_account_name }, "DBIT");
    for (const name of ["Vendor Logistics OÜ", "Vendor AS", "Vendor"]) {
      const partialName = await suggest([paying(name)], [vendor]);
      expect(partialName.matches[0]?.best_match).toEqual(expect.objectContaining({ id: 128, confidence: 50 }));
      expect(partialName.matches[0]?.best_match.match_reasons).not.toContain("document_reference");
    }
    const exactName = await suggest([paying("OÜ Vendor")], [vendor]);
    expect(exactName.matches[0]?.best_match).toEqual(expect.objectContaining({ id: 128, confidence: 80 }));
  });

  it("also matches the invoice number itself as a whole token", async () => {
    const result = await suggest([cardTx(7, "Payment INV-2026-000431 card")], [ticketInvoice(701, null, "INV-2026-000431")]);
    expect(result.matches[0]!.best_match.match_reasons).toEqual(["exact_amount", "document_reference"]);
  });

  it("caps document_reference at 85 so it never reaches the 90 auto-confirm threshold", async () => {
    // exact_amount 40 + client_id 15 + document_reference 30 = 85 (cap).
    const tx = [{ ...cardTx(7, `Kaardimakse ostukorv ${CART}`), clients_id: 77 }];
    const result = await suggest(tx, [ticketInvoice(701, `Ostukorvi/tellimuse nr: ${CART}`)]);
    expect(result.matches[0]!.best_match).toEqual(expect.objectContaining({
      confidence: 85, match_reasons: ["exact_amount", "client_id", "document_reference"],
    }));
    expect((await suggest(tx, [ticketInvoice(701, `Ostukorvi/tellimuse nr: ${CART}`)], 86)).matches).toEqual([]);
    expect((await suggest(tx, [ticketInvoice(701, `Ostukorvi/tellimuse nr: ${CART}`)], 90)).matches).toEqual([]);
    // exact_amount 40 + ref_number 40 = 80; the document reference lifts it to
    // the cap 85, never to 100.
    const refRow = [{ ...cardTx(8, `Kaardimakse ostukorv ${CART}`), ref_number: "77123" }];
    const withRef = await suggest(refRow, [{ ...ticketInvoice(701, `Ostukorvi/tellimuse nr: ${CART}`), bank_ref_number: "77123" }]);
    expect(withRef.matches[0]!.best_match).toEqual(expect.objectContaining({
      confidence: 85, match_reasons: ["exact_amount", "ref_number", "document_reference"],
    }));
  });

  it("matches the cart number as a token, never as a substring", async () => {
    const purchases = [ticketInvoice(701, `Ostukorvi/tellimuse nr: ${CART}`)];
    for (const description of [`Kaardimakse ostukorv 9${CART}`, `Kaardimakse ostukorv ${CART}7`, `Kaardimakse ostukorvX${CART}`]) {
      const result = await suggest([cardTx(7, description)], purchases);
      expect(result.matches).toEqual([]);
      expect(result.documentReferenceCandidates).toBeUndefined();
    }
  });

  it("does not count a weak reference", async () => {
    const result = await suggest(
      [cardTx(7, "Kaardimakse ostukorv 12345 kuupäev 20260318")],
      [ticketInvoice(701, "Ostukorvi/tellimuse nr: 12345"), ticketInvoice(702, "Ostukorvi/tellimuse nr: 20260318")],
    );
    expect(result.matches).toEqual([]);
    expect(result.documentReferenceCandidates).toBeUndefined();
  });

  it("leaves an unrelated reference-number match unchanged", async () => {
    const tx = [cardTx(7, `Kaardimakse ostukorv ${CART}`), refTx()];
    const withLine = await suggest(tx, [ticketInvoice(701, `Ostukorvi/tellimuse nr: ${CART}`), rentInvoice()]);
    const withoutLine = await suggest(tx, [ticketInvoice(701, null), rentInvoice()]);
    expect(withLine.matches.find(row => row.transaction_id === 2)).toEqual(withoutLine.matches.find(row => row.transaction_id === 2));
    expect(withLine.matches.map(row => row.best_match.id)).toEqual([701, 900]);
    expect(withoutLine.matches.map(row => row.best_match.id)).toEqual([900]);
  });

  it("lists a document-reference invoice that a reference-number match outranked", async () => {
    // Invoice 900 carries the row's ref_number (40 + 40 = 80); invoice 701 only
    // the cart number in the description (40 + 30 = 70).
    const tx = [{ ...cardTx(7, `Kaardimakse ostukorv ${CART}`), ref_number: "77123" }];
    const result = await suggest(tx, [
      ticketInvoice(701, `Ostukorvi/tellimuse nr: ${CART}`),
      { ...rentInvoice(), clients_id: 99, gross_price: 25.2, base_gross_price: 25.2 },
    ]);
    expect(result.matches[0]!.best_match).toEqual(expect.objectContaining({ id: 900, confidence: 80 }));
    expect(result.documentReferenceCandidates).toEqual([expect.objectContaining({
      transaction_id: 7,
      matched_reference: CART,
      invoice: expect.objectContaining({ id: 701 }),
      match_reasons: ["exact_amount", "document_reference"],
    })]);
  });

  // Live 2026-10-30 (Seppo AI): two 25.20 Lux Express payments both best-matched
  // the older invoice; the second one's description is the newer invoice's cart number.
  it("splits two same-amount supplier payments by the cart number (live Lux Express case)", async () => {
    const luxTx = (id: number, date: string, description: string) => ({
      ...cardTx(id, description), date, bank_account_name: "Lux Express Estonia AS",
    });
    const luxInvoice = (id: number, number: string, notes: string) => ({
      ...ticketInvoice(id, notes, number), client_name: "AS Lux Express Estonia", payment_status: "",
    });
    const result = await suggest(
      [luxTx(14376580, "2026-10-18", "261018825247"), luxTx(14376588, "2026-10-25", "261025922842")],
      [luxInvoice(5577728, "261018890982", ""), luxInvoice(5581992, "261025943002", "Ostukorvi/tellimuse nr: 261025922842")],
      30,
    );
    const best = (id: number) => result.matches.find(row => row.transaction_id === id)!.best_match;
    expect(best(14376580)).toEqual(expect.objectContaining({ id: 5577728, confidence: 50, match_reasons: ["exact_amount", "client_name_partial"] }));
    expect(best(14376588)).toEqual(expect.objectContaining({
      id: 5581992, confidence: 80, match_reasons: ["exact_amount", "client_name_partial", "document_reference"],
    }));
    expect(result.documentReferenceCandidates).toBeUndefined();
  });

  it("reads transactions and invoices uncached, so a suggest sees an invoice created by another process", async () => {
    // Models the 120 s list cache: listAll serves the stale snapshot until the
    // resource's list cache is invalidated.
    const cachedResource = (stale: unknown[], live: unknown[]) => {
      let cached: unknown[] | undefined = stale;
      return {
        invalidateListCache: vi.fn(() => { cached = undefined; }),
        listAll: vi.fn(async () => cached ?? live),
      };
    };
    const tx = cardTx(7, `Kaardimakse ostukorv ${CART}`);
    const { operations } = setup({
      transactions: {
        ...cachedResource([], [tx]),
        get: vi.fn(async () => tx),
        update: vi.fn(), withConfirmLock: async (_key: unknown, run: () => Promise<unknown>) => run(), confirm: vi.fn(), delete: vi.fn(),
      },
      saleInvoices: cachedResource([], []),
      purchaseInvoices: cachedResource([], [ticketInvoice(701, `Ostukorvi/tellimuse nr: ${CART}`)]),
    });
    const outcome = await operations.suggestMatches({ minConfidence: undefined, blockOnDuplicate: undefined });
    if (!outcome.ok) throw new Error("suggest failed");
    expect(outcome.value.totalUnconfirmed).toBe(1);
    expect(outcome.value.matched).toBe(1);
    expect(outcome.value.matches[0]!.best_match.id).toBe(701);
  });

  it("adds only a uniquely referenced invoice's payment to the auto-confirm set (document_reference_exact)", async () => {
    const tx = [cardTx(7, `Kaardimakse ostukorv ${CART}`), refTx()];
    const line = `Ostukorvi/tellimuse nr: ${CART}`;
    // [purchases with the notes line, expected confirms]: one invoice is
    // admitted by the guarded rule; two invoices sharing the cart number and a
    // partially paid invoice are not. Without the line nothing changes.
    const variants: Array<[unknown[], number[]]> = [
      [[ticketInvoice(701, line), rentInvoice()], [7, 2]],
      [[ticketInvoice(701, line), ticketInvoice(702, line), rentInvoice()], [2]],
      [[{ ...ticketInvoice(701, line), payment_status: "PARTIALLY_PAID" }, rentInvoice()], [2]],
    ];
    const withoutLine: unknown[][] = [
      [ticketInvoice(701, null), rentInvoice()],
      [ticketInvoice(701, null), ticketInvoice(702, null), rentInvoice()],
      [{ ...ticketInvoice(701, null), payment_status: "PARTIALLY_PAID" }, rentInvoice()],
    ];
    for (const minConfidence of [undefined, 50, 80]) {
      const confirmIds = async (purchases: unknown[]) => {
        const { operations } = setupDocRef(tx, purchases);
        const outcome = await operations.prepareExactConfirm({ minConfidence, blockOnDuplicate: undefined });
        if (!outcome.ok) throw new Error("prepare failed");
        return outcome.value.projection.confirms.map(row => row.transactionId);
      };
      for (const [purchases, expected] of variants) expect(await confirmIds(purchases)).toEqual(expected);
      for (const purchases of withoutLine) expect(await confirmIds(purchases)).toEqual([2]);
    }
    // Above 90 the rule is off.
    const { operations } = setupDocRef(tx, [ticketInvoice(701, line), rentInvoice()]);
    const strict = await operations.prepareExactConfirm({ minConfidence: 95, blockOnDuplicate: undefined });
    expect(strict.ok && strict.value.projection.confirms.map(row => row.transactionId)).toEqual([2]);
  });
});

// --- document_reference_exact (Lux, live-shaped 2026-10) ----------------------
// Two EUR 25.20 card payments, each naming its order number; both purchase
// invoices score 40 + 10 = 50 on both rows. No transaction client.
describe("executeExactConfirm document_reference_exact", () => {
  const LUX_CLIENT = 4100;
  const luxTx = (id: number, orderNumber: string) => withSignedCamtMarker({
    id, status: "PROJECT", is_deleted: false, type: "C", amount: 25.2, base_amount: 25.2, ref_number: null,
    clients_id: null, date: "2026-10-18", accounts_dimensions_id: 9, accounts_id: 1020, cl_currencies_id: "EUR",
    bank_account_name: "Lux Express", description: `Lux Express ${orderNumber}`,
  }, "DBIT");
  const luxInvoice = (id: number, orderNumber: string) => ({
    id, number: `PI-${id % 100}`, clients_id: LUX_CLIENT, client_name: "Lux Express", gross_price: 25.2, base_gross_price: 25.2,
    bank_ref_number: null, payment_status: "", status: "CONFIRMED", cl_currencies_id: "EUR",
    notes: `Ostukorvi/tellimuse nr: ${orderNumber}`,
  });
  type LuxInvoice = ReturnType<typeof luxInvoice>;

  function setupLux() {
    const transactions = [luxTx(14377009, "261018825247"), luxTx(14377017, "261018825312")];
    let purchases: LuxInvoice[] = [luxInvoice(5582125, "261018825312"), luxInvoice(5577728, "261018825247")];
    const harness = setup({
      transactions: {
        invalidateListCache: vi.fn(),
        listAll: vi.fn(async () => transactions),
        get: vi.fn(async (id: number) => transactions.find(row => row.id === id)),
        update: vi.fn().mockResolvedValue({}),
        withConfirmLock: async (_key: unknown, run: () => Promise<unknown>) => run(), confirm: vi.fn().mockResolvedValue({}),
        delete: vi.fn().mockResolvedValue({}),
      },
      saleInvoices: { invalidateListCache: vi.fn(), listAll: vi.fn().mockResolvedValue([]) },
      purchaseInvoices: {
        invalidateListCache: vi.fn(),
        listAll: vi.fn(async () => purchases),
        get: vi.fn(async (id: number) => purchases.find(row => row.id === id)),
      },
    });
    return { ...harness, setPurchases: (next: LuxInvoice[]) => { purchases = next; } };
  }

  it("previews with zero writes, then confirms each payment against the invoice its order number names", async () => {
    const { api, operations } = setupLux();
    const dry = await operations.prepareExactConfirm({ minConfidence: undefined, blockOnDuplicate: undefined });
    if (!dry.ok) throw new Error("prepare failed");
    expect(dry.value.projection.confirms.map(c => [c.transactionId, c.invoiceId, c.confidence, c.autoConfirmRule, c.needsClientUpdate]))
      .toEqual([[14377009, 5577728, 50, "document_reference_exact", true], [14377017, 5582125, 50, "document_reference_exact", true]]);
    expect(api.transactions.update).not.toHaveBeenCalled();
    expect(api.transactions.confirm).not.toHaveBeenCalled();

    const executed = await operations.executeExactConfirm({ minConfidence: undefined, blockOnDuplicate: undefined, planHandle: dry.value.planHandle });
    expect(executed.ok).toBe(true);
    expect(api.transactions.update.mock.calls).toEqual([[14377009, { clients_id: 4100 }], [14377017, { clients_id: 4100 }]]);
    expect(api.transactions.confirm.mock.calls.map((call: unknown[]) => [call[0], call[1]])).toEqual([
      [14377009, [{ related_table: "purchase_invoices", related_id: 5577728, amount: 25.2 }]],
      [14377017, [{ related_table: "purchase_invoices", related_id: 5582125, amount: 25.2 }]],
    ]);
    // Never the third-party payer reassignment.
    for (const call of api.transactions.confirm.mock.calls) expect(call[2]).not.toHaveProperty("reassignClientToInvoice");
  });

  it.each([
    ["a changed order reference", () => [luxInvoice(5582125, "261018825399"), luxInvoice(5577728, "261018825247")]],
    ["a removed order reference", () => [{ ...luxInvoice(5582125, "x"), notes: "Bussipilet" }, luxInvoice(5577728, "261018825247")]],
    ["a newly competing invoice", () => [luxInvoice(5582125, "261018825312"), luxInvoice(5577728, "261018825247"), luxInvoice(5590001, "261018825247")]],
  ])("treats %s between preview and execute as plan drift with zero writes", async (_label, next) => {
    const { api, operations, setPurchases } = setupLux();
    const dry = await operations.prepareExactConfirm({ minConfidence: undefined, blockOnDuplicate: undefined });
    if (!dry.ok) throw new Error("prepare failed");
    setPurchases(next());
    const executed = operations.executeExactConfirm({ minConfidence: undefined, blockOnDuplicate: undefined, planHandle: dry.value.planHandle });
    await expect(executed).rejects.toBeInstanceOf(ReconciliationOperationFailedError);
    await executed.catch((error: unknown) => {
      expect((error as ReconciliationOperationFailedError).failure.kind).toBe("plan_drift");
    });
    expect(api.transactions.update).not.toHaveBeenCalled();
    expect(api.transactions.confirm).not.toHaveBeenCalled();
  });

  it("stops before registering when the order reference changes after the execute projection, reporting the client update truthfully", async () => {
    const { api, operations, setPurchases } = setupLux();
    const dry = await operations.prepareExactConfirm({ minConfidence: undefined, blockOnDuplicate: undefined });
    if (!dry.ok) throw new Error("prepare failed");
    // The first client write lands; the invoice notes change right after it.
    api.transactions.update.mockImplementationOnce(async () => {
      setPurchases([luxInvoice(5582125, "261018825312"), luxInvoice(5577728, "261018825999")]);
      return {};
    });
    const executed = await operations.executeExactConfirm({ minConfidence: undefined, blockOnDuplicate: undefined, planHandle: dry.value.planHandle });
    if (!executed.ok) throw new Error("execute failed");
    expect(api.transactions.update).toHaveBeenCalledTimes(1);
    expect(api.transactions.confirm).not.toHaveBeenCalled();
    const report = executed.value.executionReport;
    expect(report.command_partitions.completed.map(c => c.command_id)).toEqual(["recon-update-client-tx-14377009"]);
    expect(report.stop_reason).toEqual(expect.objectContaining({ command_id: "recon-confirm-invoice-tx-14377009", code: "transaction_material_drift" }));
    expect(report.mutation_may_have_occurred).toBe(true);
  });

  // A paid or draft invoice that carries the same reference must not be
  // filtered out before the reference search: the open one is then not the
  // only invoice the payment names.
  it.each([
    ["a paid invoice of another supplier", { payment_status: "PAID", clients_id: 9900, client_name: "Other OÜ" }, "ambiguous_invoice_candidates: purchase_invoice #5570001, purchase_invoice #5577728"],
    ["a draft invoice", { status: "PROJECT" }, "ambiguous_invoice_candidates: purchase_invoice #5570001, purchase_invoice #5577728"],
  ])("does not confirm when %s carries the same order number", async (_label, overrides, reason) => {
    const { api, operations, setPurchases } = setupLux();
    setPurchases([
      luxInvoice(5582125, "261018825312"),
      luxInvoice(5577728, "261018825247"),
      { ...luxInvoice(5570001, "261018825247"), ...overrides } as LuxInvoice,
    ]);
    const dry = await operations.prepareExactConfirm({ minConfidence: undefined, blockOnDuplicate: undefined });
    if (!dry.ok) throw new Error("prepare failed");
    expect(dry.value.projection.confirms.map(c => [c.transactionId, c.invoiceId])).toEqual([[14377017, 5582125]]);
    expect(dry.value.projection.skipped).toEqual([{ transaction_id: 14377009, reason: expect.stringContaining(reason) }]);
    expect(api.transactions.update).not.toHaveBeenCalled();
  });

  it("sends a payment naming only a paid invoice to review instead of another open invoice", async () => {
    const { operations, setPurchases } = setupLux();
    // Only the paid invoice carries the order number; the open same-amount
    // invoice of another supplier carries none.
    setPurchases([
      luxInvoice(5582125, "261018825312"),
      { ...luxInvoice(5577728, "261018825247"), payment_status: "PAID" },
      { ...luxInvoice(5590002, "x"), notes: null, clients_id: 9900, client_name: "Other OÜ" } as unknown as LuxInvoice,
    ]);
    for (const minConfidence of [undefined, 50]) {
      const dry = await operations.prepareExactConfirm({ minConfidence, blockOnDuplicate: undefined });
      if (!dry.ok) throw new Error("prepare failed");
      expect(dry.value.projection.confirms.map(c => c.transactionId)).not.toContain(14377009);
      expect(dry.value.projection.skipped).toContainEqual({
        transaction_id: 14377009,
        reason: expect.stringContaining("document_reference_review: purchase_invoice #5577728 is named in the payment text but its payment status is PAID"),
      });
    }
  });

  it("leaves suggestion scores unchanged", async () => {
    const { operations } = setupLux();
    const outcome = await operations.suggestMatches({ minConfidence: 30, blockOnDuplicate: undefined });
    if (!outcome.ok) throw new Error("suggest failed");
    // exact_amount 40 + client_name_partial 10 + document_reference 30 = 80.
    expect(outcome.value.matches.map(row => [row.transaction_id, row.best_match.id, row.best_match.confidence])).toEqual([
      [14377009, 5577728, 80],
      [14377017, 5582125, 80],
    ]);
  });
});

// --- Exchange-difference line (owner decision 2026-12-14) ----------------------
// Wise card payment of 20 USD debited 18.64 EUR; the USD invoice is booked at
// the ECB rate: 18.52 EUR base. The confirm pays the invoice its base and books
// the difference on the FX account, so the invoice ends PAID.
describe("exchange-difference line on a EUR payment of a foreign invoice", () => {
  const wiseFxRow = (amount: number) => ({
    id: 4001, status: "PROJECT", is_deleted: false, type: "C", amount, cl_currencies_id: "EUR",
    clients_id: 77, date: "2026-12-03", accounts_dimensions_id: 9, accounts_id: 1020, bank_account_name: "Acme Cloud LLC",
    description: "WISE:CARD_TRANSACTION-123456 [wise_reviewed] fx=USD:20.00 Wise fee not separated (included) Acme Cloud LLC [source_direction=OUT]",
  });
  const usdInvoice = () => ({
    id: 7001, number: "INV-7001", clients_id: 77, client_name: "Acme Cloud LLC", cl_currencies_id: "USD",
    gross_price: 20, currency_rate: 1.0799, base_gross_price: 18.52, payment_status: "", status: "CONFIRMED", liability_accounts_id: 2310, create_date: "2026-12-01",
  });
  const fxAccount = { id: 8500, name_est: "Kasum/kahjum valuutakursi muutustest", account_type_est: "Tulud", is_valid: true, allows_dimensions: false, transaction_out_bindable: true };

  function setupFx(amount: number) {
    return setup({
      transactions: {
        invalidateListCache: vi.fn(),
        listAll: vi.fn().mockResolvedValue([wiseFxRow(amount)]),
        get: vi.fn().mockResolvedValue(wiseFxRow(amount)),
        update: vi.fn().mockResolvedValue({}),
        withConfirmLock: async (_key: unknown, run: () => Promise<unknown>) => run(), confirm: vi.fn().mockResolvedValue({}),
        delete: vi.fn().mockResolvedValue({}),
      },
      saleInvoices: { invalidateListCache: vi.fn(), listAll: vi.fn().mockResolvedValue([]) },
      purchaseInvoices: { invalidateListCache: vi.fn(), listAll: vi.fn().mockResolvedValue([usdInvoice()]) },
      readonly: {
        getBankAccounts: vi.fn().mockResolvedValue([]),
        getAccountDimensions: vi.fn().mockResolvedValue([]),
        getInvoiceInfo: vi.fn().mockResolvedValue({ invoice_company_name: "Test OÜ" }),
        getAccounts: vi.fn().mockResolvedValue([fxAccount]),
      },
    });
  }

  it.each([
    [18.64, 0.12, "loss"],
    [18.40, -0.12, "gain"],
  ] as const)("executes the reviewed plan with the invoice base plus the FX row (%s EUR → %s %s)", async (amount, fxRow, direction) => {
    const { api, operations } = setupFx(amount);
    const dry = await operations.prepareExactConfirm({ minConfidence: undefined, blockOnDuplicate: undefined });
    if (!dry.ok) throw new Error("prepare failed");
    expect(dry.value.projection.confirms[0]?.fxDifference).toMatchObject({ invoiceAmount: 18.52, accountsId: 8500, direction });
    const outcome = await operations.executeExactConfirm({ minConfidence: undefined, blockOnDuplicate: undefined, planHandle: dry.value.planHandle });
    expect(outcome.ok).toBe(true);
    expect(api.transactions.confirm).toHaveBeenCalledTimes(1);
    expect(api.transactions.confirm.mock.calls[0][1]).toEqual([
      { related_table: "purchase_invoices", related_id: 7001, amount: 18.52 },
      { related_table: "accounts", related_id: 8500, amount: fxRow },
    ]);
    expect(api.transactions.confirm.mock.calls[0][2]).toMatchObject({ fxDifferenceAccountsId: 8500 });
    expect(api.readonly.getAccounts).toHaveBeenLastCalledWith({ fresh: true });
  });

  it("refuses execute as plan drift when the FX account changes after review", async () => {
    const { api, operations } = setupFx(18.64);
    const dry = await operations.prepareExactConfirm({ minConfidence: undefined, blockOnDuplicate: undefined });
    if (!dry.ok) throw new Error("prepare failed");
    api.readonly.getAccounts.mockResolvedValue([{ ...fxAccount, is_valid: false }]);
    await expect(operations.executeExactConfirm({ minConfidence: undefined, blockOnDuplicate: undefined, planHandle: dry.value.planHandle }))
      .rejects.toMatchObject({ failure: { category: "plan_drift" } });
    expect(api.transactions.confirm).not.toHaveBeenCalled();
  });

  it("lists the exchange-difference line as a warning in the full dry-run output too", async () => {
    const { operations } = setupFx(18.64);
    const dry = await operations.prepareExactConfirm({ minConfidence: undefined, blockOnDuplicate: undefined });
    if (!dry.ok) throw new Error("prepare failed");
    const payload = renderExactMatchPayload({ mode: "DRY_RUN", projection: dry.value.projection, planHandle: dry.value.planHandle });
    const compact = renderExactMatchCompact({ mode: "DRY_RUN", projection: dry.value.projection, planHandle: dry.value.planHandle });
    const compactLine = compact.summary.warnings?.find(warning => warning.code === "fx_difference_line")?.message;
    expect(compactLine).toBeDefined();
    expect(payload.warnings).toContain(`fx_difference_line: ${compactLine}`);
    expect(payload.results[0]).toHaveProperty("fx_difference");
  });

  it("suggests the invoice base and the FX row instead of the bank amount", async () => {
    const { operations } = setupFx(18.64);
    const outcome = await operations.suggestMatches({ minConfidence: undefined, blockOnDuplicate: undefined });
    if (!outcome.ok) throw new Error("suggest failed");
    const row = outcome.value.matches[0]!;
    expect(row.distribution).toEqual({ related_table: "purchase_invoices", related_id: 7001, amount: 18.52 });
    expect(row.fx_difference_distribution).toEqual({ related_table: "accounts", related_id: 8500, amount: 0.12 });
    expect(row.fx_note).toContain("0.12 EUR exchange loss (exchange difference incl. Wise fee) goes to account 8500");
    expect(row.fx_note).toContain("Confirm with both rows.");
    expect(row.notes).toBeUndefined();
  });

  it("routes an exchange gain to the auto-confirm plan, never to confirm_transaction (Neon #6)", async () => {
    const { operations } = setupFx(18.40);
    const outcome = await operations.suggestMatches({ minConfidence: undefined, blockOnDuplicate: undefined });
    if (!outcome.ok) throw new Error("suggest failed");
    const row = outcome.value.matches[0]!;
    expect(row.fx_difference_distribution).toEqual({ related_table: "accounts", related_id: 8500, amount: -0.12 });
    expect(row.fx_note).not.toContain("Confirm with both rows");
    expect(row.fx_note).toContain("confirm_transaction refuses");
    expect(row.fx_note).toContain('"execute_auto_confirm" with transaction_ids: [4001]');
  });

  it("suggests no distribution and asks for review above the limit", async () => {
    const { operations } = setupFx(19.60);
    const outcome = await operations.suggestMatches({ minConfidence: undefined, blockOnDuplicate: undefined });
    if (!outcome.ok) throw new Error("suggest failed");
    const row = outcome.value.matches[0]!;
    expect(row.distribution).toBeUndefined();
    expect(row.fx_difference_distribution).toBeUndefined();
    expect(row.manual_review_required).toContain("fx_difference_review");
  });

  describe("ECB check of a held invoice's rate", () => {
    afterEach(() => vi.unstubAllGlobals());

    it("says in the dry-run hold and the suggestion that the invoice's rate deviates from ECB", async () => {
      // The invoice carries 1.0799; ECB published 1.0500 for 2026-12-01 (2.85 % off).
      vi.stubGlobal("fetch", wiseEcbFetch({ USD: "1.0500" }));
      const { operations } = setupFx(19.60);
      const dry = await operations.prepareExactConfirm({ minConfidence: undefined, blockOnDuplicate: undefined });
      if (!dry.ok) throw new Error("prepare failed");
      expect(dry.value.projection.confirms).toEqual([]);
      expect(dry.value.projection.skipped).toEqual([{ transaction_id: 4001, reason: expect.stringMatching(
        /^fx_difference_review: purchase_invoice #7001 .*more than the 1\.00 EUR limit.* The invoice's rate 1\.0799 differs from the ECB rate 1\.05 of 2026-12-01 by 2\.85 %: at the ECB rate its EUR base would be 19\.05 EUR/s) }]);
      const suggest = await operations.suggestMatches({ minConfidence: undefined, blockOnDuplicate: undefined });
      if (!suggest.ok) throw new Error("suggest failed");
      expect(suggest.value.matches[0]!.manual_review_required).toMatch(/fx_difference_review.*differs from the ECB rate 1\.05/s);
    });

    it("executes a plan whose dry run carried the ECB note on a held row (no plan_drift)", async () => {
      vi.stubGlobal("fetch", wiseEcbFetch({ USD: "1.0500" }));
      const { api, operations } = setupFx(19.60);
      const args = { minConfidence: undefined, blockOnDuplicate: undefined };
      const dry = await operations.prepareExactConfirm(args);
      if (!dry.ok) throw new Error("prepare failed");
      expect(dry.value.projection.skipped[0]?.reason).toContain("differs from the ECB rate");
      const outcome = await operations.executeExactConfirm({ ...args, planHandle: dry.value.planHandle });
      expect(outcome.ok).toBe(true);
      expect(api.transactions.confirm).not.toHaveBeenCalled();
    });

    it("notes a skipped check and still holds when the ECB is unreachable", async () => {
      const { api, operations } = setupFx(19.60);
      // Another date than above: the module ECB cache holds final rates.
      api.purchaseInvoices.listAll.mockResolvedValue([{ ...usdInvoice(), create_date: "2026-11-30" }]);
      const dry = await operations.prepareExactConfirm({ minConfidence: undefined, blockOnDuplicate: undefined });
      if (!dry.ok) throw new Error("prepare failed");
      expect(dry.value.projection.skipped[0]?.reason).toMatch(/^fx_difference_review: .*ECB rate check skipped: the ECB rate could not be fetched/s);
    });
  });
});
