import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { files, forgetBooks, input, start, TODAY, tool, type Books, type Part, type Payload } from "../__fixtures__/lightyear-books.js";
import { twinConversion, twinDeposit, twinIncome, twinOrder, type Twin } from "../__fixtures__/lightyear-twin.js";
import { withDigest } from "../lightyear/numbers.js";
import type { Journal } from "../types/api.js";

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

const march = "2026-03-31", april = "2026-04-30", june = "2026-06-30";
const csv: Part = { source: "csv", from: "2026-02-15", through: march };
const mcp: Part = { source: "mcp", from: "2026-03-01", through: march };
const at = (day: string) => "2026-" + day + "T09:00:00Z";
const sign = { complete_statement_confirmed: true, balances_and_fees_reconciled: true, reconciliation_id: "TEST" };
const basis = { cost_basis: { ...sign, method: "fifo", as_of: "2026-02-28", lots: [] } };
const posting = (accounts_id: number, net: number) => ({ accounts_id, amount: Math.abs(net), type: net > 0 ? "D" : "C" });
const hand = (effective_date: string, lines: Record<number, number>, id = 8901): Journal => ({ id, effective_date, registered: true, is_deleted: false, document_number: "K-" + id, operation_type: "ENTRY",
  postings: Object.entries(lines).map(([id, net]) => posting(Number(id), net)) } as unknown as Journal);
const answer = (dry: Payload, journal_id: number, ...books: string[]) => {
  const q = dry.needs_decision?.find(q => q.journal_id === journal_id);
  expect(q, JSON.stringify(dry)).toBeDefined();
  for (const key of books) expect(q?.rows, JSON.stringify(dry)).toContainEqual(expect.objectContaining({ reference: expect.stringContaining(key) }));
  return { journal_id, question_id: q!.question_id, books };
};
async function call(before: Books, rows: Twin[], part = mcp, args = {}, name: "trades" | "distributions" | "revaluation" = "trades") {
  const env = tool(name, before);
  for (const account of await env.api.readonly.getAccounts()) account.account_type_est = account.id < 2000 ? "Varad" : "Tulud";
  const { dry, exec } = await env.book({ ...input(part, [], rows), ...(name === "trades" ? { reporting_method: "efs_fair_value" } : {}), ...args });
  return { ...before, env, dry: dry.payload, exec: exec.payload, text: JSON.stringify([dry.payload, exec.payload]) };
}
const income = (before: Books, rows: Twin[], part = csv, args = {}) => call(before, rows, part, args, "distributions");
const created = (result: Awaited<ReturnType<typeof call>>, ...lines: ReturnType<typeof posting>[]) => {
  expect(result.env.created, result.text).toHaveLength(1);
  expect(result.env.created[0]!.postings).toHaveLength(lines.length);
  expect(result.env.created[0]!.postings).toEqual(expect.arrayContaining(lines));
};

it("c1 an assigned purchase stays visible when its credit moves off the broker account", async () => {
  const rows = [twinOrder(at("03-03"), "Buy", "SAP", 1, 100)], j = hand(march, { 1550: 100, 1120: -100 });
  const ask = await call(start("fifo", 0, [j]), rows, csv, basis);
  const saved = await call(ask, rows, csv, { ...basis, own_entries: [answer(ask.dry, 8901, "OR-20260303T090000-BUY-EUR-SAP-1")] });
  expect(saved.exec.cost_basis?.closing_lots).toMatchObject([{ carrying_cents: 10000 }]);
  Object.assign(saved.env.ledger.get(8901)!.postings!.find(p => p.accounts_id === 1120)!, { accounts_id: 1020, accounts_dimensions_id: 71 });
  const held = await call(saved, rows);
  expect(held.env.created, held.text).toEqual([]);
  expect(held.dry.needs_decision).toMatchObject([{ journal_id: 8901 }]);
  held.env.ledger.set(8901, j);
  expect((await call(held, rows)).dry.duplicates_skipped).toBe(1);
});

it("c5 a movement booked within read_from but dated earlier holds April spending until booked", async () => {
  const buy = (day: string) => twinOrder(at(day), "Buy", "AMD", 1, 100);
  const first = await call(start("fifo", 20000), [buy("03-03")], { ...csv, readTo: "2026-04-07" }, basis);
  created(first, posting(1550, 80), posting(1120, -90), posting(8500, 10));
  const rows = [twinIncome(at("03-17"), "Interest", "USD", 25, 0, at("04-08")), buy("04-14")];
  const period = { ...mcp, from: "2026-04-01", through: april, readFrom: "2026-03-18" };
  const held = await call(first, rows, period);
  expect(held.env.created, held.text).toEqual([]);
  expect(held.text).toContain("20260317");
  const booked = await income(held, [buy("03-03"), ...rows], mcp);
  created(booked, posting(1120, 20), posting(8400, -20));
  created(await call(booked, rows, period), posting(1550, 80), posting(1120, -88), posting(8500, 8));
});

it.each([[mcp, mcp], [csv, mcp], [mcp, csv]])("a4 a corrected quantity cannot be booked again (%#)", async (from, to) => {
  const first = await call(start("fifo", 0), [twinOrder(at("03-10"), "Buy", "SAP", 1, 151)], from);
  created(first, posting(1550, 151), posting(1120, -151));
  const rows = [twinOrder(at("03-10"), "Buy", "SAP", 1.01, 150)];
  const held = await call(first, rows, to);
  expect(held.env.created, held.text).toEqual([]);
  expect(held.text).toMatch(/confirm.*start|own_entries/i);
  const entry = held.env.ledger.get(9001)!;
  for (const posting of entry.postings!) posting.amount = 151.50;
  held.env.ledger.set(8901, hand("2026-03-02", { 1120: 200, 1020: -200 }));
  rows.unshift(twinDeposit(at("03-02"), 200));
  const confirmed = await call(held, rows, to, { mode: "opening", as_of: march, expected_usd_holding: 0 }, "revaluation");
  expect(confirmed.dry.carrying_value_difference, confirmed.text).toBe(0);
  expect(confirmed.exec.status, confirmed.text).toBe("opening_stored");
  const after = await call(confirmed, [...rows, twinOrder(at("04-10"), "Buy", "SAP", 1, 155)], { ...to, through: april });
  created(after, posting(1550, 155), posting(1120, -155));
});

it("a4 identifying a single corrected MCP purchase replaces the old lot", async () => {
  const first = await call(start("fifo", 0), [twinOrder(at("03-10"), "Buy", "SAP", 1, 151)], mcp, basis);
  const rows = [twinOrder(at("03-10"), "Buy", "SAP", 1.01, 150)];
  for (const posting of first.env.ledger.get(9001)!.postings!) posting.amount = 151.50;
  const ask = await call(first, rows);
  expect(ask.env.created).toEqual([]);
  const corrected = await call(ask, rows, mcp, { own_entries: [answer(ask.dry, 9001, "OR-20260310T090000-BUY-EUR-SAP-1.01")] });
  expect(corrected.exec.cost_basis?.closing_lots, corrected.text).toMatchObject([{ carrying_cents: 15150, quantity: "1.01" }]);
  rows.push(twinOrder(at("04-10"), "Sell", "SAP", 1.01, 160));
  const sold = await call(corrected, rows, { ...mcp, through: april });
  created(sold, posting(1120, 161.60), posting(1550, -151.50), posting(8330, -10.10));
  const restored = await call(sold, [...rows, twinOrder(at("03-10"), "Buy", "SAP", 1, 151)], { ...mcp, through: april });
  expect(restored.env.created, restored.text).toEqual([]);
  expect(restored.dry.needs_decision).toMatchObject([{ journal_id: 9001 }]);
});

it("c5 a movement before the opening overlap that settles after the start requires reconfirmation", async () => {
  const rows = [twinIncome(at("02-01"), "Interest", "USD", 25, 0, at("03-10")), twinOrder(at("03-14"), "Buy", "AMD", 1, 100)];
  const held = await call(start("fifo", 10000), rows);
  expect(held.env.created, held.text).toEqual([]);
  expect(held.text).toMatch(/confirm.*start/i);
  const opened = await call(held, rows, mcp, { mode: "opening", as_of: "2026-02-28", expected_usd_holding: 125, carrying_eur: 110 }, "revaluation");
  expect(opened.exec.status, opened.text).toBe("opening_stored");
  created(await call(opened, rows), posting(1550, 80), posting(1120, -88), posting(8500, 8));
});

it.each([csv, mcp])("b4 direct USD deposits expose later hand valuations (%#)", async source => {
  const begin = start("fifo", 0, [hand("2026-03-02", { 1120: 90, 1020: -90 }), hand("2026-05-31", { 8500: 10, 1120: -10 }, 8902)]);
  const run = (b: Books, args = {}) => call(b, [twinDeposit(at("03-02"), 100, "USD")], { ...source, through: june }, { as_of: june, expected_usd_holding: 100, ...args }, "revaluation");
  const ask = await run(begin);
  const done = await run(ask, { own_entries: [answer(ask.dry, 8901, "DT-20260302T090000-DEPOSIT-USD"), answer(ask.dry, 8902, "FX:2026-05-31")] });
  expect(done.env.created, done.text).toEqual([]);
  expect(done.exec).toMatchObject({ status: "checkpoint_recorded", carrying_eur: 80 });
});

it("b7 an LY reference at the start matching the next day's MCP interest needs an answer", async () => {
  const journal = { ...hand(march, { 1120: 8, 8400: -8 }), document_number: "LY:IN-1234567" };
  const rows = [twinIncome(at("04-01"), "Interest", "EUR", 8)];
  const opened = await call(start("fifo", null, [journal]), rows, mcp, { mode: "opening", as_of: march, expected_usd_holding: 0, carrying_eur: 0 }, "revaluation");
  const window = { ...mcp, through: april };
  const ask = await income(opened, rows, window);
  expect(ask.env.created, ask.text).toEqual([]);
  const done = await income(ask, rows, window, { own_entries: [answer(ask.dry, 8901, "IN-20260401T090000-INTEREST-EUR")] });
  expect(done.dry.duplicates_skipped).toBe(1);
});

it("r3 a different broker's conversion cannot cover this one", async () => {
  const j = hand("2026-03-16", { 1121: -.32, 8335: .32 });
  j.document_number = withDigest("LY:CN-20260316T132000-CONVERSION-EUR-USD", j.effective_date, j.postings!, id => id < 2000);
  const done = await call(start("fifo", 0, [j]), [twinConversion("2026-03-16T13:20:00Z", "EUR", 90.32, 100, .32)]);
  created(done, posting(8335, .32), posting(1120, -.32));
});

it.each([0, 2])("r1 c6 a copy assigned to a dividend stays assigned after deletion (tax %i)", async tax => {
  const rows = [twinIncome(at("03-16"), "Interest", "EUR", 10 - tax)];
  const first = await income(start("fifo", 0), rows);
  const original = first.env.ledger.get(9001)!;
  const amounts: Record<number, number> = { 1120: 10 - tax, 8320: -10 };
  if (tax) amounts[8610] = tax;
  first.env.ledger.set(9010, { ...hand("2026-03-16", amounts, 9010), document_number: original.document_number });
  rows.push(twinIncome("2026-03-16T11:00:00Z", "Dividend", "EUR", 10, tax));
  const ask = await income(first, rows);
  const saved = await income(ask, rows, csv, { own_entries: [answer(ask.dry, 9010, "IN-20260316T110000-DIVIDEND-EUR-SAP")] });
  expect(saved.dry.duplicates_skipped).toBe(2);
  saved.env.ledger.delete(9001);
  const held = await income(saved, rows);
  expect(held.env.created, held.text).toEqual([]);
  expect(held.text).toMatch(/renumber|change.*number/i);
  held.env.ledger.get(9010)!.document_number = "K-91";
  created(await income(held, rows), posting(1120, 10 - tax), posting(8400, tax - 10));
});

it.each([true, false])("r2 renamed conversion with zero broker net is held (monthly %s)", async monthly => {
  const args = monthly ? { monthly_mixed: { ...sign, month: "2026-03" } } : {};
  const rows = [twinConversion(at("03-16"), "USD", 100, 90, .35)];
  const first = await call(start("fifo", 10000), rows, csv, args);
  created(first, posting(8335, .32), posting(8500, -.32));
  first.env.ledger.get(9001)!.document_number = "K-51";
  const held = await call(first, rows, csv, args);
  expect(held.env.created, held.text).toEqual([]);
  const ask = await income(held, rows);
  const saved = await income(ask, rows, csv, { own_entries: [answer(ask.dry, 9001, "CN-20260316T090000-CONVERSION-USD-EUR")] });
  expect((await call(saved, rows, csv, args)).dry.duplicates_skipped).toBe(1);
});

it("c7 withdrawn then returned dividend retains both tax amounts for comparison", async () => {
  const dividend = (n: number) => twinIncome(at("03-10"), "Dividend", "EUR", n, n - 9);
  const interest = [twinIncome(at("03-11"), "Interest", "EUR", 1)];
  const first = await income(start("fifo", 0), [dividend(10), ...interest]);
  interest.push(twinIncome(at("04-13"), "Interest", "EUR", 2));
  const changed = await income(first, [dividend(12), ...interest], { ...csv, through: april });
  created(changed, posting(1120, 2), posting(8400, -2));
  interest.push(twinIncome(at("05-14"), "Interest", "EUR", 3));
  const gone = await income(changed, interest, { ...csv, through: june });
  created(gone, posting(1120, 3), posting(8400, -3));
  const back = await income(gone, [dividend(12), ...interest], { ...csv, through: june });
  expect(back.text).toMatch(/tax 1.*tax 3/);
  expect(back.env.created).toEqual([]);
});

it("a minor: a fully withheld dividend is already booked without a broker posting", async () => {
  const rows = [twinIncome(at("03-05"), "Dividend", "EUR", .01, .01)];
  const first = await income(start("fifo", 0), rows);
  created(first, posting(8610, .01), posting(8320, -.01));
  expect((await income(first, rows)).dry.duplicates_skipped).toBe(1);
});

it("a minor: a pre-start journal without candidates stays silent", async () => {
  const first = start("fifo", 0, [hand("2026-02-28", { 1120: 8, 8400: -8 })]);
  const done = await call(first, [twinOrder(at("03-10"), "Buy", "SAP", 1, 150)]);
  expect(done.dry.needs_decision).toBeUndefined();
  created(done, posting(1550, 150), posting(1120, -150));
});

it("a minor: a later first USD conversion does not reopen an earlier interest", async () => {
  const first = start("fifo", 0, [hand("2026-03-02", { 1120: 5, 8400: -5 }, 8902)]);
  const rows = [twinIncome(at("03-02"), "Interest", "EUR", 5)];
  const ask = await income(first, rows);
  const saved = await income(ask, rows, csv, { own_entries: [answer(ask.dry, 8902, "IN-20260302T090000-INTEREST-EUR")] });
  rows.push(twinConversion(at("05-12"), "EUR", 80, 100), twinOrder(at("05-14"), "Buy", "AMD", 1, 100));
  const done = await call(saved, rows, { ...csv, through: june });
  expect(done.dry.needs_decision).toBeUndefined();
  created(done, posting(1550, 80), posting(1120, -80));
});
