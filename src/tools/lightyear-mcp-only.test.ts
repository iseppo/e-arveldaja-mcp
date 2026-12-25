import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { resetAccountingRulesCache } from "../accounting-rules.js";
import { lightyearStatementCsv } from "../__fixtures__/lightyear-rows.js";
import { poolOpening, rateFetch, setupPoolTool, type PoolToolEnv } from "../__fixtures__/lightyear-pool-harness.js";
import { twinConversion, twinDeposit, twinIncome, twinOrder, twinPages, twinPlan, twinRows, type Twin } from "../__fixtures__/lightyear-twin.js";
import type { Journal } from "../types/api.js";
import type { LightyearDistributionsPayload, LightyearFxRevaluationPayload, LightyearTradesPayload } from "./lightyear-investments.js";

vi.mock("../bounded-read.js", async () => {
  const actual = await vi.importActual<typeof import("../bounded-read.js")>("../bounded-read.js");
  return { ...actual, readFileCapped: vi.fn() };
});
vi.mock("../file-validation.js", () => ({ resolveFileInput: vi.fn() }));
vi.mock("../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));

const TODAY = "2026-10-31";
const ORIGINAL_RULES_DIR = process.env.EARVELDAJA_RULES_DIR;
const files = new Map<string, string>();
const freshCompany = () => {
  process.env.EARVELDAJA_RULES_DIR = join(mkdtempSync(join(tmpdir(), "ly-mcp-only-")), "accounting-rules");
  resetAccountingRulesCache();
};
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(`${TODAY}T12:00:00Z`));
  freshCompany();
  files.clear();
  vi.mocked(resolveFileInput).mockImplementation(async (input: string) => ({ path: input }));
  vi.mocked(readFileCapped).mockImplementation(async (path: unknown) => Buffer.from(files.get(String(path)) ?? "", "utf8"));
});
afterEach(() => {
  vi.useRealTimers();
  if (ORIGINAL_RULES_DIR === undefined) delete process.env.EARVELDAJA_RULES_DIR;
  else process.env.EARVELDAJA_RULES_DIR = ORIGINAL_RULES_DIR;
  resetAccountingRulesCache();
});

type Payload = Record<string, unknown> & { category?: string; error?: string };
type Source = "csv" | "mcp";
const both: Source[] = ["csv", "mcp"];
const account = { lightyear_account: "TESTACCT1", broker_account: 1120 };
const TOOLS = {
  trades: ["book_lightyear_trades", { ...account, investment_account: 1550, fee_account: 8335, gain_loss_account: 8330, loss_account: 8335, fx_account: 8500 }],
  distributions: ["book_lightyear_distributions", { ...account, income_account: 8320, tax_account: 8610, fx_source: "ecb" }],
  revaluation: ["book_lightyear_fx_revaluation", { ...account, fx_account: 8500 }],
  summary: ["lightyear_portfolio_summary", {}],
} as const;
const fetch = () => rateFetch("1.25", { "2026-03-10": "1.20", "2026-03-12": "1.10" });
/** A tool of the same company: the store and the ledger of `before` carry on. */
function tool<P>(name: keyof typeof TOOLS, before?: PoolToolEnv<unknown>, opening = true) {
  const [toolName, defaults] = TOOLS[name];
  return setupPoolTool<P>(toolName, { ...defaults, file_path: undefined }, {
    fetch: fetch(), ...(before ? { store: before.store, journals: [...before.ledger.values()].map(j => ({ ...j, registered: true })) } : { pool: opening ? [poolOpening(100000, 80000, "1.25", "2026-02-28")] : [] }),
  });
}
function input(source: Source, twins: readonly Twin[], from: string, through: string, readFrom?: string): Record<string, unknown> {
  if (source === "mcp") return { mcp_activity: { account_id: "acct-example", booked_through: TODAY, reconciled: true, from, through, ...(readFrom ? { read_from: readFrom } : {}), pages: twinPages(twins) } };
  const path = `/tmp/AccountStatement-LY-TESTACCT1-${from}_${through}_en.csv`;
  files.set(path, lightyearStatementCsv(twinRows(twins)));
  return { file_path: path };
}
const booked = (journals: unknown[]) => (journals as Array<{ effective_date: string; postings: unknown[] }>).map(j => [j.effective_date, j.postings] as const).sort((a, b) => a[0].localeCompare(b[0]));

/** March 2026, USD kept at Lightyear: income with withheld tax, a purchase and a conversion paid from the pool. */
const march = [
  twinIncome("2026-03-10T09:00:00Z", "Dividend", "USD", 40, 6),
  twinIncome("2026-03-11T09:00:00Z", "Interest", "USD", 3.21),
  twinOrder("2026-03-12T15:00:00Z", "Buy", "AMD", 2, 100, 1, "2026-03-13T06:00:00Z"),
  twinConversion("2026-03-13T10:00:00Z", "USD", 300, 249.17, 1, "2026-03-16T03:00:00Z"),
];
const MARCH = ["2026-03-01", "2026-03-31"] as const;

describe("USD kept at Lightyear from MCP activity", () => {
  it("books income, a purchase and a conversion with the CSV's dates, accounts and amounts", async () => {
    const results = [];
    for (const source of both) {
      const income = tool<LightyearDistributionsPayload>("distributions");
      const first = await income.book(input(source, march, ...MARCH));
      expect(first.exec.payload.new_entries, JSON.stringify(first.dry.payload)).toBe(2);
      const trades = tool<LightyearTradesPayload>("trades", income);
      const second = await trades.book(input(source, march, ...MARCH));
      expect(second.exec.payload.created, JSON.stringify(second.dry.payload)).toBe(2);
      results.push(booked([...income.created, ...trades.created]));
    }
    expect(results[1]).toEqual(results[0]);
    // 40 USD at 1.20, 6 USD of it withheld.
    expect(results[1]![0]).toEqual(["2026-03-10", expect.arrayContaining([expect.objectContaining({ accounts_id: 8610, amount: 5 })])]);
  });

  it.each([["csv", "mcp"], ["mcp", "csv"]] as Array<[Source, Source]>)("books nothing twice when %s is followed by %s", async (first, second) => {
    const income = tool<LightyearDistributionsPayload>("distributions");
    await income.book(input(first, march, ...MARCH));
    const trades = tool<LightyearTradesPayload>("trades", income);
    expect((await trades.book(input(first, march, ...MARCH))).exec.payload.created).toBe(2);
    const again = await tool<LightyearDistributionsPayload>("distributions", trades).run(input(second, march, ...MARCH));
    expect(again.payload, JSON.stringify(again.payload)).toMatchObject({ new_entries: 0, duplicates_skipped: 2 });
    const more = tool<LightyearTradesPayload>("trades", trades);
    const repeated = await more.run(input(second, march, ...MARCH));
    expect(repeated.payload, JSON.stringify(repeated.payload)).toMatchObject({ new_entries: 0, duplicates_skipped: 1, results: [] });
    expect(JSON.stringify(repeated.payload)).not.toContain("usd_pool_source_changed");
  });

  it.each([["csv", "mcp"], ["mcp", "csv"]] as Array<[Source, Source]>)("recognises trades near midnight, UTC and Tallinn, when %s is followed by %s", async (first, second) => {
    // Midnight in Tallinn is 21:00 UTC in summer and 22:00 UTC in winter. Both sources date the fill in UTC.
    // Purchases of one security on adjacent days would be held for review, so the days lie apart.
    for (const [from, through, times] of [
      ["2026-07-01", "2026-07-31", ["2026-07-14T20:59:30Z", "2026-07-14T21:00:30Z", "2026-07-20T23:59:30Z", "2026-07-23T00:00:30Z"]],
      ["2026-03-01", "2026-03-31", ["2026-03-10T21:59:30Z", "2026-03-10T22:00:30Z", "2026-03-16T23:59:30Z", "2026-03-19T00:00:30Z"]],
    ] as const) {
      const buys = times.map((time, i) => twinOrder(time, "Buy", "SAP", i + 1, 100, 1));
      const trades = tool<LightyearTradesPayload>("trades");
      const booking = await trades.book(input(first, buys, from, through));
      expect(booking.exec.payload.created, JSON.stringify(booking.dry.payload)).toBe(4);
      expect(booked(trades.created).map(([date]) => date)).toEqual(times.map(time => time.slice(0, 10)));
      const again = await tool<LightyearTradesPayload>("trades", trades).run(input(second, buys, from, through));
      expect(again.payload, JSON.stringify(again.payload)).toMatchObject({ new_entries: 0, duplicates_skipped: 4 });
      freshCompany();
    }
  });

  it("recognises a conversion that needed no journal, although the CSV rounds its rate", async () => {
    const small = [twinConversion("2026-03-13T10:00:00Z", "USD", 0.07, 0.06)];
    for (const [first, second] of [["csv", "mcp"], ["mcp", "csv"]] as Array<[Source, Source]>) {
      const trades = tool<LightyearTradesPayload>("trades");
      await trades.book(input(first, small, ...MARCH));
      expect(trades.created).toHaveLength(0);
      expect(trades.store.read()).toContainEqual(expect.objectContaining({ kind: "conversion_out", state: "committed" }));
      const next = tool<LightyearTradesPayload>("trades", trades);
      const buy = twinOrder("2026-03-20T15:00:00Z", "Buy", "AMD", 1, 100, 1);
      const result = await next.book(input(second, [...small, buy], ...MARCH));
      expect(result.exec.payload.created, JSON.stringify(result.dry.payload)).toBe(1);
    }
  });

  it("drafts a month with pool movements like the CSV", async () => {
    const results = [];
    const sign = { complete_statement_confirmed: true, balances_and_fees_reconciled: true, reconciliation_id: "MAR-OPEN" };
    for (const source of both) {
      freshCompany();
      const income = tool<LightyearDistributionsPayload>("distributions");
      await income.book(input(source, march, ...MARCH));
      const trades = tool<LightyearTradesPayload>("trades", income);
      const args = input(source, march, ...MARCH);
      if (source === "mcp") { const { from, through, ...rest } = args.mcp_activity as Record<string, unknown>; args.mcp_activity = { ...rest, month: "2026-03" }; expect([from, through]).toEqual(MARCH); }
      const { dry, exec } = await trades.book({ ...args, reporting_method: "efs_micro_abridged_cost", monthly_mixed: { ...sign, month: "2026-03" },
        cost_basis: { ...sign, method: "fifo", as_of: "2026-02-28", lots: [] } });
      expect(exec.payload.mixed_summary, JSON.stringify(dry.payload)).toMatchObject({ month: "2026-03" });
      results.push(booked(trades.created));
    }
    expect(results[1]).toEqual(results[0]);
  });

  it("continues a pool that the CSV started, in the next month", async () => {
    const april = [...march, twinOrder("2026-04-10T15:00:00Z", "Buy", "AMD", 1, 100, 1)];
    const income = tool<LightyearDistributionsPayload>("distributions");
    await income.book(input("csv", march, ...MARCH));
    const trades = tool<LightyearTradesPayload>("trades", income);
    await trades.book(input("csv", march, ...MARCH));
    const next = tool<LightyearTradesPayload>("trades", trades);
    const result = await next.book(input("mcp", april, "2026-03-01", "2026-04-30"));
    expect(result.exec.payload.created, JSON.stringify(result.dry.payload)).toBe(1);
    expect(next.created[0]).toMatchObject({ effective_date: "2026-04-10" });
  });

  it("does not book income of a day the other source booked, whatever its amount", async () => {
    const income = tool<LightyearDistributionsPayload>("distributions");
    await income.book(input("csv", march.slice(0, 1), ...MARCH));
    const changed = [twinIncome("2026-03-10T09:00:00Z", "Dividend", "USD", 41, 6), twinIncome("2026-03-10T10:00:00Z", "Interest", "USD", 5)];
    const result = await tool<LightyearDistributionsPayload>("distributions", income).run(input("mcp", changed, ...MARCH));
    // Round 5: another amount is another movement, so both rows are listed.
    expect(result.payload).toMatchObject({ review_required: 2 });
    expect(JSON.stringify(result.payload)).not.toContain("are left out");
    expect(JSON.stringify(result.payload)).toContain("lightyear_other_source_day");
    const same = await tool<LightyearDistributionsPayload>("distributions", income).run(input("mcp", [...march.slice(0, 1), changed[1]!], ...MARCH));
    expect(same.payload).toMatchObject({ review_required: 1, duplicates_skipped: 1 });
    expect(JSON.stringify(result.payload)).toContain("Book this day from the Account Statement CSV");
    expect(result.payload.new_entries).toBe(0);
  });

  it("revalues the pool at a period end from the activity, as from the CSV", async () => {
    const results = [];
    for (const source of both) {
      const income = tool<LightyearDistributionsPayload>("distributions");
      await income.book(input(source, march.slice(0, 2), ...MARCH));
      const reval = tool<LightyearFxRevaluationPayload>("revaluation", income);
      const { dry, exec } = await reval.book({ ...input(source, march.slice(0, 2), ...MARCH), mode: "revalue", as_of: "2026-03-31", expected_usd_holding: 1037.21 });
      expect(exec.payload.status, JSON.stringify(dry.payload)).toBe("created");
      results.push(booked(reval.created));
    }
    expect(results[1]).toEqual(results[0]);
  });
});

describe("an investment plan's execution", () => {
  const plan = twinPlan([twinOrder("2026-03-10T10:56:41Z", "Buy", "SAP", 0.25, 100), twinOrder("2026-03-10T10:56:42Z", "Buy", "SAP", 0.5, 101)], "2026-03-10T10:56:40Z");

  it("is booked as its single purchases, like the CSV", async () => {
    const results = [];
    for (const source of both) {
      freshCompany();
      const trades = tool<LightyearTradesPayload>("trades");
      const { exec, dry } = await trades.book(input(source, [twinDeposit("2026-03-09T09:00:00Z", 500), plan], "2026-03-01", "2026-03-31"));
      expect(exec.payload.created, JSON.stringify(dry.payload)).toBe(2);
      results.push(booked(trades.created));
    }
    expect(results[1]).toEqual(results[0]);
  });

  it("reads foreign shares traded as depositary receipts", async () => {
    const receipt = twinOrder("2026-03-12T15:00:00Z", "Buy", "AMD", 2, 100, 1);
    const args = input("mcp", march.map(twin => twin === march[2] ? receipt : twin), ...MARCH) as { mcp_activity: { pages: Array<{ response: { instruments: Record<string, object> } }> } };
    args.mcp_activity.pages = args.mcp_activity.pages.map(page => ({ ...page, response: { ...page.response, instruments: { ...page.response.instruments, AMD: { ...page.response.instruments.AMD, type: "ADR" } } } }));
    const { payload } = await setupPoolTool<Payload>("parse_lightyear_statement", { file_path: undefined }).run(args);
    expect(payload.mcp_activity, JSON.stringify(payload)).toMatchObject({ trade_count: 1 });
  });

  it("is refused when its orders do not add up to its amount", async () => {
    const wrong = { ...plan, item: { ...plan.item, amount: { amount: -80, currency: "EUR" } } };
    const { payload } = await tool<Payload>("trades").run(input("mcp", [wrong], "2026-03-01", "2026-03-31"));
    expect(String(payload.error)).toMatch(/INVESTMENT_PLAN_ORDER.*do not add up/s);
  });
});

describe("what is not known yet, or lies before the period", () => {
  it("does not treat a USD purchase of the last seven days as paid from the pool", async () => {
    const recent = [twinOrder("2026-10-27T15:00:00Z", "Buy", "AMD", 2, 100, 1), twinOrder("2026-10-05T10:00:00Z", "Buy", "SAP", 1, 50)];
    const result = await tool<LightyearTradesPayload>("trades").book(input("mcp", recent, "2026-10-01", "2026-10-30"));
    expect(result.exec.payload.created).toBe(1);
    expect(result.dry.payload.mcp_held).toEqual([expect.objectContaining({ type: "Buy", ccy: "USD" })]);
  });

  it.each([
    ["2026-10-25T00:00:00Z", true],
    ["2026-10-24T23:59:59Z", false],
  ])("USD that shows no conversion, activity read through 2026-10-31: %s held = %s", async (time, held) => {
    const window = ["2026-03-01", "2026-10-30"] as const;
    const trades = await tool<LightyearTradesPayload>("trades").run(input("mcp", [twinOrder(time, "Buy", "AMD", 2, 100, 1)], ...window));
    expect(trades.payload.mcp_held ?? []).toEqual(held ? [expect.objectContaining({ type: "Buy", ccy: "USD", reason: expect.stringContaining("from 2026-11-01 on") })] : []);
    expect(trades.payload.created, JSON.stringify(trades.payload)).toBe(held ? 0 : 1);
    const income = await tool<LightyearDistributionsPayload>("distributions").run(input("mcp", [twinIncome(time, "Dividend", "USD", 40, 6)], ...window));
    expect(JSON.stringify(income.payload).includes("lightyear_mcp_unsupported"), JSON.stringify(income.payload)).toBe(held);
    expect(income.payload.new_entries).toBe(held ? 0 : 1);
  });

  it("points to an earlier start for a USD movement dated before the period and settled in it, until it is booked", async () => {
    const buy = twinOrder("2026-03-31T19:00:00Z", "Buy", "AMD", 2, 100, 1, "2026-04-01T06:00:00Z");
    const later = twinOrder("2026-04-10T10:00:00Z", "Buy", "SAP", 1, 50);
    const april = input("mcp", [buy, later], "2026-04-01", "2026-04-30", "2026-03-31");
    const refused = await tool<LightyearTradesPayload>("trades").run(april);
    expect((refused.payload as unknown as Payload).category).toBe("lightyear_activity_review");
    expect(String((refused.payload as unknown as Payload).error)).toContain("starts on or before 2026-03-31");
    const trades = tool<LightyearTradesPayload>("trades");
    const first = await trades.book(input("mcp", [buy, later], "2026-03-01", "2026-04-05"));
    expect(first.exec.payload.created, JSON.stringify(first.dry.payload)).toBe(1);
    const next = await tool<LightyearTradesPayload>("trades", trades).book(april);
    expect(next.exec.payload.created, JSON.stringify(next.dry.payload)).toBe(1);
  });

  it("says which day to read from when an earlier conversion shows no trade", async () => {
    const conversion = twinConversion("2026-03-31T19:00:00Z", "EUR", 160.8, 201, 0, "2026-04-02T03:00:00Z");
    const result = await tool<LightyearTradesPayload>("trades").run(input("mcp", [conversion], "2026-04-01", "2026-04-30"));
    expect(JSON.stringify(result.payload)).toMatch(/activity_read_earlier.*from 2026-03-28/);
  });
});

describe("an incomplete reading never looks complete", () => {
  const many = Array.from({ length: 120 }, (_, i) => twinDeposit(`2026-03-${String(1 + Math.floor(i / 5)).padStart(2, "0")}T10:${String(i % 60).padStart(2, "0")}:00Z`, 10 + i));
  const parse = () => setupPoolTool<Payload>("parse_lightyear_statement", { file_path: undefined });
  const window = { account_id: "acct-example", booked_through: TODAY, reconciled: true, from: "2026-03-01", through: "2026-03-31" };
  const pages = twinPages(many);

  it("names the missing call, keeps the pages read so far and continues with activity_ref", async () => {
    const parser = parse();
    const first = await parser.run({ mcp_activity: { ...window, pages: pages.slice(0, 1) } });
    expect(first.payload.code, JSON.stringify(first.payload)).toBe("activity_page_missing");
    expect(String(first.payload.error)).toMatch(/page 1/);
    const activity_ref = /LYA-[a-f0-9]{32}/.exec(String(first.payload.error))![0];
    const second = await parser.run({ mcp_activity: { activity_ref, pages: pages.slice(1) } });
    expect(second.payload.activity_ref, JSON.stringify(second.payload)).toMatch(/^LYA-/);
    expect(second.payload.mcp_activity).toMatchObject({ pages: 3 });
    // The next tools need only the reference.
    const third = await parser.run({ mcp_activity: { activity_ref: second.payload.activity_ref, from: "2026-03-05", through: "2026-03-10", reconciled: true } });
    expect(third.payload.mcp_activity).toMatchObject({ from: "2026-03-05", through: "2026-03-10" });
  });

  it("refuses a skipped page, a page of another size and an unknown reference", async () => {
    const parser = parse();
    expect((await parser.run({ mcp_activity: { ...window, pages: [pages[0], pages[2]] } })).payload.error).toBeDefined();
    const short = { page: 0, response: { ...pages[0]!.response, items: pages[0]!.response.items.slice(0, 40) } };
    expect((await parser.run({ mcp_activity: { ...window, pages: [short, ...pages.slice(1)] } })).payload.code).toBe("activity_page_size");
    expect((await parser.run({ mcp_activity: { activity_ref: `LYA-${"0".repeat(32)}` } })).payload.code).toBe("activity_ref_expired");
  });

  it("accepts a page with fewer items only once it was read again", async () => {
    // Lightyear counts an entry that it does not show: page 1 has 49 items although more follow.
    const parser = parse();
    const shown = pages.map((page, index) => index === 1 ? { ...page, response: { ...page.response, items: page.response.items.slice(1) } } : page);
    const first = await parser.run({ mcp_activity: { ...window, pages: shown.slice(0, 1) } });
    const activity_ref = /LYA-[a-f0-9]{32}/.exec(String(first.payload.error))![0];
    const refused = await parser.run({ mcp_activity: { activity_ref, pages: shown.slice(1, 2) } });
    expect(refused.payload.code).toBe("activity_page_size");
    expect(String(refused.payload.error)).toMatch(/Read page 1 again .*short_pages \[1\]/);
    const kept = await parser.run({ mcp_activity: { activity_ref, pages: shown.slice(1, 2), short_pages: [1] } });
    expect(kept.payload.code).toBe("activity_page_missing");
    const whole = await parser.run({ mcp_activity: { activity_ref: /LYA-[a-f0-9]{32}/.exec(String(kept.payload.error))![0], pages: shown.slice(2) } });
    expect(whole.payload.mcp_activity, JSON.stringify(whole.payload)).toMatchObject({ pages: 3, short_pages: [1] });
  });

  it("reads the pages from files", async () => {
    pages.forEach((page, index) => files.set(`/tmp/page-${index}.json`, JSON.stringify(page.response)));
    const result = await parse().run({ mcp_activity: { ...window, page_files: pages.map(({ page }) => ({ page, path: `/tmp/page-${page}.json` })) } });
    expect(result.payload.mcp_activity, JSON.stringify(result.payload)).toMatchObject({ pages: 3 });
  });
});

/** From the first deposit: two purchases of each security, a sale, kept USD. */
const history = [
  twinDeposit("2025-01-02T09:00:00Z", 5000),
  twinOrder("2025-02-10T10:00:00Z", "Buy", "SAP", 2, 100, 1),
  twinConversion("2025-02-11T09:59:58Z", "EUR", 161.8, 201, 1),
  twinOrder("2025-02-11T10:00:00Z", "Buy", "AMD", 2, 100, 1),
  twinOrder("2025-03-10T10:00:00Z", "Buy", "SAP", 2, 120, 1),
  twinConversion("2025-04-01T10:00:00Z", "EUR", 401, 500, 1),
  twinOrder("2025-04-10T10:00:00Z", "Buy", "AMD", 1, 110, 1),
  twinIncome("2025-05-10T09:00:00Z", "Dividend", "USD", 10, 1.5),
  twinOrder("2025-06-10T10:00:00Z", "Sell", "SAP", 1, 130, 1),
  twinConversion("2025-09-01T10:00:00Z", "USD", 100, 79.2, 1),
];
const inJanuary = twinOrder("2026-01-20T10:00:00Z", "Sell", "SAP", 1, 135, 1);

/** EUR cash after the last movement. */
const spare = (twins: readonly Twin[]) => twins.reduce((sum, { item }) => {
  const amount = item.amount as { amount: number; currency: string }, from = (item.details as { fromAmount?: { amount: number; currency: string } }).fromAmount;
  return Math.round((sum + (amount.currency === "EUR" ? amount.amount : 0) - (from?.currency === "EUR" ? from.amount : 0)) * 100) / 100;
}, 0);
describe("the whole history from MCP activity", () => {
  const options = { to: "weighted_average", through: "2025-12-31", reporting_method: "efs_micro_abridged_cost", complete_history_confirmed: true, no_valuation_adjustments_confirmed: true };
  const whole = (twins: readonly Twin[]) => input("mcp", twins, "2025-12-01", "2025-12-31", "2020-01-01");

  it("compares the cost methods with the CSV's result", async () => {
    const results = [];
    for (const args of [input("csv", history, "2020-01-01", "2025-12-31"), whole(history)]) {
      const result = await tool<Payload>("summary", undefined, false).run({ ...args, compare_cost_methods: options });
      expect(result.payload.total_carrying_amount, JSON.stringify(result.payload)).toBeDefined();
      results.push(JSON.parse(JSON.stringify(result.payload).replace(/OR-(MCP-)?[A-F0-9]+/g, "OR")));
    }
    expect(results[1]).toEqual(results[0]);
  });

  it("refuses a reading that starts later or misses money that was spent", async () => {
    const summary = tool<Payload>("summary", undefined, false);
    const late = await summary.run({ ...input("mcp", history, "2025-12-01", "2025-12-31", "2025-01-01"), compare_cost_methods: options });
    expect(String(late.payload.error)).toMatch(/read from 2025-01-01.*from 2020-01-01/);
    const gap = await summary.run({ ...whole(history.slice(1)), compare_cost_methods: options });
    expect(String(gap.payload.error)).toMatch(/more EUR has left the account than ever arrived/);
  });

  it("accepts money used a few days before the date Lightyear gives its interest payment", async () => {
    const swept = (amount: number) => [...history, twinOrder("2025-12-01T12:00:00Z", "Buy", "SAP", 1, spare(history) + amount), twinIncome("2025-12-11T12:00:00Z", "Interest", "EUR", 2.82)];
    const summary = tool<Payload>("summary", undefined, false), splitless = { ...options, no_split_isins: ["DE0007164600"] };
    const paid = await summary.run({ ...whole(swept(2.46)), compare_cost_methods: splitless });
    expect(paid.payload.total_carrying_amount, JSON.stringify(paid.payload)).toBeDefined();
    const more = await summary.run({ ...whole(swept(2.83)), compare_cost_methods: splitless });
    expect(String(more.payload.error)).toMatch(/By the end of 2025-12-01 more EUR has left/);
  });

  const january = (twins: readonly Twin[], opening_from_history: object = {}, method = "fifo") => ({
    ...input("mcp", twins, "2026-01-01", "2026-01-31", "2020-01-01"), reporting_method: "efs_micro_abridged_cost",
    cost_basis: { method, as_of: "2025-12-31", reconciliation_id: "LY-2025", complete_statement_confirmed: true, opening_from_history },
  });

  it.each([["fifo", 100.5], ["weighted_average", 110.5]] as const)("computes the opening holdings (%s), and books only after the owner confirmed them", async (method, cost) => {
    const trades = tool<LightyearTradesPayload>("trades", undefined, false);
    const asked = (await trades.run(january([...history, inJanuary], {}, method))).payload as unknown as Payload & { opening_confirmation: string; holdings: Array<Record<string, unknown>> };
    expect(asked.status, JSON.stringify(asked)).toBe("opening_confirmation_required");
    expect(asked.holdings).toContainEqual(expect.objectContaining({ isin: "DE0007164600", quantity: "3" }));
    expect((await trades.run(january([...history, inJanuary], { confirmed_opening: "0".repeat(64) }, method))).payload).toMatchObject({ status: "opening_confirmation_required", warning: expect.any(String) });
    expect(trades.created).toHaveLength(0);
    const { dry, exec } = await trades.book(january([...history, inJanuary], { confirmed_opening: asked.opening_confirmation }, method));
    expect(exec.payload.created, JSON.stringify(dry.payload)).toBe(1);
    // Bought 2 for 201.00 and 2 for 241.00, one sold: FIFO 100.50, average 110.50 a share.
    expect(trades.created[0]!.postings).toContainEqual(expect.objectContaining({ accounts_id: 1550, type: "C", amount: cost }));
  });

  it("asks for the ratio of a possible split and never guesses it", async () => {
    // Ten times as many shares at a tenth of the price.
    const split = [...history, twinOrder("2026-01-20T10:00:00Z", "Buy", "SAP", 10, 13)];
    const trades = tool<LightyearTradesPayload>("trades", undefined, false);
    const asked = await trades.run(january(split));
    expect(String((asked.payload as unknown as Payload).error)).toMatch(/DE0007164600|SAP/);
    expect(asked.payload.plan_handle).toBeUndefined();
    const inside = await trades.run(january(split, { splits: [{ isin: "DE0007164600", first_day: "2026-01-15", new_shares: 10, old_shares: 1 }] }));
    expect(String((inside.payload as unknown as Payload).error)).toMatch(/falls inside the period.*2026-01-15/);
    const before = (await trades.run(january(split, { splits: [{ isin: "DE0007164600", first_day: "2026-01-01", new_shares: 10, old_shares: 1 }] }))).payload as unknown as Payload;
    expect(before.status, JSON.stringify(before)).toBe("opening_confirmation_required");
    expect(before.holdings).toContainEqual(expect.objectContaining({ isin: "DE0007164600", quantity: "30" }));
  });
});

describe("income and a conversion of the same day and amount", () => {
  const conversion = twinConversion("2026-03-10T08:00:00Z", "USD", 34, 27.2);
  const income = twinIncome("2026-03-10T09:00:00Z", "Dividend", "USD", 40, 6);

  it.each(both)("does not value income by a conversion that came before it (%s)", async source => {
    const distributions = tool<LightyearDistributionsPayload>("distributions");
    const { exec } = await distributions.book(input(source, [conversion, income], ...MARCH));
    // 34 USD at the ECB rate 1.20, not the 27.20 of the earlier conversion.
    expect(exec.payload.new_entries, JSON.stringify(exec.payload)).toBe(1);
    expect(distributions.created[0]!.postings).toContainEqual(expect.objectContaining({ accounts_id: 1120, amount: 28.33 }));
    const after = [twinConversion("2026-03-10T10:00:00Z", "USD", 34, 27.2), income];
    const paired = tool<LightyearDistributionsPayload>("distributions");
    await paired.book(input(source, after, ...MARCH));
    expect(paired.created[0]!.postings).toContainEqual(expect.objectContaining({ accounts_id: 1120, amount: 27.2 }));
  });

  it("keeps the pair of a booking made before the times were compared", async () => {
    const stored: Journal = { id: 50, document_number: `LY:${income.rows[0]![1]}`, effective_date: "2026-03-10", registered: true, is_deleted: false,
      postings: [{ accounts_id: 1120, type: "D", amount: 27.2 }, { accounts_id: 8610, type: "D", amount: 4.8 }, { accounts_id: 8320, type: "C", amount: 32 }] };
    const trades = tool<LightyearTradesPayload>("trades", { store: tool("trades").store, ledger: new Map([[50, stored]]) } as unknown as PoolToolEnv<unknown>);
    const buy = twinOrder("2026-03-20T10:00:00Z", "Buy", "SAP", 1, 50);
    const { dry, exec } = await trades.book(input("csv", [conversion, income, buy], ...MARCH));
    // Only the purchase: the conversion belongs to the booked income and does not leave the pool again.
    expect(exec.payload.created, JSON.stringify(dry.payload)).toBe(1);
    expect(trades.created[0]).toMatchObject({ effective_date: "2026-03-20" });
  });
});

/** The same reading on a later day: `today` is the day it is read, and so its booked_through. */
const readOn = (today: string, args: Record<string, unknown>) => {
  vi.setSystemTime(new Date(`${today}T12:00:00Z`));
  return { ...args, mcp_activity: { ...(args.mcp_activity as object), booked_through: today } };
};
const asMonth = (args: Record<string, unknown>, month: string) => {
  const { from: _from, through: _through, ...rest } = (args.mcp_activity ?? {}) as Record<string, unknown>;
  return args.mcp_activity ? { ...args, mcp_activity: { ...rest, month } } : args;
};
const events = (env: PoolToolEnv<unknown>) => (env.store.read() ?? []).filter(record => record.record === "event");
const monthly = (month: string, as_of: string) => {
  const sign = { complete_statement_confirmed: true, balances_and_fees_reconciled: true, reconciliation_id: "OPEN" };
  return { reporting_method: "efs_micro_abridged_cost", monthly_mixed: { ...sign, month }, cost_basis: { ...sign, method: "fifo", as_of, lots: [] } };
};

describe("a conversion on a day that the other source booked", () => {
  const conversion = twinConversion("2026-03-10T08:00:00Z", "USD", 34, 27.2);
  const income = twinIncome("2026-03-10T09:00:00Z", "Dividend", "USD", 40, 6);
  const buy = twinOrder("2026-03-20T10:00:00Z", "Buy", "SAP", 1, 50);
  const withJournal = (net: number, title: string) => tool<LightyearTradesPayload>("trades", { store: tool("trades").store, ledger: new Map([[50, {
    id: 50, title, document_number: `LY:${income.rows[0]![1]}`, effective_date: "2026-03-10", registered: true, is_deleted: false,
    postings: [{ accounts_id: 1120, type: "D", amount: net }, { accounts_id: 8610, type: "D", amount: 4.8 }, { accounts_id: 8320, type: "C", amount: net + 4.8 }],
  } as Journal]]) } as unknown as PoolToolEnv<unknown>);

  it("is not booked beside the income that used it", async () => {
    const trades = withJournal(27.2, "Lightyear tulu: AMD (US0079031078)");
    const { dry, exec } = await trades.book(input("mcp", [conversion, income, buy], ...MARCH));
    expect(exec.payload.created, JSON.stringify(dry.payload)).toBe(1);
    expect(trades.created[0]).toMatchObject({ effective_date: "2026-03-20" });
    expect(events(trades)).toEqual([]);
  });

  it.each(["Lightyear tulu: AMD (US0079031078)", "Lightyear tulu: SAP (DE0007164600)"])("is listed with the day's journal, whatever the journal shows (%s)", async title => {
    const trades = withJournal(26, title);
    const { exec, dry } = await trades.book(input("mcp", [conversion, income, buy], ...MARCH));
    expect(exec.payload.created, JSON.stringify(dry.payload)).toBe(1);
    expect(trades.created[0]).toMatchObject({ effective_date: "2026-03-20" });
    expect(events(trades)).toEqual([]);
    expect(dry.payload.results[0]).toMatchObject({ type: "Conversion", date: "2026-03-10", status: "skipped", candidate_journal_ids: [50] });
  });
});

describe("a possible split next to a late settlement", () => {
  it("asks about the split although an earlier sale settled in the period", async () => {
    const twins = [twinDeposit("2025-01-02T09:00:00Z", 5000), twinOrder("2025-02-10T10:00:00Z", "Buy", "SAP", 2, 100),
      twinOrder("2026-02-27T10:00:00Z", "Sell", "SAP", 1, 100, 0, "2026-03-02T06:00:00Z"), twinOrder("2026-03-06T10:00:00Z", "Sell", "SAP", 1, 10)];
    const trades = tool<Payload>("trades", undefined, false);
    const result = await trades.run({ ...input("mcp", twins, "2026-03-01", "2026-03-31", "2020-01-01"), reporting_method: "efs_micro_abridged_cost",
      cost_basis: { method: "fifo", as_of: "2026-02-28", reconciliation_id: "FEB", complete_statement_confirmed: true, opening_from_history: {} } });
    expect(String(result.payload.error), JSON.stringify(result.payload)).toMatch(/SAP.*share splits/s);
  });
});

describe("a conversion hours away from its only possible purchase", () => {
  const first = twinOrder("2026-10-28T14:00:00Z", "Buy", "AMD", 1, 100, 0, "2026-10-29T06:00:00Z");
  const conversion = twinConversion("2026-10-28T18:00:00Z", "EUR", 85, 100, 0, "2026-10-29T07:00:00Z");
  const second = twinOrder("2026-10-28T18:00:01Z", "Buy", "AMD", 1, 100, 0, "2026-10-30T06:00:00Z");
  const window = ["2026-03-01", "2026-10-28"] as const;

  it("waits until later purchases can no longer appear, then belongs to the nearer one", async () => {
    const early = tool<LightyearTradesPayload>("trades");
    const before = await early.run(readOn("2026-10-29", input("mcp", [first, conversion], ...window)));
    expect(before.payload.created, JSON.stringify(before.payload)).toBe(0);
    expect(before.payload.mcp_held).toEqual(expect.arrayContaining([expect.objectContaining({ type: "Buy" }), expect.objectContaining({ type: "Conversion" })]));
    const later = tool<LightyearTradesPayload>("trades", early);
    const { dry, exec } = await later.book(readOn("2026-11-10", input("mcp", [first, conversion, second], ...window)));
    expect(exec.payload.created, JSON.stringify(dry.payload)).toBe(2);
    expect(events(later)).toEqual([expect.objectContaining({ kind: "buy_relief", usd_cents: -10000 })]);
  });

  it("does not wait when the purchase follows its conversion within a minute", async () => {
    const { payload } = await tool<LightyearTradesPayload>("trades").run(readOn("2026-10-30", input("mcp", [conversion, second], ...window)));
    expect(payload.mcp_held ?? []).toEqual([]);
    expect(payload.created).toBe(1);
  });
});

describe("a reading keeps its pages and its period", () => {
  const many = Array.from({ length: 120 }, (_, i) => twinDeposit(`2026-03-${String(1 + Math.floor(i / 5)).padStart(2, "0")}T10:${String(i % 60).padStart(2, "0")}:00Z`, 10 + i));
  const window = { account_id: "acct-example", booked_through: TODAY, reconciled: true, from: "2026-03-01", through: "2026-03-31" };
  const parse = () => setupPoolTool<Payload>("parse_lightyear_statement", { file_path: undefined });

  it("names the page whose file is missing", async () => {
    const page_files = twinPages(many).map(({ page, response }) => { files.set(`/tmp/part-${page}.json`, JSON.stringify(response)); return { page, path: `/tmp/part-${page}.json` }; });
    const { payload } = await parse().run({ mcp_activity: { ...window, page_files: [page_files[0], page_files[2]] } });
    expect(payload.code, JSON.stringify(payload)).toBe("activity_page_missing");
    expect(String(payload.error)).toMatch(/page 1/);
    const first = await parse().run({ mcp_activity: { ...window, page_files: page_files.slice(0, 1) } });
    const activity_ref = /LYA-[a-f0-9]{32}/.exec(String(first.payload.error))![0];
    expect((await parse().run({ mcp_activity: { activity_ref, page_files: page_files.slice(2) } })).payload.code).toBe("activity_page_missing");
    expect((await parse().run({ mcp_activity: { activity_ref, page_files: page_files.slice(1) } })).payload.mcp_activity).toMatchObject({ pages: 3 });
  });

  it("an activity_ref always means the period it was given for", async () => {
    const parser = parse();
    const twins = [twinDeposit("2026-03-05T10:00:00Z", 10), twinDeposit("2026-04-05T10:00:00Z", 20)];
    const march = await parser.run(input("mcp", twins, "2026-03-01", "2026-03-31"));
    const april = await parser.run({ mcp_activity: { activity_ref: march.payload.activity_ref, from: "2026-04-01", through: "2026-04-30" } });
    expect(april.payload.mcp_activity).toMatchObject({ from: "2026-04-01" });
    expect(april.payload.activity_ref).not.toBe(march.payload.activity_ref);
    const again = await parser.run({ mcp_activity: { activity_ref: march.payload.activity_ref, reconciled: true } });
    expect(again.payload.mcp_activity, JSON.stringify(again.payload)).toMatchObject({ from: "2026-03-01", through: "2026-03-31" });
    expect(again.payload.activity_ref).toBe(march.payload.activity_ref);
  });
});

describe("what the owner confirmed is what is used", () => {
  it("stops a USD opening when the history before it changed after the preview", async () => {
    const twins = [twinDeposit("2025-01-02T09:00:00Z", 5000), twinConversion("2025-02-10T10:00:00Z", "EUR", 401, 500, 1)];
    const changed = [...twins, twinDeposit("2026-02-10T09:00:00Z", 1000)];
    const args = (all: readonly Twin[]) => ({ ...input("mcp", all, "2026-03-01", "2026-03-31", "2020-01-01"), mode: "opening", as_of: "2026-02-28" });
    const opening = tool<LightyearFxRevaluationPayload>("revaluation", undefined, false);
    const dry = await opening.run(args(twins));
    expect(dry.payload.status, JSON.stringify(dry.payload)).toBe("would_store_opening");
    const exec = await opening.run({ ...args(changed), dry_run: false, plan_handle: dry.payload.plan_handle });
    expect((exec.payload as unknown as Payload).category, JSON.stringify(exec.payload)).toBe("plan_drift");
    expect(opening.store.read() ?? []).toEqual([]);
    const second = await opening.run(args(twins));
    expect((await opening.run({ ...args(twins), dry_run: false, plan_handle: second.payload.plan_handle })).payload.status).toBe("opening_stored");
  });

  it("asks again when an opening confirmation is used for anything else", async () => {
    const twins = [twinDeposit("2025-01-02T09:00:00Z", 5000), twinOrder("2026-03-10T10:00:00Z", "Buy", "SAP", 1, 100), twinOrder("2026-04-10T10:00:00Z", "Buy", "SAP", 1, 101)];
    const call = (over: { from?: string; through?: string; lightyear_account?: string; account_id?: string; reporting_method?: string; basis?: object; history?: object } = {}) => {
      const from = over.from ?? "2026-03-01", args = input("mcp", twins, from, over.through ?? "2026-03-31", "2020-01-01");
      return { ...args, mcp_activity: { ...(args.mcp_activity as object), account_id: over.account_id ?? "acct-example" }, lightyear_account: over.lightyear_account ?? "TESTACCT1",
        reporting_method: over.reporting_method ?? "efs_micro_abridged_cost",
        cost_basis: { method: "fifo", as_of: from === "2026-03-01" ? "2026-02-28" : "2026-03-09", reconciliation_id: "OPEN", complete_statement_confirmed: true, ...over.basis, opening_from_history: over.history ?? {} } };
    };
    const trades = tool<Payload>("trades", undefined, false);
    const { opening_confirmation: confirmed_opening } = (await trades.run(call())).payload;
    expect(confirmed_opening).toMatch(/^[a-f0-9]{64}$/);
    const history = { confirmed_opening };
    expect((await trades.run(call({ history }))).payload.plan_handle).toBeDefined();
    for (const other of [{ lightyear_account: "TESTACCT2" }, { account_id: "acct-other" }, { from: "2026-03-10" }, { reporting_method: "efs_fair_value" },
      { basis: { method: "weighted_average" } }, { basis: { reconciliation_id: "OTHER" } }, { history: { confirmed_opening, no_split_isins: ["DE0007164600"] } }]) {
      const { payload } = await trades.run(call({ history, ...other }));
      expect(payload.status, JSON.stringify([other, payload])).toBe("opening_confirmation_required");
    }
  });
});

describe("the same amounts from both sources", () => {
  it("values the trade fee with the rate precision that the CSV prints", async () => {
    // 1 / 1.16054 = 0.8616678: times 3 USD that is 2.59, with the printed 0.86166 it is 2.58.
    const twins = [twinConversion("2026-03-12T14:59:58Z", "EUR", 89.05, 103, 0.3, undefined, 1.16054), twinOrder("2026-03-12T15:00:00Z", "Buy", "AMD", 1, 100, 3)];
    const results = [];
    for (const source of both) {
      freshCompany();
      const trades = tool<LightyearTradesPayload>("trades");
      const { dry, exec } = await trades.book(input(source, twins, ...MARCH));
      expect(exec.payload.created, JSON.stringify(dry.payload)).toBe(1);
      results.push(trades.created.map(({ title, postings }: { title?: string; postings?: unknown }) => ({ title, postings })));
    }
    expect(results[1]).toEqual(results[0]);
    expect(JSON.stringify(results[0])).toContain('"amount":2.58');
  });

  it.each(both)("gives income its conversion although other income came after that conversion (%s)", async source => {
    const twins = [twinIncome("2026-03-10T08:00:00Z", "Dividend", "USD", 10), twinConversion("2026-03-10T09:59:58Z", "USD", 10, 8), twinIncome("2026-03-10T13:00:00Z", "Interest", "USD", 10)];
    const income = tool<LightyearDistributionsPayload>("distributions");
    const { dry, exec } = await income.book(input(source, twins, ...MARCH));
    expect(exec.payload.new_entries, JSON.stringify(dry.payload)).toBe(2);
    const net = income.created.map(journal => journal.postings!.find(posting => posting.accounts_id === 1120)!.amount).sort();
    expect(net).toEqual([8, 8.33]); // the dividend as converted, the interest at the ECB rate 1.20
  });

  it.each(["income", "trades"] as const)("books converted income beside a monthly trade journal (%s first)", async order => {
    const twins = [twinIncome("2026-03-10T09:00:00Z", "Dividend", "USD", 40, 6), twinConversion("2026-03-10T09:30:00Z", "USD", 34, 27.2), twinOrder("2026-03-20T10:00:00Z", "Buy", "SAP", 1, 50)];
    for (const source of both) {
      freshCompany();
      const args = asMonth(input(source, twins, ...MARCH), "2026-03");
      let last: PoolToolEnv<unknown> | undefined;
      for (const step of order === "income" ? ["distributions", "trades"] as const : ["trades", "distributions"] as const) {
        const env = tool<Payload>(step, last);
        const { dry, exec } = await env.book(step === "trades" ? { ...args, ...monthly("2026-03", "2026-02-28") } : args);
        expect(env.created, `${source} ${step} ${JSON.stringify([dry.payload, exec.payload])}`).toHaveLength(1);
        last = env;
      }
    }
  });

  it("drafts a month whose only movement is a conversion of kept USD", async () => {
    const results = [];
    for (const source of both) {
      freshCompany();
      const trades = tool<LightyearTradesPayload>("trades");
      const { dry, exec } = await trades.book({ ...asMonth(input(source, [twinConversion("2026-03-13T10:00:00Z", "USD", 34, 27.3)], ...MARCH), "2026-03"),
        reporting_method: "efs_micro_abridged_cost", monthly_mixed: monthly("2026-03", "").monthly_mixed });
      expect(exec.payload.mixed_summary, `${source} ${JSON.stringify(dry.payload)}`).toMatchObject({ month: "2026-03" });
      results.push(booked(trades.created));
    }
    expect(results[1]).toEqual(results[0]);
  });

  it("goes on after the CSV booked USD movements that settled in the next month", async () => {
    const late = [twinIncome("2026-03-31T09:00:00Z", "Dividend", "USD", 40, 6, "2026-04-02T06:00:00Z"), twinOrder("2026-03-31T15:00:00Z", "Buy", "AMD", 1, 100, 1, "2026-04-02T07:00:00Z"),
      twinConversion("2026-03-31T16:00:00Z", "EUR", 160, 200, 0, "2026-04-02T08:00:00Z"), twinOrder("2026-03-31T16:00:01Z", "Buy", "AMD", 2, 99.5, 1, "2026-04-02T08:00:01Z")];
    const twins = [...late, twinIncome("2026-04-08T09:00:00Z", "Interest", "USD", 10), twinOrder("2026-04-10T10:00:00Z", "Buy", "SAP", 1, 50)];
    const income = tool<LightyearDistributionsPayload>("distributions");
    expect((await income.book(input("csv", late, ...MARCH))).exec.payload.new_entries).toBe(1);
    const trades = tool<LightyearTradesPayload>("trades", income);
    expect((await trades.book(input("csv", late, ...MARCH))).exec.payload.created).toBe(2);
    const april = asMonth(input("mcp", twins, "2026-04-01", "2026-04-30", "2026-03-20"), "2026-04");
    const nextIncome = tool<LightyearDistributionsPayload>("distributions", trades);
    const booking = await nextIncome.book(april);
    expect(booking.exec.payload.new_entries, JSON.stringify(booking.dry.payload)).toBe(1);
    const nextTrades = await tool<LightyearTradesPayload>("trades", nextIncome).book({ ...april, source_switch_boundary_confirmed: true });
    expect(nextTrades.exec.payload.created, JSON.stringify(nextTrades.dry.payload)).toBe(1);
  });
});

it("a switch from the CSV to MCP says at each stop how to go on (FIFO)", async () => {
  const twins = [twinDeposit("2025-01-02T09:00:00Z", 5000), twinOrder("2026-03-10T10:00:00Z", "Buy", "SAP", 1, 100),
    twinOrder("2026-03-11T10:00:00Z", "Buy", "SAP", 2, 101), twinOrder("2026-04-10T10:00:00Z", "Buy", "SAP", 1, 102)];
  const reporting_method = "efs_micro_abridged_cost";
  const base = { method: "fifo", complete_statement_confirmed: true, reconciliation_id: "CSV" };
  type Booked = LightyearTradesPayload & { cost_basis?: { closing_lots: unknown[] } };
  const csv = async (order: Twin, from: string, through: string, as_of: string, lots: unknown[], before?: PoolToolEnv<unknown>) => {
    const env = tool<Booked>("trades", before);
    const { dry, exec } = await env.book({ ...input("csv", [order], from, through), reporting_method, cost_basis: { ...base, as_of, lots, balances_and_fees_reconciled: true } });
    expect(exec.payload.created, JSON.stringify(dry.payload)).toBe(1);
    return { env, lots: dry.payload.cost_basis!.closing_lots };
  };
  /** Preview from MCP, with the computed holdings confirmed. */
  const mcp = async (from: string, as_of: string, before: PoolToolEnv<unknown>, ids: object) => {
    const env = tool<Payload>("trades", before);
    const call = (opening_from_history: object) => ({ ...input("mcp", twins, from, "2026-04-30", "2020-01-01"), reporting_method, source_switch_boundary_confirmed: true,
      cost_basis: { ...base, ...ids, as_of, opening_from_history } });
    const asked = await env.run(call({}));
    expect(asked.payload.status, JSON.stringify(asked.payload)).toBe("opening_confirmation_required");
    return { env, args: call({ confirmed_opening: asked.payload.opening_confirmation }) };
  };
  const fresh = { reconciliation_id: "MCP", adjustment_id: "SWITCH" };

  const first = await csv(twins[1]!, "2026-03-01", "2026-03-10", "2026-02-28", []);
  const early = await mcp("2026-03-11", "2026-03-10", first.env, fresh);
  const adjacent = await early.env.run(early.args);
  expect(adjacent.payload.new_entries, JSON.stringify(adjacent.payload)).toBe(2);

  const second = await csv(twins[2]!, "2026-03-11", "2026-03-11", "2026-03-10", first.lots, first.env);
  const same = await mcp("2026-03-12", "2026-03-11", second.env, {});
  const lots = String((await same.env.run(same.args)).payload.error);
  expect(lots).toMatch(/change of source.*new reconciliation_id.*separate adjustment_id/s);

  const next = await mcp("2026-03-12", "2026-03-11", second.env, fresh);
  const { dry, exec } = await next.env.book(next.args);
  expect(exec.payload.created, JSON.stringify(dry.payload)).toBe(1);
});
