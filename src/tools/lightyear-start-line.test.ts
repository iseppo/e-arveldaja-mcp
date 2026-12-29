import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { createConnectionScopedBundleStore } from "../connection-scoped-bundle-store.js";
import { MAX_JSON_INPUT_SIZE } from "./crud/shared.js";
import { files, forgetBooks, freshBooks, input, oldBooks, start, TODAY, tool, type Books, type Part } from "../__fixtures__/lightyear-books.js";
import { movement, type Spec } from "../__fixtures__/lightyear-moves.js";
import { twinDeposit } from "../__fixtures__/lightyear-twin.js";
import { hand, posting } from "../__fixtures__/lightyear-property-history.js";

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

const whole = () => [twinDeposit("2026-03-02T08:00:00Z", 1000)];
const reconciled = (usd: number | null) => start("fifo", usd, [
  hand(8901, "2026-03-02", posting(1120, 1000), posting(1020, -1000, 71)),
  hand(8902, "2026-03-03", posting(8335, 0.28), posting(1120, -0.28)),
  hand(8903, "2026-03-20", posting(1550, 32), posting(1120, -32)),
]);

describe("the start line of a Lightyear account", () => {
  it.each(SOURCES)("nothing is booked before the owner has confirmed it, in any tool (%s)", async source => {
    for (const name of ["trades", "distributions"] as const) {
      const { payload } = await tool(name, start("fifo", null)).run({ ...input({ ...MARCH, source }, USD), dry_run: true });
      expect(payload).toMatchObject({ category: "lightyear_start_missing", error: expect.stringMatching(/mode "opening" and as_of \d{4}-\d\d-\d\d/) });
    }
    const { payload } = await tool("revaluation", start("fifo", null)).run({ ...input({ ...MARCH, source }, USD), mode: "revalue", as_of: "2026-03-31", expected_usd_holding: 60, dry_run: true });
    expect(payload).toMatchObject({ category: "lightyear_start_missing" });
  });
  it("lists what no entry known to the tools books, and saves nothing before the owner approves", async () => {
    const books = reconciled(null), env = tool("revaluation", books), args = { ...input(MARCH, USD, whole()), mode: "opening", as_of: "2026-03-31", expected_usd_holding: 60 };
    const { payload } = await env.run({ ...args, dry_run: true });
    expect(payload).toMatchObject({ status: "would_store_opening", usd_amount: 60, not_booked_count: 2, not_booked: [expect.stringContaining("Buy"), expect.stringContaining("Conversion")] });
    expect(env.store.read()).toEqual([]);
    expect((await env.run({ ...args, dry_run: false, plan_handle: payload.plan_handle })).payload).toMatchObject({ status: "opening_stored" });
    expect(env.store.read().filter(row => row.kind === "start")).toEqual([expect.objectContaining({ kind: "start", as_of: "2026-03-31", usd_cents: 6000 })]);
    expect(env.create).not.toHaveBeenCalled();
  });
  it("asks for the USD held when the reading does not start with the account, and compares it when it does", async () => {
    const asked = await confirm(start("fifo", null), USD, { ...MARCH, from: "2026-03-10" }, "2026-03-31");
    expect(JSON.stringify(asked.dry.payload)).toContain("expected_usd_holding");
    const differs = await confirm(reconciled(null), USD, MARCH, "2026-03-31", { expected_usd_holding: 61 }, whole());
    expect(differs.dry.payload).toMatchObject({ status: "review", review_reason: { code: "usd_pool_quantity_mismatch" } });
    expect((await confirm(reconciled(null), USD, MARCH, "2026-03-31", {}, whole())).exec.payload).toMatchObject({ status: "opening_stored", usd_amount: 60 });
  });
  it("cannot be later than what has settled, and says from which day it can", async () => {
    vi.setSystemTime(new Date("2026-04-05T12:00:00Z"));
    const { dry } = await confirm(start("fifo", null), USD, MARCH, "2026-03-31", { expected_usd_holding: 60 });
    expect(dry.payload).toMatchObject({ status: "review", review_reason: { code: "usd_pool_opening_day" } });
    expect(JSON.stringify(dry.payload)).toContain("2026-04-07");
  });
  it("lies on or after the last entry of version 0.64, whose value the owner sees first", async () => {
    const books = { ...oldBooks("pairs"), usd: 0 }, last = [...books.earlier!.map(record => new Date(record.ts * 1000).toISOString().slice(0, 10)), ...books.journals!.map(journal => journal.effective_date!)].sort().at(-1)!;
    const early = await confirm(books, [], { ...MARCH, through: "2026-06-30" }, "2026-03-01", { expected_usd_holding: 0 });
    expect(early.dry.payload).toMatchObject({ status: "review", review_reason: { code: "usd_pool_opening_day" } });
    expect(JSON.stringify(early.dry.payload)).toContain(last);
    const recorded = books.earlier!.reduce((sum, record) => record.record === "event" ? sum + record.usd_cents : record.usd_cents, 0);
    const { exec } = await confirm(books, [], { ...MARCH, through: "2026-06-30" }, last, { expected_usd_holding: recorded / 100 });
    expect(exec.payload).toMatchObject({ status: "opening_stored" });
  });
  it.each([["the owner's own value", { carrying_eur: 50.5 }, 5050, "owner"], ["the ECB value when nothing is recorded", {}, 4800, "ecb"]] as const)("starts from %s", async (_name, more, eur_cents, basis) => {
    const day = "2026-03-02", amount = eur_cents / 100;
    const books = start("fifo", null, [hand(8901, day, posting(1120, amount), posting(1020, -amount, 71))]);
    const { exec, dry, env } = await confirm(books, [], MARCH, "2026-03-31", { expected_usd_holding: 60, ...more }, [twinDeposit(day + "T08:00:00Z", 60, "USD")]);
    expect(dry.payload.carrying_value_difference).toBe(0);
    expect(exec.payload, JSON.stringify(dry.payload)).toMatchObject({ status: "opening_stored" });
    const [stored] = env.store.read()!;
    expect(stored).toMatchObject({ usd_cents: 6000, eur_cents });
    expect((stored as { basis?: string }).basis).toBe(basis);
  });
  it("can be confirmed again on a later day, but not before something that was valued from it", async () => {
    const { exec, env } = await confirm(reconciled(0), USD, { ...MARCH, from: "2026-02-15", through: "2026-04-30" }, "2026-04-15", {}, whole());
    expect(exec.payload.carrying_value_difference).toBe(0);
    expect(exec.payload).toMatchObject({ status: "opening_stored", usd_amount: 60 });
    const back = await env.run({ ...input({ ...MARCH, from: "2026-02-15", through: "2026-04-30" }, USD), mode: "opening", as_of: "2026-04-10", dry_run: true });
    expect(back.payload).toMatchObject({ status: "review", review_reason: { code: "usd_pool_opening_exists" } });
    expect(env.store.read().filter(row => row.kind === "start")).toMatchObject([{ as_of: "2026-04-15" }]);
  });
});

describe("the size of the records", () => {
  it("refuses an oversized file without changing or archiving the previous rows", () => {
    freshBooks();
    process.env.EARVELDAJA_RULES_DIR = join(mkdtempSync(join(tmpdir(), "ly-size-")), "accounting-rules");
    const store = createConnectionScopedBundleStore<{ id: number; text: string }>({ besideRulesFile: true, fileName: "size-test.json", label: "Test", maxEntries: 4000, keyOf: row => String(row.id) });
    const row = (id: number) => ({ id, text: "x".repeat(MAX_JSON_INPUT_SIZE / 10) });
    store.upsert(Array.from({ length: 9 }, (_, id) => row(id)));
    expect(() => store.upsert([row(9), row(10)])).toThrow(/maximum size/);
    expect(store.read()).toEqual(Array.from({ length: 9 }, (_, id) => row(id)));
    const dir = process.env.EARVELDAJA_RULES_DIR;
    expect(readdirSync(dir, { recursive: true }).map(String).filter(name => name.includes("archive"))).toEqual([]);
  });
});
