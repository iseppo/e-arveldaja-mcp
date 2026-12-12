import { describe, expect, it, vi } from "vitest";
import { reviewedInput, setup as setupOperations } from "../__fixtures__/wise-operations.js";

vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));
vi.mock("../progress.js", () => ({ reportProgress: vi.fn() }));

function setup(history = false) {
  const { api, operations, runtimeSafetyContext } = setupOperations();
  const input = reviewedInput("CARD_TRANSACTION-125", 45);
  input.reviewedActivity.rows[0]!.targetName = "Store";
  api.readonly.getInvoiceInfo.mockResolvedValue({ invoice_company_name: "Example OÜ" });
  const client = { id: 8, name: history ? "Supplier AS" : "Store AS", code: "11111111" };
  api.clients.findByName.mockResolvedValue(history ? [] : [client]);
  api.clients.listAll.mockResolvedValue([client]);
  if (history) api.transactions.listAll.mockResolvedValue([{
    id: 1, status: "CONFIRMED", accounts_dimensions_id: 5, date: "2026-01-02", amount: 10,
    bank_account_name: "Store", description: "WISE:CARD_TRANSACTION-100 Store [source_direction=OUT]", clients_id: 8,
  }]);
  return { input, operations, context: runtimeSafetyContext, create: api.transactions.create, clients: api.clients, client };
}

describe("Wise activity client approval", () => {
  it.each(["AS Vendor", "Aktsiaselts Vendor", "Vendor OÜ"])("finds conflicting normalized candidates beyond the raw substring (%s)", async other => {
    const { operations, input, context, clients } = setup();
    input.reviewedActivity.rows[0]!.targetName = "Vendor AS";
    const vendor = { id: 8, name: "Vendor AS", code: "11111111" };
    const second = { id: 9, name: other, code: "22222222" };
    const all = other === "Vendor OÜ" ? [second] : [vendor, second];
    clients.findByName.mockImplementation(async (name: string) => all.filter(c => c.name.includes(name)));
    clients.listAll.mockResolvedValue(all);
    const issue = vi.spyOn(context.planStore, "issue");
    const preview = await operations.prepare(input);
    expect(!preview.ok && preview.error.code).toBe("wise_activity_review_required");
    expect(issue).not.toHaveBeenCalled();
  });

  it("rechecks every normalized candidate before creation", async () => {
    const { operations, input, clients, create } = setup();
    input.reviewedActivity.rows[0]!.targetName = "Vendor AS";
    const vendor = { id: 8, name: "Vendor AS", code: "11111111" };
    clients.findByName.mockResolvedValue([vendor]);
    clients.listAll.mockResolvedValue([vendor]);
    const preview = await operations.prepare(input);
    if (!preview.ok) throw new Error(preview.error.code);
    clients.listAll.mockResolvedValueOnce([vendor]).mockResolvedValue([vendor, { id: 9, name: "AS Vendor", code: "22222222" }]);
    const result = await operations.execute({
      ...input, planHandle: preview.value.planHandle, approvedCommandDigest: preview.value.approvedCommandDigest,
      approvedWiseIds: ["CARD_TRANSACTION-125"],
    });
    expect(create).not.toHaveBeenCalled();
    expect(result.ok && result.value.skipped.some(skip => skip.kind === "error")).toBe(true);
  });

  it.each(["legal form", "client IDs"])("holds conflicting card history (%s)", async kind => {
    const { api, operations } = setupOperations();
    const input = reviewedInput("CARD_TRANSACTION-125", 45);
    api.readonly.getInvoiceInfo.mockResolvedValue({ invoice_company_name: "Example OÜ" });
    api.clients.listAll.mockResolvedValue([{ id: 8, name: "Supplier AS" }, { id: 9, name: "Second AS" }]);
    const tx = {
      id: 1, status: "CONFIRMED", accounts_dimensions_id: 5, date: "2026-01-02", amount: 10,
      bank_account_name: "Vendor AS", description: "WISE:CARD_TRANSACTION-100 Vendor [source_direction=OUT]", clients_id: 8,
    };
    api.transactions.listAll.mockResolvedValue(kind === "legal form" ? [{ ...tx, bank_account_name: "Vendor OÜ" }]
      : [tx, { ...tx, id: 2, clients_id: 9, description: "WISE:CARD_TRANSACTION-102 Vendor [source_direction=OUT]" }]);
    const preview = await operations.prepare(input);
    expect(!preview.ok && preview.error.code).toBe("wise_activity_review_required");
  });

  it("reads one client snapshot for several names and ignores inactive normalized duplicates", async () => {
    const { operations, input, clients, client } = setup();
    const first = input.reviewedActivity.rows[0]!;
    input.reviewedActivity.rows.push({ ...first, rowIndex: 1, id: "CARD_TRANSACTION-126", targetName: "Vendor AS" });
    clients.listAll.mockResolvedValue([client, { id: 9, name: "AS Vendor" }, { id: 10, name: "Vendor AS", is_active: false }]);
    const result = await operations.prepare(input);
    if (!result.ok) throw new Error(result.error.code);
    expect(result.value.commands).toMatchObject([{ create_payload: { clients_id: 8 } }, { create_payload: { clients_id: 9 } }]);
    expect(clients.listAll).toHaveBeenCalledTimes(1);
  });

  it.each(["exact", "substring"])("holds ambiguous %s clients before issuing a draft plan", async kind => {
    const { operations, input, context, clients, client } = setup();
    const issue = vi.spyOn(context.planStore, "issue");
    clients.listAll.mockResolvedValue(kind === "exact" ? [client, { id: 9, name: "Store OÜ" }]
      : [{ id: 8, name: "Store 1" }, { id: 9, name: "Store 2" }]);
    const preview = await operations.prepare(input);
    expect(!preview.ok && preview.error.code).toBe("wise_activity_review_required");
    expect(issue).not.toHaveBeenCalled();
  });

  it.each([false, true])("binds client registry code in approval and rechecks it before create (history=%s)", async history => {
    const { operations, input, clients, client, create } = setup(history);
    const lookup = clients.listAll;
    const changed = { ...client, code: "22222222" };
    async function prepare() {
      const preview = await operations.prepare(input);
      if (!preview.ok) throw new Error(preview.error.code);
      expect(preview.value.commands).toMatchObject([{ create_payload: { clients_id: 8 } }]);
      return {
        ...input, planHandle: preview.value.planHandle, approvedCommandDigest: preview.value.approvedCommandDigest,
        approvedWiseIds: ["CARD_TRANSACTION-125"],
      };
    }
    const approved = await prepare();
    lookup.mockResolvedValue([changed]);
    await expect(operations.execute(approved)).rejects.toMatchObject({ failure: { kind: "plan_drift" } });
    expect(create).not.toHaveBeenCalled();

    lookup.mockResolvedValue([client]);
    const second = await prepare();
    lookup.mockResolvedValueOnce([client]).mockResolvedValue([changed]);
    const result = await operations.execute(second);
    expect(create).not.toHaveBeenCalled();
    expect(result.ok && result.value.skipped.some(skip => skip.kind === "error")).toBe(true);

    lookup.mockResolvedValue([client]);
    const success = await operations.execute(await prepare());
    expect(success.ok && success.value.created[0]?.api_id).toBe(9001);
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0]?.[0]).not.toHaveProperty("matched_client_code");
  });
});
