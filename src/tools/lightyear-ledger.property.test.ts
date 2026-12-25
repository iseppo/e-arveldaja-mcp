import { afterEach, beforeEach, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import {
  book, byHand, conserved, dayAfter, dayBefore, deposit, EMPTY, events, files, forgetBooks, held, journals, MARCH_FIRST, MARCH_LAST, NOISE, OLD_BOOKS, oldBooks, onAccount, open, records, revalue, same, signed, start, sums, times, TODAY,
  withLaterSale, type Books, type Method, type Part,
} from "../__fixtures__/lightyear-books.js";
import { usdAfter } from "../__fixtures__/lightyear-ledger-model.js";
import { over, seeds } from "../__fixtures__/lightyear-seeds.js";
import { history, MARCH, movement, sameSecondOrders, specs, type Row } from "../__fixtures__/lightyear-moves.js";

/**
 * The invariants of the USD ledger over random histories, with many equal amounts, close times, midnight, late settlement and
 * one-cent differences. A failure prints the seed and the history. LY_SEEDS=<count> runs more, LY_FROM=<n> starts at that seed,
 * LY_SEED=<n> runs only one.
 */
vi.mock("../bounded-read.js", async () => {
  const actual = await vi.importActual<typeof import("../bounded-read.js")>("../bounded-read.js");
  return { ...actual, readFileCapped: vi.fn() };
});
vi.mock("../file-validation.js", () => ({ resolveFileInput: vi.fn() }));
vi.mock("../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));
const now = (day: string) => vi.setSystemTime(new Date(`${day}T12:00:00Z`));
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  now(TODAY);
  vi.mocked(resolveFileInput).mockImplementation(async (path: string) => ({ path }));
  vi.mocked(readFileCapped).mockImplementation(async (path: unknown) => Buffer.from(files.get(String(path)) ?? "", "utf8"));
});
afterEach(forgetBooks);

const FORWARD = ["distributions", "trades"] as const, BACK = ["trades", "distributions"] as const;
const WHOLE = { from: MARCH_FIRST, through: MARCH_LAST }, CSV: Part = { source: "csv", ...WHOLE }, MCP: Part = { source: "mcp", ...WHOLE };
const day = (row: Row) => row.at.slice(0, 10);
/** Lightyear MCP has no references, so two equal movements in one second cannot be told apart. The reader refuses them all. */
const twins = (rows: readonly Row[]) => {
  const keys = rows.map(({ at, twin: { item } }) => JSON.stringify([at, item.type, item.instrumentId, item.amount]));
  return new Set(keys).size < keys.length;
};

/** The invariants that a history breaks. `opening` null: the company has no USD pool yet. */
async function broken(rows: Row[], split: string, opening: number | null, method: Method): Promise<string[]> {
  const usd = opening ?? 0, before = { usd, eur: usd * 0.9 }, first = opening === null ? { first: [deposit("2026-03-01T08:00:00Z")] } : {}, read = opening === null ? { readFrom: "2020-01-01" } : {};
  const begin = (noise: typeof NOISE = []) => start(method, opening, noise), run = (part: Part, order: typeof FORWARD | typeof BACK, from: Books, changed = false) => book(rows, { ...(part.source === "mcp" ? read : {}), ...part }, order, from, { ...first, changed });
  const { payable } = usdAfter(rows, usd), base = await run(CSV, FORWARD, begin()), found = conserved(base, rows, before);
  if ((base.confirmed ?? 0) + (base.balance ? 1 : 0) > (opening === null ? 1 : 0)) found.push("10 the owner is asked too often");
  // All are booked when the account could pay them in order.
  if (payable && rows.some(row => row.kind !== "fund" && times(base, row) === 0)) found.push("1 not booked although payable");
  // Nothing depends on the order of the tools, the source or unrelated journals, and a replay adds nothing.
  const check = async (name: string, other: Promise<Books>, equal = same) => { if (!equal(await other, base)) found.push(name); };
  await check("3 replay", run(CSV, BACK, base));
  await check("3 tool order", run(CSV, BACK, begin()));
  await check("3 unrelated journals", run(CSV, FORWARD, begin(NOISE)));
  const mcp = twins(rows) ? undefined : await run(MCP, FORWARD, begin());
  if (mcp) {
    if (!same(mcp, base)) found.push("3 source");
    // Somebody booked a day by hand: nothing of that day is booked, and everything not booked is named.
    const hand = await book(rows, { ...MCP, ...read, withoutLots: true }, FORWARD, start(method, opening, [byHand(split)]), first);
    if (journals(hand).some(journal => journal.effective_date === split) || events(hand).some(event => new Date(event.ts * 1000).toISOString().slice(0, 10) === split)) found.push("7 booked on a day booked by hand");
    if (held(hand).usd < 0) found.push("7 USD below zero");
    // Lightyear shows a movement only once it has settled. What a first reading could not show changes nothing.
    const early = await inTwoReadings(rows, split, begin(), { ...read }, first);
    if (payable && !same(early, base)) found.push("4 settled after the first reading");
  } else {
    const refused = await run(MCP, FORWARD, begin());
    if (!/activity_identical_items/.test(refused.text) || journals(refused).length || events(refused).length) found.push("3 equal MCP items are not refused");
  }
  // Income that an earlier version booked without a USD pool enters it later, once, as if it had always been there.
  if (!rows.some(row => row.kind === "income" && rows.some(other => other.kind === "out" && day(other) === day(row) && Math.abs(other.usd + row.usd) <= 1))) {
    const income = await book(rows, CSV, ["distributions"], begin(), first), kept = journals(income).map(journal => ({ ...journal, registered: true }));
    // It is saved with the first trade (or the month-end valuation, see the opening tests). Until then nothing has left the pool.
    const later = await run(CSV, FORWARD, { ...begin(), journals: kept, ...(opening === null ? {} : { pool: records(income).filter(record => record.record === "checkpoint") }) });
    const waits = !events(later).length && events(base).every(event => event.kind === "distribution_in");
    if (!waits && !same(later, base)) found.push("9 income without a pool record");
  }
  // A security left out of a run holds what comes after it.
  const skipped = await book(rows, { ...CSV, withoutLots: true, skip: "MSFT" }, FORWARD, begin(), first);
  found.push(...conserved(skipped, rows, before, undefined, { lots: false, skip: true }).map(name => `8 left out: ${name}`));
  if (!payable) return found;
  await check("5 monthly", run({ ...CSV, monthly: true }, FORWARD, begin()), (one, other) => sums(one) === sums(other) && JSON.stringify(held(one)) === JSON.stringify(held(other)));
  // The period split at a day, also with a change of source there, and with a reading that starts too late.
  const part: Part = { source: "csv", from: MARCH_FIRST, through: dayBefore(split) }, earlier = rows.filter(row => day(row) < split), until = usdAfter(earlier, usd);
  const kinds = (books: Books) => events(books).map(event => JSON.stringify([event.kind, event.ts, event.usd_cents])).sort();
  const seconds: Books[] = [];
  for (const [name, second] of [["4 split", { source: "csv", from: split, through: MARCH_LAST }], ["4 change of source", { source: "mcp", from: split, through: MARCH_LAST }], ["4 reading too short", { source: "mcp", from: split, through: MARCH_LAST, readFrom: split }]] as const) {
    if (second.source === "mcp" && twins(rows)) continue;
    let one = await run(part, BACK, begin());
    if (opening !== null || earlier.some(row => row.usd !== 0)) {
      one = await revalue(rows, part, one, until.usd, first.first);
      if (!records(one).some(record => record.record === "checkpoint" && record.kind === "revaluation")) { found.push("4 USD does not reconcile at the split"); break; }
    }
    const both = await run(second, FORWARD, one, second.source === "mcp");
    if (name === "4 reading too short") { if (!kinds(both).every(entry => kinds(base).includes(entry))) found.push(name); }
    else if (JSON.stringify(kinds(both)) !== JSON.stringify(kinds(base)) || (seconds[0] && !same(both, seconds[0]))) found.push(name);
    seconds.push(both);
  }
  return found;
}

/** Read on the day of the split, one or three days after it, or a week, when what settles late is still hidden. Then once more when everything has settled, from the day that the first answer names. */
async function inTwoReadings(rows: Row[], split: string, begin: Books, read: Partial<Part>, first: Parameters<typeof book>[4]): Promise<Books> {
  let readTo = split, from = split;
  for (let wait = [0, 1, 3, 7][rows.length % 4]!; wait > 0; wait--) readTo = dayAfter(readTo);
  now(readTo);
  const part: Part = { ...MCP, ...read, through: dayBefore(split), readTo };
  let one = await book(rows, part, FORWARD, begin, first);
  const end = /End the period on (\d{4}-\d\d-\d\d)/.exec(one.text)?.[1];
  if (end) { from = dayAfter(end); one = await book(rows, { ...part, through: end }, FORWARD, one, first); }
  now(TODAY);
  const two = await book(rows, { ...MCP, ...read, from }, FORWARD, one, first), start = /period that starts on or before (\d{4}-\d\d-\d\d)/.exec(two.text)?.[1];
  return start ? book(rows, { ...MCP, ...read, from: start }, FORWARD, two, first) : two;
}

it(`keeps the invariants of the USD ledger over ${seeds.length} random histories`, () => over(async seed => {
  const rows = history(seed), opening = [100000, 0, null, 100000][seed % 4]!, { payable, usd } = usdAfter(rows, 0);
  // Some accounts that start empty end with a purchase that is one cent too large.
  if (opening === 0 && seed % 8 === 1 && payable) rows.push(movement({ id: 99, at: "2026-03-13T15:00:00Z", kind: "buy", usd: usd + 1 }));
  return sameSecondOrders(rows) ? undefined : { rows, found: await broken(rows, MARCH[1 + seed % 2]!, opening, seed % 2 ? "fifo" : "weighted_average") };
}), 1_800_000);

/** Books of 0.64.0 go on with a random April. Their journals stay, and from the new start of the pool the same holds as above. */
it(`keeps them in books that 0.64.0 made, over ${seeds.length} random histories`, () => over(async seed => {
  const names = Object.keys(OLD_BOOKS), name = names[seed % names.length]!, old = OLD_BOOKS[name]!;
  // Some of them also hold a sale after everything that 0.64.0 left out of its log.
  const more = Math.floor(seed / names.length) % 3 < 2 && ["cents", "half", "kept", "midnight"].includes(name), begin = () => more ? withLaterSale(oldBooks(name)).books : oldBooks(name);
  const march = [...old.specs.map((spec, index) => movement({ ...spec, id: index + 1 })), ...(more ? [withLaterSale(oldBooks(name)).sale] : [])], april = specs(seed).map(spec => movement({ ...spec, id: spec.id + 100, at: spec.at.replace("2026-03", "2026-04") }));
  if (sameSecondOrders(april)) return undefined;
  const rows = [...march, ...april], found: string[] = [], whole: Part = { source: "csv", from: MARCH_FIRST, through: old.through ?? MARCH_LAST };
  const usd = usdAfter(march, old.opening ?? 0).usd, { payable } = usdAfter(april, usd);
  const results: Books[] = [];
  for (const source of ["csv", "mcp"] as const) {
    if (source === "mcp" && twins(rows)) continue;
    let books = begin();
    // What 0.64.0 held as a whole is booked first, as the owner would.
    if (!books.journals!.length) { books = await book(march, whole, FORWARD, books); books = { ...books, journals: journals(books) }; }
    const made = structuredClone(books.journals!), from = dayAfter(whole.through);
    // As at any month end: the USD is valued, after a new start of the pool where the tool asks for one.
    if (books.pool?.length) {
      const closed = await revalue(rows, whole, books, usd), asOf = /mode \\+"opening\\+" and as_of (\d{4}-\d\d-\d\d)/.exec(closed.text)?.[1];
      books = asOf ? await revalue(rows, whole, await open(rows, whole, closed, asOf), usd) : closed;
      if (!records(books).some(record => record.record === "checkpoint" && record.kind === "revaluation")) { found.push(`${source}: March does not close`); continue; }
    }
    const asked = books.confirmed ?? 0, state = books.env ? held(books) : EMPTY, on = (id: number) => books.env ? onAccount(books, id) : signed(made.flatMap(journal => (journal.postings ?? []).filter(posting => posting.accounts_id === id)));
    const after = await book(rows, { source, from, through: "2026-04-30" }, seed % 3 ? FORWARD : BACK, books, { changed: true });
    // The owner is asked at most once: to confirm the balance, or to state it for a file.
    if ((after.confirmed ?? 0) + (source === "csv" && after.balance ? 1 : 0) > 1) found.push(`${source}: more than one confirmation (${asked} before April)`);
    // MCP has its own references. Its books are compared with those of the CSV below.
    if (source === "csv") {
      found.push(...conserved(after, rows.filter(row => day(row) >= from), state, { broker: on(1120), fx: on(8500) }, { lots: false }));
      if (payable && april.some(row => row.kind !== "fund" && times(after, row) === 0)) found.push("1 not booked although payable");
    }
    if (made.some(journal => JSON.stringify(after.env!.ledger.get(journal.id!)) !== JSON.stringify(journal))) found.push(`${source}: a journal of 0.64.0 changed`);
    if (march.some(row => times(after, row) > 1)) found.push(`${source}: a movement of March twice`);
    results.push(after);
  }
  if (results.length === 2 && JSON.stringify([held(results[0]!), sums(results[0]!)]) !== JSON.stringify([held(results[1]!), sums(results[1]!)])) found.push("the sources differ");
  return { rows, found: found.map(entry => `${name}: ${entry}`) };
}), 1_800_000);
