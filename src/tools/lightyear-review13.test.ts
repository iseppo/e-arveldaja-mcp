import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { files, forgetBooks, input, start, TODAY, tool, type Books, type Part, type Payload } from "../__fixtures__/lightyear-books.js";
import { twinConversion, twinDeposit, twinIncome, twinOrder, type Twin } from "../__fixtures__/lightyear-twin.js";
import { movementStore } from "../lightyear/movement-list.js";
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
const posting = (accounts_id: number, net: number) => ({ accounts_id, amount: Math.abs(net), type: net > 0 ? "D" : "C" } as const);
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

const open = { mode: "opening", as_of: march, expected_usd_holding: 0, carrying_eur: 0 };
const cost = (amount: number, method = "fifo", isin = "US0079031078", acquired_on = "2026-03-10") => ({ cost_basis: { ...sign, method, as_of: march,
  lots: [{ isin, reference: "OPEN", acquired_on, quantity: "1", carrying_cents: amount * 100 }] } });
it.each([[81, "fifo"], [90, "fifo"], [90, "weighted_average"]] as const)("a1 b1 an earlier €%i lot needs reconfirmation (%s)", async (price, method) => {
  const deposit = hand("2026-03-02", { 1120: 90, 1020: -90 }), purchase = hand("2026-03-10", price === 90 ? { 1550: 90, 1120: -90 } : { 1550: 81, 8500: 9, 1120: -90 }, 8902);
  const rows = [twinDeposit(at("03-02"), 90), twinConversion(at("03-03"), "EUR", 90, 100), twinOrder(at("03-10"), "Buy", "AMD", 1, 100)];
  const opened = await call(start(method, null, [deposit, purchase]), rows, csv, open, "revaluation");
  expect(opened.exec.status).toBe("opening_stored");
  const saved = await call(opened, rows, csv, cost(price, method));
  expect(saved.exec.cost_basis?.closing_lots).toMatchObject([{ carrying_cents: price * 100 }]);
  saved.env.ledger.get(8902)!.postings = [posting(1550, 80), posting(8500, 10), posting(1120, -90)];
  rows.push(twinOrder(at("04-15"), "Sell", "AMD", 1, 120));
  const period = { ...csv, through: april }, held = await call(saved, rows, period);
  expect(held.env.created).toEqual([]);
  expect(held.text).toMatch(/confirm.*lots/i);
  created(await call(held, rows, period, cost(80, method)), posting(1120, 96), posting(1550, -80), posting(8330, -16));
});

it("c2 earlier EUR fee correction and a second purchase leave exactly €100 in investments", async () => {
  const deposit = hand("2026-02-28", { 1120: 200, 1020: -200 }, 8902);
  const prior = hand("2026-03-01", { 1550: 90, 8335: 1, 1120: -91 });
  const rows = [twinDeposit(at("02-28"), 200), twinOrder(at("03-01"), "Buy", "SAP", 1, 90, 1)];
  const opened = await call(start("fifo", null, [deposit, prior]), rows, csv, open, "revaluation");
  expect(opened.dry.carrying_value_difference).toBe(0);
  expect(opened.exec.status).toBe("opening_stored");
  const lots = (n: number) => cost(n, "fifo", "DE0007164600", "2026-03-01");
  rows.push(twinOrder(at("04-08"), "Buy", "SAP", 1, 100));
  const saved = await call(opened, rows, { ...csv, through: april }, lots(90));
  created(saved, posting(1550, 100), posting(1120, -100));
  saved.env.ledger.get(8901)!.postings = [posting(1550, 89), posting(8335, 2), posting(1120, -91)];
  rows[1] = twinOrder(at("03-01"), "Buy", "SAP", 1, 89, 2);
  rows.push(twinOrder(at("05-05"), "Sell", "SAP", 1, 120));
  const period = { ...mcp, through: "2026-05-31" }, held = await call(saved, rows, period);
  expect(held.env.created).toEqual([]);
  expect(held.text).toMatch(/confirm.*lots/i);
  const sold = await call(held, rows, period, lots(89));
  created(sold, posting(1120, 120), posting(1550, -89), posting(8330, -31));
  expect(sold.exec.cost_basis?.closing_lots).toMatchObject([{ carrying_cents: 10000 }]);
});

it.each(["K-8901", "LY:CN-20260316090000"])("a5 b8 a hand fee offset by exchange gain %s", async document_number => {
  const journal = { ...hand("2026-03-16", { 8335: .32, 8500: -.32 }), document_number };
  const rows = [twinConversion(at("03-16"), "USD", 100, 90, .35)];
  const held = await call(start("fifo", 10000, [journal]), rows, csv);
  expect(held.env.created).toEqual([]);
  const done = await call(held, rows, csv, { own_entries: [answer(held.dry, 8901, "CN-20260316T090000-CONVERSION-USD-EUR")] });
  expect(done.dry.duplicates_skipped).toBe(1);
  expect(done.env.created).toEqual([]);
});

it("T1 the same fee alone does not match an exchange with nonzero broker cash", async () => {
  const books = start("fifo", 10000, [hand("2026-03-16", { 8335: .32, 8500: -.32 })]);
  books.opening = poolOpening(10000, 8900, "1.1235955", "2026-02-28");
  const booked = await call(books, [twinConversion(at("03-16"), "USD", 100, 90, .35)], csv);
  expect(booked.dry.needs_decision ?? []).toEqual([]);
  created(booked, posting(1120, 1), posting(8335, .32), posting(8500, -1.32));
});

it("a5 a hand dividend entirely withheld has no cash posting", async () => {
  const rows = [twinIncome(at("03-05"), "Dividend", "EUR", .01, .01)];
  const held = await income(start("fifo", 0, [hand("2026-03-05", { 8610: .01, 8320: -.01 })]), rows);
  expect(held.env.created).toEqual([]);
  const done = await income(held, rows, csv, { own_entries: [answer(held.dry, 8901, "IN-20260305T090000-DIVIDEND-EUR-SAP")] });
  expect(done.dry.duplicates_skipped).toBe(1);
  expect(done.env.created).toEqual([]);
});

it.each([true, false])("c1 a hand purchase paid directly by dividend (%s) or deposit", async dividend => {
  const rows = [dividend ? twinIncome(at("03-05"), "Dividend", "EUR", 100) : twinDeposit(at("03-05"), 100), twinOrder(at("03-06"), "Buy", "SAP", 1, 100)];
  const held = await call(start("fifo", 0, [hand(march, { 1550: 100, [dividend ? 8320 : 1020]: -100 })]), rows, mcp, {}, dividend ? "distributions" : "trades");
  expect(held.env.created).toEqual([]);
  const own = answer(held.dry, 8901, dividend ? "IN-20260305T090000-DIVIDEND-EUR-SAP" : "DT-20260305T090000-DEPOSIT-EUR", "OR-20260306T090000-BUY-EUR-SAP-1");
  const done = await call(held, rows, csv, { ...basis, own_entries: [own] });
  expect(done.env.created).toEqual([]);
  expect(done.exec.cost_basis?.closing_lots, done.text).toMatchObject([{ carrying_cents: 10000 }]);
  if (dividend) expect((await income(done, rows)).dry.duplicates_skipped).toBe(1);
});

it("T2 the owner's earlier brokerless purchase still supports the lots after a new start", async () => {
  const rows = [twinIncome(at("03-05"), "Dividend", "EUR", 100), twinOrder(at("03-06"), "Buy", "SAP", 1, 100)];
  const held = await call(start("fifo", 0, [hand("2026-03-06", { 1550: 100, 8320: -100 })]), rows);
  const own = answer(held.dry, 8901, "IN-20260305T090000-DIVIDEND-EUR-SAP", "OR-20260306T090000-BUY-EUR-SAP-1");
  const done = await call(held, rows, csv, { ...basis, own_entries: [own] });
  const opened = await call(done, rows, csv, open, "revaluation");
  expect(opened.exec.status).toBe("opening_stored");
  const lots = (n: number) => cost(n, "fifo", "DE0007164600", "2026-03-06");
  const saved = await call(opened, rows, csv, lots(100));
  expect(saved.exec.cost_basis?.closing_lots).toMatchObject([{ carrying_cents: 10000 }]);
  saved.env.ledger.get(8901)!.postings = [posting(1550, 90), posting(8335, 10), posting(8320, -100)];
  rows.push(twinOrder(at("04-15"), "Sell", "SAP", 1, 120));
  const period = { ...csv, through: april }, stopped = await call(saved, rows, period);
  expect(stopped.env.created).toEqual([]);
  expect(stopped.text).toMatch(/confirm.*lots/i);
  created(await call(stopped, rows, period, lots(90)), posting(1120, 120), posting(1550, -90), posting(8330, -30));
});

it("T1 a fully withheld interest payment uses the interest account", async () => {
  const rows = [twinIncome(at("03-05"), "Interest", "EUR", .01, .01)];
  const held = await income(start("fifo", 0, [hand("2026-03-05", { 8610: .01, 8400: -.01 })]), rows);
  expect(held.env.created).toEqual([]);
  const done = await income(held, rows, csv, { own_entries: [answer(held.dry, 8901, "IN-20260305T090000-INTEREST-EUR")] });
  expect(done.dry.duplicates_skipped).toBe(1);
});

it("b3 reinvested sale in one hand journal", async () => {
  const journal = hand(march, { 1550: 170, 8335: 1, 8330: -21 });
  journal.postings!.push(posting(1550, -150) as NonNullable<Journal["postings"]>[number]);
  journal.title = "Lightyear 2026-03: SAP, VWCE";
  const rows = [twinOrder(at("03-10"), "Sell", "SAP", 1, 171, 1), twinOrder(at("03-11"), "Buy", "SAP", 1, 170)];
  rows[1]!.rows[0]!.splice(2, 2, "VWCE", "IE00BK5BQT80");
  const args = cost(150, "fifo", "DE0007164600", "2026-01-15");
  args.cost_basis.as_of = "2026-02-28";
  const held = await call(start("fifo", 0, [journal]), rows, csv, args);
  expect(held.env.created).toEqual([]);
  const own = answer(held.dry, 8901, "OR-20260310T090000-SELL-EUR-SAP-1", "OR-20260311T090000-BUY-EUR-VWCE-1");
  const done = await call(held, rows, csv, { ...args, own_entries: [own] });
  expect(done.env.created).toEqual([]);
  expect(done.text).toMatch(/confirm.*lots/i);
  const confirmed = await call(done, rows, csv, cost(170, "fifo", "IE00BK5BQT80", "2026-03-11"));
  expect(confirmed.exec.cost_basis?.closing_lots, confirmed.text).toMatchObject([{ carrying_cents: 17000 }]);
});

it("T1 a brokerless sale matches the actual hand purchase cost, including a departure from ECB", async () => {
  const rows = [twinOrder(at("03-06"), "Buy", "AMD", 1, 100)];
  const asked = await call(start("fifo", 10000, [hand("2026-03-06", { 1550: 90, 1120: -90 })]), rows);
  const bought = await call(asked, rows, csv, { ...basis, own_entries: [answer(asked.dry, 8901, "OR-20260306T090000-BUY-USD-AMD-1")] });
  expect(bought.exec.cost_basis?.closing_lots).toMatchObject([{ carrying_cents: 9000 }]);
  bought.env.ledger.set(8902, hand("2026-04-15", { 1020: 96, 1550: -90, 8330: -6 }, 8902));
  rows.push(twinOrder(at("04-15"), "Sell", "AMD", 1, 120));
  const period = { ...csv, through: april }, held = await call(bought, rows, period);
  expect(held.env.created).toEqual([]);
  const fixed = await call(held, rows, period, { own_entries: [answer(held.dry, 8902)] });
  created(fixed, posting(1120, 96), posting(1550, -90), posting(8330, -6));
});

it.each([[100.02, "", true], [100.03, "Other", false], [99, "SAP", true], [99, "DE0007164600", true], [99, "ASAP", false]] as const)(
  "T1 investment EUR %s title %s asks only about plausible purchases", async (amount, title, asks) => {
    const journal = { ...hand("2026-03-07", { 1550: amount, 1020: -amount }), title };
    const rows = [twinOrder(at("03-06"), "Buy", "SAP", 1, 100)];
    const first = await call(start("fifo", 0, [journal]), rows);
    if (asks) expect(first.env.created).toEqual([]);
    const booked = asks ? await call(first, rows, csv, { own_entries: [answer(first.dry, 8901)] }) : first;
    created(booked, posting(1550, 100), posting(1120, -100));
    booked.env.ledger.set(8902, { ...journal, id: 8902, title: "Lightyear" });
    const repeat = await call(booked, rows);
    const unrelated = answer(repeat.dry, 8902);
    expect((await call(repeat, rows, csv, { own_entries: [unrelated] })).dry.needs_decision ?? []).toEqual([]);
    expect(repeat.env.created).toEqual([]);
  });

it("a rare 5 renumbering and moving to another account still asks about the investment", async () => {
  const rows = [twinOrder(at("03-16"), "Buy", "SAP", 1, 150)];
  const first = await call(start("fifo", 0), rows, csv);
  const j = first.env.ledger.get(9001)!;
  j.document_number = "K-51";
  j.postings!.find(p => p.accounts_id === 1120)!.accounts_id = 1020;
  const held = await call(first, rows);
  expect(held.env.created).toEqual([]);
  const key = "OR-20260316T090000-BUY-EUR-SAP-1";
  const unpaid = await call(held, rows, mcp, { own_entries: [answer(held.dry, 9001, key)] });
  expect(unpaid.env.created).toEqual([]);
  expect(unpaid.text).toMatch(/payment/i);
  rows.push(twinDeposit(at("03-16"), 150));
  const funded = await call(unpaid, rows, mcp);
  const fixed = await call(funded, rows, mcp, { own_entries: [answer(funded.dry, 9001, key, "DT-20260316T090000-DEPOSIT-EUR")] });
  expect(fixed.dry.duplicates_skipped).toBe(1);
});

it("a rare 6 b4 legacy USD interest across the start", async () => {
  const journal = { ...hand(march, { 1120: 8, 8400: -8 }), document_number: "LY:IN-1234567" };
  const rows = [twinIncome(at("04-01"), "Interest", "USD", 10)];
  const opened = await call(start("fifo", null, [journal]), rows, mcp, open, "revaluation");
  const window = { ...mcp, through: april };
  const held = await income(opened, rows, window);
  expect(held.env.created).toEqual([]);
  const done = await income(held, rows, window, { own_entries: [answer(held.dry, 8901, "IN-20260401T090000-INTEREST-USD")] });
  expect(done.dry.duplicates_skipped).toBe(1);
});

it("b7 loss of the saved list cannot conceal a vanished pre-start conversion", async () => {
  const rows = [twinDeposit(at("03-16"), 170), twinConversion(at("03-20"), "EUR", 80, 100)];
  const saved = await call(start("fifo", null), rows, csv, { ...open, expected_usd_holding: 100, carrying_eur: 80 }, "revaluation");
  expect(saved.exec.status).toBe("opening_stored");
  movementStore.replace([]);
  rows.splice(1, 1, twinConversion(at("04-10"), "EUR", 90, 100), twinOrder(at("04-15"), "Buy", "AMD", 1, 100));
  const part = { ...csv, through: april }, held = await call(saved, rows, part);
  expect(held.env.created).toEqual([]);
  expect(held.text).toMatch(/confirm.*start/i);
  const check = await tool("revaluation", held).run({ ...input(part, [], rows), mode: "opening", as_of: march });
  expect(check.payload).toMatchObject({ status: "review", review_reason: { detail: expect.stringContaining("expected_usd_holding") } });
  expect(check.payload.plan_handle).toBeUndefined();
  expect(check.payload.usd_amount).toBeUndefined();
  const fixed = await call(held, rows, part, open, "revaluation");
  expect(fixed.exec).toMatchObject({ status: "opening_stored", usd_amount: 0 });
  created(await call(fixed, rows, part), posting(1120, -90), posting(1550, 80), posting(8500, 10));
});
