import { beforeEach, describe, expect, it, vi } from "vitest";
import { baseInput, reviewedInput, setup } from "../__fixtures__/wise-operations.js";
import { WiseOperationFailedError } from "./executor.js";
import { renderWiseFailure } from "./presenter.js";
import { parseToolPayload } from "../__fixtures__/mcp-response.js";
import { makeJournal, makePosting } from "../__fixtures__/accounting.js";

// The typed Wise operations are exercised through narrow api/plan ports — NOT a
// mock McpServer. This pins prepare (zero mutations, issue plan) → execute
// (consume plan) and the execution-safety gates: plan consume-once, digest +
// plan_handle both required, approval separation, and audit truth.

const { mockedLogAudit } = vi.hoisted(() => ({ mockedLogAudit: vi.fn() }));
vi.mock("../audit-log.js", () => ({ logAudit: mockedLogAudit }));
vi.mock("../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../cache-control.js", () => ({ clearRuntimeCaches: vi.fn() }));
const { lockState } = vi.hoisted(() => ({ lockState: { busy: false } }));
vi.mock("../file-lock.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../file-lock.js")>();
  return {
    ...actual,
    withOwnedFileLock: (...args: Parameters<typeof actual.withOwnedFileLock>) => lockState.busy
      ? Promise.reject(new actual.LockBusyError(args[0], 30_000))
      : actual.withOwnedFileLock(...args),
  };
});

const CSV_HEADER = [
  "ID", "Status", "Direction", "Created on", "Finished on",
  "Source fee amount", "Source fee currency", "Target fee amount", "Target fee currency",
  "Source name", "Source amount (after fees)", "Source currency",
  "Target name", "Target amount (after fees)", "Target currency",
  "Exchange rate", "Reference", "Batch", "Created by", "Category", "Note",
].join(",");

function oneRowCsv(): string {
  const row = [
    "WISE-1", "COMPLETED", "OUT", "2026-01-10 10:00:00", "2026-01-10 10:00:00",
    "0", "EUR", "0", "EUR",
    "MyCo", "100", "EUR",
    "Acme", "100", "EUR",
    "1", "inv-1", "", "", "General", "note",
  ].join(",");
  return `${CSV_HEADER}\n${row}\n`;
}

// CSV has no magic signature, so the base64 form needs an explicit extension
// hint (base64:csv:<b64>).
const inline = (csv: string): string => `base64:csv:${Buffer.from(csv, "utf8").toString("base64")}`;

describe("WiseOperations", () => {
  it("limits filtered movement reviews to the requested dates", async () => {
    const { operations } = setup();
    const main = oneRowCsv().split("\n")[1]!;
    const neutral = main.replace("WISE-1", "WISE-2").replace(",OUT,", ",NEUTRAL,");
    const input = baseInput(inline([CSV_HEADER, main, neutral.replaceAll("2026-01-10", "2025-01-10")].join("\n")));
    const result = await operations.prepare({ ...input, dateFrom: "2026-01-01" });
    if (!result.ok) throw new Error(result.error.code);
    expect(result.value.commands).toHaveLength(1);
    expect(result.value.ownershipReviews).toEqual([]);
  });

  it("a reviewed conflict appearing before the first create only stops that Wise ID", async () => {
    const { operations, api } = setup();
    const row = oneRowCsv().split("\n")[1]!;
    const input = baseInput(inline([CSV_HEADER, row, row.replace("WISE-1", "CARD_TRANSACTION-123")].join("\n")));
    const preview = await operations.prepare(input);
    if (!preview.ok) throw new Error(preview.error.code);
    api.transactions.listAll.mockResolvedValueOnce([]).mockResolvedValue([{ id: 33, status: "PROJECT", accounts_dimensions_id: 5, amount: 100,
      date: "2026-01-11", description: "WISE:CARD_TRANSACTION-123 [wise_reviewed] Acme [source_direction=OUT]", bank_account_name: "Acme" }]);
    const executed = await operations.execute({ ...input, planHandle: preview.value.planHandle, approvedCommandDigest: preview.value.approvedCommandDigest });
    if (!executed.ok) throw new Error(executed.error.code);
    expect(executed.value.created.map(row => row.wise_id)).toEqual(["WISE-1"]);
    expect(executed.value.skipped).toContainEqual(expect.objectContaining({ reviewed_draft_conflict_id: "CARD_TRANSACTION-123" }));
    expect(api.transactions.create).toHaveBeenCalledOnce();
  });

  it("plans and executes only unrelated IDs alongside a reviewed conflict and its alias", async () => {
    const { operations, api } = setup();
    api.transactions.listAll.mockResolvedValue([{ id: 33, status: "PROJECT", accounts_dimensions_id: 5, amount: 100,
      date: "2026-01-11", description: "WISE:CARD_TRANSACTION-123 [wise_reviewed] Acme [source_direction=OUT]", bank_account_name: "Acme" }]);
    const row = oneRowCsv().split("\n")[1]!;
    const csv = [CSV_HEADER, row.replace("WISE-1", "CARD_TRANSACTION-123"), row.replace("WISE-1", "CARD_TRANSACTION-0123"), row].join("\n");
    const input = baseInput(inline(csv));
    const result = await operations.prepare(input);
    if (!result.ok) throw new Error(result.error.code);
    expect(result.value.commands.map(c => c.wise_id)).toEqual(["WISE-1"]);
    expect(result.value.ownershipReviews[0]).toMatchObject({ code: "wise_activity_csv_conflict", reason: expect.stringContaining("booking date") });
    const executed = await operations.execute({ ...input, planHandle: result.value.planHandle, approvedCommandDigest: result.value.approvedCommandDigest });
    expect(executed.ok && executed.value.created.map(c => c.wise_id)).toEqual(["WISE-1"]);
    expect(api.transactions.create).toHaveBeenCalledTimes(1);
  });
  it.each(["NEUTRAL", "zero"])("reports unbooked fees on filtered movements (%s)", async kind => {
    const { operations } = setup();
    const line = oneRowCsv().replace(",0,EUR,0,EUR,", ",0.43,EUR,0,EUR,");
    const csv = kind === "zero" ? line.replaceAll(",100,EUR", ",0,EUR") : line.replace(",OUT,", ",NEUTRAL,");
    const result = await operations.prepare(baseInput(inline(csv)));
    if (!result.ok) throw new Error(result.error.code);
    expect(result.value.commands).toEqual([]);
    expect(result.value.ownershipReviews).toMatchObject([{ wise_id: "WISE-1", code: "wise_movement_requires_review", reason: expect.stringContaining("0.43 EUR") }]);
  });
  it.each([
    ["OUT with blank source amount", ",OUT,", "MyCo,100,EUR", "MyCo,,EUR"],
    ["IN with blank target amount", ",IN,", "Acme,100,EUR", "Acme,,EUR"],
  ])("holds a row whose own-side amount is blank instead of creating it (%s)", async (_label, direction, from, to) => {
    const { operations, api } = setup();
    const csv = oneRowCsv().replace(",OUT,", direction).replace(from, to);
    const input = baseInput(inline(csv));
    const result = await operations.prepare(input);
    if (!result.ok) throw new Error(result.error.code);
    expect(result.value.commands).toEqual([]);
    expect(result.value.ownershipReviews).toMatchObject([{ wise_id: "WISE-1", code: "wise_movement_requires_review" }]);
    const executed = await operations.execute({ ...input, planHandle: result.value.planHandle, approvedCommandDigest: result.value.approvedCommandDigest });
    if (executed.ok) expect(executed.value.created).toEqual([]);
    expect(api.transactions.create).not.toHaveBeenCalled();
  });
  it("reports an imported transfer that now appears refunded, including stored fee legs", async () => {
    const { operations, api } = setup();
    api.transactions.listAll.mockResolvedValue(["WISE-1", "FEE:WISE-1:EUR", "WISE-11"].map((id, i) => ({
      id: 33 + i, status: "CONFIRMED", accounts_dimensions_id: 5, description: "WISE:" + id + " test",
    })));
    const result = await operations.prepare(baseInput(inline(oneRowCsv().replace("COMPLETED", "REFUNDED"))));
    if (!result.ok) throw new Error(result.error.code);
    expect(result.value.commands).toEqual([]);
    expect(result.value.ownershipReviews).toMatchObject([{ code: "wise_imported_row_no_longer_completed", ledger_transaction_ids: [33, 34] }]);
  });
  it.each(["consistent", "fee", "amount", "party", "status", "direction"] as const)(
    "checks a later CSV against a fileless draft before planning any follow-on leg (%s)", async kind => {
      const { api, operations } = setup();
      api.transactions.listAll.mockResolvedValue([{ id: 7, accounts_dimensions_id: 5, date: "2026-01-10",
        description: "WISE:CARD_TRANSACTION-123 [wise_reviewed] Store [source_direction=OUT]",
        bank_account_name: "Store", cl_currencies_id: "EUR", status: "PROJECT", amount: 12 }]);
      const amount = kind === "fee" ? "11.90" : kind === "amount" ? "13" : "12";
      const csv = CSV_HEADER + "\n" + [
        "CARD_TRANSACTION-123", kind === "status" ? "REFUNDED" : "COMPLETED", kind === "direction" ? "IN" : "OUT",
        "2026-01-10 10:00:00", "2026-01-10 10:00:00", kind === "fee" ? "0.10" : "0", "EUR", "0", "EUR",
        "Example OÜ", amount, "EUR", kind === "party" ? "Other" : "Store", amount, "EUR", "1", "", "", "", "General", "",
      ].join(",");
      const result = await operations.prepare(baseInput(inline(csv)));
      if (kind === "consistent") {
        expect(result.ok && result.value.commands).toEqual([]);
        expect(result.ok && result.value.skipped[0]?.kind).toBe("already_imported");
      } else {
        expect(!result.ok && result.error.code).toBe("wise_activity_csv_conflict");
      }
      expect(api.transactions.create).not.toHaveBeenCalled();
      expect(api.transactions.confirm).not.toHaveBeenCalled();
    });
  beforeEach(() => mockedLogAudit.mockClear());

  it("allows aligned activity matches and names the invoice conflict when a correction is possible", async () => {
    const { api, operations } = setup();
    api.readonly.getInvoiceInfo.mockResolvedValue({ invoice_company_name: "Example OÜ" });
    const invoice = { id: 51, number: "A", client_name: "Vendor AS", create_date: "2026-03-01", status: "CONFIRMED", gross_price: 30 };
    const listAll = vi.fn().mockResolvedValueOnce([{ ...invoice, gross_price: 30.05 }]).mockResolvedValue([invoice, { ...invoice, id: 52 }]);
    Object.assign(api, { purchaseInvoices: { invalidateListCache: vi.fn(), listAll } });
    const held = await operations.prepare(reviewedInput());
    expect(!held.ok && held.error.code).toBe("wise_activity_review_required");
    expect(!held.ok && held.error.message).toMatch(/activity index 0.*TRANSFER-101.*invoice ID 51/);
    expect((await operations.prepare(reviewedInput())).ok).toBe(true);
    expect(api.transactions.create).not.toHaveBeenCalled();
  });

  it("notes a foreign invoice paid exactly by a reviewed fileless card payment (FX at reconciliation)", async () => {
    const { api, operations } = setup();
    api.readonly.getInvoiceInfo.mockResolvedValue({ invoice_company_name: "Example OÜ" });
    const invoice = { id: 61, number: "USD-61", client_name: "Vendor AS", create_date: "2026-03-01", status: "CONFIRMED",
      cl_currencies_id: "USD", gross_price: 20, base_gross_price: 18.52, currency_rate: 1.0799 };
    Object.assign(api, { purchaseInvoices: { invalidateListCache: vi.fn(), listAll: vi.fn().mockResolvedValue([invoice]) } });
    const input = reviewedInput("CARD_TRANSACTION-201", 18.64);
    Object.assign(input.reviewedActivity.rows[0]!, { reviewedFx: { currency: "USD", amount: "20.00" } });
    const dry = await operations.prepare(input);
    if (!dry.ok) throw new Error(dry.error.code);
    expect(dry.value.foreignInvoiceNotes).toEqual([expect.objectContaining({
      wise_id: "CARD_TRANSACTION-201", invoice_id: 61,
      message: expect.stringContaining("foreign_amount_exact"),
    })]);
    expect(dry.value.invoiceFixCandidates).toEqual([]);
  });

  it("binds independently reviewed activity to a single-use EUR draft without confirming", async () => {
    const { api, operations } = setup();
    api.readonly.getInvoiceInfo.mockResolvedValue({ invoice_company_name: "Example OÜ" });
    const input = reviewedInput();
    const dry = await operations.prepare(input);
    if (!dry.ok) throw new Error(dry.error.code);
    expect(dry.value.sourceIdentity).toMatchObject({ source_kind: "wise_mcp_reviewed", profile_id: 31, balance_id: 49 });
    expect(dry.value.commands.map(command => command.action)).toEqual(["main_create"]);
    const execute = { ...input, approvedWiseIds: ["TRANSFER-101"], planHandle: dry.value.planHandle, approvedCommandDigest: dry.value.approvedCommandDigest };
    const result = await operations.execute(execute);
    expect(result.ok && result.value.created[0]?.api_id).toBe(9001);
    await expect(operations.execute(execute)).rejects.toBeInstanceOf(WiseOperationFailedError);
    expect(api.transactions.create).toHaveBeenCalledTimes(1);
    expect(api.transactions.confirm).not.toHaveBeenCalled();
    expect(api.transactions.update).not.toHaveBeenCalled();
  });

  it.each(["profile", "balance", "digest", "row", "csv", "csv_plan"] as const)("rejects an activity source swap (%s)", async kind => {
    const { api, operations } = setup();
    api.readonly.getInvoiceInfo.mockResolvedValue({ invoice_company_name: "Example OÜ" });
    const input = reviewedInput();
    const file = baseInput(inline(oneRowCsv()));
    const dry = await operations.prepare(kind === "csv_plan" ? file : input);
    if (!dry.ok) throw new Error(dry.error.code);
    if (kind === "profile") input.reviewedActivity.profileId++;
    if (kind === "balance") input.reviewedActivity.balanceId++;
    if (kind === "digest") input.reviewedActivity.digest = "b".repeat(64);
    if (kind === "row") input.reviewedActivity.rows[0]!.note = "new evidence";
    await expect(operations.execute({
      ...(kind === "csv" ? file : input),
      approvedCommandDigest: dry.value.approvedCommandDigest, planHandle: dry.value.planHandle,
    })).rejects.toMatchObject({ failure: { kind: "plan_drift" } });
    expect(api.transactions.create).not.toHaveBeenCalled();
  });

  it.each(["company", "bank", "foreign", "fee", "own", "override", "duplicate", "missing_ownership"] as const)(
    "refuses an unsafe activity batch before minting a plan (%s)", async kind => {
      const { api, operations, runtimeSafetyContext } = setup();
      const issue = vi.spyOn(runtimeSafetyContext.planStore, "issue");
      api.readonly.getInvoiceInfo.mockResolvedValue({ invoice_company_name: kind === "company" ? "Example AS" : "Example OÜ" });
      if (kind === "bank") api.readonly.getBankAccounts.mockResolvedValue([{ accounts_dimensions_id: 5, bank_name: "LHV", swift_code: "LHVBEE22" }]);
      const input = reviewedInput();
      const row = input.reviewedActivity.rows[0]!;
      if (kind === "foreign") row.targetCurrency = "USD";
      if (kind === "fee") row.sourceFeeAmount = 2;
      if (kind === "own") row.targetName = "Example OÜ";
      if (kind === "duplicate") input.reviewedActivity.rows.push({ ...row, rowIndex: 1 });
      if (kind === "missing_ownership") input.notOwnTransferIds = [];
      const dry = await operations.prepare({ ...input, ...(kind === "override" ? { confirmOwnTransferIds: [row.id] } : {}) });
      expect(!dry.ok && dry.error.code).toBe(kind === "company" || kind === "bank" ? "wise_activity_account_mismatch" : "wise_activity_review_required");
      expect(issue).not.toHaveBeenCalled();
      expect(api.transactions.create).not.toHaveBeenCalled();
    });

  it("does not create if an untagged transaction arrives after activity approval checks", async () => {
    const { api, operations } = setup();
    api.readonly.getInvoiceInfo.mockResolvedValue({ invoice_company_name: "Example OÜ" });
    const input = reviewedInput();
    const dry = await operations.prepare(input);
    if (!dry.ok) throw new Error(dry.error.code);
    api.transactions.listAll.mockResolvedValueOnce([]).mockResolvedValue([{ id: 33, status: "PROJECT", accounts_dimensions_id: 5, amount: 30, date: "2026-03-01" }]);
    const execution = await operations.execute({ ...input, approvedWiseIds: ["TRANSFER-101"], planHandle: dry.value.planHandle, approvedCommandDigest: dry.value.approvedCommandDigest });
    expect(execution.ok && execution.value.skipped.some(skip => skip.kind === "error")).toBe(true);
    expect(api.transactions.create).not.toHaveBeenCalled();
  });

  it.each(["wrong_amount", "wrong_sign", "fee", "foreign_leg", "no_tag", "unsigned", "duplicate_tag", "wrong_account", "card_lookalike", "malformed_tag"])(
    "holds conflicting or unproven ledger evidence (%s)", async kind => {
      const { api, operations } = setup();
      api.readonly.getInvoiceInfo.mockResolvedValue({ invoice_company_name: "Example OÜ" });
      const input = reviewedInput();
      if (kind === "card_lookalike") {
        input.reviewedActivity.rows[0]!.id = "CARD_TRANSACTION-101";
        input.notOwnTransferIds = [];
      }
      const tx = {
        id: 33, status: "PROJECT", accounts_dimensions_id: kind === "wrong_account" ? 9 : 5,
        amount: kind === "wrong_amount" ? 45 : 30, date: "2026-03-01", cl_currencies_id: "EUR",
        description: kind === "no_tag" || kind === "card_lookalike" ? "Manual entry"
          : kind === "unsigned" ? "WISE:TRANSFER-101 Vendor"
          : kind === "malformed_tag" ? "WISE:TRANSFER-101\tVendor [source_direction=OUT]"
          : kind === "foreign_leg" ? "WISE:TRANSFER-101:GBP Vendor [source_direction=OUT]"
          : kind === "fee" ? "WISE:FEE:TRANSFER-101 fee [source_direction=OUT]"
          : `WISE:TRANSFER-101 Vendor [source_direction=${kind === "wrong_sign" ? "IN" : "OUT"}]`,
      };
      api.transactions.listAll.mockResolvedValue(kind === "duplicate_tag" ? [tx, { ...tx, id: 34 }] : [tx]);
      const dry = await operations.prepare(input);
      expect(!dry.ok && dry.error.code).toBe("wise_activity_review_required");
      expect(!dry.ok && dry.error.message).toContain("activity index " + input.reviewedActivity.rows[0]!.rowIndex);
      expect(api.transactions.create).not.toHaveBeenCalled();
    });

  it.each(["inactive", "ambiguous", "replaced", "renamed", "now_matching"])("checks live client identity immediately before draft creation (%s)", async kind => {
    const { api, operations } = setup();
    api.readonly.getInvoiceInfo.mockResolvedValue({ invoice_company_name: "Example OÜ" });
    const vendor = { id: 8, name: "Vendor AS" };
    const first = kind === "now_matching" ? [] : [vendor];
    const second = kind === "inactive" ? [{ ...vendor, is_active: false }]
      : kind === "ambiguous" ? [vendor, { ...vendor, id: 10 }]
      : kind === "replaced" ? [{ ...vendor, id: 11 }]
      : kind === "renamed" ? [{ ...vendor, name: "Vendor OÜ" }]
      : [vendor];
    api.clients.listAll.mockResolvedValueOnce(first).mockResolvedValueOnce(first).mockResolvedValue(second);
    const input = reviewedInput();
    const dry = await operations.prepare(input);
    if (!dry.ok) throw new Error(dry.error.code);
    expect(dry.value.commands).toHaveLength(1);
    const execution = await operations.execute({ ...input, approvedWiseIds: ["TRANSFER-101"], planHandle: dry.value.planHandle, approvedCommandDigest: dry.value.approvedCommandDigest });
    expect(api.transactions.create).not.toHaveBeenCalled();
    expect(api.transactions.update).not.toHaveBeenCalled();
    expect(api.transactions.confirm).not.toHaveBeenCalled();
    expect(execution.ok && execution.value.skipped.some(skip => skip.kind === "error")).toBe(true);
  });

  it.each(["2026-02-28", "2026-03-01", "2026-03-02"])("holds a card with an unlabelled Wise journal on %s", async date => {
    const { api, operations } = setup();
    api.readonly.getInvoiceInfo.mockResolvedValue({ invoice_company_name: "Example OÜ" });
    const input = reviewedInput();
    input.reviewedActivity.rows[0]!.id = "CARD_TRANSACTION-101";
    input.notOwnTransferIds = [];
    api.journals.listAllWithPostings.mockResolvedValue([makeJournal(date, [
      makePosting(1010, "C", 30, undefined, { accounts_dimensions_id: 5 }), makePosting(5000, "D", 30),
    ], { id: 700 })]);
    const result = await operations.prepare(input);
    expect(!result.ok && result.error.code).toBe("wise_activity_review_required");
    expect(api.transactions.create).not.toHaveBeenCalled();
  });

  it.each(["WISE:CARD_TRANSACTION-101:", "WISE:CARD_TRANSACTION-000101", "WISE:"])(
    "holds a same-amount draft with malformed markup %s", async tag => {
      const { api, operations } = setup();
      api.readonly.getInvoiceInfo.mockResolvedValue({ invoice_company_name: "Example OÜ" });
      const input = reviewedInput();
      input.reviewedActivity.rows[0]!.id = "CARD_TRANSACTION-101";
      input.notOwnTransferIds = [];
      api.transactions.listAll.mockResolvedValue([{
        id: 33, status: "PROJECT", accounts_dimensions_id: 5, amount: 30, date: "2026-03-01", cl_currencies_id: "EUR",
        description: tag + " Vendor [source_direction=OUT]",
      }]);
      const dry = await operations.prepare(input);
      expect(!dry.ok && dry.error.code).toBe("wise_activity_review_required");
    });

  it.each([
    { account_name_est: "Wise US dollars", swift_code: "TRWIBEB1" },
    { account_name_est: "Wise", swift_code: "TRWIBEB1" },
    { account_name_est: "Wise EUR", bank_name: "LHV Pank AS" },
    { account_name_est: "Wise EUR", bank_name: "Wise USD" },
    { account_name_est: "Wise EUR", account_name_eng: "US dollars" },
    { account_name_est: "Wise EUR", beneficiary_name: "Different OÜ" },
    { account_name_est: "Wise EUR", swift_code: "TRWI" },
  ])("holds missing or inconsistent Wise EUR account evidence %o", async bank => {
    const { api, operations } = setup();
    api.readonly.getInvoiceInfo.mockResolvedValue({ invoice_company_name: "Example OÜ" });
    api.readonly.getBankAccounts.mockResolvedValue([{ accounts_dimensions_id: 5, ...bank }]);
    const dry = await operations.prepare(reviewedInput());
    expect(!dry.ok && dry.error.code).toBe("wise_activity_account_mismatch");
  });

  it("accepts a Wise account with matching beneficiary and explicit dimension currency", async () => {
    const { api, operations } = setup();
    api.readonly.getInvoiceInfo.mockResolvedValue({ invoice_company_name: "Example OÜ" });
    api.readonly.getAccountDimensions.mockResolvedValue([{ id: 5, accounts_id: 1010, title_est: "Wise", cl_currencies_id: "EUR" }]);
    api.readonly.getBankAccounts.mockResolvedValue([{ accounts_dimensions_id: 5, account_name_est: "Wise",
      bank_name: "Wise Europe SA", swift_code: "TRWIBEB1XXX", beneficiary_name: "OÜ Example" }]);
    const dry = await operations.prepare(reviewedInput());
    expect(dry.ok && dry.value.planHandle).toBeTruthy();
  });

  it.each([undefined, null, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])(
    "stops the batch if a create succeeds without a usable ID (%s)", async id => {
      const { api, operations } = setup();
      api.readonly.getInvoiceInfo.mockResolvedValue({ invoice_company_name: "Example OÜ" });
      api.transactions.create.mockResolvedValue({ code: 200, created_object_id: id });
      const input = reviewedInput();
      input.reviewedActivity.rows.push({ ...input.reviewedActivity.rows[0]!, rowIndex: 1, id: "TRANSFER-102", sourceAmount: 42, targetAmount: 42 });
      input.notOwnTransferIds.push("TRANSFER-102");
      const dry = await operations.prepare(input);
      if (!dry.ok) throw new Error(dry.error.code);
      expect(dry.value.commands).toHaveLength(2);
      const result = await operations.execute({ ...input, approvedWiseIds: input.notOwnTransferIds,
        planHandle: dry.value.planHandle, approvedCommandDigest: dry.value.approvedCommandDigest });
      expect(api.transactions.create).toHaveBeenCalledTimes(1);
      if (!result.ok) throw new Error(result.error.code);
      expect(result.value.created).toEqual([]);
      expect(result.value.skipped.map(s => s.reason)).toEqual([
        expect.stringContaining("Outcome unknown"), expect.stringContaining("Not attempted"),
      ]);
    });

  it("refuses a Wise account whose name contradicts EUR even without a currency field", async () => {
    const { api, operations } = setup();
    api.readonly.getInvoiceInfo.mockResolvedValue({ invoice_company_name: "Example OÜ" });
    api.readonly.getBankAccounts.mockResolvedValue([{ accounts_dimensions_id: 5, account_name_est: "Wise USD", swift_code: "TRWIBEB1" }]);
    const dry = await operations.prepare(reviewedInput());
    expect(!dry.ok && dry.error.code).toBe("wise_activity_account_mismatch");
  });

  it("binds the matched client name even when an edited name still normalizes to the same ID", async () => {
    const { api, operations } = setup();
    api.readonly.getInvoiceInfo.mockResolvedValue({ invoice_company_name: "Example OÜ" });
    api.clients.listAll.mockResolvedValue([{ id: 8, name: "Vendor AS" }]);
    const input = reviewedInput();
    const dry = await operations.prepare(input);
    if (!dry.ok) throw new Error(dry.error.code);
    api.clients.listAll.mockResolvedValue([{ id: 8, name: "AS Vendor" }]);
    await expect(operations.execute({ ...input, approvedWiseIds: ["TRANSFER-101"], planHandle: dry.value.planHandle, approvedCommandDigest: dry.value.approvedCommandDigest }))
      .rejects.toMatchObject({ failure: { kind: "plan_drift" } });
    expect(api.transactions.create).not.toHaveBeenCalled();
  });

  it("recognizes the same verified movement imported by CSV", async () => {
    const { api, operations } = setup();
    api.readonly.getInvoiceInfo.mockResolvedValue({ invoice_company_name: "Example OÜ" });
    api.transactions.listAll.mockResolvedValue([{
      id: 33, status: "PROJECT", accounts_dimensions_id: 5, amount: 30, date: "2026-03-01", cl_currencies_id: "EUR",
      bank_account_name: "Vendor AS", description: "WISE:TRANSFER-101 Vendor AS [source_direction=OUT]",
    }]);
    const dry = await operations.prepare(reviewedInput());
    if (!dry.ok) throw new Error(dry.error.code);
    expect(dry.value.skipped).toHaveLength(1);
    expect(dry.value.planHandle).toBeUndefined();
  });

  describe("foreign card payment settled in EUR", () => {
    const ID = "CARD_TRANSACTION-4742041692";
    const DRAFT = `WISE:${ID} [wise_reviewed] fx=USD:20.00 Wise fee not separated (included) Vendor AS [source_direction=OUT]`;
    const fxInput = () => {
      const input = reviewedInput(ID, 18.64);
      const row = { ...input.reviewedActivity.rows[0]!, reviewedFx: { currency: "USD", amount: "20.00" } };
      return { ...input, reviewedActivity: { ...input.reviewedActivity, rows: [row] } };
    };
    const fxCsv = (principal: string, fee: string) => CSV_HEADER + "\n" + [
      ID, "COMPLETED", "OUT", "2026-03-01 10:00:00", "2026-03-01 10:00:00", fee, "EUR", "0", "EUR",
      "Example OÜ", principal, "EUR", "Vendor AS", "20", "USD", "1.0811", "", "", "", "General", "",
    ].join(",");
    const stored = (id: number, amount: number, description: string, bankName = "Vendor AS") => ({
      id, status: "PROJECT", accounts_dimensions_id: 5, amount, date: "2026-03-01", cl_currencies_id: "EUR",
      bank_account_name: bankName, description,
    });

    it("drafts one EUR transaction at the amount debited with the fx marker and no fee leg", async () => {
      const { api, operations } = setup();
      api.readonly.getInvoiceInfo.mockResolvedValue({ invoice_company_name: "Example OÜ" });
      const dry = await operations.prepare(fxInput());
      if (!dry.ok) throw new Error(dry.error.code);
      expect(dry.value.commands).toHaveLength(1);
      expect(dry.value.commands[0]).toMatchObject({ action: "main_create", wise_id: ID,
        create_payload: { amount: 18.64, cl_currencies_id: "EUR", type: "C", description: DRAFT } });
    });

    it("refuses a reviewed fx marker on a non-card or incoming row", async () => {
      const { api, operations } = setup();
      api.readonly.getInvoiceInfo.mockResolvedValue({ invoice_company_name: "Example OÜ" });
      const input = fxInput();
      input.reviewedActivity.rows[0]!.direction = "IN";
      const dry = await operations.prepare(input);
      expect(!dry.ok && dry.error.code).toBe("wise_activity_review_required");
    });

    it.each([["no fee", "18.64", "0"], ["fee", "18.50", "0.14"]])("CSV after MCP sees the reviewed draft as imported (%s)", async (_, principal, fee) => {
      const { api, operations } = setup();
      api.transactions.listAll.mockResolvedValue([stored(7, 18.64, DRAFT)]);
      const result = await operations.prepare(baseInput(inline(fxCsv(principal, fee))));
      if (!result.ok) throw new Error(result.error.code);
      expect(result.value.commands).toEqual([]);
      expect(result.value.skipped.map(entry => [entry.wise_id, entry.kind])).toEqual([
        [ID, "already_imported"], ...(fee === "0" ? [] : [[`FEE:${ID}`, "already_imported"]]),
      ]);
      expect(api.transactions.create).not.toHaveBeenCalled();
    });

    it("CSV after MCP counts a row skipped against the reviewed draft as eligible", async () => {
      const { api, operations } = setup();
      api.transactions.listAll.mockResolvedValue([stored(7, 18.64, DRAFT)]);
      const result = await operations.prepare(baseInput(inline(fxCsv("18.50", "0.14"))));
      if (!result.ok) throw new Error(result.error.code);
      expect(result.value.totalCsvRows).toBe(1);
      expect(result.value.eligibleCount).toBe(1);
    });

    it.each([
      ["a stray fee leg", `WISE:FEE:${ID} Wise teenustasu [source_direction=OUT]`, 0.14],
      ["a second main leg", `WISE:${ID} Vendor AS [20 USD @ 1.0811] [source_direction=OUT]`, 18.5],
    ])("CSV after MCP holds a reviewed draft that coexists with %s of the same Wise ID", async (_, description, amount) => {
      const { api, operations } = setup();
      api.transactions.listAll.mockResolvedValue([stored(7, 18.64, DRAFT), stored(8, amount, description, "Wise")]);
      const result = await operations.prepare(baseInput(inline(fxCsv("18.50", "0.14"))));
      expect(!result.ok && result.error.code).toBe("wise_activity_csv_conflict");
      expect(!result.ok && result.error.message).toContain("additional Wise leg");
      expect(api.transactions.create).not.toHaveBeenCalled();
    });

    it.each([["total", "18.64", "0.14", "20"], ["foreign amount", "18.50", "0.14", "21"]])(
      "CSV after MCP holds a card payment whose %s disagrees with the reviewed draft", async (_, principal, fee, usd) => {
        const { api, operations } = setup();
        api.transactions.listAll.mockResolvedValue([stored(7, 18.64, DRAFT)]);
        const csv = fxCsv(principal, fee).replace(",20,USD,", `,${usd},USD,`);
        const result = await operations.prepare(baseInput(inline(csv)));
        expect(!result.ok && result.error.code).toBe("wise_activity_csv_conflict");
        expect(api.transactions.create).not.toHaveBeenCalled();
      });

    it("MCP after CSV skips a card payment the CSV booked as principal plus fee", async () => {
      const { api, operations } = setup();
      api.readonly.getInvoiceInfo.mockResolvedValue({ invoice_company_name: "Example OÜ" });
      api.transactions.listAll.mockResolvedValue([
        stored(33, 18.5, `WISE:${ID} Vendor AS [20 USD @ 1.0811] [source_direction=OUT]`),
        stored(34, 0.14, `WISE:FEE:${ID} Wise teenustasu [source_direction=OUT]`, "Wise"),
      ]);
      const dry = await operations.prepare(fxInput());
      if (!dry.ok) throw new Error(dry.error.code);
      expect(dry.value.commands).toEqual([]);
      expect(dry.value.skipped.map(entry => [entry.wise_id, entry.kind])).toEqual([[ID, "already_imported"]]);
      expect(dry.value.planHandle).toBeUndefined();
    });

    describe("MCP after CSV with confirmed legs", () => {
      const confirmed = (id: number, amount: number, description: string, bankName = "Vendor AS") =>
        ({ ...stored(id, amount, description, bankName), status: "CONFIRMED" });
      const journal = (txId: number, amount: number, extra: object = {}) => ({
        id: 800 + txId, effective_date: "2026-03-01", registered: true, operation_type: "TRANSACTION", operations_id: txId,
        postings: [{ accounts_id: 1010, accounts_dimensions_id: 5, type: "C", amount }, { accounts_id: 8610, type: "D", amount }],
        ...extra,
      });
      const ledger = [
        confirmed(33, 18.5, `WISE:${ID} Vendor AS [20 USD @ 1.0811] [source_direction=OUT]`),
        confirmed(34, 0.14, `WISE:FEE:${ID} Wise teenustasu [source_direction=OUT]`, "Wise"),
      ];
      const prepare = async (journals: object[], transactions: object[] = ledger) => {
        const { api, operations } = setup();
        api.readonly.getInvoiceInfo.mockResolvedValue({ invoice_company_name: "Example OÜ" });
        api.transactions.listAll.mockResolvedValue(transactions);
        api.journals.listAllWithPostings.mockResolvedValue(journals);
        return { api, dry: await operations.prepare(fxInput()) };
      };

      it("skips when both legs carry their own registration journal (the fee's labelled WISE:FEE:)", async () => {
        const { dry } = await prepare([journal(33, 18.5), journal(34, 0.14, { document_number: `WISE:FEE:${ID}` })]);
        if (!dry.ok) throw new Error(dry.error.message);
        expect(dry.value.commands).toEqual([]);
        expect(dry.value.skipped.map(entry => [entry.wise_id, entry.kind])).toEqual([[ID, "already_imported"]]);
        expect(dry.value.eligibleCount).toBe(1);
      });

      it.each([
        ["has no registration journal", [journal(33, 18.5)]],
        ["is booked for another amount", [journal(33, 18.5), journal(34, 0.15)]],
        ["is booked on another date", [journal(33, 18.5), journal(34, 0.14, { effective_date: "2026-03-02" })]],
        ["is booked in the other direction", [journal(33, 18.5), journal(34, 0.14, {
          postings: [{ accounts_id: 1010, accounts_dimensions_id: 5, type: "D", amount: 0.14 }, { accounts_id: 8610, type: "C", amount: 0.14 }] })]],
      ])("holds when the confirmed fee leg %s", async (_, journals) => {
        const { dry, api } = await prepare(journals);
        expect(!dry.ok && dry.error.code).toBe("wise_activity_review_required");
        expect(api.transactions.create).not.toHaveBeenCalled();
      });

      it("holds a fee leg without an ID or with an unexpected status", async () => {
        for (const fee of [{ ...ledger[1]!, id: undefined }, { ...ledger[1]!, status: "VOID_PENDING" }]) {
          const { dry } = await prepare([journal(33, 18.5), journal(34, 0.14)], [ledger[0]!, fee]);
          expect(!dry.ok && dry.error.code).toBe("wise_activity_review_required");
        }
      });
    });

    it("MCP after CSV holds when principal plus fee is not the EUR debited", async () => {
      const { api, operations } = setup();
      api.readonly.getInvoiceInfo.mockResolvedValue({ invoice_company_name: "Example OÜ" });
      api.transactions.listAll.mockResolvedValue([
        stored(33, 18.64, `WISE:${ID} Vendor AS [20 USD @ 1.0811] [source_direction=OUT]`),
        stored(34, 0.14, `WISE:FEE:${ID} Wise teenustasu [source_direction=OUT]`, "Wise"),
      ]);
      const dry = await operations.prepare(fxInput());
      expect(!dry.ok && dry.error.code).toBe("wise_activity_review_required");
      expect(api.transactions.create).not.toHaveBeenCalled();
    });
  });

  describe("untagged manual lookalike (wise_possible_manual_duplicate)", () => {
    const ID = "CARD_TRANSACTION-4742041692";
    const fxInput = (notDuplicateOf?: number[]) => {
      const input = reviewedInput(ID, 18.64);
      const row = { ...input.reviewedActivity.rows[0]!, reviewedFx: { currency: "USD", amount: "20.00" },
        ...(notDuplicateOf ? { reviewedNotDuplicateOf: notDuplicateOf } : {}) };
      return { ...input, reviewedActivity: { ...input.reviewedActivity, rows: [row] } };
    };
    const manual = (id: number, amount: number, date = "2026-03-01", description = "Card payment", bankName = "Someone") => ({
      id, status: "CONFIRMED", accounts_dimensions_id: 5, amount, date, cl_currencies_id: "EUR", type: "C",
      bank_account_name: bankName, description,
    });
    const run = async (ledger: object[], input: ReturnType<typeof reviewedInput> = fxInput(), journals: object[] = []) => {
      const { api, operations } = setup();
      api.readonly.getInvoiceInfo.mockResolvedValue({ invoice_company_name: "Example OÜ" });
      api.transactions.listAll.mockResolvedValue(ledger);
      api.journals.listAllWithPostings.mockResolvedValue(journals);
      return { api, operations, dry: await operations.prepare(input) };
    };
    // The live registration journal every confirmed bank row carries (operations_id = row id).
    const registration = (txId: number, amount: number, extra: object = {}) => ({
      id: 700 + txId, effective_date: "2026-03-01", registered: true, operation_type: "TRANSACTION", operations_id: txId,
      postings: [{ accounts_id: 1010, accounts_dimensions_id: 5, type: "C", amount }, { accounts_id: 5000, type: "D", amount }],
      ...extra,
    });
    const HOLD = "If this payment was already entered by hand, do not import it; otherwise confirm it is a different payment";

    it("holds a principal-only manual entry in the fee band", async () => {
      const { dry, api } = await run([manual(81, 18.50, "2026-03-02")]);
      expect(!dry.ok && dry.error.code).toBe("wise_activity_review_required");
      expect(!dry.ok && dry.error.message).toContain("wise_possible_manual_duplicate");
      expect(!dry.ok && dry.error.message).toContain("transaction(s) 81 ");
      expect(!dry.ok && dry.error.message).toContain(HOLD);
      expect(!dry.ok && dry.error.message).toContain("verified.not_duplicate_of to [81]");
      expect(!dry.ok && dry.error.message).toContain("a transaction without an ID can never be released");
      expect(api.transactions.create).not.toHaveBeenCalled();
    });

    it("holds two hand-entered rows on one day summing to the EUR debited", async () => {
      const { dry } = await run([manual(81, 15.00), manual(82, 3.64, "2026-03-01", "Wise fee")]);
      expect(!dry.ok && dry.error.message).toContain("transaction(s) 81, 82 ");
    });

    it("holds principal + fee entered by hand as two rows (18.50 + 0.14)", async () => {
      const { dry } = await run([manual(81, 18.50), manual(82, 0.14, "2026-03-01", "Wise fee")]);
      expect(!dry.ok && dry.error.message).toContain("verified.not_duplicate_of to [81, 82]");
    });

    it("the 0.50 EUR floor widens the band on a small payment", async () => {
      const input = reviewedInput(ID, 2.14);
      const row = { ...input.reviewedActivity.rows[0]!, reviewedFx: { currency: "USD", amount: "2.30" } };
      const { dry } = await run([manual(81, 1.70)], { ...input, reviewedActivity: { ...input.reviewedActivity, rows: [row] } });
      expect(!dry.ok && dry.error.message).toContain("wise_possible_manual_duplicate");
    });

    it.each([
      ["a far-off amount on the same day", [manual(81, 5.00)]],
      ["an amount below the fee band", [manual(81, 17.90)]],
      ["a principal-only entry 3 days away", [manual(81, 18.50, "2026-03-04")]],
      ["two rows on different days summing to the debit", [manual(81, 15.00), manual(82, 3.64, "2026-03-02")]],
      ["an untagged row on another account", [{ ...manual(81, 18.50), accounts_dimensions_id: 9 }]],
    ])("does not hold %s", async (_, ledger) => {
      const { dry } = await run(ledger);
      if (!dry.ok) throw new Error(dry.error.message);
      expect(dry.value.commands).toHaveLength(1);
    });

    it.each([
      ["a tagged row of another Wise ID", "WISE:CARD_TRANSACTION-99 Vendor [source_direction=OUT]", null],
      ["a fee leg of another Wise ID", "WISE:FEE:CARD_TRANSACTION-99 Wise fee [source_direction=OUT]", null],
    ])("never counts %s as a candidate", async (_, description, ref) => {
      const { dry } = await run([{ ...manual(81, 18.50, "2026-03-01", description), ref_number: ref },
        { ...manual(82, 0.14, "2026-03-01", description), ref_number: ref }]);
      if (!dry.ok) throw new Error(dry.error.message);
      expect(dry.value.commands).toHaveLength(1);
    });

    it.each([
      ["a reference carrying another Wise ID", { description: "Card payment", ref_number: "WISE:CARD_TRANSACTION-99" }],
      ["free text \"Wise:\" in the description", { description: "Wise: Vendor AS" }],
    ])("holds a WISE:-marked row in the fee band (%s) and never releases it", async (_, fields) => {
      const { dry, api } = await run([{ ...manual(81, 18.50), ...fields }], fxInput([81]));
      expect(!dry.ok && dry.error.message).toContain("conflicting or similar ledger transaction (candidate_transaction_ids: 81)");
      expect(!dry.ok && dry.error.message).not.toContain("not_duplicate_of");
      expect(api.transactions.create).not.toHaveBeenCalled();
    });

    it("holds a row whose reference names this Wise ID at any amount", async () => {
      const { dry, api } = await run([{ ...manual(81, 5.00, "2026-03-20"), ref_number: `WISE:${ID}` }], fxInput([81]));
      expect(!dry.ok && dry.error.message).toContain(`candidate_transaction_ids: 81): its reference names ${ID}`);
      expect(api.transactions.create).not.toHaveBeenCalled();
    });

    it.each([
      ["a fee leg", "WISE:FEE:TRANSFER-999 Wise teenustasu [source_direction=OUT]"],
      ["a split leg", "WISE:CARD_TRANSACTION-99:EUR Vendor [source_direction=OUT]"],
      ["a numbered split leg", "WISE:CARD_TRANSACTION-99:EUR-1 Vendor [source_direction=OUT]"],
      ["a payment return", "WISE:BANK_DETAILS_PAYMENT_RETURN-99 Vendor [source_direction=IN]"],
    ])("an exact-amount strict %s of another Wise ID is no candidate", async (_, description) => {
      const { dry } = await run([manual(81, 18.64, "2026-03-01", description)]);
      if (!dry.ok) throw new Error(dry.error.message);
      expect(dry.value.commands).toHaveLength(1);
    });

    it("a non-EUR row's nominal amount never matches the EUR debited exactly", async () => {
      const { dry } = await run([{ ...manual(81, 18.64), cl_currencies_id: "USD", base_amount: 16.00 }]);
      if (!dry.ok) throw new Error(dry.error.message);
      expect(dry.value.commands).toHaveLength(1);
    });

    it("an undated lookalike counts as near (fails closed)", async () => {
      const { dry } = await run([manual(81, 18.50, "")]);
      expect(!dry.ok && dry.error.message).toContain("wise_possible_manual_duplicate");
    });

    it("never suggests not_duplicate_of when a lookalike has no ID", async () => {
      const { dry } = await run([{ ...manual(81, 18.50), id: undefined }]);
      expect(!dry.ok && dry.error.message).toContain("wise_possible_manual_duplicate");
      expect(!dry.ok && dry.error.message).not.toContain("not_duplicate_of to [");
      expect(!dry.ok && dry.error.message).toContain("a transaction without an ID can never be released");
    });

    it.each(["2026-03-01", "2026-03-02"])("not_duplicate_of releases a confirmed exact-amount row on %s with its registration journal", async date => {
      const ledger = [manual(81, 18.64, date)];
      const journals = [registration(81, 18.64, { effective_date: date })];
      const held = await run(ledger, fxInput(), journals);
      expect(!held.dry.ok && held.dry.error.message).toContain("verified.not_duplicate_of to [81]");
      const { dry } = await run(ledger, fxInput([81]), journals);
      if (!dry.ok) throw new Error(dry.error.message);
      expect(dry.value.commands).toHaveLength(1);
    });

    it.each([
      ["a registration journal that claims this Wise ID", [registration(81, 18.64, { document_number: `WISE:${ID}` })]],
      ["a second registration journal of the named row", [registration(81, 18.64), registration(81, 18.64, { id: 990 })]],
      ["another unnamed journal of the same amount", [registration(81, 18.64), registration(82, 18.64)]],
    ])("not_duplicate_of does not release %s", async (_, journals) => {
      const { dry, api } = await run([manual(81, 18.64)], fxInput([81]), journals);
      expect(!dry.ok && dry.error.message).toContain("a conflicting ledger journal (candidate_journal_ids: ");
      expect(api.transactions.create).not.toHaveBeenCalled();
    });

    it("the fee band reaches max(1 %, 0.10 EUR) above the EUR debited", async () => {
      expect((await run([manual(81, 18.82)])).dry.ok).toBe(false);
      expect((await run([manual(81, 18.84)])).dry.ok).toBe(true);
    });

    it("a non-EUR ledger row is compared by its base_amount", async () => {
      const usd = (base: number) => ({ ...manual(81, 20.00), cl_currencies_id: "USD", base_amount: base });
      const held = await run([usd(18.50)]);
      expect(!held.dry.ok && held.dry.error.message).toContain("wise_possible_manual_duplicate");
      expect((await run([{ ...usd(5.00), amount: 18.50 }])).dry.ok).toBe(true);
    });

    it("an exact-amount row tagged with another strict Wise ID stays excluded", async () => {
      const { dry } = await run([manual(81, 18.64, "2026-03-01", "WISE:CARD_TRANSACTION-99 Vendor [source_direction=OUT]")]);
      if (!dry.ok) throw new Error(dry.error.message);
      expect(dry.value.commands).toHaveLength(1);
    });

    it.each([
      ["this Wise ID only in the reference", { description: "Card payment", ref_number: `WISE:${ID}` }],
      ["a non-strict tag of another ID", { description: "WISE:CARD_TRANSACTION-99 Vendor" }],
    ])("a WISE:-marked exact-amount lookalike (%s) is never releasable", async (_, fields) => {
      const { dry } = await run([{ ...manual(81, 18.64), ...fields }], fxInput([81]));
      expect(!dry.ok && dry.error.message).toContain("conflicting or similar ledger transaction (candidate_transaction_ids: 81)");
      expect(!dry.ok && dry.error.message).not.toContain("not_duplicate_of");
    });

    it("not_duplicate_of cannot release a same-ID tagged conflict", async () => {
      const { dry, api } = await run([manual(81, 18.64, "2026-03-01", `WISE:${ID} Vendor AS [source_direction=IN]`)], fxInput([81]));
      expect(!dry.ok && dry.error.message).toContain("a conflicting or similar ledger transaction");
      expect(api.transactions.create).not.toHaveBeenCalled();
    });

    it.each(["2026-02-27", "2026-02-28", "2026-03-01", "2026-03-02", "2026-03-03"])("holds a EUR payment with an exact untagged amount on %s", async date => {
      const { dry } = await run([manual(81, 30, date)], reviewedInput());
      expect(!dry.ok && dry.error.message).toContain("wise_possible_manual_duplicate");
      expect(!dry.ok && dry.error.message).toContain("transaction(s) 81 ");
    });

    it("holds a EUR payment within 1 % only when the stored row names the counterparty", async () => {
      expect((await run([manual(81, 29.80, "2026-03-01", "Card payment", "Vendor AS")], reviewedInput())).dry.ok).toBe(false);
      const unnamed = await run([manual(81, 29.80)], reviewedInput());
      expect(unnamed.dry.ok).toBe(true);
      const tooFar = await run([manual(81, 29.60, "2026-03-01", "Card payment", "Vendor AS")], reviewedInput());
      expect(tooFar.dry.ok).toBe(true);
    });

    it("the owner's not_duplicate_of releases exactly the named rows and is bound to the plan", async () => {
      const ledger = [manual(81, 15.00), manual(82, 3.64)];
      expect((await run(ledger, fxInput([81]))).dry.ok).toBe(false);
      const { api, operations, dry } = await run(ledger, fxInput([81, 82]));
      if (!dry.ok) throw new Error(dry.error.message);
      expect(dry.value.commands).toHaveLength(1);
      await expect(operations.execute({ ...fxInput([81, 82, 83]), approvedWiseIds: [ID],
        planHandle: dry.value.planHandle, approvedCommandDigest: dry.value.approvedCommandDigest }))
        .rejects.toMatchObject({ failure: { kind: "plan_drift" } });
      expect(api.transactions.create).not.toHaveBeenCalled();
    });

    it("the override executes when preview and execute match, and a new lookalike holds again", async () => {
      const ledger = [manual(81, 18.50)];
      const { api, operations, dry } = await run(ledger, fxInput([81]));
      if (!dry.ok) throw new Error(dry.error.message);
      const executed = await operations.execute({ ...fxInput([81]), approvedWiseIds: [ID],
        planHandle: dry.value.planHandle, approvedCommandDigest: dry.value.approvedCommandDigest });
      if (!executed.ok) throw new Error(executed.error.code);
      expect(executed.value.created.map(row => row.wise_id)).toEqual([ID]);
      api.transactions.listAll.mockResolvedValue([...ledger, manual(90, 18.64, "2026-03-02")]);
      const again = await operations.prepare(fxInput([81]));
      expect(!again.ok && again.error.message).toContain("verified.not_duplicate_of to [81, 90]");
    });
  });

  it.each([[], ["TRANSFER-11"], ["TRANSFER-101", "TRANSFER-101"]])("requires exact ordered approval for the planned IDs (%s)", async (...approvedWiseIds) => {
    const { api, operations } = setup();
    api.readonly.getInvoiceInfo.mockResolvedValue({ invoice_company_name: "Example OÜ" });
    const input = reviewedInput();
    const dry = await operations.prepare(input);
    if (!dry.ok) throw new Error(dry.error.code);
    const execution = await operations.execute({ ...input, approvedWiseIds, planHandle: dry.value.planHandle, approvedCommandDigest: dry.value.approvedCommandDigest });
    expect(!execution.ok && execution.error.code).toBe("wise_activity_review_required");
    expect(api.transactions.create).not.toHaveBeenCalled();
  });

  it("prepare projects one command + digest + plan handle with ZERO mutations", async () => {
    const { api, operations } = setup();
    const outcome = await operations.prepare(baseInput(inline(oneRowCsv())));
    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.value.commands).toHaveLength(1);
      expect(outcome.value.commands[0]!.action).toBe("main_create");
      expect(outcome.value.approvedCommandDigest).toMatch(/^[0-9a-f]{64}$/);
      expect(typeof outcome.value.planHandle).toBe("string");
    }
    expect(api.transactions.create).not.toHaveBeenCalled();
    expect(api.transactions.confirm).not.toHaveBeenCalled();
    expect(mockedLogAudit).not.toHaveBeenCalled();
  });

  it("prepare with mintPlanHandle=false issues no plan and returns no plan_handle (default still mints)", async () => {
    const { operations, runtimeSafetyContext } = setup();
    const issue = vi.spyOn(runtimeSafetyContext.planStore, "issue");
    const preview = await operations.prepare({ ...baseInput(inline(oneRowCsv())), mintPlanHandle: false });
    expect(preview.ok).toBe(true);
    if (preview.ok) {
      expect(preview.value.planHandle).toBeUndefined();
      expect(preview.value.approvedCommandDigest).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(issue).not.toHaveBeenCalled();

    const defaulted = await operations.prepare(baseInput(inline(oneRowCsv())));
    expect(defaulted.ok && typeof defaulted.value.planHandle).toBe("string");
    expect(issue).toHaveBeenCalledTimes(1);
  });

  // A fee row is synthesised, so it carries no source_row and the presenter can
  // only learn its currency from booked_currency. The projection sets it, but
  // execute SPLICES `created` empty and rebuilds it from its own pushes — so a
  // presenter-level test proves nothing about the executed card. This goes
  // through the executor for that reason.
  it("execute carries the fee row's booked_currency so the executed card can label its totals", async () => {
    const usdFeeCsv = `${CSV_HEADER}\n${[
      "WISE-FEE-1", "COMPLETED", "OUT", "2026-01-10 10:00:00", "2026-01-10 10:00:00",
      "3", "USD", "0", "USD",
      "MyCo", "100", "EUR",
      "Acme", "100", "EUR",
      "1", "inv-1", "", "", "General", "note",
    ].join(",")}\n`;
    const { operations } = setup();
    const source = inline(usdFeeCsv);
    const input = { ...baseInput(source), feeAccountDimensionsId: 9 };
    const dry = await operations.prepare(input);
    expect(dry.ok).toBe(true);
    if (!dry.ok) return;

    const outcome = await operations.execute({
      ...input,
      approvedCommandDigest: dry.value.approvedCommandDigest,
      planHandle: dry.value.planHandle,
    });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;

    const feeEntry = outcome.value.created.find(entry => entry.wise_id.startsWith("FEE:"));
    expect(feeEntry).toBeDefined();
    expect(feeEntry!.source_row).toBeUndefined();
    // This harness has no transactions.get, so the pre-confirm freshness check
    // fails and the row comes from the confirm-failed push. Both fee pushes are
    // covered: the confirmed one is exercised below.
    expect(feeEntry!.status).toContain("confirm failed");
    expect(feeEntry!.booked_currency).toBe("USD");
  });

  it("carries the fee row's booked_currency on the confirmed push too", async () => {
    const usdFeeCsv = `${CSV_HEADER}\n${[
      "WISE-FEE-2", "COMPLETED", "OUT", "2026-01-10 10:00:00", "2026-01-10 10:00:00",
      "3", "USD", "0", "USD",
      "MyCo", "100", "EUR",
      "Acme", "100", "EUR",
      "1", "inv-1", "", "", "General", "note",
    ].join(",")}\n`;
    const { api, operations } = setup();
    const source = inline(usdFeeCsv);
    const input = { ...baseInput(source), feeAccountDimensionsId: 9 };
    const dry = await operations.prepare(input);
    expect(dry.ok).toBe(true);
    if (!dry.ok) return;

    // Let the pre-confirm freshness check pass by echoing back the exact payload
    // the executor just created, so the fee reaches the created_and_confirmed
    // push. The row must appear ONLY after the create — surfacing it earlier
    // changes the re-derived plan and the execute fails closed as plan_drift.
    // The USD fee is read back for the EUR base amount the API stores
    // (round(amount / currency_rate, 2)).
    const feeCommand = dry.value.commands.find(command => command.wise_id.startsWith("FEE:"));
    expect(feeCommand).toBeDefined();
    const live: Array<Record<string, unknown>> = [];
    let nextId = 9001;
    api.transactions.create.mockImplementation(async (payload: Record<string, unknown>) => {
      const id = nextId++;
      live.push({ id, status: "PROJECT", is_deleted: false, ...payload, base_amount: Math.round((payload.amount as number) / (payload.currency_rate as number) * 100) / 100 });
      return { created_object_id: id };
    });
    api.transactions.listAll.mockImplementation(async () => [...live]);
    api.transactions.get.mockImplementation(async (id: number) => live.find(tx => tx.id === id));

    const outcome = await operations.execute({
      ...input,
      approvedCommandDigest: dry.value.approvedCommandDigest,
      planHandle: dry.value.planHandle,
    });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;

    const feeEntry = outcome.value.created.find(entry => entry.wise_id.startsWith("FEE:"));
    expect(feeEntry).toBeDefined();
    expect(feeEntry!.status).toBe("created_and_confirmed");
    expect(feeEntry!.source_row).toBeUndefined();
    expect(feeEntry!.booked_currency).toBe("USD");
  });

  it("execute consumes the reviewed plan, creates the row once, and audits it", async () => {
    const { api, operations } = setup();
    const source = inline(oneRowCsv());
    const dry = await operations.prepare(baseInput(source));
    expect(dry.ok).toBe(true);
    const digest = dry.ok ? dry.value.approvedCommandDigest : undefined;
    const planHandle = dry.ok ? dry.value.planHandle : undefined;

    const outcome = await operations.execute({ ...baseInput(source), approvedCommandDigest: digest, planHandle });
    expect(outcome.ok).toBe(true);
    if (outcome.ok) expect(outcome.value.created.filter(c => c.status === "created")).toHaveLength(1);
    expect(api.transactions.create).toHaveBeenCalledTimes(1);
    expect(mockedLogAudit).toHaveBeenCalled();
  });

  it("execute refuses without a plan handle (digest alone cannot execute)", async () => {
    const { api, operations } = setup();
    const source = inline(oneRowCsv());
    const dry = await operations.prepare(baseInput(source));
    const digest = dry.ok ? dry.value.approvedCommandDigest : undefined;
    const outcome = await operations.execute({ ...baseInput(source), approvedCommandDigest: digest, planHandle: undefined });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error.code).toBe("plan_handle_required");
    expect(api.transactions.create).not.toHaveBeenCalled();
  });

  it("execute refuses a plan handle without the approved digest (approval separation)", async () => {
    const { api, operations } = setup();
    const source = inline(oneRowCsv());
    const dry = await operations.prepare(baseInput(source));
    const planHandle = dry.ok ? dry.value.planHandle : undefined;
    const outcome = await operations.execute({ ...baseInput(source), approvedCommandDigest: undefined, planHandle });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error.code).toBe("digest_mismatch");
    expect(api.transactions.create).not.toHaveBeenCalled();
  });

  it("serializes executes of two credentials of the same company (R1-B2)", async () => {
    const first = setup();
    const second = setup();
    second.api.transactions.connectionFingerprint = "wise-ops-test-other-key";
    for (const env of [first, second]) env.api.readonly.getVatInfo.mockResolvedValue({ tax_refnumber: "12345678" });
    const source = inline(oneRowCsv());
    const approved = async (env: ReturnType<typeof setup>) => {
      const dry = await env.operations.prepare(baseInput(source));
      if (!dry.ok) throw new Error("dry run failed");
      return { ...baseInput(source), approvedCommandDigest: dry.value.approvedCommandDigest, planHandle: dry.value.planHandle };
    };
    const [firstInput, secondInput] = [await approved(first), await approved(second)];
    let releaseFirst!: () => void;
    const firstCreateHeld = new Promise<void>(resolve => { releaseFirst = resolve; });
    first.api.transactions.create.mockImplementationOnce(async () => {
      await firstCreateHeld;
      return { created_object_id: 9001 };
    });
    const firstRun = first.operations.execute(firstInput);
    await vi.waitFor(() => expect(first.api.transactions.create).toHaveBeenCalled());
    const secondRun = second.operations.execute(secondInput);
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(second.api.transactions.create).not.toHaveBeenCalled();
    releaseFirst();
    await firstRun;
    await secondRun;
    expect(second.api.transactions.create).toHaveBeenCalled();
  });

  it("a failed company lookup refuses the execute before the plan is consumed (R1-B2)", async () => {
    const { api, operations } = setup();
    const source = inline(oneRowCsv());
    const dry = await operations.prepare(baseInput(source));
    if (!dry.ok) throw new Error("dry run failed");
    const input = { ...baseInput(source), approvedCommandDigest: dry.value.approvedCommandDigest, planHandle: dry.value.planHandle };
    api.readonly.getVatInfo.mockRejectedValueOnce(new Error("503"));
    await expect(operations.execute(input)).rejects.toMatchObject({ failure: { kind: "plan_store_error", code: "company_identity_unavailable" } });
    expect((await operations.execute(input)).ok).toBe(true);
  });

  it("a refusal before the plan is consumed renders retry safe with the same handle (R2-O4)", () => {
    for (const code of ["company_identity_unavailable", "execution_lock_busy"]) {
      const payload = parseToolPayload<Record<string, unknown>>((renderWiseFailure({ kind: "plan_store_error", code, message: "Synthetic." }).content[0] as { text: string }).text);
      expect(payload).toMatchObject({ code, retry: "safe", mutation_occurred: false, next_action: expect.stringContaining("same plan_handle") });
    }
    const consumed = parseToolPayload<Record<string, unknown>>((renderWiseFailure({ kind: "plan_store_error", code: "plan_consumed", message: "Synthetic." }).content[0] as { text: string }).text);
    expect(consumed.retry).toBe("never");
  });

  it("a busy company lock refuses the execute before the plan is consumed (R2-O5)", async () => {
    const { api, operations } = setup();
    const source = inline(oneRowCsv());
    const dry = await operations.prepare(baseInput(source));
    if (!dry.ok) throw new Error("dry run failed");
    const input = { ...baseInput(source), approvedCommandDigest: dry.value.approvedCommandDigest, planHandle: dry.value.planHandle };
    lockState.busy = true;
    try {
      await expect(operations.execute(input)).rejects.toMatchObject({ failure: { kind: "plan_store_error", code: "execution_lock_busy" } });
    } finally {
      lockState.busy = false;
    }
    expect(api.transactions.create).not.toHaveBeenCalled();
    expect((await operations.execute(input)).ok).toBe(true);
  });

  it("serializes executes of two Wise accounts of the same company (R2-F4)", async () => {
    const first = setup();
    const second = setup();
    second.api.readonly.getAccountDimensions.mockResolvedValue([
      { id: 6, accounts_id: 1011, title_est: "Wise USD", is_deleted: false },
      { id: 9, accounts_id: 8610, title_est: "Muud finantskulud", is_deleted: false },
    ]);
    second.api.readonly.getBankAccounts.mockResolvedValue([{ accounts_dimensions_id: 6, account_name_est: "Wise USD" }]);
    for (const env of [first, second]) env.api.readonly.getVatInfo.mockResolvedValue({ tax_refnumber: "12345678" });
    const source = inline(oneRowCsv());
    const approved = async (env: ReturnType<typeof setup>, accountsDimensionsId: number) => {
      const dry = await env.operations.prepare({ ...baseInput(source), accountsDimensionsId });
      if (!dry.ok) throw new Error("dry run failed");
      return { ...baseInput(source), accountsDimensionsId, approvedCommandDigest: dry.value.approvedCommandDigest, planHandle: dry.value.planHandle };
    };
    const [firstInput, secondInput] = [await approved(first, 5), await approved(second, 6)];
    let releaseFirst!: () => void;
    const firstCreateHeld = new Promise<void>(resolve => { releaseFirst = resolve; });
    first.api.transactions.create.mockImplementationOnce(async () => {
      await firstCreateHeld;
      return { created_object_id: 9001 };
    });
    const firstRun = first.operations.execute(firstInput);
    await vi.waitFor(() => expect(first.api.transactions.create).toHaveBeenCalled());
    const secondRun = second.operations.execute(secondInput);
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(second.api.transactions.create).not.toHaveBeenCalled();
    releaseFirst();
    await firstRun;
    await secondRun;
    expect(second.api.transactions.create).toHaveBeenCalled();
  });

  it("burns the plan handle on consume: a replayed execute is rejected by the store", async () => {
    const { operations } = setup();
    const source = inline(oneRowCsv());
    const dry = await operations.prepare(baseInput(source));
    const digest = dry.ok ? dry.value.approvedCommandDigest : undefined;
    const planHandle = dry.ok ? dry.value.planHandle : undefined;

    const first = await operations.execute({ ...baseInput(source), approvedCommandDigest: digest, planHandle });
    expect(first.ok).toBe(true);
    // plan_store_error is a rich kind: it throws the typed carrier so the real
    // store code + message reach the presenter, rather than flattening to an
    // OperationOutcome error triple that would drop them.
    const replay = operations.execute({ ...baseInput(source), approvedCommandDigest: digest, planHandle });
    await expect(replay).rejects.toBeInstanceOf(WiseOperationFailedError);
    await replay.catch((error: unknown) => {
      expect(error).toBeInstanceOf(WiseOperationFailedError);
      const failure = (error as WiseOperationFailedError).failure;
      expect(failure.kind).toBe("plan_store_error");
    });
  });
});
