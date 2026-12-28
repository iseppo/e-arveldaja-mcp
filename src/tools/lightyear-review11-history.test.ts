import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { book, files, forgetBooks, held, input, journals, keyOf, start, TODAY, tool, type Books, type Part } from "../__fixtures__/lightyear-books.js";
import { movement, type Row } from "../__fixtures__/lightyear-moves.js";
import { twinDeposit, twinOrder } from "../__fixtures__/lightyear-twin.js";
import { poolOpening } from "../__fixtures__/lightyear-pool-harness.js";
import { hand as journalEntry, posting } from "../__fixtures__/lightyear-property-history.js";
import type { Journal } from "../types/api.js";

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

const at = "2026-03-10T09:00:00Z", march = "2026-03-31";
const csv: Part = { source: "csv", from: "2026-02-15", through: march, withoutLots: true };
const mcp: Part = { ...csv, from: "2026-03-01", source: "mcp" };
const policy = { reporting_method: "efs_fair_value" };
const income = (usd: number, tax = 0, id = 1) => movement({ id, at, kind: "income", usd, tax });
const buy = (at = "2026-03-10T15:00:00Z", id = 2) => movement({ id, at, kind: "buy", usd: 15000 });
const hand = (amount: number): Journal => ({ id: 8960, title: "Income", document_number: "KD-7", registered: true, is_deleted: false, operation_type: "ENTRY", effective_date: "2026-03-10",
  postings: [{ accounts_id: 1120, type: "D", amount }, { accounts_id: 8320, type: "C", amount }] });
const own = (row: Row) => new Map([[8960, [row]]]);
const sap = (at: string, side: "Buy" | "Sell", price: number, fee = 1, qty = 1) => ({ ...movement({ id: 3, at, kind: "eurbuy", usd: price * 100 }), twin: twinOrder(at, side, "SAP", qty, price, fee) });
const lots = (carrying_cents: number) => ({ method: "fifo", as_of: march, reconciliation_id: "MARCH", complete_statement_confirmed: true, balances_and_fees_reconciled: true,
  lots: [{ isin: "DE0007164600", acquired_on: "2026-03-10", reference: "SAP-1", quantity: "1", carrying_cents }] });

async function trades(books: Books, rows: Row[], part = csv, more: Record<string, unknown> = {}) {
  const env = tool("trades", books), args = { ...input(part, rows), ...policy, ...more };
  const { dry, exec } = await env.book(args);
  return { ...books, env, dry: dry.payload, text: JSON.stringify([dry.payload, exec.payload]) };
}
function entry({ env, text }: Books, amounts: Record<number, number>) {
  expect(env!.created, text).toHaveLength(1);
  expect(env!.created[0]!.postings, text).toHaveLength(Object.keys(amounts).length);
  for (const [id, amount] of Object.entries(amounts)) {
    expect(env!.created[0]!.postings, text).toContainEqual({ accounts_id: Number(id), type: amount < 0 ? "C" : "D", amount: Math.abs(amount) });
  }
}
function dividendBooks(net: number): Books {
  const deposit = journalEntry(8901, "2026-01-15", posting(1120, 180), posting(1020, -180, 71));
  return { ...start("fifo", 20000, [deposit, hand(net)]),
    opening: { ...poolOpening(20000, 18000, "1.111111", "2026-02-28"), eur_position: { cash_cents: 0, fund_units_cents: 0 } } };
}
async function opening(books: Books, rows: Row[], as_of: string, usd: number, eur: number, deposits: ReturnType<typeof twinDeposit>[] = []) {
  const env = tool("revaluation", books), { exec, dry } = await env.book({ ...input({ ...csv, through: as_of }, rows, deposits), mode: "opening", as_of, expected_usd_holding: usd, carrying_eur: eur });
  expect(exec.payload).toMatchObject({ status: "opening_stored", usd_amount: usd, target_eur: eur });
  return { ...books, env, preview: dry.payload };
}

describe("the proven days of a reading", () => {
  it("a6 keeps the answered USD dividend when an older CSV shows tax", async () => {
    const row = income(12000), first = await book([row, buy()], { ...mcp, own: own(row) }, ["distributions"], start("fifo", 20000, [hand(96)]));
    expect(held(first)).toEqual({ usd: 32000, eur: 27600 });
    entry(await trades(first, [income(10000, 2000), buy()], { ...csv, through: "2026-03-11" }, { statement_exported_on: undefined }), { 1550: 120, 8500: 9.38, 1120: -129.38 });
  });

  it("b4 keeps the purchase amount when an older CSV has a lower price", async () => {
    const interest = movement({ id: 1, at, kind: "eurincome", usd: 800 }), purchase = (price: number) => sap("2026-03-30T09:00:00Z", "Buy", price);
    const first = await book([interest, purchase(150)], { ...csv, through: "2026-04-30" }, ["distributions"], start("fifo", 0));
    entry(await trades(first, [interest, purchase(149)], csv, { statement_exported_on: undefined }), { 1550: 150, 8335: 1, 1120: -151 });
  });

  it("a corrected ISIN is ignored before the CSV proves its day, then needs review", async () => {
    const original = sap("2026-03-30T09:00:00Z", "Buy", 150);
    const first = await book([original], mcp, ["distributions"], start("fifo", 0));
    const corrected = structuredClone(original);
    corrected.twin.rows[0]![3] = "DE0007164601";
    const purchase = await trades(first, [corrected], csv, { statement_exported_on: undefined,
      cost_basis: { ...lots(0), as_of: "2026-02-28", lots: [] } });
    expect(purchase.dry.cost_basis?.closing_lots).toMatchObject([{ isin: "DE0007164600", carrying_cents: 15000 }]);
    const held = await trades(purchase, [corrected]);
    expect(held.env.created).toEqual([]);
    expect(held.text).toMatch(/DE0007164600.*now.*DE0007164601/);
  });

  it("c7 keeps the USD purchase fee from MCP when an older CSV omits it", async () => {
    const interest = movement({ id: 1, at: "2026-03-05T09:00:00Z", kind: "eurincome", usd: 500 });
    const purchase = (fee: number) => movement({ id: 3, at: "2026-03-13T09:00:00Z", kind: "buy", usd: 10000 + fee, fee });
    const first = await book([interest, purchase(100)], mcp, ["distributions"], start("fifo", 10100));
    entry(await trades(first, [interest, purchase(0)], { ...csv, through: "2026-03-16", readTo: "2026-03-16" }), { 1550: 80, 8335: 0.8, 8500: 10.1, 1120: -90.9 });
  });
});

describe("what was confirmed", () => {
  it.each(["tax", "count"])("a7 asks to confirm the start again after a dividend changes its %s", async change => {
    const original = income(8500, 1500), first = await opening(dividendBooks(68), [original], "2026-03-10", 285, 248);
    expect(first.preview.carrying_value_difference).toBe(0);
    const updated = change === "tax" ? [income(10000)] : [original, income(1500, 0, 2)];
    const rows = [...updated, buy("2026-03-20T09:00:00Z", 1)], held = await trades(first, rows);
    expect(held.env.created).toEqual([]);
    expect(held.text).toMatch(/confirm.*start/i);
    held.env.ledger.set(8960, hand(80));
    const corrected = await opening(held, updated, "2026-03-10", 300, 260);
    expect(corrected.preview.carrying_value_unavailable).toMatchObject({ reason: "eur_replay_unproven" });
    entry(await trades(corrected, rows), { 1550: 120, 8500: 10, 1120: -130 });
  });

  it("a8 holds a reduced dividend group until the owner answers again", async () => {
    const original = income(10000), first = await book([original, income(2000, 0, 2)], { ...csv, own: own(original) }, ["distributions"], start("fifo", 20000, [hand(96)]));
    expect(held(first)).toEqual({ usd: 32000, eur: 27600 });
    const row = income(13000), rows = [row, buy("2026-04-10T09:00:00Z")], part = { ...csv, through: "2026-04-30" };
    const waiting = await trades(first, rows, part);
    expect(waiting.env.created).toEqual([]);
    expect(waiting.text).toMatch(/lightyear_own_entry.*130/);
    waiting.env.ledger.set(8960, hand(104));
    const answered = await book(rows, { ...part, own: own(row) }, ["distributions"], waiting);
    entry(await trades(answered, rows, part), { 1550: 120, 8500: 9.09, 1120: -129.09 });
  });

  it("a8 holds both order keys of one broker reference until a corrected start", async () => {
    const first = await trades(start("fifo", 0), [sap(at, "Buy", 151, 0)]);
    entry(first, { 1550: 151, 1120: -151 });
    const updated = sap(at, "Buy", 150, 0, 1.01), waiting = await trades(first, [updated]);
    expect(waiting.env.created).toEqual([]);
    expect(waiting.text).toMatch(/broker reference.*start/i);
    const [journal] = journals(first);
    waiting.env.ledger.set(journal!.id!, { ...journal!, registered: true, postings: journal!.postings!.map(posting => ({ ...posting, amount: 151.5 })) });
    waiting.env.ledger.set(8901, journalEntry(8901, "2026-03-02", posting(1120, 200), posting(1020, -200, 71)));
    const corrected = await opening(waiting, [updated], march, 0, 0, [twinDeposit("2026-03-02T09:00:00Z", 200)]);
    expect(corrected.preview.carrying_value_difference).toBe(0);
    const next = await trades(corrected, [updated, sap("2026-04-15T10:00:00Z", "Sell", 170, 0, 1.01)], { ...csv, through: "2026-04-30" },
      { cost_basis: { ...lots(15150), lots: [{ ...lots(15150).lots[0], quantity: "1.01" }] } });
    entry(next, { 1120: 171.7, 1550: -151.5, 8330: -20.2 });
  });

  it("b2 asks to reconcile saved lots after an earlier order and journal change", async () => {
    const original = sap(at, "Buy", 150), purchase = await trades(start("fifo", 0), [original]);
    entry(purchase, { 1550: 150, 8335: 1, 1120: -151 });
    const first = await trades(purchase, [original], csv, { cost_basis: lots(15000) });
    expect(first.dry.cost_basis?.closing_lots).toMatchObject([{ carrying_cents: 15000 }]);
    const [journal] = journals(purchase), id = journal!.id!;
    first.env.ledger.set(id, { ...journal!, registered: true, postings: journal!.postings!.map(p => ({ ...p, amount: p.accounts_id === 8335 ? 1 : p.amount! + 1 })) });
    const updated = sap(at, "Buy", 151), rows = [updated, sap("2026-04-15T09:00:00Z", "Sell", 170)], part = { ...csv, through: "2026-04-30" };
    const question = await trades(first, rows, part);
    expect(question.dry.needs_decision, question.text).toContainEqual(expect.objectContaining({ journal_id: id }));
    const own_entries = [{ journal_id: id, question_id: question.dry.needs_decision!.find(item => item.journal_id === id)!.question_id, books: [keyOf(updated)] }];
    const waiting = await trades(question, rows, part, { own_entries });
    expect(waiting.env.created).toEqual([]);
    expect(waiting.text).toMatch(/confirm.*lots/i);
    const corrected = await trades(waiting, rows, part, { own_entries, cost_basis: lots(15100) });
    entry(corrected, { 1120: 169, 8335: 1, 1550: -151, 8330: -19 });
    expect(corrected.dry.cost_basis?.closing_lots).toEqual([]);
  });

  it("a minor: a EUR cash fund can be sold at par under micro reporting", async () => {
    const fund = (side: "Buy" | "Sell", date: string) => ({ ...sap(date, side, 1, 0), twin: twinOrder(date, side, "BRICEKSP", 100, 1) });
    const settled = await trades(start("fifo", 0), [fund("Buy", "2026-03-30T09:00:00Z"), fund("Sell", "2026-03-31T09:00:00Z")], csv, { skip_tickers: "none", reporting_method: "efs_micro_abridged_cost" });
    expect(settled.env.created).toMatchObject([
      { postings: [{ accounts_id: 1550, type: "D", amount: 100 }, { accounts_id: 1120, type: "C", amount: 100 }] },
      { postings: [{ accounts_id: 1120, type: "D", amount: 100 }, { accounts_id: 1550, type: "C", amount: 100 }] },
    ]);
  });

  it("a/b/c minor: a free conversion needs no journal at the first start either", async () => {
    const conversion = movement({ id: 1, at, kind: "in", usd: 10000 });
    const env = tool("revaluation", start("fifo", null));
    const { dry } = await env.book({ ...input(csv, [conversion]), mode: "opening", as_of: march, expected_usd_holding: 100, carrying_eur: 80 });
    expect(dry.payload).toMatchObject({ status: "would_store_opening", not_booked_count: 0 });
  });

  it("a7/b5 allows a new start after a dividend in its overlap was withdrawn", async () => {
    const first = await opening(dividendBooks(80), [income(10000)], "2026-03-10", 300, 260);
    expect(first.preview.carrying_value_difference).toBe(0);
    const row = buy("2026-03-20T09:00:00Z");
    const waiting = await trades(first, [row]);
    expect(waiting.env.created).toEqual([]);
    expect(waiting.text).toMatch(/confirm.*start/i);
    waiting.env.ledger.delete(8960);
    const corrected = await opening(waiting, [], "2026-03-10", 200, 180);
    expect(corrected.preview.carrying_value_unavailable).toMatchObject({ reason: "eur_replay_unproven" });
    entry(await trades(corrected, [row]), { 1550: 120, 8500: 15, 1120: -135 });
  });

  it("b5 a withdrawn interest does not inflate the next opening, a conversion with no journal is settled", async () => {
    const part = { ...csv, through: "2026-04-30" }, deposit = twinDeposit("2026-03-02T09:00:00Z", 500);
    const conversion = movement({ id: 1, at: "2026-03-03T09:00:00Z", kind: "in", usd: 10000 });
    const interest = movement({ id: 2, at: "2026-03-05T09:00:00Z", kind: "income", interest: true, usd: 1000 });
    const before = start("fifo", 0), env = tool("trades", before);
    await env.book({ ...input(part, [conversion, interest], [deposit]), ...policy });
    const next = tool("revaluation", { ...before, env });
    const { dry, exec } = await next.book({ ...input(part, [conversion], [deposit]), mode: "opening", as_of: part.through, expected_usd_holding: 100, carrying_eur: 80 });
    expect(dry.payload).toMatchObject({ status: "would_store_opening", usd_amount: 100, target_eur: 80, not_booked_count: 0 });
    expect(exec.payload.status).toBe("opening_stored");
  });
});
