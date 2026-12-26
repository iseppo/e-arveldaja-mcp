import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { files, forgetBooks, input, start, TODAY, tool, type Payload } from "../__fixtures__/lightyear-books.js";
import { twinDeposit, twinIncome, twinOrder } from "../__fixtures__/lightyear-twin.js";
import { at, basis, hand, mar, posting, reading } from "../__fixtures__/lightyear-property-history.js";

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

const identify = (dry: Payload, journal_id: number, ...books: string[]) => {
  const q = dry.needs_decision?.find(q => q.journal_id === journal_id);
  expect(q, JSON.stringify(dry)).toBeDefined();
  for (const key of books) expect(q?.rows?.some(row => row.reference.includes(key))).toBe(true);
  return { journal_id, question_id: q!.question_id, books };
};

it.each(["before", "after", "year end", "later"])("V3 a1 b1 accrued interest %s", async mode => {
  const year = mode === "year end", first = year ? "2025-12-01" : "2026-02-19", day = year ? "2025-12-31" : basis.as_of;
  const paid = year ? "2026-01-02" : mode === "later" ? "2026-03-20" : "2026-03-02";
  const amount = year ? 100 : 50, cash = year ? 40000 : 100000;
  const deposit = { ...hand(8901, first, posting(1120, cash), posting(1020, -cash, 71)), operation_type: "TRANSACTION" };
  const entry = { ...hand(9991, day, posting(1390, amount), posting(8400, -amount)), title: "Lightyear interest" };
  const base = start("fifo", null, mode === "after" ? [deposit] : [deposit, entry]), opening = tool("revaluation", base);
  const rows = [twinDeposit(at(first), cash), twinIncome(at(paid), "Interest", "EUR", amount)];
  const csv = input({ source: "csv", from: year ? first : "2026-02-15", through: year ? "2026-01-31" : day }, [], year ? rows : rows.slice(0, 1));
  const saved = await opening.book({ ...csv, mode: "opening", as_of: day, expected_usd_holding: 0, carrying_eur: 0 });
  expect(saved.exec.payload.status, JSON.stringify(saved)).toBe("opening_stored");
  expect(saved.exec.payload.carrying_value_difference).toBe(0);
  opening.ledger.set(9991, entry);
  const env = tool("distributions", { ...base, env: opening }), data = year ? csv : reading(rows, mar);
  const dry = (await env.book(data)).dry.payload;
  expect(env.created).toEqual([]);
  const key = "IN-" + paid.replaceAll("-", "") + "T090000-INTEREST-EUR";
  const accrual = identify(dry, 9991, key);
  const held = await env.run({ ...data, dry_run: true, own_entries: [accrual] });
  expect(JSON.stringify(held.payload)).toMatch(/receivable/i);
  expect(held.payload).toMatchObject({ review_required: 1, new_entries: 0 });
  env.ledger.set(9992, { ...hand(9992, paid, posting(1120, amount), posting(1390, -amount)), title: "Lightyear receipt" });
  const next = (await env.run({ ...data, dry_run: true })).payload;
  const done = await env.book({ ...data, own_entries: [identify(next, 9991, key), identify(next, 9992, key)] });
  expect(done.exec.payload.duplicates_skipped, JSON.stringify(done)).toBe(1);
  expect((await env.book(data)).dry.payload.duplicates_skipped).toBe(1);
  expect(env.created).toEqual([]);
});

it.each([1550, 1552, 8331, 8401])("V3 V6 a rare1/2 b rare2 c3/4 direct bank account %i", async id => {
  const buy = id < 2000, amount = id === 1552 ? 150 : 100, day = "2026-03-02";
  const entry = { ...hand(8901, id === 1550 ? "2026-02-27" : day, posting(id, buy ? amount : -amount), posting(1020, buy ? -amount : amount, 71)), title: "Lightyear SAP" };
  const base = start("fifo", 0, [entry]), env = tool(buy ? "trades" : "distributions", base);
  const chart = await env.api.readonly.getAccounts();
  for (const a of chart) a.account_type_est = a.id < 2000 ? "Varad" : "Tulud";
  if (id !== 1550) chart.push({ ...chart.find((a: {id:number}) => a.id === (buy ? 1550 : 8400)), id, code: String(id), name_est: buy ? "Aktsiad" : "Dividenditulu" });
  const rows = [twinDeposit(at(day), buy ? amount : -amount), buy ? twinOrder(at(day), "Buy", "SAP", 1, amount) : twinIncome(at(day), id === 8331 ? "Dividend" : "Interest", "EUR", amount)];
  const args = { ...reading(rows, mar), ...buy ? { cost_basis: basis, investment_account: id, reporting_method: "efs_fair_value" } : id === 8331 ? { income_account: id } : { interest_account: id } };
  const dry = (await env.book(args)).dry.payload;
  expect(env.created).toEqual([]);
  const keys = buy ? ["DT-20260302T090000-DEPOSIT-EUR", "OR-20260302T090000-BUY-EUR-SAP-1"] :
    ["WL-20260302T090000-WITHDRAWAL-EUR", "IN-20260302T090000-" + (id === 8331 ? "DIVIDEND-EUR-SAP" : "INTEREST-EUR")];
  const done = await env.book({ ...args, own_entries: [identify(dry, 8901, ...keys)] });
  expect(done.dry.payload.duplicates_skipped, JSON.stringify(done)).toBe(1);
  expect(env.created).toEqual([]);
});

it("b rare3 a hand LY number at the start matches CSV interest", async () => {
  const interest = { ...hand(8910, mar, posting(1120, 100), posting(8400, -100)), document_number: "LY:IN-1234567", title: "Lightyear March interest" };
  const base = start("fifo", null, [interest]), opening = tool("revaluation", base);
  const rows = [twinIncome(at("2026-04-01"), "Interest", "EUR", 100)];
  const data = reading(rows, "2026-04-30", "csv");
  expect((await opening.book({ ...data, mode: "opening", as_of: mar, carrying_eur: 0, expected_usd_holding: 0 })).exec.payload.status).toBe("opening_stored");
  const env = tool("distributions", { ...base, env: opening });
  const held = await env.book(data);
  expect(env.created).toEqual([]);
  const done = await env.book({ ...data, own_entries: [identify(held.dry.payload, 8910, "IN-20260401T090000-INTEREST-EUR")] });
  expect(done.dry.payload.duplicates_skipped).toBe(1);
  expect(env.created).toEqual([]);
});

it("a b minor an unrelated draft can be excluded after the purchase was booked", async () => {
  const rows = [twinOrder(at("2026-03-06"), "Buy", "SAP", 1, 100)];
  const base = start("fifo", 10000), trades = tool("trades", base);
  const data = reading(rows, mar);
  await trades.book({ ...data, cost_basis: basis, reporting_method: "efs_fair_value" });
  expect(trades.created).toHaveLength(1);
  for (const j of trades.ledger.values()) j.registered = true;
  const env = tool("revaluation", { ...base, env: trades });
  env.ledger.set(8902, { ...hand(8902, "2026-03-07", posting(1550, 420), posting(1020, -420, 71)), title: "SAP", registered: false });
  const args = { ...data, mode: "revalue", expected_usd_holding: 100, as_of: mar };
  const held = await env.run({ ...args, dry_run: true });
  const done = await env.book({ ...args, own_entries: [identify(held.payload, 8902)] });
  expect(env.created[0]?.postings, JSON.stringify(done)).toEqual(expect.arrayContaining([posting(1120, -10), posting(8500, 10)]));
});
