import { describe, expect, it } from "vitest";
import { assertConstantBoundary, edgeProbes } from "../__fixtures__/boundary-mutation.js";
import { useMovementKeys } from "../__fixtures__/lightyear-names.js";
import { movement, type Row, type Spec } from "../__fixtures__/lightyear-moves.js";
import { lightyearStatementCsv } from "../__fixtures__/lightyear-rows.js";
import { twinRows } from "../__fixtures__/lightyear-twin.js";
import type { Account, Journal } from "../types/api.js";
import type { AnswerFact, StartFact, ValuationFact } from "./account-facts.js";
import { movements } from "./movements.js";
import { coverageOf, reviewedLedgerDigest, type GivenAnswer } from "./coverage.js";
import { isAccountFact } from "./account-facts.js";
import { parseAccountStatement } from "./csv.js";
import { monthReference } from "./movement-key.js";
import { latestRows, withReading, type MovementList } from "./movement-list.js";
import { coveredAccounts, withDigest } from "./numbers.js";

useMovementKeys();
const SCOPE = { lightyear_account: "ACC1", broker_account: 1120, broker_dimension_id: null }, S = "2026-02-28", COVERED = "2026-03-31";
const covered = coveredAccounts([[1120, "Varad"], [1550, "Varad"], [1020, "Varad"], [8335, "Kulud"], [8500, "Tulud"]].map(([id, account_type_est]) => ({ id, account_type_est }) as unknown as Account));
const start: StartFact = { ...SCOPE, kind: "start", as_of: S, usd_cents: 0, eur_cents: 0, basis: "owner", rate: "1", rate_date: S, last_journal_id: 100, seen_from: "2026-02-15", before: [] };
const rowsOf = (...specs: Array<Omit<Spec, "id">>): Row[] => specs.map((spec, index) => movement({ ...spec, id: index + 1 }));
const statement = (rows: readonly Row[]) => parseAccountStatement(lightyearStatementCsv(twinRows(rows.map(row => row.twin))));
const keyOf = (row: Row) => statement([row])[0]!.reference;
const journal = (id: number, date: string, number: string | null, amounts: Record<number, number>, more: Partial<Journal> = {}) => ({ id, document_number: number, effective_date: date, registered: true, is_deleted: false, title: "", operation_type: "ENTRY",
  postings: Object.entries(amounts).map(([account, amount]) => ({ accounts_id: Number(account), type: amount < 0 ? "C" : "D", amount: Math.abs(amount) })), ...more }) as unknown as Journal;
describe("reviewed opening evidence", () => {
  const investment = { investment_account: 1550, investment_dimension_id: null };
  const receipt = journal(1, S, "IN-OLD", { 1120: 10, 8330: -10 });
  const adjustment = journal(2, S, "cost", { 1550: -1, 8335: 1 });
  const digest = (...entries: Journal[]) => reviewedLedgerDigest(entries, SCOPE, S, investment);
  const ledger_sha256 = digest(receipt, adjustment);
  const historical_review = { ...investment, as_of: S, ledger_sha256, review_id: "a".repeat(64), positions_sha256: "b".repeat(64), links: [],
    account_digest: "c".repeat(64), reporting_method: "efs_fair_value" } satisfies StartFact["historical_review"];
  const closed_period = { activity_sha256: "d".repeat(64), allocation_sha256: "e".repeat(64), opening_lots_sha256: "f".repeat(64),
    unrelated_cents: 500, unrelated_journal_ids: [4] };
  it("binds the reviewed allocation and active corrections including later indirect children", () => {
    const target = { ...investment, closed_period };
    const original = reviewedLedgerDigest([receipt, adjustment], SCOPE, S, target);
    const child = journal(3, COVERED, "", { 8330: 1, 8335: -1 }, { parent_id: adjustment.id });
    const nested = journal(4, COVERED, "", { 8330: -1, 8335: 1 }, { parent_id: child.id });
    const first = reviewedLedgerDigest([receipt, adjustment, child], SCOPE, S, target);
    expect(first).not.toBe(original);
    expect(reviewedLedgerDigest([nested, receipt, adjustment, child], SCOPE, S, target)).not.toBe(first);
    expect(reviewedLedgerDigest([{ ...nested, is_deleted: true }, receipt, adjustment, child], SCOPE, S, target)).toBe(first);
    expect(reviewedLedgerDigest([receipt, adjustment, { ...child, parent_id: 999 }], SCOPE, S, target)).toBe(original);
    for (const change of [{ allocation_sha256: "a".repeat(64) }, { activity_sha256: "a".repeat(64) }, { opening_lots_sha256: "a".repeat(64) },
      { unrelated_cents: 501 }, { unrelated_journal_ids: [5] }]) {
      expect(reviewedLedgerDigest([receipt, adjustment], SCOPE, S, { ...investment, closed_period: { ...closed_period, ...change } })).not.toBe(original);
    }
  });
  it("rejects malformed or partial closed-period proof without changing legacy review acceptance", () => {
    const reviewed = { ...historical_review, closed_period };
    expect(isAccountFact({ ...start, historical_review: reviewed })).toBe(true);
    for (const change of [{ usd_cents: 500 }, { eur_cents: 400 }, { usd_cents: 500, eur_cents: 400 }, { residual_cents: 50 }]) {
      expect(isAccountFact({ ...start, ...change, historical_review: reviewed })).toBe(false);
      expect(isAccountFact({ ...start, ...change, historical_review })).toBe(true);
    }
    for (const missing of Object.keys(closed_period)) {
      const partial = { ...closed_period };
      Reflect.deleteProperty(partial, missing);
      expect(isAccountFact({ ...start, historical_review: { ...reviewed, closed_period: partial } })).toBe(false);
    }
    for (const change of [{ unrelated_cents: 1.5 }, { unrelated_cents: 2 ** 53 }, { unrelated_journal_ids: [] },
      { unrelated_journal_ids: [1, 1] }, { unrelated_journal_ids: [0] }, { unrelated_journal_ids: [2 ** 53] }, { activity_sha256: "x".repeat(64) }]) {
      expect(isAccountFact({ ...start, historical_review: { ...reviewed, closed_period: { ...closed_period, ...change } } })).toBe(false);
    }
  });
  it("binds the reference, parent and non-cash corrections through the cutoff", () => {
    expect(digest({ ...receipt, document_number: "IN-NEW" }, adjustment)).not.toBe(ledger_sha256);
    expect(digest({ ...receipt, parent_id: 3 }, adjustment)).not.toBe(ledger_sha256);
    expect(digest({ ...receipt, currency_rate: 1.1 }, adjustment)).not.toBe(ledger_sha256);
    const target = { investment_account: 1550, investment_dimension_id: 8 };
    expect(reviewedLedgerDigest([receipt, adjustment], SCOPE, S, target))
      .not.toBe(reviewedLedgerDigest([receipt], SCOPE, S, target));
    expect(digest(receipt, { ...adjustment, registered: false })).not.toBe(ledger_sha256);
    expect(digest(receipt)).not.toBe(ledger_sha256);
    expect(digest(adjustment, receipt, journal(3, COVERED, "", { 1550: 10 }),
      journal(4, S, "", { 1020: 10 }))).toBe(ledger_sha256);
  });
  it("binds a saved review to the exact start date", () => {
    expect(isAccountFact({ ...start, historical_review })).toBe(true);
    expect(isAccountFact({ ...start, historical_review: { ...historical_review, as_of: "2026-02-27" } })).toBe(false);
    expect(isAccountFact({ ...start, historical_review: { ...historical_review, as_of: COVERED } })).toBe(false);
  });
  it("accepts at most 50 links on a saved review", async () => {
    await assertConstantBoundary("lightyear_saved_review_links", edgeProbes<typeof import("./account-facts.js")>("saved links", [
      [49, 1, "inside", true], [50, 1, "inside", true], [51, 1, "outside", false],
    ], (module, count) => module.isAccountFact({ ...start, historical_review: { ...historical_review,
      links: Array.from({ length: count }, (_, i) => ({ journal_id: i + 1, reference: "OR-EXAMPLE" + i })),
    } })));
  });
  it("refuses partial review records and keeps older starts readable", () => {
    expect(isAccountFact(start)).toBe(true);
    expect(isAccountFact({ ...start, historical_review: { ...historical_review, review_id: "" } })).toBe(false);
    expect(isAccountFact({ ...start, historical_review: { ...historical_review, positions_sha256: "" } })).toBe(false);
    for (const key of ["account_digest", "reporting_method"]) {
      const partial = { ...historical_review };
      Reflect.deleteProperty(partial, key);
      expect(isAccountFact({ ...start, historical_review: partial })).toBe(false);
      Reflect.set(partial, key, "invalid");
      expect(isAccountFact({ ...start, historical_review: partial })).toBe(false);
    }
  });
});
/** As these tools write it. */
const ours = (id: number, date: string, base: string, amounts: Record<number, number>) => { const made = journal(id, date, null, amounts); return { ...made, document_number: withDigest(base, date, made.postings!, covered) } as Journal; };
interface World { rows: readonly Row[]; journals?: Journal[]; unread?: Journal[]; saved?: AnswerFact[]; given?: GivenAnswer[]; valuations?: string[]; start?: Partial<StartFact>; list?: (list: MovementList) => MovementList; through?: string }
const world = ({ rows, journals = [], unread = [], saved = [], given, valuations = [], start: more = {}, list: change = list => list, through = COVERED }: World) => {
  const { list } = withReading(new Map(), { rows: statement(rows), from: "2026-02-01", through }, S, S), used = change(list);
  return coverageOf({ scope: SCOPE, start: { ...start, ...more }, covered: through, list: used, known: movements([...used.values()].flatMap(latestRows).map((row, row_index) => ({ ...row, row_index }))), journals, unread, isCovered: covered, banks: new Set(["1020/"]), saved, ...(given ? { given } : {}),
    valuations: valuations.map((day): ValuationFact => ({ ...SCOPE, kind: "valuation", day, has_journal: true })) });
};
const [buy, other] = rowsOf({ at: "2026-03-10T09:00:00Z", kind: "eurbuy", usd: 15100 }, { at: "2026-03-20T09:00:00Z", kind: "eurbuy", usd: 17100 }) as [Row, Row], KEY = keyOf(buy), OTHER = keyOf(other), rows = [buy, other];
const own = (id = 201, amount = 151, date = "2026-03-11") => journal(id, date, "KD-1", { 1550: amount, 1120: -amount }), booked = ours(150, "2026-03-10", `LY:${KEY}`, { 1550: 151, 1120: -151 });
/** The owner answers what the function asks. */
const answered = (setup: World, books: Record<number, string[]>) => { const asked = world(setup).questions; return world({ ...setup, given: Object.entries(books).map(([id, books]) => ({ journal_id: Number(id), books, question_id: asked.find(question => question.journal_id === Number(id))!.question_id })) }); };

describe("what journals of these tools book", () => {
  it("one unchanged journal books its movement", () => {
    const books = world({ rows, journals: [booked] });
    expect(books.of(KEY)).toEqual({ state: "booked", by: "tool", ids: [150] });
    expect(books.of(OTHER)).toEqual({ state: "open" });
    expect(books.questions).toEqual([]);
    expect(books.groups).toMatchObject([{ ids: [150], keys: [KEY], by: "tool", broker_cents: -15100 }]);
  });
  it("a monthly journal books each of its members", () => {
    const month = ours(150, COVERED, `LY:${monthReference("ACC1", "2026-03", [KEY, OTHER])}`, { 1550: 322, 1120: -322 }), books = world({ rows, journals: [month] });
    expect([KEY, OTHER].map(key => books.of(key))).toEqual(Array(2).fill({ state: "booked", by: "tool", ids: [150] }));
    expect(books.groups).toMatchObject([{ keys: [KEY, OTHER] }]);
  });
  it("two unchanged journals of one movement are disputed", () => expect(world({ rows, journals: [booked, { ...booked, id: 151 }] }).of(KEY)).toMatchObject({ state: "disputed", ids: [150, 151] }));
  it.each([["another amount", ["2026-03-10"], { postings: own(150).postings!.map(posting => ({ ...posting, amount: 150 })) }], ["another date", ["2026-03-10", "2026-03-20"], { effective_date: "2026-03-14" }]])("a journal with %s is asked about, with its movement and those near it", (_, days, more) => {
    const books = world({ rows, journals: [{ ...booked, ...more } as Journal] });
    expect(books.of(KEY)).toMatchObject({ state: "disputed", ids: [150], asked: true });
    expect(books.questions).toMatchObject([{ journal_id: 150, rows: days.map(date => ({ date })) }]);
  });
  it("a changed copy disputes the original until the owner says what it books", () => {
    const copy = { ...booked, id: 170, effective_date: "2026-03-20", postings: own(1, 171).postings! } as Journal, setup = { rows, journals: [booked, copy] };
    expect(world(setup).of(KEY)).toMatchObject({ state: "disputed", ids: [150, 170], asked: true });
    const after = answered(setup, { 170: [OTHER] });
    expect([after.of(KEY), after.of(OTHER)]).toMatchObject([{ state: "booked", ids: [150] }, { state: "booked", by: "owner", ids: [170] }]);
  });
  it("a journal whose movement Lightyear does not show is asked about", () => {
    const stray = ours(150, "2026-03-15", "LY:OR-20260315T090000-BUY-EUR-SAP-1", { 1550: 151, 1120: -151 });
    expect(world({ rows, journals: [stray] }).questions).toMatchObject([{ journal_id: 150 }]);
    // Not when that day has not been read yet.
    expect(world({ rows: [], journals: [stray], through: "2026-03-14" }).questions).toEqual([]);
  });
  it("journals of an earlier version up to the start say nothing about what is after it", () => expect(world({ rows, journals: [journal(90, "2026-02-27", "LY:OR-ABC", { 1550: 151, 1120: -151 })] }).of(KEY)).toEqual({ state: "open" }));
});

describe("entries made by hand", () => {
  it("hold every open movement near them, and show also what is booked", () => {
    const books = world({ rows, journals: [booked, own()] });
    expect(books.of(KEY)).toMatchObject({ state: "booked", ids: [150] });
    expect(books.of(OTHER)).toEqual({ state: "open" });
    expect(books.questions).toMatchObject([{ journal_id: 201, rows: [{ entries: [150] }] }]);
    const later = world({ rows, journals: [booked, own(201, 151, "2026-03-25")] });
    expect(later.of(OTHER)).toMatchObject({ state: "disputed", ids: [201], asked: true });
    expect(later.questions[0]!.rows).toMatchObject([{ entries: [150] }, {}]);
  });
  it("book what the owner names, as long as they stay as they are", () => {
    const setup = { rows, journals: [own()] }, books = answered(setup, { 201: [KEY] });
    expect(books.of(KEY)).toEqual({ state: "booked", by: "owner", ids: [201] });
    const saved = books.answers;
    expect(world({ ...setup, saved }).questions).toEqual([]);
    expect(world({ ...setup, journals: [{ ...own(), registered: false, title: "Other", document_number: "KD-2" } as Journal], saved }).of(KEY)).toMatchObject({ state: "disputed", asked: true });
    expect(world({ ...setup, journals: [{ ...own(), title: "Other" }], saved }).of(KEY)).toMatchObject({ state: "booked" });
    expect(world({ ...setup, journals: [own(201, 150)], saved }).of(KEY)).toMatchObject({ state: "disputed", asked: true });
    expect(world({ ...setup, journals: [], saved }).of(KEY)).toEqual({ state: "open" });
  });
  it("stay excluded after an empty answer until the journal changes", () => {
    const setup = { rows, journals: [own(201, 151, "2026-03-14")] }, { answers: saved } = answered({ ...setup, rows: [buy], through: "2026-03-15" }, { 201: [] });
    expect(world({ ...setup, rows: [buy], saved }).of(KEY)).toEqual({ state: "open" });
    expect(world({ ...setup, saved }).of(OTHER)).toEqual({ state: "open" });
    expect(world({ ...setup, journals: [own(201, 171, "2026-03-14")], saved }).of(OTHER)).toMatchObject({ state: "disputed", asked: true });
  });
  it("need the answer to the question that was shown", () => {
    const books = world({ rows, journals: [own()], given: [{ journal_id: 201, question_id: "0", books: [KEY] }] });
    expect(books.of(KEY)).toMatchObject({ state: "disputed", asked: true });
    expect(books.notes.join()).toContain("201");
  });
  it("cannot book what a journal of these tools books, or what Lightyear does not show", () => {
    const setup = { rows, journals: [booked, own(201, 171, "2026-03-20")] };
    expect(answered(setup, { 201: [KEY] }).issue).toContain("entry 150 already does");
    expect(answered(setup, { 201: ["OR-X"] }).issue).toContain("does not show");
    expect(world({ rows, given: [{ journal_id: 9, question_id: "0", books: [] }] }).issue).toContain("needs no answer");
  });
  it("that book one movement together stay disputed until the missing member is restored", () => {
    const pair = [own(201, 150), journal(202, "2026-03-11", null, { 8335: 1, 1120: -1 })], { answers: saved, groups } = answered({ rows: [buy], journals: pair }, { 201: [KEY], 202: [KEY] });
    expect(groups).toMatchObject([{ ids: [201, 202], broker_cents: -15100 }]);
    const left = { rows: [buy], journals: pair.slice(0, 1), saved }, broken = world(left);
    expect(broken.of(KEY)).toMatchObject({ state: "disputed", ids: [201, 202] });
    const again = answered(left, { 201: [KEY] });
    expect(again.of(KEY)).toMatchObject({ state: "disputed", ids: [201, 202] });
    expect(again.groups).toEqual([]);
    const restored = answered({ ...left, journals: [pair[0]!, { ...pair[1]!, id: 203 }] }, { 201: [KEY], 203: [KEY] });
    expect(restored.of(KEY)).toMatchObject({ state: "booked", ids: [201, 203] });
    expect(restored.groups).toMatchObject([{ ids: [201, 203], changed: [202], broker_cents: -15100 }]);
    expect(answered(left, { 201: [] }).of(KEY)).toEqual({ state: "open" });
  });
  it("up to the start are asked about when they came after it was confirmed", () => {
    expect(world({ rows, journals: [journal(90, "2026-01-31", null, { 1550: 1, 1120: -1 })] }).questions).toEqual([]);
    expect(world({ rows, journals: [journal(110, "2026-01-31", null, { 1550: 1, 1120: -1 })] }).questions).toMatchObject([{ journal_id: 110, rows: [] }]);
  });
  it("that only move money to a bank are left alone, and one that cannot be read holds what is near it", () => {
    expect(world({ rows, journals: [journal(201, "2026-03-11", null, { 1020: 151, 1120: -151 }, { operation_type: "TRANSACTION" } as Partial<Journal>)] }).of(KEY)).toEqual({ state: "open" });
    const books = world({ rows, unread: [own()] });
    expect(books.of(KEY)).toMatchObject({ state: "disputed", ids: [201] });
    expect(books.questions).toEqual([]);
  });
});

describe("what the readings contradict", () => {
  it("asks again about a GBP purchase when only its EUR conversion changes or vanishes", () => {
    const read = (list: MovementList, paid?: number) => {
      const rows = parseAccountStatement(lightyearStatementCsv([
        ["10/03/2026 10:00:00", "OR-1", "ABC", "GB0000000001", "Buy", "1", "GBP", "100", "100", "0", "0", "100", "0"],
        ...paid ? [
          ["10/03/2026 09:00:00", "CN-1", "", "", "Conversion", "", "EUR", "", String(-paid), String(100 / paid), "0", String(-paid), "0"],
          ["10/03/2026 09:00:00", "CN-1", "", "", "Conversion", "", "GBP", "", "100", String(paid / 100), "0", "100", "0"],
        ] : [],
      ]));
      return withReading(list, { rows: [...rows, ...statement([other])], from: S, through: COVERED }, S, COVERED).list;
    };
    const key = "OR-20260310T100000-BUY-GBP-ABC-1", conversion = "CN-20260310T090000-CONVERSION-EUR-GBP";
    const first = read(new Map(), 120), corrected = read(first, 125);
    const setup = { rows: [], journals: [own(201, 125)], list: () => first };
    const { answers: saved } = answered(setup, { 201: [key] });
    const next = { ...setup, saved, list: () => corrected }, held = world(next);
    expect(world({ rows: [], list: next.list }).of(key)).toMatchObject({ state: "disputed" });
    expect(held.of(key)).toMatchObject({ state: "disputed", asked: true });
    expect(held.of(conversion)).toEqual(held.of(key));
    expect(held.of(OTHER)).toEqual({ state: "open" });
    expect(held.questions[0]?.rows).toMatchObject([{ eur: -125, title: expect.stringMatching(/EUR gross -120.*now Conversion EUR gross -125/) }]);
    const confirmed = answered(next, { 201: [key] });
    expect(confirmed.of(conversion)).toMatchObject({ state: "booked", by: "owner", ids: [201] });
    expect(confirmed.groups).toMatchObject([{ keys: [key], broker_cents: -12500 }]);
    const repeat = { ...next, saved: confirmed.answers };
    expect(world(repeat).questions).toEqual([]);
    const gone = world({ ...repeat, list: () => read(corrected) });
    expect(gone.of(key)).toMatchObject({ state: "disputed", asked: true });
    expect(gone.questions[0]?.rows).toMatchObject([{ eur: -125, title: expect.stringMatching(/EUR gross -125.*no longer shown/) }]);
  });
  const change = (more: object) => ({ list: (list: MovementList) => new Map([...list].map(([key, entry]) => [key, key === KEY ? { ...entry, ...more } : entry])) });
  it("holds a movement that is gone or was changed, and names an existing journal", () => {
    expect(world({ rows, ...change({ changed: "gone" }) }).of(KEY)).toMatchObject({ state: "disputed" });
    const books = world({ rows, journals: [booked], ...change({ changed: "gone" }) });
    expect(books.of(KEY)).toMatchObject({ state: "disputed", ids: [150] });
    expect(books.notes.join()).toContain(KEY);
  });
  it("holds two movements that share a key, also when one is booked, until the owner names an entry", () => {
    expect(world({ rows, ...change({ count: 2 }) }).of(KEY)).toMatchObject({ state: "disputed" });
    const setup = { rows, journals: [booked, own()], ...change({ count: 2 }) };
    expect(world(setup).of(KEY)).toMatchObject({ state: "disputed" });
    expect(answered(setup, { 201: [KEY] }).of(KEY)).toMatchObject({ state: "booked", ids: [201, 150] });
  });
  it("holds a movement up to the start that the owner did not see", () => {
    const [late] = rowsOf({ at: "2026-02-27T09:00:00Z", kind: "eurbuy", usd: 100 }) as [Row];
    expect(world({ rows: [late, buy] }).of(keyOf(late))).toMatchObject({ state: "disputed" });
    expect(world({ rows: [late, buy], start: { before: [keyOf(late)] } }).of(keyOf(late))).toEqual({ state: "open" });
  });
});

describe("valuations", () => {
  const DAY = "2026-03-31", FX = `FX:${DAY}`, valuation = ours(150, DAY, `LY-FX:ACC1:USD:${DAY}`, { 8500: 10, 1120: -10 }), hand = journal(201, DAY, null, { 8500: 10, 1120: -10 }), usd = { usd_cents: 100 };
  it("are booked by their journal, and open again when it is deleted", () => {
    expect(world({ rows, journals: [valuation], valuations: [DAY] }).of(FX)).toMatchObject({ state: "booked", ids: [150] });
    // Also when the saved facts are lost.
    expect(world({ rows, journals: [valuation] }).groups).toMatchObject([{ keys: [FX], broker_cents: -1000 }]);
    expect(world({ rows, valuations: [DAY] }).of(FX)).toEqual({ state: "open" });
    expect(world({ rows, journals: [{ ...valuation, effective_date: "2026-03-30" } as Journal], valuations: [DAY] }).of(FX)).toMatchObject({ state: "disputed", asked: true });
  });
  it("can be an entry made by hand, when the account has USD", () => {
    const setup = { rows: [], journals: [hand], start: usd };
    expect(world(setup).questions).toMatchObject([{ journal_id: 201, rows: [{ date: DAY, kind: "valuation" }] }]);
    expect(world({ ...setup, start: { usd_cents: 0, eur_cents: 1000 } }).questions).toMatchObject([{ journal_id: 201, rows: [{ date: DAY, kind: "valuation" }] }]);
    expect(answered(setup, { 201: [FX] }).of(FX)).toMatchObject({ state: "booked", by: "owner" });
    expect(world({ ...setup, start: {} }).questions).toEqual([]);
  });
});
