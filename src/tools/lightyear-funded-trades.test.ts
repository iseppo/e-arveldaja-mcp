import { beforeEach, describe, expect, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { poolOpening, poolJournal, rateFetch, ecbResponse, setupPoolTool, type FetchMock } from "../__fixtures__/lightyear-pool-harness.js";
import { refOf, poolEnd, savedRun, bookedIncome } from "../__fixtures__/lightyear-pool-view.js";
import { factsOf } from "../lightyear/account-facts.js";
import { baseNumber } from "../lightyear/numbers.js";
import { movementStore } from "../lightyear/movement-list.js";
import type { Journal } from "../types/api.js";
import type { LightyearTradesPayload } from "./lightyear-investments.js";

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
// Synthetic NVDA-shaped funded buy (plan worked example, fake references).
const FUNDING_SELL = ["19/10/2026 14:43:15", "OR-TESTSWEEP1", "ICSUSSDP", "IE00B44QSF52", "Sell", "9.05", "USD", "1", "9.05", "0", "0", "9.05", "0"];
const CONVERSION = [
  ["19/10/2026 14:43:48", "CN-TESTFUND1", "", "", "Conversion", "0", "EUR", "0", "-349.91", "1.121196", "1.22", "-348.69", "0"],
  ["19/10/2026 14:43:48", "CN-TESTFUND1", "", "", "Conversion", "0", "USD", "0", "390.95", "0.891904", "0", "390.95", "0"],
];
const FUNDED_BUY = ["19/10/2026 14:43:49", "OR-TESTBUY001", "NVDA", "US67066G1040", "Buy", "2", "USD", "199.80", "400.00", "0", "0.40", "399.60", "0"];
const DISTRIBUTIONS = [
  ["01/10/2026 10:00:00", "IN-TESTFUND01", "ICSUSSDP", "IE00B44QSF52", "Distribution", "0", "USD", "0", "8.06", "0", "0.31", "7.75", "0"],
  ["02/10/2026 10:00:00", "DD-TESTNVDA01", "NVDA", "US67066G1040", "Dividend", "0", "USD", "0", "1.53", "0", "0", "1.30", "0.23"],
];
const EUR_BUY = ["20/10/2026 10:00:00", "OR-TESTEURBUY", "VWCE", "IE00BK5BQT80", "Buy", "1", "EUR", "100", "100.00", "1", "0", "100.00", "0"];

function statement(rows: string[][]): string {
  return `${HEADER}\n${rows.map(row => row.map(value => `"${value}"`).join(",")).join("\n")}\n`;
}

const opening = (usd: number, eur: number, rate: string) => poolOpening(usd, eur, rate, "2026-09-30");
const WORKED_JOURNALS = [bookedIncome(DISTRIBUTIONS, 501, "IN-TESTFUND01", 686), bookedIncome(DISTRIBUTIONS, 502, "DD-TESTNVDA01", 116)];

function setup(options: Parameters<typeof setupPoolTool>[2] = {}) {
  return setupPoolTool<LightyearTradesPayload>("book_lightyear_trades", {
    file_path: STATEMENT_PATH, investment_account: 1550, broker_account: 1120, statement_exported_on: "2026-11-10", reporting_method: "efs_fair_value",
  }, { pool: [opening(10000, 8900, "1.1236")], ...options });
}

let statementRows: string[][];
function loadStatement(rows: string[][]): void {
  statementRows = rows;
  mockedReadFileCapped.mockResolvedValue(Buffer.from(statement(rows), "utf8"));
}

function resultFor(payload: LightyearTradesPayload, reference: string) {
  return payload.results.find(row => String(row.reference).includes(refOf(statementRows, reference)));
}

function reviewCode(payload: LightyearTradesPayload, reference: string): string | undefined {
  const text = (payload.warnings ?? []).find(warning => warning.includes(refOf(statementRows, reference)));
  return text ? /FX review \[([a-z_]+)\]/.exec(text)?.[1] : undefined;
}

describe("book_lightyear_trades — buys paid from the USD pool", () => {
  beforeEach(() => {
    mockedResolveFileInput.mockResolvedValue({ path: STATEMENT_PATH });
    mockedReadFileCapped.mockReset();
  });

  it("books the worked example to the cent and commits the buy_relief event", async () => {
    loadStatement([...DISTRIBUTIONS, FUNDING_SELL, ...CONVERSION, FUNDED_BUY, EUR_BUY]);
    const env = setup({ journals: WORKED_JOURNALS });
    const { dry, exec } = await env.book();
    const row = resultFor(dry.payload, "OR-TESTBUY001")!;
    // 109.05 USD at EUR 97.02 and the conversion's 390.95 USD at 348.69: 400 of 500 USD carry 356.57. ECB: 400 / 1.1225 = 356.35.
    expect(row).toMatchObject({ status: "would_create", eur_amount: 356.35, fx_result: { account: 8500, amount: 0.22, kind: "loss" } });
    expect(row.pool).toMatchObject({ kind: "buy_relief", conversion_reference: null, pool_usd: -400, pool_eur: -356.57, pool_ecb_eur: 356.35, relief_eur: 356.57, ecb: { rate: "1.1225", rate_date: "2026-10-19" }, fx_rate_text: "1.1225 USD/EUR ECB 2026-10-19" });
    expect(exec.result.isError).toBeFalsy();
    const funded = env.created.find(journal => baseNumber(journal.document_number!) === "LY:" + refOf(statementRows, "OR-TESTBUY001"))!;
    expect(funded.postings).toEqual([
      { accounts_id: 1550, type: "D", amount: 355.99 },
      { accounts_id: 8335, type: "D", amount: 0.36 },
      { accounts_id: 8500, type: "D", amount: 0.22 },
      { accounts_id: 1120, type: "C", amount: 356.57 },
    ]);
    // The conversion has its own entry, for its fee only: its EUR stays on the broker account, now as USD.
    expect(env.created.find(journal => baseNumber(journal.document_number!) === "LY:" + refOf(statementRows, "CN-TESTFUND1"))!.postings).toEqual([
      { accounts_id: 8335, type: "D", amount: 1.22 },
      { accounts_id: 1120, type: "C", amount: 1.22 },
    ]);
    // The EUR buy in the same file is unaffected.
    expect(env.created.find(journal => baseNumber(journal.document_number!) === "LY:" + refOf(statementRows, "OR-TESTEURBUY"))!.postings).toEqual([
      { accounts_id: 1550, type: "D", amount: 100 },
      { accounts_id: 1120, type: "C", amount: 100 },
    ]);
    const replay = await savedRun(env);
    expect(replay.coverage.of(refOf(statementRows, "OR-TESTBUY001"))).toMatchObject({ state: "booked", ids: [9002] });
    expect(await poolEnd(env)).toEqual({ usd: 10000, eur: 8914 });
    expect(env.fetch).toHaveBeenCalledTimes(1);
  });

  it("a 100 % pool-funded buy (no conversion) books D investment / ±8500 / C broker relief", async () => {
    loadStatement([
      ["19/10/2026 14:43:15", "OR-TESTSWEEP2", "ICSUSSDP", "IE00B44QSF52", "Sell", "9.05", "USD", "1", "9.05", "0", "0", "9.05", "0"],
      ["19/10/2026 14:43:49", "OR-TESTBUY002", "NVDA", "US67066G1040", "Buy", "0.05", "USD", "181", "9.05", "0", "0", "9.05", "0"],
    ]);
    const env = setup({ pool: [opening(10000, 8900, "1.1236")] });
    await env.book();
    expect(env.created[0]!.postings).toEqual([
      { accounts_id: 1550, type: "D", amount: 8.06 },
      { accounts_id: 8500, type: "C", amount: 0.01 },
      { accounts_id: 1120, type: "C", amount: 8.05 },
    ]);
  });

  it("relieving the whole pool closes it exactly", async () => {
    loadStatement([
      ["19/10/2026 14:43:15", "OR-TESTSWEEP3", "ICSUSSDP", "IE00B44QSF52", "Sell", "100", "USD", "1", "100.00", "0", "0", "100.00", "0"],
      ["19/10/2026 14:43:49", "OR-TESTBUY003", "NVDA", "US67066G1040", "Buy", "0.5", "USD", "200", "100.00", "0", "0", "100.00", "0"],
    ]);
    const env = setup({ pool: [opening(10000, 8900, "1.1236")] });
    await env.book();
    expect(await poolEnd(env)).toEqual({ usd: 0, eur: 0 });
    expect(env.created[0]!.postings).toContainEqual({ accounts_id: 1120, type: "C", amount: 89 });
  });

  it("the fund sweep's timing does not matter: a sweep 61 s away gives the same relief", async () => {
    loadStatement([...DISTRIBUTIONS, ["19/10/2026 14:42:48", ...FUNDING_SELL.slice(1)], ...CONVERSION, FUNDED_BUY]);
    const dry = await setup({ journals: WORKED_JOURNALS }).run({ dry_run: true });
    expect(resultFor(dry.payload, "OR-TESTBUY001")).toMatchObject({ status: "would_create", pool: { pool_usd: -400, relief_eur: 356.57 } });
  });

  it("the whole purchase leaves the pool, whatever conversions and sweeps are near it", async () => {
    const second = CONVERSION.map(row => ["19/10/2026 14:43:47", "CN-TESTFUND2", ...row.slice(2)]);
    const buy = ["19/10/2026 14:43:49", "OR-TESTBUY001", "NVDA", "US67066G1040", "Buy", "2", "USD", "204.80", "410.00", "0", "0.40", "409.60", "0"];
    const sameSecond = second.map(row => [CONVERSION[0]![0]!, ...row.slice(1)]);
    loadStatement([...DISTRIBUTIONS, FUNDING_SELL, ...CONVERSION, ...sameSecond, buy]);
    expect(resultFor((await setup({ journals: WORKED_JOURNALS }).run()).payload, "OR-TESTBUY001")).toMatchObject({ status: "skipped" });
    // One conversion: 410 of 500 USD at 445.71. Two: 410 of 890.95 USD at 794.40.
    for (const [conversions, relief_eur] of [[CONVERSION, 365.48], [[...CONVERSION, ...second], 365.57]] as const) {
      loadStatement([...DISTRIBUTIONS, FUNDING_SELL, ...conversions, buy]);
      const dry = await setup({ journals: WORKED_JOURNALS }).run({ dry_run: true });
      expect(resultFor(dry.payload, "OR-TESTBUY001")).toMatchObject({ status: "would_create", pool: { pool_usd: -410, relief_eur } });
    }
  });

  it("skip_tickers none changes nothing for the cash fund: it is part of the kept USD", async () => {
    loadStatement([...DISTRIBUTIONS, FUNDING_SELL, ...CONVERSION, FUNDED_BUY]);
    const env = setup({ journals: WORKED_JOURNALS }), dry = await env.run({ dry_run: true, skip_tickers: "none" });
    expect(resultFor(dry.payload, "OR-TESTBUY001")).toMatchObject({ status: "would_create", pool: { relief_eur: 356.57 } });
    expect(resultFor(dry.payload, "OR-TESTSWEEP1")).toBeUndefined();
  });

  it("no confirmed start → lightyear_start_missing, nothing guessed", async () => {
    loadStatement([FUNDING_SELL, ...CONVERSION, FUNDED_BUY]);
    const env = setup({ pool: [] }), dry = await env.run({ dry_run: true });
    expect(dry.payload).toMatchObject({ category: "lightyear_start_missing" });
    expect(env.create).not.toHaveBeenCalled();
  });

  it("no needs_decision once the opening exists", async () => {
    loadStatement([...DISTRIBUTIONS, FUNDING_SELL, ...CONVERSION, FUNDED_BUY]);
    const dry = await setup({ journals: WORKED_JOURNALS }).run({ dry_run: true });
    expect(dry.payload.needs_decision).toBeUndefined();
  });

  it("ECB failure → ecb_rate_unavailable", async () => {
    loadStatement([...DISTRIBUTIONS, FUNDING_SELL, ...CONVERSION, FUNDED_BUY]);
    const dry = await setup({ journals: WORKED_JOURNALS, fetch: vi.fn(async () => ecbResponse("", 503)) as FetchMock }).run({ dry_run: true });
    expect(reviewCode(dry.payload, "OR-TESTBUY001")).toBe("ecb_rate_unavailable");
  });

  const oneDollarBuy = (n: number): string[][] => [
    [`2${n}/10/2026 10:00:00`, `OR-TESTSW${n}`, "ICSUSSDP", "IE00B44QSF52", "Sell", "1", "USD", "1", "1.00", "0", "0", "1.00", "0"],
    [`2${n}/10/2026 10:00:10`, `OR-TESTB${n}`, "NVDA", "US67066G1040", "Buy", "0.005", "USD", "200", "1.00", "0", "0", "1.00", "0"],
  ];

  it("three 1.00 USD buys from a 3.00 USD / 1.00 EUR pool relieve 0.33, 0.34, 0.33", async () => {
    loadStatement([...oneDollarBuy(1), ...oneDollarBuy(2), ...oneDollarBuy(3)]);
    const env = setup({ pool: [opening(300, 100, "3")] });
    const { dry } = await env.book();
    expect([1, 2, 3].map(n => resultFor(dry.payload, `OR-TESTB${n}`)!.pool!.relief_eur)).toEqual([0.33, 0.34, 0.33]);
    expect(env.created.map(journal => -Math.round(journal.postings!.find(line => line.accounts_id === 1120)!.amount * 100))).toEqual([-33, -34, -33]);
  });

  it("two 100.00 USD buys against a 100.00 USD pool: the first books, the second is usd_pool_insufficient", async () => {
    const hundred = (n: number): string[][] => [
      [`2${n}/10/2026 10:00:00`, `OR-TESTSW${n}`, "ICSUSSDP", "IE00B44QSF52", "Sell", "100", "USD", "1", "100.00", "0", "0", "100.00", "0"],
      [`2${n}/10/2026 10:00:10`, `OR-TESTB${n}`, "NVDA", "US67066G1040", "Buy", "0.5", "USD", "200", "100.00", "0", "0", "100.00", "0"],
    ];
    loadStatement([...hundred(1), ...hundred(2)]);
    const dry = await setup({ pool: [opening(10000, 8900, "1.1236")] }).run({ dry_run: true });
    expect(resultFor(dry.payload, "OR-TESTB1")).toMatchObject({ status: "would_create" });
    expect(reviewCode(dry.payload, "OR-TESTB2")).toBe("usd_pool_insufficient");
  });

  it("the first buy's ECB failure makes later pool buys usd_pool_prerequisite_failed", async () => {
    loadStatement([...oneDollarBuy(1), ...oneDollarBuy(2)]);
    const fetch = vi.fn(async (url: string) => url.includes("startPeriod=2026-10-14") ? ecbResponse("", 503) : rateFetch()(url, { signal: new AbortController().signal })) as FetchMock;
    const dry = await setup({ pool: [opening(300, 100, "3"), { ...opening(300, 100, "3"), kind: "rate", day: "2026-10-22", rate_date: "2026-10-22" }], fetch }).run({ dry_run: true });
    expect(reviewCode(dry.payload, "OR-TESTB1")).toBe("ecb_rate_unavailable");
    expect(reviewCode(dry.payload, "OR-TESTB2")).toBe("usd_pool_prerequisite_failed");
  });

  it("an unbooked retained distribution before the buy holds the buy", async () => {
    loadStatement([...DISTRIBUTIONS, FUNDING_SELL, ...CONVERSION, FUNDED_BUY]);
    const dry = await setup({ pool: [opening(10000, 8900, "1.1236")] }).run({ dry_run: true });
    // The conversion has its own EUR value. Only the purchase depends on what came before.
    expect(reviewCode(dry.payload, "CN-TESTFUND1")).toBeUndefined();
    for (const ref of ["OR-TESTBUY001"]) {
      expect(reviewCode(dry.payload, ref)).toBe("usd_pool_prerequisite_failed");
      expect(resultFor(dry.payload, ref)!.skip_reason).toMatch(new RegExp(`first held row is[^]*LY:${refOf(statementRows, "IN-TESTFUND01")}[^]*2026-10-01`));
    }
  });

  it("an edited distribution needs an owner answer and holds the buy", async () => {
    loadStatement([...DISTRIBUTIONS, FUNDING_SELL, ...CONVERSION, FUNDED_BUY]);
    const edited = structuredClone(WORKED_JOURNALS);
    edited[0]!.postings![0]!.amount = 6;
    const dry = await setup({ journals: edited }).run({ dry_run: true });
    expect(reviewCode(dry.payload, "OR-TESTBUY001")).toBe("usd_pool_prerequisite_failed");
    expect(dry.payload.needs_decision).toMatchObject([{ journal_id: 501 }]);
  });

  it("does not infer an edited duplicate from a missing legacy event date", async () => {
    loadStatement(oneDollarBuy(1));
    const env = setup({ pool: [opening(300, 100, "3")] });
    await env.book();
    movementStore.replace([]);
    const { payload } = await env.run({ dry_run: true });
    expect(payload.duplicates_skipped).toBe(1);
    expect(payload.warnings?.join(" ") ?? "").not.toContain("accounting_data_transfer");
  });

  it("asks for an owner answer on a booked buy with an edited date", async () => {
    loadStatement(oneDollarBuy(1));
    const env = setup({ pool: [opening(300, 100, "3")] });
    await env.book();
    const journal = env.ledger.get(9001)!;
    journal.effective_date = "2026-10-22";
    const { dry } = await env.book();
    expect(dry.payload.skipped).toBe(1);
    expect(dry.payload.needs_decision).toMatchObject([{ journal_id: 9001 }]);
    expect(dry.payload.warnings?.join(" ")).not.toContain("create_journal");
    expect(env.create).toHaveBeenCalledOnce();
  });

  it("a buy whose journal was deleted is booked again when nothing was calculated from it", async () => {
    loadStatement(oneDollarBuy(1));
    const env = setup({ pool: [opening(300, 100, "3")] });
    await env.book();
    env.ledger.get(9001)!.is_deleted = true;
    const { dry } = await env.book();
    expect(resultFor(dry.payload, "OR-TESTB1")).toMatchObject({ status: "would_create" });
    expect(env.create).toHaveBeenCalledTimes(2);
    expect((await savedRun(env)).coverage.of(refOf(statementRows, "OR-TESTB1"))).toMatchObject({ state: "booked", ids: [9002] });
  });

  it("a pool event booked between dry run and execute → plan_drift, nothing created", async () => {
    loadStatement([FUNDING_SELL, ...CONVERSION, FUNDED_BUY]);
    const env = setup({ pool: [opening(10000, 8900, "1.1236")] });
    const dry = await env.run({ dry_run: true });
    env.ledger.set(503, { ...poolJournal(503, "DD-TESTLATE01", 89), effective_date: "2026-10-19" });
    const exec = await env.run({ dry_run: false, plan_handle: dry.payload.plan_handle });
    expect(exec.result.content[0]!.text).toContain("plan_drift");
    expect(env.create).not.toHaveBeenCalled();
  });

  it("execute succeeds from the frozen plan while the ECB source throws", async () => {
    loadStatement([FUNDING_SELL, ...CONVERSION, FUNDED_BUY]);
    const env = setup({ pool: [opening(10000, 8900, "1.1236")] });
    const dry = await env.run({ dry_run: true });
    env.fetch.mockImplementation(async () => { throw new Error("network must not be used at execute"); });
    env.ecbCache.clear();
    const fetches = env.fetch.mock.calls.length;
    const exec = await env.run({ dry_run: false, plan_handle: dry.payload.plan_handle });
    expect(exec.result.isError).toBeFalsy();
    expect(env.create).toHaveBeenCalledTimes(2);
    expect(env.fetch.mock.calls.length).toBe(fetches);
  });

  it("a definitive create rejection stops the later pool buys of the plan", async () => {
    loadStatement([...oneDollarBuy(1), ...oneDollarBuy(2)]);
    const env = setup({ pool: [opening(300, 100, "3")] });
    const dry = await env.run({ dry_run: true });
    const { HttpError } = await import("../http-client.js");
    env.create.mockImplementationOnce(async () => { throw new HttpError("rejected", 400, "POST", "/journals"); });
    const exec = await env.run({ dry_run: false, plan_handle: dry.payload.plan_handle });
    expect(env.create).toHaveBeenCalledTimes(1);
    expect(exec.payload.execution_report).toBeDefined();
    expect(factsOf("unfinished")).toEqual([]);
  });

  it("exact balanced cents on random conversion/fund splits", async () => {
    let seed = 12345;
    const random = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    for (let i = 0; i < 40; i++) {
      const grossCents = 1000 + Math.floor(random() * 99000);
      const poolCents = 1 + Math.floor(random() * Math.min(grossCents - 1, 9000));
      const convUsd = grossCents - poolCents;
      const convEur = Math.max(1, Math.round(convUsd / 1.13));
      const feeEur = Math.floor(random() * 300);
      const tradeFee = Math.floor(random() * 50);
      const cents = (value: number) => (value / 100).toFixed(2);
      loadStatement([
        ["19/10/2026 14:43:15", "OR-TESTSWR", "ICSUSSDP", "IE00B44QSF52", "Sell", cents(poolCents), "USD", "1", cents(poolCents), "0", "0", cents(poolCents), "0"],
        ["19/10/2026 14:43:48", "CN-TESTR" + i, "", "", "Conversion", "0", "EUR", "0", `-${cents(convEur + feeEur)}`, String(convUsd / convEur), cents(feeEur), `-${cents(convEur)}`, "0"],
        ["19/10/2026 14:43:48", "CN-TESTR" + i, "", "", "Conversion", "0", "USD", "0", cents(convUsd), String(convEur / convUsd), "0", cents(convUsd), "0"],
        ["19/10/2026 14:43:49", "OR-TESTBR" + i, "NVDA", "US67066G1040", "Buy", "1", "USD", cents(grossCents - tradeFee), cents(grossCents), "0", cents(tradeFee), cents(grossCents - tradeFee), "0"],
      ]);
      const env = setup({ pool: [opening(10000, 8900, "1.1236")] });
      const { dry } = await env.book();
      expect(resultFor(dry.payload, "OR-TESTBR" + i)).toMatchObject({ status: "would_create" });
      const postings = env.created[0]!.postings!;
      const signed = postings.reduce((sum, p) => sum + Math.round(p.amount * 100) * (p.type === "D" ? 1 : -1), 0);
      expect(signed).toBe(0);
      expect(postings.every(p => Number.isInteger(Math.round(p.amount * 100)) && Math.abs(p.amount * 100 - Math.round(p.amount * 100)) < 1e-6)).toBe(true);
    }
  });

  it("review wpc 3: a statement that does not reach back to the checkpoint is refused", async () => {
    // Opening 100 USD / €90 on 2026-09-30; an unlogged 100 USD / €80 distribution on Oct 1 sits outside a
    // shorter Oct 15–30 statement holding only a 100 USD fund-paid buy. Valued from the pool alone the buy
    // would relieve €90 (not €85) and book a €10 FX loss at ECB 1.25 (not €5): it must stay in review.
    const rows = [
      ["19/10/2026 14:43:15", "OR-TESTSWGAP", "ICSUSSDP", "IE00B44QSF52", "Sell", "100", "USD", "1", "100.00", "0", "0", "100.00", "0"],
      ["19/10/2026 14:43:49", "OR-TESTBUYGAP", "NVDA", "US67066G1040", "Buy", "0.5", "USD", "200", "100.00", "0", "0", "100.00", "0"],
    ];
    const short = "/tmp/AccountStatement-LY-TESTACCT1-2026-10-15_2026-10-30_en.csv";
    mockedResolveFileInput.mockResolvedValue({ path: short });
    loadStatement(rows);
    const env = setup({ pool: [opening(10000, 9000, "1.1111111111")], fetch: rateFetch("1.25") });
    const dry = await env.run({ file_path: short, dry_run: true });
    expect(dry.payload).toMatchObject({ category: "lightyear_reading_start" });
    // The full statement shows the unlogged distribution and blocks on it instead.
    mockedResolveFileInput.mockResolvedValue({ path: STATEMENT_PATH });
    loadStatement([["01/10/2026 10:00:00", "DD-TESTUNLOG", "NVDA", "US67066G1040", "Dividend", "0", "USD", "0", "100.00", "0", "0", "100.00", "0"], ...rows]);
    const full = await env.run({ dry_run: true });
    expect(resultFor(full.payload, "OR-TESTBUYGAP")!.skip_reason).toContain(refOf(statementRows, "DD-TESTUNLOG"));
    expect(env.create).not.toHaveBeenCalled();
  });

  const poolBuy = (day: string, n: string, usd: string): string[][] => [
    [`${day}/10/2026 10:00:00`, `OR-TESTSWP${n}`, "ICSUSSDP", "IE00B44QSF52", "Sell", usd, "USD", "1", usd, "0", "0", usd, "0"],
    [`${day}/10/2026 10:00:10`, `OR-TESTBUY${n}`, "NVDA", "US67066G1040", "Buy", String(Number(usd) / 200), "USD", "200", usd, "0", "0", usd, "0"],
  ];

  const MID1 = ["21/10/2026 10:00:00", "DD-TESTMID01", "NVDA", "US67066G1040", "Dividend", "0", "USD", "0", "100.00", "0", "0", "100.00", "0"];
  const MID2 = ["21/10/2026 10:00:00", "DD-TESTMID02", "NVDA", "US67066G1040", "Dividend", "0", "USD", "0", "100.00", "0", "0", "100.00", "0"];

  it("review wpc 5: a held earlier spend stops the later one instead of being assumed (€31.50 vs €34.75)", async () => {
    // Opening 100 USD / €89. The Oct 20 50 USD buy is held (its reference is booked on Oct 21: date mismatch);
    // a +100 USD / €50 distribution is logged on Oct 21; the Oct 22 buy spends 50 USD. Assuming the held buy
    // consumed €44.50 would relieve €31.50; the logged state (200 USD / €139) requires €34.75. It must not book €31.50.
    loadStatement([...poolBuy("20", "M1", "50.00"), MID1, ...poolBuy("22", "M2", "50.00")]);
    const mismatched = { ...poolJournal(701, "OR-TESTBUYM1", 4450), document_number: "OR-TESTBUYM1", effective_date: "2026-10-21" } as Journal;
    const env = setup({
      pool: [opening(10000, 8900, "1.1236")],
      journals: [bookedIncome([MID1], 601, "DD-TESTMID01", 5000), mismatched],
    });
    const dry = await env.run({ dry_run: true });
    expect(resultFor(dry.payload, "OR-TESTBUYM1")).toMatchObject({ status: "skipped", candidate_journal_ids: [701] });
    expect(resultFor(dry.payload, "OR-TESTBUYM2")).toMatchObject({ status: "skipped" });
    expect(resultFor(dry.payload, "OR-TESTBUYM2")!.pool).toBeUndefined();
    expect(resultFor(dry.payload, "OR-TESTBUYM2")!.candidate_journal_ids).toEqual([701]);
    expect(dry.payload.created).toBe(0);
  });

  it("review wpc 6: a relief read back as €44 instead of €45 stops the next pool purchase", async () => {
    // From 100 USD / €90: the 50 USD buy expects €45 relief; readback shows €44. The 25 USD buy would post €22.50
    // although the carrying value left would need €23 — it must not be created; the first journal id and intent are reported.
    loadStatement([...poolBuy("20", "R1", "50.00"), ...poolBuy("22", "R2", "25.00")]);
    const env = setup({ pool: [opening(10000, 9000, "1.1111111111")] });
    const dry = await env.run({ dry_run: true });
    expect(resultFor(dry.payload, "OR-TESTBUYR1")!.pool!.relief_eur).toBe(45);
    expect(resultFor(dry.payload, "OR-TESTBUYR2")!.pool!.relief_eur).toBe(22.5);
    const get = env.api.journals.get.getMockImplementation()!;
    env.api.journals.get.mockImplementation(async (id: number) => {
      const journal = await get(id);
      if (id !== 9001) return journal;
      return { ...journal, postings: journal.postings!.map(p => p.accounts_id === 1120 ? { ...p, amount: 44 } : p) };
    });
    const exec = await env.run({ dry_run: false, plan_handle: dry.payload.plan_handle });
    expect(env.create).toHaveBeenCalledTimes(1);
    expect(exec.payload.execution_report).toMatchObject({
      status: "partial_execution",
      stop_reason: { code: "lightyear_entry_unverified" },
      known_object_ids: [expect.objectContaining({ entity_id: 9001, outcome: "created" })],
    });
    expect(resultFor(exec.payload, "OR-TESTBUYR1")).toMatchObject({ journal_id: 9001 });
    expect(exec.payload.blocked_journal_ids).toEqual([9001]);
    expect(factsOf("unfinished")).toMatchObject([{ number: expect.stringContaining(refOf(statementRows, "OR-TESTBUYR1")) }]);
  });

  it("review wpc r2: a funded buy conflicting with a non-funded same-reference copy stops the later spend (€31.50/€8.50 vs €34.75/€5.25)", async () => {
    // Opening 100 USD / €89. The Oct 20 50 USD fund buy shares its reference with a €51 EUR row, so both are skipped;
    // +100 USD / €50 is logged Oct 21; the Oct 22 50 USD buy at ECB 1.25 must be held, not valued at €31.50 relief /
    // €8.50 FX gain (assuming the skipped buy); valued from the logged state it would be €34.75 / €5.25.
    loadStatement([
      ...poolBuy("20", "C1", "50.00"),
      ["20/10/2026 11:00:00", "OR-TESTBUYC1", "VWCE", "IE00BK5BQT80", "Buy", "0.51", "EUR", "100", "51.00", "1", "0", "51.00", "0"],
      MID2,
      ...poolBuy("22", "C2", "50.00"),
    ]);
    const env = setup({
      pool: [opening(10000, 8900, "1.1236")],
      journals: [bookedIncome([MID2], 602, "DD-TESTMID02", 5000)],
      fetch: rateFetch("1.25"),
    });
    const dry = await env.run({ dry_run: true });
    expect(dry.payload.results.filter(row => String(row.reference).includes("OR-TESTBUYC1")).every(row => row.status === "skipped"), JSON.stringify(dry.payload)).toBe(true);
    expect(resultFor(dry.payload, "OR-TESTBUYC2")).toMatchObject({ status: "skipped" });
    expect(resultFor(dry.payload, "OR-TESTBUYC2")!.pool).toBeUndefined();
    expect(reviewCode(dry.payload, "OR-TESTBUYC2")).toBe("usd_pool_prerequisite_failed");
    expect(dry.payload.created).toBe(0);
  });
});

describe("book_lightyear_trades — astra review 2026-11-04", () => {
  beforeEach(() => {
    mockedResolveFileInput.mockResolvedValue({ path: STATEMENT_PATH });
    mockedReadFileCapped.mockReset();
  });

  // A later 10 USD buy paid 100 % from the pool: it must not be valued past a held earlier spend.
  const LATER_BUY = ["21/10/2026 10:00:00", "OR-TESTLATER1", "NVDA", "US67066G1040", "Buy", "0.05", "USD", "200", "10.00", "0", "0", "10.00", "0"];

  it.each([
    ["-101.01", "1.005", "-100"],
    ["-101.005", "1.005", "-100"],
    ["-100.01", "0", "-100"],
  ])("holds inconsistent EUR funding (%s gross, %s fee, %s net) before downstream USD spending", async (gross, fee, net) => {
    loadStatement([
      ["19/10/2026 14:43:48", "CN-TESTFUND1", "", "", "Conversion", "0", "EUR", "0", gross, "1.25", fee, net, "0"],
      ["19/10/2026 14:43:48", "CN-TESTFUND1", "", "", "Conversion", "0", "USD", "0", "125", "0.8", "0", "125", "0"],
      LATER_BUY,
    ]);
    const env = setup({ pool: [opening(0, 0, "1")], fetch: rateFetch("1") });
    const { dry } = await env.book();
    expect(resultFor(dry.payload, "CN-TESTFUND1")).toMatchObject({ status: "skipped" });
    expect(resultFor(dry.payload, "OR-TESTLATER1")).toMatchObject({ status: "skipped" });
    expect(env.created).toHaveLength(0);
  });

  it("#1 a fee on the conversion's receiving USD leg never reaches the pool", async () => {
    // EUR 80 buys USD 101, of which 100 arrive: 79.21 of the EUR is in them, 0.79 is the fee.
    loadStatement([
      ["19/10/2026 14:43:48", "CN-TESTRCV01", "", "", "Conversion", "0", "EUR", "0", "-80.00", "1.25", "0", "-80.00", "0"],
      ["19/10/2026 14:43:48", "CN-TESTRCV01", "", "", "Conversion", "0", "USD", "0", "101.00", "0.8", "1.00", "100.00", "0"],
      ["19/10/2026 14:43:49", "OR-TESTRCVB1", "NVDA", "US67066G1040", "Buy", "1", "USD", "150", "150.00", "0", "0", "150.00", "0"],
      LATER_BUY,
    ]);
    const env = setup({ pool: [opening(10000, 10000, "1")], fetch: rateFetch("1") });
    await env.book();
    expect(env.created[0]!.postings).toEqual([{ accounts_id: 8335, type: "D", amount: 0.79 }, { accounts_id: 1120, type: "C", amount: 0.79 }]);
    // 150 of 200 USD at 179.21, then 10 of 50 at 44.80.
    expect(env.created.slice(1).map(row => row.postings!.find(line => line.accounts_id === 1120)?.amount)).toEqual([134.41, 8.96]);
    expect(await poolEnd(env)).toEqual({ usd: 4000, eur: 3584 });
  });

  it.each([["0"], ["-1"], ["10000000000000"]])("#2 a pool-funded buy with quantity %s is trade_amount_conflict and stops later pool spends", async quantity => {
    // Opening 100 USD / €100 at ECB 1; the 100 USD buy has no valid quantity, so it must not drain the pool (D 1550 €100 / C 1120 €100).
    loadStatement([
      ["19/10/2026 14:43:49", "OR-TESTQTY01", "NVDA", "US67066G1040", "Buy", quantity, "USD", "200", "100.00", "0", "0", "100.00", "0"],
      LATER_BUY,
    ]);
    const env = setup({ pool: [opening(10000, 10000, "1")], fetch: rateFetch("1") });
    const dry = await env.run({ dry_run: true });
    expect(reviewCode(dry.payload, "OR-TESTQTY01")).toBe("trade_amount_conflict");
    expect(resultFor(dry.payload, "OR-TESTQTY01")).toMatchObject({ status: "skipped" });
    expect(resultFor(dry.payload, "OR-TESTQTY01")!.pool).toBeUndefined();
    expect(reviewCode(dry.payload, "OR-TESTLATER1")).toBe("usd_pool_prerequisite_failed");
    expect(dry.payload.results.some(row => row.status === "would_create")).toBe(false);
    expect(factsOf("unfinished")).toEqual([]);
  });
});
