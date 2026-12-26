import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileCapped } from "../bounded-read.js";
import { resolveFileInput } from "../file-validation.js";
import { lightyearStatementCsv } from "../__fixtures__/lightyear-rows.js";
import { setupPoolTool } from "../__fixtures__/lightyear-pool-harness.js";
import { factsOf } from "../lightyear/account-facts.js";
import type { LightyearFxRevaluationPayload, LightyearTradesPayload } from "./lightyear-investments.js";

vi.mock("../bounded-read.js", async () => ({ ...await vi.importActual<typeof import("../bounded-read.js")>("../bounded-read.js"), readFileCapped: vi.fn() }));
vi.mock("../file-validation.js", () => ({ resolveFileInput: vi.fn() }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));

const monthly = { month: "2024-07", complete_statement_confirmed: true, balances_and_fees_reconciled: true, reconciliation_id: "LY-202406" };
const args = { monthly_mixed: monthly, reporting_method: "efs_micro_abridged_cost" };
const earlier = { id: 8, document_number: "LY:OR-JUNE", registered: true, effective_date: "2024-06-05", is_deleted: false,
  postings: [{ accounts_id: 1550, type: "D" as const, amount: 10 }, { accounts_id: 1120, type: "C" as const, amount: 10 }] };
const common = {
  file_path: "/tmp/AccountStatement-LY-TESTACCT1-2024-06-01_2024-07-31_en.csv", statement_exported_on: "2024-09-10", broker_account: 1120, lightyear_account: "TESTACCT1",
};
const opening = { mode: "opening", as_of: "2024-06-30", expected_usd_holding: 0 };
const start = (journals = [earlier]) => setupPoolTool<LightyearFxRevaluationPayload>("book_lightyear_fx_revaluation", common, { journals });
const trades = (fx: ReturnType<typeof start>) => setupPoolTool<LightyearTradesPayload>("book_lightyear_trades", {
  ...common, investment_account: 1550, fee_account: 8335, gain_loss_account: 8330, loss_account: 8335,
}, { journals: [...fx.ledger.values()], store: fx.store });
const august = { ...args, monthly_mixed: { ...monthly, month: "2024-08" },
  file_path: "/tmp/AccountStatement-LY-TESTACCT1-2024-07-18_2024-08-31_en.csv" };
const loadAugust = () => vi.mocked(readFileCapped).mockResolvedValue(Buffer.from(lightyearStatementCsv([
  ["12/08/2024 11:15:16", "OR-AUG", "AMD", "US0079031078", "Buy", "1", "EUR", "25", "25.50", "", "0.50", "25", "0"],
])));

beforeEach(() => {
  vi.mocked(resolveFileInput).mockImplementation(async input => ({ path: input }));
  vi.mocked(readFileCapped).mockResolvedValue(Buffer.from(lightyearStatementCsv([
    ["10/07/2024 11:15:16", "OR-JULY", "AMD", "US0079031078", "Buy", "1", "EUR", "25", "25.50", "", "0.50", "25", "0"],
  ])));
});

describe("mid-year switch from individual trades to a monthly register", () => {
  it.each(["efs_micro_abridged_cost", "efs_fair_value"])("requires reconciliation and leaves earlier journals intact (%s)", async reporting_method => {
    const fx = start();
    expect((await trades(fx).run({ ...args, reporting_method })).payload.plan_handle).toBeUndefined();
    expect((await fx.book(opening)).exec.payload.status).toBe("opening_stored");
    const env = trades(fx);
    const { dry, exec } = await env.book({ ...args, reporting_method });
    expect(dry.payload.month).toMatchObject({ reconciliation_id: "LY-202406", details_sha256: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(exec.payload.unconfirmed_journal_ids).toEqual([9001]);
    expect(env.ledger.get(8)).toEqual(earlier);
    expect(env.create).toHaveBeenCalledOnce();
  });

  it("names drafts, asks about edited monthly journals and trusts entries before the start", async () => {
    const fx = start();
    await fx.book(opening);
    const env = trades(fx);
    await env.book(args);
    loadAugust();
    const dry = await env.run(august);
    expect(dry.payload.created).toBe(1);
    expect(dry.payload.warnings?.join(" ")).toMatch(/9001.*unconfirmed/);
    env.ledger.get(9001)!.registered = true;
    expect((await env.run(august)).payload.plan_handle).toBeDefined();
    const saved = structuredClone(env.ledger.get(9001)!);
    env.ledger.get(9001)!.postings![0]!.amount += 1;
    const edited = await env.run(august);
    expect(edited.payload.needs_decision).toMatchObject([{ journal_id: 9001 }]);
    expect(edited.payload.created).toBe(1);
    env.ledger.set(9001, saved);
    env.ledger.get(8)!.document_number = "changed";
    expect((await env.run(august)).payload.created).toBe(1);
  });

  it("can confirm a new start after an ordinary monthly entry, once registered", async () => {
    const fx = start([]);
    await fx.book(opening);
    const env = trades(fx);
    await env.book(args);
    fx.ledger.set(9001, env.ledger.get(9001)!);
    const next = { ...opening, as_of: "2024-07-31" };
    expect((await fx.run(next)).payload.plan_handle).toBeUndefined();
    env.ledger.get(9001)!.registered = true;
    expect((await fx.book(next)).exec.payload.status).toBe("opening_stored");
    loadAugust();
    expect((await env.run(august)).payload.created).toBe(1);
  });

  it.each([true, false])("holds the plan if reconciled journals change (sparse list %s)", async sparse => {
    const env = start();
    if (sparse) env.api.journals.listAll.mockImplementation(async () =>
      [...env.ledger.values()].map(row => ({ ...row, postings: [] })));
    const preview = await env.run(opening);
    expect(preview.payload.plan_handle).toBeDefined();
    env.ledger.get(8)!.postings![0]!.amount = 99;
    const exec = await env.run({ ...opening, plan_handle: preview.payload.plan_handle, dry_run: false });
    expect(exec.result.isError).toBe(true);
    expect(factsOf("start")).toEqual([]);
    expect(env.create).not.toHaveBeenCalled();
  });

  it("never uses the reconciliation to clear a draft, partial month or bad cut-off", async () => {
    const env = start();
    for (const change of [{ registered: false }, { effective_date: "2024-07-01" }]) {
      env.ledger.set(8, { ...earlier, ...change });
      expect((await env.run(opening)).payload.plan_handle).toBeUndefined();
    }
    env.ledger.set(8, { ...earlier, document_number: "LY:OR-JULY" });
    expect((await env.run({ ...opening, as_of: "2024-06-04" })).payload.plan_handle).toBeUndefined();
    expect((await env.book(opening)).exec.payload.status).toBe("opening_stored");
    const july = trades(env), held = (await july.run(args)).payload;
    expect(held.needs_decision).toMatchObject([{ journal_id: 8 }]);
    expect(july.create).not.toHaveBeenCalled();
    const answer = { journal_id: 8, question_id: held.needs_decision![0]!.question_id, books: [] };
    expect((await july.book({ ...args, own_entries: [answer] })).exec.payload.created).toBe(1);
  });
});
