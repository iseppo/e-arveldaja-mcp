import { describe, expect, it, vi } from "vitest";
import { makeJournal, makePosting } from "../__fixtures__/accounting.js";
import { setup as setupOperations, reviewedInput } from "../__fixtures__/wise-operations.js";

vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));
vi.mock("../progress.js", () => ({ reportProgress: vi.fn() }));
vi.mock("../cache-control.js", () => ({ clearRuntimeCaches: vi.fn() }));

const card = "CARD_TRANSACTION-101";
const transfer = "TRANSFER-101";

function journal(document_number: string, amount: number, id = 700, date = "2026-03-01") {
  return makeJournal(date, [
    makePosting(1010, "C", amount, undefined, { accounts_dimensions_id: 5 }),
    makePosting(5000, "D", amount),
  ], { id, document_number });
}

function setup(id: string) {
  const { api, operations } = setupOperations();
  api.readonly.getInvoiceInfo.mockResolvedValue({ invoice_company_name: "Example OÜ" });
  const input = reviewedInput(id, 12);
  const { create } = api.transactions;
  const { listAllWithPostings } = api.journals;
  return { input, operations, listAllWithPostings, create };
}

describe("fileless Wise journal checks", () => {
  it.each([
    [transfer, [journal("INV-123", 12)]],
    [transfer, [{ ...journal("INV-123", 12), id: undefined }]],
    [transfer, [journal("PAY-123", 12, 700, "2026-03-02")]],
    [transfer, [journal("WISE:FEE:TRANSFER-101", 0.1)]],
    [transfer, [journal("WISE:TRANSFER-000101", 13)]],
    [card, [journal(card, 13)]],
    [card, [journal(card, 12, 700, "2026-02-20")]],
    [card, [journal(card, 12), journal("INV-123", 12, 701)]],
    [card, [journal(card, 12), journal("WISE:FEE:CARD_TRANSACTION-101", 0.1, 701)]],
    [card, [journal("WISE:CARD_TRANSACTION-101", 11.9), journal("WISE:FEE:CARD_TRANSACTION-101", 0.1, 701)]],
    [card, [journal("WISE:CARD_TRANSACTION-101:EUR-2", 7, 700, "2026-02-20")]],
    [card, [journal("BANK:WISE:FEE:CARD_TRANSACTION-101:GBP", 0.5)]],
  ] as const)("holds %s with conflicting journal %j", async (id, journals) => {
    const { operations, input, listAllWithPostings, create } = setup(id);
    listAllWithPostings.mockResolvedValue(journals);
    const result = await operations.prepare(input);
    expect(!result.ok && result.error.code).toBe("wise_activity_review_required");
    expect(create).not.toHaveBeenCalled();
  });

  it("names the conflicting journal ids in the hold message", async () => {
    const { operations, input, listAllWithPostings } = setup(transfer);
    listAllWithPostings.mockResolvedValue([journal("INV-123", 12, 712)]);
    const result = await operations.prepare(input);
    expect(!result.ok && result.error.code).toBe("wise_activity_review_required");
    expect(!result.ok && result.error.message).toContain("candidate_journal_ids: 712");
  });

  it("keeps an exact covered card payment as already journalized", async () => {
    const { operations, input, listAllWithPostings } = setup(card);
    listAllWithPostings.mockResolvedValue([journal(card, 12)]);
    const result = await operations.prepare(input);
    if (!result.ok) throw new Error(result.error.code);
    expect(result.value.commands).toEqual([]);
    expect(result.value.alreadyJournalized).toHaveLength(1);
  });

  it.each([card, transfer])("rechecks the journal snapshot before writing %s", async id => {
    const { operations, input, listAllWithPostings, create } = setup(id);
    const preview = await operations.prepare(input);
    if (!preview.ok) throw new Error(preview.error.code);
    listAllWithPostings.mockResolvedValueOnce([]).mockResolvedValue([journal("WISE:FEE:" + id, 0.1)]);
    const result = await operations.execute({ ...input, planHandle: preview.value.planHandle,
      approvedCommandDigest: preview.value.approvedCommandDigest, approvedWiseIds: [id] });
    expect(result.ok && result.value.skipped.some(skip => skip.kind === "error")).toBe(true);
    expect(create).not.toHaveBeenCalled();
  });
});
