import { beforeEach, describe, expect, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import type { Journal } from "../types/api.js";
import { accountFacts, factsOf, type AccountFact } from "../lightyear/account-facts.js";
import { saveMovements, withReading } from "../lightyear/movement-list.js";
import { baseNumber, withDigest } from "../lightyear/numbers.js";
import { parseAccountStatement } from "../lightyear/csv.js";
import { bookedIncome, refOf, poolEnd } from "../__fixtures__/lightyear-pool-view.js";
import type { LightyearDistributionsPayload, LightyearFxRevaluationPayload } from "./lightyear-investments.js";
import { poolOpening, rateFetch, setupPoolTool } from "../__fixtures__/lightyear-pool-harness.js";
import { hand, posting } from "../__fixtures__/lightyear-property-history.js";

vi.mock("../bounded-read.js", async () => {
  const actual = await vi.importActual<typeof import("../bounded-read.js")>("../bounded-read.js");
  return { ...actual, readFileCapped: vi.fn() };
});
vi.mock("../file-validation.js", () => ({ resolveFileInput: vi.fn() }));
vi.mock("../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));

const mockedReadFileCapped = vi.mocked(readFileCapped);
const mockedResolveFileInput = vi.mocked(resolveFileInput);

const STATEMENT_PATH = "/tmp/AccountStatement-LY-TESTACCT1-2026-09-01_2026-10-30_en.csv";
const HEADER = "Date,Reference,Ticker,ISIN,Type,Quantity,CCY,Price/share,Gross Amount,FX Rate,Fee,Net Amt.,Tax Amt.";
const DOC = "LY-FX:TESTACCT1:USD:2026-10-30";

// Statement after the opening: the plan's C3 + C4 worked examples (synthetic references).
const ROWS = [
  ["01/10/2026 10:00:00", "IN-TESTFUND01", "ICSUSSDP", "IE00B44QSF52", "Distribution", "0", "USD", "0", "8.06", "0", "0.31", "7.75", "0"],
  ["02/10/2026 10:00:00", "DD-TESTNVDA01", "NVDA", "US67066G1040", "Dividend", "0", "USD", "0", "1.53", "0", "0", "1.30", "0.23"],
  ["19/10/2026 14:43:15", "OR-TESTSWEEP1", "ICSUSSDP", "IE00B44QSF52", "Sell", "9.05", "USD", "1", "9.05", "0", "0", "9.05", "0"],
  ["19/10/2026 14:43:48", "CN-TESTFUND1", "", "", "Conversion", "0", "EUR", "0", "-349.91", "1.121196", "1.22", "-348.69", "0"],
  ["19/10/2026 14:43:48", "CN-TESTFUND1", "", "", "Conversion", "0", "USD", "0", "390.95", "0.891904", "0", "390.95", "0"],
  ["19/10/2026 14:43:49", "OR-TESTBUY001", "NVDA", "US67066G1040", "Buy", "2", "USD", "199.80", "400.00", "0", "0.40", "399.60", "0"],
];

function statement(rows: string[][]): string {
  return `${HEADER}\n${rows.map(row => row.map(value => `"${value}"`).join(",")).join("\n")}\n`;
}

function journal(id: number, ref: string, brokerNetCents: number, registered = true): Journal {
  const match = ROWS.find(row => ref === "LY:" + row[1]);
  const effective_date = match ? "2026-10-" + match[0]!.slice(0, 2) : "2026-10-30";
  const postings = [{ accounts_id: 1120, type: brokerNetCents >= 0 ? "D" as const : "C" as const, amount: Math.abs(brokerNetCents) / 100 }];
  const number = match ? withDigest("LY:" + refOf(ROWS, match[1]!), effective_date, postings, () => true) : ref;
  return { id, document_number: number, effective_date, registered, is_deleted: false, postings };
}

const opening = (usd: number, eur: number, rate: string) => poolOpening(usd, eur, rate, "2026-09-30");
// After the two dividends, €1.22 fee and €355.88 purchase the account holds $100 at €88.97.
const POOL = [opening(10000, 8814, "1.13456")];
const JOURNALS = [journal(500, "LY:CN-TESTFUND1", -122), journal(501, "LY:IN-TESTFUND01", 686), journal(502, "LY:DD-TESTNVDA01", 116), journal(503, "LY:OR-TESTBUY001", -35588)];

function setup(options: { rate?: string; pool?: AccountFact[]; journals?: Journal[] } = {}) {
  const env = setupPoolTool<LightyearFxRevaluationPayload>("book_lightyear_fx_revaluation", {
    file_path: STATEMENT_PATH, broker_account: 1120, as_of: "2026-10-30", expected_usd_holding: 100, statement_exported_on: "2026-11-10",
  }, { pool: options.pool ?? POOL, journals: options.journals ?? JOURNALS, fetch: rateFetch(options.rate ?? "1.1172") });
  if (!options.pool) {
    const { list } = withReading(new Map(), { rows: parseAccountStatement(statement(ROWS)), from: "2026-09-01", through: "2026-10-19" }, "2026-09-30", "2026-09-30");
    saveMovements(POOL[0]!, list, "2026-09-30", "2026-10-19");
  }
  return env;
}

describe("book_lightyear_fx_revaluation (C5)", () => {
  beforeEach(() => {
    mockedResolveFileInput.mockResolvedValue({ path: STATEMENT_PATH });
    mockedReadFileCapped.mockReset();
    mockedReadFileCapped.mockResolvedValue(Buffer.from(statement(ROWS), "utf8"));
  });

  it.each([[0, -10], [0, 10], [5, -6]])("preserves an opening of %i USD carried at %i EUR until valuation", async (usd, eur) => {
    mockedReadFileCapped.mockResolvedValue(Buffer.from(statement([])));
    const env = setup({ pool: [], journals: [] });
    const { exec } = await env.book({ mode: "opening", as_of: "2026-09-30", expected_usd_holding: usd, carrying_eur: eur });
    expect(exec.payload).toMatchObject({ status: "opening_stored", usd_amount: usd, target_eur: eur });
    const again = await env.book({ mode: "opening", as_of: "2026-10-10", expected_usd_holding: usd });
    expect(again.exec.payload).toMatchObject({ status: "opening_stored", target_eur: eur });
    expect(factsOf("start")).toMatchObject([{ usd_cents: usd * 100, eur_cents: eur * 100, basis: "carried" }]);
    if (!usd) {
      expect(JSON.stringify(again.exec.payload.warnings)).toContain(eur.toFixed(2) + " EUR");
      env.fetch.mockRejectedValue(new Error("ECB unavailable"));
      env.ecbCache.clear();
    }
    const target = usd ? 4.48 : 0;
    const result = await env.book({ expected_usd_holding: usd });
    expect(result.exec.payload).toMatchObject({ status: "created", carrying_eur: eur, target_eur: target, fx_amount: target - eur });
    expect(await poolEnd(env)).toEqual({ usd: usd * 100, eur: Math.round(target * 100) });
  });

  it("revalues 100.00 USD / 88.97 EUR at 1.1172 → D 1120 0.54 / C 8500 0.54 and commits the checkpoint", async () => {
    const env = setup();
    const { dry, exec } = await env.book();
    expect(dry.payload).toMatchObject({
      status: "would_create", usd_amount: 100, carrying_eur: 88.97, target_eur: 89.51, fx_amount: 0.54, document_number: DOC,
      ecb: { rate: "1.1172", rate_date: "2026-10-30", fx_rate_text: "1.1172 USD/EUR ECB 2026-10-30" },
    });
    expect(exec.payload.status).toBe("created");
    expect(env.created).toEqual([expect.objectContaining({
      document_number: expect.stringMatching(/^LY-FX:TESTACCT1:USD:2026-10-30 #[0-9a-f]{12}$/),
      postings: [{ accounts_id: 1120, type: "D", amount: 0.54 }, { accounts_id: 8500, type: "C", amount: 0.54 }],
    })]);
    expect(factsOf("valuation")).toMatchObject([{ day: "2026-10-30", has_journal: true }]);
    expect(factsOf("rate")).toContainEqual(expect.objectContaining({ day: "2026-10-30", rate: "1.1172" }));
    expect(await poolEnd(env)).toEqual({ usd: 10000, eur: 8951 });
    expect(factsOf("unfinished")).toEqual([]);
  });

  it("a loss books D 8500 / C 1120", async () => {
    const env = setup({ rate: "1.1300" });
    await env.book();
    expect(env.created[0]!.postings).toEqual([{ accounts_id: 8500, type: "D", amount: 0.47 }, { accounts_id: 1120, type: "C", amount: 0.47 }]);
  });

  it("zero difference records a journal-free checkpoint; a same-date retry is already_booked", async () => {
    const env = setup({ rate: "1.1240" });
    const { dry, exec } = await env.book();
    expect(dry.payload.status).toBe("would_record_checkpoint");
    expect(exec.payload.status).toBe("checkpoint_recorded");
    expect(env.create).not.toHaveBeenCalled();
    expect(factsOf("valuation")).toMatchObject([{ day: "2026-10-30", has_journal: false }]);
    expect(await poolEnd(env)).toEqual({ usd: 10000, eur: 8897 });
    expect((await env.run({ dry_run: true })).payload.status).toBe("already_booked");
  });

  it("a same-date retry after a booked journal is already_booked, not checkpoint_after_date", async () => {
    const env = setup();
    await env.book();
    const retry = await env.run({ dry_run: true });
    expect(retry.payload.status).toBe("already_booked");
    expect(retry.payload.plan_handle).toBeUndefined();
  });

  it.each(["1.1172", "1.1240"])("a same-date retry checks the corrected holding at rate %s", async rate => {
    const env = setup({ rate });
    await env.book();
    const createdBefore = env.created.length;
    const recordsBefore = structuredClone(env.store.records);
    const retry = await env.run({ dry_run: true, expected_usd_holding: 120 });
    expect(retry.payload).toMatchObject({ status: "review", review_reason: { code: "usd_pool_quantity_mismatch" } });
    expect(retry.payload.blocked_journal_ids).toBeUndefined();
    expect(retry.payload.note).toContain("Resolve the review");
    expect(retry.payload.plan_handle).toBeUndefined();
    expect(env.created).toHaveLength(createdBefore);
    expect(env.store.records).toEqual(recordsBefore);
  });

  it("offers the deleted valuation again without offering the deleted ID for confirmation", async () => {
    const env = setup();
    await env.book();
    env.ledger.get(9001)!.is_deleted = true;
    const before = structuredClone(env.store.records);
    for (let i = 0; i < 2; i++) {
      const { payload } = await env.run();
      expect(payload).toMatchObject({ status: "would_create", fx_amount: 0.54 });
      expect(payload.pending_duplicate_journal_ids).toBeUndefined();
      expect(payload.plan_handle).toBeDefined();
    }
    expect(env.store.records).toEqual(before);
    expect(env.create).toHaveBeenCalledOnce();
  });

  it.each([
    [true, false], [false, true], [false, undefined], [true, undefined],
  ] as const)("uses registration from a complete listing on same-date retry (list %s, detail %s)", async (list, detail) => {
    const env = setup();
    await env.book();
    const current = env.ledger.get(9001)!;
    current.registered = detail;
    env.api.journals.listAll.mockResolvedValue([...JOURNALS, { ...current, registered: list }]);
    const { payload } = await env.run({ dry_run: true });
    // A complete listing is the current evidence. Only a listing without postings triggers a detail read.
    expect(payload.status).toBe("already_booked");
    expect(payload.pending_duplicate_journal_ids).toEqual(list ? undefined : [9001]);
    expect(payload.next_actions).toBeUndefined();
    expect(payload.plan_handle).toBeUndefined();
    expect(env.create).toHaveBeenCalledOnce();
  });

  it.each([true, false])("allows an abbreviated listing with explicit detail registration %s", async registered => {
    const env = setup();
    await env.book();
    const current = env.ledger.get(9001)!;
    current.registered = registered;
    env.api.journals.listAll.mockResolvedValue([...JOURNALS, { ...current, registered: undefined, postings: [] }]);
    const { payload } = await env.run({ dry_run: true });
    expect(payload.status).toBe("already_booked");
    expect(payload.pending_duplicate_journal_ids).toEqual(registered ? undefined : [9001]);
    expect(env.create).toHaveBeenCalledOnce();
  });

  it.each(["currency", "date", "postings"])("holds a same-date retry when the listing alone contradicts the checkpoint (%s)", async mode => {
    const env = setup();
    await env.book();
    const listed = structuredClone(env.ledger.get(9001)!);
    if (mode === "currency") listed.cl_currencies_id = "USD";
    if (mode === "date") listed.effective_date = "2026-10-29";
    if (mode === "postings") listed.postings![0]!.amount += 1;
    env.api.journals.listAll.mockResolvedValue([...JOURNALS, listed]);
    const retry = await env.run({ dry_run: true });
    expect(retry.payload).toMatchObject({ status: "review", needs_decision: [{ journal_id: 9001 }] });
    expect(retry.payload.plan_handle).toBeUndefined();
    expect(retry.payload.next_actions).toBeUndefined();
    expect(env.create).toHaveBeenCalledOnce();
  });

  it("a same-date retry validates earlier pool journals", async () => {
    const env = setup();
    await env.book();
    env.ledger.get(501)!.postings![0]!.amount = 6;
    const retry = await env.run({ dry_run: true });
    expect(retry.payload).toMatchObject({ status: "review", review_reason: { code: "usd_pool_prerequisite_unbooked" } });
    expect(retry.payload.plan_handle).toBeUndefined();
    expect(env.created).toHaveLength(1);
  });

  it.each<[string, string[][], string]>([
    ["omits a committed distribution", ROWS.filter(row => row[1] !== "IN-TESTFUND01"), "usd_pool_prerequisite_unbooked"],
    ["adds an unbooked retained distribution", [...ROWS, ["20/10/2026 10:00:00", "DD-TESTLATE01", "NVDA", "US67066G1040", "Dividend", "0", "USD", "0", "20.00", "0", "0", "20.00", "0"]], "usd_pool_prerequisite_unbooked"],
  ])("a same-date retry checks statement completeness when it %s", async (_label, rows, code) => {
    const env = setup();
    await env.book();
    mockedReadFileCapped.mockResolvedValue(Buffer.from(statement(rows), "utf8"));
    const retry = await env.run({ dry_run: true });
    expect(retry.payload).toMatchObject({ status: "review", review_reason: { code } });
    expect(retry.payload.plan_handle).toBeUndefined();
    expect(env.created).toHaveLength(1);
  });

  it.each(["balance", "rate", "usd"])("checks a same-date draft inconsistent with replay or stored valuation (%s)", async mode => {
    const env = setup();
    await env.book();
    if (mode === "rate") accountFacts.upsert([{ ...factsOf("rate").find(row => row.day === "2026-10-30")!, rate: "1.15" }]);
    else accountFacts.upsert([opening(mode === "usd" ? 10001 : 10000, 8903, "1.1232")]);
    const retry = await env.run({ dry_run: true });
    if (mode === "usd") expect(retry.payload).toMatchObject({ status: "review", review_reason: { code: "usd_pool_quantity_mismatch" } });
    else expect(retry.payload).toMatchObject({ status: "already_booked", pending_duplicate_journal_ids: [9001], warnings: expect.arrayContaining([expect.stringContaining("entry 9001")]) });
    expect(retry.payload.next_actions).toBeUndefined();
    expect(retry.payload.plan_handle).toBeUndefined();
  });

  it("a same-date retry can use saved coverage since the preceding checkpoint", async () => {
    const env = setup();
    await env.book();
    env.ledger.get(9001)!.registered = true;
    const late = "/tmp/AccountStatement-LY-TESTACCT1-2026-10-05_2026-10-30_en.csv";
    mockedResolveFileInput.mockResolvedValue({ path: late });
    const retry = await env.run({ dry_run: true, file_path: late });
    expect(retry.payload).toMatchObject({ status: "already_booked" });
    expect(retry.payload.blocked_journal_ids).toBeUndefined();
    expect(retry.payload.plan_handle).toBeUndefined();
    expect(env.created).toHaveLength(1);
  });

  it("a replayed quantity off by 0.01 USD is a review", async () => {
    const dry = await setup().run({ dry_run: true, expected_usd_holding: 100.01 });
    expect(dry.payload).toMatchObject({ status: "review", review_reason: { code: "usd_pool_quantity_mismatch" } });
    expect(dry.payload.plan_handle).toBeUndefined();
  });

  it("a journal with the revaluation number but no digest requires an owner decision", async () => {
    const dry = await setup({ journals: [...JOURNALS, journal(700, DOC, 99)] }).run({ dry_run: true });
    expect(dry.payload.needs_decision).toMatchObject([{ journal_id: 700 }]);
  });

  it.each(["buy", "distribution", "checkpoint"])("rejects duplicated live %s numbers during pool replay", async kind => {
    const env = setup();
    const id = kind === "buy" ? 503 : kind === "distribution" ? 501 : 9001;
    if (kind === "checkpoint") {
      await env.book();
      env.ledger.get(id)!.registered = true;
    }
    const original = env.ledger.get(id)!;
    env.ledger.set(9991, { ...original, id: 9991 });
    const { payload } = await env.run({ dry_run: true, as_of: "2026-10-30" });
    expect(payload.needs_decision).toContainEqual(expect.objectContaining({ journal_id: 9991 }));
    expect(payload.plan_handle).toBeUndefined();
  });

  it("an unregistered (draft) pool journal blocks: usd_pool_event_unregistered", async () => {
    const dry = await setup({ journals: [JOURNALS[0]!, journal(501, "LY:IN-TESTFUND01", 686), journal(502, "LY:DD-TESTNVDA01", 116), journal(503, "LY:OR-TESTBUY001", -35588, false)] }).run({ dry_run: true });
    expect(dry.payload.review_reason?.code).toBe("usd_pool_event_unregistered");
  });

  it("an edited pool journal asks what the owner booked", async () => {
    const env = setup();
    env.ledger.get(501)!.postings![0]!.amount = 6;
    const dry = await env.run();
    expect(dry.payload.status).toBe("review");
    expect(dry.payload.needs_decision).toMatchObject([{ journal_id: 501 }]);
  });

  it("wraps an unknown journal number as external text", async () => {
    const env = setup();
    env.ledger.get(501)!.document_number = "untrusted-pool-text";
    const { payload } = await env.run();
    expect(payload.needs_decision).toMatchObject([{ journal_id: 501, document_number: expect.stringMatching(/UNTRUSTED_OCR_START[\s\S]*untrusted-pool-text[\s\S]*UNTRUSTED_OCR_END/) }]);
    expect(payload.plan_handle).toBeUndefined();
    expect(env.create).not.toHaveBeenCalled();
  });

  it("a checkpoint after the date → usd_pool_checkpoint_after_date", async () => {
    const later = { ...POOL[0]!, kind: "valuation" as const, day: "2026-10-31", has_journal: false };
    const dry = await setup({ pool: [...POOL, later] }).run({ dry_run: true });
    expect(dry.payload.review_reason?.code).toBe("usd_pool_checkpoint_after_date");
  });

  it("a statement that starts after the last checkpoint is refused", async () => {
    const late = "/tmp/AccountStatement-LY-TESTACCT1-2026-10-12_2026-10-30_en.csv";
    mockedResolveFileInput.mockResolvedValue({ path: late });
    const dry = await setup().run({ dry_run: true, file_path: late });
    expect(dry.payload).toMatchObject({ category: "lightyear_reading_start" });
  });

  it("an unbooked retained distribution in the interval → usd_pool_prerequisite_unbooked", async () => {
    mockedReadFileCapped.mockResolvedValue(Buffer.from(statement([...ROWS, ["20/10/2026 10:00:00", "DD-TESTLATE01", "NVDA", "US67066G1040", "Dividend", "0", "USD", "0", "1.00", "0", "0", "1.00", "0"]]), "utf8"));
    const dry = await setup().run({ dry_run: true });
    expect(dry.payload.review_reason?.code).toBe("usd_pool_prerequisite_unbooked");
  });

  it("execute succeeds from the frozen plan while the ECB source throws", async () => {
    const env = setup();
    const dry = await env.run({ dry_run: true });
    env.fetch.mockImplementation(async () => { throw new Error("network must not be used at execute"); });
    env.ecbCache.clear();
    const fetches = env.fetch.mock.calls.length;
    const exec = await env.run({ dry_run: false, plan_handle: dry.payload.plan_handle });
    expect(exec.payload.status).toBe("created");
    expect(env.fetch.mock.calls.length).toBe(fetches);
  });

  it("a pool change between dry run and execute → plan_drift, nothing created", async () => {
    const env = setup();
    const dry = await env.run({ dry_run: true });
    accountFacts.upsert([opening(10000, 8900, "1.1236")]);
    const exec = await env.run({ dry_run: false, plan_handle: dry.payload.plan_handle });
    expect(exec.result.content[0]!.text).toContain("plan_drift");
    expect(env.create).not.toHaveBeenCalled();
  });

  it("a pool change that leaves quantity and carrying equal still drifts (snapshot digest)", async () => {
    const env = setup();
    const dry = await env.run({ dry_run: true });
    env.ledger.set(504, journal(504, "LY:DD-TESTMID01", 89));
    env.ledger.set(505, journal(505, "LY:OR-TESTMID02", -89));
    const exec = await env.run({ dry_run: false, plan_handle: dry.payload.plan_handle });
    expect(exec.result.content[0]!.text).toContain("plan_drift");
    expect(env.create).not.toHaveBeenCalled();
  });

  it("a commit failure after the journal is recovered on the next run without a second journal", async () => {
    const env = setup();
    const dry = await env.run({ dry_run: true });
    const remove = vi.spyOn(accountFacts, "remove").mockImplementationOnce(() => { throw new Error("disk full"); });
    const exec = await env.run({ dry_run: false, plan_handle: dry.payload.plan_handle });
    remove.mockRestore();
    expect(exec.payload.status).toBe("created");
    expect(exec.payload.execution_report?.stop_reason?.code).toBe("lightyear_entry_unverified");
    expect(exec.payload.blocked_journal_ids).toEqual([9001]);
    expect(factsOf("unfinished")).toHaveLength(1);
    const retry = await env.run({ dry_run: true });
    expect(retry.payload.status).toBe("already_booked");
    expect(retry.payload.pending_duplicate_journals).toMatchObject([{ journal_id: 9001, postings: [{ amount: 0.54 }, { amount: 0.54 }] }]);
    expect(retry.payload.next_actions).toBeUndefined();
    expect(retry.payload.note).toMatch(/approval/i);
    env.ledger.get(9001)!.registered = true;
    expect((await env.run()).payload.pending_duplicate_journals).toBeUndefined();
    expect(factsOf("unfinished")).toHaveLength(1);
    expect(env.create).toHaveBeenCalledTimes(1);
  });

  it("keeps a changed FX draft visible as blocked while recovery cannot verify it", async () => {
    const env = setup();
    const get = env.api.journals.get.getMockImplementation()!;
    env.api.journals.get.mockImplementation(async id => {
      const current = await get(id);
      return id === 9001 ? { ...current, effective_date: "2026-11-01" } : current;
    });
    const { exec } = await env.book();
    expect(exec.payload.blocked_journal_ids).toEqual([9001]);
    env.ledger.get(9001)!.effective_date = "2026-11-01";
    const retry = await env.run();
    expect(retry.payload).toMatchObject({ category: "lightyear_write_unfinished", error: expect.stringContaining(DOC) });
    expect(retry.payload.pending_duplicate_journal_ids).toBeUndefined();
    expect(retry.payload.next_actions).toBeUndefined();
    expect(env.create).toHaveBeenCalledOnce();
  });

  it("requires deletion and owner approval to drop a valuation, then releases the later date", async () => {
    const env = setup();
    await env.book({ as_of: "2026-10-28" });
    const drop = { file_path: undefined, as_of: "2026-10-28", mode: "drop", lightyear_account: "TESTACCT1" };
    expect((await env.run(drop)).payload.review_reason?.code).toBe("fx_revaluation_conflict");
    env.ledger.delete(9001);
    expect((await env.run()).payload.plan_handle).toBeUndefined();
    const dry = await env.run(drop);
    expect(dry.payload.status).toBe("would_drop");
    expect(factsOf("valuation")).toHaveLength(1);
    const executed = await env.run({ ...drop, dry_run: false, plan_handle: dry.payload.plan_handle });
    expect(executed.payload.status).toBe("dropped");
    expect(factsOf("valuation")).toEqual([]);
    expect((await env.run()).payload).toMatchObject({ status: "would_create", fx_amount: 0.54 });
    expect(env.create).toHaveBeenCalledOnce();
  });

  it("two Lightyear accounts get two document numbers", async () => {
    const second = "/tmp/AccountStatement-LY-TESTACCT2-2026-09-01_2026-10-30_en.csv";
    mockedResolveFileInput.mockResolvedValue({ path: second });
    const pool = POOL.map(row => ({ ...row, lightyear_account: "TESTACCT2", broker_dimension_id: 7 }));
    const journals = JOURNALS.map(j => {
      const postings = j.postings!.map(p => ({ ...p, accounts_dimensions_id: 7 }));
      return { ...j, postings, document_number: withDigest(baseNumber(j.document_number!), j.effective_date, postings, () => true) };
    });
    const dry = await setup({ pool, journals }).run({ dry_run: true, file_path: second, broker_dimension_id: 7 });
    expect(dry.payload.document_number).toBe("LY-FX:TESTACCT2:USD:2026-10-30");
  });

  describe("mode opening", () => {
    const OPENING_ROWS = [
      ["02/09/2026 10:00:00", "DT-TESTDEP01", "", "", "Deposit", "0", "EUR", "0", "1000.00", "0", "0", "1000.00", "0"],
      ["02/09/2026 11:00:00", "CN-TESTOPEN1", "", "", "Conversion", "0", "EUR", "0", "-89.00", "1.1236", "0", "-89.00", "0"],
      ["02/09/2026 11:00:00", "CN-TESTOPEN1", "", "", "Conversion", "0", "USD", "0", "100.00", "0.89", "0", "100.00", "0"],
      ["03/09/2026 10:00:00", "OR-TESTSWEEP0", "ICSUSSDP", "IE00B44QSF52", "Buy", "60", "USD", "1", "60.00", "0", "0", "60.00", "0"],
      ...ROWS,
    ];

    it("replays the statement to as_of, values it at the ECB rate and stores the approved opening", async () => {
      mockedReadFileCapped.mockResolvedValue(Buffer.from(statement(OPENING_ROWS), "utf8"));
      const env = setup({ pool: [], journals: [], rate: "1.1236" });
      const { dry, exec } = await env.book({ mode: "opening", as_of: "2026-09-30", expected_usd_holding: undefined });
      expect(dry.payload).toMatchObject({ status: "would_store_opening", usd_amount: 100, target_eur: 89, replay: { usd_cents: 10000, cash_cents: 4000, fund_units_cents: 6000 } });
      expect(dry.payload.note).toContain("never book a movement dated up to 2026-09-30");
      expect(exec.payload.status).toBe("opening_stored");
      expect(factsOf("start")).toMatchObject([{ as_of: "2026-09-30", usd_cents: 10000, usd_cash_cents: 4000, eur_cents: 8900, rate: "1.1236" }]);
      expect(env.create).not.toHaveBeenCalled();
    });

    it.each([[7000, 1000], [undefined, undefined]])("carries the proven USD cash of %s cents to a later start", async (usd_cash_cents, later) => {
      mockedReadFileCapped.mockResolvedValue(Buffer.from(statement([["10/10/2026 10:00:00", "OR-TESTSWEEP9", "ICSUSSDP", "IE00B44QSF52", "Buy", "60", "USD", "1", "60.00", "0", "0", "60.00", "0"]]), "utf8"));
      const env = setup({ pool: [{ ...opening(10000, 8900, "1.1236"), ...(usd_cash_cents === undefined ? {} : { usd_cash_cents }) }], journals: [] });
      const { exec } = await env.book({ mode: "opening", as_of: "2026-10-15", expected_usd_holding: 100 });
      expect(exec.payload.status, JSON.stringify(exec.payload)).toBe("opening_stored");
      const [start] = factsOf("start");
      expect([start!.as_of, start!.usd_cents, start!.usd_cash_cents]).toEqual(["2026-10-15", 10000, later]);
    });

    const brokerJournal = (id: number, date: string, cents: number, registered = true): Journal => ({
      id, document_number: `TEST-${id}`, effective_date: date, registered, is_deleted: false,
      postings: [{ accounts_id: 1120, type: cents >= 0 ? "D" : "C", amount: Math.abs(cents) / 100 }],
    });

    it("shows the books' carrying value and holds the opening when it differs from target_eur", async () => {
      mockedReadFileCapped.mockResolvedValue(Buffer.from(statement(OPENING_ROWS), "utf8"));
      // Books: 1000.50 EUR on the broker account at 30.09; Lightyear's EUR cash then is 1000 − 89 = 911.
      const env = setup({ pool: [], rate: "1.1236", journals: [brokerJournal(601, "2026-09-02", 100050), brokerJournal(602, "2026-10-05", 5000)] });
      const dry = await env.run({ dry_run: true, mode: "opening", as_of: "2026-09-30", expected_usd_holding: undefined });
      expect(dry.payload).toMatchObject({
        status: "review", review_reason: { code: "usd_pool_opening_day" }, target_eur: 89,
        books_carrying_value: 89.5, carrying_value_difference: 0.5,
        carrying_value_basis: { broker_balance_eur: 1000.5, lightyear_eur_cash: 911 },
      });
      expect(dry.payload.carrying_value_unavailable).toBeUndefined();
      expect(dry.payload.plan_handle).toBeUndefined();
    });

    it.each([true, false])("holds the first opening when a broker journal prevents comparison (registered %s)", async registered => {
      mockedReadFileCapped.mockResolvedValue(Buffer.from(statement(OPENING_ROWS), "utf8"));
      const journal = { ...brokerJournal(601, "2026-09-02", 100050, registered), cl_currencies_id: "USD" };
      const env = setup({ pool: [], rate: "1.1236", journals: [journal] });
      const dry = await env.run({ dry_run: true, mode: "opening", as_of: "2026-09-30", expected_usd_holding: undefined });
      expect(dry.payload.status).toBe("review");
      expect(dry.payload.books_carrying_value).toBeUndefined();
      expect(dry.payload.carrying_value_unavailable?.reason).toBe(registered ? "posting_eur_amount_unverified" : "unregistered_drafts");
      expect(dry.payload.plan_handle).toBeUndefined();
      if (registered) expect(dry.payload.latest_not_booked).toEqual([expect.stringContaining("Conversion")]);
    });

    it("an unconfirmed broker journal makes the carrying value unavailable", async () => {
      mockedReadFileCapped.mockResolvedValue(Buffer.from(statement(OPENING_ROWS), "utf8"));
      const env = setup({ pool: [], rate: "1.1236", journals: [brokerJournal(601, "2026-09-02", 100050), brokerJournal(603, "2026-09-15", 1000, false)] });
      const dry = await env.run({ dry_run: true, mode: "opening", as_of: "2026-09-30", expected_usd_holding: undefined });
      expect(dry.payload.status).toBe("review");
      expect(dry.payload.books_carrying_value).toBeUndefined();
      expect(dry.payload.carrying_value_unavailable?.reason).toBe("unregistered_drafts");
    });

    it("can confirm the same start again", async () => {
      mockedReadFileCapped.mockResolvedValue(Buffer.from(statement(OPENING_ROWS), "utf8"));
      const dry = await setup().run({ dry_run: true, mode: "opening", as_of: "2026-09-30" });
      expect(dry.payload.status).toBe("would_store_opening");
    });

    it.each([100, 105])("does not add disputed USD to an opening that the owner confirms again with %i USD", async amount => {
      const row = ["29/09/2026 10:00:00", "DD-NOW", "AMD", "US0079031078", "Dividend", "0", "USD", "0", "5", "0", "0", "5", "0"];
      mockedReadFileCapped.mockResolvedValue(Buffer.from(statement([row]), "utf8"));
      const env = setup({ pool: [{ ...opening(10000, 8900, "1.1236"), seen_from: "2026-09-17" }], journals: [] });
      const { dry, exec } = await env.book({ mode: "opening", as_of: "2026-09-30", expected_usd_holding: amount });
      expect(dry.payload.not_booked).toEqual([expect.stringContaining(refOf([row], "DD-NOW"))]);
      expect(exec.payload.status).toBe("opening_stored");
      expect(factsOf("start")).toMatchObject([{ usd_cents: amount * 100, before: [refOf([row], "DD-NOW")] }]);
      expect(env.create).not.toHaveBeenCalled();
    });

    it("a reading that does not start with the account needs the USD that Lightyear shows", async () => {
      mockedReadFileCapped.mockResolvedValue(Buffer.from(statement(ROWS), "utf8"));
      const dry = await setup({ pool: [], journals: [] }).run({ dry_run: true, mode: "opening", as_of: "2026-10-30", expected_usd_holding: undefined });
      expect(dry.payload.review_reason?.code).toBe("usd_pool_opening_day");
    });
  });

  it("revalue without expected_usd_holding is an argument error", async () => {
    const { result } = await setup().run({ dry_run: true, expected_usd_holding: undefined });
    expect(result.isError).toBe(true);
  });
});

describe("book_lightyear_fx_revaluation — astra review 2026-11-04", () => {
  beforeEach(() => {
    mockedResolveFileInput.mockResolvedValue({ path: STATEMENT_PATH });
    mockedReadFileCapped.mockReset();
    mockedReadFileCapped.mockResolvedValue(Buffer.from(statement(ROWS), "utf8"));
  });

  it("#3 a distribution at the opening day's 23:59:59 is in the opening replay and is left alone after it, never added twice", async () => {
    // 100 USD bought on Sep 2 plus a 10 USD dividend at 30/09 23:59:59: the opening holds 110 USD. Booking that
    // dividend afterwards would make the pool 120 USD against the statement's 110.
    const rows = [
      ["02/09/2026 10:00:00", "DT-TESTDEP02", "", "", "Deposit", "0", "EUR", "0", "1000.00", "0", "0", "1000.00", "0"],
      ["02/09/2026 11:00:00", "CN-TESTOPEN2", "", "", "Conversion", "0", "EUR", "0", "-100.00", "1", "0", "-100.00", "0"],
      ["02/09/2026 11:00:00", "CN-TESTOPEN2", "", "", "Conversion", "0", "USD", "0", "100.00", "1", "0", "100.00", "0"],
      ["30/09/2026 23:59:59", "DD-TESTLAST09", "AMD", "US0079031078", "Dividend", "0", "USD", "0", "10.00", "0", "0", "10.00", "0"],
    ];
    mockedResolveFileInput.mockImplementation(async (input: string) => ({ path: input }));
    mockedReadFileCapped.mockResolvedValue(Buffer.from(statement(rows), "utf8"));
    const fetch = rateFetch("1");
    const journals = [
      hand(601, "2026-09-02", posting(1120, 1000), posting(1020, -1000, 71)),
      bookedIncome(rows, 602, "DD-TESTLAST09", 1000, 8330),
    ];
    const opening = setupPoolTool<LightyearFxRevaluationPayload>("book_lightyear_fx_revaluation", { broker_account: 1120 }, { fetch, journals });
    const stored = await opening.book({ mode: "opening", as_of: "2026-09-30" });
    expect(stored.exec.payload.status).toBe("opening_stored");
    expect(factsOf("start")).toMatchObject([{ usd_cents: 11000, eur_cents: 11000 }]);
    const distributions = setupPoolTool<LightyearDistributionsPayload>("book_lightyear_distributions",
      { broker_account: 1120, income_account: 8330, tax_account: 8610, fee_account: 8610 }, { fetch, journals, store: opening.store });
    const dry = await distributions.run({ dry_run: true });
    expect(dry.payload.results).toEqual([]);
    expect(distributions.create).not.toHaveBeenCalled();
    expect(factsOf("start")).toHaveLength(1);
  });

  it("#3 a revaluation counts a committed event in the reporting day's last second (23:59:59)", async () => {
    // 100.00 USD / €88.97 plus 1.00 USD / €0.89 at 30/10 23:59:59 = 101.00 USD / €89.86; at 1.1172 the target is
    // 101 / 1.1172 = €90.40 (90.404…), so FX +€0.54.
    const last = ["30/10/2026 23:59:59", "DD-TESTLAST10", "NVDA", "US67066G1040", "Dividend", "0", "USD", "0", "1.00", "0", "0", "1.00", "0"];
    const rows = [...ROWS, last];
    mockedReadFileCapped.mockResolvedValue(Buffer.from(statement(rows), "utf8"));
    const dry = await setup({ journals: [...JOURNALS, bookedIncome(rows, 504, "DD-TESTLAST10", 89)] }).run({ dry_run: true, expected_usd_holding: 101 });
    expect(dry.payload).toMatchObject({ status: "would_create", usd_amount: 101, carrying_eur: 89.86, target_eur: 90.4, fx_amount: 0.54 });
  });

  it.each([
    ["omits a committed distribution", ROWS.filter(row => row[1] !== "IN-TESTFUND01")],
    ["has no rows (header only)", []],
  ])("#4 a full-period export that %s is usd_pool_prerequisite_unbooked; nothing is written", async (_label, rows) => {
    // The file name declares 2026-09-01…2026-10-30, so the Oct 1 distribution logged in the pool (and its journal) must be in it.
    mockedReadFileCapped.mockResolvedValue(Buffer.from(statement(rows), "utf8"));
    const env = setup();
    const dry = await env.run({ dry_run: true });
    expect(dry.payload).toMatchObject({ status: "review", review_reason: { code: "usd_pool_prerequisite_unbooked" } });
    expect(dry.payload.plan_handle).toBeUndefined();
    expect(env.create).not.toHaveBeenCalled();
    expect(factsOf("valuation")).toEqual([]);
  });

  type Edit = (ledger: Map<number, Journal>) => void;
  const editJournal = (change: (journal: Journal) => Journal): Edit => ledger => { ledger.set(9001, change(ledger.get(9001)!)); };
  it.each<[string, Edit]>([
    ["its amount", editJournal(j => ({ ...j, postings: j.postings!.map(p => ({ ...p, amount: 0.55 })) }))],
    ["its effective date", editJournal(j => ({ ...j, effective_date: "2026-10-29" }))],
    ["an account", editJournal(j => ({ ...j, postings: j.postings!.map(p => p.accounts_id === 8500 ? { ...p, accounts_id: 8330 } : p) }))],
    ["a dimension", editJournal(j => ({ ...j, postings: j.postings!.map(p => p.accounts_id === 1120 ? { ...p, accounts_dimensions_id: 7 } : p) }))],
    ["a second live journal with the same number", ledger => { ledger.set(700, journal(700, DOC, 54)); }],
  ])("#5 a same-date retry after editing %s is fx_revaluation_conflict, not already_booked", async (_label, edit) => {
    const env = setup();
    await env.book();
    expect(env.created).toHaveLength(1);
    edit(env.ledger);
    const retry = await env.run({ dry_run: true });
    expect(retry.payload.status).toBe("review");
    expect(retry.payload.needs_decision?.length).toBeGreaterThan(0);
    expect(env.created).toHaveLength(1);
  });
});

describe("book_lightyear_fx_revaluation equity target (A6)", () => {
  beforeEach(() => {
    mockedResolveFileInput.mockResolvedValue({ path: STATEMENT_PATH });
    mockedReadFileCapped.mockReset();
    mockedReadFileCapped.mockResolvedValue(Buffer.from(statement(ROWS), "utf8"));
  });

  it("refuses fx_account on retained earnings in the dry run", async () => {
    const env = setup();
    const chart = await env.api.readonly.getAccounts();
    env.api.readonly.getAccounts.mockResolvedValue([...chart, {
      id: 2960, is_deleted: false, is_valid: true, code: "2960", title_est: "Jaotamata kasum",
      name_est: "Eelmiste perioodide jaotamata kasum (kahjum)", account_type_est: "Omakapital",
    }]);
    const { result } = await env.run({ dry_run: true, fx_account: 2960 });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("Account validation failed");
    expect(result.content[0]!.text).toContain("FX account 2960");
    expect(result.content[0]!.text).not.toContain("plan_handle");
    expect(env.create).not.toHaveBeenCalled();
  });
});
