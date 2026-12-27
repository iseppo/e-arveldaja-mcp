import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { forgetBooks, freshBooks } from "../__fixtures__/lightyear-books.js";
import { movement, type Row, type Spec } from "../__fixtures__/lightyear-moves.js";
import { useMovementKeys } from "../__fixtures__/lightyear-names.js";
import { rateFetch } from "../__fixtures__/lightyear-pool-harness.js";
import { lightyearStatementCsv } from "../__fixtures__/lightyear-rows.js";
import { twinRows } from "../__fixtures__/lightyear-twin.js";
import type { ApiContext } from "../tools/crud-tools.js";
import type { Journal } from "../types/api.js";
import { accountFacts, beginWrite, factsOf, type StartFact } from "./account-facts.js";
import { parseAccountStatement } from "./csv.js";
import type { Reading } from "./movement-list.js";
import { coveredAccounts, withDigest } from "./numbers.js";
import { openRun, type Run, type RunFailure } from "./run.js";

useMovementKeys();
const SCOPE = { lightyear_account: "ACC1", broker_account: 1120, broker_dimension_id: null }, S = "2026-02-28";
const start: StartFact = { ...SCOPE, kind: "start", as_of: S, usd_cents: 10000, eur_cents: 9000, basis: "owner", rate: "1.1", rate_date: S, last_journal_id: 100, seen_from: "2026-02-15", before: [] };
const rows = (...specs: Array<Omit<Spec, "id">>): Row[] => specs.map((spec, index) => movement({ ...spec, id: index + 1 }));
const statement = (from: readonly Row[]) => parseAccountStatement(lightyearStatementCsv(twinRows(from.map(row => row.twin))));
const keyOf = (row: Row) => statement([row])[0]!.reference;
const [income, buy, late] = rows({ at: "2026-03-05T09:00:00Z", kind: "income", usd: 5000 }, { at: "2026-03-10T09:00:00Z", kind: "buy", usd: 6000 }, { at: "2026-04-10T09:00:00Z", kind: "buy", usd: 3000 }) as [Row, Row, Row];
const read = (from: readonly Row[], more: Partial<Reading> = {}): Reading => ({ rows: statement(from), from: "2026-02-10", through: "2026-03-31", ...more });
const ledger: Journal[] = [], fetch = rateFetch("1.25");
const api = { readonly: { getAccounts: async () => [], getBankAccounts: async () => [], getAccountDimensions: async () => [] }, journals: { listAll: async () => ledger, listAllWithPostings: async () => ledger } } as unknown as ApiContext;
const ecb = { fetch, today: () => "2026-10-31", now: () => new Date("2026-10-31T08:00:00Z"), cache: new Map() };
const open = (reading?: Reading, more: object = {}) => openRun({ api, scope: SCOPE, ...(reading ? { reading } : {}), ecb, ...more });
const run = async (...args: Parameters<typeof open>): Promise<Run> => { const made = await open(...args); if ("message" in made) throw new Error(made.message); return made; };
const failure = async (...args: Parameters<typeof open>) => await open(...args) as RunFailure;
beforeEach(() => { vi.useFakeTimers({ now: new Date("2026-10-31T08:00:00Z") }); freshBooks(); ledger.length = 0; ecb.cache.clear(); fetch.mockClear(); accountFacts.upsert([start]); });
afterEach(forgetBooks);

it("works with everything that was read since the start, also when a later reading shows only a part", async () => {
  (await run(read([income, buy]))).save();
  const second = await run(read([late], { from: "2026-03-18", through: "2026-04-30" }));
  expect(second.covered).toBe("2026-04-30");
  expect(second.rows.map(row => row.reference)).toEqual([keyOf(late), keyOf(income), keyOf(buy)]);
  expect(second.rows.map(row => row.row_index)).toEqual([0, 1, 2]);
  const planned = second.replay(new Set([income, buy, late].map(keyOf)));
  // 100 USD at 90.00 EUR and 50 USD at 40.00 EUR: 60 of 150 USD take 52.00 EUR.
  expect(planned.of(keyOf(buy))).toMatchObject({ ok: true, eur: -5200 });
  expect(planned.at("2026-04-30")).toMatchObject({ usd_cents: 6000 });
  expect(second.replay(new Set([keyOf(late)])).of(keyOf(late))).toMatchObject({ ok: false, first: keyOf(income) });
});
it("saves nothing in a preview, and a saved rate stays", async () => {
  const preview = await run(read([income]));
  expect([factsOf("reading"), factsOf("rate")]).toEqual([[], []]);
  preview.save();
  expect(factsOf("rate")).toMatchObject([{ day: "2026-03-05", rate: "1.25" }]);
  fetch.mockClear();
  ecb.cache.clear();
  await run(read([income]));
  expect(fetch).not.toHaveBeenCalled();
});
it("takes the EUR value of its own unchanged journal", async () => {
  const postings = [{ accounts_id: 1120, type: "D", amount: 41 }, { accounts_id: 8320, type: "C", amount: 41 }] as const, base = `LY:${keyOf(income)}`;
  ledger.push({ id: 150, effective_date: "2026-03-05", registered: true, postings, document_number: withDigest(base, "2026-03-05", postings, coveredAccounts([])) } as unknown as Journal);
  const after = (await run(read([income]))).replay(new Set());
  expect(after.at("2026-03-31")).toEqual({ usd_cents: 15000, eur_cents: 13100 });
  expect(after.notes.join()).toContain("entry 150 41.00 EUR, now 40.00 EUR");
});
it("refuses a reading that leaves days out, an unfinished write and an account without a start", async () => {
  expect(await failure(read([buy], { from: "2026-02-16" }))).toMatchObject({ code: "lightyear_reading_start", message: expect.stringContaining("2026-02-15 or earlier") });
  beginWrite(SCOPE, "LY:X #000000000000", "2026-03-10");
  expect(await failure(read([buy]))).toMatchObject({ code: "lightyear_write_unfinished" });
  const released = await run(read([buy]), { not_booked: ["LY:X #000000000000"] });
  expect(factsOf("unfinished")).toHaveLength(1);
  released.save();
  expect(factsOf("unfinished")).toEqual([]);
  expect(await failure(read([buy]), { scope: { ...SCOPE, lightyear_account: "ACC2" } })).toMatchObject({ code: "lightyear_start_missing", message: expect.stringContaining("as_of 2026-03-09") });
});
it("an unplaceable USD row holds everything after the start, and a sweep that is not at par what is after it", async () => {
  const odd = statement([buy]).map(row => ({ ...row, date: "" }));
  const held = await run({ ...read([income, buy]), rows: [...statement([income, buy]), ...odd] });
  expect(held.replay(new Set([income, buy].map(keyOf))).of(keyOf(buy))).toMatchObject({ ok: false });
  const [fund] = rows({ at: "2026-03-06T09:00:00Z", kind: "fund", usd: 1000 }) as [Row], sweep = statement([fund]).map(row => ({ ...row, fee: 1 }));
  const swept = (await run({ ...read([]), rows: [...statement([income, buy]), ...sweep] })).replay(new Set([income, buy].map(keyOf)));
  expect([swept.of(keyOf(income)), swept.of(keyOf(buy))]).toMatchObject([{ ok: true }, { ok: false, first: keyOf(fund) }]);
});
