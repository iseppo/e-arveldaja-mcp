import { beforeEach, describe, expect, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { createTestRuntimeSafetyContext } from "../__fixtures__/runtime-safety.js";
import { parseToolPayload } from "../__fixtures__/mcp-response.js";
import { poolOpening } from "../__fixtures__/lightyear-pool-harness.js";
import { withDigest, baseNumber } from "../lightyear/numbers.js";
import type { ApiContext } from "./crud/shared.js";
import type { Journal } from "../types/api.js";
import type { EcbFetch, EcbFetchResponse } from "../fx/ecb-rates.js";
import type { PlanData } from "../plan-store.js";
import { accountFacts, beginWrite, factsOf, type StartFact } from "../lightyear/account-facts.js";
import { savedMovements, movementStore } from "../lightyear/movement-list.js";
import { registerLightyearTools, type LightyearDistributionsPayload } from "./lightyear-investments.js";

vi.mock("../bounded-read.js", async () => {
  const actual = await vi.importActual<typeof import("../bounded-read.js")>("../bounded-read.js");
  return { ...actual, readFileCapped: vi.fn() };
});
vi.mock("../file-validation.js", () => ({ resolveFileInput: vi.fn() }));
vi.mock("../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));

const mockedReadFileCapped = vi.mocked(readFileCapped);
const mockedResolveFileInput = vi.mocked(resolveFileInput);

const STATEMENT_PATH = "/tmp/AccountStatement-LY-TESTACCT1-2026-09-01_2026-10-31_en.csv";
const HEADER = "Date,Reference,Ticker,ISIN,Type,Quantity,CCY,Price/share,Gross Amount,FX Rate,Fee,Net Amt.,Tax Amt.";
const ECB_HEADER = "KEY,FREQ,CURRENCY,CURRENCY_DENOM,EXR_TYPE,EXR_SUFFIX,TIME_PERIOD,OBS_VALUE,OBS_STATUS";

// Worked examples of the plan (synthetic references): NVDA dividend and an
// ICSUSSDP fund distribution that both stay in USD.
const NVDA_DIVIDEND = ["02/10/2026 10:00:00", "DD-TESTNVDA01", "NVDA", "US67066G1040", "Dividend", "0", "USD", "0", "1.53", "0", "0", "1.30", "0.23"];
const ICSUSSDP_DISTRIBUTION = ["01/10/2026 10:00:00", "IN-TESTFUND01", "ICSUSSDP", "IE00B44QSF52", "Distribution", "0", "USD", "0", "8.06", "0", "0.31", "7.75", "0"];
const BRICEKSP_DISTRIBUTION = ["01/10/2026 11:00:00", "IN-TESTFUND02", "BRICEKSP", "IE00BCRY6557", "Distribution", "0", "EUR", "0", "2.00", "1", "0", "2.00", "0"];
const EUR_DIVIDEND = ["02/10/2026 11:00:00", "DD-TESTEUR001", "VWCE", "IE00BK5BQT80", "Dividend", "0", "EUR", "0", "10.00", "1", "0", "10.00", "0"];

function statement(rows: string[][]): string {
  return `${HEADER}\n${rows.map(row => row.map(value => `"${value}"`).join(",")).join("\n")}\n`;
}

function ecbCsv(rows: Array<[string, string]>): string {
  return [ECB_HEADER, ...rows.map(([date, value]) => `EXR.D.USD.EUR.SP00.A,D,USD,EUR,SP00,A,${date},${value},A`)].join("\n") + "\n";
}

function ecbResponse(body: string, status = 200): EcbFetchResponse {
  return { ok: status >= 200 && status < 300, status, headers: { get: () => null }, text: async () => body };
}

const OCTOBER_RATES: Array<[string, string]> = [["2026-09-30", "1.1301"], ["2026-10-01", "1.1298"], ["2026-10-02", "1.1225"], ["2026-10-05", "1.1180"]];

type FetchMock = ReturnType<typeof vi.fn> & EcbFetch;

function rateFetch(rates: Array<[string, string]> = OCTOBER_RATES): FetchMock {
  return vi.fn(async () => ecbResponse(ecbCsv(rates))) as FetchMock;
}

interface CreatedJournal { document_number?: string; effective_date?: string; postings?: Array<{ accounts_id: number; type: string; amount: number }> }

const opening = poolOpening(0, 0, "1.25", "2026-09-30");
function setup(options: { fetch?: FetchMock; today?: string; journals?: Journal[]; start?: StartFact | null } = {}) {
  const server = { registerTool: vi.fn() };
  const created: CreatedJournal[] = [], journals = options.journals ?? [];
  const create = vi.fn(async (payload: CreatedJournal) => {
    created.push(payload);
    journals.push({ ...payload, id: 9000 + created.length, registered: false, is_deleted: false } as Journal);
    return { created_object_id: 9000 + created.length };
  });
  const get = vi.fn(async (id: number) => journals.find(entry => entry.id === id)!);
  const accounts = [1120, 8320, 8330, 8400, 8600, 8610].map(id => ({ id, is_deleted: false, is_valid: true, code: String(id), title_est: `Konto ${id}`, name_est: `Konto ${id}` }));
  const api = {
    readonly: {
      getAccounts: vi.fn().mockResolvedValue(accounts),
      getAccountDimensions: vi.fn().mockResolvedValue([]),
    },
    journals: {
      connectionFingerprint: "lightyear-ecb-test-connection",
      invalidateListCache: vi.fn(),
      listAll: vi.fn(async () => structuredClone(journals)),
      listAllWithPostings: vi.fn(async () => structuredClone(journals)),
      create,
      get,
    },
  };
  const fetch = options.fetch ?? rateFetch();
  if (options.start !== null) accountFacts.upsert([options.start ?? opening]);
  const context = createTestRuntimeSafetyContext();
  registerLightyearTools(server as unknown as Parameters<typeof registerLightyearTools>[0], api as unknown as ApiContext, context, {
    ecb: { fetch, today: () => options.today ?? "2026-10-31", now: () => new Date("2026-10-31T08:00:00Z"), cache: new Map() },
  });
  const registration = server.registerTool.mock.calls.find(call => call[0] === "book_lightyear_distributions");
  if (!registration) throw new Error("book_lightyear_distributions not registered");
  const handler = registration[2] as (args: Record<string, unknown>) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>;
  const run = async (args: Record<string, unknown>) => {
    const result = await handler({ file_path: STATEMENT_PATH, statement_exported_on: "2026-11-15", broker_account: 1120, income_account: 8330, tax_account: 8610, fee_account: 8610, ...args });
    return { result, payload: parseToolPayload<LightyearDistributionsPayload & { error?: string; code?: string }>(result.content[0]!.text) };
  };
  return { api, create, created, fetch, journals, context, run };
}

function loadStatement(rows: string[][]): void {
  mockedReadFileCapped.mockResolvedValue(Buffer.from(statement(rows), "utf8"));
}

function provenanceOf(row: Record<string, unknown> | undefined): Record<string, unknown> {
  return (row?.fx_provenance ?? {}) as Record<string, unknown>;
}

describe("book_lightyear_distributions with ECB rates", () => {
  beforeEach(() => {
    mockedResolveFileInput.mockResolvedValue({ path: STATEMENT_PATH });
    mockedReadFileCapped.mockReset();
    accountFacts.reset();
    movementStore.reset();
  });

  it.each([
    ["income_account", "Dividend"], ["interest_account", "Interest"], ["reward_account", "Reward"],
    ["fund_distribution_account", "Distribution"], ["tax_account", "Dividend"], ["fee_account", "Dividend"],
  ])("holds a broker account reused as %s", async (role, type) => {
    const row = [...EUR_DIVIDEND];
    row[4] = type;
    if (role === "tax_account" || role === "fee_account") {
      row[11] = "9.00";
      row[role === "tax_account" ? 12 : 10] = "1.00";
    }
    loadStatement([row]);
    const env = setup();
    const dry = await env.run({ dry_run: true, [role]: 1120 });
    expect(dry.payload.error).toBe("Account validation failed");
    expect(dry.payload.plan_handle).toBeUndefined();
    expect(env.create).not.toHaveBeenCalled();
  });

  it("holds an income credit that would cancel its own withheld tax", async () => {
    loadStatement([NVDA_DIVIDEND]);
    const env = setup();
    const dry = await env.run({ dry_run: true, tax_account: 8330 });
    expect(dry.payload.error).toBe("Account validation failed");
    expect(dry.payload.plan_handle).toBeUndefined();
    expect(env.create).not.toHaveBeenCalled();
  });

  it("books the NVDA dividend and the ICSUSSDP distribution to the cent at the same-day ECB rate", async () => {
    loadStatement([ICSUSSDP_DISTRIBUTION, NVDA_DIVIDEND]);
    const env = setup();
    const dry = await env.run({ dry_run: true });
    expect(dry.payload.bookable_distributions).toBe(2);
    expect(dry.payload.results.map(row => row.fx_rate_text)).toEqual(["1.1298 USD/EUR ECB 2026-10-01", "1.1225 USD/EUR ECB 2026-10-02"]);
    expect(provenanceOf(dry.payload.results[1])).toMatchObject({ source: "ecb", rate: "1.1225", rate_date: "2026-10-02", requested_date: "2026-10-02", series: "EXR.D.USD.EUR.SP00.A" });
    const fetchesAtDryRun = env.fetch.mock.calls.length;
    expect(fetchesAtDryRun).toBe(1);

    const exec = await env.run({ dry_run: false, plan_handle: dry.payload.plan_handle });
    expect(exec.payload.mode).toBe("EXECUTED");
    expect(env.fetch.mock.calls.length).toBe(fetchesAtDryRun);
    expect(env.created.map(journal => journal.postings)).toEqual([
      [{ accounts_id: 1120, type: "D", amount: 6.86 }, { accounts_id: 8610, type: "D", amount: 0.27 }, { accounts_id: 8320, type: "C", amount: 7.13 }],
      [{ accounts_id: 1120, type: "D", amount: 1.16 }, { accounts_id: 8610, type: "D", amount: 0.2 }, { accounts_id: 8330, type: "C", amount: 1.36 }],
    ]);
  });

  it("keeps both retained USD distributions and their rates for the next run", async () => {
    loadStatement([ICSUSSDP_DISTRIBUTION, NVDA_DIVIDEND]);
    const env = setup();
    const dry = await env.run({ dry_run: true });
    await env.run({ dry_run: false, plan_handle: dry.payload.plan_handle });
    const rows = [...savedMovements(opening).values()].flatMap(entry => entry.rows);
    expect(rows.map(row => [row.broker_reference, row.net_amount])).toEqual([["IN-TESTFUND01", 7.75], ["DD-TESTNVDA01", 1.3]]);
    expect(env.journals.map(journal => [journal.id, baseNumber(journal.document_number!), journal.postings![0]!.amount])).toEqual([
      [9001, `LY:${rows[0]!.reference}`, 6.86], [9002, `LY:${rows[1]!.reference}`, 1.16],
    ]);
    expect(factsOf("rate", opening).map(row => [row.day, row.rate])).toEqual([["2026-10-01", "1.1298"], ["2026-10-02", "1.1225"]]);
  });

  it("values every USD dividend by ECB and logs it, also one that is exchanged later that day", async () => {
    loadStatement([
      ["02/10/2026 12:00:00", "CN-TESTCONV01", "", "", "Conversion", "0", "USD", "0", "-85.00", "0.9", "0", "-85.00", "0"],
      ["02/10/2026 12:00:00", "CN-TESTCONV01", "", "", "Conversion", "0", "EUR", "0", "76.50", "1.111111111111", "0", "76.50", "0"],
      ["02/10/2026 09:00:00", "DD-TESTCONV01", "USCO", "US0000000001", "Dividend", "0", "USD", "0", "100.00", "0", "0", "85.00", "15.00"],
      NVDA_DIVIDEND,
    ]);
    const env = setup();
    const dry = await env.run({ dry_run: true });
    const sources = dry.payload.results.map(row => provenanceOf(row).source);
    expect(sources).toEqual(["ecb", "ecb"]);
    await env.run({ dry_run: false, plan_handle: dry.payload.plan_handle });
    expect([...savedMovements(opening).values()].flatMap(entry => entry.rows.filter(row => row.type === "Dividend").map(row => row.broker_reference))).toEqual(["DD-TESTCONV01", "DD-TESTNVDA01"]);
  });

  it("takes Friday's rate for a Sunday dividend and keeps rate_date apart from requested_date", async () => {
    loadStatement([["04/10/2026 10:00:00", "DD-TESTSUN001", "NVDA", "US67066G1040", "Dividend", "0", "USD", "0", "1.53", "0", "0", "1.30", "0.23"]]);
    const dry = await setup().run({ dry_run: true });
    expect(provenanceOf(dry.payload.results[0])).toMatchObject({ rate: "1.1225", rate_date: "2026-10-02", requested_date: "2026-10-04" });
  });

  it("ECB down → review ecb_rate_unavailable, nothing guessed", async () => {
    loadStatement([NVDA_DIVIDEND]);
    const env = setup({ fetch: vi.fn(async () => ecbResponse("", 503)) as FetchMock });
    const dry = await env.run({ dry_run: true });
    expect(dry.payload.bookable_distributions).toBe(0);
    expect(dry.payload.results[0]).toMatchObject({ status: "manual_review", gross_eur: null, review_reason: { code: "ecb_rate_unavailable" } });
    expect(env.create).not.toHaveBeenCalled();
  });

  it("a same-day dividend is ecb_rate_not_final without any fetch", async () => {
    loadStatement([NVDA_DIVIDEND]);
    const env = setup({ today: "2026-10-02" });
    const dry = await env.run({ dry_run: true });
    expect(dry.payload.results[0]).toMatchObject({ review_reason: { code: "ecb_rate_not_final" } });
    expect(env.fetch).not.toHaveBeenCalled();
  });

  it("two equal conversions of a dividend do not hold it", async () => {
    loadStatement([
      ["02/10/2026 12:00:00", "CN-TESTAMB01", "", "", "Conversion", "0", "USD", "0", "-85.00", "0.9", "0", "-85.00", "0"],
      ["02/10/2026 12:00:00", "CN-TESTAMB01", "", "", "Conversion", "0", "EUR", "0", "76.50", "1.111111111111", "0", "76.50", "0"],
      ["02/10/2026 12:00:00", "CN-TESTAMB02", "", "", "Conversion", "0", "USD", "0", "-85.00", "0.9", "0", "-85.00", "0"],
      ["02/10/2026 12:00:00", "CN-TESTAMB02", "", "", "Conversion", "0", "EUR", "0", "76.50", "1.111111111111", "0", "76.50", "0"],
      ["02/10/2026 09:00:00", "DD-TESTAMB001", "USCO", "US0000000001", "Dividend", "0", "USD", "0", "100.00", "0", "0", "85.00", "15.00"],
    ]);
    const env = setup();
    const dry = await env.run({ dry_run: true });
    expect(dry.payload).toMatchObject({ bookable_distributions: 1, review_required: 0 });
    expect(dry.payload.results[0]).toMatchObject({ net_eur: 75.72, fx_provenance: { source: "ecb" } });
  });

  it("execute succeeds from the frozen plan while the ECB source throws on any call", async () => {
    loadStatement([NVDA_DIVIDEND]);
    const env = setup();
    const dry = await env.run({ dry_run: true });
    env.fetch.mockImplementation(async () => { throw new Error("network must not be used at execute"); });
    const exec = await env.run({ dry_run: false, plan_handle: dry.payload.plan_handle });
    expect(exec.result.isError).toBeFalsy();
    expect(env.create).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["ECB timeout", (): FetchMock => vi.fn(async () => { throw new DOMException("aborted", "AbortError"); }) as FetchMock, "ecb_rate_unavailable", "2026-10-31"],
    ["same-day not final", (): FetchMock => rateFetch(), "ecb_rate_not_final", "2026-10-02"],
  ])("mixed EUR + USD with %s: the plan books the EUR row only and re-reports the USD review", async (_label, makeFetch, code, today) => {
    loadStatement([EUR_DIVIDEND, NVDA_DIVIDEND]);
    const env = setup({ fetch: makeFetch(), today });
    const dry = await env.run({ dry_run: true });
    expect(typeof dry.payload.plan_handle).toBe("string");
    const fetches = env.fetch.mock.calls.length;
    const exec = await env.run({ dry_run: false, plan_handle: dry.payload.plan_handle });
    expect(env.fetch.mock.calls.length).toBe(fetches);
    expect(env.created.map(journal => baseNumber(journal.document_number!))).toEqual(["LY:IN-20261002T110000-DIVIDEND-EUR-VWCE"]);
    expect(exec.payload.results.find(row => String(row.reference).includes("IN-20261002T100000-DIVIDEND-USD-NVDA"))).toMatchObject({ status: "manual_review", review_reason: { code } });
  });

  const tamperedExecute = async (tamper: (outcomes: Record<string, { ok: boolean; rate?: Record<string, unknown> }>) => void) => {
    loadStatement([NVDA_DIVIDEND]);
    const env = setup();
    const dry = await env.run({ dry_run: true });
    const consume = env.context.planStore.consume.bind(env.context.planStore);
    vi.spyOn(env.context.planStore, "consume").mockImplementation((handle, domain) => {
      const plan = consume(handle, domain);
      const privatePayload = structuredClone(plan.privatePayload) as unknown as { fx_outcomes: Record<string, { ok: boolean; rate?: Record<string, unknown> }> };
      tamper(privatePayload.fx_outcomes);
      return { ...plan, privatePayload: privatePayload as unknown as PlanData };
    });
    const exec = await env.run({ dry_run: false, plan_handle: dry.payload.plan_handle });
    return { env, exec };
  };

  it.each([
    ["the stored rate_date", (outcomes: Record<string, { ok: boolean; rate?: Record<string, unknown> }>) => { outcomes["USD:2026-10-02"]!.rate!.rate_date = "2026-10-01"; }, "plan no longer matches"],
    ["the rate string with equal cents (1.1225 → 1.12251)", (outcomes: Record<string, { ok: boolean; rate?: Record<string, unknown> }>) => { outcomes["USD:2026-10-02"]!.rate!.rate = "1.12251"; }, "plan no longer matches"],
    ["the frozen key (fx_rate_unbound)", (outcomes: Record<string, { ok: boolean; rate?: Record<string, unknown> }>) => { delete outcomes["USD:2026-10-02"]; }, "fx_rate_unbound"],
  ])("altering %s in the plan is plan_drift and books nothing", async (_label, tamper, why) => {
    const { env, exec } = await tamperedExecute(tamper);
    expect(exec.result.content[0]!.text).toContain("plan_drift");
    expect(exec.result.content[0]!.text).toContain(why);
    expect(env.create).not.toHaveBeenCalled();
    expect(env.fetch.mock.calls.length).toBe(1);
  });

  it("both cash funds (BRICEKSP, ICSUSSDP) book to the fund distribution account 8320", async () => {
    loadStatement([ICSUSSDP_DISTRIBUTION, BRICEKSP_DISTRIBUTION]);
    const env = setup();
    const dry = await env.run({ dry_run: true });
    await env.run({ dry_run: false, plan_handle: dry.payload.plan_handle });
    expect(env.created.map(journal => journal.postings?.find(posting => posting.type === "C")?.accounts_id)).toEqual([8320, 8320]);
  });

  it("values a USD dividend by ECB without fx_source too", async () => {
    loadStatement([NVDA_DIVIDEND]);
    const env = setup();
    const dry = await env.run({ dry_run: true });
    expect(dry.payload.results[0]).toMatchObject({ net_eur: 1.16, fx_rate_text: "1.1225 USD/EUR ECB 2026-10-02" });
  });

  it("review wpc 3: without a resolvable Lightyear account a retained 100 USD / €80 distribution is a review, nothing booked", async () => {
    mockedResolveFileInput.mockResolvedValue({ path: "/tmp/statement.csv" });
    loadStatement([["01/10/2026 10:00:00", "DD-TESTNOACCT", "NVDA", "US67066G1040", "Dividend", "0", "USD", "0", "100.00", "0", "0", "100.00", "0"]]);
    const env = setup({ start: null, fetch: rateFetch([["2026-10-01", "1.25"], ["2026-10-02", "1.25"]]) });
    const dry = await env.run({ file_path: "/tmp/statement.csv", dry_run: true });
    expect(dry.payload).toMatchObject({ category: "lightyear_start_missing" });
    expect(dry.payload.plan_handle).toBeUndefined();
    const exec = await env.run({ file_path: "/tmp/statement.csv", dry_run: false });
    expect(exec.payload).toMatchObject({ category: "lightyear_start_missing" });
    expect(env.create).not.toHaveBeenCalled();
    expect(factsOf("start")).toEqual([]);
  });

  it.each([["EUR", EUR_DIVIDEND], ["USD", NVDA_DIVIDEND]] as const)("an unreadable fact store holds %s", async (_, row) => {
    loadStatement([row]);
    const env = setup();
    const unavailable = vi.spyOn(accountFacts, "read").mockImplementation(() => { throw new Error("Cannot read the Lightyear store"); });
    try {
      const dry = await env.run({ dry_run: true });
      expect(dry.result.isError).toBe(true);
      expect(dry.payload).toMatchObject({ category: "lightyear_history_unavailable", error: expect.stringContaining("Restore") });
      expect(dry.payload.plan_handle).toBeUndefined();
      expect(env.create).not.toHaveBeenCalled();
    } finally { unavailable.mockRestore(); }
  });

  it.each(["statement.csv", "AccountStatement-LY-OTHER123-2026-10-01_2026-10-31_en.csv"])("blocks earlier USD drafts on zero-bookable preview and execute from %s", async name => {
    loadStatement([NVDA_DIVIDEND]);
    const journals: Journal[] = [];
    const env = setup({ journals });
    const dry = await env.run({ dry_run: true });
    await env.run({ dry_run: false, plan_handle: dry.payload.plan_handle });
    expect(journals).toHaveLength(1);
    const path = "/tmp/" + name;
    mockedResolveFileInput.mockResolvedValue({ path });
    let plan_handle: string | undefined;
    for (const dry_run of [true, false]) {
      const { payload } = await env.run({ file_path: path, dry_run, plan_handle });
      ({ plan_handle } = payload);
      if (name === "statement.csv") expect(payload.pending_duplicate_journal_ids).toEqual([9001]);
      else expect(payload).toMatchObject({ category: "lightyear_start_missing" });
      expect(payload.next_actions).toBeUndefined();
    }
    expect(env.create).toHaveBeenCalledOnce();
  });

  it("review wpc 4: income dated up to the start line is left alone, booked or not", async () => {
    // Books and pool aligned at €95 (opening 100 USD / €95 on 2026-09-30). A new Sep 20 journal adding €80 would make
    // books €175 against a pool of €95, so it is refused; the Sep 18 one already booked keeps reporting as a duplicate.
    const start = poolOpening(10000, 9500, "1.0526315789", "2026-09-30");
    loadStatement([
      ["18/09/2026 10:00:00", "DD-TESTOLD001", "NVDA", "US67066G1040", "Dividend", "0", "USD", "0", "10.00", "0", "0", "10.00", "0"],
      ["20/09/2026 10:00:00", "DD-TESTPRE001", "NVDA", "US67066G1040", "Dividend", "0", "USD", "0", "100.00", "0", "0", "100.00", "0"],
    ]);
    const booked = { id: 4001, document_number: "LY:DD-TESTOLD001", effective_date: "2026-09-18", registered: true, is_deleted: false,
      postings: [{ accounts_id: 1120, type: "D", amount: 8 }, { accounts_id: 8330, type: "C", amount: 8 }] } as unknown as Journal;
    const env = setup({ start, journals: [booked], fetch: rateFetch([["2026-09-17", "1.25"], ["2026-09-18", "1.25"], ["2026-09-21", "1.25"]]) });
    const dry = await env.run({ dry_run: true });
    expect(dry.payload).toMatchObject({ total_distributions: 0, duplicates_skipped: 0 });
    await env.run({ dry_run: false, plan_handle: dry.payload.plan_handle });
    expect(env.create).not.toHaveBeenCalled();
    expect(factsOf("start")).toEqual([start]);
  });

  it("reopens a deleted dividend even with a later registered USD purchase", async () => {
    const buy = ["05/10/2026 10:00:00", "OR-TEST", "AMD", "US0079031078", "Buy", "1", "USD", "1", "1", "0", "0", "1", "0"];
    loadStatement([NVDA_DIVIDEND, buy]);
    const env = setup();
    const dry = await env.run({ dry_run: true });
    await env.run({ dry_run: false, plan_handle: dry.payload.plan_handle });
    env.journals[0]!.is_deleted = true;
    const postings = [{ accounts_id: 1550, type: "D" as const, amount: 0.89 }, { accounts_id: 1120, type: "C" as const, amount: 0.89 }];
    env.journals.push({ id: 9002, document_number: withDigest("LY:OR-20261005T100000-BUY-USD-AMD-1", "2026-10-05", postings, () => true), effective_date: "2026-10-05", postings, registered: true, is_deleted: false });
    const retry = await env.run({ dry_run: true });
    expect(retry.payload.results[0]).toMatchObject({ status: "would_create", net_eur: 1.16 });
    expect(env.create).toHaveBeenCalledOnce();
  });

  it("a missing valuation with an unfinished write holds all bookings until resolved", async () => {
    loadStatement([NVDA_DIVIDEND]);
    const date = "2026-09-30";
    const postings = [{ accounts_id: 1120, type: "D" as const, amount: 0.54 }, { accounts_id: 8500, type: "C" as const, amount: 0.54 }];
    const number = withDigest("LY-FX:TESTACCT1:USD:2026-09-30", date, postings, () => true);
    const journal: Journal = { id: 5, document_number: number, effective_date: date, registered: false, is_deleted: false, postings };
    const env = setup({ start: poolOpening(10000, 8897, "1.124", "2026-09-29"), journals: [journal] });
    accountFacts.upsert([{ ...opening, kind: "valuation", day: date, has_journal: true }]);
    const preview = () => env.run({ dry_run: true });
    const before = await preview();
    expect(before.payload.results[0]?.status).toBe("would_create");
    journal.is_deleted = true;
    beginWrite(opening, number, date);
    for (const result of [await preview(), await preview(), await env.run({ dry_run: false, plan_handle: before.payload.plan_handle }), await env.run({ dry_run: false })]) {
      expect(result.payload).toMatchObject({ category: "lightyear_write_unfinished" });
      expect(result.result.content[0]!.text).toContain(number);
    }
    expect(env.create).not.toHaveBeenCalled();
    expect(factsOf("unfinished")).toHaveLength(1);
    expect(factsOf("valuation")).toHaveLength(1);
  });

  it("review wpc 7: 3.13 USD at 1.0016 is €3.13 (exact 3.125 rounds half-up), not the float €3.12", async () => {
    loadStatement([["02/10/2026 10:00:00", "DD-TESTHALF01", "NVDA", "US67066G1040", "Dividend", "0", "USD", "0", "3.13", "0", "0", "3.13", "0"]]);
    const env = setup({ fetch: rateFetch([["2026-10-02", "1.0016"], ["2026-10-05", "1.0016"]]) });
    const dry = await env.run({ dry_run: true });
    expect(dry.payload.results[0]).toMatchObject({ gross_eur: 3.13, net_eur: 3.13 });
    await env.run({ dry_run: false, plan_handle: dry.payload.plan_handle });
    expect(env.created[0]!.postings).toContainEqual({ accounts_id: 1120, type: "D", amount: 3.13 });
  });

  it("review wpc 8: handle-free execute with USD income is refused before any ECB read", async () => {
    loadStatement([NVDA_DIVIDEND]);
    const env = setup();
    const exec = await env.run({ dry_run: false });
    expect(exec.result.isError).toBe(true);
    expect(exec.result.content[0]!.text).toContain("plan_handle_required");
    expect(env.fetch).not.toHaveBeenCalled();
    expect(env.create).not.toHaveBeenCalled();
  });

  it("a lightyear_account that contradicts the file name is refused", async () => {
    loadStatement([NVDA_DIVIDEND]);
    const env = setup();
    const dry = await env.run({ lightyear_account: "OTHERACCT", dry_run: true });
    expect(dry.result.isError).toBe(true);
    expect(dry.result.content[0]!.text).toContain("does not match");
  });

  it("review wpc 1: a later purchase entered after the preview keeps its ledger EUR when late income is booked", async () => {
    loadStatement([["01/10/2026 10:00:00", "DD-TESTBACK01", "NVDA", "US67066G1040", "Dividend", "0", "USD", "0", "100.00", "0", "0", "100.00", "0"],
      ["20/10/2026 12:00:00", "OR-TESTA20", "AMD", "US0079031078", "Buy", "1", "USD", "50", "50", "0", "0", "50", "0"]]);
    const env = setup({ start: poolOpening(10000, 9000, "1.111111", "2026-09-30"), fetch: rateFetch([["2026-10-01", "1.25"], ["2026-10-20", "1.25"]]) });
    const dry = await env.run({ dry_run: true });
    expect(dry.payload.results[0]).toMatchObject({ net_eur: 80 });
    const postings = [{ accounts_id: 1550, type: "D" as const, amount: 45 }, { accounts_id: 1120, type: "C" as const, amount: 45 }];
    env.journals.push({ id: 7001, effective_date: "2026-10-20", registered: true, is_deleted: false, postings, document_number: withDigest("LY:OR-20261020T120000-BUY-USD-AMD-1", "2026-10-20", postings, () => true) });
    const stale = await env.run({ dry_run: false, plan_handle: dry.payload.plan_handle });
    expect(stale.payload).toMatchObject({ category: "plan_drift", mutation_occurred: false });
    expect(env.create).not.toHaveBeenCalled();
    const fresh = await env.run({ dry_run: true });
    const exec = await env.run({ dry_run: false, plan_handle: fresh.payload.plan_handle });
    expect(exec.payload.results[0]).toMatchObject({ status: "created", net_eur: 80 });
    expect(exec.payload.warnings?.join(" ")).toMatch(/7001.*45\.00.*42\.50/);
    expect(env.create).toHaveBeenCalledOnce();
    expect(savedMovements(opening).size).toBe(2);
  });
});
