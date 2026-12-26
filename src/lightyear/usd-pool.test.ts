import { AsyncLocalStorage } from "node:async_hooks";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Journal } from "../types/api.js";
import { poolOpening } from "../__fixtures__/lightyear-pool-harness.js";
import { isOfAccount } from "./account-facts.js";
import { isUnchanged, withDigest } from "./numbers.js";
import { replayUsd } from "./replay.js";
import { fxReason } from "./fx.js";
import { withLightyearLock } from "./history-lock.js";
import { compareOrder, endOfDaySeconds, eventOrder } from "./pool-order.js";
import { relieveCents, replayUsdOpening, usdCentsToEurCents } from "./usd-pool.js";
import { lightyearAccountFromFileName, statementPeriodFromFileName } from "./file-names.js";
function ts(day: string, time = "12:00:00"): number {
  return Date.parse(`${day}T${time}Z`) / 1000;
}

describe("USD pool identity and helpers", () => {
  it("reads the Lightyear account and period from the statement file name", () => {
    expect(lightyearAccountFromFileName("/x/AccountStatement-LY-EXAMPLE-2026-09-01_2026-10-30_et.csv")).toBe("EXAMPLE");
    expect(lightyearAccountFromFileName("statement.csv")).toBeNull();
    expect(statementPeriodFromFileName("AccountStatement-LY-SAMPLE2-2026-01-01_2026-10-30_et.csv")).toEqual({ from: "2026-01-01", to: "2026-10-30" });
  });

  it("values USD at an ECB string rate with exact half-up decimal arithmetic", () => {
    expect(usdCentsToEurCents(905, "1.1225")).toBe(806); // 8.0624 → 8.06
    expect(usdCentsToEurCents(10000, "1.1172")).toBe(8951);
    expect(usdCentsToEurCents(130, "1.1225")).toBe(116);
    expect(usdCentsToEurCents(1, "0")).toBeNull();
  });

  it("relieves at average carrying value; full relief takes the whole carrying value", () => {
    expect(relieveCents({ usd_cents: 10905, eur_cents: 9702 }, 905)).toEqual({ ok: true, value: 805 });
    expect(relieveCents({ usd_cents: 100, eur_cents: 33 }, 100)).toEqual({ ok: true, value: 33 });
    expect(relieveCents({ usd_cents: 100, eur_cents: 33 }, 101)).toEqual({ ok: false, code: "usd_pool_insufficient" });
  });

  it("successive reliefs from 3.00 USD / 1.00 EUR give 0.33, 0.34, 0.33", () => {
    const replay = buys(300, 100, [100, 100, 100]);
    expect(["1", "2", "3"].map(key => replay.of(key))).toMatchObject([
      { ok: true, eur: -33 }, { ok: true, eur: -34 }, { ok: true, eur: -33 },
    ]);
  });

  function buys(usd_cents: number, eur_cents: number, spends: number[], blocked = false) {
    return replayUsd({
      start: { usd_cents, eur_cents }, planned: new Set(["1", "2", "3"]),
      coverage: { of: () => ({ state: "open" }), groups: [], movements: new Map() },
      steps: spends.map((spend, i) => ({
        key: String(i + 1), date: "2026-10-01", order: eventOrder(String(i + 1), i, -spend), usd: -spend, value: "average",
        ...(blocked && !i ? { held: fxReason("ecb_rate_unavailable") } : {}),
      })),
    });
  }

  it("two full-pool buys: the first books, the second is insufficient; a failure stops later commands", () => {
    const replay = buys(10000, 9000, [10000, 10000]);
    expect(replay.of("1")).toMatchObject({ ok: true, eur: -9000 });
    expect(replay.of("2")).toMatchObject({ ok: false, reason: { code: "usd_pool_insufficient" } });
    const blocked = buys(10000, 9000, [100, 100], true);
    expect(blocked.of("1")).toMatchObject({ ok: false, reason: { code: "ecb_rate_unavailable" } });
    expect(blocked.of("2")).toMatchObject({ ok: false, reason: { code: "usd_pool_prerequisite_failed" }, first: "1" });
  });

  it("orders events before end-of-day checkpoints at equal timestamps, deterministically by ref", () => {
    const day = endOfDaySeconds("2026-10-20");
    expect(compareOrder(eventOrder("B-1", day, -10), eventOrder("B-2", day, -10))).toBeLessThan(0);
    const valuation = { ts: day, rank: 2 as const, ref: "FX:2026-10-20" };
    expect(compareOrder(eventOrder("D-LAST", day, 1), valuation)).toBeLessThan(0);
    expect(compareOrder(eventOrder("D-NEXT", day + 1, 1), valuation)).toBeGreaterThan(0);
  });
});

describe("withLightyearLock", () => {
  it("a history replacement excludes all real pools of its company", async () => {
    const identity = "company:fixture-history";
    const order: string[] = [];
    // Another booking, not one inside the import.
    const elsewhere = AsyncLocalStorage.snapshot();
    let booking!: Promise<void>;
    await withLightyearLock(identity, async () => {
      booking = elsewhere(() => withLightyearLock(identity, async () => { order.push("booking"); }));
      await withLightyearLock("company:another-server", async () => { order.push("other"); });
      await new Promise(resolve => setTimeout(resolve, 60));
      order.push("import");
    });
    await booking;
    expect(order).toEqual(["other", "import", "booking"]);
  });

  it("serializes critical sections on one pool", async () => {
    process.env.EARVELDAJA_LOCK_DIR = mkdtempSync(join(tmpdir(), "usd-pool-lock-"));
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const first = withLightyearLock("test", async () => { order.push("a-start"); await gate; order.push("a-end"); });
    const second = withLightyearLock("test", async () => { order.push("b"); });
    await new Promise(resolve => setTimeout(resolve, 30));
    release();
    await Promise.all([first, second]);
    expect(order).toEqual(["a-start", "a-end", "b"]);
  });
});

describe("replayUsdOpening", () => {
  const fund = new Set(["ICSUSSDP"]);
  const row = (day: string, time: string, type: string, ccy: string, cash: number | null, extra: { ticker?: string; quantity?: number; price?: number } = {}, index = 0) => ({
    ts: ts(day, time), row_index: index, type, ticker: extra.ticker ?? "", ccy, quantity: extra.quantity ?? 0, price_per_share: extra.price ?? 0, cash_delta: cash,
  });

  it("replays USD cash plus fund units from the first deposit", () => {
    const result = replayUsdOpening([
      row("2026-01-13", "10:00:00", "Conversion", "USD", 100),
      row("2026-01-14", "10:00:00", "Buy", "USD", -60, { ticker: "ICSUSSDP", quantity: 60, price: 1 }),
      row("2026-01-15", "10:00:00", "Distribution", "USD", 0.37),
      row("2026-02-01", "10:00:00", "Conversion", "USD", 50),
    ], endOfDaySeconds("2026-01-31"), fund);
    expect(result).toEqual({ ok: true, value: expect.objectContaining({ usd_cents: 10037, cash_cents: 4037, fund_units_cents: 6000, rows_replayed: 3 }) });
  });

  it("negative replay is unproven; a fund price other than 1.00 is a review", () => {
    expect(replayUsdOpening([row("2026-01-13", "10:00:00", "Conversion", "USD", -0.37)], endOfDaySeconds("2026-12-31"), fund))
      .toMatchObject({ ok: false, code: "usd_pool_opening_replay_unproven" });
    expect(replayUsdOpening([
      row("2026-01-13", "10:00:00", "Conversion", "USD", 10),
      row("2026-01-14", "10:00:00", "Buy", "USD", -10, { ticker: "ICSUSSDP", quantity: 9.99, price: 1.001 }),
    ], endOfDaySeconds("2026-12-31"), fund)).toMatchObject({ ok: false, code: "usd_pool_fund_price_not_stable" });
  });

  it("rows in the same second settle together", () => {
    expect(replayUsdOpening([
      row("2026-01-13", "10:00:00", "Buy", "USD", -400, {}, 0),
      row("2026-01-13", "10:00:00", "Conversion", "USD", 400, {}, 1),
    ], endOfDaySeconds("2026-12-31"), fund)).toMatchObject({ ok: true, value: { usd_cents: 0 } });
  });
});


describe("USD replay from the books", () => {
  const planned = new Set(["OR-19"]);
  const order = { key: "OR-19", date: "2026-10-19", order: eventOrder("OR-19", ts("2026-10-19"), -1), cash: 0, value: "average" as const };
  const flow = (key: string, date: string, usd: number, cents: number) => ({
    key, date, usd, order: eventOrder(key, ts(date), usd), cash: 0, value: { cents },
  });
  const start = { usd_cents: 10000, eur_cents: 9000 };
  const coverage = (...entries: Array<[string, number]>) => ({
    movements: new Map(),
    groups: entries.map(([key, broker_cents], id) => ({ keys: [key], ids: [id], broker_cents, journals: [], by: "tool" as const })),
    of(key: string) {
      const index = entries.findIndex(entry => entry[0] === key);
      return index < 0 ? { state: "open" as const } : { state: "booked" as const, ids: [index], by: "tool" as const };
    },
  });
  it("two distributions bring the holding to 109.05 USD / EUR 97.02 before a 9.05 USD buy", () => {
    const replay = replayUsd({ start: { usd_cents: 10000, eur_cents: 8900 }, planned, coverage: coverage(["IN-1", 686], ["DD-1", 116]), steps: [
      flow("IN-1", "2026-10-01", 775, 686), flow("DD-1", "2026-10-02", 130, 116), { ...order, usd: -905 },
    ] });
    expect(replay.of(order.key)).toMatchObject({ ok: true, eur: -805, before: { usd_cents: 10905, eur_cents: 9702 } });
  });
  it("keeps a later income or sale out of the value of an earlier purchase", () => {
    const replay = replayUsd({ start, planned, coverage: coverage(["D-1", 8000], ["D-30", 10000]), steps: [
      flow("D-1", "2026-10-01", 10000, 8000), flow("D-30", "2026-10-30", 10000, 10000), { ...order, usd: -10000 },
    ] });
    expect(replay.of(order.key)).toMatchObject({ ok: true, eur: -8500 });
    expect(replay.at("2026-10-30")).toEqual({ usd_cents: 20000, eur_cents: 18500 });
  });
  it("a recovered EUR 5 valuation makes a 50 USD purchase relieve EUR 47.50", () => {
    const key = "FX:2026-10-15";
    const replay = replayUsd({ start, planned, coverage: coverage([key, 500]), steps: [
      { ...flow(key, "2026-10-15", 0, 0), value: { rate: "1.0526" } }, { ...order, usd: -5000 },
    ] });
    expect(replay.of(order.key)).toMatchObject({ ok: true, eur: -4750 });
  });
  it("a journal-free conversion replays from the movement list to 136.63 USD / EUR 113.69", () => {
    const replay = replayUsd({ start: { usd_cents: 13700, eur_cents: 11400 }, planned: new Set(), coverage: coverage(),
      steps: [{ ...order, key: "CN-FREE", usd: -37, cash: 31 }] });
    expect(replay.at(order.date)).toEqual({ usd_cents: 13663, eur_cents: 11369 });
  });
  it("two Lightyear accounts on two broker dimensions keep separate pools", () => {
    const first = { ...poolOpening(10000, 9000, "1.11"), broker_dimension_id: 11 };
    const other = { ...poolOpening(500, 450, "1.11"), broker_dimension_id: 12, lightyear_account: "SAMPLE2" };
    expect([first, other].filter(row => isOfAccount(row, first))).toEqual([first]);
    expect(isOfAccount({ ...first, broker_dimension_id: 12 }, first)).toBe(false);
  });
});

describe("evidence on the broker and investment accounts", () => {
  const posting = (accounts_id: number, type: "D" | "C", amount: number) => ({
    accounts_id, type, amount, ...(accounts_id === 1020 ? { accounts_dimensions_id: 11 } : {}),
  });
  const buy = [posting(1100, "D", 44), posting(8335, "D", 1), posting(1020, "C", 45)];
  const covered = (id: number) => [1020, 1100].includes(id);
  function entry(postings: typeof buy): Journal {
    const effective_date = "2026-10-19";
    return { effective_date, id: 77, document_number: withDigest("LY:OR-20261019T100000-BUY-USD-AMD-1", effective_date, postings, covered),
      registered: true, postings: structuredClone(postings) };
  }
  it.each([
    ["distribution", [posting(1020, "D", 80), posting(8320, "C", 80)]],
    ["sale", [posting(1020, "D", 80), posting(8335, "D", 1), posting(1100, "C", 70), posting(8330, "C", 11)]],
    ["purchase", buy],
    ["valuation", [posting(1020, "D", 0.54), posting(8500, "C", 0.54)]],
  ] as const)("%s checks a changed dimension or swapped balance-sheet account", (_kind, postings) => {
    const journal = entry([...postings]);
    const broker = journal.postings!.find(row => row.accounts_id === 1020)!;
    expect(isUnchanged(journal, covered)).toBe(true);
    broker.accounts_dimensions_id = 12;
    expect(isUnchanged(journal, covered)).toBe(false);
    broker.accounts_dimensions_id = 11;
    broker.accounts_id = 1110;
    expect(isUnchanged(journal, covered)).toBe(false);
  });
  it.each(["foreign", "rate", "nominal"])("rejects equal EUR base amounts with different currency evidence (%s)", mode => {
    const journal = entry(buy);
    const posting = journal.postings![0]!;
    posting.base_amount = posting.amount;
    if (mode === "foreign") posting.cl_currencies_id = "USD";
    if (mode === "rate") journal.currency_rate = 1.2;
    if (mode === "nominal") posting.amount = 400;
    expect(isUnchanged(journal, covered)).toBe(false);
  });
  it("does not accept an entry without postings", () => {
    expect(isUnchanged({ ...entry(buy), postings: [] }, covered)).toBe(false);
  });
  it("same broker EUR, different investment debit and fee, breaks the digest", () => {
    const journal = entry(buy);
    journal.postings![0]!.amount = 14;
    journal.postings![1]!.amount = 31;
    expect(isUnchanged(journal, covered)).toBe(false);
  });
});
