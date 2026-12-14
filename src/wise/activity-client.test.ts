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

  it("holds ambiguous exact clients before issuing a draft plan", async () => {
    const { operations, input, context, clients, client } = setup();
    const issue = vi.spyOn(context.planStore, "issue");
    clients.listAll.mockResolvedValue([client, { id: 9, name: "Store OÜ" }]);
    const preview = await operations.prepare(input);
    expect(!preview.ok && preview.error.code).toBe("wise_activity_review_required");
    expect(issue).not.toHaveBeenCalled();
  });

  it("flags substring-only client candidates as ambiguous without a client and without a hold", async () => {
    const { operations, input, clients } = setup();
    clients.listAll.mockResolvedValue([{ id: 8, name: "Store 1" }, { id: 9, name: "Store 2" }]);
    const preview = await operations.prepare(input);
    if (!preview.ok) throw new Error(preview.error.code);
    expect(preview.value.commands).toHaveLength(1);
    expect(preview.value.commands[0]).not.toHaveProperty("create_payload.clients_id", expect.anything());
    expect(preview.value.created).toMatchObject([{ wise_id: "CARD_TRANSACTION-125", client_ambiguous: true }]);
  });

  // Live 2026-12-14 (X1): a one-letter counterparty is not a substring of every client containing that letter.
  const LIVE_X = ["Lux Express", "Bigbox.ee", "Forus Taxi", "Foxtrot Uniform Capital", "FuseBox", "Next Interaction", "Sixty Four", "Voxpoll"];

  it("a short name like X with only letter-substring clients resolves to no client and drafts", async () => {
    const { operations, input, clients } = setup();
    input.reviewedActivity.rows[0]!.targetName = "X";
    clients.listAll.mockResolvedValue(LIVE_X.map((name, index) => ({ id: 20 + index, name })));
    const preview = await operations.prepare(input);
    if (!preview.ok) throw new Error(preview.error.code);
    expect(preview.value.commands).toHaveLength(1);
    expect(preview.value.commands[0]).not.toHaveProperty("create_payload.clients_id", expect.anything());
    expect(preview.value.created[0]).not.toHaveProperty("client_ambiguous");
  });

  it("a short name still matches a client that has it as a whole word", async () => {
    const { operations, input, clients } = setup();
    input.reviewedActivity.rows[0]!.targetName = "X";
    clients.listAll.mockResolvedValue([...LIVE_X, "X Alpha", "Beta X"].map((name, index) => ({ id: 20 + index, name })));
    const preview = await operations.prepare(input);
    if (!preview.ok) throw new Error(preview.error.code);
    expect(preview.value.created).toMatchObject([{ client_ambiguous: true }]);
  });

  it("a client-ambiguous row does not pause the other rows of the selection", async () => {
    const { operations, input, clients, client } = setup();
    const first = input.reviewedActivity.rows[0]!;
    input.reviewedActivity.rows.push({ ...first, rowIndex: 1, id: "CARD_TRANSACTION-126", targetName: "Shop", sourceAmount: 12, targetAmount: 12 });
    clients.listAll.mockResolvedValue([client, { id: 9, name: "Shop One" }, { id: 10, name: "Shop Two" }]);
    const preview = await operations.prepare(input);
    if (!preview.ok) throw new Error(preview.error.code);
    expect(preview.value.commands.map(command => command.wise_id)).toEqual(["CARD_TRANSACTION-125", "CARD_TRANSACTION-126"]);
    expect(preview.value.commands[0]).toMatchObject({ create_payload: { clients_id: 8 } });
    expect(preview.value.created.find(row => row.wise_id === "CARD_TRANSACTION-126")).toMatchObject({ client_ambiguous: true });
    const executed = await operations.execute({ ...input, planHandle: preview.value.planHandle,
      approvedCommandDigest: preview.value.approvedCommandDigest, approvedWiseIds: ["CARD_TRANSACTION-125", "CARD_TRANSACTION-126"] });
    if (!executed.ok) throw new Error(executed.error.code);
    expect(executed.value.created.map(row => row.wise_id)).toEqual(["CARD_TRANSACTION-125", "CARD_TRANSACTION-126"]);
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
