import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { resetAccountingRulesCache } from "../accounting-rules.js";
import { lightyearStatementCsv } from "../__fixtures__/lightyear-rows.js";
import { modelLedger, unclearSecond, type Move } from "../__fixtures__/lightyear-ledger-model.js";
import { BANK_JOURNAL, poolOpening, rateFetch, setupPoolTool, type PoolToolEnv } from "../__fixtures__/lightyear-pool-harness.js";
import { twinConversion, twinIncome, twinOrder, twinPages, twinRows, type Twin } from "../__fixtures__/lightyear-twin.js";
import { tradeHistory } from "../lightyear/trade-history.js";
import { parseActivity } from "../lightyear/mcp-activity.js";

/**
 * The invariants of the USD ledger over random histories, with many equal amounts, close times, midnight, late settlement and
 * one-cent differences. A failure prints the seed and the history. LY_SEEDS=<count> runs more, LY_SEED=<n> only one.
 */
vi.mock("../bounded-read.js", async () => {
  const actual = await vi.importActual<typeof import("../bounded-read.js")>("../bounded-read.js");
  return { ...actual, readFileCapped: vi.fn() };
});
vi.mock("../file-validation.js", () => ({ resolveFileInput: vi.fn() }));
vi.mock("../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));

const TODAY = "2026-10-31", DAYS = ["2026-03-10", "2026-03-11", "2026-03-12"], FIRST = "2026-03-01", LAST = "2026-03-31";
const ORIGINAL_RULES_DIR = process.env.EARVELDAJA_RULES_DIR;
const files = new Map<string, string>();
const freshBooks = () => { process.env.EARVELDAJA_RULES_DIR = join(mkdtempSync(join(tmpdir(), "ly-ledger-")), "accounting-rules"); resetAccountingRulesCache(); };
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(`${TODAY}T12:00:00Z`));
  vi.mocked(resolveFileInput).mockImplementation(async (input: string) => ({ path: input }));
  vi.mocked(readFileCapped).mockImplementation(async (path: unknown) => Buffer.from(files.get(String(path)) ?? "", "utf8"));
});
afterEach(() => {
  vi.useRealTimers();
  if (ORIGINAL_RULES_DIR === undefined) delete process.env.EARVELDAJA_RULES_DIR;
  else process.env.EARVELDAJA_RULES_DIR = ORIGINAL_RULES_DIR;
  resetAccountingRulesCache();
});

// ---- histories ---------------------------------------------------------------
interface Row extends Move { twin: Twin; ref: string }
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => { state = (state + 0x6D2B79F5) >>> 0; let t = Math.imul(state ^ (state >>> 15), 1 | state); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
export function history(seed: number): Row[] {
  const next = random(seed), pick = <T>(from: readonly T[]) => from[Math.floor(next() * from.length)]!;
  const rows: Row[] = [], bases = [pick(["09:00:00", "23:59:30"]), "14:00:00"];
  for (let id = 1, count = 3 + Math.floor(next() * 5); id <= count; id++) {
    const kind = pick(["income", "buy", "buy", "sell", "in", "in", "out"] as const);
    const start = Date.parse(`${pick(DAYS)}T${pick(bases)}Z`), at = new Date(start + 1000 * pick([0, 0, 1, 20, 45, 60, 61, 3600])).toISOString().slice(0, 19) + "Z";
    const settled = new Date(Date.parse(at) + 86400000 * pick([0, 0, 1, 3])).toISOString().slice(0, 19) + "Z";
    const conversion = kind === "in" || kind === "out", usd = conversion ? pick([5000, 5000, 3000]) : pick([5000, 5000, 5001, 4999, 8000]), fee = conversion ? pick([0, 0, 0.35]) : 0;
    const eur = kind === "out" ? Math.round((usd - fee * 100) / 1.25) : usd / 1.25;
    const twin = kind === "income" ? twinIncome(at, "Dividend", "USD", usd / 100, 0, settled) : kind === "in" ? twinConversion(at, "EUR", eur / 100 + fee, usd / 100, fee, settled)
      : kind === "out" ? twinConversion(at, "USD", usd / 100, eur / 100, fee, settled) : twinOrder(at, kind === "buy" ? "Buy" : "Sell", id % 2 ? "AMD" : "MSFT", 1, usd / 100, 0, settled);
    const ref = `${twin.rows[0]![1]}${id}`;
    twin.rows = twin.rows.map(row => row.map((value, index) => index === 1 ? ref : value));
    rows.push({ id, at, kind, usd, eur, settled: settled.slice(0, 10), twin, ref });
  }
  return rows.sort((a, b) => a.at.localeCompare(b.at));
}
/** The statement does not show the order of these: two orders of one security in one second. */
const sameSecondOrders = (rows: readonly Row[]) => rows.some(row => rows.some(other => other.id < row.id && other.at === row.at && other.twin.rows[0]![2] === row.twin.rows[0]![2] && [row, other].every(({ kind }) => kind === "buy" || kind === "sell")));
const RATES: Record<string, { usd: number; eur: number }> = { "2026-03-11": { usd: 6, eur: 5 } };
const rate = (day: string) => RATES[day] ?? { usd: 5, eur: 4 };
const OPENING = { usd: 1000000, eur: 900000 };

// ---- the tools -----------------------------------------------------------------
type Payload = Record<string, unknown> & { plan_handle?: string; cost_basis?: { closing_lots?: unknown[] } };
type Env = PoolToolEnv<Payload>;
type Name = "trades" | "distributions" | "revaluation";
type Source = "csv" | "mcp";
const account = { lightyear_account: "TESTACCT1", broker_account: 1120, file_path: undefined };
function tool(name: Name, before?: Env): Env {
  return setupPoolTool<Payload>({ trades: "book_lightyear_trades", distributions: "book_lightyear_distributions", revaluation: "book_lightyear_fx_revaluation" }[name],
    { ...account, ...(name === "revaluation" ? { fx_account: 8500 } : name === "trades" ? { investment_account: 1550, fee_account: 8335, gain_loss_account: 8330, loss_account: 8335, fx_account: 8500 } : { income_account: 8320, tax_account: 8610, fx_source: "ecb" }) },
    { fetch: rateFetch("1.25", { "2026-03-11": "1.20" }), ...(before ? { store: before.store, journals: [...before.ledger.values()].filter(journal => journal.id !== BANK_JOURNAL.id).map(journal => ({ ...journal, registered: true })) }
      : { pool: [poolOpening(OPENING.usd, OPENING.eur, "1.111111", "2026-02-28")] }) });
}
const dayBefore = (day: string) => new Date(Date.parse(day) - 86400000).toISOString().slice(0, 10);
const LOTS = [["AMD", "US0079031078"], ["MSFT", "US5949181045"]].map(([name, isin]) => ({ isin, reference: `LOT-${name}`, acquired_on: "2026-01-05", quantity: "100", carrying_cents: 300000 }));
interface Part { source: Source; from: string; through: string }
interface Books { env?: Env; lots: unknown[]; text: string; refused?: boolean }

function input(part: Part, rows: readonly Row[], changed: boolean): Record<string, unknown> {
  if (part.source === "mcp") return { ...(changed ? { source_switch_boundary_confirmed: true } : {}), mcp_activity: { account_id: "acct-example", booked_through: TODAY, reconciled: true, from: part.from, through: part.through, read_from: "2026-02-15",
    pages: twinPages(rows.map(row => row.twin)) } };
  const path = `/tmp/AccountStatement-LY-TESTACCT1-${part.from}_${part.through}_en.csv`;
  files.set(path, lightyearStatementCsv(twinRows(rows.filter(row => row.at.slice(0, 10) >= part.from && row.at.slice(0, 10) <= part.through).map(row => row.twin))));
  return { file_path: path };
}
/** Runs both tools until neither has anything new. Every draft is confirmed before the next call. */
async function book(rows: readonly Row[], part: Part, order: readonly Name[], start: Books, changed = false): Promise<Books> {
  let { env, lots } = start, text = "", refused = false;
  for (let round = 0; round < 4; round++) {
    const before = [env?.created.length ?? 0, env?.store.read()?.length ?? 0, env?.ledger.size ?? 0];
    text = "";
    for (const name of order) {
      const now = tool(name, env), given = input(part, rows, changed);
      const args = name === "trades" ? { ...given, reporting_method: "efs_fair_value", cost_basis: { complete_statement_confirmed: true, balances_and_fees_reconciled: true, reconciliation_id: `OPEN-${part.from}`, method: "fifo", as_of: dayBefore(part.from), lots: start.lots } } : given;
      const { dry, exec } = await now.book(args);
      text += JSON.stringify([dry.payload, exec.payload]);
      // Once everything is booked, positions cannot start from the same opening again.
      if (name === "trades") refused = !!dry.payload.error && !/contains earlier bookings/.test(String(dry.payload.error));
      if (name === "trades") lots = dry.payload.cost_basis?.closing_lots ?? lots;
      env = now;
    }
    if (round > 0 && env!.store.read()!.length === before[1] && env!.ledger.size === before[2]) break;
  }
  if (process.env.LY_SEED) console.log(JSON.stringify(part), order.join(), content({ env, lots, text }), [...text.matchAll(/"(?:error|skip_reason)":"[^"]{0,420}|FX review.{0,200}/g)].map(match => match[0]));
  return { env, lots, text, refused };
}
/** The USD held at the end of a part, at the rate of its last day: the next part starts there. */
async function revalue(rows: readonly Row[], part: Part, before: Books, usd: number): Promise<Books> {
  const env = tool("revaluation", before.env), { dry, exec } = await env.book({ ...input(part, rows, false), mode: "revalue", as_of: part.through, expected_usd_holding: usd / 100 });
  return { ...before, env, text: JSON.stringify([dry.payload, exec.payload]) };
}
const events = (books: Books) => (books.env!.store.read() ?? []).filter(record => record.record === "event");
const roles = (books: Books) => events(books).map(event => JSON.stringify([event.kind, event.ts, event.usd_cents])).sort();
/** Everything the books hold, without references: the two sources have their own. */
const content = (books: Books) => [
  ...[...books.env!.ledger.values()].filter(journal => journal.id !== BANK_JOURNAL.id).map(journal => JSON.stringify([journal.effective_date, (journal.postings ?? []).map(({ accounts_id, type, amount }) => [accounts_id, type, amount]).sort()])),
  ...events(books).map(event => JSON.stringify([event.kind, event.ts, event.usd_cents, event.eur_cents])),
].sort();

/** What the pool log holds now. */
const held = (books: Books) => (books.env!.store.read() ?? []).reduce((sum, record) => record.record === "event" ? { usd: sum.usd + record.usd_cents, eur: sum.eur + record.eur_cents } : { ...sum, eur: sum.eur + record.fx_cents }, { ...OPENING });
const WHOLE = { from: FIRST, through: LAST }, start = (): Books => { freshBooks(); return { lots: LOTS, text: "" }; };
/** The invariants that a history breaks. */
async function broken(rows: Row[], split: string): Promise<string[]> {
  const found: string[] = [], model = modelLedger(rows, OPENING, rate);
  const clean = !!model.pool;
  const base = await book(rows, { source: "csv", ...WHOLE }, ["distributions", "trades"], start());
  // 1. Every row is booked once, held or listed.
  tradeHistory.reset();
  const saved = JSON.stringify(tradeHistory.read() ?? []), numbers = [...base.env!.ledger.values()].map(journal => journal.document_number);
  for (const row of rows) {
    const own = numbers.filter(number => number === `LY:${row.ref}`).length, pooled = events(base).filter(event => event.ref === row.ref).length;
    const claims = saved.split(`"conversion_reference":"${row.ref}"`).length - 1, conversion = row.kind === "in" || row.kind === "out";
    const times = conversion ? Math.max(own, pooled) + claims : Math.max(own, pooled);
    if (times > 1) found.push("1 booked twice");
    // A run that is refused books nothing of its tool and says why.
    if (times === 0 && !base.text.includes(row.ref) && !base.refused) found.push("1 missing");
    if (times === 0 && clean) found.push("1 not booked although clear");
  }
  // 2. The pool holds what the model says.
  if (model.pool) {
    const { usd, eur } = held(base);
    if (usd !== model.pool.usd) found.push("2 pool USD");
    else if (eur !== model.pool.eur) found.push("2 pool EUR");
  }
  // 3. Nothing depends on the order of the tools, the source or the periods, and a replay adds nothing.
  const expected = content(base), differs = (other: Books) => JSON.stringify(content(other)) !== JSON.stringify(expected);
  if (differs(await book(rows, { source: "csv", ...WHOLE }, ["trades", "distributions"], base))) found.push("3 replay");
  if (differs(await book(rows, { source: "csv", ...WHOLE }, ["trades", "distributions"], start()))) found.push("3 tool order");
  if (differs(await book(rows, { source: "mcp", ...WHOLE }, ["distributions", "trades"], start()))) found.push("3 source");
  if (clean) for (const [name, second] of [["3 split", "csv"], ["4 switch", "mcp"]] as const) {
    const part = { source: "csv", from: FIRST, through: dayBefore(split) } as const, early = rows.filter(row => row.at.slice(0, 10) < split);
    const until = modelLedger(early, OPENING, rate).pool!, after = modelLedger(rows, OPENING, rate, part.through).pool!;
    const first = await revalue(rows, part, await book(rows, part, ["trades", "distributions"], start()), until.usd);
    if (!(first.env!.store.read() ?? []).some(record => record.record === "checkpoint" && record.kind === "revaluation")) { found.push(`${name}: USD does not reconcile`); continue; }
    const both = await book(rows, { source: second, from: split, through: LAST }, ["distributions", "trades"], first, second === "mcp");
    if (JSON.stringify(roles(both)) !== JSON.stringify(roles(base))) found.push(name);
    else if (held(both).usd !== after.usd || held(both).eur !== after.eur) found.push(`${name}: pool EUR`);
  }
  return [...new Set(found)];
}

const only = process.env.LY_SEED, seeds = only ? [Number(only)] : Array.from({ length: Number(process.env.LY_SEEDS ?? 60) }, (_, index) => index + 1);
it(`keeps the invariants of the USD ledger over ${seeds.length} random histories`, async () => {
  const failures: string[] = [], counts = new Map<string, number>();
  let used = 0;
  for (const seed of seeds) {
    const rows = history(seed), model = modelLedger(rows, OPENING, rate);
    if (sameSecondOrders(rows) || unclearSecond(rows, model.roles)) continue;
    used++;
    const found = await broken(rows, DAYS[1 + seed % 2]!);
    for (const name of found) counts.set(name, (counts.get(name) ?? 0) + 1);
    if (found.length) failures.push(`seed ${seed}: ${found.join(", ")}\n${rows.map(row => `  ${row.at} ${row.kind} ${row.usd} settled ${row.settled}: ${model.roles.get(row.id)}`).join("\n")}`);
  }
  expect(failures, `${failures.length} of ${used} histories: ${JSON.stringify([...counts].sort())}\n${failures.slice(0, 5).join("\n")}`).toEqual([]);
}, 600_000);
