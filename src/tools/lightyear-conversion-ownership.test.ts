import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { resetAccountingRulesCache } from "../accounting-rules.js";
import { lightyearStatementCsv } from "../__fixtures__/lightyear-rows.js";
import { poolOpening, rateFetch, setupPoolTool, type PoolToolEnv } from "../__fixtures__/lightyear-pool-harness.js";
import { twinConversion, twinIncome, twinOrder, twinPages, twinRows, type Twin } from "../__fixtures__/lightyear-twin.js";
import { tradeHistory } from "../lightyear/trade-history.js";
import type { Journal } from "../types/api.js";

vi.mock("../bounded-read.js", async () => {
  const actual = await vi.importActual<typeof import("../bounded-read.js")>("../bounded-read.js");
  return { ...actual, readFileCapped: vi.fn() };
});
vi.mock("../file-validation.js", () => ({ resolveFileInput: vi.fn() }));
vi.mock("../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));
/** Switched on, nothing is read from the books before pairing: only the check directly before a write is left. */
const books = vi.hoisted(() => ({ ignored: false }));
vi.mock("../lightyear/booked-conversions.js", async () => {
  const actual = await vi.importActual<typeof import("../lightyear/booked-conversions.js")>("../lightyear/booked-conversions.js");
  return { ...actual, withBookedConversions: vi.fn(async (...given: Parameters<typeof actual.withBookedConversions>) => books.ignored ? { rows: given[0], unclear: [] } : actual.withBookedConversions(...given)) };
});

const TODAY = "2026-10-31";
const ORIGINAL_RULES_DIR = process.env.EARVELDAJA_RULES_DIR;
const files = new Map<string, string>();
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(`${TODAY}T12:00:00Z`));
  process.env.EARVELDAJA_RULES_DIR = join(mkdtempSync(join(tmpdir(), "ly-owner-")), "accounting-rules");
  resetAccountingRulesCache();
  files.clear();
  books.ignored = false;
  vi.mocked(resolveFileInput).mockImplementation(async (input: string) => ({ path: input }));
  vi.mocked(readFileCapped).mockImplementation(async (path: unknown) => Buffer.from(files.get(String(path)) ?? "", "utf8"));
});
afterEach(() => {
  vi.useRealTimers();
  if (ORIGINAL_RULES_DIR === undefined) delete process.env.EARVELDAJA_RULES_DIR;
  else process.env.EARVELDAJA_RULES_DIR = ORIGINAL_RULES_DIR;
  resetAccountingRulesCache();
});

type Source = "csv" | "mcp";
type Payload = Record<string, unknown> & { plan_handle?: string };
type Env = PoolToolEnv<Payload>;
const account = { lightyear_account: "TESTACCT1", broker_account: 1120 };
const TOOLS = {
  trades: ["book_lightyear_trades", { ...account, investment_account: 1550, fee_account: 8335, gain_loss_account: 8330, loss_account: 8335, fx_account: 8500 }],
  distributions: ["book_lightyear_distributions", { ...account, income_account: 8320, tax_account: 8610, fx_source: "ecb" }],
} as const;
function tool(name: keyof typeof TOOLS, before?: Env): Env {
  const [toolName, defaults] = TOOLS[name];
  return setupPoolTool<Payload>(toolName, { ...defaults, file_path: undefined }, { fetch: rateFetch("1.25", { "2026-03-10": "1.20" }),
    ...(before ? { store: before.store, journals: [...before.ledger.values()].map(journal => ({ ...journal, registered: true })) } : { pool: [poolOpening(100000, 90000, "1.111111", "2026-02-28")] }) });
}
const sign = { complete_statement_confirmed: true, balances_and_fees_reconciled: true, reconciliation_id: "OPEN" };
const lot = (ticker: string, isin: string) => ({ isin, reference: `LOT-${ticker}`, acquired_on: "2026-01-05", quantity: "1", carrying_cents: 8000 });
const costs = { reporting_method: "efs_fair_value", cost_basis: { ...sign, method: "fifo", as_of: "2026-02-28", lots: [lot("AMD", "US0079031078"), lot("MSFT", "US5949181045")] } };
const isSale = ({ rows: [row] }: Twin) => row![4] === "Sell";
/** Lightyear's own cost of the sales: only the CSV can be booked with it. */
function gains(twins: readonly Twin[]): string {
  const path = "/tmp/CapitalGainsStatement-gains,FIFO.csv";
  files.set(path, ["Date,Ticker,Name,ISIN,Country,Asset Class,Fees (EUR),Quantity,Cost Basis (EUR),Proceeds (EUR),Capital Gains (EUR)",
    ...twins.filter(isSale).map(({ rows: [row] }) => [row![0], row![2], row![2], row![3], "United States", "equity", "0.80", row![5], "20", ...(row![2] === "AMD" ? ["28", "8"] : ["29.17", "9.17"])].join(","))].join("\n") + "\n");
  return path;
}
function args(name: keyof typeof TOOLS, source: Source, twins: readonly Twin[], monthly: boolean): Record<string, unknown> {
  const path = "/tmp/AccountStatement-LY-TESTACCT1-2026-03-01_2026-03-31_en.csv";
  files.set(path, lightyearStatementCsv(twinRows(twins)));
  return { ...(source === "csv" ? { file_path: path } : { mcp_activity: { account_id: "acct-example", booked_through: TODAY, reconciled: true, ...(monthly ? { month: "2026-03" } : { from: "2026-03-01", through: "2026-03-31" }), pages: twinPages(twins) } }),
    ...(name === "trades" ? monthly || (source === "mcp" && twins.some(isSale)) ? costs : source === "csv" ? { capital_gains_file: gains(twins) } : {} : {}), ...(monthly ? { monthly_mixed: { ...sign, month: "2026-03" } } : {}) };
}
const events = (env: Env) => (env.store.read() ?? []).filter(record => record.record === "event");
const pool = (env: Env) => 100000 + events(env).reduce((sum, event) => sum + event.usd_cents, 0);
const history = () => { tradeHistory.reset(); return tradeHistory.read() ?? []; };
/** Every claim on a conversion, by the conversion's facts. */
const claimed = () => history().flatMap(row => Object.values(row.conversion_facts ?? {}));

type Kind = "income" | "buy" | "sale" | "standalone" | "monthly";
/** The conversion at 09:00:15 (for a purchase EUR 27.30, else USD) with the movement that used it. `usd` may be a cent off that movement's USD 34. */
const owner: Record<Kind, (usd: number) => { twins: Twin[]; tool: keyof typeof TOOLS; conversion: Twin; monthly?: boolean; pool: number }> = {
  income: usd => { const conversion = twinConversion("2026-03-10T09:00:15Z", "USD", usd, 27.2); return { tool: "distributions", conversion, twins: [twinIncome("2026-03-10T09:00:00Z", "Dividend", "USD", 40, 6), conversion], pool: 0 }; },
  buy: usd => { const conversion = twinConversion("2026-03-10T09:00:15Z", "EUR", 27.3, usd, 0.1); return { tool: "trades", conversion, twins: [conversion, twinOrder("2026-03-10T09:00:16Z", "Buy", "AMD", 0.25, 132, 1)], pool: 0 }; },
  sale: usd => { const conversion = twinConversion("2026-03-10T09:00:15Z", "USD", usd, 27.2); return { tool: "trades", conversion, twins: [twinOrder("2026-03-10T09:00:00Z", "Sell", "AMD", 0.25, 140, 1), conversion], pool: 0 }; },
  standalone: usd => { const conversion = twinConversion("2026-03-10T09:00:15Z", "USD", usd, 27.2); return { tool: "trades", conversion, twins: [conversion], pool: -Math.round(usd * 100) }; },
  monthly: usd => ({ ...owner.sale(usd), monthly: true }),
};
/** A movement of USD 34 that would take the conversion. `null`: the conversion itself, read again. */
const user: Record<Kind, { twin: Twin | null; tool: keyof typeof TOOLS; pool: number; monthly?: boolean }> = {
  income: { twin: twinIncome("2026-03-10T08:30:00Z", "Interest", "USD", 34), tool: "distributions", pool: 3400 },
  buy: { twin: twinOrder("2026-03-10T09:00:20Z", "Buy", "MSFT", 0.5, 66, 1), tool: "trades", pool: -3400 },
  sale: { twin: twinOrder("2026-03-10T15:00:00Z", "Sell", "MSFT", 0.5, 70, 1), tool: "trades", pool: 3400 },
  standalone: { twin: null, tool: "trades", pool: 0 },
  monthly: { twin: twinOrder("2026-03-10T15:00:00Z", "Sell", "MSFT", 0.5, 70, 1), tool: "trades", pool: 3400, monthly: true },
};
const kinds = Object.keys(owner) as Kind[];
type Books = "saved" | "saved without facts" | "journal only";
type Outcome = "booked" | "nothing left" | "held";
/** A movement booked without the conversion, or held by a rule that has nothing to do with it. */
function expected(before: Source, after: Source, first: Kind, second: Kind, saved: Books): Outcome {
  // A month in one journal stands alone: its trades are not added to or taken out of it, and it takes no month that has entries of its own.
  if ((first === "monthly" && second !== "income") || (second === "monthly" && first !== "income")) return "held";
  // Income of 08:30 comes too late once the conversion of 09:00 has left the pool.
  if (first === "standalone" && second === "income") return "held";
  // Lots go on from the last closing day, so a day is not read twice with them. From MCP every sale needs lots.
  if ((after === "mcp" && second === "sale" && first === "buy") || (first === "sale" && second !== "income" && (before === "mcp" || after === "mcp"))) return "held";
  // The saved history is gone although the journals name their cost method or month.
  if (saved === "journal only" && second === "income" && (first === "monthly" || (first === "sale" && before === "mcp"))) return "held";
  // A month from MCP is not booked beside a conversion claimed from the CSV.
  if (saved !== "journal only" && second === "monthly" && before === "csv" && after === "mcp") return "held";
  return second === "standalone" ? "nothing left" : "booked";
}
const broker = (env: Env) => env.created[0]!.postings!.filter(posting => posting.accounts_id === 1120).map(posting => [posting.type, posting.amount]);
async function bookOwner(first: Kind, usd: number, source: Source) {
  const { twins, conversion, ...booking } = owner[first](usd);
  const start = tool(booking.tool), booked = await start.book(args(booking.tool, source, twins, !!booking.monthly));
  expect(start.created, JSON.stringify([booked.dry.payload, booked.exec.payload])).toHaveLength(1);
  expect(pool(start)).toBe(100000 + booking.pool);
  return { start, twins, conversion };
}

describe.each([["csv", "mcp"], ["mcp", "csv"], ["csv", "csv"], ["mcp", "mcp"]] as const)("a booked conversion is never available to anything else (%s, then %s)", (before, after) => {
  const cases = kinds.flatMap(first => kinds.flatMap(second => ([34, 33.99] as const).flatMap(usd => (["saved", "saved without facts", "journal only"] as const).map(saved => ({ first, second, usd, saved })))))
    .filter(({ first, second, usd, saved }) =>
      // MCP months take only conversions of exactly the trade's amount.
      !(first === "monthly" && before === "mcp" && usd !== 34) &&
      (before === after ? saved === "saved" && usd === 34 : saved === "saved" || (usd === 33.99 && first !== "monthly" && second !== "monthly") || (usd === 34 && (first === "monthly") !== (second === "monthly") && (first === "income" || second === "income"))));

  it.each(cases)("$first, then $second, USD $usd, $saved", async ({ first, second, usd, saved }) => {
    const { start, twins } = await bookOwner(first, usd, before), next = user[second];
    const claims = claimed();
    expect(claims).toHaveLength(first === "standalone" ? 0 : 1);
    if (saved === "saved without facts") tradeHistory.replace(history().map(({ conversion_facts: _facts, ...row }) => row));
    if (saved === "journal only") tradeHistory.replace([]);
    const recorded = JSON.stringify(history()), logged = JSON.stringify(events(start)), balance = pool(start);

    const env = tool(next.tool, start);
    const { dry, exec } = await env.book(args(next.tool, after, [...twins, ...(next.twin ? [next.twin] : [])], !!next.monthly));
    const shown = JSON.stringify([dry.payload, exec.payload]), outcome = expected(before, after, first, second, saved);
    if (outcome === "booked") {
      expect(env.created, shown).toHaveLength(1);
      expect(pool(env)).toBe(balance + next.pool);
      // 34 USD at the ECB rate 1.20, or from the pool at 0.90.
      expect(broker(env)).toEqual([second === "buy" ? ["C", 30.6] : ["D", 28.33]]);
      expect(claimed().filter(facts => claims.includes(facts))).toHaveLength(saved === "saved" ? claims.length : 0);
    } else {
      expect(env.created, shown).toHaveLength(0);
      expect(JSON.stringify(events(env))).toBe(logged);
      expect(JSON.stringify(history())).toBe(recorded);
      if (outcome === "nothing left") expect(dry.payload.category, shown).toBeUndefined();
      else expect(shown).toMatch(/lightyear_(trade_history|cost_basis|monthly)_review|lightyear_booking_frequency_mismatch|usd_pool_backdated_event|invalid_conversion_pair/);
    }
  });
});

describe("the examples of review round 3", () => {
  it("a sale that keeps its USD does not take the conversion of the morning's dividend", async () => {
    const morning = [twinIncome("2026-03-10T09:00:00Z", "Dividend", "USD", 40, 6), twinConversion("2026-03-10T09:00:15Z", "USD", 34, 27.2)];
    const income = tool("distributions");
    expect((await income.book(args("distributions", "csv", morning, false))).exec.payload.new_entries).toBe(1);
    const trades = tool("trades", income);
    const { dry } = await trades.book(args("trades", "mcp", [...morning, twinOrder("2026-03-10T15:00:00Z", "Sell", "AMD", 0.25, 140, 1)], false));
    expect(trades.created, JSON.stringify(dry.payload)).toHaveLength(1);
    expect(events(trades)).toEqual([expect.objectContaining({ kind: "sell_in", usd_cents: 3400, eur_cents: 2833 })]);
    expect(pool(trades)).toBe(103400);
  });

  it.each(["saved", "journal only"] as const)("an old booking that took a conversion from before the income, a cent apart, keeps it (%s)", async saved => {
    const twins = [twinConversion("2026-03-10T08:00:00Z", "USD", 33.99, 27.2), twinIncome("2026-03-10T09:00:00Z", "Dividend", "USD", 40, 6)];
    const reference = twins[1]!.rows[0]![1]!;
    const journal: Journal = { id: 50, title: "Lightyear tulu: AMD (US0079031078)", document_number: `LY:${reference}`, effective_date: "2026-03-10", registered: true, is_deleted: false,
      postings: [{ accounts_id: 1120, type: "D", amount: 27.2 }, { accounts_id: 8610, type: "D", amount: 4.8 }, { accounts_id: 8320, type: "C", amount: 32 }] };
    if (saved === "saved") tradeHistory.upsert([{ reference, conversion_reference: twins[0]!.rows[0]![1]!, date: "2026-03-10", journal_id: 50, kind: "Distribution", ticker: "", isin: "",
      postings: journal.postings!.map(posting => ({ accounts_id: posting.accounts_id, accounts_dimensions_id: null, type: posting.type as "D" | "C", amount_cents: Math.round(posting.amount * 100) })) }]);
    for (const source of ["csv", "mcp"] as const) {
      const trades = tool("trades", { store: tool("trades").store, ledger: new Map([[50, journal]]) } as unknown as Env);
      const { dry } = await trades.book(args("trades", source, twins, false));
      expect(trades.created, JSON.stringify(dry.payload)).toHaveLength(0);
      expect(events(trades)).toEqual([]);
    }
  });
});

describe("the check directly before a write does not depend on the pairing", () => {
  const pairs = (["income", "sale", "standalone"] as const).flatMap(first => (["income", "sale", "standalone", "monthly"] as const).flatMap(second => ([["csv", "mcp"], ["mcp", "csv"]] as const).map(([before, after]) => [first, second, before, after] as const)));
  it.each(pairs)("%s, then %s (%s, then %s)", async (first, second, before, after) => {
    const { start, twins, conversion } = await bookOwner(first, 34, before), next = user[second], logged = JSON.stringify(events(start));
    books.ignored = true;
    // Only the conversion and the new movement, so that nothing but the conversion itself shows the earlier booking.
    const env = tool(next.tool, start), twin = second === "income" ? twinIncome("2026-03-10T09:00:00Z", "Interest", "USD", 34) : next.twin;
    const { dry, exec } = await env.book(args(next.tool, after, [conversion, ...(twin ? [twin] : [])], !!next.monthly));
    expect(twins).toContain(conversion);
    expect(env.created, JSON.stringify([dry.payload, exec.payload])).toHaveLength(0);
    expect(JSON.stringify(events(env))).toBe(logged);
  });

  it.each(["income", "standalone"] as const)("also when the other booking is saved while this one runs (%s)", async second => {
    let refused = 0;
    for (let moment = 0; moment < 8; moment++) {
      process.env.EARVELDAJA_RULES_DIR = join(mkdtempSync(join(tmpdir(), "ly-owner-")), "accounting-rules");
      resetAccountingRulesCache();
      const conversion = twinConversion("2026-03-10T09:00:15Z", "USD", 34, 27.2), next = user[second];
      const env = tool(next.tool);
      const call = args(next.tool, "mcp", [conversion, ...(second === "income" ? [twinIncome("2026-03-10T09:00:00Z", "Interest", "USD", 34)] : [])], false);
      const { payload } = await env.run(call);
      expect(payload.plan_handle, JSON.stringify(payload)).toBeDefined();
      let reads = 0;
      const list = env.api.journals.listAll;
      const claim = () => tradeHistory.upsert([{ reference: "OR-OTHER", conversion_reference: "CN-OTHER", conversion_facts: { "CN-OTHER": "1773133215|USD|3400|EUR|2720|0|0" }, date: "2026-03-10", journal_id: 77, kind: "Sell", ticker: "AMD", isin: "US0079031078",
        postings: [{ accounts_id: 1120, accounts_dimensions_id: null, type: "D", amount_cents: 2720 }, { accounts_id: 1550, accounts_dimensions_id: null, type: "C", amount_cents: 2720 }] }]);
      env.api.journals.listAll = vi.fn(async (...given: Parameters<typeof list>) => { if (reads++ === moment) claim(); return list(...given); }) as typeof list;
      const exec = await env.run({ ...call, dry_run: false, plan_handle: payload.plan_handle });
      if (reads <= moment) break;
      refused++;
      expect(env.created, JSON.stringify([moment, exec.payload])).toHaveLength(0);
      expect(events(env)).toEqual([]);
    }
    expect(refused).toBeGreaterThan(1);
  });
});

it("two equal conversions of one second in one source stay two conversions", async () => {
  const rows = (reference: string) => twinConversion("2026-03-10T09:00:15Z", "USD", 34, 27.2).rows.map(row => [row[0]!, reference, ...row.slice(2)]);
  const trades = tool("trades"), call = args("trades", "csv", [], false);
  files.set(call.file_path as string, lightyearStatementCsv([...rows("CN-FIRST"), ...rows("CN-SECOND")]));
  const { dry } = await trades.book(call);
  expect(trades.created, JSON.stringify(dry.payload)).toHaveLength(2);
  expect(pool(trades)).toBe(93200);
});
