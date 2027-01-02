import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileCapped } from "../bounded-read.js";
import { resolveFileInput } from "../file-validation.js";
import { isReplacement, withReading } from "../lightyear/movement-list.js";
import { parseAccountStatement } from "../lightyear/csv.js";
import { files, forgetBooks, input, TODAY } from "../__fixtures__/lightyear-books.js";
import { apr, at, basis, history, jun, mar, may, monthly, posting, reading } from "../__fixtures__/lightyear-property-history.js";
import { lightyearStatementCsv } from "../__fixtures__/lightyear-rows.js";
import { twinIncome, twinOrder, twinRows, type Twin } from "../__fixtures__/lightyear-twin.js";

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

/** The CSV adds the exchange to the ticker. Lightyear MCP gives the same security without it. */
const inCsv = (twin: Twin): Twin => ({ ...twin, rows: twin.rows.map(row => row.map((value, i) => i === 2 && value ? value + ".DE" : value)) });
const day = "2026-03-10", key = (side: string, ticker: string, quantity = 1, ccy = "EUR") => `OR-20260310T090000-${side}-${ccy}-${ticker}-${quantity}`;
const other = { csv: "mcp", mcp: "csv" } as const, tickerOf = { csv: "SAP.DE", mcp: "SAP" };

for (const source of ["csv", "mcp"] as const) {
  it(`holds a purchase first read from ${source} when the other source names the security differently`, async () => {
    const h = history(1, 0, 0), buy = inCsv(twinOrder(at(day), "Buy", "SAP", 1, 100));
    const sale = inCsv(twinOrder(at("2026-04-15"), "Sell", "SAP", 1, 130));
    expect((await h.call({ ...reading([buy], mar, source), cost_basis: basis })).created).toHaveLength(1);
    const next = reading([buy, sale], apr, other[source]), asked = await h.call(next);
    expect(asked.created, asked.text).toEqual([]);
    expect(asked.dry.needs_decision?.[0], asked.text).toMatchObject({ code: "lightyear_own_entry", journal_id: 9001 });
    const sold = await h.call(next, "trades", { 9001: [key("BUY", tickerOf[other[source]])] });
    expect(sold.created.map(j => j.postings), sold.text).toEqual([expect.arrayContaining([posting(1120, 130), posting(1550, -100), posting(8330, -30)])]);
    await h.check(2, 3000, 0, 0, []);
  });

  it(`holds a sale first read from ${source} when the other source names the security differently`, async () => {
    const h = history(1, 0, 0), rows = [inCsv(twinOrder(at("2026-03-09"), "Buy", "SAP", 2, 100)), inCsv(twinOrder(at(day), "Sell", "SAP", 1, 130))];
    expect((await h.call({ ...reading(rows, mar, source), cost_basis: basis })).created).toHaveLength(2);
    const again = await h.call(reading(rows, apr, other[source]));
    expect(again.created, again.text).toEqual([]);
    expect(again.dry.needs_decision?.map(q => q.journal_id), again.text).toEqual([9001, 9002]);
    expect(h.live()).toHaveLength(2);
  });
}

it.each(["csv", "mcp"] as const)("holds a purchase of the EUR cash fund first read from %s under another name", async source => {
  const h = history(1, 0, 0), buy = inCsv(twinOrder(at(day), "Buy", "BRICEKSP", 100, 1)), more = { skip_tickers: "none" };
  const first = await h.call({ ...reading([buy], mar, source), ...more });
  expect(first.created, first.text).toHaveLength(1);
  const again = await h.call({ ...reading([buy], apr, other[source]), ...more });
  expect(again.created, again.text).toEqual([]);
  expect(h.live()).toHaveLength(1);
});

it("holds a dividend under another name", async () => {
  const h = history(1, 0, 0), paid = inCsv(twinIncome(at(day), "Dividend", "EUR", 15));
  expect((await h.call(reading([paid], mar, "csv"), "distributions")).created).toHaveLength(1);
  const again = await h.call(reading([paid], apr, "mcp"), "distributions");
  expect(again.created, again.text).toEqual([]);
});

it("holds the purchases of a monthly entry under another name, and takes one answer for all of them", async () => {
  const days = [day, "2026-03-12"], rows = days.map(date => inCsv(twinOrder(at(date), "Buy", "SAP", 1, 100))), h = history(1, 0, 0);
  const { mcp_activity: _pages, ...group } = monthly("2026-03", rows) as Record<string, unknown>;
  expect((await h.call({ ...group, ...reading(rows, mar, "csv"), cost_basis: basis })).created).toHaveLength(1);
  const next = reading(rows, apr), asked = await h.call(next);
  expect(asked.created, asked.text).toEqual([]);
  const answered = await h.call(next, "trades", { 9001: days.map(date => `OR-${date.replaceAll("-", "")}T090000-BUY-EUR-SAP-1`) });
  expect(answered.created, answered.text).toEqual([]);
  expect(answered.dry.duplicates_skipped, answered.text).toBe(2);
  expect(h.live()).toHaveLength(1);
});

it("keeps two purchases that one reading shows side by side as two", async () => {
  const h = history(1, 0, 0), buy = twinOrder(at(day), "Buy", "SAP", 1, 100), twin = inCsv(twinOrder(at(day), "Buy", "SAP", 1, 100));
  twin.rows[0]![1] = "OR-OTHER";
  expect((await h.call({ ...reading([buy], mar, "csv"), cost_basis: basis })).created).toHaveLength(1);
  const both = await h.call(reading([buy, twin], apr, "csv"));
  expect(both.dry, both.text).toMatchObject({ total_trades: 2, duplicates_skipped: 1, results: [{ status: "duplicate" }, { status: "skipped", skip_reason: expect.stringContaining("Two orders in one security have the same second") }] });
  expect(h.live()).toHaveLength(1);
});

it("does not take two purchases that MCP cannot tell apart for the one that is booked", async () => {
  const h = history(1, 0, 0), buy = inCsv(twinOrder(at(day), "Buy", "SAP", 1, 100));
  expect((await h.call({ ...reading([buy], mar, "csv"), cost_basis: basis })).created).toHaveLength(1);
  const again = await h.call(reading([buy, twinOrder(at(day), "Buy", "SAP", 1, 100)], apr));
  expect(again.created, again.text).toEqual([]);
  expect(again.dry.needs_decision?.map(q => q.journal_id), again.text).toEqual([9001]);
});

it("holds a late row under another name while its day was not read again", () => {
  const since = "2026-02-28", buy = twinOrder(at(day), "Buy", "SAP", 1, 100), csv = (twin: Twin) => parseAccountStatement(lightyearStatementCsv(twinRows([twin])));
  const first = withReading(new Map(), { rows: csv(inCsv(buy)), from: "2026-02-15", through: mar, observedOn: "2026-04-10" }, since, since);
  const late = withReading(first.list, { rows: csv(buy), from: "2026-03-11", through: apr, observedOn: "2026-05-10" }, since, first.covered);
  expect(late.list.get(key("BUY", "SAP"))?.changed).toBeTruthy();
  const whole = withReading(late.list, { rows: csv(buy), from: "2026-02-15", through: apr, observedOn: "2026-05-11" }, since, late.covered);
  expect(whole.list.get(key("BUY", "SAP.DE"))?.changed).toBe("gone");
  expect(whole.list.get(key("BUY", "SAP"))?.changed).toBeUndefined();
  expect(isReplacement(whole.list.get(key("BUY", "SAP.DE"))!, whole.list.get(key("BUY", "SAP"))!)).toBe(true);
});

describe.each(["csv", "mcp"] as const)("three readings of one purchase, the first from %s", source => {
  it.each(["no lots", "fifo", "weighted_average"])("never book it twice and accept the answer (%s)", async method => {
    const h = history(1, 0, 0), buy = inCsv(twinOrder(at(day), "Buy", "SAP", 1, 100)), sale = inCsv(twinOrder(at("2026-05-15"), "Sell", "SAP", 1, 130));
    const lots = method === "no lots" ? {} : { cost_basis: { ...basis, method } }, second = other[source];
    expect((await h.call({ ...reading([buy], mar, source), ...lots })).created).toHaveLength(1);
    // The order settles late, so a reading from the next day shows it too. A CSV lists orders by their own day.
    buy.item.bookedTime = "2026-03-12T09:00:00Z";
    const partial = input({ source: second, from: "2026-03-11", readFrom: "2026-03-11", through: apr }, [], [buy]);
    for (const _ of ["read", "read again"]) {
      const late = await h.call(partial);
      expect(late.created, late.text).toEqual([]);
      if (second === "mcp") expect(late.text).toContain("from 2026-03-09 or earlier");
    }
    const asked = await h.call(reading([buy], may, second));
    expect(asked.created, asked.text).toEqual([]);
    expect(asked.dry.needs_decision?.map(q => q.journal_id), asked.text).toEqual([9001]);
    const next = reading([buy, sale], jun, second);
    const sold = await h.call(next, "trades", { 9001: [key("BUY", tickerOf[second])] });
    if (method === "no lots") {
      expect(sold.created, sold.text).toEqual([]);
      expect(h.live()).toHaveLength(1);
    } else {
      expect(sold.created.map(j => j.postings), sold.text).toEqual([expect.arrayContaining([posting(1120, 130), posting(1550, -100), posting(8330, -30)])]);
      expect(h.live()).toHaveLength(2);
    }
  });
});

it("releases a purchase without an entry that changed, once the owner has booked it by hand and answered", async () => {
  const h = history(1, 0, 0), buy = twinOrder(at(day), "Buy", "SAP", 1, 100), corrected = twinOrder(at(day), "Buy", "SAP", 1, 101), sale = twinOrder(at("2026-04-15"), "Sell", "SAP", 1, 130);
  const [booked] = (await h.call({ ...reading([buy], mar), cost_basis: basis })).created;
  expect(booked).toBeDefined();
  for (const entry of h.live()) h.ledger().delete(entry.id!);
  for (const _ of ["read", "read again"]) {
    const held = await h.call(reading([corrected], apr));
    expect(held.created, held.text).toEqual([]);
    expect(held.dry.needs_decision ?? [], held.text).toEqual([]);
    expect(held.text).toMatch(/other amounts[^]*If no entry books it, book it by hand[^]*question about that entry[^]*never booked twice/);
  }
  h.ledger().set(9500, { id: 9500, title: "SAP ost", document_number: "KD-1", effective_date: day, registered: true, is_deleted: false, postings: [posting(1120, -101), posting(1550, 101)] } as never);
  const next = reading([corrected, sale], may), asked = await h.call(next);
  expect(asked.created, asked.text).toEqual([]);
  expect(asked.dry.needs_decision?.map(q => q.journal_id), asked.text).toEqual([9500]);
  const sold = await h.call(next, "trades", { 9500: [key("BUY", "SAP")] });
  expect(sold.created.map(j => j.postings), sold.text).toEqual([expect.arrayContaining([posting(1120, 130), posting(1550, -101)])]);
});

it("accepts the answer when the late purchase also has other amounts now", async () => {
  const h = history(1, 0, 0), buy = inCsv(twinOrder(at(day), "Buy", "SAP", 1, 100)), corrected = twinOrder(at(day), "Buy", "SAP", 1, 101);
  expect((await h.call({ ...reading([buy], mar, "csv"), cost_basis: basis })).created).toHaveLength(1);
  for (const shown of [buy, corrected, corrected]) {
    shown.item.bookedTime = "2026-03-12T09:00:00Z";
    const late = await h.call(input({ source: "mcp", from: "2026-03-11", readFrom: "2026-03-11", through: apr }, [], [shown]));
    expect(late.created, late.text).toEqual([]);
  }
  const asked = await h.call(reading([corrected], may));
  expect(asked.created, asked.text).toEqual([]);
  expect(asked.dry.needs_decision?.[0]?.rows?.map(row => row.reference).join(), asked.text).toContain(key("BUY", "SAP"));
});
