import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it, vi } from "vitest";
import { createTestRuntimeSafetyContext } from "../__fixtures__/runtime-safety.js";
import { registerWiseImportTools } from "../tools/wise-import.js";
import { registerProcessBankInputTool } from "../guided/process-bank-input.js";
import { parseToolPayload } from "../__fixtures__/mcp-response.js";
import type { WiseActivityPayload } from "../wise/activity-handler.js";
import type { WiseFailurePayload } from "../wise/presenter.js";
import { setup } from "../__fixtures__/wise-operations.js";
import { makeJournal, makePosting } from "../__fixtures__/accounting.js";

vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));
vi.mock("../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../cache-control.js", () => ({ clearRuntimeCaches: vi.fn() }));

function selection() {
  const payment = {
    id: "id1=", type: "CARD_PAYMENT", resource: { type: "CARD_TRANSACTION", id: "123" },
    title: "Paid <strong>Store</strong>", status: "COMPLETED", primaryAmount: "12 EUR", visibleOn: "2026-03-02T00:00:00Z",
    verified: { wise_id: "CARD_TRANSACTION-123", direction: "OUT", amount_eur: "12.00", booking_date: "2026-03-02",
      counterparty: "Store", fee_free_third_party_settled_on_balance: true },
  };
  return {
    profileId: 1, balanceId: 2, companyName: "Example OÜ", date_from: "2026-03-01", date_to: "2026-03-31",
    incomingIds: [], outgoingIds: ["id1=", "id2="],
    activities: [payment, { ...payment, id: "id2=", resource: { type: "CARD_TRANSACTION", id: "124" },
      primaryAmount: "10 USD", secondaryAmount: "12 EUR", verified: undefined }],
  };
}

describe.each(["import_wise_transactions", "process_bank_input"])("%s reviewed Wise payments", name => {
  it("reports the conflicting CSV record and fields when no other eligible rows remain", async () => {
    const { api, runtimeSafetyContext } = setup();
    const issue = vi.spyOn(runtimeSafetyContext.planStore, "issue");
    api.transactions.listAll.mockResolvedValue([{
      id: 33, accounts_dimensions_id: 5, amount: 12, date: "2026-03-01", status: "PROJECT",
      bank_account_name: "Stored merchant", description: "WISE:CARD_TRANSACTION-123 [wise_reviewed] Stored merchant [source_direction=OUT]",
    }]);
    const header = "ID,Status,Direction,Created on,Finished on,Source fee amount,Source fee currency,Target fee amount,Target fee currency,Source name,Source amount (after fees),Source currency,Target name,Target amount (after fees),Target currency,Exchange rate,Reference,Batch,Created by,Category,Note";
    const row = "CARD_TRANSACTION-123,COMPLETED,OUT,2026-03-02 10:00:00,2026-03-02 10:00:00,0,EUR,0,EUR,Example OÜ,12,EUR,CSV merchant,12,EUR,1,,,,General,";
    const csv = [header, row.replace("123", "124").replace("COMPLETED", "CANCELLED"), row].join("\n");
    const server = new McpServer({ name: "test", version: "1" });
    const register = name === "process_bank_input" ? registerProcessBankInputTool : registerWiseImportTools;
    register(server, api as never, runtimeSafetyContext);
    const client = new Client({ name: "test", version: "1" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(ct), server.connect(st)]);
    try {
      const result = await client.callTool({ name, arguments: {
        accounts_dimensions_id: 5, file_path: "base64:csv:" + Buffer.from(csv).toString("base64"),
        ...(name === "process_bank_input" ? { mode: "prepare" } : {}),
      } });
      expect(result.isError).toBe(true);
      const payload = parseToolPayload<WiseFailurePayload>((result.content as Array<{text: string}>)[0]!.text);
      expect(payload).toMatchObject({ code: "wise_activity_csv_conflict", retry: "never", mutation_occurred: false });
      expect(payload.error).toContain("data row 2 (CARD_TRANSACTION-123)");
      expect(payload.error).toContain("booking date");
      expect(payload.error).toContain("counterparty");
      expect(JSON.stringify(payload)).not.toContain("merchant");
      expect(issue).not.toHaveBeenCalled();
      expect(api.transactions.create).not.toHaveBeenCalled();
    } finally {
      await Promise.allSettled([client.close(), server.close()]);
    }
  });

  it("returns the FX-at-reconciliation note for a fileless foreign card payment of a foreign invoice", async () => {
    const { api, runtimeSafetyContext } = setup();
    api.readonly.getInvoiceInfo.mockResolvedValue({ invoice_company_name: "Example OÜ" });
    Object.assign(api, { purchaseInvoices: { invalidateListCache: vi.fn(), listAll: vi.fn().mockResolvedValue([{
      id: 61, number: "USD-61", client_name: "Store", create_date: "2026-03-02", status: "CONFIRMED",
      cl_currencies_id: "USD", gross_price: 20, base_gross_price: 18.52,
    }]) } });
    const card = {
      id: "fx1=", type: "CARD_PAYMENT", resource: { type: "CARD_TRANSACTION", id: "201" },
      title: "<strong>Store</strong>", status: "COMPLETED", primaryAmount: "20 USD", secondaryAmount: "18.64 EUR",
      visibleOn: "2026-03-02T00:00:00Z",
      verified: { wise_id: "CARD_TRANSACTION-201", direction: "OUT", amount_eur: "18.64", booking_date: "2026-03-02",
        counterparty: "Store", foreign_card_payment_settled_in_eur: true, foreign_amount: "20.00", foreign_currency: "USD" },
    };
    const wiseActivity = { ...selection(), outgoingIds: ["fx1="], activities: [card] };
    const server = new McpServer({ name: "test", version: "1" });
    const register = name === "process_bank_input" ? registerProcessBankInputTool : registerWiseImportTools;
    register(server, api as never, runtimeSafetyContext);
    const client = new Client({ name: "test", version: "1" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(ct), server.connect(st)]);
    try {
      const result = await client.callTool({ name, arguments: { accounts_dimensions_id: 5, wise_activity: wiseActivity } });
      expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
      const payload = parseToolPayload<WiseActivityPayload>((result.content as Array<{text: string}>)[0]!.text);
      expect(payload.drafts).toMatchObject([{ wise_id: "CARD_TRANSACTION-201", amount_eur: 18.64 }]);
      expect(payload.foreign_invoice_notes).toEqual([{ wise_id: "CARD_TRANSACTION-201", invoice_id: 61,
        message: expect.stringContaining("rule foreign_amount_exact") }]);
      expect(api.transactions.create).not.toHaveBeenCalled();
    } finally {
      await Promise.allSettled([client.close(), server.close()]);
    }
  });

  // Owner run 2026-12-17 (A-S1, A-S6).
  it("shows the verified reference, explains held asset fees, and asks salary or advance for a payroll recipient", async () => {
    const { api, runtimeSafetyContext } = setup();
    api.readonly.getInvoiceInfo.mockResolvedValue({ invoice_company_name: "Example OÜ" });
    api.clients.listAll.mockResolvedValue([{ id: 8, name: "Mari Maasikas", is_staff: true }]);
    const transfer = {
      id: "tr1=", type: "TRANSFER", resource: { type: "TRANSFER", id: "2550505021" },
      title: "<strong>Mari Maasikas</strong>", description: "Sent", status: "COMPLETED", primaryAmount: "1,200 EUR",
      visibleOn: "2026-03-02T00:00:00Z",
      verified: { wise_id: "TRANSFER-2550505021", direction: "OUT" as const, amount_eur: "1200.00", booking_date: "2026-03-02",
        counterparty: "Mari Maasikas", fee_free_third_party_settled_on_balance: true, reference: "palk" as string | undefined },
    };
    const assetFee = {
      id: "fee1=", type: "BALANCE_ASSET_FEE", resource: { type: "ACCRUAL_CHARGE", id: "28338574" },
      title: "<strong>Wise Assets Europe fee</strong>", status: "COMPLETED", primaryAmount: "0.21 EUR",
      visibleOn: "2026-03-02T19:52:42.263Z",
    };
    const wiseActivity = { ...selection(), outgoingIds: ["tr1=", "fee1="], activities: [transfer, assetFee] };
    const server = new McpServer({ name: "test", version: "1" });
    const register = name === "process_bank_input" ? registerProcessBankInputTool : registerWiseImportTools;
    register(server, api as never, runtimeSafetyContext);
    const client = new Client({ name: "test", version: "1" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(ct), server.connect(st)]);
    try {
      const result = await client.callTool({ name, arguments: { accounts_dimensions_id: 5, wise_activity: wiseActivity } });
      expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
      const payload = parseToolPayload<WiseActivityPayload>((result.content as Array<{text: string}>)[0]!.text);
      expect(payload.drafts).toMatchObject([{ wise_id: "TRANSFER-2550505021", reference: expect.stringMatching(/UNTRUSTED_OCR_START[\s\S]*palk/) }]);
      expect(payload.held).toEqual([{ index: 1, reason: "asset_fee_not_supported" }]);
      expect(payload.held_notes?.asset_fee_not_supported).toContain("If it is already booked, do nothing.");

      delete transfer.verified.reference;
      const held = await client.callTool({ name, arguments: { accounts_dimensions_id: 5, wise_activity: wiseActivity } });
      expect(held.isError).toBe(true);
      const failure = parseToolPayload<WiseFailurePayload>((held.content as Array<{text: string}>)[0]!.text);
      expect(failure).toMatchObject({ code: "wise_activity_review_required", mutation_occurred: false });
      expect(failure.error).toContain("payroll_recipient_salary_or_advance");
      expect(api.transactions.create).not.toHaveBeenCalled();
    } finally {
      await Promise.allSettled([client.close(), server.close()]);
    }
  });

  // Astra high M7: an unsupported activity may already be booked (a repeated selection, a hand journal). The note
  // must not assert a missing booking: check first, book once only when verified missing. No reads for advice.
  it.each(["with", "without"])("advises checking for an existing booking of held interest and fees (%s a prior posting)", async prior => {
    const { api, runtimeSafetyContext } = setup();
    api.journals.listAllWithPostings.mockResolvedValue(prior === "with" ? [makeJournal("2026-03-02",
      [{ ...makePosting(1010, "D", 0.21), accounts_dimensions_id: 5 }, makePosting(8400, "C", 0.21)],
      { id: 701, document_number: "WISE:BALANCE_INTEREST-28338574", title: "Wise interest", registered: true })] : []);
    const held = (id: string, type: string, resource: string) => ({
      id, type, resource: { type: resource, id: "28338574" }, title: "Wise", status: "COMPLETED", primaryAmount: "0.21 EUR",
      visibleOn: "2026-03-02T00:00:00Z",
    });
    const wiseActivity = { ...selection(), incomingIds: ["int1="], outgoingIds: ["fee1="],
      activities: [held("int1=", "BALANCE_INTEREST", "BALANCE_INTEREST"), held("fee1=", "BALANCE_ASSET_FEE", "ACCRUAL_CHARGE")] };
    const server = new McpServer({ name: "test", version: "1" });
    const register = name === "process_bank_input" ? registerProcessBankInputTool : registerWiseImportTools;
    register(server, api as never, runtimeSafetyContext);
    const client = new Client({ name: "test", version: "1" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(ct), server.connect(st)]);
    try {
      const result = await client.callTool({ name, arguments: { accounts_dimensions_id: 5, wise_activity: wiseActivity } });
      expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
      const payload = parseToolPayload<WiseActivityPayload>((result.content as Array<{text: string}>)[0]!.text);
      expect(payload.held).toEqual([{ index: 0, reason: "interest_not_supported" }, { index: 1, reason: "asset_fee_not_supported" }]);
      for (const note of [payload.held_notes?.interest_not_supported, payload.held_notes?.asset_fee_not_supported]) {
        expect(note).toContain("Check the Wise statement and the existing bank rows and journals on the Wise account first.");
        expect(note).toContain("If it is already booked, do nothing.");
        expect(note).toContain("Only if it is verified missing");
        expect(note).not.toContain("Until then the Wise balance differs");
      }
      expect(payload.plan_handle).toBeUndefined();
      expect(api.journals.listAllWithPostings).not.toHaveBeenCalled();
      expect(api.transactions.create).not.toHaveBeenCalled();
    } finally {
      await Promise.allSettled([client.close(), server.close()]);
    }
  });

  it("holds unsupported rows, binds the entire selection, and creates only an approved draft once", async () => {
    const server = new McpServer({ name: "test", version: "1" });
    const create = vi.fn().mockResolvedValue({ created_object_id: 9001 });
    const confirm = vi.fn();
    const update = vi.fn();
    const api = {
      clients: { invalidateListCache: () => undefined, listAll: async () => [{ id: 88, name: "Store AS" }] },
      readonly: {
        getAccountDimensions: async () => [{ id: 5, accounts_id: 1010, title_est: "Wise", is_deleted: false }],
        getBankAccounts: async () => [{ accounts_dimensions_id: 5, account_name_est: "Wise EUR", cl_currencies_id: "EUR" }],
        getInvoiceInfo: async () => ({ invoice_company_name: "Example OÜ" }),
        getVatInfo: async () => ({ tax_refnumber: "12345678", vat_number: null }),
        getAccounts: async () => [{ id: 2610, name_est: "Võlad töövõtjatele", is_valid: true }],
      },
      journals: { invalidateListCache: () => undefined, listAllWithPostings: async () => [] },
      transactions: { connectionFingerprint: "synthetic", invalidateListCache: () => undefined, listAll: async () => [], create, confirm, update },
    };
    const register = name === "process_bank_input" ? registerProcessBankInputTool : registerWiseImportTools;
    register(server, api as never, createTestRuntimeSafetyContext());
    const client = new Client({ name: "test", version: "1" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(ct), server.connect(st)]);
    try {
      const call = (extra: object = {}) => client.callTool({ name,
        arguments: { accounts_dimensions_id: 5, wise_activity: selection(), ...extra } });
      const read = async (extra: object = {}) => {
        const result = await call(extra);
        expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
        return parseToolPayload<WiseActivityPayload>((result.content as Array<{text: string}>)[0]!.text);
      };
      expect((await call({ file_path: "/tmp/unused.csv" })).isError).toBe(true);
      expect((await call({ confirm_own_transfer_ids: ["TRANSFER-1"] })).isError).toBe(true);
      const unverified = selection();
      delete unverified.activities[0]!.verified;
      expect((await read({ wise_activity: unverified })).plan_handle).toBeUndefined();
      const incoming = {
        ...unverified, incomingIds: ["id3="], activities: [...unverified.activities, {
          id: "id3=", type: "TRANSFER", status: "COMPLETED", resource: { type: "TRANSFER", id: "987" },
          title: "From <strong>Buyer AS</strong>", visibleOn: "2026-03-03T22:32:10Z",
          primaryAmount: "<positive>+ 22.50 EUR</positive>",
          verified: { wise_id: "TRANSFER-987", amount_eur: "22.50", booking_date: "2026-03-04",
            counterparty: "Buyer AS", direction: "IN", fee_free_third_party_settled_on_balance: true },
        }],
      };
      const transfer = await read({ wise_activity: incoming });
      expect(transfer.held).toHaveLength(2);
      expect(transfer.drafts).toMatchObject([{ wise_id: "TRANSFER-987", booking_date: "2026-03-04",
        amount_eur: 22.5, direction: "IN", counterparty: expect.stringContaining("Buyer AS") }]);
      expect(transfer.plan_handle).toBeTruthy();
      const prepare = async () => {
        const result = await read();
        expect(result.held).toMatchObject([{ index: 1 }]);
        expect(result.drafts).toMatchObject([{ wise_id: "CARD_TRANSACTION-123", amount_eur: 12, direction: "OUT" }]);
        expect(result.drafts).toMatchObject([{ clients_id: 88, client_match: "exact_name",
          matched_client_name: expect.stringMatching(/UNTRUSTED_OCR_START[\s\S]*Store AS/) }]);
        expect(result.plan_handle).toBeTruthy();
        expect(result.approved_command_digest).toBeTruthy();
        return {
          ...(name === "process_bank_input" ? { mode: "execute" } : { execute: true }),
          plan_handle: result.plan_handle, approved_command_digest: result.approved_command_digest,
          approved_wise_ids: ["CARD_TRANSACTION-123"],
        };
      };
      const first = await prepare();
      expect((await call({ ...first, approved_wise_ids: ["CARD_TRANSACTION-124"] })).isError).toBe(true);
      const changed = selection();
      changed.activities[1]!.primaryAmount = "99 USD";
      expect((await call({ ...await prepare(), wise_activity: changed })).isError).toBe(true);
      const approved = await prepare();
      expect(create).not.toHaveBeenCalled();
      expect((await read(approved)).created).toMatchObject([{ wise_id: "CARD_TRANSACTION-123", api_id: 9001 }]);
      expect((await call(approved)).isError).toBe(true);
      expect(create).toHaveBeenCalledTimes(1);
      expect(create.mock.calls[0]![0]).toMatchObject({ type: "C", description: expect.stringContaining("WISE:CARD_TRANSACTION-123 [wise_reviewed]") });
      create.mockResolvedValueOnce({ code: 200, messages: [] });
      const approveIncoming = {
        ...(name === "process_bank_input" ? { mode: "execute" } : { execute: true }),
        wise_activity: incoming, plan_handle: transfer.plan_handle,
        approved_command_digest: transfer.approved_command_digest, approved_wise_ids: ["TRANSFER-987"],
      };
      const uncertain = await read(approveIncoming);
      expect(uncertain.created).toEqual([]);
      expect(uncertain.skipped).toMatchObject([{ wise_id: "TRANSFER-987", kind: "error", reason: expect.stringContaining("Outcome unknown") }]);
      expect(uncertain.next_step).toContain("before retrying");
      expect((await call(approveIncoming)).isError).toBe(true);
      expect(create).toHaveBeenCalledTimes(2);
      expect(confirm).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
    } finally {
      await Promise.allSettled([client.close(), server.close()]);
    }
  });
});
