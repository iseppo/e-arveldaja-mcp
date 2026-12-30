import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forgetBooks, freshBooks, input, MARCH_FIRST, MARCH_LAST, TODAY, tool } from "../__fixtures__/lightyear-books.js";
import { poolOpening } from "../__fixtures__/lightyear-pool-harness.js";
import { hand, posting } from "../__fixtures__/lightyear-property-history.js";
import { twinIncome } from "../__fixtures__/lightyear-twin.js";
import { accountFacts, factsOf } from "../lightyear/account-facts.js";
import { reviewedLedgerDigest } from "../lightyear/coverage.js";
import { openActivity } from "../lightyear/mcp-activity.js";
import { positionsDigest } from "../lightyear/positions.js";
import type { Journal } from "../types/api.js";

vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));
vi.mock("../progress.js", () => ({ reportProgress: vi.fn() }));

const original = "acct-reviewed", other = "acct-unrelated";
const activity = (account: string) => input({ source: "mcp", from: MARCH_FIRST, through: MARCH_LAST, account }, [],
  [twinIncome("2026-03-10T12:00:00Z", "Interest", "EUR", 5)]);
function setup(name: "trades" | "distributions" | "revaluation", reviewed = true, options: { journals?: Journal[]; bareList?: true } = {}) {
  const opening = poolOpening(0, 0, "1", "2026-02-28");
  const investment = { investment_account: 1550, investment_dimension_id: null };
  if (reviewed) opening.historical_review = {
    ...investment, as_of: opening.as_of, review_id: "a".repeat(64), links: [], reporting_method: "efs_fair_value",
    account_digest: createHash("sha256").update(original).digest("hex"),
    ledger_sha256: reviewedLedgerDigest(options.journals ?? [], opening, opening.as_of, investment), positions_sha256: positionsDigest([], "fifo"),
  };
  return tool(name, { opening, method: "fifo", lots: [], usd: 0, text: "", ...options });
}

beforeEach(() => {
  freshBooks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(TODAY + "T12:00:00Z"));
});
afterEach(forgetBooks);

describe("Lightyear historical opening evidence during a batch", () => {
  const receipts = () => input({ source: "mcp", from: MARCH_FIRST, through: MARCH_LAST, account: original }, [],
    [twinIncome("2026-03-10T12:00:00Z", "Interest", "EUR", 5), twinIncome("2026-03-12T12:00:00Z", "Interest", "EUR", 7)]);
  const prior = () => hand(8801, "2025-12-01", posting(1120, 3), posting(8330, -3));

  it.each(["investment", "parent", "rate", "missing ID"] as const)("stops after the first draft if the historical %s evidence changes", async change => {
    const env = setup("distributions", true, { journals: [prior()], bareList: true });
    const create = env.create.getMockImplementation()!;
    env.create.mockImplementationOnce(async command => {
      const result = await create(command);
      if (change === "investment" || change === "missing ID") {
        const adjustment = hand(9010, "2026-02-28", posting(1550, 1.23), posting(1020, -1.23));
        if (change === "missing ID") delete adjustment.id;
        env.ledger.set(9010, adjustment);
      } else if (change === "parent") env.ledger.get(8801)!.parent_id = 12;
      else env.ledger.get(8801)!.currency_rate = 1.25;
      return result;
    });
    const { exec } = await env.book(receipts());
    expect(exec.payload).toMatchObject({ execution_report: {
      status: "partial_execution", stop_reason: { command_id: "ly-dist-1", code: "lightyear_books_changed" },
      known_object_ids: [{ entity_id: 9001 }], automatic_retry_forbidden: true, fresh_preview_required: true,
    } });
    expect(env.create).toHaveBeenCalledTimes(1);
    expect(factsOf("unfinished")).toEqual([]);
  });

  it("accepts its own later drafts and avoids another full ledger request per entry", async () => {
    const env = setup("distributions", true, { journals: [prior()], bareList: true });
    const { exec } = await env.book(receipts());
    expect(exec.payload).toMatchObject({ execution_report: { status: "completed", known_object_ids: [{ entity_id: 9001 }, { entity_id: 9002 }] } });
    expect(env.create).toHaveBeenCalledTimes(2);
    expect(env.api.journals.listAllWithPostings).toHaveBeenCalledTimes(2);
    expect(factsOf("unfinished")).toEqual([]);
  });

  it("checks a conflicting list header inside the create lock, even if the detail still looks unchanged", async () => {
    const env = setup("distributions", true, { journals: [prior()], bareList: true });
    const list = env.api.journals.listAll.getMockImplementation()!;
    let checks = 0;
    env.api.journals.listAll.mockImplementation(async () => {
      const entries = await list();
      // The first read prepares the command. The second runs under its booking key lock.
      if (env.created.length === 1 && ++checks === 2) entries.find(j => j.id === 8801)!.parent_id = 12;
      return entries;
    });
    const { exec } = await env.book(receipts());
    expect(exec.payload).toMatchObject({ execution_report: {
      status: "partial_execution", stop_reason: { command_id: "ly-dist-1", code: "lightyear_books_changed" },
      known_object_ids: [{ entity_id: 9001 }],
    } });
    expect(env.create).toHaveBeenCalledTimes(1);
    expect(factsOf("unfinished")).toEqual([]);
  });
});

describe("Lightyear historical opening account", () => {
  it.each(["trades", "distributions", "revaluation"] as const)("blocks %s from a different MCP account under the same statement code", async name => {
    const env = setup(name), before = env.store.read();
    const options = name === "revaluation" ? { mode: "revalue", as_of: MARCH_LAST, expected_usd_holding: 0 } : {};
    const { payload } = await env.run({ ...activity(other), ...options });
    expect(payload).toMatchObject({ category: "lightyear_activity_review", mutation_occurred: false });
    expect(payload.error).toContain("reviewed opening");
    expect(payload.plan_handle).toBeUndefined();
    expect(JSON.stringify(payload)).not.toMatch(/acct-reviewed|acct-unrelated/);
    expect(env.api.journals.listAllWithPostings).not.toHaveBeenCalled();
    expect(env.store.read()).toEqual(before);
    expect(env.create).not.toHaveBeenCalled();
  });

  it.each([[true, original], [false, other]] as const)("keeps matching and legacy previews available (reviewed=%s)", async (reviewed, id) => {
    const env = setup("distributions", reviewed);
    const { payload } = await env.run(activity(id));
    expect(payload.plan_handle).toEqual(expect.any(String));
    expect(env.create).not.toHaveBeenCalled();
  });

  it("rechecks the reviewed account when executing a preview made from cached activity", async () => {
    const env = setup("distributions");
    const { activity_ref } = await openActivity(activity(original).mcp_activity, env.api.journals.connectionFingerprint, vi.fn());
    const mcp_activity = { activity_ref, reconciled: true };
    const { payload: preview } = await env.run({ mcp_activity });
    expect(preview.plan_handle).toEqual(expect.any(String));
    const start = factsOf("start")[0]!;
    accountFacts.upsert([{ ...start, historical_review: { ...start.historical_review!, account_digest: createHash("sha256").update(other).digest("hex") } }]);
    const before = env.store.read();
    const { payload } = await env.run({ mcp_activity, dry_run: false, plan_handle: preview.plan_handle });
    expect(payload).toMatchObject({ category: "lightyear_activity_review", mutation_occurred: false });
    expect(env.store.read()).toEqual(before);
    expect(env.create).not.toHaveBeenCalled();
  });
});
