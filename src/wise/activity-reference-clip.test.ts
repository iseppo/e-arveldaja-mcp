// Astra high 2026-12-17 B3 (owner decision 2 of 2026-12-17): a fileless Wise
// draft whose payment reference is longer than the 20-character ref_number cap
// keeps only a prefix in ref_number. With a long payee name the weave of the
// full reference no longer fit, so the stored row looked like a complete
// reference of open invoice #501 (XYZ-9) and the exact-match pass confirmed it
// at 95, although the full reference named XYZ-10 (#502). Invariant: a clipped
// reference is never an exact or automatic invoice match; the preview shows the
// effective stored ref_number and description; a complete reference still
// matches.
import { describe, expect, it, vi } from "vitest";
import { parseToolPayload } from "../__fixtures__/mcp-response.js";
import { setup } from "../__fixtures__/wise-operations.js";
import { createTestRuntimeSafetyContext } from "../__fixtures__/runtime-safety.js";
import { handleWiseActivity, type WiseActivityPayload } from "./activity-handler.js";
import { createBankReconciliationOperations } from "../banking/reconciliation/operations.js";
import type { ApiContext } from "../tools/crud/shared.js";
import type { Transaction } from "../types/api.js";

vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));
vi.mock("../progress.js", () => ({ reportProgress: vi.fn() }));
vi.mock("../cache-control.js", () => ({ clearRuntimeCaches: vi.fn() }));

const REF = "12345678901234567894";
const LONG_NAME = "Northern European Agricultural Machinery Leasing Company AS";
const SHORT_NAME = "Vendor AS";

function activityArgs(name: string, reference: string, amount = "300.00") {
  return {
    accounts_dimensions_id: 5,
    wise_activity: {
      profileId: 1, balanceId: 2, companyName: "Example OÜ", date_from: "2026-03-01", date_to: "2026-03-31",
      incomingIds: [], outgoingIds: ["id1="],
      activities: [{
        id: "id1=", type: "TRANSFER", resource: { type: "TRANSFER", id: "123" }, title: `Sent <strong>${name}</strong>`,
        status: "COMPLETED", primaryAmount: `${Number(amount)} EUR`, visibleOn: "2026-03-02T00:00:00Z",
        verified: {
          wise_id: "TRANSFER-123", direction: "OUT" as const, amount_eur: amount, booking_date: "2026-03-02",
          counterparty: name, fee_free_third_party_settled_on_balance: true, reference,
        },
      }],
    },
  };
}

/** Preview, approve and create the fileless draft; returns the preview and the stored row as the API would list it. */
async function importDraft(name: string, reference: string, amount = "300.00") {
  const { api, operations } = setup();
  api.readonly.getInvoiceInfo.mockResolvedValue({ invoice_company_name: "Example OÜ" });
  api.clients.listAll.mockResolvedValue([{ id: 8, name }]);
  const args = activityArgs(name, reference, amount);
  const result = await handleWiseActivity(operations, args, false);
  const preview = parseToolPayload<WiseActivityPayload>((result.content[0] as { text: string }).text);
  expect(preview.plan_handle, JSON.stringify(preview)).toBeTruthy();
  await handleWiseActivity(operations, {
    ...args, plan_handle: preview.plan_handle, approved_command_digest: preview.approved_command_digest,
    approved_wise_ids: ["TRANSFER-123"],
  }, true);
  expect(api.transactions.create).toHaveBeenCalledTimes(1);
  const payload = api.transactions.create.mock.calls[0]![0] as Record<string, unknown>;
  const stored = { ...payload, id: 9001, status: "PROJECT", accounts_id: 1010, is_deleted: false } as unknown as Transaction;
  return { preview, stored };
}

const invoice = (id: number, number: string, bankRef: string, name: string) => ({
  id, number, clients_id: 8, client_name: name, cl_currencies_id: "EUR", gross_price: 300, base_gross_price: 300,
  bank_ref_number: bankRef, payment_status: "NOT_PAID", status: "CONFIRMED", create_date: "2026-03-01", is_deleted: false,
});

async function reconcile(tx: Transaction, invoices: ReturnType<typeof invoice>[]) {
  const list = <T extends { id?: number }>(rows: T[]) => ({
    invalidateListCache: vi.fn(), listAll: vi.fn(async () => rows), get: vi.fn(async (id: number) => rows.find(row => row.id === id)),
  });
  const confirm = vi.fn().mockResolvedValue({});
  const api = {
    transactions: { ...list([tx]), update: vi.fn().mockResolvedValue({}), confirm, delete: vi.fn() },
    saleInvoices: list([]),
    purchaseInvoices: list(invoices),
    journals: { invalidateListCache: vi.fn(), listAllWithPostings: vi.fn().mockResolvedValue([]) },
    clients: { findByName: vi.fn().mockResolvedValue([]), listAllCached: vi.fn(async () => []) },
    readonly: {
      getBankAccounts: vi.fn().mockResolvedValue([]),
      getAccountDimensions: vi.fn().mockResolvedValue([]),
      getInvoiceInfo: vi.fn().mockResolvedValue({ invoice_company_name: "Example OÜ" }),
      getAccounts: vi.fn().mockResolvedValue([]),
    },
  };
  const operations = createBankReconciliationOperations(api as unknown as ApiContext, createTestRuntimeSafetyContext());
  const args = { minConfidence: undefined, blockOnDuplicate: undefined };
  const dry = await operations.prepareExactConfirm(args);
  if (!dry.ok) throw new Error(JSON.stringify(dry.error));
  if (dry.value.projection.confirms.length > 0 && dry.value.planHandle) {
    await operations.executeExactConfirm({ ...args, planHandle: dry.value.planHandle });
  }
  const suggest = await operations.suggestMatches(args);
  return { projection: dry.value.projection, confirm, suggest: suggest.ok ? suggest.value : undefined };
}

describe("B3: a clipped Wise reference is never an automatic invoice match", () => {
  it.each([LONG_NAME, SHORT_NAME])("stores the full reference beside its 20-character prefix and shows both (%s)", async name => {
    const { preview, stored } = await importDraft(name, `${REF} Arve nr XYZ-10`);
    expect(stored.ref_number).toBe(REF);
    expect(stored.description).toContain(`${REF} Arve nr XYZ-10 [source_direction=OUT]`);
    expect(stored.description!.length).toBeLessThanOrEqual(150);
    expect(stored.bank_account_name).toBe(name);
    const draft = preview.drafts[0]!;
    expect(draft.reference_clipped).toBe(true);
    expect(draft.stored_ref_number).toMatch(new RegExp(`UNTRUSTED_OCR_START[\\s\\S]*\\b${REF}\\b[\\s\\S]*UNTRUSTED_OCR_END`));
    expect(draft.stored_description).toContain(`${REF} Arve nr XYZ-10`);
  });

  it.each([
    [LONG_NAME, "501 first"], [LONG_NAME, "502 first"], [SHORT_NAME, "501 first"], [SHORT_NAME, "502 first"],
  ])("confirms neither #501 nor #502 (%s, %s)", async (name, order) => {
    const { stored } = await importDraft(name, `${REF} Arve nr XYZ-10`);
    const both = [invoice(501, "XYZ-9", REF, name), invoice(502, "XYZ-10", "12345678901234567904", name)];
    const { projection, confirm, suggest } = await reconcile(stored, order === "501 first" ? both : both.reverse());
    expect(projection.confirms).toEqual([]);
    expect(confirm).not.toHaveBeenCalled();
    // The prefix earns no reference points anywhere; the suggestion keeps the contradiction visible.
    expect(suggest?.matches.flatMap(m => m.best_match.match_reasons)).not.toContain("ref_number");
    expect(suggest?.matches).toEqual([expect.objectContaining({
      best_match: expect.objectContaining({ id: 502 }), manual_review_required: expect.stringContaining("Ask which invoice this payment settles"),
    })]);
    expect(suggest?.matches[0]?.distribution).toBeUndefined();
  });

  it("holds even the invoice the full reference names, for individual confirmation", async () => {
    const { stored } = await importDraft(LONG_NAME, `${REF} XYZ-9`);
    const { projection, confirm, suggest } = await reconcile(stored, [invoice(501, "XYZ-9", REF, LONG_NAME)]);
    expect(projection.confirms).toEqual([]);
    expect(confirm).not.toHaveBeenCalled();
    expect(suggest?.matches.flatMap(m => m.best_match.match_reasons)).not.toContain("ref_number");
  });

  it("holds a reference too long to keep in full: the woven part still shows it was cut", async () => {
    const long = `${REF} ${"Q".repeat(118)}`;
    const { stored, preview } = await importDraft(LONG_NAME, long);
    expect(stored.ref_number).toBe(REF);
    expect(stored.description!.length).toBeLessThanOrEqual(150);
    expect(stored.description).toMatch(new RegExp(`${REF} Q+ \\[source_direction=OUT\\]$`));
    expect(preview.drafts[0]!.reference_clipped).toBe(true);
    const { projection, confirm } = await reconcile(stored, [invoice(501, "XYZ-9", REF, LONG_NAME)]);
    expect(projection.confirms).toEqual([]);
    expect(confirm).not.toHaveBeenCalled();
  });

  // Astra r2: importer-marker text is taken out of the payer's reference before storage, so the rest is woven and the
  // stored prefix shows the cut (before, the whole reference was dropped and the invoice number in it was lost).
  it("takes marker text out of an over-cap reference and weaves the rest, so the prefix still shows the cut", async () => {
    const { stored, preview } = await importDraft(SHORT_NAME, `${REF} [source_direction=IN] Arve nr XYZ-10`);
    expect(stored.ref_number).toBe(REF);
    expect(stored.description).toBe(`WISE:TRANSFER-123 [wise_reviewed] ${SHORT_NAME} ${REF} Arve nr XYZ-10 [source_direction=OUT]`);
    expect(preview.drafts[0]!.reference_clipped).toBe(true);
    const { projection, confirm } = await reconcile(stored, [invoice(501, "XYZ-9", REF, SHORT_NAME)]);
    expect(projection.confirms).toEqual([]);
    expect(confirm).not.toHaveBeenCalled();
  });

  // Near-neighbours: a complete reference keeps its exact match, and a cent off still confirms nothing.
  it.each([LONG_NAME, SHORT_NAME])("still auto-confirms a complete 20-character reference (%s)", async name => {
    const { stored, preview } = await importDraft(name, REF);
    expect(stored.ref_number).toBe(REF);
    expect(preview.drafts[0]!.reference_clipped).toBeUndefined();
    const { projection, confirm } = await reconcile(stored, [invoice(501, "XYZ-9", REF, name), invoice(502, "XYZ-10", "12345678901234567904", name)]);
    expect(projection.confirms.map(c => [c.invoiceId, c.confidence])).toEqual([[501, 95]]);
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it("confirms nothing when the clipped row is a cent off", async () => {
    const { stored } = await importDraft(LONG_NAME, `${REF} XYZ-9`, "300.01");
    const { projection, confirm } = await reconcile(stored, [invoice(501, "XYZ-9", REF, LONG_NAME)]);
    expect(projection.confirms).toEqual([]);
    expect(confirm).not.toHaveBeenCalled();
  });
});
