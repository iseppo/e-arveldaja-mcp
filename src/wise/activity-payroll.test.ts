import { describe, expect, it, vi } from "vitest";
import { makeJournal, makePosting } from "../__fixtures__/accounting.js";
import { reviewedInput, setup as setupOperations } from "../__fixtures__/wise-operations.js";
import type { WiseRow } from "./types.js";

vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));
vi.mock("../progress.js", () => ({ reportProgress: vi.fn() }));
vi.mock("../cache-control.js", () => ({ clearRuntimeCaches: vi.fn() }));

// Owner run 2026-12-17 (A-S1): four reference-less Wise transfers to the
// person the company pays salary to were drafted plainly and confirmed to 1360.
const PERSON = { id: 8, name: "Mari Maasikas", code: "48001010000" };

function payrollJournal(clientId: number, account = 2610, extra: Record<string, unknown> = {}) {
  return makeJournal("2026-02-28", [
    makePosting(5000, "D", 1000),
    makePosting(account, "C", 1000),
  ], { id: 600, clients_id: clientId, ...extra });
}

function setup(id = "TRANSFER-101", row: Partial<WiseRow> = {}) {
  const { api, operations, runtimeSafetyContext } = setupOperations();
  api.readonly.getInvoiceInfo.mockResolvedValue({ invoice_company_name: "Example OÜ" });
  const input = reviewedInput(id, 30);
  Object.assign(input.reviewedActivity.rows[0]!, { targetName: PERSON.name }, row);
  api.clients.listAll.mockResolvedValue([PERSON]);
  return { api, operations, input, issue: vi.spyOn(runtimeSafetyContext.planStore, "issue") };
}

async function expectPayrollHold(context: ReturnType<typeof setup>, indexes = "0") {
  const result = await context.operations.prepare(context.input);
  expect(!result.ok && result.error.code).toBe("wise_activity_review_required");
  const message = !result.ok ? result.error.message : "";
  expect(message).toContain("payroll_recipient_salary_or_advance");
  expect(message).toContain(`index ${indexes} (zero-based)`);
  expect(message).toContain("verified.reference");
  expect(message).toContain("payroll_recipient_purpose");
  expect(context.issue).not.toHaveBeenCalled();
  expect(context.api.transactions.create).not.toHaveBeenCalled();
}

async function expectDraft(context: ReturnType<typeof setup>) {
  const result = await context.operations.prepare(context.input);
  if (!result.ok) throw new Error(result.error.message);
  expect(result.value.commands).toHaveLength(1);
  return result.value.commands[0]!;
}

describe("reference-less Wise transfer to a payroll recipient", () => {
  it("asks salary or advance when the client is staff", async () => {
    const context = setup();
    context.api.clients.listAll.mockResolvedValue([{ ...PERSON, is_staff: true }]);
    await expectPayrollHold(context);
  });

  it("asks salary or advance when a journal of that client posts to the payroll liability 2610", async () => {
    const context = setup();
    context.api.journals.listAllWithPostings.mockResolvedValue([payrollJournal(PERSON.id)]);
    await expectPayrollHold(context);
  });

  it("names every payroll row of the selection in one hold", async () => {
    const context = setup();
    context.api.clients.listAll.mockResolvedValue([{ ...PERSON, is_staff: true }]);
    const first = context.input.reviewedActivity.rows[0]!;
    context.input.reviewedActivity.rows.push({ ...first, rowIndex: 1, id: "TRANSFER-102", sourceAmount: 40, targetAmount: 40 });
    context.input.notOwnTransferIds.push("TRANSFER-102");
    await expectPayrollHold(context, "0, 1");
  });

  // Paired: the hold must not fire without payroll evidence for this person.
  it.each([
    ["another client's payroll journal", [payrollJournal(9)]],
    ["a deleted payroll journal", [payrollJournal(PERSON.id, 2610, { is_deleted: true })]],
    ["the client's journal on another account", [payrollJournal(PERSON.id, 1360)]],
  ])("drafts plainly with %s", async (_label, journals) => {
    const context = setup();
    context.api.journals.listAllWithPostings.mockResolvedValue(journals);
    expect(await expectDraft(context)).toMatchObject({ create_payload: { clients_id: PERSON.id } });
  });

  it("drafts with the verified reference stored as ref_number", async () => {
    const context = setup("TRANSFER-101", { reference: "palk" });
    context.api.clients.listAll.mockResolvedValue([{ ...PERSON, is_staff: true }]);
    expect(await expectDraft(context)).toMatchObject({ create_payload: { clients_id: PERSON.id, ref_number: "palk" } });
  });

  it.each(["salary", "advance_or_other"] as const)("drafts once the owner answered %s", async purpose => {
    const context = setup("TRANSFER-101", { reviewedPayrollPurpose: purpose });
    context.api.clients.listAll.mockResolvedValue([{ ...PERSON, is_staff: true }]);
    const command = await expectDraft(context);
    expect(command).not.toHaveProperty("create_payload.ref_number", expect.anything());
  });

  // The answer must reach the draft: "salary" as the payroll word the unconfirmed-row analysis routes on,
  // "advance_or_other" as its tag, which suppresses the amount-only payroll hint (Astra high M2).
  it("carries both answers into the draft text in the reserved place", async () => {
    const descriptionFor = async (purpose?: "salary" | "advance_or_other") => {
      const context = setup("TRANSFER-101", purpose ? { reviewedPayrollPurpose: purpose } : { reference: "x" });
      context.api.clients.listAll.mockResolvedValue([{ ...PERSON, is_staff: true }]);
      const command = await expectDraft(context);
      return (command as { create_payload: { description: string } }).create_payload.description;
    };
    const salary = await descriptionFor("salary");
    const advance = await descriptionFor("advance_or_other");
    const none = await descriptionFor();
    expect(salary).toBe("WISE:TRANSFER-101 [wise_reviewed] palk Mari Maasikas [source_direction=OUT]");
    expect(advance).toBe("WISE:TRANSFER-101 [wise_reviewed] [wise_purpose=advance_or_other] Mari Maasikas [source_direction=OUT]");
    expect(none).toBe("WISE:TRANSFER-101 [wise_reviewed] Mari Maasikas [source_direction=OUT]");
  });

  it("finds the payroll liability by chart, not the fixed number 2610", async () => {
    const context = setup();
    context.api.readonly.getAccounts.mockResolvedValue([{ id: 2615, name_est: "Võlad töövõtjatele", is_valid: true }]);
    context.api.journals.listAllWithPostings.mockResolvedValue([payrollJournal(PERSON.id, 2615)]);
    await expectPayrollHold(context);
    const other = setup();
    other.api.readonly.getAccounts.mockResolvedValue([{ id: 2615, name_est: "Võlad töövõtjatele", is_valid: true }]);
    other.api.journals.listAllWithPostings.mockResolvedValue([payrollJournal(PERSON.id, 2610)]);
    expect(await expectDraft(other)).toMatchObject({ create_payload: { clients_id: PERSON.id } });
  });

  it("does not ask for a card payment or an incoming transfer of a staff client", async () => {
    const card = setup("CARD_TRANSACTION-101");
    card.api.clients.listAll.mockResolvedValue([{ ...PERSON, is_staff: true }]);
    await expectDraft(card);
    const incoming = setup("TRANSFER-101", { direction: "IN", sourceName: PERSON.name, targetName: "Example OÜ" });
    incoming.api.clients.listAll.mockResolvedValue([{ ...PERSON, is_staff: true }]);
    await expectDraft(incoming);
  });
});
