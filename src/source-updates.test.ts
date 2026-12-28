import { rm, writeFile } from "fs/promises";
import { join } from "path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApiContext } from "./tools/crud/shared.js";
import type { AccountDimension, BankAccount } from "./types/api.js";
import { buildSourceUpdates } from "./source-updates.js";
import { appendStatementBalance } from "./statement-balance-store.js";
import { saveLightyearBookingFrequency } from "./accounting-rules.js";
import { accountFacts } from "./lightyear/account-facts.js";
import { earlierTradeStore } from "./lightyear/earlier-records.js";
import { POOL_KEY, poolOpening } from "./__fixtures__/lightyear-pool-harness.js";
import { registerAccountingInboxTools } from "./tools/accounting-inbox.js";
import { createTestRuntimeSafetyContext } from "./__fixtures__/runtime-safety.js";
import { parseToolPayload } from "./__fixtures__/mcp-response.js";
import {
  createAccountingWorkflowApi,
  createAccountingWorkflowWorkspace,
  createMockToolServer,
  fixtureAccountDimension,
  fixtureBankAccount,
  getRegisteredToolHandler,
} from "./__fixtures__/accounting-workflow.js";

vi.mock("./audit-log.js", () => ({ logAudit: vi.fn() }));

const NOW = new Date("2026-12-14T10:00:00Z");
const LHV_IBAN = "EE637700771011212909";
const SEB_IBAN = "EE381010220000000005";
const wiseBank = (overrides: Partial<BankAccount> = {}): BankAccount => ({
  accounts_dimensions_id: 202, account_name_est: "Wise EUR", account_no: "BE27905193250073", iban_code: "BE27905193250073", ...overrides,
});

function api(bankAccounts: BankAccount[] | Error, dimensions: AccountDimension[] = []): ApiContext {
  return {
    readonly: {
      getBankAccounts: bankAccounts instanceof Error ? vi.fn().mockRejectedValue(bankAccounts) : vi.fn().mockResolvedValue(bankAccounts),
      getAccountDimensions: vi.fn().mockResolvedValue(dimensions),
    },
  } as unknown as ApiContext;
}

const buyRow = (date: string, kind: "Buy" | "Mixed" = "Buy") => ({
  lightyear_account: "EXAMPLE", reference: `OR-${date}`, date, journal_id: 5, kind, ticker: "VWCE", isin: "IE00BK5BQT80",
  postings: [
    { accounts_id: 1550, accounts_dimensions_id: null, type: "D" as const, amount_cents: 1000 },
    { accounts_id: 1020, accounts_dimensions_id: null, type: "C" as const, amount_cents: 1000 },
  ],
});

function readThrough(covered_through: string) {
  const scope = { lightyear_account: "EXAMPLE", broker_account: 1120, broker_dimension_id: null };
  accountFacts.upsert([poolOpening(0, 0, "1", "2025-12-31", scope), { ...scope, kind: "reading", covered_through }]);
}

describe("buildSourceUpdates", () => {
  it("returns nothing for a company without LHV, Wise or Lightyear", async () => {
    await expect(buildSourceUpdates(api([fixtureBankAccount({ iban_code: SEB_IBAN, account_no: SEB_IBAN, account_name_est: "SEB" })]), { fileAccounts: [] }, NOW))
      .resolves.toBeUndefined();
  });

  it("detects an LHV account; without a stored statement it gives no window", async () => {
    const updates = await buildSourceUpdates(api([fixtureBankAccount()]), null, NOW);
    expect(updates).toEqual([{
      provider: "lhv", mcp_tools: ["get_account_statement"], workflow: "import-camt", workflow_source: "lhv_mcp",
      accounts: [{ accounts_dimensions_id: 101, iban: LHV_IBAN }],
      message: expect.stringContaining("https://lhv.ai/#setup"), message_et: expect.stringContaining("https://lhv.ai/et-EE/#setup"),
    }]);
  });

  it("suggests a window from the last imported statement date (overlap is de-duplicated) through yesterday in Tallinn", async () => {
    appendStatementBalance({ dimensionId: 101, date: "2026-11-30", closingBalance: 1, currency: "EUR", source: "camt", recordedAt: "x" });
    appendStatementBalance({ dimensionId: 101, date: "2026-12-05", closingBalance: 2, currency: "EUR", source: "camt", recordedAt: "x" });
    appendStatementBalance({ dimensionId: 999, date: "2026-12-12", closingBalance: 2, currency: "EUR", source: "camt", recordedAt: "x" });
    const [lhv] = (await buildSourceUpdates(api([fixtureBankAccount()]), null, NOW))!;
    expect(lhv!.accounts).toEqual([{
      accounts_dimensions_id: 101, iban: LHV_IBAN, last_imported_statement_date: "2026-12-05",
      suggested_fetch_window: { from: "2026-12-05", to: "2026-12-13" },
    }]);
    // Already imported through yesterday: no window.
    appendStatementBalance({ dimensionId: 101, date: "2026-12-13", closingBalance: 3, currency: "EUR", source: "camt", recordedAt: "x" });
    const [again] = (await buildSourceUpdates(api([fixtureBankAccount()]), null, NOW))!;
    expect(again!.accounts).toEqual([{ accounts_dimensions_id: 101, iban: LHV_IBAN, last_imported_statement_date: "2026-12-13" }]);
  });

  it("leaves out Lightyear's client-money accounts that share LHV's bank code", async () => {
    const lightyearIban = "EE317777000127254445";
    const updates = await buildSourceUpdates(api([
      fixtureBankAccount(),
      fixtureBankAccount({ accounts_dimensions_id: 102, account_name_est: "Lightyear", account_no: lightyearIban, iban_code: lightyearIban }),
      // The IBAN range alone is enough, whatever the name.
      fixtureBankAccount({ accounts_dimensions_id: 103, account_name_est: "Broker", account_no: "EE767777000153598641", iban_code: "EE767777000153598641" }),
      // A name on the bank account or its dimension is enough too.
      fixtureBankAccount({ accounts_dimensions_id: 104, account_name_est: "LIGHTYEAR EUR", account_no: "EE307700771002928927", iban_code: "EE307700771002928927" }),
      fixtureBankAccount({ accounts_dimensions_id: 105, account_name_est: "Konto", account_no: "EE887700771003265540", iban_code: "EE887700771003265540" }),
    ], [fixtureAccountDimension({ id: 105, title_est: "Lightyear konto" })]), null, NOW);
    expect(updates).toHaveLength(1);
    expect(updates![0]!.accounts).toEqual([{ accounts_dimensions_id: 101, iban: LHV_IBAN }]);
    expect(updates![0]!.message).toContain("only for accounts you authorised");
    expect(updates![0]!.message_et).toContain("ainult nende kontode väljavõtteid, millele andsid lugemisõiguse");
  });

  it("points to each provider’s official server and keeps the full Wise import separate", async () => {
    const updates = await buildSourceUpdates(api([fixtureBankAccount(), wiseBank()]), { fileAccounts: ["ABC123"] }, NOW);
    const links = {
      lhv: ["https://lhv.ai/#setup", "https://lhv.ai/et-EE/#setup"],
      wise: ["https://docs.wise.com/mcp/wise-mcp#connect-to-wise-mcp"],
      lightyear: ["https://lightyear.com/docs/mcp/connect"],
    };
    expect(updates?.map(u => u.provider)).toEqual(["lhv", "wise", "lightyear"]);
    for (const { provider, message, message_et } of updates!) {
      const [en, et = en] = links[provider];
      expect(message).toContain(en);
      expect(message_et).toContain(et);
      expect(message).toContain("official MCP server");
      expect(message_et).toContain("ametlik MCP-server");
    }
    expect(updates![1]!.message).toContain("Wise Transactions CSV");
    expect(updates![1]!.message_et).toContain("Wise’i Transactions");
    expect(updates![2]!.message).not.toContain("No CSV is needed");
    expect(updates![2]!.message_et).not.toContain("CSV-d pole vaja");
  });

  it("leaves out the broker dimension the Lightyear USD pool is keyed to", async () => {
    accountFacts.upsert([poolOpening(0, 0, "1.1", "2025-12-31", { ...POOL_KEY, broker_dimension_id: 106 })]);
    const updates = await buildSourceUpdates(api([fixtureBankAccount(), fixtureBankAccount({
      accounts_dimensions_id: 106, account_name_est: "Konto", account_no: "EE887700771003265540", iban_code: "EE887700771003265540" })]), null, NOW);
    expect(updates![0]!.accounts).toEqual([{ accounts_dimensions_id: 101, iban: LHV_IBAN }]);
  });

  it("says fee-free (tasudeta) in the Estonian Wise text", async () => {
    const [wise] = (await buildSourceUpdates(api([wiseBank()]), null, NOW))!;
    expect(wise!.message_et).toContain("tasudeta EUR maksetest");
    expect(wise!.message_et).not.toContain("tasuta");
  });

  it("offers foreign-currency card payments at the EUR amount debited in both languages", async () => {
    const [wise] = (await buildSourceUpdates(api([wiseBank()]), null, NOW))!;
    expect(wise!.message).toContain("card payments in other currencies at the EUR amount debited");
    expect(wise!.message_et).toContain("muus valuutas kaardimaksetest (EUR-is maha läinud summas)");
  });

  it("detects Wise the way the guided bank tool does: by name or BIC TRWI", async () => {
    const byName = await buildSourceUpdates(api([wiseBank()]), null, NOW);
    expect(byName).toEqual([expect.objectContaining({
      provider: "wise", mcp_tools: ["wise_list_profiles", "wise_list_multi_currency_accounts", "wise_list_activities"], workflow: "import-wise", workflow_source: "wise_mcp",
      accounts: [{ accounts_dimensions_id: 202 }],
    })]);
    const byBic = await buildSourceUpdates(api([wiseBank({ account_name_est: "Business", swift_code: "TRWIBEB1XXX" })]), null, NOW);
    expect(byBic?.map(update => update.provider)).toEqual(["wise"]);
  });

  it("detects Lightyear from inbox exports and the trade history, with the next window start or closed month", async () => {
    const fromFile = await buildSourceUpdates(api([]), { fileAccounts: ["ABC123"] }, NOW);
    expect(fromFile).toEqual([expect.objectContaining({
      provider: "lightyear", mcp_tools: ["listAccounts", "listActivity"], workflow: "lightyear-booking", workflow_source: "lightyear_mcp",
      accounts: [{ lightyear_account: "ABC123" }],
    })]);
    earlierTradeStore.upsert([buyRow("2026-09-10"), buyRow("2026-10-20")]);
    const [legacy] = (await buildSourceUpdates(api([]), { fileAccounts: [] }, NOW))!;
    expect(legacy!.accounts).toEqual([{ lightyear_account: "EXAMPLE" }]);
    readThrough("2026-10-20");
    const [csv] = (await buildSourceUpdates(api([]), { fileAccounts: [] }, NOW))!;
    expect(csv!.accounts).toEqual([{ lightyear_account: "EXAMPLE", read_through: "2026-10-20", read_from: "2026-10-07" }]);
    readThrough("2026-10-31");
    saveLightyearBookingFrequency({ lightyear_account: "EXAMPLE", frequency: "monthly", effective_from: "2026-10-01" });
    const [monthly] = (await buildSourceUpdates(api([]), { fileAccounts: [] }, NOW))!;
    expect(monthly!.accounts).toEqual([{ lightyear_account: "EXAMPLE", read_through: "2026-10-31", read_from: "2026-10-18", next_closed_month: "2026-11" }]);
  });

  it("uses UTC dates for Lightyear: no closed month or window that the booking tools would still refuse", async () => {
    readThrough("2026-02-28");
    saveLightyearBookingFrequency({ lightyear_account: "EXAMPLE", frequency: "monthly", effective_from: "2026-03-01" });
    const [monthly] = (await buildSourceUpdates(api([]), { fileAccounts: [] }, new Date("2026-04-06T21:30:00Z")))!;
    const [next] = (await buildSourceUpdates(api([]), { fileAccounts: [] }, new Date("2026-04-07T00:30:00Z")))!;
    expect(next!.accounts).toEqual([{ lightyear_account: "EXAMPLE", read_through: "2026-02-28", read_from: "2026-02-15", next_closed_month: "2026-03" }]);
    readThrough("2026-12-07");
    const [upToDate] = (await buildSourceUpdates(api([]), { fileAccounts: [] }, NOW))!;
    expect(monthly!.accounts).toEqual([{ lightyear_account: "EXAMPLE", read_through: "2026-02-28", read_from: "2026-02-15" }]);
    expect(upToDate!.accounts).toEqual([{ lightyear_account: "EXAMPLE", read_through: "2026-12-07" }]);
  });

  it("uses the last complete reading, ignores attempts and follows a recorded frequency change", async () => {
    readThrough("2026-10-20");
    earlierTradeStore.upsert([{ ...buyRow("2026-10-25"), journal_id: null }]);
    const [tie] = (await buildSourceUpdates(api([]), { fileAccounts: [] }, NOW))!;
    saveLightyearBookingFrequency({ lightyear_account: "EXAMPLE", frequency: "monthly", effective_from: "2026-10-01" });
    saveLightyearBookingFrequency({ lightyear_account: "EXAMPLE", frequency: "per_trade", effective_from: "2026-11-01" });
    readThrough("2026-10-31");
    const [switched] = (await buildSourceUpdates(api([]), { fileAccounts: [] }, NOW))!;
    expect(tie!.accounts).toEqual([{ lightyear_account: "EXAMPLE", read_through: "2026-10-20", read_from: "2026-10-07" }]);
    expect(switched!.accounts).toEqual([{ lightyear_account: "EXAMPLE", read_through: "2026-10-31", read_from: "2026-10-18" }]);
  });

  it("omits Lightyear when its tools are not on this surface", async () => {
    earlierTradeStore.upsert([buyRow("2026-10-20")]);
    await expect(buildSourceUpdates(api([]), null, NOW)).resolves.toBeUndefined();
  });

  it("a failed bank-account read omits the bank entries and keeps Lightyear", async () => {
    const updates = await buildSourceUpdates(api(new Error("unavailable")), { fileAccounts: ["ABC123"] }, NOW);
    expect(updates?.map(update => update.provider)).toEqual(["lightyear"]);
    await expect(buildSourceUpdates(api(new Error("unavailable")), null, NOW)).resolves.toBeUndefined();
  });

  it("an unreadable Lightyear history omits only its dates", async () => {
    earlierTradeStore.upsert([buyRow("2026-10-20")]);
    // Corrupt the stored history: reading it now throws.
    const { resolveBundleStorePath } = await import("./accounting-rules.js");
    await writeFile(resolveBundleStorePath("lightyear-trade-history.json")!, "{not json");
    earlierTradeStore.reset();
    const updates = await buildSourceUpdates(api([]), { fileAccounts: ["ABC123"] }, NOW);
    expect(updates).toEqual([expect.objectContaining({ provider: "lightyear", accounts: [{ lightyear_account: "ABC123" }] })]);
  });
});

describe("accounting_inbox source_updates", () => {
  const workspaces: string[] = [];
  afterEach(async () => {
    await Promise.all(workspaces.splice(0).map(path => rm(path, { recursive: true, force: true })));
  });

  async function inbox(bankAccounts: BankAccount[]) {
    const workspace = await createAccountingWorkflowWorkspace({ includeCamt: false, includeWise: false, includeReceipts: false });
    workspaces.push(workspace);
    const server = createMockToolServer();
    const mock = createAccountingWorkflowApi({ bankAccounts, accountDimensions: [fixtureAccountDimension()] });
    registerAccountingInboxTools(server, mock, createTestRuntimeSafetyContext(), { enableLightyear: true, exposeGranularTools: false, exposeSetupTools: false, enableTaxTools: true, enableReferenceAdmin: true, enableAnnualReport: true, enableSales: true, enableProducts: true });
    const handler = getRegisteredToolHandler(server, "accounting_inbox");
    const call = async (args: Record<string, unknown>) =>
      parseToolPayload<Record<string, unknown>>((await handler({ workspace_path: workspace, ...args })).content[0]!.text);
    return { api: mock, call, workspace };
  }

  it("scan and dry_run list the detected providers outside the workflow envelope", async () => {
    const { call } = await inbox([fixtureBankAccount(), wiseBank()]);
    for (const mode of ["scan", "dry_run"]) {
      const payload = await call({ mode });
      const updates = payload.source_updates as Array<{ provider: string }>;
      expect(updates.map(update => update.provider)).toEqual(["lhv", "wise"]);
      expect(JSON.stringify(payload.workflow)).not.toContain("source_updates");
      expect(JSON.stringify(payload.workflow)).not.toContain("lhv_mcp");
    }
  });

  it("has no source_updates for a company without connected-source providers", async () => {
    const { call } = await inbox([fixtureBankAccount({ iban_code: SEB_IBAN, account_no: SEB_IBAN, account_name_est: "SEB" })]);
    expect((await call({ mode: "dry_run" })).source_updates).toBeUndefined();
  });

  it("never changes the dry run: with and without source_updates it differs only in that field", async () => {
    const { api: mock, call } = await inbox([fixtureBankAccount()]);
    const before = mock.readonly.getBankAccounts.mock.calls.length;
    const withUpdates = await call({ mode: "dry_run" });
    const perRun = mock.readonly.getBankAccounts.mock.calls.length - before;
    // Every earlier read succeeds; the last one (source updates) fails and omits the entry.
    let seen = 0;
    mock.readonly.getBankAccounts.mockImplementation(async () => {
      if (++seen === perRun) throw new Error("unavailable");
      return [fixtureBankAccount()];
    });
    const withoutUpdates = await call({ mode: "dry_run" });
    expect(withUpdates.source_updates).toBeDefined();
    expect(withoutUpdates.source_updates).toBeUndefined();
    const strip = (payload: Record<string, unknown>) => {
      const { source_updates: _updates, ...rest } = payload;
      // Handles, references and sandbox nonces are random per call.
      return JSON.parse(JSON.stringify(rest)
        .replace(/(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g, "H")
        .replace(/[0-9a-f]{32}/g, "N")) as unknown;
    };
    expect(strip(withoutUpdates)).toEqual(strip(withUpdates));
  });

  it("lists a Lightyear export found in the workspace", async () => {
    const { call, workspace } = await inbox([]);
    await writeFile(join(workspace, "AccountStatement-LY-ABC123-2026-11-01_2026-11-30_en.csv"),
      "Date,Reference,Ticker,ISIN,Type,Quantity,CCY,Price/share,Gross Amount,FX Rate,Fee,Net Amt.,Tax Amt.\n");
    const payload = await call({ mode: "scan" });
    expect(payload.source_updates).toEqual([expect.objectContaining({ provider: "lightyear", accounts: [{ lightyear_account: "ABC123" }] })]);
  });
});
