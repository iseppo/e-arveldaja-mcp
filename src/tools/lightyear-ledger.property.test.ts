import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { resetAccountingRulesCache } from "../accounting-rules.js";
import { lightyearStatementCsv } from "../__fixtures__/lightyear-rows.js";
import { brokerMoves, usdAfter, type Held } from "../__fixtures__/lightyear-ledger-model.js";
import { history, MARCH, sameSecondOrders, type Row } from "../__fixtures__/lightyear-moves.js";
import { BANK_JOURNAL, poolOpening, rateFetch, setupPoolTool, type PoolToolEnv } from "../__fixtures__/lightyear-pool-harness.js";
import { twinPages, twinRows } from "../__fixtures__/lightyear-twin.js";
import { tradeHistory } from "../lightyear/trade-history.js";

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

const TODAY = "2026-10-31", DAYS = MARCH, FIRST = "2026-03-01", LAST = "2026-03-31";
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

// ---- the tools -----------------------------------------------------------------
type Payload = Record<string, unknown> & { plan_handle?: string; cost_basis?: { closing_lots?: Array<{ carrying_cents: number }> } };
type Env = PoolToolEnv<Payload>;
type Name = "trades" | "distributions" | "revaluation";
type Source = "csv" | "mcp";
type Order = readonly Exclude<Name, "revaluation">[];
const account = { lightyear_account: "TESTACCT1", broker_account: 1120, file_path: undefined };
/** Journals that have nothing to do with Lightyear, or are gone. None may change anything. */
const NOISE = [null, "", "  ", "KD-15"].map((document_number, index) => ({ ...BANK_JOURNAL, id: 8900 + index, document_number }) as typeof BANK_JOURNAL);
interface Books { method: "fifo" | "weighted_average"; env?: Env; lots: unknown[]; text: string; refused?: boolean; usd: number; noise?: boolean }
const foreign = (id: number | null | undefined) => typeof id === "number" && id >= 8900 && id <= BANK_JOURNAL.id!;
function tool(name: Name, before: Books): Env {
  const { env } = before;
  return setupPoolTool<Payload>({ trades: "book_lightyear_trades", distributions: "book_lightyear_distributions", revaluation: "book_lightyear_fx_revaluation" }[name],
    { ...account, ...(name === "revaluation" ? { fx_account: 8500 } : name === "trades" ? { investment_account: 1550, fee_account: 8335, gain_loss_account: 8330, loss_account: 8335, fx_account: 8500 } : { income_account: 8320, tax_account: 8610, fx_source: "ecb" }) },
    { fetch: rateFetch("1.25", { "2026-03-11": "1.20" }),
      ...(env ? { store: env.store, journals: [...env.ledger.values()].filter(journal => journal.id !== BANK_JOURNAL.id).map(journal => ({ ...journal, registered: true })) }
        : { journals: before.noise ? NOISE : [], pool: [poolOpening(before.usd, before.usd * 0.9, "1.111111", "2026-02-28")] }) });
}
const dayBefore = (day: string) => new Date(Date.parse(day) - 86400000).toISOString().slice(0, 10);
const LOTS = [["AMD", "US0079031078"], ["MSFT", "US5949181045"]].map(([name, isin]) => ({ isin, reference: `LOT-${name}`, acquired_on: "2026-01-05", quantity: "100", carrying_cents: 300000 }));
const LOT_CENTS = 600000;
interface Part { source: Source; from: string; through: string; readFrom?: string; monthly?: boolean }

function input(part: Part, rows: readonly Row[], changed: boolean): Record<string, unknown> {
  if (part.source === "mcp") return { ...(changed ? { source_switch_boundary_confirmed: true } : {}), mcp_activity: { account_id: "acct-example", booked_through: TODAY, reconciled: true, from: part.from, through: part.through, read_from: part.readFrom ?? "2026-02-15",
    pages: twinPages(rows.filter(row => row.twin.item.bookedTime.slice(0, 10) >= (part.readFrom ?? "")).map(row => row.twin)) } };
  const path = `/tmp/AccountStatement-LY-TESTACCT1-${part.from}_${part.through}_en.csv`;
  files.set(path, lightyearStatementCsv(twinRows(rows.filter(row => row.at.slice(0, 10) >= part.from && row.at.slice(0, 10) <= part.through).map(row => row.twin))));
  return { file_path: path };
}
/** Runs both tools until neither has anything new. Every draft is confirmed before the next call. */
async function book(rows: readonly Row[], part: Part, order: Order, start: Books, changed = false): Promise<Books> {
  let now: Books = { ...start, text: "" };
  for (let round = 0; round < 4; round++) {
    const before = [now.env?.store.read()?.length ?? 0, now.env?.ledger.size ?? 0];
    now.text = "";
    for (const name of order) {
      const env = tool(name, now), given = input(part, rows, changed), sign = { complete_statement_confirmed: true, balances_and_fees_reconciled: true, reconciliation_id: `OPEN-${part.from}` };
      const args = name === "trades" ? { ...given, ...(part.monthly ? { monthly_mixed: { ...sign, month: "2026-03" } } : {}),
        reporting_method: "efs_fair_value", cost_basis: { ...sign, method: start.method, as_of: dayBefore(part.from), lots: start.lots } } : given;
      const { dry, exec } = await env.book(args), error = dry.payload.error;
      now = { ...now, env, text: now.text + JSON.stringify([dry.payload, exec.payload]) };
      // Once everything is booked, positions cannot start from the same opening again.
      if (name === "trades") now = { ...now, refused: !!error && !/contains earlier bookings|overlaps an earlier booking/.test(String(error)), lots: dry.payload.cost_basis?.closing_lots ?? now.lots };
    }
    if (round > 0 && now.env!.store.read()!.length === before[0] && now.env!.ledger.size === before[1]) break;
  }
  if (process.env.LY_SEED) console.log(JSON.stringify(part), order.join(), content(now), [...now.text.matchAll(/"(?:error|skip_reason)":"[^"]{0,420}|FX review.{0,200}/g)].map(match => match[0]));
  return now;
}
/** The USD held at the end of a part, at the rate of its last day: the next part starts there. */
async function revalue(rows: readonly Row[], part: Part, before: Books, usd: number): Promise<Books> {
  const env = tool("revaluation", before), { dry, exec } = await env.book({ ...input(part, rows, false), mode: "revalue", as_of: part.through, expected_usd_holding: usd / 100 });
  return { ...before, env, text: JSON.stringify([dry.payload, exec.payload]) };
}

// ---- the books -------------------------------------------------------------------
const records = (books: Books) => books.env!.store.read() ?? [];
const events = (books: Books) => records(books).flatMap(record => record.record === "event" ? [record] : []);
const journals = (books: Books) => [...books.env!.ledger.values()].filter(journal => !foreign(journal.id));
const signed = (postings: ReadonlyArray<{ type?: string; amount?: number }> | undefined) => (postings ?? []).reduce((sum, { type, amount }) => sum + (type === "D" ? 1 : -1) * Math.round(amount! * 100), 0);
const onAccount = (books: Books, id: number) => signed(journals(books).flatMap(journal => (journal.postings ?? []).filter(posting => posting.accounts_id === id)));
const sums = (books: Books) => JSON.stringify([1120, 1550, 8320, 8330, 8335, 8500, 8610].map(id => onAccount(books, id)));
const held = (books: Books): Held => records(books).reduce<Held>((sum, record) => record.record === "event" ? { usd: sum.usd + record.usd_cents, eur: sum.eur + record.eur_cents } : record.kind === "revaluation" ? { ...sum, eur: sum.eur + record.fx_cents } : sum, { usd: books.usd, eur: books.usd * 0.9 });
/** Everything the books hold, without references: the two sources have their own. */
const content = (books: Books) => [
  ...journals(books).map(journal => JSON.stringify([journal.effective_date, (journal.postings ?? []).map(({ accounts_id, type, amount }) => [accounts_id, type, amount]).sort()])),
  ...events(books).map(event => JSON.stringify([event.kind, event.ts, event.usd_cents, event.eur_cents])),
].sort();
const same = (one: Books, other: Books) => JSON.stringify(content(one)) === JSON.stringify(content(other));
/** How often a row is in the books: by its own entry, its pool event, or as the conversion that a trade claims. */
function times(books: Books, row: Row, saved: string): number {
  const own = Math.max(journals(books).filter(journal => journal.document_number === `LY:${row.ref}`).length, events(books).filter(event => event.ref === row.ref).length);
  return own + (row.kind === "in" || row.kind === "out" ? saved.split(`"conversion_reference":"${row.ref}"`).length - 1 : 0);
}

let method: Books["method"] = "fifo";
const WHOLE = { from: FIRST, through: LAST }, CSV = { source: "csv", ...WHOLE } as const, start = (usd: number, noise = false): Books => { freshBooks(); return { method, lots: LOTS, text: "", usd, noise }; };
const FORWARD = ["distributions", "trades"] as const, BACK = ["trades", "distributions"] as const;
/** The invariants that a history breaks. */
async function broken(rows: Row[], split: string, opening: number): Promise<string[]> {
  const found: string[] = [], { payable } = usdAfter(rows, opening), base = await book(rows, CSV, FORWARD, start(opening));
  // Every row is booked once, held or listed. All are booked when the account could pay them in order.
  tradeHistory.reset();
  const saved = JSON.stringify(tradeHistory.read() ?? []), booked = rows.filter(row => times(base, row, saved) > 0), usdRows = rows.filter(row => row.kind !== "fund");
  if (rows.some(row => times(base, row, saved) > 1)) found.push("1 booked twice");
  if (!base.refused && usdRows.some(row => !booked.includes(row) && !base.text.includes(row.ref))) found.push("1 missing");
  if (payable && booked.length < usdRows.length) found.push("1 not booked although payable");
  // Cash, USD and lots are conserved.
  const before = { usd: opening, eur: opening * 0.9 }, after = held(base);
  if (after.usd !== usdAfter(booked, opening).usd) found.push("2 pool USD is not the USD of the booked rows");
  if (after.usd === 0 && after.eur !== 0) found.push("2 EUR left without USD");
  if (onAccount(base, 1120) !== brokerMoves(booked, before, after)) found.push("2 broker account");
  if (journals(base).some(journal => signed(journal.postings) !== 0)) found.push("2 unbalanced journal");
  if (!base.refused && onAccount(base, 1550) !== base.lots.reduce<number>((sum, lot) => sum + (lot as { carrying_cents: number }).carrying_cents, 0) - LOT_CENTS) found.push("2 lots");
  // Nothing depends on the order of the tools, the source or unrelated journals, and a replay adds nothing.
  const check = async (name: string, other: Promise<Books>, equal = same) => { if (!equal(await other, base)) found.push(name); };
  await check("3 replay", book(rows, CSV, BACK, base));
  await check("3 tool order", book(rows, CSV, BACK, start(opening)));
  await check("3 source", book(rows, { source: "mcp", ...WHOLE }, FORWARD, start(opening)));
  await check("3 unrelated journals", book(rows, CSV, FORWARD, start(opening, true)));
  if (!payable) return found;
  await check("5 monthly", book(rows, { ...CSV, monthly: true }, FORWARD, start(opening)), (one, other) => sums(one) === sums(other) && JSON.stringify(held(one)) === JSON.stringify(held(other)));
  // The period split at a day, also with a change of source there, and with a reading that starts too late.
  const part = { source: "csv", from: FIRST, through: dayBefore(split) } as const, until = usdAfter(rows.filter(row => row.at.slice(0, 10) < split), opening);
  const kinds = (books: Books) => events(books).map(event => JSON.stringify([event.kind, event.ts, event.usd_cents])).sort();
  const seconds: Books[] = [];
  for (const [name, second] of [["4 split", { source: "csv", from: split, through: LAST }], ["4 change of source", { source: "mcp", from: split, through: LAST }], ["4 reading too short", { source: "mcp", from: split, through: LAST, readFrom: split }]] as const) {
    const first = await revalue(rows, part, await book(rows, part, BACK, start(opening)), until.usd);
    if (!records(first).some(record => record.record === "checkpoint" && record.kind === "revaluation")) { found.push("4 USD does not reconcile at the split"); break; }
    const both = await book(rows, second, FORWARD, first, second.source === "mcp");
    if (name === "4 reading too short") { if (!content(both).every(entry => content(seconds[0]!).includes(entry))) found.push(name); }
    else if (JSON.stringify(kinds(both)) !== JSON.stringify(kinds(base)) || (seconds[0] && !same(both, seconds[0]))) found.push(name);
    seconds.push(both);
  }
  return found;
}

const only = process.env.LY_SEED, seeds = only ? [Number(only)] : Array.from({ length: Number(process.env.LY_SEEDS ?? 60) }, (_, index) => index + 1);
it(`keeps the invariants of the USD ledger over ${seeds.length} random histories`, async () => {
  const failures: string[] = [], counts = new Map<string, number>();
  let used = 0;
  for (const seed of seeds) {
    const rows = history(seed);
    if (sameSecondOrders(rows)) continue;
    used++;
    method = seed % 2 ? "fifo" : "weighted_average";
    const found = await broken(rows, DAYS[1 + seed % 2]!, seed % 3 ? 100000 : 0);
    for (const name of found) counts.set(name, (counts.get(name) ?? 0) + 1);
    if (found.length) failures.push(`seed ${seed}: ${found.join(", ")}\n${rows.map(row => `  ${row.at} ${row.kind} USD ${row.usd} EUR ${row.eur} settled ${row.twin.item.bookedTime.slice(0, 10)}`).join("\n")}`);
  }
  expect(failures, `${failures.length} of ${used} histories: ${JSON.stringify([...counts].sort())}\n${failures.slice(0, 5).join("\n")}`).toEqual([]);
}, 600_000);
