import { refOf, bookedIncome } from "../__fixtures__/lightyear-pool-view.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { lightyearStatementCsv, parseLightyearRowsForTest } from "../__fixtures__/lightyear-rows.js";
import {
  POOL_STATEMENT_PATH,
  poolOpening,
  poolJournal,
  setupPoolTool,
} from "../__fixtures__/lightyear-pool-harness.js";
import { statementPool } from "../lightyear/statement-events.js";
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

let statementRows: string[][];
function load(rows: string[][]): void {
  statementRows = rows;
  mockedReadFileCapped.mockResolvedValue(Buffer.from(lightyearStatementCsv(rows), "utf8"));
}

/** Pool roles keyed by reference + currency (stable under row shuffles); asserts one role per USD row. */
function roles(rows: string[][]): Map<string, string> {
  const parsed = parseLightyearRowsForTest(rows);
  const { events } = statementPool(parsed);
  const usdRows = parsed.filter(row => row.ccy === "USD");
  expect(events.map(event => event.row_index).sort((a, b) => a - b)).toEqual(usdRows.map(row => row.row_index));
  return new Map(events.map(event => [event.ref, event.role]));
}

function tradesTool(options: Parameters<typeof setupPoolTool>[2] = {}) {
  return setupPoolTool<LightyearTradesPayload>("book_lightyear_trades", { reporting_method: "efs_fair_value", investment_account: 1550, broker_account: 1120 }, options);
}

function reviewCode(payload: LightyearTradesPayload, reference: string): string | undefined {
  const text = (payload.warnings ?? []).find(warning => warning.includes(refOf(statementRows, reference)));
  return text ? /FX review \[([a-z_]+)\]/.exec(text)?.[1] : undefined;
}

const buy = (ts: string, ref: string, gross: string, fee = "0"): string[] =>
  [ts, ref, "AMD", "US0079031078", "Buy", "1", "USD", (Number(gross) - Number(fee)).toFixed(2), gross, "0", fee, (Number(gross) - Number(fee)).toFixed(2), "0"];
const sell = (ts: string, ref: string, gross: string, fee: string): string[] =>
  [ts, ref, "AMD", "US0079031078", "Sell", "1", "USD", gross, gross, "0", fee, (Number(gross) - Number(fee)).toFixed(2), "0"];
/** EUR→USD conversion: EUR leg −eurGross (fee on the EUR leg), USD leg +usd. */
const convIn = (ts: string, ref: string, usd: string, eurGross: string, eurFee = "0"): string[][] => {
  const eurNet = (Number(eurGross) - Number(eurFee)).toFixed(2);
  return [
    [ts, ref, "", "", "Conversion", "0", "EUR", "0", `-${eurGross}`, String(Number(usd) / Number(eurNet)), eurFee, `-${eurNet}`, "0"],
    [ts, ref, "", "", "Conversion", "0", "USD", "0", usd, String(Number(eurNet) / Number(usd)), "0", usd, "0"],
  ];
};
/** USD→EUR conversion: USD leg −usdGross (fee on the USD leg), EUR leg +eur. */
const convOut = (ts: string, ref: string, usdGross: string, usdFee: string, eur: string): string[][] => {
  const usdNet = (Number(usdGross) - Number(usdFee)).toFixed(2);
  return [
    [ts, ref, "", "", "Conversion", "0", "USD", "0", `-${usdGross}`, String(Number(eur) / Number(usdNet)), usdFee, `-${usdNet}`, "0"],
    [ts, ref, "", "", "Conversion", "0", "EUR", "0", eur, String(Number(usdNet) / Number(eur)), "0", eur, "0"],
  ];
};
const fundSell = (ts: string, ref: string, usd: string, price = "1", fee = "0"): string[] =>
  [ts, ref, "ICSUSSDP", "IE00B44QSF52", "Sell", usd, "USD", price, usd, "0", fee, (Number(usd) - Number(fee)).toFixed(2), "0"];

describe("USD pool roles: every USD row has one, from its own type", () => {
  beforeEach(() => {
    mockedResolveFileInput.mockResolvedValue({ path: POOL_STATEMENT_PATH });
    mockedReadFileCapped.mockReset();
  });

  it("D2: a fund sell never consumes a USD→EUR conversion — the conversion is conversion_out, the sell a sweep", () => {
    const rows = [fundSell("12/04/2026 20:34:12", "OR-TESTD2SW", "200.18"), ...convOut("12/04/2026 20:35:07", "CN-TESTD2", "200.18", "0.70", "170.12")];
    expect(roles(rows)).toEqual(new Map([["OR-TESTD2SW", "sweep"], ["CN-TESTD2", "conversion_out"]]));
  });

  it("roles depend neither on the order of the rows nor on amounts and times close by", () => {
    const rows = [
      buy("08/06/2026 14:29:35", "OR-TESTPRM01", "114.96", "0.11"), buy("08/06/2026 14:29:40", "OR-TESTPRM02", "114.95", "0.11"),
      ...convIn("08/06/2026 14:29:35", "CN-TESTPRM01", "114.96", "100.00", "0.35"),
      sell("22/04/2026 13:40:58", "OR-TESTPRM10", "100.00", "0.10"), sell("22/04/2026 16:39:20", "OR-TESTPRM11", "100.00", "0.10"),
      ...convOut("22/04/2026 13:41:27", "CN-TESTPRM10", "99.90", "0", "85.00"),
      fundSell("12/04/2026 20:34:12", "OR-TESTPRM12", "200.18"), ...convOut("12/04/2026 20:35:07", "CN-TESTPRM12", "200.18", "0.70", "170.12"),
      ["12/06/2026 10:00:00", "DD-TESTPRM13", "AMD", "US0079031078", "Dividend", "0", "USD", "0", "0.70", "0", "0", "0.60", "0.10"],
    ];
    const expected = { "OR-TESTPRM01": "buy_relief", "OR-TESTPRM02": "buy_relief", "CN-TESTPRM01": "conversion_in", "OR-TESTPRM10": "sell_in", "OR-TESTPRM11": "sell_in",
      "CN-TESTPRM10": "conversion_out", "OR-TESTPRM12": "sweep", "CN-TESTPRM12": "conversion_out", "DD-TESTPRM13": "distribution_in" };
    let seed = 99;
    const random = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    for (let i = 0; i < 50; i++) {
      const shuffled = rows.map(row => ({ row, key: random() })).sort((a, b) => a.key - b.key).map(entry => entry.row);
      expect(Object.fromEntries(roles(shuffled))).toEqual(expected);
    }
  });

  it("USD deposit / withdrawal and a conversion without a EUR leg are unsupported", () => {
    expect(roles([
      ["01/05/2026 10:00:00", "DT-TESTDEP", "", "", "Deposit", "0", "USD", "0", "10.00", "0", "0", "10.00", "0"],
      ["02/05/2026 10:00:00", "WL-TESTWDR", "", "", "Withdrawal", "0", "USD", "0", "-10.00", "0", "0", "-10.00", "0"],
      ["03/05/2026 10:00:00", "CN-TESTGBP", "", "", "Conversion", "0", "USD", "0", "10.00", "1.25", "0", "10.00", "0"],
      ["03/05/2026 10:00:00", "CN-TESTGBP", "", "", "Conversion", "0", "GBP", "0", "-8.00", "0.8", "0", "-8.00", "0"],
      ["04/05/2026 10:00:00", "IN-TESTINT", "", "", "Interest", "0", "USD", "0", "0.05", "0", "0", "0.05", "0"],
    ])).toEqual(new Map([["DT-TESTDEP", "unsupported"], ["WL-TESTWDR", "unsupported"], ["CN-TESTGBP", "unsupported"], ["IN-TESTINT", "distribution_in"]]));
  });

  it("an unplaceable USD row (25:00:00, date-only, empty) blocks the pool: no €90 relief", async () => {
    for (const date of ["01/10/2026 25:00:00", "01/10/2026", ""]) {
      const rows = [
        [date, "WL-TESTUNPL", "", "", "Withdrawal", "0", "USD", "0", "-50.00", "0", "0", "-50.00", "0"],
        fundSell("19/10/2026 14:43:15", "OR-TESTUNSW", "100.00"),
        buy("19/10/2026 14:43:49", "OR-TESTUNBY", "100.00"),
      ];
      expect(roles(rows).get("WL-TESTUNPL")).toBe("unplaceable");
      load(rows);
      const env = tradesTool({ pool: [poolOpening(10000, 9000, "1.1111111111")] });
      const dry = await env.run({ dry_run: true });
      expect(reviewCode(dry.payload, "OR-TESTUNBY")).toBe("usd_pool_prerequisite_failed");
      expect(dry.payload.results[0]!.skip_reason).toContain("unknown time");
      expect(dry.payload.results[0]!.skip_reason).toMatch(date ? /WL-TESTUNPL[^]*does not give a unique movement key[^]*Check its time/ : /WL-TESTUNPL[^]*no valid date and time/);
      expect(dry.payload.created).toBe(0);
    }
  });

  it("what arrives in a second comes before what leaves in it", async () => {
    const dividend = ["19/10/2026 14:43:49", "DD-TESTMIX", "AMD", "US0079031078", "Dividend", "0", "USD", "0", "100.00", "0", "0", "100.00", "0"];
    const pool = [poolOpening(10000, 9000, "1.1111111111")];
    // 200 USD at EUR 170 in the second of the purchase, whether it comes with the dividend or one second later.
    for (const second of ["49", "50"]) {
      load([dividend, buy(`19/10/2026 14:43:${second}`, "OR-TESTMXBY1", "50.00"), buy("20/10/2026 10:00:10", "OR-TESTMXBY2", "10.00")]);
      const dry = await tradesTool({ pool, journals: [bookedIncome([dividend], 601, "DD-TESTMIX", 8000, 8330)] }).run({ dry_run: true });
      expect(dry.payload.results.map(row => row.pool?.relief_eur)).toEqual([42.5, 8.5]);
    }
  });

  it("an ICSUSSDP row priced 1.0001 or with a fee inside the interval is usd_pool_fund_price_not_stable at validation", async () => {
    for (const [price, fee] of [["1.0001", "0"], ["1", "0.01"]] as const) {
      load([fundSell("19/10/2026 14:43:15", "OR-TESTPRSW", "100.00", price, fee), buy("19/10/2026 14:43:49", "OR-TESTPRBY", fee === "0" ? "100.00" : "99.99")]);
      const dry = await tradesTool({ pool: [poolOpening(10000, 9000, "1.1111111111")] }).run({ dry_run: true });
      expect(reviewCode(dry.payload, "OR-TESTPRBY")).toBe("usd_pool_prerequisite_failed");
      expect(dry.payload.results[0]!.skip_reason).toContain("not priced at exactly 1.00");
    }
  });

  it("D2 visible: a fund-paid buy after a USD→EUR conversion is valued from the balance that conversion leaves, never the stale one", async () => {
    load([
      ...convOut("12/10/2026 20:35:07", "CN-TESTD2V", "50.00", "0.18", "42.50"),
      fundSell("19/10/2026 14:43:15", "OR-TESTD2VSW", "20.00"),
      buy("19/10/2026 14:43:49", "OR-TESTD2VBY", "20.00"),
    ]);
    // Opening 100 USD / €90; the conversion (booked by the same plan, Q4) relieves 50 USD / €45, so the 20 USD buy
    // relieves 20 × 45 / 50 = €18.00 (not 20 × 90 / 100 from the stale balance — the same here — nor a guess).
    const dry = await tradesTool({ pool: [poolOpening(10000, 9000, "1.1111111111")] }).run({ dry_run: true });
    expect(dry.payload.results.find(row => String(row.reference).includes(refOf(statementRows, "CN-TESTD2V")))).toMatchObject({ status: "would_create", pool: { kind: "conversion_out", relief_eur: 45 } });
    expect(dry.payload.results.find(row => String(row.reference).includes(refOf(statementRows, "OR-TESTD2VBY")))).toMatchObject({ status: "would_create", pool: { relief_eur: 18 } });
    // Booked by hand, the pool does not hold it, so nothing after it can be valued.
    const outside = await tradesTool({
      pool: [poolOpening(10000, 9000, "1.1111111111")],
      journals: [{ id: 801, document_number: "LY:CN-TESTD2V", effective_date: "2026-10-12", registered: true, is_deleted: false, postings: poolJournal(801, "CN-TESTD2V", 250).postings! }],
    }).run({ dry_run: true });
    expect(outside.payload.results.find(row => String(row.reference).includes(refOf(statementRows, "OR-TESTD2VBY")))).toMatchObject({ status: "skipped" });
    expect(outside.payload.needs_decision).toMatchObject([{ journal_id: 801 }]);
  });

  it("the summaries value USD trades at the ECB rate of their day, as the bookings do", async () => {
    load([buy("19/10/2026 10:00:25", "OR-TESTXT01", "100.00", "2.00"), ...convIn("19/10/2026 10:00:20", "CN-TESTXT01", "150.00", "90.00"), sell("20/10/2026 10:00:00", "OR-TESTXT02", "50.00", "1.00")]);
    const booked = await tradesTool({ pool: [poolOpening(10000, 9000, "1.1111111111")] }).run({ dry_run: true });
    const parse = await setupPoolTool<{ warnings?: string[]; trades?: { by_ticker: unknown } }>("parse_lightyear_statement", {}).run();
    const portfolio = await setupPoolTool<{ review_required?: unknown[]; booked_basis?: Array<{ eur_amount: number }> }>("lightyear_portfolio_summary", {}).run();
    // 1.1225 USD/EUR: 98 USD bought is EUR 87.31, 50 USD sold EUR 44.54.
expect(booked.payload.results.find(row => row.type === "Buy")!.eur_amount).toBe(89.09);
    expect(parse.payload.trades!.by_ticker).toEqual({ AMD: { buys: 1, sells: 1, total_invested_eur: 87.31, total_sold_eur: 44.54 } });
    expect(portfolio.payload.booked_basis!.map(row => row.eur_amount)).toEqual([89.09, 43.65]);
    expect([parse.payload.warnings, portfolio.payload.review_required]).toEqual([undefined, []]);
  });
});
