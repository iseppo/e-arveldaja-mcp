import { describe, expect, it, vi } from "vitest";
import {
  ecbObservationsUrl,
  fetchEcbObservations,
  readFrozenFxOutcomes,
  replayApplicableFx,
  replayFrozenFx,
  resolveEcbRate,
  resolveFrozenFxOutcomes,
  resolveFrozenFxRange,
  type EcbFetch,
  type EcbFetchResponse,
} from "./ecb-rates.js";

const HEADER = "KEY,FREQ,CURRENCY,CURRENCY_DENOM,EXR_TYPE,EXR_SUFFIX,TIME_PERIOD,OBS_VALUE,OBS_STATUS";

function csv(rows: Array<[string, string]>, key = "EXR.D.USD.EUR.SP00.A"): string {
  return [HEADER, ...rows.map(([date, value]) => `${key},D,USD,EUR,SP00,A,${date},${value},A`)].join("\n") + "\n";
}

function response(body: string, init: { status?: number; contentLength?: string } = {}): EcbFetchResponse {
  const status = init.status ?? 200;
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name: string) => (name === "content-length" ? init.contentLength ?? null : null) },
    text: async () => body,
  };
}

function fakeFetch(...bodies: Array<EcbFetchResponse | Error>): ReturnType<typeof vi.fn> & EcbFetch {
  const fn = vi.fn();
  for (const body of bodies) {
    if (body instanceof Error) fn.mockRejectedValueOnce(body);
    else fn.mockResolvedValueOnce(body);
  }
  return fn as ReturnType<typeof vi.fn> & EcbFetch;
}

const deps = (fetch: EcbFetch, today = "2026-10-31") => ({ fetch, today: () => today, now: () => new Date("2026-10-31T08:00:00Z"), cache: new Map() });

describe("ECB reference rates", () => {
  it.each([
    ["2026-03-13", "2026-03-12", false],
    ["2026-03-15", "2026-03-12", false],
    ["2026-03-15", "2026-03-13", true],
    ["2026-12-27", "2026-12-24", true],
    ["2026-12-27", "2026-12-23", false],
  ] as const)("checks the applicable rate day for %s with only %s frozen", async (date, observed, applicable) => {
    const fetch = fakeFetch(response(csv([[observed, "1.25"]])));
    const frozen = await resolveFrozenFxOutcomes([`USD:${date}`], deps(fetch, "2027-01-01"));
    const evidence = replayFrozenFx(frozen, "USD", date);
    expect(evidence).toMatchObject({ ok: true, rate: { rate_date: observed } });
    expect(replayApplicableFx(frozen, "USD", date)).toEqual(applicable ? evidence : { ok: false, code: "ecb_rate_day_missing" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("fetches the days of a long statement by the year, keeps final rates and stops asking an ECB that does not answer", async () => {
    const fetch = fakeFetch(response(csv([["2024-01-05", "1.10"], ["2024-06-03", "1.20"], ["2024-06-04", "1.21"]])), new Error("offline"));
    const options = deps(fetch);
    const days = ["2024-06-03", "2024-01-07", "2024-02-01", "2025-02-03", "2026-02-02", "2026-10-31"];
    const outcomes = await resolveFrozenFxRange("USD", days, options);
    expect(outcomes["USD:2024-01-07"]).toMatchObject({ ok: true, rate: { rate: "1.10", rate_date: "2024-01-05" } });
    expect(outcomes["USD:2024-06-03"]).toMatchObject({ ok: true, rate: { rate: "1.20" } });
    // No observation within the lookback is never filled from an older one.
    expect(outcomes["USD:2024-02-01"]).toEqual({ ok: false, code: "ecb_rate_unavailable" });
    expect(outcomes["USD:2025-02-03"]).toEqual({ ok: false, code: "ecb_rate_unavailable" });
    expect(outcomes["USD:2026-02-02"]).toEqual({ ok: false, code: "ecb_rate_unavailable" });
    expect(outcomes["USD:2026-10-31"]).toEqual({ ok: false, code: "ecb_rate_not_final" });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[0]![0]).toContain("startPeriod=2023-12-31&endPeriod=2024-12-30");
    expect(await resolveFrozenFxRange("USD", ["2024-01-07"], options)).toEqual({ "USD:2024-01-07": outcomes["USD:2024-01-07"] });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("builds the documented data-API URL", () => {
    expect(ecbObservationsUrl("USD", "2026-09-25", "2026-10-05")).toBe(
      "https://data-api.ecb.europa.eu/service/data/EXR/D.USD.EUR.SP00.A?startPeriod=2026-09-25&endPeriod=2026-10-05&format=csvdata",
    );
  });

  it("parses the verified CSV shape and returns the rate of the requested day", async () => {
    const fetch = fakeFetch(response(csv([["2026-10-01", "1.1298"], ["2026-10-02", "1.1225"], ["2026-10-05", "1.1180"]])));
    const outcome = await resolveEcbRate("USD", "2026-10-02", deps(fetch));
    expect(outcome).toEqual({
      ok: true,
      rate: expect.objectContaining({ source: "ecb", rate: "1.1225", rate_date: "2026-10-02", requested_date: "2026-10-02", orientation: "foreign_per_eur", series: "EXR.D.USD.EUR.SP00.A" }),
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]![0]).toBe(ecbObservationsUrl("USD", "2026-09-25", "2026-10-09"));
  });

  it("takes Friday's rate for a weekend day", async () => {
    const fetch = fakeFetch(response(csv([["2026-10-02", "1.1225"], ["2026-10-05", "1.1180"]])));
    const outcome = await resolveEcbRate("USD", "2026-10-04", deps(fetch));
    expect(outcome.ok && outcome.rate).toMatchObject({ rate: "1.1225", rate_date: "2026-10-02", requested_date: "2026-10-04" });
  });

  it("keeps the raw pre-Christmas observation as evidence but cannot book Monday with it", async () => {
    const fetch = fakeFetch(response(csv([["2026-12-23", "1.0900"], ["2026-12-29", "1.0950"]])));
    const outcome = await resolveEcbRate("USD", "2026-12-28", deps(fetch, "2027-01-10"));
    expect(outcome.ok && outcome.rate.rate_date).toBe("2026-12-23");
    // Both 24 and 28 December are scheduled publication days.
    expect(replayApplicableFx({ "USD:2026-12-28": outcome }, "USD", "2026-12-28")).toEqual({ ok: false, code: "ecb_rate_day_missing" });
  });

  it("an eight-day gap is unavailable", async () => {
    const fetch = fakeFetch(response(csv([["2026-10-12", "1.1000"]])));
    expect(await resolveEcbRate("USD", "2026-10-11", deps(fetch))).toEqual({ ok: false, code: "ecb_rate_unavailable" });
  });

  it("today and later are not final and fetch nothing", async () => {
    const fetch = fakeFetch();
    expect(await resolveEcbRate("USD", "2026-10-31", deps(fetch))).toEqual({ ok: false, code: "ecb_rate_not_final" });
    expect(await resolveEcbRate("USD", "2026-11-02", deps(fetch))).toEqual({ ok: false, code: "ecb_rate_not_final" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ["wrong KEY", csv([["2026-10-02", "1.1225"]], "EXR.D.GBP.EUR.SP00.A")],
    ["negative value", csv([["2026-10-02", "-1.1225"]])],
    ["non-decimal value", csv([["2026-10-02", "1.1e2"]])],
    ["date outside the window", csv([["2026-11-30", "1.1225"]])],
    ["missing column", "KEY,TIME_PERIOD\nEXR.D.USD.EUR.SP00.A,2026-10-02\n"],
    ["malformed CSV (unterminated quote)", `${csv([["2026-10-02", "1.1225"]])}EXR.D.USD.EUR.SP00.A,D,USD,EUR,SP00,A,2026-10-01,"1.12,A\n`],
  ])("%s is ecb_response_invalid", async (_label, body) => {
    const fetch = fakeFetch(response(body));
    expect(await resolveEcbRate("USD", "2026-10-02", deps(fetch))).toEqual({ ok: false, code: "ecb_response_invalid" });
  });

  it("an oversized body is invalid (declared or actual)", async () => {
    const big = csv([["2026-10-02", "1.1225"]]) + "x".repeat(70 * 1024);
    expect(await resolveEcbRate("USD", "2026-10-02", deps(fakeFetch(response("", { contentLength: String(70 * 1024) })))))
      .toEqual({ ok: false, code: "ecb_response_invalid" });
    expect(await resolveEcbRate("USD", "2026-10-02", deps(fakeFetch(response(big))))).toEqual({ ok: false, code: "ecb_response_invalid" });
  });

  it("reads a streamed body and stops pulling an undeclared oversized one at the cap", async () => {
    const encoder = new TextEncoder();
    const streamed = (chunks: () => Uint8Array | null) => {
      let pulled = 0;
      let cancelled = false;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          const chunk = chunks();
          pulled += chunk?.byteLength ?? 0;
          if (chunk) controller.enqueue(chunk); else controller.close();
        },
        cancel() { cancelled = true; },
      });
      const text = vi.fn(async () => { throw new Error("text() must not be read"); });
      return { response: { ok: true, status: 200, headers: { get: () => null }, body, text }, pulled: () => pulled, cancelled: () => cancelled, text };
    };
    const good = encoder.encode(csv([["2026-10-02", "1.1225"], ["2026-10-05", "1.1300"]]));
    let sent = false;
    const ok = streamed(() => (sent ? null : (sent = true, good)));
    expect(await resolveEcbRate("USD", "2026-10-02", deps(fakeFetch(ok.response)))).toMatchObject({ ok: true, rate: { rate: "1.1225" } });
    expect(ok.text).not.toHaveBeenCalled();

    const endless = streamed(() => encoder.encode("x".repeat(8 * 1024)));
    expect(await resolveEcbRate("USD", "2026-10-02", deps(fakeFetch(endless.response)))).toEqual({ ok: false, code: "ecb_response_invalid" });
    expect(endless.cancelled()).toBe(true);
    expect(endless.pulled()).toBeLessThanOrEqual(64 * 1024 + 3 * 8 * 1024);
    expect(endless.text).not.toHaveBeenCalled();
  });

  it("releases the unread body of a 404 and an HTTP error", async () => {
    for (const status of [404, 503]) {
      let cancelled = false;
      const body = new ReadableStream<Uint8Array>({ pull() {}, cancel() { cancelled = true; } });
      const fetch = fakeFetch({ ...response("", { status }), body });
      await resolveEcbRate("USD", "2026-10-02", deps(fetch));
      expect(cancelled).toBe(true);
    }
  });

  it("timeout, network error and HTTP errors are unavailable; 404 is an empty window", async () => {
    expect(await resolveEcbRate("USD", "2026-10-02", deps(fakeFetch(new Error("aborted"))))).toEqual({ ok: false, code: "ecb_rate_unavailable" });
    expect(await resolveEcbRate("USD", "2026-10-02", deps(fakeFetch(response("err", { status: 503 }))))).toEqual({ ok: false, code: "ecb_rate_unavailable" });
    expect(await resolveEcbRate("USD", "2026-10-02", deps(fakeFetch(response("No results found", { status: 404 }))))).toEqual({ ok: false, code: "ecb_rate_unavailable" });
  });

  it("aborts a hanging request after the timeout", async () => {
    vi.useFakeTimers();
    try {
      const fetch: EcbFetch = (_url, init) => new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(new Error("aborted")));
      });
      const pending = fetchEcbObservations("USD", "2026-09-25", "2026-10-02", { fetch });
      await vi.advanceTimersByTimeAsync(10_001);
      expect(await pending).toEqual({ ok: false, code: "ecb_rate_unavailable", unreachable: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses EUR and malformed currencies without a request", async () => {
    const fetch = fakeFetch();
    expect(await resolveEcbRate("EUR", "2026-10-02", deps(fetch))).toEqual({ ok: false, code: "ecb_response_invalid" });
    expect(await fetchEcbObservations("US/D", "2026-09-25", "2026-10-02", { fetch })).toEqual({ ok: false, code: "ecb_response_invalid" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("a final rate (a later day exists) is served from cache with no second request", async () => {
    const fetch = fakeFetch(response(csv([["2026-10-02", "1.1225"], ["2026-10-05", "1.1180"]])));
    const shared = deps(fetch);
    await resolveEcbRate("USD", "2026-10-02", shared);
    const again = await resolveEcbRate("USD", "2026-10-02", shared);
    expect(again.ok && again.rate.rate).toBe("1.1225");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("returns an earlier rate over an unexplained gap, but never remembers or reuses it as final", async () => {
    const gap = csv([["2026-03-10", "1.10"], ["2026-03-12", "1.20"]]);
    const fetch = fakeFetch(response(gap), response(csv([["2026-03-10", "1.10"], ["2026-03-11", "1.25"], ["2026-03-12", "1.20"]])));
    const shared = deps(fetch);
    const first = await resolveEcbRate("USD", "2026-03-11", shared);
    expect(first.ok && first.rate).toMatchObject({ rate: "1.10", rate_date: "2026-03-10" });
    const second = await resolveEcbRate("USD", "2026-03-11", shared);
    expect(second.ok && second.rate).toMatchObject({ rate: "1.25", rate_date: "2026-03-11" });
    // An entry that is already in the cache is not trusted either.
    if (first.ok) shared.cache.set("USD:2026-03-11", { record: first.rate });
    fetch.mockResolvedValueOnce(response(csv([["2026-03-11", "1.26"], ["2026-03-12", "1.20"]])));
    const third = await resolveEcbRate("USD", "2026-03-11", shared);
    expect(third.ok && third.rate.rate).toBe("1.26");
  });

  it("remembers a rate carried over a weekend or a TARGET closing day", async () => {
    const fetch = fakeFetch(response(csv([["2026-04-02", "1.10"], ["2026-04-07", "1.20"]])));
    const shared = deps(fetch);
    for (let i = 0; i < 2; i++) await resolveEcbRate("USD", "2026-04-06", shared);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("a corrected previous-day observation replaces the provisional one and is then cached final", async () => {
    const fetch = fakeFetch(
      response(csv([["2026-10-29", "1.1172"]])),
      response(csv([["2026-10-29", "1.1175"], ["2026-10-30", "1.1180"]])),
    );
    const shared = deps(fetch, "2026-10-30");
    const first = await resolveEcbRate("USD", "2026-10-29", shared);
    expect(first.ok && first.rate.rate).toBe("1.1172");
    const laterDeps = { ...shared, today: () => "2026-10-31" };
    const second = await resolveEcbRate("USD", "2026-10-29", laterDeps);
    expect(second.ok && second.rate.rate).toBe("1.1175");
    const third = await resolveEcbRate("USD", "2026-10-29", laterDeps);
    expect(third.ok && third.rate.rate).toBe("1.1175");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("freezes successes and failures; replay never fetches and an absent key is fx_rate_unbound", async () => {
    // Keys resolve in sorted order: GBP first (times out), then USD.
    const fetch = fakeFetch(new Error("timeout"), response(csv([["2026-10-01", "1.1298"], ["2026-10-02", "1.1225"]])));
    const frozen = await resolveFrozenFxOutcomes(["USD:2026-10-01", "USD:2026-10-31", "GBP:2026-10-01"], deps(fetch));
    expect(frozen["USD:2026-10-01"]).toMatchObject({ ok: true, rate: { rate: "1.1298" } });
    expect(frozen["USD:2026-10-31"]).toEqual({ ok: false, code: "ecb_rate_not_final" });
    expect(frozen["GBP:2026-10-01"]).toEqual({ ok: false, code: "ecb_rate_unavailable" });
    const roundTripped = readFrozenFxOutcomes(JSON.parse(JSON.stringify({ fx_outcomes: frozen })));
    expect(replayFrozenFx(roundTripped, "GBP", "2026-10-01")).toEqual({ ok: false, code: "ecb_rate_unavailable" });
    expect(replayFrozenFx(roundTripped, "USD", "2026-10-01")).toMatchObject({ ok: true, rate: { rate: "1.1298" } });
    expect(replayFrozenFx(roundTripped, "USD", "2026-10-02")).toEqual({ ok: false, code: "fx_rate_unbound" });
    expect(replayFrozenFx(roundTripped, "USD", "__proto__")).toEqual({ ok: false, code: "fx_rate_unbound" });
    // A damaged rate (zero, or too large to be finite) is dropped, never divided by.
    for (const rate of ["0", "0.000", "1" + "0".repeat(400)]) {
      const damaged = readFrozenFxOutcomes({ fx_outcomes: { "USD:2026-10-01": { ok: true, rate: { source: "ecb", rate, rate_date: "2026-10-01", requested_date: "2026-10-01" } } } });
      expect(replayFrozenFx(damaged, "USD", "2026-10-01")).toEqual({ ok: false, code: "fx_rate_unbound" });
    }
  });
  it("stops asking an unreachable ECB after the first failure per currency (Fable 2026-12-15 wise-fx m3)", async () => {
    // GBP times out on its first date; its other dates are unavailable without a fetch.
    // USD (another currency) is still fetched; a date that only lacks an observation does not stop USD.
    // (An HTTP error is an answer, not unreachable: Lightyear tests pin that a 503 stops nothing else.)
    const fetch = fakeFetch(
      new Error("timeout"),
      response("", { status: 404 }),
      response(csv([["2026-10-01", "1.1298"], ["2026-10-02", "1.1225"]])),
    );
    const frozen = await resolveFrozenFxOutcomes(
      ["GBP:2026-10-01", "GBP:2026-10-02", "GBP:2026-10-05", "GBP:2026-10-31", "USD:2026-08-01", "USD:2026-10-01"],
      deps(fetch),
    );
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(fetch.mock.calls.map(([url]) => String(url).includes("/D.GBP.") ? "GBP" : "USD")).toEqual(["GBP", "USD", "USD"]);
    for (const date of ["2026-10-01", "2026-10-02", "2026-10-05"]) {
      expect(frozen[`GBP:${date}`]).toEqual({ ok: false, code: "ecb_rate_unavailable" });
    }
    expect(frozen["GBP:2026-10-31"]).toEqual({ ok: false, code: "ecb_rate_not_final" });
    expect(frozen["USD:2026-08-01"]).toEqual({ ok: false, code: "ecb_rate_unavailable" });
    expect(frozen["USD:2026-10-01"]).toMatchObject({ ok: true, rate: { rate: "1.1298" } });
  });
});
