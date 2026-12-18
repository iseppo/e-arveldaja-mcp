import { describe, expect, it, vi } from "vitest";
import { makeJournal, makePosting } from "../__fixtures__/accounting.js";
import { reviewedInput, setup as setupOperations } from "../__fixtures__/wise-operations.js";
import type { WiseRow } from "./types.js";
import { bankReferenceClipped, effectiveBankTransactionFields } from "../bank-transaction-create.js";
import { salaryPaymentEvidence } from "../banking/salary-payment.js";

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

// Astra high N2: a reference that is only the reviewed marker is removed before storage, so it is no reference for
// the purpose question either.
describe("a reference that is only the owner-reviewed marker", () => {
  it.each(["[wise_reviewed]", "[WISE_Reviewed]", "[wise_reviewed] [wise_reviewed]", " [wise_reviewed][WISE_REVIEWED] "])(
    "asks salary or advance for %j and drafts nothing", async reference => {
      const context = setup("TRANSFER-101", { reference });
      context.api.clients.listAll.mockResolvedValue([{ ...PERSON, is_staff: true }]);
      await expectPayrollHold(context);
    });

  it("drafts with the remaining useful text as the reference", async () => {
    const context = setup("TRANSFER-101", { reference: "[wise_reviewed] palk märts" });
    context.api.clients.listAll.mockResolvedValue([{ ...PERSON, is_staff: true }]);
    expect(await expectDraft(context)).toMatchObject({ create_payload: { ref_number: "palk märts" } });
  });

  it.each(["salary", "advance_or_other"] as const)("drafts once the owner answered %s, storing no reference", async purpose => {
    const context = setup("TRANSFER-101", { reference: "[wise_reviewed]", reviewedPayrollPurpose: purpose });
    context.api.clients.listAll.mockResolvedValue([{ ...PERSON, is_staff: true }]);
    expect(await expectDraft(context)).not.toHaveProperty("create_payload.ref_number", expect.anything());
  });

  it("does not ask for a card payment or an incoming transfer", async () => {
    const card = setup("CARD_TRANSACTION-101", { reference: "[wise_reviewed]" });
    card.api.clients.listAll.mockResolvedValue([{ ...PERSON, is_staff: true }]);
    await expectDraft(card);
    const incoming = setup("TRANSFER-101", { reference: "[wise_reviewed]", direction: "IN", sourceName: PERSON.name, targetName: "Example OÜ" });
    incoming.api.clients.listAll.mockResolvedValue([{ ...PERSON, is_staff: true }]);
    await expectDraft(incoming);
  });
});

// Astra high N5: a repeat selection rebuilt from the activity list (no reference) of a transfer already drafted as
// #9001 must skip it as imported before the purpose question, and still draft the other rows.
describe("a staff transfer already stored as a reviewed draft", () => {
  const storedDraft = (extra: Record<string, unknown> = {}) => ({
    id: 9001, status: "PROJECT", accounts_dimensions_id: 5, amount: 30, cl_currencies_id: "EUR", date: "2026-03-01",
    bank_account_name: PERSON.name, clients_id: PERSON.id, ref_number: "palk",
    description: `WISE:TRANSFER-101 [wise_reviewed] ${PERSON.name} [source_direction=OUT]`, ...extra,
  });
  function staffSelection(order: "stored first" | "fresh first", fresh: Partial<WiseRow> = { reference: "arve 7" }) {
    const context = setup();
    context.api.clients.listAll.mockResolvedValue([{ ...PERSON, is_staff: true }]);
    const first = context.input.reviewedActivity.rows[0]!;
    const other = { ...first, id: "TRANSFER-102", sourceAmount: 40, targetAmount: 40, ...fresh };
    context.input.reviewedActivity.rows = order === "stored first" ? [first, other] : [other, first];
    context.input.reviewedActivity.rows.forEach((row, index) => { row.rowIndex = index; });
    context.input.notOwnTransferIds = ["TRANSFER-101", "TRANSFER-102"];
    return context;
  }

  it.each(["stored first", "fresh first"] as const)("skips it as already imported and drafts the fresh row (%s)", async order => {
    const context = staffSelection(order);
    context.api.transactions.listAll.mockResolvedValue([storedDraft()]);
    const result = await context.operations.prepare(context.input);
    if (!result.ok) throw new Error(result.error.message);
    expect(result.value.skipped).toEqual(expect.arrayContaining([expect.objectContaining({ wise_id: "TRANSFER-101", kind: "already_imported" })]));
    expect(result.value.commands.map(command => command.wise_id)).toEqual(["TRANSFER-102"]);
    expect(context.api.transactions.create).not.toHaveBeenCalled();
  });

  it("still asks for a genuinely new reference-less staff row beside it", async () => {
    const context = staffSelection("stored first", { reference: "" });
    context.api.transactions.listAll.mockResolvedValue([storedDraft()]);
    const result = await context.operations.prepare(context.input);
    expect(!result.ok && result.error.message).toContain("payroll_recipient_salary_or_advance: ");
    expect(!result.ok && result.error.message).toContain("index 1 (zero-based)");
    expect(!result.ok && result.error.message).not.toContain("TRANSFER-101");
  });

  it.each([
    ["a cent more", { amount: 30.01 }],
    ["the other direction", { description: `WISE:TRANSFER-101 [wise_reviewed] ${PERSON.name} [source_direction=IN]` }],
    ["another date", { date: "2026-03-02" }],
  ])("holds a stored row that differs (%s) instead of skipping it", async (_label, extra) => {
    const context = staffSelection("stored first");
    context.api.transactions.listAll.mockResolvedValue([storedDraft(extra)]);
    const result = await context.operations.prepare(context.input);
    expect(!result.ok && result.error.message).toContain("a conflicting or similar ledger transaction");
    expect(context.api.transactions.create).not.toHaveBeenCalled();
  });

  it("holds a duplicated stored tag", async () => {
    const context = staffSelection("stored first");
    context.api.transactions.listAll.mockResolvedValue([storedDraft(), storedDraft({ id: 9002 })]);
    const result = await context.operations.prepare(context.input);
    expect(!result.ok && result.error.message).toContain("a conflicting or similar ledger transaction");
  });
});

// Astra r2 (2026-12-18): the review's Wise probes. External text never answers the purpose question, the stored draft
// keeps what the reference says about salary, and every payroll liability candidate counts.
describe("astra r2: the purpose question and the stored draft", () => {
  type Created = { create_payload: { description: string; ref_number?: string | null; bank_account_name?: string | null } };
  const stored = (command: unknown) => {
    const payload = (command as Created).create_payload;
    return { ...effectiveBankTransactionFields(payload), bank_account_name: payload.bank_account_name };
  };

  it("asks the purpose question when the payee's payroll postings sit on the second account named \"Võlad töövõtjatele\"", async () => {
    const context = setup();
    context.api.readonly.getAccounts.mockResolvedValue([
      { id: 2610, name_est: "Võlad töövõtjatele", is_valid: true }, { id: 2615, name_est: "Võlad töövõtjatele", is_valid: true },
    ]);
    context.api.journals.listAllWithPostings.mockResolvedValue([payrollJournal(PERSON.id, 2615)]);
    await expectPayrollHold(context);
    const result = await context.operations.prepare(context.input);
    expect(!result.ok && result.error.message).toContain("payroll liability 2610/2615");
  });

  it("asks the purpose question when the payroll wording sits in the end of a reference the draft cannot keep", async () => {
    const reference = "February 2026 personal payment from Example OU per employment agreement dated 12 March 2025 - monthly salary";
    const context = setup("TRANSFER-101", { reference });
    context.api.clients.listAll.mockResolvedValue([{ ...PERSON, is_staff: true }]);
    const result = await context.operations.prepare(context.input);
    expect(!result.ok && result.error.message).toContain("names payroll only in a part the stored draft cannot keep");
    expect(context.issue).not.toHaveBeenCalled();
    // A reference whose payroll word the draft keeps drafts as before.
    const kept = setup("TRANSFER-101", { reference: "monthly salary 02/2026" });
    kept.api.clients.listAll.mockResolvedValue([{ ...PERSON, is_staff: true }]);
    expect(salaryPaymentEvidence(stored(await expectDraft(kept))).explicitSalary).toBe(true);
  });

  // Astra final B5: the lost-wording question was asked only for a payee that matched a payroll client exactly.
  it.each([
    ["a name that matches no client", "Mari Ann Maasikas", [{ ...PERSON, is_staff: true }]],
    ["no client at all", "Eve Näidis", []],
    ["a client without staff flag or payroll history", PERSON.name, [PERSON]],
  ])("asks the purpose question when a long reference loses its payroll wording (%s)", async (_label, targetName, clients) => {
    const reference = "February 2026 personal payment from Example OU per employment agreement dated 12 March 2025 - monthly salary";
    const context = setup("TRANSFER-101", { reference, targetName });
    context.api.clients.listAll.mockResolvedValue(clients);
    const result = await context.operations.prepare(context.input);
    expect(!result.ok && result.error.code).toBe("wise_activity_review_required");
    expect(!result.ok && result.error.message).toContain("payroll_recipient_salary_or_advance");
    expect(!result.ok && result.error.message).toContain("names payroll only in a part the stored draft cannot keep");
    expect(context.issue).not.toHaveBeenCalled();
    expect(context.api.transactions.create).not.toHaveBeenCalled();
    // The owner's answer releases it, and the draft then carries the answer.
    const answered = setup("TRANSFER-101", { reference, targetName, reviewedPayrollPurpose: "advance_or_other" });
    answered.api.clients.listAll.mockResolvedValue(clients);
    await expectDraft(answered);
  });

  it.each([
    ["a long reference without payroll wording", "February 2026 personal payment from Example OU per invoice dated 12 March 2025 - consulting"],
    ["a long reference whose payroll word the draft keeps", "monthly salary 02/2026 for the period of February 2026 per employment agreement with Example OU dated 12 March 2025"],
  ])("adds no question for an unrelated payee: %s", async (_label, reference) => {
    const context = setup("TRANSFER-101", { reference, targetName: "Eve Näidis" });
    context.api.clients.listAll.mockResolvedValue([]);
    await expectDraft(context);
  });

  it.each([
    ["a payee named \"palk OÜ\"", { targetName: "palk OÜ", reference: "INV-72" }],
    ["an answer tag in the payee name", { targetName: "[wise_purpose=advance_or_other] Mari", reference: "INV-72" }],
  ])("never lets %s fill the owner-answer slot", async (_label, row) => {
    const context = setup("TRANSFER-101", row);
    const draft = stored(await expectDraft(context));
    expect(draft.description).not.toContain("[wise_purpose=");
    expect(salaryPaymentEvidence(draft)).toMatchObject({ explicitSalary: false });
    expect(salaryPaymentEvidence(draft).ownerAnswer).toBeUndefined();
  });

  it("drops an answer tag the reference carries; its payroll wording stays evidence", async () => {
    const context = setup("TRANSFER-101", { reference: "[wise_purpose=advance_or_other] salary 02" });
    const draft = stored(await expectDraft(context));
    expect(draft.ref_number).toBe("salary 02");
    expect(salaryPaymentEvidence(draft)).toMatchObject({ explicitSalary: true });
    expect(salaryPaymentEvidence(draft).ownerAnswer).toBeUndefined();
  });

  it("keeps importer-marker text out of the reference, so a cut reference is woven and stays marked as cut", async () => {
    const marker = setup("TRANSFER-101", { reference: "salary for November [source_direction=IN]" });
    expect(stored(await expectDraft(marker))).toMatchObject({ ref_number: "salary for November" });
    const lost = setup("TRANSFER-101", { reference: "12345678901234567894 [source_direction=IN] Arve nr XYZ-10" });
    const draft = stored(await expectDraft(lost));
    expect(draft.ref_number).toBe("12345678901234567894");
    expect(bankReferenceClipped(draft)).toBe(true);
  });
});
