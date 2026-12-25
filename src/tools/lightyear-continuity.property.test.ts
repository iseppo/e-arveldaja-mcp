import { afterEach, beforeEach, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { book, events, files, forgetBooks, held, journals, moveBooks, named, OTHER_ID, rateOf, refsOf, start, TODAY, type Books, type Part, type Source } from "../__fixtures__/lightyear-books.js";
import { valued } from "../__fixtures__/lightyear-ledger-model.js";
import { movement, random, type Row, type Spec } from "../__fixtures__/lightyear-moves.js";
import { over, seeds } from "../__fixtures__/lightyear-seeds.js";
import type { Journal } from "../types/api.js";

/**
 * Three months in a row, and what can happen between them: entries for a whole month, income that settles accrued interest, an
 * answer followed by new rows, a period without movements, a security left out, a deleted entry, another source, another id of the
 * account, and a move to a new installation. Every movement is in the books once in the end, or the last answer names it.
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

const OPENING = 1_000_000, MONTHS = [["03", 31, "2026-04-10"], ["04", 30, "2026-05-10"], ["05", 31, "2026-06-10"]] as const;
const KINDS = ["eurbuy", "eurbuy", "eurincome", "in", "buy", "income"] as const;
interface Entry { id: number; name: "month" | "accrued" | "some"; month: number; rows: Row[]; journal: Journal }

function story(seed: number) {
  const next = random(seed), pick = <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)]!;
  const specs: Spec[] = MONTHS.flatMap(([month, last], index) => index === 1 && seed % 7 === 0 ? [] : Array.from({ length: 2 + Math.floor(next() * 3) }, () => {
    const day = pick([1, 2, 10, 20, last - 1, last]), kind = pick(KINDS);
    return { id: 0, at: `2026-${month}-${String(day).padStart(2, "0")}T${pick(["09", "14", "20"])}:${String(Math.floor(next() * 60)).padStart(2, "0")}:${String(Math.floor(next() * 60)).padStart(2, "0")}Z`, kind, usd: pick([15100, 17100, 800, 5000]), days: pick([0, 0, 2, 3]), fee: kind === "in" ? pick([0, 28]) : 0 };
  }));
  const rows = specs.sort((a, b) => a.at.localeCompare(b.at)).map((spec, index) => movement({ ...spec, id: index + 1 }));
  const steps = valued(rows, { usd: OPENING, eur: OPENING * 0.9 }, rateOf).steps, inMonth = (row: Row, month: number) => row.at.slice(5, 7) === MONTHS[month]![0], taken = new Set<Row>(), entries: Entry[] = [];
  const add = (name: Entry["name"], month: number, covered: Row[], date: string, other: number) => {
    const free = covered.filter(row => !taken.has(row)), broker = free.reduce((sum, row) => sum + steps.get(row.id)!.broker, 0), id = 8960 + entries.length;
    if (!free.length || broker === 0) return;
    free.forEach(row => taken.add(row));
    const [from, to] = broker < 0 ? [other, 1120] : [1120, other], amount = Math.abs(broker) / 100;
    entries.push({ id, name, month, rows: free, journal: { id, document_number: `KD-${id}`, title: "Käsitsi", operation_type: "ENTRY", effective_date: date, registered: true, is_deleted: false,
      postings: [{ accounts_id: from, type: "D", amount }, { accounts_id: to, type: "C", amount }] } as unknown as Journal });
  };
  const month = Math.floor(next() * 3), [number, last] = MONTHS[month]!;
  if (seed % 2) add("month", month, rows.filter(row => inMonth(row, month) && row.kind === "eurbuy"), `2026-${number}-${last}`, 1550);
  const income = rows.find(row => row.kind === "eurincome" && !taken.has(row));
  if (seed % 3 && income) add("accrued", Number(income.at.slice(5, 7)) - 3, [income], income.twin.item.bookedTime.slice(0, 10), 1390);
  const some = rows.filter(row => !taken.has(row)), from = Math.floor(next() * some.length), chosen = some.slice(from, from + 1 + Math.floor(next() * 2)).filter((row, _, [first]) => Date.parse(row.at) - Date.parse(first!.at) < 5 * 86400000);
  if (seed % 5 < 3 && chosen.length) add("some", Number(chosen.at(-1)!.at.slice(5, 7)) - 3, chosen, chosen.at(-1)!.at.slice(0, 10), 1550);
  return { rows, entries, pick, next };
}
/** By how many entries of the tools a row is in the books. A conversion without a fee needs no journal, only its event. */
const own = (books: Books, row: Row) => { const refs = refsOf(row), numbers = refs.map(ref => `LY:${ref}`); return journals(books).filter(journal => !journal.is_deleted && journal.id! >= 9000 && numbers.includes(journal.document_number!)).length
  + events(books).filter(event => event.journal_id === null && !event.covered_by && refs.includes(event.ref)).length; };

it(`every movement of three months is booked once or named, over ${seeds.length} random histories`, () => over(async seed => {
  const { rows, entries, pick, next } = story(seed), found: string[] = [], log: string[] = [];
  const own_entries = new Map(entries.map(entry => [entry.id, entry.rows])), covered = new Set(entries.flatMap(entry => entry.rows));
  let books: Books = start(seed % 2 ? "fifo" : "weighted_average", OPENING, entries.map(entry => entry.journal)), left: string | undefined;
  const source: Source = pick(["csv", "mcp"]);
  for (const [index, [month, last, today]] of MONTHS.entries()) {
    now(today);
    const other: Source = source === "csv" ? "mcp" : "csv", skip = index < 2 && next() < 0.3 ? pick(["SAP", "MSFT"]) : undefined;
    const part: Part = { source: next() < 0.3 ? other : source, from: `2026-${month}-01`, through: `2026-${month}-${last}`, readFrom: dayOf(`2026-${month}-01`, -14), withoutLots: true, own: own_entries, ...(skip ? { skip } : {}), ...(next() < 0.3 ? { account: OTHER_ID, more: {} } : {}) };
    if (skip) left = skip;
    log.push(`${month} ${part.source}${skip ? ` without ${skip}` : ""}${part.account ? " other id" : ""}`);
    // One tool can run without the other.
    books = await book(rows, part, next() < 0.8 ? ["distributions", "trades"] : [pick(["distributions", "trades"] as const)], books);
    for (const row of rows) if (own(books, row) + (covered.has(row) ? 1 : 0) > 1) found.push(`${month}: ${row.kind} twice${covered.has(row) ? ", beside an entry made by hand" : ""}`);
    if (index === 2) break;
    const made = journals(books).filter(journal => !journal.is_deleted && journal.id! >= 9000);
    if (made.length && next() < 0.4) { const gone = pick(made); log.push(`deleted ${gone.document_number}`); books.env!.ledger.set(gone.id!, { ...gone, is_deleted: true }); }
    if (next() < 0.3) { log.push("moved"); moveBooks(); }
  }
  for (const row of rows) if (own(books, row) + (covered.has(row) ? 1 : 0) === 0 && !named(books, row)) found.push(`neither booked nor named: ${row.kind} of ${row.at.slice(0, 10)}`);
  if (left === undefined && !/deleted/.test(log.join()) && rows.every(row => own(books, row) === 1 || covered.has(row))) {
    const { usd, eur } = valued(rows, { usd: OPENING, eur: OPENING * 0.9 }, rateOf);
    if (JSON.stringify(held(books)) !== JSON.stringify({ usd, eur })) found.push("another USD or another EUR value of it");
  }
  if (process.env.LY_SEED) console.log(log.join("; "), entries.map(entry => `${entry.name} ${entry.journal.effective_date}: ${entry.rows.map(row => row.id).join()}`).join("; "));
  return { rows, found };
}), 1_800_000);

function dayOf(from: string, days: number): string { return new Date(Date.parse(from) + 86400000 * days).toISOString().slice(0, 10); }
