import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { files, forgetBooks, input, start, TODAY, tool } from "../__fixtures__/lightyear-books.js";
import { twinConversion, twinDeposit, twinIncome, twinOrder, type Twin } from "../__fixtures__/lightyear-twin.js";
import { at, generate, hand, mar, posting, trials } from "../__fixtures__/lightyear-property-history.js";
import { seeds } from "../__fixtures__/lightyear-seeds.js";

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

const deposit = (day: string, amount: number, id: number) => ({ ...hand(id, day, posting(1120, amount), posting(1020, -amount, 71)), operation_type: "TRANSACTION" });
const jan = "2026-01-31", feb = "2026-02-28", march = "2026-03-01";
function opening(source: "csv" | "mcp", from: string, rows: Twin[], through = mar, usd = 0, eur = 0) {
  return { ...input({ source, from, readFrom: from, through }, [], rows), mode: "opening", as_of: through, expected_usd_holding: usd, carrying_eur: eur };
}

it.each([null, 0])("never substitutes empty history for unreadable activity (prior USD %s)", async prior => {
  const env = tool("revaluation", start("fifo", prior));
  const rows = [twinDeposit(at("2026-01-03"), 1, "GBP"), twinOrder(at(march), "Sell", "SAP", 1, 100)];
  const reading = input({ source: "mcp", from: march, readFrom: "2020-01-01", through: mar }, [], rows);
  const { payload } = await env.run({ ...reading, mode: "opening", as_of: mar, expected_usd_holding: 0, dry_run: true });
  expect(payload).toMatchObject({ status: "review", review_reason: { detail: expect.stringContaining("full activity history") } });
  expect(payload).not.toHaveProperty("plan_handle");
  expect(env.api.journals.listAllWithPostings).not.toHaveBeenCalled();
});

for (const source of ["csv", "mcp"] as const) {
  it.each([jan, feb])("holds a late EUR trade when replacing the opening on %s in " + source, async through => {
    const first = "2026-01-03", rows = [twinDeposit(at(first), 500)];
    const env = tool("revaluation", start("fifo", null, [deposit(first, 500, 8901)]));
    expect((await env.book(opening(source, first, rows, jan))).exec.payload.status).toBe("opening_stored");
    rows.push(twinOrder(at("2026-01-30"), "Buy", "SAP", 1, 100, 0, at("2026-02-02")));
    const { payload } = await env.run({ ...opening(source, "2026-01-18", rows, through), dry_run: true });
    expect(payload).toMatchObject({ status: "review", not_booked_count: 1, carrying_value_unavailable: { reason: "eur_replay_unproven" } });
    expect(payload.plan_handle).toBeUndefined();
    env.ledger.set(8902, hand(8902, "2026-01-30", posting(1120, -100), posting(1550, 100)));
    const checked = await env.book(opening(source, first, rows, through));
    expect(checked.exec.payload).toMatchObject({ status: "opening_stored", carrying_value_difference: 0 });
  });

  it("accepts explicit same-day USD reconfirmation from a partial " + source + " reading", async () => {
    const first = "2026-01-03", rows = [twinDeposit(at(first), 500)];
    const env = tool("revaluation", start("fifo", null, [deposit(first, 500, 8901)]));
    expect((await env.book(opening(source, first, rows, jan))).exec.payload.status).toBe("opening_stored");
    rows.push(twinIncome(at("2026-01-30"), "Interest", "USD", 5, 0, at("2026-02-02")));
    const { dry, exec } = await env.book(opening(source, "2026-01-18", rows, jan, 5, 4));
    expect(dry.payload).toMatchObject({ not_booked_count: 1, carrying_value_unavailable: { reason: "eur_replay_unproven" } });
    expect(exec.payload).toMatchObject({ status: "opening_stored", usd_amount: 5, target_eur: 4 });
  });

  it("does not reset changed opening books to the ECB value in " + source, async () => {
    const first = "2026-01-03", rows = [twinDeposit(at(first), 100, "USD")];
    const env = tool("revaluation", start("fifo", null, [deposit(first, 90, 8901)]));
    expect((await env.book(opening(source, first, rows, jan, 100, 90))).exec.payload.status).toBe("opening_stored");
    const args = { ...opening(source, first, rows, feb, 100), carrying_eur: undefined, dry_run: true };
    expect((await env.run(args)).payload).toMatchObject({ status: "would_store_opening", target_eur: 90 });
    env.ledger.set(8901, deposit(first, 91, 8901));
    const { payload } = await env.run(args);
    expect(payload).toMatchObject({ status: "review", books_carrying_value: 91, target_eur: 80, carrying_value_difference: 11 });
    expect(payload.plan_handle).toBeUndefined();
    const checked = await env.book(opening(source, first, rows, feb, 100, 91));
    expect(checked.exec.payload).toMatchObject({ status: "opening_stored", target_eur: 91, carrying_value_difference: 0 });
  });

  it("locates the first negative EUR second and allows simultaneous funding in " + source, async () => {
    const env = tool("revaluation", start("fifo", null));
    const sweep = at("2026-01-09");
    const rows = [
      twinDeposit(at("2026-01-03"), 100.50),
      twinOrder(at("2026-01-04"), "Buy", "BRICEKSP", 100, 1),
      twinOrder(sweep, "Buy", "BRICEKSP", 1, 1),
    ];
    const preview = () => env.run({ ...opening(source, "2026-01-01", rows, jan), dry_run: true });
    const { payload } = await preview();
    expect(payload.carrying_value_unavailable).toMatchObject({
      reason: "eur_replay_unproven",
      replay_failure: { currency: "EUR", reason: "negative_cash", ts: Date.parse(sweep) / 1000, cash_cents: -50, fund_units_cents: 10100 },
    });
    rows.push(twinDeposit(sweep, 1));
    expect((await preview()).payload.carrying_value_basis).toMatchObject({ lightyear_eur_cash: 101.50 });
  });

  it("a b c: an empty opening before the first deposit in " + source, async () => {
    const env = tool("revaluation", start("fifo", null, [deposit(march, 500, 8901)]));
    const rows = [twinDeposit(at(march), 500)];
    const saved = await env.book(opening(source, "2020-01-01", rows, feb));
    expect(saved.exec.payload.status).toBe("opening_stored");
    const next = await env.book(opening(source, "2020-01-01", rows));
    expect(next.exec.payload).toMatchObject({ carrying_value_difference: 0, carrying_value_basis: { lightyear_eur_cash: 500 } });
  });

  it.each([0, 100])("a b c: first partial " + source + " reading cannot measure USD %i", async usd => {
    const env = tool("revaluation", start("fifo", null, [deposit("2026-01-15", 1090, 8901), deposit("2026-02-20", 500, 8902)]));
    const rows = [twinDeposit(at("2026-01-15"), 1090), twinDeposit(at("2026-02-20"), 500)];
    if (usd) rows.push(twinConversion(at("2026-01-16"), "EUR", 90, 100));
    for (const from of ["2026-02-15", march]) {
      const { payload } = await env.run({ ...opening(source, from, rows, mar, usd, usd * .9), dry_run: true });
      expect(payload).toMatchObject({ usd_amount: usd, carrying_value_unavailable: { reason: "eur_replay_unproven" } });
      expect(payload).not.toHaveProperty("carrying_value_difference");
    }
    const full = await env.book(opening(source, "2026-01-01", rows, mar, usd, usd * .9));
    expect(full.exec.payload).toMatchObject({ carrying_value_difference: 0, books_carrying_value: usd * .9 });
  });

  it("c: a recent first deposit can start today in " + source, async () => {
    const rows = [twinDeposit(at("2026-10-29"), 500)], base = start("fifo", null);
    const reading = input({ source, from: "2026-10-01", through: "2026-10-30" }, [], rows);
    const env = tool("distributions", base);
    const { payload } = await env.run({ ...reading, dry_run: true });
    expect(payload.error).toContain('mode "opening" and as_of 2026-10-24');
    const saved = await tool("revaluation", { ...base, env }).book({ ...reading, mode: "opening", as_of: "2026-10-24", expected_usd_holding: 0, carrying_eur: 0 });
    expect(saved.exec.payload.status).toBe("opening_stored");
  });

  it("continues EUR fund units and cash from a " + source + " start", async () => {
    const env = tool("revaluation", start("fifo", null, [deposit("2026-01-03", 600, 8901)]));
    const rows = [twinDeposit(at("2026-01-03"), 600), twinOrder(at("2026-01-09"), "Buy", "BRICEKSP", 550, 1)];
    const saved = await env.book(opening(source, "2026-01-01", rows, jan));
    expect(saved.exec.payload.carrying_value_difference).toBe(0);
    rows.push(twinOrder(at("2026-02-05"), "Sell", "BRICEKSP", 200, 1), twinConversion(at(march), "EUR", 90, 100));
    const shorter = await env.book(opening(source, "2026-02-01", rows, mar, 100, 90));
    expect(shorter.exec.payload).toMatchObject({ carrying_value_difference: 0, books_carrying_value: 90, carrying_value_basis: { lightyear_eur_cash: 510 } });
  });
}

it(`Z2: only a continuous history compares cash across ${trials} starts`, async () => {
  for (const seed of seeds) {
    const { source, pick } = generate(seed);
    const deposits = [["2026-01-25", pick(100, 800)], ["2026-02-20", pick(100, 1500)], ["2026-03-20", pick(100, 500)]] as const;
    const env = tool("revaluation", start("fifo", null, deposits.map(([day, value], i) => deposit(day, value, 8901 + i))));
    const rows = deposits.map(([day, value]) => twinDeposit(at(day), value));
    vi.setSystemTime(new Date("2026-02-07T12:00:00Z"));
    const initial = await env.book(opening(source, "2026-01-01", rows, jan));
    expect(initial.exec.payload.carrying_value_difference, JSON.stringify(initial)).toBe(0);
    vi.setSystemTime(new Date(TODAY + "T12:00:00Z"));
    const gap = await env.run({ ...opening(source, march, rows), dry_run: true });
    expect(gap.payload, JSON.stringify(gap.payload)).not.toHaveProperty("carrying_value_difference");
    expect(gap.payload.carrying_value_unavailable).toMatchObject({ reason: "eur_replay_unproven" });
    const complete = await env.book(opening(source, "2026-02-01", rows));
    expect(complete.dry.payload.note).toContain("confirmed balance on " + jan);
    expect(complete.exec.payload).toMatchObject({ carrying_value_difference: 0, carrying_value_basis: { lightyear_eur_cash: deposits.reduce((s, d) => s + d[1], 0) } });
  }
}, 120_000);
