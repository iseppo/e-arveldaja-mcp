import { describe, expect, it, vi } from "vitest";
import { createAccountingWorkflowApi, fixtureAccountDimension } from "../__fixtures__/accounting-workflow.js";
import { appendStatementBalance } from "../statement-balance-store.js";
import { runStatementBalanceCheck } from "./executor.js";

vi.mock("../statement-balance-store.js", async () => {
  const actual = await vi.importActual<typeof import("../statement-balance-store.js")>("../statement-balance-store.js");
  return { ...actual, readStatementBalances: vi.fn(() => []), getStatementBalanceIdentityWarning: vi.fn(() => undefined), appendStatementBalance: vi.fn() };
});

describe("CAMT closing-balance persistence with date_to", () => {
  const statement = { iban: "EE001", period: {}, closing_balance: { amount: 50, currency: "EUR", date: "2026-02-28" } };
  const api = () => createAccountingWorkflowApi({
    accountDimensions: [fixtureAccountDimension({ id: 7 })],
    journals: { listAllWithPostings: vi.fn().mockResolvedValue([]) },
  });

  it("does not record a statement cut short by date_to as imported through its closing date", async () => {
    vi.mocked(appendStatementBalance).mockClear();
    const cut = await runStatementBalanceCheck(api(), statement, 7, true, true, undefined, "2026-02-20");
    expect(cut?.persisted).toBe(false);
    expect(cut?.notes.join(" ")).toContain("date_to 2026-02-20");
    expect(appendStatementBalance).not.toHaveBeenCalled();

    const whole = await runStatementBalanceCheck(api(), statement, 7, true, true, undefined, "2026-02-28");
    expect(whole?.persisted).toBe(true);
    expect(appendStatementBalance).toHaveBeenCalledWith(expect.objectContaining({ dimensionId: 7, date: "2026-02-28" }));
  });
});
