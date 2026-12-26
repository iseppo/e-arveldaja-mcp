import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readFileCapped } from "../bounded-read.js";
import { resolveFileInput } from "../file-validation.js";
import { files, forgetBooks, input, keyOf, open, start, TODAY, tool, type Part } from "../__fixtures__/lightyear-books.js";
import { movement, random } from "../__fixtures__/lightyear-moves.js";
import { seeds } from "../__fixtures__/lightyear-seeds.js";
import { accountFacts, factsOf } from "../lightyear/account-facts.js";
import { movementStore } from "../lightyear/movement-list.js";
import { baseNumber } from "../lightyear/numbers.js";
import type { Journal } from "../types/api.js";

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

const period: Part = { source: "csv", from: "2026-02-15", through: "2026-03-31" };
const purchase = (id: number, day: string, usd: number) => movement({ id, at: day + "T12:00:00Z", kind: "eurbuy", usd });
const policy = { reporting_method: "efs_fair_value" };

it("stops the next command if a hand entry arrives after the first POST", async () => {
  const env = tool("trades", start("fifo", 0)), create = env.create.getMockImplementation()!;
  env.create.mockImplementationOnce(async payload => {
    const reply = await create(payload);
    env.ledger.set(9010, { ...env.ledger.get(9001)!, id: 9010, document_number: "Manual" });
    return reply;
  });
  const { exec } = await env.book({ ...policy, ...input(period, [purchase(1, "2026-03-03", 1200), purchase(2, "2026-03-04", 3400)]) });
  expect(env.create).toHaveBeenCalledOnce();
  expect(exec.payload.execution_report).toMatchObject({ stop_reason: { code: "lightyear_books_changed" } });
});

it("recovers split readings across sources, delayed writes, lost local files and changed ledgers", async () => {
  for (const seed of seeds) {
    const next = random(seed), split = "2026-03-" + String(7 + Math.floor(next() * 15)).padStart(2, "0");
    const amount = 10000 + Math.floor(next() * 10000), first = purchase(1, split, amount), second = purchase(2, "2026-03-25", 1010);
    const rows = [first, second], begin = { ...start("fifo", 0), ...(seed % 2 === 0 ? { bareList: true as const } : {}) };
    const env = tool("trades", begin), early = { ...period, through: split };
    const args = { ...policy, ...input(early, rows) }, appeared = seed % 2 === 0;
    env.create.mockRejectedValueOnce(new Error("timeout"));
    await env.book(args);
    const number = factsOf("unfinished")[0]!.number;
    expect(baseNumber(number)).toBe("LY:" + keyOf(first));
    const later = { ...period, source: "mcp" as const, from: "2026-03-01", readFrom: "2026-02-15" };
    const all = { ...policy, ...input(later, rows) };
    expect((await env.run(all)).payload.category).toBe("lightyear_write_unfinished");
    expect(env.create).toHaveBeenCalledOnce();
    if (appeared) env.ledger.set(9001, { ...env.create.mock.calls[0]![0], id: 9001, registered: true, is_deleted: false } as Journal);
    await env.book({ ...all, ...(!appeared ? { not_booked: [number] } : {}) });
    expect(factsOf("unfinished"), "seed " + seed).toEqual([]);
    const orders = () => [...env.ledger.values()].filter(row => row.id! >= 9001);
    expect(orders().map(row => row.postings!.find(line => line.accounts_id === 1550)!.amount)).toEqual([amount / 100, 10.1]);
    for (const row of orders()) row.registered = true;
    movementStore.replace([]);
    const original = orders()[0]!, id = original.id!, change = seed % 3;
    if (change === 0) env.ledger.delete(id);
    if (change === 1) env.ledger.set(9100, { ...original, id: 9100 });
    if (change === 2) original.postings![0]!.amount += 1;
    const retry = await env.run(all);
    if (change === 0) {
      expect(retry.payload.created).toBe(1);
      await env.book(all);
    } else {
      expect(retry.payload.needs_decision).toContainEqual(expect.objectContaining({ journal_id: change === 1 ? 9100 : id }));
      expect(retry.payload.created).toBe(0);
      if (change === 1) env.ledger.delete(9100);
      else original.postings![0]!.amount = amount / 100;
    }
    expect(orders()).toHaveLength(2);
    accountFacts.replace([]);
    expect((await env.run(all)).payload.category).toBe("lightyear_start_missing");
    const restored = await open(rows, period, { ...begin, env }, "2026-03-31");
    expect(factsOf("start")[0]?.as_of, restored.text.slice(-400)).toBe("2026-03-31");
    expect((await tool("trades", restored).run(all)).payload.created).toBe(0);
  }
}, 1_800_000);
