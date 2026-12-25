import { afterEach, beforeEach, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import {
  book, conserved, dayAfter, dayBefore, deposit, events, files, forgetBooks, held, input, journals, MARCH_FIRST, MARCH_LAST, mcpRef, named, open, openings, OTHER_ID, rateOf, records, revalue, same, start, times, TODAY, tool, usdOn,
  type Books, type Method, type Part, type Source,
} from "../__fixtures__/lightyear-books.js";
import { usdAfter, valued } from "../__fixtures__/lightyear-ledger-model.js";
import { history, movement, sameSecondOrders, type Row } from "../__fixtures__/lightyear-moves.js";
import { over, seeds } from "../__fixtures__/lightyear-seeds.js";
import type { Journal } from "../types/api.js";

/**
 * Every movement that Lightyear shows is in the books once, or an answer names it. Over random histories with a journal made
 * by hand, a reading that starts in the middle of the account's life, a month without trades, movements that settle after a
 * change of source, and a deleted draft. Equal EUR amounts in two currencies are among the histories.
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

const BOTH = ["distributions", "trades"] as const, OPENING = 1_000_000;
const sourceOf = (seed: number): Source => seed % 3 ? "csv" : "mcp", methodOf = (seed: number): Method => seed % 2 ? "fifo" : "weighted_average";
const day = (row: Row) => row.at.slice(0, 10), plus = (from: string, days: number) => { let to = from; for (let n = 0; n < days; n++) to = dayAfter(to); return to; };
/** Neither booked nor named, or booked twice. */
const lost = (books: Books, rows: readonly Row[]) => rows.flatMap(row => row.kind === "fund" ? [] : times(books, row) > 1 ? ["booked twice"] : times(books, row) === 0 && !named(books, row) ? [`neither booked nor named: ${row.kind}`] : []);
const usable = (rows: readonly Row[], source: Source) => !sameSecondOrders(rows) &&
  (source === "csv" || new Set(rows.map(({ at, twin: { item } }) => JSON.stringify([at, item.type, item.instrumentId, item.amount]))).size === rows.length);

/** One entry for one to three rows, dated on the day of the last one, on its settlement day or up to a week later. */
it(`an entry made by hand holds its rows until the owner has answered, over ${seeds.length} random histories`, () => over(async seed => {
  const rows = history(seed), source = sourceOf(seed), part: Part = { source, from: MARCH_FIRST, through: MARCH_LAST, withoutLots: true }, before = { usd: OPENING, eur: OPENING * 0.9 };
  if (!usable(rows, source)) return undefined;
  const begin = (journals: Journal[] = []) => start(methodOf(seed), OPENING, journals), base = await book(rows, part, BOTH, begin()), booked = rows.filter(row => times(base, row) > 0);
  const { steps } = valued(booked, before, rateOf), from = seed % (booked.length || 1), chosen = booked.slice(from, from + 1 + seed % 3), whole = chosen.reduce((sum, row) => sum + steps.get(row.id)!.broker, 0),
    // A conversion without a fee moves nothing on the account, so nothing can show that a numbered entry was meant for it too.
    isExact = Math.floor(seed / 4) % 4 > 1 && whole !== 0 && steps.get(chosen[0]!.id)!.broker === whole, covered = isExact ? chosen.slice(0, 1) : chosen, broker = covered.reduce((sum, row) => sum + steps.get(row.id)!.broker, 0);
  if (!broker) return undefined;
  const last = covered.at(-1)!, date = [last.twin.item.bookedTime.slice(0, 10), plus(day(last), seed % 8)][Math.floor(seed / 2) % 2]!;
  // Three days between the first and the last at most, and three more to a settlement.
  if (date > plus(day(covered[0]!), 7)) return undefined;
  const result = covered.every(row => row.kind === "income" || row.kind === "eurincome") ? 8400 : 1550;
  const hand = { id: 8960, document_number: [null, "KD-7", covered[0]!.ref, `LY:${covered[0]!.ref}`][Math.floor(seed / 4) % 4], title: "Käsitsi", operation_type: "ENTRY", effective_date: date, registered: true, is_deleted: false,
    postings: [{ accounts_id: 1120, type: broker < 0 ? "C" : "D", amount: Math.abs(broker) / 100 }, { accounts_id: result, type: broker < 0 ? "D" : "C", amount: Math.abs(broker) / 100 }] } as unknown as Journal;
  // A Lightyear number names its row. With the amount of that one row there is nothing to ask. For the MCP it is a number of the statement file, so the days up to it are closed and named.
  const isNumbered = covered[0]!.ref === hand.document_number?.replace("LY:", ""), isSettled = isNumbered && covered.length === 1 && source === "csv";
  const after = await book(rows, part, BOTH, begin([hand])), pool = openings(after).at(-1)!, kept = rows.filter(row => !isSettled || !covered.includes(row)), found = lost(after, kept);
  // The entry of one USD income enters the pool as it is. It has no line for the tax, so the sums of the accounts say nothing then.
  const isTaken = (books: Books, row: Row) => events(books).some(event => event.journal_id === 8960 && event.ref === row.ref), isAgain = (books: Books, row: Row) => times(books, row) > (isTaken(books, row) ? 1 : 0) || journals(books).some(journal => journal.document_number === `LY:${row.ref}`);
  if (!covered.some(row => isTaken(after, row))) found.push(...conserved(after, kept.filter(row => day(row) > pool.as_of), { usd: pool.usd_cents, eur: pool.eur_cents }, undefined, { lots: false }));
  else if (!isSettled || covered[0]!.usd === 0) found.push("an entry that books more than an income is in the pool");
  for (const row of covered) if (isAgain(after, row)) found.push(`${source}: ${row.kind} booked again beside an entry for ${covered.length} row(s)`);
  if (!isSettled && !after.text.includes("8960")) found.push("the entry is not named");
  // The answer: these rows, or none of them. It is not asked again.
  const others = rows.filter(row => !covered.includes(row)), yes = await book(rows, { ...part, own: new Map([[8960, covered]]) }, BOTH, after), again = await book(rows, part, BOTH, yes);
  if (covered.some(row => isAgain(yes, row) || isAgain(again, row))) found.push("booked again after the owner's answer");
  if (!same(yes, again)) found.push("another run changes something");
  if (/"code":"lightyear_own_entry"/.test(again.text)) found.push("asked again");
  found.push(...lost(yes, others).map(name => `after the answer: ${name}`));
  if (!(isNumbered && source === "mcp") && covered.every(row => row.usd === 0) && others.some(row => times(yes, row) !== times(base, row))) found.push("the answer holds more than its rows");
  // A Lightyear number names its row, whatever the owner says about the others.
  if (isNumbered) return { rows, found };
  const none = await book(rows, { ...part, own: new Map([[8960, []]]) }, BOTH, begin([hand]));
  if (!same(none, base)) found.push("not everything is booked beside an entry that books none of it");
  return { rows, found };
}), 1_800_000);

it(`a reading that starts while USD is held never starts the pool at zero, over ${seeds.length} random histories`, () => over(async seed => {
  const rows = history(seed), source = sourceOf(seed);
  if (!usable(rows, source) || rows.every(row => row.usd === 0)) return undefined;
  const past = [deposit("2026-01-02T08:00:00Z"), movement({ id: 99, at: "2026-02-02T10:00:00Z", kind: "in", usd: OPENING }).twin];
  const begin = { ...start(methodOf(seed), null), unseen: OPENING, past }, part: Part = { source, from: MARCH_FIRST, through: MARCH_LAST };
  const after = await book(rows, part, BOTH, begin, { first: [deposit("2026-03-01T08:00:00Z")] }), found = lost(after, rows), opening = openings(after).at(-1);
  if (after.unopened) found.push(`${source}: the owner cannot open with the USD that is there`);
  if (opening && opening.usd_cents !== usdOn(rows, begin, opening.as_of)) found.push(`${source}: starts at USD ${opening.usd_cents}`);
  if (!rows.every(row => row.kind === "fund" || times(after, row))) found.push("not everything is booked after the owner's answer");
  else if (opening) found.push(...conserved(after, rows, { usd: opening.usd_cents, eur: opening.eur_cents }));
  return { rows, found };
}), 1_800_000);

/** March is one monthly journal, made on 1 April. What settles later shows in the reading of April, which has no trades of its own. */
it(`a month without trades still names what settled late, over ${seeds.length} random histories`, () => over(async seed => {
  const late = [seed % 5 ? 1 : 0, seed % 3 ? 1 : 0, seed % 2].flatMap((there, index) => there ? [movement({ id: 10 + index, at: `2026-03-31T1${index}:00:00Z`, kind: "eurbuy", usd: [17100, 17100, 5000][index]!, days: 1 + (seed + index) % 3 })] : []);
  const income = seed % 2 ? [movement({ id: 20, at: "2026-04-14T09:00:00Z", kind: "eurincome", usd: 800 })] : [];
  const rows = [movement({ id: 1, at: "2026-03-20T10:00:00Z", kind: "eurbuy", usd: 15100 }), ...late, ...income];
  now("2026-04-01");
  const march = await book(rows, { source: "mcp", from: MARCH_FIRST, through: MARCH_LAST, month: "2026-03", readTo: "2026-04-01", monthly: true }, BOTH, start(methodOf(seed), 0));
  now("2026-05-04");
  const part: Part = { source: "mcp", from: "2026-04-01", through: "2026-04-30", month: "2026-04", readFrom: "2026-03-18", readTo: "2026-05-04", ...(seed % 4 < 2 ? { monthly: true } : {}) };
  const april = await book(rows, part, BOTH, march), parsed = await tool("parse", april).text({ ...input(part, rows), include_rows: true });
  const found: string[] = [];
  // What had settled on 1 April is in the journal of March.
  for (const row of late.filter(row => row.twin.item.bookedTime.slice(0, 10) > "2026-04-01")) {
    if (times(april, row)) found.push("booked in a month that is closed");
    if (!named(april, row)) found.push("the booking tools do not name it");
    if (!named({ ...april, text: parsed }, row)) found.push("the parser does not name it");
  }
  if (!journals(march).length || income.some(row => !times(april, row))) found.push("a clean movement is not booked");
  return { rows, found };
}), 1_800_000);

/** The CSV was downloaded the day after the split. What settled later is only in the MCP reading that follows it. */
it(`a change of source names what the file could not show, over ${seeds.length} random histories`, () => over(async seed => {
  const split = `2026-03-1${1 + seed % 2}`, eve = dayBefore(split), usd = [5000, 10000, 3001][seed % 3]!;
  // Two conversions that leave the USD as it was, and a purchase that shows whose day it is.
  const pair = seed % 4 ? [movement({ id: 90, at: `${eve}T16:00:00Z`, kind: "in", usd, fee: 28, days: 2 }), movement({ id: 91, at: `${eve}T16:30:00Z`, kind: "out", usd, fee: 35, days: 2 })] : [];
  const rows = [...history(seed), movement({ id: 92, at: `${eve}T08:00:00Z`, kind: "eurbuy", usd: 15100 }), ...pair].sort((a, b) => a.at.localeCompare(b.at));
  if (!usable(rows, "mcp")) return undefined;
  const file: Part = { source: "csv", from: MARCH_FIRST, through: eve, readTo: dayAfter(eve), withoutLots: true }, rest: Part = { source: "mcp", from: split, through: MARCH_LAST, withoutLots: true };
  const control = await book(rows, { ...file, through: MARCH_LAST, readTo: undefined }, BOTH, start(methodOf(seed), OPENING));
  const before = { usd: OPENING, eur: OPENING * 0.9 }, one = await book(rows, file, BOTH, start(methodOf(seed), OPENING));
  const two = await book(rows, rest, BOTH, one), found = [...lost(two, rows.filter(row => times(two, row) !== 0 || !named(one, row)))];
  if (!two.refused) found.push(...conserved(two, rows, before, undefined, { lots: false, seen: row => times(one, row) > 0 }).filter(name => name !== "1 missing"));
  // The way out: a new file for the days that belong to it. Then everything is booked that a control without a change books.
  const again = await book(rows, { ...file, readTo: undefined }, BOTH, two), done = await book(rows, rest, BOTH, again);
  const missingIn = (books: Books) => rows.filter(row => times(control, row) > 0 && times(books, row) === 0), late = missingIn(done).filter(row => day(row) <= eve);
  if (!missingIn(done).length) {
    // The file could not show a held row, so more is booked than with it in sight. `conserved` has checked that.
    if (rows.every(row => times(control, row) === times(done, row)) && JSON.stringify(held(done)) !== JSON.stringify(held(control))) found.push("another USD value than without the change");
    return { rows, found };
  }
  // What left the pool since then has its average cost already. The answer says to book the earlier movements by hand, and then all goes on.
  if (!late.length || !late.every(row => again.text.includes(row.ref)) || !/mode \\+"opening\\+", the same statement/.test(again.text)) found.push("no way out is named");
  const { steps } = valued(rows, before, rateOf);
  late.forEach((row, index) => {
    const cents = steps.get(row.id)!.broker, amount = Math.abs(cents) / 100 || 1, side = cents < 0 ? "C" : "D";
    done.env!.ledger.set(8960 + index, { id: 8960 + index, document_number: `LY:${row.ref}`, title: "Käsitsi", operation_type: "ENTRY", effective_date: day(row), registered: true, is_deleted: false,
      postings: [{ accounts_id: 1120, type: side, amount }, { accounts_id: cents ? 8335 : 1120, type: side === "C" ? "D" : "C", amount }] } as unknown as Journal);
  });
  // The answer about another day names the one that fits.
  const whole = { ...file, readTo: undefined }, first = await open(rows, whole, done, eve), other = /mode \\"opening\\" and as_of (\d{4}-\d\d-\d\d)/.exec(first.text.slice(done.text.length))?.[1];
  const opened = first.unopened && other ? { ...await open(rows, whole, done, other) } : first;
  // Whether such an entry holds more than the row that it names is for the owner to say.
  const end = await book(rows, { ...rest, own: new Map(late.map((row, index) => [8960 + index, [row]])) }, BOTH, opened), missing = missingIn(end).filter(row => !late.includes(row));
  if (missing.length) found.push(`not booked after the way out: ${[...new Set(missing.map(row => row.kind))].join()}`);
  if (held(end).usd !== usdOn(rows.filter(row => times(end, row) > 0 || day(row) <= (openings(end).at(-1)?.as_of ?? "")), { usd: OPENING }, MARCH_LAST)) found.push("another USD than without the change");
  if (end.unopened || (end.confirmed ?? 0) > 1) found.push("more than one confirmation, or a refused one");
  return { rows, found };
}), 1_800_000);

it(`a deleted draft is booked again or named, over ${seeds.length} random histories`, () => over(async seed => {
  const rows = history(seed), found: string[] = [];
  if (!usable(rows, "mcp")) return undefined;
  for (const source of ["mcp", "csv"] as const) {
    const base = await book(rows, { source: "csv", from: MARCH_FIRST, through: MARCH_LAST, withoutLots: true }, BOTH, start(methodOf(seed), OPENING)), made = journals(base), gone = made[seed % (made.length || 1)];
    if (!gone) return undefined;
    base.env!.ledger.set(gone.id!, { ...gone, is_deleted: true });
    const after = await book(rows, { source, from: MARCH_FIRST, through: MARCH_LAST, withoutLots: true }, BOTH, { ...base, text: "" });
    const row = rows.find(candidate => gone.document_number === `LY:${candidate.ref}`)!, refs = [row.ref, mcpRef(row)];
    const live = journals(after).some(journal => !journal.is_deleted && refs.some(ref => journal.document_number === `LY:${ref}`));
    if (!live && !named(after, row) && !after.text.includes(String(gone.id))) found.push(`${source}: the deleted ${row.kind} is neither booked nor named`);
  }
  return { rows, found };
}), 1_800_000);

/** MCP is read up to the day of the split or a little later. What settles after that is only in the CSV that follows, from the day that the refusal names. */
it(`a change to the CSV names what the reading could not show, over ${seeds.length} random histories`, () => over(async seed => {
  const split = `2026-03-1${1 + seed % 2}`, eve = dayBefore(split), rows = [...history(seed), movement({ id: 92, at: `${eve}T08:00:00Z`, kind: "eurbuy", usd: 15100 }), movement({ id: 93, at: `${split}T08:00:00Z`, kind: "eurbuy", usd: 17100 })].sort((a, b) => a.at.localeCompare(b.at));
  if (!usable(rows, "mcp")) return undefined;
  const readTo = plus(split, Math.floor(seed / 2) % 3), rest: Part = { source: "csv", from: split, through: MARCH_LAST, withoutLots: true };
  now(readTo);
  const one = await book(rows, { source: "mcp", from: MARCH_FIRST, through: eve, readTo, withoutLots: true }, BOTH, start(methodOf(seed), OPENING)), had = rows.map(row => times(one, row));
  now(TODAY);
  const two = await book(rows, rest, BOTH, one), found = lost(two, rows.filter((_, index) => !had[index]));
  if (rows.some(row => times(two, row) > 1)) found.push("booked twice");
  if (had.some(Boolean) && !times(two, rows.find(row => row.id === 93)!)) found.push("a purchase of the new source is not booked");
  if (rows.some((row, index) => day(row) < split && had[index] !== times(two, row) && had[index])) found.push("an earlier booking is gone");
  if (!two.refused) found.push(...conserved(two, rows, { usd: OPENING, eur: OPENING * 0.9 }, undefined, { lots: false, seen: row => times(one, row) > 0 }).filter(name => name !== "1 missing"));
  return { rows, found };
}), 1_800_000);

/** What was booked under the old id can settle in the first period of the new one. */
it(`a new account id books nothing again, over ${seeds.length} random histories`, () => over(async seed => {
  const split = `2026-03-1${1 + seed % 2}`, rows = [...history(seed), movement({ id: 92, at: `${dayBefore(split)}T08:00:00Z`, kind: "eurbuy", usd: 15100, days: seed % 4 }), movement({ id: 93, at: "2026-03-20T08:00:00Z", kind: "eurbuy", usd: 17100 })].sort((a, b) => a.at.localeCompare(b.at));
  if (!usable(rows, "mcp")) return undefined;
  const part: Part = { source: "mcp", from: MARCH_FIRST, through: dayBefore(split), readTo: plus(split, 3), withoutLots: true };
  now(part.readTo!);
  const one = await book(rows, part, BOTH, start(methodOf(seed), OPENING)), had = rows.map(row => times(one, row));
  now(TODAY);
  const two = await book(rows, { ...part, from: seed % 3 ? split : MARCH_FIRST, through: MARCH_LAST, readTo: undefined, account: OTHER_ID, more: { rebind_mcp_account_id: true } }, BOTH, one);
  // The first reading names what it holds back.
  const found = lost(two, rows.filter((row, index) => !had[index] && !(day(row) < split && named(one, row))));
  if (rows.some((row, index) => had[index] && times(two, row) !== had[index])) found.push("booked twice");
  if (one.env!.ledger.size > 1 && !times(two, rows.find(row => row.id === 93)!)) found.push("a later purchase is not booked");
  return { rows, found };
}), 1_800_000);

/** A monthly draft that the owner deletes before confirming it, and one that stays. */
it(`a deleted monthly draft is made again once, over ${seeds.length} random histories`, () => over(async seed => {
  const rows = history(seed), source = sourceOf(seed);
  if (!usable(rows, source)) return undefined;
  const part: Part = { source, from: MARCH_FIRST, through: MARCH_LAST, monthly: true, ...(source === "mcp" ? { month: "2026-03" } : {}) }, begin = start(methodOf(seed), OPENING), one = await book(rows, part, BOTH, begin);
  const monthly = journals(one).filter(journal => String(journal.document_number).startsWith("LY:MONTH:")), live = (books: Books) => journals(books).filter(journal => !journal.is_deleted);
  if (monthly.length !== 1) return undefined;
  const found: string[] = [], value = (books: Books) => JSON.stringify([held(books), live(books).map(({ effective_date, postings }) => [effective_date, (postings ?? []).map(({ accounts_id, type, amount }) => [accounts_id, type, amount]).sort()]).map(entry => JSON.stringify(entry)).sort()]), expected = value(one);
  const kept = await book(rows, part, BOTH, { ...one, lots: begin.lots });
  if (value(kept) !== expected) found.push("a standing draft is booked again");
  kept.env!.ledger.set(monthly[0]!.id!, { ...monthly[0]!, is_deleted: true });
  const again = await book(rows, part, BOTH, { ...kept, lots: begin.lots });
  if (value(again) !== expected) found.push(`${source}: not the same books after the draft was deleted (${live(again).length} of ${live(one).length} entries)`);
  return { rows, found };
}), 1_800_000);

/** Seven hundred movements, more than any owner's history so far, valued at the end of each month or only of the last. */
it("a long history can still be valued and goes on", () => over(async seed => {
  if (seed % 60 !== 1) return undefined;
  const kinds = ["income", "in", "buy", "in", "buy", "out"] as const, months = [["04", 30], ["05", 31], ["06", 30]] as const;
  const rows = Array.from({ length: 705 }, (_, index) => movement({ id: index + 1, at: `2026-${months[Math.floor(index / 235)]![0]}-${String(1 + Math.floor(index % 235 / 10)).padStart(2, "0")}T${10 + index % 10}:00:00Z`, kind: kinds[(index + seed) % 6]!, usd: 3000 + 100 * (index * seed % 7), fee: 35 }));
  let books = start(methodOf(seed), OPENING);
  const found: string[] = [];
  for (const [index, [month, last]] of months.entries()) {
    const part: Part = { source: "csv", from: MARCH_FIRST, through: `2026-${month}-${last}`, withoutLots: true };
    books = await book(rows, part, BOTH, books);
    if (index < 2 && seed % 120 === 1) continue;
    const { usd } = usdAfter(rows.filter(row => day(row) <= part.through), OPENING);
    books = await revalue(rows, part, books, usd);
    if (!records(books).some(record => record.record === "checkpoint" && record.kind === "revaluation" && record.as_of === part.through)) found.push(`no valuation of ${month}`);
  }
  if (journals(books).length < 700) found.push(`only ${journals(books).length} entries`);
  if (rows.some(row => times(books, row) !== 1)) found.push("not everything is booked once");
  return { rows: rows.slice(0, 5), found };
}), 1_800_000);
