import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { createConnectionScopedBundleStore } from "../connection-scoped-bundle-store.js";
import { MAX_JSON_INPUT_SIZE } from "./crud/shared.js";
import { files, forgetBooks, freshBooks, input, oldBooks, records, start, TODAY, tool, type Books, type Part } from "../__fixtures__/lightyear-books.js";
import { movement, type Spec } from "../__fixtures__/lightyear-moves.js";
import { twinDeposit } from "../__fixtures__/lightyear-twin.js";

vi.mock("../bounded-read.js", async () => {
  const actual = await vi.importActual<typeof import("../bounded-read.js")>("../bounded-read.js");
  return { ...actual, readFileCapped: vi.fn() };
});
vi.mock("../file-validation.js", () => ({ resolveFileInput: vi.fn() }));
vi.mock("../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(`${TODAY}T12:00:00Z`));
  vi.mocked(resolveFileInput).mockImplementation(async (path: string) => ({ path }));
  vi.mocked(readFileCapped).mockImplementation(async (path: unknown) => Buffer.from(files.get(String(path)) ?? "", "utf8"));
});
afterEach(forgetBooks);

const SOURCES = ["csv", "mcp"] as const, MARCH: Part = { source: "csv", from: "2026-03-01", through: "2026-03-31" };
const rowsOf = (...specs: Array<Omit<Spec, "id">>) => specs.map((spec, index) => movement({ ...spec, id: index + 1 }));
const USD = rowsOf({ at: "2026-03-03T09:00:00Z", kind: "in", usd: 10000, fee: 28 }, { at: "2026-03-20T09:00:00Z", kind: "buy", usd: 4000 });
const confirm = async (books: Books, rows: typeof USD, part: Part, as_of: string, more: object = {}, first = [] as ReturnType<typeof twinDeposit>[]) => {
  const env = tool("revaluation", books);
  return { env, ...await env.book({ ...input(part, rows, first), mode: "opening", as_of, ...more }) };
};

describe("the start line of a Lightyear account", () => {
  it.each(SOURCES)("nothing is booked before the owner has confirmed it, in any tool (%s)", async source => {
    for (const name of ["trades", "distributions"] as const) {
      const { payload } = await tool(name, start("fifo", null)).run({ ...input({ ...MARCH, source }, USD), dry_run: true });
      expect(payload).toMatchObject({ category: "lightyear_start_line_missing", error: expect.stringMatching(/mode "opening" and as_of \d{4}-\d\d-\d\d/) });
    }
    const { payload } = await tool("revaluation", start("fifo", null)).run({ ...input({ ...MARCH, source }, USD), mode: "revalue", as_of: "2026-03-31", expected_usd_holding: 60, dry_run: true });
    expect(payload).toMatchObject({ category: "lightyear_start_line_missing" });
  });
  it("lists what no entry known to the tools books, and saves nothing before the owner approves", async () => {
    const books = start("fifo", null), env = tool("revaluation", books), args = { ...input(MARCH, USD), mode: "opening", as_of: "2026-03-31", expected_usd_holding: 60 };
    const { payload } = await env.run({ ...args, dry_run: true });
    expect(payload).toMatchObject({ status: "would_store_opening", usd_amount: 60, not_booked_count: 2, not_booked: [expect.stringContaining("Conversion"), expect.stringContaining("Buy")] });
    expect(env.store.read()).toEqual([]);
    expect((await env.run({ ...args, dry_run: false, plan_handle: payload.plan_handle })).payload).toMatchObject({ status: "opening_stored" });
    expect(env.store.read()).toEqual([expect.objectContaining({ start_line: true, as_of: "2026-03-31", usd_cents: 6000 })]);
    expect(env.create).not.toHaveBeenCalled();
  });
  it("asks for the USD held when the reading does not start with the account, and compares it when it does", async () => {
    const asked = await confirm(start("fifo", null), USD, { ...MARCH, from: "2026-03-10" }, "2026-03-31");
    expect(JSON.stringify(asked.dry.payload)).toContain("expected_usd_holding");
    const whole = [twinDeposit("2026-03-02T08:00:00Z", 1000)], differs = await confirm(start("fifo", null), USD, MARCH, "2026-03-31", { expected_usd_holding: 61 }, whole);
    expect(differs.dry.payload).toMatchObject({ status: "review", review_reason: { code: "usd_pool_quantity_mismatch" } });
    expect((await confirm(start("fifo", null), USD, MARCH, "2026-03-31", {}, whole)).exec.payload).toMatchObject({ status: "opening_stored", usd_amount: 60 });
  });
  it("cannot be later than what has settled, and says from which day it can", async () => {
    vi.setSystemTime(new Date("2026-04-05T12:00:00Z"));
    const { dry } = await confirm(start("fifo", null), USD, MARCH, "2026-03-31", { expected_usd_holding: 60 });
    expect(dry.payload).toMatchObject({ status: "review", review_reason: { code: "usd_pool_opening_day" } });
    expect(JSON.stringify(dry.payload)).toContain("2026-04-08");
  });
  it("lies on or after the last entry of version 0.64, whose value the owner sees first", async () => {
    const books = { ...oldBooks("pairs"), usd: 0 }, last = [...books.pool!.map(record => new Date(record.ts * 1000).toISOString().slice(0, 10)), ...books.journals!.map(journal => journal.effective_date!)].sort().at(-1)!;
    const early = await confirm(books, [], { ...MARCH, through: "2026-06-30" }, "2026-03-01", { expected_usd_holding: 0 });
    expect(early.dry.payload).toMatchObject({ status: "review", review_reason: { code: "usd_pool_opening_day" } });
    expect(JSON.stringify(early.dry.payload)).toContain(last);
    const recorded = books.pool!.reduce((sum, record) => record.record === "event" ? sum + record.usd_cents : record.usd_cents, 0);
    const { exec } = await confirm(books, [], { ...MARCH, through: "2026-06-30" }, last, { expected_usd_holding: recorded / 100 });
    expect(exec.payload).toMatchObject({ status: "opening_stored" });
  });
  it.each([["the owner's own value", { carrying_eur: 50.5 }, 5050, "owner"], ["the ECB value when nothing is recorded", {}, 4800, undefined]] as const)("starts from %s", async (_name, more, eur_cents, basis) => {
    const { exec, dry, env } = await confirm(start("fifo", null), USD, MARCH, "2026-03-31", { expected_usd_holding: 60, ...more });
    expect(exec.payload, JSON.stringify(dry.payload)).toMatchObject({ status: "opening_stored" });
    const [stored] = env.store.read()!;
    expect(stored).toMatchObject({ usd_cents: 6000, eur_cents });
    expect((stored as { basis?: string }).basis).toBe(basis);
  });
  it("can be confirmed again on a later day, but not before something that was valued from it", async () => {
    const { exec, env } = await confirm(start("fifo", 0), USD, { ...MARCH, through: "2026-04-30" }, "2026-04-15");
    expect(exec.payload).toMatchObject({ status: "opening_stored", usd_amount: 60 });
    const back = await env.run({ ...input({ ...MARCH, through: "2026-04-30" }, USD), mode: "opening", as_of: "2026-04-10", dry_run: true });
    expect(back.payload).toMatchObject({ status: "review", review_reason: { code: "usd_pool_opening_exists" } });
    expect(records({ ...start("fifo", 0), env }).filter(record => record.record === "checkpoint")).toHaveLength(2);
  });
});

describe("the size of the records", () => {
  it("moves what is before the start line to an archive when the file would become too large", () => {
    freshBooks();
    process.env.EARVELDAJA_RULES_DIR = join(mkdtempSync(join(tmpdir(), "ly-size-")), "accounting-rules");
    const store = createConnectionScopedBundleStore<{ id: number; text: string }>({ besideRulesFile: true, fileName: "size-test.json", label: "Test", maxEntries: 4000, keyOf: row => String(row.id), isHistory: row => row.id < 6 });
    const row = (id: number) => ({ id, text: "x".repeat(MAX_JSON_INPUT_SIZE / 10) });
    store.upsert(Array.from({ length: 9 }, (_, id) => row(id)));
    store.upsert([row(9), row(10)]);
    expect(store.read()!.map(({ id }) => id)).toEqual([6, 7, 8, 9, 10]);
    const dir = process.env.EARVELDAJA_RULES_DIR, archive = readdirSync(dir, { recursive: true }).map(String).find(name => name.includes("size-test-archive"))!;
    expect(readFileSync(join(dir, archive), "utf8").match(/"id"/g)).toHaveLength(6);
    // Nothing is left to archive: the write is refused and nothing is lost.
    expect(() => store.upsert(Array.from({ length: 9 }, (_, id) => row(id + 11)))).toThrow(/later day/);
    expect(store.read()).toHaveLength(5);
  });
});
