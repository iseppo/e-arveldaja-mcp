import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerCamtImportTools, type CamtPlanErrorPayload, type CamtProcessedImportPayload, type CamtProcessedSlimImportPayload, type ProcessCamt053Payload } from "../tools/camt-import.js";
import type { CamtImportCompactPayload } from "./presenter.js";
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
import {
  camt08Xml,
  LHV_FIXTURE_IBAN,
  lhvInline,
  lhvStatement,
  movementAsCamtEntry,
  movementAsLhvRow,
  tallinnInstant,
  type Camt08FixtureEntry,
  type CrossSourceMovement,
  type LhvFixtureRow,
} from "../__fixtures__/lhv-statement.js";
import { todayInTallinn } from "../local-date.js";
import { runWithToolProfile } from "../tool-profile.js";
import { registerProcessBankInputTool } from "../guided/process-bank-input.js";
import { preflightLhvStatementJson } from "../lhv/statement-adapter.js";
import { encodeMarkerTime } from "../settlement-time.js";
import { preflightCamt053Xml } from "./parser.js";
import { camtRecheckWindow, CAMT_RECHECK_MARGIN_DAYS, crossSourceBalanceGate, mergeRecheckWindow } from "./executor.js";
import { readsConflictOnState } from "./read-state-conflict.js";
import { HttpError } from "../http-client.js";
import { renderCamtDescriptionV1 } from "./marker-render-v1.js";
import { CAMT_DAY_REVIEW_CODES } from "./day-reconciliation.js";
import { resetPendingCamtWritesForTests } from "./pending-writes.js";
import { isQuietSkipNeedingReview } from "./projection.js";
import { camtReviewAcknowledgementStore } from "./review-acknowledgement-store.js";
import { recordRetainedCamtStatements, resetRetainedCamtStatements } from "./statement-context.js";
import type { CamtSkippedRow } from "./types.js";
import type { StatementBalanceCheck } from "../statement-balance-check.js";

vi.mock("../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));

// Plan §3: a CAMT file and an LHV MCP statement are interchangeable inputs for
// the same bank account. Every import order must book each movement once, and
// every overlapping row must be either matched to a ledger id or held for
// review. All data is SYNTHETIC; the ledger reads rows back the way the API
// does (bank_ref_number and bank_account_no null, type "C").

const DIMENSION = 7;
const SUPPLIER = { name: "Synthetic Supplier OÜ", iban: "EE221010220000000003" };
const BUYER = { name: "Synthetic Buyer AS", iban: "EE331010220000000004" };

const M1: CrossSourceMovement = { id: 201, dtime: "2026-03-10T08:15:30.120Z", amount: -24.5, text: "Synthetic invoice 1 payment", counterparty: SUPPLIER };
const M2: CrossSourceMovement = { id: 202, dtime: "2026-03-10T11:00:05Z", amount: 100, text: "Synthetic sale 7", counterparty: BUYER };
const M3: CrossSourceMovement = { id: 203, dtime: "2026-03-11T09:30:00Z", amount: -5, text: "(..0000) 2026-03-11 11:30 SYNTHETIC SHOP" };
const M4: CrossSourceMovement = { id: 204, dtime: "2026-03-12T10:00:00Z", amount: -7.25, text: "Synthetic invoice 9 payment", counterparty: SUPPLIER };

type Envelope = ProcessCamt053Payload<CamtProcessedImportPayload & CamtPlanErrorPayload>;

interface ImportOutcome {
  created: number;
  skipped: CamtSkippedRow[];
  dryText: string;
  executeText?: string;
}

function setup(ownIban = LHV_FIXTURE_IBAN) {
  const ledger: Array<Record<string, unknown>> = [];
  const api = createAccountingWorkflowApi({
    allowWrites: true,
    accountDimensions: [fixtureAccountDimension({ id: DIMENSION })],
    bankAccounts: [fixtureBankAccount({ accounts_dimensions_id: DIMENSION, iban_code: ownIban, account_no: ownIban })],
    transactionRows: [],
  });
  // Read back as the API did until 2026-12-17: no direct bank fields, type always "C".
  api.transactions.listAll.mockImplementation(async () =>
    ledger.map(row => ({ ...row, bank_ref_number: null, bank_account_no: null, type: "C" })));
  const land = (payload: Record<string, unknown>) => {
    const id = 9000 + ledger.length + 1;
    ledger.push({ ...payload, id, status: "PROJECT", is_deleted: false });
    return id;
  };
  api.transactions.create.mockImplementation(async (payload: Record<string, unknown>) =>
    ({ code: 200, created_object_id: land(payload), messages: [] }));
  const server = createMockToolServer();
  const runtime = createTestRuntimeSafetyContext();
  registerCamtImportTools(server, api, runtime);
  const handler = getRegisteredToolHandler(server, "process_camt053");
  const call = async (args: Record<string, unknown>) => {
    const response = await handler(args);
    const text = response.content[0]!.text;
    return { text, payload: parseToolPayload<Envelope>(text), isError: response.isError === true };
  };
  const args = (input: string, period?: { from: string; to: string }) => ({
    file_path: input, accounts_dimensions_id: DIMENSION, detail: "full",
    ...(period !== undefined ? { statement_period: period } : {}),
  });
  const dryRun = async (input: string, period?: { from: string; to: string }) => {
    const dry = await call({ mode: "dry_run", ...args(input, period) });
    expect(dry.isError).toBe(false);
    return dry;
  };
  const execute = async (input: string, period: { from: string; to: string } | undefined, planHandle: string) =>
    call({ mode: "execute", ...args(input, period), plan_handle: planHandle });
  /** Dry run, then execute when the dry run has anything to create. */
  const importOnce = async (input: string, period?: { from: string; to: string }): Promise<ImportOutcome> => {
    const dry = await dryRun(input, period);
    const result = dry.payload.result;
    const outcome: ImportOutcome = { created: 0, skipped: result.execution.skipped, dryText: dry.text };
    if (result.plan_handle === undefined) return outcome;
    const executed = await execute(input, period, result.plan_handle);
    expect(executed.isError).toBe(false);
    return { ...outcome, created: executed.payload.result.created_count, executeText: executed.text };
  };

  // The bank's own record: every movement a statement of the test shows. The
  // statements' balances come from it (opening 0 before the first movement),
  // the way the real account would report them.
  const bank = new Map<number, CrossSourceMovement>();
  const record = (movements: readonly CrossSourceMovement[]) => { for (const movement of movements) bank.set(movement.id, movement); };
  const balance = (included: (day: string) => boolean) =>
    [...bank.values()].filter(movement => included(tallinnDay(movement))).reduce((sum, movement) => sum + Math.round(movement.amount * 100), 0) / 100;
  /** A camt.053.001.08 file with a CLBD closing balance from the bank's record. */
  const camtFor = (entries: Camt08FixtureEntry[], from: string, to: string, movements: readonly CrossSourceMovement[] = []) => {
    record(movements);
    return `base64:${Buffer.from(camt08Xml({ from, to, entries, closing: balance(day => day <= to) })).toString("base64")}`;
  };
  const camtOf = (...movements: CrossSourceMovement[]) => camtFor(movements.map(movementAsCamtEntry), "2026-03-10", "2026-03-12", movements);
  /** An LHV MCP statement whose STARTING balance comes from the bank's record. */
  const lhvRows = (rows: LhvFixtureRow[], period: { from: string; to: string }) =>
    lhvInline(lhvStatement({ from: period.from, to: period.to, rows, opening: balance(day => day < period.from) }));
  const lhvOf = (period: { from: string; to: string }, ...movements: CrossSourceMovement[]) => {
    record(movements);
    return lhvRows(movements.map(movementAsLhvRow), period);
  };
  return { api, runtime, ledger, land, call, dryRun, execute, importOnce, record, camtFor, camtOf, lhvRows, lhvOf };
}

const tallinnDay = (movement: CrossSourceMovement) => movementAsCamtEntry(movement).date;
const PERIOD_10_11 = { from: "2026-03-10", to: "2026-03-11" };
const DAY_10 = { from: "2026-03-10", to: "2026-03-10" };

const isReview = (row: CamtSkippedRow) =>
  (row.skip_code !== undefined && (CAMT_DAY_REVIEW_CODES as readonly string[]).includes(row.skip_code)) || row.review_code !== undefined;
const isBookedAs = (row: CamtSkippedRow, id: number) =>
  row.skip_code === undefined && row.review_code === undefined && row.duplicate_transaction_ids.length === 1 && row.duplicate_transaction_ids[0] === id;

let folder: string;
let previousAllowed: string | undefined;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "lhv-cross-"));
  previousAllowed = process.env.EARVELDAJA_ALLOWED_PATHS;
  process.env.EARVELDAJA_ALLOWED_PATHS = folder;
});
afterEach(() => {
  if (previousAllowed === undefined) delete process.env.EARVELDAJA_ALLOWED_PATHS;
  else process.env.EARVELDAJA_ALLOWED_PATHS = previousAllowed;
  rmSync(folder, { recursive: true, force: true });
});

describe("parity", () => {
  it("one movement read from CAMT .08 and from the MCP gives the same identity fields", () => {
    const movement: CrossSourceMovement = { ...M2, reference: "1234561" };
    const camt = preflightCamt053Xml(camt08Xml({ from: "2026-03-10", to: "2026-03-10", entries: [movementAsCamtEntry(movement)] }));
    const lhv = preflightLhvStatementJson(JSON.stringify(lhvStatement({ from: "2026-03-10", to: "2026-03-10", rows: [movementAsLhvRow(movement)] })), { from: "2026-03-10", to: "2026-03-10" }, "2026-12-11");
    if (!camt.ok || !lhv.ok) throw new Error("preflight refused a synthetic statement");
    const fields = (e: (typeof camt.value.entries)[number]) => ({
      date: e.date, amount: e.amount, currency: e.currency, direction: e.direction,
      counterparty_name: e.counterparty_name, counterparty_iban: e.counterparty_iban,
      description: e.description, reference_number: e.reference_number, t: encodeMarkerTime(e.settlement_time),
    });
    expect(fields(lhv.value.entries[0]!)).toEqual(fields(camt.value.entries[0]!));
    expect(lhv.value.entries[0]!.source).toBe("lhv");
    expect(camt.value.entries[0]!.source).toBeUndefined();
  });
});

describe("every import order books each movement once", () => {
  it("CAMT → MCP: each MCP row is matched exactly to its CAMT row; nothing created", async () => {
    const env = setup();
    expect((await env.importOnce(env.camtOf(M1, M2, M3))).created).toBe(3);
    const second = await env.importOnce(env.lhvOf(PERIOD_10_11, M1, M2, M3), PERIOD_10_11);
    expect(second.created).toBe(0);
    expect(second.skipped.map(row => isBookedAs(row, row.duplicate_transaction_ids[0]!))).toEqual([true, true, true]);
    expect(second.skipped.map(row => row.duplicate_transaction_ids)).toEqual([[9001], [9002], [9003]]);
    expect(env.ledger).toHaveLength(3);
  });

  it("MCP → CAMT: each CAMT entry is matched exactly to its MCP row; nothing created", async () => {
    const env = setup();
    expect((await env.importOnce(env.lhvOf(PERIOD_10_11, M1, M2, M3), PERIOD_10_11)).created).toBe(3);
    const second = await env.importOnce(env.camtOf(M1, M2, M3));
    expect(second.created).toBe(0);
    expect(second.skipped.map(row => row.duplicate_transaction_ids)).toEqual([[9001], [9002], [9003]]);
    expect(second.skipped.every(row => row.skip_code === undefined)).toBe(true);
    expect(env.ledger).toHaveLength(3);
  });

  it("CAMT → MCP → CAMT: the third import matches its own rows by bank reference (P1)", async () => {
    const env = setup();
    await env.importOnce(env.camtOf(M1, M2, M3));
    await env.importOnce(env.lhvOf(PERIOD_10_11, M1, M2, M3), PERIOD_10_11);
    const third = await env.importOnce(env.camtOf(M1, M2, M3));
    expect(third.created).toBe(0);
    expect(third.skipped.map(row => row.duplicate_transaction_ids)).toEqual([[9001], [9002], [9003]]);
  });

  it("partial overlaps: only the movements the books lack are created, in both directions", async () => {
    const forward = setup();
    await forward.importOnce(forward.camtFor([M1, M2].map(movementAsCamtEntry), "2026-03-10", "2026-03-10", [M1, M2]));
    const mcp = await forward.importOnce(forward.lhvOf(PERIOD_10_11, M1, M2, M3), PERIOD_10_11);
    expect(mcp.created).toBe(1);
    expect(mcp.skipped.map(row => row.duplicate_transaction_ids)).toEqual([[9001], [9002]]);
    expect(forward.ledger).toHaveLength(3);

    const backward = setup();
    await backward.importOnce(backward.lhvOf(PERIOD_10_11, M1, M2, M3), PERIOD_10_11);
    const camt = await backward.importOnce(backward.camtFor([M3, M4].map(movementAsCamtEntry), "2026-03-11", "2026-03-12", [M3, M4]));
    expect(camt.created).toBe(1);
    expect(camt.skipped).toEqual([expect.objectContaining({ duplicate_transaction_ids: [9003] })]);
    expect(backward.ledger).toHaveLength(4);
  });

  it("MCP → MCP over a range ending today: no closing balance, so nothing new is created; today stays provisional", async () => {
    const env = setup();
    const today = todayInTallinn();
    const yesterday = new Date(Date.parse(`${today}T12:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
    const period = { from: yesterday, to: today };
    const early: LhvFixtureRow = { id: 401, dtime: tallinnInstant(yesterday, "10:00:00.000"), amount: -4.2 };
    const todayRow: LhvFixtureRow = { id: 402, dtime: tallinnInstant(today, "00:00:01.000"), amount: -1.1 };
    const statement = (rows: LhvFixtureRow[]) => lhvInline(lhvStatement({ ...period, rows, today }));
    const first = await env.importOnce(statement([early, todayRow]), period);
    expect(first.created).toBe(0);
    expect(first.skipped.map(row => row.skip_code).sort()).toEqual(["cross_source_balance_gate", "provisional_day"]);
    expect(first.skipped.find(row => row.amount === 4.2)!.reason).toMatch(/no closing balance/);
    // Held, never "would create 0" as if booked: both rows are listed for review.
    const dry = parseToolPayload<Envelope>(first.dryText).result;
    expect(dry.workflow.summary).toContain("and hold 2 new row(s) for review without creating them");
    expect((dry.workflow.needs_review as Array<Record<string, unknown>>).filter(item => item.code === "camt_held_row").map(item => item.amount).sort()).toEqual([1.1, 4.2]);
    expect(env.ledger).toHaveLength(0);
  });
});

describe("two identical payments on one day (owner run 2026-12-17, O-S1)", () => {
  const A: CrossSourceMovement = { id: 301, dtime: "2026-03-10T08:00:00Z", amount: -100, text: "Synthetic dividend", counterparty: BUYER };
  const B: CrossSourceMovement = { ...A, id: 302, dtime: "2026-03-10T09:00:00Z" };

  it("the stored one (matched by its bank reference) does not hold the new one: it is created", async () => {
    const env = setup();
    const statement = env.lhvOf(DAY_10, A, B);
    expect((await env.importOnce(statement, DAY_10)).created).toBe(2);
    // The run that should have written B stopped after A (a later process: no pending write of B).
    env.ledger.splice(1, 1);
    resetPendingCamtWritesForTests();
    const again = await env.importOnce(statement, DAY_10);
    expect(again.skipped.map(row => [row.skip_code, row.duplicate_transaction_ids])).toEqual([[undefined, [9001]]]);
    expect(again.created).toBe(1);
    expect(env.ledger.map(row => row.amount)).toEqual([100, 100]);
  });

  it("still held: a hand-made row of the same day, amount and text (no bank reference) next to both", async () => {
    const env = setup();
    const statement = env.lhvOf(DAY_10, A, B);
    expect((await env.importOnce(statement, DAY_10)).created).toBe(2);
    env.ledger.splice(1, 1);
    resetPendingCamtWritesForTests();
    env.land({ accounts_dimensions_id: DIMENSION, date: "2026-03-10", amount: 100, cl_currencies_id: "EUR", description: "Synthetic dividend" });
    const again = await env.importOnce(statement, DAY_10);
    expect(again.created).toBe(0);
    expect(again.skipped.filter(isReview).map(row => row.amount)).toEqual([100]);
  });

  describe("a released twin next to a residual row of its movement (Astra high B1)", () => {
    // 10 March: LHVT501 and LHVT502, €100 each. 501 is stored (#9001); 502
    // came in from a CAMT file dated 11 March (#9002). The books lack the bank's
    // €100 receipt of 9 March, so the closing balance reconciles with a second 502.
    const A: CrossSourceMovement = { ...M2, id: 501, text: "Subscription" };
    const B: CrossSourceMovement = { ...A, id: 502, dtime: "2026-03-10T21:59:30Z" };
    const missingOpening: CrossSourceMovement = { ...A, id: 500, dtime: "2026-03-09T08:30:00Z" };
    const lhvRef = (row: CamtSkippedRow) => row.bank_reference?.match(/LHVT\d+/)?.[0];
    const prepare = async (options: { camtAmount?: number; withCamtRow?: boolean; withMissingOpening?: boolean } = {}) => {
      const env = setup();
      expect((await env.importOnce(env.lhvOf(DAY_10, A, B), DAY_10)).created).toBe(2);
      env.ledger.splice(1, 1);
      resetPendingCamtWritesForTests();
      if (options.withCamtRow !== false) {
        const camt = setup();
        expect((await camt.importOnce(camt.camtOf({ ...B, dtime: "2026-03-11T00:00:05Z", amount: options.camtAmount ?? B.amount }))).created).toBe(1);
        env.land(camt.ledger[0]!);
        resetPendingCamtWritesForTests();
      }
      if (options.withMissingOpening !== false) env.record([missingOpening]);
      return env;
    };

    it("the twin is held naming the CAMT row of 11 March; nothing is created", async () => {
      const env = await prepare();
      const again = await env.importOnce(env.lhvOf(PERIOD_10_11, A, B), PERIOD_10_11);
      expect(again.created).toBe(0);
      expect(env.ledger.map(row => row.id)).toEqual([9001, 9002]);
      expect(again.skipped.map(row => [lhvRef(row), row.skip_code, row.duplicate_transaction_ids])).toEqual([
        ["LHVT501", undefined, [9001]],
        ["LHVT502", "cross_source_ambiguous", [9002]],
      ]);
      expect(again.skipped[1]!.reason).toMatch(/2026-03-11/);
      expect(again.skipped[1]!.reason).toMatch(/9002/);
    });

    it("the same decisions with the statement or the ledger in reverse order", async () => {
      const env = await prepare();
      env.ledger.reverse();
      const again = await env.importOnce(env.lhvOf(PERIOD_10_11, B, A), PERIOD_10_11);
      expect(again.created).toBe(0);
      const byReference = new Map(again.skipped.map(row => [lhvRef(row), [row.skip_code, row.duplicate_transaction_ids]]));
      expect(byReference.get("LHVT501")).toEqual([undefined, [9001]]);
      expect(byReference.get("LHVT502")).toEqual(["cross_source_ambiguous", [9002]]);
    });

    it("near-neighbour: without the CAMT row and with a correct opening the twin is created once", async () => {
      const env = await prepare({ withCamtRow: false, withMissingOpening: false });
      const again = await env.importOnce(env.lhvOf(PERIOD_10_11, A, B), PERIOD_10_11);
      expect(again.created).toBe(1);
      expect(env.ledger.map(row => row.amount)).toEqual([100, 100]);
    });

    // Astra r2 B1: 502 came in from a CAMT file as one entry BANK123 on 11 March
    // split into legs of €40 and €60 (l=0/2, l=1/2; #9002, #9003).
    const prepareSplit = async (legAmounts: readonly string[], bankMovement: CrossSourceMovement, legReferences: readonly string[] = []) => {
      const env = setup();
      expect((await env.importOnce(env.lhvOf(DAY_10, A), DAY_10)).created).toBe(1);
      resetPendingCamtWritesForTests();
      const camt = setup();
      const total = legAmounts.reduce((sum, amount) => sum + Math.round(Number(amount) * 100), 0);
      const split = {
        ...movementAsCamtEntry(B), amount: (total / 100).toFixed(2), ref: "BANK123", date: PERIOD_10_11.to, dtime: undefined,
        legs: legAmounts.map((amount, index) => ({ amount, text: "Subscription", counterparty: BUYER, ref: legReferences[index] })),
      };
      expect((await camt.importOnce(camt.camtFor([split], split.date, split.date, [bankMovement]))).created).toBe(legAmounts.length);
      for (const row of camt.ledger) env.land(row);
      resetPendingCamtWritesForTests();
      return env;
    };

    it("a complete signed split of the twin's amount holds it, naming both legs; nothing is created (astra r2 B1)", async () => {
      const env = await prepareSplit(["40.00", "60.00"], B);
      env.record([missingOpening]);
      const again = await env.importOnce(env.lhvOf(PERIOD_10_11, A, B), PERIOD_10_11);
      expect(again.created).toBe(0);
      expect(env.ledger.map(row => row.id)).toEqual([9001, 9002, 9003]);
      expect(again.skipped.map(row => [lhvRef(row), row.skip_code, row.duplicate_transaction_ids])).toEqual([
        ["LHVT501", undefined, [9001]],
        ["LHVT502", "cross_source_ambiguous", [9002, 9003]],
      ]);
      expect(again.skipped[1]!.reason).toMatch(/9002/);
      expect(again.skipped[1]!.reason).toMatch(/9003/);
    });

    it("a date-only split whose legs carry distinct detail references holds the twin too; nothing is created (astra final B2)", async () => {
      const env = await prepareSplit(["40.00", "60.00"], B, ["REF001", "REF002"]);
      env.record([missingOpening]);
      const again = await env.importOnce(env.lhvOf(PERIOD_10_11, A, B), PERIOD_10_11);
      expect(again.created).toBe(0);
      expect(env.ledger.map(row => row.id)).toEqual([9001, 9002, 9003]);
      expect(again.skipped.map(row => [lhvRef(row), row.skip_code, row.duplicate_transaction_ids])).toEqual([
        ["LHVT501", undefined, [9001]],
        ["LHVT502", "cross_source_ambiguous", [9002, 9003]],
      ]);
      expect(again.skipped[1]!.reason).toMatch(/9002/);
      expect(again.skipped[1]!.reason).toMatch(/9003/);
    });

    it("near-neighbour: distinct-reference legs that do not add up to the twin (two separate receipts of 40 and 50) are no veto (astra final B2)", async () => {
      const separate: CrossSourceMovement = { ...A, id: 503, amount: 90, dtime: "2026-03-11T08:00:00Z" };
      const env = await prepareSplit(["40.00", "50.00"], separate, ["REF001", "REF002"]);
      const again = await env.importOnce(env.lhvOf(PERIOD_10_11, A, B, separate), PERIOD_10_11);
      expect(again.created).toBe(1);
      expect(again.skipped.find(row => lhvRef(row) === "LHVT502")).toBeUndefined();
    });

    it("near-neighbour: a split of another amount (a separate €90 receipt) is no twin veto; the twin is created when the books reconcile", async () => {
      const separate: CrossSourceMovement = { ...A, id: 503, amount: 90, dtime: "2026-03-11T08:00:00Z" };
      const env = await prepareSplit(["40.00", "50.00"], separate);
      const again = await env.importOnce(env.lhvOf(PERIOD_10_11, A, B, separate), PERIOD_10_11);
      expect(again.created).toBe(1);
      expect(again.skipped.find(row => lhvRef(row) === "LHVT502")).toBeUndefined();
      expect(env.ledger.map(row => row.amount)).toEqual([100, 40, 50, 100]);
    });

    it("near-neighbour: a CAMT row one cent off is no twin veto; the strict balance gate still stops the create", async () => {
      const env = await prepare({ camtAmount: 100.01 });
      const again = await env.importOnce(env.lhvOf(PERIOD_10_11, A, B), PERIOD_10_11);
      expect(again.created).toBe(0);
      expect(again.skipped.map(row => [lhvRef(row), row.skip_code])).toEqual([
        ["LHVT501", undefined],
        ["LHVT502", "cross_source_balance_gate"],
      ]);
    });
  });
});

describe("replay of the live shape (synthetic)", () => {
  // Books imported earlier from CAMT files without settlement times (no t=);
  // then an LHV MCP statement over a closed range with three new movements.
  const PARTNER = { name: "Synthetic Partner AS", iban: "EE551010220000000006" };
  const history: CrossSourceMovement[] = [
    { id: 1101, dtime: "2026-11-06T08:00:00Z", amount: 1500, text: "Synthetic invoice 2026-41", counterparty: PARTNER, reference: "1234561" },
    { id: 1102, dtime: "2026-11-10T09:30:00Z", amount: -480.5, text: "Synthetic rent November", counterparty: SUPPLIER },
    { id: 1103, dtime: "2026-11-17T12:00:00Z", amount: 2650, text: "Synthetic invoice 2026-44", counterparty: PARTNER },
    { id: 1104, dtime: "2026-11-24T07:15:00Z", amount: -12.99, text: "(..0000) 2026-11-24 09:15 SYNTHETIC SHOP" },
    { id: 1105, dtime: "2026-12-08T10:00:00Z", amount: -3200, text: "Synthetic loan repayment", counterparty: BUYER },
  ];
  const fresh: CrossSourceMovement[] = [
    { id: 1201, dtime: "2026-12-10T08:00:00Z", amount: 210, text: "Synthetic invoice 2026-52", counterparty: PARTNER },
    { id: 1202, dtime: "2026-12-10T09:00:00Z", amount: -215, text: "Synthetic transfer out", counterparty: SUPPLIER },
    { id: 1203, dtime: "2026-12-10T23:00:00Z", amount: -0.02, text: "Synthetic service fee" },
  ];
  const PERIOD = { from: "2026-11-05", to: "2026-12-11" };
  const legacyCamt = (env: ReturnType<typeof setup>) => env.camtFor(
    history.map(movement => ({ ...movementAsCamtEntry(movement), dtime: undefined })), "2026-11-01", "2026-12-09", history);

  it("unique rows are skipped as booked; the three new rows are created when the closing balance reconciles", async () => {
    const env = setup();
    expect((await env.importOnce(legacyCamt(env))).created).toBe(5);
    expect(env.ledger.every(row => !/ t=/.test(String(row.description)))).toBe(true);
    const mcp = await env.importOnce(env.lhvOf(PERIOD, ...history, ...fresh), PERIOD);
    expect(mcp.skipped.map(row => row.duplicate_transaction_ids)).toEqual([[9001], [9002], [9003], [9004], [9005]]);
    expect(mcp.skipped.every(row => row.skip_code === undefined && row.review_code === undefined)).toBe(true);
    expect(mcp.created).toBe(3);
    expect(env.ledger.slice(5).map(row => row.amount)).toEqual([210, 215, 0.02]);
  });

  it("a closing balance off by one row creates nothing; the new rows go to review with the difference", async () => {
    const env = setup();
    await env.importOnce(legacyCamt(env));
    // A movement before the LHV period the books never got: the bank's balance is 7.50 higher.
    env.record([{ id: 1100, dtime: "2026-11-04T10:00:00Z", amount: 7.5, text: "Synthetic refund" }]);
    const mcp = await env.importOnce(env.lhvOf(PERIOD, ...history, ...fresh), PERIOD);
    expect(mcp.created).toBe(0);
    expect(env.ledger).toHaveLength(5);
    const gated = mcp.skipped.filter(row => row.skip_code === "cross_source_balance_gate");
    expect(gated.map(row => row.amount)).toEqual([210, 215, 0.02]);
    expect(gated[0]!.reason).toMatch(/does not reconcile.*by -7\.50/);
    // The matched rows are still reported as booked.
    expect(mcp.skipped.filter(row => row.skip_code === undefined).map(row => row.duplicate_transaction_ids)).toEqual([[9001], [9002], [9003], [9004], [9005]]);
  });

  it("the summary and needs_review list the rows the balance gate holds; both balance figures are labelled and agree", async () => {
    const env = setup();
    await env.importOnce(legacyCamt(env));
    // The books never got a +7.50 refund before the period.
    env.record([{ id: 1100, dtime: "2026-11-04T10:00:00Z", amount: 7.5, text: "Synthetic refund" }]);
    const dry = await env.dryRun(env.lhvOf(PERIOD, ...history, ...fresh), PERIOD);
    const result = dry.payload.result;
    expect(result.workflow.summary).toContain(
      "would create 0 bank transaction(s) and hold 3 new row(s) for review without creating them (cross_source_balance_gate: 3; listed in needs_review)");
    expect(result.summary.held_new_row_count).toBe(3);
    const held = (result.workflow.needs_review as Array<Record<string, unknown>>).filter(item => item.code === "camt_held_row");
    expect(held.map(item => [item.amount, item.direction, item.skip_code])).toEqual([
      [210, "CRDT", "cross_source_balance_gate"], [215, "DBIT", "cross_source_balance_gate"], [0.02, "DBIT", "cross_source_balance_gate"],
    ]);
    expect(String(held[0]!.counterparty)).toMatch(/^<<UNTRUSTED_OCR_START:[0-9a-f]{32}>>\nSynthetic Partner AS\n/);
    // Books 456.51 against the bank's 458.99: -2.48; with the held rows (net -5.02): -7.50.
    expect(held[0]!.review_note).toContain("The books come to 456.51 on 2026-12-11 against the statement's closing balance 458.99: books minus statement -2.48.");
    expect(held[0]!.review_note).toContain("With the 3 new row(s) held here (net -5.02) the books would come to 451.49, which would differ by -7.50.");
    const check = result.statement_balance_check!;
    expect(check.difference).toBe(-2.48);
    expect(check.notes).toContain("This comparison is the books against the statement's closing balance. The 3 new row(s) held by the balance gate (net -5.02) are not in it; with them the difference would be -7.50.");
  });

  it("a hand-made row of a new row's date and amount holds that row as a possible duplicate; its unknown direction blocks the rest through the balance", async () => {
    const env = setup();
    await env.importOnce(legacyCamt(env));
    env.land({ accounts_dimensions_id: DIMENSION, date: "2026-12-10", amount: 215, cl_currencies_id: "EUR",
      description: "Hand entry\n[source_direction=DBIT]" });
    const mcp = await env.importOnce(env.lhvOf(PERIOD, ...history, ...fresh), PERIOD);
    expect(mcp.created).toBe(0);
    expect(mcp.skipped.filter(row => row.skip_code === "cross_source_possible_duplicate").map(row => [row.amount, row.duplicate_transaction_ids])).toEqual([[215, [9006]]]);
    expect(mcp.skipped.filter(row => row.skip_code === "cross_source_balance_gate").map(row => row.amount)).toEqual([210, 0.02]);
  });
});

describe("the exact match", () => {
  it("holds opposite replays even when their changed narratives net to zero", async () => {
    const env = setup();
    const pair = [{ ...M1, amount: -20 }, { ...M2, amount: 20 }];
    expect((await env.importOnce(env.lhvOf(DAY_10, ...pair), DAY_10)).created).toBe(2);
    const replay = await env.importOnce(env.camtOf(...pair.map(row => ({ ...row, text: row.text + " changed" }))));
    expect(replay.created).toBe(0);
    expect(replay.skipped.filter(isReview)).toHaveLength(2);
  });

  it("holds a possible later booking outside the closing balance", async () => {
    const env = setup();
    expect((await env.importOnce(env.lhvOf(PERIOD_10_11, M3), PERIOD_10_11)).created).toBe(1);
    const earlier = { ...M3, dtime: "2026-03-10T09:30:00Z" };
    const replay = await env.importOnce(env.camtFor([{ ...movementAsCamtEntry(earlier), dtime: undefined }], DAY_10.from, DAY_10.to, [earlier]));
    expect(replay.created).toBe(0);
    expect(replay.skipped.filter(isReview)).toHaveLength(1);
  });

  it("different text is no match: the MCP row is held as a possible duplicate of the booked row, whatever the balance", async () => {
    const env = setup();
    await env.importOnce(env.camtFor([movementAsCamtEntry(M1)], "2026-03-10", "2026-03-10", [M1]));
    const edited = { ...M1, text: `${M1.text} (edited)` };
    const changed = await env.importOnce(env.lhvRows([movementAsLhvRow(edited)], DAY_10), DAY_10);
    expect(changed.created).toBe(0);
    expect(changed.skipped).toEqual([expect.objectContaining({ duplicate_transaction_ids: [9001], skip_code: "cross_source_possible_duplicate" })]);
  });

  it("another settlement second, when both sides have one, is no match: review", async () => {
    const env = setup();
    await env.importOnce(env.camtFor([movementAsCamtEntry(M1)], "2026-03-10", "2026-03-10", [M1]));
    const later = await env.importOnce(env.lhvRows([movementAsLhvRow({ ...M1, dtime: "2026-03-10T08:15:31Z" })], DAY_10), DAY_10);
    expect(later.created).toBe(0);
    expect(later.skipped).toEqual([expect.objectContaining({ duplicate_transaction_ids: [9001], skip_code: "cross_source_ambiguous" })]);
  });

  it("a settlement time on one side only is ignored", async () => {
    const env = setup();
    await env.importOnce(env.camtFor([{ ...movementAsCamtEntry(M1), dtime: undefined }], "2026-03-10", "2026-03-10", [M1]));
    const mcp = await env.importOnce(env.lhvOf(DAY_10, M1), DAY_10);
    expect(mcp.skipped).toEqual([expect.objectContaining({ duplicate_transaction_ids: [9001] })]);
    expect(mcp.skipped[0]!.skip_code).toBeUndefined();
  });

  it("twins: two ledger rows against one statement row, or two statement rows against one ledger row, go to review", async () => {
    const twin = (id: number, camtRef: string): CrossSourceMovement => ({ ...M1, id, camtRef });
    const twinsInLedger = setup();
    await twinsInLedger.importOnce(twinsInLedger.camtFor([movementAsCamtEntry(twin(301, "A".repeat(32))), movementAsCamtEntry(twin(302, "B".repeat(32)))], "2026-03-10", "2026-03-10", [twin(301, "A".repeat(32)), twin(302, "B".repeat(32))]));
    expect(twinsInLedger.ledger).toHaveLength(2);
    const one = await twinsInLedger.importOnce(twinsInLedger.lhvRows([movementAsLhvRow(twin(301, "A".repeat(32)))], DAY_10), DAY_10);
    expect(one.created).toBe(0);
    expect(one.skipped).toEqual([expect.objectContaining({ duplicate_transaction_ids: [9001, 9002], skip_code: "cross_source_ambiguous" })]);

    const twinsInStatement = setup();
    await twinsInStatement.importOnce(twinsInStatement.camtFor([movementAsCamtEntry(twin(301, "A".repeat(32)))], "2026-03-10", "2026-03-10", [twin(301, "A".repeat(32))]));
    const two = await twinsInStatement.importOnce(twinsInStatement.lhvOf(DAY_10, twin(301, "A".repeat(32)), twin(302, "B".repeat(32))), DAY_10);
    expect(two.created).toBe(0);
    expect(two.skipped.map(row => row.skip_code)).toEqual(["cross_source_ambiguous", "cross_source_ambiguous"]);
  });

  it("one unsigned PROJECT row cannot prove two opposite statement directions", async () => {
    const env = setup();
    env.land({ accounts_dimensions_id: DIMENSION, date: DAY_10.from, amount: 10, description: "X", cl_currencies_id: "EUR" });
    const result = await env.importOnce(env.lhvOf(DAY_10, { ...M1, amount: 10, text: "X" }, { ...M2, amount: -10, text: "X" }), DAY_10);
    expect(result.skipped.map(row => row.skip_code)).toEqual(["cross_source_ambiguous", "cross_source_ambiguous"]);
    expect(env.ledger).toHaveLength(1);
  });

  it("a stored CAMT EndToEndId cannot prove an LHV customer reference of another counterparty", async () => {
    const env = setup();
    const entry = movementAsCamtEntry(M1);
    await env.importOnce(env.camtFor([{ ...entry, legs: [{ ...entry, endToEndId: "1234561" }] }], DAY_10.from, DAY_10.to, [M1]));
    for (const counterparty of [{ ...SUPPLIER, name: "Synthetic Other OÜ" }, { ...SUPPLIER, iban: BUYER.iban }]) {
      const result = await env.importOnce(env.lhvOf(DAY_10, { ...M1, reference: "1234561", counterparty }), DAY_10);
      expect(result.skipped[0]?.skip_code).toBe("cross_source_ambiguous");
      // L1: the note says why the stored reference proves nothing and whether the row is booked.
      expect(result.skipped[0]?.reason).toContain("Transaction 9001 was imported from a CAMT file and stores this reference, but its marker predates the payment-reference flag");
      expect(result.skipped[0]?.reason).toContain("It is not confirmed.");
      expect(result.created).toBe(0);
      expect(env.ledger).toHaveLength(1);
    }
  });

  describe("a stored reference without the r=p flag (live 2026-12-14b F2)", () => {
    const legacy: CrossSourceMovement = { ...M1, reference: "1234561" };
    /** A trusted CAMT row whose stored reference carries no r=p flag (as older releases stored every reference). */
    const legacyRow = async () => {
      const env = setup();
      const entry = movementAsCamtEntry(M1);
      await env.importOnce(env.camtFor([{ ...entry, legs: [{ ...entry, endToEndId: legacy.reference }] }], DAY_10.from, DAY_10.to, [M1]));
      expect(env.ledger[0]!.ref_number).toBe(legacy.reference);
      expect(String(env.ledger[0]!.description)).not.toContain(" r=p");
      return env;
    };

    it("proves the LHV row when reference, text, counterparty name and IBAN all agree: nothing created", async () => {
      const env = await legacyRow();
      const result = await env.importOnce(env.lhvOf(DAY_10, legacy), DAY_10);
      expect(result.created).toBe(0);
      expect(isBookedAs(result.skipped[0]!, 9001)).toBe(true);
      expect(env.ledger).toHaveLength(1);
    });

    it("duplicate-create guard: two LHV rows of that key against one legacy row: both held, none created", async () => {
      const env = await legacyRow();
      const again = { ...legacy, id: 299, dtime: "2026-03-10T15:00:00Z" };
      const result = await env.importOnce(env.lhvOf(DAY_10, legacy, again), DAY_10);
      expect(result.created).toBe(0);
      expect(result.skipped.every(isReview)).toBe(true);
      expect(env.ledger).toHaveLength(1);
    });

    it("an LHV row without a counterparty IBAN is not proved by a legacy reference", async () => {
      const env = await legacyRow();
      const result = await env.importOnce(env.lhvOf(DAY_10, { ...legacy, counterparty: { name: SUPPLIER.name } as never }), DAY_10);
      expect(result.created).toBe(0);
      expect(result.skipped[0]?.skip_code).toBe("cross_source_ambiguous");
    });

    it("an unmarked (hand-made) row with that reference, name and IBAN does not prove the LHV row", async () => {
      const env = setup();
      env.land({
        accounts_dimensions_id: DIMENSION, date: DAY_10.from, amount: -M1.amount, cl_currencies_id: "EUR", status: "CONFIRMED",
        description: M1.text, ref_number: legacy.reference, bank_account_name: SUPPLIER.name, bank_account_no: SUPPLIER.iban,
      });
      env.ledger[0]!.status = "CONFIRMED";
      env.record([M1]);
      // Even when the API reads the counterparty IBAN back on a hand-made row.
      env.api.transactions.listAll.mockImplementation(async () =>
        env.ledger.map(row => ({ ...row, bank_ref_number: null, type: "C" })));
      env.api.journals.listAllWithPostings.mockResolvedValue([{
        id: 801, effective_date: DAY_10.from, registered: true, is_deleted: false, operation_type: "TRANSACTION", operations_id: 9001, document_number: null,
        postings: [{ accounts_id: 1020, accounts_dimensions_id: DIMENSION, type: "C", amount: -M1.amount, base_amount: -M1.amount, cl_currencies_id: "EUR", is_deleted: false }],
      }]);
      const result = await env.importOnce(env.lhvOf(DAY_10, legacy), DAY_10);
      expect(result.created).toBe(0);
      expect(isBookedAs(result.skipped[0]!, 9001)).toBe(false);
    });
  });

  it("a structured payment reference equal to EndToEndId still proves a payment reference", async () => {
    const env = setup();
    const movement = { ...M1, reference: "1234561" };
    await env.importOnce(env.lhvOf(DAY_10, movement), DAY_10);
    const entry = movementAsCamtEntry(movement);
    const result = await env.importOnce(env.camtFor([{ ...entry, legs: [{ ...entry, endToEndId: movement.reference }] }], DAY_10.from, DAY_10.to));
    expect(isBookedAs(result.skipped[0]!, 9001)).toBe(true);
  });

  it.each(["camt", "lhv"])("a capped reference stored by %s cannot prove another reference with the same prefix", async source => {
    const env = setup();
    const stored = { ...M1, reference: "123456789012345678901" };
    const other = { ...M1, reference: "123456789012345678902" };
    if (source === "camt") await env.importOnce(env.camtOf(stored));
    else await env.importOnce(env.lhvOf(DAY_10, stored), DAY_10);
    const result = source === "camt" ? await env.importOnce(env.lhvOf(DAY_10, other), DAY_10) : await env.importOnce(env.camtOf(other));
    expect(result.skipped[0]?.skip_code).toBe("cross_source_ambiguous");
    expect(env.ledger).toHaveLength(1);
  });

  it("the same face amount in another currency is no proof", async () => {
    const env = setup();
    await env.importOnce(env.lhvOf(DAY_10, M1), DAY_10);
    const xml = camt08Xml({ ...DAY_10, entries: [movementAsCamtEntry(M1)], closing: M1.amount });
    const input = xml.replace('<Ntry>\n        <Amt Ccy="EUR">', '<Ntry>\n        <Amt Ccy="USD">');
    const result = await env.importOnce(`base64:${Buffer.from(input).toString("base64")}`);
    expect(result.skipped[0]?.skip_code).toBe("cross_source_ambiguous");
    expect(env.ledger).toHaveLength(1);
  });

  it("an equal payment reference matches; a CAMT EndToEndId is never taken for one", async () => {
    const withReference: CrossSourceMovement = { ...M1, reference: "1234561" };
    const env = setup();
    await env.importOnce(env.camtFor([movementAsCamtEntry(withReference)], "2026-03-10", "2026-03-10", [withReference]));
    expect((await env.importOnce(env.lhvOf(DAY_10, withReference), DAY_10)).skipped).toEqual([expect.objectContaining({ duplicate_transaction_ids: [9001] })]);

    // A CAMT row whose reference is its EndToEndId (no structured reference)
    // against the same movement from the MCP (no customer reference): keys
    // differ, so no match; the booked row of its date, amount and direction
    // holds the MCP row as a possible duplicate (not only the balance).
    const storedE2e = setup();
    const entry = movementAsCamtEntry(M1);
    await storedE2e.importOnce(storedE2e.camtFor([{ ...entry, legs: [{ amount: entry.amount, text: M1.text, counterparty: SUPPLIER, ref: entry.ref, endToEndId: "E2E-SYNTH-1" }] }], "2026-03-10", "2026-03-10", [M1]));
    expect(storedE2e.ledger[0]!.ref_number).toBe("E2E-SYNTH-1");
    const mcp = await storedE2e.importOnce(storedE2e.lhvOf(DAY_10, M1), DAY_10);
    expect(mcp.created).toBe(0);
    expect(mcp.skipped).toEqual([expect.objectContaining({ duplicate_transaction_ids: [9001], skip_code: "cross_source_possible_duplicate" })]);

    // A CAMT entry whose only "reference" is its EndToEndId 1234561 against a
    // stored MCP row with customer reference 1234561: the EndToEndId is no reference.
    const entryE2e = setup();
    expect((await entryE2e.importOnce(entryE2e.lhvOf(DAY_10, withReference), DAY_10)).created).toBe(1);
    const camt = await entryE2e.importOnce(entryE2e.camtFor([{ ...entry, legs: [{ amount: entry.amount, text: M1.text, counterparty: SUPPLIER, ref: entry.ref, endToEndId: "1234561" }] }], "2026-03-10", "2026-03-10"));
    expect(camt.created).toBe(0);
    // The LHV-sourced row of its date, amount and direction holds the CAMT row too (R1-L4).
    expect(camt.skipped).toEqual([expect.objectContaining({ duplicate_transaction_ids: [9001], skip_code: "cross_source_possible_duplicate" })]);
  });

  it("source-scoped P1: an LHV reference never matches a CAMT row carrying the same reference text", async () => {
    const env = setup();
    // A CAMT entry of the day before whose AcctSvcrRef happens to be the LHV reference of M2.
    const other: CrossSourceMovement = { ...M1, id: 299, dtime: "2026-03-09T08:00:00Z", amount: -3, text: "Other movement", camtRef: `LHVT${M2.id}` };
    await env.importOnce(env.camtFor([movementAsCamtEntry(other)], "2026-03-09", "2026-03-09", [other]));
    const result = await env.importOnce(env.lhvOf(DAY_10, M2), DAY_10);
    expect(result.created).toBe(1);
    expect(result.skipped).toEqual([]);
    expect(env.ledger).toHaveLength(2);
  });

  it.each([
    ["its src=lhv removed", (description: string) => description.replace(" src=lhv", "")],
    ["its whole marker removed", (description: string) => description.replace(/\n\[e-arveldaja-mcp:camt [^\]]+\]$/, "")],
  ])("a stored LHV row with %s never lends its direct LHVT reference to a CAMT entry (P1 needs a verified marker)", async (_name, damage) => {
    const env = setup();
    // This ledger keeps the direct bank reference on read-back.
    env.api.transactions.listAll.mockImplementation(async () =>
      env.ledger.map(row => ({ ...row, bank_account_no: null, type: "C" })));
    const a: CrossSourceMovement = { ...M1, id: 1 };
    expect((await env.importOnce(env.lhvOf(DAY_10, a), DAY_10)).created).toBe(1);
    expect(env.ledger[0]!.bank_ref_number).toBe("LHVT1");
    env.ledger[0]!.description = damage(String(env.ledger[0]!.description));
    expect(env.ledger[0]!.description).not.toMatch(/src=lhv/);
    const camt = await env.importOnce(env.camtFor([
      movementAsCamtEntry(a),
      { ...movementAsCamtEntry({ ...M1, id: 2, amount: -3, text: "Unrelated" }), ref: "LHVT1" },
    ], DAY_10.from, DAY_10.to));
    expect(camt.skipped.some(row => row.duplicate_transaction_ids.includes(9001) && row.amount === 3)).toBe(false);
  });

  it("a booking date that is not the settlement day in Tallinn holds the whole day, even on an empty ledger", async () => {
    const env = setup();
    const late = { ...movementAsCamtEntry(M1), date: "2026-03-10", dtime: "2026-03-10T22:30:00Z" };
    const result = await env.importOnce(env.camtFor([late, movementAsCamtEntry(M2)], "2026-03-10", "2026-03-10"));
    expect(result.created).toBe(0);
    expect(result.skipped.map(row => row.skip_code)).toEqual(["camt_booking_date_mismatch", "camt_booking_date_mismatch"]);
  });

  it("a camt.053.001.02 file carries no settlement time, so its markers have no t=", async () => {
    const env = setup();
    await env.importOnce(`base64:${Buffer.from(fixtureCamtXml({ iban: LHV_FIXTURE_IBAN })).toString("base64")}`);
    expect(env.ledger.length).toBeGreaterThan(0);
    for (const row of env.ledger) expect(String(row.description)).not.toMatch(/ t=/);
  });
});

describe("legacy CAMT rows without t=", () => {
  const RENT = { name: "Synthetic Landlord OÜ", iban: "EE441010220000000005" };
  const legacyEntries = (...movements: CrossSourceMovement[]) =>
    movements.map((movement) => ({ ...movementAsCamtEntry(movement), dtime: undefined }));

  it("a whole stored text matches the MCP row; nothing created", async () => {
    const env = setup();
    const rent: CrossSourceMovement = { id: 701, dtime: "2026-03-10T09:00:00Z", amount: -10, text: "Rent", counterparty: RENT };
    expect((await env.importOnce(env.camtFor(legacyEntries(rent), DAY_10.from, DAY_10.to, [rent]))).created).toBe(1);
    expect(String(env.ledger[0]!.description)).not.toMatch(/ t=/);
    const mcp = await env.importOnce(env.lhvOf(DAY_10, rent), DAY_10);
    expect(mcp.created).toBe(0);
    expect(mcp.skipped).toEqual([expect.objectContaining({ duplicate_transaction_ids: [9001] })]);
    expect(mcp.skipped[0]!.skip_code).toBeUndefined();
  });

  it("a shortened stored text never matches: A (long text, stored cut) and B (its short head) are not booked against it", async () => {
    const env = setup();
    const a: CrossSourceMovement = { id: 711, dtime: "2026-03-10T09:00:00Z", amount: -10, text: `Rent | ${"x".repeat(200)}`, counterparty: RENT };
    const b: CrossSourceMovement = { ...a, id: 712, dtime: "2026-03-10T10:00:00Z", text: "Rent" };
    expect((await env.importOnce(env.camtFor(legacyEntries(a), DAY_10.from, DAY_10.to, [a]))).created).toBe(1);
    expect(String(env.ledger[0]!.description).startsWith("Rent\n")).toBe(true);
    const mcp = await env.importOnce(env.lhvOf(DAY_10, a, b), DAY_10);
    expect(mcp.skipped.find(row => row.amount === 10 && row.duplicate_transaction_ids.length > 0 && row.skip_code === undefined)).toBeUndefined();
    expect(mcp.skipped.find(row => row.skip_code === "cross_source_ambiguous")).toBeDefined();
  });

  it("a V1-era row cut on a whitespace run never matches its head", async () => {
    const env = setup();
    const a: CrossSourceMovement = { id: 721, dtime: "2026-03-10T09:00:00Z", amount: -10, text: `Rent${" ".repeat(60)}tail`, counterparty: RENT };
    const b: CrossSourceMovement = { ...a, id: 722, dtime: "2026-03-10T10:00:00Z", text: "Rent" };
    expect((await env.importOnce(env.camtFor(legacyEntries(a), DAY_10.from, DAY_10.to, [a]))).created).toBe(1);
    // What a release before #64 stored for A: the long marker and the text sliced to fit.
    const parsed = preflightCamt053Xml(camt08Xml({ from: DAY_10.from, to: DAY_10.to, entries: legacyEntries(a) }));
    if (!parsed.ok) throw new Error("fixture");
    const v1 = renderCamtDescriptionV1(parsed.value.entries[0]!.description, parsed.value.entries[0]!);
    expect(v1).toMatch(/^Rent\n\[e-arveldaja-mcp:camt br=/);
    env.ledger[0]!.description = v1;
    const mcp = await env.importOnce(env.lhvOf(DAY_10, a, b), DAY_10);
    expect(mcp.skipped.find(row => row.skip_code === undefined && row.duplicate_transaction_ids.length > 0)).toBeUndefined();
    expect(mcp.skipped.map(row => row.skip_code)).toContain("cross_source_ambiguous");
  });

  // WIP triage 2026-12-15: legs of one payment stored without l= (legacy CAMT, or rows made by hand) must not let the
  // LHV total be booked a second time.
  it("legacy CAMT legs 60 + 40 without l= or t=: the €100 LHV total is never created", async () => {
    const env = setup();
    const total: CrossSourceMovement = { id: 731, dtime: "2026-03-10T09:00:00Z", amount: -100, text: "Split payment", counterparty: RENT };
    const legs = [{ ...total, id: 7311, amount: -60, text: "Leg one" }, { ...total, id: 7312, amount: -40, text: "Leg two" }];
    expect((await env.importOnce(env.camtFor(legacyEntries(...legs), DAY_10.from, DAY_10.to, [total]))).created).toBe(2);
    expect(env.ledger.map(row => String(row.description))).toEqual([expect.not.stringMatching(/ (t|l)=/), expect.not.stringMatching(/ (t|l)=/)]);
    const mcp = await env.importOnce(env.lhvOf(DAY_10, total), DAY_10);
    expect(mcp.created).toBe(0);
    expect(env.ledger).toHaveLength(2);
    expect(mcp.skipped).toEqual([expect.objectContaining({ amount: 100 })]);
  });

  it("hand-made legs 60 + 40: the €100 LHV total is never created", async () => {
    const env = setup();
    const total: CrossSourceMovement = { id: 741, dtime: "2026-03-10T09:00:00Z", amount: -100, text: "Split payment", counterparty: RENT };
    env.record([total]);
    for (const amount of [60, 40]) env.land({ accounts_dimensions_id: DIMENSION, date: DAY_10.from, amount, cl_currencies_id: "EUR", description: "Hand leg" });
    const mcp = await env.importOnce(env.lhvOf(DAY_10, total), DAY_10);
    expect(mcp.created).toBe(0);
    expect(env.ledger).toHaveLength(2);
  });
});

describe("split CAMT entries (§3.9)", () => {
  const split = (legs: Array<{ amount: string; text: string }>): Camt08FixtureEntry => ({
    ...movementAsCamtEntry({ ...M2, amount: 100 }),
    ref: "S".repeat(32),
    legs: legs.map(leg => ({ amount: leg.amount, text: leg.text, counterparty: BUYER })),
  });

  it("€40 + €60 legs against one €100 MCP row: review in both orders, never a second booking", async () => {
    const camtFirst = setup();
    expect((await camtFirst.importOnce(camtFirst.camtFor([split([{ amount: "40.00", text: "Leg one" }, { amount: "60.00", text: "Leg two" }])], "2026-03-10", "2026-03-10", [M2]))).created).toBe(2);
    expect(camtFirst.ledger.map(row => / l=(\d\/\d) /.exec(String(row.description))?.[1])).toEqual(["0/2", "1/2"]);
    const mcp = await camtFirst.importOnce(camtFirst.lhvOf(DAY_10, M2), DAY_10);
    expect(mcp.created).toBe(0);
    expect(mcp.skipped).toEqual([expect.objectContaining({ skip_code: "cross_source_ambiguous", duplicate_transaction_ids: [9001, 9002] })]);

    const mcpFirst = setup();
    expect((await mcpFirst.importOnce(mcpFirst.lhvOf(DAY_10, M2), DAY_10)).created).toBe(1);
    const camt = await mcpFirst.importOnce(mcpFirst.camtFor([split([{ amount: "40.00", text: "Leg one" }, { amount: "60.00", text: "Leg two" }])], "2026-03-10", "2026-03-10"));
    expect(camt.created).toBe(0);
    expect(camt.skipped.map(row => row.skip_code)).toEqual(["camt_split_entry_day", "camt_split_entry_day"]);
  });

  it("three movements in one second: stored legs of A never match MCP rows B (€40) and C (€60) that look like them, and A is not booked again", async () => {
    const env = setup();
    await env.importOnce(env.camtFor([split([{ amount: "40.00", text: "Same text" }, { amount: "60.00", text: "Same text" }])], "2026-03-10", "2026-03-10"));
    expect(env.ledger).toHaveLength(2);
    const sameSecond = (id: number, amount: number): CrossSourceMovement => ({ ...M2, id, amount, text: "Same text" });
    const result = await env.importOnce(env.lhvOf(DAY_10, sameSecond(501, 100), sameSecond(502, 40), sameSecond(503, 60)), DAY_10);
    expect(result.created).toBe(0);
    expect(result.skipped).toHaveLength(3);
    expect(result.skipped.every(row => row.skip_code === "cross_source_ambiguous")).toBe(true);
    expect(env.ledger).toHaveLength(2);
  });

  it.each(["", "BANK123"])("holds a split posted after the aggregate's close (reference %s)", async ref => {
    const env = setup();
    const later = { ...movementAsCamtEntry(M2), ref, date: PERIOD_10_11.to, dtime: undefined, legs: [
      { amount: "40.00", text: "First" }, { amount: "60.00", text: "Second" },
    ] };
    expect((await env.importOnce(env.camtFor([later], later.date, later.date, [M2]))).created).toBe(2);
    const replay = await env.importOnce(env.lhvOf(DAY_10, M2), DAY_10);
    expect(replay.created).toBe(0);
    expect(replay.skipped[0]?.skip_code).toBe("cross_source_ambiguous");
  });

  it.each(["camt first", "mcp first"])("a split CAMT debit and the same MCP debit on the next day are booked once (%s)", async (order) => {
    const env = setup();
    const debit: CrossSourceMovement = { id: 771, dtime: "2026-03-10T22:30:00Z", amount: -100, text: "Synthetic batch", counterparty: SUPPLIER };
    const camt = () => env.camtFor([{ ...movementAsCamtEntry(debit), date: "2026-03-10", dtime: undefined, legs: [
      { amount: "40.00", text: "Leg one", counterparty: SUPPLIER }, { amount: "60.00", text: "Leg two", counterparty: SUPPLIER },
    ] }], "2026-03-10", "2026-03-10", [debit]);
    const mcp = () => env.importOnce(env.lhvOf(PERIOD_10_11, debit), PERIOD_10_11);
    if (order === "camt first") {
      expect((await env.importOnce(camt())).created).toBe(2);
      const second = await mcp();
      expect(second.created).toBe(0);
      expect(second.skipped).toEqual([expect.objectContaining({ skip_code: "cross_source_balance_gate" })]);
    } else {
      expect((await mcp()).created).toBe(1);
      const second = await env.importOnce(camt());
      expect(second.created).toBe(0);
      expect(second.skipped.every(row => row.skip_code === "camt_split_entry_day")).toBe(true);
    }
    expect(env.ledger.reduce((sum, row) => sum + Number(row.amount), 0)).toBe(100);
  });
});

describe("dates differ between the sources", () => {
  const late: CrossSourceMovement = { id: 951, dtime: "2026-03-10T22:30:00Z", amount: -15, text: "Synthetic late payment", counterparty: SUPPLIER };
  const camtWithBookingDtTm = (env: ReturnType<typeof setup>, bookingDtTm: string) => {
    const input = env.camtFor([{ ...movementAsCamtEntry(late), date: "2026-03-10", dtime: undefined }], "2026-03-10", "2026-03-11", [late]);
    const xml = Buffer.from(input.slice("base64:".length), "base64").toString("utf8")
      .replace("<BookgDt><Dt>2026-03-10</Dt></BookgDt>", `<BookgDt><DtTm>${bookingDtTm}</DtTm></BookgDt>`);
    expect(xml).toContain(`<BookgDt><DtTm>${bookingDtTm}</DtTm></BookgDt>`);
    return `base64:${Buffer.from(xml).toString("base64")}`;
  };

  it.each(["camt first", "mcp first"])("a CAMT booking DtTm whose Tallinn day differs from its written date is held, so the movement is booked once (%s)", async (order) => {
    const env = setup();
    const camt = camtWithBookingDtTm(env, "2026-03-10T22:30:00Z");
    const mcp = () => env.importOnce(env.lhvOf(PERIOD_10_11, late), PERIOD_10_11);
    const first = order === "camt first" ? await env.importOnce(camt) : await mcp();
    const second = order === "camt first" ? await mcp() : await env.importOnce(camt);
    const camtOutcome = order === "camt first" ? first : second;
    expect(camtOutcome.created).toBe(0);
    expect(camtOutcome.skipped).toEqual([expect.objectContaining({ skip_code: "camt_booking_date_mismatch" })]);
    expect(env.ledger).toHaveLength(1);
    expect(env.ledger[0]!.date).toBe("2026-03-11");
  });

  it("a CAMT booking DtTm on its written day, or with no offset, is imported as before", () => {
    const env = setup();
    const parse = (input: string) => {
      const parsed = preflightCamt053Xml(Buffer.from(input.slice("base64:".length), "base64").toString("utf8"));
      if (!parsed.ok) throw new Error("fixture");
      return parsed.value.entries[0]!;
    };
    const sameDay = parse(camtWithBookingDtTm(env, "2026-03-10T08:00:00Z"));
    expect(sameDay.booking_date_mismatch).toBeUndefined();
    expect(sameDay.hold).toBeUndefined();
    const local = parse(camtWithBookingDtTm(env, "2026-03-10T23:30:00"));
    expect(local.booking_date_mismatch).toBeUndefined();
    expect(local.hold).toBeUndefined();
    // An impossible booking time is refused by the parser before any check.
    expect(preflightCamt053Xml(Buffer.from(camtWithBookingDtTm(env, "2026-03-10T25:30:00+02:00").slice("base64:".length), "base64").toString("utf8")).ok).toBe(false);
  });

  it.each(["camt first", "mcp first"])("a CAMT row without a settlement time, dated a day before the MCP row, is booked once (%s)", async (order) => {
    const env = setup();
    // BookgDt 2026-03-10, no ValDt; the LHV MCP dates it 2026-03-11 (Tallinn).
    const camt = () => env.camtFor([{ ...movementAsCamtEntry(late), date: "2026-03-10", dtime: undefined }], "2026-03-10", "2026-03-11", [late]);
    const mcp = () => env.importOnce(env.lhvOf(PERIOD_10_11, late), PERIOD_10_11);
    const first = order === "camt first" ? await env.importOnce(camt()) : await mcp();
    expect(first.created).toBe(1);
    const second = order === "camt first" ? await mcp() : await env.importOnce(camt());
    expect(second.created).toBe(0);
    expect(second.skipped).toEqual([expect.objectContaining({ skip_code: "cross_source_balance_gate" })]);
    expect(env.ledger).toHaveLength(1);
  });

  it("a booking-to-settlement gap of several days is still caught", async () => {
    const env = setup();
    const slow: CrossSourceMovement = { id: 981, dtime: "2026-03-14T09:00:00Z", amount: -42, text: "Synthetic slow payment", counterparty: SUPPLIER };
    await env.importOnce(env.camtFor([{ ...movementAsCamtEntry(slow), date: "2026-03-10", dtime: undefined }], "2026-03-10", "2026-03-14", [slow]));
    const period = { from: "2026-03-10", to: "2026-03-14" };
    const mcp = await env.importOnce(env.lhvOf(period, slow), period);
    expect(mcp.created).toBe(0);
    expect(mcp.skipped).toEqual([expect.objectContaining({ skip_code: "cross_source_balance_gate" })]);
    expect(env.ledger).toHaveLength(1);
  });
});

describe("journal coverage across sources", () => {
  it("BANK:LHVT42/43 labels of CAMT legs never consume them for MCP rows 42/43; the €100 MCP row is not created", async () => {
    const env = setup();
    const entry = movementAsCamtEntry({ ...M2, id: 44, amount: -100, dtime: "2026-03-10T09:00:00Z" });
    // A CAMT €100 entry split into €40 and €60 legs whose own AcctSvcrRefs read LHVT42 / LHVT43.
    await env.importOnce(env.camtFor([{ ...entry, legs: [
      { amount: "40.00", text: "Leg one", counterparty: SUPPLIER, ref: "LHVT42" },
      { amount: "60.00", text: "Leg two", counterparty: SUPPLIER, ref: "LHVT43" },
    ] }], DAY_10.from, DAY_10.to));
    expect(env.ledger).toHaveLength(2);
    const registration = (id: number, operationsId: number, label: string, amount: number) => ({
      id, effective_date: DAY_10.from, registered: true, is_deleted: false, operation_type: "TRANSACTION", operations_id: operationsId,
      document_number: label,
      postings: [
        { accounts_id: 1020, accounts_dimensions_id: DIMENSION, type: "C", amount, base_amount: amount, cl_currencies_id: "EUR", is_deleted: false },
        { accounts_id: 5000, accounts_dimensions_id: null, type: "D", amount, base_amount: amount, cl_currencies_id: "EUR", is_deleted: false },
      ],
    });
    for (const row of env.ledger) row.status = "CONFIRMED";
    env.api.journals.listAllWithPostings.mockResolvedValue([registration(801, 9001, "BANK:LHVT42", 40), registration(802, 9002, "BANK:LHVT43", 60)]);
    const unrelated = (id: number, amount: number, text: string): CrossSourceMovement =>
      ({ id, dtime: `2026-03-10T1${id - 40}:00:00Z`, amount, text, counterparty: BUYER });
    const mcp = await env.importOnce(env.lhvOf(DAY_10,
      unrelated(42, -40, "Other forty"), unrelated(43, -60, "Other sixty"),
      { ...M2, id: 44, amount: -100, dtime: "2026-03-10T09:00:00Z", counterparty: SUPPLIER }), DAY_10);
    expect(mcp.created).toBe(0);
    expect(mcp.skipped.every(row => !row.duplicate_transaction_ids.some(id => id === 9001 || id === 9002) || isReview(row))).toBe(true);
    expect(mcp.skipped.every(isReview)).toBe(true);
    expect(env.ledger).toHaveLength(2);
  });

  it("residual risk: ref-less split legs and two unrelated MCP rows of their amounts; the reviews show what the balance cannot", async () => {
    const env = setup();
    const alice = { name: "Synthetic Alice" };
    const original: CrossSourceMovement = { id: 901, dtime: "2026-03-10T09:00:00Z", amount: -100, text: "Original hundred", counterparty: { name: alice.name, iban: "" } };
    // A CAMT €100 debit split into €40 and €60 legs to Alice: no AcctSvcrRef, no IBAN.
    await env.importOnce(env.camtFor([{ date: DAY_10.from, dtime: "2026-03-10T09:00:00Z", amount: "100.00", direction: "DBIT", ref: "", legs: [
      { amount: "40.00", text: "Leg one", counterparty: alice },
      { amount: "60.00", text: "Leg two", counterparty: alice },
    ] }], DAY_10.from, DAY_10.to, [original]));
    expect(env.ledger).toHaveLength(2);
    const registration = (id: number, operationsId: number, amount: number) => ({
      id, effective_date: DAY_10.from, registered: true, is_deleted: false, operation_type: "TRANSACTION", operations_id: operationsId,
      document_number: null,
      postings: [
        { accounts_id: 1020, accounts_dimensions_id: DIMENSION, type: "C", amount, base_amount: amount, cl_currencies_id: "EUR", is_deleted: false },
        { accounts_id: 5000, accounts_dimensions_id: null, type: "D", amount, base_amount: amount, cl_currencies_id: "EUR", is_deleted: false },
      ],
    });
    for (const row of env.ledger) row.status = "CONFIRMED";
    env.api.journals.listAllWithPostings.mockResolvedValue([registration(801, 9001, 40), registration(802, 9002, 60)]);
    const toAlice = (id: number, amount: number, text: string, dtime: string): LhvFixtureRow =>
      ({ id, dtime, amount, description: text, counterparty: { name: alice.name } });
    env.record([
      { id: 902, dtime: "2026-03-10T12:00:00Z", amount: -40, text: "Other forty" },
      { id: 903, dtime: "2026-03-10T13:00:00Z", amount: -60, text: "Other sixty" },
    ]);
    const mcp = await env.importOnce(env.lhvRows([
      toAlice(901, -100, "Original hundred", "2026-03-10T09:00:00Z"),
      toAlice(902, -40, "Other forty", "2026-03-10T12:00:00Z"),
      toAlice(903, -60, "Other sixty", "2026-03-10T13:00:00Z"),
    ], DAY_10), DAY_10);
    // The €40 and €60 rows look like the stored legs (amount, name): review,
    // never skipped as booked. The €100 row matches nothing; the books plus it
    // equal the closing balance because the two reviewed rows are missing by
    // the same total, so it is created: the documented residual risk.
    expect(mcp.skipped.map(row => row.amount).sort()).toEqual([40, 60]);
    expect(mcp.skipped.every(isReview)).toBe(true);
    expect(mcp.created).toBe(1);
  });
});

describe("an unproved LHV row next to a booked row of its date, amount and direction (live 2026-12-14 shape)", () => {
  // Books imported earlier from CAMT files without settlement times: broker
  // receipts whose stored ref_number is the CAMT EndToEndId (old marker, no
  // payment-reference flag), still PROJECT. LHV MCP sends no reference for
  // them, so the exact match cannot prove them.
  const BROKER = { name: "Synthetic Broker AS", iban: "DE11500000000000000001" };
  const receipt = (id: number, amount: number, text: string): CrossSourceMovement =>
    ({ id, dtime: "2026-12-07T10:00:00Z", amount, text, counterparty: BROKER });
  const r1300 = receipt(1301, 1300, "WL-SYNTH1300");
  const r50 = receipt(1302, 50, "WL-SYNTH0050");
  const fresh: CrossSourceMovement[] = [
    { id: 1401, dtime: "2026-12-09T18:00:00Z", amount: 4031.08, text: "Synthetic loan back", counterparty: BUYER },
    { id: 1402, dtime: "2026-12-09T18:10:00Z", amount: -2071.14, text: "Synthetic tax", counterparty: SUPPLIER },
    { id: 1403, dtime: "2026-12-09T18:20:00Z", amount: -2400, text: "Synthetic dividend", counterparty: SUPPLIER },
  ];
  const PERIOD = { from: "2026-12-01", to: "2026-12-10" };
  const camtWithEndToEndIds = (env: ReturnType<typeof setup>, movements: CrossSourceMovement[]) => env.camtFor(movements.map(movement => {
    const entry = { ...movementAsCamtEntry(movement), dtime: undefined };
    return { ...entry, legs: [{ amount: entry.amount, text: movement.text, counterparty: BROKER, ref: entry.ref, endToEndId: `HX${movement.id}E2E` }] };
  }), "2026-12-01", "2026-12-07", movements);

  it("holds both LHV rows as possible duplicates and creates only the missing movements when the balance reconciles", async () => {
    const env = setup();
    expect((await env.importOnce(camtWithEndToEndIds(env, [r1300, r50]))).created).toBe(2);
    expect(env.ledger.map(row => [row.ref_number, row.status])).toEqual([["HX1301E2E", "PROJECT"], ["HX1302E2E", "PROJECT"]]);
    const mcp = await env.importOnce(env.lhvOf(PERIOD, r1300, r50, ...fresh), PERIOD);
    const held = mcp.skipped.filter(row => row.skip_code === "cross_source_possible_duplicate");
    expect(held.map(row => [row.amount, row.duplicate_transaction_ids])).toEqual([[1300, [9001]], [50, [9002]]]);
    expect(mcp.created).toBe(3);
    expect(env.ledger.slice(2).map(row => row.amount)).toEqual([4031.08, 2071.14, 2400]);
  });

  it("holds them even when a missing movement of the same total would make the balance reconcile with the replays", async () => {
    const env = setup();
    await env.importOnce(camtWithEndToEndIds(env, [r1300, r50]));
    // The books never got an earlier +1350 receipt: creating both replays
    // would close the balance exactly and book 1350 twice.
    env.record([{ id: 1299, dtime: "2026-11-20T10:00:00Z", amount: 1350, text: "Synthetic earlier receipt" }]);
    const mcp = await env.importOnce(env.lhvOf(PERIOD, r1300, r50), PERIOD);
    expect(mcp.created).toBe(0);
    expect(mcp.skipped.map(row => row.skip_code)).toEqual(["cross_source_possible_duplicate", "cross_source_possible_duplicate"]);
    expect(env.ledger).toHaveLength(2);
  });

  it("two identical LHV rows next to one booked row: both agree with it by identity, so both are held (R1-L1)", async () => {
    const env = setup();
    await env.importOnce(camtWithEndToEndIds(env, [r50]));
    const twin = receipt(1303, 50, "WL-SYNTH0050");
    const mcp = await env.importOnce(env.lhvOf(PERIOD, r50, twin), PERIOD);
    expect(mcp.skipped).toEqual([
      expect.objectContaining({ amount: 50, skip_code: "cross_source_possible_duplicate", duplicate_transaction_ids: [9001] }),
      expect.objectContaining({ amount: 50, skip_code: "cross_source_possible_duplicate", duplicate_transaction_ids: [9001] }),
    ]);
    expect(mcp.created).toBe(0);
  });

  it("a confirmed row whose registration journal books the movement is not raised for review; a journal-only booking still is", async () => {
    const env = setup();
    const r500: CrossSourceMovement = { ...receipt(1304, 500, "WL-SYNTH0500"), dtime: "2026-12-01T10:00:00Z" };
    const lux: CrossSourceMovement = { id: 1305, dtime: "2026-12-01T12:00:00Z", amount: -14.4, text: "Synthetic bus ticket", counterparty: SUPPLIER };
    await env.importOnce(camtWithEndToEndIds(env, [r500, r1300]));
    env.record([lux]);
    env.ledger[0]!.status = "CONFIRMED";
    const bankPosting = (type: "D" | "C", amount: number) =>
      ({ accounts_id: 1020, accounts_dimensions_id: DIMENSION, type, amount, base_amount: amount, cl_currencies_id: "EUR", is_deleted: false });
    env.api.journals.listAllWithPostings.mockResolvedValue([
      // The registration journal of the confirmed 500.00 receipt (live: 30110919 for tx 14574503).
      { id: 801, effective_date: "2026-12-01", registered: true, is_deleted: false, operation_type: "TRANSACTION", operations_id: 9001, document_number: null, postings: [bankPosting("D", 500)] },
      // A bank movement booked only as a journal (live: 30110931 Lux Express 14.40).
      { id: 802, effective_date: "2026-12-01", registered: true, is_deleted: false, operation_type: "ENTRY", operations_id: null, document_number: "BANK:SYNTH1305", postings: [bankPosting("C", 14.4)] },
    ]);
    const dry = await env.dryRun(env.lhvOf(PERIOD, r500, r1300, lux), PERIOD);
    const result = dry.payload.result;
    const [booked, draft, journalOnly] = result.execution.skipped;
    expect(booked).toMatchObject({ amount: 500, skip_code: "cross_source_ambiguous", duplicate_transaction_ids: [9001], journal_ids: [801] });
    expect(booked!.review_code).toBeUndefined();
    expect(booked!.reason).toContain("journal 801");
    // The draft (no registration journal) is still held as a possible duplicate.
    expect(draft).toMatchObject({ amount: 1300, skip_code: "cross_source_possible_duplicate", duplicate_transaction_ids: [9002] });
    expect(journalOnly).toMatchObject({ amount: 14.4, review_code: "camt_journal_posting_review", journal_ids: [802] });
    const reviewed = (result.workflow.needs_review as Array<Record<string, unknown>>).map(item => [item.code, item.amount]);
    expect(reviewed).toEqual([["camt_journal_review", 14.4], ["camt_held_row", 1300]]);
  });

  it("a confirmed row whose registration journal books the other direction stays a possible duplicate", async () => {
    const env = setup();
    const r500: CrossSourceMovement = { ...receipt(1304, 500, "WL-SYNTH0500"), dtime: "2026-12-01T10:00:00Z" };
    await env.importOnce(camtWithEndToEndIds(env, [r500]));
    env.ledger[0]!.status = "CONFIRMED";
    env.api.journals.listAllWithPostings.mockResolvedValue([
      { id: 801, effective_date: "2026-12-01", registered: true, is_deleted: false, operation_type: "TRANSACTION", operations_id: 9001, document_number: null,
        postings: [{ accounts_id: 1020, accounts_dimensions_id: DIMENSION, type: "C", amount: 500, base_amount: 500, cl_currencies_id: "EUR", is_deleted: false }] },
    ]);
    const mcp = await env.importOnce(env.lhvOf(PERIOD, r500), PERIOD);
    expect(mcp.skipped).toEqual([expect.objectContaining({ skip_code: "cross_source_possible_duplicate", duplicate_transaction_ids: [9001] })]);
  });

  it("a same-day row of the opposite direction or another amount does not hold the LHV row", async () => {
    const env = setup();
    // Signed direction tags (a Wise-style tag here): an unsigned row could be either direction.
    env.land({ accounts_dimensions_id: DIMENSION, date: "2026-12-09", amount: 2400, cl_currencies_id: "EUR", description: "WISE:SYNTH-IN Hand entry [source_direction=IN]" });
    env.land({ accounts_dimensions_id: DIMENSION, date: "2026-12-09", amount: 2071.15, cl_currencies_id: "EUR", description: "WISE:SYNTH-OUT Hand entry [source_direction=OUT]" });
    env.record([{ id: 1398, dtime: "2026-12-09T08:00:00Z", amount: 2400, text: "Hand" }, { id: 1399, dtime: "2026-12-09T08:01:00Z", amount: -2071.15, text: "Hand" }]);
    const mcp = await env.importOnce(env.lhvOf(PERIOD, ...fresh), PERIOD);
    expect(mcp.skipped.filter(row => row.skip_code === "cross_source_possible_duplicate")).toEqual([]);
  });
});

describe("possible duplicates are absorbed by identity (review R1-L1, R1-L2)", () => {
  const BROKER = { name: "Synthetic Broker AS", iban: "DE11500000000000000001" };
  const PERIOD = { from: "2026-12-01", to: "2026-12-10" };
  const r500: CrossSourceMovement = { id: 1304, dtime: "2026-12-01T10:00:00Z", amount: 500, text: "WL-SYNTH0500", counterparty: BROKER };

  /** A confirmed CAMT row of r500 (transaction 9001) with its registration journal 801. */
  async function bookedBrokerReceipt() {
    const env = setup();
    const camt = env.camtFor([r500].map(movement => {
      const entry = { ...movementAsCamtEntry(movement), dtime: undefined };
      return { ...entry, legs: [{ amount: entry.amount, text: movement.text, counterparty: BROKER, ref: entry.ref, endToEndId: `HX${movement.id}E2E` }] };
    }), "2026-12-01", "2026-12-07", [r500]);
    expect((await env.importOnce(camt)).created).toBe(1);
    env.ledger[0]!.status = "CONFIRMED";
    env.api.journals.listAllWithPostings.mockResolvedValue([
      { id: 801, effective_date: "2026-12-01", registered: true, is_deleted: false, operation_type: "TRANSACTION", operations_id: 9001, document_number: null,
        postings: [{ accounts_id: 1020, accounts_dimensions_id: DIMENSION, type: "D", amount: 500, base_amount: 500, cl_currencies_id: "EUR", is_deleted: false }] },
    ]);
    return env;
  }

  it("a missing same-amount row listed before the booked twin is created; the twin is held, not the missing row", async () => {
    const env = await bookedBrokerReceipt();
    const missing: CrossSourceMovement = { id: 1303, dtime: "2026-12-01T08:00:00Z", amount: 500, text: "Synthetic other receipt", counterparty: BUYER };
    const out = await env.importOnce(env.lhvOf(PERIOD, missing, r500), PERIOD);
    expect(out.created).toBe(1);
    expect(env.ledger.map(row => String(row.description).split("\n")[0])).toEqual(["WL-SYNTH0500", "Synthetic other receipt"]);
    // Two statement rows carry the key: the twin is held for review, never quietly skipped.
    expect(out.skipped).toEqual([expect.objectContaining({ skip_code: "cross_source_possible_duplicate", duplicate_transaction_ids: [9001], counterparty: expect.stringContaining(BROKER.name) })]);
  });

  it("two same-amount rows neither of which agrees with the booked row by identity: both held", async () => {
    const env = await bookedBrokerReceipt();
    const a: CrossSourceMovement = { id: 1303, dtime: "2026-12-01T08:00:00Z", amount: 500, text: "Synthetic other receipt", counterparty: BUYER };
    const b: CrossSourceMovement = { id: 1305, dtime: "2026-12-01T12:00:00Z", amount: 500, text: "Synthetic third receipt", counterparty: SUPPLIER };
    const out = await env.importOnce(env.lhvOf(PERIOD, a, b), PERIOD);
    expect(out.created).toBe(0);
    expect(out.skipped).toHaveLength(2);
    expect(out.skipped.every(row => row.skip_code === "cross_source_possible_duplicate")).toBe(true);
  });

  it("the only row of its key that agrees with the confirmed row is skipped quietly and names the source", async () => {
    const env = await bookedBrokerReceipt();
    const out = await env.importOnce(env.lhvOf(PERIOD, r500), PERIOD);
    expect(out.created).toBe(0);
    expect(out.skipped).toEqual([expect.objectContaining({ skip_code: "cross_source_ambiguous", duplicate_transaction_ids: [9001], journal_ids: [801] })]);
    expect(out.skipped[0]!.reason).toContain("from the other statement source");
  });

  it("the only row of its key that does not agree with the confirmed row is held, not skipped quietly", async () => {
    const env = await bookedBrokerReceipt();
    const other: CrossSourceMovement = { id: 1303, dtime: "2026-12-01T08:00:00Z", amount: 500, text: "Synthetic other receipt", counterparty: BUYER };
    const out = await env.importOnce(env.lhvOf(PERIOD, other), PERIOD);
    expect(out.created).toBe(0);
    expect(out.skipped).toEqual([expect.objectContaining({ skip_code: "cross_source_possible_duplicate", duplicate_transaction_ids: [9001] })]);
  });

  it("a quiet skip is listed for review and named in the compact balance warning when the closing balance does not reconcile (R1-B4, R1-L7)", async () => {
    const env = await bookedBrokerReceipt();
    // The books never got an earlier receipt: the closing balance differs.
    env.record([{ id: 1299, dtime: "2026-11-20T10:00:00Z", amount: 75, text: "Synthetic earlier receipt" }]);
    const input = env.lhvOf(PERIOD, r500);
    const dry = await env.dryRun(input, PERIOD);
    expect(dry.payload.result.execution.skipped).toEqual([expect.objectContaining({ skip_code: "cross_source_ambiguous", quiet_cross_source: true })]);
    const reviewed = (dry.payload.result.workflow.needs_review as Array<Record<string, unknown>>).map(item => [item.code, item.skip_code, item.amount]);
    expect(reviewed).toEqual([["camt_held_row", "cross_source_ambiguous", 500]]);
    const compact = await runWithToolProfile("guided", () => env.call({ mode: "dry_run", file_path: input, accounts_dimensions_id: DIMENSION, statement_period: PERIOD }));
    expect(compact.text).toMatch(/"code":"closing_balance","message":"[^"]*2026-12-01 500\.00 \(transaction 9001\)/);
  });

  it("a quiet skip over a confirmed row without a statement marker says so (R1-L5)", async () => {
    const env = setup();
    env.land({ accounts_dimensions_id: DIMENSION, date: "2026-12-01", amount: 500, cl_currencies_id: "EUR", description: "Broker payout by hand",
      bank_account_name: BROKER.name });
    env.ledger[0]!.status = "CONFIRMED";
    env.record([r500]);
    env.api.journals.listAllWithPostings.mockResolvedValue([
      { id: 801, effective_date: "2026-12-01", registered: true, is_deleted: false, operation_type: "TRANSACTION", operations_id: 9001, document_number: null,
        postings: [{ accounts_id: 1020, accounts_dimensions_id: DIMENSION, type: "D", amount: 500, base_amount: 500, cl_currencies_id: "EUR", is_deleted: false }] },
    ]);
    const out = await env.importOnce(env.lhvRows([movementAsLhvRow(r500)], PERIOD), PERIOD);
    expect(out.created).toBe(0);
    expect(out.skipped).toEqual([expect.objectContaining({ skip_code: "cross_source_ambiguous", duplicate_transaction_ids: [9001] })]);
    expect(out.skipped[0]!.reason).toContain("entered without a statement marker");
  });

  it("a row another entry's key ambiguity names holds every entry of its key (fail closed, R2-L1)", async () => {
    const env = await bookedBrokerReceipt();
    // The twin carries the reference the CAMT row stored (key ambiguity; another counterparty name, so the
    // stored EndToEndId proves nothing), and a second, genuinely missing 500 receipt.
    const twin = { ...r500, reference: "HX1304E2E", counterparty: { ...BROKER, name: "Synthetic Broker Ltd" } };
    const missing: CrossSourceMovement = { id: 1306, dtime: "2026-12-01T14:00:00Z", amount: 500, text: "Synthetic other receipt", counterparty: BUYER };
    const out = await env.importOnce(env.lhvOf(PERIOD, twin, missing), PERIOD);
    expect(out.created).toBe(0);
    expect(env.ledger).toHaveLength(1);
    expect(out.skipped.map(row => [row.skip_code, row.duplicate_transaction_ids])).toEqual([
      ["cross_source_ambiguous", [9001]],
      ["cross_source_possible_duplicate", [9001]],
    ]);
    expect(out.skipped[0]!.journal_ids).toBeUndefined();
  });
});

describe("pre-write re-check and pending writes (§3.6, §3.10)", () => {
  it("two handles previewed on an empty ledger: executed one after the other, the second creates nothing", async () => {
    const env = setup();
    const camt = env.camtFor([movementAsCamtEntry(M1)], DAY_10.from, DAY_10.to, [M1]);
    const lhv = env.lhvOf(DAY_10, M1);
    const camtDry = await env.dryRun(camt);
    const lhvDry = await env.dryRun(lhv, DAY_10);
    expect(camtDry.payload.result.created_count).toBe(1);
    expect(lhvDry.payload.result.created_count).toBe(1);
    const first = await env.execute(camt, undefined, camtDry.payload.result.plan_handle!);
    expect(first.payload.result.created_count).toBe(1);
    const second = await env.execute(lhv, DAY_10, lhvDry.payload.result.plan_handle!);
    expect(second.isError).toBe(true);
    expect(second.payload.result.category).toBe("plan_drift");
    expect(env.ledger).toHaveLength(1);
  });

  it.each([false, true])("a row of the other source appearing under the lock stops execution (after close: %s)", async afterClose => {
    const env = setup();
    const lhv = env.lhvOf(DAY_10, M1);
    const dry = await env.dryRun(lhv, DAY_10);
    // The CAMT copy of the same movement lands while this run is in flight:
    // the execute-time projection and its balance gate (two reads) still see
    // the empty ledger, the re-read under the lock sees the row.
    const other = setup();
    await other.importOnce(other.camtOf(M1));
    const landed = afterClose
      ? { ...other.ledger[0]!, date: PERIOD_10_11.to, description: "Later booking" }
      : other.ledger[0]!;
    let reads = 0;
    env.api.transactions.listAll.mockImplementation(async () => (reads++ < 2 ? [] : [
      { ...landed, bank_ref_number: null, bank_account_no: null, type: "C" },
    ]));
    const executed = await env.execute(lhv, DAY_10, dry.payload.result.plan_handle!);
    expect(env.api.transactions.create).not.toHaveBeenCalled();
    expect(executed.payload.result.execution.execution_report!.stop_reason).toMatchObject({ category: "plan_drift", code: "changed_since_preview" });
  });

  it("a row that no source matches but that changes the balance between preview and write stops the run (balance gate under the lock)", async () => {
    const env = setup();
    const lhv = env.lhvOf(DAY_10, M1, M2);
    const dry = await env.dryRun(lhv, DAY_10);
    expect(dry.payload.result.created_count).toBe(2);
    // A hand-made row lands after the execute-time projection and its balance
    // gate (two reads), before the first write.
    let reads = 0;
    const hand = { id: 501, accounts_dimensions_id: DIMENSION, date: "2026-03-10", amount: 5, cl_currencies_id: "EUR",
      description: "Hand entry\n[source_direction=CRDT]", status: "PROJECT", is_deleted: false, type: "C" };
    env.api.transactions.listAll.mockImplementation(async () => (reads++ < 2 ? [] : [hand, ...env.ledger.map(row => ({ ...row, type: "C" }))]));
    const executed = await env.execute(lhv, DAY_10, dry.payload.result.plan_handle!);
    expect(env.api.transactions.create).not.toHaveBeenCalled();
    expect(executed.payload.result.execution.execution_report!.stop_reason).toMatchObject({ category: "plan_drift", code: "cross_source_balance_gate" });
  });

  it("a draft of the account confirmed while the run reads the books is counted once, not twice (owner run 2026-12-17, O-S2)", async () => {
    const env = setup();
    // An earlier outgoing 30.00 draft of the account, in the books and on the bank's record.
    env.record([{ id: 299, dtime: "2026-03-05T10:00:00Z", amount: -30, text: "Synthetic utility" }]);
    const draftId = env.land({ accounts_dimensions_id: DIMENSION, date: "2026-03-05", amount: 30, cl_currencies_id: "EUR",
      description: "Synthetic utility\n[e-arveldaja-mcp:camt dir=DBIT sig=abc123abc123abcd]" });
    const lhv = env.lhvOf(DAY_10, M1, M2);
    const dry = await env.dryRun(lhv, DAY_10);
    expect(dry.payload.result.created_count).toBe(2);
    // Someone confirms the draft: the journal list already has its registration
    // journal while the transaction list still reads it as a draft.
    env.api.journals.listAllWithPostings.mockResolvedValue([{
      id: 7001, operation_type: "TRANSACTION", operations_id: draftId, registered: true, is_deleted: false, effective_date: "2026-03-05",
      title: "Tasumine", clients_id: null,
      postings: [
        { accounts_id: 1020, accounts_dimensions_id: DIMENSION, type: "C", amount: 30, base_amount: 30, is_deleted: false },
        { accounts_id: 5000, accounts_dimensions_id: null, type: "D", amount: 30, base_amount: 30, is_deleted: false },
      ],
    }]);
    const executed = await env.execute(lhv, DAY_10, dry.payload.result.plan_handle!);
    expect(executed.isError).toBe(false);
    expect(executed.payload.result.created_count).toBe(2);
    expect(executed.payload.result.execution.execution_report!.status).toBe("completed");
  });

  it("a run stopped part-way names the rows it did not write, the reason, and a fresh preview as the next step (owner run 2026-12-17, O-S3)", async () => {
    const env = setup();
    const lhv = env.lhvOf(DAY_10, M1, M2);
    const dry = await env.dryRun(lhv, DAY_10);
    expect(dry.payload.result.created_count).toBe(2);
    // After the first write a hand-made +5.00 row lands: the balance no longer reconciles before the second.
    const create = env.api.transactions.create.getMockImplementation() as (payload: Record<string, unknown>) => Promise<unknown>;
    env.api.transactions.create.mockImplementationOnce(async (payload: Record<string, unknown>) => {
      const answer = await create(payload);
      env.land({ accounts_dimensions_id: DIMENSION, date: "2026-03-09", amount: 5, cl_currencies_id: "EUR",
        description: "Hand entry\n[e-arveldaja-mcp:camt dir=CRDT sig=abc123abc123abcd]" });
      return answer;
    });
    // Default (compact) detail, as the owner ran it.
    const executed = await env.call({ mode: "execute", file_path: lhv, accounts_dimensions_id: DIMENSION, statement_period: DAY_10,
      plan_handle: dry.payload.result.plan_handle! });
    const result = executed.payload.result;
    expect(result.created_count).toBe(1);
    expect(result.execution.execution_report!.status).toBe("partial_execution");
    // error_count and errors[] agree; each unwritten row says why.
    expect(result.error_count).toBe(1);
    const errors = result.execution.errors as unknown as Array<Record<string, unknown>>;
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ date: "2026-03-10", amount: 100, direction: "CRDT", status: "failed", code: "cross_source_balance_gate" });
    expect(String(errors[0]!.reason)).toMatch(/The balance does not reconcile/);
    const review = (result.workflow.needs_review as Array<Record<string, unknown>>).filter(item => item.code === "camt_row_not_written");
    expect(review.map(item => [item.amount, item.code])).toEqual([[100, "camt_row_not_written"]]);
    expect(result.workflow.summary).toMatch(/1 command\(s\) incomplete: 1 not created .*cross_source_balance_gate/);
    // Never "done": the next step is a fresh dry run with the same statement arguments.
    expect(result.workflow.recommended_next_action).toMatchObject({
      kind: "tool_call", tool: "process_camt053",
      args: { mode: "dry_run", accounts_dimensions_id: DIMENSION, statement_period: DAY_10 },
    });
    expect(result.workflow.recommended_next_action.args!.plan_handle).toBeUndefined();
  });

  it("each write is re-checked against the statement's dates, not a re-read of the whole ledger (owner run 2026-12-17, O-S4)", async () => {
    // Counts the list reads one execute requests: whole-ledger reads (no date
    // range) and reads limited to the statement's dates.
    const countReads = async (rows: number) => {
      const env = setup();
      const movements = Array.from({ length: rows }, (_, index): CrossSourceMovement =>
        ({ id: 700 + index, dtime: `2026-03-10T0${index}:00:00Z`, amount: -(10 + index), text: `Synthetic payment ${index}`, counterparty: SUPPLIER }));
      const lhv = env.lhvOf(DAY_10, ...movements);
      const dry = await env.dryRun(lhv, DAY_10);
      expect(dry.payload.result.created_count).toBe(rows);
      env.api.transactions.listAll.mockClear();
      env.api.journals.listAllWithPostings.mockClear();
      const executed = await env.execute(lhv, DAY_10, dry.payload.result.plan_handle!);
      expect(executed.payload.result.created_count).toBe(rows);
      const ranged = (call: unknown[]) => typeof (call[0] as { start_date?: unknown } | undefined)?.start_date === "string";
      const tx = env.api.transactions.listAll.mock.calls as unknown[][];
      const journals = env.api.journals.listAllWithPostings.mock.calls as unknown[][];
      return {
        whole: { transactions: tx.filter(call => !ranged(call)).length, journals: journals.filter(call => !ranged(call)).length },
        ranged: { transactions: tx.filter(ranged).length, journals: journals.filter(ranged).length },
      };
    };
    const two = await countReads(2);
    const five = await countReads(5);
    // Before (0.53.0): every write re-read the whole transaction and journal
    // lists (live: 22 + 40 pages per row, ~15 s): 2 rows -> 5 + 7 whole reads, 5 rows -> 8 + 13.
    // Now: the whole ledger is read once for the run (plus the closing-balance
    // check after it); each write reads only the statement's dates.
    expect(five.whole).toEqual(two.whole);
    expect(two.whole).toEqual({ transactions: 3, journals: 3 });
    expect(two.ranged).toEqual({ transactions: 2, journals: 2 });
    expect(five.ranged).toEqual({ transactions: 5, journals: 5 });
  });

  describe("a write that needs the balance to rule out a replay re-reads the whole ledger first (Astra high B2)", () => {
    // 10–11 March opens at €100 (the bank's 30 January receipt), pays €24.50
    // and receives €100, closing at €175.50. The receipt is already booked from
    // a CAMT file dated 11 March (#9001). The January receipt is missing from
    // the books at the preview, so the closing balance reconciles with a second
    // receipt; it becomes visible after the first create, outside the ±35-day window.
    const prior: CrossSourceMovement = { ...M2, id: 342, dtime: "2026-01-30T12:00:00Z", text: "January subscription" };
    const B: CrossSourceMovement = { ...M2, dtime: "2026-03-10T21:59:30Z" };
    const ranged = (call: unknown[]) => typeof (call[0] as { start_date?: unknown } | undefined)?.start_date === "string";
    const prepare = async () => {
      const env = setup();
      const other = setup();
      await other.importOnce(other.camtOf({ ...B, dtime: "2026-03-11T00:00:05Z" }));
      resetPendingCamtWritesForTests();
      env.land(other.ledger[0]!);
      env.record([prior]);
      const statement = env.lhvOf(PERIOD_10_11, M1, B);
      const dry = await env.dryRun(statement, PERIOD_10_11);
      expect(dry.payload.result.created_count).toBe(2);
      return { env, statement, planHandle: dry.payload.result.plan_handle! };
    };
    const lateJanuaryRow = (amount = 100) => ({
      accounts_dimensions_id: DIMENSION, date: "2026-01-30", amount, cl_currencies_id: "EUR",
      description: "January subscription\n[e-arveldaja-mcp:camt dir=CRDT sig=abc123abc123abcd]",
    });

    it("a delayed PROJECT row from January stops the second create at the balance gate; the books then match the close", async () => {
      const { env, statement, planHandle } = await prepare();
      const create = env.api.transactions.create.getMockImplementation() as (payload: Record<string, unknown>) => Promise<unknown>;
      env.api.transactions.create.mockImplementationOnce(async (payload: Record<string, unknown>) => {
        const answer = await create(payload);
        env.land(lateJanuaryRow());
        return answer;
      });
      env.api.transactions.listAll.mockClear();
      const result = (await env.execute(statement, PERIOD_10_11, planHandle)).payload.result;
      expect(result.created_count).toBe(1);
      expect(env.ledger.map(row => [row.id, row.date, row.amount])).toEqual([[9001, "2026-03-11", 100], [9002, "2026-03-10", 24.5], [9003, "2026-01-30", 100]]);
      const errors = result.execution.errors as unknown as Array<Record<string, unknown>>;
      expect(errors.map(row => [row.amount, row.status, row.code])).toEqual([[100, "failed", "cross_source_balance_gate"]]);
      expect(result.statement_balance_check).toMatchObject({ difference: 0, within_tolerance: true });
      // The first (clean) write re-read only the window; the second also read the whole ledger.
      const tx = env.api.transactions.listAll.mock.calls as unknown[][];
      expect(tx.filter(ranged)).toHaveLength(2);
      expect(tx.filter(call => !ranged(call))).toHaveLength(4);
    });

    it("a delayed journal from January is seen the same way", async () => {
      const { env, statement, planHandle } = await prepare();
      let landed = false;
      env.api.journals.listAllWithPostings.mockImplementation(async () => landed ? [{
        id: 7101, operation_type: "ENTRY", registered: true, is_deleted: false, effective_date: "2026-01-30", title: "January receipt", clients_id: null,
        postings: [
          { accounts_id: 1020, accounts_dimensions_id: DIMENSION, type: "D", amount: 100, base_amount: 100, is_deleted: false },
          { accounts_id: 3000, accounts_dimensions_id: null, type: "C", amount: 100, base_amount: 100, is_deleted: false },
        ],
      }] : []);
      const create = env.api.transactions.create.getMockImplementation() as (payload: Record<string, unknown>) => Promise<unknown>;
      env.api.transactions.create.mockImplementationOnce(async (payload: Record<string, unknown>) => {
        const answer = await create(payload);
        landed = true;
        return answer;
      });
      const result = (await env.execute(statement, PERIOD_10_11, planHandle)).payload.result;
      expect(result.created_count).toBe(1);
      expect((result.execution.errors as unknown as Array<Record<string, unknown>>).map(row => [row.amount, row.code]))
        .toEqual([[100, "cross_source_balance_gate"]]);
    });

    it("a January row one cent off is a measured difference: the strict gate stops the create", async () => {
      const { env, statement, planHandle } = await prepare();
      const create = env.api.transactions.create.getMockImplementation() as (payload: Record<string, unknown>) => Promise<unknown>;
      env.api.transactions.create.mockImplementationOnce(async (payload: Record<string, unknown>) => {
        const answer = await create(payload);
        env.land(lateJanuaryRow(100.01));
        return answer;
      });
      const result = (await env.execute(statement, PERIOD_10_11, planHandle)).payload.result;
      expect(result.created_count).toBe(1);
      expect((result.execution.errors as unknown as Array<Record<string, unknown>>).map(row => row.code)).toEqual(["cross_source_balance_gate"]);
    });

    it.each([
      ["transactions", "ledger_reads_disagree"],
      ["journals", "ledger_reads_disagree"],
      ["none", "cross_source_balance_gate"],
    ] as const)("a record only the window read has seen is not dropped by a lagging whole re-read (astra r2 B2, whole read lags: %s)", async (lag, code) => {
      // The receipt is already booked from a CAMT file dated 11 March (#9001),
      // but the unfiltered lists lag: the preview and the run's first whole
      // read do not list it. The locked date-range read does; the whole
      // re-read before the create may miss it (or a journal) once more.
      const env = setup();
      const other = setup();
      await other.importOnce(other.camtOf({ ...B, dtime: "2026-03-11T00:00:05Z" }));
      resetPendingCamtWritesForTests();
      env.land(other.ledger[0]!);
      const real = env.api.transactions.listAll.getMockImplementation() as (filter?: { start_date?: string }) => Promise<unknown[]>;
      let windowRead = false;
      let hidden = false;
      env.api.transactions.listAll.mockImplementation(async (filter?: { start_date?: string }) => {
        if (filter?.start_date !== undefined) windowRead = true;
        else if (!windowRead || (lag === "transactions" && !hidden)) {
          hidden = windowRead;
          return [];
        }
        return real(filter);
      });
      // An unrelated journal of 5 March (no bank posting) that only the window read lists.
      env.api.journals.listAllWithPostings.mockImplementation(async (filter?: { start_date?: string }) =>
        lag === "journals" && filter?.start_date === undefined ? [] : [{
          id: 7201, operation_type: "ENTRY", registered: true, is_deleted: false, effective_date: "2026-03-05", title: "Accrual", clients_id: null,
          postings: [
            { accounts_id: 5000, accounts_dimensions_id: null, type: "D", amount: 10, base_amount: 10, is_deleted: false },
            { accounts_id: 2000, accounts_dimensions_id: null, type: "C", amount: 10, base_amount: 10, is_deleted: false },
          ],
        }]);
      const statement = env.lhvOf(PERIOD_10_11, B);
      const dry = await env.dryRun(statement, PERIOD_10_11);
      expect(dry.payload.result.created_count).toBe(1);
      const result = (await env.execute(statement, PERIOD_10_11, dry.payload.result.plan_handle!)).payload.result;
      expect(result.created_count).toBe(0);
      expect(env.ledger.map(row => row.id)).toEqual([9001]);
      // A whole read that misses a record the window read listed stops the
      // write (the lists disagree); one that lists it leaves it to the gate.
      expect((result.execution.errors as unknown as Array<Record<string, unknown>>).map(row => [row.amount, row.status, row.code]))
        .toEqual([[100, "failed", code]]);
    });

    it.each([true, false])("a lagging whole read that shows a draft as confirmed stops the run instead of hiding it (astra final B1, whole read lags: %s)", async stale => {
      // #9001 is back in PROJECT (its registration journal is gone). The
      // range read lists it as PROJECT; a lagging whole read still says CONFIRMED.
      const env = setup();
      const other = setup();
      await other.importOnce(other.camtOf({ ...B, dtime: "2026-03-11T00:00:05Z" }));
      resetPendingCamtWritesForTests();
      env.land(other.ledger[0]!);
      const real = env.api.transactions.listAll.getMockImplementation() as (filter?: { start_date?: string }) => Promise<Array<Record<string, unknown>>>;
      let windowRead = false;
      env.api.transactions.listAll.mockImplementation(async (filter?: { start_date?: string }) => {
        if (filter?.start_date !== undefined) windowRead = true;
        const lag = filter?.start_date === undefined && (!windowRead || stale);
        return (await real(filter)).map(row => row.id === 9001 && lag ? { ...row, status: "CONFIRMED" } : row);
      });
      const statement = env.lhvOf(PERIOD_10_11, B);
      const dry = await env.dryRun(statement, PERIOD_10_11);
      expect(dry.payload.result.created_count).toBe(1);
      const result = (await env.execute(statement, PERIOD_10_11, dry.payload.result.plan_handle!)).payload.result;
      expect(result.created_count).toBe(0);
      expect(env.ledger.map(row => row.id)).toEqual([9001]);
      // A whole read that agrees ends in the duplicate hold, a disagreeing one in the stop.
      if (stale) {
        expect((result.execution.errors as unknown as Array<Record<string, unknown>>).map(row => row.code)).toEqual(["ledger_reads_disagree"]);
      }
    });

    it("near-neighbour: without a residual row of either movement both rows are created and no whole re-read is made", async () => {
      const clean = setup();
      const lhv = clean.lhvOf(PERIOD_10_11, M1, B);
      const cleanDry = await clean.dryRun(lhv, PERIOD_10_11);
      clean.api.transactions.listAll.mockClear();
      const executed = await clean.execute(lhv, PERIOD_10_11, cleanDry.payload.result.plan_handle!);
      expect(executed.payload.result.created_count).toBe(2);
      // No residual row of either movement: every write re-read only the window.
      const tx = clean.api.transactions.listAll.mock.calls as unknown[][];
      expect(tx.filter(ranged)).toHaveLength(2);
      expect(tx.filter(call => !ranged(call))).toHaveLength(3);
    });
  });

  describe("what happened to each command is stated apart (Astra high N3)", () => {
    it("a create whose answer is lost is an unknown outcome and its sibling not attempted, never 'not written'; the no-id hold stays after the row is listed", async () => {
      const env = setup();
      const statement = env.lhvOf(DAY_10, M1, M2);
      env.api.transactions.create.mockImplementationOnce(async (payload: Record<string, unknown>) => {
        env.land(payload);
        throw new Error("socket hang up");
      });
      const first = await env.importOnce(statement, DAY_10);
      expect(first.created).toBe(0);
      const result = parseToolPayload<Envelope>(first.executeText!).result;
      expect(result.summary).toMatchObject({ error_count: 2, failed_count: 0, indeterminate_count: 1, not_attempted_count: 1 });
      expect(result.workflow.summary).toMatch(/2 command\(s\) incomplete: 1 with an unknown outcome \(the row may exist: do not create it by hand\), 1 not attempted/);
      expect(result.workflow.summary).not.toMatch(/not written/);
      const errors = result.execution.errors as unknown as Array<Record<string, unknown>>;
      expect(errors.map(row => [row.amount, row.status, row.code])).toEqual([[24.5, "indeterminate", "mutation_outcome_unknown"], [100, "not_attempted", "mutation_outcome_unknown"]]);
      expect(String(errors[0]!.reason)).toMatch(/rest of this server session/);
      expect(String(errors[0]!.reason)).not.toMatch(/until the row is listed/);
      expect(String(errors[1]!.reason)).toMatch(/nothing was sent/);
      expect(result.workflow.recommended_next_action.why).toMatch(/unknown outcome first/);
      // The row landed and is listed (#9001): 24.50 is matched by its bank
      // reference, but no created id came back, so 100.00 stays held.
      const again = await env.importOnce(statement, DAY_10);
      expect(again.created).toBe(0);
      expect(again.skipped.map(row => [row.skip_code, row.duplicate_transaction_ids])).toEqual([[undefined, [9001]], ["write_outcome_pending", []]]);
      expect(again.skipped[1]!.reason).toMatch(/rest of this server session/);
      expect(env.ledger).toHaveLength(1);
    });

    const guidedRun = async (failFirst: boolean) => {
      const env = setup();
      const statement = env.lhvOf(PERIOD_10_11, M1, M2, M3);
      const dry = await env.dryRun(statement, PERIOD_10_11);
      expect(dry.payload.result.created_count).toBe(3);
      const create = env.api.transactions.create.getMockImplementation() as (payload: Record<string, unknown>) => Promise<unknown>;
      if (!failFirst) env.api.transactions.create.mockImplementationOnce(create);
      env.api.transactions.create.mockImplementationOnce(async () => { throw new HttpError("rejected", 409, "POST", "/transactions"); });
      const executed = await runWithToolProfile("guided", () => env.execute(statement, PERIOD_10_11, dry.payload.result.plan_handle!));
      const summary = parseToolPayload<ProcessCamt053Payload<CamtImportCompactPayload>>(executed.text).result.summary;
      const handle = summary.details?.args.operation_handle;
      if (typeof handle !== "string") throw new Error("the guided execute returned no operation_handle");
      const items = env.runtime.operationResultStore.inspect(handle).items as Array<Record<string, unknown>>;
      return { env, statement, summary, items };
    };

    it("guided: created, rejected (HTTP 409) and not attempted are counted apart and every command is in the result detail", async () => {
      const { env, statement, summary, items } = await guidedRun(false);
      expect(summary.counts).toMatchObject({ created: 1, errors: 2, failed: 1, indeterminate: 0, not_attempted: 1 });
      const blocker = summary.blockers![0]!;
      expect(blocker.message).toMatch(/^2 command\(s\) incomplete: 1 not created \(stopped by a check or rejected\), 1 not attempted/);
      expect(blocker.message).toMatch(/100\.00 not created/);
      expect(blocker.message).toMatch(/5\.00 not attempted/);
      expect(summary.details).toMatchObject({ total_items: 3 });
      expect(items.map(item => [item.item_id, item.status, item.amount])).toEqual([
        ["camt-create-0", "created", 24.5], ["camt-create-1", "failed", 100], ["camt-create-2", "not_attempted", 5],
      ]);
      // Correct the rejection and preview again: the two remaining rows are offered.
      expect((await env.dryRun(statement, PERIOD_10_11)).payload.result.created_count).toBe(2);
    });

    it("guided: with no success at all every command is still in the result detail", async () => {
      const { summary, items } = await guidedRun(true);
      expect(summary.counts).toMatchObject({ created: 0, errors: 3, failed: 1, not_attempted: 2 });
      expect(items.map(item => [item.item_id, item.status])).toEqual([["camt-create-0", "failed"], ["camt-create-1", "not_attempted"], ["camt-create-2", "not_attempted"]]);
      expect(summary.details).toMatchObject({ total_items: 3, available: true });
    });
  });

  it("a create that times out holds its day and window for the rest of the process", async () => {
    const env = setup();
    const input = env.lhvOf(PERIOD_10_11, M1, M3);
    let inFlight: Record<string, unknown> | undefined;
    env.api.transactions.create.mockImplementationOnce(async (payload: Record<string, unknown>) => {
      inFlight = payload;
      throw new Error("socket hang up");
    });
    const first = await env.importOnce(input, PERIOD_10_11);
    expect(first.created).toBe(0);
    expect(inFlight).toBeDefined();
    expect(env.ledger).toHaveLength(0);
    const second = await env.dryRun(input, PERIOD_10_11);
    expect(second.payload.result.execution.skipped).toEqual([
      expect.objectContaining({ date: "2026-03-10", skip_code: "write_outcome_pending" }),
      expect.objectContaining({ date: "2026-03-11", skip_code: "write_outcome_pending" }),
    ]);
    expect(second.payload.result.created_count).toBe(0);
    // The delayed commit lands; with no id it cannot be proven to be that
    // write, so the days stay held for the rest of the process.
    env.land(inFlight!);
    const third = await env.importOnce(input, PERIOD_10_11);
    expect(third.created).toBe(0);
    expect(third.skipped).toEqual(expect.arrayContaining([expect.objectContaining({ date: "2026-03-11", skip_code: "write_outcome_pending" })]));
    expect(env.ledger).toHaveLength(1);
  });

  it("a create whose answer does not decode is pending: the same movement from the other source is not created", async () => {
    const env = setup();
    env.api.transactions.create.mockImplementationOnce(async (payload: Record<string, unknown>) => {
      env.land(payload);
      return { code: 200, created_object_id: "512", messages: [] };
    });
    await env.importOnce(env.camtFor([movementAsCamtEntry(M1)], DAY_10.from, DAY_10.to, [M1]));
    expect(env.ledger).toHaveLength(1);
    env.ledger.splice(0, 1);
    const mcp = await env.importOnce(env.lhvOf(DAY_10, M1), DAY_10);
    expect(mcp.created).toBe(0);
    expect(mcp.skipped).toEqual([expect.objectContaining({ skip_code: "write_outcome_pending" })]);
  });

  it("a created row the API does not list yet holds its day for a later import until its id is listed", async () => {
    const env = setup();
    let created: Record<string, unknown> | undefined;
    env.api.transactions.create.mockImplementationOnce(async (payload: Record<string, unknown>) => {
      created = payload;
      return { code: 200, created_object_id: 512, messages: [] };
    });
    expect((await env.importOnce(env.camtFor([movementAsCamtEntry(M1)], DAY_10.from, DAY_10.to, [M1]))).created).toBe(1);
    expect(env.ledger).toHaveLength(0);
    const mcp = await env.importOnce(env.lhvOf(DAY_10, M1), DAY_10);
    expect(mcp.created).toBe(0);
    expect(mcp.skipped).toEqual([expect.objectContaining({ skip_code: "write_outcome_pending" })]);
    env.ledger.push({ ...created!, id: 512, status: "PROJECT", is_deleted: false });
    const later = await env.importOnce(env.lhvOf(DAY_10, M1), DAY_10);
    expect(later.created).toBe(0);
    expect(later.skipped).toEqual([expect.objectContaining({ duplicate_transaction_ids: [512] })]);
  });

  it("a row this run created that the API does not list yet still counts in the balance gate of the next write (R1-B3)", async () => {
    const env = setup();
    const input = env.lhvOf(DAY_10, M1, M2);
    const dry = await env.dryRun(input, DAY_10);
    expect(dry.payload.result.created_count).toBe(2);
    let hidden: Record<string, unknown> | undefined;
    env.api.transactions.create.mockImplementationOnce(async (payload: Record<string, unknown>) => {
      hidden = payload;
      return { code: 200, created_object_id: 512, messages: [] };
    });
    const executed = await env.execute(input, DAY_10, dry.payload.result.plan_handle!);
    expect(hidden).toBeDefined();
    expect(executed.payload.result.created_count).toBe(2);
    expect(executed.payload.result.execution.execution_report?.stop_reason ?? null).toBeNull();
  });

  it.each([0, 1, 5])("the balance gate counts a row this run created once while the list catches up (lag %i reads, R2-L2)", async lag => {
    const env = setup();
    const input = env.lhvOf(DAY_10, M1, M2);
    const dry = await env.dryRun(input, DAY_10);
    expect(dry.payload.result.created_count).toBe(2);
    let hidden: number | undefined;
    let readsSince = 0;
    const land = env.api.transactions.create.getMockImplementation() as unknown as (payload: Record<string, unknown>) => Promise<Record<string, unknown>>;
    env.api.transactions.create.mockImplementation(async (payload: Record<string, unknown>) => {
      const response = await land(payload);
      hidden = response.created_object_id as number;
      readsSince = 0;
      return response;
    });
    env.api.transactions.listAll.mockImplementation(async () => env.ledger
      .filter(row => !(row.id === hidden && readsSince++ < lag))
      .map(row => ({ ...row, bank_ref_number: null, bank_account_no: null, type: "C" })));
    const executed = await env.execute(input, DAY_10, dry.payload.result.plan_handle!);
    expect(executed.payload.result.execution.execution_report?.stop_reason ?? null).toBeNull();
    expect(executed.payload.result.created_count).toBe(2);
  });

  it("a create that returned no usable id counts once in the balance gate when its row is listed (R2-L2)", async () => {
    const env = setup();
    const input = env.lhvOf(DAY_10, M1, M2);
    const dry = await env.dryRun(input, DAY_10);
    const land = env.api.transactions.create.getMockImplementation() as unknown as (payload: Record<string, unknown>) => Promise<Record<string, unknown>>;
    env.api.transactions.create.mockImplementationOnce(async (payload: Record<string, unknown>) => {
      await land(payload);
      return { code: 200, messages: [] };
    });
    const executed = await env.execute(input, DAY_10, dry.payload.result.plan_handle!);
    expect(executed.payload.result.execution.execution_report?.stop_reason ?? null).toBeNull();
    expect(executed.payload.result.created_count).toBe(2);
    expect(env.ledger).toHaveLength(2);
  });

  it("a pending day survives a switch to another credential of the same company", async () => {
    const credentialA = setup();
    const credentialB = setup();
    Object.assign(credentialA.api.journals, { connectionFingerprint: "credential-a", apiBaseUrl: "https://demo-rmp-api.rik.ee/v1" });
    Object.assign(credentialB.api.journals, { connectionFingerprint: "credential-b", apiBaseUrl: "https://demo-rmp-api.rik.ee/v1" });
    credentialB.api.transactions.listAll.mockImplementation(async () => credentialA.ledger.map(row => ({ ...row, bank_ref_number: null, bank_account_no: null, type: "C" })));
    credentialA.api.transactions.create.mockImplementationOnce(async () => {
      throw new Error("socket hang up");
    });
    expect((await credentialA.importOnce(credentialA.camtFor([movementAsCamtEntry(M1)], DAY_10.from, DAY_10.to, [M1]))).created).toBe(0);
    const mcp = await credentialB.importOnce(credentialB.lhvOf(DAY_10, M1), DAY_10);
    expect(mcp.created).toBe(0);
    expect(mcp.skipped).toEqual([expect.objectContaining({ skip_code: "write_outcome_pending" })]);
  });

  it.each([
    ["deleted", async () => ({ id: 512, status: "PROJECT", is_deleted: true })],
    ["VOID", async () => ({ id: 512, status: "VOID", is_deleted: false })],
    ["gone (404)", async () => { throw new HttpError("API request failed: GET /transactions/512 → 404", 404, "GET", "/transactions/512"); }],
  ] as const)("a created row the API never listed releases its day once a live read shows it %s (R2-F2)", async (_, read) => {
    const env = setup();
    env.api.transactions.create.mockImplementationOnce(async () => ({ code: 200, created_object_id: 512, messages: [] }));
    expect((await env.importOnce(env.camtFor([movementAsCamtEntry(M1)], DAY_10.from, DAY_10.to, [M1]))).created).toBe(1);
    // Still listed nowhere and still live: held.
    env.api.transactions.get.mockImplementation(async (id: number) => ({ id, status: "PROJECT", is_deleted: false }));
    expect((await env.dryRun(env.lhvOf(DAY_10, M1), DAY_10)).payload.result.execution.skipped)
      .toEqual([expect.objectContaining({ skip_code: "write_outcome_pending" })]);
    // The owner removed it before it was listed.
    env.api.transactions.get.mockImplementation(read);
    const out = await env.importOnce(env.lhvOf(DAY_10, M1), DAY_10);
    expect(out.created).toBe(1);
  });

  it("a created row seen once and then missing from a later read keeps its day pending", async () => {
    const env = setup();
    expect((await env.importOnce(env.camtOf(M3))).created).toBe(1);
    await env.dryRun(env.camtOf(M3));
    const camtRow = env.ledger[0]!;
    env.api.transactions.listAll.mockImplementation(async () => env.ledger
      .filter(row => row !== camtRow)
      .map(row => ({ ...row, bank_ref_number: null, bank_account_no: null, type: "C" })));
    const mcp = await env.importOnce(env.lhvOf(PERIOD_10_11, M3), PERIOD_10_11);
    expect(mcp.created).toBe(0);
    expect(mcp.skipped).toEqual([expect.objectContaining({ skip_code: "write_outcome_pending" })]);
    expect(env.ledger).toHaveLength(1);
  });

  it("re-reads the ledger before every write: a row of the other source that becomes visible mid-run is not written again", async () => {
    const env = setup();
    expect((await env.importOnce(env.camtOf(M3))).created).toBe(1);
    // Imported by an earlier server process: this process holds no pending record for it.
    resetPendingCamtWritesForTests();
    const camtRow = env.ledger[0]!;
    let visible = false;
    env.api.transactions.listAll.mockImplementation(async () => env.ledger
      .filter(row => visible || row !== camtRow)
      .map(row => ({ ...row, bank_ref_number: null, bank_account_no: null, type: "C" })));
    env.api.transactions.create.mockImplementation(async (payload: Record<string, unknown>) => {
      visible = true;
      return { code: 200, created_object_id: env.land(payload), messages: [] };
    });
    // While the CAMT row is hidden the books are short by M3, so the gate passes.
    const input = env.lhvOf(PERIOD_10_11, M1, M3);
    const dry = await env.dryRun(input, PERIOD_10_11);
    expect(dry.payload.result.created_count).toBe(2);
    const executed = await env.execute(input, PERIOD_10_11, dry.payload.result.plan_handle!);
    expect(executed.payload.result.created_count).toBe(1);
    expect(executed.payload.result.execution.execution_report!.stop_reason).toMatchObject({ category: "plan_drift", code: "changed_since_preview" });
    expect(env.ledger).toHaveLength(2);
  });
});

describe("an inline statement's approval asks for it again (Astra high N4)", () => {
  type SlimEnvelope = ProcessCamt053Payload<CamtProcessedSlimImportPayload & CamtPlanErrorPayload>;
  const slimCall = async (env: ReturnType<typeof setup>, args: Record<string, unknown>) => {
    const text = (await env.call(args)).text;
    return { text, result: parseToolPayload<SlimEnvelope>(text).result };
  };
  const preview = (statement: string) => ({ mode: "dry_run", file_path: statement, accounts_dimensions_id: DIMENSION, statement_period: DAY_10 });

  it.each([
    ["base64:json:", (statement: string) => statement],
    ["json:", (statement: string) => `json:${Buffer.from(statement.slice("base64:json:".length), "base64").toString("utf8")}`],
  ])("%s: the card and the recommended action ask for the unchanged inline file_path; omitting it still fails and spends the plan; a compliant fresh call creates the rows once", async (_label, encode) => {
    const env = setup();
    const statement = encode(env.lhvOf(DAY_10, M1, M2));
    const dry = await slimCall(env, preview(statement));
    const next = dry.result.workflow.recommended_next_action;
    expect(next.args).not.toHaveProperty("file_path");
    expect(next.why).toMatch(/same unchanged inline file_path/);
    expect(dry.result.workflow.approval_previews[0]!.summary).toMatch(/same unchanged inline file_path/);
    expect(dry.result.workflow.approval_previews[0]).toMatchObject({ execute_args_ref: "recommended_next_action.args" });
    expect(dry.text.includes(statement)).toBe(false);
    expect(dry.text.includes(statement.slice(-40))).toBe(false);
    // The arguments alone (the original omission) still fail and use up the plan.
    const omitted = await slimCall(env, next.args!);
    expect(omitted.result.reason).toBe("source_invalid");
    const retried = await slimCall(env, { ...next.args!, file_path: statement });
    expect(retried.result.category).toBe("plan_handle_consumed");
    expect(env.ledger).toHaveLength(0);
    // A fresh preview, then its arguments with the statement reattached on the first call.
    const fresh = await slimCall(env, preview(statement));
    const done = await slimCall(env, { ...fresh.result.workflow.recommended_next_action.args!, file_path: statement });
    expect(done.result.created_count).toBe(2);
    expect(env.ledger).toHaveLength(2);
  });

  it("near-neighbour: a statement file path is echoed in the arguments and gets no reattach note", async () => {
    const env = setup();
    const path = join(folder, "statement.json");
    writeFileSync(path, Buffer.from(env.lhvOf(DAY_10, M1, M2).slice("base64:json:".length), "base64"));
    const dry = await slimCall(env, preview(path));
    const next = dry.result.workflow.recommended_next_action;
    expect(next.args).toMatchObject({ file_path: path });
    expect(next.why).not.toMatch(/inline/);
    expect((await slimCall(env, next.args!)).result.created_count).toBe(2);
  });

  it("guided: the compact preview says to reattach the inline statement", async () => {
    const env = setup();
    const statement = env.lhvOf(DAY_10, M1, M2);
    const text = (await runWithToolProfile("guided", () => env.call(preview(statement)))).text;
    const summary = parseToolPayload<ProcessCamt053Payload<CamtImportCompactPayload>>(text).result.summary;
    expect(summary.warnings?.[0]).toMatchObject({ code: "camt_inline_source" });
    expect(summary.warnings?.[0]!.message).toMatch(/same unchanged inline file_path/);
    expect(text.includes(statement)).toBe(false);
  });

  it("guided process_bank_input: an omitted inline statement fails without using up the plan, and the warning says so (astra r2 N4)", async () => {
    const env = setup();
    const server = createMockToolServer();
    registerProcessBankInputTool(server, env.api, createTestRuntimeSafetyContext());
    const handler = getRegisteredToolHandler(server, "process_bank_input");
    type GuidedResult = { summary?: { plan_handle?: string; warnings?: Array<{ code: string; message: string }>; counts?: { created?: number } }; category?: string };
    const call = async (args: Record<string, unknown>) =>
      parseToolPayload<GuidedResult>((await runWithToolProfile("guided", () => handler(args))).content[0]!.text);
    const file_path = env.lhvOf(DAY_10, M1, M2);
    const base = { accounts_dimensions_id: DIMENSION, statement_period: DAY_10 };
    const dry = await call({ ...base, mode: "prepare", file_path });
    const warning = dry.summary!.warnings!.find(item => item.code === "camt_inline_source")!;
    expect(warning.message).toMatch(/same unchanged inline file_path/);
    expect(warning.message).toMatch(/process_camt053 .*uses up the plan/);
    expect(warning.message).toMatch(/process_bank_input .*plan stays usable/);
    const executeArgs = { ...base, mode: "execute", plan_handle: dry.summary!.plan_handle };
    await call(executeArgs);
    expect(env.ledger).toHaveLength(0);
    expect((await call({ ...executeArgs, file_path })).summary!.counts!.created).toBe(2);
    expect((await call({ ...executeArgs, file_path })).category).toBe("plan_handle_consumed");
    expect(env.ledger).toHaveLength(2);
  });

  it("a stopped run's fresh-preview advice asks to reattach the inline statement", async () => {
    const env = setup();
    const statement = env.lhvOf(DAY_10, M1, M2);
    const dry = await slimCall(env, preview(statement));
    env.api.transactions.create.mockImplementationOnce(async () => { throw new HttpError("rejected", 409, "POST", "/transactions"); });
    const executed = await slimCall(env, { ...dry.result.workflow.recommended_next_action.args!, file_path: statement });
    const next = executed.result.workflow.recommended_next_action;
    expect(next).toMatchObject({ tool: "process_camt053", args: { mode: "dry_run" } });
    expect(next.args).not.toHaveProperty("file_path");
    expect(next.why).toMatch(/same unchanged inline file_path with this dry run/);
    expect(executed.text.includes(statement)).toBe(false);
  });
});

describe("MCP-sourced rows", () => {
  it("a transfer between two own companies is an ordinary external row in each company's books", async () => {
    const companyA = "EE997700000000000001";
    const companyB = "EE997700000000000002";
    const movementOut: CrossSourceMovement = { id: 601, dtime: "2026-03-10T09:00:00Z", amount: -250, text: "Synthetic loan", counterparty: { name: "Synthetic Sister OÜ", iban: companyB } };
    const movementIn: CrossSourceMovement = { ...movementOut, id: 602, amount: 250, counterparty: { name: "Synthetic Own OÜ", iban: companyA } };
    for (const [own, movement] of [[companyA, movementOut], [companyB, movementIn]] as const) {
      const env = setup(own);
      const statement = lhvInline(lhvStatement({ iban: own, ...DAY_10, rows: [movementAsLhvRow(movement)], opening: 0 }));
      const first = await env.importOnce(statement, DAY_10);
      expect(first.created).toBe(1);
      expect(first.skipped).toEqual([]);
      const camt = `base64:${Buffer.from(camt08Xml({ iban: own, ...DAY_10, entries: [movementAsCamtEntry(movement)] })).toString("base64")}`;
      const again = await env.importOnce(camt);
      expect(again.created).toBe(0);
      expect(again.skipped).toEqual([expect.objectContaining({ duplicate_transaction_ids: [9001] })]);
    }
  });

  it("an own-account transfer found only by amount and name is no proof across sources: review", async () => {
    const env = setup();
    const other = { name: "Synthetic own account", iban: BUYER.iban };
    env.api.readonly.getBankAccounts.mockResolvedValue([
      fixtureBankAccount({ accounts_dimensions_id: DIMENSION, iban_code: LHV_FIXTURE_IBAN, account_no: LHV_FIXTURE_IBAN }),
      fixtureBankAccount({ id: 8, accounts_dimensions_id: 8, iban_code: other.iban, account_no: other.iban }),
    ]);
    env.api.readonly.getAccountDimensions.mockResolvedValue([fixtureAccountDimension({ id: DIMENSION }), fixtureAccountDimension({ id: 8 })]);
    const a = { ...M1, id: 42, amount: -10, counterparty: other };
    expect((await env.importOnce(env.lhvOf(DAY_10, a), DAY_10)).created).toBe(1);
    env.ledger[0]!.status = "CONFIRMED";
    env.api.journals.listAllWithPostings.mockResolvedValue([{
      id: 801, effective_date: DAY_10.from, registered: true, is_deleted: false, operation_type: "TRANSACTION", operations_id: 9001,
      postings: [
        { accounts_id: 1020, accounts_dimensions_id: DIMENSION, type: "C", amount: 10, base_amount: 10, cl_currencies_id: "EUR", is_deleted: false },
        { accounts_id: 1020, accounts_dimensions_id: 8, type: "D", amount: 10, base_amount: 10, cl_currencies_id: "EUR", is_deleted: false },
      ],
    }]);
    const second = await env.importOnce(env.camtFor([
      { ...movementAsCamtEntry(a), date: "2026-03-11", dtime: undefined, ref: "", text: "Other transfer" },
    ], "2026-03-11", "2026-03-11"));
    expect(second.created).toBe(0);
    expect(second.skipped.every(isReview)).toBe(true);
    expect(env.ledger).toHaveLength(1);
  });

  describe("an own transfer booked only by the other account's journal (live 2026-12-14b L3)", () => {
    const OWN = { name: "Synthetic own account", iban: BUYER.iban };
    const PERIOD_10_12 = { from: "2026-03-10", to: "2026-03-12" };
    const transfer = (id: number, day: string, amount = -150): CrossSourceMovement =>
      ({ id, dtime: `${day}T09:00:00Z`, amount, text: `Synthetic own transfer ${id}`, counterparty: OWN });
    /** A journal of the other own account's row: it moves the money on dimension 7 and 8 (live: Wise-side journal). */
    const otherSideJournal = (id: number, day: string, amount = 150, direction: "out" | "in" = "out") => ({
      id, effective_date: day, registered: true, is_deleted: false, operation_type: "TRANSACTION", operations_id: 70_000 + id, document_number: null,
      postings: [
        { accounts_id: 1020, accounts_dimensions_id: DIMENSION, type: direction === "out" ? "C" : "D", amount, base_amount: amount, cl_currencies_id: "EUR", is_deleted: false },
        { accounts_id: 1020, accounts_dimensions_id: 8, type: direction === "out" ? "D" : "C", amount, base_amount: amount, cl_currencies_id: "EUR", is_deleted: false },
      ],
    });
    /** Two own accounts, and an LHV MCP row on 03-10 that makes a CAMT import of 03-10..03-12 cross-source. */
    const crossSourceSetup = async (withLhvRow = true) => {
      const env = setup();
      env.api.readonly.getBankAccounts.mockResolvedValue([
        fixtureBankAccount({ accounts_dimensions_id: DIMENSION, iban_code: LHV_FIXTURE_IBAN, account_no: LHV_FIXTURE_IBAN }),
        fixtureBankAccount({ id: 8, accounts_dimensions_id: 8, iban_code: OWN.iban, account_no: OWN.iban }),
      ]);
      env.api.readonly.getAccountDimensions.mockResolvedValue([fixtureAccountDimension({ id: DIMENSION }), fixtureAccountDimension({ id: 8 })]);
      if (withLhvRow) expect((await env.importOnce(env.lhvOf(DAY_10, M2), DAY_10)).created).toBe(1);
      return env;
    };
    const camt = (env: ReturnType<typeof setup>, ...movements: CrossSourceMovement[]) =>
      env.camtFor([M2, ...movements].map(movementAsCamtEntry), PERIOD_10_12.from, PERIOD_10_12.to, movements);

    it("is matched to that journal when it can stand for no other movement; nothing created or held", async () => {
      const env = await crossSourceSetup();
      const t = transfer(301, "2026-03-11");
      env.api.journals.listAllWithPostings.mockResolvedValue([otherSideJournal(801, "2026-03-11")]);
      const result = await env.importOnce(camt(env, t));
      expect(result.created).toBe(0);
      expect(result.skipped.filter(isReview)).toEqual([]);
      expect(result.skipped).toContainEqual(expect.objectContaining({ amount: 150, journal_ids: [801] }));
      expect(env.ledger).toHaveLength(1);
    });

    it("the same holds for an LHV MCP statement (no LHV row is created for a transfer the other side booked)", async () => {
      const env = await crossSourceSetup();
      const t = transfer(302, "2026-03-11");
      env.api.journals.listAllWithPostings.mockResolvedValue([otherSideJournal(801, "2026-03-11")]);
      const result = await env.importOnce(env.lhvOf(PERIOD_10_12, M2, t), PERIOD_10_12);
      expect(result.created).toBe(0);
      expect(result.skipped.filter(isReview)).toEqual([]);
      expect(env.ledger).toHaveLength(1);
    });

    it("silent skip guard: two transfers of its amount on neighbouring days and one journal: neither is skipped as booked", async () => {
      const env = await crossSourceSetup();
      const booked = transfer(303, "2026-03-11");
      const missing = transfer(304, "2026-03-12");
      env.api.journals.listAllWithPostings.mockResolvedValue([otherSideJournal(801, "2026-03-11")]);
      const result = await env.importOnce(camt(env, booked, missing));
      // The journal may be either movement (the sources can date it a day apart): neither is counted as booked by it.
      expect(result.created).toBe(0);
      const transfers = result.skipped.filter(row => row.amount === 150);
      expect(transfers).toHaveLength(2);
      expect(transfers.every(isReview)).toBe(true);
    });

    it("silent skip guard: a journal whose window reaches outside the statement stays a review", async () => {
      const env = await crossSourceSetup();
      const t = transfer(305, "2026-03-12");
      env.api.journals.listAllWithPostings.mockResolvedValue([otherSideJournal(801, "2026-03-12")]);
      const result = await env.importOnce(camt(env, t));
      expect(result.created).toBe(0);
      const held = result.skipped.find(row => row.amount === 150);
      expect(held).toMatchObject({ skip_code: "cross_source_ambiguous", journal_ids: [801] });
      // Overlapping statements raise it with one identity, so the inbox lists it once.
      expect(held!.movement_identity).toMatch(/^[0-9a-f]{64}$/);
    });

    it("duplicate-create guard: an LHV row of the transfer next to the journal holds the CAMT entry; nothing created", async () => {
      const env = await crossSourceSetup();
      const t = transfer(306, "2026-03-11");
      // The LHV MCP import stored the transfer too (an unreconciled mirror of journal 801).
      expect((await env.importOnce(env.lhvOf({ from: "2026-03-11", to: "2026-03-11" }, t), { from: "2026-03-11", to: "2026-03-11" })).created).toBe(1);
      env.api.journals.listAllWithPostings.mockResolvedValue([otherSideJournal(801, "2026-03-11")]);
      const result = await env.importOnce(env.camtFor([movementAsCamtEntry(M2), { ...movementAsCamtEntry(t), text: "Other text" }], PERIOD_10_12.from, PERIOD_10_12.to));
      expect(result.created).toBe(0);
      expect(env.ledger).toHaveLength(2);
    });

    // The LHV row of 03-10 is within 7 days of the period's end (03-03), so the statement is
    // cross-source; an entry of 03-02 is 8 days from it, an entry of 03-03 exactly 7.
    const OLDER = { from: "2026-03-01", to: "2026-03-03" };
    const nativeRow = (env: ReturnType<typeof setup>, day: string) => {
      const id = env.land({ accounts_dimensions_id: DIMENSION, date: day, amount: 40, cl_currencies_id: "EUR",
        description: "Synthetic native import", ref_number: "RF18539007547034", bank_account_name: BUYER.name });
      env.ledger.at(-1)!.status = "CONFIRMED";
      return { id, entry: { ...movementAsCamtEntry({ id: 501, dtime: `${day}T09:00:00Z`, amount: 40, text: "Synthetic sale 9", counterparty: BUYER }), reference: "RF18539007547034" } };
    };
    const nativeJournal = (transactionId: number, day: string) => ({
      id: 811, effective_date: day, registered: true, is_deleted: false, operation_type: "TRANSACTION", operations_id: transactionId, document_number: null,
      postings: [{ accounts_id: 1020, accounts_dimensions_id: DIMENSION, type: "D", amount: 40, base_amount: 40, cl_currencies_id: "EUR", is_deleted: false }],
    });

    it.each([["2026-03-02", false], ["2026-03-03", true]] as const)("a native-import row with a payment reference on %s: held near the LHV row = %s", async (day, held) => {
      const env = await crossSourceSetup();
      const { id, entry } = nativeRow(env, day);
      env.api.journals.listAllWithPostings.mockResolvedValue([nativeJournal(id, day)]);
      const result = await env.importOnce(env.camtFor([entry], OLDER.from, OLDER.to));
      expect(result.created).toBe(0);
      expect(result.skipped).toHaveLength(1);
      expect(result.skipped[0]).toMatchObject({ duplicate_transaction_ids: [id], skip_code: held ? "cross_source_ambiguous" : "camt_native_import_match" });
    });

    it("a hand-made row without a registration journal, far from the LHV row, stays held and nothing is created", async () => {
      const env = await crossSourceSetup();
      const { entry } = nativeRow(env, "2026-03-02");
      const result = await env.importOnce(env.camtFor([entry], OLDER.from, OLDER.to));
      expect(result.created).toBe(0);
      expect(result.skipped).toHaveLength(1);
      expect(isReview(result.skipped[0]!)).toBe(true);
    });

    it("two equal statement rows and one native-import row far from the LHV row: neither is skipped as booked", async () => {
      const env = await crossSourceSetup();
      const { id, entry } = nativeRow(env, "2026-03-02");
      env.api.journals.listAllWithPostings.mockResolvedValue([nativeJournal(id, "2026-03-02")]);
      const result = await env.importOnce(env.camtFor([entry, { ...entry, ref: "SYNTHETICREF2" }], OLDER.from, OLDER.to));
      expect(result.created).toBe(0);
      expect(result.skipped).toHaveLength(2);
      expect(result.skipped.every(isReview)).toBe(true);
    });

    it.each([["2026-03-01", false], ["2026-03-03", true]] as const)("an own transfer at the edge of the statement on %s: held near the LHV row = %s", async (day, held) => {
      const env = await crossSourceSetup();
      env.api.journals.listAllWithPostings.mockResolvedValue([otherSideJournal(801, day)]);
      const result = await env.importOnce(env.camtFor([movementAsCamtEntry(transfer(502, day))], OLDER.from, OLDER.to));
      expect(result.created).toBe(0);
      expect(result.skipped).toHaveLength(1);
      expect(result.skipped[0]!.journal_ids).toEqual([801]);
      expect(result.skipped[0]!.skip_code === "cross_source_ambiguous").toBe(held);
    });

    /** A supplier payment e-arveldaja's own import booked without a payment reference: the exact match takes it and its registration journal 802. */
    const bookedSupplierPayment = (env: ReturnType<typeof setup>, day: string, amount: number) => {
      const movement: CrossSourceMovement = { id: 601, dtime: `${day}T09:00:00Z`, amount: -amount, text: "Synthetic supplier payment", counterparty: SUPPLIER };
      const id = env.land({ accounts_dimensions_id: DIMENSION, date: day, amount, cl_currencies_id: "EUR", description: movement.text, bank_account_name: SUPPLIER.name });
      env.ledger.at(-1)!.status = "CONFIRMED";
      return { id, entry: movementAsCamtEntry(movement), journal: {
        id: 802, effective_date: day, registered: true, is_deleted: false, operation_type: "TRANSACTION", operations_id: id, document_number: null,
        postings: [{ accounts_id: 1020, accounts_dimensions_id: DIMENSION, type: "C", amount, base_amount: amount, cl_currencies_id: "EUR", is_deleted: false }],
      } };
    };

    it.each([["with", crossSourceSetup, true], ["without", async () => crossSourceSetup(false), false]] as const)(
      "silent skip guard: a missing own transfer next to an equal supplier payment is not booked by an earlier transfer's journal, %s a far LHV row (astra 1)", async (_label, prepare, lhv) => {
        const env = await prepare();
        const payment = bookedSupplierPayment(env, "2026-03-03", 150);
        // Journal 801 books the transfer of 03-01, before the statement. The one of 03-02 is missing.
        env.api.journals.listAllWithPostings.mockResolvedValue([otherSideJournal(801, "2026-03-01"), payment.journal]);
        const xml = camt08Xml({ from: "2026-03-02", to: "2026-03-03", entries: [movementAsCamtEntry(transfer(503, "2026-03-02")), payment.entry] });
        const result = await env.importOnce(`base64:${Buffer.from(xml).toString("base64")}`);
        expect(result.created).toBe(0);
        const missing = result.skipped.find(row => row.date === "2026-03-02")!;
        expect(isReview(missing)).toBe(true);
        if (lhv) expect(result.skipped.find(row => row.date === "2026-03-03")).toMatchObject({ duplicate_transaction_ids: [payment.id] });
      });

    it.each([150, 200])("a distant LHV row cannot free a transfer acknowledgement claimed by a supplier payment of %s", async amount => {
      const env = await crossSourceSetup();
      const payment = bookedSupplierPayment(env, "2026-03-03", amount);
      env.api.journals.listAllWithPostings.mockResolvedValue([otherSideJournal(801, "2026-03-03"), payment.journal]);
      const movement = movementAsCamtEntry(transfer(503, "2026-03-01"));
      const preview = await env.importOnce(env.camtFor([movement], "2026-03-01", "2026-03-01"));
      const ack = preview.skipped[0]!.transfer_leg_acknowledgement!;
      expect(ack.refused).toBeUndefined();
      const file = env.camtFor([movement, payment.entry], OLDER.from, OLDER.to);
      const result = await env.call({ mode: "dry_run", file_path: file, accounts_dimensions_id: DIMENSION, detail: "full", acknowledged_transfer_legs: [ack] });
      expect(result.payload.result.execution.skipped[0]).toMatchObject(amount === 150
        ? { review_code: "camt_journal_transfer_leg_review", transfer_leg_acknowledgement: { refused: "transfer_leg_ack_journal_already_claimed" } }
        : { skip_code: "camt_transfer_leg_acknowledged" });
    });

    it.each(["label", "no label"] as const)("a far payment keeps the CAMT review when an exact supplier match takes a journal out of the scan: %s", async kind => {
      const env = await crossSourceSetup();
      const payment = bookedSupplierPayment(env, "2026-03-03", 150);
      const entry = movementAsCamtEntry({ id: 506, dtime: "2026-03-02T09:00:00Z", amount: -150, text: "Synthetic purchase 8", counterparty: SUPPLIER });
      const labelled = { ...payment.journal, id: 801, effective_date: "2026-03-02", document_number: `BANK:${entry.ref}`, operation_type: "ENTRY", operations_id: null };
      env.api.journals.listAllWithPostings.mockResolvedValue(kind === "label" ? [labelled, payment.journal] : [payment.journal]);
      const result = await env.importOnce(env.camtFor([entry, payment.entry], OLDER.from, OLDER.to));
      expect(result.created).toBe(0);
      expect(result.skipped[0]).toMatchObject(kind === "label"
        ? { review_code: "camt_journal_conflict", journal_ids: [801, 802] }
        : { review_code: "camt_journal_posting_review", journal_ids: [802], acknowledgement: { refused: "camt_ack_journal_already_claimed" } });
    });

    it("silent skip guard: a native-import row far from the LHV row is not proven when a CAMT-only import would name two journals (astra 1)", async () => {
      const env = await crossSourceSetup();
      const payment = bookedSupplierPayment(env, "2026-03-03", 40);
      const id = env.land({ accounts_dimensions_id: DIMENSION, date: "2026-03-02", amount: 40, cl_currencies_id: "EUR",
        description: "Synthetic native import", ref_number: "RF18539007547034", bank_account_name: SUPPLIER.name });
      env.ledger.at(-1)!.status = "CONFIRMED";
      const entry = { ...movementAsCamtEntry({ id: 504, dtime: "2026-03-02T09:00:00Z", amount: -40, text: "Synthetic purchase 9", counterparty: SUPPLIER }), reference: "RF18539007547034" };
      env.api.journals.listAllWithPostings.mockResolvedValue([{ ...payment.journal, id: 803, effective_date: "2026-03-02", operations_id: id }, payment.journal]);
      const result = await env.importOnce(env.camtFor([entry, payment.entry], OLDER.from, OLDER.to));
      expect(result.created).toBe(0);
      expect(isReview(result.skipped.find(row => row.date === "2026-03-02")!)).toBe(true);
    });

    describe("a stored acknowledgement of a journal another held row names (astra verify)", () => {
      beforeEach(() => { process.env.EARVELDAJA_RULES_DIR = folder; camtReviewAcknowledgementStore.reset(); resetRetainedCamtStatements(); });
      afterEach(() => { delete process.env.EARVELDAJA_RULES_DIR; camtReviewAcknowledgementStore.reset(); resetRetainedCamtStatements(); });

      it.each(["clean", "different payee", "rival"] as const)("an exact unmarked match eight days from LHV respects the CAMT review: %s", async kind => {
        const env = await crossSourceSetup();
        const payment = bookedSupplierPayment(env, "2026-03-02", 150);
        if (kind === "different payee") env.ledger.at(-1)!.bank_account_name = "Synthetic Other OÜ";
        const journals = kind === "rival" ? [payment.journal, otherSideJournal(801, "2026-03-01")] : [payment.journal];
        env.api.journals.listAllWithPostings.mockResolvedValue(journals);
        const statement = env.camtFor([payment.entry], OLDER.from, OLDER.to);
        const result = await env.importOnce(statement);
        expect(result.created).toBe(0);
        const [row] = result.skipped;
        if (kind === "clean") {
          expect(isBookedAs(row!, payment.id)).toBe(true);
          return;
        }
        expect(row).toMatchObject({ review_code: "camt_journal_posting_review", journal_ids: kind === "rival" ? [801, 802] : [802] });
        const ack = row!.acknowledgement!;
        recordRetainedCamtStatements([ack.statement_digest!], new Map([[ack.statement_digest!, [ack.movement_identity]]]));
        if (kind === "rival") {
          expect(ack.refused).toBe("camt_ack_multiple_candidates");
          return;
        }
        expect((await env.importOnce(statement)).skipped[0]!.acknowledgement!.refused).toBeUndefined();
        camtReviewAcknowledgementStore.upsert([{ accounts_dimensions_id: DIMENSION, movement_identity: ack.movement_identity, review_code: ack.review_code, journal_ids: [802], acknowledged_at: "2026-03-04T00:00:00.000Z" }]);
        expect((await env.importOnce(statement)).skipped[0]).toMatchObject({ skip_code: "camt_review_acknowledged", journal_ids: [802] });
      });

      it.each([["native import", 803], ["own transfer", 801]] as const)("does not hide the missing payment of 03-01: %s", async (route, journalId) => {
        const env = await crossSourceSetup();
        const payment = bookedSupplierPayment(env, "2026-03-03", 150);
        let booked: Camt08FixtureEntry;
        let journal;
        if (route === "native import") {
          const id = env.land({ accounts_dimensions_id: DIMENSION, date: "2026-03-02", amount: 150, cl_currencies_id: "EUR",
            description: "Synthetic native import", ref_number: "RF18539007547034", bank_account_name: SUPPLIER.name });
          env.ledger.at(-1)!.status = "CONFIRMED";
          booked = { ...movementAsCamtEntry({ id: 505, dtime: "2026-03-02T09:00:00Z", amount: -150, text: "Synthetic native import", counterparty: SUPPLIER }), reference: "RF18539007547034" };
          journal = { ...payment.journal, id: journalId, effective_date: "2026-03-02", operations_id: id };
        } else {
          booked = movementAsCamtEntry(transfer(505, "2026-03-02"));
          journal = otherSideJournal(journalId, "2026-03-02");
        }
        env.api.journals.listAllWithPostings.mockResolvedValue([journal, payment.journal]);
        const missing = movementAsCamtEntry({ id: 506, dtime: "2026-03-01T09:00:00Z", amount: -150, text: "Synthetic purchase 8", counterparty: SUPPLIER });
        const statement = env.camtFor([missing, booked, payment.entry], OLDER.from, OLDER.to);
        const rowOf = (result: ImportOutcome, day: string) => result.skipped.find(row => row.date === day)!;
        const before = rowOf(await env.importOnce(statement), "2026-03-01");
        expect(before).toMatchObject({ review_code: "camt_journal_posting_review", journal_ids: [journalId] });
        const { movement_identity, review_code, statement_digest } = before.acknowledgement!;
        // Acknowledged by mistake while only the statement of 03-01 was imported.
        camtReviewAcknowledgementStore.upsert([{ accounts_dimensions_id: DIMENSION, movement_identity, review_code, journal_ids: [journalId], acknowledged_at: "2026-03-04T00:00:00.000Z" }]);
        recordRetainedCamtStatements([statement_digest!], new Map([[statement_digest!, [movement_identity]]]));
        const after = await env.importOnce(statement);
        expect(after.created).toBe(0);
        expect(rowOf(after, "2026-03-01")).toMatchObject({ review_code: "camt_journal_posting_review", acknowledgement: { refused: "camt_ack_journal_already_claimed" } });
        expect(rowOf(after, "2026-03-02")).toMatchObject({ skip_code: "cross_source_ambiguous", journal_ids: [journalId] });

        const filtered = await env.call({ mode: "dry_run", file_path: statement, accounts_dimensions_id: DIMENSION, detail: "full", date_to: "2026-03-01" });
        expect(filtered.payload.result.execution.skipped).toMatchObject([
          { date: "2026-03-01", review_code: "camt_journal_posting_review", acknowledgement: { refused: "camt_ack_journal_already_claimed" } },
        ]);
      });

      it("an unproved key match still claims its registration journal when another journal prevents a native match", async () => {
        const env = await crossSourceSetup();
        const payment = bookedSupplierPayment(env, "2026-03-02", 150);
        const reference = "RF18539007547034";
        env.ledger.at(-1)!.ref_number = reference;
        const missing = movementAsCamtEntry({ id: 506, dtime: "2026-03-01T09:00:00Z", amount: -150, text: "Synthetic purchase 8", counterparty: SUPPLIER });
        const statement = env.camtFor([missing, { ...payment.entry, reference }], OLDER.from, OLDER.to);
        env.api.journals.listAllWithPostings.mockResolvedValue([payment.journal, otherSideJournal(801, "2026-03-03")]);
        const before = (await env.importOnce(statement)).skipped[0]!.acknowledgement!;
        camtReviewAcknowledgementStore.upsert([{ accounts_dimensions_id: DIMENSION, movement_identity: before.movement_identity, review_code: before.review_code, journal_ids: [802], acknowledged_at: "2026-03-04T00:00:00.000Z" }]);
        recordRetainedCamtStatements([before.statement_digest!], new Map([[before.statement_digest!, [before.movement_identity]]]));
        const result = await env.importOnce(statement);
        expect(result.skipped[1]).toMatchObject({ skip_code: "cross_source_ambiguous", duplicate_transaction_ids: [payment.id] });
        expect(result.skipped[0]).toMatchObject({ review_code: "camt_journal_posting_review", acknowledgement: { refused: "camt_ack_journal_already_claimed" } });
      });

      it.each([
        ["two candidates", "2026-03-02", "2026-03-01", 150, "camt_ack_multiple_candidates"],
        ["a competing claimant", "2026-03-01", "2026-03-02", 150, "camt_ack_journal_already_claimed"],
        ["a claimant within posting tolerance", "2026-03-01", "2026-03-02", 150.01, "camt_ack_journal_already_claimed"],
        ["a payment outside posting tolerance", "2026-03-01", "2026-03-02", 150.02, undefined],
        ["an unrelated payment", "2026-03-01", "2026-03-02", 200, undefined],
      ] as const)("an exact supplier match leaves the CAMT-only acknowledgement decision unchanged with %s", async (_label, day, journalDay, amount, refusal) => {
        const env = await crossSourceSetup();
        const payment = bookedSupplierPayment(env, "2026-03-03", amount);
        const missing = movementAsCamtEntry({ id: 506, dtime: `${day}T09:00:00Z`, amount: -150, text: "Synthetic purchase 8", counterparty: SUPPLIER });
        const earlier = otherSideJournal(801, journalDay);
        env.api.journals.listAllWithPostings.mockResolvedValue([earlier]);
        const before = (await env.importOnce(env.camtFor([missing], day, day))).skipped[0]!.acknowledgement!;
        camtReviewAcknowledgementStore.upsert([{ accounts_dimensions_id: DIMENSION, movement_identity: before.movement_identity, review_code: before.review_code, journal_ids: [801], acknowledged_at: "2026-03-04T00:00:00.000Z" }]);
        env.api.journals.listAllWithPostings.mockResolvedValue([earlier, payment.journal]);
        const statement = env.camtFor([missing, payment.entry], OLDER.from, OLDER.to);
        const digest = (await env.importOnce(statement)).skipped[0]!.acknowledgement!.statement_digest!;
        recordRetainedCamtStatements([digest], new Map([[digest, [before.movement_identity]]]));
        const result = await env.importOnce(statement);
        expect(result.skipped[1]).toMatchObject({ duplicate_transaction_ids: [payment.id] });
        expect(result.skipped[0]).toMatchObject(refusal === undefined
          ? { skip_code: "camt_review_acknowledged", journal_ids: [801] }
          : { review_code: "camt_journal_posting_review", journal_ids: refusal === "camt_ack_multiple_candidates" ? [801, 802] : [801], acknowledgement: { refused: refusal } });
      });
    });

    /** The journal's own movement is an LHV row (an unconfirmed mirror) the CAMT import matches as a duplicate. */
    const mirrorNeighbourResult = async (journalDay: string, mirrorDay: string, missingDay: string, to: string) => {
      const env = await crossSourceSetup();
      const missing = transfer(401, missingDay);
      const booked = transfer(402, mirrorDay);
      const mirrorPeriod = { from: mirrorDay, to: mirrorDay };
      expect((await env.importOnce(env.lhvOf(mirrorPeriod, booked), mirrorPeriod)).created).toBe(1);
      env.api.journals.listAllWithPostings.mockResolvedValue([otherSideJournal(801, journalDay)]);
      const result = await env.importOnce(env.camtFor([M2, missing, booked].map(movementAsCamtEntry), "2026-03-10", to, [missing]));
      return { result, missingRow: result.skipped.find(row => row.date === missingDay) };
    };

    it("silent skip guard: the journal's own movement matched as a duplicate is a rival; the missing neighbour transfer is not skipped as booked (review REV5 L3)", async () => {
      const { result, missingRow } = await mirrorNeighbourResult("2026-03-12", "2026-03-12", "2026-03-11", "2026-03-13");
      // Journal 801 books the 03-12 transfer: the 03-11 transfer is genuinely missing and must be held or created.
      expect(result.created === 1 || (missingRow !== undefined && isReview(missingRow))).toBe(true);
    });

    it("silent skip guard: a rival three days from the journal (weekend settlement) still holds the entry", async () => {
      // Journal dated Friday 03-13; its movement's LHV row lands Monday 03-16.
      const { result, missingRow } = await mirrorNeighbourResult("2026-03-13", "2026-03-16", "2026-03-12", "2026-03-16");
      expect(result.created === 1 || (missingRow !== undefined && isReview(missingRow))).toBe(true);
    });
  });

  it("never carry a client", async () => {
    const env = setup();
    await env.importOnce(env.lhvOf(PERIOD_10_11, M1, M2, M3), PERIOD_10_11);
    const created = env.api.transactions.create.mock.calls.map(([payload]) => payload as Record<string, unknown>);
    expect(created).toHaveLength(3);
    expect(created.every(payload => payload.clients_id === undefined)).toBe(true);
    expect(env.api.clients.findByCode).not.toHaveBeenCalled();
    expect(env.api.clients.findByName).not.toHaveBeenCalled();
  });
});

describe("CAMT-only imports keep their behaviour", () => {
  it("a hand-made row on the day does not hold a CAMT import when the books hold no LHV MCP rows", async () => {
    const env = setup();
    env.land({ accounts_dimensions_id: DIMENSION, date: "2026-03-10", amount: 24.5, cl_currencies_id: "EUR", description: "Hand entry" });
    const result = await env.importOnce(env.camtOf(M1, M2, M3));
    expect(result.created).toBe(3);
    expect(result.skipped.filter(isReview)).toEqual([]);
  });

  it("a CAMT import needs no closing balance when the books hold no LHV MCP rows", async () => {
    const env = setup();
    const result = await env.importOnce(`base64:${Buffer.from(camt08Xml({ ...DAY_10, entries: [movementAsCamtEntry(M1)] })).toString("base64")}`);
    expect(result.created).toBe(1);
  });

  it("but once the books hold LHV MCP rows in its range, a CAMT import is cross-source: no closing balance, no new rows", async () => {
    const env = setup();
    expect((await env.importOnce(env.lhvOf(DAY_10, M1), DAY_10)).created).toBe(1);
    const result = await env.importOnce(`base64:${Buffer.from(camt08Xml({ ...DAY_10, entries: [movementAsCamtEntry(M1), movementAsCamtEntry(M2)] })).toString("base64")}`);
    expect(result.created).toBe(0);
    expect(result.skipped).toEqual([
      expect.objectContaining({ duplicate_transaction_ids: [9001] }),
      expect.objectContaining({ skip_code: "cross_source_balance_gate" }),
    ]);
  });
});

describe("cross-source closing evidence", () => {
  const inline = (xml: string) => `base64:${Buffer.from(xml).toString("base64")}`;

  it("does not turn a missing CLBD sign into permission to repeat a credit", async () => {
    const env = setup();
    const debit = { ...M1, amount: -30 };
    const credit = { ...M2, amount: 20 };
    await env.importOnce(env.lhvOf(DAY_10, debit, credit), DAY_10);
    const xml = camt08Xml({ ...DAY_10, closing: -10, entries: [
      movementAsCamtEntry(debit), movementAsCamtEntry({ ...credit, text: "Other narrative" }),
    ] }).replace("<CdtDbtInd>DBIT</CdtDbtInd>", "");
    expect((await env.importOnce(inline(xml))).created).toBe(0);
    expect(env.ledger).toHaveLength(2);
  });

  it.each([
    ["today", (xml: string) => xml.replace("<ToDtTm>2026-03-10", "<ToDtTm>" + todayInTallinn())
      .replace("<Dt><Dt>2026-03-10", "<Dt><Dt>" + todayInTallinn())],
    ["conflicting CLBD", (xml: string) => xml.replace(/<Bal>.*?<\/Bal>/, bal => bal + bal.replace("110.00", "109.00"))],
    ["a partial page", (xml: string) => xml.replace("<Stmt>", "<Stmt><StmtPgntn><PgNb>2</PgNb><LastPgInd>true</LastPgInd></StmtPgntn>")],
    ["a different end day in Tallinn", (xml: string) => xml.replace("T23:59:59</ToDtTm>", "T23:59:59Z</ToDtTm>")],
    ["a stale close", (xml: string) => xml.replace("<Dt><Dt>2026-03-10", "<Dt><Dt>2026-03-09").replace("110.00", "10.00")],
    ["a foreign entry", (xml: string) => xml.replace('<Amt Ccy="EUR">10.00', '<Amt Ccy="USD">10.00')],
  ] as const)("holds a CAMT statement with %s", async (_, modify) => {
    const env = setup();
    await env.importOnce(env.lhvOf(DAY_10, M2), DAY_10);
    const extra = movementAsCamtEntry({ ...M2, id: 405, amount: 10 });
    const xml = camt08Xml({ ...DAY_10, closing: 110, entries: [extra] });
    const result = await env.importOnce(inline(modify(xml)));
    expect(result.created).toBe(0);
    expect(result.skipped[0]?.skip_code).toBe("cross_source_balance_gate");
  });

  it("a closed LHV range with a USD row creates the EUR rows and holds the USD row (R2-F1)", async () => {
    const env = setup();
    const statement = lhvStatement({ ...DAY_10, opening: 0, finalOverride: 100, rows: [
      movementAsLhvRow(M2),
      { id: 406, dtime: "2026-03-10T12:00:00Z", amount: -3, currency: "USD", description: "Synthetic USD fee" },
    ] });
    const balances = (statement.statement as Record<string, unknown>).balances as Array<Record<string, unknown>>;
    balances.push({ ...balances[0]!, currency: "USD", amount: 10 }, { ...balances[1]!, currency: "USD", amount: 7 });
    const out = await env.importOnce(lhvInline(statement), DAY_10);
    expect(out.created).toBe(1);
    expect(out.skipped).toEqual([expect.objectContaining({ skip_code: "lhv_currency_mismatch", amount: 3 })]);
  });

  it("does not count foreign drafts without a base amount as euros", async () => {
    const env = setup();
    env.land({ accounts_dimensions_id: DIMENSION, date: DAY_10.from, amount: 10, cl_currencies_id: "USD",
      description: "WISE:synthetic [source_direction=IN]" });
    const statement = lhvStatement({ ...DAY_10, rows: [movementAsLhvRow(M2)], opening: 10 });
    expect((await env.importOnce(lhvInline(statement), DAY_10)).created).toBe(0);
  });

  it("does not count foreign journal postings without a base amount as euros", async () => {
    const env = setup();
    env.api.journals.listAllWithPostings.mockResolvedValue([{
      id: 401, effective_date: "2026-03-01", registered: true, is_deleted: false, cl_currencies_id: "USD",
      postings: [{ accounts_id: 1020, accounts_dimensions_id: DIMENSION, type: "D", amount: 10 }],
    }]);
    const statement = lhvStatement({ ...DAY_10, rows: [movementAsLhvRow(M2)], opening: 10 });
    const result = await env.importOnce(lhvInline(statement), DAY_10);
    expect(result.created).toBe(0);
    expect(result.skipped[0]?.reason).toContain("no verified EUR amount");
  });

  it("does not pass a statement generated before its last day ended (R1-L3)", async () => {
    const env = setup();
    const loaded = preflightCamt053Xml(camt08Xml({ ...DAY_10, closing: 24.5, entries: [movementAsCamtEntry(M2)] }));
    if (!loaded.ok) throw new Error("fixture");
    const incomplete = { ...loaded.value, statement_metadata: { ...loaded.value.statement_metadata,
      incomplete_day: { date: DAY_10.to, reason: "early_creation" as const, message: "Synthetic: generated before the day ended." } } };
    const gate = await crossSourceBalanceGate(env.api, incomplete, DIMENSION, []);
    // Item 7 (live 2026-12-19): says plainly nothing was created, why this file is gated, and both ways out.
    expect(gate).toEqual({
      pass: false,
      reason: "Nothing was created. This CAMT file was saved before 2026-03-10 ended, so its closing balance is provisional and later transactions of that day may be missing. " +
        "LHV MCP rows are booked on this account within 7 days of this statement, so new rows can only be created against a final closing balance. " +
        "Ways out: fetch the same dates through LHV MCP (get_account_statement with balances, a complete past range ending yesterday, " +
        "starting at least 7 days before the first missing row) and preview it with process_bank_input; " +
        "or download a new CAMT statement after 2026-03-10 has ended and preview that.",
      owner_sentence_et: expect.stringMatching(/^Midagi ei loodud: see CAMT-fail salvestati enne, kui 2026-03-10 lõppes.*LHV MCP kaudu.*uus CAMT-väljavõte\.$/),
    });
    expect(gate.pass === false && gate.reason).not.toContain("You can import the listed rows");
    expect(env.api.readonly.getAccountDimensions).not.toHaveBeenCalled();
  });

  it("allows a past signed CLBD without a separate period declaration", async () => {
    const env = setup();
    await env.importOnce(env.lhvOf(DAY_10, M2), DAY_10);
    const xml = camt08Xml({ ...DAY_10, closing: 75.5, entries: [movementAsCamtEntry(M1)] })
      .replace(/<FrToDt>.*?<\/FrToDt>/, "");
    expect((await env.importOnce(inline(xml))).created).toBe(1);
  });
});

describe("a row another review names is never dropped from its key (review R2-L1)", () => {
  const ALICE = { name: "Synthetic Alice", iban: "EE441010220000000005" };
  const BOB = { name: "Synthetic Bob", iban: "EE551010220000000006" };
  const CAROL = { name: "Synthetic Carol", iban: "EE661010220000000007" };

  it("A: another entry's after-close candidate list names the booked twin; the twin is held, not created again", async () => {
    const env = setup();
    // CAMT booked Bob's 500 on 11-21 (its text differs from the LHV text) and Carol's 500 on 12-03.
    const bobCamt: CrossSourceMovement = { id: 3001, dtime: "2026-11-21T10:00:00Z", amount: 500, text: "BOB INV7", counterparty: BOB };
    const carol: CrossSourceMovement = { id: 3002, dtime: "2026-12-03T10:00:00Z", amount: 500, text: "Carol December", counterparty: CAROL };
    expect((await env.importOnce(env.camtFor([bobCamt, carol].map(movementAsCamtEntry), "2026-11-21", "2026-12-03", [bobCamt, carol]))).created).toBe(2);
    // LHV MCP for 11-21..11-30: Bob's movement with the LHV text, and Alice's 500 on 11-27, missing from the books.
    const bobLhv: CrossSourceMovement = { ...bobCamt, text: "Bob Synthetic invoice 7 payment" };
    const alice: CrossSourceMovement = { id: 3003, dtime: "2026-11-27T10:00:00Z", amount: 500, text: "Alice gift", counterparty: ALICE };
    const period = { from: "2026-11-21", to: "2026-11-30" };
    const out = await env.importOnce(env.lhvOf(period, bobLhv, alice), period);
    expect(out.created).toBe(0);
    expect(env.ledger.filter(row => row.bank_account_name === BOB.name)).toHaveLength(1);
    expect(out.skipped.map(row => [row.date, row.skip_code, row.duplicate_transaction_ids])).toEqual([
      ["2026-11-21", "cross_source_possible_duplicate", [9001]],
      ["2026-11-27", "cross_source_ambiguous", [9001, 9002]],
    ]);
    // The missing row is not silent: the closing balance does not reconcile.
    const dry = JSON.parse(out.dryText) as { result: { statement_balance_check?: { within_tolerance: boolean } } };
    expect(dry.result.statement_balance_check?.within_tolerance).toBe(false);
  });

  it("A': the after-close row is the same movement booked a day later; the week-earlier twin is held, not created again", async () => {
    const env = setup();
    const SAVINGS = { name: "Synthetic Savings", iban: "EE771010220000000008" };
    const wk1Camt: CrossSourceMovement = { id: 3201, dtime: "2026-11-23T10:00:00Z", amount: -200, text: "Weekly transfer W48", counterparty: SAVINGS };
    const wk2Camt: CrossSourceMovement = { id: 3202, dtime: "2026-12-01T00:30:00Z", amount: -200, text: "Weekly transfer W49", counterparty: SAVINGS };
    expect((await env.importOnce(env.camtFor([wk1Camt, wk2Camt].map(movementAsCamtEntry), "2026-11-23", "2026-12-01", [wk1Camt, wk2Camt]))).created).toBe(2);
    // LHV MCP dates the second movement on 11-30 (settled before midnight) and uses its own texts.
    const wk1Lhv: CrossSourceMovement = { ...wk1Camt, text: "SAVINGS W48 standing order" };
    const wk2Lhv: CrossSourceMovement = { ...wk2Camt, dtime: "2026-11-30T21:30:00Z", text: "SAVINGS W49 standing order" };
    const period = { from: "2026-11-23", to: "2026-11-30" };
    const out = await env.importOnce(env.lhvOf(period, wk1Lhv, wk2Lhv), period);
    expect(out.created).toBe(0);
    expect(env.ledger).toHaveLength(2);
    expect(out.skipped.map(row => [row.date, row.skip_code, row.duplicate_transaction_ids])).toEqual([
      ["2026-11-23", "cross_source_possible_duplicate", [9001]],
      ["2026-11-30", "cross_source_ambiguous", [9001, 9002]],
    ]);
  });

  it("IBAN-only identity: the API reads bank_account_no back empty, the marker's IBAN still agrees (R2-L3)", async () => {
    const env = setup();
    const bobCamt: CrossSourceMovement = { id: 3101, dtime: "2026-11-21T10:00:00Z", amount: 500, text: "INV7", counterparty: { name: "BOB SYNTHETIC AS", iban: BOB.iban } };
    expect((await env.importOnce(env.camtFor([movementAsCamtEntry(bobCamt)], "2026-11-21", "2026-11-21", [bobCamt]))).created).toBe(1);
    // Another name form and text: only the IBAN agrees.
    const bobLhv: CrossSourceMovement = { ...bobCamt, text: "Arve 7 tasumine", counterparty: { name: "AS Synthetic Bob", iban: BOB.iban } };
    const alice: CrossSourceMovement = { id: 3103, dtime: "2026-11-21T12:00:00Z", amount: 500, text: "Alice gift", counterparty: ALICE };
    const period = { from: "2026-11-21", to: "2026-11-21" };
    const out = await env.importOnce(env.lhvOf(period, bobLhv, alice), period);
    expect(out.created).toBe(1);
    expect(String(env.ledger[1]!.description)).toContain("Alice gift");
    expect(out.skipped).toEqual([expect.objectContaining({ skip_code: "cross_source_possible_duplicate", duplicate_transaction_ids: [9001],
      counterparty: expect.stringContaining("AS Synthetic Bob") })]);
  });

  it("a cross_source_ambiguous row that is not a quiet skip is listed as a held row (R2-L4)", async () => {
    const env = setup();
    const SAVINGS = { name: "Synthetic Savings", iban: "EE771010220000000008" };
    const wk2Camt: CrossSourceMovement = { id: 3202, dtime: "2026-12-01T00:30:00Z", amount: -200, text: "Weekly transfer W49", counterparty: SAVINGS };
    await env.importOnce(env.camtFor([movementAsCamtEntry(wk2Camt)], "2026-12-01", "2026-12-01", [wk2Camt]));
    const wk2Lhv: CrossSourceMovement = { ...wk2Camt, dtime: "2026-11-30T21:30:00Z", text: "SAVINGS W49 standing order" };
    const period = { from: "2026-11-30", to: "2026-11-30" };
    const dry = await env.dryRun(env.lhvOf(period, wk2Lhv), period);
    const result = dry.payload.result;
    expect(result.execution.skipped).toEqual([expect.objectContaining({ skip_code: "cross_source_ambiguous", direction: "DBIT" })]);
    expect((result.workflow.needs_review as Array<Record<string, unknown>>).map(item => [item.code, item.skip_code, item.amount, item.direction]))
      .toEqual([["camt_held_row", "cross_source_ambiguous", 200, "DBIT"]]);
    expect(result.workflow.summary).toContain("cross_source_ambiguous: 1");
  });

  describe("loose scenarios keep their outcomes", () => {
    const LANDLORD = { name: "Synthetic Landlord OÜ", iban: "EE881010220000000009" };
    const period = { from: "2026-11-24", to: "2026-11-24" };
    it.each([
      ["rent split, one booked: the exact twin matches, the other part is created", { name: "SYNTHETIC LANDLORD OU", iban: LANDLORD.iban },
        "Rent Nov part 2", "Rent Nov part 1", "Rent Nov part 2", 1, [[undefined, [9001]]]],
      ["card x2 same merchant, CAMT text cut before the time: both held", undefined,
        "(..0000) 2026-11-24 EUROPARK", "(..0000) 2026-11-24 EUROPARK 10:01 TALLINN", "(..0000) 2026-11-24 EUROPARK 15:44 TALLINN", 0,
        [["cross_source_possible_duplicate", [9001]], ["cross_source_possible_duplicate", [9001]]]],
      ["card x2 same merchant, CAMT text keeps the time: the agreeing one held, the other created", undefined,
        "(..0000) 2026-11-24 EUROPARK 15:44", "(..0000) 2026-11-24 EUROPARK 10:01 TALLINN", "(..0000) 2026-11-24 EUROPARK 15:44 TALLINN", 1,
        [["cross_source_possible_duplicate", [9001]]]],
    ] as const)("%s", async (name, camtParty, camtText, text1, text2, created, skipped) => {
      const env = setup();
      const amount = name.startsWith("rent") ? -600 : -2;
      const party = name.startsWith("rent") ? LANDLORD : undefined;
      const bookedCamt: CrossSourceMovement = { id: 3302, dtime: "2026-11-24T13:44:00Z", amount, text: camtText, ...(camtParty ? { counterparty: camtParty } : {}) };
      expect((await env.importOnce(env.camtFor([movementAsCamtEntry(bookedCamt)], "2026-11-24", "2026-11-24", [bookedCamt]))).created).toBe(1);
      const p1: CrossSourceMovement = { id: 3301, dtime: "2026-11-24T08:01:00Z", amount, text: text1, ...(party ? { counterparty: party } : {}) };
      const p2: CrossSourceMovement = { ...bookedCamt, text: text2, ...(party ? { counterparty: party } : {}) };
      const out = await env.importOnce(env.lhvOf(period, p1, p2), period);
      expect(out.created).toBe(created);
      expect(out.skipped.map(row => [row.skip_code, row.duplicate_transaction_ids])).toEqual(skipped);
      expect(out.skipped.some(row => row.quiet_cross_source === true)).toBe(false);
    });
  });
});

describe("one booked row near two same-amount movements on different days (review R3-L1)", () => {
  it("a CAMT row dated a day before its MCP twin is not quietly absorbed by another, missing same-amount movement: both are held", async () => {
    const env = setup();
    // B: BookgDt 2026-03-10, no ValDt; the LHV MCP dates it 2026-03-11 (Tallinn), as in "dates differ between the sources".
    const b: CrossSourceMovement = { id: 951, dtime: "2026-03-10T22:30:00Z", amount: -15, text: "Synthetic late payment", counterparty: SUPPLIER };
    const first = await env.importOnce(env.camtFor([{ ...movementAsCamtEntry(b), date: "2026-03-10", dtime: undefined }], "2026-03-10", "2026-03-11", [b]));
    expect(first.created).toBe(1);
    env.ledger[0]!.status = "CONFIRMED";
    env.api.journals.listAllWithPostings.mockResolvedValue([
      { id: 801, effective_date: "2026-03-10", registered: true, is_deleted: false, operation_type: "TRANSACTION", operations_id: 9001, document_number: null,
        postings: [{ accounts_id: 1020, accounts_dimensions_id: DIMENSION, type: "C", amount: 15, base_amount: 15, cl_currencies_id: "EUR", is_deleted: false }] },
    ]);
    // A: a separate 15.00 payment to the same supplier on 2026-03-10 that the books lack.
    const a: CrossSourceMovement = { id: 952, dtime: "2026-03-10T09:00:00Z", amount: -15, text: "Synthetic second payment", counterparty: SUPPLIER };
    const out = await env.importOnce(env.lhvOf(PERIOD_10_11, a, b), PERIOD_10_11);
    expect(out.created).toBe(0);
    expect(out.skipped.map(row => [row.date, row.skip_code, row.duplicate_transaction_ids, row.quiet_cross_source]))
      .toEqual([["2026-03-10", "cross_source_possible_duplicate", [9001], undefined], ["2026-03-11", "cross_source_possible_duplicate", [9001], undefined]]);
    // The reason names the held row's own date when it differs from the entry's.
    expect(out.skipped[1]!.reason).toContain("a row of 2026-03-10 ");
    expect(env.ledger.map(row => String(row.description).split("\n")[0])).toEqual(["Synthetic late payment"]);
    const needsReview = (await env.dryRun(env.lhvOf(PERIOD_10_11, a, b), PERIOD_10_11)).payload.result.workflow.needs_review;
    expect((needsReview as Array<Record<string, unknown>>).map(row => [row.date, row.skip_code, row.duplicate_transaction_ids]))
      .toEqual([["2026-03-10", "cross_source_possible_duplicate", [9001]], ["2026-03-11", "cross_source_possible_duplicate", [9001]]]);
  });
});

describe("one booked row on the closing day whose twin lies after the close (review R4)", () => {
  it("an MCP entry on the closing day is not quietly absorbed by a CAMT row whose MCP twin is dated after the close, and that twin is held, not created, next month", async () => {
    const env = setup();
    // X: BookgDt 2026-03-31; the LHV MCP dates it 2026-04-01 (Tallinn).
    const x: CrossSourceMovement = { id: 961, dtime: "2026-03-31T22:30:00Z", amount: -15, text: "Synthetic late payment", counterparty: SUPPLIER };
    const first = await env.importOnce(env.camtFor([{ ...movementAsCamtEntry(x), date: "2026-03-31", dtime: undefined }], "2026-03-31", "2026-04-01", [x]));
    expect(first.created).toBe(1);
    env.ledger[0]!.status = "CONFIRMED";
    env.api.journals.listAllWithPostings.mockResolvedValue([
      { id: 801, effective_date: "2026-03-31", registered: true, is_deleted: false, operation_type: "TRANSACTION", operations_id: 9001, document_number: null,
        postings: [{ accounts_id: 1020, accounts_dimensions_id: DIMENSION, type: "C", amount: 15, base_amount: 15, cl_currencies_id: "EUR", is_deleted: false }] },
    ]);
    // A: a separate 15.00 payment to the same supplier on 2026-03-31 that the books lack; the March statement closes on 03-31.
    const a: CrossSourceMovement = { id: 962, dtime: "2026-03-31T09:00:00Z", amount: -15, text: "Synthetic second payment", counterparty: SUPPLIER };
    const march = { from: "2026-03-30", to: "2026-03-31" };
    const out = await env.importOnce(env.lhvOf(march, a), march);
    expect(out.created).toBe(0);
    expect(out.skipped.map(row => [row.date, row.skip_code, row.duplicate_transaction_ids, row.quiet_cross_source]))
      .toEqual([["2026-03-31", "cross_source_possible_duplicate", [9001], undefined]]);
    // The row lies inside this statement's period: no earlier-start step.
    expect(out.skipped[0]!.reason).not.toContain("start the statement period");
    const needsReview = (await env.dryRun(env.lhvOf(march, a), march)).payload.result.workflow.needs_review;
    expect((needsReview as Array<Record<string, unknown>>).map(row => [row.date, row.skip_code, row.duplicate_transaction_ids]))
      .toEqual([["2026-03-31", "cross_source_possible_duplicate", [9001]]]);
    // April: X itself, the only claimant of the row, which is dated before the statement's first day.
    const april = { from: "2026-04-01", to: "2026-04-01" };
    const next = await env.importOnce(env.lhvOf(april, x), april);
    expect(next.created).toBe(0);
    expect(next.skipped.map(row => [row.date, row.skip_code, row.duplicate_transaction_ids, row.quiet_cross_source]))
      .toEqual([["2026-04-01", "cross_source_possible_duplicate", [9001], undefined]]);
    // Item 6 (live 2026-12-19): the hold stays and names the exit that resolved it live.
    expect(next.skipped[0]!.reason).toContain("Transaction 9001 is dated before this statement starts (2026-04-01). " +
      "Next step: start the statement period at least 7 days earlier (from 2026-03-25 or before) so that row is inside the period, and preview again.");
    expect(env.ledger.map(row => String(row.description).split("\n")[0])).toEqual(["Synthetic late payment"]);
  });
});

describe("a quiet cross-source skip is released only by an exact closing balance (review R3-M1)", () => {
  const quiet = { date: "2026-03-10", amount: 15, skip_code: "cross_source_ambiguous", quiet_cross_source: true } as CamtSkippedRow;
  const balance = (difference: number, within_tolerance: boolean | null) =>
    ({ check: { difference, within_tolerance } as StatementBalanceCheck, persisted: false, notes: [] });

  it("a difference within the balance check's tolerance still needs review", () => {
    expect(isQuietSkipNeedingReview(quiet, balance(0.05, true))).toBe(true);
    expect(isQuietSkipNeedingReview(quiet, balance(-0.01, true))).toBe(true);
  });

  it("an exact match releases it; a missing or failed comparison does not", () => {
    expect(isQuietSkipNeedingReview(quiet, balance(0, true))).toBe(false);
    expect(isQuietSkipNeedingReview(quiet, balance(0, null))).toBe(true);
    expect(isQuietSkipNeedingReview(quiet, undefined)).toBe(true);
  });
});

describe("statement_period.provisional_row_ids: an outgoing payment of today, created before the day ends", () => {
  // A fixed "today" (Tallinn): 2026-03-20 15:00. Only Date is faked.
  const TODAY = "2026-03-20";
  const TOMORROW = "2026-03-21";
  const PAID: CrossSourceMovement = { id: 501, dtime: tallinnInstant(TODAY, "10:15:00.000"), amount: -120, text: "Synthetic invoice 77", counterparty: SUPPLIER };
  const OTHER_OUT: CrossSourceMovement = { id: 502, dtime: tallinnInstant(TODAY, "11:00:00.000"), amount: -9.9, text: "Synthetic invoice 78", counterparty: SUPPLIER };
  const INCOMING: CrossSourceMovement = { id: 503, dtime: tallinnInstant(TODAY, "12:00:00.000"), amount: 50, text: "Synthetic sale 12", counterparty: BUYER };
  const LATER: CrossSourceMovement = { id: 504, dtime: tallinnInstant(TODAY, "18:30:00.000"), amount: 30, text: "Synthetic sale 13", counterparty: BUYER };
  const YESTERDAY_ROW: CrossSourceMovement = { id: 500, dtime: tallinnInstant("2026-03-19", "09:00:00.000"), amount: -3, text: "Synthetic fee" };
  const DAY = { from: TODAY, to: TODAY };
  const withIds = (period: { from: string; to: string }, ids: string[]) => ({ ...period, provisional_row_ids: ids });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(tallinnInstant(TODAY, "15:00:00.000")));
    resetPendingCamtWritesForTests();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** An LHV MCP statement of a range ending today (no FINAL balance), opening 0. */
  const todayStatement = (movements: CrossSourceMovement[], period = DAY, mutate?: (statement: Record<string, unknown>) => void) => {
    const statement = lhvStatement({ ...period, rows: movements.map(movementAsLhvRow), opening: 0, today: TODAY });
    mutate?.(statement.statement as Record<string, unknown>);
    return lhvInline(statement);
  };
  const ref = (row: CamtSkippedRow) => row.bank_reference?.match(/LHVT\d+/)?.[0];
  const heldCodes = (outcome: ImportOutcome) => outcome.skipped.map(row => [ref(row), row.skip_code]);

  it("creates the listed outgoing row of today; every other row of today stays held as before", async () => {
    const env = setup();
    const outcome = await env.importOnce(todayStatement([PAID, OTHER_OUT, INCOMING]), withIds(DAY, ["501"]));
    expect(outcome.created).toBe(1);
    expect(env.ledger).toHaveLength(1);
    expect(env.ledger[0]).toMatchObject({ date: TODAY, amount: 120, type: "C" });
    expect(String(env.ledger[0]!.description)).toContain("src=lhv");
    expect(heldCodes(outcome).sort()).toEqual([["LHVT502", "provisional_day"], ["LHVT503", "provisional_day"]]);
    const dry = parseToolPayload<Envelope>(outcome.dryText).result;
    expect(dry.workflow.summary).toContain("Listed in provisional_row_ids, created on approval although today is not over: LHVT501.");
    expect(dry.workflow.summary).toContain(`The balance of ${TODAY} is checked on its import after the day has ended (tomorrow)`);
    // The approved list is part of the suggested execute arguments.
    expect(JSON.stringify(dry)).toContain('"provisional_row_ids":["501"]');
    const executed = parseToolPayload<Envelope>(outcome.executeText!).result;
    expect(executed.workflow.summary).toContain("Listed in provisional_row_ids, created although today is not over: LHVT501.");
  });

  it("a range longer than today alone refuses the opt-in", async () => {
    const env = setup();
    const period = { from: "2026-03-19", to: TODAY };
    const dry = await env.call({ mode: "dry_run", file_path: todayStatement([YESTERDAY_ROW, PAID], period), accounts_dimensions_id: DIMENSION, statement_period: withIds(period, ["501"]) });
    expect(dry.isError).toBe(true);
    expect(dry.payload.result.category).toBe("provisional_row_ids_not_applicable");
    expect(dry.payload.result.error).toContain("dateFrom = dateTo = 2026-03-20");
    expect(env.ledger).toHaveLength(0);
  });

  it.each([["yesterday", "2026-03-19"], ["tomorrow", TOMORROW], ["a week earlier", "2026-03-13"]])(
    "a hand-made row of the amount dated %s (settlement window) holds the listed row and names it", async (_label, date) => {
      const env = setup();
      env.land({ accounts_dimensions_id: DIMENSION, date, amount: 120, cl_currencies_id: "EUR", description: "Paid by hand" });
      const outcome = await env.importOnce(todayStatement([PAID]), withIds(DAY, ["501"]));
      expect(outcome.created).toBe(0);
      expect(outcome.skipped.map(row => [ref(row), row.skip_code, row.duplicate_transaction_ids])).toEqual([["LHVT501", "cross_source_possible_duplicate", [9001]]]);
      expect(parseToolPayload<Envelope>(outcome.dryText).result.workflow.summary)
        .toContain("LHVT501 was listed in provisional_row_ids but was not created: The books already hold a row");
      expect(env.ledger).toHaveLength(1);
    });

  it("a row of the amount outside the window, or of the other direction, does not hold it", async () => {
    const env = setup();
    env.land({ accounts_dimensions_id: DIMENSION, date: "2026-03-12", amount: 120, cl_currencies_id: "EUR", description: "Older payment" });
    env.land({ accounts_dimensions_id: DIMENSION, date: TODAY, amount: 120, cl_currencies_id: "EUR", description: "WISE:TRANSFER-1 Synthetic refund [source_direction=IN]" });
    expect((await env.importOnce(todayStatement([PAID]), withIds(DAY, ["501"]))).created).toBe(1);
  });

  it("the execute summary names as created only the listed rows actually written", async () => {
    const env = setup();
    const statement = todayStatement([PAID]);
    const dry = await env.dryRun(statement, withIds(DAY, ["501"]));
    env.api.transactions.create.mockImplementationOnce(async () => {
      throw new HttpError("API request failed: POST /transactions → 400", 400, "POST", "/transactions");
    });
    const executed = await env.execute(statement, withIds(DAY, ["501"]), dry.payload.result.plan_handle!);
    expect(env.ledger).toHaveLength(0);
    const summary = executed.payload.result.workflow.summary;
    expect(summary).not.toContain("created although today is not over");
    expect(summary).toContain("LHVT501 was listed in provisional_row_ids and approved but this run did not create it");
    expect(summary).toContain("LHVT501 was listed in provisional_row_ids and approved but this run did not create it: a check stopped it or the API rejected it, and nothing was written for it.");
  });

  it("a listed row whose create answer is lost is an unknown outcome, never 'did not create it' (astra r2 N3)", async () => {
    const env = setup();
    const statement = todayStatement([PAID]);
    env.api.transactions.create.mockImplementationOnce(async (payload: Record<string, unknown>) => {
      env.land(payload);
      throw new Error("socket hang up");
    });
    const outcome = await env.importOnce(statement, withIds(DAY, ["501"]));
    expect(env.ledger).toHaveLength(1);
    const summary = parseToolPayload<Envelope>(outcome.executeText!).result.workflow.summary;
    expect(summary).not.toContain("did not create it");
    expect(summary).toContain("LHVT501 was listed in provisional_row_ids and approved; its create was sent but the outcome is unknown: the row may exist. Do not create it by hand");
    expect(summary).not.toContain("created although today is not over");
  });

  it("a stored LHV row taking a listed row's bank reference with another amount during the run stops it (Neon #2)", async () => {
    // The marker text an import of LHVT502 writes, from a separate ledger.
    const other = setup();
    expect((await other.importOnce(todayStatement([OTHER_OUT]), withIds(DAY, ["502"]))).created).toBe(1);
    const markerOf502 = String(other.ledger[0]!.description);

    const env = setup();
    const statement = todayStatement([PAID, OTHER_OUT]);
    const dry = await env.dryRun(statement, withIds(DAY, ["501", "502"]));
    // Right after LHVT501 is written, another writer stores LHVT502 at 9.50 instead of 9.90.
    env.api.transactions.create.mockImplementationOnce(async (payload: Record<string, unknown>) => {
      const id = env.land(payload);
      env.land({ accounts_dimensions_id: DIMENSION, date: TODAY, amount: 9.5, cl_currencies_id: "EUR", description: markerOf502 });
      return { code: 200, created_object_id: id, messages: [] };
    });
    const executed = await env.execute(statement, withIds(DAY, ["501", "502"]), dry.payload.result.plan_handle!);
    expect(env.api.transactions.create).toHaveBeenCalledTimes(1);
    expect(env.ledger).toHaveLength(2);
    expect(executed.text).toContain("lhv_booked_row_mismatch");
  });

  it("without the opt-in the same row is held (unchanged)", async () => {
    const env = setup();
    const outcome = await env.importOnce(todayStatement([PAID]), DAY);
    expect(outcome.created).toBe(0);
    expect(heldCodes(outcome)).toEqual([["LHVT501", "provisional_day"]]);
  });

  it("accepts the id as the bank reference LHVT<id> too", async () => {
    const env = setup();
    expect((await env.importOnce(todayStatement([PAID]), withIds(DAY, ["LHVT501"]))).created).toBe(1);
  });

  it("an incoming row of today listed is held with a reason naming it", async () => {
    const env = setup();
    const outcome = await env.importOnce(todayStatement([INCOMING]), withIds(DAY, ["503"]));
    expect(outcome.created).toBe(0);
    expect(heldCodes(outcome)).toEqual([["LHVT503", "provisional_day"]]);
    expect(parseToolPayload<Envelope>(outcome.dryText).result.workflow.summary)
      .toContain("LHVT503 was listed in provisional_row_ids but is an incoming payment");
  });

  it("a row whose status is not booked, or that is only a pending reservation, is held", async () => {
    const env = setup();
    const pending = todayStatement([PAID, OTHER_OUT], DAY, statement => {
      (statement.transactions as Array<Record<string, unknown>>)[0]!.status = "PENDING";
      (statement.transactions as Array<Record<string, unknown>>)[1]!.authorizationId = "A-1";
      statement.reservations = [{ accountsTransactionId: 599, amount: -5, currency: "EUR", direction: "DEBIT" }];
    });
    const outcome = await env.importOnce(pending, withIds(DAY, ["501", "599"]));
    expect(outcome.created).toBe(0);
    const summary = parseToolPayload<Envelope>(outcome.dryText).result.workflow.summary;
    expect(summary).toContain('LHVT501 was listed in provisional_row_ids but carries a status other than booked (pending or unknown). Not created.');
    expect(summary).toContain("LHVT599 was listed in provisional_row_ids but is not a booked transaction of this statement");
    const authorised = await env.importOnce(pending, withIds(DAY, ["502"]));
    expect(authorised.created).toBe(0);
    expect(parseToolPayload<Envelope>(authorised.dryText).result.workflow.summary)
      .toContain("LHVT502 was listed in provisional_row_ids but carries reservation or authorisation data (it may still be pending). Not created.");
  });

  it("an id the statement does not carry is named in the hold reasons; the listed rows that qualify are still created", async () => {
    const env = setup();
    const outcome = await env.importOnce(todayStatement([PAID]), withIds(DAY, ["501", "777"]));
    expect(outcome.created).toBe(1);
    expect(parseToolPayload<Envelope>(outcome.dryText).result.workflow.summary)
      .toContain("LHVT777 was listed in provisional_row_ids but is not a booked transaction of this statement");
  });

  it("a row the books already hold under its bank reference is not created again", async () => {
    const env = setup();
    expect((await env.importOnce(todayStatement([PAID]), withIds(DAY, ["501"]))).created).toBe(1);
    const again = await env.importOnce(todayStatement([PAID, OTHER_OUT]), withIds(DAY, ["501"]));
    expect(again.created).toBe(0);
    expect(again.skipped.filter(row => ref(row) === "LHVT501").map(row => [row.duplicate_transaction_ids, row.skip_code])).toEqual([[[9001], undefined]]);
    expect(parseToolPayload<Envelope>(again.dryText).result.workflow.summary)
      .toContain("LHVT501 was listed in provisional_row_ids but was not created: Existing transaction matched by bank reference");
    expect(env.ledger).toHaveLength(1);
  });

  it("a booked row of the other source or a hand-made row of its date, amount and direction holds it", async () => {
    const env = setup();
    env.land({ accounts_dimensions_id: DIMENSION, date: TODAY, amount: 120, cl_currencies_id: "EUR", description: "Paid by hand" });
    const outcome = await env.importOnce(todayStatement([PAID]), withIds(DAY, ["501"]));
    expect(outcome.created).toBe(0);
    expect(heldCodes(outcome)).toEqual([["LHVT501", "cross_source_possible_duplicate"]]);
    expect(env.ledger).toHaveLength(1);
  });

  it("changing the list after the preview is plan drift", async () => {
    const env = setup();
    const statement = todayStatement([PAID, OTHER_OUT]);
    const dry = await env.dryRun(statement, withIds(DAY, ["501"]));
    const executed = await env.execute(statement, withIds(DAY, ["501", "502"]), dry.payload.result.plan_handle!);
    expect(executed.isError).toBe(true);
    expect(executed.payload.result.category).toBe("plan_drift");
    expect(env.ledger).toHaveLength(0);
  });

  it("a range that does not end today refuses the opt-in", async () => {
    const env = setup();
    const yesterday = { from: "2026-03-19", to: "2026-03-19" };
    const statement = lhvInline(lhvStatement({ ...yesterday, rows: [movementAsLhvRow(YESTERDAY_ROW)], opening: 0, today: TODAY }));
    const dry = await env.call({ mode: "dry_run", file_path: statement, accounts_dimensions_id: DIMENSION, statement_period: withIds(yesterday, ["500"]) });
    expect(dry.isError).toBe(true);
    expect(dry.payload.result.category).toBe("provisional_row_ids_not_applicable");
    expect(env.ledger).toHaveLength(0);
  });

  it.each([["amount", { amount: 119 }], ["date", { date: "2026-03-19" }]])(
    "tomorrow: a stored LHV row of its bank reference with another %s is held for review, not skipped", async (_label, change) => {
      const env = setup();
      env.record([PAID]);
      expect((await env.importOnce(todayStatement([PAID]), withIds(DAY, ["501"]))).created).toBe(1);
      Object.assign(env.ledger[0]!, change);
      vi.setSystemTime(new Date(tallinnInstant(TOMORROW, "09:00:00.000")));
      const next = await env.importOnce(env.lhvOf(DAY, PAID), DAY);
      expect(next.created).toBe(0);
      expect(next.skipped.map(row => [ref(row), row.skip_code, row.duplicate_transaction_ids])).toEqual([["LHVT501", "lhv_booked_row_mismatch", [9001]]]);
      expect(next.skipped[0]!.reason).toContain("Transaction 9001 carries this row's bank reference but stores");
      const review = parseToolPayload<Envelope>(next.dryText).result.workflow.needs_review as Array<Record<string, unknown>>;
      expect(review.map(item => [item.code, item.skip_code])).toEqual([["camt_held_row", "lhv_booked_row_mismatch"]]);
    });

  it("tomorrow's closed import of the day recognises the row by bank reference and passes the balance gate with it", async () => {
    const env = setup();
    env.record([PAID]);
    expect((await env.importOnce(todayStatement([PAID, OTHER_OUT]), withIds(DAY, ["501"]))).created).toBe(1);

    vi.setSystemTime(new Date(tallinnInstant(TOMORROW, "09:00:00.000")));
    // The closed day: only the listed row → nothing to create, the balance reconciles.
    const only = await env.importOnce(env.lhvOf(DAY, PAID), DAY);
    expect(only.created).toBe(0);
    expect(only.skipped.map(row => [ref(row), row.duplicate_transaction_ids, row.skip_code])).toEqual([["LHVT501", [9001], undefined]]);
    const check = (JSON.parse(only.dryText) as { result: { statement_balance_check?: { within_tolerance: boolean; difference: number } } }).result.statement_balance_check;
    expect(check).toMatchObject({ within_tolerance: true, difference: 0 });

    // The whole closed day, with the rows held yesterday and one booked later: the listed row
    // counts in the balance gate, so the others are created; it is not created twice.
    const whole = await env.importOnce(env.lhvOf(DAY, PAID, OTHER_OUT, LATER), DAY);
    expect(whole.created).toBe(2);
    expect(whole.skipped.map(row => [ref(row), row.duplicate_transaction_ids, row.skip_code])).toEqual([["LHVT501", [9001], undefined]]);
    expect(env.ledger.map(row => row.amount).sort((a, b) => Number(a) - Number(b))).toEqual([9.9, 30, 120]);
  });
});

describe("the balance gate reads a draft's EUR base exactly (Astra EV4 B2)", () => {
  // Previous-day Wise PROJECT row USD 13,200,000 at 1.10 on this dimension, opening EUR 12,000,000.01, LHV M1 −24.50
  // on DAY_10, closing 11,999,975.51. Only the stored EUR base varies.
  it.each([
    [12_000_000.01, 1],
    [12_000_000.010001, 0],
    [12_000_000.010002, 0],
  ])("EUR base %s: creates %i", async (base, creates) => {
    const env = setup();
    env.land({ accounts_dimensions_id: DIMENSION, date: "2026-03-09", amount: 13_200_000, cl_currencies_id: "USD", currency_rate: 1.1, base_amount: base,
      description: "WISE:SYNTH-9001 Transfer in [source_direction=IN]" });
    env.record([{ id: 9101, dtime: "2026-03-09T08:00:00Z", amount: 12_000_000.01, text: "Wise" }]);
    const mcp = await env.importOnce(env.lhvOf(DAY_10, M1), DAY_10);
    expect(mcp.created).toBe(creates);
    expect(env.api.transactions.create).toHaveBeenCalledTimes(creates);
    if (creates === 0) expect(mcp.skipped).toEqual([expect.objectContaining({ skip_code: "cross_source_balance_gate" })]);
  });
});

describe("the pre-write re-check window (owner run 2026-12-17, O-S4)", () => {
  it("spans the statement's entries, period and closing day, widened by the margin", () => {
    const loaded = preflightLhvStatementJson(JSON.stringify(lhvStatement({ from: "2026-03-10", to: "2026-03-11", rows: [movementAsLhvRow(M1)], opening: 0 })),
      PERIOD_10_11, "2026-12-11");
    if (!loaded.ok) throw new Error("fixture statement refused");
    expect(CAMT_RECHECK_MARGIN_DAYS).toBeGreaterThanOrEqual(28);
    expect(camtRecheckWindow(loaded.value)).toEqual({ start_date: "2026-02-03", end_date: "2026-04-15" });
  });

  it("a record two reads list with another status or deleted flag is a conflict; the run's own rows and agreeing records are not (astra final B1)", () => {
    const state = (row: { status: string; is_deleted?: boolean }) => `${row.status}|${row.is_deleted === true}`;
    const earlier: Array<{ id: number; status: string; is_deleted?: boolean }> = [{ id: 1, status: "CONFIRMED" }, { id: 2, status: "PROJECT" }];
    expect(readsConflictOnState(earlier, [{ id: 1, status: "PROJECT" }], state)).toBe(true);
    expect(readsConflictOnState(earlier, [{ id: 2, status: "PROJECT", is_deleted: true }], state)).toBe(true);
    expect(readsConflictOnState(earlier, [{ id: 1, status: "PROJECT" }], state, new Set([1]))).toBe(false);
    expect(readsConflictOnState(earlier, [{ id: 1, status: "CONFIRMED" }, { id: 3, status: "PROJECT" }], state)).toBe(false);
  });

  it("takes the fresh copy inside the window, keeps the whole read outside it and a row the fresh read lost (fail closed)", () => {
    const inWindow = (row: { date: string }) => row.date >= "2026-03-01" && row.date <= "2026-03-31";
    const whole = [
      { id: 1, date: "2025-06-01", status: "PROJECT" },
      { id: 2, date: "2026-03-10", status: "PROJECT" },
      { id: 3, date: "2026-03-11", status: "PROJECT" },
    ];
    const fresh = [
      { id: 2, date: "2026-03-10", status: "CONFIRMED" },
      { id: 4, date: "2026-03-12", status: "PROJECT" },
      // A server that ignores the range: an old row's fresh copy outside the window is not used.
      { id: 1, date: "2025-06-01", status: "CONFIRMED" },
    ];
    expect(mergeRecheckWindow(whole, fresh, inWindow)).toEqual([
      { id: 1, date: "2025-06-01", status: "PROJECT" },
      { id: 2, date: "2026-03-10", status: "CONFIRMED" },
      { id: 3, date: "2026-03-11", status: "PROJECT" },
      { id: 4, date: "2026-03-12", status: "PROJECT" },
    ]);
  });
});
