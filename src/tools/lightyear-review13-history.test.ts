import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { files, forgetBooks, input, start, TODAY, tool, type Books, type Part, type Payload } from "../__fixtures__/lightyear-books.js";
import { twinDeposit, twinIncome, twinOrder, type Twin } from "../__fixtures__/lightyear-twin.js";
import { poolOpening } from "../__fixtures__/lightyear-pool-harness.js";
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

const march = "2026-03-31", april = "2026-04-30";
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

const next = { ...mcp, through: april };
const amd = (day: string, cost: number, fee = 0) => twinOrder(at(day), "Buy", "AMD", 1, cost, fee);
const one = "IN-20260316T090000-DIVIDEND-USD-AMD", two = "IN-20260319T090000-DIVIDEND-USD-AMD";
const waits = (result: Awaited<ReturnType<typeof call>>) => {
  expect(result.env.created, result.text).toEqual([]);
  expect(result.text).toMatch(/restore|confirm.*start|missing/i);
};

it("a2: re-answering a principal cannot hide a deleted fee", async () => {
  const rows = [amd("03-30", 100, 1)], key = "OR-20260330T090000-BUY-USD-AMD-1";
  const fee = hand(march, { 1120: -.90, 8335: .90 }, 8902);
  const ask = await call(start("fifo", 20100, [hand("2026-03-30", { 1120: -90, 1550: 90 }), fee]), rows, csv, basis);
  const saved = await call(ask, rows, csv, { ...basis, own_entries: [answer(ask.dry, 8901, key), answer(ask.dry, 8902, key)] });
  saved.env.ledger.delete(8902);
  rows.push(twinIncome(at("04-01"), "Interest", "EUR", 2), amd("04-15", 100));
  const later = { ...next, from: "2026-04-01", readFrom: "2026-03-18" };
  const more = await income(saved, rows, later);
  const after = await income(more, rows, later, { own_entries: [answer(more.dry, 8901, key)] });
  const held = await call(after, rows, later);
  waits(held);
  expect(held.text).toContain("8902");
  held.env.ledger.set(8902, fee);
  const restored = await call(held, rows, later);
  const again = restored.dry.needs_decision?.some(q => q.journal_id === 8902)
    ? await call(restored, rows, later, { own_entries: [answer(restored.dry, 8902, key)] }) : restored;
  created(again, posting(1550, 80), posting(8500, 10), posting(1120, -90));
});

it("T4: changing the fee still requires the group total after confirming the same assignment", async () => {
  const rows = [amd("03-30", 100, 1)], key = "OR-20260330T090000-BUY-USD-AMD-1";
  const fee = hand(march, { 1120: -.90, 8335: .90 }, 8902);
  const ask = await call(start("fifo", 20100, [hand("2026-03-30", { 1120: -90, 1550: 90 }), fee]), rows, csv, basis);
  const saved = await call(ask, rows, csv, { ...basis, own_entries: [answer(ask.dry, 8901, key), answer(ask.dry, 8902, key)] });
  saved.env.ledger.set(8902, hand(march, { 1120: -.80, 8335: .80 }, 8902));
  const changed = await income(saved, rows);
  const after = await income(changed, rows, csv, { own_entries: [answer(changed.dry, 8902, key)] });
  rows.push(amd("04-15", 100));
  const held = await call(after, rows, next);
  waits(held);
  expect(held.text).toContain("8902");
  held.env.ledger.set(8902, fee);
  const restored = await call(held, rows, next);
  const fixed = await call(restored, rows, next, { own_entries: [answer(restored.dry, 8902, key)] });
  created(fixed, posting(1550, 80), posting(8500, 10), posting(1120, -90));
});

it("a2: losing gross income leaves a withholding-only dividend incomplete", async () => {
  const rows = [twinIncome(at("03-16"), "Dividend", "USD", 25, 5), twinIncome(at("03-19"), "Dividend", "USD", 25)];
  const gross = hand(march, { 1120: 40, 8320: -40 });
  const ask = await income(start("fifo", 10000, [gross, hand(march, { 1120: -4, 8610: 4 }, 8902)]), rows);
  const saved = await income(ask, rows, csv, { own_entries: [answer(ask.dry, 8901, one, two), answer(ask.dry, 8902, one)] });
  saved.env.ledger.set(8901, hand(march, { 1120: 20, 8320: -20 }));
  const changed = await income(saved, rows);
  const after = await income(changed, rows, csv, { own_entries: [answer(changed.dry, 8901, two)] });
  rows.push(amd("04-10", 145));
  const held = await call(after, rows, next);
  waits(held);
  held.env.ledger.set(8901, gross);
  const fixed = await income(held, rows, next);
  const again = await income(fixed, rows, next, { own_entries: [answer(fixed.dry, 8901, one, two), answer(fixed.dry, 8902, one)] });
  created(await call(again, rows, next), posting(1550, 116), posting(8500, 10), posting(1120, -126));
});

it("c rare: reducing a shared fee reopens the other purchase", async () => {
  const jan = "2026-01-31", period = { ...csv, from: "2025-12-15", through: jan };
  const first = "OR-20260105T090000-BUY-USD-AMD-1", second = "OR-20260106T090000-BUY-USD-MSFT-1";
  const rows = [amd("01-05", 100, 1), twinOrder(at("01-06"), "Buy", "MSFT", 1, 100, 1)];
  const fee = hand(jan, { 8335: 1.6, 1120: -1.6 }, 8883);
  const startDay = "2025-12-31", opening = { cost_basis: { ...basis.cost_basis, as_of: startDay } };
  const books = { ...start("fifo", 30000, [hand(jan, { 1550: 80, 1120: -80 }, 8881), hand(jan, { 1550: 80, 1120: -80 }, 8882), fee]), opening: poolOpening(30000, 24000, "1.25", startDay) };
  const ask = await call(books, rows, period, opening);
  const saved = await call(ask, rows, period, { ...opening, own_entries: [answer(ask.dry, 8881, first), answer(ask.dry, 8882, second), answer(ask.dry, 8883, first, second)] });
  saved.env.ledger.set(8883, hand(jan, { 8335: .8, 1120: -.8 }, 8883));
  const changed = await call(saved, rows, period);
  const after = await call(changed, rows, period, { own_entries: [answer(changed.dry, 8883, first)] });
  expect(after.dry.needs_decision).toContainEqual(expect.objectContaining({ journal_id: 8882 }));
  rows.push(amd("04-08", 98));
  const window = { ...mcp, from: "2026-04-01", readFrom: "2026-01-18", through: april };
  const held = await call(after, rows, window);
  waits(held);
  held.env.ledger.set(8883, fee);
  const check = await call(held, rows, window);
  const corrected = await call(check, rows, window, { own_entries: [answer(check.dry, 8883, first, second), answer(check.dry, 8882, second)] });
  created(corrected, posting(1550, 78.40), posting(1120, -78.40));
});

it("a rare3: withdrawing a valuation does not withdraw evidence of withholding", async () => {
  const rows = [twinIncome(at("03-16"), "Dividend", "USD", 25, 5)];
  const ask = await income(start("fifo", 10000, [hand(march, { 1120: -14, 8610: 4, 8500: 10 }), hand(march, { 1120: 20, 8320: -20 }, 8902)]), rows);
  const saved = await income(ask, rows, csv, { own_entries: [answer(ask.dry, 8901, one, "FX:" + march), answer(ask.dry, 8902, one)] });
  saved.env.ledger.delete(8901);
  const env = tool("revaluation", saved);
  expect((await env.book({ mode: "drop", as_of: march })).exec.payload.status).toBe("dropped");
  rows.push(amd("04-10", 120));
  const held = await call({ ...saved, env }, rows, next);
  waits(held);
  held.env.ledger.set(8903, hand(march, { 1120: -4, 8610: 4 }, 8903));
  const fix = await income(held, rows, next);
  const restored = await income(fix, rows, next, { own_entries: [answer(fix.dry, 8903, one), answer(fix.dry, 8902, one)] });
  created(await call(restored, rows, next), posting(1550, 96), posting(8500, 10), posting(1120, -106));
});

it.each(["2026-03-10T09:00:01Z", at("03-11")])("a4 corrected order time %s", async time => {
  const order = (when: string) => twinOrder(when, "Buy", "SAP", 1, 151);
  const first = await call(start("fifo", 0), [order(at("03-10"))], mcp, basis);
  created(first, posting(1550, 151), posting(1120, -151));
  const rows = [order(time)], held = await call(first, rows);
  expect(held.env.created, held.text).toEqual([]);
  const key = "OR-" + time.replace(/[-:Z]/g, "") + "-BUY-EUR-SAP-1";
  const saved = await call(held, rows, mcp, { own_entries: [answer(held.dry, 9001, key)] });
  expect(saved.exec.cost_basis?.closing_lots, saved.text).toMatchObject([{ carrying_cents: 15100, quantity: "1" }]);
  created(await call(saved, [...rows, twinOrder(at("04-10"), "Sell", "SAP", 1, 160)], next), posting(1120, 160), posting(1550, -151), posting(8330, -9));
});

it.each(["first", "last", "monthly", "later"])("T6: an earlier matching order is not a replacement (%s)", async mode => {
  const order = (clock: string) => twinOrder("2026-03-10T" + clock + ":00Z", "Buy", "SAP", 1, 100);
  const [before, after] = mode === "last" ? ["10:00", "10:01"] : ["09:00", "09:01"];
  const other = before === "10:00" ? "09:00" : "10:00";
  const key = (clock: string) => "OR-20260310T" + clock.replace(":", "") + "00-BUY-EUR-SAP-1";
  const first = mode === "monthly"
    ? await call(start("fifo", 0), [order(before), order(other)], { ...mcp, month: "2026-03" }, { ...basis, monthly_mixed: { ...sign, month: "2026-03" } })
    : await call(start("fifo", 0), [order(before), order(other)], mcp, basis);
  const id = mode === "monthly" ? 9001 : [...first.env.ledger.values()].find(j => j.document_number?.includes(key(before)))!.id!;
  const known = [order(other)];
  if (mode === "later") known.push(twinIncome(at("03-30"), "Interest", "EUR", 3));
  const prior = mode === "later" ? await income(first, known, mcp) : first;
  if (mode === "later") created(prior, posting(1120, 3), posting(8400, -3));
  const rows = [...known, order(after)];
  const held = await call(prior, rows);
  expect(held.env.created, held.text).toEqual([]);
  expect(held.dry.needs_decision?.map(q => q.journal_id)).toEqual([id]);
  const books = mode === "monthly" ? [key(after), key(other)] : [key(after)];
  let saved = await call(held, rows, mcp, { own_entries: [answer(held.dry, id, ...books)] });
  if (mode === "monthly") {
    expect(saved.text).toMatch(/confirm.*lots/i);
    const lots = books.map(reference => ({ isin: "DE0007164600", acquired_on: "2026-03-10", reference, quantity: "1", carrying_cents: 10000 }));
    saved = await call(saved, rows, mcp, { cost_basis: { ...basis.cost_basis, as_of: march, lots } });
  }
  expect(saved.exec.cost_basis?.closing_lots, saved.text).toMatchObject([{ carrying_cents: 10000 }, { carrying_cents: 10000 }]);
  created(await call(saved, [...rows, twinOrder(at("04-10"), "Sell", "SAP", 2, 110)], next), posting(1120, 220), posting(1550, -200), posting(8330, -20));
});

it.each([true, false])("a4 / minor2: corrected payment time (%s) or tax with unchanged cash needs a question", async time => {
  const first = await income(start("fifo", 0), [twinIncome(at("03-10"), "Dividend", "EUR", 10, 1)], mcp);
  const rows = [time ? twinIncome("2026-03-10T09:00:01Z", "Dividend", "EUR", 10, 1) : twinIncome(at("03-10"), "Dividend", "EUR", 12, 3)];
  if (!time) for (const p of first.env.ledger.get(9001)!.postings!) if (p.accounts_id !== 1120) p.amount = p.accounts_id === 8610 ? 3 : 12;
  const held = await income(first, rows, mcp);
  expect(held.env.created, held.text).toEqual([]);
  const key = "IN-20260310T09000" + (time ? 1 : 0) + "-DIVIDEND-EUR-SAP";
  const saved = await income(held, rows, mcp, { own_entries: [answer(held.dry, 9001, key)] });
  expect(saved.dry.duplicates_skipped, saved.text).toBe(1);
  expect((await income(saved, rows, mcp)).env.created).toEqual([]);
});

it.each(["monthly", "hand"])("a minor1: corrected purchase replaces %s lot", async mode => {
  const rows = [twinOrder(at("03-10"), "Buy", "SAP", 1, 151)];
  const first = mode === "hand" ? await call(start("fifo", 0, [hand("2026-03-10", { 1550: 151, 1120: -151 })]), rows, mcp, basis)
    : await call(start("fifo", 0), rows, { ...mcp, month: "2026-03" }, { ...basis, monthly_mixed: { ...sign, month: "2026-03" } });
  const booked = mode === "hand" ? await call(first, rows, mcp, { ...basis, own_entries: [answer(first.dry, 8901, "OR-20260310T090000-BUY-EUR-SAP-1")] }) : first;
  const id = mode === "hand" ? 8901 : 9001;
  for (const p of booked.env.ledger.get(id)!.postings!) p.amount = 151.50;
  const changed = [twinOrder(at("03-10"), "Buy", "SAP", 1.01, 150)];
  const asked = await income(booked, changed, mcp);
  const saved = await income(asked, changed, mcp, { own_entries: [answer(asked.dry, id, "OR-20260310T090000-BUY-EUR-SAP-1.01")] });
  const sold = await call(saved, [...changed, twinOrder(at("04-10"), "Sell", "SAP", 1.01, 160)], next);
  created(sold, posting(1120, 161.60), posting(1550, -151.50), posting(8330, -10.10));
});

it("a rare4: the copy cannot silently replace a deleted interest journal", async () => {
  const rows = [twinIncome(at("03-16"), "Interest", "EUR", 10)];
  const first = await income(start("fifo", 0), rows);
  const original = first.env.ledger.get(9001)!;
  first.env.ledger.set(9010, { ...hand("2026-03-16", { 1120: 10, 8320: -10 }, 9010), title: "Lightyear SAP dividend", document_number: original.document_number });
  rows.push(twinIncome("2026-03-16T11:00:00Z", "Dividend", "EUR", 10));
  first.env.ledger.delete(9001);
  const ask = await income(first, rows);
  expect(ask.env.created, ask.text).toEqual([]);
  const saved = await income(ask, rows, csv, { own_entries: [answer(ask.dry, 9010, "IN-20260316T110000-DIVIDEND-EUR-SAP")] });
  saved.env.ledger.get(9010)!.document_number = "K-91";
  created(await income(saved, rows), posting(1120, 10), posting(8400, -10));
});

it("a minor3: reading from settlement does not lose a same-second payment that settled earlier", async () => {
  const rows = [twinIncome(at("03-17"), "Interest", "USD", 10), twinIncome(at("03-17"), "Interest", "USD", 15, 0, at("03-19"))];
  const ask = await income(start("fifo", 0, [hand("2026-03-18", { 1120: 20, 8400: -20 })]), rows, mcp);
  const saved = await income(ask, rows, mcp, { own_entries: [answer(ask.dry, 8901, "IN-20260317T090000-INTEREST-USD")] });
  rows.push(twinOrder(at("04-15"), "Buy", "AMD", .2, 100));
  created(await call(saved, rows, { ...next, from: "2026-04-01", readFrom: "2026-03-18" }), posting(1550, 16), posting(1120, -16));
});

it("a minor4: a USD deposit booked by a bank transaction can be assigned", async () => {
  const bank = hand("2026-03-02", { 1120: 90, 1020: -90 });
  bank.postings!.find(p => p.accounts_id === 1020)!.accounts_dimensions_id = 71;
  const rows = [twinDeposit(at("03-02"), 100, "USD"), amd("03-20", 100)];
  const ask = await call(start("fifo", 0, [{ ...bank, operation_type: "TRANSACTION" }]), rows, csv, basis);
  expect(ask.env.created, ask.text).toEqual([]);
  const fixed = await call(ask, rows, csv, { ...basis, own_entries: [answer(ask.dry, 8901, "DT-20260302T090000-DEPOSIT-USD")] });
  created(fixed, posting(1550, 80), posting(8500, 10), posting(1120, -90));
});
