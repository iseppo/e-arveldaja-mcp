import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import * as targetDays from "../fx/target-days.js";
import { movementStore } from "../lightyear/movement-list.js";
import type { Journal } from "../types/api.js";
import { files, forgetBooks, input, start, TODAY, tool, type Books } from "../__fixtures__/lightyear-books.js";
import { ecbResponse, poolOpening, rateFetch, setupPoolTool } from "../__fixtures__/lightyear-pool-harness.js";
import { at, hand, mar, posting } from "../__fixtures__/lightyear-property-history.js";
import { twinConversion, twinDeposit, twinIncome, twinOrder, type Twin } from "../__fixtures__/lightyear-twin.js";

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

const begin = "2020-01-01", day = "2026-03-11";
/** What Lightyear showed on `readOn`. A CSV without `readOn` is one whose export day the owner did not say. */
const shown = (source: "csv" | "mcp", rows: Twin[], through: string, readOn?: string, from = "2026-02-15") =>
  ({ ...input({ source, from: source === "csv" ? from : "2026-03-01", readFrom: from, through, readTo: readOn }, [], rows), ...(readOn ? {} : { statement_exported_on: undefined }) });

/** ECB answers without the rate of that day. The day before has 1.10. */
const ecb = (...gone: string[]) => {
  const all = rateFetch("1.25", { "2026-03-10": "1.10" });
  return vi.fn(async (...args: Parameters<typeof all>) => ecbResponse((await (await all(...args)).text()).split("\n").filter(line => !gone.some(date => line.includes(`,${date},`))).join("\n"))) as unknown as ReturnType<typeof rateFetch>;
};
const sunday = "2026-03-15", weekend = ["2026-03-14", sunday], friday = "2026-03-13";
/** Make the signed plan or journal with the former fallback policy, then restore today's policy before using it. */
async function beforeUpdate<T>(work: () => Promise<T>): Promise<T> {
  const gate = vi.spyOn(targetDays, "isRateDayFor").mockReturnValue(true);
  try { return await work(); } finally { gate.mockRestore(); }
}

it.each(["distributions", "revaluation"] as const)("a pre-update %s approval using Thursday for Sunday cannot execute", async name => {
  const args = name === "distributions"
    ? shown("mcp", [twinIncome(at(sunday), "Interest", "USD", 110)], mar, TODAY)
    : { ...shown("csv", [twinDeposit(at("2026-03-02"), 5)], mar, TODAY), mode: "revalue", as_of: sunday, expected_usd_holding: 110 };
  const env = tool(name, { ...start("fifo", 11000), fetch: ecb(friday, ...weekend) });
  const { payload: preview } = await beforeUpdate(() => env.run({ ...args, dry_run: true }));
  expect(preview.plan_handle).toBeTruthy();
  expect(JSON.stringify(preview)).toContain('"rate_date":"2026-03-12"');
  const { payload } = await env.run({ ...args, dry_run: false, plan_handle: preview.plan_handle });
  expect(payload.category).toBe("plan_drift");
  expect(env.created).toHaveLength(0);
  expect(env.store.read().some(fact => fact.kind === "rate" && fact.day === sunday)).toBe(false);
});

it("a valuation posted at an old fallback remains booked without the rate and when it arrives", async () => {
  const args = { ...shown("csv", [twinDeposit(at("2026-03-02"), 5)], mar, TODAY), mode: "revalue", as_of: day, expected_usd_holding: 110 };
  const old = tool("revaluation", { ...start("fifo", 11000), fetch: ecb(day) });
  const { exec } = await beforeUpdate(() => old.book(args));
  expect(exec.payload).toMatchObject({ status: "created", target_eur: 100, ecb: { rate_date: "2026-03-10" } });
  const booked = tool("revaluation", { ...next(old), fetch: ecb(day) });
  expect((await booked.run(args)).payload.status).toBe("already_booked");
  expect(booked.store.read()).toContainEqual(expect.objectContaining({ kind: "rate", day, rate_date: "2026-03-10" }));
  const later = tool("revaluation", { ...next(booked), fetch: ecb() });
  expect((await later.run(args)).payload.status).toBe("already_booked");
  const carry = await later.run({ ...args, as_of: sunday });
  expect(carry.payload).toMatchObject({ carrying_eur: 100, target_eur: 88 });
  expect([...booked.created, ...later.created]).toHaveLength(0);
  booked.ledger.get(Number(exec.payload.journal_id))!.is_deleted = true;
  expect((await booked.run(args)).payload).toMatchObject({ status: "review", review_reason: { code: "ecb_rate_day_missing" } });
  const replacement = tool("revaluation", { ...next(booked), fetch: ecb() });
  expect((await replacement.book(args)).exec.payload).toMatchObject({ status: "created", carrying_eur: 99, target_eur: 88 });
  expect(replacement.created).toHaveLength(1);
});

it("a historical checkpoint with no journal stays closed until an applicable rate changes its value", async () => {
  const args = { ...shown("csv", [twinDeposit(at("2026-03-02"), 5)], mar, TODAY), mode: "revalue", as_of: day, expected_usd_holding: 110 };
  const old = tool("revaluation", { ...start("fifo", 11000), opening: poolOpening(11000, 10000, "1.10", "2026-02-28"), fetch: ecb(day) });
  const { exec } = await beforeUpdate(() => old.book(args));
  expect(exec.payload.status).toBe("checkpoint_recorded");
  const same = tool("revaluation", { ...next(old), fetch: ecb(day) });
  expect((await same.run(args)).payload.status).toBe("already_booked");
  const later = tool("revaluation", { ...next(same), fetch: ecb() });
  expect((await later.book(args)).exec.payload).toMatchObject({ status: "created", carrying_eur: 100, target_eur: 88 });
  expect(later.created).toHaveLength(1);
});

it.each([
  [day, [day], []],
  [sunday, [friday, ...weekend], weekend],
] as const)("a missing publication holds only the affected income on %s and a retry books it once", async (date, missing, closed) => {
  const args = shown("mcp", [twinIncome(at(date), "Interest", "USD", 110), twinIncome(at("2026-03-17"), "Interest", "USD", 125)], mar, TODAY);
  const income = tool("distributions", { ...start("fifo", 0), fetch: ecb(...missing) });
  const { dry } = await income.book(args);
  expect(dry.payload.results).toContainEqual(expect.objectContaining({
    date, status: "manual_review", net_eur: null, fx_provenance: null, review_reason: expect.objectContaining({ code: "ecb_rate_day_missing" }),
  }));
  expect(income.created.map(j => j.effective_date)).toEqual(["2026-03-17"]);
  const rates = () => income.store.read().flatMap(fact => fact.kind === "rate" && fact.day === date ? [fact.rate_date] : []);
  expect(rates()).toEqual([]);
  const retry = tool("distributions", { ...next(income), fetch: ecb(...closed) });
  await retry.book(args);
  expect(retry.created.map(j => j.postings![0]!.amount)).toEqual([88]);
  expect(rates()).toEqual([date === sunday ? friday : date]);
  const again = tool("distributions", { ...next(retry), fetch: ecb(...missing) });
  await again.book(args);
  expect(again.created).toHaveLength(0);
});

it("Sunday opening waits for Friday only when the ECB value is needed", async () => {
  const args = { ...shown("csv", [twinDeposit(at("2026-03-02"), 110, "USD")], mar, TODAY, begin),
    mode: "opening", as_of: sunday, expected_usd_holding: 110 };
  const opening = tool("revaluation", { ...start("fifo", null), fetch: ecb(friday, ...weekend) });
  const old = await beforeUpdate(() => opening.run(args));
  expect(old.payload.plan_handle).toBeTruthy();
  const stale = await opening.run({ ...args, dry_run: false, plan_handle: old.payload.plan_handle });
  expect(stale.payload.category).toBe("plan_drift");
  expect(opening.store.read().some(fact => fact.kind === "start")).toBe(false);
  const { payload } = await opening.run(args);
  expect(payload).toMatchObject({ status: "review", review_reason: { code: "ecb_rate_day_missing" } });
  expect(payload.plan_handle).toBeUndefined();
  const approved = await opening.book({ ...args, carrying_eur: 90 });
  expect(approved.exec.payload).toMatchObject({ status: "opening_stored", target_eur: 90 });
  expect(approved.exec.payload.ecb).toBeUndefined();
  const earlier = tool("revaluation", { ...start("fifo", 11000), fetch: ecb(friday, ...weekend) });
  const carried = await earlier.book({ ...shown("csv", [twinDeposit(at("2026-03-02"), 5)], mar, TODAY), mode: "opening", as_of: sunday });
  expect(carried.exec.payload).toMatchObject({ status: "opening_stored", target_eur: 99 });
});

it.each([11000, 0])("a missing Friday cannot value USD on Sunday but zero USD needs no rate (%i cents)", async usd => {
  const args = { ...shown("csv", [twinDeposit(at("2026-03-02"), 5)], mar, TODAY), mode: "revalue", as_of: sunday, expected_usd_holding: usd / 100 };
  const first = tool("revaluation", { ...start("fifo", usd), fetch: ecb(friday, ...weekend) });
  const { payload } = await first.run(args);
  if (!usd) {
    expect(payload.status).toBe("would_record_checkpoint");
    expect(payload.ecb).toBeUndefined();
    return;
  }
  expect(payload).toMatchObject({ status: "review", review_reason: { code: "ecb_rate_day_missing" } });
  expect(payload.plan_handle).toBeUndefined();
  const retry = tool("revaluation", { ...next(first), fetch: ecb(...weekend) });
  const { exec } = await retry.book(args);
  expect(exec.payload).toMatchObject({ status: "created", target_eur: 88, ecb: { rate_date: friday, requested_date: sunday } });
});

it.each(["fallback", "changed", "equal"])("5: an approved income plan respects the rate saved after its preview (%s)", async scenario => {
  const args = shown("mcp", [twinIncome(at(day), "Dividend", "USD", 110)], mar, TODAY);
  const initialRate = scenario === "equal" ? "1.2500" : "1.10";
  const income = tool("distributions", { ...start("fifo", 0), fetch: scenario === "fallback" ? ecb(day) : rateFetch(initialRate) });
  const previewIncome = () => income.run({ ...args, dry_run: true });
  const { payload: preview } = await (scenario === "fallback" ? beforeUpdate(previewIncome) : previewIncome());
  expect(JSON.stringify(preview)).toContain(initialRate);
  // Another tool saves the reading and the rate that the ECB has published by now.
  const trades = tool("trades", { method: "fifo", lots: [], text: "", usd: 0, env: income, fetch: ecb() });
  await trades.book({ ...args, reporting_method: "efs_fair_value" });
  expect(trades.created).toHaveLength(0);
  const rate = () => income.store.read().flatMap(fact => fact.kind === "rate" && fact.day === day ? [fact.rate] : []);
  expect(rate()).toEqual(["1.25"]);
  const { payload } = await income.run({ ...args, dry_run: false, plan_handle: preview.plan_handle });
  if (scenario === "equal") {
    expect(income.created.map(j => j.postings![0]!.amount)).toEqual([88]);
    expect(rate().map(Number)).toEqual([1.25]);
    return;
  }
  expect(payload.category).toBe("plan_drift");
  expect(income.created).toHaveLength(0);
  expect(rate()).toEqual(["1.25"]);
  const again = tool("distributions", { method: "fifo", lots: [], text: "", usd: 0, env: trades, fetch: ecb() });
  await again.book(args);
  expect(again.created.map(j => j.postings![0]!.amount)).toEqual([88]);
});

const interest = (second: number, amount = 10) => twinIncome(`2026-03-10T09:00:0${second}Z`, "Interest", "EUR", amount);
const next = (env: NonNullable<Books["env"]>): Books => ({ method: "fifo", lots: [], text: "", usd: 0, env });
const following = twinIncome("2026-03-11T09:00:02Z", "Interest", "EUR", 23);
it.each(["mcp", "csv", "unchanged"] as const)("a cached reading respects same-day evidence (%s)", async source => {
  const original = shown("mcp", [interest(3, 23)], mar, TODAY);
  const parser = tool("parse", start("fifo", 0));
  const { payload: { activity_ref } } = await parser.run(original);
  expect(activity_ref).toMatch(/^LYA-/);
  const first = tool("trades", next(parser));
  await first.book({ ...original, reporting_method: "efs_fair_value" });
  const corrected = tool("trades", next(first));
  if (source !== "unchanged") {
    await corrected.book({ ...shown(source, [interest(3, 17)], mar, TODAY), reporting_method: "efs_fair_value" });
    expect(JSON.stringify(movementStore.read())).toContain("changed");
  }
  const cached = tool("distributions", next(corrected));
  await cached.book({ mcp_activity: { activity_ref, reconciled: true } });
  if (source === "unchanged") return expect(cached.created.map(j => j.postings![0]!.amount)).toEqual([23]);
  expect(cached.created).toHaveLength(0);
  const fresh = tool("distributions", next(cached));
  await fresh.book(original);
  expect(fresh.created.map(j => j.postings![0]!.amount)).toEqual([23]);
});
it.each([
  ["the same day", interest(2, 17), 17, [interest(2, 17)]],
  ["the same day with both keys", interest(2, 17), 17, [interest(3, 23), interest(2, 17)]],
  ["the following day", following, 23, [following]],
  ["the following day after an unrelated unsettled deposit", following, 23, [twinDeposit(at("2026-03-09"), 4)]],
] as const)("a short undated file cannot make a stale export rebook settled interest on %s", async (_day, receipt, amount, pending) => {
  const first = tool("distributions", start("fifo", 0));
  await first.book(shown("mcp", [interest(3, 23)], mar, TODAY));
  expect(first.created).toHaveLength(1);
  const short = tool("distributions", next(first));
  await short.book(shown("csv", [...pending], "2026-03-12"));
  const stale = tool("distributions", next(short));
  const rows = pending.length === 2 ? [...pending] : [receipt];
  const { dry } = await stale.book(shown("csv", rows, mar, "2026-04-10"));
  expect([...short.created, ...stale.created]).toHaveLength(0);
  expect(JSON.stringify(dry.payload.warnings)).toContain("left out");
  const fresh = tool("distributions", next(stale));
  await fresh.book(shown("mcp", [interest(3, 23), receipt], mar, TODAY));
  expect(fresh.created.map(j => j.postings![0]!.amount)).toEqual([amount]);
});

it.each([
  ["just the next day", [following], [], undefined],
  ["both days", [interest(3, 23), following], ["2026-03-10", day], undefined],
  ["possible replacements on both days", [interest(2, 23), following], [], undefined],
  ["another key in a file exported today", [interest(2, 23)], [], TODAY],
] as const)("an export of uncertain order shows %s after current activity", async (_name, receipts, dates, exported) => {
  const first = tool("trades", start("fifo", 0));
  await first.book({ ...shown("mcp", [interest(3, 23)], mar, TODAY), reporting_method: "efs_fair_value" });
  const stale = tool("distributions", next(first));
  await stale.book(shown("csv", [...receipts], mar, exported));
  expect(stale.created.map(j => j.effective_date)).toEqual(dates);
  const fresh = tool("distributions", next(stale));
  const current = shown("mcp", [interest(3, 23), following], mar, TODAY);
  await fresh.book(current);
  expect([...stale.created, ...fresh.created].map(j => j.effective_date).sort()).toEqual(["2026-03-10", day]);
  const again = tool("distributions", next(fresh));
  await again.book(current);
  expect(again.created).toHaveLength(0);
});

it.each(["Dividend", "Interest"] as const)("an undated export cannot move unbooked %s across midnight beside another payment", async kind => {
  const original = twinIncome("2026-03-10T23:59:59Z", kind, "EUR", 10);
  const other = twinIncome("2026-03-10T23:59:58Z", kind, "EUR", 12);
  const shifted = twinIncome("2026-03-11T00:00:01Z", kind, "EUR", 10);
  const current = shown("mcp", [original], mar, TODAY);
  const first = tool("trades", start("fifo", 0));
  await first.book({ ...current, reporting_method: "efs_fair_value" });
  const stale = tool("distributions", next(first));
  await stale.book(shown("csv", [other, shifted], mar));
  expect(stale.created).toHaveLength(0);
  const fresh = tool("distributions", next(stale));
  await fresh.book(current);
  expect(fresh.created.map(j => [j.effective_date, j.postings![0]!.amount])).toEqual([["2026-03-10", 10]]);
});

it("a stale key cannot reappear at another time after a later undated file omitted it", async () => {
  const first = tool("trades", start("fifo", 0));
  await first.book({ ...shown("csv", [interest(3, 23)], mar, "2026-04-10"), reporting_method: "efs_fair_value" });
  const absent = tool("trades", next(first));
  await absent.book({ ...shown("csv", [twinDeposit(at("2026-04-20"), 5)], "2026-04-20"), reporting_method: "efs_fair_value" });
  const stale = tool("distributions", next(absent));
  await stale.book(shown("csv", [interest(2, 23)], mar, "2026-04-11"));
  expect(stale.created).toHaveLength(0);
  const fresh = tool("distributions", next(stale));
  await fresh.book(shown("mcp", [interest(2, 23)], mar, TODAY));
  expect(fresh.created.map(j => j.postings![0]!.amount)).toEqual([23]);
});

it.each(["same key", "current activity", "later export"])("a pre-upgrade CSV without saved dates resolves with %s", async scenario => {
  const first = tool("trades", start("fifo", 0));
  const original = interest(3, 23);
  await first.book({ ...shown("csv", [original], mar), reporting_method: "efs_fair_value" });
  const legacy = structuredClone(movementStore.read()!);
  expect(legacy).toHaveLength(1);
  for (const entry of Object.values(legacy[0]!.movements)) {
    delete entry.observedOn;
    delete entry.observedBy;
  }
  movementStore.replace(legacy);
  const same = scenario === "same key", older = tool("distributions", next(first));
  const { dry } = await older.book(shown("csv", [same ? original : interest(2, 17)], mar, "2026-04-10"));
  if (same) return expect(older.created.map(j => j.postings![0]!.amount)).toEqual([23]);
  expect(older.created).toHaveLength(0);
  expect(JSON.stringify(dry.payload)).toContain("after " + TODAY);
  const later = scenario === "later export";
  if (later) vi.setSystemTime(new Date("2026-11-01T12:00:00Z"));
  const fresh = tool("distributions", next(older));
  await fresh.book(later ? shown("csv", [original], mar, "2026-11-01") : shown("mcp", [original], mar, TODAY));
  expect(fresh.created.map(j => j.postings![0]!.amount)).toEqual([23]);
});

it("a first observation in an undated CSV keeps its earliest possible export day", async () => {
  const first = tool("trades", start("fifo", 0));
  await first.book({ ...shown("csv", [interest(3, 23), twinDeposit(at("2026-04-20"), 5)], "2026-04-20"), reporting_method: "efs_fair_value" });
  const stale = tool("distributions", next(first));
  const { dry } = await stale.book(shown("csv", [interest(2, 17)], mar, "2026-04-10"));
  expect(stale.created.map(j => j.postings![0]!.amount)).toEqual([23]);
  expect(JSON.stringify(dry.payload.warnings)).toContain("left out");
});

it.each([true, false])("a stale payment at a different time cannot replace an unbooked reading (undated first: %s)", async undatedFirst => {
  const first = tool("trades", start("fifo", 0));
  const saved = undatedFirst ? shown("csv", [interest(3, 23)], mar) : shown("mcp", [interest(3, 23)], mar, TODAY);
  await first.book({ ...saved, reporting_method: "efs_fair_value" });
  const stale = tool("distributions", next(first));
  const { dry } = await stale.book(shown("csv", [interest(2, 17)], mar, undatedFirst ? "2026-04-10" : undefined));
  expect(stale.created).toHaveLength(0);
  expect(JSON.stringify(dry.payload)).toContain("statement_exported_on");
  vi.setSystemTime(new Date("2026-11-01T12:00:00Z"));
  const restored = tool("distributions", next(stale));
  await restored.book(shown("csv", [interest(3, 23)], mar, "2026-11-01"));
  expect(restored.created.map(j => j.postings![0]!.amount)).toEqual([23]);
});

it("a dated export cannot put a disputed receipt back into a full-history USD opening", async () => {
  const deposit = twinDeposit(at("2026-02-20"), 100, "USD");
  const income = twinIncome(at("2026-03-20"), "Interest", "USD", 10);
  const transfer = { ...hand(8959, "2026-02-20", posting(1120, 80), posting(1020, -80)), operation_type: "TRANSACTION" };
  const first = tool("trades", { ...start("fifo", 10_000, [transfer]), opening: poolOpening(10_000, 8_000, "1.25", "2026-02-28") });
  await first.book({ ...shown("csv", [deposit, income], mar, "2026-04-10"), reporting_method: "efs_fair_value" });
  const correction = tool("trades", next(first));
  await correction.book({ ...shown("csv", [deposit], mar), reporting_method: "efs_fair_value" });
  const opening = tool("revaluation", next(correction));
  const args = { ...shown("csv", [deposit, income], mar, "2026-05-07"), mode: "opening", as_of: mar };
  const { payload } = await opening.run(args);
  expect(payload).toMatchObject({ status: "review", review_reason: { detail: expect.stringContaining("expected_usd_holding") } });
  expect(payload.plan_handle).toBeUndefined();
  const held = await opening.run({ ...args, expected_usd_holding: 100 });
  expect(held.payload).toMatchObject({ status: "review", usd_amount: 100, not_booked_count: 1,
    carrying_value_unavailable: { reason: "eur_replay_unproven" } });
  expect(held.payload.plan_handle).toBeUndefined();
  // Only a later export confirms that the disputed receipt really disappeared.
  vi.setSystemTime(new Date("2026-11-01T12:00:00Z"));
  const { dry, exec } = await opening.book({ ...shown("csv", [deposit], mar, "2026-11-01"),
    mode: "opening", as_of: mar, expected_usd_holding: 100 });
  expect(dry.payload, JSON.stringify(dry.payload)).toMatchObject({ carrying_value_difference: 0 });
  expect(exec.payload).toMatchObject({ status: "opening_stored", usd_amount: 100 });
});

it.each(["csv", "mcp"] as const)("a corrected receipt from %s survives an opening, its approval and another opening", async source => {
  const dollars = (date: string, second: number, amount: number) => twinIncome(`${date}T09:00:0${second}Z`, "Interest", "USD", amount);
  const deposit = twinDeposit(at("2026-02-20"), 100, "USD");
  const current = [deposit, dollars("2026-03-20", 3, 10), dollars("2026-03-21", 1, 10)];
  const old = [deposit, dollars("2026-03-20", 2, 7), current[2]!];
  const first = tool("distributions", start("fifo", 10_000));
  await first.book(shown(source, current, "2026-04-20", source === "csv" ? undefined : TODAY));
  expect(first.created).toHaveLength(2);
  const ask = () => ({ ...shown("csv", old, mar, "2026-04-10"), mode: "opening", as_of: mar });
  const opening = tool("revaluation", next(first));
  const { dry, exec } = await opening.book(ask());
  expect(dry.payload).toMatchObject({ status: "would_store_opening", usd_amount: 120, not_booked_count: 0 });
  expect(exec.payload.status).toBe("opening_stored");
  const again = tool("revaluation", next(opening));
  expect((await again.run(ask())).payload).toMatchObject({ status: "would_store_opening", usd_amount: 120, not_booked_count: 0 });
});

it.each([true, false])("a correction to time and amount is not a second payment (newer first: %s)", async newerFirst => {
  const first = tool("distributions", start("fifo", 0));
  const original = () => shown("csv", [interest(2, 17)], mar, "2026-04-10");
  const corrected = () => shown("mcp", [interest(3, 23)], mar, TODAY);
  await first.book(newerFirst ? corrected() : original());
  expect(first.created.map(j => j.postings![0]!.amount)).toEqual([newerFirst ? 23 : 17]);
  const second = tool("distributions", next(first));
  const { dry } = await second.book(newerFirst ? original() : corrected());
  expect(second.created).toHaveLength(0);
  expect(JSON.stringify(dry.payload)).toMatch(newerFirst ? /left out.*IN-20260310T090002/ : /own_entries/);
  if (!newerFirst) {
    // The owner corrects the entry, then identifies the replacement in the new preview.
    const id = dry.payload.needs_decision![0]!.journal_id!;
    for (const posting of second.ledger.get(id)!.postings!) posting.amount = 23;
    const fixed = tool("distributions", next(second));
    const question = (await fixed.run(corrected())).payload.needs_decision!.find(q => q.journal_id === id)!;
    const own_entries = [{ journal_id: id, question_id: question.question_id, books: ["IN-20260310T090003-INTEREST-EUR"] }];
    const { exec } = await fixed.book({ ...corrected(), own_entries });
    expect(exec.payload.duplicates_skipped).toBe(1);
    expect(fixed.created).toHaveLength(0);
  }
});

it.each([
  ["Dividend", "csv"],
  ["Dividend", "mcp"],
  ["Distribution", "mcp"],
  ["Interest", "csv"],
  ["Interest", "mcp"],
] as const)("%s moved across midnight stays under review beside a different same-day payment (%s)", async (kind, source) => {
  const original = twinIncome("2026-03-10T23:59:59Z", kind, "EUR", 10);
  const shifted = twinIncome("2026-03-11T00:00:01Z", kind, "EUR", 10);
  original.rows[0]![1] = shifted.rows[0]![1] = "IN-ABCDEFGHIJ";
  // The other payment is closer. With MCP we cannot even compare broker references.
  const other = twinIncome("2026-03-10T23:59:58Z", kind, "EUR", 12);
  const first = tool("distributions", start("fifo", 0));
  await first.book(shown("csv", [original], mar, "2026-04-10"));
  expect(first.created.map(j => j.postings![0]!.amount)).toEqual([10]);
  const later = tool("distributions", next(first));
  const { dry } = await later.book(shown(source, [other, shifted], mar, TODAY));
  expect(later.created).toHaveLength(0);
  const rows = dry.payload.needs_decision?.[0]?.rows;
  for (const time of ["20260310T235958", "20260311T000001"]) {
    expect(rows).toContainEqual(expect.objectContaining({ reference: expect.stringContaining(time) }));
  }
});

const daily = (date: string, second: number, amount: number) => twinIncome(`${date}T09:00:0${second}Z`, "Interest", "EUR", amount);
it.each([
  ["with a corrected time", [daily("2026-03-10", 3, 10)], 12],
  ["without its replacement", [], 12],
])("a vanished interest payment %s does not hold the ordinary interest of the next day", async (_name, twin, amount) => {
  const first = tool("distributions", start("fifo", 0));
  await first.book(shown("csv", [daily("2026-03-10", 2, 10)], mar, "2026-04-10"));
  const later = tool("distributions", next(first));
  await later.book(shown("mcp", [...twin, daily("2026-03-11", 1, amount)], mar, TODAY));
  expect(later.created.map(j => j.postings![0]!.amount)).toEqual([amount]);
});
it.each([10, 12])("interest of €%i on the original day cannot rule out a correction on the next day", async amount => {
  const first = tool("distributions", start("fifo", 0));
  await first.book(shown("csv", [daily("2026-03-10", 2, 10)], mar, "2026-04-10"));
  const later = tool("distributions", next(first));
  const { dry } = await later.book(shown("mcp", [daily("2026-03-10", 3, amount), daily("2026-03-11", 1, 10)], mar, TODAY));
  expect(later.created).toHaveLength(0);
  for (const time of ["20260310T090003", "20260311T090001"]) {
    expect(dry.payload.needs_decision?.[0]?.rows).toContainEqual(expect.objectContaining({ reference: expect.stringContaining(time) }));
  }
});
it("a corrected purchase is not booked beside the original when the next day has an order like the original", async () => {
  const buy = (date: string, quantity: number) => twinOrder(at(date), "Buy", "SAP", quantity, 5);
  const first = tool("trades", start("fifo", 0));
  await first.book({ ...shown("csv", [buy("2026-03-10", 1)], mar, "2026-04-10"), reporting_method: "efs_fair_value" });
  expect(first.created).toHaveLength(1);
  const later = tool("trades", next(first));
  await later.book({ ...shown("mcp", [buy("2026-03-10", 2), buy("2026-03-11", 1)], mar, TODAY), reporting_method: "efs_fair_value" });
  expect(later.created).toHaveLength(0);
});
it("an old export with unsettled last days does not reopen days that a newer reading completed", async () => {
  const first = tool("distributions", start("fifo", 0));
  await first.book(shown("mcp", [interest(3, 23)], mar, TODAY));
  const unsettled = tool("distributions", next(first));
  const { dry } = await unsettled.book(shown("csv", [interest(2, 17)], "2026-03-12", "2026-03-12"));
  expect(JSON.stringify(dry.payload.warnings)).toMatch(/1 row\(s\) in it were left out/);
  const older = tool("distributions", next(unsettled));
  await older.book(shown("csv", [interest(2, 17)], mar, "2026-04-10"));
  expect([...unsettled.created, ...older.created]).toHaveLength(0);
});
const near = (date: string) => twinDeposit(at(date), 61);
it.each([
  ["the same day", [interest(3, 23)], false],
  ["the days before and after", [near("2026-03-05"), near("2026-03-20")], false],
  ["the days before and after, then an unsettled clue", [near("2026-03-05"), near("2026-03-20")], true],
] as const)("an older export does not bring back a removed payment when a newer reading shows %s", async (_name, rows, pending) => {
  const first = tool("distributions", start("fifo", 0));
  await first.book(shown("mcp", [...rows], mar, TODAY));
  const short = pending ? tool("distributions", next(first)) : undefined;
  if (short) await short.book(shown("csv", [interest(2, 23)], "2026-03-12"));
  const before = first.created.length, older = tool("distributions", next(short ?? first));
  const { dry } = await older.book(shown("csv", [...rows, interest(2, 23)], mar, "2026-04-10"));
  expect(older.created).toHaveLength(0);
  expect(JSON.stringify(dry.payload.warnings)).toMatch(/1 row\(s\) in it were left out.*IN-20260310T090002-INTEREST-EUR/);
  // If Lightyear does show it, reading the period again through today books it.
  const fresh = tool("distributions", next(older));
  await fresh.book(shown("mcp", [...rows, interest(2, 23)], mar, TODAY));
  expect(before + fresh.created.length).toBe(rows.length === 1 ? 2 : 1);
  expect(fresh.created.map(j => j.postings![0]!.amount)).toEqual([23]);
});
it("an older export still adds a payment when newer readings only show later days", async () => {
  const first = tool("distributions", start("fifo", 0));
  await first.book(shown("mcp", [near("2026-03-20")], mar, TODAY));
  const older = tool("distributions", next(first));
  await older.book(shown("csv", [near("2026-03-20"), interest(2, 23)], mar, "2026-04-10"));
  expect(older.created.map(j => j.postings![0]!.amount)).toEqual([23]);
});

it("books two nearby payments once, including a new one in the overlap", async () => {
  const first = tool("distributions", start("fifo", 0));
  await first.book(shown("csv", [interest(2, 17)], mar, "2026-04-10"));
  expect(first.created).toHaveLength(1);
  const both = [interest(2, 17), interest(3, 23)];
  const second = tool("distributions", next(first));
  await second.book(shown("csv", both, "2026-04-05", "2026-04-15", "2026-03-05"));
  expect(second.created.map(j => j.postings![0]!.amount)).toEqual([23]);
  const reread = tool("distributions", next(second));
  const { dry } = await reread.book(shown("mcp", both, mar, TODAY));
  expect(reread.created).toHaveLength(0);
  expect(dry.payload.duplicates_skipped).toBe(2);
});

it.each(["changed", "missing"])("an intervening export cannot settle an undated CSV dispute (%s)", async scenario => {
  vi.setSystemTime(new Date("2026-06-15T12:00:00Z"));
  const save = async (books: Books, rows: Twin[], date?: string) => {
    const trades = tool("trades", books);
    await trades.book({ ...shown("csv", [...rows, twinDeposit(at("2026-03-29"), 61)], mar, date), reporting_method: "efs_fair_value" });
    return trades;
  };
  const original = [interest(2, 17)];
  const first = await save(start("fifo", 0), original, "2026-04-09");
  const dispute = await save(next(first), scenario === "changed" ? [interest(2, 23)] : []);
  const intervening = tool("distributions", next(dispute));
  const { dry } = await intervening.book(shown("csv", original, mar, "2026-05-07"));
  expect(intervening.created).toHaveLength(0);
  expect(JSON.stringify(dry.payload)).toMatch(/after 2026-06-15 with statement_exported_on/);
  vi.setSystemTime(new Date("2026-06-16T12:00:00Z"));
  const restored = tool("distributions", next(intervening));
  await restored.book(shown("csv", original, mar, "2026-06-16"));
  expect(restored.created.map(j => j.postings![0]!.amount)).toEqual([17]);
});

it("1: an older export does not book a payment again whose time Lightyear has corrected since", async () => {
  vi.setSystemTime(new Date("2026-04-20T12:00:00Z"));
  const income = tool("distributions", start("fifo", 0)), rows = [interest(1), twinOrder(at("2026-03-12"), "Buy", "SAP", 1, 5)];
  await income.book(shown("mcp", rows, mar, "2026-04-20"));
  expect(income.created).toHaveLength(1);
  const older = tool("distributions", next(income));
  const { dry } = await older.book(shown("csv", [interest(0), rows[1]!], mar, "2026-04-10"));
  expect(older.created, JSON.stringify(dry.payload)).toHaveLength(0);
  expect(JSON.stringify(dry.payload.warnings)).toMatch(/1 row\(s\) in it were left out.*IN-20260310T090000-INTEREST-EUR/);
  // Nothing else waits for the row of the older file.
  const trades = tool("trades", next(older));
  await trades.book({ ...shown("mcp", rows, mar, "2026-04-20"), reporting_method: "efs_fair_value" });
  expect(trades.created).toHaveLength(1);
});
it("1: an older export whose day nobody knows does not book the payment again either", async () => {
  vi.setSystemTime(new Date("2026-04-20T12:00:00Z"));
  const income = tool("distributions", start("fifo", 0));
  await income.book(shown("mcp", [interest(1)], mar, "2026-04-20"));
  const older = tool("distributions", next(income));
  await older.book(shown("csv", [interest(0)], "2026-04-10"));
  expect(older.created).toHaveLength(0);
});
it("1: no tool counts a payment twice when an older export shows it at the time before the correction", async () => {
  vi.setSystemTime(new Date("2026-04-20T12:00:00Z"));
  const dollars = (second: number) => { const row = twinIncome(`2026-03-10T09:00:0${second}Z`, "Interest", "USD", 10); row.rows[0]![1] = "IN-TESTUSD01"; return row; };
  const first = tool("distributions", start("fifo", 10_000));
  await first.book(shown("csv", [dollars(1)], mar, "2026-04-20"));
  // Both files have the same name, so the older one is written after the newer one was read.
  const older = shown("csv", [dollars(0)], mar, "2026-04-10");
  expect(first.created).toHaveLength(1);
  const opening = tool("revaluation", next(first)), ask = async (more = {}) => (await opening.run({ ...older, mode: "opening", as_of: mar, ...more })).payload;
  const payload = await ask();
  expect(payload).toMatchObject({ status: "would_store_opening", usd_amount: 110, not_booked_count: 0 });
  expect(JSON.stringify(payload.warnings)).toMatch(/1 row\(s\) in it were left out.*IN-20260310T090000-INTEREST-USD/);
  expect(await ask({ expected_usd_holding: 110 })).toMatchObject({ status: "would_store_opening", usd_amount: 110 });
  expect(await ask({ expected_usd_holding: 120 })).toMatchObject({ status: "review", review_reason: { code: "usd_pool_quantity_mismatch" } });
  expect((await opening.run({ ...older, mode: "revalue", as_of: mar, expected_usd_holding: 110 })).payload.status).toBe("would_create");
  for (const name of ["distributions", "trades"] as const) {
    const env = tool(name, next(first));
    await env.book({ ...older, ...(name === "trades" ? { reporting_method: "efs_fair_value" } : {}) });
    expect(env.created).toHaveLength(0);
  }
  // The parser lists what the file itself holds.
  const parsed = await tool("parse", next(first)).text({ ...older, statement_exported_on: undefined, broker_account: undefined, include_rows: true });
  expect(parsed).toContain("## Distributions (1)");
});

it.each([["shows another amount", [interest(0, 12)]], ["does not show the payment", []]])("2: a dispute stays when a CSV without its export day %s and an older export is read again", async (_name, corrected) => {
  const end = [twinDeposit(at("2026-04-20"), 5)], save = async (env: Books, args: Record<string, unknown>) => { const trades = tool("trades", env); await trades.book({ ...args, reporting_method: "efs_fair_value" }); return trades; };
  const first = await save(start("fifo", 0), shown("csv", [interest(0)], mar, "2026-04-10"));
  const second = await save(next(first), shown("csv", [...corrected, ...end], "2026-04-20"));
  const older = tool("distributions", next(second));
  const { dry } = await older.book(shown("csv", [interest(0)], "2026-04-02", "2026-04-11"));
  expect(older.created, JSON.stringify(dry.payload)).toHaveLength(0);
  // A newer reading that shows the first amount settles it.
  const later = tool("distributions", next(older));
  await later.book(shown("mcp", [interest(0), ...end], mar, TODAY));
  expect(later.created.map(j => j.postings![0]!.amount)).toEqual([10]);
});

it.each([["on the first day read", "2026-01-01", true], ["after the first day read", "2025-12-01", false]])("3: an INITIAL balance without a dimension %s counts as earlier history", async (_name, from, isEarlier) => {
  const jan = "2026-01-31", initial = { ...hand(8901, "2026-01-01", posting(1120, 800), posting(2910, -800)), operation_type: "INITIAL" };
  const env = tool("revaluation", start("fifo", null, [initial, { ...hand(8910, "2026-01-10", posting(1120, 500, 77), posting(1020, -500, 71)), operation_type: "TRANSACTION" }]));
  (await env.api.readonly.getAccounts()).find((account: { id: number }) => account.id === 1120)!.allows_dimensions = true;
  env.api.readonly.getAccountDimensions.mockResolvedValue([...await env.api.readonly.getAccountDimensions(), { accounts_id: 1120, id: 77, is_deleted: false, title_est: "Lightyear" }]);
  const ask = async (more = {}) => (await env.run({ ...shown("csv", [twinDeposit(at("2026-01-10"), 500)], jan, TODAY, from), broker_dimension_id: 77, mode: "opening", as_of: jan, ...more })).payload;
  const [open, given] = [await ask(), await ask({ expected_usd_holding: 1000 })];
  if (isEarlier) {
    expect(open).toMatchObject({ status: "review", review_reason: { code: "usd_pool_opening_day" } });
    expect(given).toMatchObject({ status: "would_store_opening", usd_amount: 1000 });
  } else {
    // The balance can belong to another broker on the same account. The whole history of this one is read.
    expect(open).toMatchObject({ status: "would_store_opening", usd_amount: 0 });
    expect(given).toMatchObject({ status: "review", review_reason: { code: "usd_pool_quantity_mismatch" } });
  }
});

// The exchange lies more than two months before the valuation, so the entry of the valuation cannot book it.
const january = "2026-01-05", paid = "2026-01-02";
it.each([["is there", {}, 850], ["was deleted", { is_deleted: true }, undefined], ["was changed", { postings: [posting(1120, 40), posting(8500, -40)] }, undefined]])("4: a valuation of version 0.64 whose entry %s", async (_name, change, carried) => {
  const pool_key = { lightyear_account: "TESTACCT1", broker_account: 1120, broker_dimension_id: null }, ts = (iso: string) => Date.parse(iso) / 1000;
  const journal = { ...hand(9001, mar, posting(1120, 50), posting(8500, -50)), document_number: "LY-FX:TESTACCT1:USD:" + mar, ...change } as Journal;
  const earlier = [{ record: "event", pool_key, ref: "CN-TESTFX1", ts: ts(at(january)), kind: "conversion_in", usd_cents: 100_000, eur_cents: 80_000, state: "committed", journal_id: null },
    { record: "checkpoint", pool_key, as_of: mar, ts: ts(mar + "T23:59:59Z"), kind: "revaluation", usd_cents: 100_000, eur_cents: 85_000, journal_id: 9001, fx_cents: 5000 }] as unknown as Books["earlier"];
  const deposit = { ...hand(8910, paid, posting(1120, 800), posting(1020, -800, 71)), operation_type: "TRANSACTION" };
  const env = tool("revaluation", { ...start("fifo", null, [deposit, journal]), earlier });
  const args = { ...shown("csv", [twinDeposit(at(paid), 800), twinConversion(at(january), "EUR", 800, 1000)], mar, TODAY, begin), mode: "opening", as_of: mar };
  const { payload } = await env.run({ ...args, dry_run: true });
  if (carried) return expect(payload).toMatchObject({ status: "would_store_opening", target_eur: carried, carrying_value_difference: 0 });
  expect(payload).toMatchObject({ status: "review" });
  expect(payload.plan_handle).toBeUndefined();
  expect(payload.review_reason).toMatchObject({ detail: expect.stringContaining("carrying_eur") });
  expect((await env.run({ ...args, carrying_eur: 800, dry_run: true })).payload).toMatchObject({ status: "would_store_opening", target_eur: 800 });
});

it.each([
  ["registered", false, 0], ["deleted", false, -40], ["corrected", false, 0],
  ["registered", true, 0], ["deleted", true, -40], ["corrected", true, 0],
] as const)("4: check the legacy valuation after all USD was converted back (%s, GBP cash: %s)", async (state, gbp, carrying) => {
  const pool_key = { lightyear_account: "TESTACCT1", broker_account: 1120, broker_dimension_id: null };
  const valued = "2026-01-30", sold = "2026-03-10", ref = "CN-TESTFX0001", ts = (iso: string) => Date.parse(iso) / 1000;
  const deposit = { ...hand(8910, paid, posting(1120, 960), posting(1020, -960, 71)), operation_type: "TRANSACTION" };
  const gain = { ...hand(9001, valued, posting(1120, 40), posting(8500, -40)), document_number: "LY-FX:TESTACCT1:USD:" + valued, is_deleted: state !== "registered" };
  const corrected = state === "corrected" ? [hand(9003, valued, posting(1120, 40), posting(8500, -40))] : [];
  const sale = { ...hand(9002, sold, posting(1120, 10), posting(8500, -10)), document_number: "LY:" + ref };
  const earlier: Books["earlier"] = [
    { record: "checkpoint", pool_key, as_of: january, ts: ts(january + "T23:59:59Z"), kind: "opening", usd_cents: 120_000, eur_cents: 96_000, journal_id: null, fx_cents: 0 },
    { record: "checkpoint", pool_key, as_of: valued, ts: ts(valued + "T23:59:59Z"), kind: "revaluation", usd_cents: 120_000, eur_cents: 100_000, journal_id: 9001, fx_cents: 4000 },
    { record: "event", pool_key, ref, ts: ts(at(sold)), kind: "conversion_out", effective_date: sold, usd_cents: -120_000, eur_cents: -100_000, state: "committed", journal_id: 9002, journal_broker_net_cents: 1000 },
  ];
  const env = tool("revaluation", { ...start("fifo", null, [deposit, gain, sale, ...corrected]), earlier });
  const back = twinConversion(at(sold), "USD", 1200, 1010);
  for (const row of back.rows) row[1] = ref;
  const extra = gbp ? [twinDeposit(at("2026-03-22"), 10, "GBP")] : [];
  const check = gbp ? { carrying_value_unavailable: { reason: "other_currency_cash" } } : { carrying_value_difference: 0 };
  const args = { ...shown("csv", [twinDeposit(at(paid), 1200, "USD"), back, ...extra], mar, TODAY, begin), mode: "opening", as_of: mar };
  const { payload } = await env.run(args);
  if (state === "registered" || state === "corrected" && !gbp)
    return expect(payload).toMatchObject({ status: "would_store_opening", usd_amount: 0, target_eur: 0, not_booked_count: 0, ...check });
  expect(payload).toMatchObject({ status: "review", review_reason: { detail: expect.stringContaining("carrying_eur") }, ...(gbp ? check : {}) });
  expect(payload.plan_handle).toBeUndefined();
  const { exec } = await env.book({ ...args, carrying_eur: carrying });
  expect(exec.payload).toMatchObject({ status: "opening_stored", usd_amount: 0, target_eur: carrying, ...check });
  expect(env.store.read().find(row => row.kind === "start")).toMatchObject({ usd_cents: 0, eur_cents: carrying * 100, basis: "owner" });
});

it("6: tax and fees booked on the recommended 8610 can both be checked", async () => {
  const check = async (cells: [fee: string, net: string, tax: string], ...lines: ReturnType<typeof posting>[]) => {
    const row = twinIncome(at(day), "Dividend", "EUR", 12);
    row.rows[0]![1] = "DD-TESTDIV001";
    row.rows[0]!.splice(10, 3, ...cells);
    const env = tool("revaluation", start("fifo", null, [{ ...hand(9001, day, ...lines), document_number: "LY:DD-TESTDIV001" }]));
    (await env.api.readonly.getAccounts()).find((account: { id: number }) => account.id === 8320)!.account_type_est = "Tulud";
    const { payload } = await env.run({ ...shown("csv", [row], mar, TODAY), mode: "opening", as_of: mar, expected_usd_holding: 0, not_booked_kind: "income", income_tax_account: 8610 });
    return payload.income_deduction_summary ?? payload;
  };
  expect(await check(["0", "10.00", "2.00"], posting(1120, 10), posting(8610, 2), posting(8320, -12))).toMatchObject({ checked: 1, matched_eur: 1 });
  expect(await check(["2.00", "10.00", "0"], posting(1120, 10), posting(8610, 2), posting(8320, -12))).toMatchObject({ checked: 1, matched_eur: 1 });
  // One account cannot tell tax from a fee.
  expect(await check(["1.00", "9.00", "2.00"], posting(1120, 9), posting(8610, 2), posting(8610, 1), posting(8320, -12))).toMatchObject({ checked: 1, matched_eur: 0, review: 1 });
});

it("7: a report shows no value for a trade that booking holds because the rate of its day is missing", async () => {
  const rows = [twinOrder(at(day), "Buy", "AMD", 1, 110), twinOrder(at("2026-03-14"), "Buy", "AMD", 1, 110)], books = { ...start("fifo", 50_000), fetch: ecb(day) };
  const args: Record<string, unknown> = { ...shown("csv", rows, mar, TODAY), broker_account: undefined, statement_exported_on: undefined };
  const parsed = await tool("parse", books).text({ ...args, include_rows: true });
  expect(parsed).toContain("no rate for this working day");
  // Saturday takes the rate of Friday, as in the books.
  expect(parsed).toMatch(/total_invested_eur"?: 88\b/);
  expect(parsed).not.toMatch(/eur_amount"?: 100\b/);
  const summary = await setupPoolTool<Record<string, unknown>>("lightyear_portfolio_summary", {}, { fetch: ecb(day) }).text({ file_path: args.file_path });
  expect(summary).toContain("no rate for this working day");
  expect(summary).not.toMatch(/: (?:100|188)\b/);
});
