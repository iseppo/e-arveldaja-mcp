// Opt-in 429 diagnostics (EARVELDAJA_RATE_LIMIT_DIAGNOSTICS), off by default.
//
// Cloudflare in front of the RIK API limits requests per IP address and does
// not publish the limit. When on, every 429 appends one line to a local file
// and slows this process down for a while. Nothing is sent anywhere.
import { constants } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import { join } from "node:path";
import { getGlobalConfigDir, rateLimitDiagnosticsEnabled } from "./config.js";

export const RATE_LIMIT_LOG_FILE_NAME = "rate-limit-log.jsonl";

const SENT_HISTORY_MS = 300_000;
const SLOWDOWN_MAX_INTERVAL_MS = 1_000;
/** One step back towards the normal interval per this long without a 429. */
const SLOWDOWN_STEP_MS = 60_000;
const BODY_SNIFF_MAX_CHARS = 4_096;
const BODY_SNIFF_MAX_WAIT_MS = 2_000;
const HEADER_VALUE_MAX_CHARS = 200;
/** The log stops growing here; delete the file to start over. */
const RATE_LIMIT_LOG_MAX_BYTES = 5 * 1024 * 1024;
/** `RateLimit` itself carries the remaining count and reset time in the IETF form. */
const RATE_LIMIT_HEADER = /^(?:x-)?rate-?limit(?:-(?:limit|remaining|reset|policy|retry-after))?$/;
/** The partition key of a rate-limit value (quoted, `:base64:` or bare): it can identify the client. */
const PARTITION_KEY = /;?\s*\bpk\s*=\s*(?:"(?:[^"\\]|\\.)*(?:"|$)|:[^:]*(?::|$)|[^;,]*)/gi;

type BodyShape = "html" | "json" | "text";
type BodyKind = BodyShape | `cloudflare_${BodyShape}` | "none";

interface SentRequest { readonly at: number; failed: boolean }

/** Keeps plain resource names and the API version; an id or anything else becomes `:id`. */
function maskPath(path: string): string {
  return path.split(/[?#]/)[0]!.split("/").map(part => /^(?:[a-z_]*|v\d+)$/.test(part) ? part : ":id").join("/");
}

/** Classifies the start of a copy of the body; the caller's own body stays readable. */
async function sniffBody(response: Response): Promise<BodyKind> {
  const reader = response.clone().body?.getReader();
  if (!reader) return "none";
  // Not awaited: cancelling one copy settles only once the other is done too.
  const stop = () => { reader.cancel().catch(() => undefined); };
  const timer = setTimeout(stop, BODY_SNIFF_MAX_WAIT_MS);
  const decoder = new TextDecoder();
  let text = "";
  try {
    while (text.length < BODY_SNIFF_MAX_CHARS) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    // Classify what arrived before the connection dropped.
  } finally {
    clearTimeout(timer);
    stop();
  }
  const start = text.trimStart();
  if (start === "") return "none";
  const shape: BodyShape = start.startsWith("<") ? "html" : /^[{[]/.test(start) ? "json" : "text";
  return /cloudflare|error code: 1\d{3}/i.test(start) ? `cloudflare_${shape}` : shape;
}

async function appendPrivateLine(line: string): Promise<void> {
  const dir = getGlobalConfigDir();
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const flags = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0);
  const file = await open(join(dir, RATE_LIMIT_LOG_FILE_NAME), flags, 0o600);
  try {
    if ((await file.stat()).size >= RATE_LIMIT_LOG_MAX_BYTES) return;
    await file.chmod(0o600);
    await file.appendFile(line);
  } finally {
    await file.close();
  }
}

/** One API server's request history and slowdown, shared by every connection to it. */
class RateLimitDiagnostics {
  private sent: SentRequest[] = [];
  private intervalMs: number;
  private steppedAt = 0;
  private nextSlotAt = 0;

  constructor(private readonly normalIntervalMs: number, private readonly now: () => number = Date.now) {
    this.intervalMs = normalIntervalMs;
  }

  /** Extra wait before the next send; 0 unless a recent 429 slowed the server down. Reserves the slot. */
  slowdownWaitMs(): number {
    const now = this.now();
    while (this.intervalMs > this.normalIntervalMs && now - this.steppedAt >= SLOWDOWN_STEP_MS) {
      this.intervalMs = Math.max(this.normalIntervalMs, this.intervalMs / 2);
      this.steppedAt += SLOWDOWN_STEP_MS;
    }
    if (this.intervalMs <= this.normalIntervalMs) return 0;
    const slot = Math.max(now, this.nextSlotAt);
    this.nextSlotAt = slot + this.intervalMs;
    return slot - now;
  }

  /** Counts one request about to be sent. Report its outcome on the returned handle. */
  recordSend(method: string, path: string, attempt: number): { noAnswer(): void; answered(response: Response): void } {
    const now = this.now();
    this.sent = this.sent.filter(entry => now - entry.at < SENT_HISTORY_MS);
    const request: SentRequest = { at: now, failed: false };
    this.sent.push(request);
    return {
      noAnswer: () => { request.failed = true; },
      answered: response => {
        request.failed = !response.ok;
        if (response.status !== 429) return;
        this.slowDown();
        // Best effort: a failed log write must never affect the request.
        this.log(method, path, attempt, request, response).catch(() => undefined);
      },
    };
  }

  /** Doubles the interval, up to the maximum, and pushes the next slot out by it. */
  private slowDown(): void {
    const now = this.now();
    this.intervalMs = Math.min(SLOWDOWN_MAX_INTERVAL_MS, this.intervalMs * 2);
    this.steppedAt = now;
    this.nextSlotAt = Math.max(this.nextSlotAt, now + this.intervalMs);
  }

  private async log(method: string, path: string, attempt: number, request: SentRequest, response: Response): Promise<void> {
    // Windows end when the refused request was sent (and include it): that is
    // what the limiter saw, however long the answer took.
    const window = (seconds: number) => this.sent.filter(entry => entry.at <= request.at && request.at - entry.at < seconds * 1_000);
    const header = (name: string) => response.headers.get(name)?.replace(PARTITION_KEY, "").slice(0, HEADER_VALUE_MAX_CHARS) ?? null;
    const entry = {
      time: new Date(request.at).toISOString(),
      method,
      path: maskPath(path),
      attempt,
      sent_1s: window(1).length,
      sent_10s: window(10).length,
      sent_60s: window(60).length,
      sent_300s: window(300).length,
      failed_60s: window(60).filter(sent => sent.failed).length,
      retry_after: header("retry-after"),
      cf_ray: header("cf-ray"),
      cf_mitigated: header("cf-mitigated"),
      server: header("server"),
      ratelimit: Object.fromEntries([...response.headers.keys()].filter(name => RATE_LIMIT_HEADER.test(name)).map(name => [name, header(name)])),
    };
    const body_kind = await sniffBody(response);
    await appendPrivateLine(`${JSON.stringify({ ...entry, body_kind })}\n`);
  }
}

const servers = new Map<string, RateLimitDiagnostics>();

/** The shared diagnostics of the API server, or undefined when the flag is off. */
export function rateLimitDiagnosticsFor(apiBaseUrl: string, normalIntervalMs: number): RateLimitDiagnostics | undefined {
  if (!rateLimitDiagnosticsEnabled()) return undefined;
  let diagnostics = servers.get(apiBaseUrl);
  if (!diagnostics) servers.set(apiBaseUrl, diagnostics = new RateLimitDiagnostics(normalIntervalMs));
  return diagnostics;
}

/** Test hook: forget every server's history and slowdown. */
export function resetRateLimitDiagnostics(): void {
  servers.clear();
}
