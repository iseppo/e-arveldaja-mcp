import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { files, forgetBooks, input, start, TODAY, tool, type Books, type Part, type Payload } from "../__fixtures__/lightyear-books.js";
import { twinConversion, twinDeposit, twinIncome, twinOrder, type Twin } from "../__fixtures__/lightyear-twin.js";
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

it.each([[mcp, "03-15", "03-16", 0], [csv, "03-05", "03-06", 0], [mcp, "03-16", "03-18", 15]] as const)(
  "a2 b4 c1A direct bank payout on %s %s", async (part, day, paid, tax) => {
    const journal = hand("2026-" + paid, tax ? { 1020: 85, 8610: 15, 8320: -100 } : { 1020: 100, 8400: -100 });
    journal.title = tax ? "Lightyear SAP dividend" : "Lightyear interest March";
    journal.postings![0]!.accounts_dimensions_id = 71;
    journal.operation_type = "TRANSACTION";
    const rows = [twinIncome(at(day), tax ? "Dividend" : "Interest", "EUR", 100, tax), twinDeposit(at(paid), tax - 100)];
    const held = await income(start("fifo", 0, [journal]), rows, part);
    expect(held.env.created).toEqual([]);
    const own = answer(held.dry, 8901, "IN-2026" + day.replace("-", "") + "T090000-" + (tax ? "DIVIDEND-EUR-SAP" : "INTEREST-EUR"),
      "WL-2026" + paid.replace("-", "") + "T090000-WITHDRAWAL-EUR");
    const done = await income(held, rows, part, { own_entries: [own] });
    expect(done.dry.duplicates_skipped, done.text).toBe(1);
    expect((await call(done, rows, csv)).env.created).toEqual([]);
    expect((await income(done, rows, csv)).env.created).toEqual([]);
  });

it.each([csv, mcp])("c1C b rare3 a rare2 reinvestment across a reading boundary %s", async part => {
  const journal = { ...hand("2026-04-01", { 1550: 100, 8320: -100 }), title: "Lightyear SAP" };
  const rows = [twinIncome(at("03-30"), "Dividend", "EUR", 100), twinOrder(at("04-01"), "Buy", "SAP", 1, 100)];
  const held = await income(start("fifo", 0, [journal]), rows.slice(0, 1), part);
  expect(held.env.created).toEqual([]);
  answer(held.dry, 8901, "IN-20260330T090000-DIVIDEND-EUR-SAP");
  const period = { ...part, through: april }, long = await income(held, rows, period);
  const own = answer(long.dry, 8901, "IN-20260330T090000-DIVIDEND-EUR-SAP", "OR-20260401T090000-BUY-EUR-SAP-1");
  const done = await call(long, rows, period, { ...basis, own_entries: [own] });
  expect(done.exec.cost_basis?.closing_lots, done.text).toMatchObject([{ carrying_cents: 10000 }]);
  expect((await income(done, rows, period)).dry.duplicates_skipped).toBe(1);
});

it.each(["reference", "Lightyear AMD", "Lightyear SAP"])("b1 a rare3 b rare2 c rare1 opening correction %s", async title => {
  const separate = title === "reference", sap = title.endsWith("SAP"), amount = sap ? 100 : 90;
  const journal = { ...hand("2026-03-27", { 1550: amount, [separate ? 1120 : 1020]: -amount }), title };
  const rows = [twinDeposit(at("03-23"), amount), ...sap ? [] : [twinConversion(at("03-24"), "EUR", 90, 100)], twinOrder(at("03-27"), "Buy", sap ? "SAP" : "AMD", 1, 100)];
  const lots = (n: number) => cost(n, "fifo", sap ? "DE0007164600" : "US0079031078", "2026-03-27");
  const journals = separate ? [hand("2026-03-23", { 1120: amount, 1020: -amount }, 8903), journal] : [journal];
  const opened = await call(start("fifo", null, journals), rows, csv, open, "revaluation");
  expect(opened.exec.status, opened.text).toBe("opening_stored");
  const saved = await call(opened, rows, csv, lots(amount));
  expect(saved.exec.cost_basis?.closing_lots, saved.text).toMatchObject([{ carrying_cents: amount * 100 }]);
  if (separate) saved.env.ledger.set(8902, { ...hand(march, { 8500: 10, 1550: -10 }, 8902), title: "OR-20260327090000 ECB parandus" });
  else saved.env.ledger.get(8901)!.postings = hand(march, sap ? { 1550: 99, 8335: 1, 1020: -100 } : { 1550: 80, 8500: 10, 1020: -90 }).postings;
  rows.push(twinOrder(at("04-15"), "Sell", sap ? "SAP" : "AMD", 1, sap ? 140 : 120));
  const period = { ...mcp, through: april }, held = await call(saved, rows, period);
  expect(held.env.created).toEqual([]);
  expect(held.text).toMatch(/confirm.*lots/i);
  created(await call(held, rows, period, lots(sap ? 99 : 80)), posting(1120, sap ? 140 : 96), posting(1550, sap ? -99 : -80), posting(8330, sap ? -41 : -16));
});

it.each(["a1","c1B","b3"])("%s combined journals need the broker name", async example => {
  const sale = example === "b3", dividend = example === "a1";
  const journal = { ...hand(march, sale ? { 1550: 20, 8335: 1, 8330: -21 } : { 1550: 300, [dividend ? 8320 : 1020]: -300 }), title: "Lightyear March" };
  const rows = sale ? [twinOrder(at("03-10"), "Sell", "SAP", 1, 171, 1), twinOrder(at("03-11"), "Buy", "SAP", 1, 170)]
    : [dividend ? twinIncome(at("03-04"), "Dividend", "EUR", 300) : twinDeposit(at("03-10"), 300),
      twinOrder(at(dividend ? "03-05" : "03-11"), "Buy", "SAP", 1, dividend ? 100 : 145),
      twinOrder(at(dividend ? "03-06" : "03-12"), "Buy", "SAP", dividend ? 2 : 1, dividend ? 100 : 155)];
  if (sale) rows[1]!.rows[0]!.splice(2, 2, "VWCE", "IE00BK5BQT80");
  const args = sale ? cost(150, "fifo", "DE0007164600", "2026-01-15") : basis;
  args.cost_basis.as_of = "2026-02-28";
  const books = start("fifo", 0, [journal]);
  const held = dividend ? await income(books, rows) : await call(books, rows, csv, args);
  expect(held.env.created).toEqual([]);
  const q = held.dry.needs_decision?.find(q => q.journal_id === 8901);
  const keys = q?.rows?.map(r => r.reference.split("\n")[1] ?? r.reference) ?? [];
  expect(keys).toHaveLength(rows.length);
  const done = await call(held, rows, csv, { ...args, own_entries: [answer(held.dry, 8901, ...keys)] });
  expect(done.env.created).toEqual([]);
  expect(done.dry.duplicates_skipped, done.text).toBe(2);
  if (dividend) expect((await income(done, rows)).dry.duplicates_skipped).toBe(1);
});

it.each([1550, 1551])("a rare1 b rare4 direct reinvestment on account %i in another dimension", async account => {
  const journal = hand(march, { [account]: 100, 8320: -100 });
  journal.postings![0]!.accounts_dimensions_id = 33;
  const rows = [twinIncome(at("03-05"), "Dividend", "EUR", 100), twinOrder(at("03-06"), "Buy", "SAP", 1, 100)];
  const held = await income(start("fifo", 0, [journal]), rows, mcp);
  expect(held.env.created).toEqual([]);
  const own = answer(held.dry, 8901, "IN-20260305T090000-DIVIDEND-EUR-SAP", "OR-20260306T090000-BUY-EUR-SAP-1");
  const done = await income(held, rows, csv, { own_entries: [own] });
  expect(done.dry.duplicates_skipped, done.text).toBe(1);
});

it("a rare2 an unsettled purchase cannot hide a hand dividend", async () => {
  const rows = [twinIncome(at("10-23"), "Dividend", "EUR", 100), twinOrder(at("10-26"), "Buy", "SAP", 1, 100)];
  const held = await income(start("fifo", 0, [{ ...hand("2026-10-26", { 1550: 100, 8320: -100 }), title: "Lightyear SAP" }]), rows, { ...mcp, through: "2026-10-30" });
  expect(held.env.created).toEqual([]);
  answer(held.dry, 8901, "IN-20261023T090000-DIVIDEND-EUR-SAP");
});

it("a rare9 fully withheld dividends identified together", async () => {
  const rows = ["03-04", "03-08"].map(day => twinIncome(at(day), "Dividend", "EUR", .01, .01));
  const held = await income(start("fifo", 0, [{ ...hand(march, { 8610: .02, 8320: -.02 }), title: "Lightyear dividends" }]), rows);
  expect(held.env.created).toEqual([]);
  const own = answer(held.dry, 8901, "IN-20260304T090000-DIVIDEND-EUR-SAP", "IN-20260308T090000-DIVIDEND-EUR-SAP");
  const done = await income(held, rows, csv, { own_entries: [own] });
  expect(done.dry.duplicates_skipped, done.text).toBe(2);
  expect(done.env.created).toEqual([]);
});

it("b rare1 a CSV opening retains the later MCP reference for next-day interest", async () => {
  const journal = { ...hand(march, { 1120: 8, 8400: -8 }), document_number: "LY:IN-1234567" };
  const rows = [twinIncome(at("04-01"), "Interest", "USD", 10)];
  const opened = await call(start("fifo", null, [journal]), rows, { ...csv, through: april }, open, "revaluation");
  const period = { ...mcp, through: april };
  const held = await income(opened, rows, period);
  expect(held.env.created).toEqual([]);
  const done = await income(held, rows, period, { own_entries: [answer(held.dry, 8901, "IN-20260401T090000-INTEREST-USD")] });
  expect(done.dry.duplicates_skipped, done.text).toBe(1);
});

it("a minor3 an excluded draft cannot block valuation or reopen on new activity", async () => {
  const rows = [twinOrder(at("03-06"), "Buy", "SAP", 1, 100)];
  const held = await call(start("fifo", 10000, [{ ...hand("2026-03-07", { 1550: 100, 1020: -100 }), registered: false }]), rows, csv, basis);
  const own = answer(held.dry, 8901);
  const saved = await held.env.book({ ...input(csv, [], rows), reporting_method: "efs_fair_value", ...basis, own_entries: [own] });
  expect(saved.exec.payload.created).toBe(1);
  const env = tool("revaluation", held);
  env.ledger.get(8901)!.registered = false;
  rows.push(twinOrder(at("03-08"), "Buy", "SAP", 1, 100));
  const done = await env.book({ ...input(csv, [], rows), mode: "revalue", as_of: march, expected_usd_holding: 100 });
  expect(done.dry.payload.needs_decision ?? []).toEqual([]);
  expect(env.created[0]?.postings, JSON.stringify(done.exec.payload)).toEqual(expect.arrayContaining([posting(1120, -10), posting(8500, 10)]));
});

it("a minor4 same-price quantity correction can replace the original", async () => {
  const first = await call(start("fifo", 0), [twinOrder(at("03-10"), "Buy", "SAP", 1, 150)], mcp, basis);
  const rows = [twinOrder(at("03-10"), "Buy", "SAP", 1.01, 150 / 1.01)];
  const held = await call(first, rows);
  expect(held.env.created).toEqual([]);
  const done = await call(held, rows, mcp, { own_entries: [answer(held.dry, 9001, "OR-20260310T090000-BUY-EUR-SAP-1.01")] });
  expect(done.exec.cost_basis?.closing_lots, done.text).toMatchObject([{ carrying_cents: 15000, quantity: "1.01" }]);
  created(await call(done, [...rows, twinOrder(at("04-10"), "Sell", "SAP", 1.01, 160 / 1.01)], { ...mcp, through: april }), posting(1120, 160), posting(1550, -150), posting(8330, -10));
});

it.each(["Reference:IN-20260305090000", "IN-20260305090000."])("U1b a reference in the title survives punctuation %s", async title => {
  const journal = { ...hand("2026-03-06", { 1020: 100, 8400: -100 }), title };
  const rows = [twinIncome(at("03-05"), "Interest", "EUR", 100), twinDeposit(at("03-06"), -100)];
  const held = await income(start("fifo", 10000, [journal]), rows);
  expect(held.env.created).toEqual([]);
  const own = answer(held.dry, 8901, "IN-20260305T090000-INTEREST-EUR", "WL-20260306T090000-WITHDRAWAL-EUR");
  const done = await income(held, rows, csv, { own_entries: [own] });
  const repeat = await income(done, rows, mcp);
  expect(repeat.dry.needs_decision ?? []).toEqual([]);
  expect(repeat.dry.duplicates_skipped).toBe(1);
});

it.each(["title", "document_number"] as const)("U1 an empty answer expires on a changed %s", async field => {
  const journal = { ...hand("2026-03-06", { 1020: 100, 8400: -100 }), title: "Lightyear" };
  const rows = [twinIncome(at("03-05"), "Interest", "EUR", 100), twinDeposit(at("03-06"), -100)];
  const held = await call(start("fifo", 0, [journal]), rows, csv);
  const done = await call(held, rows, csv, { own_entries: [answer(held.dry, 8901)] });
  expect(done.exec.error).toBeUndefined();
  done.env.ledger.get(8901)![field] = "IN-20260305090000";
  const repeat = await income(done, rows);
  expect(repeat.env.created).toEqual([]);
  answer(repeat.dry, 8901, "IN-20260305T090000-INTEREST-EUR");
});

it.each(["SAP", "AMD"] as const)("U2 historical unnamed %s purchase survives a shorter reading", async security => {
  const usd = security === "AMD", date = usd ? "03-27" : "03-10";
  const rows = [twinDeposit(at("03-08"), 80), ...usd ? [twinConversion(at("03-24"), "EUR", 80, 100)] : [],
    twinOrder(at(date), "Buy", security, 1, usd ? 100 : 80)];
  const journal = hand("2026-" + date, { 1550: 80, 1020: -80 });
  const lots = (n: number) => cost(n, "fifo", usd ? "US0079031078" : "DE0007164600", "2026-" + date);
  const opening = await call(start("fifo", null, [journal]), rows, csv, open, "revaluation");
  expect(opening.exec.status).toBe("opening_stored");
  const short = { ...mcp, from: "2026-04-01", readFrom: "2026-03-18", through: april };
  const saved = await call(opening, rows, csv, lots(80));
  const checked = await call(saved, rows, short);
  expect(checked.exec.cost_basis?.closing_lots, checked.text).toMatchObject([{ carrying_cents: 8000 }]);
  checked.env.ledger.get(8901)!.postings = hand(march, { 1550: 79, 8335: 1, 1020: -80 }).postings;
  rows.push(twinOrder(at("04-15"), "Sell", security, 1, usd ? 125 : 100));
  const held = await call(checked, rows, short);
  expect(held.env.created).toEqual([]);
  expect(held.text).toMatch(/confirm.*lots/i);
  created(await call(held, rows, short, lots(79)), posting(1120, 100), posting(1550, -79), posting(8330, -21));
});

it("b1 a separate correction still counts when the original hand purchase is assigned", async () => {
  const rows = [twinOrder(at("03-10"), "Buy", "SAP", 1, 90)];
  const lots = (n: number) => cost(n, "fifo", "DE0007164600");
  const held = await call(start("fifo", 0, [hand("2026-03-10", { 1550: 90, 1120: -90 })]), rows);
  const own = answer(held.dry, 8901, "OR-20260310T090000-BUY-EUR-SAP-1");
  const saved = await call(held, rows, csv, { ...lots(90), own_entries: [own] });
  expect(saved.exec.cost_basis?.closing_lots, saved.text).toMatchObject([{ carrying_cents: 9000 }]);
  saved.env.ledger.set(8902, { ...hand("2026-03-10", { 1550: -10, 8500: 10 }, 8902), title: "Lightyear SAP 10.03" });
  rows.push(twinOrder(at("04-15"), "Sell", "SAP", 1, 100));
  const period = { ...mcp, through: april }, stale = await call(saved, rows, period);
  expect(stale.env.created).toEqual([]);
  expect(stale.text).toMatch(/confirm.*lots/i);
  created(await call(stale, rows, period, lots(80)), posting(1120, 100), posting(1550, -80), posting(8330, -20));
});
