import { beforeEach, describe, expect, it, vi } from "vitest";
import { poolOpening, POOL_KEY, rateFetch, setupPoolTool } from "../__fixtures__/lightyear-pool-harness.js";
import { lightyearStatementCsv } from "../__fixtures__/lightyear-rows.js";
import { seeds } from "../__fixtures__/lightyear-seeds.js";
import { readFileCapped } from "../bounded-read.js";
import { resolveFileInput } from "../file-validation.js";
import type { AccountFact, SavedLot } from "../lightyear/account-facts.js";
import type { LightyearTradesPayload } from "./lightyear-investments.js";

vi.mock("../bounded-read.js", async () => ({ ...await vi.importActual<typeof import("../bounded-read.js")>("../bounded-read.js"), readFileCapped: vi.fn() }));
vi.mock("../file-validation.js", () => ({ resolveFileInput: vi.fn() }));
vi.mock("../progress.js", () => ({ reportProgress: vi.fn() }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));

// Random histories at cost, where the fee of an exchange into dollars can belong to a purchase. The ledger property test books at fair value.
const ISIN: Record<string, string> = { AMD: "US0079031078", MSFT: "US5949181045" };
const first = { reporting_method: "efs_micro_abridged_cost", cost_basis: { method: "weighted_average", as_of: "2025-12-31", reconciliation_id: "OPEN", lots: [], complete_statement_confirmed: true, balances_and_fees_reconciled: true } };
const fileOf = (account: string, from = "2025-12-18", through = "2026-10-30") => ({ file_path: `/tmp/AccountStatement-LY-${account}-${from}_${through}_en.csv` });
const tool = (facts: AccountFact[]) => setupPoolTool<LightyearTradesPayload & { error?: string }>("book_lightyear_trades", {
  investment_account: 1550, broker_account: 1120, fee_account: 8335, gain_loss_account: 8330, loss_account: 8335, fx_account: 8500, statement_exported_on: "2026-10-31",
}, { pool: facts, fetch: rateFetch("1.2100", { "2026-06-06": "1.3000", "2026-06-12": "1.1700" }) });
type Env = ReturnType<typeof tool>;

const cents = (amount: number) => Math.round(amount * 100), two = (amount: number) => amount.toFixed(2);
const random = (seed: number) => { let s = seed >>> 0; return () => { s = (s + 0x6D2B79F5) >>> 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; };
const stamp = (day: string, second: number) => `${day.slice(8)}/${day.slice(5, 7)}/2026 ${new Date(second * 1000).toISOString().slice(11, 19)}`;
const order = (ref: string, day: string, second: number, side: "Buy" | "Sell", ticker: string, quantity: number, ccy: string, price: number, fee: number) => {
  const net = cents(quantity * price) / 100, gross = side === "Buy" ? net + fee : net;
  return [stamp(day, second), "OR-" + ref, ticker, ISIN[ticker]!, side, String(quantity), ccy, String(price), two(gross), "0", two(fee), two(side === "Buy" ? net : net - fee), "0"];
};
const exchange = (ref: string, day: string, second: number, usd: number, fee: number) => {
  const eur = cents(usd * 0.8) / 100;
  return ["EUR", "USD"].map((ccy, i) => [stamp(day, second), "CN-" + ref, "", "", "Conversion", "0", ccy, "0", ...i ? [two(usd), "0.8", "0", two(usd)] : [two(-eur - fee), "1.25", two(fee), two(-eur)], "0"]);
};
interface History { rows: { day: string; row: string[] }[]; in_cost: number; spent: number }
const SHAPES = ["exact", "partial", "oversized", "late", "two exchanges", "none"] as const;
function history(seed: number): History {
  const next = random(seed), pick = <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)]!, rows: History["rows"] = [], held: Record<string, number> = { AMD: 0, MSFT: 0 }, noon = 43200;
  let in_cost = 0, spent = 0, id = 0;
  const add = (day: string, ...list: string[][]) => rows.push(...list.map(row => ({ day, row })));
  for (let group = 0; group < 6; group++) {
    // Each shape once per history, in an order of its own.
    const shape = SHAPES[(group + seed) % SHAPES.length]!, day = `2026-06-${String(3 + group * 3).padStart(2, "0")}`, ticker = pick(["AMD", "MSFT"]), quantity = pick([1, 2, 3]), price = pick([66, 63.33, 57.1]), fee = pick([0, 1, 0.35]);
    const gross = (cents(quantity * price) + cents(fee)) / 100, usd = shape === "partial" ? Math.floor(gross / 3) : shape === "oversized" ? Math.ceil(gross * 2.3) : gross, cost = pick([0.3, 0.07, 1.99]);
    if (shape !== "none") {
      add(day, ...exchange(`${seed}-${++id}`, day, noon, usd, cost));
      const part = shape === "late" || shape === "two exchanges" ? 0 : usd > gross ? Math.round(cents(cost) * cents(gross) / cents(usd)) : cents(cost);
      in_cost += part;
      spent += cents(cost) - part;
    }
    if (shape === "two exchanges") { add(day, ...exchange(`${seed}-${++id}`, day, noon + 1, 20, 0.3)); spent += 30; }
    add(day, order(`${seed}-${++id}`, day, noon + (shape === "late" ? 2 : shape === "two exchanges" ? 1 : pick([0, 1])), "Buy", ticker, quantity, "USD", price, fee));
    held[ticker]! += quantity;
    const sold = Math.min(held[ticker]!, pick([0, 1, 2])), after = `2026-06-${String(4 + group * 3).padStart(2, "0")}`;
    if (sold) { held[ticker]! -= sold; add(after, order(`${seed}-${++id}`, after, noon, "Sell", ticker, sold, pick(["EUR", "USD"]), 60, 0)); }
  }
  for (const ticker of ["AMD", "MSFT"]) if (held[ticker]) add("2026-07-15", order(`${seed}-${++id}`, "2026-07-15", noon, "Sell", ticker, held[ticker]!, "EUR", 70, 0));
  return { rows, in_cost, spent };
}
const load = (rows: History["rows"]) => vi.mocked(readFileCapped).mockImplementation(async () => Buffer.from(lightyearStatementCsv(rows.map(({ row }) => row))));
const signed = (env: Env, account: number, title = "") => [...env.ledger.values()].filter(journal => journal.title!.startsWith(title)).flatMap(journal => journal.postings!)
  .filter(p => p.accounts_id === account).reduce((sum, p) => sum + cents(p.amount!) * (p.type === "D" ? 1 : -1), 0);
const sums = (env: Env) => [1120, 1550, 8330, 8335, 8500].map(account => signed(env, account));
const carried = (lots: readonly SavedLot[] | undefined) => lots?.reduce((sum, lot) => sum + lot.carrying_cents, 0);

beforeEach(() => { vi.mocked(resolveFileInput).mockImplementation(async input => ({ path: input })); });

describe("purchases at cost", () => {
  it.each(seeds.slice(0, 6))("count each exchange fee once, in one reading and in two (history %i)", async seed => {
    const { rows, in_cost, spent } = history(seed), start = () => tool([poolOpening(300000, 240000, "1.25")]);
    const check = (env: Env, lots: readonly SavedLot[] | undefined) => {
      for (const journal of env.created) expect(journal.postings!.reduce((sum, p) => sum + cents(p.amount) * (p.type === "D" ? 1 : -1), 0), journal.title).toBe(0);
      expect(carried(lots)).toBe(signed(env, 1550));
    };
    const whole = start();
    load(rows);
    const { dry, exec } = await whole.book(first);
    expect(dry.payload, JSON.stringify(dry.payload)).toMatchObject({ skipped: 0 });
    check(whole, exec.payload.cost_basis?.closing_lots);
    // Everything is sold at the end.
    expect(signed(whole, 1550)).toBe(0);
    expect([1550, 8335].map(account => signed(whole, account, "Lightyear Conversion"))).toEqual([in_cost, spent]);
    expect((await whole.run()).payload.new_entries).toBe(0);

    const parts = start(), last = "2026-06-10";
    load(rows.filter(({ day }) => day <= last));
    const early = await parts.book({ ...first, ...fileOf("TESTACCT1", "2025-12-18", last) });
    check(parts, early.exec.payload.cost_basis?.closing_lots);
    load(rows.filter(({ day }) => day >= "2026-05-20"));
    const late = await parts.book(fileOf("TESTACCT1", "2026-05-20"));
    expect(late.dry.payload, JSON.stringify(late.dry.payload)).toMatchObject({ skipped: 0 });
    check(parts, late.exec.payload.cost_basis?.closing_lots);
    expect(sums(parts)).toEqual(sums(whole));
  }, 300_000);

  it("keep two Lightyear accounts apart that are dimensions of one broker account", async () => {
    const scope = (lightyear_account: string, broker_dimension_id: number) => ({ ...POOL_KEY, lightyear_account, broker_dimension_id });
    const accounts = [["TESTACCT1", 6], ["TESTACCT2", 7]] as const, env = tool(accounts.map(([name, dimension]) => poolOpening(0, 0, "1.25", "2025-12-31", scope(name, dimension))));
    env.api.readonly.getAccountDimensions.mockResolvedValue([6, 7].map(id => ({ id, accounts_id: 1120, title_est: `Lightyear ${id}`, is_deleted: false })));
    // The same movements in both, to the second.
    const bought = [...exchange("1", "2026-06-10", 36000, 101, 0.3), order("2", "2026-06-10", 36000, "Buy", "AMD", 1, "USD", 100, 1)].map(row => ({ day: "2026-06-10", row }));
    const sold = { day: "2026-07-20", row: order("3", "2026-07-20", 36000, "Sell", "AMD", 1, "EUR", 120, 0) };
    const onBroker = (dimension: number) => env.created.flatMap(journal => journal.postings!).filter(p => p.accounts_id === 1120 && p.accounts_dimensions_id === dimension).reduce((sum, p) => sum + cents(p.amount) * (p.type === "D" ? 1 : -1), 0);
    // The share at the ECB rate, and what was paid for it. The difference is an exchange result.
    const cost = cents(101 / 1.21) + 30, paid = 8110;
    load(bought);
    for (const [name, broker_dimension_id] of accounts) {
      const { dry, exec } = await env.book({ ...first, ...fileOf(name), broker_dimension_id });
      expect(exec.payload.created, JSON.stringify(dry.payload)).toBe(2);
      expect(carried(exec.payload.cost_basis?.closing_lots)).toBe(cost);
      expect(onBroker(broker_dimension_id)).toBe(-paid);
    }
    expect([signed(env, 1550), signed(env, 8335)]).toEqual([2 * cost, 0]);
    load([...bought, sold]);
    const { dry, exec } = await env.book({ ...fileOf("TESTACCT2"), broker_dimension_id: 7 });
    expect(exec.payload.created, JSON.stringify(dry.payload)).toBe(1);
    expect(exec.payload.cost_basis?.closing_lots).toEqual([]);
    expect([signed(env, 1550), onBroker(6), onBroker(7)]).toEqual([cost, -paid, 12000 - paid]);
  });
});
