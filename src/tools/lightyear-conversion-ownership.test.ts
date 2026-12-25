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
import { parseActivity } from "../lightyear/mcp-activity.js";
import { statementConversions } from "../lightyear/conversion-facts.js";
import { parseAccountStatement } from "../lightyear/csv.js";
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
  return { ...actual, withBookedConversions: vi.fn(async (...given: Parameters<typeof actual.withBookedConversions>) => books.ignored ? given[0] : actual.withBookedConversions(...given)) };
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
const broker = (env: Env) => env.created[0]!.postings!.filter(posting => posting.accounts_id === 1120).map(posting => [posting.type, posting.amount]);
async function bookOwner(first: Kind, usd: number, source: Source) {
  const { twins, conversion, ...booking } = owner[first](usd);
  const start = tool(booking.tool), booked = await start.book(args(booking.tool, source, twins, !!booking.monthly));
  expect(start.created, JSON.stringify([booked.dry.payload, booked.exec.payload])).toHaveLength(1);
  expect(pool(start)).toBe(100000 + booking.pool);
  return { start, twins, conversion };
}

/** Conversions of the reading that neither the saved history, a pool event or a journal, nor this answer accounts for. */
function lost(source: Source, twins: readonly Twin[], env: Env, shown: string): string[] {
  const rows = source === "csv" ? parseAccountStatement(lightyearStatementCsv(twinRows(twins))) : parseActivity(args("trades", "mcp", twins, false).mcp_activity)!.rows;
  const saved = new Set(claimed()), known = JSON.stringify([events(env), [...env.ledger.values()].map(journal => journal.document_number), history()]) + shown;
  return statementConversions(rows).flatMap(({ reference, facts }) => known.includes(reference) || saved.has(facts) ? [] : [reference]);
}
const text = (...payloads: unknown[]) => JSON.stringify(payloads);
const MORNING = "2026-03-10T09:00:00Z", NEXT = "2026-03-10T09:00:15Z";

describe.each(["csv", "mcp"] as const)("one source: what could have used a booked conversion is held, never booked another way (%s)", source => {
  // Income of 08:30 comes before the conversion, the sale of 15:00 after it.
  const cases = (["income", "sale", "standalone"] as const).flatMap(first => (["income", "sale"] as const).map(second => [first, second] as const));
  it.each([...cases, ["buy", "buy"] as const].flatMap(([first, second]) => [34, 33.99].map(usd => [first, second, usd] as const)))("%s, then %s (USD %d)", async (first, second, usd) => {
    const { start, twins } = await bookOwner(first, usd, source), next = user[second];
    const recorded = text(history()), claims = text(claimed()), logged = text(events(start)), balance = pool(start), all = [...twins, next.twin!];
    const env = tool(next.tool, start);
    const { dry, exec } = await env.book(args(next.tool, source, all, false));
    const shown = text(dry.payload, exec.payload);
    // A sale never uses a conversion made before it, so it keeps its USD. With lots, a sale from MCP of an already booked day stops the run.
    if (second === "sale" && !(source === "mcp" && first === "sale")) {
      expect(env.created, shown).toHaveLength(1);
      expect(pool(env)).toBe(balance + 3400);
      expect(text(claimed())).toBe(claims);
      return expect(lost(source, all, env, shown)).toEqual([]);
    }
    expect(env.created, shown).toHaveLength(0);
    expect(text(events(env))).toBe(logged);
    expect(text(history())).toBe(recorded);
    if (!(source === "mcp" && first === "sale" && second === "sale")) expect(shown).toMatch(/It could have used the conversion of .* on 2026-03-10 at 09:00:15 UTC, which journal\(s\) 9001 already includes/);
    expect(lost(source, all, env, shown)).toEqual([]);
  });

  it.each(["income", "sale"] as const)("%s, then a purchase that the conversion cannot have paid", async first => {
    const { start, twins } = await bookOwner(first, 34, source);
    if (source === "mcp" && first === "sale") return;
    const env = tool("trades", start), all = [...twins, user.buy.twin!];
    const { dry } = await env.book(args("trades", source, all, false));
    expect(env.created, text(dry.payload)).toHaveLength(1);
    expect(broker(env)).toEqual([["C", 30.6]]);
    expect(pool(env)).toBe(100000 - 3400);
  });

  // Rounds 4 to 6, BLOCKER 3: a sale never takes a conversion made before it, in whatever order the two tools run.
  it.each([34, 33.99].flatMap(usd => [true, false].map(tradesFirst => [usd, tradesFirst] as const)))("the morning's dividend has the conversion and the later sale keeps its USD (USD %d, trades first %s)", async (usd, tradesFirst) => {
    const twins = [twinIncome(MORNING, "Dividend", "USD", usd === 34 ? 40 : 39.99, 6), twinConversion(NEXT, "USD", usd, 27.2), user.sale.twin!];
    const shown: string[] = [], envs: Env[] = [];
    for (const name of tradesFirst ? ["trades", "distributions"] as const : ["distributions", "trades"] as const) {
      const env = tool(name, envs.at(-1)), { dry, exec } = await env.book(args(name, source, twins, false));
      shown.push(text(dry.payload, exec.payload)); envs.push(env);
      expect(env.created, shown.at(-1)).toHaveLength(1);
      expect(broker(env)).toEqual([["D", name === "trades" ? 28.33 : 27.2]]);
      expect(lost(source, twins, env, shown.at(-1)!)).toEqual([]);
    }
    expect(events(envs[1]!)).toEqual([expect.objectContaining({ kind: "sell_in", usd_cents: 3400 })]);
  });

  it("round 6: nor does a second sale take it (dividend, conversion, two sales)", async () => {
    const twins = [twinIncome(MORNING, "Dividend", "USD", 40, 6), twinConversion(NEXT, "USD", 34, 27.2), twinOrder("2026-03-10T09:00:30Z", "Sell", "MSFT", 0.5, 70, 1), twinOrder("2026-03-10T10:00:00Z", "Sell", "AMD", 0.5, 70, 1)];
    const trades = tool("trades"), { dry, exec } = await trades.book(args("trades", source, twins, false)), shown = text(dry.payload, exec.payload);
    const sales = events(trades).map(event => [event.kind, event.usd_cents]);
    // The gains file of these tests states AMD's proceeds at the conversion, so from the CSV that sale stays held for its proceeds.
    expect(sales, shown).toEqual(source === "csv" ? [["sell_in", 3400]] : [["sell_in", 3400], ["sell_in", 3400]]);
    expect(history().some(row => row.kind === "Sell" && row.conversion_reference)).toBe(false);
    expect(lost(source, twins, trades, shown)).toEqual([]);
  });

  it("round 6: nor when the conversion took only a part of the income", async () => {
    const twins = [twinIncome(MORNING, "Interest", "USD", 40), twinConversion(NEXT, "USD", 34, 27.2), user.sale.twin!];
    const income = tool("distributions"); await income.book(args("distributions", source, twins, false));
    const trades = tool("trades", income), { dry } = await trades.book(args("trades", source, twins, false));
    expect(events(trades).map(event => [event.kind, event.usd_cents]), text(dry.payload)).toEqual([["distribution_in", 4000], ["conversion_out", -3400], ["sell_in", 3400]]);
  });

  it("round 4, MAJOR: a later conversion of income that kept its USD is booked by itself", async () => {
    const early = [twinIncome(MORNING, "Dividend", "USD", 40, 6), twinConversion(NEXT, "USD", 34, 28.33), twinIncome("2026-03-10T10:00:00Z", "Interest", "USD", 34)];
    const income = tool("distributions"), first = await income.book(args("distributions", source, early, false));
    expect(income.created, text(first.dry.payload)).toHaveLength(2);
    expect(events(income)).toEqual([expect.objectContaining({ kind: "distribution_in", usd_cents: 3400 })]);
    const all = [...early, twinConversion("2026-03-10T16:00:00Z", "USD", 34, 28.33)];
    const again = tool("distributions", income);
    expect((await again.book(args("distributions", source, all, false))).exec.payload.new_entries).toBe(0);
    const trades = tool("trades", again), { dry } = await trades.book(args("trades", source, all, false));
    expect(events(trades).map(event => [event.kind, event.usd_cents]), text(dry.payload)).toEqual([["distribution_in", 3400], ["conversion_out", -3400]]);
    expect(pool(trades)).toBe(100000);
    expect(lost(source, all, trades, text(dry.payload))).toEqual([]);
  });

  it("round 4, B1: a cash-fund distribution is held beside a conversion that has its own journal", async () => {
    const { start, conversion } = await bookOwner("standalone", 34, source);
    tradeHistory.replace([]);
    const all = [twinIncome(MORNING, "Distribution", "USD", 34), conversion];
    const income = tool("distributions", start), { dry, exec } = await income.book(args("distributions", source, all, false));
    expect(income.created, text(dry.payload)).toHaveLength(0);
    expect(text(dry.payload, exec.payload)).toContain("which journal(s) 9001 already includes");
    expect(pool(income)).toBe(100000 - 3400);
  });
});

describe("one source: an income journal with a bare number and no saved history (round 3 and round 4, B2)", () => {
  const legacy = (twin: Twin, net: number, tax: number, prefix: string): Env => ({ store: tool("trades").store, ledger: new Map([[50, { id: 50, title: "Dividend", document_number: `${prefix}${twin.rows[0]![1]}`, effective_date: "2026-03-10", registered: true, is_deleted: false,
    postings: [{ accounts_id: 1120, type: "D", amount: net }, ...(tax ? [{ accounts_id: 8610, type: "D", amount: tax }] : []), { accounts_id: 8320, type: "C", amount: net + tax }] } as Journal]]) } as unknown as Env);

  it.each(["", "LY:"])("a later sale keeps its USD, and the conversion stays with the income (%s)", async prefix => {
    const income = twinIncome(MORNING, "Interest", "USD", 34), all = [income, twinConversion(NEXT, "USD", 34, 27.2), user.sale.twin!];
    const trades = tool("trades", legacy(income, 27.2, 0, prefix)), { dry } = await trades.book(args("trades", "csv", all, false));
    expect(trades.created, text(dry.payload)).toHaveLength(1);
    expect(events(trades)).toEqual([expect.objectContaining({ kind: "sell_in", usd_cents: 3400 })]);
  });

  it.each(["", "LY:"])("a conversion a cent apart and before the income is not booked by itself (%s)", async prefix => {
    const income = twinIncome(MORNING, "Dividend", "USD", 40, 6), all = [twinConversion("2026-03-10T08:00:00Z", "USD", 33.99, 27.2), income];
    const trades = tool("trades", legacy(income, 27.2, 4.8, prefix)), { dry } = await trades.book(args("trades", "csv", all, false));
    expect(trades.created, text(dry.payload)).toHaveLength(0);
    expect(events(trades)).toEqual([]);
  });

  it("a conversion that the journal may have used, but with another amount, is held and named", async () => {
    const income = twinIncome(MORNING, "Dividend", "USD", 40, 6), all = [twinConversion("2026-03-10T08:00:00Z", "USD", 33.99, 27.2), income];
    const trades = tool("trades", legacy(income, 26, 4.8, "")), { dry } = await trades.book(args("trades", "csv", all, false));
    expect(trades.created, text(dry.payload)).toHaveLength(0);
    expect(text(dry.payload)).toContain("journal(s) 50 may already include the conversion of 33.99 USD on 2026-03-10 at 08:00:00 UTC");
    expect(lost("csv", all, trades, text(dry.payload))).toEqual([]);
  });
});

describe.each([["csv", "mcp"], ["mcp", "csv"]] as const)("a day belongs to one source (%s, then %s)", (before, after) => {
  const later = (kind: "income" | "sale" | "buy") => ({ income: twinIncome("2026-03-12T08:30:00Z", "Interest", "USD", 34), sale: twinOrder("2026-03-12T15:00:00Z", "Sell", "MSFT", 0.5, 70, 1), buy: twinOrder("2026-03-12T09:00:20Z", "Buy", "MSFT", 0.5, 66, 1) })[kind];
  const saved = ["saved", "journal only"] as const;
  const cases = (["income", "buy", "sale", "standalone"] as const).flatMap(first => (["income", "buy", "sale"] as const).flatMap(second => saved.map(books => ({ first, second, books }))));

  it.each(cases)("$first, then $second: the same day is only listed, the next one booked ($books)", async ({ first, second, books: kept }) => {
    const { start, twins } = await bookOwner(first, 34, before), next = user[second];
    if (kept === "journal only") tradeHistory.replace([]);
    const logged = text(events(start)), all = [...twins, next.twin!];
    const same = tool(next.tool, start), { dry, exec } = await same.book(args(next.tool, after, all, false));
    const shown = text(dry.payload, exec.payload);
    expect(same.created, shown).toHaveLength(0);
    expect(text(events(same))).toBe(logged);
    // Sales of an earlier day stop a run with lots. Everything else is listed with the way out.
    expect(shown).toMatch(before === "csv" ? /2026-03-10 belongs to the Account Statement CSV.*Book this day from the Account Statement CSV/ : /2026-03-10 belongs to Lightyear MCP activity.*Book this day from Lightyear MCP activity/);

    const own = tool(next.tool, start), balance = pool(start);
    // Sales from MCP need lots, and lots go on from the last closing day. Without the saved history nothing goes on from a sale with lots.
    if (second === "sale" || (first === "sale" && (second === "buy" || (kept === "journal only" && before === "mcp")))) return;
    const booking = await own.book(args(next.tool, after, [...twins, later(second)], false));
    expect(own.created, text(booking.dry.payload)).toHaveLength(1);
    expect(own.created[0]).toHaveProperty("effective_date", "2026-03-12");
    expect(pool(own)).toBe(balance + (second === "buy" ? -3400 : 3400));
  });

  it("holds the half of a conversion and its purchase that lies on this side of midnight", async () => {
    const earlier = tool("trades"), day = twinOrder("2026-03-10T10:00:00Z", "Buy", "AMD", 0.5, 132, 1);
    expect((await earlier.book(args("trades", before, [day], false))).exec.payload.created).toBe(1);
    const all = [day, twinConversion("2026-03-10T23:59:50Z", "EUR", 27.3, 34, 0.1), twinOrder("2026-03-11T00:00:05Z", "Buy", "MSFT", 0.5, 66, 1)];
    const env = tool("trades", earlier), logged = text(events(env)), { dry, exec } = await env.book(args("trades", after, all, false));
    expect(env.created, text(dry.payload)).toHaveLength(0);
    expect(text(events(env))).toBe(logged);
    expect(text(dry.payload)).toContain("on the other side of midnight");
    expect(lost(after, all, env, text(dry.payload, exec.payload))).toEqual([]);
  });
});

it("a day that both sources booked, and a month mixed under 0.64, belong to neither", async () => {
  const journal = (id: number, document_number: string, effective_date: string) => [id, { id, title: "Lightyear", document_number, effective_date, registered: true, is_deleted: false,
    postings: [{ accounts_id: 1120, type: "C", amount: 10 }, { accounts_id: 1550, type: "D", amount: 10 }] } as Journal] as const;
  const day = [journal(50, "LY:OR-CSV1", "2026-03-10"), journal(51, "LY:OR-MCP-0123456789ABCDEF0123456789ABCDEF", "2026-03-10")];
  const month = [journal(60, "LY:MONTH:TESTACCT1:2026-03", "2026-03-31"), journal(51, "LY:OR-MCP-0123456789ABCDEF0123456789ABCDEF", "2026-03-20")];
  for (const [ledger, named] of [[day, /2026-03-10 belongs to neither Lightyear source.*journal\(s\) 50, 51.*Compare this row with those journals.*book it by hand with create_journal and document_number LY:/], [month, /2026-03-10 belongs to neither Lightyear source.*journal\(s\) 51, 60.*book it by hand/]] as const) {
    for (const source of ["csv", "mcp"] as const) {
      const env = tool("trades", { store: tool("trades").store, ledger: new Map(ledger) } as unknown as Env);
      const { payload } = await env.run(args("trades", source, [user.buy.twin!], false));
      expect(payload.new_entries, text(payload)).toBe(0);
      expect(text(payload)).toMatch(named);
    }
  }
});

it("a journal made by hand closes only its own day, and only for MCP", async () => {
  const ledger = new Map([[50, { id: 50, title: "aktsiad", document_number: "KD-7", effective_date: "2026-03-10", registered: true, is_deleted: false,
    postings: [{ accounts_id: 1120, type: "C", amount: 10 }, { accounts_id: 1550, type: "D", amount: 10 }] } as Journal]]);
  const twins = [twinOrder("2026-03-09T10:00:00Z", "Buy", "AMD", 0.25, 132, 1), user.buy.twin!];
  const from = async (source: Source) => { const env = tool("trades", { store: tool("trades").store, ledger } as unknown as Env); return (await env.run(args("trades", source, twins, false))).payload; };
  const mcp = await from("mcp");
  expect(mcp.new_entries, text(mcp)).toBe(1);
  expect(text(mcp)).toMatch(/On 2026-03-10 journal\(s\) 50 on the Lightyear broker account has no Lightyear reference.*book it by hand/);
  expect((await from("csv")).new_entries).toBe(2);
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

describe("round 5, BLOCKER 1: bookings of the same broker account under another Lightyear code", () => {
  const held = /2026-03-10.*journal\(s\) 9001.*TESTACCT1.*TESTACT1.*(?:lightyear_account TESTACCT1).*separate broker dimension/;
  it.each(["trades", "distributions"] as const)("are named and hold the same day (%s)", async name => {
    const twins = [name === "trades" ? twinOrder("2026-03-10T09:00:00Z", "Buy", "SAP", 1, 100) : twinIncome(MORNING, "Interest", "USD", 34)];
    const first = tool(name), booked = await first.book(args(name, "csv", twins, false));
    expect(first.created, text(booked.dry.payload)).toHaveLength(1);
    const env = tool(name, first), { dry, exec } = await env.book({ ...args(name, "mcp", twins, false), lightyear_account: "TESTACT1" });
    expect(env.created, text(dry.payload)).toHaveLength(0);
    expect(text(dry.payload, exec.payload)).toMatch(held);
  });
});

describe("round 5, BLOCKER 2: a late settlement counts as booked only by a journal of its own amount", () => {
  const buy = (time: string, price: number, booked?: string) => twinOrder(`2026-03-30T${time}Z`, "Buy", "SAP", 1, price, 0, booked);
  const csv = (twins: readonly Twin[]) => args("trades", "csv", twins, false);
  /** April from MCP, read from 1 March. */
  const april = (name: keyof typeof TOOLS, twins: readonly Twin[], extra: object = {}) => ({ ...args(name, "mcp", twins, false), reporting_method: undefined, cost_basis: undefined, ...(name === "trades" ? { source_switch_boundary_confirmed: true } : {}), ...extra,
    mcp_activity: { account_id: "acct-example", booked_through: TODAY, reconciled: true, from: "2026-04-01", through: "2026-04-30", read_from: "2026-03-01", pages: twinPages(twins) } });
  const late = "2026-04-01T09:00:00Z";
  const lots = { reporting_method: "efs_fair_value", cost_basis: { ...sign, method: "weighted_average", as_of: "2026-03-31", lots: [{ isin: "DE0007164600", reference: "LOT-SAP", acquired_on: "2026-03-30", quantity: "1", carrying_cents: 10000 }] } };

  it.each([104, 100])("two purchases of one day, one booked (second at EUR %d)", async price => {
    const first = buy("09:00:00", 100), second = buy("14:00:00", price, late), sale = twinOrder("2026-04-10T10:00:00Z", "Sell", "SAP", 1, 107);
    const march = tool("trades"), booked = await march.book(csv([first]));
    expect(march.created, text(booked.dry.payload)).toHaveLength(1);
    const env = tool("trades", march), { dry, exec } = await env.book(april("trades", [first, second, sale], lots));
    expect(env.created, text(dry.payload)).toHaveLength(0);
    expect(text(dry.payload, exec.payload)).toMatch(/2026-03-30 Buy .*SAP.*2026-03-30 belongs to the Account Statement CSV/);
  });

  it.each(["trades", "distributions"] as const)("round 6: asks for a reading that covers the whole day of a late settlement (%s)", async name => {
    const [first, second] = name === "trades" ? [buy("09:00:00", 100), buy("14:00:00", 100, late)]
      : [twinIncome("2026-03-30T09:00:00Z", "Interest", "EUR", 3), twinIncome("2026-03-30T14:00:00Z", "Interest", "EUR", 3, 0, late)];
    const sale = twinOrder("2026-04-10T10:00:00Z", "Sell", "SAP", 1, 107), more = name === "trades" ? lots : {};
    const march = tool(name); await march.book(args(name, "csv", [first], false));
    // Read from 1 April, the pages hold only what settled from then on.
    const from = (day: string, twins: readonly Twin[]) => { const given = april(name, twins, more); return { ...given, mcp_activity: { ...given.mcp_activity, read_from: day } }; };
    for (const period of [{}, { month: "2026-04", from: undefined, through: undefined }]) {
      const env = tool(name, march), given = from("2026-04-01", [second, sale]), { dry, exec } = await env.book({ ...given, mcp_activity: { ...given.mcp_activity, ...period } });
      expect(env.created, text(dry.payload)).toHaveLength(0);
      expect(text(dry.payload, exec.payload)).toMatch(/listActivity with from 2026-03-30.*read_from 2026-03-30/);
    }
    const again = tool(name, march), { dry, exec } = await again.book(from("2026-03-30", [first, second, sale]));
    expect(again.created, text(dry.payload)).toHaveLength(0);
    expect(text(dry.payload, exec.payload)).toMatch(/2026-03-30 belongs to the Account Statement CSV/);
  });

  it("the purchase that the journal does hold does not stop the next month", async () => {
    const first = buy("09:00:00", 100, late), sale = twinOrder("2026-04-10T10:00:00Z", "Sell", "SAP", 1, 107);
    const march = tool("trades"); await march.book(csv([first]));
    const env = tool("trades", march), { dry } = await env.book(april("trades", [first, sale], lots));
    expect(env.created, text(dry.payload)).toHaveLength(1);
  });

  it("interest of another amount beside a booked one is named", async () => {
    const three = twinIncome("2026-03-30T09:00:00Z", "Interest", "EUR", 3), ten = twinIncome("2026-03-30T14:00:00Z", "Interest", "EUR", 10, 0, late);
    const march = tool("distributions"); await march.book(args("distributions", "csv", [three], false));
    expect(march.created).toHaveLength(1);
    const env = tool("distributions", march), { dry, exec } = await env.book(april("distributions", [three, ten]));
    expect(env.created, text(dry.payload)).toHaveLength(0);
    expect(text(dry.payload, exec.payload)).toMatch(/2026-03-30 belongs to the Account Statement CSV/);
  });
});

it("round 5, BLOCKER 4: a journal made by hand on the day of a conversion stops the monthly journal from MCP", async () => {
  const ledger = new Map([[50, { id: 50, title: "valuutakahjum", document_number: "KD-15", effective_date: "2026-03-10", registered: true, is_deleted: false,
    postings: [{ accounts_id: 8500, type: "D", amount: 3.4 }, { accounts_id: 1120, type: "C", amount: 3.4 }] } as Journal]]);
  const conversion = twinConversion(NEXT, "USD", 34, 27.2), env = tool("trades", { store: tool("trades").store, ledger } as unknown as Env);
  const { dry } = await env.book(args("trades", "mcp", [conversion], true));
  expect(env.created, text(dry.payload)).toHaveLength(0);
  expect(events(env)).toEqual([]);
  expect(text(dry.payload)).toMatch(/On 2026-03-10 journal\(s\) 50 on the Lightyear broker account has no Lightyear reference/);
  // On a day without a movement of the month it stops nothing.
  const other = tool("trades", { store: tool("trades").store, ledger: new Map([[50, { ...ledger.get(50)!, effective_date: "2026-03-11" }]]) } as unknown as Env);
  expect((await other.book(args("trades", "mcp", [conversion], true))).exec.payload.created).toBe(1);
});

describe.each(["csv", "mcp"] as const)("round 5: every conversion of the reading is booked, held or listed (%s)", source => {
  it("lists a second conversion beside a sale and its own conversion (MAJOR 1)", async () => {
    const twins = [twinOrder(MORNING, "Sell", "AMD", 0.25, 140, 1), twinConversion(NEXT, "USD", 34, 27.2), twinConversion("2026-03-10T16:00:00Z", "USD", 34, 27.21)];
    const env = tool("trades"), { dry, exec } = await env.book(args("trades", source, twins, false)), shown = text(dry.payload, exec.payload);
    expect(env.created, shown).toHaveLength(1);
    expect(lost(source, twins, env, shown)).toEqual([]);
    expect(shown).toMatch(/2026-03-10 16:00:00 UTC: -34.00 USD, 27.21 EUR.*create_journal and document_number LY:/);
  });

  it("lists a conversion that skip_tickers none leaves out (MAJOR 4)", async () => {
    const conversion = twinConversion(NEXT, "USD", 34, 27.2), env = tool("trades"), { dry } = await env.run({ ...args("trades", source, [conversion], false), skip_tickers: "none" }).then(dry => ({ dry }));
    expect(lost(source, [conversion], env, text(dry.payload))).toEqual([]);
    expect(text(dry.payload)).toMatch(/2026-03-10 09:00:15 UTC: -34.00 USD, 27.20 EUR.*without skip_tickers/);
    const plain = tool("trades");
    expect(text((await plain.book(args("trades", source, [conversion], false))).dry.payload)).not.toContain("not booked by this run");
  });

  it("income names the conversions that the trades tool books, and none of its own", async () => {
    const twins = [twinIncome(MORNING, "Dividend", "USD", 40, 6), twinConversion(NEXT, "USD", 34, 27.2), twinConversion("2026-03-12T10:00:00Z", "USD", 50, 40),
      twinConversion("2026-03-13T09:00:00Z", "EUR", 27.3, 34, 0.1), twinOrder("2026-03-13T09:00:15Z", "Buy", "AMD", 0.25, 132, 1)];
    const income = tool("distributions"), { dry } = await income.book(args("distributions", source, twins, false)), shown = text(dry.payload);
    expect(income.created, shown).toHaveLength(1);
    expect(shown).toMatch(/2026-03-12 10:00:00 UTC: -50.00 USD, 40.00 EUR.*book_lightyear_trades/);
    expect(shown).toMatch(/2026-03-13 09:00:00 UTC/);
    expect(shown).not.toMatch(/2026-03-10 09:00:15 UTC/);
    const trades = tool("trades", income), after = await trades.book(args("trades", source, twins, false));
    expect(trades.created, text(after.dry.payload)).toHaveLength(2);
    expect(text(after.dry.payload)).not.toContain("not booked by this run");
  });
});

/** March booked from one source, then April from MCP with everything read since March. */
const nextFrom = (twins: readonly Twin[], first: "csv" | "mcp") => ({ ...args("trades", "mcp", twins, false), ...(first === "csv" ? { source_switch_boundary_confirmed: true } : {}),
  mcp_activity: { account_id: "acct-example", booked_through: TODAY, reconciled: true, from: "2026-04-01", through: "2026-04-30", read_from: "2026-03-01", pages: twinPages(twins) } });

it.each(["csv", "mcp"] as const)("round 6, MAJOR 2: a conversion that settled after its purchase was paid from the pool is listed (first %s)", async first => {
  const purchase = twinOrder("2026-03-31T09:00:15Z", "Buy", "AMD", 1, 34), conversion = twinConversion("2026-03-31T09:00:00Z", "EUR", 27.2, 34, 0, "2026-04-01T09:00:00Z");
  const march = tool("trades"); await march.book(args("trades", first, [purchase], false));
  expect(events(march)).toEqual([expect.objectContaining({ kind: "buy_relief", usd_cents: -3400 })]);
  const { payload } = await tool("trades", march).run(nextFrom([purchase, conversion, twinOrder("2026-04-10T10:00:00Z", "Buy", "SAP", 1, 100)], first));
  expect(text(payload)).toMatch(/2026-03-31 09:00:00 UTC: (?:-27.20 EUR, 34.00 USD|34.00 USD, -27.20 EUR)/);
  expect(payload.new_entries).toBe(1);
});

it.each((["csv", "mcp"] as const).flatMap(first => [34, 50].map(price => [first, price] as const)))("round 6: a conversion that its booked purchase shows is not listed (first %s, USD %d with USD 34 exchanged)", async (first, price) => {
  const twins = [twinConversion("2026-03-31T09:00:00Z", "EUR", 27.2, 34, 0, "2026-04-01T09:00:00Z"), twinOrder("2026-03-31T09:00:15Z", "Buy", "AMD", 1, price)];
  const march = tool("trades"), { dry, exec } = await march.book(args("trades", first, twins, false));
  expect(march.created, text(dry.payload, exec.payload)).toHaveLength(1);
  expect(events(march).map(event => event.usd_cents)).toEqual(price === 34 ? [] : [-1600]);
  // Without the saved orders, the entry and the pool log are the only evidence.
  process.env.EARVELDAJA_RULES_DIR = join(mkdtempSync(join(tmpdir(), "ly-owner-")), "accounting-rules");
  resetAccountingRulesCache();
  expect(history()).toEqual([]);
  const { payload } = await tool("trades", march).run(nextFrom([...twins, twinOrder("2026-04-10T10:00:00Z", "Buy", "SAP", 1, 100)], first));
  expect(text(payload)).not.toMatch(/not booked by this run/);
});

it("round 6: a sale that an older version booked with an earlier conversion keeps it", async () => {
  const sale = user.sale.twin!, twins = [twinIncome(MORNING, "Dividend", "USD", 40, 6), twinConversion(NEXT, "USD", 34, 27.2), sale];
  const old: Journal = { id: 5, document_number: `LY:${sale.rows[0]![1]}`, title: "Lightyear Sell", effective_date: "2026-03-10", registered: true, is_deleted: false,
    postings: [{ accounts_id: 1120, type: "D", amount: 27.2 }, { accounts_id: 1550, type: "C", amount: 27.2 }] };
  for (const name of ["trades", "distributions"] as const) {
    const env = tool(name); env.ledger.set(5, old);
    const { dry, exec } = await env.book(args(name, "csv", twins, false)), shown = text(dry.payload, exec.payload);
    expect(env.created, shown).toHaveLength(0);
    expect(shown).not.toMatch(/not booked by this run/);
    if (name === "distributions") expect(shown).toMatch(/lightyear_conversion_claimed.*journal\(s\) 5/);
  }
});

it.each([[27.2, false], [29, true]])("round 6: a purchase booked before with EUR %d on the broker account: its conversion is listed: %s", async (amount, listed) => {
  const twins = [twinConversion("2026-03-10T09:00:00Z", "EUR", 27.2, 34), twinOrder("2026-03-10T09:00:15Z", "Buy", "AMD", 1, 34)];
  const env = tool("trades");
  env.ledger.set(5, { id: 5, document_number: `LY:${twins[1]!.rows[0]![1]}`, title: "Lightyear Buy: 1.000000 AMD", effective_date: "2026-03-10", registered: true, is_deleted: false,
    postings: [{ accounts_id: 1550, type: "D", amount }, { accounts_id: 1120, type: "C", amount }] });
  const { payload } = await env.run(args("trades", "csv", twins, false));
  if (listed) expect(text(payload)).toMatch(/34.00 USD.*already booked \(journal 5\), but its entry does not show this conversion/);
  else expect(text(payload)).not.toMatch(/not booked by this run/);
});

it("round 5, MAJOR 2: a conversion that settled after the CSV kept its income in USD is listed", async () => {
  const interest = twinIncome("2026-03-31T09:00:00Z", "Interest", "USD", 34), conversion = twinConversion("2026-03-31T09:00:15Z", "USD", 34, 27.2, 0, "2026-04-01T09:00:00Z");
  const march = tool("distributions"); await march.book(args("distributions", "csv", [interest], false));
  expect(events(march)).toEqual([expect.objectContaining({ kind: "distribution_in" })]);
  const twins = [interest, conversion, twinOrder("2026-04-10T10:00:00Z", "Buy", "SAP", 1, 100)];
  for (const name of ["trades", "distributions"] as const) {
    const env = tool(name, march), { payload } = await env.run({ ...args(name, "mcp", twins, false), ...(name === "trades" ? { source_switch_boundary_confirmed: true } : {}),
      mcp_activity: { account_id: "acct-example", booked_through: TODAY, reconciled: true, from: "2026-04-01", through: "2026-04-30", read_from: "2026-03-01", pages: twinPages(twins) } });
    expect(text(payload)).toMatch(/2026-03-31 09:00:15 UTC: -34.00 USD, 27.20 EUR.*Book this day from the Account Statement CSV/);
    if (name === "trades") expect(payload.new_entries).toBe(1);
  }
});
