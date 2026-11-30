import { vi } from "vitest";
import type { EcbFetch, EcbFetchResponse, EcbRateDeps } from "../fx/ecb-rates.js";

/**
 * Offline ECB source for the Wise import tests (synthetic rates only). Every
 * calendar day of the requested window has an observation of `rates[CCY]`
 * (default `fallback`), so any past row date resolves and is final; with
 * `skipWeekends` Saturdays and Sundays have none (the ECB publishes on business
 * days only). A currency mapped to `null` answers HTTP 503 (ecb_rate_unavailable).
 */
const ECB_HEADER = "KEY,FREQ,CURRENCY,CURRENCY_DENOM,EXR_TYPE,EXR_SUFFIX,TIME_PERIOD,OBS_VALUE,OBS_STATUS";

function ecbResponse(body: string, status = 200): EcbFetchResponse {
  return { ok: status >= 200 && status < 300, status, headers: { get: () => null }, text: async () => body };
}

export type WiseEcbFetchMock = ReturnType<typeof vi.fn> & EcbFetch;

export function wiseEcbFetch(
  rates: Record<string, string | null> = {},
  fallback = "1.25",
  options: { skipWeekends?: boolean } = {},
): WiseEcbFetchMock {
  return vi.fn(async (url: string) => {
    const currency = /\/EXR\/D\.([A-Z]{3})\.EUR\./.exec(url)?.[1] ?? "";
    const rate = Object.prototype.hasOwnProperty.call(rates, currency) ? rates[currency] : fallback;
    if (rate === null) return ecbResponse("Service Unavailable", 503);
    const params = new URL(url).searchParams;
    const days: string[] = [];
    for (let day = new Date(`${params.get("startPeriod")}T00:00:00Z`); day <= new Date(`${params.get("endPeriod")}T00:00:00Z`); day.setUTCDate(day.getUTCDate() + 1)) {
      if (options.skipWeekends === true && (day.getUTCDay() === 0 || day.getUTCDay() === 6)) continue;
      days.push(day.toISOString().slice(0, 10));
    }
    return ecbResponse([ECB_HEADER, ...days.map(day => `EXR.D.${currency}.EUR.SP00.A,D,${currency},EUR,SP00,A,${day},${rate},A`)].join("\n") + "\n");
  }) as WiseEcbFetchMock;
}

/** ECB deps with a private cache and a fixed "today" after every fixture date. */
export function wiseEcbDeps(fetch: EcbFetch = wiseEcbFetch()): EcbRateDeps {
  return { fetch, today: () => "2099-01-01", now: () => new Date("2026-11-30T08:00:00Z"), cache: new Map() };
}
