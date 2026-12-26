import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ecbResponse, rateFetch } from "../__fixtures__/lightyear-pool-harness.js";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { files, forgetBooks, input, start, TODAY, tool } from "../__fixtures__/lightyear-books.js";
import { twinConversion, twinDeposit, twinIncome, twinOrder } from "../__fixtures__/lightyear-twin.js";
import { at, basis, hand, history, mar, posting, reading, apr } from "../__fixtures__/lightyear-property-history.js";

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

it("c minor: separate another broker before reconciling combined purchases", async () => {
  const days = ["2026-03-12", "2026-03-16"], prices = [100, 110];
  const rows = days.map((date, i) => twinOrder(at(date), "Buy", "SAP", 1, prices[i]!));
  const h = history(1, 0, 0, [{ ...hand(8912, mar, posting(1550, 210), posting(1120, -210)), title: "Lightyear SAP" }]);
  await h.call({ ...reading(rows, mar, "csv"), cost_basis: basis }, "trades", { 8912: days.map(date => "OR-" + date.replaceAll("-", "") + "T090000-BUY-EUR-SAP-1") });
  h.ledger().set(8913, { ...hand(8913, mar, posting(1550, 95), posting(1020, -95, 71)), title: "Other broker SAP" });
  rows.push(twinOrder(at("2026-04-15"), "Sell", "SAP", 1, 120));
  const lots = days.map((acquired_on, i) => ({ isin: "DE0007164600", acquired_on, reference: "OR-9SLK3PQ7R" + i, quantity: "1", carrying_cents: prices[i]! * 100 }));
  const args = { ...reading(rows), cost_basis: { ...basis, lots, as_of: mar } };
  const held = await h.call(args);
  expect(held.created, held.text).toEqual([]);
  expect(held.text).toMatch(/without cost_basis/);
  await h.call(reading(rows), "trades", { 8913: [] });
  const sold = await h.call(args);
  expect(sold.created[0]?.postings, sold.text).toEqual(expect.arrayContaining([posting(1120, 120), posting(1550, -100), posting(8330, -20)]));
});


const first = "2026-03-01", day = "2026-03-10", opening = { mode: "opening", expected_usd_holding: 0, carrying_eur: 0 };
const deposit = (date: string, value: number, id = 8901) => ({ ...hand(id, date, posting(1120, value), posting(1020, -value, 71)), operation_type: "TRANSACTION" });

for (const source of ["csv", "mcp"] as const) {
  it("a minor: an interest correction keeps one receipt in " + source, async () => {
    const h = history(1, 0, 0);
    const pair = [0, 1].map(sec => twinIncome(day + "T09:00:0" + sec + "Z", "Interest", "EUR", 15));
    for (const row of pair) row.rows[0]![1] = "IN-9SLK3PQ7RT";
    const booked = await h.call(reading([pair[0]!], mar, "csv"), "distributions");
    expect(booked.created[0]?.postings).toContainEqual(posting(1120, 15));
    const args = reading([pair[1]!], apr, source);
    const ask = await h.call(args, "distributions");
    expect(ask.created).toEqual([]);
    const done = await h.call(args, "distributions", { 9001: ["IN-20260310T090001-INTEREST-EUR"] });
    expect(done.dry.duplicates_skipped, done.text).toBe(1);
    const later = twinIncome(day + "T09:00:02Z", "Interest", "EUR", 15);
    later.rows[0]![1] = "IN-9SLK3PQ7RT";
    const again = await h.call(reading([later], apr, source), "distributions", { 9001: ["IN-20260310T090002-INTEREST-EUR"] });
    expect(again.dry.duplicates_skipped, again.text).toBe(1);
    await h.check(1, 1500, 0, 0, []);
  });

  it.each(["EUR", "USD"] as const)("a rare 1: a corrected %s conversion can reverse its legs in " + source, async currency => {
    const buy = currency === "EUR", h = history(1, buy ? 0 : 20000, buy ? 0 : 18000);
    function exchange(sec: number) {
      const row = twinConversion(day + "T09:00:0" + sec + "Z", currency, buy ? 80.28 : 100.35, buy ? 100 : 80, buy ? .28 : .35);
      for (const leg of row.rows) leg[1] = "CN-9SLK3PQ7RT";
      return row;
    }
    const before = exchange(0);
    before.rows.reverse();
    const first = await h.call({ ...reading([before], mar, "csv"), cost_basis: basis });
    expect(first.created, first.text).toHaveLength(1);
    const args = reading([exchange(1)], apr, source);
    const asked = await h.call(args);
    expect(asked.created, asked.text).toEqual([]);
    const ref = "CN-20260310T090001-CONVERSION-" + (buy ? "EUR-USD" : "USD-EUR");
    expect(asked.text).toContain(ref);
    const answered = await h.call(args, "trades", { 9001: [ref] });
    expect(answered.created, answered.text).toEqual([]);
    expect(answered.dry.duplicates_skipped, answered.text).toBe(1);
    expect((await h.call(args)).dry.duplicates_skipped).toBe(1);
    expect(h.live()).toHaveLength(1);
  });

  it("a minor: the replacement keeps its reference in " + source, async () => {
    const h = history(1, 0, 0);
    const buy = (sec: number) => twinOrder(day + "T09:00:0" + sec + "Z", "Buy", "SAP", 1, 100);
    const before = buy(0), after = buy(1), sale = twinOrder(at("2026-04-15"), "Sell", "SAP", 1, 130);
    before.rows[0]![1] = after.rows[0]![1] = "OR-9SLK3PQ7RT";
    sale.rows[0]![1] = "OR-A4CS7R2LX9";
    expect((await h.call({ ...reading([before], mar, "csv"), cost_basis: basis })).created).toHaveLength(1);
    const next = reading([after, sale], apr, source);
    const ask = await h.call(next);
    expect(ask.created, ask.text).toEqual([]);
    expect(ask.text).toContain("name only the replacement");
    const result = await h.call(next, "trades", { 9001: ["OR-20260310T090001-BUY-EUR-SAP-1"] });
    expect(result.created[0]?.postings, result.text).toEqual(expect.arrayContaining([posting(1120, 130), posting(1550, -100), posting(8330, -30)]));
    await h.check(2, 3000, 0, 0, []);
  });

  it.each(["EUR", "USD", "GBP"] as const)("c minor: 0.64 %s interest counts at opening in " + source, async currency => {
    const date = "2026-03-30", ref = "IN-0KZJLK1WM4";
    const payment = twinIncome(at(date), "Interest", currency === "USD" ? "USD" : "EUR", currency === "EUR" ? 2 : currency === "USD" ? 2.5 : 1.7);
    payment.rows[0]![1] = ref;
    if (currency === "GBP") {
      payment.rows[0]![6] = "GBP";
      payment.item = JSON.parse(JSON.stringify(payment.item).replaceAll('"EUR"', '"GBP"'));
    }
    const entry = { ...hand(8902, date, posting(1120, 2), posting(8400, -2)), title: "Lightyear tulu: intress", document_number: "LY:" + ref };
    const env = tool("revaluation", start("fifo", null, [deposit(first, 500), entry]));
    const rows = [twinDeposit(at(first), 500), payment];
    if (currency === "GBP") env.fetch.mockImplementation(async (url, init) => {
      const gbp = String(url).includes("GBP");
      const r = await rateFetch(gbp ? "0.85" : "1.25")(url, init);
      return gbp ? ecbResponse((await r.text()).replaceAll("USD", "GBP")) : r;
    });
    const saved = await env.book({ ...input({ source, from: first, through: mar }, [], rows), ...opening, as_of: mar,
      ...currency === "USD" ? { expected_usd_holding: 2.5, carrying_eur: 2 } : {} });
    expect(saved.dry.payload.not_booked_count, JSON.stringify(saved.dry.payload)).toBe(0);
    expect(saved.exec.payload.status).toBe("opening_stored");
  });

  it("b c minor: partial " + source + " history cannot establish an opening difference", async () => {
    const jan = "2026-01-15", feb = "2026-02-20";
    const env = tool("revaluation", start("fifo", null, [deposit(jan, 1090), deposit(feb, 500, 8902)]));
    const conversion = twinConversion(at("2026-01-16"), "EUR", 90, 100);
    const rows = [twinDeposit(at(jan), 1090), conversion, twinDeposit(at(feb), 500)];
    for (const [from, through] of [["2026-01-01", basis.as_of], ["2026-02-15", mar]] as const) {
      const saved = await env.book({ ...input({ source, from, through, readFrom: from }, [], rows), mode: "opening", as_of: through, expected_usd_holding: 100, carrying_eur: 90 });
      expect(saved.exec.payload.status, JSON.stringify(saved.dry.payload)).toBe("opening_stored");
      if (through === mar) {
        expect(saved.dry.payload).not.toHaveProperty("carrying_value_difference");
        expect(saved.dry.payload.carrying_value_unavailable).toMatchObject({ reason: "eur_replay_unproven" });
      } else expect(saved.dry.payload.carrying_value_difference).toBe(0);
    }
  });
}

it("b minor: name a late EUR deposit even though it needs no trade entry", async () => {
  const base = start("fifo", null, [deposit(first, 1000)]), open = tool("revaluation", base);
  const late = twinDeposit(at(mar), 100);
  late.item.bookedTime = at("2026-04-08");
  const rows = [twinDeposit(at(first), 1000), late, twinIncome(at("2026-04-12"), "Interest", "EUR", 3)];
  const saved = await open.book({ ...input({ source: "csv", from: first, through: mar, readTo: "2026-04-07" }, [], rows), ...opening, as_of: mar });
  expect(saved.exec.payload.carrying_value_difference).toBe(0);
  const env = tool("distributions", { ...base, env: open });
  const held = await env.book(reading(rows, apr, "csv"));
  expect(JSON.stringify(held.dry.payload.warnings)).toMatch(/DEPOSIT.*confirm/i);
});

for (const owner of [true, false]) it.each(["Interest", "Dividend"] as const)("a c minor: registered GBP %s, by hand " + owner, async kind => {
  const interest = kind === "Interest", eur = interest ? 100 : 10;
  const entry = { ...hand(8961, day, posting(1120, eur), posting(interest ? 8400 : 8320, -eur)), title: "Lightyear GBP income" };
  const env = tool("distributions", start("fifo", 0, owner ? [entry] : []));
  const inc = twinIncome(at(day), kind, interest ? "EUR" : "USD", eur * .85);
  const row = inc.rows[0]!;
  row[1] = "IN-9SLK3PQ7RT";
  row[6] = "GBP";
  if (!interest) { row[2] = "SHEL"; row[3] = "GB00BP6MXD84"; }
  const args = reading([inc], mar, "csv");
  env.fetch.mockImplementation(async (url, init) => ecbResponse((await (await rateFetch("0.85")(url, init)).text()).replaceAll("USD", "GBP")));
  const first = await env.book(args);
  if (owner) {
    const question_id = first.dry.payload.needs_decision![0]!.question_id;
    const ref = "IN-20260310T090000-" + (interest ? "INTEREST-GBP" : "DIVIDEND-GBP-SHEL");
    await env.book({ ...args, own_entries: [{ journal_id: 8961, question_id, books: [ref] }] });
  } else {
    expect(env.created[0]?.postings).toContainEqual(posting(1120, eur));
    env.ledger.get(9001)!.registered = true;
  }
  const again = await env.book(args);
  expect(again.dry.payload.duplicates_skipped, JSON.stringify(again.dry.payload)).toBe(1);
  expect(JSON.stringify(again.dry.payload.warnings ?? [])).not.toMatch(/unknown EUR cash|missing receipt|withholding/);
});
