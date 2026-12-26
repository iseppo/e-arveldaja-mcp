import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { files, forgetBooks, input, start, TODAY, tool, type Books } from "../__fixtures__/lightyear-books.js";
import { withDigest } from "../lightyear/numbers.js";
import { poolOpening, setupPoolTool } from "../__fixtures__/lightyear-pool-harness.js";
import { twinConversion, twinDeposit, twinOrder, type Twin } from "../__fixtures__/lightyear-twin.js";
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
  if (extra.broker_dimension_id) {
    const accounts: { id: number; allows_dimensions?: boolean }[] = await env.api.readonly.getAccounts();
    accounts.find(a => a.id === 1120)!.allows_dimensions = true;
    env.api.readonly.getAccountDimensions.mockResolvedValue([...(await env.api.readonly.getAccountDimensions()),
      ...[27, 28, 33, 34].map(id => ({ accounts_id: 1120, id, is_deleted: false }))]);
  }
  const questions = assign && (await env.run({ ...args, dry_run: true })).payload.needs_decision;
  const answers = questions?.filter(q => q.code === "lightyear_own_entry").map(q => ({ journal_id: q.journal_id, question_id: q.question_id,
    books: q.rows!.flatMap(row => row.reference.match(/(?:OR|WL)-[\w.-]+/)?.[0] ?? []).filter(key => assign!(key, q.journal_id!)) }));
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

const lot = (day: string, carrying_cents: number, isin = "DE0007164600") => ({ acquired_on: "2026-" + day, quantity: "1", reference: day, carrying_cents, isin });

it.each([1.7, 1.6])("a3 b5 shared capitalized EUR %s fees cannot redistribute separate principals", async fee => {
  const rows = [buy("03-03", 100, "AMD", 1, 1), buy("03-09", 100, "AMD", 1, 1), sale("04-14", 110, "AMD")];
  const entries = [hand({ 1550: 90, 1120: -90 }, "2026-03-03", 8901), hand({ 1550: 80, 1120: -80 }, "2026-03-09", 8902),
    hand({ 1550: fee, 1120: -fee }, march, 8903)];
  const first = { ...start("fifo", 20200, entries), opening: poolOpening(20200, 17000 + fee * 100, "1.25", "2026-02-28") };
  const policy = { reporting_method: "efs_micro_abridged_cost" };
  const saved = await call(first, rows, march, { ...basis(), ...policy }, "trades", (key, id) => buys(key) && (id === 8903 || key.includes(id === 8901 ? "20260303" : "20260309")));
  const held = await call(saved, rows, april, policy);
  waits(held, /confirm.*lots/i);
  const lots = [lot("03-03", 9000 + fee * 50, "US0079031078"), lot("03-09", 8000 + fee * 50, "US0079031078")];
  const confirmed = await call(held, rows, march, { ...policy, ...basis(lots, march) });
  expect(confirmed.payload.cost_basis?.closing_lots, confirmed.text).toMatchObject(lots.map(({ carrying_cents }) => ({ carrying_cents })));
  const sold = await call(confirmed, rows, april, policy);
  postings(sold, { 1120: 88, 1550: -(90 + fee / 2), 8335: 2 + fee / 2 });
  expect(sold.payload.cost_basis?.closing_lots).toMatchObject([{ carrying_cents: 8000 + fee * 50 }]);
});

it.each([27, 33])("b2 a rare 2 the purchase at another broker cannot inflate cost on dimension %i", async dimension => {
  const rows = [buy("03-10", 150), sale("04-15", 200)], entry = hand({ 1550: 150, 1120: -150 });
  entry.postings!.find(p => p.accounts_id === 1120)!.accounts_dimensions_id = dimension;
  entry.postings!.push({ accounts_id: 1550, type: "D", amount: 170 }, { accounts_id: 1120, accounts_dimensions_id: dimension + 1, type: "C", amount: 170 });
  const target = { broker_dimension_id: dimension };
  const first = { ...start("fifo", 0, [entry]), opening: { ...poolOpening(0, 0, "1", "2026-02-28"), ...target } };
  const saved = await call(first, rows, march, { ...basis(), ...target }, "trades", buys);
  const held = await call(saved, rows, april, target);
  waits(held, /confirm.*lots/i);
  const sold = await call(held, rows, april, { ...target, ...basis([lot("03-10", 15000)], march) });
  postings(sold, { 1120: 200, 1550: -150, 8330: -50 });
  expect(sold.env.created[0]!.postings).toContainEqual({ accounts_id: 1120, accounts_dimensions_id: dimension, type: "D", amount: 200 });
});

it("a rare 1 a withdrawal outside the monthly journal still ends the old USD balance", async () => {
  const rows = [buy("04-02", 100, "AMD"), twinDeposit(at("04-10"), -100, "USD"), twinConversion(at("04-20"), "EUR", 16.06, 20, .06),
    buy("04-22", 100, "AMD", .1), buy("05-14", 100, "AMD", .1)];
  const entry = hand({ 1120: -90, 1020: 90 }, "2026-04-10");
  entry.postings!.find(p => p.accounts_id === 1020)!.accounts_dimensions_id = 71;
  const saved = await call(start("fifo", 20000, [entry]), rows, april, { ...basis(), ...monthly(april) }, "trades", key => key.startsWith("WL-"));
  postings(saved, { 1550: 88, 1120: -98.06, 8500: 10, 8335: .06 });
  const valued = await call(saved, rows, march, { mode: "revalue", as_of: march, expected_usd_holding: 200 }, "revaluation");
  postings(valued, { 8500: 20, 1120: -20 });
  const held = await call(valued, rows, may, monthly(may));
  expect(held.env.created).toEqual([]);
  expect(held.text).toMatch(/8960.*difference/);
  const corrected = hand({ 1120: -70, 1020: 90, 8500: -20 }, "2026-04-10");
  corrected.postings!.find(p => p.accounts_id === 1020)!.accounts_dimensions_id = 71;
  held.env.ledger.set(8960, corrected);
  const spent = await call(held, rows, may, monthly(may), "trades", key => key.startsWith("WL-"));
  postings(spent, { 1550: 8, 1120: -8 });
  expect(spent.text).not.toContain("-20.00 EUR left");
});

it.each([true, false])("a minor 5 a trade on another broker account leaves this month's frequency open (bare list %s)", async bareList => {
  const journal = hand({ 1550: 151, 1121: -151 }, "2026-03-10");
  journal.document_number = withDigest("LY:OR-20260310T090000-BUY-EUR-SAP-1", journal.effective_date, journal.postings!, id => id < 2000);
  start("fifo", 0);
  const env = setupPoolTool("save_lightyear_booking_frequency", {}, { journals: [journal], ...(bareList ? { bareList } : {}) });
  const args = { lightyear_account: "TESTACCT1", broker_account: 1120, effective_from: "2026-03-01", frequency: "monthly" };
  expect((await env.run(args)).payload).toMatchObject({ saved: true, frequency: "monthly" });
});

it.each(["b", "c"])("%s minor a preview ending before confirmed positions omits future purchases", async example => {
  const orders = example === "b" ? [["03-10", 150]] as const : [["03-07", 90], ["04-02", 110]] as const;
  const rows = orders.map(([day, price]) => buy(day, price)), entries = orders.map(([day, price], i) => hand({ 1120: -price, 1550: price }, "2026-" + day, 8960 + i));
  const end = example === "b" ? march : april, lots = orders.map(([day, price]) => lot(day, 100 * price));
  const saved = await call(start("fifo", 0, entries), rows, end, basis(lots, end), "trades", (key, id) => key.includes(entries[id - 8960]!.effective_date.replaceAll("-", "")));
  expect(saved.payload.cost_basis?.closing_lots, saved.text).toMatchObject(lots);
  const early = await call(saved, rows, example === "b" ? "2026-03-09" : march);
  waits(early, /closing positions.*preview through/i);
  expect(early.payload.cost_basis).toBeUndefined();
  expect((await call(early, rows, end)).payload.cost_basis?.closing_lots).toMatchObject(lots);
});
