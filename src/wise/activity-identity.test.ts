import { describe, expect, it } from "vitest";
import { makeJournal, makePosting, makeTransaction } from "../__fixtures__/accounting.js";
import { baseInput, reviewedInput, setup as setupWiseOperations } from "../__fixtures__/wise-operations.js";
import type { Journal, Transaction } from "../types/api.js";
import { renderWiseImportCompact, renderWiseImportFull } from "./presenter.js";

const id = "CARD_TRANSACTION-123";
const date = "2026-03-01";
const companyName = "Example OÜ";
const selection = reviewedInput(id, 12);

function csv(key: string, fee = false) {
  const amount = fee ? "11.90" : "12";
  const header = "ID,Status,Direction,Created on,Finished on,Source fee amount,Source fee currency,Target fee amount,Target fee currency,Source name,Source amount (after fees),Source currency,Target name,Target amount (after fees),Target currency,Exchange rate,Reference,Batch,Created by,Category,Note";
  const line = [key, "COMPLETED", "OUT", date, date, fee ? "0.10" : "0", "EUR", "0", "EUR",
    companyName, amount, "EUR", "Vendor AS", amount, "EUR", "1", "", "", "", "General", ""].join(",");
  return baseInput("base64:csv:" + Buffer.from(header + "\n" + line + "\n").toString("base64"));
}

function setup(overrides: Partial<Transaction> = {}, journals: Journal[] = []) {
  const tx = makeTransaction({
    id: 33, accounts_dimensions_id: 5, amount: 12, date, bank_account_name: "Vendor AS",
    description: "WISE:" + id + " [wise_reviewed] Vendor AS [source_direction=OUT]", ...overrides,
  });
  const { api, operations } = setupWiseOperations();
  api.readonly.getInvoiceInfo.mockResolvedValue({ invoice_company_name: companyName });
  api.transactions.listAll.mockResolvedValue([tx]);
  api.journals.listAllWithPostings.mockResolvedValue(journals);
  return operations;
}

describe("Wise reviewed payment identity", () => {
  it("ignores case and repeated spacing but holds a different legal name or day", async () => {
    const same = await setup({ bank_account_name: " VENDOR   as " }).prepare(csv(id));
    expect(same.ok && same.value.commands).toEqual([]);
    for (const change of [{ date: "2026-03-02" }, { bank_account_name: "Vendor OÜ" }]) {
      const result = await setup(change).prepare(csv(id));
      expect(!result.ok && result.error.code).toBe("wise_activity_csv_conflict");
    }
  });
  const aliases = [" " + id, id + " ", id.toLowerCase(), "CARD_TRANSACTION-0123", id + ":EUR", id + ":GBP-2", "WISE:" + id];
  it.each(aliases)("blocks a later CSV fee and principal under alias [%s]", async key => {
    const result = await setup().prepare(csv(key, true));
    expect(!result.ok && result.error.code).toBe("wise_activity_csv_conflict");
  });
  it.each(aliases)("blocks an earlier CSV principal under alias [%s] even when the amount differs", async key => {
    const result = await setup({ amount: 11.90, description: "WISE:" + key + " Vendor AS [source_direction=OUT]" }).prepare(selection);
    expect(!result.ok && result.error.code).toBe("wise_activity_review_required");
  });
  it("does not grant a skip to an alias even when the amounts agree", async () => {
    const result = await setup().prepare(csv("CARD_TRANSACTION-0123"));
    expect(!result.ok && result.error.code).toBe("wise_activity_csv_conflict");
  });
  it("reports an alias without claiming a valid registration journal is missing", async () => {
    const registration = makeJournal(date, [makePosting(1010, "C", 12, undefined, { accounts_dimensions_id: 5 })],
      { id: 700, operations_id: 33, operation_type: "TRANSACTION", document_number: id });
    const result = await setup({ status: "CONFIRMED" }, [registration]).prepare(csv("CARD_TRANSACTION-0123"));
    if (result.ok) throw new Error("expected a conflict");
    expect(result.error.message).toContain("Wise ID");
    expect(result.error.message).not.toContain("registration journal");
  });
  it("holds an earlier fee alias even without a main leg", async () => {
    const result = await setup({ amount: 0.10, description: "WISE:FEE:CARD_TRANSACTION-0123 fee [source_direction=OUT]" }).prepare(selection);
    expect(!result.ok && result.error.code).toBe("wise_activity_review_required");
  });
  it("holds a conflicting counterparty even with an otherwise identical tag", async () => {
    const result = await setup({ bank_account_name: "Other" }).prepare(selection);
    expect(!result.ok && result.error.code).toBe("wise_activity_review_required");
  });
  it.each(["PROJECT", "CONFIRMED"])("holds a %s row with a separate same-ID fee journal", async status => {
    const fee = makeJournal(date, [makePosting(1010, "C", 0.1, undefined, { accounts_dimensions_id: 5 })],
      { id: 701, document_number: "WISE:FEE:CARD_TRANSACTION-0123:EUR" });
    const registration = makeJournal(date, [makePosting(1010, "C", 12, undefined, { accounts_dimensions_id: 5 })],
      { id: 700, operations_id: 33, operation_type: "TRANSACTION", document_number: id });
    const journals = status === "CONFIRMED" ? [fee, registration] : [fee];
    const result = await setup({ status }, journals).prepare(selection);
    expect(!result.ok && result.error.code).toBe("wise_activity_review_required");
    const reimport = await setup({ status }, journals).prepare(csv(id));
    expect(!reimport.ok && reimport.error.code).toBe("wise_activity_csv_conflict");
  });
  it("holds the fee draft if a conflicting reviewed alias appears before confirmation", async () => {
    const { api, operations } = setupWiseOperations();
    const input = csv("CARD_TRANSACTION-0123", true);
    const dry = await operations.prepare(input);
    if (!dry.ok) throw new Error(dry.error.code);
    const stored: Transaction[] = [];
    api.transactions.listAll.mockImplementation(async () => [...stored]);
    api.transactions.create.mockImplementation(async (payload: Partial<Transaction>) => {
      const created_object_id = stored.length + 100;
      stored.push({ ...payload, id: created_object_id, status: "PROJECT" } as Transaction);
      if (stored.length === 2) stored.push(makeTransaction({
        id: 33, amount: 12, date, accounts_dimensions_id: 5, bank_account_name: "Vendor AS",
        description: "WISE:" + id + " [wise_reviewed] Vendor AS [source_direction=OUT]",
      }));
      return { created_object_id };
    });
    const result = await operations.execute({ ...input, planHandle: dry.value.planHandle, approvedCommandDigest: dry.value.approvedCommandDigest });
    if (!result.ok) throw new Error(result.error.code);
    expect(api.transactions.create).toHaveBeenCalledTimes(2);
    expect(api.transactions.confirm).not.toHaveBeenCalled();
    expect(result.value.skipped).toContainEqual(expect.objectContaining({ reviewed_draft_conflict_id: id }));
  });

  it("rechecks alias conflicts when a reviewed draft appears just before a CSV create", async () => {
    const { api, operations } = setupWiseOperations();
    const input = csv("CARD_TRANSACTION-0123", true);
    const dry = await operations.prepare(input);
    if (!dry.ok) throw new Error(dry.error.code);
    expect(dry.value.commands.map(c => c.action)).toEqual(["main_create", "fee_create_and_confirm"]);
    api.transactions.listAll.mockResolvedValueOnce([]).mockResolvedValue([makeTransaction({
      amount: 12, date, accounts_dimensions_id: 5, bank_account_name: "Vendor AS",
      description: "WISE:" + id + " [wise_reviewed] Vendor AS [source_direction=OUT]",
    })]);
    const result = await operations.execute({ ...input, planHandle: dry.value.planHandle, approvedCommandDigest: dry.value.approvedCommandDigest });
    if (!result.ok) throw new Error(result.error.code);
    const compact = renderWiseImportCompact({ data: result.value });
    expect(compact.summary.blockers).toContainEqual(expect.objectContaining({
      code: "wise_activity_csv_conflict", item_id: id, message: expect.stringContaining("data row 1 (" + id + ")"),
    }));
    const full = renderWiseImportFull(result.value).content[0]!.text;
    expect(full).toContain("data row 1 (" + id + ")");
    expect(full).toContain("Wise ID");
    expect(full).toContain("fee");
    expect(api.transactions.create).not.toHaveBeenCalled();
    expect(api.transactions.confirm).not.toHaveBeenCalled();
  });
  it.each(["wrong_sign", "wrong_amount", "missing", "valid"])("checks the confirmed movement (%s)", async kind => {
    const journals = kind === "missing" ? [] : [makeJournal(date, [
      makePosting(1010, kind === "wrong_sign" ? "D" : "C", kind === "wrong_amount" ? 11 : 12, undefined, { accounts_dimensions_id: 5 }),
    ], { id: 700, operations_id: 33, operation_type: "TRANSACTION" })];
    const result = await setup({ status: "CONFIRMED" }, journals).prepare(selection);
    if (kind === "valid") expect(result.ok && result.value.skipped[0]?.kind).toBe("already_imported");
    else expect(!result.ok && result.error.code).toBe("wise_activity_review_required");
    const reimport = await setup({ status: "CONFIRMED" }, journals).prepare(csv(id));
    if (kind === "valid") expect(reimport.ok && reimport.value.skipped[0]?.kind).toBe("already_imported");
    else expect(!reimport.ok && reimport.error.code).toBe("wise_activity_csv_conflict");
  });
});
