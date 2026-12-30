import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readFileCapped } from "../bounded-read.js";
import { resolveFileInput } from "../file-validation.js";
import { files, forgetBooks, input, start, TODAY, tool } from "../__fixtures__/lightyear-books.js";
import { movement } from "../__fixtures__/lightyear-moves.js";
import { factsOf } from "../lightyear/account-facts.js";

vi.mock("../bounded-read.js", async original => ({ ...await original<typeof import("../bounded-read.js")>(), readFileCapped: vi.fn() }));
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

const tools = ["trades", "distributions", "revaluation"] as const;
async function setup(name: typeof tools[number]) {
  const fx = name === "revaluation";
  const env = tool(name, { ...start("fifo", fx ? 10000 : 0), bareList: true });
  // The permanent journal number deliberately allows later result reclassification.
  for (const a of await env.api.readonly.getAccounts())
    a.account_type_est = a.id < 2000 ? "Varad" : a.id === 8610 || a.id === 8335 ? "Kulud" : "Tulud";
  const rows = fx ? [] : [1, 2].map(id => movement({ id, at: "2026-03-0" + id + "T12:00:00Z",
    kind: name === "distributions" ? "income" : "eurbuy", usd: id * 1000, tax: 250 }));
  const args = { ...input({ source: "csv", from: "2026-02-15", through: "2026-03-31" }, rows),
    ...(fx ? { as_of: "2026-03-31", expected_usd_holding: 100 } : name === "trades" ? { reporting_method: "efs_fair_value" } : {}) };
  return { env, args, create: env.create.getMockImplementation()! };
}

it.each(tools)("keeps a changed %s write blocked until the full approved journal appears", async name => {
  const { env, args, create } = await setup(name);
  env.create.mockImplementationOnce(async payload => {
    const reply = await create(payload);
    const j = env.ledger.get(9001)!;
    if (name === "distributions") {
      // Net €8 unchanged, but remove the €2 withholding and reduce the €10 credit.
      expect(j.postings).toContainEqual({ accounts_id: 8610, type: "D", amount: 2 });
      j.postings = [{ accounts_id: 1120, type: "D", amount: 8 }, { accounts_id: 8320, type: "C", amount: 8 }];
    } else if (name === "revaluation") {
      j.postings = j.postings.map(p => p.accounts_id === 8500 ? { ...p, accounts_id: 8320 } : p);
    } else j.title = "Wrong security";
    return reply;
  });
  const { exec } = await env.book(args);
  expect(exec.payload.blocked_journal_ids).toEqual([9001]);
  const [reservation] = factsOf("unfinished");
  for (const extra of [{}, { not_booked: [reservation!.number] }])
    expect((await env.run({ ...args, ...extra })).payload.category).toBe("lightyear_write_unfinished");
  const entry = env.ledger.get(9001)!;
  Object.assign(entry, structuredClone(env.created[0]!));
  entry.postings.reverse();
  env.ledger.set(9010, { ...entry, id: 9010 });
  expect((await env.run(args)).payload.category).toBe("lightyear_write_unfinished");
  env.ledger.delete(9010);
  expect((await env.run(args)).payload.pending_duplicate_journal_ids).toEqual([9001]);
  expect(env.create).toHaveBeenCalledOnce();
});

it.each(tools)("does not report an unanswered %s write as absent", async name => {
  const { env, args } = await setup(name);
  env.create.mockRejectedValueOnce(new Error("timeout"));
  const { exec } = await env.book(args);
  expect(exec.payload.note).toMatch(/may have been saved/);
  expect(exec.payload.next_actions).toBeUndefined();
  if (name === "revaluation") expect(exec.payload.status).toBe("indeterminate");
  else expect(exec.payload.results).toMatchObject([{ status: "indeterminate" }, { status: "not_created" }]);
  expect((await env.run(args)).payload.category).toBe("lightyear_write_unfinished");
});

it("keeps the first verified draft distinct from a later unanswered write", async () => {
  const { env, args, create } = await setup("trades");
  env.create.mockImplementationOnce(create).mockRejectedValueOnce(new Error("timeout"));
  const { exec } = await env.book(args);
  expect(exec.payload.results).toMatchObject([{ status: "created" }, { status: "indeterminate" }]);
  expect(exec.payload.note).toMatch(/may have been saved/);
  expect(exec.payload.unconfirmed_journal_ids).toEqual([9001]);
});

it.each(tools)("excludes an already registered %s recovery from draft confirmation", async name => {
  const { env, args, create } = await setup(name);
  env.create.mockImplementationOnce(async payload => {
    await create(payload);
    env.ledger.get(9001)!.registered = true;
    throw new Error("timeout");
  });
  const { exec } = await env.book(args);
  expect(exec.payload.registered_journal_ids).toEqual([9001]);
  expect(exec.payload.note).toContain("already registered");
  if (name === "revaluation") expect(exec.payload.next_actions).toBeUndefined();
  else expect(exec.payload.next_actions).toMatchObject([{ args: { ids: [9002] } }]);
  expect(factsOf("unfinished")).toEqual([]);
});

it("rejects fractional cents in live EUR entries before rounding", async () => {
  const { env, args, create } = await setup("trades");
  env.create.mockImplementationOnce(async payload => {
    const reply = await create(payload), entry = env.ledger.get(9001)!;
    entry.postings = entry.postings.map(p => ({ ...p, amount: p.amount + 0.001 }));
    return reply;
  });
  expect((await env.book(args)).exec.payload.blocked_journal_ids).toEqual([9001]);
  expect((await env.run(args)).payload.category).toBe("lightyear_write_unfinished");
});
