import { describe, expect, it, vi } from "vitest";
import { registerCamtImportTools, type CamtProcessedSlimImportPayload, type ProcessCamt053Payload } from "../tools/camt-import.js";
import {
  createAccountingWorkflowApi,
  createMockToolServer,
  fixtureAccountDimension,
  fixtureBankAccount,
  fixtureCamtXml,
  getRegisteredToolHandler,
} from "../__fixtures__/accounting-workflow.js";
import { createTestRuntimeSafetyContext } from "../__fixtures__/runtime-safety.js";
import { parseToolPayload } from "../__fixtures__/mcp-response.js";
import { LHV_FIXTURE_IBAN, lhvInline, lhvStatement } from "../__fixtures__/lhv-statement.js";
import { registerProcessBankInputTool } from "../guided/process-bank-input.js";
import type { CamtImportCompactPayload } from "../camt/presenter.js";
import { isLhvBic, isLhvIban, takeLhvMcpTip } from "./lhv-tip.js";
import { registerBankReconciliationTools } from "../tools/bank-reconciliation.js";
import { registerFinancialStatementTools } from "../tools/financial-statements.js";

vi.mock("../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));

// Plan §7: the LHV MCP tip. Presentation only (never in a plan or on execute),
// once per process per connection, never after an MCP statement was read.

const DIMENSION = 7;
const OTHER_BANK_IBAN = "EE381010220000000005";
type Envelope = ProcessCamt053Payload<CamtProcessedSlimImportPayload>;

function setup(iban = LHV_FIXTURE_IBAN) {
  const api = createAccountingWorkflowApi({
    allowWrites: true,
    accountDimensions: [fixtureAccountDimension({ id: DIMENSION })],
    bankAccounts: [fixtureBankAccount({ accounts_dimensions_id: DIMENSION, iban_code: iban, account_no: iban })],
    transactionRows: [],
  });
  api.transactions.create.mockResolvedValue({ code: 200, created_object_id: 9001, messages: [] });
  const context = createTestRuntimeSafetyContext();
  const server = createMockToolServer();
  registerCamtImportTools(server, api, context);
  const handler = getRegisteredToolHandler(server, "process_camt053");
  const call = async (args: Record<string, unknown>) => {
    const response = await handler(args);
    return parseToolPayload<Envelope>(response.content[0]!.text);
  };
  return { api, context, call };
}

const camt = (iban = LHV_FIXTURE_IBAN) => `base64:${Buffer.from(fixtureCamtXml({ iban })).toString("base64")}`;

describe("LHV MCP tip", () => {
  it("recognises LHV by IBAN bank code 77 or by the BIC", () => {
    expect(isLhvIban("EE997700000000000001")).toBe(true);
    expect(isLhvIban("EE 99 7700 0000 0000 0001")).toBe(true);
    expect(isLhvIban(OTHER_BANK_IBAN)).toBe(false);
    expect(isLhvIban(undefined)).toBe(false);
    expect(isLhvBic("LHVBEE22")).toBe(true);
    expect(isLhvBic("lhvbee22xxx")).toBe(true);
    expect(isLhvBic("HABAEE2X")).toBe(false);
  });

  it("links to LHV’s official setup guide in each language once per connection on parse or dry run", async () => {
    const { call } = setup();
    const first = await call({ mode: "parse", file_path: camt() });
    expect(first.tips).toEqual([{
      id: "lhv_mcp_available",
      message: expect.stringContaining("https://lhv.ai/#setup"),
      message_et: expect.stringContaining("https://lhv.ai/et-EE/#setup"),
    }]);
    expect(first.tips![0]!.message).toContain("official MCP server");
    expect(first.tips![0]!.message_et).toContain("ametlik MCP-server");
    expect(JSON.stringify(first.tips)).not.toContain("skill.md");
    expect(first.tips![0]!.message).toContain("statements:read");
    expect(first.tips![0]!.message_et).toContain("statements:read");
    const second = await call({ mode: "dry_run", file_path: camt(), accounts_dimensions_id: DIMENSION });
    expect(second.tips).toBeUndefined();
  });

  it("never changes the plan: the same dry run with and without the tip differs only in tips, and its handle executes", async () => {
    const { call } = setup();
    const withTip = await call({ mode: "dry_run", file_path: camt(), accounts_dimensions_id: DIMENSION });
    const withoutTip = await call({ mode: "dry_run", file_path: camt(), accounts_dimensions_id: DIMENSION });
    expect(withTip.tips).toBeDefined();
    expect(withoutTip.tips).toBeUndefined();
    const strip = (payload: Envelope) => {
      const { tips: _tips, ...rest } = payload;
      // Handles and sandbox nonces are random per call; everything else must match.
      return JSON.parse(JSON.stringify(rest).replace(/(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g, "H").replace(/[0-9a-f]{32}/g, "N")) as unknown;
    };
    expect(strip(withTip)).toEqual(strip(withoutTip));
    const executed = await call({ mode: "execute", file_path: camt(), accounts_dimensions_id: DIMENSION, plan_handle: withTip.result.plan_handle });
    expect(executed.result.created_count).toBe(1);
    expect(executed.tips).toBeUndefined();
  });

  it("is never shown on execute, even when it was not shown before", async () => {
    const env = setup();
    const dry = await env.call({ mode: "dry_run", file_path: camt(), accounts_dimensions_id: DIMENSION });
    // A fresh process state: the tip is due, yet execute does not carry it.
    const { resetLhvMcpTipForTests } = await import("./lhv-tip.js");
    resetLhvMcpTipForTests();
    const executed = await env.call({ mode: "execute", file_path: camt(), accounts_dimensions_id: DIMENSION, plan_handle: dry.result.plan_handle });
    expect(executed.result.created_count).toBe(1);
    expect(executed.tips).toBeUndefined();
  });

  it("is not shown once an LHV MCP statement was read in this process", async () => {
    const { call } = setup();
    const period = { from: "2026-03-10", to: "2026-03-10" };
    const mcp = await call({ mode: "parse", file_path: lhvInline(lhvStatement({ ...period, rows: [] })), statement_period: period });
    expect(mcp.tips).toBeUndefined();
    const later = await call({ mode: "parse", file_path: camt() });
    expect(later.tips).toBeUndefined();
  });

  it("is not shown for a company without an LHV account", async () => {
    const { call } = setup(OTHER_BANK_IBAN);
    const parse = await call({ mode: "parse", file_path: camt(OTHER_BANK_IBAN) });
    expect(parse.tips).toBeUndefined();
  });

  it("a failed bank-account read gives no tip and does not fail the tool", async () => {
    const { api } = setup(OTHER_BANK_IBAN);
    api.readonly.getBankAccounts.mockRejectedValue(new Error("unavailable"));
    await expect(takeLhvMcpTip(api)).resolves.toBeUndefined();
  });

  it("reconcile suggest and the month-end checklist carry it, once per connection", async () => {
    const { api, context } = setup();
    const server = createMockToolServer();
    registerBankReconciliationTools(server, api, context);
    registerFinancialStatementTools(server, api);
    const reconcile = getRegisteredToolHandler(server, "reconcile_bank_transactions");
    const monthEnd = getRegisteredToolHandler(server, "month_end_close_checklist");
    const suggest = parseToolPayload<{ tips?: unknown[] }>((await reconcile({ mode: "suggest" })).content[0]!.text);
    expect(suggest.tips).toEqual([expect.objectContaining({ id: "lhv_mcp_available" })]);
    const checklist = parseToolPayload<{ tips?: unknown[]; month: string }>((await monthEnd({ month: "2026-03" })).content[0]!.text);
    expect(checklist.month).toBe("2026-03");
    expect(checklist.tips).toBeUndefined();

    const { resetLhvMcpTipForTests } = await import("./lhv-tip.js");
    resetLhvMcpTipForTests();
    const again = parseToolPayload<{ tips?: unknown[] }>((await monthEnd({ month: "2026-03" })).content[0]!.text);
    expect(again.tips).toEqual([expect.objectContaining({ id: "lhv_mcp_available" })]);
  });

  it("the guided bank façade shows it on prepare only", async () => {
    const { api, context } = setup();
    const server = createMockToolServer();
    registerProcessBankInputTool(server, api, context, {});
    const handler = getRegisteredToolHandler(server, "process_bank_input");
    const prepare = parseToolPayload<CamtImportCompactPayload>((await handler({ mode: "prepare", file_path: camt(), accounts_dimensions_id: DIMENSION })).content[0]!.text);
    expect(prepare.tips).toEqual([expect.objectContaining({ id: "lhv_mcp_available" })]);
    const executed = parseToolPayload<CamtImportCompactPayload>((await handler({
      mode: "execute", file_path: camt(), accounts_dimensions_id: DIMENSION, plan_handle: prepare.summary.plan_handle,
    })).content[0]!.text);
    expect(executed.summary.counts?.created).toBe(1);
    expect(executed.tips).toBeUndefined();
  });
});
