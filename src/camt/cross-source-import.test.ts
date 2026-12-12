import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerCamtImportTools, type CamtPlanErrorPayload, type CamtProcessedImportPayload, type ProcessCamt053Payload } from "../tools/camt-import.js";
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
import { preflightLhvStatementJson } from "../lhv/statement-adapter.js";
import { encodeMarkerTime } from "../settlement-time.js";
import { preflightCamt053Xml } from "./parser.js";
import { renderCamtDescriptionV1 } from "./marker-render-v1.js";
import { CAMT_DAY_REVIEW_CODES } from "./day-reconciliation.js";
import { resetPendingCamtWritesForTests } from "./pending-writes.js";
import type { CamtSkippedRow } from "./types.js";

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
  // Read back as the API does: no direct bank fields, type always "C".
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
  registerCamtImportTools(server, api, createTestRuntimeSafetyContext());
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
  return { api, ledger, land, call, dryRun, execute, importOnce };
}

const camtInput = (entries: Camt08FixtureEntry[], from = "2026-03-10", to = "2026-03-12") =>
  `base64:${Buffer.from(camt08Xml({ from, to, entries })).toString("base64")}`;
const camtOf = (...movements: CrossSourceMovement[]) => camtInput(movements.map(movementAsCamtEntry));

const PERIOD_10_11 = { from: "2026-03-10", to: "2026-03-11" };
const lhvRowsInput = (rows: LhvFixtureRow[], period: { from: string; to: string }) =>
  lhvInline(lhvStatement({ from: period.from, to: period.to, rows }));
const lhvOf = (period: { from: string; to: string }, ...movements: CrossSourceMovement[]) =>
  lhvRowsInput(movements.map(movementAsLhvRow), period);

const isDayReview = (row: CamtSkippedRow) => row.skip_code !== undefined && CAMT_DAY_REVIEW_CODES.includes(row.skip_code);

/** Every overlapping row is accounted for: a ledger id, or a day review. */
function expectAccountedFor(skipped: CamtSkippedRow[]): void {
  for (const row of skipped) {
    expect(row.duplicate_transaction_ids.length > 0 || isDayReview(row), JSON.stringify(row)).toBe(true);
  }
}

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
  it("CAMT → MCP: the MCP rows are proven by their settlement second (P2), nothing created", async () => {
    const env = setup();
    expect((await env.importOnce(camtOf(M1, M2, M3))).created).toBe(3);
    const second = await env.importOnce(lhvOf(PERIOD_10_11, M1, M2, M3), PERIOD_10_11);
    expect(second.created).toBe(0);
    expect(second.skipped).toHaveLength(3);
    expect(second.skipped.every(row => row.duplicate_transaction_ids.length === 1 && row.skip_code === undefined)).toBe(true);
    expect(env.ledger).toHaveLength(3);
  });

  it("MCP → CAMT: the CAMT entries are proven by their settlement second (P2), nothing created", async () => {
    const env = setup();
    expect((await env.importOnce(lhvOf(PERIOD_10_11, M1, M2, M3), PERIOD_10_11)).created).toBe(3);
    const second = await env.importOnce(camtInput([M1, M2, M3].map(movementAsCamtEntry), "2026-03-03", "2026-03-18"));
    expect(second.created).toBe(0);
    expect(second.skipped.map(row => row.duplicate_transaction_ids.length)).toEqual([1, 1, 1]);
    expect(second.skipped.every(row => row.skip_code === undefined)).toBe(true);
    expect(env.ledger).toHaveLength(3);
  });

  it("CAMT → MCP → CAMT: the third import matches its own rows by bank reference (P1)", async () => {
    const env = setup();
    await env.importOnce(camtOf(M1, M2, M3));
    await env.importOnce(lhvOf(PERIOD_10_11, M1, M2, M3), PERIOD_10_11);
    const third = await env.importOnce(camtOf(M1, M2, M3));
    expect(third.created).toBe(0);
    expect(third.skipped.map(row => row.duplicate_transaction_ids)).toEqual([[9001], [9002], [9003]]);
  });

  it("MCP → MCP: repeating a range that includes today creates nothing twice; today stays provisional", async () => {
    const env = setup();
    const today = todayInTallinn();
    const yesterday = new Date(Date.parse(`${today}T12:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
    const period = { from: yesterday, to: today };
    const early: LhvFixtureRow = { id: 401, dtime: tallinnInstant(yesterday, "10:00:00.000"), amount: -4.2 };
    const todayRow: LhvFixtureRow = { id: 402, dtime: tallinnInstant(today, "00:00:01.000"), amount: -1.1 };
    const statement = (rows: LhvFixtureRow[]) => lhvInline(lhvStatement({ ...period, rows, today }));
    const first = await env.importOnce(statement([early, todayRow]), period);
    expect(first.created).toBe(1);
    expect(first.skipped).toEqual([expect.objectContaining({ skip_code: "provisional_day" })]);
    const later: LhvFixtureRow = { id: 403, dtime: tallinnInstant(today, "00:00:02.000"), amount: -2.2 };
    const second = await env.importOnce(statement([early, todayRow, later]), period);
    expect(second.created).toBe(0);
    expect(second.skipped.map(row => row.skip_code ?? "P1")).toEqual(["P1", "provisional_day", "provisional_day"]);
    expect(env.ledger).toHaveLength(1);
  });

  it("partial overlaps: only the movements the books lack are created, in both directions", async () => {
    const forward = setup();
    await forward.importOnce(camtInput([M1, M2].map(movementAsCamtEntry), "2026-03-10", "2026-03-10"));
    const mcp = await forward.importOnce(lhvOf(PERIOD_10_11, M1, M2, M3), PERIOD_10_11);
    expect(mcp.created).toBe(1);
    expectAccountedFor(mcp.skipped);
    expect(forward.ledger).toHaveLength(3);

    const backward = setup();
    await backward.importOnce(lhvOf(PERIOD_10_11, M1, M2, M3), PERIOD_10_11);
    const camt = await backward.importOnce(camtInput([M3, M4].map(movementAsCamtEntry), "2026-03-11", "2026-03-12"));
    expect(camt.created).toBe(1);
    expect(camt.skipped).toEqual([expect.objectContaining({ duplicate_transaction_ids: [9003] })]);
    expect(backward.ledger).toHaveLength(4);
  });
});

describe("the day rule (§3.3)", () => {
  it("a hand-made row holds its day for review with the row listed, and (no settlement time) the days of its window", async () => {
    const env = setup();
    env.land({ accounts_dimensions_id: DIMENSION, date: "2026-03-10", amount: 24.5, cl_currencies_id: "EUR", description: "Hand entry" });
    const result = await env.importOnce(lhvOf(PERIOD_10_11, M1, M2, M3), PERIOD_10_11);
    expect(result.created).toBe(0);
    expect(result.skipped).toEqual([
      expect.objectContaining({ date: "2026-03-10", skip_code: "cross_source_unreconciled_day", reconciliation: { day: "2026-03-10", unmatched_statement_entries: 2, unmatched_ledger_transaction_ids: [9001] } }),
      expect.objectContaining({ date: "2026-03-10", skip_code: "cross_source_unreconciled_day" }),
      expect.objectContaining({ date: "2026-03-11", skip_code: "cross_source_unreconciled_day", reconciliation: expect.objectContaining({ unmatched_ledger_transaction_ids: [9001] }) }),
    ]);
  });

  it("a row of unknown direction (no marker) holds its day the same way", async () => {
    const env = setup();
    env.land({ accounts_dimensions_id: DIMENSION, date: "2026-03-11", amount: 5, cl_currencies_id: "EUR", description: null });
    const result = await env.importOnce(camtOf(M1, M2, M3));
    expect(result.created).toBe(2);
    expect(result.skipped).toEqual([expect.objectContaining({ date: "2026-03-11", skip_code: "cross_source_unreconciled_day" })]);
  });

  it("different text at the same second is no proof: review, not created", async () => {
    const env = setup();
    await env.importOnce(camtOf(M1));
    const changed = await env.importOnce(lhvOf({ from: "2026-03-10", to: "2026-03-10" }, { ...M1, text: `${M1.text} (edited)` }), { from: "2026-03-10", to: "2026-03-10" });
    expect(changed.created).toBe(0);
    expect(changed.skipped).toEqual([expect.objectContaining({ duplicate_transaction_ids: [], skip_code: "cross_source_unreconciled_day" })]);
  });

  it("same-second twins: two statement rows against one ledger row, and one against two, go to review", async () => {
    const twinsInLedger = setup();
    const twin = (id: number, camtRef: string): CrossSourceMovement => ({ ...M1, id, camtRef });
    await twinsInLedger.importOnce(camtInput([movementAsCamtEntry(twin(301, "A".repeat(32))), movementAsCamtEntry(twin(302, "B".repeat(32)))], "2026-03-10", "2026-03-10"));
    expect(twinsInLedger.ledger).toHaveLength(2);
    const one = await twinsInLedger.importOnce(lhvOf({ from: "2026-03-10", to: "2026-03-10" }, twin(301, "A".repeat(32))), { from: "2026-03-10", to: "2026-03-10" });
    expect(one.created).toBe(0);
    expect(one.skipped).toEqual([expect.objectContaining({ skip_code: "cross_source_ambiguous" })]);

    const twinsInStatement = setup();
    await twinsInStatement.importOnce(camtInput([movementAsCamtEntry(twin(301, "A".repeat(32)))], "2026-03-10", "2026-03-10"));
    const two = await twinsInStatement.importOnce(lhvOf({ from: "2026-03-10", to: "2026-03-10" }, twin(301, "A".repeat(32)), twin(302, "B".repeat(32))), { from: "2026-03-10", to: "2026-03-10" });
    expect(two.created).toBe(0);
    expect(two.skipped.map(row => row.skip_code)).toEqual(["cross_source_ambiguous", "cross_source_ambiguous"]);
  });

  it("source-scoped P1: an LHV reference never matches a CAMT row carrying the same reference text", async () => {
    const env = setup();
    // A CAMT entry whose AcctSvcrRef happens to be the LHV reference of another movement.
    await env.importOnce(camtInput([{ ...movementAsCamtEntry(M1), ref: `LHVT${M2.id}`, amount: "3.00", text: "Other movement" }], "2026-03-10", "2026-03-10"));
    const result = await env.importOnce(lhvOf({ from: "2026-03-10", to: "2026-03-10" }, M2), { from: "2026-03-10", to: "2026-03-10" });
    expect(result.created).toBe(0);
    expect(result.skipped).toEqual([expect.objectContaining({ duplicate_transaction_ids: [], skip_code: "cross_source_unreconciled_day" })]);
  });

  it("a booking date that is not the settlement day in Tallinn holds the whole day, even on an empty ledger", async () => {
    const env = setup();
    const late = { ...movementAsCamtEntry(M1), date: "2026-03-10", dtime: "2026-03-10T22:30:00Z" };
    const result = await env.importOnce(camtInput([late, movementAsCamtEntry(M2)], "2026-03-10", "2026-03-10"));
    expect(result.created).toBe(0);
    expect(result.skipped.map(row => row.skip_code)).toEqual(["camt_booking_date_mismatch", "camt_booking_date_mismatch"]);
  });

  it.each([
    ["its src=lhv removed", (description: string) => description.replace(" src=lhv", "")],
    ["its whole marker removed", (description: string) => description.replace(/\n\[e-arveldaja-mcp:camt [^\]]+\]$/, "")],
  ])("a stored LHV row with %s never lends its direct LHVT reference to a CAMT entry (P1 needs a verified marker)", async (_name, damage) => {
    const env = setup();
    // This ledger keeps the direct bank reference on read-back.
    env.api.transactions.listAll.mockImplementation(async () =>
      env.ledger.map(row => ({ ...row, bank_account_no: null, type: "C" })));
    const day = { from: "2026-03-10", to: "2026-03-10" };
    const a: CrossSourceMovement = { ...M1, id: 1 };
    expect((await env.importOnce(lhvOf(day, a), day)).created).toBe(1);
    expect(env.ledger[0]!.bank_ref_number).toBe("LHVT1");
    env.ledger[0]!.description = damage(String(env.ledger[0]!.description));
    expect(env.ledger[0]!.description).not.toMatch(/src=lhv/);
    const camt = await env.importOnce(camtInput([
      movementAsCamtEntry(a),
      { ...movementAsCamtEntry({ ...M1, id: 2, amount: -3, text: "Unrelated" }), ref: "LHVT1" },
    ], day.from, day.to));
    expect(camt.created).toBe(0);
    expect(camt.skipped.map(row => row.duplicate_transaction_ids)).toEqual([[], []]);
    expect(camt.skipped.map(row => row.skip_code)).toEqual(["cross_source_unreconciled_day", "cross_source_unreconciled_day"]);
    expect(env.ledger).toHaveLength(1);
  });

  it("a camt.053.001.02 file carries no settlement time, so its markers have no t=", async () => {
    const env = setup();
    await env.importOnce(`base64:${Buffer.from(fixtureCamtXml({ iban: LHV_FIXTURE_IBAN })).toString("base64")}`);
    expect(env.ledger.length).toBeGreaterThan(0);
    for (const row of env.ledger) expect(String(row.description)).not.toMatch(/ t=/);
  });
});

describe("legacy CAMT rows without t= (P3)", () => {
  const DAY = { from: "2026-03-10", to: "2026-03-10" };
  const RENT = { name: "Synthetic Landlord OÜ", iban: "EE441010220000000005" };
  const legacyCamt = (...movements: CrossSourceMovement[]) =>
    camtInput(movements.map((movement) => ({ ...movementAsCamtEntry(movement), dtime: undefined })), DAY.from, DAY.to);

  it("a whole stored text proves the MCP row (P3); nothing created", async () => {
    const env = setup();
    const rent: CrossSourceMovement = { id: 701, dtime: "2026-03-10T09:00:00Z", amount: -10, text: "Rent", counterparty: RENT };
    expect((await env.importOnce(legacyCamt(rent))).created).toBe(1);
    expect(String(env.ledger[0]!.description)).not.toMatch(/ t=/);
    const full = { from: "2026-03-02", to: "2026-03-18" };
    const mcp = await env.importOnce(lhvOf(full, rent), full);
    expect(mcp.created).toBe(0);
    expect(mcp.skipped).toEqual([expect.objectContaining({ duplicate_transaction_ids: [9001] })]);
    expect(mcp.skipped[0]!.skip_code).toBeUndefined();
  });

  it("a shortened stored text never proves: A (long text, stored cut) and B (its short head) both go to review", async () => {
    const env = setup();
    const a: CrossSourceMovement = { id: 711, dtime: "2026-03-10T09:00:00Z", amount: -10, text: `Rent | ${"x".repeat(200)}`, counterparty: RENT };
    const b: CrossSourceMovement = { ...a, id: 712, dtime: "2026-03-10T10:00:00Z", text: "Rent" };
    expect((await env.importOnce(legacyCamt(a))).created).toBe(1);
    const stored = String(env.ledger[0]!.description);
    expect(stored.startsWith("Rent\n")).toBe(true);
    const mcp = await env.importOnce(lhvOf(DAY, a, b), DAY);
    expect(mcp.created).toBe(0);
    expect(mcp.skipped).toHaveLength(2);
    // Neither is skipped as a duplicate: A (the row's possible original) is ambiguous, B holds the day.
    expect(mcp.skipped.map(row => row.skip_code)).toEqual(["cross_source_ambiguous", "cross_source_unreconciled_day"]);
    expect(env.ledger).toHaveLength(1);
    // Without A's long text in the statement the cut row still proves nothing for B.
    const alone = await env.importOnce(lhvOf(DAY, b), DAY);
    expect(alone.skipped).toEqual([expect.objectContaining({ duplicate_transaction_ids: [], skip_code: "cross_source_unreconciled_day" })]);
  });

  it("a surviving legacy leg (no l=) matched by P3 holds its day: the aggregate is never created over it", async () => {
    const env = setup();
    // An interrupted pre-feature import stored only the €40 leg of a €100 split entry.
    const leg: CrossSourceMovement = { id: 731, dtime: "2026-03-10T09:00:00Z", amount: 40, text: "Leg one", counterparty: BUYER };
    expect((await env.importOnce(legacyCamt(leg))).created).toBe(1);
    const aggregate: CrossSourceMovement = { id: 732, dtime: "2026-03-10T09:00:00Z", amount: 100, text: "Batch 7", counterparty: BUYER };
    const separate: CrossSourceMovement = { ...leg, id: 733, dtime: "2026-03-10T12:00:00Z" };
    const mcp = await env.importOnce(lhvOf(DAY, aggregate, separate), DAY);
    expect(mcp.created).toBe(0);
    expect(mcp.skipped).toEqual(expect.arrayContaining([
      expect.objectContaining({ amount: 100, duplicate_transaction_ids: [], skip_code: "camt_legacy_row_day" }),
    ]));
    // The separate €40 payment is not reported as booked against the leg: it is reviewed too.
    expect(mcp.skipped).toEqual(expect.arrayContaining([
      expect.objectContaining({ amount: 40, duplicate_transaction_ids: [9001], skip_code: "camt_legacy_row_day" }),
    ]));
    expect(mcp.skipped.every(isDayReview)).toBe(true);
    expect(env.ledger).toHaveLength(1);
  });

  it("P3 reviews a legacy leg when its next-day aggregate is outside the LHV period", async () => {
    const env = setup();
    const leg = { ...M2, id: 737, amount: 40, text: "Leg one" };
    expect((await env.importOnce(legacyCamt(leg))).created).toBe(1);
    const separate = { ...leg, id: 738 };
    const second = await env.importOnce(lhvOf(DAY, separate), DAY);
    expect(second.created).toBe(0);
    expect(second.skipped).toEqual([expect.objectContaining({ duplicate_transaction_ids: [9001], skip_code: "camt_legacy_row_day" })]);
  });

  it("P3 reviews a legacy leg even when a journal already holds its same-day aggregate", async () => {
    const env = setup();
    const leg = { ...M2, id: 739, amount: 40, text: "Leg one" };
    expect((await env.importOnce(legacyCamt(leg))).created).toBe(1);
    env.api.journals.listAllWithPostings.mockResolvedValue([{
      id: 802, effective_date: DAY.from, registered: true, is_deleted: false, document_number: "BANK:LHVT202",
      postings: [
        { accounts_id: 1020, accounts_dimensions_id: DIMENSION, type: "D", amount: 100, base_amount: 100, cl_currencies_id: "EUR", is_deleted: false },
        { accounts_id: 5000, accounts_dimensions_id: null, type: "C", amount: 100, base_amount: 100, cl_currencies_id: "EUR", is_deleted: false },
      ],
    }]);
    const full = { from: "2026-03-03", to: "2026-03-17" };
    const separate = { ...leg, id: 740 };
    const second = await env.importOnce(lhvOf(full, M2, separate), full);
    expect(second.created).toBe(0);
    expect(second.skipped).toEqual(expect.arrayContaining([
      expect.objectContaining({ amount: 100, review_code: "camt_journal_conflict" }),
      expect.objectContaining({ amount: 40, duplicate_transaction_ids: [9001], skip_code: "camt_legacy_row_day" }),
    ]));
  });

  it("P3 cannot consume a surviving legacy leg when its aggregate settles the next day", async () => {
    const env = setup();
    const leg: CrossSourceMovement = { id: 734, dtime: "2026-03-10T09:00:00Z", amount: 40, text: "Leg one", counterparty: BUYER };
    expect((await env.importOnce(legacyCamt(leg))).created).toBe(1);
    const separate = { ...leg, id: 735 };
    const aggregate = { ...leg, id: 736, dtime: "2026-03-11T09:00:00Z", amount: 100, text: "Batch 7" };
    const second = await env.importOnce(lhvOf(PERIOD_10_11, separate, aggregate), PERIOD_10_11);
    expect(second.created).toBe(0);
    expect(second.skipped).toHaveLength(2);
    expect(second.skipped.every(isDayReview)).toBe(true);
    expect(env.ledger).toHaveLength(1);
  });

  it("a V1-era row cut on a whitespace run (long marker, room left) never proves its head: review", async () => {
    const env = setup();
    const a: CrossSourceMovement = { id: 721, dtime: "2026-03-10T09:00:00Z", amount: -10, text: `Rent${" ".repeat(60)}tail`, counterparty: RENT };
    const b: CrossSourceMovement = { ...a, id: 722, dtime: "2026-03-10T10:00:00Z", text: "Rent" };
    expect((await env.importOnce(legacyCamt(a))).created).toBe(1);
    // What a release before #64 stored for A: the long marker and the text sliced to fit.
    const parsed = preflightCamt053Xml(Buffer.from(legacyCamt(a).slice("base64:".length), "base64").toString("utf8"));
    if (!parsed.ok) throw new Error("fixture");
    const v1 = renderCamtDescriptionV1(parsed.value.entries[0]!.description, parsed.value.entries[0]!);
    expect(v1).toMatch(/^Rent\n\[e-arveldaja-mcp:camt br=/);
    expect(v1!.length).toBeLessThan(148);
    env.ledger[0]!.description = v1;
    const mcp = await env.importOnce(lhvOf(DAY, a, b), DAY);
    expect(mcp.created).toBe(0);
    expect(mcp.skipped.map(row => row.skip_code)).toEqual(["cross_source_ambiguous", "cross_source_ambiguous"]);
  });
});

describe("references and counterparties", () => {
  it("a CAMT EndToEndId used as the reference, against an MCP row without one, is no proof: review", async () => {
    const env = setup();
    const entry = movementAsCamtEntry(M1);
    await env.importOnce(camtInput([{ ...entry, legs: [{ amount: entry.amount, text: M1.text, counterparty: SUPPLIER, ref: entry.ref, endToEndId: "E2E-SYNTH-1" }] }], "2026-03-10", "2026-03-10"));
    expect(env.ledger[0]!.ref_number).toBe("E2E-SYNTH-1");
    const mcp = await env.importOnce(lhvOf({ from: "2026-03-10", to: "2026-03-10" }, M1), { from: "2026-03-10", to: "2026-03-10" });
    expect(mcp.created).toBe(0);
    expect(mcp.skipped).toEqual([expect.objectContaining({ duplicate_transaction_ids: [9001], skip_code: "cross_source_ambiguous" })]);
  });

  it("a stored CAMT EndToEndId never proves an MCP row whose customer reference equals it", async () => {
    const env = setup();
    const day = { from: "2026-03-10", to: "2026-03-10" };
    const a: CrossSourceMovement = { ...M1, id: 801 };
    const b: CrossSourceMovement = { ...M1, id: 802, reference: "1234561" };
    const entryA = movementAsCamtEntry(a);
    // The first import stored only A, its EndToEndId as the reference.
    await env.importOnce(camtInput([{ ...entryA, legs: [{ amount: entryA.amount, text: a.text, counterparty: SUPPLIER, ref: entryA.ref, endToEndId: "1234561" }] }], day.from, day.to));
    expect(env.ledger[0]!.ref_number).toBe("1234561");
    const mcp = await env.importOnce(lhvOf(day, a, b), day);
    expect(mcp.created).toBe(0);
    expect(mcp.skipped.map(row => row.skip_code)).toEqual(["cross_source_ambiguous", "cross_source_ambiguous"]);
    expect(env.ledger).toHaveLength(1);
  });

  it("two MCP rows of one second, amount and direction never P2-match a stored CAMT row, whatever their texts and references", async () => {
    const env = setup();
    const day = { from: "2026-03-10", to: "2026-03-10" };
    // The interrupted CAMT import stored only A ("Rent"), its EndToEndId as the reference.
    const camtA: CrossSourceMovement = { ...M1, id: 821, text: "Rent" };
    const entryA = movementAsCamtEntry(camtA);
    await env.importOnce(camtInput([{ ...entryA, legs: [{ amount: entryA.amount, text: "Rent", counterparty: SUPPLIER, ref: entryA.ref, endToEndId: "1234561" }] }], day.from, day.to));
    expect(env.ledger).toHaveLength(1);
    // LHV shows A under another text, and a distinct B ("Rent", customer reference 1234561) in the same second.
    const lhvA: CrossSourceMovement = { ...M1, id: 821, text: "Invoice 442" };
    const lhvB: CrossSourceMovement = { ...M1, id: 822, text: "Rent", reference: "1234561" };
    const mcp = await env.importOnce(lhvOf(day, lhvA, lhvB), day);
    expect(mcp.created).toBe(0);
    expect(env.ledger).toHaveLength(1);
    expect(mcp.skipped).toHaveLength(2);
    expect(mcp.skipped.every(isDayReview)).toBe(true);
  });

  it("a CAMT entry with a date-only ValDt counts in every same-second group of its day: no P2 proof for its twin", async () => {
    const env = setup();
    const day = { from: "2026-03-10", to: "2026-03-10" };
    const a: CrossSourceMovement = { ...M1, id: 831, dtime: "2026-03-10T09:00:00Z", amount: -10, text: "Rent" };
    const b: CrossSourceMovement = { ...a, id: 832 };
    // Only A reached the books from the LHV MCP (B's POST was rejected).
    expect((await env.importOnce(lhvOf(day, a), day)).created).toBe(1);
    // The CAMT file has both: A with a date-only ValDt, B with ValDt/DtTm in that second.
    const xml = camt08Xml({ from: day.from, to: day.to, entries: [
      { ...movementAsCamtEntry(a), dtime: undefined },
      movementAsCamtEntry(b),
    ] }).replace("<BookgDt><Dt>2026-03-10</Dt></BookgDt>\n        <AcctSvcrRef>", "<BookgDt><Dt>2026-03-10</Dt></BookgDt><ValDt><Dt>2026-03-10</Dt></ValDt>\n        <AcctSvcrRef>");
    expect(xml).toContain("<ValDt><Dt>2026-03-10</Dt></ValDt>");
    const camt = await env.importOnce(`base64:${Buffer.from(xml).toString("base64")}`);
    expect(camt.created).toBe(0);
    expect(env.ledger).toHaveLength(1);
    expect(camt.skipped).toHaveLength(2);
    expect(camt.skipped.every(isDayReview)).toBe(true);
  });

  it("a CAMT entry's EndToEndId never proves a stored MCP row whose customer reference equals it", async () => {
    const env = setup();
    const day = { from: "2026-03-10", to: "2026-03-10" };
    const b: CrossSourceMovement = { ...M1, id: 812, reference: "1234561" };
    expect((await env.importOnce(lhvOf(day, b), day)).created).toBe(1);
    const entryA = movementAsCamtEntry({ ...M1, id: 811 });
    const camt = await env.importOnce(camtInput([{ ...entryA, legs: [{ amount: entryA.amount, text: M1.text, counterparty: SUPPLIER, ref: entryA.ref, endToEndId: "1234561" }] }], day.from, day.to));
    expect(camt.created).toBe(0);
    expect(camt.skipped).toEqual([expect.objectContaining({ skip_code: "cross_source_ambiguous" })]);
  });

  it("a transfer between two own companies is an ordinary external row in each company's books", async () => {
    const companyA = "EE997700000000000001";
    const companyB = "EE997700000000000002";
    const movementOut: CrossSourceMovement = { id: 601, dtime: "2026-03-10T09:00:00Z", amount: -250, text: "Synthetic loan", counterparty: { name: "Synthetic Sister OÜ", iban: companyB } };
    const movementIn: CrossSourceMovement = { ...movementOut, id: 602, amount: 250, counterparty: { name: "Synthetic Own OÜ", iban: companyA } };
    const period = { from: "2026-03-10", to: "2026-03-10" };
    for (const [own, movement] of [[companyA, movementOut], [companyB, movementIn]] as const) {
      const env = setup(own);
      const statement = lhvInline(lhvStatement({ iban: own, ...period, rows: [movementAsLhvRow(movement)] }));
      const first = await env.importOnce(statement, period);
      expect(first.created).toBe(1);
      expect(first.skipped).toEqual([]);
      const camt = `base64:${Buffer.from(camt08Xml({ iban: own, ...period, entries: [movementAsCamtEntry(movement)] })).toString("base64")}`;
      const again = await env.importOnce(camt);
      expect(again.created).toBe(0);
      expect(again.skipped).toEqual([expect.objectContaining({ duplicate_transaction_ids: [9001] })]);
    }
  });
});

describe("split CAMT entries (§3.9)", () => {
  const split = (legs: Array<{ amount: string; text: string; counterparty?: { name: string; iban: string } }>): Camt08FixtureEntry => ({
    ...movementAsCamtEntry({ ...M2, amount: 100 }),
    ref: "S".repeat(32),
    legs: legs.map(leg => ({ amount: leg.amount, text: leg.text, counterparty: leg.counterparty ?? BUYER })),
  });

  it("€40 + €60 legs against one €100 MCP row: review in both orders, never a second booking", async () => {
    const camtFirst = setup();
    expect((await camtFirst.importOnce(camtInput([split([{ amount: "40.00", text: "Leg one" }, { amount: "60.00", text: "Leg two" }])], "2026-03-10", "2026-03-10"))).created).toBe(2);
    expect(camtFirst.ledger.map(row => / l=(\d\/\d) /.exec(String(row.description))?.[1])).toEqual(["0/2", "1/2"]);
    const mcp = await camtFirst.importOnce(lhvOf({ from: "2026-03-10", to: "2026-03-10" }, M2), { from: "2026-03-10", to: "2026-03-10" });
    expect(mcp.created).toBe(0);
    expect(mcp.skipped).toEqual([expect.objectContaining({ skip_code: "cross_source_unreconciled_day", reconciliation: expect.objectContaining({ unmatched_ledger_transaction_ids: [9001, 9002] }) })]);

    const mcpFirst = setup();
    expect((await mcpFirst.importOnce(lhvOf({ from: "2026-03-10", to: "2026-03-10" }, M2), { from: "2026-03-10", to: "2026-03-10" })).created).toBe(1);
    const camt = await mcpFirst.importOnce(camtInput([split([{ amount: "40.00", text: "Leg one" }, { amount: "60.00", text: "Leg two" }])], "2026-03-10", "2026-03-10"));
    expect(camt.created).toBe(0);
    expect(camt.skipped.map(row => row.skip_code)).toEqual(["camt_split_entry_day", "camt_split_entry_day"]);
  });

  it("three movements in one second: stored legs of A never prove MCP rows B (€40) and C (€60) that look like them", async () => {
    const env = setup();
    await env.importOnce(camtInput([split([{ amount: "40.00", text: "Same text" }, { amount: "60.00", text: "Same text" }])], "2026-03-10", "2026-03-10"));
    expect(env.ledger).toHaveLength(2);
    const sameSecond = (id: number, amount: number): CrossSourceMovement => ({ ...M2, id, amount, text: "Same text" });
    const result = await env.importOnce(
      lhvOf({ from: "2026-03-10", to: "2026-03-10" }, sameSecond(501, 100), sameSecond(502, 40), sameSecond(503, 60)),
      { from: "2026-03-10", to: "2026-03-10" },
    );
    expect(result.created).toBe(0);
    expect(result.skipped).toHaveLength(3);
    expect(result.skipped.every(row => row.duplicate_transaction_ids.length === 0 && row.skip_code === "cross_source_unreconciled_day")).toBe(true);
    expect(env.ledger).toHaveLength(2);
  });
});

describe("journal labels are source-scoped", () => {
  it("BANK:LHVT42/43 labels of CAMT legs never consume them for MCP rows 42/43; the €100 MCP row is not created", async () => {
    const env = setup();
    const day = { from: "2026-03-10", to: "2026-03-10" };
    const entry = movementAsCamtEntry({ ...M2, id: 44, amount: -100, dtime: "2026-03-10T09:00:00Z" });
    // A CAMT €100 entry split into €40 and €60 legs whose own AcctSvcrRefs read LHVT42 / LHVT43.
    await env.importOnce(camtInput([{ ...entry, legs: [
      { amount: "40.00", text: "Leg one", counterparty: SUPPLIER, ref: "LHVT42" },
      { amount: "60.00", text: "Leg two", counterparty: SUPPLIER, ref: "LHVT43" },
    ] }], day.from, day.to));
    expect(env.ledger).toHaveLength(2);
    // Both legs confirmed, their registration journals labelled with the leg references.
    const registration = (id: number, operationsId: number, label: string, amount: number) => ({
      id, effective_date: day.from, registered: true, is_deleted: false, operation_type: "TRANSACTION", operations_id: operationsId,
      document_number: label,
      postings: [
        { accounts_id: 1020, accounts_dimensions_id: DIMENSION, type: "C", amount, base_amount: amount, cl_currencies_id: "EUR", is_deleted: false },
        { accounts_id: 5000, accounts_dimensions_id: null, type: "D", amount, base_amount: amount, cl_currencies_id: "EUR", is_deleted: false },
      ],
    });
    for (const row of env.ledger) row.status = "CONFIRMED";
    env.api.journals.listAllWithPostings.mockResolvedValue([
      registration(801, 9001, "BANK:LHVT42", 40),
      registration(802, 9002, "BANK:LHVT43", 60),
    ]);
    const unrelated = (id: number, amount: number, text: string): CrossSourceMovement =>
      ({ id, dtime: `2026-03-10T1${id - 40}:00:00Z`, amount, text, counterparty: BUYER });
    const mcp = await env.importOnce(lhvOf(day,
      unrelated(42, -40, "Other forty"), unrelated(43, -60, "Other sixty"),
      { ...M2, id: 44, amount: -100, dtime: "2026-03-10T09:00:00Z", counterparty: SUPPLIER }), day);
    expect(mcp.created).toBe(0);
    // No MCP row is taken for a leg; the legs stay unmatched, so the €100 row's day is held.
    expect(mcp.skipped.map(row => row.duplicate_transaction_ids)).toEqual([[], [], []]);
    expect(mcp.skipped.find(row => row.amount === 100)).toEqual(expect.objectContaining({
      skip_code: "cross_source_unreconciled_day",
      reconciliation: expect.objectContaining({ unmatched_ledger_transaction_ids: [9001, 9002] }),
    }));
    expect(env.ledger).toHaveLength(2);
  });
});

describe("a CAMT booking date given as a DtTm", () => {
  const late: CrossSourceMovement = { id: 951, dtime: "2026-03-10T22:30:00Z", amount: -15, text: "Synthetic late payment", counterparty: SUPPLIER };
  const camtWithBookingDtTm = (bookingDtTm: string) => {
    const xml = camt08Xml({ from: "2026-03-10", to: "2026-03-11", entries: [{ ...movementAsCamtEntry(late), date: "2026-03-10", dtime: undefined }] })
      .replace("<BookgDt><Dt>2026-03-10</Dt></BookgDt>", `<BookgDt><DtTm>${bookingDtTm}</DtTm></BookgDt>`);
    expect(xml).toContain(`<BookgDt><DtTm>${bookingDtTm}</DtTm></BookgDt>`);
    return `base64:${Buffer.from(xml).toString("base64")}`;
  };

  it.each(["camt first", "mcp first"])("whose Tallinn day differs from its written date is held, so the movement is booked once (%s)", async (order) => {
    const env = setup();
    const camt = camtWithBookingDtTm("2026-03-10T22:30:00Z");
    const mcp = () => env.importOnce(lhvOf(PERIOD_10_11, late), PERIOD_10_11);
    const first = order === "camt first" ? await env.importOnce(camt) : await mcp();
    const second = order === "camt first" ? await mcp() : await env.importOnce(camt);
    const camtOutcome = order === "camt first" ? first : second;
    expect(camtOutcome.created).toBe(0);
    expect(camtOutcome.skipped).toEqual([expect.objectContaining({ skip_code: "camt_booking_date_mismatch" })]);
    expect(env.ledger).toHaveLength(1);
    expect(env.ledger[0]!.date).toBe("2026-03-11");
  });

  it("whose Tallinn day equals its written date, or with no offset, is imported as before", () => {
    const parse = (input: string) => {
      const parsed = preflightCamt053Xml(Buffer.from(input.slice("base64:".length), "base64").toString("utf8"));
      if (!parsed.ok) throw new Error("fixture");
      return parsed.value.entries[0]!;
    };
    const sameDay = parse(camtWithBookingDtTm("2026-03-10T08:00:00Z"));
    expect(sameDay.booking_date_mismatch).toBeUndefined();
    expect(sameDay.hold).toBeUndefined();
    const local = parse(camtWithBookingDtTm("2026-03-10T23:30:00"));
    expect(local.booking_date_mismatch).toBeUndefined();
    expect(local.hold).toBeUndefined();
    // An impossible booking time is refused by the parser before any check.
    expect(preflightCamt053Xml(Buffer.from(camtWithBookingDtTm("2026-03-10T25:30:00+02:00").slice("base64:".length), "base64").toString("utf8")).ok).toBe(false);
  });
});

describe("a side without a settlement time looks at the next and previous day", () => {
  const late: CrossSourceMovement = { id: 961, dtime: "2026-03-10T22:30:00Z", amount: -10, text: "Synthetic late debit", counterparty: SUPPLIER };
  // The CAMT file has only BookgDt/Dt 2026-03-10 (no ValDt); the LHV MCP dates it 2026-03-11 (Tallinn).
  const camtNoValDtOf = (movement: CrossSourceMovement) =>
    camtInput([{ ...movementAsCamtEntry(movement), date: "2026-03-10", dtime: undefined }], "2026-03-10", "2026-03-10");
  const camtNoValDt = () => camtNoValDtOf(late);
  const mcp = (env: ReturnType<typeof setup>) => env.importOnce(lhvOf(PERIOD_10_11, late), PERIOD_10_11);

  it("CAMT first: the MCP row of the next day is held, not created", async () => {
    const env = setup();
    expect((await env.importOnce(camtNoValDt())).created).toBe(1);
    const second = await mcp(env);
    expect(second.created).toBe(0);
    expect(second.skipped).toEqual([expect.objectContaining({ date: "2026-03-11", skip_code: "cross_source_unreconciled_day",
      reconciliation: expect.objectContaining({ unmatched_ledger_transaction_ids: [9001] }) })]);
    expect(env.ledger).toHaveLength(1);
  });

  it("MCP first: the CAMT row without a settlement time of the previous day is held, not created", async () => {
    const env = setup();
    expect((await mcp(env)).created).toBe(1);
    expect(env.ledger[0]!.date).toBe("2026-03-11");
    const second = await env.importOnce(camtNoValDt());
    expect(second.created).toBe(0);
    expect(second.skipped).toEqual([expect.objectContaining({ date: "2026-03-10", skip_code: "cross_source_unreconciled_day" })]);
    expect(env.ledger).toHaveLength(1);
  });

  it("an intact LHV marker with a missing read-back name still holds a neighbouring CAMT booking", async () => {
    const env = setup();
    expect((await mcp(env)).created).toBe(1);
    expect(env.ledger[0]!.bank_account_name).toBe(SUPPLIER.name);
    env.api.transactions.listAll.mockImplementation(async () => env.ledger.map(row =>
      ({ ...row, bank_ref_number: null, bank_account_no: null, bank_account_name: null, type: "C" })));
    const second = await env.importOnce(camtNoValDt());
    expect(second.created).toBe(0);
    expect(second.skipped).toEqual([expect.objectContaining({ skip_code: "cross_source_unreconciled_day" })]);
    expect(env.ledger).toHaveLength(1);
  });

  it("an intact LHV marker with a missing name cannot lend its journal label to a CAMT twin", async () => {
    const env = setup();
    const day = { from: "2026-03-10", to: "2026-03-10" };
    const a = { ...M1, id: 42, amount: -10 };
    expect((await env.importOnce(lhvOf(day, a), day)).created).toBe(1);
    env.ledger[0]!.status = "CONFIRMED";
    env.ledger[0]!.bank_account_name = null;
    env.api.journals.listAllWithPostings.mockResolvedValue([{
      id: 801, effective_date: "2026-03-12", registered: true, is_deleted: false, operation_type: "TRANSACTION", operations_id: 9001,
      document_number: "BANK:LHVT42",
      postings: [
        { accounts_id: 1020, accounts_dimensions_id: DIMENSION, type: "C", amount: 10, base_amount: 10, cl_currencies_id: "EUR", is_deleted: false },
        { accounts_id: 5000, accounts_dimensions_id: null, type: "D", amount: 10, base_amount: 10, cl_currencies_id: "EUR", is_deleted: false },
      ],
    }]);
    const second = await env.importOnce(camtInput([
      { ...movementAsCamtEntry(a), ref: "ABCD" },
      { ...movementAsCamtEntry({ ...a, id: 43, text: "Other payment" }), ref: "LHVT42" },
    ], day.from, day.to));
    expect(second.created).toBe(0);
    expect(second.skipped).toEqual(expect.arrayContaining([
      expect.objectContaining({ bank_reference: expect.stringContaining("LHVT42"), review_code: "camt_journal_conflict" }),
      expect.objectContaining({ bank_reference: expect.stringContaining("ABCD"), skip_code: "cross_source_unreconciled_day" }),
    ]));
    expect(env.ledger).toHaveLength(1);
  });

  it("a row an earlier release booked on the BookgDt date holds the MCP row of the next day", async () => {
    const env = setup();
    expect((await env.importOnce(camtNoValDt())).created).toBe(1);
    const parsed = preflightCamt053Xml(Buffer.from(camtNoValDt().slice("base64:".length), "base64").toString("utf8"));
    if (!parsed.ok) throw new Error("fixture");
    env.ledger[0]!.description = renderCamtDescriptionV1(parsed.value.entries[0]!.description, parsed.value.entries[0]!);
    const second = await mcp(env);
    expect(second.created).toBe(0);
    expect(second.skipped.every(isDayReview)).toBe(true);
    expect(env.ledger).toHaveLength(1);
  });

  it.each(["A alone", "A and B", "B alone in a seven-day window"])("a legacy UTC booking holds the LHV import at the Tallinn boundary with %s", async (scenario) => {
    const env = setup();
    // The old release retained only March 3 from 2026-03-03T22:30:00Z.
    // In Tallinn this was March 4 at 00:30, exactly seven days before A settled.
    const a = { ...late, text: "Rent" };
    const b = { ...a, id: 1007, dtime: "2026-03-03T09:00:00Z" };
    const old = camtInput([{ ...movementAsCamtEntry(a), date: "2026-03-03", dtime: undefined }], "2026-03-03", "2026-03-03");
    expect((await env.importOnce(old)).created).toBe(1);
    const parsed = preflightCamt053Xml(Buffer.from(old.slice("base64:".length), "base64").toString("utf8"));
    if (!parsed.ok) throw new Error("fixture");
    const entry = parsed.value.entries[0]!;
    env.ledger[0]!.description = renderCamtDescriptionV1(entry.description, entry);
    const period = scenario === "B alone in a seven-day window"
      ? { from: "2026-02-24", to: "2026-03-10" }
      : { from: "2026-02-23", to: "2026-03-11" };
    const rows = scenario === "A alone" ? [a] : scenario === "A and B" ? [b, a] : [b];
    const second = await env.importOnce(lhvOf(period, ...rows), period);
    expect(second.created).toBe(0);
    expect(second.skipped).toHaveLength(rows.length);
    expect(second.skipped.every(isDayReview)).toBe(true);
    expect(env.ledger).toHaveLength(1);
  });

  it("a created row the API lists once and then omits holds the next day's MCP row too (pending window)", async () => {
    const env = setup();
    expect((await env.importOnce(camtNoValDt())).created).toBe(1);
    await env.dryRun(camtNoValDt());
    const camtRow = env.ledger[0]!;
    env.api.transactions.listAll.mockImplementation(async () => env.ledger
      .filter(row => row !== camtRow)
      .map(row => ({ ...row, bank_ref_number: null, bank_account_no: null, type: "C" })));
    const second = await mcp(env);
    expect(second.created).toBe(0);
    expect(second.skipped).toEqual([expect.objectContaining({ date: "2026-03-11", skip_code: "write_outcome_pending" })]);
    expect(env.ledger).toHaveLength(1);
  });

  it.each(["camt first", "mcp first"])("a split CAMT debit and the same MCP debit on the next day are booked once (%s)", async (order) => {
    const env = setup();
    const hundred: CrossSourceMovement = { ...late, id: 971, amount: -100 };
    const splitCamt = camtInput([{ ...movementAsCamtEntry(hundred), date: "2026-03-10", dtime: undefined, legs: [
      { amount: "40.00", text: "Leg one", counterparty: SUPPLIER, ref: "SPLIT-LEG-1" },
      { amount: "60.00", text: "Leg two", counterparty: SUPPLIER, ref: "SPLIT-LEG-2" },
    ] }], "2026-03-10", "2026-03-10");
    const lhv = () => env.importOnce(lhvOf(PERIOD_10_11, hundred), PERIOD_10_11);
    if (order === "camt first") {
      expect((await env.importOnce(splitCamt)).created).toBe(2);
      expect((await lhv()).created).toBe(0);
      expect(env.ledger).toHaveLength(2);
    } else {
      expect((await lhv()).created).toBe(1);
      expect((await env.importOnce(splitCamt)).created).toBe(0);
      expect(env.ledger).toHaveLength(1);
    }
  });

  it("a booking-to-settlement gap of several days is still caught", async () => {
    const env = setup();
    const slow: CrossSourceMovement = { ...late, id: 981, dtime: "2026-03-16T09:00:00Z" };
    const period = { from: "2026-03-13", to: "2026-03-16" };
    expect((await env.importOnce(camtInput([{ ...movementAsCamtEntry(slow), date: "2026-03-13", dtime: undefined }], period.from, period.to))).created).toBe(1);
    const second = await env.importOnce(lhvOf(period, slow), period);
    expect(second.created).toBe(0);
    expect(second.skipped).toEqual([expect.objectContaining({ date: "2026-03-16", skip_code: "cross_source_unreconciled_day" })]);
    expect(env.ledger).toHaveLength(1);
  });

  it("a P2 match is no proof while a same-amount entry without a settlement time is in the window", async () => {
    const env = setup();
    const a: CrossSourceMovement = { ...late, id: 991 };
    const b: CrossSourceMovement = { ...late, id: 992 };
    // The LHV MCP booked A; B's POST was rejected.
    expect((await env.importOnce(lhvOf(PERIOD_10_11, a), PERIOD_10_11)).created).toBe(1);
    // CAMT: A on March 10 without ValDt, B on March 11 with its settlement time, distinct references.
    const camt = camtInput([{ ...movementAsCamtEntry(a), date: "2026-03-10", dtime: undefined }, movementAsCamtEntry(b)], "2026-03-10", "2026-03-11");
    const second = await env.importOnce(camt);
    expect(second.created).toBe(0);
    expect(second.skipped.every(isDayReview)).toBe(true);
    expect(env.ledger).toHaveLength(1);
  });

  it("P2 reviews a same-second twin booked on a different day", async () => {
    const env = setup();
    const a = { ...late, id: 1001, amount: -100 };
    const b = { ...a, id: 1002 };
    expect((await env.importOnce(lhvOf(PERIOD_10_11, a), PERIOD_10_11)).created).toBe(1);
    const second = await env.importOnce(camtInput([
      { ...movementAsCamtEntry(a), date: "2026-03-10" }, movementAsCamtEntry(b),
    ], "2026-03-04", "2026-03-18"));
    expect(second.created).toBe(0);
    expect(second.skipped).toContainEqual(expect.objectContaining({
      date: "2026-03-11", duplicate_transaction_ids: [9001], skip_code: "cross_source_ambiguous",
    }));
  });

  it.each(["timed split", "timeless payment"])("P2 reviews a twin when a %s was booked seven days earlier in Tallinn", async (kind) => {
    const env = setup();
    const a = { ...late, id: 1005, amount: -100 };
    const b = { ...a, id: 1006 };
    expect((await env.importOnce(lhvOf(PERIOD_10_11, a), PERIOD_10_11)).created).toBe(1);
    const earlier = { ...movementAsCamtEntry(a), date: "2026-03-03" };
    const booking = kind === "timed split" ? { ...earlier, legs: [
      { amount: "40.00", text: "Leg one", counterparty: SUPPLIER, ref: "SPLIT-LEG-1" },
      { amount: "60.00", text: "Leg two", counterparty: SUPPLIER, ref: "SPLIT-LEG-2" },
    ] } : { ...earlier, dtime: undefined };
    // March 4 at 00:30 in Tallinn, exactly seven days before A and B settle.
    const xml = camt08Xml({ from: "2026-03-01", to: "2026-03-21", entries: [booking, movementAsCamtEntry(b)] })
      .replace("<BookgDt><Dt>2026-03-03</Dt></BookgDt>", "<BookgDt><DtTm>2026-03-03T22:30:00Z</DtTm></BookgDt>");
    const second = await env.importOnce(`base64:${Buffer.from(xml).toString("base64")}`);
    expect(second.created).toBe(0);
    expect(second.skipped).toContainEqual(expect.objectContaining({
      date: "2026-03-11", duplicate_transaction_ids: [9001], skip_code: "cross_source_ambiguous",
    }));
  });

  it.each([
    ["an offset start inside the first Tallinn day", "2026-03-04T00:00:00", "2026-03-03T23:00:00Z"],
    ["an offset end inside the last Tallinn day", "2026-03-18T23:59:59", "2026-03-19T00:15:00+03:00"],
    ["the last of two statement pages", "</Id>", "</Id><StmtPgntn><PgNb>2</PgNb><LastPgInd>true</LastPgInd></StmtPgntn>"],
    ["a nonfinal message page", "<Stmt>", "<GrpHdr><MsgPgntn><PgNb>1</PgNb><LastPgInd>false</LastPgInd></MsgPgntn></GrpHdr><Stmt>"],
  ])("P2 reviews a CAMT twin with %s", async (_case, original, replacement) => {
    const env = setup();
    const a = { ...late, id: 1003, amount: -100 };
    const b = { ...a, id: 1004 };
    expect((await env.importOnce(lhvOf(PERIOD_10_11, a), PERIOD_10_11)).created).toBe(1);
    // The omitted portion of the statement can contain A's timeless split.
    const xml = camt08Xml({ from: "2026-03-04", to: "2026-03-18", entries: [movementAsCamtEntry(b)] })
      .replace(original, replacement);
    const second = await env.importOnce(`base64:${Buffer.from(xml).toString("base64")}`);
    expect(second.created).toBe(0);
    expect(second.skipped).toEqual([expect.objectContaining({ duplicate_transaction_ids: [9001], skip_code: "cross_source_ambiguous" })]);
  });

  it("P2 reviews a CAMT twin when the earlier split booking is outside the file period", async () => {
    const env = setup();
    const a = { ...late, id: 997, amount: -100 };
    const b = { ...a, id: 998 };
    expect((await env.importOnce(lhvOf(PERIOD_10_11, a), PERIOD_10_11)).created).toBe(1);
    // A's timeless legs were booked March 10. Only B is in this file.
    const second = await env.importOnce(camtInput([movementAsCamtEntry(b)], "2026-03-11", "2026-03-11"));
    expect(second.created).toBe(0);
    expect(second.skipped).toEqual([expect.objectContaining({ duplicate_transaction_ids: [9001], skip_code: "cross_source_ambiguous" })]);
    const partial = camt08Xml({ from: "2026-03-04", to: "2026-03-18", entries: [movementAsCamtEntry(b)] })
      .replace("2026-03-04T00:00:00", "2026-03-04T12:00:00");
    const boundary = await env.importOnce(`base64:${Buffer.from(partial).toString("base64")}`);
    expect(boundary.skipped).toEqual([expect.objectContaining({ skip_code: "cross_source_ambiguous" })]);
  });

  it("P2 cannot assign a booked aggregate to its twin while timeless split legs are in the window", async () => {
    const env = setup();
    const a = { ...late, id: 995, amount: -100 };
    const b = { ...a, id: 996 };
    expect((await env.importOnce(lhvOf(PERIOD_10_11, a), PERIOD_10_11)).created).toBe(1);
    const split = { ...movementAsCamtEntry(a), date: "2026-03-10", dtime: undefined, legs: [
      { amount: "40.00", text: "Leg one", counterparty: SUPPLIER, ref: "SPLIT-LEG-1" },
      { amount: "60.00", text: "Leg two", counterparty: SUPPLIER, ref: "SPLIT-LEG-2" },
    ] };
    const second = await env.importOnce(camtInput([split, movementAsCamtEntry(b)], "2026-03-10", "2026-03-11"));
    expect(second.created).toBe(0);
    expect(second.skipped).toHaveLength(3);
    expect(second.skipped.every(isDayReview)).toBe(true);
    expect(env.ledger).toHaveLength(1);
  });

  it("a P3 match is no proof while another same-amount row is in the window", async () => {
    const env = setup();
    const a: CrossSourceMovement = { ...late, id: 993 };
    // CAMT booked A on March 10 (no settlement time).
    expect((await env.importOnce(camtNoValDtOf(a))).created).toBe(1);
    // LHV: a distinct matching payment B on March 10, and A itself on March 11 (Tallinn).
    const b: CrossSourceMovement = { ...a, id: 994, dtime: "2026-03-10T09:00:00Z" };
    const second = await env.importOnce(lhvOf(PERIOD_10_11, b, a), PERIOD_10_11);
    expect(second.created).toBe(0);
    expect(second.skipped.every(isDayReview)).toBe(true);
    expect(env.ledger).toHaveLength(1);
  });

  it("with a settlement time on both sides the exact day rule stays: a row the day before does not hold", async () => {
    const env = setup();
    const earlier: CrossSourceMovement = { ...late, id: 962, dtime: "2026-03-10T08:00:00Z" };
    expect((await env.importOnce(camtOf(earlier))).created).toBe(1);
    const next: CrossSourceMovement = { ...late, id: 963, dtime: "2026-03-11T08:00:00Z" };
    const period = { from: "2026-03-11", to: "2026-03-11" };
    expect((await env.importOnce(lhvOf(period, next), period)).created).toBe(1);
  });
});

describe("amount-based matches are no proof across sources", () => {
  it("confirmed ref-less split legs are not taken by unrelated MCP rows of the same amounts and name; the €100 MCP row is not created", async () => {
    const env = setup();
    const day = { from: "2026-03-10", to: "2026-03-10" };
    const alice = { name: "Synthetic Alice" };
    // A CAMT €100 debit split into €40 and €60 legs to Alice: no AcctSvcrRef, no IBAN.
    await env.importOnce(camtInput([{ date: day.from, dtime: "2026-03-10T09:00:00Z", amount: "100.00", direction: "DBIT", ref: "", legs: [
      { amount: "40.00", text: "Leg one", counterparty: alice },
      { amount: "60.00", text: "Leg two", counterparty: alice },
    ] }], day.from, day.to));
    expect(env.ledger).toHaveLength(2);
    // Each leg confirmed with its own registration journal (no label).
    const registration = (id: number, operationsId: number, amount: number) => ({
      id, effective_date: day.from, registered: true, is_deleted: false, operation_type: "TRANSACTION", operations_id: operationsId,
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
    const mcp = await env.importOnce(lhvRowsInput([
      toAlice(901, -100, "Original hundred", "2026-03-10T09:00:00Z"),
      toAlice(902, -40, "Other forty", "2026-03-10T12:00:00Z"),
      toAlice(903, -60, "Other sixty", "2026-03-10T13:00:00Z"),
    ], day), day);
    expect(mcp.created).toBe(0);
    expect(env.ledger).toHaveLength(2);
    expect(mcp.skipped).toHaveLength(3);
    expect(mcp.skipped.every(isDayReview)).toBe(true);
  });
});

describe("pre-write re-check and pending writes (§3.6, §3.10)", () => {
  it("two handles previewed on an empty ledger: executed one after the other, the second creates nothing", async () => {
    const env = setup();
    const camt = camtOf(M1);
    const lhv = lhvOf({ from: "2026-03-10", to: "2026-03-10" }, M1);
    const camtDry = await env.dryRun(camt);
    const lhvDry = await env.dryRun(lhv, { from: "2026-03-10", to: "2026-03-10" });
    expect(camtDry.payload.result.created_count).toBe(1);
    expect(lhvDry.payload.result.created_count).toBe(1);
    const first = await env.execute(camt, undefined, camtDry.payload.result.plan_handle!);
    expect(first.payload.result.created_count).toBe(1);
    const second = await env.execute(lhv, { from: "2026-03-10", to: "2026-03-10" }, lhvDry.payload.result.plan_handle!);
    expect(second.isError).toBe(true);
    expect(second.payload.result.category).toBe("plan_drift");
    expect(env.ledger).toHaveLength(1);
  });

  it("a row of the other source that appears between the execute projection and the locked re-read is changed_since_preview", async () => {
    const env = setup();
    const period = { from: "2026-03-10", to: "2026-03-10" };
    const lhv = lhvOf(period, M1);
    const dry = await env.dryRun(lhv, period);
    // The CAMT copy of the same movement lands while this run is in flight:
    // the execute-time projection still reads the empty ledger, the re-read
    // under the lock sees the row.
    const other = setup();
    await other.importOnce(camtOf(M1));
    const landed = other.ledger[0]!;
    let reads = 0;
    env.api.transactions.listAll.mockImplementation(async () => (reads++ < 1 ? [] : [
      { ...landed, bank_ref_number: null, bank_account_no: null, type: "C" },
    ]));
    const executed = await env.execute(lhv, period, dry.payload.result.plan_handle!);
    expect(env.api.transactions.create).not.toHaveBeenCalled();
    expect(executed.payload.result.execution.execution_report!.stop_reason).toMatchObject({ category: "plan_drift", code: "changed_since_preview" });
  });

  it("a create that times out holds its day and window for the rest of the process", async () => {
    const env = setup();
    const period = { from: "2026-03-10", to: "2026-03-11" };
    const input = lhvOf(period, M1, M3);
    let inFlight: Record<string, unknown> | undefined;
    env.api.transactions.create.mockImplementationOnce(async (payload: Record<string, unknown>) => {
      inFlight = payload;
      throw new Error("socket hang up");
    });
    const first = await env.importOnce(input, period);
    expect(first.created).toBe(0);
    expect(inFlight).toBeDefined();
    expect(env.ledger).toHaveLength(0);

    // The row has not appeared yet: its day and every day of its window are held.
    const second = await env.dryRun(input, period);
    expect(second.payload.result.execution.skipped).toEqual([
      expect.objectContaining({ date: "2026-03-10", skip_code: "write_outcome_pending" }),
      expect.objectContaining({ date: "2026-03-11", skip_code: "write_outcome_pending" }),
    ]);
    expect(second.payload.result.created_count).toBe(0);

    // The delayed commit lands; with no id it cannot be proven to be that
    // write, so the days stay held for the rest of the process.
    env.land(inFlight!);
    const third = await env.importOnce(input, period);
    expect(third.created).toBe(0);
    expect(third.skipped).toEqual(expect.arrayContaining([expect.objectContaining({ date: "2026-03-11", skip_code: "write_outcome_pending" })]));
    expect(env.ledger).toHaveLength(1);
  });

  it("a create whose answer does not decode is pending: the same movement from the other source is not created", async () => {
    const env = setup();
    const day = { from: "2026-03-10", to: "2026-03-10" };
    // The POST lands the row but answers with a string id, which does not decode.
    env.api.transactions.create.mockImplementationOnce(async (payload: Record<string, unknown>) => {
      env.land(payload);
      return { code: 200, created_object_id: "512", messages: [] };
    });
    await env.importOnce(camtInput([movementAsCamtEntry(M1)], day.from, day.to));
    expect(env.ledger).toHaveLength(1);
    // The row is not listed yet.
    env.ledger.splice(0, 1);
    const mcp = await env.importOnce(lhvOf(day, M1), day);
    expect(mcp.created).toBe(0);
    expect(mcp.skipped).toEqual([expect.objectContaining({ skip_code: "write_outcome_pending" })]);
  });

  it("a created row the API does not list yet holds its day for a later import until its id is listed", async () => {
    const env = setup();
    const day = { from: "2026-03-10", to: "2026-03-10" };
    let created: Record<string, unknown> | undefined;
    env.api.transactions.create.mockImplementationOnce(async (payload: Record<string, unknown>) => {
      created = payload;
      return { code: 200, created_object_id: 512, messages: [] };
    });
    expect((await env.importOnce(camtInput([movementAsCamtEntry(M1)], day.from, day.to))).created).toBe(1);
    expect(env.ledger).toHaveLength(0);
    // The run has returned; the list still lags the POST.
    const mcp = await env.importOnce(lhvOf(day, M1), day);
    expect(mcp.created).toBe(0);
    expect(mcp.skipped).toEqual([expect.objectContaining({ skip_code: "write_outcome_pending" })]);
    // Listed at last under its id: the hold clears and the row is recognised.
    env.ledger.push({ ...created!, id: 512, status: "PROJECT", is_deleted: false });
    const later = await env.importOnce(lhvOf(day, M1), day);
    expect(later.created).toBe(0);
    expect(later.skipped).toEqual([expect.objectContaining({ duplicate_transaction_ids: [512] })]);
  });

  it("a pending day survives a switch to another credential of the same company", async () => {
    const credentialA = setup();
    const credentialB = setup();
    Object.assign(credentialA.api.journals, { connectionFingerprint: "credential-a", apiBaseUrl: "https://demo-rmp-api.rik.ee/v1" });
    Object.assign(credentialB.api.journals, { connectionFingerprint: "credential-b", apiBaseUrl: "https://demo-rmp-api.rik.ee/v1" });
    // Both credentials read the same company's ledger.
    credentialB.api.transactions.listAll.mockImplementation(async () => credentialA.ledger.map(row => ({ ...row, bank_ref_number: null, bank_account_no: null, type: "C" })));
    const day = { from: "2026-03-10", to: "2026-03-10" };
    credentialA.api.transactions.create.mockImplementationOnce(async () => {
      throw new Error("socket hang up");
    });
    expect((await credentialA.importOnce(camtInput([movementAsCamtEntry(M1)], day.from, day.to))).created).toBe(0);
    const mcp = await credentialB.importOnce(lhvOf(day, M1), day);
    expect(mcp.created).toBe(0);
    expect(mcp.skipped).toEqual([expect.objectContaining({ skip_code: "write_outcome_pending" })]);
  });

  it("a timed-out write is not cleared by an older look-alike row that was listed before the POST", async () => {
    const env = setup();
    const day = { from: "2026-03-10", to: "2026-03-10" };
    // Bob's row exists already, registered by a journal labelled BANK:BBBB on March 12.
    env.ledger.push({ id: 501, date: day.from, amount: 10, cl_currencies_id: "EUR", description: "Rent", bank_account_name: "Synthetic Bob",
      accounts_dimensions_id: DIMENSION, status: "CONFIRMED", is_deleted: false });
    env.api.journals.listAllWithPostings.mockResolvedValue([{
      id: 801, effective_date: "2026-03-12", registered: true, is_deleted: false, operation_type: "TRANSACTION", operations_id: 501,
      document_number: "BANK:BBBB",
      postings: [
        { accounts_id: 1020, accounts_dimensions_id: DIMENSION, type: "D", amount: 10, base_amount: 10, cl_currencies_id: "EUR", is_deleted: false },
        { accounts_id: 3000, accounts_dimensions_id: null, type: "C", amount: 10, base_amount: 10, cl_currencies_id: "EUR", is_deleted: false },
      ],
    }]);
    // Alice: no bank reference, no IBAN, the same text.
    const camt = camtInput([
      { date: day.from, amount: "10.00", direction: "CRDT", ref: "BBBB", text: "Rent", counterparty: { name: "Synthetic Bob" } },
      { date: day.from, amount: "10.00", direction: "CRDT", ref: "", text: "Rent", counterparty: { name: "Synthetic Alice" } },
    ], day.from, day.to);
    // Alice's POST commits but times out, and her row is not listed yet.
    let hidden: Record<string, unknown> | undefined;
    env.api.transactions.create.mockImplementationOnce(async (payload: Record<string, unknown>) => {
      env.land(payload);
      hidden = env.ledger[env.ledger.length - 1];
      throw new Error("socket hang up");
    });
    env.api.transactions.listAll.mockImplementation(async () => env.ledger
      .filter(row => row !== hidden)
      .map(row => ({ ...row, bank_ref_number: null, bank_account_no: null, type: "C" })));
    const first = await env.importOnce(camt);
    expect(first.created).toBe(0);
    expect(env.ledger).toHaveLength(2);
    expect(hidden?.description).toBe("Rent");
    const retry = await env.importOnce(camt);
    expect(retry.created).toBe(0);
    expect(retry.skipped).toEqual(expect.arrayContaining([expect.objectContaining({ skip_code: "write_outcome_pending" })]));
    expect(env.ledger).toHaveLength(2);
  });

  it("a timed-out write without an id is never cleared, not even by an older row the API omitted before the POST", async () => {
    const env = setup();
    const day = { from: "2026-03-10", to: "2026-03-10" };
    // Bob's row exists already, registered by a journal labelled BANK:BBBB on March 12.
    env.ledger.push({ id: 501, date: day.from, amount: 10, cl_currencies_id: "EUR", description: "Rent", bank_account_name: "Synthetic Bob",
      accounts_dimensions_id: DIMENSION, status: "CONFIRMED", is_deleted: false });
    env.api.journals.listAllWithPostings.mockResolvedValue([{
      id: 801, effective_date: "2026-03-12", registered: true, is_deleted: false, operation_type: "TRANSACTION", operations_id: 501,
      document_number: "BANK:BBBB",
      postings: [
        { accounts_id: 1020, accounts_dimensions_id: DIMENSION, type: "D", amount: 10, base_amount: 10, cl_currencies_id: "EUR", is_deleted: false },
        { accounts_id: 3000, accounts_dimensions_id: null, type: "C", amount: 10, base_amount: 10, cl_currencies_id: "EUR", is_deleted: false },
      ],
    }]);
    // Alice: no bank reference, no IBAN, the same text.
    const camt = camtInput([
      { date: day.from, amount: "10.00", direction: "CRDT", ref: "BBBB", text: "Rent", counterparty: { name: "Synthetic Bob" } },
      { date: day.from, amount: "10.00", direction: "CRDT", ref: "", text: "Rent", counterparty: { name: "Synthetic Alice" } },
    ], day.from, day.to);
    // Alice's POST commits but times out, and her row is not listed yet.
    let hidden: Record<string, unknown> | undefined;
    env.api.transactions.create.mockImplementationOnce(async (payload: Record<string, unknown>) => {
      env.land(payload);
      hidden = env.ledger[env.ledger.length - 1];
      throw new Error("socket hang up");
    });
    // The reads before Alice's POST omit Bob's row 501; later reads list it (and not Alice's).
    let bobListed = false;
    let reads = 0;
    env.api.transactions.listAll.mockImplementation(async () => {
      reads += 1;
      return env.ledger
        .filter(row => row !== hidden && (bobListed || row.id !== 501))
        .map(row => ({ ...row, bank_ref_number: null, bank_account_no: null, type: "C" }));
    });
    const first = await env.importOnce(camt);
    expect(reads).toBeGreaterThan(0);
    bobListed = true;
    expect(first.created).toBe(0);
    expect(env.ledger).toHaveLength(2);
    expect(hidden?.description).toBe("Rent");
    const retry = await env.importOnce(camt);
    expect(retry.created).toBe(0);
    expect(retry.skipped).toEqual(expect.arrayContaining([expect.objectContaining({ skip_code: "write_outcome_pending" })]));
    expect(env.ledger).toHaveLength(2);
  });

  it("a created row seen once and then missing from a later read keeps its day pending", async () => {
    const env = setup();
    expect((await env.importOnce(camtOf(M3))).created).toBe(1);
    // A preview while the row is listed.
    await env.dryRun(camtOf(M3));
    const camtRow = env.ledger[0]!;
    // Later reads omit it for a while.
    env.api.transactions.listAll.mockImplementation(async () => env.ledger
      .filter(row => row !== camtRow)
      .map(row => ({ ...row, bank_ref_number: null, bank_account_no: null, type: "C" })));
    const mcp = await env.importOnce(lhvOf(PERIOD_10_11, M3), PERIOD_10_11);
    expect(mcp.created).toBe(0);
    expect(mcp.skipped).toEqual([expect.objectContaining({ skip_code: "write_outcome_pending" })]);
    expect(env.ledger).toHaveLength(1);
  });

  it("re-reads the ledger before every write: a row of the other source that becomes visible mid-run is not written again", async () => {
    const env = setup();
    // An earlier CAMT import stored M3 (B); the API does not list it until after A's POST.
    expect((await env.importOnce(camtOf(M3))).created).toBe(1);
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
    const dry = await env.dryRun(lhvOf(PERIOD_10_11, M1, M3), PERIOD_10_11);
    expect(dry.payload.result.created_count).toBe(2);
    const executed = await env.execute(lhvOf(PERIOD_10_11, M1, M3), PERIOD_10_11, dry.payload.result.plan_handle!);
    expect(executed.payload.result.created_count).toBe(1);
    expect(executed.payload.result.execution.execution_report!.stop_reason).toMatchObject({ category: "plan_drift", code: "changed_since_preview" });
    // M1 once, M3 once (the CAMT row): nothing booked twice.
    expect(env.ledger).toHaveLength(2);
  });
});

describe("MCP-sourced rows", () => {
  it("a reference-free CAMT transfer on another day cannot consume an LHV transfer journal", async () => {
    const env = setup();
    const other = { name: "Synthetic own account", iban: BUYER.iban };
    env.api.readonly.getBankAccounts.mockResolvedValue([
      fixtureBankAccount({ accounts_dimensions_id: DIMENSION, iban_code: LHV_FIXTURE_IBAN, account_no: LHV_FIXTURE_IBAN }),
      fixtureBankAccount({ id: 8, accounts_dimensions_id: 8, iban_code: other.iban, account_no: other.iban }),
    ]);
    env.api.readonly.getAccountDimensions.mockResolvedValue([fixtureAccountDimension({ id: DIMENSION }), fixtureAccountDimension({ id: 8 })]);
    const day = { from: "2026-03-10", to: "2026-03-10" };
    const a = { ...M1, id: 42, amount: -10, counterparty: other };
    expect((await env.importOnce(lhvOf(day, a), day)).created).toBe(1);
    env.ledger[0]!.status = "CONFIRMED";
    env.api.journals.listAllWithPostings.mockResolvedValue([{
      id: 801, effective_date: day.from, registered: true, is_deleted: false, operation_type: "TRANSACTION", operations_id: 9001,
      postings: [
        { accounts_id: 1020, accounts_dimensions_id: DIMENSION, type: "C", amount: 10, base_amount: 10, cl_currencies_id: "EUR", is_deleted: false },
        { accounts_id: 1020, accounts_dimensions_id: 8, type: "D", amount: 10, base_amount: 10, cl_currencies_id: "EUR", is_deleted: false },
      ],
    }]);
    // Only the second transfer is within one day of the journal. The first
    // needs the seven-day hold because CAMT gives no settlement time.
    const second = await env.importOnce(camtInput([
      { ...movementAsCamtEntry(a), date: "2026-03-07", dtime: undefined, ref: "ABCD" },
      { ...movementAsCamtEntry(a), date: "2026-03-11", dtime: undefined, ref: "", text: "Other transfer" },
    ], "2026-03-07", "2026-03-11"));
    expect(second.created).toBe(0);
    expect(second.skipped).toEqual(expect.arrayContaining([
      expect.objectContaining({ date: "2026-03-07", skip_code: "cross_source_unreconciled_day" }),
      expect.objectContaining({ date: "2026-03-11", review_code: "camt_journal_conflict" }),
    ]));
    expect(env.ledger).toHaveLength(1);
  });

  it("never carry a client", async () => {
    const env = setup();
    await env.importOnce(lhvOf(PERIOD_10_11, M1, M2, M3), PERIOD_10_11);
    const created = env.api.transactions.create.mock.calls.map(([payload]) => payload as Record<string, unknown>);
    expect(created).toHaveLength(3);
    expect(created.every(payload => payload.clients_id === undefined)).toBe(true);
    expect(env.api.clients.findByCode).not.toHaveBeenCalled();
    expect(env.api.clients.findByName).not.toHaveBeenCalled();
  });
});
