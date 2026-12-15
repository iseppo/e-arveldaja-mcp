/**
 * Transport layer of the bank replay corpus (root-cause PLAN §3.2).
 *
 * Both classes replace the global `fetch` in this thread, below the production
 * `HttpClient`, so every tool runs its real client code (signing, caching,
 * pagination, guards) unchanged.
 *
 * - `GetOnlyRecordingFetch` (capture): sends GET requests and records each
 *   answer. Any other method throws BEFORE anything is sent. After a 401 it
 *   refuses every further request.
 * - `SnapshotHttpClient` (replay): answers GET requests from a snapshot and
 *   never touches the network. Any other method throws; a GET that is not in
 *   the snapshot throws too, so a gap shows up instead of a silent empty list.
 *
 * Refusing every non-GET request made through the global `fetch` in this
 * thread is the books' safety guarantee: a replay or a capture cannot write to
 * e-arveldaja (or to any other service) through it. A module that kept its own
 * reference to `fetch` would bypass it; src/replay-fetch-alias.test.ts fails on
 * such a module-level alias.
 */

export interface SnapshotResponse {
  status: number;
  contentType: string | null;
  body: string;
}

export interface Snapshot {
  version: 1;
  captured_at: string;
  /** key = `GET <absolute URL>` (see `snapshotKey`). */
  responses: Record<string, SnapshotResponse>;
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export class NonGetRefusedError extends Error {
  constructor(readonly method: string, readonly url: string, who: string) {
    super(`${who}: ${method} ${url} refused before sending. Replay and capture are GET-only.`);
    this.name = "NonGetRefusedError";
  }
}

export class SnapshotMissError extends Error {
  constructor(readonly url: string) {
    super(`Replay snapshot has no answer for GET ${url}.`);
    this.name = "SnapshotMissError";
  }
}

function requestUrl(input: string | URL | Request): string {
  return input instanceof Request ? input.url : String(input);
}

function requestMethod(input: string | URL | Request, init?: RequestInit): string {
  return (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
}

/** Stable key of a GET request: the absolute URL with its query exactly as sent. */
export function snapshotKey(url: string): string {
  return `GET ${new URL(url).toString()}`;
}

function toResponse(entry: SnapshotResponse): Response {
  const headers = entry.contentType ? { "content-type": entry.contentType } : undefined;
  // 204/304 cannot carry a body.
  const body = entry.status === 204 || entry.status === 304 ? null : entry.body;
  return new Response(body, { status: entry.status, headers });
}

export class SnapshotHttpClient {
  readonly misses: string[] = [];
  readonly refused: string[] = [];
  readonly served = new Map<string, number>();

  constructor(private readonly snapshot: Snapshot) {}

  /** fetch-compatible entry point; install with `globalThis.fetch = client.fetch`. */
  readonly fetch: FetchLike = async (input, init) => {
    const method = requestMethod(input, init);
    const url = requestUrl(input);
    if (method !== "GET") {
      this.refused.push(`${method} ${url}`);
      throw new NonGetRefusedError(method, url, "SnapshotHttpClient");
    }
    const key = snapshotKey(url);
    const entry = this.snapshot.responses[key];
    if (!entry) {
      this.misses.push(url);
      throw new SnapshotMissError(url);
    }
    this.served.set(key, (this.served.get(key) ?? 0) + 1);
    return toResponse(entry);
  };
}

export class UnauthorizedStopError extends Error {
  constructor(url: string) {
    super(`HTTP 401 on GET ${url}: capture stopped, no further request is sent.`);
    this.name = "UnauthorizedStopError";
  }
}

export class GetOnlyRecordingFetch {
  readonly responses: Record<string, SnapshotResponse> = {};
  /** URLs answered differently on a later read (the books moved during capture). */
  readonly changedDuringCapture = new Set<string>();
  readonly refused: string[] = [];
  stopped = false;
  requestCount = 0;

  constructor(private readonly realFetch: FetchLike) {}

  readonly fetch: FetchLike = async (input, init) => {
    const method = requestMethod(input, init);
    const url = requestUrl(input);
    if (method !== "GET") {
      this.refused.push(`${method} ${url}`);
      throw new NonGetRefusedError(method, url, "GetOnlyRecordingFetch");
    }
    if (this.stopped) throw new UnauthorizedStopError(url);
    this.requestCount++;
    // Pass only the read-relevant options through, with the method pinned.
    const response = await this.realFetch(url, {
      method: "GET",
      ...(init?.headers ? { headers: init.headers } : {}),
      ...(init?.signal ? { signal: init.signal } : {}),
      redirect: "manual",
    });
    // Latch a 401 before the body is read: a failing body read must not leave further GETs open.
    if (response.status === 401) {
      this.stopped = true;
      throw new UnauthorizedStopError(url);
    }
    const body = await response.text();
    const entry: SnapshotResponse = { status: response.status, contentType: response.headers.get("content-type"), body };
    const key = snapshotKey(url);
    const previous = this.responses[key];
    if (previous === undefined) this.responses[key] = entry;
    else if (previous.body !== body || previous.status !== entry.status) this.changedDuringCapture.add(url);
    return toResponse(entry);
  };
}

/**
 * Freezes the wall clock at `startIso` and lets it advance with real elapsed
 * time, so date-dependent decisions (today, incomplete days, cache TTLs) see
 * the capture time. Returns a function that restores the real `Date`.
 */
export function installFixedClock(startIso: string): () => void {
  const RealDate = Date;
  const start = RealDate.parse(startIso);
  if (!Number.isFinite(start)) throw new Error(`Invalid clock: ${startIso}`);
  const offset = start - RealDate.now();
  class FixedDate extends RealDate {
    constructor(...args: ConstructorParameters<DateConstructor> | []) {
      if (args.length === 0) super(RealDate.now() + offset);
      else super(...(args as ConstructorParameters<DateConstructor>));
    }
    static override now(): number {
      return RealDate.now() + offset;
    }
  }
  globalThis.Date = FixedDate as DateConstructor;
  return () => { globalThis.Date = RealDate; };
}
