import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileCapped } from "../bounded-read.js";
import { resolveFileInput } from "../file-validation.js";
import { lightyearStatementCsv } from "../__fixtures__/lightyear-rows.js";
import { setupPoolTool } from "../__fixtures__/lightyear-pool-harness.js";
import type { LightyearTradesPayload } from "./lightyear-investments.js";

vi.mock("../bounded-read.js", async () => ({ ...await vi.importActual<typeof import("../bounded-read.js")>("../bounded-read.js"), readFileCapped: vi.fn() }));
vi.mock("../file-validation.js", () => ({ resolveFileInput: vi.fn() }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));

const transition = { through: "2024-06-30", reconciliation_id: "LY-202406", balances_and_fees_reconciled: true };
const monthly = { month: "2024-07", reporting_method: "efs_micro_abridged_cost", complete_statement_confirmed: true, listed_equities_confirmed: true };
const args = { monthly_eur_buys: { ...monthly, transition } };
const earlier = { id: 8, document_number: "LY:OR-JUNE", registered: true, effective_date: "2024-06-05", is_deleted: false,
  postings: [{ accounts_id: 1550, type: "D" as const, amount: 10 }, { accounts_id: 1120, type: "C" as const, amount: 10 }] };
const tool = () => setupPoolTool<LightyearTradesPayload>("book_lightyear_trades", {
  file_path: "/tmp/AccountStatement-LY-TESTACCT1-2024-07-01_2024-07-31_en.csv", investment_account: 1550,
  broker_account: 1120, lightyear_account: "TESTACCT1", fee_account: 8335, gain_loss_account: 8330, loss_account: 8335,
}, { journals: [earlier] });

beforeEach(() => {
  vi.mocked(resolveFileInput).mockImplementation(async input => ({ path: input }));
  vi.mocked(readFileCapped).mockResolvedValue(Buffer.from(lightyearStatementCsv([
    ["10/07/2024 11:15:16", "OR-JULY", "AMD", "US0079031078", "Buy", "1", "EUR", "25", "25.50", "", "0.50", "25", "0"],
  ])));
});

describe("mid-year switch from individual trades to a monthly register", () => {
  it.each(["efs_micro_abridged_cost", "efs_fair_value"])("requires reconciliation and leaves earlier journals intact (%s)", async reporting_method => {
    const env = tool();
    const settings = { ...monthly, reporting_method };
    expect((await env.run({ monthly_eur_buys: settings })).payload.plan_handle).toBeUndefined();
    const { dry, exec } = await env.book({ monthly_eur_buys: { ...settings, transition } });
    expect(dry.payload.monthly_summary).toMatchObject({ transition, prior_orders_sha256: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(exec.payload.unconfirmed_journal_ids).toEqual([9001]);
    expect(env.ledger.get(8)).toEqual(earlier);
    expect(env.create).toHaveBeenCalledOnce();
  });
  it("reuses the signed cut-off only after the first monthly draft has been registered", async () => {
    const env = tool();
    await env.book(args);
    vi.mocked(readFileCapped).mockResolvedValue(Buffer.from(lightyearStatementCsv([
      ["12/08/2024 11:15:16", "OR-AUG", "AMD", "US0079031078", "Buy", "1", "EUR", "25", "25.50", "", "0.50", "25", "0"],
    ])));
    const august = { monthly_eur_buys: { ...monthly, month: "2024-08" },
      file_path: "/tmp/AccountStatement-LY-TESTACCT1-2024-08-01_2024-08-31_en.csv" };
    expect((await env.run(august)).payload.plan_handle).toBeUndefined();
    env.ledger.get(9001)!.registered = true;
    expect((await env.run(august)).payload.plan_handle).toBeDefined();
    const saved = structuredClone(env.ledger.get(9001)!);
    env.ledger.get(9001)!.postings![0]!.amount += 1;
    expect((await env.run(august)).payload.plan_handle).toBeUndefined();
    env.ledger.set(9001, saved);
    env.ledger.get(8)!.document_number = "changed";
    expect((await env.run(august)).payload.plan_handle).toBeUndefined();
  });
  it("cannot declare the first switch after an ordinary monthly entry", async () => {
    const env = tool();
    env.ledger.clear();
    await env.book({ monthly_eur_buys: monthly });
    env.ledger.get(9001)!.registered = true;
    vi.mocked(readFileCapped).mockResolvedValue(Buffer.from(lightyearStatementCsv([
      ["12/08/2024 11:15:16", "OR-AUG", "AMD", "US0079031078", "Buy", "1", "EUR", "25", "25.50", "", "0.50", "25", "0"],
    ])));
    const august = { monthly_eur_buys: { ...monthly, month: "2024-08", transition: { ...transition, through: "2024-07-31" } },
      file_path: "/tmp/AccountStatement-LY-TESTACCT1-2024-08-01_2024-08-31_en.csv" };
    expect((await env.run(august)).payload.plan_handle).toBeUndefined();
  });
  it.each([true, false])("holds the plan if reconciled journals change (sparse list %s)", async sparse => {
    const env = tool();
    if (sparse) env.api.journals.listAll.mockImplementation(async () =>
      [...env.ledger.values()].map(row => ({ ...row, postings: [] })));
    const preview = await env.run(args);
    expect(preview.payload.plan_handle).toBeDefined();
    env.ledger.get(8)!.postings![0]!.amount = 99;
    await env.run({ ...args, plan_handle: preview.payload.plan_handle, dry_run: false });
    expect(env.create).not.toHaveBeenCalled();
  });
  it("never uses the reconciliation to clear a draft, duplicate, partial month or bad cut-off", async () => {
    const env = tool();
    for (const change of [{ registered: false }, { document_number: "LY:OR-JULY" }, { effective_date: "2024-07-01" }]) {
      env.ledger.set(8, { ...earlier, ...change });
      expect((await env.run(args)).payload.plan_handle).toBeUndefined();
    }
    env.ledger.set(8, earlier);
    expect((await env.run({ monthly_eur_buys: { ...monthly, transition: { ...transition, through: "2024-06-29" } } })).payload.plan_handle).toBeUndefined();
  });
});
