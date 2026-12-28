import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { earlierTradeStore, type EarlierTrade } from "../lightyear/earlier-records.js";
import { canonicalPoolPostings } from "../lightyear/journal-evidence.js";
import type { Journal } from "../types/api.js";
import { files, forgetBooks, input, OLD_BOOKS, oldBooks, start, TODAY, tool, type Source } from "../__fixtures__/lightyear-books.js";
import { movement } from "../__fixtures__/lightyear-moves.js";
import { at, generate, hand, mar, posting } from "../__fixtures__/lightyear-property-history.js";
import { seeds } from "../__fixtures__/lightyear-seeds.js";
import { twinConversion, twinDeposit, twinIncome, twinOrder } from "../__fixtures__/lightyear-twin.js";

vi.mock("../bounded-read.js", async () => ({ ...await vi.importActual<typeof import("../bounded-read.js")>("../bounded-read.js"), readFileCapped: vi.fn() }));
vi.mock("../file-validation.js", () => ({ resolveFileInput: vi.fn() }));
vi.mock("../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(TODAY + "T12:00:00Z"));
  vi.mocked(resolveFileInput).mockImplementation(async path => ({ path }));
  vi.mocked(readFileCapped).mockImplementation(async path => Buffer.from(files.get(String(path)) ?? ""));
});
afterEach(forgetBooks);

const first = "2026-02-20", day = "2026-03-10", next = "2026-03-11", lightyear_account = "TESTACCT1";
const deposit = { ...hand(8910, first, posting(1120, 500), posting(1020, -500, 71)), operation_type: "TRANSACTION" };
const statement = (source: Source) => ({ source, from: "2020-01-01", readFrom: "2020-01-01", through: mar });
const opening = { mode: "opening", as_of: mar };

async function purchase(source: Source, kind: "Buy" | "Monthly" | "Mixed", price = 100, fee = 0, second?: number, change = 0) {
  const saved = [{ reference: "OR-9SLK3PQ7RT", quantity: 1, date: day, price },
    ...second ? [{ reference: "OR-3GLK3PZ7RT", quantity: 2, date: "2026-03-20", price: second }] : []];
  const orders = saved.map(({ reference, date, quantity, price }, i) => {
    const row = twinOrder(at(date), "Buy", "SAP", quantity, price + (i ? 0 : change), fee);
    row.rows[0]![1] = reference;
    return row;
  });
  const members = saved.map(({ reference, date, quantity, price }) => ({ reference, date, quantity, ticker: "SAP", cash_eur: quantity * price + fee }));
  const cost = members.reduce((sum, m) => sum + m.cash_eur, 0), journal_id = 9001;
  const single = kind === "Buy", date = single ? day : mar, reference = single ? saved[0]!.reference : "MONTH:TESTACCT1:2026-03";
  const journal = { ...hand(journal_id, date, posting(1550, cost), posting(1120, -cost)), document_number: "LY:" + reference,
    title: single ? "Lightyear Buy: 1.000000 SAP [efs_fair_value]" : "Lightyear 2026-03 trades" };
  const books = start("fifo", null, [deposit, journal]);
  const mixed: NonNullable<EarlierTrade["mixed_summary"]>["rows"] = members.map(({ cash_eur, ...m }) => ({ ...m, tradeType: "Buy", postings: [[1120, null, "C", cash_eur * 100], [1550, null, "D", cash_eur * 100]] }));
  const summary = single ? {} : kind === "Monthly" ? { monthly_summary: { rows: members } } : { mixed_summary: { rows: mixed } };
  earlierTradeStore.upsert([{ kind, date, reference, lightyear_account, journal_id, ...summary }]);
  const env = tool("revaluation", books);
  const { dry, exec } = await env.book({ ...opening, ...input(statement(source), [], [twinDeposit(at(first), 500), ...orders]), expected_usd_holding: 0 });
  expect(dry.payload.not_booked_count, JSON.stringify(dry.payload)).toBe(change ? 1 : 0);
  expect(dry.payload.carrying_value_difference).toBe(change);
  if (change) {
    expect(dry.payload.status).toBe("review");
    expect(dry.payload.plan_handle).toBeUndefined();
    expect(exec.payload.status).not.toBe("opening_stored");
  } else expect(exec.payload.status).toBe("opening_stored");
  expect(env.created).toEqual([]);
}

async function income(source: Source, dividends: boolean, eur = 25, dollars = eur * 1.2, omitTax = false) {
  const rows = [twinDeposit(at(first), 500)], journals: Journal[] = [deposit];
  const pool_key = { lightyear_account, broker_account: 1120, broker_dimension_id: null };
  const payments = [...dividends ? [{ date: day, usd: 50, eur: 40, tax: 6 }] : [], { date: next, usd: dollars, eur, tax: 0 }];
  const earlier = payments.map(({ date, usd, eur, tax }, i) => {
    const row = twinIncome(at(date), dividends ? "Dividend" : "Interest", "USD", usd + tax, tax);
    const ref = row.rows[0]![1] = i || !dividends ? "IN-0KZJLK1WM4" : "IN-9SLK3PQ7RT", journal_id = 9001 + i;
    rows.push(row);
    const withheld = omitTax ? 0 : tax * .8;
    journals.push({ ...hand(journal_id, date, posting(1120, eur), ...withheld ? [posting(8610, withheld)] : [], posting(dividends ? 8320 : 8400, -eur - withheld)),
      document_number: "LY:" + ref, title: dividends ? "Lightyear tulu: AMD" : "Lightyear tulu: intress" });
    return { record: "event" as const, ts: Date.parse(at(date)) / 1000, state: "committed", journal_id, pool_key,
      effective_date: date, ref, kind: "distribution_in", usd_cents: usd * 100, eur_cents: eur * 100 };
  });
  const env = tool("revaluation", { ...start("fifo", null, journals), earlier });
  const { dry, exec } = await env.book({ ...opening, ...input(statement(source), [], rows), expected_usd_holding: payments.reduce((sum, p) => sum + p.usd, 0) });
  if (omitTax) {
    expect(dry.payload.not_booked_count, JSON.stringify(dry.payload)).toBe(1);
    expect(JSON.stringify(dry.payload.not_booked)).toContain("IN-20260310");
    return;
  }
  expect(dry.payload.not_booked_count, JSON.stringify(dry.payload)).toBe(0);
  expect(dry.payload.target_eur).toBe(eur + (dividends ? 40 : 0));
  expect(dry.payload.carrying_value_difference).toBe(0);
  expect(exec.payload.status).toBe("opening_stored");
  expect(env.created).toEqual([]);
}

it.each(["unchanged", "missing fee", "changed account"])("checks legacy dividend deductions at the original rate with configured accounts (%s)", async edit => {
  const row = twinIncome(at(day), "Dividend", "USD", 57, 6);
  const ref = row.rows[0]![1] = "IN-9SLK3PQ7RT";
  row.rows[0]![10] = "1";
  row.rows[0]![11] = "50";
  const journal_id = 9001;
  const original = [posting(1120, 45), posting(8611, 5.4), posting(8336, .9), posting(8321, -51.3)];
  const live = edit === "missing fee" ? [posting(1120, 45), posting(8611, 5.4), posting(8321, -50.4)] : [...original];
  if (edit === "changed account") live[1] = posting(8336, 5.4);
  const journal = { ...hand(journal_id, day, ...live), document_number: "LY:" + ref };
  const earlier = [{ record: "event" as const, ts: Date.parse(at(day)) / 1000, state: "committed", journal_id, ref,
    pool_key: { lightyear_account, broker_account: 1120, broker_dimension_id: null }, effective_date: day, kind: "distribution_in",
    usd_cents: 5000, eur_cents: 4500, postings: canonicalPoolPostings(original) }];
  const env = tool("revaluation", { ...start("fifo", null, [deposit, journal]), earlier });
  const { dry } = await env.book({ ...opening, ...input(statement("csv"), [], [twinDeposit(at(first), 500), row]), expected_usd_holding: 50 });
  expect(dry.payload.not_booked_count, JSON.stringify(dry.payload)).toBe(edit === "unchanged" ? 0 : 1);
});

for (const source of ["csv", "mcp"] as const) {
  it("Z3: a changed ECB rate leaves the booked amount intact in " + source, () => income(source, false, 25, 31));
  it("a19: 0.64 interest keeps €25 in " + source, () => income(source, false));
  it("c19: 0.64 net dividends keep €65 in " + source, () => income(source, true));
  it("reopens a net dividend missing its withholding in " + source, () => income(source, true, 25, 30, true));
  it("a19: 0.64 monthly purchases include the two fees in " + source, () => purchase(source, "Monthly", 100, 1, 110));
  for (const kind of ["Buy", "Monthly", "Mixed"] as const)
    it("b19: 0.64 " + kind + " counts once in " + source, () => purchase(source, kind));
}

it.each(["Buy", "Monthly", "Mixed"] as const)("a corrected CSV amount reopens a legacy %s purchase", kind =>
  purchase("csv", kind, 100, 0, undefined, 1));

it("Z3: old references leave the dated amount available to the matching movement", async () => {
  for (const seed of seeds) {
    const { pick } = generate(seed);
    if (seed % 4 === 0) await income("mcp", !!pick(0, 2), 5 * pick(1, 10));
    else await purchase("mcp", (["Buy", "Monthly", "Mixed"] as const)[seed % 4 - 1]!, pick(1, 90), pick(0, 2),
      seed % 4 === 1 ? undefined : pick(1, 150), seed % 8 > 4 ? 1 : 0);
  }
}, 60_000);

it.each(["csv", "mcp"] as const)("a cached conversion needs a unique unchanged journal in %s", async source => {
  const old = OLD_BOOKS.kept!, rows = old.specs.map((spec, i) => movement({ ...spec, id: i + 1 }));
  const expected_usd_holding = rows.reduce((usd, row) => usd + row.usd, old.opening ?? 0) / 100;
  for (const edit of ["unchanged", "amount", "date", "number", "duplicate", "dimension"]) {
    const books = oldBooks("kept"), journal = books.journals!.find(j => j.id === 9003)!;
    if (edit === "amount") for (const p of journal.postings!) if ([1120, 8500].includes(p.accounts_id)) p.amount += 1;
    if (edit === "date") journal.effective_date = next;
    if (edit === "number") journal.document_number = "LY:CN-3GLK3PZ7RT";
    if (edit === "duplicate") books.journals = [...books.journals!, { ...journal, id: 9123 }];
    if (edit === "dimension") journal.postings!.find(p => p.accounts_id === 1120)!.accounts_dimensions_id = 71;
    const { payload } = await tool("revaluation", books).run({ ...opening, ...input(statement(source), rows), expected_usd_holding, dry_run: true });
    const mismatch = edit !== "unchanged";
    expect(payload.status, edit + JSON.stringify(payload)).toBe(mismatch ? "review" : "would_store_opening");
    if (mismatch) expect(payload.plan_handle).toBeUndefined();
    expect(JSON.stringify(payload.not_booked).includes("CN-20260310"), edit + JSON.stringify(payload.not_booked)).toBe(edit !== "unchanged");
  }
});

it.each(["csv", "mcp"] as const)("a journal-free round trip with no fee or exchange difference needs no booking in %s", async source => {
  const into = twinConversion(at(day), "EUR", 80, 100), back = twinConversion(at(next), "USD", 100, 80);
  const earlier = [{ record: "event" as const, ts: Date.parse(at(next)) / 1000, state: "committed", journal_id: null,
    journal_broker_net_cents: 0, pool_key: { lightyear_account, broker_account: 1120, broker_dimension_id: null },
    ref: back.rows[0]![1]!, kind: "conversion_out", effective_date: next, usd_cents: -10000, eur_cents: -8000 }];
  const env = tool("revaluation", { ...start("fifo", null, [deposit]), earlier });
  const { dry } = await env.book({ ...opening, ...input(statement(source), [], [twinDeposit(at(first), 500), into, back]), expected_usd_holding: 0 });
  expect(dry.payload.not_booked_count, JSON.stringify(dry.payload)).toBe(0);
  expect(env.created).toEqual([]);
});

for (const edit of ["unchanged", "member date", "journal number"])
it.each(["csv", "mcp"] as const)(`Z3: a conversion in a mixed summary checks its broker amount in %s (${edit})`, async source => {
  const conversion = twinConversion(at(day), "EUR", 80.35, 100, .35), buy = twinOrder(at(next), "Buy", "AMD", 1, 100);
  for (const row of conversion.rows) row[1] = "CN-9SLK3PQ7RT";
  buy.rows[0]![1] = "OR-3GLK3PZ7RT";
  const reference = "MONTH:TESTACCT1:2026-03", journal_id = 9001;
  const journal = { ...hand(journal_id, mar, posting(1550, 80), posting(8335, .35), posting(1120, -80.35)), document_number: edit === "journal number" ? "LY:MONTH:OTHER:2026-03" : "LY:" + reference };
  const books = start("fifo", null, [deposit, journal]);
  const mixed_summary: NonNullable<EarlierTrade["mixed_summary"]> = { rows: [
    { date: edit === "member date" ? next : day, tradeType: "Conversion", reference: conversion.rows[0]![1]!, postings: [[1120, null, "C", 35], [8335, null, "D", 35]] },
    { date: next, tradeType: "Buy", reference: buy.rows[0]![1]!, quantity: 1, ticker: "AMD", postings: [[1120, null, "C", 8000], [1550, null, "D", 8000]] },
  ] };
  earlierTradeStore.upsert([{ kind: "Mixed", date: mar, reference, lightyear_account, journal_id, mixed_summary }]);
  const earlier = mixed_summary.rows.map(({ date, reference: ref }, i) => ({
    record: "event" as const, ts: Date.parse(at(i ? date : day)) / 1000, state: "committed", journal_id, journal_broker_net_cents: -8035,
    pool_key: { lightyear_account, broker_account: 1120, broker_dimension_id: null }, ref, kind: i ? "buy_relief" : "conversion_in",
    effective_date: mar, usd_cents: i ? -10000 : 10000, eur_cents: i ? -8000 : 8000,
  }));
  const env = tool("revaluation", { ...books, earlier });
  const { dry, exec } = await env.book({ ...opening, ...input(statement(source), [], [twinDeposit(at(first), 500), conversion, buy]), expected_usd_holding: 0 });
  if (edit !== "unchanged") {
    expect(JSON.stringify(dry.payload.not_booked), edit).toContain("CN-20260310");
    return;
  }
  expect(dry.payload.not_booked_count, JSON.stringify(dry.payload)).toBe(0);
  expect(dry.payload.carrying_value_difference).toBe(0);
  expect(exec.payload.status).toBe("opening_stored");
});

it.each(Object.keys(OLD_BOOKS).filter(name => OLD_BOOKS[name]!.journals.length))("Z3: 0.64 %s gives the same opening from either source", async name => {
  const old = OLD_BOOKS[name]!, rows = old.specs.map((spec, i) => movement({ ...spec, id: i + 1 }));
  const expected_usd_holding = rows.reduce((usd, row) => usd + row.usd, old.opening ?? 0) / 100;
  const preview = async (source: Source) => {
    const env = tool("revaluation", oldBooks(name));
    const { payload } = await env.run({ ...opening, ...input(statement(source), rows), expected_usd_holding, dry_run: true });
    expect(payload.status, JSON.stringify(payload)).toBe("would_store_opening");
    return [payload.not_booked_count, payload.target_eur];
  };
  expect(await preview("mcp")).toEqual(await preview("csv"));
});
