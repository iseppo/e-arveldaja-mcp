import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { resetAccountingRulesCache } from "../accounting-rules.js";
import { lightyearStatementCsv } from "../__fixtures__/lightyear-rows.js";
import { poolOpening, rateFetch, setupPoolTool, type PoolToolEnv } from "../__fixtures__/lightyear-pool-harness.js";
import { twinConversion, twinDeposit, twinIncome, twinOrder, twinPages, twinRows, type Twin } from "../__fixtures__/lightyear-twin.js";
import { mcpAccountBindings } from "../lightyear/mcp-account-binding.js";
import type { LightyearTradesPayload } from "./lightyear-investments.js";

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
  process.env.EARVELDAJA_RULES_DIR = join(mkdtempSync(join(tmpdir(), "ly-mcp-round2-")), "accounting-rules");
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
/** A tool of the same company: the store and the ledger of `before` carry on. `pool` is the opening's EUR value of 1000 USD. */
function tool<P>(name: keyof typeof TOOLS, before?: PoolToolEnv<unknown>, pool: number | false = 80000) {
  const [toolName, defaults] = TOOLS[name];
  return setupPoolTool<P>(toolName, { ...defaults, file_path: undefined }, {
    fetch: rateFetch("1.25", { "2026-03-10": "1.20" }), ...(before ? { store: before.store, journals: [...before.ledger.values()].map(j => ({ ...j, registered: true })) } : { pool: pool ? [poolOpening(100000, pool, pool === 80000 ? "1.25" : "1.111111", "2026-02-28")] : [] }),
  });
}
function input(source: Source, twins: readonly Twin[], from: string, through: string, readFrom?: string, today = TODAY): Record<string, unknown> {
  if (source === "mcp") return { mcp_activity: { account_id: "acct-example", booked_through: today, reconciled: true, from, through, ...(readFrom ? { read_from: readFrom } : {}), pages: twinPages(twins) } };
  const path = `/tmp/AccountStatement-LY-TESTACCT1-${from}_${through}_en.csv`;
  files.set(path, lightyearStatementCsv(twinRows(twins)));
  return { file_path: path };
}
const MARCH = ["2026-03-01", "2026-03-31"] as const;
const events = (env: PoolToolEnv<unknown>) => (env.store.read() ?? []).filter(record => record.record === "event");
const month = (args: Record<string, unknown>, value: string) => {
  const { from: _from, through: _through, ...rest } = (args.mcp_activity ?? {}) as Record<string, unknown>;
  return args.mcp_activity ? { ...args, mcp_activity: { ...rest, month: value } } : args;
};
const sign = { complete_statement_confirmed: true, balances_and_fees_reconciled: true, reconciliation_id: "OPEN" };
const cost = (reporting_method = "efs_micro_abridged_cost") => ({ reporting_method, cost_basis: { ...sign, method: "fifo", as_of: "2026-02-28", lots: [] } });

describe("B2: USD of the last seven days waits, because an earlier movement can still appear", () => {
  const window = ["2026-03-01", "2026-10-28"] as const;
  const read = (today: string, twins: readonly Twin[]) => { vi.setSystemTime(new Date(`${today}T12:00:00Z`)); return input("mcp", twins, ...window, undefined, today); };

  it("waits when the conversion follows the purchase by half a minute", async () => {
    const first = twinOrder("2026-10-28T14:00:00Z", "Buy", "AMD", 1, 100, 0, "2026-10-29T06:00:00Z");
    const conversion = twinConversion("2026-10-28T14:00:30Z", "EUR", 85, 100, 0, "2026-10-29T07:00:00Z");
    const { payload } = await tool<LightyearTradesPayload>("trades").run(read("2026-10-29", [first, conversion]));
    expect(payload.created, JSON.stringify(payload)).toBe(0);
    expect(payload.mcp_held).toEqual(expect.arrayContaining([expect.objectContaining({ type: "Buy" }), expect.objectContaining({ type: "Conversion" })]));
  });

  it("waits whichever of a sale and a conversion came first", async () => {
    const sale = twinOrder("2026-10-28T14:00:30Z", "Sell", "AMD", 1, 100, 0, "2026-10-29T06:00:00Z");
    for (const time of ["2026-10-28T14:00:00Z", "2026-10-28T14:00:50Z"]) {
      const { payload } = await tool<LightyearTradesPayload>("trades").run(read("2026-10-29", [sale, twinConversion(time, "USD", 100, 85, 0, "2026-10-29T07:00:00Z")]));
      expect(payload.mcp_held ?? [], JSON.stringify(payload)).toHaveLength(2);
    }
  });
});

describe("B3: the confirmed opening belongs to its accounts", () => {
  it("shows the accounts and asks again for others", async () => {
    const twins = [twinDeposit("2025-01-02T09:00:00Z", 5000), twinOrder("2026-01-10T10:00:00Z", "Buy", "SAP", 1, 100), twinOrder("2026-03-10T10:00:00Z", "Sell", "SAP", 1, 120)];
    const call = (opening_from_history: object, over: object = {}) => ({ ...input("mcp", twins, ...MARCH, "2020-01-01"), reporting_method: "efs_micro_abridged_cost",
      cost_basis: { method: "fifo", as_of: "2026-02-28", reconciliation_id: "OPEN", complete_statement_confirmed: true, opening_from_history }, ...over });
    const trades = tool<Payload>("trades", undefined, false);
    const asked = (await trades.run(call({}))).payload;
    expect(asked, JSON.stringify(asked)).toMatchObject({ status: "opening_confirmation_required", investment_account: 1550, investment_dimension_id: null, broker_account: 1120, broker_dimension_id: null });
    expect(String(asked.next_action)).toContain("investment account 1550");
    const history = { confirmed_opening: asked.opening_confirmation };
    expect((await trades.run(call(history))).payload.plan_handle).toBeDefined();
    for (const over of [{ investment_account: 8400 }, { broker_account: 8400 }, { investment_dimension_id: 7 }, { broker_dimension_id: 7 }]) {
      const { payload } = await trades.run(call(history, over));
      expect(payload.status, JSON.stringify([over, payload])).toBe("opening_confirmation_required");
    }
  });
});

describe("B4: a large conversion whose printed rate misses its amounts", () => {
  const twins = [twinDeposit("2025-01-02T09:00:00Z", 5000), twinConversion("2025-03-10T14:59:58Z", "EUR", 1646.26, 1700, 5.76, undefined, 1.03627), twinOrder("2025-03-10T15:00:00Z", "Buy", "AMD", 10, 169.9, 1)];

  it("gives the same comparison from both sources", async () => {
    const compare_cost_methods = { to: "weighted_average", through: "2025-12-31", reporting_method: "efs_fair_value", complete_history_confirmed: true, no_valuation_adjustments_confirmed: true };
    const results = [];
    for (const source of both) {
      const { payload } = await tool<Payload>("summary", undefined, false).run({ ...input(source, twins, source === "csv" ? "2025-01-01" : "2020-01-01", "2025-12-31", source === "mcp" ? "2020-01-01" : undefined), compare_cost_methods });
      results.push(JSON.parse(JSON.stringify(payload).replace(/OR-(MCP-)?[A-F0-9]+/g, "OR")));
    }
    expect(results[1]).toEqual(results[0]);
    expect(results[1], JSON.stringify(results[1])).toMatchObject({ conversions_with_rounded_rate: 1, total_carrying_amount: { fifo_eur: 1359.2, weighted_average_eur: 1359.2 } });
  });

  it("computes the same opening, and books the dealt amounts from both sources", async () => {
    const march = [twins[0]!, twinConversion("2026-03-10T14:59:58Z", "EUR", 1646.26, 1700, 5.76, undefined, 1.03627), twinOrder("2026-03-10T15:00:00Z", "Buy", "AMD", 10, 169.9, 1)];
    for (const source of both) {
      freshCompany();
      const env = tool<LightyearTradesPayload>("trades"), { dry } = await env.book({ ...input(source, march.slice(1), ...MARCH), ...cost("efs_fair_value") });
      // EUR 1640.50 for USD 1700, the fee of 5.76 beside it.
      expect(events(env), JSON.stringify(dry.payload)).toContainEqual(expect.objectContaining({ kind: "conversion_in", usd_cents: 170000, eur_cents: 164050 }));
      expect(env.created[0]!.postings).toEqual([{ accounts_id: 8335, type: "D", amount: 5.76 }, { accounts_id: 1120, type: "C", amount: 5.76 }]);
      expect(env.created[1]!.postings).toContainEqual(expect.objectContaining({ accounts_id: 1550, type: "D", amount: 1415.84 }));
    }
    const opening = await tool<Payload>("trades", undefined, false).run({ ...input("mcp", twins, "2026-01-01", "2026-01-31", "2020-01-01"), reporting_method: "efs_fair_value",
      cost_basis: { method: "fifo", as_of: "2025-12-31", reconciliation_id: "OPEN", complete_statement_confirmed: true, opening_from_history: {} } });
    expect(opening.payload.total_carrying_eur, JSON.stringify(opening.payload)).toBe(1359.2);
  });
});

describe("a printed inverse rate that is cut off by a whole last decimal", () => {
  // 1 / 1.165 = 0.858369, printed 0.85836: times 5825 USD that is 4999.95 EUR.
  const pair = (day: string) => [twinConversion(`${day}T14:59:59Z`, "EUR", 5017.56, 5825, 17.56, undefined, 1.165), twinOrder(`${day}T15:00:00Z`, "Buy", "AMD", 32, 182, 1)];

  it.each(both)("is booked at the dealt amounts (%s)", async source => {
    const env = tool<LightyearTradesPayload>("trades"), { dry } = await env.book(input(source, pair("2026-03-10"), ...MARCH));
    expect(events(env), JSON.stringify(dry.payload)).toEqual([expect.objectContaining({ usd_cents: 582500, eur_cents: 500000 }), expect.objectContaining({ kind: "buy_relief", usd_cents: -582500 })]);
  });

  it("does not hide a rate that contradicts the amounts", async () => {
    const wrong = pair("2026-03-10");
    const rows = wrong[0]!.rows.map(row => row.map(cell => cell === "1.16500" ? "1.16600" : cell === "0.85836" ? "0.85763" : cell));
    const twins = [twinDeposit("2025-01-02T09:00:00Z", 9000), { ...wrong[0]!, rows }, wrong[1]!];
    const { payload } = await tool<Payload>("summary", undefined, false).run({ ...input("csv", twins, "2025-01-01", "2026-03-31"),
      compare_cost_methods: { to: "weighted_average", through: "2026-03-31", reporting_method: "efs_fair_value", complete_history_confirmed: true, no_valuation_adjustments_confirmed: true } });
    expect(payload.category, JSON.stringify(payload)).toBeDefined();
    const booked = await tool<LightyearTradesPayload>("trades").run(input("csv", twins.slice(1), "2026-03-01", "2026-03-31"));
    expect(booked.payload.created).toBe(0);
    expect(JSON.stringify(booked.payload)).toContain("contradict");
  });
});

describe("B5: a refused run does not remember the Lightyear account", () => {
  const bound = () => { mcpAccountBindings.reset(); return mcpAccountBindings.read() ?? []; };

  it("not after a USD opening whose history changed", async () => {
    const twins = [twinDeposit("2025-01-02T09:00:00Z", 5000), twinConversion("2025-02-10T10:00:00Z", "EUR", 401, 500, 1)];
    const args = (all: readonly Twin[]) => ({ ...input("mcp", all, ...MARCH, "2020-01-01"), mode: "opening", as_of: "2026-02-28" });
    const opening = tool<Payload>("revaluation", undefined, false);
    const dry = await opening.run(args(twins));
    const exec = await opening.run({ ...args([...twins, twinDeposit("2026-02-10T09:00:00Z", 1000)]), dry_run: false, plan_handle: dry.payload.plan_handle });
    expect(exec.payload.category, JSON.stringify(exec.payload)).toBe("plan_drift");
    expect(bound()).toEqual([]);
    const again = await opening.run(args(twins));
    expect((await opening.run({ ...args(twins), dry_run: false, plan_handle: again.payload.plan_handle })).payload.status).toBe("opening_stored");
    expect(bound()).toHaveLength(1);
  });

  it.each(["trades", "distributions"] as const)("not when the entry appeared in the books meanwhile (%s)", async name => {
    const twins = name === "trades" ? [twinOrder("2026-03-10T10:00:00Z", "Buy", "SAP", 1, 100)] : [twinIncome("2026-03-10T10:00:00Z", "Dividend", "EUR", 10)];
    const env = tool<Payload & { results: Array<{ reference: string }> }>(name);
    const args = input("mcp", twins, ...MARCH);
    const dry = await env.run(args);
    expect(dry.payload.plan_handle, JSON.stringify(dry.payload)).toBeDefined();
    const reference = /(?:OR|IN)-MCP-[A-F0-9]{32}/.exec(JSON.stringify(dry.payload))![0];
    // The journal arrives after the plan was compared with the books, before the first entry is made.
    let reads = 0;
    const list = env.api.journals.listAll;
    env.api.journals.listAll = vi.fn(async (...given: Parameters<typeof list>) => {
      if (reads++ === 2) env.ledger.set(77, { id: 77, document_number: `LY:${reference}`, title: "Lightyear", effective_date: "2026-03-10", registered: true, is_deleted: false, postings: [] });
      return list(...given);
    }) as typeof list;
    const exec = await env.run({ ...args, dry_run: false, plan_handle: dry.payload.plan_handle });
    expect(env.created, JSON.stringify(exec.payload)).toHaveLength(0);
    expect(bound()).toEqual([]);
  });
});

describe("B6 and B7: monthly entries", () => {
  it.each(both)("a month whose only movement needs no entry is recorded without one (%s)", async source => {
    const trades = tool<LightyearTradesPayload>("trades");
    const { dry, exec } = await trades.book({ ...month(input(source, [twinConversion("2026-03-13T10:00:00Z", "USD", 34, 27.2)], ...MARCH), "2026-03"),
      reporting_method: "efs_micro_abridged_cost", monthly_mixed: { ...sign, month: "2026-03" } });
    expect(exec.payload.mode, JSON.stringify([dry.payload, exec.payload])).toBe("EXECUTED");
    expect(trades.created).toHaveLength(0);
    expect(events(trades)).toEqual([expect.objectContaining({ kind: "conversion_out", state: "committed", usd_cents: -3400, eur_cents: -2720 })]);
  });

  it.each(["USD", "EUR"] as const)("goes on after a CSV month that holds the late %s purchase", async ccy => {
    const late = ccy === "USD" ? twinOrder("2026-03-31T15:00:00Z", "Buy", "AMD", 1, 100, 1, "2026-04-02T07:00:00Z") : twinOrder("2026-03-31T15:00:00Z", "Buy", "SAP", 2, 100, 1, "2026-04-02T07:00:00Z");
    const trades = tool<LightyearTradesPayload>("trades");
    const march = await trades.book({ ...input("csv", [late], ...MARCH), ...cost(), monthly_mixed: { ...sign, month: "2026-03" } });
    expect(march.exec.payload.mixed_summary, JSON.stringify([march.dry.payload, march.exec.payload])).toMatchObject({ month: "2026-03" });
    const april = twinOrder("2026-04-10T10:00:00Z", "Buy", "SAP", 1, 50);
    const missing = twinOrder("2026-03-31T17:00:00Z", "Buy", "SAP", 3, 100, 1, "2026-04-02T07:00:01Z");
    const lots = march.dry.payload.cost_basis!.closing_lots;
    const next = (twins: readonly Twin[]) => ({ ...month(input("mcp", twins, "2026-04-01", "2026-04-30", "2026-03-31"), "2026-04"), source_switch_boundary_confirmed: true, reporting_method: "efs_micro_abridged_cost",
      monthly_mixed: { ...sign, month: "2026-04" }, cost_basis: { ...sign, method: "fifo", as_of: "2026-03-31", lots } });
    const refused = await tool<Payload>("trades", trades).run(next([late, missing, april]));
    expect(refused.payload.category, JSON.stringify(refused.payload)).toBe("lightyear_booking_frequency_mismatch");
    expect(String(refused.payload.error)).toMatch(/2026-03-31 belongs to the Account Statement CSV: journal\(s\) 9001/);
    const second = tool<LightyearTradesPayload>("trades", trades);
    const { dry, exec } = await second.book(next([late, april]));
    expect(exec.payload.mixed_summary, JSON.stringify([dry.payload, exec.payload])).toMatchObject({ month: "2026-04" });
  });
});
