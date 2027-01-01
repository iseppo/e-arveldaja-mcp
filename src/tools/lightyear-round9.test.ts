import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { book, content, times, files, forgetBooks, held, input, journals, keyOf, moveBooks, named, oldBooks, open, OTHER_ID, start, TODAY, tool, type Books, type Part } from "../__fixtures__/lightyear-books.js";
import { movement, type Row, type Spec } from "../__fixtures__/lightyear-moves.js";
import { twinConversion, twinDeposit, twinIncome, twinOrder, type Twin } from "../__fixtures__/lightyear-twin.js";
import { poolOpening, POOL_KEY } from "../__fixtures__/lightyear-pool-harness.js";
import type { EarlierPoolRecord } from "../lightyear/earlier-records.js";
import { movementStore } from "../lightyear/movement-list.js";
import { baseNumber } from "../lightyear/numbers.js";
import type { Journal } from "../types/api.js";

/**
 * The examples of review round 9 and of the review of the redesign. Each says only what the books must hold in the end: every
 * movement once, or its name in the answer. How the tools get there is not tested here.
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

const BOTH = ["distributions", "trades"] as const, SOURCES = ["csv", "mcp"] as const;
const rowsOf = (specs: ReadonlyArray<Omit<Spec, "id">>, first = 1): Row[] => specs.map((spec, index) => movement({ ...spec, id: index + first }));
const eurbuy = (at: string, usd: number, days = 0) => ({ at, kind: "eurbuy" as const, usd, days }), interest = (at: string, usd: number, days = 0) => ({ at, kind: "eurincome" as const, usd, days });
/** 80.28 EUR with a fee of 0.28 become 100 USD, and a purchase of AMD (odd id) or MSFT for 100 USD with a fee of 1. */
const into = (at: string) => ({ at, kind: "in" as const, usd: 10000, fee: 28 }), buy = (at: string) => ({ at, kind: "buy" as const, usd: 10000, fee: 100 });
const MARCH: Part = { source: "csv", from: "2026-03-01", through: "2026-03-31", withoutLots: true }, APRIL: Part = { ...MARCH, from: "2026-04-01", through: "2026-04-30" };
/** Signed EUR amounts by account. */
const hand = (effective_date: string, amounts: Record<number, number>, more: Partial<Journal> = {}): Journal => ({ id: 8960, document_number: "KD-7", title: "Käsitsi", operation_type: "ENTRY", effective_date, registered: true, is_deleted: false,
  postings: Object.entries(amounts).map(([id, amount]) => ({ accounts_id: Number(id), type: amount < 0 ? "C" : "D", amount: Math.abs(amount) })), ...more } as unknown as Journal);
const live = (books: Books) => journals(books).filter(journal => !journal.is_deleted), made = (books: Books) => live(books).filter(journal => journal.id! >= 9000);
const lines = (journal: Journal | undefined) => Object.fromEntries((journal?.postings ?? []).map(({ accounts_id, type, amount }) => [accounts_id, type === "D" ? amount : -amount!]));
const change = (books: Books, id: number, more: Partial<Journal>) => books.env!.ledger.set(id, { ...books.env!.ledger.get(id)!, ...more });
const euros = (books: Books, account: number) => live(books).flatMap(journal => (journal.postings ?? []).filter(posting => posting.accounts_id === account)).reduce((sum, { type, amount }) => sum + (type === "D" ? 1 : -1) * Math.round(amount! * 100), 0) / 100;
const whole = (books: Books, account: number) => [...books.env!.ledger.values()].filter(journal => !journal.is_deleted && journal.id !== 9000).reduce((sum, journal) => sum + Math.round((lines(journal)[account] ?? 0) * 100), 0) / 100;

describe("review 9, first part", () => {
  it.each(SOURCES)("1: an empty answer excludes the journal even when another movement arrives (%s)", async source => {
    const rows = rowsOf([interest("2026-03-31T09:00:00Z", 800), eurbuy("2026-04-01T09:00:00Z", 15100, 8)]);
    // The purchase has not settled yet, so the owner does not see it.
    now("2026-04-08");
    const march = await book(rows, { ...MARCH, source, own: new Map([[8960, []]]) }, ["distributions"], start("fifo", 0, [hand("2026-04-01", { 1550: 151, 1120: -151 })]));
    expect(made(march), march.text).toHaveLength(1);
    now(TODAY);
    const april = await book(rows, { ...APRIL, source }, ["trades"], march);
    expect(made(april), april.text).toHaveLength(2);
    expect(lines(made(april)[1])).toEqual({ 1550: 151, 1120: -151 });
    // Random handles and untrusted-text delimiters can contain the same four digits.
    expect(april.text).not.toMatch(/"journal_id":8960\b/);
  });
  it.each(SOURCES)("2: an entry for a whole month, made by hand, is asked about (%s)", async source => {
    const rows = rowsOf([eurbuy("2026-03-10T09:00:00Z", 15100), eurbuy("2026-03-20T09:00:00Z", 17100)]);
    const after = await book(rows, { ...MARCH, source }, BOTH, start("fifo", 0, [hand("2026-03-31", { 1550: 322, 1120: -322 })]));
    expect(made(after), after.text).toEqual([]);
    expect(after.text).toMatch(/"journal_id":8960\b/);
  });
  it.each(SOURCES)("3: income that settles accrued interest is not booked again (%s)", async source => {
    const after = await book(rowsOf([interest("2026-03-10T09:00:00Z", 800, 2)]), { ...MARCH, source }, BOTH, start("fifo", 0, [hand("2026-03-12", { 1120: 8, 1390: -8 })]));
    expect(made(after), after.text).toEqual([]);
    expect(after.text).toMatch(/"journal_id":8960\b/);
  });
  it("4: what a file of that day could not show is named or booked after a change of source", async () => {
    const plain = movement({ id: 3, at: "2026-03-31T19:00:00Z", kind: "eurincome", usd: 322 }), fund = twinIncome(plain.at, "Distribution", "EUR", 3.22);
    const early = rowsOf([interest("2026-03-31T09:00:00Z", 800)]), late: Row[] = [...rowsOf([into("2026-03-31T18:00:00Z")], 2), { ...plain, twin: fund }], buyer = rowsOf([eurbuy("2026-04-01T10:00:00Z", 15100)], 5);
    now("2026-03-31");
    const march = await book(early, MARCH, BOTH, start("fifo", 0));
    now("2026-05-04");
    const rows = [...early, ...late, ...buyer], april = await book(rows, { ...APRIL, source: "mcp", readFrom: "2026-03-18" }, BOTH, march);
    for (const row of [...early, ...late]) expect(named(april, row) || times(april, row) === 1, `${row.kind}: ${april.text.slice(0, 3000)}`).toBe(true);
    expect(live(april).filter(journal => lines(journal)[1120] === 8).length).toBeLessThanOrEqual(1);
  });
  it("5: without its saved start line, an installation asks for one after the last entry of these tools", async () => {
    const rows = rowsOf([eurbuy("2026-03-10T09:00:00Z", 15100), eurbuy("2026-03-20T09:00:00Z", 17100)]);
    const first = await book(rows, { ...MARCH, through: "2026-03-15" }, BOTH, start("fifo", 0)), kept = made(first);
    expect(kept, first.text).toHaveLength(1);
    const lost = { ...start("fifo", null), journals: kept }, { payload } = await tool("trades", lost).run({ ...input(MARCH, rows), reporting_method: "efs_fair_value", dry_run: true });
    expect([payload.category, payload.error]).toEqual(["lightyear_start_missing", expect.stringContaining("as_of 2026-03-10")]);
  });
  it("5: another account id in a new installation books nothing again", async () => {
    const rows = rowsOf([eurbuy("2026-03-10T09:00:00Z", 15100, 2)]);
    const first = await book(rows, { ...MARCH, source: "mcp", through: "2026-03-10" }, BOTH, start("fifo", 0));
    expect(made(first), first.text).toHaveLength(1);
    moveBooks();
    const after = await book(rows, { ...MARCH, source: "mcp", from: "2026-03-11", through: "2026-03-12", account: OTHER_ID }, ["trades"], first);
    expect(made(after), after.text).toHaveLength(1);
  });
  it.each(SOURCES)("6: a monthly entry that was entered again keeps its history, also with an adjustment (%s)", async source => {
    const rows = rowsOf([eurbuy("2026-02-20T10:00:00Z", 15100), eurbuy("2026-03-20T10:00:00Z", 15100), eurbuy("2026-04-15T10:00:00Z", 17500)]);
    const month = (number: string, last: number): Part => ({ source, from: `2026-${number}-01`, through: `2026-${number}-${last}`, monthly: true, ...(source === "mcp" ? { month: `2026-${number}`, readFrom: "2026-01-18" } : {}) });
    const begin = { ...start("fifo", 0), opening: poolOpening(0, 0, "1.111111", "2026-01-31") };
    let books = await book(rows, month("02", 28), ["trades"], begin);
    books = await book(rows, month("03", 31), ["trades"], books);
    expect(made(books), books.log).toHaveLength(2);
    const draft = made(books).at(-1)!;
    change(books, draft.id!, { is_deleted: true });
    books.env!.ledger.set(9500, { ...draft, id: 9500, registered: true });
    const april = month("04", 30), signed = { complete_statement_confirmed: true, balances_and_fees_reconciled: true };
    const lots = [...books.lots, { isin: "US0079031078", reference: "ADJ-LOT", acquired_on: "2026-03-31", quantity: "1", carrying_cents: 8000 }];
    const { payload } = await tool("trades", books).run({ ...input({ ...april, readFrom: "2026-02-15" }, rows), monthly_mixed: { ...signed, reconciliation_id: "NEW-1", month: "2026-04" }, reporting_method: "efs_fair_value",
      cost_basis: { ...signed, reconciliation_id: "NEW-1", method: "fifo", as_of: "2026-03-31", lots }, dry_run: true });
    expect(JSON.stringify(payload)).not.toContain("history is incomplete");
    const after = await book(rows, april, ["trades"], books);
    expect(live(after).map(journal => lines(journal)[1120]), after.text).toEqual([-151, -151, -175]);
  });
  it("7: an answer is not saved against an entry that changed after the preview", async () => {
    const rows = rowsOf([eurbuy("2026-03-10T09:00:00Z", 15100)]), books = start("fifo", 0, [hand("2026-03-10", { 5000: 171, 1120: -171 }, { registered: false })]);
    const overlapping = { ...MARCH, from: "2026-02-15" };
    const first = await tool("distributions", books).run({ ...input(overlapping, rows), dry_run: true }), asked = first.payload.needs_decision?.find(question => question.journal_id === 8960);
    expect(asked?.question_id).toBeDefined();
    const env = tool("distributions", books), args = { ...input(overlapping, rows), own_entries: [{ journal_id: 8960, question_id: asked!.question_id, books: [] }] };
    const { payload } = await env.run({ ...args, dry_run: true });
    expect(payload.plan_handle).toBeDefined();
    env.ledger.set(8960, hand("2026-03-10", { 1550: 151, 5000: 171, 1120: -322 }));
    await env.run({ ...args, dry_run: false, plan_handle: payload.plan_handle });
    const after = await book(rows, MARCH, ["trades"], { ...books, env });
    expect(made(after), after.text).toEqual([]);
    expect(whole(after, 1120)).toBe(-322);
  });
  it("8: a purchase whose entry was deleted is named also when the next period starts after it", async () => {
    const rows = rowsOf([eurbuy("2026-03-10T09:00:00Z", 15100, 2), eurbuy("2026-03-12T09:00:00Z", 17100, 4), eurbuy("2026-03-17T09:00:00Z", 17500, 2)]);
    now("2026-03-20");
    const first = await book(rows, { ...MARCH, source: "mcp", through: "2026-03-12", readTo: "2026-03-20" }, ["trades"], start("fifo", 0));
    expect(made(first), first.text).toHaveLength(2);
    change(first, made(first)[0]!.id!, { is_deleted: true });
    now("2026-03-27");
    const after = await book(rows, { ...MARCH, source: "mcp", from: "2026-03-13", through: "2026-03-19", readFrom: "2026-02-27", readTo: "2026-03-27" }, ["trades"], first);
    expect(named(after, rows[0]!) || euros(after, 1120) === -497, after.text).toBe(true);
  });
});

describe("review 9, second part", () => {
  it.each(SOURCES)("1: the EUR value of the USD after an answer comes from the movements that the entry books (%s)", async source => {
    const rows = rowsOf([buy("2026-03-10T09:00:00Z"), into("2026-03-10T15:00:00Z"), buy("2026-03-12T09:00:00Z")]);
    const after = await book(rows, { ...MARCH, source, own: new Map([[8960, rows.slice(0, 2)]]) }, BOTH, start("fifo", 10000, [hand("2026-03-10", { 1550: 79.2, 8335: 1.08, 8500: 10, 1120: -90.28 })]));
    expect(made(after).map(lines), after.text).toEqual([{ 1550: 79.2, 8335: 0.8, 1120: -80 }]);
    // The entry changes: what was calculated from it is named, and nothing is booked on top.
    after.env!.ledger.set(8960, hand("2026-03-10", { 1550: 79.2, 8335: 2.08, 8500: 10, 1120: -91.28 }));
    const again = await book([...rows, ...rowsOf([buy("2026-04-10T09:00:00Z")], 40)], { ...APRIL, source }, ["trades"], after);
    expect(made(again), again.text).toHaveLength(1);
    expect(again.text).toContain("8960");
  });
  it.each(SOURCES)("1: an entry that valued the USD in another way holds what comes later, and the difference is named (%s)", async source => {
    const rows = rowsOf([buy("2026-03-10T09:00:00Z"), into("2026-03-10T15:00:00Z"), buy("2026-03-12T09:00:00Z")]);
    const after = await book(rows, { ...MARCH, source, own: new Map([[8960, rows.slice(0, 2)]]) }, BOTH, start("fifo", 10000, [hand("2026-03-10", { 1550: 79.2, 8335: 1.08, 1120: -80.28 })]));
    expect(made(after).map(lines), after.text).toEqual([]);
    expect(after.text).toContain("difference 10.00 EUR");
    expect(after.text).toContain("start line");
  });
  it("2: a valuation of an earlier version does not hide what nobody booked", async () => {
    const pairs = oldBooks("pairs"), checkpoint: EarlierPoolRecord = { record: "checkpoint", pool_key: POOL_KEY, as_of: "2026-03-31", ts: Date.parse("2026-03-31T23:59:59Z") / 1000, usd_cents: 0, eur_cents: 0, kind: "revaluation" };
    const rows = [...rowsOf([{ at: "2026-03-10T09:00:00Z", kind: "in", usd: 50000, fee: 35 }, { at: "2026-03-10T09:00:01Z", kind: "buy", usd: 50000, fee: 100 }]), ...rowsOf([into("2026-03-10T14:00:00Z"), buy("2026-03-10T14:00:05Z")], 53), ...rowsOf([interest("2026-04-10T09:00:00Z", 800)], 60)];
    const books: Books = { ...pairs, journals: pairs.journals!.slice(0, 1), earlier: [...pairs.earlier!, checkpoint] };
    const { payload } = await tool("revaluation", books).run({ ...input({ ...MARCH, through: "2026-04-30" }, rows), mode: "opening", as_of: "2026-03-31", expected_usd_holding: 0, not_booked_page: 1, dry_run: true });
    for (const row of rows.slice(2, 4)) expect(named({ ...books, text: JSON.stringify(payload) }, row), JSON.stringify(payload)).toBe(true);
  });
  it("3: USD that came and went in entries of the owner may have changed the EUR value of what is left", async () => {
    const move = (id: number, twin: Twin, usd: number): Row => { const ref = `${twin.rows[0]![1]}${id}`; return { id, at: String(twin.item.time), kind: "fund", usd, eur: 0, fee: 0, ref, twin: { ...twin, rows: twin.rows.map(row => row.map((cell, index) => index === 1 ? ref : cell)) } }; };
    const rows = [move(21, twinDeposit("2026-03-02T09:00:00Z", 100, "USD"), 10000), move(22, twinDeposit("2026-03-03T09:00:00Z", -100, "USD"), -10000), ...rowsOf([{ at: "2026-03-10T09:00:00Z", kind: "in", usd: 50000, fee: 35 }, { at: "2026-03-10T09:00:01Z", kind: "buy", usd: 50000, fee: 100 }])];
    const pairs = oldBooks("pairs"), entries = [hand("2026-03-02", { 1120: 80, 1020: -80 }), hand("2026-03-03", { 1020: 80, 8500: 5, 1120: -85 }, { id: 8961, document_number: "KD-8" })];
    const books: Books = { ...pairs, usd: 10000, journals: [...pairs.journals!.slice(0, 1), ...entries], earlier: [] };
    const { exec, dry } = await tool("revaluation", books).book({ ...input(MARCH, rows), mode: "revalue", as_of: "2026-03-31", expected_usd_holding: 100 });
    // Nobody but the owner can say what the 100 USD were worth, so nothing is booked before that.
    expect(exec.payload.error ?? dry.payload.needs_decision ?? dry.payload.error, JSON.stringify(exec.payload).slice(0, 2000)).toBeDefined();
  });
  it.each(["an entry made by hand after it", "a period without a booking"])("4: a late purchase is named after a change to the CSV, although there is %s", async name => {
    const isByHand = name.startsWith("an entry"), rows = rowsOf([...(isByHand ? [eurbuy("2026-03-20T09:00:00Z", 15100)] : []), eurbuy("2026-03-31T09:00:00Z", 17100, 2), eurbuy("2026-04-15T09:00:00Z", 17500), eurbuy("2026-04-24T09:00:00Z", 20000)]);
    const late = rows.at(-3)!, byHand = rows.at(-2)!;
    now("2026-04-01");
    const march = await book(rows, { ...MARCH, source: "mcp", readTo: "2026-04-01" }, BOTH, start("fifo", 0), { first: [twinDeposit("2026-03-02T08:00:00Z", 1000)] });
    if (isByHand) march.env!.ledger.set(8960, hand("2026-04-15", { 1550: 175, 1120: -175 }, { document_number: `LY:${byHand.ref}` }));
    now("2026-05-10");
    const april = await book(rows, APRIL, ["trades"], march);
    expect(named(april, late) || live(april).some(journal => lines(journal)[1120] === -171), april.text).toBe(true);
    expect(live(april).filter(journal => lines(journal)[1120] === -175).length, april.text).toBeLessThanOrEqual(1);
  });
  it("6: books in which an earlier version put two movements of one second in another order can go on", async () => {
    const at = "2026-03-10T16:00:00Z", rows = rowsOf([{ at, kind: "buy", usd: 2000, fee: 100 }, { at, kind: "out", usd: 4000 }], 2), [purchase, exchange] = [rows[0]!, rows[1]!], ts = Date.parse(at) / 1000;
    const common = { record: "event", pool_key: POOL_KEY, ts, state: "committed", source_digest: "x", recorded_at: "" }, postings = [{ accounts_id: 1550, type: "D", amount: 15.2 }, { accounts_id: 8335, type: "D", amount: 0.8 }, { accounts_id: 1120, type: "C", amount: 16 }];
    const earlier = [{ record: "checkpoint", kind: "opening", pool_key: POOL_KEY, ts: Date.parse("2026-02-28T23:59:59Z") / 1000, as_of: "2026-02-28", usd_cents: 10000, eur_cents: 8000 }, { ...common, ref: exchange.ref, kind: "conversion_out", usd_cents: -4000, eur_cents: -3200, document_number: `LY:${exchange.ref}`, journal_id: null, journal_broker_net_cents: 0, postings: [] },
      { ...common, ref: purchase.ref, kind: "buy_relief", usd_cents: -2000, eur_cents: -1600, document_number: `LY:${purchase.ref}`, journal_id: 8001, journal_broker_net_cents: -1600, effective_date: "2026-03-10",
        postings: postings.map(({ accounts_id, type, amount }) => ({ accounts_id, accounts_dimensions_id: null, type, amount_cents: Math.round(amount * 100) })) }] as unknown as EarlierPoolRecord[];
    const journal = { id: 8001, document_number: `LY:${purchase.ref}`, title: "Lightyear Buy: 1.000000 MSFT", operation_type: "ENTRY", effective_date: "2026-03-10", registered: true, is_deleted: false, postings } as unknown as Journal;
    const deposit = hand("2026-02-26", { 1120: 80, 1020: -80 }, { id: 8000, operation_type: "TRANSACTION" });
    const first = [twinDeposit("2026-02-26T08:00:00Z", 80), twinConversion("2026-02-27T09:00:00Z", "EUR", 80, 100)];
    const books: Books = { ...start("fifo", 10000, [deposit, journal]), earlier }, small = rowsOf([{ at: "2026-04-10T09:00:00Z", kind: "buy", usd: 1000 }], 30);
    const all = [...rows, ...small], opened = await open(all, { ...MARCH, from: "2026-02-01" }, books, "2026-03-31", first);
    expect(opened.text).toContain('"carrying_value_difference":0');
    expect(opened.unopened, opened.text).toBeUndefined();
    const april = await book(all, APRIL, ["trades"], opened);
    expect(made(april).map(lines), april.text).toEqual([{ 1550: 8, 1120: -8 }]);
    expect(held(april)).toEqual({ usd: 3000, eur: 2400 });
  });
});

describe("the review of the redesign", () => {
  const sap = { isin: "DE0007164600", acquired_on: "2026-01-05", quantity: "1", carrying_cents: 7000, reference: "LOT-SAP" };
  it("1 and 2: nothing is booked while an earlier movement may still be on its way", async () => {
    const [late, sale] = rowsOf([eurbuy("2026-03-30T09:00:00Z", 11000, 3), { at: "2026-03-31T09:00:00Z", kind: "eurbuy", usd: 12000, days: 1 }]) as [Row, Row];
    // The same as a sale of one SAP at 120.
    const twin: Twin = { rows: sale.twin.rows.map(row => row.map((cell, index) => index === 4 ? "Sell" : cell)), item: structuredClone(sale.twin.item) }, details = twin.item.details as { side: string };
    details.side = "SELL"; (twin.item.amount as { amount: number }).amount = 120;
    const rows = [late, { ...sale, eur: 12000, twin }], books = { ...start("weighted_average", 0), lots: [sap] }, part: Part = { ...MARCH, source: "mcp", withoutLots: false };
    now("2026-04-01");
    const first = await book(rows, { ...part, readTo: "2026-04-01" }, ["trades"], books);
    now("2026-05-04");
    const after = await book(rows, part, ["trades"], { ...first, lots: books.lots });
    expect(live(after).map(journal => lines(journal)[1120]), after.text).toEqual([-110, 120]);
    expect(euros(after, 8330), after.text).toBe(-30);
  });
  it.each(SOURCES)("3: an entry from before the period can hold a purchase of the period (%s)", async source => {
    const rows = rowsOf([eurbuy("2026-04-01T09:00:00Z", 15100)]);
    const after = await book(rows, { ...APRIL, source }, ["trades"], start("fifo", 0, [hand("2026-03-31", { 1550: 151, 1120: -151 })]));
    expect(made(after), after.text).toEqual([]);
    expect(after.text).toContain("8960");
  });
  it.each(SOURCES)("3: an entry of the month after the next can hold a purchase of this one (%s)", async source => {
    const rows = rowsOf([eurbuy("2026-03-31T09:00:00Z", 15100)]);
    const after = await book(rows, { ...MARCH, source }, ["trades"], start("fifo", 0, [hand("2026-05-01", { 1550: 151, 1120: -151 })]));
    expect(made(after), after.text).toEqual([]);
    expect(after.text).toContain("8960");
  });
  it.each(SOURCES)("4: an entry whose number was changed does not let its purchase be booked again (%s)", async source => {
    const rows = rowsOf([eurbuy("2026-03-10T09:00:00Z", 15100)]), first = await book(rows, { ...MARCH, source }, ["trades"], start("fifo", 0)), [entry] = made(first);
    change(first, entry!.id!, { document_number: entry!.document_number!.replace(/09:?00:?00/, found => found.replace("09", "10")).replace(/.$/, "9") });
    const lost = start("fifo", 0), after = await book(rows, { ...MARCH, source }, ["trades"], { ...first, env: { ...first.env!, store: tool("trades", lost).store } });
    expect(made(after), after.text).toHaveLength(1);
  });
  it.each(SOURCES)("5: income whose own entry was deleted later is named (%s)", async source => {
    const rows = rowsOf([interest("2026-03-10T09:00:00Z", 800), eurbuy("2026-04-30T09:00:00Z", 15100), eurbuy("2026-05-10T09:00:00Z", 17100)]);
    const first = await book(rows, { ...MARCH, source, through: "2026-04-30", own: new Map([[8960, rows.slice(0, 1)]]) }, BOTH, start("fifo", 0, [hand("2026-03-10", { 1120: 8, 8400: -8 })]));
    expect(made(first), first.text).toHaveLength(1);
    change(first, 8960, { is_deleted: true });
    const after = await book(rows, { ...MARCH, source, from: "2026-04-16", through: "2026-05-31", readFrom: "2026-04-16" }, ["trades"], first);
    expect(named(after, rows[0]!) || live(after).some(journal => lines(journal)[1120] === 8), after.text).toBe(true);
  });
  it.each(SOURCES)("1: a start line cannot hide movements that have not settled (%s)", async source => {
    const rows = rowsOf([eurbuy("2026-03-31T09:00:00Z", 15100, 2)]), begin = { ...start("fifo", null), unseen: 0 };
    now("2026-04-01");
    const early = await open(rows, { ...MARCH, source }, begin, "2026-03-31");
    expect(early.text).toContain("2026-04-07");
    expect(early.env!.store.read()).toEqual([]);
    now("2026-04-08");
    expect((await open(rows, { ...MARCH, source }, begin, "2026-03-31")).text).toContain(keyOf(rows[0]!));
  });
  it.each(SOURCES)("6: a start line does not cut a monthly entry, and a purchase that turns up later is named (%s)", async source => {
    const rows = rowsOf([eurbuy("2026-03-05T09:00:00Z", 10000), eurbuy("2026-03-20T09:00:00Z", 12000), eurbuy("2026-03-25T09:00:00Z", 13000)]), known = rows.slice(0, 2);
    const month: Part = { ...MARCH, source, monthly: true, withoutLots: false, ...(source === "mcp" ? { month: "2026-03" } : {}) };
    const first = await book(known, month, ["trades"], start("fifo", 0));
    expect(made(first), first.text).toHaveLength(1);
    // The rules folder is new: only the journal is left.
    const previous = process.env.EARVELDAJA_RULES_DIR!;
    const lost = { ...start("fifo", null, live(first)), unseen: 0 }, cut = await open(known, { ...MARCH, source }, lost, "2026-03-15");
    expect(cut.text).toContain("usd_pool_opening_day");
    expect(cut.env!.store.read()).toEqual([]);
    process.env.EARVELDAJA_RULES_DIR = previous;
    const late = await book(rows, { ...MARCH, source }, ["trades"], first);
    expect(late.text).toContain(keyOf(rows[2]!));
    expect(whole(late, 1550) === 220 || whole(late, 1550) === 350, late.text).toBe(true);
    // The harness keeps running until a second preview finds nothing more.
    expect(late.log!.slice(first.log!.length)).toContain('"duplicates_skipped":2');
    expect(times(late, rows[2]!)).toBe(whole(late, 1550) === 350 ? 1 : 0);
  });
  it.each(SOURCES)("7: a month is booked from a reading that starts before it (%s)", async source => {
    const rows = rowsOf([eurbuy("2026-03-31T09:00:00Z", 15100), eurbuy("2026-04-10T09:00:00Z", 17100)]), first = await book(rows, { ...MARCH, source }, ["trades"], start("fifo", 0));
    expect(made(first), first.text).toHaveLength(1);
    const april: Part = { ...APRIL, source, ...(source === "mcp" ? { month: "2026-04", readFrom: "2026-03-17", withoutLots: false } : { from: "2026-03-17" }) };
    const sign = { complete_statement_confirmed: true, balances_and_fees_reconciled: true, reconciliation_id: "OPEN-2026-04-01" };
    const after = await book(rows, { ...april, more: { monthly_mixed: { ...sign, month: "2026-04" } } }, ["trades"], first);
    expect(made(after).map(journal => lines(journal)[1120]), after.text).toEqual([-151, -171]);
    expect(made(after)[1]!.document_number).toMatch(/^LY:MONTH:TESTACCT1:2026-04 1 [0-9a-f]{12} #[0-9a-f]{12}$/);
  });
  it("10: the conversion and its fee in an entry of version 0.64 are not offered for booking", async () => {
    const rows = rowsOf([{ ...into("2026-03-10T09:00:00Z") }, buy("2026-03-10T09:00:01Z"), { at: "2026-03-11T09:00:00Z", kind: "fund", usd: 5000 }]);
    const old = hand("2026-03-10", { 1550: 79.2, 8335: 1.08, 1120: -80.28 }, { document_number: `LY:${rows[1]!.ref}`, title: "Lightyear Buy: 1.000000 MSFT [efs_fair_value]" });
    // Fund the purchase and the USD savings sweep. At 1.25 USD/EUR the USD 50 deposit adds EUR 40.
    const deposits = [twinDeposit("2026-03-02T09:00:00Z", 300), twinDeposit("2026-03-03T09:00:00Z", 50, "USD")];
    const begin = { ...start("fifo", null, [old,
      hand("2026-03-02", { 1120: 300, 1020: -300 }, { id: 8961, document_number: "KD-8" }),
      hand("2026-03-03", { 1120: 40, 1020: -40 }, { id: 8962, document_number: "KD-9" }),
    ]), unseen: 5000 };
    const asked = await open(rows, MARCH, begin, "2026-03-31", deposits);
    expect(asked.text).toContain('"carrying_value_difference":0');
    expect(asked.text).toContain('"status":"opening_stored"');
    expect(asked.text).toContain('"not_booked_count":1');
    expect(asked.text).toContain("Do not book a conversion or its fee separately");
    expect(asked.text).not.toContain(keyOf(rows[2]!));
    const after = await book([...rows, ...rowsOf([eurbuy("2026-04-10T09:00:00Z", 15100)], 5)], APRIL, BOTH, asked);
    expect(made(after).map(journal => lines(journal)[1120]), after.text).toEqual([-151]);
  });
  it.each(SOURCES)("8: two entries can hold one purchase (%s)", async source => {
    const rows = rowsOf([buy("2026-03-10T09:00:00Z")]), entries = [hand("2026-03-10", { 1550: 79.2, 1120: -79.2 }), hand("2026-03-10", { 8335: 0.8, 1120: -0.8 }, { id: 8961, document_number: "KD-8" })];
    const begin = { ...start("fifo", 10000, entries), opening: poolOpening(10000, 8000, "1.25", "2026-02-28") };
    const after = await book(rows, { ...MARCH, source, own: new Map([[8960, rows], [8961, rows]]) }, BOTH, begin);
    expect(made(after), after.text).toEqual([]);
    expect(/"code":"lightyear_own_entry"/.test(after.text), after.text).toBe(false);
    expect(content(after).length).toBeGreaterThan(0);
    expect(whole(after, 1120)).toBe(-80);
    expect(held(after)).toEqual({ usd: 0, eur: 0 });
  });
  it.each(SOURCES)("9: two movements with one name are booked by hand, and the answer closes both (%s)", async source => {
    const rows = rowsOf([interest("2026-03-10T09:00:00Z", 800), interest("2026-03-10T09:00:00Z", 900)]), part = { ...MARCH, source }, waiting = await book(rows, part, BOTH, start("fifo", 0));
    expect(made(waiting), waiting.text).toEqual([]);
    expect(waiting.text).toContain("own_entries");
    const entries = [hand("2026-03-10", { 1120: 8, 8400: -8 }), hand("2026-03-10", { 1120: 9, 8400: -9 }, { id: 8961, document_number: "KD-8" })];
    const after = await book(rows, { ...part, own: new Map([[8960, rows], [8961, rows]]) }, BOTH, start("fifo", 0, entries));
    expect(made(after), after.text).toEqual([]);
    expect(whole(after, 1120)).toBe(17);
    const later = await book([...rows, ...rowsOf([eurbuy("2026-04-10T09:00:00Z", 15100)], 5)], { ...APRIL, source }, ["trades"], after);
    expect(made(later), later.text).toHaveLength(1);
    expect(later.text).not.toContain("It has to start on");
  });
  it.each(SOURCES)("9: two orders of one security in one second are booked by hand, and the next period goes on after them (%s)", async source => {
    const at = "2026-03-10T09:00:00Z", twins = [1, 2].map(count => { const twin = twinOrder(at, "Buy", "SAP", count, 149 + count); twin.rows[0]![1] += String(count); return twin; });
    const rows = twins.map((twin, index): Row => ({ ...rowsOf([eurbuy(at, 15000)], index + 1)[0]!, twin })), next = rowsOf([eurbuy("2026-04-10T09:00:00Z", 15100)], 5);
    const part = { ...MARCH, source, withoutLots: false }, waiting = await book(rows, part, ["trades"], start("fifo", 0));
    expect(made(waiting), waiting.text).toEqual([]);
    expect(waiting.text).toContain("own_entries");
    const entries = [hand("2026-03-10", { 1550: 150, 1120: -150 }), hand("2026-03-10", { 1550: 302, 1120: -302 }, { id: 8961, document_number: "KD-8" })], begin = start("fifo", 0, entries);
    const lots = [...begin.lots, { isin: twins[0]!.rows[0]![3]!, reference: "SAP-MARCH", acquired_on: "2026-03-10", quantity: "3", carrying_cents: 45200 }];
    const after = await book([...rows, ...next], { ...APRIL, source, withoutLots: false, own: new Map(rows.map((row, index) => [8960 + index, [row]])) }, ["trades"], { ...begin, lots });
    expect(made(after), after.text).toHaveLength(1);
    expect(whole(after, 1120)).toBe(-150 - 302 - 151);
  });
});

describe("an entry of these tools that was changed afterwards", () => {
  const rows = rowsOf([interest("2026-03-10T09:00:00Z", 800), eurbuy("2026-03-11T09:00:00Z", 15100), into("2026-03-12T08:00:00Z"), buy("2026-03-12T09:00:00Z")]);
  const scaled = (journal: Journal, factor: number) => ({ postings: journal.postings!.map(posting => ({ ...posting, amount: Math.round(posting.amount! * factor * 100) / 100 })) });
  it.each(SOURCES)("is named when its amount is not that of the movement, and is not booked again (%s)", async source => {
    const books = await book(rows, { ...MARCH, source }, BOTH, start("fifo", 0)), before = made(books), count = before.length;
    expect(count, books.text).toBe(4);
    const same = await book(rows, { ...MARCH, source }, BOTH, books);
    expect(same.text).not.toContain("reference_journal_conflict");
    for (const index of [0, 1]) {
      const row = rows[index]!, entry = made(same).find(journal => baseNumber(journal.document_number ?? "") === `LY:${keyOf(row)}`)!, whole = structuredClone(entry);
      change(same, entry.id!, scaled(entry, 1.1));
      const after = await book(rows, { ...MARCH, source }, BOTH, same);
      expect(made(after)).toHaveLength(count);
      expect(after.text, after.text).toContain("lightyear_own_entry");
      expect(after.text).toContain(String(entry.id));
      change(same, entry.id!, whole);
    }
  });
});

it("a period that is too long is cut at a day that is complete, not at the day before the held movement", async () => {
  now("2026-03-12");
  const after = await book(rowsOf([eurbuy("2026-03-11T09:00:00Z", 15100)]), { source: "mcp", from: "2026-03-01", through: "2026-03-11", readTo: "2026-03-12" }, ["trades"], start("fifo", 0));
  expect(made(after), after.text).toEqual([]);
  expect(after.text).toContain('"through":"2026-03-05"');
  expect(after.text).toContain("OR-20260311T090000-BUY-EUR-SAP-1");
});

describe("what only the journals of the books show", () => {
  const rows = rowsOf([eurbuy("2026-03-10T09:00:00Z", 15100), eurbuy("2026-03-20T09:00:00Z", 17100)]);
  it.each(SOURCES)("a monthly entry names its movements, also when this computer has lost its records of it (%s)", async source => {
    const month: Part = { source, from: "2026-03-01", through: "2026-03-31", monthly: true, ...(source === "mcp" ? { month: "2026-03" } : {}) };
    const first = await book(rows, month, ["trades"], start("fifo", 0));
    expect(made(first), first.text).toHaveLength(1);
    movementStore.reset();
    movementStore.replace([]);
    expect(movementStore.read()).toEqual([]);
    const after = await book(rows, { ...MARCH, source }, ["trades"], first);
    expect(made(after), after.text).toHaveLength(1);
    expect(after.text).toContain('"duplicates_skipped":2');
  });
  it.each(["per trade", "monthly"].flatMap(kind => SOURCES.flatMap(source => [true, false].map(withoutLots => [kind, source, withoutLots] as const))))("an installation that lost all its records goes on after a new start line (%s, %s, without lots %s)", async (kind, source, withoutLots) => {
    const all = [...rows, ...rowsOf([into("2026-03-21T09:00:00Z"), eurbuy("2026-04-10T09:00:00Z", 15300)], 5)];
    const march: Part = { source, from: "2026-03-01", through: "2026-03-31", withoutLots, ...(kind === "monthly" ? { monthly: true, withoutLots: false, ...(source === "mcp" ? { month: "2026-03" } : {}) } : {}) };
    const first = await book(all, march, ["trades"], start("fifo", 0)), kept = live(first);
    expect(made(first).length, first.text).toBeGreaterThan(0);
    const lost = { ...start("fifo", null, kept), unseen: 0 };
    const again = await open(all, { ...MARCH, source }, lost, "2026-03-31");
    const after = await book(all, { ...APRIL, source, withoutLots }, ["trades"], again);
    expect(live(after).filter(journal => journal.effective_date! > "2026-04"), after.text).toHaveLength(1);
    expect(live(after)).toHaveLength(kept.length + 1);
  });
  it.each(SOURCES)("a second entry with the same number is asked about, and nothing near it is booked before the answer (%s)", async source => {
    const rows = rowsOf([eurbuy("2026-03-10T09:00:00Z", 15100), eurbuy("2026-03-12T09:00:00Z", 17100)]);
    const first = await book(rows.slice(0, 1), { ...MARCH, source }, ["trades"], start("fifo", 0)), [entry] = made(first);
    first.env!.ledger.set(9960, { ...structuredClone(entry!), id: 9960 });
    const twice = await book(rows, { ...MARCH, source }, ["trades"], first);
    expect(twice.text).toContain("9960");
    expect(twice.text).toContain("lightyear_own_entry");
    expect(live(twice).filter(journal => baseNumber(journal.document_number ?? "") === `LY:${keyOf(rows[1]!)}`)).toEqual([]);
  });
  it.each(SOURCES)("an entry that changed after the answer is asked about again (%s)", async source => {
    // Not booked in this run, so the entry could still hold it.
    const both = await book(rows.slice(0, 1), { ...MARCH, source, own: new Map([[8960, []]]), skip: "SAP" }, ["trades"], start("fifo", 0, [hand("2026-03-10", { 1550: 5, 1120: -5 })]));
    expect(made(both), both.text).toEqual([]);
    change(both, 8960, hand("2026-03-10", { 1550: 151, 1120: -151 }));
    const after = await book(rows.slice(0, 1), { ...MARCH, source }, ["trades"], both);
    expect(made(after), after.text).toEqual([]);
    expect(after.text).toContain("lightyear_own_entry");
  });
});

it("a lost record of an entry after the start line stops the run and names the way out, which works", async () => {
  const rows = rowsOf([eurbuy("2026-03-10T09:00:00Z", 15100), eurbuy("2026-04-10T09:00:00Z", 17100)]), part: Part = { ...MARCH, withoutLots: false };
  const first = await book(rows, part, ["trades"], start("fifo", 0));
  expect(made(first), first.text).toHaveLength(1);
  movementStore.replace([]);
  // Observe the refusal before the harness can retry with the full missing history.
  const env = tool("trades", first);
  const stopped = await env.book({ ...input(APRIL, rows), reporting_method: "efs_fair_value",
    cost_basis: { method: "fifo", as_of: "2026-03-31", lots: first.lots, complete_statement_confirmed: true, balances_and_fees_reconciled: true, reconciliation_id: "APRIL" } });
  expect(made({ ...first, env }), JSON.stringify(stopped.dry.payload)).toHaveLength(1);
  expect(stopped.dry.payload.error).toContain("confirm a new start");
  const after = await book(rows, { ...APRIL, withoutLots: false }, ["trades"], await open(rows, part, first, "2026-03-31"));
  expect(made(after), after.text).toHaveLength(2);
});

it.each(SOURCES.flatMap(source => ["LY:OR-OLD1", "LY:MONTH:TESTACCT1:2026-03", "KD-7"].map(number => [source, number] as const)))("an entry of an earlier version on the start day is not asked about, one made by hand is (%s, %s)", async (source, document_number) => {
  const begin = start("fifo", null, [hand("2026-03-31", { 1550: 151, 1120: -151 }, { document_number, ...(document_number.includes("MONTH") ? { title: "Lightyear 2026-03 trades (1) efs_fair_value 0123456789abcdef01234567" } : {}) })]);
  const after = await book(rowsOf([eurbuy("2026-04-02T09:00:00Z", 15100)]), { ...APRIL, source }, ["trades"], { ...begin, usd: 0, opening: poolOpening(0, 0, "1.25", "2026-03-31") });
  expect(made(after), after.text).toHaveLength(document_number === "KD-7" ? 0 : 1);
  expect(after.text.includes("lightyear_own_entry")).toBe(document_number === "KD-7");
});

it.each(SOURCES)("the EUR cash fund, which is not booked, neither stays open nor is offered at the start line (%s)", async source => {
  const sweep = (at: string, side: "Buy" | "Sell", id: number): Row => ({ ...rowsOf([eurbuy(at, 5000)], id)[0]!, twin: twinOrder(at, side, "BRICEKSP", 50, 1) });
  const rows = [sweep("2026-03-05T09:00:00Z", "Buy", 11), sweep("2026-03-06T09:00:00Z", "Sell", 12), ...rowsOf([eurbuy("2026-03-10T09:00:00Z", 15100), eurbuy("2026-04-10T09:00:00Z", 17100)])];
  const first = await book(rows, { ...MARCH, source }, BOTH, start("fifo", 0));
  expect(made(first), first.text).toHaveLength(1);
  expect(first.text).not.toContain("BRICEKSP-50");
  const after = await book(rows, { ...APRIL, source, readFrom: "2026-03-18", from: "2026-03-18" }, BOTH, first);
  expect(made(after), after.text).toHaveLength(2);
  expect(after.log!.slice(first.log!.length)).not.toContain("It has to start on");
  const asked = await open(rows, { ...MARCH, source }, { ...start("fifo", null), unseen: 0 }, "2026-03-31");
  expect(asked.text).toContain('"not_booked_count":1');
});

it("a movement list that is full stops the booking before an entry is created", async () => {
  const rows = rowsOf([eurbuy("2026-03-10T09:00:00Z", 15100)]), upsert = vi.spyOn(movementStore, "replace").mockImplementation(() => { throw new Error("lightyear-movement-list.json would exceed the maximum size; not written."); });
  try {
    const after = await book(rows, MARCH, ["trades"], start("fifo", 0));
    expect(upsert).toHaveBeenCalled();
    expect(made(after), after.text).toEqual([]);
  } finally { upsert.mockRestore(); }
});
