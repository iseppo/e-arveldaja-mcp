import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { files, forgetBooks, TODAY } from "../__fixtures__/lightyear-books.js";
import { at, basis, hand, history, mar, posting, reading } from "../__fixtures__/lightyear-property-history.js";
import { twinIncome, twinOrder, type Twin } from "../__fixtures__/lightyear-twin.js";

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

const day = "2026-03-10", sources = ["csv", "mcp"] as const;
type Source = typeof sources[number];
const other = (source: Source) => source === "csv" ? "mcp" : "csv";
const incomeArgs = (rows: Twin[], source: Source) => ({ ...reading(rows, mar, source), income_account: 8330, interest_account: 8400, fund_distribution_account: 8320, fee_account: 8335 });

const usdKey = "IN-20260310T090000-DIVIDEND-USD-AMD";
const purchase = twinOrder(at("2026-03-23"), "Buy", "AMD", 1, 40);

it.each(sources)("does not book a disappeared %s receipt again under a new type or ticker", async source => {
  for (const change of ["type", "ticker", "additional"]) {
    const original = twinIncome(at(day), change === "ticker" ? "Dividend" : "Distribution", "EUR", 100, 15);
    const later = twinIncome(at(day), change === "type" ? "Interest" : "Dividend", "EUR", 100, 15);
    later.rows[0]![1] = "DD-ABCD123456";
    if (change === "ticker") {
      // Only the CSV ticker changed. MCP still names the original symbol.
      const csv = source === "csv" ? original : later;
      csv.rows[0]![2] = "SAP.DE";
    }
    const h = history(1, 0, 0);
    const first = await h.call(incomeArgs([original], source), "distributions");
    expect(first.created, first.text).toHaveLength(1);
    const rows = change === "additional" ? [original, later] : [later];
    const next = await h.call(incomeArgs(rows, other(source)), "distributions");
    expect(next.created, next.text).toHaveLength(change === "additional" ? 1 : 0);
    if (change !== "additional") expect(next.dry.needs_decision).toHaveLength(1);
    const cash = h.live().flatMap(j => j.postings!).filter(p => p.accounts_id === 1120);
    expect(cash.map(p => p.amount)).toEqual(change === "additional" ? [85, 85] : [85]);
  }
});

it.each(sources)("checks a generated %s receipt even if the broker balance is unchanged", async source => {
  for (const edit of ["net", "tax", "reclassified"]) {
    const h = history(2, 0, 0);
    const row = twinIncome(at(day), "Dividend", "USD", 100, 15);
    row.rows[0]![10] = "5";
    row.rows[0]![11] = "80";
    const net = { amount: 80, currency: "USD" };
    row.item.amount = net;
    Object.assign(row.item.details as object, { netAmount: net, fee: { amount: 5, currency: "USD" } });
    const rows = [row, purchase];
    const first = await h.call(incomeArgs(rows, source), "distributions");
    expect(first.created[0]?.postings, first.text).toEqual(expect.arrayContaining([
      posting(1120, 64), posting(8610, 12), posting(8335, 4), posting(8330, -80)]));
    const valid = edit === "reclassified";
    h.live()[0]!.postings = hand(1, day, posting(1120, 64), ...edit === "net" ? [posting(8330, -64)] :
      [posting(8610, valid ? 12 : 10), posting(8335, valid ? 4 : 6), posting(8320, -80)]).postings;
    const next = await h.call(incomeArgs(rows, other(source)), "distributions");
    expect(next.created, next.text).toHaveLength(0);
    expect(next.dry.duplicates_skipped).toBe(valid ? 1 : 0);
    if (!valid) expect(next.text).toContain("gross income, withholding or fee");
    const bought = await h.call({ ...reading(rows, mar, other(source)), cost_basis: basis });
    expect(bought.created, bought.text).toHaveLength(valid ? 1 : 0);
    if (valid) expect(bought.created[0]!.postings).toContainEqual(posting(1550, 32));
  }
});

it.each(sources)("accepts split income credits but flags a new deduction on a clean %s receipt", async source => {
  for (const currency of ["EUR", "USD"] as const) {
    const h = history(5, 0, 0);
    const rows = [twinIncome(at(day), "Dividend", currency, 100)];
    const first = await h.call(incomeArgs(rows, source), "distributions");
    const net = currency === "EUR" ? 100 : 80;
    expect(first.created[0]?.postings, first.text).toContainEqual(posting(1120, net));
    for (const extra of [0, 50]) {
      h.live()[0]!.postings = hand(1, day, posting(1120, net), posting(8330, -40),
        posting(8320, -(net - 40 + extra)), ...extra ? [posting(8335, extra)] : []).postings;
      const next = await h.call(incomeArgs(rows, other(source)), "distributions");
      expect(next.created, next.text).toHaveLength(0);
      expect(next.dry.duplicates_skipped, next.text).toBe(extra ? 0 : 1);
      if (extra) expect(next.text).toContain("gross income, withholding or fee");
    }
  }
});

it.each(sources)("does not treat two cents of missing withholding as rounding for %s", async source => {
  for (const tax of [0, 0.01, 0.02]) {
    const entry = { ...hand(8901, day, posting(1120, 0.10), posting(8330, -0.10)), title: "Lightyear SAP gross" };
    const h = history(3, 0, 0, [entry]);
    const row = twinIncome(at(day), "Dividend", "EUR", 0.10, tax);
    const result = await h.call(incomeArgs([row], source), "distributions", { 8901: ["IN-20260310T090000-DIVIDEND-EUR-SAP"] });
    expect(result.dry.duplicates_skipped, result.text).toBe(tax ? 0 : 1);
    expect(result.created).toEqual([]);
  }
});

it.each(sources)("links a possible pre-start receivable only for the named %s security", async source => {
  for (const ticker of ["AMD", "SAP"]) {
    const accrual = { ...hand(8961, "2026-02-28", posting(1390, 60), posting(8330, -60)), title: ticker + " accrued dividend" };
    const h = history(4, 0, 0, [accrual]);
    const rows = [twinIncome(at(day), "Dividend", "USD", 100, 15), purchase];
    const args = incomeArgs(rows, source);
    const result = await h.call(args, "distributions");
    expect(result.created, result.text).toHaveLength(ticker === "AMD" ? 0 : 1);
    if (ticker !== "AMD") continue;
    h.ledger().set(8962, { ...hand(8962, day, posting(1120, 68), posting(8610, 12), posting(1390, -60), posting(8330, -20)),
      title: "Lightyear AMD collection" });
    const assigned = await h.call(args, "distributions", { 8961: [usdKey], 8962: [usdKey] });
    expect(assigned.dry.duplicates_skipped, assigned.text).toBe(1);
    expect(assigned.created).toEqual([]);
    const trade = await h.call({ ...reading(rows, mar, source), cost_basis: basis });
    expect(trade.created[0]?.postings, trade.text).toContainEqual(posting(1550, 32));
  }
});
