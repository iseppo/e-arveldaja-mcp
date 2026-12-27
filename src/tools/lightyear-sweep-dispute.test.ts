import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveFileInput } from "../file-validation.js";
import { readFileCapped } from "../bounded-read.js";
import { files, forgetBooks, input, start, TODAY, tool } from "../__fixtures__/lightyear-books.js";
import { twinOrder } from "../__fixtures__/lightyear-twin.js";
import { at } from "../__fixtures__/lightyear-property-history.js";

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

it.each(["26/03/2026", "01/04/2026"])("keeps a disputed sweep moved to %s until a newer export restores it", async moved => {
  const books = start("fifo", 20000);
  const statement = (shift: boolean, readTo: string) => {
    const sweep = twinOrder(at("2026-03-25"), "Buy", "ICSUSSDP", 100, shift ? 1.01 : 1);
    sweep.rows[0]![0] = shift ? moved : "25/03/2026";
    return input({ source: "csv", from: "2026-02-15", through: "2026-04-30", readTo }, [], [
      sweep, twinOrder(at("2026-04-02"), "Buy", "AMD", 1, 50),
    ]);
  };
  books.env = tool("revaluation", books);
  const confirmed = await books.env.book({ ...statement(false, "2026-10-29"), mode: "opening", as_of: "2026-03-31", expected_usd_holding: 200, carrying_eur: 160 });
  expect(confirmed.exec.payload.status).toBe("opening_stored");
  books.env = tool("distributions", books);
  await books.env.book(statement(true, "2026-10-30"));
  books.env = tool("trades", books);
  const buy = (day: string) => books.env!.book({ ...statement(false, day), reporting_method: "efs_fair_value" });
  await buy("2026-10-30");
  expect(books.env.created).toHaveLength(0);
  await buy(TODAY);
  expect(books.env.created.map(entry => entry.effective_date)).toEqual(["2026-04-02"]);
});

it.each(["absent", "moved", "saved move", "saved month change", "unchanged"])("checks a date-only sweep's raw reference after opening (%s)", async scenario => {
  const books = start("fifo", 20000);
  const statement = (initial: boolean) => {
    const sweep = twinOrder(at("2026-03-25"), "Buy", "ICSUSSDP", 100, 1.01);
    sweep.rows[0]![0] = initial ? "25/03/2026" : scenario === "saved month change" ? "01/04/2026"
      : scenario === "moved" || scenario === "saved move" ? "26/03/2026" : "25/03/2026";
    return input({ source: "csv", from: "2026-02-15", through: "2026-04-30", readTo: initial ? "2026-10-30" : TODAY }, [], [
      ...(!initial && scenario === "absent" ? [] : [sweep]), twinOrder(at("2026-04-02"), "Buy", "AMD", 1, 50),
    ]);
  };
  books.env = tool("revaluation", books);
  const confirmed = await books.env.book({ ...statement(true), mode: "opening", as_of: "2026-03-31", expected_usd_holding: 199, carrying_eur: 160 });
  expect(confirmed.exec.payload.status).toBe("opening_stored");
  let latest = statement(false);
  if (scenario.startsWith("saved")) {
    books.env = tool("distributions", books);
    await books.env.book(latest);
    latest = input({ source: "csv", from: "2026-04-02", through: "2026-04-30", readTo: TODAY }, [], [twinOrder(at("2026-04-02"), "Buy", "AMD", 1, 50)]);
  }
  books.env = tool("trades", books);
  const result = await books.env.book({ ...latest, reporting_method: "efs_fair_value" });
  expect(books.env.created.map(entry => entry.effective_date), JSON.stringify(result.dry.payload)).toEqual(scenario === "unchanged" ? ["2026-04-02"] : []);
});

it.each([1, 1.01])("replays after a confirmed date-only sweep only while the evidence matches (price %s)", async price => {
  const books = start("fifo", 20000);
  const statement = (value: number, readTo: string) => {
    const sweep = twinOrder(at("2026-03-25"), "Buy", "ICSUSSDP", 100, value);
    sweep.rows[0]![0] = "25/03/2026";
    return input({ source: "csv", from: "2026-02-15", through: "2026-04-30", readTo }, [], [
      sweep, twinOrder(at("2026-04-02"), "Buy", "AMD", 1, 50),
    ]);
  };
  books.env = tool("revaluation", books);
  const confirmed = await books.env.book({ ...statement(1, "2026-10-30"), mode: "opening", as_of: "2026-03-31",
    expected_usd_holding: 200, carrying_eur: 160 });
  expect(confirmed.exec.payload.status).toBe("opening_stored");
  books.env = tool("trades", books);
  const result = await books.env.book({ ...statement(price, TODAY), reporting_method: "efs_fair_value" });
  expect(books.env.created.map(entry => entry.effective_date), JSON.stringify(result.dry.payload)).toEqual(price === 1 ? ["2026-04-02"] : []);
});

it.each([[1, 1.01], [1, 0], [0, 1], [1.01, 1.01], [1, 1]])("checks the sweep against the confirmed opening %#", async (before, after) => {
  const books = start("fifo", 20000);
  const statement = (price: number, readTo: string) => input({ source: "csv", from: "2026-02-15", through: "2026-03-31", readTo }, [], [
    ...(price ? [twinOrder(at("2026-03-10"), "Buy", "ICSUSSDP", 100, price)] : []),
    twinOrder(at("2026-03-15"), "Buy", "AMD", 1, 50),
  ]);
  books.env = tool("revaluation", books);
  const confirmed = await books.env.book({ ...statement(before, "2026-10-30"), mode: "opening", as_of: "2026-03-10",
    expected_usd_holding: before === 1.01 ? 199 : 200, carrying_eur: 160 });
  expect(confirmed.exec.payload.status).toBe("opening_stored");
  books.env = tool("trades", books);
  const result = await books.env.book({ ...statement(after, TODAY), reporting_method: "efs_fair_value" });
  expect(books.env.created.map(entry => entry.effective_date)).toEqual(before === after ? ["2026-03-15"] : []);
  if (before !== after) expect(JSON.stringify(result.dry.payload)).toMatch(/confirm.*start/i);
});

it.each([[1.01, 1], [1, 1.01, 1], [1, 0], [1, 0, 1]])("holds USD spending after conflicting sweep readings %#", async (...prices) => {
  const books = start("fifo", 20000);
  const statement = (price: number, readTo = "2026-10-30") => input({ source: "csv", from: "2026-02-15", through: "2026-03-31", readTo }, [], [
    ...(price ? [twinOrder(at("2026-03-10"), "Buy", "ICSUSSDP", 100, price)] : []),
    twinOrder(at("2026-03-15"), "Buy", "AMD", 1, 50),
  ]);
  books.env = tool("distributions", books);
  for (const price of prices) await books.env.book(statement(price));
  books.env = tool("trades", books);
  const trade = { reporting_method: "efs_fair_value" };
  const held = await books.env.book({ ...statement(prices.at(-1)!), ...trade });
  expect(books.env.created).toHaveLength(0);
  expect(JSON.stringify(held.dry.payload)).toMatch(/sweep|ICSUSSDP/i);
  await books.env.book({ ...statement(1, TODAY), ...trade });
  // Only a later restoration of the original valid sweep resolves the dispute.
  expect(books.env.created.map(entry => entry.effective_date)).toEqual(prices[0] === 1 ? ["2026-03-15"] : []);
  if (prices[0] !== 1) {
    books.env = tool("revaluation", books);
    const confirmed = await books.env.book({ ...statement(1, TODAY), mode: "opening", as_of: "2026-03-10", expected_usd_holding: 200, carrying_eur: 160 });
    expect(confirmed.exec.payload.status).toBe("opening_stored");
    books.env = tool("trades", books);
    const resolved = await books.env.book({ ...statement(1, TODAY), ...trade });
    expect(books.env.created.map(entry => entry.effective_date), JSON.stringify(resolved.dry.payload)).toEqual(["2026-03-15"]);
  }
});
