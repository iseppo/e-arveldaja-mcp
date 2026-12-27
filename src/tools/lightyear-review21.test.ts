import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import type { Journal } from "../types/api.js";
import { files, forgetBooks, input, start, TODAY, tool, type Books } from "../__fixtures__/lightyear-books.js";
import { ecbResponse, rateFetch } from "../__fixtures__/lightyear-pool-harness.js";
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

const begin = "2020-01-01", day = "2026-03-11";
/** What Lightyear showed on `readOn`. A CSV without `readOn` is one whose export day the owner did not say. */
const shown = (source: "csv" | "mcp", rows: Twin[], through: string, readOn?: string, from = "2026-02-15") =>
  ({ ...input({ source, from: source === "csv" ? from : "2026-03-01", readFrom: from, through, readTo: readOn }, [], rows), ...(readOn ? {} : { statement_exported_on: undefined }) });

/** ECB answers without the rate of that day. The day before has 1.10. */
const ecb = (...gone: string[]) => {
  const all = rateFetch("1.25", { "2026-03-10": "1.10" });
  return vi.fn(async (...args: Parameters<typeof all>) => ecbResponse((await (await all(...args)).text()).split("\n").filter(line => !gone.some(date => line.includes(`,${date},`))).join("\n"))) as unknown as ReturnType<typeof rateFetch>;
};
it("5: an approved income plan is refused when the rate of its day was saved after the preview", async () => {
  const args = shown("mcp", [twinIncome(at(day), "Dividend", "USD", 110)], mar, TODAY);
  const income = tool("distributions", { ...start("fifo", 0), fetch: ecb(day) });
  const { payload: preview } = await income.run({ ...args, dry_run: true });
  expect(JSON.stringify(preview)).toContain("1.10");
  // Another tool saves the reading and the rate that the ECB has published by now.
  const trades = tool("trades", { method: "fifo", lots: [], text: "", usd: 0, env: income, fetch: ecb() });
  await trades.book({ ...args, reporting_method: "efs_fair_value" });
  expect(trades.created).toHaveLength(0);
  const rate = () => income.store.read().flatMap(fact => fact.kind === "rate" && fact.day === day ? [fact.rate] : []);
  expect(rate()).toEqual(["1.25"]);
  const { payload } = await income.run({ ...args, dry_run: false, plan_handle: preview.plan_handle });
  expect(payload.category).toBe("plan_drift");
  expect(income.created).toHaveLength(0);
  expect(rate()).toEqual(["1.25"]);
  const again = tool("distributions", { method: "fifo", lots: [], text: "", usd: 0, env: trades, fetch: ecb() });
  await again.book(args);
  expect(again.created.map(j => j.postings![0]!.amount)).toEqual([88]);
});
