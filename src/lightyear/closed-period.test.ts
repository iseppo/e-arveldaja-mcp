import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { twinDeposit, twinIncome, twinOrder, twinPages, type Twin } from "../__fixtures__/lightyear-twin.js";
import type { Account, Journal, Posting } from "../types/api.js";
import { closedAccountIssue, closedActivityDigest, unrelatedInvestments } from "./closed-period.js";
import { HISTORY_FROM, openActivity } from "./mcp-activity.js";

const today = "2026-04-15", as_of = "2026-02-28";
const from = "2026-03-01", through = "2026-03-31";
const deposit = twinDeposit("2025-02-01T10:00:00Z", 50);
const purchase = twinOrder("2025-02-02T10:00:00Z", "Buy", "SAP", 1, 10);
const late = twinIncome("2026-02-27T11:00:00Z", "Interest", "EUR", 1, 0, "2026-03-01T11:00:00Z");
const rows = [deposit, purchase, late];
const source = (history: Twin[] = rows) => ({ account_id: "example", read_from: HISTORY_FROM,
  from, through, booked_through: today, pages: twinPages(history) });
async function opened(raw: unknown) {
  const result = await openActivity(raw, "closed-period-test", vi.fn());
  if (!result.activity) throw new Error(result.failure?.reason);
  return result;
}
async function digest(raw: unknown) {
  const { activity, input } = await opened(raw);
  return closedActivityDigest(activity, input, as_of);
}

describe("complete historical activity", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(today + "T12:00:00Z"));
  });
  afterEach(() => { vi.useRealTimers(); });
  it("ignores the display period and later movements but includes late bookings before the cutoff", async () => {
    const expected = await digest({ ...source(), from: HISTORY_FROM, through: as_of });
    expect(await digest(source([...rows, twinDeposit("2026-03-20T14:00:00Z", 5)]))).toBe(expected);
    expect(await digest(source([deposit, purchase]))).not.toBe(expected);
    expect(await digest(source([...rows, purchase]))).not.toBe(expected);
    expect(await digest(source([deposit, twinOrder("2025-02-02T10:00:00Z", "Buy", "SAP", 1, 9.99, 0.01), late]))).not.toBe(expected);
  });
  it("distinguishes original instrument IDs even when the displayed code and all totals agree", async () => {
    const other = structuredClone(source()), response = other.pages[0]!.response;
    Object.assign(response.instruments, { OTHER: response.instruments.SAP });
    response.items.find(i => i.instrumentId === "SAP")!.instrumentId = "OTHER";
    expect(await digest(other)).not.toBe(await digest(source()));
    expect(await digest({ ...source(), account_id: "another" })).not.toBe(await digest(source()));
  });
  it("permits a complete cached reading for comparisons only, never for a draft", async () => {
    const fresh = await opened(source()), cached = await opened({ activity_ref: fresh.activity_ref });
    const expected = closedActivityDigest(fresh.activity, fresh.input, as_of);
    expect(() => closedActivityDigest(cached.activity, cached.input, as_of)).toThrow(/fresh/);
    expect(closedActivityDigest(cached.activity, cached.input, as_of, { readOnly: true })).toBe(expected);
    vi.setSystemTime(new Date("2026-04-16T00:00:00Z"));
    expect(() => closedActivityDigest(cached.activity, cached.input, as_of, { readOnly: true })).toThrow(/today/);
  });
});

const scope = { broker_account: 1020, broker_dimension_id: 70, lightyear_account: "EXAMPLE" };
const target = { scope, investment_account: 1550, investment_dimension_id: 91, as_of };
const banks = new Set(["1020/71", "1020/70"]);
const line = (amount: number, accounts_id: number, dimension?: number): Posting => ({
  accounts_id, accounts_dimensions_id: dimension, type: amount < 0 ? "C" : "D", amount: Math.abs(amount),
});
const transaction = (id: number, ...postings: Posting[]): Journal => ({
  id, postings, effective_date: as_of, operation_type: "TRANSACTION", registered: true, is_deleted: false,
});
const bought = transaction(1, line(101.01, 1550, 91), line(-101.01, 1020, 71));
const sold = transaction(2, line(-51, 1550, 91), line(61, 1020, 71), line(-10, 8330));
describe("closed-period targets", () => {
  const chart = [1020, 1550].map(id => ({ id, is_valid: true, account_type_est: "Varad", allows_dimensions: true })) as Account[];
  const dimensions = [{ accounts_id: 1020, id: 70, title_est: "Maakler" }, { accounts_id: 1550, id: 91, title_est: "Aktsiad" }];
  it.each([1020, 1550])("requires one active account and its exact active dimension for %d", id => {
    expect(closedAccountIssue(scope, target, chart, dimensions)).toBeUndefined();
    for (const change of [{ is_disabled: true }, { is_deleted: true }, { is_valid: false }, { allows_dimensions: false }, { account_type_est: "Tulud" }])
      expect(closedAccountIssue(scope, target, chart.map(a => a.id === id ? { ...a, ...change } : a), dimensions)).toBeTruthy();
    expect(closedAccountIssue(scope, target, chart, dimensions.map(d => ({ ...d, is_deleted: d.accounts_id === id })))).toBeTruthy();
    expect(closedAccountIssue(scope, target, chart, [...dimensions, dimensions.find(d => d.accounts_id === id)!])).toBeTruthy();
  });
});
describe("shared investment balance", () => {
  it("counts signed asset cents, including realised gains and both loss accounts", () => {
    const losses = [8330, 8335].map((id, i) => transaction(i + 3, line(-10, 1550, 91), line(8, 1020, 71), line(2, id)));
    expect(unrelatedInvestments(target, [bought, sold, ...losses], banks, [1, 2, 3, 4])).toEqual({ ok: true, cents: 3001 });
    expect(unrelatedInvestments(target, [sold], banks, [2], 5100)).toEqual({ ok: true, cents: -5100 });
  });
  it("reports the first negative day despite a later purchase, independently of ledger order", () => {
    const sale = { ...sold, effective_date: "2026-02-26" };
    for (const ledger of [[bought, sale], [sale, bought]]) {
      expect(unrelatedInvestments(target, ledger, banks, [1, 2], 5000)).toEqual({
        ok: true, cents: 5001, firstNegative: { as_of: sale.effective_date, cents: -100 },
      });
    }
    expect(unrelatedInvestments(target, [sold, bought], banks, [1, 2])).toEqual({ ok: true, cents: 5001 });
    expect(unrelatedInvestments(target, [bought], banks, [1], Number.MAX_SAFE_INTEGER).ok).toBe(false);
  });
  it.each(["OR", "IN", "DD", "RW", "CN", "DT", "WL"])("rejects a broker %s reference even with a digest suffix", prefix => {
    for (const document_number of [prefix + "-1234567890", prefix + "-1234567890 #123456789012",
      " LY:" + prefix + "-1234567890 #123456789abc ", prefix.toLowerCase() + "-ABC123 #123456789012"]) {
      expect(unrelatedInvestments(target, [{ ...bought, document_number }], banks, [1]).ok).toBe(false);
    }
  });
  it("allows unrelated bank document numbers containing a transfer prefix away from the start", () => {
    const journal = { ...bought, document_number: "BANK-DT-20260228120000" };
    expect(unrelatedInvestments(target, [journal], banks, [1])).toEqual({ ok: true, cents: 10101 });
  });
  it.each([
    { ...bought, registered: false }, { ...bought, is_deleted: true }, { ...bought, effective_date: from },
    { ...bought, parent_id: 3 }, { ...bought, title: "Lightyear purchase" },
    { ...bought, document_number: "LY:OR-abc".toUpperCase() }, { ...bought, operation_type: "ENTRY" },
    transaction(1, line(10, 1550, 90), line(-10, 1020, 71)),
    transaction(1, line(10, 1550, 91), line(-10, 1020, 70)),
    transaction(1, line(10, 1550, 91), line(-10, 1020, 72)),
    transaction(1, line(10, 1550, 91), line(-9.99, 1020, 71)),
    transaction(1, line(10.001, 1550, 91), line(-10.001, 1020, 71)),
    transaction(1, line(10, 1550, 91), line(-8, 1020, 71), line(-2, 8330)),
    transaction(1, line(-10, 1550, 91), line(8, 1020, 71), line(2, 8610)),
  ])("rejects ambiguous or unverified allocations (#%#)", journal => {
    expect(unrelatedInvestments(target, [journal], banks, [1]).ok).toBe(false);
  });
  it("requires distinct IDs with one original journal and no later reversal", () => {
    expect(unrelatedInvestments(target, [bought], banks, [1, 1]).ok).toBe(false);
    expect(unrelatedInvestments(target, [bought, bought], banks, [1]).ok).toBe(false);
    expect(unrelatedInvestments(target, [bought, { ...sold, parent_id: 1, effective_date: from }], banks, [1]).ok).toBe(false);
  });
});
