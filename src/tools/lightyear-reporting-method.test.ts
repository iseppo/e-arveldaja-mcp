import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileCapped } from "../bounded-read.js";
import { resolveFileInput } from "../file-validation.js";
import { lightyearStatementCsv } from "../__fixtures__/lightyear-rows.js";
import { poolOpening, rateFetch, setupPoolTool } from "../__fixtures__/lightyear-pool-harness.js";
import { accountFacts } from "../lightyear/account-facts.js";
import { movementStore } from "../lightyear/movement-list.js";
import type { LightyearTradesPayload } from "./lightyear-investments.js";

vi.mock("../bounded-read.js", async () => ({ ...await vi.importActual<typeof import("../bounded-read.js")>("../bounded-read.js"), readFileCapped: vi.fn() }));
vi.mock("../file-validation.js", () => ({ resolveFileInput: vi.fn() }));
vi.mock("../progress.js", () => ({ reportProgress: vi.fn() }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));

const micro = "efs_micro_abridged_cost";
const fair = "efs_fair_value";
const tool = () => setupPoolTool<LightyearTradesPayload>("book_lightyear_trades", {
  investment_account: 1550, broker_account: 1120, fee_account: 8335, gain_loss_account: 8330, loss_account: 8335, fx_account: 8500,
}, { pool: [poolOpening(12000, 10800, "1.1111")], fetch: rateFetch("1.2500") });
const trade = (day: string, ref: string, currency: string, type = "Buy") =>
  [day + "/03/2026 10:00:00", ref, "AMD", "US0079031078", type, "1", currency, type === "Buy" ? "99" : "100", "100", "0", "1", "99", "0"];
const conversion = (day: string, usd: number) => [
  [day + "/03/2026 10:00:00", "CN-" + day, "", "", "Conversion", "0", "EUR", "0", String(-usd * 0.8 - 0.3), "1.25", "0.30", String(-usd * 0.8), "0"],
  [day + "/03/2026 10:00:00", "CN-" + day, "", "", "Conversion", "0", "USD", "0", String(usd), "0.8", "0", String(usd), "0"],
];
function load(...rows: string[][]) {
  vi.mocked(readFileCapped).mockImplementation(async path => Buffer.from(path === "/tmp/CapitalGainsStatement-gains,FIFO.csv"
    ? "Date,Ticker,Name,ISIN,Country,Fees (EUR),Quantity,Cost Basis (EUR),Proceeds (EUR),Capital Gains (EUR)\n20/03/2026 10:00:00,AMD,AMD,US0079031078,US,1,1,80,100,20\n"
    : lightyearStatementCsv(rows)));
}
beforeEach(() => {
  vi.mocked(resolveFileInput).mockImplementation(async input => ({ path: input }));
});

describe("Lightyear explicit purchase fee policy", () => {
  it.each([micro, fair])("keeps funding and realised FX unchanged, whatever account takes the conversion fee (%s)", async reporting_method => {
    load(trade("10", "OR-EUR", "EUR"), ...conversion("11", 100), trade("11", "OR-PAIR", "USD"),
      trade("12", "OR-HELD", "USD"), ...conversion("13", 80), trade("13", "OR-PART", "USD"));
    const env = tool();
    const args = { reporting_method };
    const { dry, exec } = await env.book(args);
    expect(dry.payload.created).toBe(6);
    expect(exec.payload.created).toBe(6);
    const cost = reporting_method === micro;
    expect(exec.payload.fee_policy).toMatchObject({ trade_fee: cost ? "capitalized" : "expensed", fx_conversion_fee: "expensed" });
    const posting = (account: number, amount: number, type = "D") => ({ accounts_id: account, amount, type });
    const fee = (amount: number) => cost ? [] : [posting(8335, amount)];
    // Each exchange comes right before one purchase, so at cost its fee belongs to that share.
    const usd = [posting(1550, cost ? 80 : 79.2), ...fee(0.8)], conversionFee = [posting(cost ? 1550 : 8335, 0.3), posting(1120, 0.3, "C")];
    const sorted = (rows: object[]) => [...rows].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    expect(env.created.map(j => sorted(j.postings!))).toEqual([
      [posting(1550, cost ? 100 : 99), ...fee(1), posting(1120, 100, "C")],
      conversionFee,
      // 100 of 220 USD at 188, 100 of 120 at 102.55, then all 100 at 81.09.
      [...usd, posting(8500, 5.45), posting(1120, 85.45, "C")],
      [...usd, posting(8500, 5.46), posting(1120, 85.46, "C")],
      conversionFee,
      [...usd, posting(8500, 1.09), posting(1120, 81.09, "C")],
    ].map(sorted));
    for (const id of [9001, 9003, 9004, 9006]) expect(env.ledger.get(id)?.title).toContain(`[${reporting_method}]`);
    expect(env.ledger.get(9002)?.title).not.toContain(reporting_method);
    expect(env.ledger.get(9005)?.title).not.toContain(reporting_method);
    expect((await env.run(args)).payload.duplicates_skipped).toBe(6);
    expect(env.create).toHaveBeenCalledTimes(6);
  });

  it.each(["EUR", "USD"])("retains %s purchase treatment after rename and blocks fallback and fee-exclusive sales", async currency => {
    const env = tool();
    load(trade("12", "OR-BUY", currency));
    await env.book({ reporting_method: micro });
    // The saved choice is used when the call names none. Another one is refused.
    expect((await env.run()).payload).toMatchObject({ created: 0, duplicates_skipped: 1, pending_duplicate_journal_ids: [9001], reporting_method: micro });
    expect((await env.run({ reporting_method: fair })).payload).toMatchObject({ category: "lightyear_reporting_method" });
    env.ledger.get(9001)!.document_number = "renamed";
    const retry = await env.run({ reporting_method: micro });
    expect(retry.result.isError || retry.payload.created === 0).toBe(true);
    expect(retry.payload).toMatchObject({ created: 0, needs_decision: [{ journal_id: 9001 }] });
    env.ledger.get(9001)!.document_number = env.created[0]!.document_number!;
    load(trade("12", "OR-BUY", currency), trade("14", "OR-NEXT", "EUR"));
    expect((await env.run({ reporting_method: fair })).result.isError).toBe(true);
    for (const args of [{}, { reporting_method: micro }]) expect((await env.run(args)).payload).toMatchObject({ created: 1, reporting_method: micro });
    load(trade("12", "OR-BUY", currency), trade("20", "OR-SALE", "EUR", "Sell"));
    const gains = { capital_gains_file: "/tmp/CapitalGainsStatement-gains,FIFO.csv" };
    expect((await env.run(gains)).result.content[0]!.text).toContain("carrying value");
    const held = await env.run({ ...gains, reporting_method: micro });
    expect(held.payload.results.find(row => row.type === "Sell")).toMatchObject({ status: "skipped", skip_reason: expect.stringMatching(/carrying value/) });
    expect(env.create).toHaveBeenCalledOnce();
  });

  it("detects missing policy history from a previously posted purchase", async () => {
    const env = tool();
    load(trade("12", "OR-MICRO", "EUR"));
    await env.book({ reporting_method: micro });
    movementStore.replace([]);
    load(trade("14", "OR-NEW", "EUR"));
    // Its entry is not one of this reading, so the owner is asked about it first.
    expect((await env.run()).payload).toMatchObject({ created: 0, needs_decision: [{ journal_id: 9001 }] });
    expect(env.create).toHaveBeenCalledOnce();
  });

  it.each(["saved", "not saved"])("does not silently switch a prior expense to the micro basis (%s)", async remembered => {
    const env = tool();
    load(trade("12", "OR-FAIR", "EUR"));
    await env.book({ reporting_method: fair });
    // As an earlier version left it.
    if (remembered === "not saved") accountFacts.replace(accountFacts.read()!.filter(fact => fact.kind !== "fee_method"));
    load(trade("12", "OR-FAIR", "EUR"), trade("14", "OR-NEW", "USD"));
    expect((await env.run({ reporting_method: micro })).result.isError).toBe(true);
    expect((await env.run({ reporting_method: fair })).payload.created).toBe(1);
    expect(env.create).toHaveBeenCalledOnce();
  });

  it("does not simulate proceeds of an unsupported USD disposal", async () => {
    load(trade("20", "OR-SALE", "USD", "Sell"), trade("21", "OR-LATER", "USD"));
    const env = tool();
    const preview = await env.run({ reporting_method: micro, capital_gains_file: "/tmp/CapitalGainsStatement-gains,FIFO.csv" });
    expect(preview.payload.created).toBe(0);
    expect(preview.payload.skipped).toBe(2);
    expect(preview.payload.results[0]?.skip_reason).toMatch(/carrying value/);
  });
});
