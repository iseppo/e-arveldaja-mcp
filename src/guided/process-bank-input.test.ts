import { mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { registerProcessBankInputTool, type ProcessBankInputDeps } from "./process-bank-input.js";
import {
  createAccountingWorkflowApi,
  fixtureAccountDimension,
  fixtureBankAccount,
  fixtureCamtXml,
} from "../__fixtures__/accounting-workflow.js";
import { createTestRuntimeSafetyContext } from "../__fixtures__/runtime-safety.js";
import { FILE_REFERENCE_OPERATIONS } from "../file-reference-store.js";
import { parseMcpResponse } from "../mcp-json.js";
import { parseToolPayload } from "../__fixtures__/mcp-response.js";
import type { CamtImportCompactPayload } from "../camt/presenter.js";
import { createConnectionDefaultsStore } from "../connection-defaults-store.js";
import { assertNoSecretFields, type ElicitField, type ElicitOutcome, type Elicitor } from "../elicitation.js";

vi.mock("../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));

const inlineXml = (xml: string) => `base64:${Buffer.from(xml, "utf8").toString("base64")}`;

type Handler = (args: Record<string, unknown>) => Promise<{ isError?: boolean; content: Array<{ text: string }> }>;

function setup(options: {
  bankAccounts?: unknown[];
  accountDimensions?: unknown[];
  deps?: ProcessBankInputDeps;
} = {}) {
  const runtime = createTestRuntimeSafetyContext();
  const api = createAccountingWorkflowApi({
    bankAccounts: options.bankAccounts ?? [fixtureBankAccount({ accounts_dimensions_id: 7 })],
    accountDimensions: options.accountDimensions ?? [fixtureAccountDimension({ id: 7 })],
    transactionRows: [],
  });
  const server = { registerTool: vi.fn() } as any;
  registerProcessBankInputTool(server, api, runtime, options.deps ?? {});
  const registration = server.registerTool.mock.calls.find(([name]: [string]) => name === "process_bank_input");
  if (!registration) throw new Error("process_bank_input was not registered");
  const handler = registration[2] as Handler;
  return { runtime, api, handler };
}

const AMBIGUOUS_DIMS = [fixtureAccountDimension({ id: 7 }), fixtureAccountDimension({ id: 8 })];

// Two candidate dimensions that BOTH carry the statement IBAN: rung 2 (unique
// IBAN) can't tie-break (two matches ⇒ ambiguous), so the resolver reaches the
// elicitation/saved-default rungs. Both share ledger account 1020, so
// expectedLedgerAccountId is defined and rung 3 / persistence can engage. (The
// downstream CAMT statement-identity gate is orthogonal to resolution and not
// under test here.)
const STATEMENT_IBAN = "EE637700771011212909";
const BOTH_MATCH_BANKS = [
  fixtureBankAccount({ accounts_dimensions_id: 7, iban_code: STATEMENT_IBAN, account_no: STATEMENT_IBAN }),
  fixtureBankAccount({ accounts_dimensions_id: 8, iban_code: STATEMENT_IBAN, account_no: STATEMENT_IBAN }),
];

function stubElicitor(outcome: ElicitOutcome, calls: { count: number; lastFields?: Record<string, unknown> }): Elicitor {
  return async (opts) => {
    calls.count += 1;
    calls.lastFields = opts.fields as Record<string, unknown>;
    return outcome;
  };
}

// Resolution (incl. elicit + consented persist) happens BEFORE the CAMT
// statement-identity booking gate. That gate is orthogonal to what these tests
// assert (the resolution/elicit/persist layer), and — because a bookable-yet-
// ambiguous CAMT is unreachable (a statement IBAN either uniquely matches one
// dimension, auto-resolving, or matches several, which the gate rejects) — it
// throws here. Swallow it so the resolution-layer side effects can be asserted.
async function prepareSwallowingBookingGate(handler: Handler, source: string): Promise<void> {
  try { await handler({ mode: "prepare", file_path: source }); } catch { /* downstream booking gate — orthogonal */ }
}

const parse = (result: { content: Array<{ text: string }> }) => parseMcpResponse(result.content[0]!.text) as any;

describe("process_bank_input", () => {
  const facadeTempDirs: string[] = [];
  afterEach(() => { while (facadeTempDirs.length) { try { rmSync(facadeTempDirs.pop()!, { recursive: true, force: true }); } catch { /* ignore */ } } });

  it("prepares a CAMT statement, resolves the unique bank dimension silently, and returns a compact plan handle", async () => {
    const { handler } = setup();
    const result = await handler({ mode: "prepare", file_path: inlineXml(fixtureCamtXml()) });
    expect(result.isError).toBeFalsy();
    const payload = parse(result);
    expect(payload.summary).toBeDefined();
    expect(payload.summary.status).toBe("ready_for_approval");
    expect(typeof payload.summary.plan_handle).toBe("string");
    // No technical dimension id was demanded from the user, and no delegated
    // granular tool name / MCP-response parsing leaks into the output.
    const text = result.content[0]!.text;
    expect(text).not.toContain("import_camt053");
    expect(text).not.toContain("parse_camt053");
    expect(text).not.toContain("import_wise_transactions");
    expect(text).not.toContain("delegated_tool");
  });

  // GEAR P12: an unlabelled `credit_total` was read as cents. The preview the
  // assistant sees names the unit, the direction and the scope of each total.
  it("labels the preview totals with EUR, direction and whole-statement scope", async () => {
    const { handler } = setup();
    const result = await handler({ mode: "prepare", file_path: inlineXml(fixtureCamtXml()) });
    const { summary } = parseToolPayload<CamtImportCompactPayload>(result.content[0]!.text);
    expect(summary.totals).toEqual({
      incoming_eur: 0,
      outgoing_eur: 10,
      display: "Whole statement incl. rows not created: money in 0.00 EUR, money out 10.00 EUR",
    });
  });

  it("keeps the CAMT incomplete-day warning through preparation and execution of known rows", async () => {
    const { handler, api } = setup();
    const file_path = inlineXml(fixtureCamtXml().replace("<Stmt>", `<Stmt>
      <CreDtTm>2026-02-01T11:00:00+02:00</CreDtTm>
      <FrToDt><FrDtTm>2026-02-01T00:00:00</FrDtTm><ToDtTm>2026-02-01T23:59:59</ToDtTm></FrToDt>`));
    const dry = parse(await handler({ mode: "prepare", file_path }));
    expect(dry.summary.status).toBe("ready_for_approval");
    const done = parse(await handler({ mode: "execute", file_path, plan_handle: dry.summary.plan_handle }));
    expect(api.transactions.create).toHaveBeenCalledTimes(1);
    for (const result of [dry, done]) {
      expect(result.summary.warnings).toContainEqual(expect.objectContaining({
        code: "camt_incomplete_day", message: expect.stringContaining("2026-02-01"),
      }));
    }
  });

  it("prepends the active v0.22.0 bank release notice to a CAMT flow response, unwrapped", async () => {
    // Pinned in-window date (window is [2026-07-19, 2026-10-19)) so this
    // assertion is deterministic and not wall-clock-dependent.
    const { handler } = setup({ deps: { now: () => new Date("2026-08-01T00:00:00Z") } });
    const result = await handler({ mode: "prepare", file_path: inlineXml(fixtureCamtXml()) });
    const payload = parse(result);
    expect(Array.isArray(payload.release_notices)).toBe(true);
    expect(payload.release_notices.map((n: { id: string }) => n.id)).toContain("v0.22.0-incoming-direction-regression");
    // First-party advisory text — NOT wrapped in the untrusted-OCR sandbox.
    expect(payload.release_notices[0].message).not.toContain("UNTRUSTED_OCR_START");
  });

  it("omits the release notice from a CAMT flow response once the window has closed", async () => {
    // Pinned after-window date proves the gate closes deterministically too.
    const { handler } = setup({ deps: { now: () => new Date("2026-11-01T00:00:00Z") } });
    const result = await handler({ mode: "prepare", file_path: inlineXml(fixtureCamtXml()) });
    const payload = parse(result);
    expect(payload.release_notices).toBeUndefined();
  });

  it("runs the two-call prepare -> execute path over the same immutable snapshot", async () => {
    const { handler, api } = setup();
    const source = inlineXml(fixtureCamtXml());
    const dry = parse(await handler({ mode: "prepare", file_path: source }));
    const planHandle = dry.summary.plan_handle as string;
    expect(planHandle).toBeTruthy();
    const executed = parse(await handler({ mode: "execute", file_path: source, plan_handle: planHandle }));
    expect(executed.summary.status).toMatch(/completed|partial/);
    expect(api.transactions.create).toHaveBeenCalled();
  });

  it("skip_inter_account_legs reaches the CAMT import and is bound into the plan (#11)", async () => {
    const { handler } = setup();
    const source = inlineXml(fixtureCamtXml());
    const dry = parse(await handler({ mode: "prepare", file_path: source, skip_inter_account_legs: "outgoing" }));
    expect(dry.summary.status).toBe("ready_for_approval");
    // Executing without the reviewed argument is refused: it is part of the plan.
    const drifted = await handler({ mode: "execute", file_path: source, plan_handle: dry.summary.plan_handle });
    expect(drifted.content[0]!.text).toContain("plan_drift");
    const again = parse(await handler({ mode: "prepare", file_path: source, skip_inter_account_legs: "outgoing" }));
    const executed = parse(await handler({ mode: "execute", file_path: source, plan_handle: again.summary.plan_handle, skip_inter_account_legs: "outgoing" }));
    expect(executed.summary.status).toMatch(/completed|partial/);
  });

  it("skip_inter_account_legs is refused for a Wise CSV (#11)", async () => {
    const { handler } = setup();
    const header = `ID,Status,Direction,"Created on","Finished on","Source fee amount","Source fee currency","Target fee amount","Target fee currency","Source name","Source amount (after fees)","Source currency","Target name","Target amount (after fees)","Target currency","Exchange rate",Reference,Batch,"Created by",Category,Note`;
    const card = `CARD_TRANSACTION-1,COMPLETED,OUT,"2026-07-05 10:00:00","2026-07-05 10:00:01",0.00,EUR,,,"Test OÜ",12.00,EUR,"Hoster",12.00,EUR,1,,,"Test Person","Software",`;
    const csv = `base64:csv:${Buffer.from(`${header}\n${card}\n`, "utf8").toString("base64")}`;
    const result = await handler({ mode: "prepare", file_path: csv, accounts_dimensions_id: 7, skip_inter_account_legs: "outgoing" });
    expect(result.isError).toBe(true);
    expect(parse(result).category).toBe("invalid_argument_for_input");
  });

  it("executes a file_ref-prepared plan via file_path of the SAME file, but refuses an identical copy elsewhere", async () => {
    const dirA = await realpath(await mkdtemp(join(tmpdir(), "bank-facade-a-")));
    facadeTempDirs.push(dirA);
    const dirB = await realpath(await mkdtemp(join(tmpdir(), "bank-facade-b-")));
    facadeTempDirs.push(dirB);
    const original = join(dirA, "statement.xml");
    const copy = join(dirB, "statement.xml");
    await writeFile(original, fixtureCamtXml(), "utf8");
    await writeFile(copy, fixtureCamtXml(), "utf8");

    const refused = setup();
    const bankRef = refused.runtime.fileReferenceStore.issue({ canonicalPath: original, kind: "file", operation: FILE_REFERENCE_OPERATIONS.bank });
    const dry = parse(await refused.handler({ mode: "prepare", file_ref: bankRef }));
    const drift = await refused.handler({ mode: "execute", file_path: copy, plan_handle: dry.summary.plan_handle });
    expect(drift.isError).toBe(true);
    expect(JSON.stringify(parse(drift))).toContain("plan_drift");
    expect(refused.api.transactions.create).not.toHaveBeenCalled();

    const accepted = setup();
    const sameRef = accepted.runtime.fileReferenceStore.issue({ canonicalPath: original, kind: "file", operation: FILE_REFERENCE_OPERATIONS.bank });
    const reviewed = parse(await accepted.handler({ mode: "prepare", file_ref: sameRef }));
    const executed = parse(await accepted.handler({ mode: "execute", file_path: original, plan_handle: reviewed.summary.plan_handle }));
    expect(executed.summary.status).toMatch(/completed|partial/);
    expect(accepted.api.transactions.create).toHaveBeenCalled();
  });

  it("refuses an inline-prepared plan executed from a local file with the same bytes", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "bank-facade-inline-")));
    facadeTempDirs.push(dir);
    const xmlPath = join(dir, "statement.xml");
    await writeFile(xmlPath, fixtureCamtXml(), "utf8");
    const { handler, api } = setup();
    const dry = parse(await handler({ mode: "prepare", file_path: inlineXml(fixtureCamtXml()) }));
    const drift = await handler({ mode: "execute", file_path: xmlPath, plan_handle: dry.summary.plan_handle });
    expect(drift.isError).toBe(true);
    expect(JSON.stringify(parse(drift))).toContain("plan_drift");
    expect(api.transactions.create).not.toHaveBeenCalled();
  });

  it("accepts a bank_input file_ref and rejects a camt_input ref passed to the façade", async () => {
    const { handler, runtime } = setup();
    const dir = await realpath(await mkdtemp(join(tmpdir(), "bank-facade-")));
    facadeTempDirs.push(dir);
    const xmlPath = join(dir, "statement.xml");
    await writeFile(xmlPath, fixtureCamtXml(), "utf8");

    const bankRef = runtime.fileReferenceStore.issue({ canonicalPath: xmlPath, kind: "file", operation: FILE_REFERENCE_OPERATIONS.bank });
    const ok = await handler({ mode: "prepare", file_ref: bankRef });
    expect(ok.isError).toBeFalsy();
    expect(parse(ok).summary).toBeDefined();

    const camtRef = runtime.fileReferenceStore.issue({ canonicalPath: xmlPath, kind: "file", operation: FILE_REFERENCE_OPERATIONS.camt });
    const rejected = await handler({ mode: "prepare", file_ref: camtRef });
    expect(rejected.isError).toBe(true);
    expect(parse(rejected)).toMatchObject({ category: "file_input_reference_mismatch", retry: "never" });
  });

  it("asks a compact, OCR-wrapped question when the bank dimension is ambiguous", async () => {
    const { handler } = setup({
      bankAccounts: [
        fixtureBankAccount({ accounts_dimensions_id: 7, iban_code: "EE111111111111111111", account_no: "EE111111111111111111" }),
        fixtureBankAccount({ accounts_dimensions_id: 8, iban_code: "EE222222222222222222", account_no: "EE222222222222222222" }),
      ],
      accountDimensions: [fixtureAccountDimension({ id: 7 }), fixtureAccountDimension({ id: 8 })],
    });
    const result = await handler({ mode: "prepare", file_path: inlineXml(fixtureCamtXml()) });
    const payload = parse(result);
    expect(payload.status).toBe("needs_input");
    expect(Array.isArray(payload.choices)).toBe(true);
    // F-RESOLVER-FACADE-WRAP: question + choice labels are OCR-sandbox-wrapped.
    expect(payload.question).toContain("UNTRUSTED_OCR_START");
    expect(payload.choices[0].label).toContain("UNTRUSTED_OCR_START");
  });

  it("rejects an unsupported input without mutation or raw-byte echo", async () => {
    const { handler, api } = setup();
    const result = await handler({ mode: "prepare", file_path: `base64:csv:${Buffer.from("not,a,bank\nfile,x,y\n", "utf8").toString("base64")}` });
    expect(result.isError).toBe(true);
    const payload = parse(result);
    expect(payload.category).toBe("bank_input_unsupported");
    expect(api.transactions.create).not.toHaveBeenCalled();
    expect(result.content[0]!.text).not.toContain("not,a,bank");
  });
});

describe("process_bank_input — Wise journalized_transfer_ids", () => {
  const header = `ID,Status,Direction,"Created on","Finished on","Source fee amount","Source fee currency","Target fee amount","Target fee currency","Source name","Source amount (after fees)","Source currency","Target name","Target amount (after fees)","Target currency","Exchange rate",Reference,Batch,"Created by",Category,Note`;
  const card = `CARD_TRANSACTION-1,COMPLETED,OUT,"2026-07-05 10:00:00","2026-07-05 10:00:01",0.00,EUR,,,"Test OÜ",12.00,EUR,"Hoster",12.00,EUR,1,,,"Test Person","Software",`;
  const csv = `base64:csv:${Buffer.from(`${header}\n${card}\n`, "utf8").toString("base64")}`;

  it.each([1, 2])("names the blocked Wise fee and journal in the summary and details after create #%i", async count => {
    const { handler, api } = setup({ accountDimensions: [
      fixtureAccountDimension({ id: 7 }), fixtureAccountDimension({ id: 9, accounts_id: 8610, title_est: "Muud finantskulud" }),
    ] });
    const rows: unknown[] = [];
    api.clients.listAll.mockResolvedValue([{ id: 77, name: "Wise" }]);
    api.transactions.listAll.mockImplementation(async () => [...rows]);
    api.transactions.create.mockImplementation(async payload => {
      const id = 8001 + rows.length;
      rows.push({ ...payload, id, status: "PROJECT", is_deleted: false });
      return { created_object_id: id };
    });
    api.journals.listAllWithPostings.mockImplementation(async () => rows.length >= count ? [{
      id: 950, operation_type: "ENTRY", registered: true, is_deleted: false, effective_date: "2026-07-05", document_number: "",
      postings: [
        { accounts_id: 8610, accounts_dimensions_id: 9, type: "D", amount: 1.2 },
        { accounts_id: 1020, accounts_dimensions_id: 7, type: "C", amount: 1.2 },
      ],
    }] : []);
    const file_path = "base64:csv:" + Buffer.from(header + "\n" + card.replace("0.00,EUR", "1.20,EUR") + "\n").toString("base64");
    const dry = parse(await handler({ mode: "prepare", file_path, accounts_dimensions_id: 7 }));
    const { summary } = parse(await handler({ ...dry.summary.next_action.args, file_path }));
    const details = parse(await handler({ mode: "show_details", ...summary.details.args }));
    expect(summary.counts).toMatchObject({ errors: 1, needs_review: 1 });
    expect(summary.details).toMatchObject({ total_items: count + 1, returned_items: count + 1 });
    for (const result of [summary.blockers, details]) {
      expect(JSON.stringify(result)).toContain("FEE:CARD_TRANSACTION-1");
      expect(JSON.stringify(result)).toContain("journal 950");
    }
  });

  it("accepts the mapping and forwards it to the Wise import", async () => {
    const { handler } = setup();
    const server = { registerTool: vi.fn() } as any;
    registerProcessBankInputTool(server, createAccountingWorkflowApi({ transactionRows: [] }), createTestRuntimeSafetyContext(), {});
    const schema = server.registerTool.mock.calls.find(([name]: [string]) => name === "process_bank_input")[1].inputSchema;
    expect(Object.keys(schema)).toContain("journalized_transfer_ids");

    const result = parse(await handler({
      mode: "prepare", file_path: csv, accounts_dimensions_id: 7,
      journalized_transfer_ids: [{ wise_id: "TRANSFER-ABSENT", journal_id: 9 }],
    }));
    expect(JSON.stringify(result)).toContain("unused_mapping");
  });

  it("accepts acknowledged_journal_holds and forwards it: the reviewed next_action repeats it", async () => {
    const { handler } = setup();
    const server = { registerTool: vi.fn() } as any;
    registerProcessBankInputTool(server, createAccountingWorkflowApi({ transactionRows: [] }), createTestRuntimeSafetyContext(), {});
    const schema = server.registerTool.mock.calls.find(([name]: [string]) => name === "process_bank_input")[1].inputSchema;
    expect(Object.keys(schema)).toContain("acknowledged_journal_holds");

    const acknowledged_journal_holds = [{ wise_id: "TRANSFER-ABSENT", journal_ids: [9] }];
    const result = parse(await handler({ mode: "prepare", file_path: csv, accounts_dimensions_id: 7, acknowledged_journal_holds }));
    expect(result.summary.next_action.args.acknowledged_journal_holds).toEqual(acknowledged_journal_holds);
    // It releases nothing (no such row), so it is reported, not silently ignored.
    expect(JSON.stringify(result)).toContain("unused_acknowledgement");
    expect(JSON.stringify(result)).toContain("no eligible row of this statement has this Wise ID");
  });

  it("accepts counterpart_overrides and forwards it: the reviewed next_action repeats it", async () => {
    const { handler } = setup();
    const registerTool = vi.fn();
    registerProcessBankInputTool({ registerTool } as unknown as Parameters<typeof registerProcessBankInputTool>[0],
      createAccountingWorkflowApi({ transactionRows: [] }), createTestRuntimeSafetyContext(), {});
    const registration = registerTool.mock.calls.find(([name]) => name === "process_bank_input") as [string, { inputSchema: object }];
    expect(Object.keys(registration[1].inputSchema)).toContain("counterpart_overrides");

    const counterpart_overrides = [{ wise_id: "TRANSFER-ABSENT", dimension_id: 9 }];
    const result = parse(await handler({ mode: "prepare", file_path: csv, accounts_dimensions_id: 7, counterpart_overrides }));
    expect(result.summary.next_action.args.counterpart_overrides).toEqual(counterpart_overrides);
    expect(JSON.stringify(result)).toContain("unused_counterpart_override");
  });

  it("accepts not_own_transfer_ids and forwards it: the reviewed next_action repeats it", async () => {
    const { handler } = setup();
    const registerTool = vi.fn();
    registerProcessBankInputTool({ registerTool } as unknown as Parameters<typeof registerProcessBankInputTool>[0],
      createAccountingWorkflowApi({ transactionRows: [] }), createTestRuntimeSafetyContext(), {});
    const registration = registerTool.mock.calls.find(([name]) => name === "process_bank_input") as [string, { inputSchema: object }];
    expect(Object.keys(registration[1].inputSchema)).toContain("not_own_transfer_ids");

    const transfer = `TRANSFER-77,COMPLETED,OUT,"2026-07-06 10:00:00","2026-07-06 10:00:01",0.00,EUR,,,"Test OÜ",40.00,EUR,"Some Person",40.00,EUR,1,,,"Test Person","General",`;
    const withTransfer = `base64:csv:${Buffer.from(`${header}\n${card}\n${transfer}\n`, "utf8").toString("base64")}`;
    const not_own_transfer_ids = ["TRANSFER-77"];
    const result = parse(await handler({ mode: "prepare", file_path: withTransfer, accounts_dimensions_id: 7, not_own_transfer_ids }));
    expect(result.summary.next_action.args.not_own_transfer_ids).toEqual(not_own_transfer_ids);
  });

  it("an override naming a dimension that is not a bank account is refused by the Wise import, before any write", async () => {
    // The explicit override wins resolution even when it is not a bank
    // candidate; the Wise executor then refuses it (wise_dimension_not_bank_account).
    const { handler, api } = setup({
      accountDimensions: [fixtureAccountDimension({ id: 7 }), fixtureAccountDimension({ id: 99 })],
    });
    const result = await handler({ mode: "prepare", file_path: csv, accounts_dimensions_id: 99 });
    expect(result.isError).toBe(true);
    expect(parse(result)).toMatchObject({ code: "wise_dimension_not_bank_account", mutation_occurred: false });
    expect(api.transactions.create).not.toHaveBeenCalled();
  });
});

describe("process_bank_input — Wise account identity (never auto-select a non-Wise bank)", () => {
  const header = `ID,Status,Direction,"Created on","Finished on","Source fee amount","Source fee currency","Target fee amount","Target fee currency","Source name","Source amount (after fees)","Source currency","Target name","Target amount (after fees)","Target currency","Exchange rate",Reference,Batch,"Created by",Category,Note`;
  const card = `CARD_TRANSACTION-1,COMPLETED,OUT,"2026-07-05 10:00:00","2026-07-05 10:00:01",0.00,EUR,,,"Test OÜ",12.00,EUR,"Hoster",12.00,EUR,1,,,"Test Person","Software",`;
  const csv = `base64:csv:${Buffer.from(`${header}\n${card}\n`, "utf8").toString("base64")}`;

  it("asks for the Wise dimension instead of resolving the only (LHV) bank account", async () => {
    // The fixture default is a single "LHV põhikonto" bank account: before the
    // fix, the unique-local-bank rung picked it for a Wise CSV.
    const { handler, api } = setup();
    const result = parse(await handler({ mode: "prepare", file_path: csv }));
    expect(result).toMatchObject({ status: "needs_input", category: "bank_account_dimension_required", mutation_occurred: false });
    expect(JSON.stringify(result)).toContain("Wise");
    // The configured accounts are named with their IDs: guided has no tool that lists them.
    expect(result.question).toMatch(/Bank accounts: 7 \(LHV/);
    expect(result.summary).toBeUndefined();
    expect(api.transactions.create).not.toHaveBeenCalled();
  });

  it("offers only the Wise-identified accounts when the auto-resolved account is not Wise", async () => {
    // A saved/unique-count pick cannot stand for Wise; the Wise account (BIC TRWI…) is offered.
    const { handler } = setup({
      bankAccounts: [
        fixtureBankAccount({ accounts_dimensions_id: 7 }),
        fixtureBankAccount({ accounts_dimensions_id: 8, account_name_est: "Arvelduskonto", bank_name: null, swift_code: "TRWIBEB1XXX",
          iban_code: "BE27905193250073", account_no: "BE27905193250073" }),
      ],
      accountDimensions: [fixtureAccountDimension({ id: 7 }), fixtureAccountDimension({ id: 8, title_est: "Arvelduskonto" })],
    });
    const result = parse(await handler({ mode: "prepare", file_path: csv }));
    expect(result).toMatchObject({ status: "needs_input", category: "bank_account_dimension_required" });
    expect(result.choices.map((choice: { id: string }) => choice.id)).toEqual(["8"]);
  });

  it("auto-resolves a sole bank account that is identified as Wise", async () => {
    const { handler } = setup({
      bankAccounts: [fixtureBankAccount({ accounts_dimensions_id: 7, account_name_est: "Wise EUR", iban_code: "BE27905193250073", account_no: "BE27905193250073" })],
      accountDimensions: [fixtureAccountDimension({ id: 7, title_est: "Wise EUR" })],
    });
    const result = parse(await handler({ mode: "prepare", file_path: csv }));
    expect(result.status).not.toBe("needs_input");
    expect(result.summary.plan_handle).toEqual(expect.any(String));
  });

  it("keeps an explicitly supplied dimension even when it is not named Wise", async () => {
    const { handler } = setup();
    const result = parse(await handler({ mode: "prepare", file_path: csv, accounts_dimensions_id: 7 }));
    expect(result.status).not.toBe("needs_input");
    expect(result.summary.plan_handle).toEqual(expect.any(String));
  });
});

describe("process_bank_input — capability-aware elicitation + persisted default", () => {
  const storePath = () => {
    const dir = mkdtempSync(join(tmpdir(), "pbi-defaults-"));
    tempDirs.push(dir);
    return join(dir, "connection-defaults.json");
  };
  const tempDirs: string[] = [];
  afterEach(() => { while (tempDirs.length) { try { rmSync(tempDirs.pop()!, { recursive: true, force: true }); } catch { /* ignore */ } } });

  it("offers the ambiguous bank dimension as a NON-SECRET, bounded form", async () => {
    const calls = { count: 0 } as { count: number; lastFields?: Record<string, unknown> };
    const elicit = stubElicitor({ kind: "answered", content: { accounts_dimensions_id: "8" } }, calls);
    const { handler } = setup({ bankAccounts: BOTH_MATCH_BANKS, accountDimensions: AMBIGUOUS_DIMS, deps: { elicit } });
    await prepareSwallowingBookingGate(handler, inlineXml(fixtureCamtXml()));
    expect(calls.count).toBe(1);
    // No secret field is ever elicited; only the bounded dimension + consent flag.
    expect(Object.keys(calls.lastFields!)).toEqual(["accounts_dimensions_id", "remember_for_connection"]);
    for (const key of Object.keys(calls.lastFields!)) expect(key).not.toMatch(/api.?key|password|secret|token|public.?value/i);
    // The real elicitation guard also scans titles/descriptions: the form must pass it.
    expect(() => assertNoSecretFields(calls.lastFields as Record<string, ElicitField>)).not.toThrow();
  });

  it("does NOT persist a resolved choice without remember_for_connection consent", async () => {
    const store = createConnectionDefaultsStore(storePath());
    const calls = { count: 0 } as { count: number; lastFields?: Record<string, unknown> };
    const elicit = stubElicitor({ kind: "answered", content: { accounts_dimensions_id: "8", remember_for_connection: false } }, calls);
    const { handler } = setup({ bankAccounts: BOTH_MATCH_BANKS, accountDimensions: AMBIGUOUS_DIMS, deps: { elicit, defaultsStore: store } });
    await prepareSwallowingBookingGate(handler, inlineXml(fixtureCamtXml()));
    expect(calls.count).toBe(1);
    expect(store.entryCount()).toBe(0); // never persisted without consent
  });

  it("persists a NON-SECRET hint on consent, and a SUBSEQUENT scan resolves via rung 3 WITHOUT another question", async () => {
    const path = storePath();
    const store = createConnectionDefaultsStore(path);
    const firstCalls = { count: 0 } as { count: number; lastFields?: Record<string, unknown> };
    const consentElicit = stubElicitor({ kind: "answered", content: { accounts_dimensions_id: "8", remember_for_connection: true } }, firstCalls);
    const first = setup({ bankAccounts: BOTH_MATCH_BANKS, accountDimensions: AMBIGUOUS_DIMS, deps: { elicit: consentElicit, defaultsStore: store } });
    await prepareSwallowingBookingGate(first.handler, inlineXml(fixtureCamtXml()));
    expect(firstCalls.count).toBe(1);
    expect(store.entryCount()).toBe(1); // persisted the hint

    // The persisted document holds NO secret material.
    expect(JSON.stringify(store.readBankDefault({ connectionId: "test-fingerprint", environmentKind: "demo", expectedLedgerAccountId: 1020 })))
      .not.toMatch(/api.?key|password|secret|public.?value|token/i);

    // Second scan, SAME connection/store: rung 3 resolves silently. The elicitor
    // throws if consulted — proving no fresh question was asked.
    const throwingCalls = { count: 0 } as { count: number };
    const throwingElicit: Elicitor = async () => { throwingCalls.count += 1; throw new Error("elicitor must NOT be called when a saved default resolves"); };
    const second = setup({ bankAccounts: BOTH_MATCH_BANKS, accountDimensions: AMBIGUOUS_DIMS, deps: { elicit: throwingElicit, defaultsStore: store } });
    await prepareSwallowingBookingGate(second.handler, inlineXml(fixtureCamtXml()));
    expect(throwingCalls.count).toBe(0);
  });

  it("falls back to the compact text needs_input question on an unsupported client", async () => {
    const elicit: Elicitor = async (opts) => ({ kind: "unsupported", needsInput: opts.needsInput });
    const { handler } = setup({ bankAccounts: BOTH_MATCH_BANKS, accountDimensions: AMBIGUOUS_DIMS, deps: { elicit } });
    const payload = parse(await handler({ mode: "prepare", file_path: inlineXml(fixtureCamtXml()) }));
    expect(payload.status).toBe("needs_input");
    expect(payload.question).toContain("UNTRUSTED_OCR_START");
    expect(payload.choices[0].label).toContain("UNTRUSTED_OCR_START");
  });
});

describe("fileless Wise activity keys in mode='show_details' (Astra 0.56 m4)", () => {
  it("names every activity key it was given", async () => {
    const { handler } = setup();
    const result = await handler({ mode: "show_details", wise_activity: { profileId: 1 }, approved_wise_ids: ["TRANSFER-1"] });
    expect(result.isError).toBe(true);
    const refusal = parse(result);
    expect(refusal).toMatchObject({ category: "wise_activity_arguments_invalid", mutation_occurred: false, unexpected_keys: ["wise_activity", "approved_wise_ids"] });
    expect(refusal.next_step).toContain("the fileless Wise activity keys are unsupported there");
    const one = parse(await handler({ mode: "show_details", approved_wise_ids: ["TRANSFER-1"] }));
    expect(one.unexpected_keys).toEqual(["approved_wise_ids"]);
  });
});
