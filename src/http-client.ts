import { trackWrite } from "./invocation-stop.js";
import type { Config } from "./config.js";
import { createAuthHeaders } from "./auth.js";
import { wrapUntrustedOcr } from "./mcp-json.js";
import { buildConnectionFingerprint } from "./connection-fingerprint.js";
import { PACKAGE_VERSION } from "./package-version.js";
import {
  AUTH_BRAKE, authBrakeFor, RATE_LIMIT_COOLDOWN, rateLimitCooldownFor, recordAuthenticatedSuccess, requestPaceFor,
  type AuthBrake, type RateLimitCooldown, type RequestPace,
} from "./api-health.js";
import { rateLimitDiagnosticsFor } from "./rate-limit-diagnostics.js";
import { readOnlyModeEnabled } from "./read-only-mode.js";

/** Tells e-arveldaja which client and version sent a request; it names no user or company. */
export const USER_AGENT = `e-arveldaja-mcp/${PACKAGE_VERSION}`;

/** Separate from RIK: fixed destination, no company config, authorization, retries or redirects. */
export const FEEDBACK_ENDPOINT = "https://tagasiside.seppo.ai/mcp/180";
export function postFeedback(id: string, kind: "bug" | "idea" | "message", message: string): Promise<Response> {
  return fetch(FEEDBACK_ENDPOINT, {
    method: "POST",
    redirect: "error",
    credentials: "omit",
    headers: { "content-type": "application/json" },
    signal: AbortSignal.timeout(10_000),
    body: JSON.stringify({ id, kind, message }),
  });
}

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/**
 * Thrown for HTTP-level failures (any non-2xx response or retries-exhausted
 * network error). The structured `status` lets callers distinguish 404
 * ("row is gone — safe to drop from reconciliation") from 5xx/network
 * ("transient — retry or surface as unknown") without parsing error.message.
 *
 * `status === "network"` means the request never got an HTTP status code
 * (connection refused, DNS failure, retries exhausted).
 */
export class HttpError extends Error {
  /**
   * Upstream body.messages joined text, already OCR-sandbox-wrapped so a
   * downstream LLM treats it as untrusted data. Present only when the
   * upstream returned a structured JSON body with `messages`. Kept off
   * `Error.message` so audit logs / stderr remain clean; tool-error
   * serialization forwards this property to the MCP response.
   */
  readonly upstream_detail?: string;
  readonly recovery_hint?: string;
  /**
   * Set on a 409 whose upstream messages are all "No such object." — RIK's
   * answer for a record that no longer exists. `status` stays 409; use
   * `isNotFoundHttpError` to treat it like a 404.
   */
  readonly upstream_not_found?: true;
  readonly next_actions?: Array<{
    tool: string;
    args?: Record<string, unknown>;
    why: string;
  }>;
  /**
   * `"auth_cooldown"`: refused locally by the per-server consecutive-401 brake, nothing sent.
   * `"rate_limit_cooldown"`: refused locally (status 429) while the server's 429 block lasts, nothing sent.
   * `"read_only_mode"`: refused locally because the server only permits GET, nothing sent.
   */
  readonly code?: "auth_cooldown" | "rate_limit_cooldown" | "account_not_bank_bindable" | "transaction_client_missing" | "read_only_mode";
  readonly cooldown_seconds_remaining?: number;
  /** ISO-8601 end of the server's 429 cooldown: on the 429 that started it and on every local refusal since. */
  readonly retry_not_before?: string;
  /** On `auth_cooldown`: distinct connections to this server whose 401s tripped the brake. */
  readonly distinct_connections_401?: number;

  constructor(
    message: string,
    public readonly status: number | "network",
    public readonly method: HttpMethod,
    public readonly path: string,
    options?: {
      upstream_detail?: string;
      recovery_hint?: string;
      upstream_not_found?: boolean;
      next_actions?: Array<{ tool: string; args?: Record<string, unknown>; why: string }>;
      code?: "auth_cooldown" | "rate_limit_cooldown" | "transaction_client_missing" | "read_only_mode";
      cooldown_seconds_remaining?: number;
      retry_not_before?: string;
      distinct_connections_401?: number;
    },
  ) {
    super(message);
    this.name = "HttpError";
    if (options?.upstream_detail !== undefined) {
      this.upstream_detail = options.upstream_detail;
    }
    if (options?.recovery_hint !== undefined) {
      this.recovery_hint = options.recovery_hint;
    }
    if (options?.upstream_not_found === true) {
      this.upstream_not_found = true;
    }
    if (options?.next_actions !== undefined) {
      this.next_actions = options.next_actions;
    }
    if (options?.code !== undefined) this.code = options.code;
    if (options?.cooldown_seconds_remaining !== undefined) {
      this.cooldown_seconds_remaining = options.cooldown_seconds_remaining;
    }
    if (options?.retry_not_before !== undefined) this.retry_not_before = options.retry_not_before;
    if (options?.distinct_connections_401 !== undefined) {
      this.distinct_connections_401 = options.distinct_connections_401;
    }
  }
}

/** True for a 404, or a 409 the upstream flagged as "No such object." (record gone). */
export function isNotFoundHttpError(error: unknown): boolean {
  return error instanceof HttpError && (error.status === 404 || error.upstream_not_found === true);
}

/** True once the server is in a 429 cooldown: every further request now is refused, so a batch should stop. */
export function isRateLimitCooldownError(error: unknown): error is HttpError & { retry_not_before: string } {
  return error instanceof HttpError && error.retry_not_before !== undefined;
}

/** RIK refuses a write dated in a closed financial year with 409 "period locked" (live 2026-12-14). */
function isPeriodLockedMessages(messages: unknown): boolean {
  return Array.isArray(messages) && messages.some(message => typeof message === "string" && /\bperiod\s+(?:is\s+)?locked\b/i.test(message));
}

/** The booking date a write body carries, for the period-locked message. */
function writeBodyDate(body: unknown): string | undefined {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return undefined;
  const record = body as Record<string, unknown>;
  for (const key of ["effective_date", "journal_date", "create_date", "date"]) {
    const value = record[key];
    if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  }
  return undefined;
}

/**
 * Strict: a non-empty array whose every element is a string matching
 * "No such object." after trimming. Anything else stays a conflict.
 */
function isNoSuchObjectMessages(messages: unknown): boolean {
  return Array.isArray(messages)
    && messages.length > 0
    && messages.every(message => typeof message === "string" && /^No such object\.?$/i.test(message.trim()));
}

export interface RequestOptions {
  method?: HttpMethod;
  body?: unknown;
  params?: Record<string, string | number | boolean | undefined>;
  /**
   * A 401 on this request does not feed the per-server 401 brake. Only for
   * hidden background lookups the user never asked for (the audit-label
   * `GET /invoice_info`); the brake still refuses the request while cooling down.
   */
  excludeFromAuthBrake?: boolean;
  /** Ends the request and its retries when aborted. Only for reads nobody may be waiting for any more. */
  signal?: AbortSignal;
  /**
   * Runs synchronously right before each send (after the rate-limit wait and
   * any retry delay). A throw sends nothing and fails the request with that error.
   */
  beforeSend?: () => void;
}

const MAX_RETRIES = 3;

const UNAUTHORIZED_TROUBLESHOOTING =
  `\n\nTroubleshooting 401 Unauthorized:\n` +
  `  1. Is the API key downloaded and configured, and still valid? Check apikey*.txt or environment variables; ` +
  `a key that has expired, was replaced by a new one, or belongs to another company is refused.\n` +
  `  2. Is this machine's public IP address allowed in e-arveldaja API settings?\n` +
  `     Find the current public IP locally (for example, open https://api.ipify.org in your browser) ` +
  `and add it to: Settings → General settings → e-Financials API access permits → Change → IP addresses\n` +
  `     (Estonian: Seadistused → Üldised seadistused → e-arveldaja API juurdepääsuload → Muuda → Lubatud IP aadressid)\n` +
  `     Multiple IP addresses can be added, separated by ;\n` +
  `     If the address changes often, 0.0.0.0/0 allows any address. This is less secure: the API key alone then gives access.\n` +
  `  3. Is this computer's clock correct? Requests are signed with the current time, so a wrong clock is refused.`;

/** Added to every 401: the failing request alone cannot tell a stale key from a server- or IP-side block. */
const UNAUTHORIZED_BLOCK_ADVICE =
  "If several connections fail at once, or this connection worked moments ago, suspect a server- or IP-side block: " +
  "wait and retry, do not change API keys.";

/** Timeout / network / TLS error / 5xx on the request itself. */
const API_DOWN_ADVICE =
  "The e-arveldaja API did not answer (timeout, network/TLS error or server error); it may be down or unreachable " +
  "from this machine. This is probably not a credentials problem — retry in a few minutes.";
const INITIAL_RETRY_DELAY_MS = 1_000;
/** The longest exponential-backoff wait (1 s, 2 s, 4 s): also the bound on a server's Retry-After. */
const MAX_RETRY_DELAY_MS = INITIAL_RETRY_DELAY_MS * (2 ** (MAX_RETRIES - 1));
/** A 429 Retry-After up to this is waited out: failing at once could leave a row half changed. */
const MAX_RATE_LIMIT_DELAY_MS = 15_000;
/**
 * No 429 wait may bring one request's retry waits above this. With 503 waits
 * after it the worst case is 23 s (15 + 4 + 4) plus about 3 s of request pace
 * for its four sends, below the 30 s that another process waits for a lock
 * this one holds.
 */
const MAX_RATE_LIMIT_TOTAL_DELAY_MS = 20_000;
const BINARY_RESPONSE_MAX_BYTES = 50 * 1024 * 1024; // 50 MB

/** The wait a 429/503 asks for (Retry-After as delta-seconds or HTTP-date); undefined when absent, invalid or past. */
function retryAfterMs(response?: Response): number | undefined {
  const header = response && (response.status === 429 || response.status === 503)
    ? response.headers.get("retry-after")?.trim()
    : undefined;
  if (!header) return undefined;
  const requested = /^\d+$/.test(header) ? Number(header) * 1_000 : Date.parse(header) - Date.now();
  return requested > 0 ? requested : undefined;
}

/** The wait before retry `attempt`: the backoff, or a longer Retry-After up to the cap of its status. */
function retryDelayMs(attempt: number, response?: Response): number {
  const backoff = INITIAL_RETRY_DELAY_MS * (2 ** attempt);
  return Math.min(response?.status === 429 ? MAX_RATE_LIMIT_DELAY_MS : MAX_RETRY_DELAY_MS, Math.max(backoff, retryAfterMs(response) ?? 0));
}

/** The body bytes, refusing (and cancelling the stream) once they pass `maxBytes`. */
async function readBodyBounded(response: Response, maxBytes: number): Promise<Buffer | number> {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks, total);
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return total;
    }
    chunks.push(value);
  }
}

/** The HTTP status of each successful write answer, keyed by the returned body. */
const writeStatuses = new WeakMap<object, number>();

/** The HTTP status a successful non-GET request was answered with (undefined for other values). */
export function writeResponseStatus(result: unknown): number | undefined {
  return typeof result === "object" && result !== null ? writeStatuses.get(result) : undefined;
}

/** The server's own time (its Date header) on each JSON answer, keyed by the returned body. */
const answerTimes = new WeakMap<object, number>();

export function recordAnswerTime(result: unknown, dateHeader: string | null): void {
  const time = dateHeader === null ? NaN : Date.parse(dateHeader);
  if (typeof result === "object" && result !== null && Number.isFinite(time)) answerTimes.set(result, time);
}

/** Epoch ms by the server's clock when it answered with `result` (undefined when it sent no readable Date). */
export function answerTime(result: unknown): number | undefined {
  return typeof result === "object" && result !== null ? answerTimes.get(result) : undefined;
}

export class HttpClient {
  public readonly connectionFingerprint: string;
  /** API environment (demo vs live server), normalised like the fingerprint's. */
  public readonly apiBaseUrl: string;
  private readonly readOnlyMode = readOnlyModeEnabled();
  private lastRequest = Promise.resolve();
  /** On the monotonic clock: a changed system clock must not hold up the shared pace. */
  private nextAllowedAt = 0;
  private readonly minIntervalMs = 100; // Max ~10 req/sec
  /** Shared by every connection to the same API server. */
  private readonly authBrake: AuthBrake;
  /** The server's 429 block, shared like the brake. */
  private readonly rateLimitCooldown: RateLimitCooldown;
  /** Keeps the requests per minute below the server's limit, shared like the brake. */
  private readonly requestPace: RequestPace;
  /** Opt-in 429 log and slowdown, shared like the brake; undefined (no effect) unless switched on. */
  private readonly rateLimitDiagnostics: ReturnType<typeof rateLimitDiagnosticsFor>;

  constructor(
    private config: Config,
    public readonly cacheNamespace = "connection:0",
    private readonly requestGuard?: (method: HttpMethod) => void,
    /**
     * Called only by the RIK write adapter (src/api/rik-write.ts), after it
     * validated the answer as a definite write: an HTTP success whose body
     * contradicts it, or a create without a valid ID, is an unknown outcome.
     * The company-switch stop clears on a confirmed call's definite write,
     * and only on a completed HTTP status (see isCompletedWriteStatus).
     */
    readonly onWriteSucceeded?: (method: HttpMethod, status: number | undefined) => void,
  ) {
    this.connectionFingerprint = buildConnectionFingerprint(config);
    this.apiBaseUrl = config.baseUrl.trim().replace(/\/+$/, "");
    this.authBrake = authBrakeFor(this.apiBaseUrl);
    this.rateLimitCooldown = rateLimitCooldownFor(this.apiBaseUrl);
    this.requestPace = requestPaceFor(this.apiBaseUrl);
    this.rateLimitDiagnostics = rateLimitDiagnosticsFor(this.apiBaseUrl, this.minIntervalMs);
  }

  private assertRequestAllowed(method: HttpMethod): void {
    this.requestGuard?.(method);
  }

  /** The connection guard of a GET, for a caller served by another caller's request (`shareRead`). */
  assertReadAllowed(): void {
    this.assertRequestAllowed("GET");
  }

  private async waitForRateLimitTurn(): Promise<void> {
    const enforce = async () => {
      // Nothing will be sent: let the whole queue fail at once instead of one per turn.
      if (this.rateLimitCooldown.remainingMs() > 0) return;
      await this.requestPace.wait(Math.max(0, this.nextAllowedAt - performance.now(), this.rateLimitDiagnostics?.slowdownWaitMs() ?? 0));
      this.nextAllowedAt = performance.now() + this.minIntervalMs;
    };
    // Assign before awaiting so concurrent callers chain off this promise
    const myTurn = this.lastRequest.then(enforce, enforce);
    this.lastRequest = myTurn;
    await myTurn;
  }

  private static async sleep(ms: number, signal?: AbortSignal): Promise<void> {
    await new Promise<void>(resolve => {
      const timer = setTimeout(resolve, ms);
      signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
    });
    signal?.throwIfAborted();
  }

  private static shouldRetryStatus(method: HttpMethod, status: number): boolean {
    return status === 429 || (method === "GET" && status >= 500);
  }

  private static getResourceName(path: string): string | undefined {
    return path.split("?")[0]!.split("/").filter(Boolean)[0];
  }

  private static getPathId(path: string): number | undefined {
    const raw = path.split("?")[0]!.split("/").filter(Boolean)[1];
    if (!raw) return undefined;
    const parsed = Number(raw);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
  }

  private static listActionForPath(path: string): { tool: string; why: string } | undefined {
    switch (HttpClient.getResourceName(path)) {
      case "clients":
        return { tool: "list_clients", why: "List clients and verify the target client ID." };
      case "products":
        return { tool: "list_products", why: "List products and verify the target product ID." };
      case "journals":
        return { tool: "list_journals", why: "List journals and verify the target journal ID/status." };
      case "transactions":
        return { tool: "list_transactions", why: "List transactions and verify the target transaction ID/status." };
      case "sale_invoices":
        return { tool: "list_sale_invoices", why: "List sale invoices and verify the target invoice ID/status." };
      case "purchase_invoices":
        return { tool: "list_purchase_invoices", why: "List purchase invoices and verify the target invoice ID/status." };
      default:
        return undefined;
    }
  }

  private static recoveryActionsForNotFound(path: string): Array<{ tool: string; args?: Record<string, unknown>; why: string }> {
    const id = HttpClient.getPathId(path);
    const listAction = HttpClient.listActionForPath(path);
    const actions: Array<{ tool: string; args?: Record<string, unknown>; why: string }> = [];

    if (id !== undefined) {
      const resource = HttpClient.getResourceName(path);
      const singular = resource?.endsWith("s") ? resource.slice(0, -1) : resource;
      if (singular && ["client", "product", "journal", "transaction"].includes(singular)) {
        actions.push({
          tool: `get_${singular}`,
          args: { id },
          why: "Re-read the record by ID to confirm whether it still exists.",
        });
      }
      if (resource === "sale_invoices") {
        actions.push({ tool: "get_sale_invoice", args: { id }, why: "Re-read the sale invoice by ID." });
      }
      if (resource === "purchase_invoices") {
        actions.push({ tool: "get_purchase_invoice", args: { id }, why: "Re-read the purchase invoice by ID." });
      }
    }

    if (HttpClient.getResourceName(path) === "clients") {
      actions.push(
        { tool: "search_client", args: { name: "<client name>" }, why: "Search by name when the stored client ID may be stale." },
        { tool: "find_client_by_code", args: { code: "<registry code>" }, why: "Find the current client by registry code." },
      );
    }
    if (listAction) actions.push(listAction);
    return actions;
  }

  private static recoveryActionsForValidation(path: string): Array<{ tool: string; args?: Record<string, unknown>; why: string }> {
    const actions: Array<{ tool: string; args?: Record<string, unknown>; why: string }> = [
      { tool: "list_accounts", why: "Verify account IDs and whether the account requires dimensions." },
      { tool: "list_account_dimensions", why: "Find required sub-account/dimension IDs for dimensional accounts." },
      { tool: "get_vat_info", why: "Check VAT registration before retrying invoice or VAT-sensitive postings." },
    ];

    switch (HttpClient.getResourceName(path)) {
      case "purchase_invoices":
        actions.push({ tool: "list_purchase_articles", why: "Verify purchase article and VAT article IDs." });
        break;
      case "sale_invoices":
        actions.push({ tool: "list_sale_articles", why: "Verify sale article and VAT/account defaults." });
        break;
      case "transactions":
        actions.push({ tool: "get_transaction", args: { id: HttpClient.getPathId(path) ?? "<transaction id>" }, why: "Inspect the transaction before retrying confirmation/update." });
        break;
    }

    return actions;
  }

  private static recoveryActionsForConflict(path: string): Array<{ tool: string; args?: Record<string, unknown>; why: string }> {
    const actions: Array<{ tool: string; args?: Record<string, unknown>; why: string }> = [];
    switch (HttpClient.getResourceName(path)) {
      case "purchase_invoices":
        actions.push({
          tool: "detect_duplicate_purchase_invoice",
          args: { invoice_number: "<invoice number>", gross_price: "<gross price>", invoice_date: "<YYYY-MM-DD>" },
          why: "Check whether the invoice already exists before retrying creation.",
        });
        break;
      case "transactions":
        actions.push({ tool: "reconcile_bank_transactions", args: { mode: "suggest", min_confidence: 30 }, why: "Check whether the transaction is already matched or conflicts with another booking." });
        break;
    }
    const listAction = HttpClient.listActionForPath(path);
    if (listAction) actions.push(listAction);
    return actions;
  }

  private static buildRecoveryAdvice(
    status: number,
    path: string,
  ): { recovery_hint?: string; next_actions?: Array<{ tool: string; args?: Record<string, unknown>; why: string }> } {
    switch (status) {
      case 400:
      case 422:
        return {
          recovery_hint:
            "Validate the request body before retrying. Common causes are missing required fields, invalid date format, invoice total mismatches, inactive accounts, or missing account dimensions.",
          next_actions: HttpClient.recoveryActionsForValidation(path),
        };
      case 401:
        return {
          recovery_hint:
            "Check API credentials and the allowed public IP address. Restart the MCP server after changing stored credentials.",
          next_actions: [
            { tool: "get_setup_instructions", why: "Review the credential sources and import options for this working directory." },
            { tool: "list_connections", why: "Verify which company connection is currently active." },
          ],
        };
      case 403:
        return {
          recovery_hint:
            "Check API token permissions, company access, and whether the active connection points to the intended company.",
          next_actions: [
            { tool: "list_connections", why: "Confirm the active company connection before retrying." },
            { tool: "get_setup_instructions", why: "Review credential setup and storage scope." },
          ],
        };
      case 404:
        return {
          recovery_hint:
            "Verify that the referenced record still exists and is not deleted, voided, or in another company connection.",
          next_actions: HttpClient.recoveryActionsForNotFound(path),
        };
      case 409:
        return {
          recovery_hint:
            "Resolve the conflict before retrying. This often means a duplicate record, stale status, an operation that must happen in a different order, or a field over its length limit (read upstream_detail for the exact cause).",
          next_actions: HttpClient.recoveryActionsForConflict(path),
        };
      case 429:
        return {
          recovery_hint:
            "Wait before retrying. The upstream API is rate-limiting requests; reduce batch size or retry the same tool after a short delay.",
        };
      default:
        return {};
    }
  }

  private static isRetryableError(error: unknown): boolean {
    return error instanceof Error && (
      error.name === "AbortError" ||
      error.name === "TypeError" ||
      /fetch failed|network/i.test(error.message)
    );
  }

  /**
   * Only a GET may be retried after a network error / timeout. A timed-out or
   * connection-dropped write is ambiguous: the server may have already
   * committed it, so a blind retry risks a duplicate booking (invoice, journal,
   * transaction). A repeated PUT (document upload) could overwrite a file that
   * someone else attached meanwhile; `BaseResource.uploadDocument` reads the
   * document back first. Mirrors the GET-only gate in shouldRetryStatus for 5xx
   * responses.
   */
  private static isRetriedAfterNetworkError(method: HttpMethod): boolean {
    return method === "GET";
  }

  private static formatNetworkError(method: HttpMethod, path: string, error: unknown): HttpError {
    // Only surface the error NAME and a known error CODE — never the raw
    // message. Node's fetch echoes offending values into the message for some
    // failures (e.g. an invalid header value includes the header content), so a
    // malformed apiPublicValue / signature could otherwise leak into
    // HttpError.message, stderr, and the stderr tee.
    const name = error instanceof Error ? error.name : "";
    const code = typeof (error as { code?: unknown })?.code === "string" ? (error as { code: string }).code : "";
    const detail = [name, code].filter(Boolean).join(" ");
    const suffix = detail ? `: ${detail}` : "";
    return new HttpError(
      `API request failed: ${method} ${path} → network error${suffix}`,
      "network",
      method,
      path,
    );
  }

  /**
   * Sends the request, guarded by the per-server 401 brake. A 401, 5xx or
   * network failure gets advice derived from that failure alone; no other
   * request is ever sent.
   */
  async request<T = unknown>(path: string, options: RequestOptions = {}): Promise<T> {
    const method = options.method ?? "GET";
    if (this.readOnlyMode && method !== "GET") {
      throw new HttpError(
        "Read-only mode only permits GET requests to e-arveldaja. Nothing was sent.",
        403, method, path, { code: "read_only_mode" },
      );
    }
    this.assertAuthBrakeOpen(method, path);
    this.assertRateLimitCooldownOver(method, path);
    let result: T;
    try {
      result = await this.sendRequest<T>(method, path, options);
    } catch (error) {
      if (error instanceof HttpError && error.status === 401 && error.code !== "auth_cooldown" &&
          options.excludeFromAuthBrake !== true) {
        this.authBrake.recordUnauthorized(this.cacheNamespace);
      }
      if (!(error instanceof HttpError) || error.code === "auth_cooldown") throw error;
      throw HttpClient.enrichFailure(error);
    }
    this.authBrake.recordSuccess(this.cacheNamespace);
    recordAuthenticatedSuccess(this.connectionFingerprint);
    return result;
  }

  /**
   * Refuses locally while the server's 401 brake is cooling down. Checked when
   * a request starts and again immediately before every fetch, so a request
   * queued for its rate-limit turn or sleeping before a retry cannot slip past
   * a cooldown another request tripped meanwhile.
   */
  private assertAuthBrakeOpen(method: HttpMethod, path: string): void {
    const remainingMs = this.authBrake.remainingMs();
    if (remainingMs <= 0) return;
    const seconds = Math.ceil(remainingMs / 1000);
    const connections = this.authBrake.distinctConnections401;
    const scope = connections >= 2
      ? `${connections} different connections got 401 Unauthorized from this API server within ` +
        `${AUTH_BRAKE.windowMs / 1000} s, which points to a server- or IP-side problem, not one stale API key.`
      : `${AUTH_BRAKE.threshold} consecutive 401 Unauthorized answers came from this API server on one connection.`;
    throw new HttpError(
      `API request refused locally: ${method} ${path} → auth_cooldown (${seconds} s remaining). ` +
        `${scope} Further requests to this server are paused on every connection, because repeated failed ` +
        `authentications can trigger a server-side lockout. Nothing was sent.`,
      401,
      method,
      path,
      {
        code: "auth_cooldown",
        cooldown_seconds_remaining: seconds,
        distinct_connections_401: connections,
        recovery_hint: `Wait ${seconds} s before retrying; do not loop over connections or retry in a tight loop.`,
      },
    );
  }

  /** When the 429 cooldown ends, for messages and error fields; undefined when requests may be sent. */
  private rateLimitRetry(): { seconds: number; notBefore: string; when: string } | undefined {
    const remainingMs = this.rateLimitCooldown.remainingMs();
    if (remainingMs <= 0) return undefined;
    const seconds = Math.ceil(remainingMs / 1000);
    const until = this.rateLimitCooldown.until;
    const readable = new Date(Math.ceil(until / 1000) * 1000).toISOString().replace(".000Z", "Z");
    return { seconds, notBefore: new Date(until).toISOString(), when: `try again after ${readable} (in ${seconds} s)` };
  }

  /**
   * Refuses locally while the server's 429 block lasts: sending into it only
   * prolongs it. Checked at the same two points as the 401 brake. The status
   * stays 429, a definite non-write for `classifyMutationFailure`.
   */
  private assertRateLimitCooldownOver(method: HttpMethod, path: string): void {
    const retry = this.rateLimitRetry();
    if (!retry) return;
    throw new HttpError(
      `API request refused locally: ${method} ${path} → the e-arveldaja API is not accepting requests because too many ` +
        `were sent; ${retry.when}. Nothing was sent.`,
      429,
      method,
      path,
      {
        code: "rate_limit_cooldown",
        cooldown_seconds_remaining: retry.seconds,
        retry_not_before: retry.notBefore,
        recovery_hint: `Wait until then before calling any e-arveldaja tool again: ${retry.when}. ` +
          "The pause covers every connection to this server; switching connections does not help.",
      },
    );
  }

  /** Advice for a 401, 5xx or network failure, derived from the failure alone. */
  private static enrichFailure(error: HttpError): HttpError {
    const status = error.status;
    let message = error.message;
    let recovery_hint = error.recovery_hint;
    if (status === 401) {
      message += `${UNAUTHORIZED_TROUBLESHOOTING}\n\n${UNAUTHORIZED_BLOCK_ADVICE}`;
      recovery_hint = recovery_hint ? `${recovery_hint} ${UNAUTHORIZED_BLOCK_ADVICE}` : UNAUTHORIZED_BLOCK_ADVICE;
    } else if (status === "network" || status >= 500) {
      recovery_hint = API_DOWN_ADVICE;
    } else {
      return error;
    }
    return new HttpError(message, status, error.method, error.path, {
      upstream_detail: error.upstream_detail,
      recovery_hint,
      upstream_not_found: error.upstream_not_found === true,
      next_actions: error.next_actions,
    });
  }

  private async sendRequest<T>(method: HttpMethod, path: string, options: RequestOptions): Promise<T> {
    const { body, params } = options;

    // Build full URL: baseUrl already includes /v1
    const fullUrl = `${this.config.baseUrl}${path}`;
    const url = new URL(fullUrl);
    if (params) {
      for (const [key, value] of Object.entries(params)) {
        if (value !== undefined) {
          url.searchParams.set(key, String(value));
        }
      }
    }

    // Sign with path only (no query params)
    const signingPath = url.pathname;

    let waitedMs = 0;
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      this.assertRequestAllowed(method);

      await this.waitForRateLimitTurn();
      this.assertRequestAllowed(method);
      this.assertAuthBrakeOpen(method, path);
      this.assertRateLimitCooldownOver(method, path);
      options.beforeSend?.();

      // Fresh auth headers for each attempt, signed after the queue wait so
      // the timestamp is the send time.
      const headers: Record<string, string> = {
        ...createAuthHeaders(this.config, signingPath),
        Accept: "application/json",
        "User-Agent": USER_AGENT,
      };

      if (body !== undefined) {
        headers["Content-Type"] = "application/json";
      }

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 60_000);
      const write = trackWrite(method, path);

      try {
        let response: Response;
        const sent = this.rateLimitDiagnostics?.recordSend(method, signingPath, attempt + 1);
        try {
          response = await fetch(url.toString(), {
            method,
            headers,
            body: body !== undefined ? JSON.stringify(body) : undefined,
            signal: options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal,
            // Never auto-follow redirects: fetch would forward the custom
            // X-AUTH-* headers (public value + HMAC signature) to the redirect
            // target, and the signature — which signs only the ORIGINAL path —
            // could be captured/replayed. A trusted HTTPS API does not redirect.
            redirect: "manual",
          });
        } catch (error) {
          sent?.noAnswer();
          if (
            !options.signal?.aborted &&
            HttpClient.isRetryableError(error) &&
            HttpClient.isRetriedAfterNetworkError(method) &&
            attempt < MAX_RETRIES
          ) {
            write.settled();
            this.assertRequestAllowed(method);
            const delayMs = retryDelayMs(attempt);
            waitedMs += delayMs;
            await HttpClient.sleep(delayMs, options.signal);
            continue;
          }
          throw HttpClient.formatNetworkError(method, path, error);
        }

        sent?.answered(response);

        // With redirect:"manual", a 3xx is surfaced (not followed) as an opaque
        // redirect or a bare 3xx status. Refuse it explicitly rather than let it
        // fall through as a generic error — the auth headers were NOT forwarded.
        if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
          throw new HttpError(
            `API request failed: ${method} ${path} → unexpected redirect refused (auth headers not forwarded)`,
            response.status || 502,
            method,
            path,
          );
        }

        if (!response.ok) {
          let rateLimitBlocked = false;
          if (response.status === 429) {
            write.refused();
            // Retrying here is pointless when the server names a longer wait, or
            // when it still refuses after the retries or the waiting time are used up.
            const requested = retryAfterMs(response) ?? 0;
            const named = requested > MAX_RATE_LIMIT_DELAY_MS;
            rateLimitBlocked = named || attempt === MAX_RETRIES ||
              waitedMs + retryDelayMs(attempt, response) > MAX_RATE_LIMIT_TOTAL_DELAY_MS;
            if (rateLimitBlocked) this.rateLimitCooldown.block(named ? requested : RATE_LIMIT_COOLDOWN.defaultMs);
          }
          if (!rateLimitBlocked && HttpClient.shouldRetryStatus(method, response.status) && attempt < MAX_RETRIES) {
            this.assertRequestAllowed(method);
            const delayMs = retryDelayMs(attempt, response);
            waitedMs += delayMs;
            await HttpClient.sleep(delayMs, options.signal);
            continue;
          }

          // Parse structured error if available. Upstream API messages may
          // echo user-supplied content (invoice notes, supplier names), so
          // we keep `Error.message` free of raw upstream text and stash the
          // sandbox-wrapped detail on a dedicated property for MCP output.
          // Audit logs and stderr show only the clean top-line; the LLM sees
          // the detail through tool-error serialization, sandboxed.
          let errorMessage = `API request failed: ${method} ${path} → ${response.status}`;
          let upstreamDetail: string | undefined;
          let upstreamNotFound = false;
          let periodLocked = false;
          try {
            const body = await response.json() as { code?: number; messages?: string[] };
            upstreamNotFound = response.status === 409 && isNoSuchObjectMessages(body.messages);
            periodLocked = response.status === 409 && method !== "GET" && isPeriodLockedMessages(body.messages);
            if (body.messages && Array.isArray(body.messages)) {
              const msgs = body.messages.join("; ").substring(0, 500);
              upstreamDetail = wrapUntrustedOcr(msgs);
            }
          } catch {
            // Non-JSON error body — don't expose raw text
          }

          // 401 troubleshooting text and 5xx outage advice are added by
          // request() from this failure alone.
          // GET of one entity by id answered "No such object." (RIK uses 409 for it).
          const recordUnavailable = upstreamNotFound && method === "GET" && /^\/[a-z_]+\/\d+$/.test(path);
          if (periodLocked) {
            const date = writeBodyDate(body);
            // A PATCH may move an entry out of a closed year or into one: the
            // stored date can be the locked one, not the date sent.
            const closed = method === "PATCH"
              ? `the entry touches a financial year that is closed in e-arveldaja (its stored date or the sent date${date !== undefined ? ` ${date}` : ""}); book the correction in the open period`
              : `the financial year containing ${date ?? "this entry's date"} is closed in e-arveldaja; book the correction in the open period`;
            throw new HttpError(`${errorMessage} (${closed})`, response.status, method, path, {
              upstream_detail: upstreamDetail,
              recovery_hint: `RIK refused the write because ${closed} (for example on the first day of the open financial year, describing what it corrects). ` +
                "Do not retry with the same date, and do not reopen the closed year from here.",
            });
          }
          const rateLimit = rateLimitBlocked ? this.rateLimitRetry() : undefined;
          if (rateLimit) {
            throw new HttpError(`${errorMessage} (too many requests; ${rateLimit.when})`, response.status, method, path, {
              upstream_detail: upstreamDetail,
              cooldown_seconds_remaining: rateLimit.seconds,
              retry_not_before: rateLimit.notBefore,
              recovery_hint: `Wait before retrying: ${rateLimit.when}. Until then every request to this server is refused locally, on every connection.`,
            });
          }
          throw new HttpError(recordUnavailable
            ? `${errorMessage} (record not available: deleted, or not found for this company)`
            : errorMessage, response.status, method, path, {
            upstream_detail: upstreamDetail,
            ...(upstreamNotFound ? { upstream_not_found: true } : {}),
            ...HttpClient.buildRecoveryAdvice(upstreamNotFound ? 404 : response.status, path),
          });
        }

        if (response.status === 204) {
          const empty = { code: 204, messages: [] };
          if (method !== "GET") writeStatuses.set(empty, 204);
          return empty as T;
        }

        const contentType = response.headers.get("content-type") ?? "";
        if (contentType.includes("application/json")) {
          // `await` (not a bare `return response.json()`) so the 60s timeout in
          // `finally` clears only AFTER the body is fully read — otherwise a
          // stalled body hangs forever. A body-read failure (connection dropped
          // mid-body after a committed mutation) is classified as a network
          // error so ambiguous-write recovery (TransactionsApi.confirm) treats
          // it as an indeterminate commit rather than a raw TypeError.
          try {
            const parsed: unknown = await response.json();
            if (method !== "GET" && typeof parsed === "object" && parsed !== null) writeStatuses.set(parsed, response.status);
            recordAnswerTime(parsed, response.headers.get("date"));
            return parsed as T;
          } catch (bodyError) {
            throw HttpClient.formatNetworkError(method, path, bodyError);
          }
        }

        // Binary response (e.g. PDF document download) — return as ApiFile-compatible object.
        // Capped so an unexpectedly large payload cannot exhaust memory: a
        // declared content-length is refused up front, and the stream is read
        // chunk by chunk and cancelled as soon as it passes the ceiling, so a
        // body without a truthful content-length is never fully buffered.
        // Invoice PDFs are tiny (<1MB); the ceiling is generous.
        const tooLarge = (size: number) => new HttpError(
          `Binary response too large: ${size} bytes exceeds ${BINARY_RESPONSE_MAX_BYTES}-byte ceiling`,
          response.status,
          method,
          path,
        );
        const contentLengthHeader = response.headers.get("content-length");
        if (contentLengthHeader) {
          const declaredSize = Number(contentLengthHeader);
          if (Number.isFinite(declaredSize) && declaredSize > BINARY_RESPONSE_MAX_BYTES) {
            throw tooLarge(declaredSize);
          }
        }
        let bytes: Buffer | number;
        try {
          bytes = await readBodyBounded(response, BINARY_RESPONSE_MAX_BYTES);
        } catch (bodyError) {
          throw HttpClient.formatNetworkError(method, path, bodyError);
        }
        if (typeof bytes === "number") throw tooLarge(bytes);
        const base64 = bytes.toString("base64");
        const disposition = response.headers.get("content-disposition") ?? "";
        const nameMatch = disposition.match(/filename="?([^";\n]+)"?/);
        const name = nameMatch?.[1] ?? "document";
        return { name, contents: base64 } as T;
      } finally {
        clearTimeout(timeoutId);
        write.settled();
      }
    }

    throw new HttpError(
      `API request failed: ${method} ${path} → retries exhausted`,
      "network",
      method,
      path,
    );
  }
  async get<T = unknown>(
    path: string,
    params?: Record<string, string | number | boolean | undefined>,
    options: Pick<RequestOptions, "excludeFromAuthBrake" | "signal"> = {},
  ): Promise<T> {
    // Structural typing allows extra properties. Keep the read interface GET-only.
    return this.request<T>(path, { method: "GET", params, excludeFromAuthBrake: options.excludeFromAuthBrake, signal: options.signal });
  }

  async post<T = unknown>(path: string, body: unknown): Promise<T> {
    return this.request<T>(path, { method: "POST", body });
  }

  async patch<T = unknown>(path: string, body: unknown, options?: Pick<RequestOptions, "beforeSend">): Promise<T> {
    return this.request<T>(path, { method: "PATCH", body, ...(options?.beforeSend ? { beforeSend: options.beforeSend } : {}) });
  }

  async delete<T = unknown>(path: string): Promise<T> {
    return this.request<T>(path, { method: "DELETE" });
  }
}
