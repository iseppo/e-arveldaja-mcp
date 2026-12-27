import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { earlierTradeStore, type EarlierTrade } from "../lightyear/earlier-records.js";
import type { Journal } from "../types/api.js";
import { files, forgetBooks, input, start, TODAY, tool, type Books, type Source } from "../__fixtures__/lightyear-books.js";
import { ecbResponse, rateFetch, setupPoolTool } from "../__fixtures__/lightyear-pool-harness.js";
import { at, hand, mar, posting } from "../__fixtures__/lightyear-property-history.js";
import { twinConversion, twinDeposit, twinIncome, twinOrder, type Twin } from "../__fixtures__/lightyear-twin.js";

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

const SOURCES = ["csv", "mcp"] as const, begin = "2020-01-01", first = "2026-02-20", day = "2026-03-11", lightyear_account = "TESTACCT1";
const refs = ["TESTTRADE1", "TESTTRADE2"], when = (i: number) => `${day}T1${i}:15:01Z`;
const transfer = (date: string, amount: number, id = 8910): Journal => ({ ...hand(id, date, posting(1120, amount), posting(1020, -amount, 71)), operation_type: "TRANSACTION" });
const reading = (source: Source, rows: Twin[], through = mar, from = begin) => input({ source, from, readFrom: from, through }, [], rows);
const named = (row: Twin, reference: string) => { for (const line of row.rows) line[1] = reference; return row; };
/** The opening preview over journals and records of version 0.64. */
async function opening(source: Source, rows: Twin[], journals: Journal[], history: EarlierTrade[], earlier: NonNullable<Books["earlier"]>, usd: number) {
  const books = start("fifo", null, [transfer(first, 500), ...journals]);
  earlierTradeStore.upsert(history);
  const { payload } = await tool("revaluation", { ...books, earlier }).run({ ...reading(source, [twinDeposit(at(first), 500), ...rows]), mode: "opening", as_of: mar, expected_usd_holding: usd });
  return payload;
}

it.each(SOURCES)("Z2: an INITIAL balance from before the reading makes the difference unavailable in %s", async source => {
  const jan = "2026-01-31", initial = { ...hand(8901, "2026-01-01", posting(1120, 1000), posting(2910, -1000)), operation_type: "INITIAL" };
  const rows = [twinDeposit(at("2025-12-10"), 1000), twinDeposit(at("2026-01-10"), 500)];
  const env = tool("revaluation", start("fifo", null, [initial, transfer("2026-01-10", 500)]));
  const ask = async (from: string) => (await env.run({ ...reading(source, rows, jan, from), mode: "opening", as_of: jan, expected_usd_holding: 0 })).payload;
  expect(await ask(begin)).toMatchObject({ carrying_value_basis: { lightyear_eur_cash: 1500 }, carrying_value_difference: 0 });
  const partial = await ask("2026-01-01");
  expect(partial).toHaveProperty("carrying_value_unavailable");
  expect(partial).not.toHaveProperty("carrying_value_difference");
});
