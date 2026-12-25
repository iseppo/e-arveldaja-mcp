import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { initAccountingRulesConnection, resetAccountingRulesCache } from "../accounting-rules.js";
import { readFileCapped } from "../bounded-read.js";
import { resolveFileInput } from "../file-validation.js";
import { book, deposit, events, files, forgetBooks, start, tool, TODAY, type Books } from "../__fixtures__/lightyear-books.js";
import { movement } from "../__fixtures__/lightyear-moves.js";
import { mcpAccountBindings } from "../lightyear/mcp-account-binding.js";
import { tradeHistory } from "../lightyear/trade-history.js";
import { createUsdPoolStore } from "../lightyear/usd-pool.js";

/** EARVELDAJA_RULES_FILE: Lightyear keeps its records in a folder beside the rules file. */
vi.mock("../bounded-read.js", async () => ({ ...(await vi.importActual<typeof import("../bounded-read.js")>("../bounded-read.js")), readFileCapped: vi.fn() }));
vi.mock("../file-validation.js", () => ({ resolveFileInput: vi.fn() }));
vi.mock("../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));
const RULES = "# Accounting rules\n";
let file = "", books: Books;
const company = (stableIdentity: string) => initAccountingRulesConnection(() => ({ name: stableIdentity, stableIdentity, connectionCount: 2 }));
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(`${TODAY}T12:00:00Z`));
  vi.mocked(resolveFileInput).mockImplementation(async (path: string) => ({ path }));
  vi.mocked(readFileCapped).mockImplementation(async (path: unknown) => Buffer.from(files.get(String(path)) ?? "", "utf8"));
  books = start("fifo", null);
  file = join(mkdtempSync(join(tmpdir(), "ly-single-")), "accounting-rules.md");
  writeFileSync(file, RULES);
  vi.stubEnv("EARVELDAJA_RULES_FILE", file);
  resetAccountingRulesCache();
  company("one");
});
afterEach(() => { vi.unstubAllEnvs(); initAccountingRulesConnection(() => ({ name: "default", stableIdentity: "default" })); forgetBooks(); });

const ROWS = [["10T09:00:00", "in", 20000], ["10T09:00:01", "buy", 20000], ["11T09:00:00", "income", 5000], ["12T09:00:00", "out", 3000]]
  .map(([at, kind, usd], index) => movement({ id: index + 1, at: `2026-04-${at}Z`, kind: kind as "in", usd: Number(usd) }));

it.each(["csv", "mcp"] as const)("books and remembers beside the rules file, for one company only (%s)", async source => {
  const store = createUsdPoolStore(), own = () => { store.reset(); tradeHistory.reset(); mcpAccountBindings.reset(); return [store.read()!.length, tradeHistory.read()!.length, mcpAccountBindings.read()!.length]; };
  const env = tool("trades", books);
  const after = await book(ROWS, { source, from: "2026-04-01", through: "2026-04-30", readFrom: "2020-01-01" }, ["distributions", "trades"], { ...books, lots: [], env: { ...env, store: store as unknown as typeof env.store } }, { first: [deposit("2026-04-02T08:00:00Z")] });
  expect(events(after), after.text).toHaveLength(4);
  expect(existsSync(join(`${file}.data`, "lightyear-usd-pool.json"))).toBe(true);
  expect(readFileSync(file, "utf8")).toBe(RULES);
  const kept = own();
  expect(kept).toEqual([5, 1, source === "mcp" ? 1 : 0]);
  company("two");
  expect(own()).toEqual([0, 0, 0]);
  company("one");
  expect(own()).toEqual(kept);
});
