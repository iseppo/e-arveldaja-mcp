import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { book, content, conserved, files, forgetBooks, input, keyOf, named, open, openings, start, TODAY, tool, type Books, type Part } from "../__fixtures__/lightyear-books.js";
import { movement, type Row, type Spec } from "../__fixtures__/lightyear-moves.js";
import { twinConversion, twinDeposit, twinIncome, twinOrder, type Twin } from "../__fixtures__/lightyear-twin.js";
import { BANK_JOURNAL, POOL_KEY } from "../__fixtures__/lightyear-pool-harness.js";
import { earlierTradeStore, type EarlierPoolRecord, type EarlierTrade } from "../lightyear/earlier-records.js";
import { movementStore } from "../lightyear/movement-list.js";
import type { Journal } from "../types/api.js";

/** The examples of review round 10. As in round 9: every movement is in the books once, or the answer names it. */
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

const SOURCES = ["csv", "mcp"] as const, BOTH = ["distributions", "trades"] as const;
const rowsOf = (specs: ReadonlyArray<Omit<Spec, "id">>, first = 1): Row[] => specs.map((spec, index) => movement({ ...spec, id: index + first }));
const eurbuy = (at: string, usd: number, days = 0) => ({ at, kind: "eurbuy" as const, usd, days });
/** A row of its own twin, for what lightyear-moves.ts cannot say. */
const own = (id: number, at: string, eur: number, twin: Twin): Row => ({ ...rowsOf([eurbuy(at, Math.abs(eur))], id)[0]!, eur, twin: { ...twin, rows: twin.rows.map(row => row.map((cell, index) => index === 1 ? cell + String(id) : cell)) }, ref: twin.rows[0]![1] + String(id) });
/** One SAP at 150 with a fee of 1. */
const sap = (id: number, at: string) => own(id, at, -15100, twinOrder(at, "Buy", "SAP", 1, 150, 1));
const MARCH: Part = { source: "csv", from: "2026-03-01", through: "2026-03-31", withoutLots: true }, APRIL: Part = { ...MARCH, from: "2026-04-01", through: "2026-04-30", readFrom: "2026-03-18" };
/** Signed EUR amounts by account. */
const entry = (id: number, effective_date: string, amounts: Record<number, number>, more: Partial<Journal> = {}): Journal => ({ id, document_number: `KD-${id}`, title: "Käsitsi", operation_type: "ENTRY", effective_date, registered: true, is_deleted: false,
  postings: Object.entries(amounts).map(([account, amount]) => ({ accounts_id: Number(account), type: amount < 0 ? "C" : "D", amount: Math.abs(amount) })), ...more } as unknown as Journal);
/** With the entries of the owner, whose ids the helper `journals` leaves out. */
const live = (books: Books) => [...books.env!.ledger.values()].filter(journal => !journal.is_deleted && (journal.id! >= 8950 && journal.id !== BANK_JOURNAL.id)), made = (books: Books) => live(books).filter(journal => journal.id! > 9000);
const lines = (journal: Journal | undefined) => Object.fromEntries((journal?.postings ?? []).map(({ accounts_id, type, amount }) => [accounts_id, type === "D" ? amount : -amount!]));
const change = (books: Books, id: number, more: Partial<Journal>) => books.env!.ledger.set(id, { ...books.env!.ledger.get(id)!, ...more });
const euros = (books: Books, account: number) => live(books).reduce((sum, journal) => sum + Math.round(((lines(journal)[account] as number | undefined) ?? 0) * 100), 0) / 100;
const sign = (reconciliation_id: string) => ({ complete_statement_confirmed: true, balances_and_fees_reconciled: true, reconciliation_id });
const month = (source: Part["source"], number: string, last: number): Part => ({ source, from: `2026-${number}-01`, through: `2026-${number}-${last}`, monthly: true, ...(source === "mcp" ? { month: `2026-${number}`, readFrom: "2026-02-15" } : { withoutLots: true }) });

describe("round 10: what an entry made by hand books", () => {
  it.each(SOURCES)("USD income in an entry of the owner stays in the USD that later purchases use (%s)", async source => {
    const rows = rowsOf([{ at: "2026-03-10T09:00:00Z", kind: "income", usd: 10000 }, { at: "2026-04-15T09:00:00Z", kind: "buy", usd: 15000 }]);
    const march = await book(rows, { ...MARCH, own: new Map([[8960, rows.slice(0, 1)]]) }, ["distributions"], start("fifo", 20000, [entry(8960, "2026-03-10", { 1120: 80, 8320: -80 })]));
    const april = await book(rows, { ...APRIL, source }, ["trades"], march);
    expect(made(april).map(lines), april.text).toEqual([{ 1550: 120, 8500: 10, 1120: -130 }]);
  });
  it("USD income in an entry of the owner, with other income booked by the tool", async () => {
    const rows = rowsOf([{ at: "2026-03-10T09:00:00Z", kind: "income", usd: 5000 }, { at: "2026-03-20T09:00:00Z", kind: "eurincome", usd: 800 }, { at: "2026-04-13T09:00:00Z", kind: "buy", usd: 10000, fee: 100 }]);
    const march = await book(rows, { ...MARCH, own: new Map([[8960, rows.slice(0, 1)]]) }, ["distributions"], start("fifo", 10000, [entry(8960, "2026-03-10", { 1120: 40, 8320: -40 })]));
    expect(made(march), march.text).toHaveLength(1);
    const april = await book(rows, APRIL, ["trades"], march);
    expect(made(april).slice(1).map(lines), april.text).toEqual([{ 1550: 79.2, 8335: 0.8, 8500: 6.67, 1120: -86.67 }]);
  });
  it.each(SOURCES)("a draft of the tool that the owner makes into an entry for the whole month is asked about (%s)", async source => {
    const rows = rowsOf([eurbuy("2026-03-10T09:00:00Z", 15100), eurbuy("2026-03-31T09:00:00Z", 17100)]);
    const first = await book(rows, { ...MARCH, source, through: "2026-03-15" }, ["trades"], start("fifo", 0)), [draft] = made(first);
    expect(made(first), first.text).toHaveLength(1);
    change(first, draft!.id!, { document_number: "KD-7", effective_date: "2026-03-31", postings: entry(1, "", { 1550: 322, 1120: -322 }).postings! });
    const after = await book(rows, { ...MARCH, source }, ["trades"], first);
    expect(euros(after, 1120), after.text).toBe(-322);
    expect(after.text).toContain("lightyear_own_entry");
  });
  it.each(["the entry of the principal is deleted", "the debit goes to another account", "the entry keeps only the fee"])("a purchase that the owner's entries no longer hold is named: %s", async name => {
    const rows = [sap(1, "2026-03-10T09:00:00Z"), ...rowsOf([eurbuy("2026-04-15T09:00:00Z", 17500)], 5)], isSplit = name.includes("deleted"), isBare = name.includes("fee");
    const entries = isSplit ? [entry(8960, "2026-03-10", { 1550: 150, 1120: -150 }), entry(8961, "2026-03-10", { 8335: 1, 1120: -1 })]
      : [entry(8960, "2026-03-10", { 1550: 150, 8335: 1, 1120: -151 }, isBare ? { document_number: rows[0]!.ref } : { registered: false })];
    const march = await book(rows, { ...MARCH, own: new Map(entries.map(({ id }) => [id!, rows.slice(0, 1)])) }, ["trades"], { ...start("fifo", 0, entries), bareList: true });
    expect(made(march), march.text).toEqual([]);
    change(march, 8960, isSplit ? { is_deleted: true } : { postings: entry(1, "", isBare ? { 8335: 1, 1120: -1 } : { 5000: 150, 8335: 1, 1120: -151 }).postings! });
    const april = await book(rows, APRIL, ["trades"], march);
    expect(named({ ...april, text: april.log!.slice(march.log!.length) }, rows[0]!), april.text).toBe(true);
  });
  it("an answer about something else does not release a purchase that two entries hold", async () => {
    const rows = [sap(1, "2026-03-10T09:00:00Z"), ...rowsOf([{ at: "2026-03-19T09:00:00Z", kind: "eurincome", usd: 800 }], 5)], entries = [entry(8960, "2026-03-12", { 1550: 150, 1120: -150 }), entry(8961, "2026-03-10", { 8335: 1, 1120: -1 })];
    const own = new Map(entries.map(({ id }) => [id!, rows.slice(0, 1)]));
    const first = await book(rows, { ...MARCH, through: "2026-03-17", own }, ["trades"], start("fifo", 0, entries));
    const second = await book(rows, { ...MARCH, own }, ["distributions"], first);
    change(second, 8961, { is_deleted: true });
    const after = await book(rows, MARCH, ["trades"], second);
    expect(euros(after, 1550), after.text).toBe(150);
    expect(named(after, rows[0]!)).toBe(true);
  });
  it("an answer holds only for the entry as the question showed it", async () => {
    const rows = [sap(1, "2026-03-10T09:00:00Z")], books = start("fifo", 0, [entry(8960, "2026-03-10", { 5000: 171, 1120: -171 }, { registered: false })]), env = tool("distributions", books);
    const { payload } = await env.run({ ...input({ ...MARCH, from: "2026-02-15" }, rows), dry_run: true }), asked = payload.needs_decision?.find(question => question.journal_id === 8960) as Record<string, unknown> | undefined;
    expect(asked).toBeDefined();
    env.ledger.set(8960, entry(8960, "2026-03-10", { 5000: 171, 1550: 150, 8335: 1, 1120: -322 }, { registered: false }));
    await env.book({ ...input({ ...MARCH, from: "2026-02-15" }, rows), own_entries: [{ journal_id: 8960, books: [], ...(asked!.question_id === undefined ? {} : { question_id: asked!.question_id }) }] });
    const after = await book(rows, MARCH, ["trades"], { ...books, env });
    expect(euros(after, 1120), after.text).toBe(-322);
  });
  it("an entry with a broker's reference made after the start was confirmed is asked about, also on the start day", async () => {
    const row = own(1, "2026-04-01T06:00:00Z", 800, twinIncome("2026-04-01T06:00:00Z", "Interest", "EUR", 8)), begin = start("fifo", null);
    const started = await open([row], { ...MARCH, through: "2026-04-30" }, { ...begin, unseen: 0 }, "2026-03-31");
    started.env!.ledger.set(9960, entry(9960, "2026-03-31", { 1120: 8, 8400: -8 }, { document_number: `LY:${row.ref}` }));
    const after = await book([row], { ...APRIL, source: "mcp" }, ["distributions"], started);
    expect(euros(after, 1120), after.text).toBe(8);
    expect(after.text).toContain("9960");
  });
});

describe("round 10: entries of these tools", () => {
  it.each(SOURCES)("a monthly number on a copy with other amounts is asked about (%s)", async source => {
    const rows = rowsOf([eurbuy("2026-03-10T09:00:00Z", 15100), eurbuy("2026-04-15T09:00:00Z", 17100)]), first = await book(rows, month(source, "03", 31), ["trades"], start("fifo", 0)), [march] = made(first);
    expect(made(first), first.text).toHaveLength(1);
    first.env!.ledger.set(9500, { ...structuredClone(march!), id: 9500, effective_date: "2026-04-30", registered: true, postings: entry(1, "", { 1550: 171, 1120: -171 }).postings! });
    const after = await book(rows, month(source, "04", 30), ["trades"], first);
    expect(euros(after, 1120), after.text).toBe(-322);
    expect(after.text).toContain("9500");
  });
  it("a purchase in a monthly entry is not booked again after the list of movements is lost", async () => {
    const rows = rowsOf([eurbuy("2026-03-10T09:00:00Z", 15100), eurbuy("2026-03-31T09:00:00Z", 17100, 10)]);
    now("2026-04-09");
    const first = await book(rows, { ...month("mcp", "03", 31), readTo: "2026-04-09" }, ["trades"], start("fifo", 0));
    expect(made(first).map(journal => lines(journal)[1120]), first.text).toEqual([-151]);
    movementStore.replace([]);
    now("2026-04-17");
    const after = await book(rows, month("csv", "03", 31), ["trades"], first);
    expect([-151, -322], after.text).toContain(euros(after, 1120));
    expect(after.text).toContain(keyOf(rows[1]!));
  });
  it.each(["per trade", "monthly"])("an entry that was entered again before a new start does not stop the next purchase (%s)", async kind => {
    const rows = rowsOf([eurbuy("2026-03-10T09:00:00Z", 15100), eurbuy("2026-04-15T09:00:00Z", 17500)]), part: Part = kind === "monthly" ? { ...month("csv", "03", 31), withoutLots: false } : { ...MARCH, withoutLots: false };
    const first = await book(rows, part, ["trades"], start("fifo", 0)), [draft] = made(first);
    expect(draft, first.text).toBeDefined();
    change(first, draft!.id!, { is_deleted: true });
    first.env!.ledger.set(9500, { ...structuredClone(draft!), id: 9500, registered: true });
    const started = await open(rows, MARCH, first, "2026-03-31"), env = tool("trades", started);
    await env.book({ ...input({ ...APRIL, readFrom: "2026-04-01" }, rows), reporting_method: "efs_fair_value", cost_basis: { ...sign("NEW-1"), method: "fifo", as_of: "2026-03-31", lots: first.lots } });
    const after = await book(rows, { ...APRIL, withoutLots: false }, ["trades"], { ...started, env });
    expect(live(after).map(journal => lines(journal)[1120]), after.text).toEqual([-151, -175]);
  });
  it("a full trade history of an earlier version does not stop the bookings after a new start", async () => {
    const rows = rowsOf([eurbuy("2026-03-10T09:00:00Z", 15100), eurbuy("2026-04-15T09:00:00Z", 17500)]), first = await book(rows, MARCH, ["trades"], start("fifo", 0)), row: EarlierTrade = { reference: "OR-20250310T100000-BUY-EUR-SAP-1", date: "2025-03-10", journal_id: 1, kind: "Buy", lightyear_account: "TESTACCT1" };
    const many = (count: number) => Array.from({ length: count }, (_, index): EarlierTrade => ({ ...row, journal_id: 100_000 + index, reference: row.reference.replace("T100000", `T${String(100000 + index).slice(-6)}`) }));
    const size = JSON.stringify([row], null, 2).length + 60;
    earlierTradeStore.upsert(many(Math.floor((1_048_576 - 1000) / size)));
    const full = (() => { try { earlierTradeStore.upsert(many(10_000)); return false; } catch { return true; } })();
    expect(full).toBe(true);
    let count = earlierTradeStore.read()!.length;
    for (let step = 256; step >= 1; step = step === 1 ? 0 : Math.floor(step / 2)) for (;;) { try { earlierTradeStore.upsert(many(count + step)); count += step; } catch { break; } }
    const started = await open(rows, MARCH, first, "2026-03-31"), after = await book(rows, APRIL, ["trades"], started);
    expect(made(after).map(journal => lines(journal)[1120]), after.text).toEqual([-151, -175]);
  }, 60_000);
});

describe("round 10: what a reading shows", () => {
  it("a file that was made before the end of its last day does not hide what came that evening", async () => {
    const evening = own(9, "2026-03-31T19:00:00Z", 322, twinIncome("2026-03-31T19:00:00Z", "Distribution", "EUR", 3.22));
    const rows = rowsOf([{ at: "2026-03-31T09:00:00Z", kind: "eurincome", usd: 800 }, eurbuy("2026-04-01T09:00:00Z", 15100)]);
    now("2026-04-20");
    const march = await book(rows, MARCH, ["distributions"], start("fifo", 0));
    now(TODAY);
    const april = await book([...rows, evening], APRIL, BOTH, march);
    expect(named({ ...april, text: april.log! }, evening) || live(april).some(journal => lines(journal)[1120] === 3.22), april.text).toBe(true);
  });
  it("a sale that an earlier reading showed holds the purchase that depends on it", async () => {
    const rows = rowsOf([{ at: "2026-03-10T09:00:00Z", kind: "sell", usd: 10000, days: 10 }, { at: "2026-03-11T09:00:00Z", kind: "buy", usd: 15000 }, { at: "2026-03-02T09:00:00Z", kind: "eurincome", usd: 800 }]);
    const income = await book(rows, { ...MARCH, source: "mcp" }, ["distributions"], start("fifo", 20000));
    expect(made(income), income.text).toHaveLength(1);
    // The file was saved on 19 March, before the sale settled.
    now("2026-03-19");
    const after = await book(rows, MARCH, ["trades"], income);
    expect(made(after).slice(1).map(lines), after.text).toEqual([]);
    expect(named(after, rows[0]!)).toBe(true);
  });
  it.each(SOURCES)("a purchase that settles after the start was confirmed is named (%s)", async source => {
    const rows = rowsOf([eurbuy("2026-03-31T09:00:00Z", 15100, 9), eurbuy("2026-04-15T09:00:00Z", 17500)]), first = [twinDeposit("2026-03-02T08:00:00Z", 500)];
    now("2026-04-08");
    const started = await open(rows, { ...MARCH, source, readTo: "2026-04-08" }, { ...start("fifo", null), unseen: 0 }, "2026-03-31", first);
    expect(started.unopened, started.text).toBeUndefined();
    now("2026-05-20");
    const after = await book(rows, { ...APRIL, source, ...(source === "csv" ? { from: "2026-03-18" } : {}) }, ["trades"], started, { first });
    expect(named(after, rows[0]!), after.text).toBe(true);
  });
  it("a purchase of the day before the reading that settles inside it is not booked over the owner's entry", async () => {
    const rows = rowsOf([eurbuy("2026-03-31T09:00:00Z", 15100, 2), eurbuy("2026-04-15T09:00:00Z", 17500)]);
    const march = await book(rows, { ...MARCH, own: new Map([[8960, rows.slice(0, 1)]]) }, ["trades"], start("fifo", 0, [entry(8960, "2026-03-31", { 1550: 151, 1120: -151 })]));
    const after = await book(rows, { ...APRIL, source: "mcp", readFrom: "2026-04-01" }, ["trades"], march);
    expect(euros(after, 1120), after.text).toBe(-326);
  });
});

describe("round 10: the start line and valuations", () => {
  const usdBuy = rowsOf([{ at: "2026-04-10T09:00:00Z", kind: "buy", usd: 10000, fee: 100 }], 3);
  it.each(SOURCES)("the start lies on or after a valuation that these tools booked (%s)", async source => {
    // EUR 100 bought USD 112.50, worth EUR 90 at the March closing rate.
    const at = "2026-02-27T09:00:00Z";
    const twin = twinConversion(at, "EUR", 100.28, 112.5, 0.28);
    const conversion = { ...movement({ id: 1, at, kind: "in", usd: 11250, fee: 28 }), eur: -10028, twin, ref: twin.rows[0]![1] };
    const rows = [conversion, ...usdBuy], key = keyOf(conversion);
    const entries = [entry(8970, "2026-02-27", { 8335: 0.28, 1120: -0.28 }, { document_number: `LY:${key}` }), entry(8971, "2026-03-31", { 8500: 10, 1120: -10 }, { document_number: "LY-FX:TESTACCT1:USD:2026-03-31", title: "Lightyear USD" })];
    entries.push(entry(8969, "2026-02-26", { 1120: 100.28, 1020: -100.28 }, { operation_type: "TRANSACTION" }));
    const after = await book(rows, { ...MARCH, source, from: "2026-02-01", readFrom: "2026-02-01", through: "2026-04-30" }, ["trades"], { ...start("fifo", null, entries), unseen: 0 }, { first: [twinDeposit("2026-02-26T08:00:00Z", 100.28)] });
    expect(openings(after)).toMatchObject([{ as_of: "2026-03-31", eur_cents: 9000, usd_cents: 11250, balanced: true }]);
    expect(after.log).toMatch(/as_of 2026-03-31/);
    expect(made(after).map(journal => lines(journal)[8500]), after.text).toEqual([undefined]);
  });
  it("a valuation that the owner booked by hand is not booked a second time", async () => {
    const rows = rowsOf([{ at: "2026-04-02T09:00:00Z", kind: "eurincome", usd: 800 }]), begin = start("fifo", 10000, [entry(8960, "2026-03-31", { 8500: 10, 1120: -10 })]);
    const booked = await book(rows, { ...MARCH, through: "2026-04-30" }, ["distributions"], begin);
    const { dry, exec } = await tool("revaluation", booked).book({ ...input({ ...MARCH, through: "2026-04-30" }, rows), mode: "revalue", as_of: "2026-04-30", expected_usd_holding: 100 }), text = JSON.stringify([dry.payload, exec.payload]);
    expect(text.includes("8960") || exec.payload.status === "stored", text).toBe(true);
  });
  it("the confirmation of FIFO positions shows every lot", async () => {
    const at = (day: string, id: number) => own(id, `${day}T09:00:00Z`, -10000, twinOrder(`${day}T09:00:00Z`, "Buy", "SAP", 1, id === 1 ? 99 : 101));
    const rows = [at("2026-03-10", 1), at("2026-03-12", 2), ...rowsOf([eurbuy("2026-04-15T09:00:00Z", 17500)], 5)], books = start("fifo", 0);
    const { payload } = await tool("trades", books).run({ ...input({ ...APRIL, source: "mcp", readFrom: "2020-01-01" }, rows, [twinDeposit("2026-03-02T08:00:00Z", 500)]), reporting_method: "efs_micro_abridged_cost",
      cost_basis: { method: "fifo", as_of: "2026-03-31", reconciliation_id: "OPEN", complete_statement_confirmed: true, opening_from_history: {} }, dry_run: true }), text = JSON.stringify(payload);
    expect(text).toContain("opening_confirmation");
    for (const shown of ["2026-03-10", "2026-03-12"]) expect(text).toContain(shown);
  });
  it("the suggested start works on the day of a valuation without USD", async () => {
    const earlier = (as_of: string): EarlierPoolRecord => ({ record: "checkpoint", kind: "opening", as_of, ts: Date.parse(`${as_of}T23:59:59Z`) / 1000, usd_cents: 0, eur_cents: 0, pool_key: POOL_KEY });
    const checkpoint = { ...earlier("2026-03-31"), kind: "revaluation" };
    const old = earlier("2026-02-28"), rows = rowsOf([eurbuy("2026-04-10T09:00:00Z", 15100)]);
    const after = await book(rows, { ...MARCH, through: "2026-04-30" }, ["trades"], { ...start("fifo", null), unseen: 0, earlier: [old, checkpoint] });
    expect(made(after), after.log).toHaveLength(1);
  });
});

describe("round 10: smaller things", () => {
  it("a monthly run held by an entry near it asks about that entry", async () => {
    const rows = rowsOf([eurbuy("2026-03-10T09:00:00Z", 15100)]), { payload } = await tool("trades", start("fifo", 0, [entry(8960, "2026-04-01", { 1550: 171, 1120: -171 })]))
      .run({ ...input({ ...MARCH, from: "2026-02-15" }, rows), monthly_mixed: { ...sign("M-1"), month: "2026-03" }, reporting_method: "efs_fair_value", dry_run: true });
    expect(payload.needs_decision?.some(question => question.journal_id === 8960), JSON.stringify(payload)).toBe(true);
  });
  it("every purchase that is left out by ticker is named", async () => {
    const rows = Array.from({ length: 21 }, (_, index) => rowsOf([eurbuy(`2026-03-10T09:${String(index).padStart(2, "0")}:00Z`, 10000)], index + 1)[0]!);
    const after = await book(rows, { ...MARCH, skip: "SAP" }, ["trades"], start("fifo", 0));
    expect(rows.filter(row => !named(after, row)).length === 0 || / and \d+ more/.test(after.text), after.text).toBe(true);
  });
  it("a month with 63 purchases can be booked", async () => {
    const rows = Array.from({ length: 63 }, (_, index) => rowsOf([eurbuy(`2026-03-10T${String(9 + Math.floor(index / 60)).padStart(2, "0")}:${String(index % 60).padStart(2, "0")}:00Z`, 15100)], index + 1)[0]!);
    const after = await book(rows, month("mcp", "03", 31), ["trades"], start("fifo", 0));
    expect(made(after), after.text.slice(0, 1500)).toHaveLength(1);
    expect(euros(after, 1120)).toBe(-151 * 63);
  });
});

describe("round 10: the checks of the property tests see", () => {
  const both = async () => {
    const rows = rowsOf([{ at: "2026-03-10T09:00:00Z", kind: "buy", usd: 2256 }, { at: "2026-03-10T09:00:00Z", kind: "buy", usd: 2255 }]);
    return { rows, books: await book(rows, MARCH, ["trades"], start("fifo", 10000)) };
  };
  it("which security an amount belongs to", async () => {
    const { books } = await both(), other: Books = { ...books, env: { ...books.env!, ledger: new Map(structuredClone([...books.env!.ledger])) } }, [one, two] = made(other);
    expect(content(other)).toEqual(content(books));
    [one!.postings, two!.postings] = [two!.postings, one!.postings];
    expect(content(other)).not.toEqual(content(books));
  });
  it("a matching error on both the investment account and a closing lot", async () => {
    const rows = rowsOf([{ at: "2026-03-10T09:00:00Z", kind: "sell", usd: 10000 }]);
    const books = await book(rows, { ...MARCH, withoutLots: false }, ["trades"], start("fifo", 0));
    expect(conserved(books, rows)).toEqual([]);
    const postings = made(books)[0]!.postings!;
    postings.find(row => row.accounts_id === 1550)!.amount += 1;
    postings.find(row => row.accounts_id === 8330)!.amount -= 1;
    (books.lots[0] as { carrying_cents: number }).carrying_cents -= 100;
    expect(conserved(books, rows)).toEqual(expect.arrayContaining(["2 investment by security", "2 lot detail", "2 fees or realised gains"]));
  });
  it("a fee on the account for gains, also in a history with a sale", async () => {
    const rows = rowsOf([{ at: "2026-03-10T09:00:00Z", kind: "in", usd: 10000, fee: 28 }, { at: "2026-03-12T09:00:00Z", kind: "sell", usd: 10000 }]), books = await book(rows, { ...MARCH, withoutLots: false }, ["trades"], start("fifo", 10000));
    const before = { usd: 10000, eur: 9000 };
    expect(conserved(books, rows, before), books.text).toEqual([]);
    const fee = made(books).flatMap(journal => journal.postings ?? []).find(posting => posting.accounts_id === 8335);
    expect(fee).toBeDefined();
    fee!.accounts_id = 8330;
    expect(conserved(books, rows, before)).not.toEqual([]);
  });
});
