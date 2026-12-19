import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerCamtImportTools, type CamtPlanErrorPayload, type CamtProcessedSlimImportPayload, type ProcessCamt053Payload } from "../tools/camt-import.js";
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
import { LHV_FIXTURE_IBAN, lhvInline, lhvStatement, tallinnInstant, type LhvFixtureRow } from "../__fixtures__/lhv-statement.js";
import { todayInTallinn } from "../local-date.js";
import type { CamtImportCompactPayload, CamtParsePayload } from "../camt/presenter.js";
import { registerProcessBankInputTool } from "../guided/process-bank-input.js";
import { readStatementBalances, resetStatementBalanceCache } from "../statement-balance-store.js";
import { camtNormalizedArgs } from "../camt/executor.js";
import { logAudit } from "../audit-log.js";
import { canonicalPlanJson } from "../plan-canonicalization.js";

vi.mock("../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));

// Wire-level tests of the LHV MCP transport through process_camt053: inline
// `base64:json:`, a `.json` path and an inbox-style file_ref, the
// statement_period binding, and that inline statement bytes are never echoed.

const DIMENSION = 7;
const PERIOD = { from: "2026-03-10", to: "2026-03-10" };
const ROWS: LhvFixtureRow[] = [
  { id: 101, dtime: "2026-03-10T08:15:30.120Z", amount: -24.5, description: "Synthetic invoice 1 payment",
    counterparty: { name: "Synthetic Supplier OÜ", accountNo: "EE221010220000000003" } },
  { id: 102, dtime: "2026-03-10T11:00:05Z", amount: 6.82, description: "(..0000) 2026-03-10 13:00 SYNTHETIC SHOP", counterparty: null },
];

type Envelope = ProcessCamt053Payload<CamtProcessedSlimImportPayload & CamtPlanErrorPayload>;

function setup() {
  const ledger: Array<Record<string, unknown>> = [];
  const api = createAccountingWorkflowApi({
    allowWrites: true,
    accountDimensions: [fixtureAccountDimension({ id: DIMENSION })],
    bankAccounts: [fixtureBankAccount({ accounts_dimensions_id: DIMENSION, iban_code: LHV_FIXTURE_IBAN, account_no: LHV_FIXTURE_IBAN })],
    transactionRows: [],
  });
  api.transactions.listAll.mockImplementation(async () => ledger.map(row => ({ ...row })));
  api.transactions.create.mockImplementation(async (payload: Record<string, unknown>) => {
    const id = 9000 + ledger.length + 1;
    ledger.push({ ...payload, id, status: "PROJECT", is_deleted: false });
    return { code: 200, created_object_id: id, messages: [] };
  });
  const context = createTestRuntimeSafetyContext();
  const server = createMockToolServer();
  registerCamtImportTools(server, api, context);
  const handler = getRegisteredToolHandler(server, "process_camt053");
  const call = async (args: Record<string, unknown>) => {
    const response = await handler(args);
    const text = response.content[0]!.text;
    return { text, payload: parseToolPayload<Envelope>(text), isError: response.isError === true };
  };
  return { api, ledger, context, call };
}

let folder: string;
let previousAllowed: string | undefined;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "lhv-wire-"));
  previousAllowed = process.env.EARVELDAJA_ALLOWED_PATHS;
  process.env.EARVELDAJA_ALLOWED_PATHS = folder;
});
afterEach(() => {
  if (previousAllowed === undefined) delete process.env.EARVELDAJA_ALLOWED_PATHS;
  else process.env.EARVELDAJA_ALLOWED_PATHS = previousAllowed;
  rmSync(folder, { recursive: true, force: true });
});

describe("LHV MCP statement through process_camt053", () => {
  it("inline base64:json: dry run → execute creates the rows; the inline bytes never appear in any response", async () => {
    const { api, call } = setup();
    const inline = lhvInline(lhvStatement({ from: PERIOD.from, to: PERIOD.to, rows: ROWS, opening: 0 }));
    const encoded = inline.slice("base64:json:".length);
    const parse = await call({ mode: "parse", file_path: inline, statement_period: PERIOD });
    expect(parse.isError).toBe(false);
    expect(parseToolPayload<ProcessCamt053Payload<CamtParsePayload>>(parse.text).result.entries).toHaveLength(2);
    const dry = await call({ mode: "dry_run", file_path: inline, accounts_dimensions_id: DIMENSION, statement_period: PERIOD });
    expect(dry.isError).toBe(false);
    expect(dry.payload.result.created_count).toBe(2);
    const planHandle = dry.payload.result.plan_handle;
    expect(typeof planHandle).toBe("string");
    const executed = await call({ mode: "execute", file_path: inline, accounts_dimensions_id: DIMENSION, statement_period: PERIOD, plan_handle: planHandle });
    expect(executed.isError).toBe(false);
    expect(executed.payload.result.created_count).toBe(2);
    expect(api.transactions.create).toHaveBeenCalledTimes(2);
    for (const response of [parse, dry, executed]) {
      expect(response.text).not.toContain(encoded.slice(0, 40));
      expect(response.text).not.toContain("base64:");
      expect(response.payload.delegated_args).not.toHaveProperty("file_path");
    }
    // MCP rows never carry a client.
    const created = api.transactions.create.mock.calls.map(([payload]) => payload as Record<string, unknown>);
    expect(created.every(payload => payload.clients_id === undefined)).toBe(true);
    // The audit log names the source (R2-F8).
    expect(vi.mocked(logAudit).mock.calls.map(([entry]) => entry.summary).filter(summary => summary.startsWith("Imported")))
      .toEqual(["Imported LHV MCP transaction 24.5 EUR on 2026-03-10", "Imported LHV MCP transaction 6.82 EUR on 2026-03-10"]);
  });

  it("an inline CAMT base64: input is not echoed either", async () => {
    const { call } = setup();
    const inline = `base64:${Buffer.from(fixtureCamtXml({ iban: LHV_FIXTURE_IBAN })).toString("base64")}`;
    const dry = await call({ mode: "dry_run", file_path: inline, accounts_dimensions_id: DIMENSION });
    expect(dry.text).not.toContain("base64:");
    expect(dry.payload.delegated_args).not.toHaveProperty("file_path");
  });

  it("binds statement_period: other bytes with the same period, or the same bytes with another period, is refused", async () => {
    const { api, call } = setup();
    const inline = lhvInline(lhvStatement({ from: PERIOD.from, to: PERIOD.to, rows: ROWS, opening: 0 }));
    const dry = await call({ mode: "dry_run", file_path: inline, accounts_dimensions_id: DIMENSION, statement_period: PERIOD });
    expect(dry.payload.result.created_count).toBe(2);
    const changed = lhvInline(lhvStatement({ from: PERIOD.from, to: PERIOD.to, rows: [{ ...ROWS[0]!, description: "Changed text" }, ROWS[1]!], opening: 0 }));
    const otherBytes = await call({ mode: "execute", file_path: changed, accounts_dimensions_id: DIMENSION, statement_period: PERIOD, plan_handle: dry.payload.result.plan_handle });
    expect(otherBytes.isError).toBe(true);
    expect(otherBytes.payload.result.category).toBe("plan_drift");

    // A closed range is bound to its balances: another period is refused outright.
    const closed = lhvInline(lhvStatement({ from: "2026-03-09", to: "2026-03-10", rows: ROWS, opening: 0 }));
    const dry3 = await call({ mode: "dry_run", file_path: closed, accounts_dimensions_id: DIMENSION, statement_period: { from: "2026-03-09", to: "2026-03-10" } });
    const narrowed = await call({ mode: "execute", file_path: closed, accounts_dimensions_id: DIMENSION, statement_period: PERIOD, plan_handle: dry3.payload.result.plan_handle });
    expect(narrowed.isError).toBe(true);
    expect(narrowed.payload.result.category).toBe("lhv_statement_unbalanced");
    expect(api.transactions.create).not.toHaveBeenCalled();
  });

  it("the plan binds statement_period itself: the same arguments with only the period changed do not match (R2-F7)", () => {
    // A closed range's balances already refuse another period in preflight;
    // the plan's arguments bind the period independently of that check.
    const reviewed = canonicalPlanJson(camtNormalizedArgs(DIMENSION, undefined, undefined, "none", PERIOD));
    expect(canonicalPlanJson(camtNormalizedArgs(DIMENSION, undefined, undefined, "none", PERIOD))).toBe(reviewed);
    expect(canonicalPlanJson(camtNormalizedArgs(DIMENSION, undefined, undefined, "none", { from: "2026-03-09", to: PERIOD.to }))).not.toBe(reviewed);
    expect(canonicalPlanJson(camtNormalizedArgs(DIMENSION, undefined, undefined, "none", { from: PERIOD.from, to: "2026-03-11" }))).not.toBe(reviewed);
    expect(canonicalPlanJson(camtNormalizedArgs(DIMENSION, undefined, undefined, "none"))).not.toBe(reviewed);
  });

  it("a .json file saved before the period's last day ended creates nothing (R2-F5)", async () => {
    const { api, call } = setup();
    const path = join(folder, "lhv-early.json");
    writeFileSync(path, JSON.stringify(lhvStatement({ from: PERIOD.from, to: PERIOD.to, rows: ROWS, opening: 0 })));
    // Saved 21:30 Tallinn time on the last day of the period.
    const early = new Date(tallinnInstant(PERIOD.to, "21:30:00.000"));
    utimesSync(path, early, early);
    const dry = await call({ mode: "dry_run", file_path: path, accounts_dimensions_id: DIMENSION, statement_period: PERIOD, detail: "full" });
    expect(dry.isError).toBe(false);
    expect(dry.payload.result.created_count).toBe(0);
    expect(dry.text).toContain("cross_source_balance_gate");
    expect(dry.text).toContain("before 2026-03-10 ended");
    // Item 7: the held rows name the way out, also in Estonian.
    expect(dry.text).toContain("Nothing was created.");
    expect(dry.text).toContain("fetch the same dates again through LHV MCP");
    expect(dry.text).toContain("Midagi ei loodud: see LHV MCP väljavõte salvestati enne, kui 2026-03-10 lõppes");
    // Saved after midnight: imported as usual.
    const late = new Date(tallinnInstant("2026-03-11", "00:05:00.000"));
    utimesSync(path, late, late);
    const again = await call({ mode: "dry_run", file_path: path, accounts_dimensions_id: DIMENSION, statement_period: PERIOD });
    expect(again.payload.result.created_count).toBe(2);
    expect(api.transactions.create).not.toHaveBeenCalled();
  });

  it("a range ending today (no closing balance) creates nothing: the rows go to review", async () => {
    const { api, call } = setup();
    const today = todayInTallinn();
    const yesterday = new Date(Date.parse(`${today}T12:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
    const rows: LhvFixtureRow[] = [{ id: 301, dtime: tallinnInstant(yesterday, "10:00:00.000"), amount: -4.2 }];
    const dry = await call({ mode: "dry_run", file_path: lhvInline(lhvStatement({ from: yesterday, to: today, rows, today })), accounts_dimensions_id: DIMENSION, statement_period: { from: yesterday, to: today }, detail: "full" });
    expect(dry.isError).toBe(false);
    expect(dry.payload.result.created_count).toBe(0);
    expect(dry.text).toContain("cross_source_balance_gate");
    expect(api.transactions.create).not.toHaveBeenCalled();
  });

  it("round trip through a .json path and an inbox-style file_ref", async () => {
    const { api, context, call } = setup();
    const path = join(folder, "lhv-statement.json");
    writeFileSync(path, JSON.stringify(lhvStatement({ from: PERIOD.from, to: PERIOD.to, rows: ROWS, opening: 0 })));
    const dry = await call({ mode: "dry_run", file_path: path, accounts_dimensions_id: DIMENSION, statement_period: PERIOD });
    expect(dry.payload.result.created_count).toBe(2);
    expect(dry.payload.delegated_args.file_path).toBe(path);
    const executed = await call({ mode: "execute", file_path: path, accounts_dimensions_id: DIMENSION, statement_period: PERIOD, plan_handle: dry.payload.result.plan_handle });
    expect(executed.payload.result.created_count).toBe(2);

    const refPath = join(folder, "lhv-statement-2.json");
    writeFileSync(refPath, JSON.stringify(lhvStatement({ from: "2026-03-11", to: "2026-03-11", rows: [{ id: 201, dtime: "2026-03-11T09:00:00Z", amount: -1.5 }], opening: -17.68 })));
    const file_ref = context.fileReferenceStore.issue({ canonicalPath: refPath, kind: "file", operation: "camt_input" });
    const refDry = await call({ mode: "dry_run", file_ref, accounts_dimensions_id: DIMENSION, statement_period: { from: "2026-03-11", to: "2026-03-11" } });
    expect(refDry.payload.result.created_count).toBe(1);
    const refExec = await call({ mode: "execute", file_ref, accounts_dimensions_id: DIMENSION, statement_period: { from: "2026-03-11", to: "2026-03-11" }, plan_handle: refDry.payload.result.plan_handle });
    expect(refExec.payload.result.created_count).toBe(1);
    expect(api.transactions.create).toHaveBeenCalledTimes(3);
  });

  it("refuses an LHV statement without statement_period and a CAMT file with one", async () => {
    const { call } = setup();
    const missing = await call({ mode: "dry_run", file_path: lhvInline(lhvStatement({ from: PERIOD.from, to: PERIOD.to, rows: ROWS, opening: 0 })), accounts_dimensions_id: DIMENSION });
    expect(missing.isError).toBe(true);
    expect(missing.payload.result.category).toBe("statement_period_required");
    const camt = await call({ mode: "dry_run", file_path: `base64:${Buffer.from(fixtureCamtXml({ iban: LHV_FIXTURE_IBAN })).toString("base64")}`, accounts_dimensions_id: DIMENSION, statement_period: PERIOD });
    expect(camt.isError).toBe(true);
    expect(camt.payload.result.category).toBe("statement_period_not_applicable");
  });

  it("refuses an unbalanced closed range before any plan handle", async () => {
    const { call } = setup();
    const dry = await call({
      mode: "dry_run",
      file_path: lhvInline(lhvStatement({ from: PERIOD.from, to: PERIOD.to, rows: ROWS, finalOverride: 1 })),
      accounts_dimensions_id: DIMENSION, statement_period: PERIOD,
    });
    expect(dry.isError).toBe(true);
    expect(dry.payload.result.category).toBe("lhv_statement_unbalanced");
    expect(dry.text).not.toContain("plan_handle");
  });

  it("persists the closing balance of a closed range on execute, like a CAMT CLBD", async () => {
    const rulesDir = join(folder, "rules");
    const previousRules = process.env.EARVELDAJA_RULES_DIR;
    process.env.EARVELDAJA_RULES_DIR = rulesDir;
    resetStatementBalanceCache();
    try {
      const { call } = setup();
      const inline = lhvInline(lhvStatement({ from: PERIOD.from, to: PERIOD.to, rows: ROWS, opening: 0 }));
      const dry = await call({ mode: "dry_run", file_path: inline, accounts_dimensions_id: DIMENSION, statement_period: PERIOD, detail: "full" });
      const executed = await call({ mode: "execute", file_path: inline, accounts_dimensions_id: DIMENSION, statement_period: PERIOD, detail: "full", plan_handle: dry.payload.result.plan_handle });
      expect(executed.payload.result.created_count).toBe(2);
      resetStatementBalanceCache();
      expect(readStatementBalances()).toEqual([expect.objectContaining({
        dimensionId: DIMENSION, date: PERIOD.to, closingBalance: -17.68, currency: "EUR", source: "camt",
      })]);
    } finally {
      if (previousRules === undefined) delete process.env.EARVELDAJA_RULES_DIR;
      else process.env.EARVELDAJA_RULES_DIR = previousRules;
      resetStatementBalanceCache();
      rmSync(`${rulesDir}.lock`, { recursive: true, force: true });
    }
  });

  it("refuses a statement for an IBAN that is not the selected bank account", async () => {
    const { call } = setup();
    await expect(call({
      mode: "dry_run",
      file_path: lhvInline(lhvStatement({ iban: "EE887700000000000009", from: PERIOD.from, to: PERIOD.to, rows: ROWS })),
      accounts_dimensions_id: DIMENSION, statement_period: PERIOD,
    })).rejects.toThrow(/does not match selected bank dimension/);
  });

  it("the guided bank façade detects an LHV statement on the captured bytes and routes it with its period", async () => {
    const { api, context } = setup();
    const server = createMockToolServer();
    registerProcessBankInputTool(server, api, context, {});
    const handler = getRegisteredToolHandler(server, "process_bank_input");
    const inline = lhvInline(lhvStatement({ from: PERIOD.from, to: PERIOD.to, rows: ROWS, opening: 0 }));
    const prepare = await handler({ mode: "prepare", file_path: inline, statement_period: PERIOD });
    const text = prepare.content[0]!.text;
    expect(prepare.isError).not.toBe(true);
    const summary = parseToolPayload<CamtImportCompactPayload>(text).summary;
    expect(summary.counts?.would_create).toBe(2);
    expect(typeof summary.plan_handle).toBe("string");
    expect(text).not.toContain("base64:");
    const executed = await handler({ mode: "execute", file_path: inline, statement_period: PERIOD, plan_handle: summary.plan_handle });
    expect(parseToolPayload<CamtImportCompactPayload>(executed.content[0]!.text).summary.counts?.created).toBe(2);
    expect(api.transactions.create).toHaveBeenCalledTimes(2);
  });

  it.each(["process_camt053", "process_bank_input"] as const)("%s accepts the statement as raw inline JSON (json:) and never echoes it (R2-F6)", async tool => {
    const { api, context, call } = setup();
    const raw = `json:${JSON.stringify(lhvStatement({ from: PERIOD.from, to: PERIOD.to, rows: ROWS, opening: 0 }))}`;
    let run: (args: Record<string, unknown>) => Promise<{ text: string; isError: boolean }> = call;
    if (tool === "process_bank_input") {
      const server = createMockToolServer();
      registerProcessBankInputTool(server, api, context, {});
      const handler = getRegisteredToolHandler(server, "process_bank_input");
      run = async args => {
        const response = await handler({ ...args, mode: args.mode === "dry_run" ? "prepare" : args.mode });
        return { text: response.content[0]!.text, isError: response.isError === true };
      };
    }
    const dry = await run({ mode: "dry_run", file_path: raw, accounts_dimensions_id: DIMENSION, statement_period: PERIOD });
    expect(dry.isError).toBe(false);
    const handle = tool === "process_bank_input"
      ? parseToolPayload<CamtImportCompactPayload>(dry.text).summary.plan_handle
      : parseToolPayload<Envelope>(dry.text).result.plan_handle;
    const executed = await run({ mode: "execute", file_path: raw, accounts_dimensions_id: DIMENSION, statement_period: PERIOD, plan_handle: handle });
    expect(executed.isError).toBe(false);
    expect(api.transactions.create).toHaveBeenCalledTimes(2);
    for (const response of [dry, executed]) {
      expect(response.text).not.toContain("json:");
      expect(response.text).not.toContain("hasMore");
    }
  });
});
