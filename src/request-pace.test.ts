import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { REQUEST_PACE, RequestPace, resetAuthBrakes } from "./api-health.js";
import { HttpClient } from "./http-client.js";

/** Most sends in any window that starts at a send. */
function busiestWindow(sends: readonly number[]): number {
  return Math.max(...sends.map(start => sends.filter(at => at >= start && at - start < REQUEST_PACE.windowMs).length));
}

/** Sends `count` requests one after another, each `gap(i)` ms after the one before at the earliest. */
function run(count: number, gap: (index: number) => number): { sends: number[]; waits: number[] } {
  let now = 1_000;
  const pace = new RequestPace(() => now);
  const sends: number[] = [];
  const waits: number[] = [];
  for (let index = 0; index < count; index++) {
    const min = gap(index);
    const wait = pace.reserve(min);
    waits.push(wait - min);
    now += wait;
    sends.push(now);
  }
  return { sends, waits };
}

describe("RequestPace", () => {
  it("does not slow the free burst", () => {
    expect(Math.max(...run(REQUEST_PACE.freeBurst, () => 100).waits)).toBe(0);
  });

  it.each([
    ["full speed", () => 100],
    ["no spacing at all", () => 0],
    ["a lone request and a pause before the burst", (index: number) => index === 1 ? 30_000 : 100],
    ["bursts with pauses", (index: number) => index % 150 === 149 ? 25_000 : 50],
    ["irregular gaps", (index: number) => (index * 7_919) % 700],
  ])("keeps every minute at or below the maximum without a long stop: %s", (_name, gap) => {
    const { sends, waits } = run(1_500, gap);
    expect(busiestWindow(sends)).toBeLessThanOrEqual(REQUEST_PACE.maxPerWindow);
    expect(Math.max(...waits)).toBeLessThan(REQUEST_PACE.windowMs / REQUEST_PACE.freeBurst + 1);
  });

  it("uses the allowance: a long run keeps close to the maximum", () => {
    const { sends } = run(1_100, () => 100);
    const minutes = (sends.at(-1)! - sends[0]!) / 60_000;
    expect(1_100 / minutes).toBeGreaterThan(REQUEST_PACE.maxPerWindow * 0.95);
  });

  it("reserves separate slots for callers that ask at the same moment", () => {
    const pace = new RequestPace(() => 0);
    const slots = Array.from({ length: 500 }, () => pace.reserve(0));
    expect(busiestWindow(slots)).toBeLessThanOrEqual(REQUEST_PACE.maxPerWindow);
  });
});

describe("RequestPace with timers that fire late", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it.each([
    ["one long delay at the maximum", (index: number) => index === 180 ? 600 : 0],
    ["every timer a little late", (index: number) => index % 7 * 20],
    ["long stops now and then", (index: number) => index % 90 === 89 ? 5_000 : 0],
  ])("keeps every minute at or below the maximum: %s", async (_name, late) => {
    let delayed = 0;
    const pace = new RequestPace(() => performance.now() + delayed);
    const sends: number[] = [];
    for (let index = 0; index < 700; index++) {
      const turn = pace.wait(100);
      delayed += late(index);
      await vi.advanceTimersToNextTimerAsync();
      await turn;
      sends.push(performance.now() + delayed);
    }
    expect(busiestWindow(sends)).toBeLessThanOrEqual(REQUEST_PACE.maxPerWindow);
  });
});

describe("HttpClient pace", () => {
  const config = (id: string) => ({ apiKeyId: id, apiPublicValue: "public", apiPassword: "secret", baseUrl: "https://pace.example/v1" });

  beforeEach(() => { resetAuthBrakes(); vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); resetAuthBrakes(); });

  it("counts the requests of two connections to one server together", async () => {
    const sends: number[] = [];
    vi.stubGlobal("fetch", vi.fn(async () => {
      sends.push(performance.now());
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }));
    const clients = [new HttpClient(config("a")), new HttpClient(config("b"))];
    const all = Promise.all(Array.from({ length: 300 }, (_, index) => clients[index % 2]!.request("/clients", {})));
    await vi.advanceTimersByTimeAsync(180_000);
    await all;
    expect(sends).toHaveLength(300);
    expect(busiestWindow(sends)).toBeLessThanOrEqual(REQUEST_PACE.maxPerWindow);
  });

  it("counts retries, and refused requests during a cooldown take no place", async () => {
    const reserve = vi.spyOn(RequestPace.prototype, "reserve");
    const answers = [503, 200, 429];
    const fetchMock = vi.fn(async () => {
      const status = answers.shift()!;
      return new Response("{}", { status, headers: { "content-type": "application/json", ...(status === 429 ? { "retry-after": "300" } : {}) } });
    });
    vi.stubGlobal("fetch", fetchMock);
    const client = new HttpClient(config("a"));

    const retried = client.request("/clients", {});
    await vi.advanceTimersByTimeAsync(10_000);
    await retried;
    expect(reserve).toHaveBeenCalledTimes(2);

    await expect(client.request("/clients", {})).rejects.toMatchObject({ status: 429 });
    await expect(client.request("/clients", {})).rejects.toMatchObject({ code: "rate_limit_cooldown" });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(reserve).toHaveBeenCalledTimes(3);
    reserve.mockRestore();
  });

  it("a system clock set back does not hold up any connection", async () => {
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    const clients = [new HttpClient(config("a")), new HttpClient(config("b"))];
    await clients[0]!.request("/clients", {});
    vi.setSystemTime(Date.now() - 600_000);
    const all = Promise.all(clients.map(client => client.request("/clients", {})));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    await all;
  });
});
