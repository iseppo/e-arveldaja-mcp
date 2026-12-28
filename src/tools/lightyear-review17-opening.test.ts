import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setupPoolTool } from "../__fixtures__/lightyear-pool-harness.js";
import { savedMovements } from "../lightyear/movement-list.js";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { files, forgetBooks, input, start, TODAY, tool, type Payload } from "../__fixtures__/lightyear-books.js";
import { twinConversion, twinDeposit, twinIncome, twinOrder } from "../__fixtures__/lightyear-twin.js";
import { at, basis, hand, history, mar, order as makeOrder, posting, reading, apr } from "../__fixtures__/lightyear-property-history.js";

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

const deposit = (first: string, cash: number, id = 8901) => ({ ...hand(id, first, posting(1120, cash), posting(1020, -cash, 71)), operation_type: "TRANSACTION" });
const opening = { mode: "opening", expected_usd_holding: 0, carrying_eur: 0 };

function order(day: string, ticker: "AMD" | "SAP", price: number, side: "Sell" | "Buy" = "Buy") {
  const twin = makeOrder(day, ticker, price, side);
  twin.rows[0]![1] = side === "Sell" ? "OR-7ITK1AJ4OP" : ticker === "AMD" ? "OR-G8JMP3QT52" : "OR-9SLK3PQ7RT";
  return twin;
}
const cash = (day: string, value: number) => {
  const row = twinDeposit(at(day), value);
  row.rows[0]![1] = value === 90 ? "DD-0LK372LT12" : "DD-9SLK3PQ7RT";
  return row;
};
const first = "2026-03-01", data = (rows: ReturnType<typeof order>[], through = mar, from = first) => input({ source: "csv", from, through }, [], rows);

it.each(["10/03/2026", "10/03/2026 25:00:00"])("does not subtract USD fund units when the time is unusable (%s)", async date => {
  const sweep = twinOrder(at("2026-03-10"), "Buy", "ICSUSSDP", 100, 1);
  sweep.rows[0]![0] = date;
  const env = tool("revaluation", start("fifo", 20000));
  const args = { ...data([sweep], mar, "2026-02-15"), mode: "opening", as_of: mar };
  const { dry } = await env.book(args);
  expect(dry.payload).toMatchObject({ status: "review", review_reason: { detail: expect.stringContaining("expected_usd_holding") } });
  expect(dry.payload.usd_amount).toBeUndefined();
  expect(dry.payload.plan_handle).toBeUndefined();
  const confirmed = await env.book({ ...args, expected_usd_holding: 200, carrying_eur: 180 });
  expect(confirmed.exec.payload).toMatchObject({ status: "opening_stored", usd_amount: 200 });
  expect(env.created).toHaveLength(0);
});

it.each(["full", "incremental", "reversed", "gone"])("requires an independent balance for a questionable USD sweep (%s)", async kind => {
  const full = kind === "full", base = start("fifo", full ? null : 20000);
  const statement = (price?: number) => data([
    ...full ? [twinDeposit(at(first), 200, "USD")] : [],
    ...price ? [twinOrder(at("2026-03-10"), "Buy", "ICSUSSDP", 100, price)] : [],
    twinDeposit(at("2026-03-15"), 10),
  ], mar, full ? first : "2026-02-15");
  const prior = tool("distributions", base);
  if (kind === "reversed" || kind === "gone") await prior.book(statement(1.01));
  const env = tool("revaluation", { ...base, env: prior });
  const args = { ...statement(kind === "reversed" ? 1 : kind === "gone" ? undefined : 1.01), mode: "opening", as_of: mar };
  const { dry } = await env.book(args);
  expect(dry.payload, JSON.stringify(dry.payload)).toMatchObject({ status: "review", review_reason: { detail: expect.stringContaining("expected_usd_holding") } });
  expect(dry.payload.review_reason).toMatchObject({ detail: expect.stringContaining("USD cash fund") });
  expect(dry.payload.usd_amount).toBeUndefined();
  expect(dry.payload.plan_handle).toBeUndefined();
  const confirmed = await env.book({ ...args, expected_usd_holding: 199, carrying_eur: 175 });
  expect(confirmed.exec.payload).toMatchObject({ status: "opening_stored", usd_amount: 199 });
  expect(confirmed.dry.payload.target_eur).toBe(175);
  expect(confirmed.dry.payload.replay).toBeUndefined();
  expect(env.created).toHaveLength(0);
});

it.each(["excluded draft", "duplicate journal", "wrong amount", "two orders in one second", "different CSV reference"])("does not certify full legacy coverage with %s", async kind => {
  const date = "2026-03-10", amount = kind === "wrong amount" ? 2 : 100;
  const entry = { ...hand(8960, date, posting(1550, amount), posting(1120, -amount)), registered: kind !== "excluded draft",
    title: "Lightyear Buy: 1.000000 SAP [efs_fair_value]", document_number: "LY:OR-9SLK3PQ7RT" };
  const journals = [entry, deposit(first, 500), ...kind === "duplicate journal" ? [{ ...entry, id: 8961 }] : []];
  const env = tool("revaluation", start("fifo", null, journals));
  const rows = [cash(first, 500), order(date, "SAP", 100)];
  if (kind === "different CSV reference") rows[1]!.rows[0]![1] = "OR-8ZCGK89LYA";
  if (kind === "two orders in one second") {
    const second = order(date, "SAP", 101);
    second.rows[0]![1] = "OR-8ZCGK89LYA";
    rows.push(second);
  }
  const args = { ...data(rows), ...opening, as_of: mar };
  const initial = await env.book(args);
  const { dry } = kind === "excluded draft" ? await env.book({ ...args, own_entries: [identify(initial.dry.payload, 8960)] }) : initial;
  if (dry.payload.status === "review") expect(dry.payload.plan_handle).toBeUndefined();
  else expect(dry.payload.not_booked_count, JSON.stringify(dry.payload)).toBeGreaterThan(0);
  expect(env.created).toHaveLength(0);
});

it.each(["2026-04-10", "2026-04-20"])("a CSV exported on %s cannot undo the April 20 correction", async exported => {
  const base = start("fifo", 0), env = tool("distributions", base);
  const statement = (price: number, readTo: string) => input({ source: "csv", from: "2026-02-15", through: mar, readTo }, [], [order("2026-03-10", "SAP", price)]);
  await env.book(statement(100, "2026-04-10"));
  await env.book(statement(110, "2026-04-20"));
  const scope = { lightyear_account: "TESTACCT1", broker_account: 1120, broker_dimension_id: null };
  expect([...savedMovements(scope).values()][0]?.changed).toBeTruthy();
  const trades = tool("trades", { ...base, env });
  await trades.book({ ...statement(100, exported), reporting_method: "efs_fair_value" });
  expect(trades.created).toHaveLength(0);
});

it.each(["csv", "mcp"] as const)("X5 a b: the 0.64 purchase is already booked at a funded %s opening", async source => {
  const date = "2026-03-10", day = "2026-03-02";
  const conversion = twinConversion(at(date), "EUR", 80.28, 100, .28);
  for (const row of conversion.rows) row[1] = "CN-5TP3PU57QK";
  const buy = twinOrder(date + "T09:00:01Z", "Buy", "MSFT", 1, 99, 1);
  buy.rows[0]![1] = "OR-8ZCGK89LYA";
  const entry = { ...hand(8960, date, posting(1550, 79.2), posting(8335, 1.08), posting(1120, -80.28)),
    title: "Lightyear Buy: 1.000000 MSFT [efs_fair_value]", document_number: "LY:OR-8ZCGK89LYA" };
  const base = start("fifo", null, [entry, deposit(day, 500)]), env = tool("revaluation", base);
  const rows = [cash(day, 500), conversion, buy];
  const saved = await env.book({ ...input({ source, from: first, through: mar }, [], rows), ...opening, as_of: mar });
  expect(saved.dry.payload, JSON.stringify(saved.dry.payload)).toMatchObject({ carrying_value_difference: 0, not_booked_count: 1 });
  expect(JSON.stringify(saved.dry.payload.not_booked)).toContain("CN-");
  const trades = tool("trades", { ...base, env });
  rows.push(order("2026-04-10", "SAP", 151));
  const args = { ...input({ source, from: first, through: apr }, [], rows), reporting_method: "efs_fair_value" };
  await trades.book(args);
  await trades.book(args);
  expect(trades.created).toHaveLength(1);
  expect(trades.created[0]?.postings).toContainEqual(posting(1120, -151));
});

it.each([1, 2])("X5: a legacy amount has to identify one order (%i candidates)", async count => {
  const date = "2026-03-10", entry = { ...hand(8960, date, posting(1550, 100), posting(1120, -100)),
    title: "Lightyear Buy: 1.000000 SAP [efs_fair_value]", document_number: "LY:OR-8ZCGK89LYA" };
  const env = tool("revaluation", start("fifo", null, [entry, deposit(first, 500)]));
  const rows = [cash(first, 500), ...Array.from({ length: count }, (_, i) => twinOrder(date + "T09:00:0" + i + "Z", "Buy", "SAP", 1, 100))];
  const result = await env.book({ ...input({ source: "mcp", from: first, through: mar }, [], rows), ...opening, as_of: mar });
  expect(result.dry.payload.not_booked_count).toBe(count === 1 ? 0 : count);
});

it.each(["missing", "edited"])("a partial opening cannot carry cached income when its journal is %s", async kind => {
  const date = "2026-03-15", ref = "IN-0KZJLK1WM4";
  const journal = { ...hand(9001, date, posting(1120, 27), posting(8400, -27)), document_number: "LY:" + ref, title: "Lightyear tulu: intress" };
  const env = tool("revaluation", { ...start("fifo", null, [deposit(first, 500), ...kind === "edited" ? [journal] : []]),
    earlier: [{ record: "event", ts: Date.parse(at(date)) / 1000, state: "committed", journal_id: 9001,
      pool_key: { lightyear_account: "TESTACCT1", broker_account: 1120, broker_dimension_id: null },
      effective_date: date, ref, kind: "distribution_in", usd_cents: 3100, eur_cents: 2500 }] });
  const result = await env.run({ ...data([], mar, "2026-03-20"), mode: "opening", as_of: mar, expected_usd_holding: 31 });
  expect(result.payload).toMatchObject({ earlier_records: { usd: 31, eur: 25 }, target_eur: 24.8 });
});

it("asks for the verified USD balance if a split may explain more shares sold than purchased", async () => {
  const env = tool("revaluation", start("fifo", null, [deposit(first, 500)]));
  const rows = [cash(first, 500), twinOrder(at("2026-03-02"), "Buy", "SAP", 1, 200), twinOrder(at("2026-03-15"), "Sell", "SAP", 2, 100)];
  const result = await env.run({ ...data(rows), mode: "opening", as_of: mar });
  expect(result.payload).toMatchObject({ status: "review", review_reason: { detail: expect.stringMatching(/split.*expected_usd_holding/i) } });
  expect(result.payload.plan_handle).toBeUndefined();
  expect(env.created).toEqual([]);
});

it("requires confirmation of a corrected January conversion when confirming March again", async () => {
  const jan = "2026-01-01";
  const env = tool("revaluation", start("fifo", null, [deposit(jan, 160)]));
  for (const dollars of [200, 190]) {
    const conversion = twinConversion(at("2026-01-02"), "EUR", 160, dollars);
    const args = { ...data([cash(jan, 160), conversion], mar, jan), mode: "opening", as_of: mar, expected_usd_holding: dollars, carrying_eur: 160 };
    if (dollars === 190) {
      const preview = await env.run({ ...args, expected_usd_holding: undefined });
      expect(preview.payload).toMatchObject({ status: "review", review_reason: { detail: expect.stringContaining("expected_usd_holding") } });
      expect(preview.payload.plan_handle).toBeUndefined();
    }
    const saved = await env.book(args);
    expect(saved.exec.payload, JSON.stringify(saved.dry.payload)).toMatchObject({ status: "opening_stored", usd_amount: dollars });
  }
});

it("an overlapping statement beginning with a later EUR deposit preserves confirmed USD", async () => {
  const env = tool("revaluation", start("fifo", 20000));
  const args = { ...input({ source: "csv", from: "2026-02-15", through: mar }, [], [cash("2026-03-10", 500)]),
    mode: "opening", as_of: mar, carrying_eur: 160 };
  for (let pass = 0; pass < 2; pass++) {
    const saved = await env.book(args);
    expect(saved.exec.payload).toMatchObject({ status: "opening_stored", usd_amount: 200 });
  }
});

it("X5 b: an overlapping February deposit does not replace January USD", async () => {
  const jan = "2026-01-15", feb = "2026-02-20";
  const env = tool("revaluation", start("fifo", null, [deposit(jan, 90), deposit(feb, 500, 8902)]));
  const conversion = twinConversion(at("2026-01-16"), "EUR", 90, 100);
  for (const row of conversion.rows) row[1] = "CN-5TP3PU57QK";
  const rows = [cash(jan, 90), conversion, cash(feb, 500)];
  for (const [from, through] of [["2026-01-01", basis.as_of], ["2026-02-15", mar]] as const) {
    const saved = await env.book({ ...data(rows, through, from), mode: "opening", as_of: through, expected_usd_holding: 100, carrying_eur: 90 });
    expect(saved.exec.payload, JSON.stringify(saved.dry.payload)).toMatchObject({ status: "opening_stored", usd_amount: 100 });
  }
});

it("X5 b: exclude an unrelated draft at a later opening", async () => {
  const env = tool("revaluation", start("fifo", null, [deposit(first, 500)])), rows = [cash(first, 500)];
  await env.book({ ...data(rows), ...opening, as_of: mar });
  env.ledger.set(9991, { ...hand(9991, "2026-03-25", posting(1550, 420), posting(1020, -420, 71)), title: "Other SAP", registered: false });
  env.ledger.set(8960, { ...hand(8960, "2026-04-15", posting(1550, 100), posting(1120, -100)),
    title: "Lightyear Buy: 1.000000 SAP [efs_fair_value]", document_number: "LY:OR-9SLK3PQ7RT" });
  const args = { ...data([...rows, order("2026-04-15", "SAP", 100)], apr), ...opening, as_of: apr };
  const held = await env.book(args);
  const fixed = await env.book({ ...args, own_entries: [identify(held.dry.payload, 9991)] });
  expect(fixed.exec.payload.status, JSON.stringify(fixed)).toBe("opening_stored");
});

it("X5 b: a purchase paid from the bank before adoption leaves later interest open", async () => {
  const date = "2026-03-30", interest = twinIncome(at("2026-04-01"), "Interest", "EUR", 1);
  interest.rows[0]![1] = "IN-45PV55WMNH";
  const rows = [cash("2026-03-29", 100), order(date, "SAP", 100), interest];
  const base = start("fifo", null, [{ ...hand(9991, date, posting(1550, 100), posting(1020, -100, 71)), title: "Lightyear SAP purchase" }]);
  const env = tool("revaluation", base);
  await env.book({ ...data(rows), ...opening, as_of: mar });
  const income = tool("distributions", { ...base, env });
  const result = await income.book(data(rows, apr));
  expect(income.created[0]?.postings, JSON.stringify(result.dry.payload)).toEqual([posting(1120, 1), posting(8400, -1)]);
});

it("X5 a: moving the opening keeps the purchase answer", async () => {
  const date = "2026-03-30", feb = "2026-02-01", rows = [cash(feb, 1000), order(date, "SAP", 150)];
  const base = start("fifo", null, [deposit(feb, 1000), { ...hand(8961, date, posting(1550, 150), posting(1120, -150)), title: "Lightyear SAP" }]);
  const env = tool("revaluation", base);
  await env.book({ ...data(rows, basis.as_of, feb), ...opening, as_of: basis.as_of });
  const trades = tool("trades", { ...base, env }), args = { ...data(rows, mar, feb), reporting_method: "efs_fair_value", cost_basis: basis };
  const q = (await trades.run({ ...args, dry_run: true })).payload;
  const done = await trades.book({ ...args, own_entries: [identify(q, 8961, "OR-20260330T090000-BUY-EUR-SAP-1")] });
  expect(done.exec.payload.duplicates_skipped).toBe(1);
  const later = tool("revaluation", { ...base, env: trades });
  expect((await later.book({ ...data(rows, mar, feb), ...opening, as_of: mar })).exec.payload.status).toBe("opening_stored");
  const next = tool("trades", { ...base, env: later });
  const lot = { isin: "DE0007164600", acquired_on: date, quantity: "1", carrying_cents: 15000, reference: "OR-9SLK3PQ7RT" };
  const sale = await next.book({ ...reading([...rows, order("2026-04-03", "SAP", 170, "Sell")]), reporting_method: "efs_fair_value", cost_basis: { ...basis, as_of: mar, lots: [lot] } });
  expect(next.created[0]?.postings, JSON.stringify(sale.dry.payload)).toEqual(expect.arrayContaining([posting(1120, 170), posting(1550, -150), posting(8330, -20)]));
});

it("X5 a b: reconciled adjustment leaves the next purchase free", async () => {
  const h = history(1, 10000, 9000), day = "2026-03-10", rows = [order(day, "AMD", 100)];
  await h.call({ ...reading(rows, mar, "csv"), cost_basis: basis });
  h.ledger().set(8961, { ...hand(8961, mar, posting(1550, 10), posting(8500, -10)), title: "Lightyear AMD" });
  rows.push(order("2026-04-02", "AMD", 120, "Sell"), order("2026-04-04", "SAP", 100));
  const lot = { isin: "US0079031078", acquired_on: day, quantity: "1", carrying_cents: 9000, reference: "OR-G8JMP3QT52" };
  const fixed = await h.call({ ...reading(rows), cost_basis: { ...basis, as_of: mar, lots: [lot] } });
  expect(fixed.created, fixed.text).toHaveLength(2);
  expect(fixed.created[0]?.postings).toContainEqual(posting(1550, -90));
  expect(fixed.created[1]?.postings).toContainEqual(posting(1550, 100));
});

it("X5 a: a first SAP order cannot turn an old bank payment into a change to the opening lots", async () => {
  const feb = "2026-02-01", entry = { ...hand(8991, "2026-02-20", posting(1550, 420), posting(1020, -420, 71)), title: "Other SAP" };
  const base = start("fifo", null, [deposit(feb, 40000), entry]), open = tool("revaluation", base);
  const rows = [cash(feb, 40000)];
  await open.book({ ...data(rows, basis.as_of, feb), ...opening, as_of: basis.as_of });
  const conversion = twinConversion(at("2026-03-10"), "EUR", 80, 100);
  for (const row of conversion.rows) row[1] = "CN-5TP3PU57QK";
  rows.push(conversion, order("2026-03-12", "AMD", 100));
  const env = tool("trades", { ...base, env: open }), reporting_method = "efs_fair_value";
  await env.book({ ...reading(rows, mar, "csv"), reporting_method, cost_basis: basis });
  expect(env.created).toHaveLength(1);
  rows.push(order("2026-04-15", "SAP", 100));
  const next = tool("trades", { ...base, env });
  const done = await next.book({ ...input({ source: "mcp", from: "2026-04-01", through: apr, readFrom: feb }, [], rows), reporting_method });
  expect(next.created[0]?.postings, JSON.stringify(done.dry.payload)).toEqual(expect.arrayContaining([posting(1120, -100), posting(1550, 100)]));
});

it("b minor 7: deletion of a hand purchase invalidates the question about its correction", async () => {
  const date = "2026-03-10", entry = { ...hand(8960, date, posting(1550, 90), posting(1120, -90)), title: "Lightyear AMD" };
  const h = history(1, 10000, 9000, [entry]), key = "OR-20260310T090000-BUY-USD-AMD-1";
  const args = { ...reading([order(date, "AMD", 100)], mar, "csv"), cost_basis: basis };
  await h.call(args, "trades", { 8960: [key] });
  h.ledger().set(8961, { ...hand(8961, mar, posting(8500, 10), posting(1550, -10)), title: "Lightyear AMD correction" });
  const question = async () => (await h.call(args)).dry.needs_decision!.find(q => q.journal_id === 8961)!;
  const before = await question();
  h.ledger().delete(8960);
  const after = await question();
  expect(after.question_id).not.toEqual(before.question_id);
  expect((await h.call({ ...args, own_entries: [{ journal_id: 8961, question_id: before.question_id, books: [key] }] })).created).toEqual([]);
});

it.each([1510, 1200])("X5 a credit note with asset %i is no conversion", async account => {
  start("fifo", 0);
  const entry = { ...hand(8901, "2026-03-16", posting(account, -12), posting(5000, -50), posting(2110, 62)), document_number: "CN-INV001", title: "Credit note" };
  const env = setupPoolTool<Payload>("save_lightyear_booking_frequency", { broker_account: 1120, lightyear_account: "TESTACCT1" }, { journals: [entry] });
  (await env.api.readonly.getAccounts()).push({ id: 2110, account_type_est: "Kohustised" }, { id: 5000, account_type_est: "Kulud" }, { id: account, account_type_est: "Varad" });
  expect((await env.run({ frequency: "monthly", effective_from: "2026-03-01" })).result.isError).toBeFalsy();
});
