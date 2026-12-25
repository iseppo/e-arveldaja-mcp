import { afterEach, beforeEach, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { book, files, forgetBooks, keyOf, MARCH_FIRST, MARCH_LAST, records, sharedKeys, start, TODAY, type Books, type Part } from "../__fixtures__/lightyear-books.js";
import { history, random, sameSecondOrders, type Row } from "../__fixtures__/lightyear-moves.js";
import { lightyearStatementCsv } from "../__fixtures__/lightyear-rows.js";
import { over } from "../__fixtures__/lightyear-seeds.js";
import { twinRows } from "../__fixtures__/lightyear-twin.js";
import type { AnswerFact, StartFact } from "../lightyear/account-facts.js";
import { booksOf } from "../lightyear/books.js";
import { movements } from "../lightyear/movements.js";
import { brokerJournals, coverageOf, entryDigest } from "../lightyear/coverage.js";
import { parseAccountStatement } from "../lightyear/csv.js";
import { withReading } from "../lightyear/movement-list.js";
import { coveredAccounts, withDigest } from "../lightyear/numbers.js";
import { isBankTransfer, ownEntryAnswers } from "../lightyear/own-entries.js";
import { tradeHistory } from "../lightyear/trade-history.js";
import type { Journal } from "../types/api.js";
import type { ApiContext } from "./crud-tools.js";

/** The one function for what is booked (coverage.ts) says the same as the version before it, over the random histories. Goes with that version. */
vi.mock("../bounded-read.js", async () => {
  const actual = await vi.importActual<typeof import("../bounded-read.js")>("../bounded-read.js");
  return { ...actual, readFileCapped: vi.fn() };
});
vi.mock("../file-validation.js", () => ({ resolveFileInput: vi.fn() }));
vi.mock("../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(`${TODAY}T12:00:00Z`));
  vi.mocked(resolveFileInput).mockImplementation(async (path: string) => ({ path }));
  vi.mocked(readFileCapped).mockImplementation(async (path: unknown) => Buffer.from(files.get(String(path)) ?? "", "utf8"));
});
afterEach(forgetBooks);

const SCOPE = { lightyear_account: "TESTACCT1", broker_account: 1120, broker_dimension_id: null }, BROKER = { lightyear_account: "TESTACCT1", broker_account: 1120 }, S = "2026-02-28";
const isCovered = coveredAccounts([1120, 1550, 1020].map(id => ({ id, account_type_est: "Varad" }) as never).concat([8320, 8330, 8335, 8400, 8500, 8610].map(id => ({ id, account_type_est: "Kulud" }) as never)));
const start_: StartFact = { ...SCOPE, kind: "start", as_of: S, usd_cents: 100000, eur_cents: 90000, basis: "owner", rate: "1", rate_date: S, last_journal_id: 8999, seen_from: S, before: [] };

async function compare(rows: readonly Row[], books: Books): Promise<string[]> {
  const reading = parseAccountStatement(lightyearStatementCsv(twinRows(rows.map(row => row.twin)))), ledger = [...books.env!.ledger.values()], api = { journals: { get: async (id: number) => books.env!.ledger.get(id) } } as unknown as ApiContext;
  ownEntryAnswers.reset();
  const saved = ownEntryAnswers.read() ?? [], banks = new Set([1020]);
  const before = await booksOf({ api, journals: ledger, history: tradeHistory.read() ?? [], records: records(books), scope: BROKER, reading, span: { from: MARCH_FIRST, to: MARCH_LAST }, since: S, isTransfer: async journal => isBankTransfer(journal, 1120, banks), saved }).outcomes();
  const stamped = ledger.map((journal): Journal => String(journal.document_number ?? "").startsWith("LY") ? { ...journal, document_number: withDigest(journal.document_number!, journal.effective_date, journal.postings!, isCovered) } : journal);
  const { list } = withReading(new Map(), { rows: reading, from: "2026-02-01", through: MARCH_LAST }, S, S);
  const now = coverageOf({ scope: SCOPE, start: start_, covered: MARCH_LAST, list, known: movements(reading), ...await brokerJournals(api, stamped, SCOPE, start_), isCovered, banks, valuations: [],
    saved: saved.flatMap((answer): AnswerFact[] => { const journal = books.env!.ledger.get(answer.journal_id); return journal ? [{ ...SCOPE, kind: "answer", journal_id: answer.journal_id, date: answer.date, digest: entryDigest(journal), books: answer.books.map(book => book.key), shown: reading.map(row => row.reference) }] : []; }) });
  // A conversion that needs no journal was only in the USD pool. Now the movements show it by themselves.
  const free = new Set(records(books).flatMap(record => record.record === "event" && record.journal_id === null ? [record.ref] : [])), shared = new Set(sharedKeys(rows).map(keyOf));
  const word = { booked: "booked", broken: "disputed", held: "disputed", none: "none", open: "open" } as const;
  return [...new Set(reading.map(row => row.reference))].filter(key => !shared.has(key)).flatMap(key => { const state = now.of(key), one = free.has(key) ? "open" : word[before.of(key).state], other = state.state;
    // The one intended difference: such a conversion now waits too while an entry near it has no answer.
    return one === other || (free.has(key) && state.state === "disputed" && state.asked && now.questions.some(question => state.ids.includes(question.journal_id))) ? [] : [`${key}: ${one} before, ${other} now`]; });
}

const CSV: Part = { source: "csv", from: MARCH_FIRST, through: MARCH_LAST }, BOTH = ["distributions", "trades"] as const;
it("says the same as before, in books that are whole, partly booked, or hold entries made by hand", async () => over(async seed => {
  const rows = history(seed), next = random(seed + 1);
  if (sameSecondOrders(rows)) return undefined;
  const hand = rows.filter(row => row.kind !== "fund" && next() < 0.3).slice(0, 2), entry = (id: number, row: Row) => ({ id, document_number: `KD-${id}`, title: "Käsitsi", operation_type: "ENTRY", effective_date: row.at.slice(0, 10), registered: true, is_deleted: false, postings: [{ accounts_id: 1550, type: "D", amount: 10 }, { accounts_id: 1120, type: "C", amount: 10 }] }) as unknown as Journal;
  const whole = await book(rows, CSV, BOTH, start("fifo", 100000)), found = await compare(rows, whole);
  const own = new Map(hand.map((row, index) => [8960 + index, [row]])), partly = await book(rows, { ...CSV, withoutLots: true, own }, BOTH, start("fifo", 100000, hand.map((row, index) => entry(8960 + index, row))));
  found.push(...await compare(rows, partly));
  // Without the answers every row near them waits.
  ownEntryAnswers.replace([]);
  found.push(...await compare(rows, partly));
  return { rows, found };
}), 600_000);
