import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetAuthBrakes } from "./api-health.js";
import { HttpClient } from "./http-client.js";
import { RATE_LIMIT_LOG_FILE_NAME, resetRateLimitDiagnostics } from "./rate-limit-diagnostics.js";

const START = new Date("2026-12-22T10:00:00.000Z");
const config = {
  apiKeyId: "secret-key-id",
  apiPublicValue: "secret-public-value",
  apiPassword: "secret-password",
  baseUrl: "https://rmp-api.rik.ee/v1",
};
const JSON_TYPE = { "content-type": "application/json" };
const ok = () => new Response("{}", { status: 200, headers: JSON_TYPE });
const refused = (body = "error code: 1015", headers: Record<string, string> = {}) => new Response(body, { status: 429, headers });

let root: string;
let logFile: string;
let fetchMock: ReturnType<typeof vi.fn<(url: string, init: RequestInit) => Promise<Response>>>;
/** Send times in ms after START. */
let sentAt: number[];

/** The complete lines written so far. */
const readLog = () => existsSync(logFile)
  ? readFileSync(logFile, "utf8").split("\n").slice(0, -1).map(line => JSON.parse(line) as Record<string, unknown>)
  : [];
/** Log writes use the real filesystem, so wait for them in real time while the clock is fake. */
async function waitForLines(count: number) {
  const { setTimeout: realSleep } = await import("node:timers/promises");
  for (let i = 0; i < 200 && readLog().length < count; i++) await realSleep(5);
  return readLog();
}
async function run<T>(promise: Promise<T>): Promise<T> {
  promise.catch(() => undefined);
  await vi.runAllTimersAsync();
  return promise;
}
/** Answers the given responses in turn, then 200. */
function answer(...responses: Array<() => Response>) {
  fetchMock.mockImplementation(async () => {
    sentAt.push(Date.now() - START.getTime());
    return (responses.shift() ?? ok)();
  });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "rate-limit-"));
  logFile = join(root, "config", RATE_LIMIT_LOG_FILE_NAME);
  vi.stubEnv("EARVELDAJA_CONFIG_DIR", join(root, "config"));
  vi.stubEnv("EARVELDAJA_RATE_LIMIT_DIAGNOSTICS", "true");
  vi.useFakeTimers({ now: START, toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  sentAt = [];
  answer();
  resetAuthBrakes();
  resetRateLimitDiagnostics();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  resetRateLimitDiagnostics();
  rmSync(root, { recursive: true, force: true });
});

describe("rate-limit diagnostics", () => {
  it.each([undefined, "", "0", "false"])("flag %j: no file, and the 100 ms interval stays after a 429", async flag => {
    vi.stubEnv("EARVELDAJA_RATE_LIMIT_DIAGNOSTICS", flag);
    const clone = vi.spyOn(Response.prototype, "clone");
    answer(refused);
    const client = new HttpClient(config);
    await run(Promise.all([client.get("/clients"), client.get("/clients"), client.get("/clients")]));
    // The refused request retries after its 1 s backoff; the others keep their 100 ms turns.
    expect(sentAt).toEqual([0, 100, 200, 1_000]);
    expect(clone).not.toHaveBeenCalled();
    clone.mockRestore();
    expect(existsSync(join(root, "config"))).toBe(false);
  });

  it("writes one private line per 429 with exactly the documented fields", async () => {
    answer(() => refused("<html>Error 1015 | Cloudflare private-body</html>", {
      "retry-after": "3", "cf-ray": "ray-TLL", "cf-mitigated": "challenge", server: "cloudflare",
      "RateLimit-Limit": "50", "x-ratelimit-remaining": "0", "set-cookie": "private-cookie",
    }));
    await run(new HttpClient(config, "Private Company OÜ").request("/transactions/123456/register", {
      method: "PATCH", body: { note: "private-note", amount: 98765.43 }, params: { search: "private-query" },
    }));
    expect(await waitForLines(1)).toEqual([{
      time: START.toISOString(), method: "PATCH", path: "/v1/transactions/:id/register", attempt: 1,
      sent_1s: 1, sent_10s: 1, sent_60s: 1, sent_300s: 1, failed_60s: 1,
      retry_after: "3", cf_ray: "ray-TLL", cf_mitigated: "challenge", server: "cloudflare",
      ratelimit: { "ratelimit-limit": "50", "x-ratelimit-remaining": "0" }, body_kind: "cloudflare_html",
    }]);
    expect(readFileSync(logFile, "utf8")).not.toMatch(/private|secret|123456|98765/i);
    if (process.platform !== "win32") expect(statSync(logFile).mode & 0o777).toBe(0o600);
  });

  it("masks every path part that is not a plain resource name", async () => {
    answer(refused);
    await run(new HttpClient(config).get("/sale_invoices/42/Firma%20OÜ-7?name=x"));
    expect((await waitForLines(1))[0]!.path).toBe("/v1/sale_invoices/:id/:id");
  });

  it.each([
    ['{"cloudflare_error":true,"error_code":1015}', "cloudflare_json"], ['{"messages":["busy"]}', "json"],
    ["error code: 1015", "cloudflare_text"], ["<html>busy</html>", "html"], ["busy", "text"], ["", "none"],
  ])("classifies the body %j as %s", async (body, kind) => {
    answer(() => refused(body));
    await run(new HttpClient(config).get("/clients"));
    expect((await waitForLines(1))[0]).toMatchObject({ body_kind: kind, retry_after: null, cf_ray: null, ratelimit: {} });
  });

  it("logs a 429 whose body never ends, and does not delay the retry", async () => {
    answer(() => new Response(new ReadableStream(), { status: 429 }));
    await run(new HttpClient(config).get("/clients"));
    expect(sentAt).toEqual([0, 1_000]);
    expect((await waitForLines(1))[0]!.body_kind).toBe("none");
  });

  it("logs every attempt of a refused request and leaves its error and retries unchanged", async () => {
    answer(...Array.from({ length: 4 }, () => () => refused('{"messages":["slow down"]}', JSON_TYPE)));
    await expect(run(new HttpClient(config).post("/journals", { a: 1 }))).rejects.toMatchObject({
      status: 429, method: "POST", upstream_detail: expect.stringContaining("slow down"),
    });
    expect(sentAt).toEqual([0, 1_000, 3_000, 7_000]);
    expect((await waitForLines(4)).map(line => line.attempt).sort()).toEqual([1, 2, 3, 4]);
  });

  it("counts the requests of every connection to the server in each window", async () => {
    const [a, b, demo] = [new HttpClient(config), new HttpClient({ ...config, apiKeyId: "other" }), new HttpClient({ ...config, baseUrl: "https://demo-rmp-api.rik.ee/v1" })];
    const at = async (ms: number, client: HttpClient, response: () => Response = ok) => {
      vi.setSystemTime(START.getTime() + ms);
      answer(response);
      await run(client.post("/clients", {}).catch(() => undefined));
    };
    const failure = () => new Response("{}", { status: 500 });
    await at(0, a); // 300 s before the refusal: outside the longest window
    await at(1, a);
    await at(240_000, b, failure); // 60 s before: outside the 60 s window
    await at(240_001, b, failure);
    await at(290_001, a, () => { throw new TypeError("fetch failed"); });
    await at(299_001, b);
    await at(299_500, demo);
    await at(300_000, a, refused);
    expect((await waitForLines(1))[0]).toMatchObject({ sent_1s: 2, sent_10s: 3, sent_60s: 4, sent_300s: 6, failed_60s: 3 });
  });

  it("doubles the interval per 429 up to 1 s, for every connection, then steps back every 60 s", async () => {
    const [a, b] = [new HttpClient(config), new HttpClient({ ...config, apiKeyId: "other" })];
    /** Gap between two requests queued together on two connections. */
    const gap = async () => {
      sentAt = [];
      await run(Promise.all([a.get("/clients"), b.get("/clients"), a.get("/clients")]));
      return [sentAt[1]! - sentAt[0]!, sentAt[2]! - sentAt[1]!];
    };
    const normal = await gap();
    expect(normal).toEqual([0, 100]);

    await vi.advanceTimersByTimeAsync(10_000);
    answer(refused);
    await run(a.get("/clients"));
    expect(await gap()).toEqual([200, 200]);

    // Three refusals, then an answer: a fourth would start the 429 cooldown instead.
    answer(...Array.from({ length: 3 }, () => refused));
    await run(a.get("/clients"));
    expect(await gap()).toEqual([1_000, 1_000]);

    const steps: number[][] = [];
    for (let i = 0; i < 4; i++) {
      await vi.advanceTimersByTimeAsync(60_000);
      steps.push(await gap());
    }
    expect(steps).toEqual([[500, 500], [250, 250], [125, 125], normal]);
  });

  it("logs only the known rate-limit headers, without the partition key", async () => {
    answer(() => refused("", {
      RateLimit: '"default";r=0;t=30;pk="private;key,1"', "RateLimit-Policy": '"a";q=50;pk=:cHJpdmF0ZQ==:;w=10, "b";pk=private-ip;q=500',
      "X-RateLimit-Limit": "50", "RateLimit-Remaining": "0", "X-RateLimit-Reset": "30", "X-Rate-Limit-Retry-After": "30",
      "x-ratelimit-user": "private-user", "x-ratelimit-key": "private-key", "x-private-ratelimit-limit": "private",
    }));
    await run(new HttpClient(config).get("/clients"));
    expect((await waitForLines(1))[0]!.ratelimit).toEqual({
      ratelimit: '"default";r=0;t=30', "ratelimit-policy": '"a";q=50;w=10, "b";q=500',
      "x-ratelimit-limit": "50", "ratelimit-remaining": "0", "x-ratelimit-reset": "30", "x-rate-limit-retry-after": "30",
    });
  });

  /** Long enough for a (wrongly attempted) write to land. */
  const settle = async () => {
    vi.useRealTimers();
    await new Promise(resolve => setTimeout(resolve, 100));
  };

  it.skipIf(process.platform === "win32")("does not write through a symlink", async () => {
    mkdirSync(join(root, "config"));
    const target = join(root, "target");
    writeFileSync(target, "", { mode: 0o644 });
    symlinkSync(target, logFile);
    answer(refused);
    await expect(run(new HttpClient(config).get("/clients"))).resolves.toEqual({});
    await settle();
    expect(statSync(target).size).toBe(0);
  });

  it("stops appending once the file has reached 5 MB", async () => {
    const limit = 5 * 1024 * 1024;
    mkdirSync(join(root, "config"));
    writeFileSync(logFile, "");
    truncateSync(logFile, limit - 1);
    const client = new HttpClient(config);
    answer(refused);
    await run(client.get("/clients"));
    await vi.waitFor(() => expect(statSync(logFile).size).toBeGreaterThan(limit));
    const { size } = statSync(logFile);
    answer(refused);
    await run(client.get("/clients"));
    await settle();
    expect(statSync(logFile).size).toBe(size);
  });

  it("ignores a log write failure", async () => {
    writeFileSync(join(root, "config"), "a file where the directory should be");
    answer(refused);
    await expect(run(new HttpClient(config).get("/clients"))).resolves.toEqual({});
    vi.useRealTimers();
    await new Promise(resolve => setTimeout(resolve, 50)); // an unhandled rejection would fail the run
    expect(existsSync(logFile)).toBe(false);
  });
});
