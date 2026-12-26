import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { files, forgetBooks, input, start, TODAY, tool, type Books } from "../__fixtures__/lightyear-books.js";
import { poolOpening } from "../__fixtures__/lightyear-pool-harness.js";
import { twinConversion, twinOrder, type Twin } from "../__fixtures__/lightyear-twin.js";
import type { Journal } from "../types/api.js";

vi.mock("../bounded-read.js", async () => ({ ...await vi.importActual<typeof import("../bounded-read.js")>("../bounded-read.js"), readFileCapped: vi.fn() }));
vi.mock("../file-validation.js", () => ({ resolveFileInput: vi.fn() }));
vi.mock("../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(TODAY + "T12:00:00Z"));
  vi.mocked(resolveFileInput).mockImplementation(async path => ({ path }));
  vi.mocked(readFileCapped).mockImplementation(async (path: unknown) => Buffer.from(files.get(String(path)) ?? ""));
});
afterEach(forgetBooks);

const march = "2026-03-31", april = "2026-04-30", may = "2026-05-31";
const at = (day: string) => "2026-" + day + "T09:00:00Z";
const buy = (day: string, price: number, ticker: "AMD" | "SAP" = "SAP", quantity = 1, fee = 0) => twinOrder(at(day), "Buy", ticker, quantity, price, fee);
const sale = (day: string, price: number, ticker: "AMD" | "SAP" = "SAP", quantity = 1, fee = 0) => twinOrder(at(day), "Sell", ticker, quantity, price, fee);
const signed = { reconciliation_id: "BASIS", complete_statement_confirmed: true, balances_and_fees_reconciled: true };
const basis = (lots: unknown[] = [], as_of = "2026-02-28", method = "fifo") => ({ cost_basis: { ...signed, method, as_of, lots } });
const monthly = (day: string) => ({ monthly_mixed: { ...signed, month: day.slice(0, 7) } });
const hand = (amounts: Record<number, number>, effective_date = march, id = 8960): Journal => ({ id, document_number: "K-" + id, effective_date, operation_type: "ENTRY", registered: true, is_deleted: false,
  postings: Object.entries(amounts).map(([id, amount]) => ({ accounts_id: Number(id), type: amount < 0 ? "C" : "D", amount: Math.abs(amount) })) } as unknown as Journal);
const reading = (twins: Twin[], through: string, month = false) => input({ from: "2026-03-01", through, source: "mcp", ...(month ? { month: through.slice(0, 7) } : {}) }, [], twins);
async function call(books: Books, rows: Twin[], through: string, extra: Record<string, unknown> = {}, name: "trades" | "distributions" | "revaluation" = "trades", assign?: (key: string, id: number) => boolean) {
  const env = tool(name, books), args = { ...reading(rows, through, !!extra.monthly_mixed), ...(name === "trades" ? { reporting_method: "efs_fair_value" } : {}), ...extra };
  if (extra.investment_dimension_id) {
    const accounts: { id: number; allows_dimensions?: boolean }[] = await env.api.readonly.getAccounts();
    accounts.find(a => a.id === 1550)!.allows_dimensions = true;
    env.api.readonly.getAccountDimensions.mockResolvedValue([...(await env.api.readonly.getAccountDimensions()),
      ...[33, 34].map(id => ({ accounts_id: 1550, id, is_deleted: false }))]);
  }
  const questions = assign && (await env.run({ ...args, dry_run: true })).payload.needs_decision;
  const answers = questions?.filter(q => q.code === "lightyear_own_entry").map(q => ({ journal_id: q.journal_id, question_id: q.question_id,
    books: q.rows!.flatMap(row => row.reference.match(/(?:OR|IN|DT)-[\w.-]+/)?.[0] ?? []).filter(key => assign!(key, q.journal_id!)) }));
  if (assign) expect(answers?.length, JSON.stringify(questions)).toBeGreaterThan(0);
  const { dry, exec } = await env.book({ ...args, ...(answers ? { own_entries: answers } : {}) });
  return { ...books, env, text: JSON.stringify([dry.payload, exec.payload]), payload: exec.payload };
}
type Result = Awaited<ReturnType<typeof call>>;
function postings(result: Result, amounts: Record<number, number>) {
  expect(result.env.created, result.text).toHaveLength(1);
  const actual = result.env.created[0]!.postings!.map(p => [p.accounts_id, (p.type === "D" ? 1 : -1) * p.amount!]);
  expect(actual.sort()).toEqual(Object.entries(amounts).map(([id, amount]) => [Number(id), amount]).sort());
}
function waits(result: Result, why: RegExp) {
  expect(result.env.created, result.text).toHaveLength(0);
  expect(result.text).toMatch(why);
}
const buys = (key: string) => key.includes("-BUY-");

it("a1: a monthly difference stays at zero USD before the next conversion", async () => {
  const rows = [buy("04-02", 100, "AMD"), twinConversion(at("04-20"), "EUR", 8.03, 10, .03), buy("05-14", 100, "AMD", .1)];
  const saved = await call(start("fifo", 10000), rows, april, { ...basis(), ...monthly(april) });
  postings(saved, { 1550: 80, 8500: 10, 8335: .03, 1120: -90.03 });
  const valued = await call(saved, rows, march, { mode: "revalue", as_of: march, expected_usd_holding: 100 }, "revaluation");
  postings(valued, { 1120: -10, 8500: 10 });
  const spent = await call(valued, rows, may, monthly(may));
  postings(spent, { 1550: 8, 1120: -8 });
  expect(spent.text).toContain("-10.00 EUR");
});

it("c3: a shared fee journal leaves the separate principal amounts intact", async () => {
  const rows = [buy("03-03", 100, "AMD", 1, 1), buy("03-09", 100, "AMD", 1, 1), sale("04-14", 110, "AMD")];
  const entries = [hand({ 1550: 90, 1120: -90 }, "2026-03-03", 8901), hand({ 1550: 80, 1120: -80 }, "2026-03-09", 8902),
    hand({ 8335: 1.7, 1120: -1.7 }, march, 8903)];
  const first = { ...start("fifo", 20200, entries), opening: poolOpening(20200, 17170, "1.25", "2026-02-28") };
  const saved = await call(first, rows, march, basis(), "trades", (key, id) => buys(key) && (id === 8903 || key.includes(id === 8901 ? "20260303" : "20260309")));
  const held = await call(saved, rows, april);
  waits(held, /confirm.*lots/i);
  const lots = [9000, 8000].map((carrying_cents, i) => ({ carrying_cents, acquired_on: i ? "2026-03-09" : "2026-03-03", isin: "US0079031078", quantity: "1", reference: String(i) }));
  const confirmed = await call(held, rows, march, basis(lots, march));
  expect(confirmed.payload.cost_basis?.closing_lots, confirmed.text).toMatchObject([{ carrying_cents: 9000 }, { carrying_cents: 8000 }]);
  const sold = await call(confirmed, rows, april);
  postings(sold, { 1120: 88, 1550: -90, 8335: 2 });
  expect(sold.payload.cost_basis?.closing_lots).toMatchObject([{ carrying_cents: 8000 }]);
});

it.each([true, false])("b1: a second bank's investment cannot increase the purchase cost (dimensions %s)", async dimensions => {
  const rows = [buy("03-10", 150), sale("04-15", 200)], entry = hand({ 1120: -150, 1020: -170 });
  entry.postings!.find(p => p.accounts_id === 1020)!.accounts_dimensions_id = 71;
  for (const [id, amount] of [[33, 150], [34, 170]] as const) {
    entry.postings!.push({ accounts_id: 1550, type: "D", amount, ...(dimensions ? { accounts_dimensions_id: id } : {}) });
  }
  const target = dimensions ? { investment_dimension_id: 33 } : {};
  const saved = await call(start("fifo", 0, [entry]), rows, march, { ...basis(), ...target }, "trades", buys);
  const held = await call(saved, rows, april, target);
  waits(held, /confirm.*lots/i);
  const sold = await call(held, rows, april, { ...target, ...basis([{ isin: "DE0007164600", acquired_on: "2026-03-10", quantity: "1", reference: "SAP", carrying_cents: 15000 }], march) });
  if (dimensions) expect(sold.env.created[0]?.postings).toContainEqual({ accounts_id: 1550, type: "C", amount: 150, accounts_dimensions_id: 33 });
  postings(sold, { 1120: 200, 1550: -150, 8330: -50 });
});

it("b9: FIFO waits for the order of equal-price lots when fractional sales can differ by one cent", async () => {
  const rows = [twinOrder("2026-03-10T09:00:00.001Z", "Buy", "AMD", 2, 187.51, 1), twinOrder("2026-03-10T09:00:00.900Z", "Buy", "AMD", 1, 187.51, 1),
    sale("04-10", 200, "AMD", 1.1, 1), sale("04-15", 200, "AMD", 1.4, 1)];
  const entries = [hand({ 1120: -300.82, 1550: 300.02, 8335: .8 }, "2026-03-10"), hand({ 1120: -150.81, 1550: 150.01, 8335: .8 }, "2026-03-10", 8961)];
  const initial = { ...start("fifo", 60000, entries), opening: poolOpening(60000, 48000, "1.25", "2026-02-28") };
  const first = await call(initial, rows, march, basis(), "trades", (key, id) => buys(key) && key.endsWith(id === 8960 ? "-2" : "-1"));
  waits(await call(first, rows, april), /difference -0.01 EUR.*payment/i);
  // The broker relief is 300.81 after rounding the first purchase. Keep the two investment amounts.
  first.env.ledger.set(8960, hand({ 1120: -300.81, 1550: 300.02, 8335: .79 }, "2026-03-10"));
  const held = await call(first, rows, april, {}, "trades", key => buys(key) && key.endsWith("-2"));
  waits(held, /same second.*confirm.*lots/i);
  const lots = [2, 1].map(n => ({ isin: "US0079031078", acquired_on: "2026-03-10", reference: "AMD-" + n, quantity: String(n), carrying_cents: 15001 * n }));
  const sold = await call(held, rows, april, basis(lots, march));
  expect(sold.env.created.map(j => j.postings!.find(p => p.accounts_id === 1550)!.amount), sold.text).toEqual([165.01, 210.02]);
  expect(sold.payload.cost_basis?.closing_lots).toMatchObject([{ quantity: "0.5", carrying_cents: 7500 }]);
});
