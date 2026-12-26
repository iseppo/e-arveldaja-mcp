import { describe, expect, it } from "vitest";
import type { Movement } from "./movements.js";
import type { BookedGroup, State } from "./coverage.js";
import { fxReason } from "./fx.js";
import { endOfDaySeconds, eventOrder } from "./pool-order.js";
import { replayUsd, type UsdStep } from "./replay.js";

const at = (date: string) => Date.parse(`${date}T10:00:00Z`) / 1000;
const step = (key: string, day: number, usd: number, value: UsdStep["value"], cash = 0): UsdStep => { const date = `2026-03-${String(day).padStart(2, "0")}`; return { key, date, order: eventOrder(key, at(date), usd), usd, cash, value }; };
/** 100 USD at 80 EUR, 100 USD at 90 EUR, then 100 USD leave, then all is valued at 1.25. */
const IN = step("IN", 2, 10000, { cents: 8000 }), LATE = step("LATE", 4, 10000, { cents: 9000 }), BUY = step("BUY", 6, -10000, "average"), OUT = step("OUT", 8, -5000, "average", 4100);
const fx = (day: number): UsdStep => ({ key: `FX:2026-03-${day}`, date: `2026-03-${day}`, order: { ts: endOfDaySeconds(`2026-03-${day}`), rank: 2, ref: String(day) }, usd: 0, cash: 0, value: { rate: "1.25" } });
interface Setup { steps: UsdStep[]; groups?: Array<Omit<BookedGroup, "journals">>; disputed?: string[]; free?: string[]; planned?: string[]; movements?: Movement[]; start?: { usd_cents: number; eur_cents: number } }
const run = ({ steps, groups = [], disputed = [], free = [], planned = steps.map(({ key }) => key), movements = [], start = { usd_cents: 0, eur_cents: 0 } }: Setup) => replayUsd({
  start, steps, planned: new Set(planned),
  coverage: {
    groups: groups.map(group => ({ ...group, journals: [] })), movements: new Map(movements.map(row => [row.reference, row])),
    of: (key): State => { const group = groups.find(({ keys }) => keys.includes(key)); return disputed.includes(key) ? { state: "disputed", ids: [9], message: "ask the owner" } : group ? { state: "booked", by: group.by, ids: group.ids } : free.includes(key) ? { state: "booked", by: "tool", ids: [] } : { state: "open" }; },
  },
});
const eur = (replay: ReturnType<typeof run>, ...keys: string[]) => keys.map(key => { const value = replay.of(key); return value?.ok ? value.eur : value?.reason.code; });
const tool = (id: number, broker_cents: number, ...keys: string[]) => ({ ids: [id], keys, by: "tool" as const, broker_cents }), owner = (id: number, broker_cents: number, ...keys: string[]) => ({ ids: [id], keys, by: "owner" as const, broker_cents });

describe("EUR value of the kept USD", () => {
  it("new movements: income at its own value, what leaves at the average, a valuation at the rate", () => {
    const replay = run({ steps: [OUT, fx(31), BUY, LATE, IN] });
    expect(eur(replay, "IN", "LATE", "BUY", "OUT", "FX:2026-03-31")).toEqual([8000, 9000, -8500, -4250, -250]);
    expect(replay.at("2026-03-31")).toEqual({ usd_cents: 5000, eur_cents: 4000 });
    expect(replay.at("2026-03-05")).toEqual({ usd_cents: 20000, eur_cents: 17000 });
    expect(replay.at("2026-03-01")).toEqual({ usd_cents: 0, eur_cents: 0 });
    expect(replay.of("OUT")).toMatchObject({ before: { usd_cents: 10000, eur_cents: 8500 } });
  });

  it("a late movement changes nothing that is booked: later ones take the EUR of the journal, and the value ends at 0", () => {
    const all = step("ALL", 9, -10000, "average"), replay = run({ steps: [IN, LATE, BUY, all], groups: [tool(1, 8000, "IN"), tool(2, -8000, "BUY")], planned: ["LATE", "ALL"] });
    expect(eur(replay, "LATE", "ALL")).toEqual([9000, -9000]);
    expect(replay.at("2026-03-31")).toEqual({ usd_cents: 0, eur_cents: 0 });
    expect(replay.notes).toEqual([expect.stringContaining("entry 2 -80.00 EUR, now -85.00 EUR")]);
  });

  it("carries the residual through a new opening and clears it only once", () => {
    const income = step("MORE", 2, 500, { cents: 400 }), buy = step("BUY", 3, -250, "average");
    const first = run({ start: { usd_cents: 0, eur_cents: -1000 }, steps: [income] });
    const start = first.at("2026-03-02");
    expect(start).toMatchObject({ usd_cents: 500, eur_cents: -600, residual_cents: -1000 });
    const replay = run({ start, steps: [buy, fx(10), step("LAST", 11, -250, "average")] });
    expect(eur(replay, "BUY", "FX:2026-03-10", "LAST")).toEqual([-200, 1000, -200]);
    expect(replay.at("2026-03-31")).toEqual({ usd_cents: 0, eur_cents: 0 });
  });

  it("a previously approved valuation that left the difference in the books cannot release it into a purchase", () => {
    const start = { usd_cents: 0, eur_cents: -1000 }, income = step("MORE", 2, 500, { cents: 400 });
    const steps = [income, fx(10), step("BUY", 11, -250, "average"), fx(12)];
    for (const previous of [{ free: ["FX:2026-03-10"] }, { groups: [tool(1, 0, "FX:2026-03-10")] }]) {
      const replay = run({ start, steps, ...previous });
      expect(eur(replay, "BUY", "FX:2026-03-12")).toEqual([-200, 1000]);
    }
  });

  it("the EUR cash of a booked conversion is not the value of its USD", () => {
    const replay = run({ steps: [IN, OUT], groups: [tool(1, 8000, "IN"), tool(2, 100, "OUT")], planned: [] });
    expect(replay.at("2026-03-31")).toEqual({ usd_cents: 5000, eur_cents: 4000 });
    expect(replay.notes).toEqual([]);
  });

  it("a journal of several movements: values as computed, the last one with USD takes what is left", () => {
    const eurRow: Movement = { reference: "EUR", date: "2026-03-07", kind: "trade", eur: -5000 };
    const replay = run({ steps: [IN, LATE, BUY, OUT], groups: [tool(1, 7600, "IN", "LATE", "BUY", "OUT", "EUR")], movements: [eurRow], planned: [] });
    // 7600 in all, less -5000 and 4100 of cash: the USD holds 8500.
    expect(replay.at("2026-03-31")).toEqual({ usd_cents: 5000, eur_cents: 8500 });
    expect(replay.at("2026-03-06")).toEqual({ usd_cents: 10000, eur_cents: 8500 });
  });

  it("an entry made by hand for one movement gives its own value, also for USD that these tools cannot value", () => {
    const deposit = step("DEPOSIT", 5, 10000, undefined);
    expect(run({ steps: [IN, deposit, BUY], groups: [tool(1, 8000, "IN"), { ...owner(2, 9500, "DEPOSIT"), ids: [2, 3] }], planned: ["BUY"] }).of("BUY")).toMatchObject({ ok: true, eur: -8750 });
    expect(eur(run({ steps: [IN, deposit, BUY, LATE] }), "DEPOSIT", "LATE", "BUY")).toEqual(["usd_pool_unsupported_event", 9000, "usd_pool_prerequisite_failed"]);
  });

  it("an entry made by hand for several movements keeps our value, and a difference holds what leaves after it", () => {
    const equal = run({ steps: [IN, LATE, BUY], groups: [owner(5, 17000, "IN", "LATE")], planned: ["BUY"] });
    expect(eur(equal, "BUY")).toEqual([-8500]);
    expect(equal.notes).toEqual([]);
    const more = step("MORE", 12, 1000, { cents: 800 }), other = run({ steps: [IN, LATE, BUY, more], groups: [owner(5, 16000, "IN", "LATE")], planned: ["BUY", "MORE"] });
    expect(eur(other, "BUY", "MORE")).toEqual(["usd_pool_prerequisite_failed", 800]);
    expect(other.of("BUY")).toMatchObject({ first: "IN", reason: { message: expect.stringContaining("Entry 5 moves 160.00 EUR on the Lightyear account, but its movements come to 170.00 EUR (difference -10.00 EUR)") } });
    expect(other.notes).toHaveLength(1);
    const deposit = step("DEPOSIT", 5, 10000, undefined);
    expect(eur(run({ steps: [IN, deposit, BUY], groups: [owner(5, 16000, "IN", "DEPOSIT")], planned: ["BUY"] }), "BUY")).toEqual(["usd_pool_prerequisite_failed"]);
  });

  it("an entry made by hand over EUR movements only is named when its amount is another", () => {
    const eurRow: Movement = { reference: "EUR", date: "2026-03-05", kind: "trade", eur: -5000 }, of = (cents: number) => run({ steps: [IN, BUY], movements: [eurRow], groups: [owner(5, cents, "EUR")] });
    expect(of(-5000).notes).toEqual([]);
    expect(of(-4900).notes).toEqual([expect.stringContaining("Entry 5 moves -49.00 EUR")]);
    expect(eur(of(-4900), "BUY")).toEqual([-8000]);
  });

  it("anything open or disputed before it holds what leaves, not what comes in", () => {
    for (const setup of [{ disputed: ["IN"] }, { planned: ["LATE", "BUY", "FX:2026-03-31"] }]) {
      const replay = run({ steps: [IN, LATE, BUY, fx(31)], ...setup });
      expect(eur(replay, "LATE", "BUY", "FX:2026-03-31")).toEqual([9000, "usd_pool_prerequisite_failed", "usd_pool_prerequisite_failed"]);
      expect(replay.at("2026-03-31").open).toMatchObject({ key: "IN" });
      expect(replay.at("2026-03-01").open).toBeUndefined();
    }
    const held = { ...LATE, held: fxReason("ecb_rate_unavailable") };
    expect(eur(run({ steps: [IN, held, BUY] }), "LATE", "BUY")).toEqual(["ecb_rate_unavailable", "usd_pool_prerequisite_failed"]);
  });

  it("a booked movement never fails, whatever is before it", () => {
    const replay = run({ steps: [BUY, OUT], groups: [tool(1, -8000, "BUY"), tool(2, 100, "OUT")], planned: [] });
    expect(replay.at("2026-03-31")).toEqual({ usd_cents: -15000, eur_cents: -12000 });
  });

  it("more USD than there is cannot leave", () => {
    expect(eur(run({ steps: [step("SMALL", 2, 100, { cents: 80 }), BUY, OUT] }), "BUY", "OUT")).toEqual(["usd_pool_insufficient", "usd_pool_prerequisite_failed"]);
  });

  it("an approved valuation without a journal changed nothing; one that is not booked any more holds what comes after", () => {
    const later = step("LATER", 20, -5000, "average"), steps = [IN, fx(15), later];
    expect(eur(run({ steps, groups: [tool(1, 8000, "IN")], free: ["FX:2026-03-15"], planned: ["LATER"] }), "LATER")).toEqual([-4000]);
    expect(eur(run({ steps, groups: [tool(1, 8000, "IN"), tool(2, 400, "FX:2026-03-15")], planned: ["LATER"] }), "LATER")).toEqual([-4200]);
    expect(eur(run({ steps, groups: [tool(1, 8000, "IN")], planned: ["LATER"] }), "LATER")).toEqual(["usd_pool_prerequisite_failed"]);
  });

  it("an unposted fee offset by an equal exchange gain holds the next outflow", () => {
    const exchange = { ...step("FEE", 3, -5000, "average", 4000), fee: 100 };
    expect(eur(run({ steps: [IN, exchange, BUY], groups: [tool(1, 8000, "IN")], planned: ["BUY"] }), "FEE", "BUY")).toEqual(["usd_pool_prerequisite_unbooked", "usd_pool_prerequisite_failed"]);
  });
  it("an exchange that needs no journal waits for nothing", () => {
    const even = step("EVEN", 3, 5000, { cents: 4000 }, -4000);
    expect(eur(run({ steps: [IN, even, BUY], groups: [tool(1, 8000, "IN")], planned: ["BUY"] }), "EVEN", "BUY")).toEqual([4000, -8000]);
  });
});
